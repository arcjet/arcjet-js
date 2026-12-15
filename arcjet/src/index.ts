import * as analyze from "@arcjet/analyze";
import type {
  AnalyzeRequest,
  DetectedSensitiveInfoEntity,
  DetectSensitiveInfoFunction,
  SensitiveInfoEntities,
  SensitiveInfoEntity,
  SensitiveInfoResult,
  BotConfig,
  EmailValidationConfig,
} from "@arcjet/analyze";
import { type Cache, MemoryCache } from "@arcjet/cache";
import * as duration from "@arcjet/duration";
import { ArcjetHeaders } from "@arcjet/headers";
import type {
  ArcjetCacheEntry,
  ArcjetContext,
  ArcjetEmailRule,
  ArcjetBotRule,
  ArcjetFilterRule,
  ArcjetPromptInjectionDetectionRule,
  ArcjetRule,
  ArcjetMetadata,
  ArcjetMode,
  ArcjetRequestDetails,
  ArcjetTokenBucketRateLimitRule,
  ArcjetFixedWindowRateLimitRule,
  ArcjetSlidingWindowRateLimitRule,
  ArcjetShieldRule,
  ArcjetLogger,
  ArcjetSensitiveInfoRule,
  ArcjetIdentifiedEntity,
  ArcjetWellKnownBot,
  ArcjetBotCategory,
  ArcjetEmailType,
  ArcjetSensitiveInfoType,
  ArcjetRateLimitRule,
} from "@arcjet/protocol";
import {
  ArcjetBotReason,
  ArcjetEmailReason,
  ArcjetErrorReason,
  ArcjetReason,
  ArcjetRuleResult,
  ArcjetSensitiveInfoReason,
  ArcjetDecision,
  ArcjetDenyDecision,
  ArcjetErrorDecision,
  ArcjetShieldReason,
  ArcjetFilterReason,
  ArcjetPromptInjectionReason,
  ArcjetRateLimitReason,
  botCategories,
} from "@arcjet/protocol";
import type { Client } from "@arcjet/protocol/client.js";
import { signedBots } from "@arcjet/protocol/well-known-bots.js";
import { runtime } from "@arcjet/runtime";
import * as hasher from "@arcjet/stable-hash";

export * from "@arcjet/protocol";

function assert(condition: boolean, msg: string): asserts condition {
  if (!condition) {
    throw new Error(msg);
  }
}

function errorMessage(err: unknown): string {
  if (err) {
    if (typeof err === "string") {
      return err;
    }

    if (typeof err === "object" && "message" in err && typeof err.message === "string") {
      return err.message;
    }
  }

  return "Unknown problem";
}

/**
 * Check whether an error is `WasmUnavailableError` from `@arcjet/analyze`.
 *
 * Compares `code` rather than using `instanceof` so it also works when more
 * than one copy of `@arcjet/analyze` is installed.
 *
 * @param error
 *   Error.
 * @returns
 *   Whether WebAssembly is unavailable in this runtime.
 */
function isWasmUnavailableError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "WASM_UNAVAILABLE";
}

/**
 * Await an `@arcjet/analyze` call, resolving to `undefined` when WebAssembly
 * is unavailable in this runtime. Any other error is rethrown.
 *
 * @param analysis
 *   Pending analysis.
 * @returns
 *   Promise for the result, or `undefined` without WebAssembly.
 */
async function unlessWasmUnavailable<T>(analysis: Promise<T>): Promise<T | undefined> {
  try {
    return await analysis;
  } catch (error) {
    if (isWasmUnavailableError(error)) {
      return undefined;
    }

    throw error;
  }
}

/**
 * Build the result of a rule that could not run locally because WebAssembly
 * is unavailable, but that Decide also evaluates.
 *
 * Decide's result is authoritative for these rules, so the local result is
 * `NOT_RUN` rather than `ERROR`: nothing has failed that Decide does not
 * cover. See the ADR `2026-11-05-js-sdk-surfaces-wasm-unavailable-instead-of-soft-allowing`.
 *
 * @param ruleId
 *   Rule ID.
 * @param fingerprint
 *   Fingerprint.
 * @param reason
 *   Empty reason of the rule's type.
 * @returns
 *   Rule result.
 */
function deferredToDecide(
  ruleId: string,
  fingerprint: string,
  reason: ArcjetReason,
): ArcjetRuleResult {
  return new ArcjetRuleResult({
    ruleId,
    fingerprint,
    ttl: 0,
    state: "NOT_RUN",
    conclusion: "ALLOW",
    reason,
  });
}

/**
 * Rule types whose local ERROR results `protect()` adds to Decide's decision.
 *
 * Decide never evaluates `SENSITIVE_INFO` (the body never leaves the process),
 * so a local failure is otherwise invisible. Decide evaluates `FILTER` but
 * never sees `filterLocal`, so a local filter failure is surfaced too. Without
 * WebAssembly, a filter that does not need `filterLocal` defers to Decide
 * instead of returning ERROR.
 */
const localErrorRuleTypes: ReadonlySet<string> = new Set(["SENSITIVE_INFO", "FILTER"]);

/**
 * Whether a missing-WebAssembly warning was logged in this process.
 */
let warnedWasmUnavailable = false;

/**
 * Wrap a cache so that an empty key is never read or written.
 *
 * The fingerprint is empty when no local fingerprint could be built, because
 * WebAssembly is unavailable. Every client would share that key, so a cached
 * DENY for one client would apply to all of them.
 *
 * @param cache
 *   Cache.
 * @returns
 *   Cache that ignores empty keys.
 */
function skipEmptyKeys<T>(cache: Cache<T>): Cache<T> {
  return {
    async get(namespace, key) {
      return key === "" ? [undefined, 0] : cache.get(namespace, key);
    },
    set(namespace, key, value, ttl) {
      if (key !== "") {
        cache.set(namespace, key, value, ttl);
      }
    },
  };
}

/**
 * Add the local ERROR results that Decide cannot know about to its decision.
 *
 * Decide receives rule configs, not local results. A rule it never evaluates
 * (such as `sensitiveInfo`) comes back `NOT_RUN`, so without this step a local
 * failure would be dropped and the caller would see a plain ALLOW.
 *
 * A Decide DENY or CHALLENGE stands. An ALLOW becomes an ERROR decision when a
 * LIVE rule failed, which still fails open (`isAllowed()` is `true`).
 *
 * @param decision
 *   Decision from Decide.
 * @param rules
 *   Rules sent to Decide, in order.
 * @param results
 *   Local results, index-aligned with `rules`.
 * @returns
 *   Decision.
 */
function withLocalErrors(
  decision: ArcjetDecision,
  rules: ReadonlyArray<ArcjetRule>,
  results: ReadonlyArray<ArcjetRuleResult>,
): ArcjetDecision {
  // Decide prepends remote rules, so the SDK's rules are the last results.
  const offset = decision.results.length - rules.length;
  const merged = [...decision.results];
  let mergedCount = 0;
  let liveError: { rule: ArcjetRule; result: ArcjetRuleResult } | undefined;

  for (const [idx, result] of results.entries()) {
    const rule = rules[idx];
    if (result.conclusion !== "ERROR" || !localErrorRuleTypes.has(rule.type)) {
      continue;
    }

    // Replace Decide's `NOT_RUN` for this rule; keep any result it computed.
    const target = offset + idx;
    if (offset >= 0 && merged[target].state === "NOT_RUN") {
      merged[target] = result;
    } else {
      merged.push(result);
    }
    mergedCount += 1;

    if (rule.mode === "LIVE" && typeof liveError === "undefined") {
      liveError = { rule, result };
    }
  }

  if (mergedCount === 0) {
    return decision;
  }

  if (typeof liveError !== "undefined" && decision.conclusion === "ALLOW") {
    const { reason } = liveError.result;
    return new ArcjetErrorDecision({
      id: decision.id,
      ttl: 0,
      ip: decision.ip,
      reason: reason.isError()
        ? reason
        : new ArcjetErrorReason(`${liveError.rule.type} rule failed to run`),
      results: merged,
    });
  }

  decision.results = merged;
  return decision;
}

// Type helpers from https://github.com/sindresorhus/type-fest but adjusted for
// our use.
//
// Simplify:
// https://github.com/sindresorhus/type-fest/blob/964466c9d59c711da57a5297ad954c13132a0001/source/simplify.d.ts
// UnionToIntersection:
// https://github.com/sindresorhus/type-fest/blob/017bf38ebb52df37c297324d97bcc693ec22e920/source/union-to-intersection.d.ts
//
// Licensed: MIT License Copyright (c) Sindre Sorhus <sindresorhus@gmail.com>
// (https://sindresorhus.com)
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions: The above copyright
// notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
type Simplify<T> = { [KeyType in keyof T]: T[KeyType] } & {};
type UnionToIntersection<Union> =
  // `extends unknown` is always going to be the case and is used to convert the
  // `Union` into a [distributive conditional
  // type](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-2-8.html#distributive-conditional-types).
  (
    Union extends unknown
      ? // The union type is used as the only argument to a function since the union
        // of function arguments is an intersection.
        (distributedUnion: Union) => void
      : // This won't happen.
        never
  ) extends (
    // Infer the `Intersection` type since TypeScript represents the positional
    // arguments of unions of functions as an intersection of the union.
    mergedIntersection: infer Intersection,
  ) => void
    ? // The `& Union` is to allow indexing by the resulting type
      Intersection & Union
    : never;

/**
 * List of known fields on {@linkcode ArcjetRequest}.
 *
 * For unknown reasons this includes the `body` field.
 * It also includes the semi-known `email` field.
 */
const knownFields = [
  "ip",
  "method",
  "protocol",
  "host",
  "path",
  "rawPath",
  "headers",
  "body",
  "email",
  "cookies",
  "query",
  "correlationId",
  "metadata",
];

/**
 * Check if a field is an unknown field.
 *
 * This affects whether it is moved into `extra` on the {@linkcode ArcjetRequest}.
 *
 * @param key
 *   Field name.
 * @returns
 *   Whether the field is unknown.
 */
function isUnknownRequestProperty(key: string) {
  return !knownFields.includes(key);
}

/**
 * List of JSON fields on {@linkcode ArcjetRequest}.
 */
const jsonFields: ReadonlyArray<string> = ["filterLocal"];

/**
 * Check if a field is a known JSON field.
 *
 * This affects whether it is serialized as JSON.
 *
 * @param key
 *   Field name.
 * @returns
 *   Whether the field is a known JSON field.
 */
function isJsonRequestProperty(key: string) {
  return jsonFields.includes(key);
}

/**
 * Check if a value is a known Arcjet email validation type.
 *
 * @param type
 *   Value to check..
 * @returns
 *   Whether the value is a known Arcjet email validation type.
 */
function isEmailType(type: unknown): type is ArcjetEmailType {
  return (
    type === "FREE" ||
    type === "DISPOSABLE" ||
    type === "NO_MX_RECORDS" ||
    type === "NO_GRAVATAR" ||
    type === "INVALID"
  );
}

class Performance {
  log: ArcjetLogger;

  constructor(logger: ArcjetLogger) {
    this.log = logger;
  }

  // TODO(#2020): We should no-op this if loglevel is not `debug` to do less work
  measure(label: string) {
    const start = performance.now();
    return () => {
      const end = performance.now();
      const diff = end - start;
      this.log.debug("LATENCY %s: %sms", label, diff.toFixed(3));
    };
  }
}

/**
 * Turn an arbitrary value of an unknown field (one directly on an
 * {@linkcode ArcjetRequest}) into a string.
 *
 * This supports `boolean`, `number`, and `string` values.
 * Other values are serialized as `<unsupported value>`.
 *
 * These extra fields can be used for user-provided characteristics or as
 * fields requested by custom rules.
 * They are moved onto the `extra` and sent into WebAssembly or to the Arcjet
 * Cloud API.
 *
 * @param value
 *   Value.
 * @returns
 *   Serialized value.
 */
function toStringArbitrary(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number") {
    return `${value}`;
  }

  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }

  return "<unsupported value>";
}

/**
 * Turn a value of an unknown field (one directly on an
 * {@linkcode ArcjetRequest}) into a string,
 * with JSON capabilities.
 *
 * @param value
 *   Value.
 * @returns
 *   Serialized value.
 */
function toStringJson(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  // Other values are JSON-stringified.
  try {
    return JSON.stringify(value);
  } catch {
    // Ignore.
  }

  return "<unsupported value>";
}

// This is the Symbol that Vercel defines in their infrastructure to access the
// Context (where available). The Context can contain the `waitUntil` function.
// https://github.com/vercel/vercel/blob/930d7fb892dc26f240f2b950d963931c45e1e661/packages/functions/src/get-context.ts#L6
const SYMBOL_FOR_REQ_CONTEXT = Symbol.for("@vercel/request-context");

type WaitUntil = (promise: Promise<unknown>) => void;

function lookupWaitUntil(): WaitUntil | undefined {
  const fromSymbol: typeof globalThis & {
    [SYMBOL_FOR_REQ_CONTEXT]?: unknown;
  } = globalThis;
  if (
    typeof fromSymbol[SYMBOL_FOR_REQ_CONTEXT] === "object" &&
    fromSymbol[SYMBOL_FOR_REQ_CONTEXT] !== null &&
    "get" in fromSymbol[SYMBOL_FOR_REQ_CONTEXT] &&
    typeof fromSymbol[SYMBOL_FOR_REQ_CONTEXT].get === "function"
  ) {
    const vercelCtx = fromSymbol[SYMBOL_FOR_REQ_CONTEXT].get();
    if (
      typeof vercelCtx === "object" &&
      vercelCtx !== null &&
      "waitUntil" in vercelCtx &&
      typeof vercelCtx.waitUntil === "function"
    ) {
      return vercelCtx.waitUntil;
    }
  }
}

/**
 * Turn an SDK request into a request for `@arcjet/analyze`.
 *
 * In JavaScript more complex types are used.
 * For WebAssembly JSON compatibility is needed.
 *
 * Practically, this turns a request where `headers` is a `Headers` instance,
 * into the same request where `headers` is a plain object.
 *
 * @param request
 *   Request.
 * @returns
 *   Transformed request.
 */
function toAnalyzeRequest(request: ArcjetRequestDetails): AnalyzeRequest {
  const headers: Record<string, string> = {};
  if (typeof request.headers !== "undefined") {
    for (const [key, value] of request.headers.entries()) {
      headers[key] = value;
    }
  }

  // Correlation ID and metadata are deliberately excluded from the analyze
  // request so they never feed the fingerprint (and therefore the decision cache
  // key). Two requests that differ only by either must share state.
  const { correlationId, metadata, rawPath, ...rest } = request;
  void correlationId;
  void metadata;
  void rawPath;

  return {
    ...rest,
    headers,
  };
}

function extraProps<Props extends PlainObject>(
  details: ArcjetRequest<Props>,
): Record<string, string> {
  const extra: Map<string, string> = new Map();
  for (const [key, value] of Object.entries(details)) {
    if (isUnknownRequestProperty(key)) {
      const toString = isJsonRequestProperty(key) ? toStringJson : toStringArbitrary;
      extra.set(key, toString(value));
    }
  }
  return Object.fromEntries(extra.entries());
}

/**
 * Validate something.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not the expected type.
 */
type Validator = (path: string, value: unknown) => void;

/**
 * Validate a particular key in an interface.
 */
type ValidationSchema = {
  /**
   * Field.
   */
  key: PropertyKey;
  /**
   * Whether the field is required.
   */
  required: boolean;
  /**
   * Validator for the field.
   */
  validate: Validator;
};

interface ValidateInterfaceConfiguration {
  /**
   * Name of the interface being validated.
   */
  name: string;

  /**
   * Validations to perform.
   */
  validations: ReadonlyArray<ValidationSchema>;
}

/**
 * Validations for {@linkcode BotOptions}.
 */
const botValidations: ReadonlyArray<ValidationSchema> = [
  { key: "mode", required: false, validate: validateMode },
  { key: "allow", required: false, validate: validateBotEntityArray },
  { key: "deny", required: false, validate: validateBotEntityArray },
];

/**
 * Validations for {@linkcode SlidingWindowRateLimitOptions}.
 */
