/* oxlint-disable import/max-dependencies -- The RPC client composes request concerns. */
/**
 * Guard RPC client for `@arcjet/guard`.
 *
 * Converts SDK rule objects to proto, calls the Guard RPC, and converts
 * the response back to SDK types.
 *
 * @packageDocumentation
 */

import { Logger } from "@arcjet/logger";
import { create } from "@bufbuild/protobuf";
import {
  Code,
  ConnectError,
  type Transport,
  createClient as createConnectClient,
} from "@connectrpc/connect";

import { labelProblem } from "./agents/label.ts";
import {
  createCaptureDelivery,
  type CaptureDeliveryOptions,
  type WaitUntil,
} from "./capture-delivery.ts";
import {
  ruleToProto,
  decisionFromProto,
  decisionMembers,
  hasLocalLiveDenial,
  type SensitiveInfoLimitLogger,
} from "./convert.ts";
import {
  createDiagnosticHandler,
  symbolArcjetDiagnostics,
  type DiagnosticHandler,
  type DiagnosticLogger,
} from "./diagnostics.ts";
import {
  type ArcjetMetadata,
  type LocalWarning,
  encodeMetadata,
  enforceMetadataBudget,
} from "./metadata.ts";
import {
  DecideService,
  type CaptureEvent,
  CaptureEventSchema,
  CaptureRequestSchema,
  GuardRequestSchema,
  GuardConclusion,
  GuardDecisionSchema,
  GuardPolicyEvaluationSchema,
  GuardPolicyRuleResultSchema,
  GuardPolicyStatus,
  GuardReason,
  GuardRuleExecution,
  GuardRuleMode,
  GuardRuleSource,
  type GuardRequest,
  type GuardResponse,
  GuardResponseSchema,
  WarningSchema,
} from "./proto/proto/decide/v2/decide_pb.js";
import { policyCapabilities, type PreparedPolicy, RemotePolicyRuntime } from "./remote-policy.ts";
import { validateSensitiveInfoBackendLimit } from "./rules.ts";
import { symbolArcjetInternal } from "./symbol.ts";
import type {
  CaptureOptions,
  Decision,
  GuardOptions,
  InternalDecision,
  InternalResult,
  RuleWithInput,
  SensitiveInfoBackend,
  Warning,
} from "./types.ts";
import { userAgent as defaultUserAgent } from "./version.ts";

/**
 * The `source` set on every event this SDK produces from an explicit
 * `capture()` call, recording where the event came from.
 *
 * An open string on the wire rather than an enum, because the set of producers
 * isn't fixed — a future span-conversion path sends `"otlp"`. The server never
 * substitutes a default, so an SDK that sends nothing leaves the origin
 * unknown, which is deliberately distinct from `"sdk"`.
 */
const CAPTURE_SOURCE_SDK = "sdk";

/**
 * Deadline for a `guard()` call when `timeoutSeconds` is not set.
 *
 * Sized for model-backed rules. Deadline expiry denies with an error result.
 */
const DEFAULT_TIMEOUT_MS = 2000;

/** Options for creating a guard client. */
export interface GuardClientOptions {
  /** Arcjet key. */
  key: string;
  /** Connect RPC transport. */
  transport: Transport;
  /** User-agent product token (e.g. `"arcjet-guard-js/0.1.0"`). */
  userAgent?: string;
  /** Local diagnostics sink. */
  logger?: DiagnosticLogger;
  /** Alternative local sensitive-info backend for remotely configured policies. */
  sensitiveInfoBackend?: SensitiveInfoBackend;
  /** @internal Capture delivery controls used by deterministic tests. */
  captureDelivery?: Omit<CaptureDeliveryOptions, "send" | "diagnose">;
}

/**
 * Create a guard client that calls the Guard and Capture RPCs.
 *
 * The client can be shared across requests.
 */
