import assert from "node:assert/strict";
import { describe, test, mock } from "node:test";

import { MemoryCache } from "@arcjet/cache";

import arcjet, {
  type ArcjetCacheEntry,
  ArcjetAllowDecision,
  ArcjetErrorReason,
  ArcjetReason,
  ArcjetSensitiveInfoReason,
  SensitiveInfoIncompleteScanError,
  sensitiveInfo,
} from "../dist/index.js";

class TestCache {
  get = mock.fn<() => Promise<[ArcjetCacheEntry | undefined, number]>>(async () => [undefined, 0]);
  set = mock.fn();
}

describe("Primitive > sensitiveInfo", () => {
  test("should throw w/o `options`", async function () {
    assert.throws(function () {
      // @ts-expect-error: test runtime behavior.
      sensitiveInfo();
    }, /`sensitiveInfo` options error: expected object/);
  });

  test("validates `mode` option if it is set", async () => {
    assert.throws(() => {
      sensitiveInfo({
        // @ts-expect-error
        mode: "INVALID",
        allow: [],
      });
    }, /`sensitiveInfo` options error: invalid value for `mode` - expected one of 'LIVE', 'DRY_RUN'/);
  });

  test("validates `allow` option is an array if set", async () => {
    assert.throws(() => {
      sensitiveInfo({
        // @ts-expect-error
        allow: "abc",
      });
    }, /`sensitiveInfo` options error: invalid type for `allow` - expected an array/);
  });

  test("validates `allow` option only contains strings", async () => {
    assert.throws(() => {
      sensitiveInfo({
        // @ts-expect-error
        allow: [/foo/],
      });
    }, /`sensitiveInfo` options error: invalid type for `allow\[0]` - expected string/);
  });

  test("validates `deny` option is an array if set", async () => {
    assert.throws(() => {
      sensitiveInfo({
        // @ts-expect-error
        deny: "abc",
      });
    }, /`sensitiveInfo` options error: invalid type for `deny` - expected an array/);
  });

  test("validates `deny` option only contains strings", async () => {
    assert.throws(() => {
      sensitiveInfo({
        // @ts-expect-error
        deny: [/foo/],
      });
    }, /`sensitiveInfo` options error: invalid type for `deny\[0]` - expected string/);
  });

  test("validates `contextWindowSize` option if set", async () => {
    assert.throws(() => {
      sensitiveInfo({
        allow: [],
        // @ts-expect-error
        contextWindowSize: "abc",
      });
    }, /`sensitiveInfo` options error: invalid type for `contextWindowSize` - expected number/);
  });

  test("validates `detect` option if set", async () => {
    assert.throws(() => {
      sensitiveInfo({
        allow: [],
        // @ts-expect-error
        detect: "abc",
      });
    }, /`sensitiveInfo` options error: invalid type for `detect` - expected function/);
  });

  test("validates `allow` and `deny` options are not specified together", async () => {
    assert.throws(() => {
      const _ = sensitiveInfo(
        // @ts-expect-error
        {
          allow: [],
          deny: [],
        },
      );
    }, /`sensitiveInfo` options error: `allow` and `deny` cannot be provided together/);
  });

  test("validates either `allow` or `deny` option is specified", async () => {
    assert.throws(() => {
      const _ = sensitiveInfo(
        // @ts-expect-error
        {},
      );
    }, /`sensitiveInfo` options error: either `allow` or `deny` must be specified/);
  });

  test("allows the four native types without a backend", () => {
    assert.doesNotThrow(() =>
      sensitiveInfo({
        deny: ["EMAIL", "PHONE_NUMBER", "IP_ADDRESS", "CREDIT_CARD_NUMBER"],
      }),
    );
  });

  test("throws when a backend-only type is listed without a backend or detect", () => {
    assert.throws(
      () => sensitiveInfo({ deny: ["GIVEN_NAME"] }),
      /options error: the "GIVEN_NAME" type is only detected when a `backend`/,
    );
    assert.throws(
      () => sensitiveInfo({ allow: ["SSN"] }),
      /options error: the "SSN" type is only detected when a `backend`/,
    );
  });

  test("lists every unsupported type in the error, without duplicates", () => {
    assert.throws(
      () => sensitiveInfo({ deny: ["GIVEN_NAME", "SURNAME", "GIVEN_NAME"] }),
      /the "GIVEN_NAME", "SURNAME" types are only detected/,
    );
  });

  test("does not throw for backend-only types when a backend is configured", () => {
    assert.doesNotThrow(() =>
      sensitiveInfo({
        deny: ["GIVEN_NAME", "SSN"],
        backend: {
          detect() {
            return Promise.resolve({ allowed: [], denied: [] });
          },
        },
      }),
    );
  });

  test("does not throw for backend-only types when a custom detect is provided", () => {
    assert.doesNotThrow(() =>
      sensitiveInfo({
        deny: ["GIVEN_NAME"],
        detect: () => [],
      }),
    );
  });

  test("rejects a name that is not a built-in type without `detect` or a backend", () => {
    assert.throws(
      () => sensitiveInfo<"MY_CUSTOM_THING">({ deny: ["MY_CUSTOM_THING"] }),
      /`sensitiveInfo` options error: "MY_CUSTOM_THING" is not a built-in sensitive information type/,
    );
    assert.throws(
      () => sensitiveInfo<"ACCOUNT">({ allow: ["EMAIL", "ACCOUNT"] }),
      /"ACCOUNT" is not a built-in sensitive information type/,
    );
  });

  test("rejects a name that looks like a built-in type, even with `detect`", () => {
    for (const name of [
      "emails",
      "EMIAL",
      "credit-card",
      "phone_number",
      "Ip-Address",
      // One non-ASCII substitution is still one edit.
      "EMA\u0406L",
      // Full-width forms fold to ASCII.
      "\uFF25\uFF2D\uFF21\uFF29\uFF2C",
    ]) {
      assert.throws(
        () =>
          sensitiveInfo<string>({
            deny: [name],
            detect: (tokens) => tokens.map(() => undefined),
          }),
        /looks like the built-in type/,
        name,
      );
    }
  });

  test("accepts a custom name that is not close to a built-in type", () => {
    // A non-ASCII suffix makes its own name.
    for (const name of ["ACCOUNT_ID", "URLS", "INVOICE", "EMAIL\u5730\u5740"]) {
      assert.doesNotThrow(() =>
        sensitiveInfo<string>({ deny: [name], detect: (tokens) => tokens.map(() => undefined) }),
      );
    }
  });

  test("accepts a custom name with a backend", () => {
    assert.doesNotThrow(() =>
      sensitiveInfo<"MY_CUSTOM_THING">({
        deny: ["MY_CUSTOM_THING"],
        backend: { detect: async () => ({ allowed: [], denied: [] }) },
      }),
    );
  });

  test("accepts a custom name with `detect`", () => {
    assert.doesNotThrow(() =>
      sensitiveInfo<"MY_CUSTOM_THING">({
        deny: ["MY_CUSTOM_THING"],
        detect: (tokens) => tokens.map(() => undefined),
      }),
    );
  });

  test("does not throw via `validate()`", () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody() {
        throw new Error("Not implemented");
      },
    };
    const details = {
      cookies: "",
      email: undefined,
      extra: {},
      headers: new Headers(),
      host: "localhost:3000",
      ip: "127.0.0.1",
      method: "GET",
      path: "/",
      protocol: "http:",
      query: "",
    };

    const [rule] = sensitiveInfo({ mode: "LIVE", allow: [] });
    assert.equal(rule.type, "SENSITIVE_INFO");
    assert.doesNotThrow(() => {
      const _ = rule.validate(context, details);
    });
  });

  test("throws if `extra` is not an object in `validate()`", function () {
    const context = {
      cache: new MemoryCache<ArcjetCacheEntry>(),
      characteristics: [],
      fingerprint: "",
      async getBody() {
        throw new Error("Not implemented");
      },
      key: "test-key",
      log: createMockLogger(),
      runtime: "",
    };
    const details = {
      cookies: "",
      email: undefined,
      extra: 1,
      headers: new Headers(),
      host: "localhost:3000",
      ip: "127.0.0.1",
      method: "GET",
      path: "/",
      protocol: "http:",
      query: "",
    };
    const [rule] = sensitiveInfo({ mode: "LIVE", allow: [] });

    assert.throws(function () {
      const _ = rule.validate(context, details);
    }, /`details` options error: invalid value for `extra` - expected plain object/);
  });

  test("allows specifying sensitive info entities to allow", async () => {
    const [rule] = sensitiveInfo({
      allow: ["EMAIL", "CREDIT_CARD_NUMBER"],
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
  });

  test("produces a dry run result in DRY_RUN mode", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () =>
        Promise.resolve("127.0.0.1 test@example.com 4242424242424242 +353 87 123 4567"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "DRY_RUN",
      allow: [],
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, []);
    assert.deepEqual(result.reason.denied, [
      {
        start: 0,
        end: 9,
        identifiedType: "IP_ADDRESS",
      },
      {
        start: 10,
        end: 26,
        identifiedType: "EMAIL",
      },
      {
        start: 27,
        end: 43,
        identifiedType: "CREDIT_CARD_NUMBER",
      },
      {
        start: 44,
        end: 60,
        identifiedType: "PHONE_NUMBER",
      },
    ]);
    assert.equal(result.state, "DRY_RUN");
  });

  test("it doesnt detect any entities in a non sensitive body", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("none of this is sensitive"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: [],
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "ALLOW");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, []);
    assert.deepEqual(result.reason.denied, []);
    assert.equal(result.state, "RUN");
  });

  test("it identifies built-in entities", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () =>
        Promise.resolve("127.0.0.1 test@example.com 4242424242424242 +353 87 123 4567"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: [],
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, []);
    assert.deepEqual(result.reason.denied, [
      {
        start: 0,
        end: 9,
        identifiedType: "IP_ADDRESS",
      },
      {
        start: 10,
        end: 26,
        identifiedType: "EMAIL",
      },
      {
        start: 27,
        end: 43,
        identifiedType: "CREDIT_CARD_NUMBER",
      },
      {
        start: 44,
        end: 60,
        identifiedType: "PHONE_NUMBER",
      },
    ]);
    assert.equal(result.state, "RUN");
  });

  test("it allows entities on the allow list", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () =>
        Promise.resolve("127.0.0.1 test@example.com 4242424242424242 +353 87 123 4567"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: ["EMAIL", "PHONE_NUMBER"],
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, [
      {
        start: 10,
        end: 26,
        identifiedType: "EMAIL",
      },
      {
        start: 44,
        end: 60,
        identifiedType: "PHONE_NUMBER",
      },
    ]);
    assert.deepEqual(result.reason.denied, [
      {
        start: 0,
        end: 9,
        identifiedType: "IP_ADDRESS",
      },
      {
        start: 27,
        end: 43,
        identifiedType: "CREDIT_CARD_NUMBER",
      },
    ]);
    assert.equal(result.state, "RUN");
  });

  test("it returns an allow decision when all identified types are allowed", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("test@example.com +353 87 123 4567"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: ["EMAIL", "PHONE_NUMBER"],
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "ALLOW");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, [
      {
        start: 0,
        end: 16,
        identifiedType: "EMAIL",
      },
      {
        start: 17,
        end: 33,
        identifiedType: "PHONE_NUMBER",
      },
    ]);
    assert.deepEqual(result.reason.denied, []);
    assert.equal(result.state, "RUN");
  });

  test("it only denies listed entities when deny mode is set", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("127.0.0.1 test@example.com +353 87 123 4567"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      deny: ["CREDIT_CARD_NUMBER", "IP_ADDRESS"],
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, [
      {
        start: 10,
        end: 26,
        identifiedType: "EMAIL",
      },
      {
        start: 27,
        end: 43,
        identifiedType: "PHONE_NUMBER",
      },
    ]);
    assert.deepEqual(result.reason.denied, [
      {
        start: 0,
        end: 9,
        identifiedType: "IP_ADDRESS",
      },
    ]);
    assert.equal(result.state, "RUN");
  });

  test("it returns a deny decision in deny mode when an entity is matched", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("test@example.com +353 87 123 4567"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      deny: ["EMAIL"],
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, [
      {
        start: 17,
        end: 33,
        identifiedType: "PHONE_NUMBER",
      },
    ]);
    assert.deepEqual(result.reason.denied, [
      {
        start: 0,
        end: 16,
        identifiedType: "EMAIL",
      },
    ]);
    assert.equal(result.state, "RUN");
  });

  test("it blocks entities identified by a custom function", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("this is bad"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      deny: ["CUSTOM"],
      contextWindowSize: 1,
      detect(tokens: string[]) {
        return tokens.map((token) => {
          if (token === "bad") {
            return "CUSTOM";
          }
        });
      },
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, []);
    assert.deepEqual(result.reason.denied, [
      {
        start: 8,
        end: 11,
        identifiedType: "CUSTOM",
      },
    ]);
    assert.equal(result.state, "RUN");
  });

  test("it returns ERROR when custom function returns non-string", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("this is bad"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: [],
      contextWindowSize: 1,
      // @ts-expect-error
      detect(tokens: string[]) {
        return tokens.map((token) => {
          if (token === "bad") {
            return 12345;
          }
        });
      },
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "ERROR");
    assert.equal(result.state, "RUN");
    assert.notEqual(result.ruleId, "");
    assert.ok(result.reason.isError());
    assert.equal(result.reason.message, "invalid entity type");
  });

  test("it does not keep the message of a `detect` callback that throws", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("this is bad"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: [],
      contextWindowSize: 1,
      detect(tokens: string[]) {
        throw new Error(`cannot classify ${tokens.join(" ")}`);
      },
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "ERROR");
    assert.equal(result.state, "RUN");
    assert.notEqual(result.ruleId, "");
    assert.ok(result.reason.isError());
    assert.equal(result.reason.message, "sensitive info `detect` callback failed");
  });

  test("it allows custom entities identified by a function that would have otherwise been blocked", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("my email is test@example.com"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: ["custom"],
      detect(tokens: string[]) {
        return tokens.map((token) => {
          if (token === "test@example.com") {
            return "custom";
          }
        });
      },
      contextWindowSize: 1,
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "ALLOW");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, [
      {
        start: 12,
        end: 28,
        identifiedType: "custom",
      },
    ]);
    assert.deepEqual(result.reason.denied, []);
    assert.equal(result.state, "RUN");
  });

  test("it provides the right size context window", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("my email is test@example.com"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: [],
      detect(tokens: string[]) {
        assert.equal(tokens.length, 3);
        return tokens.map(() => undefined);
      },
      contextWindowSize: 3,
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    await rule.protect(context, details);
  });

  test("it keeps each `detect` result on its own token in a larger context window", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("account ACC-00412345 belongs to Pat"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo<"ACCOUNT_ID">({
      mode: "LIVE",
      deny: ["ACCOUNT_ID"],
      detect(tokens: string[]) {
        return tokens.map((token) => (/^ACC-\d{8}$/.test(token) ? "ACCOUNT_ID" : undefined));
      },
      contextWindowSize: 5,
    });
    const result = await rule.protect(context, details);
    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason.isSensitiveInfo());
    assert.deepEqual(result.reason.denied, [{ start: 8, end: 20, identifiedType: "ACCOUNT_ID" }]);
  });

  test("it returns an error decision when body is not available", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody() {
        throw new Error("Not implemented");
      },
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: [],
      contextWindowSize: 1,
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const decision = await rule.protect(context, details);
    assert.equal(decision.ttl, 0);
    assert.equal(decision.state, "NOT_RUN");
    assert.equal(decision.conclusion, "ERROR");
  });

  // Sensitive info detection is dynamic so all TTL are zero
  test("does not use cache", async () => {
    const cache = new TestCache();
    mock.method(cache, "get", async () => [
      {
        conclusion: "DENY",
        reason: new ArcjetSensitiveInfoReason({
          allowed: [],
          denied: [],
        }),
      },
      10,
    ]);
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache,
      getBody: () => Promise.resolve("nothing to detect"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers([["User-Agent", "curl/8.1.2"]]),
      cookies: "",
      query: "",
      extra: {
        "extra-test": "extra-test-value",
      },
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      allow: [],
    });
    assert.equal(rule.type, "SENSITIVE_INFO");
    const result = await rule.protect(context, details);
    assert.equal(cache.get.mock.callCount(), 0);
    assert.equal(result.conclusion, "ALLOW");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.allowed, []);
    assert.deepEqual(result.reason.denied, []);
    assert.equal(result.state, "RUN");
  });

  test("should support `sensitiveInfoValue`", async function () {
    let getBodyCalled = false;
    const context = {
      cache: new MemoryCache<ArcjetCacheEntry>(),
      characteristics: [],
      fingerprint: "",
      async getBody() {
        getBodyCalled = true;
        return "";
      },
      key: "test-key",
      log: console,
      runtime: "",
    };
    const details = {
      cookies: "",
      extra: {},
      headers: new Headers(),
      host: "example.com",
      ip: "1.1.1.1",
      method: "GET",
      path: "/",
      protocol: "http:",
      query: "",
    };

    const [rule] = sensitiveInfo({ allow: [], mode: "LIVE" });
    const resultOk = await rule.protect(context, {
      ...details,
      extra: { sensitiveInfoValue: "Nothing to detect" },
    });
    assert.equal(getBodyCalled, false);
    assert.equal(resultOk.conclusion, "ALLOW");
    const resultNok = await rule.protect(context, {
      ...details,
      extra: { sensitiveInfoValue: "Hi alice@arcjet.com." },
    });
    assert.equal(getBodyCalled, false);
    assert.equal(resultNok.conclusion, "DENY");
  });

  test("should not pass `sensitiveInfoValue` to `decide`", async function () {
    const key = "test-key";
    const log = { ...console, debug() {} };
    let extra: unknown;

    const arcjetClient = arcjet({
      key,
      rules: [sensitiveInfo({ allow: [], mode: "LIVE" })],
      client: {
        async decide(_context, details) {
          extra = details.extra;
          return new ArcjetAllowDecision({
            reason: new ArcjetReason(),
            results: [],
            ttl: 0,
          });
        },
        report() {
          throw new Error("Should not be reached");
        },
      },
      log,
    });

    await arcjetClient.protect(
      {
        cache: new MemoryCache<ArcjetCacheEntry>(),
        characteristics: [],
        fingerprint: "",
        async getBody() {
          return "";
        },
        key,
        log,
        runtime: "",
      },
      {
        cookies: "",
        headers: new Headers(),
        host: "example.com",
        ip: "1.1.1.1",
        method: "GET",
        path: "/",
        protocol: "http:",
        query: "",
        sensitiveInfoValue: "Is this sent to the server?",
      },
    );

    assert.deepEqual(extra, { sensitiveInfoValue: "<redacted>" });
  });

  test("should not pass `sensitiveInfoValue` to `report`", async function () {
    const key = "test-key";
    const log = { ...console, debug() {} };
    let extra: unknown;

    const arcjetClient = arcjet({
      key,
      rules: [sensitiveInfo({ allow: [], mode: "LIVE" })],
      client: {
        async decide() {
          throw new Error("Should not be reached");
        },
        report(_context, details) {
          extra = details.extra;
        },
      },
      log,
    });

    await arcjetClient.protect(
      {
        cache: new MemoryCache<ArcjetCacheEntry>(),
        characteristics: [],
        fingerprint: "",
        async getBody() {
          return "";
        },
        key,
        log,
        runtime: "",
      },
      {
        cookies: "",
        headers: new Headers(),
        host: "example.com",
        ip: "1.1.1.1",
        method: "GET",
        path: "/",
        protocol: "http:",
        query: "",
        sensitiveInfoValue: "Is alice@arcjet.com sent to the server?",
      },
    );

    assert.deepEqual(extra, { sensitiveInfoValue: "<redacted>" });
  });

  test("validates the `backend` option if set", async () => {
    assert.throws(() => {
      sensitiveInfo({
        deny: [],
        // @ts-expect-error: test runtime behavior.
        backend: "nope",
      });
    }, /`sensitiveInfo` options error: invalid type for `backend` - expected an object with a `detect` function/);
  });

  test("uses a custom `backend` to drive the result", async () => {
    const context = {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve("unused"),
    };
    const details = {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: { sensitiveInfoValue: "Hi Alex" },
    };

    let seenValue: string | undefined;
    const backend = {
      detect: mock.fn(async (_context: unknown, value: string) => {
        seenValue = value;
        return {
          allowed: [],
          denied: [
            {
              start: 3,
              end: 7,
              identifiedType: { tag: "custom" as const, val: "GIVEN_NAME" },
            },
          ],
        };
      }),
    };

    const [rule] = sensitiveInfo({
      mode: "LIVE",
      deny: ["GIVEN_NAME"],
      backend,
    });

    const result = await rule.protect(context, details);

    // The custom backend was used instead of the default WebAssembly engine.
    assert.equal(backend.detect.mock.callCount(), 1);
    assert.equal(seenValue, "Hi Alex");

    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    // The custom entity is reported with its plain string type.
    assert.deepEqual(result.reason.denied, [{ start: 3, end: 7, identifiedType: "GIVEN_NAME" }]);
  });

  describe("backend `maxInputChars`", () => {
    const secret = "Hi Alex, my SSN is 472-81-0094.";

    function ruleContext() {
      return {
        key: "test-key",
        fingerprint: "test-fingerprint",
        runtime: "test",
        log: createMockLogger(),
        characteristics: [],
        cache: new MemoryCache<ArcjetCacheEntry>(),
        getBody: () => Promise.resolve(secret),
      };
    }

    const details = {
      ip: "172.100.1.1",
      method: "POST",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    };

    // `protect()` takes request details without `extra`.
    const { extra: _extra, ...request } = details;

    test("rejects a `maxInputChars` that is not a positive safe integer", () => {
      for (const maxInputChars of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "10"]) {
        assert.throws(
          () =>
            sensitiveInfo({
              deny: [],
              backend: {
                maxInputChars: maxInputChars as number,
                detect: async () => ({ allowed: [], denied: [] }),
              },
            }),
          /`sensitiveInfo` options error: invalid value for `backend.maxInputChars` - expected a positive safe integer/,
          `expected ${String(maxInputChars)} to be rejected`,
        );
      }
    });

    test("enforces what an incomplete scan denied, with the error as the reason", async () => {
      const denied = [
        { start: 3, end: 7, identifiedType: { tag: "custom" as const, val: "GIVEN_NAME" } },
      ];
      const backend = {
        detect: mock.fn(async () => {
          // The error quotes the scanned value, which the reported DENY must not.
          throw new SensitiveInfoIncompleteScanError(`card detection failed on ${secret}`, denied);
        }),
      };
      const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend });
      const result = await rule.protect(ruleContext(), details);
      assert.equal(result.conclusion, "DENY");
      assert.ok(result.reason instanceof ArcjetErrorReason);
      assert.equal(result.reason.message, "sensitive info scan incomplete; denying what it found");
    });

    test("does not keep a configured backend's error message", async () => {
      const backend = {
        detect: mock.fn(async () => {
          throw new Error(`model failed on ${secret}`);
        }),
      };
      const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend });
      const result = await rule.protect(ruleContext(), details);
      assert.equal(result.conclusion, "ERROR");
      assert.ok(result.reason instanceof ArcjetErrorReason);
      assert.equal(result.reason.message, "sensitive info backend failed");
    });

    test("reports an incomplete scan that denied nothing as an error", async () => {
      const backend = {
        detect: mock.fn(async () => {
          throw new SensitiveInfoIncompleteScanError("card detection failed", []);
        }),
      };
      const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend });
      const result = await rule.protect(ruleContext(), details);
      assert.equal(result.conclusion, "ERROR");
      assert.ok(result.reason instanceof ArcjetErrorReason);
    });

    test("denies input over the limit in LIVE mode without calling `detect`", async () => {
      const backend = limitedBackend(secret.length - 1);
      const context = ruleContext();
      const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend });

      const result = await rule.protect(context, details);

      assert.equal(backend.detect.mock.callCount(), 0);
      assert.equal(result.conclusion, "DENY");
      assert.equal(result.state, "RUN");
      assert.equal(result.ttl, 0);
      assert.ok(result.reason instanceof ArcjetErrorReason);
      assert.equal(
        result.reason.message,
        `sensitive info input of ${secret.length} characters exceeds the backend limit of ${secret.length - 1}`,
      );
      assert.equal(context.log.warn.mock.callCount(), 1);
      assert.equal(
        JSON.stringify(context.log.warn.mock.calls[0].arguments).includes(secret),
        false,
      );
    });

    test("reports, but does not enforce, input over the limit in DRY_RUN mode", async () => {
      const backend = limitedBackend(5);
      const [rule] = sensitiveInfo({ mode: "DRY_RUN", deny: ["GIVEN_NAME"], backend });

      const result = await rule.protect(ruleContext(), details);

      assert.equal(backend.detect.mock.callCount(), 0);
      assert.equal(result.conclusion, "DENY");
      assert.equal(result.state, "DRY_RUN");
      assert.ok(result.reason instanceof ArcjetErrorReason);
    });

    test("scans input exactly at the limit", async () => {
      const backend = limitedBackend(secret.length);
      const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend });

      const result = await rule.protect(ruleContext(), details);

      assert.equal(backend.detect.mock.callCount(), 1);
      assert.equal(result.conclusion, "DENY");
      assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    });

    test("counts UTF-16 code units, like `value.length`", async () => {
      // One astral code point is two UTF-16 code units.
      const value = "\u{1F600}";
      assert.equal(value.length, 2);
      const backend = limitedBackend(1);
      const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend });

      const result = await rule.protect(ruleContext(), {
        ...details,
        extra: { sensitiveInfoValue: value },
      });

      assert.equal(backend.detect.mock.callCount(), 0);
      assert.equal(result.conclusion, "DENY");
    });

    test("scans input of any length when the backend declares no limit", async () => {
      const backend = limitedBackend();
      const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend });

      const result = await rule.protect(ruleContext(), {
        ...details,
        extra: { sensitiveInfoValue: "Hi Alex " + "x".repeat(200_000) },
      });

      assert.equal(backend.detect.mock.callCount(), 1);
      assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    });

    test("`protect()` returns a reported DENY decision in LIVE mode", async () => {
      const key = "test-key";
      const log = { ...createMockLogger() };
      const backend = limitedBackend(5);
      const report = mock.fn();
      const decide = mock.fn(async () => {
        throw new Error("Should not be reached");
      });

      const aj = arcjet({
        key,
        rules: [sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend })],
        client: { decide, report },
        log,
      });

      const decision = await aj.protect(
        {
          cache: new MemoryCache<ArcjetCacheEntry>(),
          characteristics: [],
          fingerprint: "",
          async getBody() {
            return "";
          },
          key,
          log,
          runtime: "",
        },
        { ...request, sensitiveInfoValue: secret },
      );

      assert.equal(backend.detect.mock.callCount(), 0);
      assert.equal(decision.isDenied(), true);
      assert.equal(decision.reason.isSensitiveInfo(), false);
      assert.equal(decision.reason.isError(), true);
      assert.equal(decide.mock.callCount(), 0);
      assert.equal(report.mock.callCount(), 1);
      // The text is neither reported nor logged.
      assert.equal(JSON.stringify(report.mock.calls[0].arguments).includes(secret), false);
      assert.equal(JSON.stringify(log.warn.mock.calls).includes(secret), false);
    });

    test("`protect()` still denies in LIVE mode when the logger's `warn` throws", async () => {
      const key = "test-key";
      const log = {
        ...createMockLogger(),
        warn: mock.fn(() => {
          throw new Error("logger failed");
        }),
      };
      const backend = limitedBackend(5);
      const report = mock.fn();
      const decide = mock.fn(async () => {
        throw new Error("Should not be reached");
      });

      const aj = arcjet({
        key,
        rules: [sensitiveInfo({ mode: "LIVE", deny: ["GIVEN_NAME"], backend })],
        client: { decide, report },
        log,
      });

      const decision = await aj.protect(
        {
          cache: new MemoryCache<ArcjetCacheEntry>(),
          characteristics: [],
          fingerprint: "",
          async getBody() {
            return "";
          },
          key,
          log,
          runtime: "",
        },
        { ...request, sensitiveInfoValue: secret },
      );

      assert.ok(log.warn.mock.callCount() > 0, "the warning was attempted");
      assert.equal(backend.detect.mock.callCount(), 0);
      assert.equal(decision.isDenied(), true);
      assert.equal(decision.reason.isError(), true);
      assert.equal(decide.mock.callCount(), 0);
    });

    test("`protect()` does not enforce the limit in DRY_RUN mode", async () => {
      const key = "test-key";
      const log = { ...createMockLogger() };
      const backend = limitedBackend(5);
      const report = mock.fn();
      const decide = mock.fn(
        async () => new ArcjetAllowDecision({ reason: new ArcjetReason(), results: [], ttl: 0 }),
      );

      const aj = arcjet({
        key,
        rules: [sensitiveInfo({ mode: "DRY_RUN", deny: ["GIVEN_NAME"], backend })],
        client: { decide, report },
        log,
      });

      const decision = await aj.protect(
        {
          cache: new MemoryCache<ArcjetCacheEntry>(),
          characteristics: [],
          fingerprint: "",
          async getBody() {
            return "";
          },
          key,
          log,
          runtime: "",
        },
        { ...request, sensitiveInfoValue: secret },
      );

      assert.equal(backend.detect.mock.callCount(), 0);
      assert.equal(decision.isDenied(), false);
      // The dry-run result is still sent to `decide` with the other results.
      assert.equal(decide.mock.callCount(), 1);
    });
  });
});