const slidingWindowValidations: ReadonlyArray<ValidationSchema> = [
  { key: "mode", required: false, validate: validateMode },
  {
    key: "characteristics",
    validate: validateCharacteristics,
    required: false,
  },
  { key: "max", required: true, validate: validateNumber },
  { key: "interval", required: true, validate: validateNumberOrString },
];

/**
 * Validations for {@linkcode EmailOptions}.
 */
const emailValidations: ReadonlyArray<ValidationSchema> = [
  { key: "mode", required: false, validate: validateMode },
  { key: "allow", required: false, validate: validateEmailTypes },
  { key: "deny", required: false, validate: validateEmailTypes },
  {
    key: "requireTopLevelDomain",
    required: false,
    validate: validateBoolean,
  },
  { key: "allowDomainLiteral", required: false, validate: validateBoolean },
];

/**
 * Validate an interface: an object of a particular shape.
 *
 * @template Type
 *   Type of the value object after validation.
 * @param value
 *   Thing to validate.
 * @param configuration
 *   Configuration.
 * @returns
 *   Nothing.
 */
function validateInterface(
  value: unknown,
  configuration: ValidateInterfaceConfiguration,
): undefined {
  const { name, validations } = configuration;

  if (value === null || typeof value !== "object") {
    throw new Error(`\`${name}\` options error: expected object`);
  }

  // Objects are indexable.
  const valueRecord = value as Record<PropertyKey, unknown>;

  for (const { key, validate, required } of validations) {
    if (required && !Object.hasOwn(valueRecord, key)) {
      throw new Error(`\`${name}\` options error: \`${String(key)}\` is required`);
    }

    const value = valueRecord[key];

    // The `required` flag is checked above, so these should only be validated
    // if the value is not undefined.
    if (typeof value !== "undefined") {
      try {
        validate(String(key), value);
      } catch (err) {
        // oxlint-disable-next-line eslint/preserve-caught-error
        throw new Error(`\`${name}\` options error: ${errorMessage(err)}`);
      }
    }
  }
}

/**
 * Validate an array.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not an array.
 */
function validateArray(path: string, value: unknown): asserts value is Array<unknown> {
  if (!Array.isArray(value)) {
    throw new Error(`invalid type for \`${path}\` - expected an array`);
  }
}

/**
 * Validate a boolean.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not a boolean.
 */
function validateBoolean(path: string, value: unknown): asserts value is boolean {
  if (typeof value !== "boolean") {
    throw new Error(`invalid type for \`${path}\` - expected boolean`);
  }
}

/**
 * Validate request details.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not request details.
 */
function validateDetails(value: unknown): asserts value is ArcjetRequestDetails {
  validateInterface(value, {
    name: "details",
    validations: [
      ...knownFields.map(function (key) {
        return {
          key,
          required:
            key !== "body" &&
            key !== "email" &&
            key !== "correlationId" &&
            key !== "metadata" &&
            key !== "rawPath",
          validate:
            key === "headers"
              ? validateHeaders
              : key === "metadata"
                ? validateMetadata
                : validateString,
        };
      }),
      {
        key: "extra",
        required: true,
        validate: validateStringRecord,
      },
    ],
  });
}

/**
 * Validate a headers interface.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not a headers interface.
 */
function validateHeaders(path: string, value: unknown): asserts value is Headers {
  if (value === null || typeof value !== "object") {
    throw new Error(`invalid value for \`${path}\` - expected headers object`);
  }

  // Some of the methods to check for.
  const methods: ReadonlyArray<string> = ["has", "get", "set"];
  const valueRecord = value as Record<PropertyKey, unknown>;

  for (const method of methods) {
    if (!(method in valueRecord) || typeof valueRecord[method] !== "function") {
      throw new Error(
        `invalid value for \`${path}\` - expected headers object with method \`${method}\``,
      );
    }
  }
}

/**
 * Validate a number or string.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When neither number nor string.
 */
function validateNumberOrString(path: string, value: unknown): asserts value is number | string {
  if (typeof value !== "number" && typeof value !== "string") {
    throw new Error(`invalid type for \`${path}\` - expected one of string, number`);
  }
}

/**
 * Validate a number.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not a number.
 */
function validateNumber(path: string, value: unknown): asserts value is number {
  if (typeof value !== "number") {
    throw new Error(`invalid type for \`${path}\` - expected number`);
  }
}

/**
 * Validate an array of string.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not an array of strings.
 */
function validateStringArray(path: string, value: unknown): asserts value is Array<string> {
  validateArray(path, value);

  for (const [index, subvalue] of value.entries()) {
    validateString(path + "[" + index + "]", subvalue);
  }
}

/** Validate the directory URL shape; Arcjet Cloud enforces fetch safety. */
function validateBotEntityArray(path: string, value: unknown): asserts value is Array<string> {
  validateStringArray(path, value);

  const prefix = "SIGNED_BOT:";
  const directoryPath = "/.well-known/http-message-signatures-directory";
  for (const [index, entity] of value.entries()) {
    if (entity !== "SIGNED_BOT" && !entity.startsWith(prefix)) continue;

    const directory = entity.slice(prefix.length);
    let valid = false;
    if (entity.startsWith(prefix)) {
      try {
        const parsed = new URL(directory);
        valid =
          parsed.protocol === "https:" &&
          parsed.pathname === directoryPath &&
          parsed.search === "" &&
          parsed.hash === "";
      } catch {
        // Invalid URL syntax is reported with the same error as an invalid directory path.
      }
    }
    if (!valid) {
      throw new Error(
        `invalid value for \`${path}[${index}]\` - expected an HTTPS Web Bot Auth directory URL`,
      );
    }
  }
}

/**
 * Validate characteristics: an array of non-empty strings.
 *
 * An empty array is allowed and means the default IP fingerprint.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not an array of non-empty strings.
 */
function validateCharacteristics(path: string, value: unknown): asserts value is Array<string> {
  validateArray(path, value);

  for (const [index, subvalue] of value.entries()) {
    validateNonEmptyString(path + "[" + index + "]", subvalue);
  }
}

/**
 * Validate a string.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not a string.
 */
function validateStringRecord(
  path: string,
  value: unknown,
): asserts value is Record<PropertyKey, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid value for \`${path}\` - expected plain object`);
  }

  for (const [field, subvalue] of Object.entries(value)) {
    validateString(path + "." + field, subvalue);
  }
}

/**
 * Validate nested-JSON metadata: a plain object.
 *
 * Values are deliberately not validated here. `metadata` accepts arbitrary
 * JSON-serializable values, and a value that cannot be encoded is dropped with a
 * warning at send time rather than throwing — metadata must never fail a call.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not a plain object.
 */
function validateMetadata(path: string, value: unknown): asserts value is ArcjetMetadata {
  if (!isMetadata(value)) {
    throw new Error(`invalid value for \`${path}\` - expected plain object`);
  }
}

/**
 * Check whether a value can be used as nested-JSON metadata.
 *
 * Requires a genuine plain object. Arrays would encode as numeric string keys,
 * and exotic objects (`Map`, `Date`, class instances) have no own enumerable
 * entries, so accepting them would silently send nothing.
 *
 * @param value
 *   Value to check.
 * @returns
 *   Whether the value is a plain object.
 */
function isMetadata(value: unknown): value is ArcjetMetadata {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  try {
    // A proxy can install a throwing `getPrototypeOf` trap. Metadata must never
    // fail a call, so treat that as "not metadata".
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

/**
 * Validate a string.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not a string.
 */
function validateString(path: string, value: unknown): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(`invalid type for \`${path}\` - expected string`);
  }
}

/**
 * Validate a non-empty string.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not a non-empty string.
 */
function validateNonEmptyString(path: string, value: unknown): asserts value is string {
  validateString(path, value);

  if (value.length === 0) {
    throw new Error(`invalid value for \`${path}\` - expected a non-empty string`);
  }
}

/**
 * Validate a function.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not a function.
 */
function validateFunction(path: string, value: unknown): asserts value is Function {
  if (typeof value !== "function") {
    throw new Error(`invalid type for \`${path}\` - expected function`);
  }
}

/**
 * Validate an Arcjet mode.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not an Arcjet mode.
 */
function validateMode(path: string, value: unknown): asserts value is ArcjetMode {
  if (value !== "DRY_RUN" && value !== "LIVE") {
    throw new Error(`invalid value for \`${path}\` - expected one of 'LIVE', 'DRY_RUN'`);
  }
}

/**
 * Validate an array of email types.
 *
 * @param path
 *   Path to value.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not an array of email types.
 */
function validateEmailTypes(path: string, value: unknown): asserts value is Array<ArcjetEmailType> {
  validateArray(path, value);

  for (const [index, subvalue] of value.entries()) {
    if (!isEmailType(subvalue)) {
      throw new Error(
        `invalid value for \`${path}[${index}]\` - expected one of 'DISPOSABLE', 'FREE', 'NO_MX_RECORDS', 'NO_GRAVATAR', 'INVALID'`,
      );
    }
  }
}

/**
 * Validate token bucket options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not token bucket options.
 */
function validateTokenBucketOptions(
  value: unknown,
): asserts value is TokenBucketRateLimitOptions<ReadonlyArray<string>> {
  validateInterface(value, {
    name: "tokenBucket",
    validations: [
      {
        key: "mode",
        required: false,
        validate: validateMode,
      },
      {
        key: "characteristics",
        validate: validateCharacteristics,
        required: false,
      },
      { key: "refillRate", required: true, validate: validateNumber },
      { key: "interval", required: true, validate: validateNumberOrString },
      { key: "capacity", required: true, validate: validateNumber },
    ],
  });
}

/**
 * Validate fixed window options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not fixed window options.
 */
function validateFixedWindowOptions(
  value: unknown,
): asserts value is FixedWindowRateLimitOptions<Array<string>> {
  validateInterface(value, {
    name: "fixedWindow",
    validations: [
      { key: "mode", required: false, validate: validateMode },
      {
        key: "characteristics",
        validate: validateCharacteristics,
        required: false,
      },
      { key: "max", required: true, validate: validateNumber },
      { key: "window", required: true, validate: validateNumberOrString },
    ],
  });
}

/**
 * Validate sliding window options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not sliding window options.
 */
function validateSlidingWindowOptions(
  value: unknown,
): asserts value is SlidingWindowRateLimitOptions<Array<string>> {
  validateInterface(value, {
    name: "slidingWindow",
    validations: slidingWindowValidations,
  });
}

/**
 * Validate a sensitive info detection backend.
 *
 * @param path
 *   Path to the value being validated.
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When the value is not a backend.
 */
function validateSensitiveInfoBackend(
  path: string,
  value: unknown,
): asserts value is SensitiveInfoBackend {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as { detect?: unknown }).detect !== "function"
  ) {
    throw new Error(`invalid type for \`${path}\` - expected an object with a \`detect\` function`);
  }

  const maxInputChars = (value as { maxInputChars?: unknown }).maxInputChars;
  if (typeof maxInputChars !== "undefined" && !isPositiveSafeInteger(maxInputChars)) {
    throw new Error(
      `invalid value for \`${path}.maxInputChars\` - expected a positive safe integer`,
    );
  }
}

/**
 * Check whether a value is a positive safe integer.
 *
 * @param value
 *   Value to check.
 * @returns
 *   Whether `value` is a positive safe integer.
 */
function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Validate sensitive info options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not sensitive info options.
 */
function validateSensitiveInfoOptions(value: unknown): asserts value is SensitiveInfoOptions {
  validateInterface(value, {
    name: "sensitiveInfo",
    validations: [
      { key: "mode", required: false, validate: validateMode },
      { key: "allow", required: false, validate: validateStringArray },
      { key: "deny", required: false, validate: validateStringArray },
      { key: "contextWindowSize", required: false, validate: validateNumber },
      { key: "detect", required: false, validate: validateFunction },
      {
        key: "backend",
        required: false,
        validate: validateSensitiveInfoBackend,
      },
    ],
  });
}

/**
 * Validate email options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not email options.
 */
function validateEmailOptions(value: unknown): asserts value is EmailOptions {
  validateInterface(value, {
    name: "validateEmail",
    validations: emailValidations,
  });
}

/**
 * Validate bot options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not bot options.
 */
function validateBotOptions(value: unknown): asserts value is BotOptions {
  validateInterface(value, {
    name: "detectBot",
    validations: botValidations,
  });
}

/**
 * Validate shield options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not shield options.
 */
function validateShieldOptions(value: unknown): asserts value is ShieldOptions {
  validateInterface(value, {
    name: "shield",
    validations: [{ key: "mode", required: false, validate: validateMode }],
  });
}

/**
 * Validate detect prompt injection options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not detect prompt injection options.
 */
function validateDetectPromptInjectionOptions(
  value: unknown,
): asserts value is DetectPromptInjectionOptions {
  validateInterface(value, {
    name: "detectPromptInjection",
    validations: [{ key: "mode", required: false, validate: validateMode }],
  });
}

/**
 * Validate protect signup options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not protect signup options.
 */
function validateProtectSignupOptions(
  value: unknown,
): asserts value is ProtectSignupOptions<Array<string>> {
  validateInterface(value, {
    name: "protectSignup",
    validations: [
      {
        key: "rateLimit",
        required: true,
        validate(_path, value) {
          validateInterface(value, {
            name: "rateLimit",
            validations: slidingWindowValidations,
          });
        },
      },
      {
        key: "bots",
        required: true,
        validate(_path, value) {
          validateInterface(value, {
            name: "bots",
            validations: botValidations,
          });
        },
      },
      {
        key: "email",
        required: true,
        validate(_path, value) {
          validateInterface(value, {
            name: "email",
            validations: emailValidations,
          });
        },
      },
    ],
  });
}

/**
 * Validate filter options.
 *
 * @param value
 *   Value to validate.
 * @returns
 *   Nothing.
 * @throws
 *   When not filter options.
 */
function validateFilterOptions(value: unknown): asserts value is FilterOptions {
  validateInterface(value, {
    name: "filter",
    validations: [
      { key: "allow", required: false, validate: validateStringArray },
      { key: "deny", required: false, validate: validateStringArray },
      { key: "mode", required: false, validate: validateMode },
    ],
  });
}

/**
 * Configuration for the token bucket rate limit rule.
 *
 * @template Characteristics
 *   Characteristics to track a user by.
 */
export type TokenBucketRateLimitOptions<Characteristics extends readonly string[]> = {
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
  /**
   * Characteristics to track a user by (default: global characteristics or `["ip.src"]`).
   */
  characteristics?: Characteristics;
  /**
   * Tokens to add to the bucket at each interval (required).
   *
   * For example, if you set `interval` to `60` and the `refillRate` to `10`,
   * the bucket will refill `10` tokens every `60` seconds.
   */
  refillRate: number;
  /**
   * Time interval for the refill rate (required).
   *
   * This can be a string like `"1m"` for one minute,
   * `"1h45m"` for 1 hour and 45 minutes,
   * or a number like `120` for 120 seconds.
   *
   * Valid string time units are `s` (seconds),
   * `m` (minutes),
   * `h` (hours), and
   * `d` (days).
   */
  interval: string | number;
  /**
   * Max tokens the bucket can hold (required).
   *
   * The bucket starts at this full capacity, and after being used, will refill
   * until it reaches full capacity.
   */
  capacity: number;
};

/**
 * Configuration for the fixed window rate limit rule.
 *
 * @template Characteristics
 *   Characteristics to track a user by.
 */
export type FixedWindowRateLimitOptions<Characteristics extends readonly string[]> = {
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
  /**
   * Characteristics to track a user by (default: global characteristics or `["ip.src"]`).
   */
  characteristics?: Characteristics;
  /**
   * Fixed time window (required).
   *
   * This can be a string like `"1m"` for one minute,
   * `"1h45m"` for 1 hour and 45 minutes,
   * or a number like `120` for 120 seconds.
   *
   * Valid string time units are `s` (seconds),
   * `m` (minutes),
   * `h` (hours), and
   * `d` (days).
   */
  window: string | number;
  /**
   * Max requests allowed in the fixed time window (required).
   */
  max: number;
};

/**
 * Configuration for the sliding window rate limit rule.
 *
 * @template Characteristics
 *   Characteristics to track a user by.
 */