export function createGuardClient(options: GuardClientOptions): {
  guard(opts: GuardOptions): Promise<Decision>;
  capture(opts: CaptureOptions): void;
  flush(timeoutMs?: number): Promise<void>;
  /** @internal The client's diagnostics channel, for the registry. */
  [symbolArcjetDiagnostics]: DiagnosticHandler;
} {
  const { key, transport, userAgent = defaultUserAgent() } = options;

  validateSensitiveInfoBackendLimit(
    options.sensitiveInfoBackend,
    "`sensitiveInfoBackend.maxInputChars`",
  );

  // Warns once per sensitive-info input denied for exceeding the backend's
  // `maxInputChars`, and once per client for a project key. Uses the caller's
  // logger when given, else an `@arcjet/logger` built on first use. Logging is
  // observational, so a throwing logger must not turn a local denial into a
  // conversion failure.
  let limitSink: DiagnosticLogger | undefined;
  const limitLog: SensitiveInfoLimitLogger = {
    warn(message: string): void {
      try {
        limitSink ??= options.logger ?? new Logger({ level: "warn" });
        limitSink.warn(message);
      } catch {
        // Ignore: see above.
      }
    },
  };

  // Project keys suit `capture()`, but `guard()` should use an actor key, so
  // the warning waits for the first `guard()` call.
  // JavaScript callers can pass an unset environment variable, which must not
  // throw here.
  let warnProjectKey =
    typeof key === "string" && key.trim().toLowerCase().startsWith("aj_prj_key_");

  const client = createConnectClient(DecideService, transport);
  const remotePolicy = new RemotePolicyRuntime(
    key,
    userAgent,
    (request, callOptions) => client.getGuardPolicy(request, callOptions),
    options.sensitiveInfoBackend,
    limitLog,
  );
  // Spread rather than `{ logger: options.logger }`: under
  // `exactOptionalPropertyTypes` an explicit `undefined` is not assignable to an
  // optional property.
  const diagnose = createDiagnosticHandler(
    options.logger === undefined ? {} : { logger: options.logger },
  );
  const delivery = createCaptureDelivery({
    ...options.captureDelivery,
    diagnose,
    async send(events, signal): Promise<void> {
      const captureRequest = create(CaptureRequestSchema, {
        userAgent,
        sentAtUnixMs: BigInt(Date.now()),
        events: [...events],
      });
      await client.capture(captureRequest, {
        headers: { Authorization: `Bearer ${key}` },
        timeoutMs: 1000,
        signal,
      });
    },
  });

  return {
    /**
     * Evaluate a set of guard rules and return a decision.
     *
     */
    async guard(opts: GuardOptions): Promise<Decision> {
      // Always contact the service, including for an empty submission list:
      // remote policies can apply without any SDK rules.
      opts.signal?.throwIfAborted();

      if (warnProjectKey) {
        warnProjectKey = false;
        limitLog.warn(
          "Arcjet `key` is a project key (aj_prj_key_), so Guard policies don't apply and decisions aren't tied to an actor. Use an actor key (ajkey_) for `guard()`. See https://docs.arcjet.com/keys",
        );
      }

      // Metadata keys the SDK could not encode. These are reported to the server
      // as untrusted `local_warnings` and surfaced on `decision.warnings`. The
      // envelope is encoded up front so its warnings survive a local rule
      // failure; rule conversion contributes the rest below.
      const requestMetadata = encodeMetadata(opts.metadata);
      const warnings: LocalWarning[] = [];

      const startMs = performance.now();

      let preparedPolicy: PreparedPolicy;
      try {
        // Prepare remote LOCAL policy inputs before touching SDK-supplied rules.
        // A LIVE local denial must prevent conversion and strip every
        // plaintext-bearing field before the privacy-safe Guard checkpoint.
        preparedPolicy = await remotePolicy.prepare(opts.label, opts.inputs, opts.signal);
      } catch (cause: unknown) {
        opts.signal?.throwIfAborted();
        const message = cause instanceof Error ? cause.message : "Policy input preparation failed";
        return createUnavailableDecision(message, toWarnings(requestMetadata.localWarnings));
      }
      let sanitizePolicyInputs = preparedPolicy.sanitizeInputs;

      const timeoutMs =
        opts.timeoutSeconds !== undefined && opts.timeoutSeconds !== 0
          ? opts.timeoutSeconds * 1000
          : DEFAULT_TIMEOUT_MS;

      const callOptions: {
        headers: Record<string, string>;
        timeoutMs: number;
        signal?: AbortSignal;
      } = {
        headers: { Authorization: `Bearer ${key}` },
        timeoutMs: timeoutMs,
      };

      if (opts.signal) {
        callOptions.signal = opts.signal;
      }

      if (preparedPolicy.deniedLocally) {
        warnings.push(
          ...requestMetadata.localWarnings,
          ...enforceMetadataBudget([requestMetadata.metadataJson]),
        );
        const localPolicyWarnings = toWarnings(warnings);
        const guardRequest = create(GuardRequestSchema, {
          userAgent,
          localEvalDurationMs: BigInt(Math.round(performance.now() - startMs)),
          sentAtUnixMs: BigInt(Date.now()),
          label: opts.label,
          metadataJson: requestMetadata.metadataJson,
          localWarnings: warnings.map((warning) => create(WarningSchema, warning)),
          correlationId: opts.correlationId ?? "",
          ...(opts.actor !== undefined && { actor: opts.actor }),
          policyInputs: localPolicyInputs(preparedPolicy),
          localPolicyRevision: preparedPolicy.revision,
          localPolicyResults: preparedPolicy.results,
          policyCapabilities,
        });
        try {
          const response = await client.guard(guardRequest, callOptions);
          return decisionFromPrivacySafeResponse(response, preparedPolicy, [], localPolicyWarnings);
        } catch {
          opts.signal?.throwIfAborted();
          return localPolicyDenial(preparedPolicy, localPolicyWarnings);
        }
      }

      let protoRules;
      try {
        // Rules convert concurrently, so each one collects into its own array and
        // they are flattened in rule order afterwards. Pushing into one shared
        // array would order warnings by whichever conversion finished first.
        const converted = await Promise.all(
          (opts.rules ?? []).map(async function (rule: RuleWithInput, ruleIndex: number) {
            const ruleWarnings: LocalWarning[] = [];
            const submission = await ruleToProto(rule, opts.signal, {
              ruleIndex,
              warningsOut: ruleWarnings,
              log: limitLog,
            });
            return { submission, warnings: ruleWarnings };
          }),
        );
        protoRules = converted.map(function (entry) {
          return entry.submission;
        });
        warnings.push(
          ...converted.flatMap(function (entry) {
            return entry.warnings;
          }),
        );
      } catch (cause: unknown) {
        opts.signal?.throwIfAborted();
        const message = cause instanceof Error ? cause.message : "Local rule evaluation failed";
        return createUnavailableDecision(message, toWarnings(requestMetadata.localWarnings));
      }

      opts.signal?.throwIfAborted();

      const localEvalDurationMs = BigInt(Math.round(performance.now() - startMs));
      const sentAtUnixMs = BigInt(Date.now());

      // Trim to the SDK ceiling across every metadata map on the request — the
      // envelope plus one per rule — so an oversized blob cannot push the request
      // past the 1 MiB protocol limit and get it rejected. A rejected request is
      // an error denial, which would let metadata affect the decision.
      warnings.push(
        ...requestMetadata.localWarnings,
        ...enforceMetadataBudget([
          requestMetadata.metadataJson,
          ...protoRules.map(function (rule) {
            return rule.metadataJson;
          }),
        ]),
      );

      const guardRequest = create(GuardRequestSchema, {
        userAgent,
        localEvalDurationMs,
        sentAtUnixMs,
        label: opts.label,
        metadataJson: requestMetadata.metadataJson,
        localWarnings: warnings.map((warning) => create(WarningSchema, warning)),
        ruleSubmissions: protoRules,
        correlationId: opts.correlationId ?? "",
        ...(opts.actor !== undefined && { actor: opts.actor }),
        policyInputs: sanitizePolicyInputs
          ? localPolicyInputs(preparedPolicy)
          : preparedPolicy.inputs,
        localPolicyRevision: preparedPolicy.revision,
        localPolicyResults: preparedPolicy.results,
        policyCapabilities,
      });

      let response: GuardResponse;
      try {
        response = await client.guard(guardRequest, callOptions);
        const policyEvaluation = response.decision?.policyEvaluation;
        const shouldRefresh =
          opts.inputs !== undefined &&
          Object.values(opts.inputs).some((input) => input.exposure === "LOCAL") &&
          (policyEvaluation?.refreshRequired === true ||
            (preparedPolicy.revision !== "" &&
              policyEvaluation?.revision !== "" &&
              policyEvaluation?.revision !== preparedPolicy.revision));
        if (shouldRefresh) {
          preparedPolicy = await remotePolicy.prepare(opts.label, opts.inputs, opts.signal, true);
          sanitizePolicyInputs ||= preparedPolicy.sanitizeInputs;
          guardRequest.policyInputs = sanitizePolicyInputs
            ? localPolicyInputs(preparedPolicy)
            : preparedPolicy.inputs;
          guardRequest.localPolicyRevision = preparedPolicy.revision;
          guardRequest.localPolicyResults = preparedPolicy.results;
          if (preparedPolicy.deniedLocally) {
            try {
              response = await client.guard(guardRequest, callOptions);
              return decisionFromPrivacySafeResponse(
                response,
                preparedPolicy,
                opts.rules ?? [],
                toWarnings(warnings),
              );
            } catch {
              opts.signal?.throwIfAborted();
              return localPolicyDenial(preparedPolicy, toWarnings(warnings));
            }
          }
          response = await client.guard(guardRequest, callOptions);
        }
      } catch (cause: unknown) {
        opts.signal?.throwIfAborted();

        const message =
          cause instanceof ConnectError
            ? `[${cause.code}] ${cause.message}`
            : cause instanceof Error
              ? cause.message
              : "Unknown error";
        const transient =
          !(cause instanceof ConnectError) ||
          cause.code === Code.Unavailable ||
          cause.code === Code.DeadlineExceeded ||
          cause.code === Code.Internal ||
          cause.code === Code.Unknown;
        return createUnavailableDecision(
          message,
          toWarnings(warnings),
          transient && !hasLocalLiveDenial(guardRequest.ruleSubmissions),
        );
      }

      opts.signal?.throwIfAborted();

      try {
        return decisionFromProto(
          response,
          opts.rules ?? [],
          toWarnings(warnings),
          guardRequest.ruleSubmissions,
        );
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Failed to parse server response";
        return createUnavailableDecision(
          message,
          toWarnings(warnings),
          !hasLocalLiveDenial(guardRequest.ruleSubmissions),
        );
      }
    },

    /** Record a fact about what the application did. */
    capture(opts: CaptureOptions): void {
      // Capture is a never-throw, best-effort API. Plain JavaScript callers can
      // bypass the TypeScript types, and proxies/getters can throw while values
      // are inspected, so the entire normalization path stays inside this
      // boundary.
      try {
        const event = normalizeCaptureEvent(opts, diagnose);
        if (event === undefined) {
          return;
        }

        // Read outside the normalization above so a throwing getter costs the
        // delivery hint rather than the whole event.
        delivery.capture(event, readWaitUntil(opts));
      } catch {
        diagnose({
          code: "AJ3000",
          message: "Capture input was invalid; the event was dropped",
          count: 1,
        });
      }
    },

    /** Drain buffered capture events within a deadline. */
    async flush(timeoutMs?: number): Promise<void> {
      await delivery.flush(timeoutMs);
      // Release counts the diagnostics channel is holding back. Without this a
      // burst of drops that stops reports only its first event.
      diagnose.drain();
    },

    [symbolArcjetDiagnostics]: diagnose,
  };
}

