import assert from "node:assert/strict";
import test from "node:test";

import { ArcjetErrorReason, sensitiveInfo } from "arcjet";

import { rampart } from "../dist/index.js";
import type { DetectedSpan } from "../dist/recognizers.js";

// A logger that records `debug` calls so we can assert on them.
function fakeContext() {
  const debugCalls: string[] = [];
  const log = {
    debug: (message: string) => debugCalls.push(message),
    info() {},
    warn() {},
    error() {},
    time() {},
    timeEnd() {},
  };
  // The backend only needs `log`; cast to satisfy the public type.
  return { context: { log } as never, debugCalls };
}

// Mirror how the `sensitiveInfo` rule converts entity strings to the analyze
// tagged-union before handing them to a backend: the four native types use
// their tag, everything else is carried as `custom`.
function toTagged(type: string) {
  switch (type) {
    case "EMAIL":
      return { tag: "email" } as const;
    case "PHONE_NUMBER":
      return { tag: "phone-number" } as const;
    case "IP_ADDRESS":
      return { tag: "ip-address" } as const;
    case "CREDIT_CARD_NUMBER":
      return { tag: "credit-card-number" } as const;
    case "MEDICAL_RECORD_NUMBER":
      return { tag: "medical-record-number" } as const;
    default:
      return { tag: "custom", val: type } as const;
  }
}

function denyEntities(types: string[]) {
  return { tag: "deny" as const, val: types.map(toTagged) };
}

function allowEntities(types: string[]) {
  return { tag: "allow" as const, val: types.map(toTagged) };
}

// A model runner stub so tests never load the ONNX model.
function stubModel(spans: DetectedSpan[]) {
  return async () => spans;
}

test("exposes the public api", async function () {
  assert.deepEqual(Object.keys(await import("../dist/index.js")).sort(), [
    "defaultRecognizers",
    "rampart",
    "rampartEntities",
  ]);
});

test("deny mode denies listed types and allows the rest", async function () {
  const { context } = fakeContext();
  const value = "x@y.com and Alex";
  const backend = rampart({
    recognizers: [],
    runModel: stubModel([{ start: 12, end: 16, type: "GIVEN_NAME" }]),
  });

  // The recognizer is disabled, but EMAIL would not be denied here anyway.
  const result = await backend.detect(context, value, denyEntities(["GIVEN_NAME"]));

  assert.equal(result.denied.length, 1);
  assert.deepEqual(result.denied[0].identifiedType, {
    tag: "custom",
    val: "GIVEN_NAME",
  });
  assert.equal(value.slice(result.denied[0].start, result.denied[0].end), "Alex");
  assert.equal(result.allowed.length, 0);
});

test("allow mode denies everything not listed", async function () {
  const { context } = fakeContext();
  const value = "Alex at HQ";
  const backend = rampart({
    recognizers: [],
    runModel: stubModel([
      { start: 0, end: 4, type: "GIVEN_NAME" },
      { start: 8, end: 10, type: "CITY" },
    ]),
  });

  const result = await backend.detect(context, value, allowEntities(["GIVEN_NAME"]));

  assert.deepEqual(
    result.allowed.map((e) => value.slice(e.start, e.end)),
    ["Alex"],
  );
  assert.deepEqual(
    result.denied.map((e) => value.slice(e.start, e.end)),
    ["HQ"],
  );
});

test("recognizer spans win over overlapping model spans", async function () {
  const { context } = fakeContext();
  const value = "card 4111 1111 1111 1111";
  // Model wrongly claims the card digits are a bank account.
  const backend = rampart({
    runModel: stubModel([{ start: 5, end: 24, type: "BANK_ACCOUNT" }]),
  });

  const result = await backend.detect(
    context,
    value,
    denyEntities(["CREDIT_CARD_NUMBER", "BANK_ACCOUNT"]),
  );

  // Only one span survives the overlap, and it is the recognizer's card.
  assert.equal(result.denied.length, 1);
  assert.deepEqual(result.denied[0].identifiedType, {
    tag: "credit-card-number",
  });
});

test("card numbers are found with the recognizers disabled", async function () {
  const { context } = fakeContext();
  const backend = rampart({ recognizers: [], runModel: stubModel([]) });

  const result = await backend.detect(
    context,
    "card 4111 1111 1111 1111",
    denyEntities(["CREDIT_CARD_NUMBER"]),
  );

  assert.deepEqual(result.denied, [
    { start: 5, end: 24, identifiedType: { tag: "credit-card-number" } },
  ]);
});

