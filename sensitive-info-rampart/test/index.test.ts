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

test("a failed card scan still denies on the other findings", async function (t) {
  t.mock.method(WebAssembly, "instantiate", () => Promise.reject(new Error("no wasm")));
  const { context } = fakeContext();
  const backend = rampart({
    recognizers: [],
    runModel: stubModel([{ start: 6, end: 12, type: "SURNAME" }]),
  });

  const result = await backend.detect(context, "Hello Rivera", denyEntities(["SURNAME"]));

  assert.deepEqual(result.denied, [
    { start: 6, end: 12, identifiedType: { tag: "custom", val: "SURNAME" } },
  ]);
});

test("a failed card scan finds cards with the built-in recognizer instead", async function (t) {
  t.mock.method(WebAssembly, "instantiate", () => Promise.reject(new Error("no wasm")));
  const { context } = fakeContext();
  const backend = rampart({ recognizers: [], runModel: stubModel([]) });
  const card = ["4111", "1111", "1111", "1111"].join(" ");

  const result = await backend.detect(
    context,
    `card ${card} ok`,
    denyEntities(["CREDIT_CARD_NUMBER"]),
  );
  assert.deepEqual(result.denied, [
    { start: 5, end: 5 + card.length, identifiedType: { tag: "credit-card-number" } },
  ]);

  // Finding nothing without the card scan is not a clean result when cards
  // would be denied, whether or not the text holds a card the recognizer
  // misses (repeated dashes, here).
  await assert.rejects(
    backend.detect(context, "nothing here", denyEntities(["CREDIT_CARD_NUMBER"])),
    /no wasm/,
  );
  const missed = ["4111", "1111", "1111", "1111"].join("--");
  await assert.rejects(
    backend.detect(context, `card ${missed} ok`, denyEntities(["CREDIT_CARD_NUMBER"])),
    /no wasm/,
  );
  // When cards are not denied, the result stands.
  const notDenied = await backend.detect(context, "nothing here", denyEntities(["EMAIL"]));
  assert.deepEqual(notDenied.denied, []);
});

test("a fallback card does not hide another finding", async function (t) {
  t.mock.method(WebAssembly, "instantiate", () => Promise.reject(new Error("no wasm")));
  const { context } = fakeContext();
  // An 18-digit Luhn-valid number the recognizer reads as a card but card
  // detection does not: the model's bank account inside it is still denied.
  const value = "acct 400000000000000002";
  const backend = rampart({
    recognizers: [],
    runModel: stubModel([{ start: 5, end: value.length, type: "BANK_ACCOUNT" }]),
  });
  const result = await backend.detect(context, value, denyEntities(["BANK_ACCOUNT"]));
  assert.deepEqual(
    result.denied.map((entity) => entity.identifiedType),
    [{ tag: "custom", val: "BANK_ACCOUNT" }],
  );
});
