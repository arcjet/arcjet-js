import { detectSensitiveInfo } from "@arcjet/analyze";
import type {
  DetectedSensitiveInfoEntity,
  SensitiveInfoEntities,
  SensitiveInfoResult,
} from "@arcjet/analyze";
import type {
  ArcjetSensitiveInfoType,
  SensitiveInfoBackend,
  SensitiveInfoBackendContext,
  SensitiveInfoBackendOptions,
} from "arcjet";

import { fromAnalyzeEntity, phiEntityTypes, toAnalyzeEntity } from "./entities.js";
import { createModelRunner } from "./model.js";
import type { ModelOptions, ModelRunner } from "./model.js";
import { defaultRecognizers, runRecognizers } from "./recognizers.js";
import type { DetectedSpan, Recognizer } from "./recognizers.js";

export { rampartEntities } from "./entities.js";
export { defaultRecognizers } from "./recognizers.js";
export type { DetectedSpan, Recognizer } from "./recognizers.js";
export type { ModelOptions, ModelRunner, RawToken } from "./model.js";

/**
 * Options for the {@linkcode rampart} backend.
 */
export interface RampartOptions extends ModelOptions {
  /**
   * Largest input, in UTF-16 code units (`value.length`), to scan (default:
   * `100_000`).
   *
   * Scan time grows with input length, so this bounds the work one request can
   * cause. The `sensitiveInfo` and `localDetectSensitiveInfo` rules deny a longer
   * value without scanning any of it, rather than scanning only the first part
   * and letting the rest through.
   *
   * Must be a positive safe integer. There is no unlimited setting. For longer
   * text, or to detect PHI, use the server-side sensitive information detector
   * in an agent guard policy instead.
   */
  maxInputChars?: number;
  /**
   * Deterministic recognizers to run alongside the model (default:
   * {@linkcode defaultRecognizers}).
   *
   * These handle structured and context-labelled candidates, including email,
   * URL, IP, SSN, bank account, ABA routing number, unit and US state fields.
   * They are also the supported extension point for custom detection
   * with this backend: add a recognizer to detect additional spans.
   *
   * Card numbers are always detected by Arcjet's own card detection in
   * `@arcjet/analyze`, whatever recognizers are configured, so the backend
   * needs WebAssembly even with `runModel`. A recognizer's card labels are
   * ignored.
   *
   * Pass `[]` to disable these recognizers. The model and card detection
   * still run.
   */
  recognizers?: ReadonlyArray<Recognizer>;
  /**
   * Replace the model runner entirely — supply a function that returns spans
   * without loading the ONNX model.
   *
   * This is a supported extension point, used both for testing and for running
   * detection somewhere the bundled runner cannot go. Prefer
   * {@linkcode ModelOptions.classify} when only token classification needs to
   * change: that keeps windowing, offset reconstruction, and aggregation in
   * this package, so a custom runtime detects the same spans as every other
   * one.
   */
  runModel?: ModelRunner;
}

/**
 * Default for {@linkcode RampartOptions.maxInputChars}, matching the Python SDK.
 */
const DEFAULT_MAX_INPUT_CHARS = 100_000;

function overlaps(a: DetectedSpan, b: DetectedSpan): boolean {
  return a.start < b.end && b.start < a.end;
}

/**
 * Outcome of one scanner: its spans, or that it failed and with what.
 */
type ScanOutcome = { ok: true; spans: DetectedSpan[] } | { ok: false; error: unknown };

/**
 * Settle a scanner without rejecting, so one that fails cannot discard what
 * the others found. A scanner that throws synchronously, or rejects with no
 * reason, still counts as failed.
 *
 * @param scan
 *   Scanner to run.
 * @returns
 *   Its spans, or the error it failed with.
 */
function settle(scan: () => DetectedSpan[] | Promise<DetectedSpan[]>): Promise<ScanOutcome> {
  return Promise.resolve()
    .then(scan)
    .then(
      (spans): ScanOutcome => ({ ok: true, spans }),
      (error: unknown): ScanOutcome => ({ ok: false, error }),
    );
}

/**
 * Spans a scanner found, or none if it failed.
 *
 * @param scan
 *   Scanner outcome.
 * @returns
 *   Its spans.
 */
function spansOf(scan: ScanOutcome): DetectedSpan[] {
  return scan.ok ? scan.spans : [];
}

/**
 * Find card numbers with Arcjet's card detection in `@arcjet/analyze`.
 *
 * @param context
 *   Backend context.
 * @param value
 *   Text to scan.
 * @returns
 *   Card number spans, in UTF-16 code units.
 */
async function detectCardNumbers(
  context: SensitiveInfoBackendContext,
  value: string,
): Promise<DetectedSpan[]> {
  const result = await detectSensitiveInfo(
    { log: context.log, characteristics: [] },
    value,
    { tag: "deny", val: [{ tag: "credit-card-number" }] },
    1,
  );
  return result.denied
    .filter((entity) => entity.identifiedType.tag === "credit-card-number")
    .map((entity) => ({ start: entity.start, end: entity.end, type: "CREDIT_CARD_NUMBER" }));
}