export type SlidingWindowRateLimitOptions<Characteristics extends readonly string[]> = {
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
  /**
   * Characteristics to track a user by (default: global characteristics or `["ip.src"]`).
   */
  characteristics?: Characteristics;
  /**
   * Time interval for the rate limit (required).
   *
   * This can be a string like `"1m"` for one minute,
   * `"1h45m"` for 1 hour and 45 minutes,
   * or a number like `120` for 120 seconds.
   *
   * Valid string time units are `s` (seconds),
   * `m` (minutes),
   * `h` (hours), and
   * `d` (days).
   */
  interval: string | number;
  /**
   * Max requests allowed in the sliding time window (required).
   */
  max: number;
};

/**
 * A signing directory for a custom Web Bot Auth bot. Supply the exact,
 * canonical HTTPS URL of its public signature directory. Signature
 * verification runs in Arcjet Cloud.
 *
 * Known signing operators can also be configured by their bot names, such as
 * `"CHATGPT_AGENT"`, `"BROWSERBASE"`, and `"MANUS_BOT"`.
 */
export type ArcjetWebBotAuthSigner =
  `SIGNED_BOT:https://${string}/.well-known/http-message-signatures-directory`;

/**
 * Configuration for the bot detection rule to allow certain bots and deny
 * others.
 */
export type BotOptionsAllow = {
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
  /**
   * List of bots to allow (required).
   *
   * Only the bots in this list will be allowed and any other detected bot will
   * be denied.
   * All bots will be denied if empty.
   * You must provide either `allow` or `deny`, not both.
   *
   * You can use an individual bot name such as `"CURL"` to allow the default
   * user-agent of the `curl` tool.
   * You can also use bot categories such as `"CATEGORY:SEARCH_ENGINE"` to allow
   * all search engine bots.
   * Signed agents such as `"CHATGPT_AGENT"`, `"BROWSERBASE"`, and
   * `"MANUS_BOT"` use the same bot names. Arcjet Cloud verifies their signatures.
   * Use `"SIGNED_BOT:https://bot.example.com/.well-known/http-message-signatures-directory"`
   * for a custom signing operator with a public Web Bot Auth directory.
   * See [*Identifying bots* on
   * `docs.arcjet.com`](https://docs.arcjet.com/bot-protection/identifying-bots)
   * for a list of bots and categories.
   */
  allow: Array<ArcjetWellKnownBot | ArcjetBotCategory | ArcjetWebBotAuthSigner>;
  /**
   * List of bots to deny,
   * cannot be combined with `allow`.
   */
  deny?: never;
};

/**
 * Configuration for the bot detection rule to deny certain bots and allow
 * others.
 */
export type BotOptionsDeny = {
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
  /**
   * List of bots to allow,
   * cannot be combined with `allow`.
   */
  allow?: never;
  /**
   * List of bots to deny (required).
   *
   * Only the bots in this list will be denied and any other detected bot will
   * be allowed.
   * All bots will be allowed if empty, which is equivalent to not using
   * `detectBot()`.
   * You must provide either `allow` or `deny`, not both.
   *
   * You can use an individual bot name such as `"CURL"` to deny the default
   * user-agent of the `curl` tool.
   * You can also use bot categories such as `"CATEGORY:SEARCH_ENGINE"` to deny
   * all search engine bots.
   * Signed agents such as `"CHATGPT_AGENT"`, `"BROWSERBASE"`, and
   * `"MANUS_BOT"` use the same bot names. Arcjet Cloud verifies their signatures.
   * Use `"SIGNED_BOT:https://bot.example.com/.well-known/http-message-signatures-directory"`
   * for a custom signing operator with a public Web Bot Auth directory.
   * See [*Identifying bots* on
   * `docs.arcjet.com`](https://docs.arcjet.com/bot-protection/identifying-bots)
   * for a list of bots and categories.
   */
  deny: Array<ArcjetWellKnownBot | ArcjetBotCategory | ArcjetWebBotAuthSigner>;
};

/**
 * Configuration for the bot detection rule.
 */
export type BotOptions = BotOptionsAllow | BotOptionsDeny;

const signedBotIds: ReadonlySet<ArcjetWellKnownBot> = new Set(signedBots);

function botPolicyMayVerifySignature(rule: ArcjetRule): boolean {
  if (rule.type !== "BOT") return false;
  const bot = rule as ArcjetBotRule<{}>;
  if (!Array.isArray(bot.allow) || !Array.isArray(bot.deny)) return false;
  return [...bot.allow, ...bot.deny].some((entity) => {
    if (entity.startsWith("SIGNED_BOT:") || signedBotIds.has(entity as ArcjetWellKnownBot)) {
      return true;
    }
    if (!Object.hasOwn(botCategories, entity)) return false;
    return botCategories[entity as ArcjetBotCategory].some((id) => signedBotIds.has(id));
  });
}

/**
 * Configuration for the email validation rule to allow certain email addresses
 * and deny others.
 */
export type EmailOptionsAllow = {
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
  /**
   * List of email address types to allow (required).
   *
   * Only email addresses of the email types in this list will be allowed and
   * any other address will be denied.
   * All addresses will be denied if empty.
   * You must provide either `allow` or `deny`, not both.
   *
   * You can use the following email types:
   *
   * - `"DISPOSABLE"` (disposable email addresses)
   * - `"FREE"` (free email addresses)
   * - `"NO_GRAVATAR"` (email addresses with no Gravatar)
   * - `"NO_MX_RECORDS"` (email addresses with no MX records)
   * - `"INVALID"` (invalid email addresses)
   */
  allow: ArcjetEmailType[];
  /**
   * List of email address types to deny,
   * cannot be combined with `allow`.
   */
  deny?: never;
  /**
   * Whether to see email addresses that contain a single domain segment as
   * invalid (default: `true`).
   *
   * For example, `foo@bar` is seen as valid when `false` and invalid when
   * `true`.
   */
  requireTopLevelDomain?: boolean;
  /**
   * Whether to see email addresses that contain a domain literal as valid
   * (default: `false`).
   *
   * For example, `foo@[192.168.1.1]` is valid when `true` and invalid when
   * `false`.
   */
  allowDomainLiteral?: boolean;
};

/**
 * Configuration for the email validation rule to deny certain email addresses
 * and allow others.
 */
export type EmailOptionsDeny = {
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
  /**
   * List of email address types to allow,
   * cannot be combined with `deny`.
   */
  allow?: never;
  /**
   * List of email address types to deny (required).
   *
   * Email addresses of the email types in this list will be denied and
   * any other address will be allowed.
   * All addresses will be allowed if empty.
   * You must provide either `allow` or `deny`, not both.
   *
   * You can use the following email types:
   *
   * - `"DISPOSABLE"` (disposable email addresses)
   * - `"FREE"` (free email addresses)
   * - `"NO_GRAVATAR"` (email addresses with no Gravatar)
   * - `"NO_MX_RECORDS"` (email addresses with no MX records)
   * - `"INVALID"` (invalid email addresses)
   */
  deny: ArcjetEmailType[];
  /**
   * Whether to see email addresses that contain a single domain segment as
   * invalid (default: `true`).
   *
   * For example, `foo@bar` is seen as valid when `false` and invalid when
   * `true`.
   */
  requireTopLevelDomain?: boolean;
  /**
   * Whether to see email addresses that contain a domain literal as valid
   * (default: `false`).
   *
   * For example, `foo@[192.168.1.1]` is valid when `true` and invalid when
   * `false`.
   */
  allowDomainLiteral?: boolean;
};

/**
 * Configuration for the email validation rule.
 */
export type EmailOptions = EmailOptionsAllow | EmailOptionsDeny;

/**
 * Minimal context passed to a {@linkcode SensitiveInfoBackend}.
 */
export interface SensitiveInfoBackendContext {
  /**
   * Logger.
   */
  log: ArcjetLogger;
}

/**
 * Per-detection options passed to a {@linkcode SensitiveInfoBackend}.
 *
 * These come from the `sensitiveInfo` rule configuration. A backend reads the
 * ones it understands and ignores the rest, so the interface stays stable as
 * options are added.
 */
export interface SensitiveInfoBackendOptions {
  /**
   * Number of tokens to pass to `detect`.
   */
  contextWindowSize?: number | undefined;
  /**
   * Custom detection function (optional).
   */
  detect?: DetectSensitiveInfoFunction | undefined;
}

/**
 * Experimental: pluggable detection backend for the `sensitiveInfo` rule.
 *
 * The default backend uses the bundled `@arcjet/analyze` WebAssembly engine,
 * which detects email addresses, phone numbers, IP addresses, and credit card
 * numbers entirely locally. Provide a custom backend — for example
 * `@arcjet/sensitive-info-rampart`, which runs an on-device NER model — to
 * detect additional sensitive information without changing the rest of the
 * rule.
 *
 * A backend receives the text to scan together with the configured allow/deny
 * `entities` and must return which detected spans are `allowed` and which are
 * `denied`. This matches the shape of `detectSensitiveInfo` in
 * `@arcjet/analyze`, so the default backend is a thin wrapper over it.
 *
 * Backends may be asynchronous (such as model inference). They run in the
 * request path, so their latency directly affects request handling.
 */
/**
 * Error a {@linkcode SensitiveInfoBackend} throws when part of its scan failed,
 * carrying what it denied from the rest.
 *
 * The `sensitiveInfo` rule reports the failure either way: with entities in
 * `denied` the result is a `DENY` with an `ArcjetErrorReason`, otherwise an
 * `ERROR`. A backend that cannot depend on this package may throw any `Error`
 * whose `name` is `"SensitiveInfoIncompleteScanError"` and that has a `denied`
 * array.
 */
export class SensitiveInfoIncompleteScanError extends Error {
  /** Entities denied by the part of the scan that completed. */
  readonly denied: ReadonlyArray<DetectedSensitiveInfoEntity>;

  /**
   * @param message
   *   What failed.
   * @param denied
   *   Entities denied by the part of the scan that completed.
   * @param options
   *   Error options, such as the `cause`.
   */
  constructor(
    message: string,
    denied: ReadonlyArray<DetectedSensitiveInfoEntity>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SensitiveInfoIncompleteScanError";
    this.denied = denied;
  }
}

/**
 * Entities a backend error reports as already denied, or none.
 *
 * @param error
 *   Error the backend threw.
 * @returns
 *   Denied entities.
 */
function incompleteScanDenied(error: unknown): ReadonlyArray<unknown> {
  if (!(error instanceof Error) || error.name !== "SensitiveInfoIncompleteScanError") {
    return [];
  }
  const denied: unknown = Reflect.get(error, "denied");
  return Array.isArray(denied) ? denied : [];
}

export interface SensitiveInfoBackend {
  /**
   * Largest input, in UTF-16 code units (`value.length`), the backend scans
   * (optional).
   *
   * When set, the `sensitiveInfo` rule denies a longer value without calling
   * {@linkcode SensitiveInfoBackend.detect}, so no part of it is scanned. The
   * rule result is a `DENY` with an `ArcjetErrorReason`, enforced in `LIVE`
   * mode. In `DRY_RUN` mode the rule logs a warning and doesn't deny. Leave it
   * unset to scan input of any length.
   */
  readonly maxInputChars?: number | undefined;
  /**
   * Detect sensitive information in `value`.
   *
   * @param context
   *   Backend context (currently just a logger).
   * @param value
   *   Text to scan.
   * @param entities
   *   Configured allow/deny entities.
   * @param options
   *   Per-detection options from the rule configuration (optional).
   * @returns
   *   Promise for the allowed and denied spans. Reject when the backend
   *   cannot run; the rule then returns an ERROR result with that reason.
   */
  detect(
    context: SensitiveInfoBackendContext,
    value: string,
    entities: SensitiveInfoEntities,
    options?: SensitiveInfoBackendOptions,
  ): Promise<SensitiveInfoResult>;
}

/**
 * Configuration for the sensitive info detection rule to allow certain
 * sensitive info types and deny others.
 *
 * @template DetectedEntities
 *   Custom entity names that are returned from `detect` and optionally listed in `allow`.
 * @template ListedEntities
 *   Entity names that can be listed in the `allow` field.
 */
export type SensitiveInfoOptionsAllow<
  DetectedEntities extends string | undefined = undefined,
  ListedEntities extends ArcjetSensitiveInfoType | Exclude<DetectedEntities, undefined> =
    | ArcjetSensitiveInfoType
    | Exclude<DetectedEntities, undefined>,
> = {
  /**
   * List of sensitive info types to allow (required).
   *
   * Only the types in this list will be allowed and any other detected types
   * will be denied.
   * All sensitive info (including that detected by `detect`) will be denied if
   * empty.
   * You must provide either `allow` or `deny`, not both.
   *
   * A name that is not built in but looks like a built-in type throws, even
   * with `detect` or a `backend`: equal to one with case and punctuation
   * ignored or, at five or more letters and digits, a prefix of one or one
   * edit away (`"emails"`, `"EMIAL"`, `"STREET"`). Use the exact built-in name,
   * or rename an intentional lookalike in both this list and the detector or
   * backend that reports it.
   *
   * You can use the following sensitive info types that can be detected
   * natively by the default backend:
   *
   * - `"CREDIT_CARD_NUMBER"`
   * - `"EMAIL"`
   * - `"IP_ADDRESS"`
   * - `"PHONE_NUMBER"`
   *
   * The following PHI types are detected natively by the default backend, but
   * only when listed in `deny`. The PHI rules never run for an `allow` list, so
   * listing one in `allow` throws:
   *
   * - `"MEDICAL_RECORD_NUMBER"`
   * - `"HEALTH_PLAN_BENEFICIARY_NUMBER"`
   * - `"LICENSE_PLATE_NUMBER"`
   * - `"VEHICLE_IDENTIFICATION_NUMBER"`
   * - `"DEVICE_IDENTIFIER"`
   *
   * The following additional types are detected only when a `backend` that
   * supports them is configured, such as `@arcjet/sensitive-info-rampart`:
   *
   * - `"GIVEN_NAME"`
   * - `"SURNAME"`
   * - `"SSN"`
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
   * Listing one of these additional types without a supporting `backend` (or a
   * custom `detect` function that identifies it) throws, since the default
   * backend can never match it.
   *
   * You can also use labels of custom info detected by `detect`.
   */
  allow: Array<
    // Note that `DetectedEntities` is included here, even though it is also in `ListedEntities`,
    // so that strings *flow* into that.
    ListedEntities | Exclude<DetectedEntities, undefined>
  >;
  /**
   * List of sensitive info types to deny,
   * cannot be combined with `allow`.
   */
  deny?: never;
  /**
   * Tokens to consider (default: `1`).
   *
   * A list of tokens of this size will be passed to the custom detect
   * function.
   */
  contextWindowSize?: number;
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
  /**
   * Custom detection function to identify sensitive information.
   *
   * Required to list a name in `allow` or `deny` that is not a built-in type,
   * unless a `backend` that identifies it is configured.
   *
   * @param tokens
   *   Tokens.
   * @returns
   *   One entry per token, in the same order: the entity name, or `undefined`
   *   when the token is not sensitive.
   */
  detect?: (tokens: string[]) => ReadonlyArray<DetectedEntities | undefined>;
  /**
   * Experimental: detection backend to use (default: bundled WebAssembly
   * engine).
   *
   * Provide an alternative backend such as `@arcjet/sensitive-info-rampart` to
   * detect sensitive information with an on-device model instead of the
   * built-in pattern matching. The PHI types (such as
   * `"MEDICAL_RECORD_NUMBER"`) are detected by the default backend when listed
   * in `deny`. Other types beyond `"EMAIL"`, `"PHONE_NUMBER"`,
   * `"IP_ADDRESS"`, and `"CREDIT_CARD_NUMBER"` are only detected when a backend
   * that supports them is configured (or a custom `detect` function is
   * provided) — listing one in `allow`/`deny` without either throws. A backend
   * that declares `maxInputChars` (Rampart does) denies longer input without
   * scanning it. See {@linkcode SensitiveInfoBackend}.
   */
  backend?: SensitiveInfoBackend;
};

/**
 * Configuration for the sensitive info detection rule to deny certain
 * sensitive info types and allow others.
 *
 * @template DetectedEntities
 *   Custom entity names that are returned from `detect` and optionally listed
 *   in `deny`.
 * @template ListedEntities
 *   Entity names that can be listed in the `deny` field.
 */
export type SensitiveInfoOptionsDeny<
  DetectedEntities extends string | undefined = undefined,
  ListedEntities extends ArcjetSensitiveInfoType | Exclude<DetectedEntities, undefined> =
    | ArcjetSensitiveInfoType
    | Exclude<DetectedEntities, undefined>,