/**
 * Build the wire event for a `capture()` call, reporting anything dropped.
 *
 * Shared by the real client and the test client so a test asserts against the
 * event that would actually have been sent — same validation, same metadata
 * encoding, same warnings — rather than against the caller's raw input. A test
 * client that recorded the input instead would pass on a `capture()` the real
 * client drops.
 *
 * Returns `undefined` when the event is unusable, having already diagnosed it.
 * Never throws: the whole path runs inside the boundary, because plain
 * JavaScript callers can bypass the types and getters can throw while values
 * are read.
 *
 * @internal Not part of the public API. Unreachable outside the package: the
 * `exports` map lists no path that resolves here.
 */
export function normalizeCaptureEvent(
  value: unknown,
  diagnose: DiagnosticHandler,
): CaptureEvent | undefined {
  try {
    const normalized = normalizeCaptureOptions(value);
    if (normalized === undefined) {
      diagnose({
        code: "AJ3000",
        message: "Capture input was invalid; the event was dropped",
        count: 1,
      });
      return;
    }

    const occurredAtUnixMs =
      normalized.occurredAt === undefined
        ? BigInt(Date.now())
        : BigInt(normalized.occurredAt.getTime());
    const encoded = encodeMetadata(normalized.metadata);
    const labelIssue = labelProblem(normalized.action);
    const warnings = [
      ...normalized.localWarnings,
      ...encoded.localWarnings,
      ...enforceMetadataBudget([encoded.metadataJson]),
      ...(labelIssue === undefined ? [] : [captureLabelInvalid(labelIssue)]),
    ];
    for (const warning of warnings) {
      diagnose(warning);
    }

    return create(CaptureEventSchema, {
      occurredAtUnixMs,
      correlationId: normalized.correlationId ?? "",
      decisionId: normalized.decisionId ?? "",
      action: normalized.action,
      metadataJson: encoded.metadataJson,
      localWarnings: warnings.map((warning) => create(WarningSchema, warning)),
      // Where the event came from. This is the explicit-call path, so it is
      // always "sdk"; a future span-conversion path sets "otlp". Not a caller
      // option on purpose — the producer decides, not the caller.
      //
      // The server never defaults this, so sending nothing would leave the
      // event's origin unknown rather than merely unstated.
      source: CAPTURE_SOURCE_SDK,
    });
  } catch {
    diagnose({
      code: "AJ3000",
      message: "Capture input was invalid; the event was dropped",
      count: 1,
    });
    return undefined;
  }
}