test("the model's card labels are not used", async function () {
  const { context } = fakeContext();
  const backend = rampart({
    runModel: stubModel([{ start: 6, end: 11, type: "CREDIT_CARD_NUMBER" }]),
  });

  const result = await backend.detect(
    context,
    "order 12345 shipped",
    denyEntities(["CREDIT_CARD_NUMBER"]),
  );

  assert.deepEqual(result.denied, []);
});

test("a card number is kept when a longer span overlaps it", async function () {
  const { context } = fakeContext();
  const backend = rampart({
    runModel: stubModel([{ start: 0, end: 24, type: "STREET_NAME" }]),
  });

  const result = await backend.detect(
    context,
    "card 4111 1111 1111 1111",
    denyEntities(["CREDIT_CARD_NUMBER"]),
  );

  assert.deepEqual(result.denied, [
    { start: 5, end: 24, identifiedType: { tag: "credit-card-number" } },
  ]);
});

test("a short recognizer span does not delete a longer overlapping entity", async function () {
  const { context } = fakeContext();
  // "1 Infinite Loop" — the model spans the whole street ([0,15)); a stray
  // recognizer match on the leading digit ([0,1)) must not suppress it.
  const value = "1 Infinite Loop";
  const backend = rampart({
    recognizers: [() => [{ start: 0, end: 1, type: "PHONE_NUMBER" }]],
    runModel: stubModel([{ start: 0, end: 15, type: "STREET_NAME" }]),
  });

  const result = await backend.detect(
    context,
    value,
    denyEntities(["STREET_NAME", "PHONE_NUMBER"]),
  );

  // The longer STREET_NAME span wins the overlap.
  assert.equal(result.denied.length, 1);
  assert.deepEqual(result.denied[0].identifiedType, {
    tag: "custom",
    val: "STREET_NAME",
  });
  assert.equal(value.slice(result.denied[0].start, result.denied[0].end), value);
});

test("native types use their analyze tag, others are custom", async function () {
  const { context } = fakeContext();
  const value = "reach me at a@b.com";
  const backend = rampart({ runModel: stubModel([]) });

  const result = await backend.detect(context, value, denyEntities(["EMAIL"]));

  assert.deepEqual(result.denied[0].identifiedType, { tag: "email" });
});

test("maps each native type to its analyze tag", async function () {
  const { context } = fakeContext();
  const value = "192.168.1.1 +1 (415) 555-2671 a@b.com 4111 1111 1111 1111";
  const phone = "+1 (415) 555-2671";
  const phoneStart = value.indexOf(phone);
  const backend = rampart({
    runModel: stubModel([
      {
        start: phoneStart,
        end: phoneStart + phone.length,
        type: "PHONE_NUMBER",
      },
    ]),
  });

  const result = await backend.detect(
    context,
    value,
    denyEntities(["IP_ADDRESS", "PHONE_NUMBER", "EMAIL", "CREDIT_CARD_NUMBER"]),
  );

  const tags = result.denied.map((entity) =>
    entity.identifiedType.tag === "custom" ? entity.identifiedType.val : entity.identifiedType.tag,
  );
  assert.ok(tags.includes("ip-address"));
  assert.ok(tags.includes("phone-number"));
  assert.ok(tags.includes("email"));
  assert.ok(tags.includes("credit-card-number"));
});

test("the detect callback is ignored but logged", async function () {
  const { context, debugCalls } = fakeContext();
  const backend = rampart({ recognizers: [], runModel: stubModel([]) });

  await backend.detect(context, "anything", denyEntities(["GIVEN_NAME"]), {
    detect: () => [],
  });

  assert.equal(debugCalls.length, 1);
  assert.match(debugCalls[0], /detect/);
});

test("returns a result shape compatible with the rule", async function () {
  const { context } = fakeContext();
  const backend = rampart({ recognizers: [], runModel: stubModel([]) });
  const result = await backend.detect(context, "", denyEntities([]));
  assert.deepEqual(result, { allowed: [], denied: [] });
});

test("declares a default `maxInputChars` of 100_000", function () {
  const backend = rampart({ runModel: stubModel([]) });
  assert.equal(backend.maxInputChars, 100_000);
});

test("exposes a custom `maxInputChars`", function () {
  const backend = rampart({ maxInputChars: 2_000, runModel: stubModel([]) });
  assert.equal(backend.maxInputChars, 2_000);
});

test("rejects a `maxInputChars` that is not a positive safe integer", function () {
  for (const maxInputChars of [
    0,
    -1,
    1.5,
    Infinity,
    -Infinity,
    NaN,
    Number.MAX_SAFE_INTEGER + 1,
    "100",
  ]) {
    assert.throws(
      () => rampart({ maxInputChars: maxInputChars as number, runModel: stubModel([]) }),
      /`rampart` options error: `maxInputChars` must be a positive safe integer/,
      `expected ${String(maxInputChars)} to be rejected`,
    );
  }
});