> = {
  /**
   * List of sensitive info types to allow,
   * cannot be combined with `deny`.
   */
  allow?: never;
  /**
   * List of sensitive info types to deny (required).
   *
   * Only the types in this list will be denied and any other detected types
   * will be allowed.
   * All sensitive info (including that detected by `detect`) will be allowed if
   * empty.
   * You must provide either `allow` or `deny`, not both.
   *
   * A name that is not built in but looks like a built-in type throws, even
   * with `detect` or a `backend`: equal to one with case and punctuation
   * ignored or, at five or more letters and digits, a prefix of one or one
   * edit away (`"emails"`, `"EMIAL"`, `"STREET"`). Use the exact built-in name,
   * or rename an intentional lookalike in both this list and the detector or
   * backend that reports it.
   *
   * You can use the following sensitive info types that can be detected
   * natively by the default backend:
   *
   * - `"CREDIT_CARD_NUMBER"`
   * - `"EMAIL"`
   * - `"IP_ADDRESS"`
   * - `"PHONE_NUMBER"`
   *
   * The following PHI types are detected natively by the default backend, but
   * only when listed in `deny`. The PHI rules never run for an `allow` list, so
   * listing one in `allow` throws:
   *
   * - `"MEDICAL_RECORD_NUMBER"`
   * - `"HEALTH_PLAN_BENEFICIARY_NUMBER"`
   * - `"LICENSE_PLATE_NUMBER"`
   * - `"VEHICLE_IDENTIFICATION_NUMBER"`
   * - `"DEVICE_IDENTIFIER"`
   *
   * The following additional types are detected only when a `backend` that
   * supports them is configured, such as `@arcjet/sensitive-info-rampart`:
   *
   * - `"GIVEN_NAME"`
   * - `"SURNAME"`
   * - `"SSN"`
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
   * Listing one of these additional types without a supporting `backend` (or a
   * custom `detect` function that identifies it) throws, since the default
   * backend can never match it.
   *
   * You can also use labels of custom info detected by `detect`.
   */
  deny: Array<
    // Note that `DetectedEntities` is included here, even though it is also in `ListedEntities`,
    // so that strings *flow* into that.
    ListedEntities | Exclude<DetectedEntities, undefined>
  >;
  /**
   * Tokens to consider (default: `1`).
   *
   * A list of tokens of this size will be passed to the custom detect
   * function.
   */
  contextWindowSize?: number;
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
  /**
   * Custom detection function to identify sensitive information.
   *
   * Required to list a name in `allow` or `deny` that is not a built-in type,
   * unless a `backend` that identifies it is configured.
   *
   * @param tokens
   *   Tokens.
   * @returns
   *   One entry per token, in the same order: the entity name, or `undefined`
   *   when the token is not sensitive.
   */
  detect?: (tokens: string[]) => ReadonlyArray<DetectedEntities | undefined>;
  /**
   * Experimental: detection backend to use (default: bundled WebAssembly
   * engine).
   *
   * Provide an alternative backend such as `@arcjet/sensitive-info-rampart` to
   * detect sensitive information with an on-device model instead of the
   * built-in pattern matching. The PHI types (such as
   * `"MEDICAL_RECORD_NUMBER"`) are detected by the default backend when listed
   * in `deny`. Other types beyond `"EMAIL"`, `"PHONE_NUMBER"`,
   * `"IP_ADDRESS"`, and `"CREDIT_CARD_NUMBER"` are only detected when a backend
   * that supports them is configured (or a custom `detect` function is
   * provided) — listing one in `allow`/`deny` without either throws. A backend
   * that declares `maxInputChars` (Rampart does) denies longer input without
   * scanning it. See {@linkcode SensitiveInfoBackend}.
   */
  backend?: SensitiveInfoBackend;
};

/**
 * Configuration for the sensitive info detection rule.
 *
 * @template DetectedEntities
 *   Custom entity names that are returned from `detect` and optionally listed
 *   in `allow` or `deny`.
 * @template ListedEntities
 *   Entity names that can be listed in the `allow` or `deny` field.
 */
export type SensitiveInfoOptions<
  DetectedEntities extends string | undefined = undefined,
  ListedEntities extends ArcjetSensitiveInfoType | Exclude<DetectedEntities, undefined> =
    | ArcjetSensitiveInfoType
    | Exclude<DetectedEntities, undefined>,
> =
  | SensitiveInfoOptionsAllow<DetectedEntities, ListedEntities>
  | SensitiveInfoOptionsDeny<DetectedEntities, ListedEntities>;

/**
 * Configuration to allow if a filter matches and deny otherwise.
 */
export type FilterOptionsAllow = {
  /**
   * Expressions.
   */
  allow: ReadonlyArray<string>;
  /**
   * Expressions,
   * must not be set if `allow` is set.
   */
  deny?: never;
  /**
   * Mode.
   */
  mode?: ArcjetMode | undefined;
};

/**
 * Configuration to deny if a filter matches and allow otherwise.
 */
export type FilterOptionsDeny = {
  /**
   * Expressions,
   * must not be set if `deny` is set.
   */
  allow?: never;
  /**
   * Expressions.
   */
  deny: ReadonlyArray<string>;
  /**
   * Mode.
   */
  mode?: ArcjetMode | undefined;
};

/**
 * Configuration for `filter` rule.
 */
export type FilterOptions = FilterOptionsAllow | FilterOptionsDeny;

const Priority = {
  SensitiveInfo: 1,
  Filter: 2,
  Shield: 3,
  RateLimit: 4,
  BotDetection: 5,
  EmailValidation: 6,
  DetectPromptInjection: 7,
};

type PlainObject = { [key: string]: unknown };

// Primitives and Products are external names for Rules.
// See ExtraProps below for further explanation on why we define them like this.

/**
 * Arcjet provides a set of key primitives which can be used to build security
 * functionality.
 * Each primitive can be used independently or combined as part of a
 * pre-configured product.
 *
 * @template Props
 *   Configuration.
 */
export type Primitive<Props extends PlainObject = {}> = [ArcjetRule<Props>];

/**
 * Pre-configured product consisting of combined primitives.
 *
 * @template Props
 *   Configuration.
 */
export type Product<Props extends PlainObject = {}> = ArcjetRule<Props>[];

// User-defined characteristics alter the required props of an ArcjetRequest
// Note: If a user doesn't provide the object literal to our primitives
// directly, we fallback to no required props. They can opt-in by adding the
// `as const` suffix to the characteristics array.
type ExcludeBuiltinCharacteristic<T> = T extends
  | "ip.src"
  | "http.host"
  | "http.method"
  | "http.request.uri.path"
  | `http.request.headers["${string}"]`
  | `http.request.cookie["${string}"]`
  | `http.request.uri.args["${string}"]`
  ? never
  : // Must be more narrow than a string.
    [string] extends [T]
    ? never
    : T extends string
      ? T
      : never;

/**
 * Props for characteristics.
 *
 * Utility type to generate a record of props for each characteristic.
 * It excludes the known characteristics which Arcjet provides.
 *
 * @template Characteristics
 *   List of characteristics.
 */
export type CharacteristicProps<Characteristics extends readonly string[]> =
  Characteristics extends []
    ? {}
    : {
        [K in ExcludeBuiltinCharacteristic<Characteristics[number]>]: boolean | number | string;
      };

// Rules can specify they require specific props on an ArcjetRequest
type PropsForRule<R> = R extends ArcjetRule<infer Props> ? Props : {};

/**
 * Props for rules.
 *
 * Utility type to generate a record of props for all rules.
 *
 * @template Rules
 *   Matrix or list of rules.
 */
// We theoretically support an arbitrary amount of rule flattening,
// but one level seems to be easiest; however, this puts a constraint of
// the definition of `Product` such that they need to spread each `Primitive`
// they are re-exporting.
export type ExtraProps<Rules> = Rules extends []
  ? {}
  : Rules extends ArcjetRule[][]
    ? UnionToIntersection<PropsForRule<Rules[number][number]>>
    : Rules extends ArcjetRule[]
      ? UnionToIntersection<PropsForRule<Rules[number]>>
      : never;

/**
 * Additional context provided by adapters.
 */
export type ArcjetAdapterContext = {
  /**
   * Allow arbitrary indexing.
   *
   * Adapters could include the Arcjet API Key if it were only available in a
   * runtime handler or IP details provided by a platform.
   */
  [key: string]: unknown;
  /**
   * Read the request body (required).
   */
  getBody(): Promise<string>;
  /**
   * Wait for a promise to resolve before continuing (optional).
   *
   * @param promise
   *   The promise to wait for.
   * @returns
   *   Nothing.
   */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
};

/**
 * Arcjet request.
 *
 * @template Props
 *   Extra data that might be useful for Arcjet.
 *   For example, requested tokens are specified as the `requested` property.
 */
export type ArcjetRequest<Props extends PlainObject> = Simplify<
  {
    /**
     * Additional properties.
     *
     * For example, an email address related to the request is commonly passed
     * as `email` (`string`).
     */
    [key: string]: unknown;
    /**
     * IP address of the client.
     */
    ip: string;
    /**
     * HTTP method of the request.
     */
    method: string;
    /**
     * Protocol of the request.
     */
    protocol: string;
    /**
     * Host of the request.
     */
    host: string;
    /**
     * Path of the request.
     */
    path: string;
    /** Original origin-form request-target path, when available. */
    rawPath?: string;
    /**
     * Headers of the request.
     */
    headers: Headers | Record<string, string | string[] | undefined>;
    /**
     * Semicolon-separated cookies for a request.
     */
    cookies: string;
    /**
     * Query string for a request.
     * Commonly referred to as a "querystring".
     * Starts with `?` when not empty.
     */
    query: string;
  } & Props
>;

function isRateLimitRule<Props extends PlainObject>(
  rule: ArcjetRule<Props>,
): rule is ArcjetRateLimitRule<Props> {
  return rule.type === "RATE_LIMIT";
}

/**
 * Arcjet token bucket rate limiting rule.
 *
 * Applying this rule sets a token bucket rate limit.
 *
 * This algorithm is based on a bucket filled with a specific number of tokens.
 * Each request withdraws some amount of tokens from the bucket and the bucket
 * is refilled at a fixed rate.
 * Once the bucket is empty, the client is blocked until the bucket refills.
 *
 * This algorithm is useful when you want to allow clients to make a burst of
 * requests and then still be able to make requests at a slower rate.
 *
 * @template Characteristics
 *   Characteristics to track a user by.
 * @param options
 *   Configuration for the token bucket rate limiting rule (required).
 * @returns
 *   Token bucket rule to provide to the SDK in the `rules` field.
 *
 * @example
 *   ```ts
 *   tokenBucket({
 *     mode: "LIVE",
 *     refillRate: 10,
 *     interval: "60s",
 *     capacity: 100,
 *   });
 *   ```
 * @example
 *   ```ts
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [
 *       tokenBucket({
 *         mode: "LIVE",
 *         refillRate: 10,
 *         interval: "60s",
 *         capacity: 100,
 *       }),
 *     ],
 *   });
 *   ```
 *
 * @link https://docs.arcjet.com/rate-limiting
 * @link https://docs.arcjet.com/rate-limiting/algorithms#token-bucket
 * @link https://docs.arcjet.com/rate-limiting/reference
 */
export function tokenBucket<const Characteristics extends readonly string[] = []>(
  options: TokenBucketRateLimitOptions<Characteristics>,
): [
  ArcjetTokenBucketRateLimitRule<
    Simplify<UnionToIntersection<{ requested: number } | CharacteristicProps<Characteristics>>>
  >,
] {
  validateTokenBucketOptions(options);

  const type = "RATE_LIMIT";
  const version = 0;
  const mode = options.mode === "LIVE" ? "LIVE" : "DRY_RUN";
  const characteristics = Array.isArray(options.characteristics)
    ? options.characteristics
    : undefined;

  const refillRate = options.refillRate;
  const interval = duration.parse(options.interval);
  const capacity = options.capacity;

  return [
    {
      type,
      version,
      priority: Priority.RateLimit,
      mode,
      characteristics,
      algorithm: "TOKEN_BUCKET",
      refillRate,
      interval,
      capacity,
      validate(_context, details) {
        validateDetails(details);
        // The `requested` number is turned into `string` by SDKs and moved onto `extra`.
        // `extra` is already validated to be a `Record<string, string>`.
        assert(
          typeof details.extra.requested === "string",
          "TokenBucket requires `requested` to be set.",
        );
      },
      async protect(context, details) {
        const localCharacteristics = characteristics ?? context.characteristics;

        const ruleId = await hasher.hash(
          hasher.string("type", type),
          hasher.uint32("version", version),
          hasher.string("mode", mode),
          hasher.string("algorithm", "TOKEN_BUCKET"),
          hasher.stringSliceOrdered("characteristics", localCharacteristics),
          // Match is deprecated so it is always an empty string in the newest SDKs
          hasher.string("match", ""),
          hasher.uint32("refillRate", refillRate),
          hasher.uint32("interval", interval),
          hasher.uint32("capacity", capacity),
        );

        const analyzeContext = {
          characteristics: localCharacteristics,
          log: context.log,
        };

        // Without WebAssembly there is no local fingerprint. The empty
        // fingerprint never hits the cache, so this rule is `NOT_RUN` locally
        // and Decide, which fingerprints the request itself, evaluates it.
        const fingerprint =
          (await unlessWasmUnavailable(
            analyze.generateFingerprint(analyzeContext, toAnalyzeRequest(details)),
          )) ?? "";

        const [cached, ttl] = await context.cache.get(ruleId, fingerprint);
        if (cached && cached.reason.isRateLimit()) {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl,
            state: "CACHED",
            conclusion: cached.conclusion,
            // We rebuild the `ArcjetRateLimitReason` because we need to adjust
            // the `reset` based on the current time-to-live
            reason: new ArcjetRateLimitReason({
              max: cached.reason.max,
              remaining: cached.reason.remaining,
              reset: ttl,
              window: cached.reason.window,
              resetTime: cached.reason.resetTime,
            }),
          });
        }

        return new ArcjetRuleResult({
          ruleId,
          fingerprint,
          ttl: 0,
          state: "NOT_RUN",
          conclusion: "ALLOW",
          reason: new ArcjetRateLimitReason({
            max: 0,
            remaining: 0,
            reset: 0,
            window: 0,
            resetTime: new Date(),
          }),
        });
      },
    },
  ];
}

/**
 * Arcjet fixed window rate limiting rule.
 *
 * Applying this rule sets a fixed window rate limit which tracks the number of
 * requests made by a client over a fixed time window.
 *
 * This is the simplest algorithm.
 * It tracks the number of requests made by a client over a fixed time window
 * such as 60 seconds.
 * If the client exceeds the limit, they are blocked until the window expires.
 *
 * This algorithm is useful when you want to apply a simple fixed limit in a
 * fixed time window.
 * For example, a simple limit on the total number of requests a client can make.
 * However, it can be susceptible to the stampede problem where a client makes
 * a burst of requests at the start of a window and then is blocked for the rest
 * of the window.
 * The sliding window algorithm can be used to avoid this.
 *
 * @template Characteristics
 *   Characteristics to track a user by.
 * @param options
 *   Configuration for the fixed window rate limiting rule (required).
 * @returns
 *   Fixed window rule to provide to the SDK in the `rules` field.
 *
 * @example
 *   ```ts
 *   fixedWindow({ mode: "LIVE", window: "60s", max: 100 });
 *   ```
 * @example
 *   ```ts
 *   const aj = arcjet({
 *      key: process.env.ARCJET_KEY,
 *     rules: [
 *       fixedWindow({
 *         mode: "LIVE",
 *         window: "60s",
 *         max: 100,
 *       })
 *     ],
 *   });
 *   ```
 *
 * @link https://docs.arcjet.com/rate-limiting
 * @link https://docs.arcjet.com/rate-limiting/algorithms#fixed-window
 * @link https://docs.arcjet.com/rate-limiting/reference
 */