/**
 * Normalize a capture envelope without letting one invalid optional field drop
 * the whole event.
 *
 * Metadata values are validated by `encodeMetadata`: a value that cannot be
 * represented as JSON drops only that key and becomes a per-event warning.
 */
function normalizeCaptureOptions(value: unknown):
  | {
      action: string;
      correlationId?: string;
      decisionId?: string;
      occurredAt?: Date;
      metadata?: ArcjetMetadata;
      localWarnings: LocalWarning[];
    }
  | undefined {
  if (!isPlainObject(value)) {
    return;
  }

  const action = readProperty(value, "action");
  if (!action.ok || typeof action.value !== "string" || action.value.length === 0) {
    return;
  }

  const normalized: {
    action: string;
    correlationId?: string;
    decisionId?: string;
    occurredAt?: Date;
    metadata?: ArcjetMetadata;
    localWarnings: LocalWarning[];
  } = {
    action: action.value,
    localWarnings: [],
  };

  const correlationId = readProperty(value, "correlationId");
  if (correlationId.ok && typeof correlationId.value === "string") {
    normalized.correlationId = correlationId.value;
  } else if (!correlationId.ok || correlationId.value !== undefined) {
    normalized.localWarnings.push(captureOptionDropped("correlationId"));
  }

  const decisionId = readProperty(value, "decisionId");
  if (decisionId.ok && typeof decisionId.value === "string") {
    normalized.decisionId = decisionId.value;
  } else if (!decisionId.ok || decisionId.value !== undefined) {
    normalized.localWarnings.push(captureOptionDropped("decisionId"));
  }

  const occurredAt = readProperty(value, "occurredAt");
  // Pre-epoch dates are rejected because the wire field is unsigned: a negative
  // millisecond value can't be represented and would wrap to an enormous
  // timestamp. Dropping the field and warning beats sending a wrong one.
  if (
    occurredAt.ok &&
    occurredAt.value instanceof Date &&
    Number.isFinite(occurredAt.value.getTime()) &&
    occurredAt.value.getTime() >= 0
  ) {
    normalized.occurredAt = occurredAt.value;
  } else if (!occurredAt.ok || occurredAt.value !== undefined) {
    normalized.localWarnings.push(captureOptionDropped("occurredAt"));
  }

  const metadata = readProperty(value, "metadata");
  if (metadata.ok && isPlainObject(metadata.value)) {
    normalized.metadata = metadata.value;
  } else if (!metadata.ok || metadata.value !== undefined) {
    normalized.localWarnings.push(captureOptionDropped("metadata"));
  }

  return normalized;
}