/**
 * A backend that counts `detect` calls and denies a `GIVEN_NAME` span, with an
 * optional scan limit.
 */
function limitedBackend(maxInputChars?: number) {
  return {
    ...(maxInputChars === undefined ? {} : { maxInputChars }),
    detect: mock.fn(async () => ({
      allowed: [],
      denied: [
        {
          start: 3,
          end: 7,
          identifiedType: { tag: "custom" as const, val: "GIVEN_NAME" },
        },
      ],
    })),
  };
}

function createMockLogger() {
  return {
    time: mock.fn(),
    timeEnd: mock.fn(),
    debug: mock.fn(),
    info: mock.fn(),
    warn: mock.fn(),
    error: mock.fn(),
  };
}

function run(rule: ReturnType<typeof sensitiveInfo>[0], body: string) {
  return rule.protect(
    {
      key: "test-key",
      fingerprint: "test-fingerprint",
      runtime: "test",
      log: createMockLogger(),
      characteristics: [],
      cache: new MemoryCache<ArcjetCacheEntry>(),
      getBody: () => Promise.resolve(body),
    },
    {
      ip: "172.100.1.1",
      method: "GET",
      protocol: "http:",
      host: "example.com",
      path: "/",
      headers: new Headers(),
      cookies: "",
      query: "",
      extra: {},
    },
  );
}