/**
 * Find PHI with the PHI rules in `@arcjet/analyze`.
 *
 * Those rules run only for a `deny` list that names a PHI type, so this is
 * called only then, with the PHI types the list names.
 *
 * @param context
 *   Backend context.
 * @param value
 *   Text to scan.
 * @param types
 *   PHI types to detect, such as `"MEDICAL_RECORD_NUMBER"`.
 * @returns
 *   PHI spans, in UTF-16 code units.
 */
async function detectPhi(
  context: SensitiveInfoBackendContext,
  value: string,
  types: ReadonlyArray<string>,
): Promise<DetectedSpan[]> {
  const wanted = new Set<string>(types);
  const result = await detectSensitiveInfo(
    { log: context.log, characteristics: [] },
    value,
    { tag: "deny", val: types.map((type) => toAnalyzeEntity(type as ArcjetSensitiveInfoType)) },
    1,
  );
  const spans: DetectedSpan[] = [];
  for (const entity of result.denied) {
    // The tokenizer also reports a PHI value's digits as a phone number, so
    // keep only the PHI types asked for.
    const type = fromAnalyzeEntity(entity.identifiedType);
    if (wanted.has(type)) spans.push({ start: entity.start, end: entity.end, type });
  }
  return spans;
}

/**
 * Merge spans from several sources, resolving overlaps.
 *
 * The longer span wins, so a short recognizer match cannot delete a longer,
 * distinct entity it happens to overlap. When two overlapping spans are the same
 * length (such as a recognizer and the model labelling the exact same text), the
 * earlier group wins — the recognizer is deterministic and validated, so it is
 * authoritative for that text.
 *
 * @param groups
 *   Span groups in precedence order (highest first).
 * @returns
 *   Non-overlapping spans, ordered by start offset.
 */