/** Read one capture option without allowing a throwing getter to hide siblings. */
function readProperty(
  value: Record<string, unknown>,
  property: string,
): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: value[property] };
  } catch {
    return { ok: false };
  }
}

/**
 * Read a caller-supplied `waitUntil` without trusting the input.
 *
 * A missing or non-callable value is treated as absent rather than warned
 * about. Unlike the fields that reach the server, this one only selects a
 * delivery path, and falling back to batching is what omitting it does anyway.
 */
function readWaitUntil(opts: unknown): WaitUntil | undefined {
  if (!isPlainObject(opts)) {
    return undefined;
  }
  const waitUntil = readProperty(opts, "waitUntil");
  if (waitUntil.ok && isWaitUntil(waitUntil.value)) {
    return waitUntil.value;
  }
  return undefined;
}

/**
 * Whether a value can be called as a `waitUntil` hook.
 *
 * A predicate rather than an assertion: narrowing `unknown` to a function type
 * is all we can check at runtime, and writing it as a guard keeps the claim
 * where the check is instead of asserting past it at the call site.
 */
function isWaitUntil(value: unknown): value is WaitUntil {
  return typeof value === "function";
}

/**
 * Describe a capture action the service will not match to a policy.
 *
 * A capture has no response to carry `AJ1023` back, so the client-side check is
 * the only signal available here. It warns and still sends the action as
 * written: a capture records what the application did, and there is nothing to
 * fail closed on.
 */