test("accepts a `maxInputChars` of 1 and `Number.MAX_SAFE_INTEGER`", function () {
  assert.equal(rampart({ maxInputChars: 1, runModel: stubModel([]) }).maxInputChars, 1);
  assert.equal(
    rampart({ maxInputChars: Number.MAX_SAFE_INTEGER, runModel: stubModel([]) }).maxInputChars,
    Number.MAX_SAFE_INTEGER,
  );
});

test("the `sensitiveInfo` rule denies input over the limit without running the model", async function () {
  const warnCalls: unknown[][] = [];
  let modelCalls = 0;
  const backend = rampart({
    maxInputChars: 10,
    recognizers: [],
    runModel: async () => {
      modelCalls++;
      return [];
    },
  });
  const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend });
  const context = {
    key: "test-key",
    fingerprint: "test-fingerprint",
    runtime: "test",
    log: {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => warnCalls.push(args),
      error() {},
    },
    characteristics: [],
    cache: {} as never,
    getBody: () => Promise.reject(new Error("unused")),
  };
  const details = {
    ip: "1.1.1.1",
    method: "POST",
    protocol: "http:",
    host: "example.com",
    path: "/",
    headers: new Headers(),
    cookies: "",
    query: "",
  };

  const atLimit = await rule.protect(context, {
    ...details,
    extra: { sensitiveInfoValue: "Alex Rive." },
  });
  assert.equal(atLimit.conclusion, "ALLOW");
  assert.equal(modelCalls, 1);

  const secret = "Alex Rivera";
  const over = await rule.protect(context, { ...details, extra: { sensitiveInfoValue: secret } });
  assert.equal(modelCalls, 1);
  assert.equal(over.conclusion, "DENY");
  assert.equal(over.state, "RUN");
  assert.ok(over.reason instanceof ArcjetErrorReason);
  assert.equal(
    over.reason.message,
    "sensitive info input of 11 characters exceeds the backend limit of 10",
  );
  assert.equal(warnCalls.length, 1);
  assert.equal(JSON.stringify(warnCalls).includes(secret), false);
});

test("a recognizer's card labels are not used", async function () {
  const { context } = fakeContext();
  const backend = rampart({
    recognizers: [() => [{ start: 6, end: 11, type: "CREDIT_CARD_NUMBER" }]],
    runModel: stubModel([]),
  });

  const result = await backend.detect(
    context,
    "order 12345 shipped",
    denyEntities(["CREDIT_CARD_NUMBER"]),
  );

  assert.deepEqual(result.denied, []);
});

test("a failed card scan is reported with what the rest of the scan denied", async function (t) {
  t.mock.method(WebAssembly, "instantiate", () => Promise.reject(new Error("no wasm")));
  const { context } = fakeContext();
  const backend = rampart({
    recognizers: [],
    runModel: stubModel([{ start: 6, end: 12, type: "SURNAME" }]),
  });

  // The surname is denied: the error carries it.
  await assert.rejects(
    backend.detect(context, "Hello Rivera", denyEntities(["SURNAME"])),
    (error: unknown) =>
      error instanceof Error &&
      error.name === "SensitiveInfoIncompleteScanError" &&
      (error as { denied?: unknown[] }).denied?.length === 1,
  );
  // Nothing is denied: the error carries no denial.
  for (const entities of [denyEntities(["CREDIT_CARD_NUMBER"]), denyEntities(["EMAIL"])]) {
    await assert.rejects(
      backend.detect(context, "Hello Rivera", entities),
      (error: unknown) =>
        error instanceof Error && (error as { denied?: unknown[] }).denied?.length === 0,
    );
  }
});

test("a failed model is reported with the cards the card scan found", async function () {
  const { context } = fakeContext();
  const backend = rampart({
    recognizers: [],
    runModel: () => Promise.reject(new Error("model failed to load")),
  });

  await assert.rejects(
    backend.detect(context, "card 4111 1111 1111 1111", denyEntities(["CREDIT_CARD_NUMBER"])),
    (error: unknown) =>
      error instanceof Error &&
      error.name === "SensitiveInfoIncompleteScanError" &&
      error.cause instanceof Error &&
      error.cause.message === "model failed to load" &&
      (error as { denied?: unknown[] }).denied?.length === 1,
  );
  // Nothing is denied: the error carries no denial.
  await assert.rejects(
    backend.detect(context, "Hello Rivera", denyEntities(["CREDIT_CARD_NUMBER"])),
    (error: unknown) =>
      error instanceof Error && (error as { denied?: unknown[] }).denied?.length === 0,
  );
});