export function fixedWindow<const Characteristics extends readonly string[] = []>(
  options: FixedWindowRateLimitOptions<Characteristics>,
): [ArcjetFixedWindowRateLimitRule<CharacteristicProps<Characteristics>>] {
  validateFixedWindowOptions(options);

  const type = "RATE_LIMIT";
  const version = 0;
  const mode = options.mode === "LIVE" ? "LIVE" : "DRY_RUN";
  const characteristics = Array.isArray(options.characteristics)
    ? options.characteristics
    : undefined;

  const max = options.max;
  const window = duration.parse(options.window);

  return [
    {
      type,
      version,
      priority: Priority.RateLimit,
      mode,
      characteristics,
      algorithm: "FIXED_WINDOW",
      max,
      window,
      validate(_context, details) {
        validateDetails(details);
      },
      async protect(context, details) {
        const localCharacteristics = characteristics ?? context.characteristics;

        const ruleId = await hasher.hash(
          hasher.string("type", type),
          hasher.uint32("version", version),
          hasher.string("mode", mode),
          hasher.string("algorithm", "FIXED_WINDOW"),
          hasher.stringSliceOrdered("characteristics", localCharacteristics),
          // Match is deprecated so it is always an empty string in the newest SDKs
          hasher.string("match", ""),
          hasher.uint32("max", max),
          hasher.uint32("window", window),
        );

        const analyzeContext = {
          characteristics: localCharacteristics,
          log: context.log,
        };

        // Without WebAssembly there is no local fingerprint. The empty
        // fingerprint never hits the cache, so this rule is `NOT_RUN` locally
        // and Decide, which fingerprints the request itself, evaluates it.
        const fingerprint =
          (await unlessWasmUnavailable(
            analyze.generateFingerprint(analyzeContext, toAnalyzeRequest(details)),
          )) ?? "";

        const [cached, ttl] = await context.cache.get(ruleId, fingerprint);
        if (cached && cached.reason.isRateLimit()) {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl,
            state: "CACHED",
            conclusion: cached.conclusion,
            // We rebuild the `ArcjetRateLimitReason` because we need to adjust
            // the `reset` based on the current time-to-live
            reason: new ArcjetRateLimitReason({
              max: cached.reason.max,
              remaining: cached.reason.remaining,
              reset: ttl,
              window: cached.reason.window,
              resetTime: cached.reason.resetTime,
            }),
          });
        }

        return new ArcjetRuleResult({
          ruleId,
          fingerprint,
          ttl: 0,
          state: "NOT_RUN",
          conclusion: "ALLOW",
          reason: new ArcjetRateLimitReason({
            max: 0,
            remaining: 0,
            reset: 0,
            window: 0,
          }),
        });
      },
    },
  ];
}

/**
 * Arcjet sliding window rate limiting rule.
 *
 * Applying this rule sets a sliding window rate limit which tracks the number
 * of requests made by a client over a sliding window so that the window moves
 * with time.
 *
 * This algorithm is useful to avoid the stampede problem of the fixed window.
 * It provides smoother rate limiting over time and can prevent a client from
 * making a burst of requests at the start of a window and then being blocked
 * for the rest of the window.
 *
 * @template Characteristics
 *   Characteristics to track a user by.
 * @param options
 *   Configuration for the sliding window rate limiting rule (required).
 * @returns
 *   Token bucket rule to provide to the SDK in the `rules` field.
 *
 * @example
 *   ```ts
 *   slidingWindow({ mode: "LIVE", interval: "60s", max: 100 });
 *   ```
 * @example
 *   ```ts
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [
 *       slidingWindow({
 *         mode: "LIVE",
 *         interval: "60s",
 *         max: 100,
 *       })
 *     ],
 *   });
 *   ```
 *
 * @link https://docs.arcjet.com/rate-limiting
 * @link https://docs.arcjet.com/rate-limiting/algorithms#sliding-window
 * @link https://docs.arcjet.com/rate-limiting/reference
 */
export function slidingWindow<const Characteristics extends readonly string[] = []>(
  options: SlidingWindowRateLimitOptions<Characteristics>,
): [ArcjetSlidingWindowRateLimitRule<CharacteristicProps<Characteristics>>] {
  validateSlidingWindowOptions(options);

  const type = "RATE_LIMIT";
  const version = 0;
  const mode = options.mode === "LIVE" ? "LIVE" : "DRY_RUN";
  const characteristics = Array.isArray(options.characteristics)
    ? options.characteristics
    : undefined;

  const max = options.max;
  const interval = duration.parse(options.interval);

  return [
    {
      type,
      version,
      priority: Priority.RateLimit,
      mode,
      characteristics,
      algorithm: "SLIDING_WINDOW",
      max,
      interval,
      validate(_context, details) {
        validateDetails(details);
      },
      async protect(context, details) {
        const localCharacteristics = characteristics ?? context.characteristics;

        const ruleId = await hasher.hash(
          hasher.string("type", type),
          hasher.uint32("version", version),
          hasher.string("mode", mode),
          hasher.string("algorithm", "SLIDING_WINDOW"),
          hasher.stringSliceOrdered("characteristics", localCharacteristics),
          // Match is deprecated so it is always an empty string in the newest SDKs
          hasher.string("match", ""),
          hasher.uint32("max", max),
          hasher.uint32("interval", interval),
        );

        const analyzeContext = {
          characteristics: localCharacteristics,
          log: context.log,
        };

        // Without WebAssembly there is no local fingerprint. The empty
        // fingerprint never hits the cache, so this rule is `NOT_RUN` locally
        // and Decide, which fingerprints the request itself, evaluates it.
        const fingerprint =
          (await unlessWasmUnavailable(
            analyze.generateFingerprint(analyzeContext, toAnalyzeRequest(details)),
          )) ?? "";

        const [cached, ttl] = await context.cache.get(ruleId, fingerprint);
        if (cached && cached.reason.isRateLimit()) {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl,
            state: "CACHED",
            conclusion: cached.conclusion,
            // We rebuild the `ArcjetRateLimitReason` because we need to adjust
            // the `reset` based on the current time-to-live
            reason: new ArcjetRateLimitReason({
              max: cached.reason.max,
              remaining: cached.reason.remaining,
              reset: ttl,
              window: cached.reason.window,
              resetTime: cached.reason.resetTime,
            }),
          });
        }

        return new ArcjetRuleResult({
          ruleId,
          fingerprint,
          ttl: 0,
          state: "NOT_RUN",
          conclusion: "ALLOW",
          reason: new ArcjetRateLimitReason({
            max: 0,
            remaining: 0,
            reset: 0,
            window: 0,
          }),
        });
      },
    },
  ];
}

/**
 * Turn a protocol entity name into a `SensitiveInfoEntity`.
 *
 * Note that the protocol uses `SCREAM_CASE` whereas the Wasm
 * interface uses `kebab-case`.
 *
 * @param entity
 *   Entity name.
 * @returns
 *   Entity object.
 */
function protocolSensitiveInfoEntitiesToAnalyze(entity: unknown): SensitiveInfoEntity {
  if (typeof entity !== "string") {
    throw new Error("invalid entity type");
  }

  if (entity === "EMAIL") {
    return { tag: "email" };
  }

  if (entity === "PHONE_NUMBER") {
    return { tag: "phone-number" };
  }

  if (entity === "IP_ADDRESS") {
    return { tag: "ip-address" };
  }

  if (entity === "CREDIT_CARD_NUMBER") {
    return { tag: "credit-card-number" };
  }

  if (entity === "MEDICAL_RECORD_NUMBER") {
    return { tag: "medical-record-number" };
  }

  if (entity === "HEALTH_PLAN_BENEFICIARY_NUMBER") {
    return { tag: "health-plan-beneficiary-number" };
  }

  if (entity === "LICENSE_PLATE_NUMBER") {
    return { tag: "license-plate-number" };
  }

  if (entity === "VEHICLE_IDENTIFICATION_NUMBER") {
    return { tag: "vehicle-identification-number" };
  }

  if (entity === "DEVICE_IDENTIFIER") {
    return { tag: "device-identifier" };
  }

  return { tag: "custom", val: entity };
}

/**
 * Turn a `SensitiveInfoEntity` object into a protocol name.
 *
 * Note that the protocol uses `SCREAM_CASE` whereas the Wasm
 * interface uses `kebab-case`.
 *
 * @param entity
 *   Entity object.
 * @returns
 *   Entity name.
 */
function analyzeSensitiveInfoEntitiesToString(entity: SensitiveInfoEntity): string {
  if (entity.tag === "email") {
    return "EMAIL";
  }

  if (entity.tag === "ip-address") {
    return "IP_ADDRESS";
  }

  if (entity.tag === "credit-card-number") {
    return "CREDIT_CARD_NUMBER";
  }

  if (entity.tag === "phone-number") {
    return "PHONE_NUMBER";
  }

  if (entity.tag === "medical-record-number") {
    return "MEDICAL_RECORD_NUMBER";
  }

  if (entity.tag === "health-plan-beneficiary-number") {
    return "HEALTH_PLAN_BENEFICIARY_NUMBER";
  }

  if (entity.tag === "license-plate-number") {
    return "LICENSE_PLATE_NUMBER";
  }

  if (entity.tag === "vehicle-identification-number") {
    return "VEHICLE_IDENTIFICATION_NUMBER";
  }

  if (entity.tag === "device-identifier") {
    return "DEVICE_IDENTIFIER";
  }

  return entity.val;
}

/**
 * Convert spans of detected entities from `@arcjet/analyze` to protocol format.
 *
 * @param detectedEntities
 *   Detected entities.
 * @returns
 *   Transformed entities.
 */
function convertAnalyzeDetectedSensitiveInfoEntity(
  detectedEntities: ReadonlyArray<DetectedSensitiveInfoEntity>,
): Array<ArcjetIdentifiedEntity> {
  return detectedEntities.map(({ start, end, identifiedType }) => {
    return {
      start,
      end,
      identifiedType: analyzeSensitiveInfoEntitiesToString(identifiedType),
    };
  });
}

/**
 * Default sensitive-info backend backed by the `@arcjet/analyze` WebAssembly
 * engine.
 *
 * This preserves the existing behavior when no `backend` is provided.
 */
const wasmSensitiveInfoBackend: SensitiveInfoBackend = {
  detect(context, value, entities, options) {
    return analyze.detectSensitiveInfo(
      // `detectSensitiveInfo` only reads `log`, but its context type also
      // requires `characteristics`, so we supply an empty list.
      { log: context.log, characteristics: [] },
      value,
      entities,
      options?.contextWindowSize ?? 1,
      options?.detect,
    );
  },
};

/**
 * An entity name compared for lookalikes: compatibility forms folded (so a
 * full-width name matches its ASCII form), lower case, and only letters and
 * digits. Letters and digits in any script count, so a name with a non-ASCII
 * suffix is its own name.
 *
 * @param value
 *   Entity name.
 * @returns
 *   Comparable form.
 */
function normalizeEntityName(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * The built-in name that `name` most likely meant, when `name` is not built in
 * but looks like one: equal once case and punctuation are ignored, or, for
 * names of five or more letters and digits, a prefix of a built-in or one edit
 * (an insertion, deletion, substitution or swap of neighbours) away from one.
 *
 * @param name
 *   Listed entity name.
 * @param builtIns
 *   Built-in entity names.
 * @returns
 *   The built-in name, or `undefined`.
 */
function lookalikeBuiltIn(name: string, builtIns: Iterable<string>): string | undefined {
  const wanted = normalizeEntityName(name);
  for (const builtIn of builtIns) {
    if (builtIn === name) return undefined;
  }
  for (const builtIn of builtIns) {
    const candidate = normalizeEntityName(builtIn);
    if (candidate === wanted) return builtIn;
    if (
      Array.from(wanted).length >= 5 &&
      (candidate.startsWith(wanted) || withinOneEdit(Array.from(wanted), Array.from(candidate)))
    ) {
      return builtIn;
    }
  }
  return undefined;
}

function same(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((c, k) => c === y[k]);
}

/**
 * Whether `a` and `b`, as code points, differ by at most one insertion,
 * deletion, substitution or swap of neighbouring characters.
 */
function withinOneEdit(a: readonly string[], b: readonly string[]): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    return (
      same(a.slice(i + 1), b.slice(i + 1)) ||
      (a[i] === b[i + 1] && a[i + 1] === b[i] && same(a.slice(i + 2), b.slice(i + 2)))
    );
  }
  return a.length > b.length ? same(a.slice(i + 1), b.slice(i)) : same(a.slice(i), b.slice(i + 1));
}

/**
 * Built-in {@linkcode ArcjetSensitiveInfoType} values that the default (WASM)
 * backend detects.
 */
const defaultSensitiveInfoTypes: ReadonlySet<string> = new Set([
  "EMAIL",
  "PHONE_NUMBER",
  "IP_ADDRESS",
  "CREDIT_CARD_NUMBER",
]);

/**
 * PHI {@linkcode ArcjetSensitiveInfoType} values. The default (WASM) backend
 * detects them with built-in rules, but only when they are listed in `deny`:
 * the rules never run for an `allow` list, so listing one in `allow` is a
 * configuration error.
 */
const phiSensitiveInfoTypes: ReadonlySet<string> = new Set([
  "MEDICAL_RECORD_NUMBER",
  "HEALTH_PLAN_BENEFICIARY_NUMBER",
  "LICENSE_PLATE_NUMBER",
  "VEHICLE_IDENTIFICATION_NUMBER",
  "DEVICE_IDENTIFIER",
]);

/**
 * Built-in {@linkcode ArcjetSensitiveInfoType} values that the default (WASM)
 * backend cannot detect. Each is only detected when a
 * {@linkcode SensitiveInfoBackend} that supports it is configured (such as
 * `@arcjet/sensitive-info-rampart`), so listing one without a `backend` (and
 * without a custom `detect` function) is a configuration error.
 *
 * This is `ArcjetSensitiveInfoType` minus the four natively-detected PII types
 * (`EMAIL`, `PHONE_NUMBER`, `IP_ADDRESS`, `CREDIT_CARD_NUMBER`) and minus the
 * five PHI types (`MEDICAL_RECORD_NUMBER`, `HEALTH_PLAN_BENEFICIARY_NUMBER`,
 * `LICENSE_PLATE_NUMBER`, `VEHICLE_IDENTIFICATION_NUMBER`, `DEVICE_IDENTIFIER`),
 * which the default backend detects natively when listed in `deny`. Do not add
 * PHI names here; keep it in sync with that union in `@arcjet/protocol`.
 */
const backendOnlySensitiveInfoTypes: ReadonlySet<string> = new Set([
  "GIVEN_NAME",
  "SURNAME",
  "SSN",
  "URL",
  "TAX_ID",
  "BANK_ACCOUNT",
  "ROUTING_NUMBER",
  "GOVERNMENT_ID",
  "PASSPORT",
  "DRIVERS_LICENSE",
  "BUILDING_NUMBER",
  "STREET_NAME",
  "SECONDARY_ADDRESS",
  "CITY",
  "STATE",
  "ZIP_CODE",
]);

/**
 * Arcjet sensitive information detection rule.
 *
 * Applying this rule protects against clients sending you sensitive information
 * such as personally identifiable information (PII) that you do not wish to
 * handle.
 * The rule runs entirely locally so no data ever leaves your environment.
 *
 * This rule includes built-in detections for email addresses, credit/debit card
 * numbers, IP addresses, and phone numbers.
 * You can also provide a custom detection function to identify additional
 * sensitive information.
 *
 * You should pass the value to check to `protect`:
 *
 * ```js
 * const decision = await arcjet.protect(request, { sensitiveInfoValue: "..." });
 * ```
 *
 * The entire request body is checked if no value is provided.
 * This behavior is deprecated: prefer passing the value explicitly.
 *
 * @template DetectedEntities
 *   Custom entity names that are returned from `detect` and optionally listed
 *   in `allow` or `deny`.
 * @template ListedEntities
 *   Entity names that can be listed in the `allow` or `deny` field.
 * @param options
 *   Configuration for the sensitive information detection rule (required).
 * @returns
 *   Sensitive information rule to provide to the SDK in the `rules` field.
 *
 * @example
 *   ```ts
 *   sensitiveInfo({ mode: "LIVE", deny: ["EMAIL"] });
 *   ```
 * @example
 *   ```ts
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [
 *       sensitiveInfo({
 *         mode: "LIVE",
 *         deny: ["EMAIL"],
 *       })
 *     ],
 *   });
 *   ```
 * @example
 *   Custom detection function:
 *
 *   ```ts
 *   function detectDash(tokens: string[]): Array<"CONTAINS_DASH" | undefined> {
 *     return tokens.map((token) => {
 *       if (token.includes("-")) {
 *         return "CONTAINS_DASH";
 *       }
 *     });
 *   }
 *
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [
 *       sensitiveInfo({
 *         mode: "LIVE",
 *         deny: ["EMAIL", "CONTAINS_DASH"],
 *         detect: detectDash,
 *         contextWindowSize: 2,
 *       })
 *     ],
 *   });
 *   ```
 *
 * @link https://docs.arcjet.com/sensitive-info
 * @link https://docs.arcjet.com/sensitive-info/reference
 */
