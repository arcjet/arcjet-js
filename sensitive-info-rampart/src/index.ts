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

import { fromAnalyzeEntity, rampartEntities, toAnalyzeEntity } from "./entities.js";
import { createModelRunner } from "./model.js";
import type { ModelOptions, ModelRunner } from "./model.js";
import { creditCardRecognizer, defaultRecognizers, runRecognizers } from "./recognizers.js";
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
   * These handle structured, validatable types — email addresses, URLs, IP
   * addresses, and SSNs — which are more reliable with patterns than with the
   * model. They are also the supported extension point for custom detection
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

/** Entity types Rampart and the SDK know. */
const builtInTypes: ReadonlySet<string> = new Set(rampartEntities);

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
 *
 * Detected by Arcjet's card detection in `@arcjet/analyze`, the same as the
 * default backend, or by {@linkcode creditCardRecognizer} if that fails; card
 * labels from recognizers and the model are ignored:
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

      const [modelSpans, recognizerSpans, cardScan] = await Promise.all([
        runModel(value),
        Promise.resolve(runRecognizers(value, recognizers)),
        detectCardNumbers(context, value).then(
          (spans) => ({ spans, error: undefined }),
          (error: unknown) => ({ spans: [], error }),
        ),
      ]);
      // Without the card scan, the deprecated recognizer finds what cards it
      // can. It misses layouts Arcjet's card detection finds, so what it
      // finds is denied but finding nothing proves nothing (below).
      let cardSpans: DetectedSpan[] = cardScan.spans;
      if (typeof cardScan.error !== "undefined") {
        context.log.warn(
          "card detection failed, so card numbers were found with the built-in recognizer instead",
        );
        cardSpans = creditCardRecognizer(value);
      }

      // Card numbers come from Arcjet's card detection alone, the same
      // definition the default backend and the server use, so the model's own
      // card labels, and a recognizer's, are ignored. Cards are kept apart from the merge, where a
      // longer overlapping span would otherwise replace them, and a span that
      // lies within a card names the same digits, so it is dropped.
      // Recognizers take precedence over the model on overlapping text.
      // A fallback card is added but suppresses nothing: the recognizer is
      // weaker than card detection, so it must not erase another finding.
      const withinCard = (span: DetectedSpan) =>
        typeof cardScan.error === "undefined" &&
        cardSpans.some((card) => card.start <= span.start && span.end <= card.end);
      const merged = [
        ...cardSpans,
        ...mergeSpans([
          recognizerSpans.filter((span) => span.type !== "CREDIT_CARD_NUMBER" && !withinCard(span)),
          modelSpans.filter((span) => span.type !== "CREDIT_CARD_NUMBER" && !withinCard(span)),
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

      // A failed card scan with nothing denied is not a clean result when
      // cards would be denied: report the failure instead.
      const cardsDenied = denyListed
        ? listed.has("CREDIT_CARD_NUMBER")
        : !listed.has("CREDIT_CARD_NUMBER");
      // Only a denial of a built-in or listed type counts: another can be
      // dropped downstream.
      const enforced = denied.some((entity) => {
        const type = fromAnalyzeEntity(entity.identifiedType);
        return builtInTypes.has(type) || listed.has(type);
      });
      if (typeof cardScan.error !== "undefined" && !enforced && cardsDenied) {
        throw cardScan.error;
      }

      return { allowed, denied };
    },
  };
}