test("a throwing recognizer is reported with what the rest of the scan denied", async function () {
  const { context } = fakeContext();
  const backend = rampart({
    recognizers: [
      () => {
        throw new Error("recognizer failed");
      },
    ],
    runModel: stubModel([]),
  });

  await assert.rejects(
    backend.detect(context, "card 4111 1111 1111 1111", denyEntities(["CREDIT_CARD_NUMBER"])),
    (error: unknown) =>
      error instanceof Error &&
      error.name === "SensitiveInfoIncompleteScanError" &&
      (error as { denied?: unknown[] }).denied?.length === 1,
  );
});

function emailRecognizer(): DetectedSpan[] {
  return [{ start: 5, end: 21, type: "EMAIL" }];
}

function surnameRecognizer(): DetectedSpan[] {
  return [{ start: 26, end: 32, type: "SURNAME" }];
}

function throwingRecognizer(): DetectedSpan[] {
  throw new Error("recognizer failed");
}

test("a throwing recognizer keeps what the other recognizers found, in either order", async function () {
  const { context } = fakeContext();
  const value = "mail jane@example.com and Rivera";

  for (const recognizers of [
    [emailRecognizer, throwingRecognizer, surnameRecognizer],
    [throwingRecognizer, emailRecognizer, surnameRecognizer],
    [emailRecognizer, surnameRecognizer, throwingRecognizer],
  ]) {
    const backend = rampart({ recognizers, runModel: stubModel([]) });
    await assert.rejects(
      backend.detect(context, value, denyEntities(["EMAIL", "SURNAME"])),
      (error: unknown) =>
        error instanceof Error &&
        error.name === "SensitiveInfoIncompleteScanError" &&
        (error as { denied?: unknown[] }).denied?.length === 2,
    );
  }
});

test("a scanner that rejects with no reason still makes the scan incomplete", async function () {
  const { context } = fakeContext();
  const backend = rampart({
    recognizers: [],
    runModel: () => Promise.reject(),
  });

  await assert.rejects(
    backend.detect(context, "Hello Rivera", denyEntities(["SURNAME"])),
    (error: unknown) =>
      error instanceof Error &&
      error.name === "SensitiveInfoIncompleteScanError" &&
      (error as { denied?: unknown[] }).denied?.length === 0,
  );
});

test("a PHI type in the deny list is detected alongside the model's spans", async function () {
  const { context } = fakeContext();
  const value = "Jane MRN: 00482913";
  const backend = rampart({
    recognizers: [],
    runModel: stubModel([{ start: 0, end: 4, type: "GIVEN_NAME" }]),
  });

  const result = await backend.detect(
    context,
    value,
    denyEntities(["GIVEN_NAME", "MEDICAL_RECORD_NUMBER"]),
  );

  const mrn = result.denied.filter(
    (entity) => entity.identifiedType.tag === "medical-record-number",
  );
  assert.equal(mrn.length, 1);
  assert.equal(value.slice(mrn[0].start, mrn[0].end), "00482913");
  assert.ok(
    result.denied.some(
      (entity) =>
        entity.identifiedType.tag === "custom" && entity.identifiedType.val === "GIVEN_NAME",
    ),
  );
});

test("a PHI type in an allow list is never detected", async function () {
  const { context } = fakeContext();
  const backend = rampart({ recognizers: [], runModel: stubModel([]) });

  const result = await backend.detect(context, "Jane MRN: 00482913", allowEntities(["EMAIL"]));

  for (const entity of [...result.allowed, ...result.denied]) {
    assert.notEqual(entity.identifiedType.tag, "medical-record-number");
  }
});

test("a PHI value the model also labels is reported once", async function () {
  const { context } = fakeContext();
  const value = "MRN: 00482913";
  const backend = rampart({
    recognizers: [],
    runModel: stubModel([{ start: 5, end: 13, type: "MEDICAL_RECORD_NUMBER" }]),
  });

  const result = await backend.detect(context, value, denyEntities(["MEDICAL_RECORD_NUMBER"]));

  assert.equal(result.denied.length, 1);
});

test("a longer span of an unlisted type does not remove a requested PHI span", async function () {
  const { context } = fakeContext();
  const value = "Patient ID: MRN: 00482913";
  const backend = rampart({
    recognizers: [],
    runModel: stubModel([{ start: 12, end: 25, type: "GOVERNMENT_ID" }]),
  });

  const result = await backend.detect(context, value, denyEntities(["MEDICAL_RECORD_NUMBER"]));

  assert.equal(result.denied.length, 1);
  assert.equal(result.denied[0].identifiedType.tag, "medical-record-number");
  assert.equal(value.slice(result.denied[0].start, result.denied[0].end), "00482913");
});