function mergeSpans(groups: ReadonlyArray<ReadonlyArray<DetectedSpan>>): DetectedSpan[] {
  const ranked = groups.flatMap((group, priority) => group.map((span) => ({ span, priority })));

  ranked.sort((a, b) => {
    const lengthA = a.span.end - a.span.start;
    const lengthB = b.span.end - b.span.start;
    // Longest first, then higher-precedence group, then earliest start.
    if (lengthA !== lengthB) return lengthB - lengthA;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.span.start - b.span.start;
  });

  const accepted: DetectedSpan[] = [];
  for (const { span } of ranked) {
    if (!accepted.some((other) => overlaps(span, other))) {
      accepted.push(span);
    }
  }

  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

/**
 * Create a sensitive info detection backend powered by the on-device
 * [Rampart](https://huggingface.co/nationaldesignstudio/rampart) NER model.
 *
 * Pass the returned backend to the `sensitiveInfo` rule. It runs entirely
 * locally (Node.js, Bun, or Deno) using the model weights bundled with this
 * package, so no data leaves your environment. The model is loaded once on first
 * use and reused for every subsequent request. On runtimes the bundled loader
 * cannot run on, such as Cloudflare Workers, supply your own classifier with
 * {@link ModelOptions.classify}.
 *
 * Input longer than {@link RampartOptions.maxInputChars} (default `100_000`
 * UTF-16 code units) is denied by the rule without being scanned.
 *
 * Supported sensitive info types (all built-in {@link ArcjetSensitiveInfoType}
 * values, so they can be listed in `allow`/`deny` directly, or all at once via
 * {@link rampartEntities}):
 *
 * Detected by the on-device NER model:
 * - `"GIVEN_NAME"`
 * - `"SURNAME"`
 * - `"EMAIL"`
 * - `"PHONE_NUMBER"`
 * - `"URL"`
 * - `"TAX_ID"`
 * - `"BANK_ACCOUNT"`
 * - `"ROUTING_NUMBER"`
 * - `"GOVERNMENT_ID"`
 * - `"PASSPORT"`
 * - `"DRIVERS_LICENSE"`
 * - `"BUILDING_NUMBER"`
 * - `"STREET_NAME"`
 * - `"SECONDARY_ADDRESS"`
 * - `"CITY"`
 * - `"STATE"`
 * - `"ZIP_CODE"`
 *
 * Detected by deterministic recognizers (structured, validated):
 * - `"EMAIL"`
 * - `"URL"`
 * - `"IP_ADDRESS"`
 * - `"SSN"`
 * - `"BANK_ACCOUNT"` when labelled as an account number
 * - `"ROUTING_NUMBER"` when labelled and ABA checksum-valid
 * - `"SECONDARY_ADDRESS"` for a numbered unit designator
 * - `"STATE"` when named in a state field
 *
 * Detected by Arcjet's card detection in `@arcjet/analyze`, the same as the
 * default backend; card labels from recognizers and the model are ignored
 * (if card detection, the model or a recognizer fails, the backend reports the
 * error with whatever the rest of the scan denied):
 * - `"CREDIT_CARD_NUMBER"`
 *
 * The token-based `detect` callback of the `sensitiveInfo` rule is **not** used
 * by this backend (the model works on spans, not tokens). Use the
 * {@link RampartOptions.recognizers} option to add custom detection instead.
 *
 * @param options
 *   Backend options.
 * @returns
 *   A backend for `sensitiveInfo({ backend })`.
 *
 * @example
 *   ```ts
 *   import arcjet, { sensitiveInfo } from "@arcjet/node";
 *   import { rampart } from "@arcjet/sensitive-info-rampart";
 *
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY!,
 *     rules: [
 *       sensitiveInfo({
 *         mode: "LIVE",
 *         deny: ["EMAIL", "GIVEN_NAME", "SURNAME"],
 *         backend: rampart(),
 *       }),
 *     ],
 *   });
 *   ```
 */
export function rampart(options: RampartOptions = {}): SensitiveInfoBackend {
  const maxInputChars = options.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS;
  if (
    typeof maxInputChars !== "number" ||
    !Number.isSafeInteger(maxInputChars) ||
    maxInputChars <= 0
  ) {
    throw new Error(
      `\`rampart\` options error: \`maxInputChars\` must be a positive safe integer, received ${String(maxInputChars)}`,
    );
  }

  const recognizers = options.recognizers ?? defaultRecognizers;
  const runModel = options.runModel ?? createModelRunner(options);

  return {
    maxInputChars,
    async detect(
      context: SensitiveInfoBackendContext,
      value: string,
      entities: SensitiveInfoEntities,
      options?: SensitiveInfoBackendOptions,
    ): Promise<SensitiveInfoResult> {
      if (typeof options?.detect === "function") {
        context.log.debug(
          "the `detect` callback is ignored by the Rampart backend; use the `recognizers` option instead",
        );
      }

      // Each scanner is settled on its own, so one that fails cannot discard
      // what the others found.
      // Each recognizer is settled on its own too, so one that throws keeps
      // what the others found; their spans keep the recognizers' order.
      // PHI rules run only when the deny list names a PHI type; an allow list
      // never runs them.
      const phiTypes =
        entities.tag === "deny"
          ? [...new Set(entities.val.map(fromAnalyzeEntity))].filter((type) =>
              phiEntityTypes.has(type),
            )
          : [];
      const [modelScan, cardScan, phiScan, ...recognizerScans] = await Promise.all([
        settle(() => runModel(value)),
        settle(() => detectCardNumbers(context, value)),
        settle(() => (phiTypes.length > 0 ? detectPhi(context, value, phiTypes) : [])),
        ...recognizers.map((recognizer) => settle(() => runRecognizers(value, [recognizer]))),
      ]);
      const modelSpans = spansOf(modelScan);
      const cardSpans = spansOf(cardScan);
      const phiSpans = spansOf(phiScan);
      const recognizerSpans = recognizerScans.flatMap(spansOf);
      const failed = [modelScan, cardScan, phiScan, ...recognizerScans].find((scan) => !scan.ok);

      // Card numbers come from Arcjet's card detection alone, the same
      // definition the default backend and the server use, so the model's own
      // card labels, and a recognizer's, are ignored. Cards are kept apart from the merge, where a
      // longer overlapping span would otherwise replace them, and a span that
      // lies within a card names the same digits, so it is dropped.
      // Recognizers take precedence over the model on overlapping text.
      // PHI spans, requested by the deny list, are kept apart the same way: a
      // longer span of another type must not remove them.
      const withinKept = (span: DetectedSpan) =>
        [...cardSpans, ...phiSpans].some(
          (kept) => kept.start <= span.start && span.end <= kept.end,
        );
      const merged = [
        ...cardSpans,
        ...phiSpans,
        ...mergeSpans([
          recognizerSpans.filter((span) => span.type !== "CREDIT_CARD_NUMBER" && !withinKept(span)),
          modelSpans.filter((span) => span.type !== "CREDIT_CARD_NUMBER" && !withinKept(span)),
        ]),
      ].sort((a, b) => a.start - b.start || a.end - b.end);

      const listed = new Set<ArcjetSensitiveInfoType>(entities.val.map(fromAnalyzeEntity));
      const denyListed = entities.tag === "deny";

      const allowed: DetectedSensitiveInfoEntity[] = [];
      const denied: DetectedSensitiveInfoEntity[] = [];

      for (const span of merged) {
        const entity: DetectedSensitiveInfoEntity = {
          start: span.start,
          end: span.end,
          identifiedType: toAnalyzeEntity(span.type),
        };

        const isListed = listed.has(span.type);
        // deny mode: deny the listed types. allow mode: deny everything else.
        if (denyListed ? isListed : !isListed) {
          denied.push(entity);
        } else {
          allowed.push(entity);
        }
      }

      // Without every scanner the result is incomplete, so the failure is
      // always reported, never a clean result. It carries what the rest of
      // the scan denied, which the rule still enforces.
      if (typeof failed !== "undefined" && !failed.ok) {
        const error = new Error("sensitive info detection failed, so the scan is incomplete", {
          cause: failed.error,
        });
        error.name = "SensitiveInfoIncompleteScanError";
        throw Object.assign(error, { denied });
      }

      return { allowed, denied };
    },
  };
}