export function sensitiveInfo<
  DetectedEntities extends string | undefined = undefined,
  ListedEntities extends ArcjetSensitiveInfoType | Exclude<DetectedEntities, undefined> =
    | ArcjetSensitiveInfoType
    | Exclude<DetectedEntities, undefined>,
>(
  options: SensitiveInfoOptions<DetectedEntities, ListedEntities>,
): [
  ArcjetSensitiveInfoRule<{
    sensitiveInfoValue?: string | null | undefined;
  }>,
] {
  validateSensitiveInfoOptions(options);

  if (typeof options.allow !== "undefined" && typeof options.deny !== "undefined") {
    throw new Error(
      "`sensitiveInfo` options error: `allow` and `deny` cannot be provided together",
    );
  }
  if (typeof options.allow === "undefined" && typeof options.deny === "undefined") {
    throw new Error("`sensitiveInfo` options error: either `allow` or `deny` must be specified");
  }

  const type = "SENSITIVE_INFO";
  const version = 0;
  const mode = options.mode === "LIVE" ? "LIVE" : "DRY_RUN";
  const allow = options.allow || [];
  const deny = options.deny || [];

  // A name that looks like a built-in type is almost always a typo for it,
  // and a custom `detect` function or backend would never report it.
  for (const entity of new Set([...allow, ...deny])) {
    if (typeof entity !== "string") continue;
    const meant = lookalikeBuiltIn(entity, [
      ...defaultSensitiveInfoTypes,
      ...phiSensitiveInfoTypes,
      ...backendOnlySensitiveInfoTypes,
    ]);
    if (typeof meant !== "undefined") {
      throw new Error(
        `\`sensitiveInfo\` options error: "${entity}" looks like the built-in type "${meant}". ` +
          `Use "${meant}", or give a custom type a name that is not close to a built-in one.`,
      );
    }
  }

  // The PHI rules only run for a `deny` list, so a PHI type in `allow` would
  // silently never match.
  const phiInAllow = [...new Set(allow)].filter((entity) => phiSensitiveInfoTypes.has(entity));
  if (phiInAllow.length > 0) {
    const list = phiInAllow.map((entity) => `"${entity}"`).join(", ");
    throw new Error(
      `\`sensitiveInfo\` options error: ${list} ${phiInAllow.length === 1 ? "is a PHI type" : "are PHI types"} ` +
        "and can only be listed in `deny`.",
    );
  }

  // Without a custom `detect` function or a backend, only the default (WASM)
  // backend runs, and it cannot identify a name that is not a built-in type, so
  // reject it rather than silently never matching.
  if (typeof options.detect === "undefined" && typeof options.backend === "undefined") {
    const unknown = [...new Set([...allow, ...deny])].filter(
      (entity) =>
        typeof entity !== "string" ||
        (!defaultSensitiveInfoTypes.has(entity) &&
          !phiSensitiveInfoTypes.has(entity) &&
          !backendOnlySensitiveInfoTypes.has(entity)),
    );
    if (unknown.length > 0) {
      const list = unknown.map((entity) => `"${entity}"`).join(", ");
      throw new Error(
        `\`sensitiveInfo\` options error: ${list} ${unknown.length === 1 ? "is not a" : "are not"} ` +
          `built-in sensitive information ${unknown.length === 1 ? "type" : "types"}. ` +
          `Use a built-in type, or provide a custom \`detect\` function or a \`backend\` that identifies ` +
          `${unknown.length === 1 ? "it" : "them"}.`,
      );
    }
  }

  // A configured backend handles its own supported entity types, and a custom
  // `detect` function can identify anything the caller lists. Without either,
  // only the default (WASM) backend runs, which detects `EMAIL`,
  // `PHONE_NUMBER`, `IP_ADDRESS`, and `CREDIT_CARD_NUMBER`. Listing any other
  // built-in type in that case can never match, so surface it as a config error
  // rather than silently doing nothing.
  if (typeof options.backend === "undefined" && typeof options.detect === "undefined") {
    const unsupported = [...new Set([...allow, ...deny])].filter((entity) =>
      backendOnlySensitiveInfoTypes.has(entity),
    );
    if (unsupported.length > 0) {
      const list = unsupported.map((entity) => `"${entity}"`).join(", ");
      const subject = unsupported.length === 1 ? "type is" : "types are";
      const object = unsupported.length === 1 ? "it" : "them";
      throw new Error(
        `\`sensitiveInfo\` options error: the ${list} ${subject} only detected when a ` +
          `\`backend\` that supports ${object} is configured (such as ` +
          `\`@arcjet/sensitive-info-rampart\`) or a custom \`detect\` function is provided. ` +
          `The default backend only detects "EMAIL", "PHONE_NUMBER", "IP_ADDRESS", and ` +
          `"CREDIT_CARD_NUMBER".`,
      );
    }
  }

  return [
    {
      version,
      priority: Priority.SensitiveInfo,
      type,
      mode,
      allow,
      deny,

      validate(_context, details) {
        validateDetails(details);
        // Extra fields are turned into `string` by SDKs and moved onto `extra`.
        // `extra` is already validated to be a `Record<string, string>`.
        // The field is optional so no additional validation is needed.
      },

      async protect(context, details) {
        const ruleId = await hasher.hash(
          hasher.string("type", type),
          hasher.uint32("version", version),
          hasher.string("mode", mode),
          hasher.stringSliceOrdered("allow", allow),
          hasher.stringSliceOrdered("deny", deny),
        );

        const { fingerprint } = context;

        // No cache is implemented here because the fingerprint can be the same
        // while the request body changes. This is also why the `sensitiveInfo`
        // rule results always have a `ttl` of 0.
        let value: string;

        if ("sensitiveInfoValue" in details.extra) {
          value = details.extra.sensitiveInfoValue;
        } else {
          try {
            value = await context.getBody();
          } catch (error) {
            context.log.error("failed to get request body: %s", errorMessage(error));

            return new ArcjetRuleResult({
              ruleId,
              fingerprint,
              ttl: 0,
              state: "NOT_RUN",
              conclusion: "ERROR",
              reason: new ArcjetErrorReason(
                "Cannot read body for sensitive info detection: " + errorMessage(error),
              ),
            });
          }
        }

        const backend = options.backend || wasmSensitiveInfoBackend;
        const state = mode === "LIVE" ? "RUN" : "DRY_RUN";

        // A backend that declares a scan limit is never handed a longer value:
        // scanning only part of it would let the rest through unchecked, and
        // scanning all of it lets one request tie up the backend. Deny instead,
        // without calling `detect`. The message carries lengths only, never the
        // text.
        const maxInputChars = backend.maxInputChars;
        if (typeof maxInputChars === "number" && value.length > maxInputChars) {
          const message = `sensitive info input of ${value.length} characters exceeds the backend limit of ${maxInputChars}`;
          // A logger that throws must not undo the denial, so the warning is
          // best effort.
          try {
            context.log.warn("%s; denying without scanning", message);
          } catch {
            // Ignore: the denial below is what matters.
          }

          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl: 0,
            state,
            conclusion: "DENY",
            reason: new ArcjetErrorReason(message),
          });
        }

        let convertedDetect = undefined;
        if (typeof options.detect !== "undefined") {
          const detect = options.detect;
          // Keep one result per token: an `undefined` slot means "not
          // sensitive" for that token, and dropping it would move every later
          // result onto the wrong token.
          convertedDetect = (tokens: string[]) => {
            const run = () => {
              try {
                return detect(tokens);
              } catch {
                // The rule result can be reported to Arcjet, and the
                // callback's error can quote the tokens it was given.
                throw new Error("sensitive info `detect` callback failed");
              }
            };
            return run().map((e) =>
              typeof e === "undefined" ? undefined : protocolSensitiveInfoEntitiesToAnalyze(e),
            );
          };
        }

        let entitiesTag: "allow" | "deny" = "allow";
        let entitiesVal: Array<ReturnType<typeof protocolSensitiveInfoEntitiesToAnalyze>> = [];

        if (Array.isArray(options.allow)) {
          entitiesTag = "allow";
          entitiesVal = options.allow
            .filter((e) => typeof e !== "undefined")
            .map(protocolSensitiveInfoEntitiesToAnalyze);
        }

        if (Array.isArray(options.deny)) {
          entitiesTag = "deny";
          entitiesVal = options.deny
            .filter((e) => typeof e !== "undefined")
            .map(protocolSensitiveInfoEntitiesToAnalyze);
        }

        const entities = {
          tag: entitiesTag,
          val: entitiesVal,
        };

        let result: Awaited<ReturnType<SensitiveInfoBackend["detect"]>>;

        // Decide never evaluates this rule, so a backend that cannot run
        // (including the default one without WebAssembly) is an ERROR, which
        // `protect()` adds to the decision.
        try {
          result = await backend.detect(context, value, entities, {
            contextWindowSize: options.contextWindowSize || 1,
            detect: convertedDetect,
          });
        } catch (error) {
          // A scan that failed part way still reports what it found: a
          // denial already known stands, with the error as its reason, so the
          // failure is reported without letting the request through. Rule
          // results can be reported to Arcjet, so the message is fixed for an
          // incomplete scan and for any error from a configured backend,
          // whose message can quote the scanned value. The default backend's
          // errors are the SDK's own.
          const denied = incompleteScanDenied(error).length > 0;
          let reason: ArcjetErrorReason;
          if (denied) {
            reason = new ArcjetErrorReason("sensitive info scan incomplete; denying what it found");
          } else if (typeof options.backend !== "undefined") {
            reason = new ArcjetErrorReason("sensitive info backend failed");
          } else {
            reason = new ArcjetErrorReason(error);
          }
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl: 0,
            state,
            conclusion: denied ? "DENY" : "ERROR",
            reason,
          });
        }

        const reason = new ArcjetSensitiveInfoReason({
          denied: convertAnalyzeDetectedSensitiveInfoEntity(result.denied),
          allowed: convertAnalyzeDetectedSensitiveInfoEntity(result.allowed),
        });

        if (result.denied.length === 0) {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl: 0,
            state,
            conclusion: "ALLOW",
            reason,
          });
        } else {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl: 0,
            state,
            conclusion: "DENY",
            reason,
          });
        }
      },
    },
  ];
}

/**
 * Arcjet email validation rule.
 *
 * Applying this rule allows you to validate and verify an email address.
 *
 * The first step of the analysis is to validate the email address syntax.
 * This runs locally within the SDK and validates the email address is in the
 * correct format.
 * If the email syntax is valid, the SDK will pass the email address to the
 * Arcjet cloud API to verify the email address.
 * This performs several checks, depending on the rule configuration.
 *
 * @param options
 *   Configuration for the email validation rule (required).
 * @returns
 *   Email rule to provide to the SDK in the `rules` field.
 *
 * @example
 *   ```ts
 *   validateEmail({ mode: "LIVE", deny: ["DISPOSABLE", "INVALID"] });
 *   ```
 * @example
 *   ```ts
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [
 *       validateEmail({
 *         mode: "LIVE",
 *         deny: ["DISPOSABLE", "INVALID"]
 *       })
 *     ],
 *   });
 *   ```
 *
 * @link https://docs.arcjet.com/email-validation
 * @link https://docs.arcjet.com/email-validation/reference
 */
export function validateEmail(options: EmailOptions): [ArcjetEmailRule<{ email: string }>] {
  validateEmailOptions(options);

  if (typeof options.allow !== "undefined" && typeof options.deny !== "undefined") {
    throw new Error(
      "`validateEmail` options error: `allow` and `deny` cannot be provided together",
    );
  }
  if (typeof options.allow === "undefined" && typeof options.deny === "undefined") {
    throw new Error("`validateEmail` options error: either `allow` or `deny` must be specified");
  }

  const type = "EMAIL";
  const version = 0;
  const mode = options.mode === "LIVE" ? "LIVE" : "DRY_RUN";
  const allow = options.allow ?? [];
  const deny = options.deny ?? [];
  const requireTopLevelDomain = options.requireTopLevelDomain ?? true;
  const allowDomainLiteral = options.allowDomainLiteral ?? false;

  let config: EmailValidationConfig = {
    tag: "deny-email-validation-config",
    val: {
      requireTopLevelDomain,
      allowDomainLiteral,
      deny: [],
    },
  };

  if (typeof options.allow !== "undefined") {
    config = {
      tag: "allow-email-validation-config",
      val: {
        requireTopLevelDomain,
        allowDomainLiteral,
        allow: options.allow,
      },
    };
  }

  if (typeof options.deny !== "undefined") {
    config = {
      tag: "deny-email-validation-config",
      val: {
        requireTopLevelDomain,
        allowDomainLiteral,
        deny: options.deny,
      },
    };
  }

  return [
    {
      version,
      priority: Priority.EmailValidation,

      type,
      mode,
      allow,
      deny,
      requireTopLevelDomain,
      allowDomainLiteral,

      validate(_context, details) {
        validateDetails(details);
        // `email` is already validated to be a `string | undefined`.
        assert(typeof details.email === "string", "ValidateEmail requires `email` to be set.");
      },

      async protect(
        context: ArcjetContext,
        { email }: ArcjetRequestDetails & { email: string },
      ): Promise<ArcjetRuleResult> {
        const ruleId = await hasher.hash(
          hasher.string("type", type),
          hasher.uint32("version", version),
          hasher.string("mode", mode),
          hasher.stringSliceOrdered("allow", allow),
          hasher.stringSliceOrdered("deny", deny),
          hasher.bool("requireTopLevelDomain", requireTopLevelDomain),
          hasher.bool("allowDomainLiteral", allowDomainLiteral),
        );

        const { fingerprint } = context;

        // No cache is implemented here because the fingerprint can be the same
        // while the email changes. This is also why the `email` rule results
        // always have a `ttl` of 0.

        const result = await unlessWasmUnavailable(analyze.isValidEmail(context, email, config));
        if (typeof result === "undefined") {
          return deferredToDecide(ruleId, fingerprint, new ArcjetEmailReason({ emailTypes: [] }));
        }

        const state = mode === "LIVE" ? "RUN" : "DRY_RUN";
        if (result.validity === "valid") {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl: 0,
            state,
            conclusion: "ALLOW",
            reason: new ArcjetEmailReason({ emailTypes: [] }),
          });
        } else {
          const typedEmailTypes = result.blocked.filter(isEmailType);

          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl: 0,
            state,
            conclusion: "DENY",
            reason: new ArcjetEmailReason({
              emailTypes: typedEmailTypes,
            }),
          });
        }
      },
    },
  ];
}

/**
 * Arcjet bot detection rule.
 *
 * Applying this rule allows you to manage traffic by automated clients and
 * bots.
 *
 * Bots can be good (such as search engine crawlers or monitoring agents) or bad
 * (such as scrapers or automated scripts).
 * Arcjet allows you to configure which bots you want to allow or deny by
 * specific bot names such as curl, as well as by category such as search
 * engine bots.
 *
 * Bots are detected based on various signals such as the user agent, IP
 * address, DNS records, and more.
 *
 * @param options
 *   Configuration for the bot rule (required).
 * @returns
 *   Bot rule to provide to the SDK in the `rules` field.
 *
 * @example
 *   Allow search engine bots and curl, deny all other bots:
 *
 *   ```ts
 *   detectBot({ mode: "LIVE", allow: ["CATEGORY:SEARCH_ENGINE", "CURL"] });
 *   ```
 * @example
 *   Allow search engine bots and curl, deny all other bots:
 *
 *   ```ts
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [
 *       detectBot({
 *         mode: "LIVE",
 *         allow: ["CATEGORY:SEARCH_ENGINE", "CURL"]
 *       })
 *     ],
 *   });
 *   ```
 * @example
 *   Deny AI crawlers, allow all other bots:
 *
 *   ```ts
 *   detectBot({ mode: "LIVE", deny: ["CATEGORY:AI"] });
 *   ```
 * @example
 *   Deny AI crawlers, allows all other bots:
 *
 *   ```ts
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [
 *       detectBot({
 *         mode: "LIVE",
 *         deny: ["CATEGORY:AI"]
 *       })
 *     ],
 *   });
 *   ```
 *
 * @link https://docs.arcjet.com/bot-protection
 * @link https://docs.arcjet.com/bot-protection/identifying-bots
 * @link https://docs.arcjet.com/bot-protection/reference
 */