function captureLabelInvalid(problem: string): LocalWarning {
  return {
    code: "AJ1023",
    message: `capture.action is invalid (${problem}); no policy will match it`,
  };
}

/** Describe an optional capture field dropped by client-side normalization. */
function captureOptionDropped(property: string): LocalWarning {
  return {
    code: "AJ1001",
    message: `capture.${property} was invalid and was dropped by the SDK`,
  };
}

/** Whether a value is a plain object whose properties can be inspected. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

/** Convert SDK validation warnings to the public warning shape. */
function toWarnings(localWarnings: readonly LocalWarning[]): readonly Warning[] {
  return localWarnings.map((warning) => ({
    code: warning.code,
    message: warning.message,
  }));
}

/**
 * Deny when the client cannot obtain a Guard decision. The rule result keeps
 * the original error available to callers and adapters.
 *
 * @internal Not part of the public API. Unreachable outside the package: the
 * `exports` map lists no path that resolves here.
 */
export function createUnavailableDecision(
  message: string,
  warnings: readonly Warning[] = [],
  overridableUnavailable = false,
): Decision {
  const errorResult: InternalResult = {
    conclusion: "ALLOW",
    reason: "ERROR",
    type: "RULE_ERROR",
    warnings: [],
    message,
    code: "TRANSPORT_ERROR",
    [symbolArcjetInternal]: { configId: "", inputId: "" },
  };
  const results = [errorResult];
  const d: InternalDecision = {
    conclusion: "DENY" as const,
    reason: "ERROR",
    id: "",
    results,
    // A transport failure is an error (the request could not be processed) and
    // is carried as the error result above, not a warning. `warnings` holds only
    // client-side metadata drops, which are independent of the failure.
    ...decisionMembers("DENY", results, warnings),
    [symbolArcjetInternal]: { results, overridableUnavailable },
  };
  return d;
}

function localPolicyDenial(preparedPolicy: PreparedPolicy, warnings: readonly Warning[]): Decision {
  const policyRuleResults = preparedPolicy.results.map((result) =>
    create(GuardPolicyRuleResultSchema, {
      policyId: result.policyId,
      policyRevision: result.policyRevision,
      ruleId: result.ruleId,
      type: result.type,
      mode: preparedPolicy.resultModes[result.ruleId] ?? GuardRuleMode.LIVE,
      execution: GuardRuleExecution.SDK,
      source: GuardRuleSource.REMOTE,
      result: result.result,
    }),
  );
  return decisionFromProto(
    create(GuardResponseSchema, {
      decision: create(GuardDecisionSchema, {
        // No Guard RPC occurred, so there is no server decision to correlate.
        id: "",
        conclusion: GuardConclusion.DENY,
        reason: GuardReason.SENSITIVE_INFO,
        policyEvaluation: create(GuardPolicyEvaluationSchema, {
          revision: preparedPolicy.revision,
          status: GuardPolicyStatus.APPLIED,
        }),
        policyRuleResults,
      }),
    }),
    [],
    warnings,
  );
}

function localPolicyInputs(preparedPolicy: PreparedPolicy): GuardRequest["policyInputs"] {
  return Object.fromEntries(
    Object.entries(preparedPolicy.inputs).filter(
      ([, input]) => input.representation.case === "local",
    ),
  );
}

function decisionFromPrivacySafeResponse(
  response: GuardResponse,
  preparedPolicy: PreparedPolicy,
  rules: readonly RuleWithInput[],
  warnings: readonly Warning[],
): Decision {
  if (response.decision?.conclusion !== GuardConclusion.DENY || response.decision.id.length === 0) {
    return localPolicyDenial(preparedPolicy, warnings);
  }
  return decisionFromProto(response, rules, warnings);
}