describe("Primitive > sensitiveInfo > PHI types", () => {
  const phiTypes = [
    "MEDICAL_RECORD_NUMBER",
    "HEALTH_PLAN_BENEFICIARY_NUMBER",
    "LICENSE_PLATE_NUMBER",
    "VEHICLE_IDENTIFICATION_NUMBER",
    "DEVICE_IDENTIFIER",
  ];

  test("denies a medical record number listed in `deny`", async () => {
    const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["MEDICAL_RECORD_NUMBER"] });
    const result = await run(rule, "MRN: 00482913");
    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.deepEqual(result.reason.denied, [
      { start: 5, end: 13, identifiedType: "MEDICAL_RECORD_NUMBER" },
    ]);
  });

  test("reports spans as string indices after non-ASCII text", async () => {
    const body = "\u{1F642} MRN: 00482913";
    const [rule] = sensitiveInfo({ mode: "LIVE", deny: ["MEDICAL_RECORD_NUMBER"] });
    const result = await run(rule, body);
    assert.equal(result.conclusion, "DENY");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    assert.equal(result.reason.denied.length, 1);
    const { start, end } = result.reason.denied[0];
    assert.equal(body.slice(start, end), "00482913");
  });

  test("denies each of the other PHI types", async () => {
    const cases: Array<[string, string, string]> = [
      ["HEALTH_PLAN_BENEFICIARY_NUMBER", "MBI:1EG4-TE5-MK73", "1EG4-TE5-MK73"],
      ["LICENSE_PLATE_NUMBER", "License plate: 7ABC123", "7ABC123"],
      ["VEHICLE_IDENTIFICATION_NUMBER", "VIN: 1HGCM82633A004352", "1HGCM82633A004352"],
      ["DEVICE_IDENTIFIER", "MAC: 00:1A:2B:3C:4D:5E", "00:1A:2B:3C:4D:5E"],
    ];
    for (const [type, body, value] of cases) {
      const [rule] = sensitiveInfo({ mode: "LIVE", deny: [type as "DEVICE_IDENTIFIER"] });
      const result = await run(rule, body);
      assert.equal(result.conclusion, "DENY", type);
      assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
      const found = result.reason.denied.filter((entity) => entity.identifiedType === type);
      assert.equal(found.length, 1, type);
      assert.equal(body.slice(found[0].start, found[0].end), value, type);
    }
  });

  test("allows text with a PHI value when the allow list covers its other entities", async () => {
    // The tokenizer also reports the digits of an MRN as a phone number, so
    // `PHONE_NUMBER` is allowed too; the PHI rules themselves never run.
    const [rule] = sensitiveInfo({ mode: "LIVE", allow: ["EMAIL", "PHONE_NUMBER"] });
    const result = await run(rule, "MRN: 00482913");
    assert.equal(result.conclusion, "ALLOW");
    assert.ok(result.reason instanceof ArcjetSensitiveInfoReason);
    for (const entity of [...result.reason.allowed, ...result.reason.denied]) {
      assert.ok(!phiTypes.includes(entity.identifiedType), entity.identifiedType);
    }
  });

  test("throws when a PHI type is listed in `allow`", () => {
    assert.throws(
      () => sensitiveInfo({ allow: ["MEDICAL_RECORD_NUMBER"] }),
      new Error(
        '`sensitiveInfo` options error: "MEDICAL_RECORD_NUMBER" is a PHI type and can only be listed in `deny`.',
      ),
    );
    assert.throws(
      () => sensitiveInfo({ allow: ["EMAIL", "MEDICAL_RECORD_NUMBER", "DEVICE_IDENTIFIER"] }),
      new Error(
        '`sensitiveInfo` options error: "MEDICAL_RECORD_NUMBER", "DEVICE_IDENTIFIER" are PHI types and can only be listed in `deny`.',
      ),
    );
  });

  test("throws for a PHI type in `allow` even with a backend or `detect`", () => {
    assert.throws(
      () =>
        sensitiveInfo({
          allow: ["DEVICE_IDENTIFIER"],
          detect: (tokens) => tokens.map(() => undefined),
        }),
      /is a PHI type and can only be listed in `deny`/,
    );
  });

  test("throws for a name that looks like a PHI type", () => {
    assert.throws(
      () =>
        // @ts-expect-error: not a known type.
        sensitiveInfo({ deny: ["MEDICAL_RECORD_NUMBERS"] }),
      /"MEDICAL_RECORD_NUMBERS" looks like the built-in type "MEDICAL_RECORD_NUMBER"/,
    );
  });

  test("accepts `MRN` as a custom name when `detect` is provided", () => {
    assert.doesNotThrow(() =>
      sensitiveInfo<"MRN">({
        deny: ["MRN"],
        detect: (tokens) => tokens.map(() => undefined),
      }),
    );
  });

  test("exports every PHI type through `ArcjetSensitiveInfoType`", () => {
    for (const type of phiTypes) {
      assert.doesNotThrow(() => sensitiveInfo({ deny: [type as "DEVICE_IDENTIFIER"] }), type);
    }
  });
});