export function detectBot(options: BotOptions): [ArcjetBotRule<{}>] {
  validateBotOptions(options);

  if (typeof options.allow !== "undefined" && typeof options.deny !== "undefined") {
    throw new Error("`detectBot` options error: `allow` and `deny` cannot be provided together");
  }
  if (typeof options.allow === "undefined" && typeof options.deny === "undefined") {
    throw new Error("`detectBot` options error: either `allow` or `deny` must be specified");
  }

  const type = "BOT";
  const version = 0;
  const mode = options.mode === "LIVE" ? "LIVE" : "DRY_RUN";
  const allow = options.allow ?? [];
  const deny = options.deny ?? [];

  let config: BotConfig = {
    tag: "allowed-bot-config",
    val: {
      entities: [],
      skipCustomDetect: true,
    },
  };
  if (typeof options.allow !== "undefined") {
    config = {
      tag: "allowed-bot-config",
      val: {
        entities: options.allow,
        skipCustomDetect: true,
      },
    };
  }

  if (typeof options.deny !== "undefined") {
    config = {
      tag: "denied-bot-config",
      val: {
        entities: options.deny,
        skipCustomDetect: true,
      },
    };
  }

  return [
    {
      version,
      priority: Priority.BotDetection,

      type,
      mode,
      allow,
      deny,

      validate(_context, details) {
        validateDetails(details);
        // `headers` is already validated to be a `Headers` interface.
        if (details.headers.get("user-agent") === null) {
          throw new Error("DetectBot requires `user-agent` header to be set.");
        }
      },

      /**
       * Attempts to call the bot detection on the headers.
       */
      async protect(context, request) {
        const ruleId = await hasher.hash(
          hasher.string("type", type),
          hasher.uint32("version", version),
          hasher.string("mode", mode),
          hasher.stringSliceOrdered("allow", allow),
          hasher.stringSliceOrdered("deny", deny),
        );

        const { fingerprint } = context;

        const [cached, ttl] = await context.cache.get(ruleId, fingerprint);
        if (cached) {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl,
            state: "CACHED",
            conclusion: cached.conclusion,
            reason: cached.reason,
          });
        }

        const result = await unlessWasmUnavailable(
          analyze.detectBot(context, toAnalyzeRequest(request), config),
        );

        if (typeof result === "undefined") {
          return deferredToDecide(
            ruleId,
            fingerprint,
            new ArcjetBotReason({ allowed: [], denied: [], verified: false, spoofed: false }),
          );
        }

        const state = mode === "LIVE" ? "RUN" : "DRY_RUN";

        // If this is a bot and of a type that we want to block, then block!
        if (result.denied.length > 0) {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl: 60,
            state,
            conclusion: "DENY",
            reason: new ArcjetBotReason({
              allowed: result.allowed,
              denied: result.denied,
              verified: result.verified,
              spoofed: result.spoofed,
            }),
          });
        } else {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl: 0,
            state,
            conclusion: "ALLOW",
            reason: new ArcjetBotReason({
              allowed: result.allowed,
              denied: result.denied,
              verified: result.verified,
              spoofed: result.spoofed,
            }),
          });
        }
      },
    },
  ];
}

/**
 * Configuration for the Shield WAF rule.
 */
export type ShieldOptions = {
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when the rate limit is exceeded.
   */
  mode?: ArcjetMode;
};

/**
 * Configuration for the prompt injection detection rule.
 */
export type DetectPromptInjectionOptions = {
  /**
   * Block mode of the rule (default: `"DRY_RUN"`).
   *
   * `"DRY_RUN"` will allow all requests while still providing access to the
   * rule results.
   * `"LIVE"` will block requests when prompt injection is detected.
   */
  mode?: ArcjetMode;
};

/**
 * Arcjet Shield WAF rule.
 *
 * Applying this rule protects your application against common attacks,
 * including the OWASP Top 10.
 *
 * The Arcjet Shield WAF analyzes every request to your application to detect
 * suspicious activity.
 * Once a certain suspicion threshold is reached,
 * subsequent requests from that client are blocked for a period of time.
 *
 * @param options
 *   Configuration for the Shield rule.
 * @returns
 *   Shield rule to provide to the SDK in the `rules` field.
 *
 * @example
 *   ```ts
 *   shield({ mode: "LIVE" });
 *   ```
 * @example
 *   ```ts
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [shield({ mode: "LIVE" })],
 *   });
 *   ```
 *
 * @link https://docs.arcjet.com/shield
 * @link https://docs.arcjet.com/shield/reference
 */
export function shield(options: ShieldOptions): [ArcjetShieldRule<{}>] {
  validateShieldOptions(options);

  const type = "SHIELD";
  const version = 0;
  const mode = options.mode === "LIVE" ? "LIVE" : "DRY_RUN";

  return [
    {
      type,
      version,
      priority: Priority.Shield,
      mode,
      validate(_context, details) {
        validateDetails(details);
      },
      async protect(context, details) {
        // TODO(#1989): Prefer characteristics defined on rule once available
        const localCharacteristics = context.characteristics;

        const ruleId = await hasher.hash(
          hasher.string("type", type),
          hasher.uint32("version", version),
          hasher.string("mode", mode),
          hasher.stringSliceOrdered("characteristics", localCharacteristics),
        );

        const analyzeContext = {
          characteristics: localCharacteristics,
          log: context.log,
        };

        // Without WebAssembly there is no local fingerprint. The empty
        // fingerprint never hits the cache, so this rule is `NOT_RUN` locally
        // and Decide, which fingerprints the request itself, evaluates it.
        const fingerprint =
          (await unlessWasmUnavailable(
            analyze.generateFingerprint(analyzeContext, toAnalyzeRequest(details)),
          )) ?? "";

        const [cached, ttl] = await context.cache.get(ruleId, fingerprint);
        if (cached) {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl,
            state: "CACHED",
            conclusion: cached.conclusion,
            reason: cached.reason,
          });
        }

        return new ArcjetRuleResult({
          ruleId,
          fingerprint,
          ttl: 0,
          state: "NOT_RUN",
          conclusion: "ALLOW",
          reason: new ArcjetShieldReason({
            shieldTriggered: false,
          }),
        });
      },
    },
  ];
}

/**
 * Arcjet prompt injection detection rule.
 *
 * Analyzes LLM prompts to detect prompt injection attempts.
 *
 * The Arcjet prompt injection detection rule analyzes prompts sent to LLM
 * applications to detect jailbreak and injection attempts.
 * The analysis is performed through Arcjet's Cloud API.
 *
 * @param options
 *   Configuration for the prompt injection detection rule.
 * @returns
 *   Prompt injection detection rule to provide to the SDK in the `rules` field.
 *
 * @example
 *   ```ts
 *   detectPromptInjection({ mode: "LIVE" });
 *   ```
 * @example
 *   ```ts
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [detectPromptInjection({ mode: "LIVE" })],
 *   });
 *   ```
 */
export function detectPromptInjection(
  options: DetectPromptInjectionOptions = {},
): [ArcjetPromptInjectionDetectionRule] {
  validateDetectPromptInjectionOptions(options);

  const type = "PROMPT_INJECTION_DETECTION";
  const version = 0;
  const mode = options.mode === "LIVE" ? "LIVE" : "DRY_RUN";

  return [
    {
      type,
      version,
      priority: Priority.DetectPromptInjection,
      mode,
      validate(
        _context: ArcjetContext,
        details: unknown,
      ): asserts details is ArcjetRequestDetails & {
        detectPromptInjectionMessage: string;
      } {
        validateDetails(details);

        // Validate that detectPromptInjectionMessage exists and is a string
        if (!("detectPromptInjectionMessage" in details.extra)) {
          throw new Error(
            "detectPromptInjection rule requires `detectPromptInjectionMessage` to be set",
          );
        }

        const message = details.extra.detectPromptInjectionMessage;
        if (typeof message !== "string") {
          throw new Error(
            "detectPromptInjection rule requires `detectPromptInjectionMessage` to be a string",
          );
        }

        if (message.length === 0) {
          throw new Error(
            "detectPromptInjection rule requires `detectPromptInjectionMessage` to be non-empty",
          );
        }
      },
      async protect(
        context: ArcjetContext,
        _details: ArcjetRequestDetails & {
          detectPromptInjectionMessage: string;
        },
      ): Promise<ArcjetRuleResult> {
        const ruleId = await hasher.hash(
          hasher.string("type", type),
          hasher.uint32("version", version),
          hasher.string("mode", mode),
        );

        const { fingerprint } = context;

        const [cached, ttl] = await context.cache.get(ruleId, fingerprint);
        if (cached) {
          return new ArcjetRuleResult({
            ruleId,
            fingerprint,
            ttl,
            state: "CACHED",
            conclusion: cached.conclusion,
            reason: cached.reason,
          });
        }

        // Prompt injection detection is server-side only
        // Return NOT_RUN to allow the server to analyze the message
        return new ArcjetRuleResult({
          ruleId,
          fingerprint,
          ttl: 0,
          state: "NOT_RUN",
          conclusion: "ALLOW",
          reason: new ArcjetPromptInjectionReason({
            injectionDetected: false,
          }),
        });
      },
    },
  ];
}

/**
 * Arcjet prompt injection detection rule.
 *
 * @deprecated
 *   Use `detectPromptInjection` instead.
 */
export const experimental_detectPromptInjection: typeof detectPromptInjection =
  detectPromptInjection;

/**
 * Configuration for signup form protection rule.
 *
 * @template Characteristics
 *   Characteristics to track a user by.
 */
export type ProtectSignupOptions<Characteristics extends readonly string[]> = {
  /**
   * Configuration for rate limit rule (required).
   */
  rateLimit: SlidingWindowRateLimitOptions<Characteristics>;
  /**
   * Configuration for bot protection rule (required).
   */
  bots: BotOptions;
  /**
   * Configuration for email validation rule (required).
   */
  email: EmailOptions;
};

/**
 * Arcjet signup form protection rule.
 *
 * Applying this rule combines rate limiting, bot protection, and email
 * validation to protect your signup forms from abuse.
 * Using this rule will configure the following:
 *
 * - Rate limiting - signup forms are a common target for bots. Arcjet’s rate
 *   limiting helps to prevent bots and other automated or malicious clients
 *   from submitting your signup form too many times in a short period of time.
 * - Bot protection - signup forms are usually exclusively used by humans, which
 *   means that any automated submissions to the form are likely to be
 *   fraudulent.
 * - Email validation - email addresses should be validated to ensure the signup
 *   is coming from a legitimate user with a real email address that can
 *   actually receive messages.
 *
 * @template Characteristics
 *   Characteristics to track a user by.
 * @param options
 *   Configuration for the signup form protection rule.
 * @returns
 *   Signup form protection rule to provide to the SDK in the `rules` field.
 *
 * @example
 *   Our recommended configuration for most signup forms is:
 *
 *   - Block email addresses with invalid syntax, that are from disposable email providers,
 *     or do not have valid MX records configured.
 *   - Block all bots.
 *   - Apply a rate limit of 5 submissions per 10 minutes from a single IP
 *     address.
 *
 *   ```ts
 *   const aj = arcjet({
 *     key: process.env.ARCJET_KEY,
 *     rules: [
 *      protectSignup({
 *        email: {
 *          mode: "LIVE",
 *          deny: ["DISPOSABLE", "INVALID", "NO_MX_RECORDS"],
 *        },
 *        bots: {
 *          mode: "LIVE",
 *          allow: [], // block all detected bots
 *        },
 *        rateLimit: {
 *          mode: "LIVE",
 *          interval: "10m",
 *          max: 5,
 *        },
 *      }),
 *    ],
 *   });
 *   ```
 *
 * @link https://docs.arcjet.com/signup-protection
 * @link https://docs.arcjet.com/signup-protection/reference
 */
export function protectSignup<const Characteristics extends string[] = []>(
  options: ProtectSignupOptions<Characteristics>,
): [
  rateLimit: ArcjetSlidingWindowRateLimitRule<CharacteristicProps<Characteristics>>,
  bot: ArcjetBotRule<{}>,
  email: ArcjetEmailRule<{ email: string }>,
] {
  validateProtectSignupOptions(options);
  const [rateLimit] = slidingWindow(options.rateLimit);
  const [bot] = detectBot(options.bots);
  const [email] = validateEmail(options.email);
  return [rateLimit, bot, email];
}

/**
 * Arcjet filter rule.
 *
 * Applying this rule lets you block requests using Wireshark-like display
 * filter expressions over HTTP headers, IP addresses, and other request
 * fields.
 * You can quickly enforce rules like allow/deny by country, network, or
 * `user-agent` pattern.
 *
 * See the [reference guide](https://docs.arcjet.com/filters/reference) for
 * more info on the expression language fields, functions, and values.
 *
 * @param options
 *   Configuration (required).
 * @returns
 *   Filter rule.
 *
 * @example
 *   In this example, the expression matches non-VPN GET requests from the US.
 *   Requests matching the expression are allowed, all others are denied.
 *
 *   ```ts
 *   filter({
 *     allow: [
 *       'http.request.method eq "GET" and ip.src.country eq "US" and not ip.src.vpn',
 *     ],
 *     mode: "LIVE",
 *   })
 *   ```
 *
 * @link https://docs.arcjet.com/filters
 * @link https://docs.arcjet.com/filters/reference
 */
export function filter(options: FilterOptions): [ArcjetFilterRule] {
  validateFilterOptions(options);

  const mode = options.mode === "LIVE" ? "LIVE" : "DRY_RUN";
  const allow = options.allow ?? [];
  const deny = options.deny ?? [];

  if (allow.length > 0 && deny.length > 0) {
    throw new Error(
      "`filter` options error: expressions must be passed in either `allow` or `deny` instead of both",
    );
  }
  if (allow.length === 0 && deny.length === 0) {
    throw new Error(
      "`filter` options error: one or more expressions must be passed in `allow` or `deny`",
    );
  }

  const state = mode === "LIVE" ? "RUN" : "DRY_RUN";
  const type = "FILTER";
  const version = 0;

  const ruleIdPromise = hasher.hash(
    hasher.string("type", type),
    hasher.uint32("version", version),
    hasher.string("mode", mode),
    hasher.stringSliceOrdered("allow", allow),
    hasher.stringSliceOrdered("deny", deny),
  );

  return [
    {
      allow,
      deny,
      mode,
      priority: Priority.Filter,
      async protect(context, request) {
        const ruleId = await ruleIdPromise;
        const [cached, ttl] = await context.cache.get(ruleId, context.fingerprint);

        if (cached) {
          return new ArcjetRuleResult({
            conclusion: cached.conclusion,
            fingerprint: context.fingerprint,
            reason: cached.reason,
            ruleId,
            state: "CACHED",
            ttl,
          });
        }

        const request_ = toAnalyzeRequest(request);
        // `extra` fields are turned into `string`.
        // `validate` already checked `filterLocal` to be a `Record<string, string>`.
        const fields = request.extra.filterLocal || "{}";
        let ruleResult: ArcjetRuleResult;

        try {
          const result = await analyze.matchFilters(
            context,
            request_,
            fields,
            allow.length > 0 ? allow : deny,
            allow.length > 0,
          );

          ruleResult = new ArcjetRuleResult({
            conclusion: result.allowed ? "ALLOW" : "DENY",
            fingerprint: context.fingerprint,
            reason: new ArcjetFilterReason(result),
            ruleId,
            state,
            ttl: result.allowed ? 0 : 60,
          });
        } catch (error) {
          // Decide evaluates filter expressions too, but it never sees
          // `filterLocal`. Without WebAssembly, defer to Decide unless the
          // request needs local fields.
          if (isWasmUnavailableError(error) && !request.extra.filterLocal) {
            return deferredToDecide(
              ruleId,
              context.fingerprint,
              new ArcjetFilterReason({ matchedExpressions: [], undeterminedExpressions: [] }),
            );
          }

          ruleResult = new ArcjetRuleResult({
            conclusion: "ERROR",
            fingerprint: context.fingerprint,
            reason: new ArcjetErrorReason(error),
            ruleId,
            state,
            ttl: 0,
          });
        }

        return ruleResult;
      },
      type,
      validate(_context, details) {
        validateDetails(details);
        // The `filterLocal` is turned into `string` by `arcjet.protect` and moved onto `extra`.
        // `extra` is already validated to be a `Record<string, string>`.
        if (details.extra.filterLocal) {
          // Let it throw if non-JSON.
          const fields = JSON.parse(details.extra.filterLocal);
          validateStringRecord("filterLocal", fields);
        }
      },
      version,
    },
  ];
}

/**
 * Configuration for Arcjet.
 *
 * @template Rules
 *   List of rules.
 * @template Characteristics
 *   Characteristics to track a user by.
 */
export interface ArcjetOptions<
  Rules extends [...(Primitive | Product)[]],
  Characteristics extends readonly string[],
> {
  /**
   * API key to identify the site in Arcjet (required).
   */
  key: string;
  /**
   * Rules to apply when protecting a request (required).
   */
  rules: readonly [...Rules];
  /**
   * Characteristics to track a user by (default: `["ip.src"]`).
   * Can also be passed to rules.
   */
  characteristics?: Characteristics;
  /**
   * Client used to make requests to the Arcjet API (optional).
   *
   * This should not be passed by end users but is configured by integrations
   * (such as `@arcjet/next`) or for testing purposes.
   */
  client?: Client;
  /**
   * Log interface to emit useful information from the SDK (optional).
   */
  log?: ArcjetLogger;
}

/**
 * Arcjet instance.
 *
 * Primarily has a `protect()` method to make a decision about how a request
 * should be handled.
 */
export interface Arcjet<Props extends PlainObject> {
  /**
   * Make a decision about how to handle a request.
   *
   * This will analyze the request locally where possible and otherwise call
   * the Arcjet decision API.
   *
   * @param ctx
   *   Additional context for this function call.
   * @param request
   *   Details about the {@linkcode ArcjetRequest} that Arcjet needs to make a
   *   decision.
   * @returns
   *   Promise that resolves to an {@linkcode ArcjetDecision} indicating
   *   Arcjet’s decision about the request.
   */
  protect(ctx: ArcjetAdapterContext, request: ArcjetRequest<Props>): Promise<ArcjetDecision>;

  /**
   * Augment the client with another rule.
   *
   * Useful for varying rules based on criteria in your handler such as
   * different rate limit for logged in users.
   *
   * @param rule
   *   Rule to add to Arcjet.
   * @returns
   *   Arcjet instance augmented with the given rule.
   */
  withRule<Rule extends ArcjetRule>(
    rule: Array<Rule>,
  ): Arcjet<Props & (Rule extends ArcjetRule<infer P> ? P : {})>;
}

/**
 * Create a new Arcjet instance.
 *
 * @template Rules
 *   List of rules.
 * @template Characteristics
 *   Characteristics to track a user by.
 * @param options
 *   Configuration.
 * @returns
 *   Arcjet instance.
 */
export default function arcjet<
  const Rules extends [...(Primitive | Product)[]] = [],
  const Characteristics extends readonly string[] = [],
>(
  options: ArcjetOptions<Rules, Characteristics>,
): Arcjet<ExtraProps<Rules> & CharacteristicProps<Characteristics>> {
  // We destructure here to make the function signature neat when viewed by consumers
  const { key, rules } = options;

  const rt = runtime();

  // TODO: Separate the ArcjetOptions from the SDK Options
  // It is currently optional in the options so users can override it via an SDK
  if (typeof options.log === "undefined") {
    throw new Error("Log is required");
  }
  const log = options.log;

  const perf = new Performance(log);

  // TODO(#207): Remove this when we can default the transport so client is not required
  // It is currently optional in the options so the Next SDK can override it for the user
  if (typeof options.client === "undefined") {
    throw new Error("Client is required");
  }
  const client = options.client;

  // A local cache of block decisions. Might be emphemeral per request,
  // depending on the way the runtime works, but it's worth a try.
  // TODO(#132): Support configurable caching
  const cache = skipEmptyKeys(new MemoryCache<ArcjetCacheEntry>());

  if (!Array.isArray(rules)) {
    throw new Error("Rules are required");
  }

  async function protect<Props extends PlainObject>(
    rules: ArcjetRule[],
    ctx: ArcjetAdapterContext,
    request: ArcjetRequest<Props>,
  ) {
    // This goes against the type definition above, but users might call
    // `protect()` with no value and we don't want to crash
    if (typeof request === "undefined") {
      request = {} as typeof request;
    }

    // Construction stays permissive so module-scope clients can load during
    // builds without `ARCJET_KEY`. `protect()` never throws — surface a clear
    // ERROR decision instead of sending `Authorization: Bearer ` / undefined.
    if (typeof key !== "string" || key.trim().length === 0) {
      log.error("Arcjet API key must be a non-empty string");
      return new ArcjetErrorDecision({
        ttl: 0,
        reason: new ArcjetErrorReason("Arcjet API key must be a non-empty string"),
        results: [],
      });
    }

    const details: ArcjetRequestDetails = Object.freeze({
      ip: request.ip,
      method: request.method,
      protocol: request.protocol,
      host: request.host,
      path: request.path,
      ...(typeof request.rawPath === "string" && request.rawPath.length > 0
        ? { rawPath: request.rawPath }
        : {}),
      headers: new ArcjetHeaders(request.headers),
      cookies: request.cookies,
      query: request.query,
      extra: extraProps(request),
      email: typeof request.email === "string" ? request.email : undefined,
      correlationId: typeof request.correlationId === "string" ? request.correlationId : undefined,
      metadata: isMetadata(request.metadata) ? request.metadata : undefined,
    });

    // Copy of the request details for remote use, which redacts sensitive fields.
    let remoteDetails = { ...details, extra: { ...details.extra } };
    const sensitiveFields = ["filterLocal", "sensitiveInfoValue"];

    for (const field of sensitiveFields) {
      if (remoteDetails.extra[field] !== undefined) {
        remoteDetails.extra[field] = "<redacted>";
      }
    }

    remoteDetails = Object.freeze(remoteDetails);

    // The prompt injection message must reach `decide` unredacted so the
    // server can run inference. Reports, by contrast, are dashboard/logging
    // only — the server never re-runs detection on them — so the raw message
    // (which may contain PII or other sensitive user input) is redacted here,
    // for the same reason `sensitiveInfoValue` is redacted in `remoteDetails`
    // above.
    const reportExtra = { ...remoteDetails.extra };
    if (reportExtra.detectPromptInjectionMessage !== undefined) {
      reportExtra.detectPromptInjectionMessage = "<redacted>";
    }
    const reportDetails = Object.freeze({
      ...remoteDetails,
      extra: reportExtra,
    });

    // `protect()` never throws for bad configuration: return an ERROR decision
    // instead. Use `Array.isArray` rather than a truthy check so a string such
    // as `"ip.src"` is not spread into `["i", "p", ".", "s", "r", "c"]`.
    if (typeof options.characteristics !== "undefined") {
      try {
        validateCharacteristics("characteristics", options.characteristics);
      } catch (error) {
        log.error(
          { error: errorMessage(error) },
          "Invalid characteristics. Please verify your Characteristics.",
        );

        return new ArcjetErrorDecision({
          ttl: 0,
          reason: new ArcjetErrorReason(`Invalid characteristics - ${errorMessage(error)}`),
          // No results because we couldn't create a fingerprint
          results: [],
        });
      }
    }

    const characteristics = Array.isArray(options.characteristics)
      ? [...options.characteristics]
      : [];

    const waitUntil = lookupWaitUntil();

    const baseContext = {
      key,
      log,
      characteristics,
      waitUntil,
      ...ctx,
    };

    let fingerprint = "";

    const logFingerprintPerf = perf.measure("fingerprint");
    try {
      const generated = await unlessWasmUnavailable(
        analyze.generateFingerprint(baseContext, toAnalyzeRequest(details)),
      );
      // Without WebAssembly, keep the empty fingerprint and continue: Decide
      // fingerprints the request and evaluates the rules it supports. The
      // cache ignores the empty key. Other fingerprint failures are
      // configuration problems and still return an ERROR decision below.
      if (typeof generated === "undefined") {
        if (!warnedWasmUnavailable) {
          warnedWasmUnavailable = true;
          log.warn(
            "WebAssembly is not supported in this environment: local analysis is skipped and rules that only run locally return ERROR",
          );
        }
      } else {
        fingerprint = generated;
        log.debug("fingerprint (%s): %s", rt, fingerprint);
      }
    } catch (error) {
      log.error(
        { error: errorMessage(error) },
        "Failed to build fingerprint. Please verify your Characteristics.",
      );

      const decision = new ArcjetErrorDecision({
        ttl: 0,
        reason: new ArcjetErrorReason(`Failed to build fingerprint - ${errorMessage(error)}`),
        // No results because we couldn't create a fingerprint
        results: [],
      });

      // TODO: Consider sending this to Report when we have an infallible fingerprint

      return decision;
    } finally {
      logFingerprintPerf();
    }

    const context: ArcjetContext = Object.freeze({
      ...baseContext,
      cache,
      fingerprint,
      runtime: rt,
    });

    // Passing 0 rules is allowed.
    // It isn’t useful locally, but there could be remote rules.

    if (rules.length > 10) {
      log.error("Failure running rules. Only 10 rules may be specified.");

      const decision = new ArcjetErrorDecision({
        ttl: 0,
        reason: new ArcjetErrorReason("Only 10 rules may be specified"),
        // No results because the sorted rules were too long and we don't want
        // to instantiate a ton of NOT_RUN results
        results: [],
      });

      client.report(
        context,
        reportDetails,
        decision,
        // No rules because we've determined they were too long and we don't
        // want to try to send them to the server
        [],
      );

      return decision;
    }

    const results: ArcjetRuleResult[] = [];
    for (let idx = 0; idx < rules.length; idx++) {
      // Default all rules to NOT_RUN/ALLOW before doing anything
      results[idx] = new ArcjetRuleResult({
        // TODO(#4030): Figure out if we can get each Rule ID before they are run
        ruleId: "",
        fingerprint,
        ttl: 0,
        state: "NOT_RUN",
        conclusion: "ALLOW",
        reason: new ArcjetReason(),
      });

      // Add top-level characteristics to all Rate Limit rules that don't already have
      // their own set of characteristics.
      const candidate_rule = rules[idx];
      if (isRateLimitRule(candidate_rule)) {
        if (typeof candidate_rule.characteristics === "undefined") {
          candidate_rule.characteristics = characteristics;
          rules[idx] = candidate_rule;
        }
      }
    }

    // A signature can change the bot identity independently of User-Agent.
    // Defer bot rules with a signed identity to Arcjet Cloud, including cached
    // unsigned denials, when this request carries a signature attempt.
    const deferSignedBotRules =
      details.headers.has("signature-input") && rules.some(botPolicyMayVerifySignature);

    const logLocalPerf = perf.measure("local");
    try {
      for (const [idx, rule] of rules.entries()) {
        // This re-assignment is a workaround to a TypeScript error with
        // assertions where the name was introduced via a destructure
        const localRule: ArcjetRule = rule;

        const logRulePerf = perf.measure(rule.type);
        try {
          if (typeof localRule.validate !== "function") {
            throw new Error("rule must have a `validate` function");
          }
          localRule.validate(context, details);

          if (typeof localRule.protect !== "function") {
            throw new Error("rule must have a `protect` function");
          }
          if (!(deferSignedBotRules && localRule.type === "BOT")) {
            results[idx] = await localRule.protect(context, details);
          }

          // If a rule didn't return a rule result, we need to stub it to avoid
          // crashing. This should only happen if a user writes a custom local
          // rule incorrectly.
          if (typeof results[idx] === "undefined") {
            results[idx] = new ArcjetRuleResult({
              // TODO(#4030): If we can get the Rule ID before running rules,
              // this can use it
              ruleId: "",
              fingerprint,
              ttl: 0,
              state: "RUN",
              conclusion: "ERROR",
              reason: new ArcjetErrorReason("rule result missing"),
            });
          }

          log.debug(
            {
              id: results[idx].ruleId,
              rule: rule.type,
              fingerprint,
              path: details.path,
              runtime: rt,
              ttl: results[idx].ttl,
              conclusion: results[idx].conclusion,
              reason: results[idx].reason,
            },
            "Local rule result:",
          );
        } catch (err) {
          log.error("Failure running rule: %s due to %s", rule.type, errorMessage(err));

          results[idx] = new ArcjetRuleResult({
            // TODO(#4030): Figure out if we can get a Rule ID in this error case
            ruleId: "",
            fingerprint,
            ttl: 0,
            state: "RUN",
            conclusion: "ERROR",
            reason: new ArcjetErrorReason(err),
          });
        } finally {
          logRulePerf();
        }

        const result = results[idx];

        if (result.isDenied()) {
          // If the rule is not a DRY_RUN, we want to cache non-zero TTL results
          // and return a DENY decision.
          if (result.state !== "DRY_RUN") {
            const decision = new ArcjetDenyDecision({
              ttl: result.ttl,
              reason: result.reason,
              results,
            });

            // Only a DENY decision is reported to avoid creating 2 entries for
            // a request. Upon ALLOW, the `decide` call will create an entry for
            // the request.
            client.report(context, reportDetails, decision, rules);

            if (result.ttl > 0) {
              log.debug(
                {
                  fingerprint: result.fingerprint,
                  conclusion: result.conclusion,
                  reason: result.reason,
                },
                "Caching decision for %d seconds",
                decision.ttl,
              );

              cache.set(
                result.ruleId,
                result.fingerprint,
                {
                  conclusion: result.conclusion,
                  reason: result.reason,
                },
                result.ttl,
              );
            }

            return decision;
          }

          log.warn(
            `Dry run mode is enabled for "%s" rule. Overriding decision. Decision was: DENY`,
            rule.type,
          );
        }
      }
    } finally {
      logLocalPerf();
    }

    // With no cached values, we take a decision remotely. We use a timeout to
    // fail open.
    const logRemotePerf = perf.measure("remote");
    try {
      const logDediceApiPerf = perf.measure("decideApi");
      const decision = await client.decide(context, remoteDetails, rules).finally(() => {
        logDediceApiPerf();
      });

      // If the decision is to block and we have a non-zero TTL, we cache the
      // block locally
      if (decision.isDenied() && decision.ttl > 0) {
        log.debug("decide: Caching block locally for %d seconds", decision.ttl);

        for (const result of decision.results) {
          // Cache all DENY results for local cache lookups
          if (result.conclusion === "DENY") {
            cache.set(
              result.ruleId,
              result.fingerprint,
              {
                conclusion: result.conclusion,
                reason: result.reason,
              },
              result.ttl,
            );
          }
        }
      }

      return withLocalErrors(decision, rules, results);
    } catch (err) {
      log.info("Encountered problem getting remote decision: %s", errorMessage(err));
      const decision = new ArcjetErrorDecision({
        ttl: 0,
        reason: new ArcjetErrorReason(err),
        results,
      });

      client.report(context, reportDetails, decision, rules);

      return decision;
    } finally {
      logRemotePerf();
    }
  }

  // This is a separate function so it can be called recursively
  function createClient<Properties extends PlainObject>(
    rules: Array<ArcjetRule<Properties>>,
  ): Arcjet<Properties> {
    const sortedRules = [...rules].sort(sortRule);

    const client: Arcjet<Properties> = {
      withRule(rule) {
        const newRules: Array<ArcjetRule> = [...rules, ...rule];
        return createClient(newRules);
      },
      protect(ctx, request) {
        return protect(sortedRules, ctx, request);
      },
    };

    return Object.freeze(client);
  }

  return createClient(rules.flat(1));
}

/**
 * Sort rules by priority.
 *
 * @param a
 *   Rule.
 * @param b
 *   Other rule.
 * @returns
 *   Comparison result.
 */
function sortRule(a: ArcjetRule, b: ArcjetRule): number {
  return a.priority - b.priority;
}
