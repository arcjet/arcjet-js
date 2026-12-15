// Note: more tests available in the `analyze-wasm` package.
// See `analyze-wasm/test/index.test.ts`.
// The tests here are more expansive.
import assert from "node:assert/strict";
import test from "node:test";

import {
  detectBot,
  detectSensitiveInfo,
  generateFingerprint,
  isValidEmail,
  matchFilters,
} from "@arcjet/analyze";

const exampleContext = { characteristics: [], log: console };
const exampleEmailOptions = {
  allowDomainLiteral: false,
  allow: [],
  requireTopLevelDomain: true,
};

test("@arcjet/analyze", async function (t) {
  await t.test("should expose the public api", async function () {
    assert.deepEqual(Object.keys(await import("@arcjet/analyze")).sort(), [
      "WasmUnavailableError",
      "detectBot",
      "detectSensitiveInfo",
      "generateFingerprint",
      "isValidEmail",
      "matchFilters",
    ]);
  });
});

test("detectBot", async function (t) {
  await t.test("should fail w/o user agent", async function () {
    await assert.rejects(
      detectBot(
        exampleContext,
        { ip: "127.0.0.1" },
        {
          tag: "allowed-bot-config",
          val: { entities: [], skipCustomDetect: false },
        },
      ),
      /user-agent header is empty/,
    );
  });

  await t.test("should allow a non-bot", async function () {
    const result = await detectBot(
      exampleContext,
      { ip: "127.0.0.1", headers: { "user-agent": "Mozilla/5.0" } },
      {
        tag: "allowed-bot-config",
        val: { entities: [], skipCustomDetect: false },
      },
    );

    assert.deepEqual(result, {
      allowed: [],
      denied: [],
      spoofed: false,
      verified: false,
    });
  });

  await t.test("should detect a bot (curl)", async function () {
    const result = await detectBot(
      exampleContext,
      { ip: "127.0.0.1", headers: { "user-agent": "curl/8.1.2" } },
      {
        tag: "allowed-bot-config",
        val: { entities: [], skipCustomDetect: false },
      },
    );

    assert.deepEqual(result, {
      allowed: [],
      denied: ["CURL"],
      spoofed: false,
      verified: false,
    });
  });

  await t.test("should detect a bot (googlebot)", async function () {
    const result = await detectBot(
      exampleContext,
      { ip: "127.0.0.1", headers: { "user-agent": "Googlebot/2.0" } },
      {
        tag: "allowed-bot-config",
        val: { entities: [], skipCustomDetect: false },
      },
    );

    assert.deepEqual(result, {
      allowed: [],
      denied: ["GOOGLE_CRAWLER"],
      spoofed: false,
      verified: false,
    });
  });

  const claudeCode = "Claude-User (claude-code/2.1.308; +https://support.anthropic.com/)";

  await t.test("should identify Claude Code separately from Claude-User", async function () {
    const result = await detectBot(
      exampleContext,
      { ip: "127.0.0.1", headers: { "user-agent": claudeCode } },
      {
        tag: "allowed-bot-config",
        val: { entities: [], skipCustomDetect: false },
      },
    );

    assert.deepEqual(result, {
      allowed: [],
      denied: ["ANTHROPIC_CLAUDE_CODE"],
      spoofed: false,
      verified: false,
    });
  });

  await t.test(
    "should detect bots whose patterns are plain strings, not anchored regexes",
    async function () {
      for (const [userAgent, id] of [
        ["EnfiladeBot/1.0 (+https://enfilade.guide/en/about-our-crawler)", "ENFILADE_CRAWLER"],
        ["SpaceCowboys Android RSS Reader / 2.21.2(4040)", "FEEDER_ANDROID_FEEDFETCHER"],
        ["ReadYou/0.16.2(47)", "READ_YOU_FEEDFETCHER"],
      ] as const) {
        const result = await detectBot(
          exampleContext,
          { ip: "127.0.0.1", headers: { "user-agent": userAgent } },
          {
            tag: "denied-bot-config",
            val: { entities: [id], skipCustomDetect: false },
          },
        );

        assert.deepEqual(result.denied, [id], userAgent);
      }
    },
  );

  await t.test("should detect newly synced agents and HTTP clients", async function () {
    for (const [userAgent, id] of [
      ["AgentDrivesAgent/1.0", "AGENTDRIVES_AGENT"],
      ["Claude-Agent/1.0", "ANTHROPIC_CLAUDE_AGENT"],
      ["node", "JAVASCRIPT_NODEJS_FETCH"],
      ["Ruby", "RUBY_NET_HTTP"],
      ["undici", "JAVASCRIPT_UNDICI"],
      ["Bun/1.3.0", "JAVASCRIPT_BUN"],
      ["Deno/2.0", "JAVASCRIPT_DENO"],
      ["python-urllib3/2.0", "PYTHON_URLLIB3"],
      ["Java-http-client/21", "JAVA_HTTP_CLIENT"],
      ["GuzzleHttp/7", "PHP_GUZZLE"],
    ] as const) {
      const result = await detectBot(
        exampleContext,
        { ip: "127.0.0.1", headers: { "user-agent": userAgent } },
        {
          tag: "allowed-bot-config",
          val: { entities: [], skipCustomDetect: false },
        },
      );
      assert.deepEqual(result.denied, [id], userAgent);
    }
  });

  await t.test("should anchor Node.js and Ruby default user agents", async function () {
    for (const userAgent of ["custom node client", "custom Ruby client"]) {
      const result = await detectBot(
        exampleContext,
        { ip: "127.0.0.1", headers: { "user-agent": userAgent } },
        {
          tag: "denied-bot-config",
          val: {
            entities: ["JAVASCRIPT_NODEJS_FETCH", "RUBY_NET_HTTP"],
            skipCustomDetect: false,
          },
        },
      );
      assert.deepEqual(result.denied, [], userAgent);
    }
  });

  await t.test("should allow an AI agent through `CATEGORY:AI_AGENT`", async function () {
    const result = await detectBot(
      exampleContext,
      { ip: "127.0.0.1", headers: { "user-agent": claudeCode } },
      {
        tag: "allowed-bot-config",
        val: { entities: ["CATEGORY:AI_AGENT"], skipCustomDetect: false },
      },
    );

    assert.deepEqual(result.denied, []);
    assert.ok(result.allowed.includes("ANTHROPIC_CLAUDE_CODE"));
  });

  await t.test(
    "should deny an AI crawler under a `CATEGORY:AI_AGENT` allow list",
    async function () {
      const result = await detectBot(
        exampleContext,
        {
          ip: "127.0.0.1",
          headers: {
            "user-agent":
              "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot",
          },
        },
        {
          tag: "allowed-bot-config",
          val: { entities: ["CATEGORY:AI_AGENT"], skipCustomDetect: false },
        },
      );

      assert.deepEqual(result.allowed, []);
      assert.ok(result.denied.includes("OPENAI_CRAWLER"));
    },
  );

  await t.test(
    "should deny both an AI agent and an AI crawler under a `CATEGORY:AI` deny list",
    async function () {
      for (const [userAgent, id] of [
        [claudeCode, "ANTHROPIC_CLAUDE_CODE"],
        [
          "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot",
          "OPENAI_CRAWLER",
        ],
      ]) {
        const result = await detectBot(
          exampleContext,
          { ip: "127.0.0.1", headers: { "user-agent": userAgent } },
          {
            tag: "denied-bot-config",
            val: { entities: ["CATEGORY:AI"], skipCustomDetect: false },
          },
        );

        assert.ok(result.denied.includes(id), `${id} should be denied`);
      }
    },
  );

  await t.test("should not detect the Pinterest in-app browser as a bot", async function () {
    const result = await detectBot(
      exampleContext,
      {
        ip: "127.0.0.1",
        headers: {
          "user-agent":
            "Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Pinterest/iOS",
        },
      },
      {
        tag: "allowed-bot-config",
        val: { entities: [], skipCustomDetect: false },
      },
    );

    assert.deepEqual(result.allowed, []);
    assert.deepEqual(result.denied, []);
  });
});

const phiTagNames = new Set([
  "medical-record-number",
  "health-plan-beneficiary-number",
  "license-plate-number",
  "vehicle-identification-number",
  "device-identifier",
]);

function phiTags(result: Awaited<ReturnType<typeof detectSensitiveInfo>>): Array<string> {
  return [...result.allowed, ...result.denied]
    .map((entity) => entity.identifiedType.tag)
    .filter((tag) => phiTagNames.has(tag));
}

test("detectSensitiveInfo", async function (t) {
  await t.test("should detect sensitive info", async function () {
    const result = await detectSensitiveInfo(
      exampleContext,
      "a b@c.d e",
      { tag: "allow", val: [] },
      1,
    );

    assert.deepEqual(result, {
      allowed: [],
      denied: [{ end: 7, identifiedType: { tag: "email" }, start: 2 }],
    });
  });

  await t.test("should report offsets as string indices", async function () {
    // Wasm reports UTF-8 byte offsets. `ArcjetIdentifiedEntity.start`/`end` are
    // documented as indices into the value and the Rampart backend fills them
    // from `RegExp` match indices, so these have to be code units — otherwise
    // `value.slice(start, end)` returns the wrong substring for any value with
    // a multi-byte character in it. Reserved domain (RFC 2606).
    for (const prefix of ["", "hello ", "Здравствуйте, ", "您好 ", "🙂🙂🙂🙂 ", "ééé "]) {
      const value = `${prefix}mail b@c.d end`;
      const result = await detectSensitiveInfo(exampleContext, value, { tag: "allow", val: [] }, 1);

      assert.equal(result.denied.length, 1, `one entity for ${JSON.stringify(prefix)}`);
      const entity = result.denied[0];
      assert.equal(
        value.slice(entity.start, entity.end),
        "b@c.d",
        `offsets index the string for ${JSON.stringify(prefix)}`,
      );
    }
  });

  await t.test("should not detect non-sensitive info", async function () {
    const result = await detectSensitiveInfo(
      exampleContext,
      "a b c d e",
      { tag: "allow", val: [] },
      1,
    );

    assert.deepEqual(result, { allowed: [], denied: [] });
  });

  await t.test("should detect w/ a custom detect function", async function () {
    let calls = 0;

    const result = await detectSensitiveInfo(
      exampleContext,
      "a b c d e",
      { tag: "allow", val: [] },
      1,
      function (tokens) {
        calls++;
        assert.ok(Array.isArray(tokens));
        assert.equal(tokens.length, 1);

        if (tokens[0] === "c") {
          return [{ tag: "custom", val: "c" }];
        }

        return [];
      },
    );

    assert.deepEqual(calls, 5);
    assert.deepEqual(result, {
      allowed: [],
      denied: [{ end: 5, identifiedType: { tag: "custom", val: "c" }, start: 4 }],
    });
  });

  await t.test("should detect a card number", async function () {
    assert.deepEqual(
      await detectSensitiveInfo(
        exampleContext,
        "a 4242424242424242 b",
        { tag: "allow", val: [] },
        1,
      ),
      {
        allowed: [],
        denied: [{ end: 18, identifiedType: { tag: "credit-card-number" }, start: 2 }],
      },
    );
  });

  await t.test("should detect a card number if in `allow`", async function () {
    assert.deepEqual(
      await detectSensitiveInfo(
        exampleContext,
        "a 4242424242424242 b",
        { tag: "allow", val: [{ tag: "credit-card-number" }] },
        1,
      ),
      {
        allowed: [
          {
            end: 18,
            identifiedType: { tag: "credit-card-number" },
            start: 2,
          },
        ],
        denied: [],
      },
    );
  });

  await t.test("should detect a card number w/ dashes", async function () {
    assert.deepEqual(
      await detectSensitiveInfo(
        exampleContext,
        "a 4242-4242-4242-4242 b",
        { tag: "allow", val: [{ tag: "credit-card-number" }] },
        1,
      ),
      {
        allowed: [
          {
            end: 21,
            identifiedType: { tag: "credit-card-number" },
            start: 2,
          },
        ],
        denied: [],
      },
    );
  });

  await t.test("should detect a card number w/ spaces", async function () {
    assert.deepEqual(
      await detectSensitiveInfo(
        exampleContext,
        "a 4242 4242 4242 4242 b",
        { tag: "allow", val: [{ tag: "credit-card-number" }] },
        1,
      ),
      {
        allowed: [
          {
            end: 21,
            identifiedType: { tag: "credit-card-number" },
            start: 2,
          },
        ],
        denied: [],
      },
    );
  });

  await t.test("should detect an email", async function () {
    assert.deepEqual(
      await detectSensitiveInfo(
        exampleContext,
        "a alice@arcjet.com b",
        { tag: "allow", val: [] },
        1,
      ),
      {
        allowed: [],
        denied: [{ end: 18, identifiedType: { tag: "email" }, start: 2 }],
      },
    );
  });

  await t.test("should detect an ip address", async function () {
    assert.deepEqual(
      await detectSensitiveInfo(exampleContext, "a 127.0.0.1 b", { tag: "allow", val: [] }, 1),
      {
        allowed: [],
        denied: [{ end: 11, identifiedType: { tag: "ip-address" }, start: 2 }],
      },
    );
  });

  await t.test("should detect a phone number", async function () {
    assert.deepEqual(
      await detectSensitiveInfo(exampleContext, "a 555-555-5555 b", { tag: "allow", val: [] }, 1),
      {
        allowed: [],
        denied: [{ end: 14, identifiedType: { tag: "phone-number" }, start: 2 }],
      },
    );
  });

  await t.test("should detect an MRN when denying medical-record-number", async function () {
    const value = "MRN: 00482913";
    const result = await detectSensitiveInfo(
      exampleContext,
      value,
      { tag: "deny", val: [{ tag: "medical-record-number" }] },
      1,
    );

    assert.equal(result.denied.length, 1);
    assert.equal(result.denied[0].identifiedType.tag, "medical-record-number");
    assert.equal(value.slice(result.denied[0].start, result.denied[0].end), "00482913");
  });

  await t.test("should never report PHI when allowing email", async function () {
    const result = await detectSensitiveInfo(
      exampleContext,
      "a@b.co MRN: 00482913",
      { tag: "allow", val: [{ tag: "email" }] },
      1,
    );

    assert.deepEqual(phiTags(result), []);
  });

  await t.test("should skip PHI when denying only email", async function () {
    const result = await detectSensitiveInfo(
      exampleContext,
      "a@b.co MRN: 00482913",
      { tag: "deny", val: [{ tag: "email" }] },
      1,
    );

    assert.deepEqual(phiTags(result), []);
  });
});

test("generateFingerprint", async function (t) {
  await t.test("should generate a fingerprint", async function () {
    const result = await generateFingerprint(exampleContext, {
      ip: "127.0.0.1",
    });

    assert.equal(result, "fp::2::0d219da6100b99f95cf639b77e088c6df3c096aa5fd61dec5287c5cf94d5e545");
  });

  await t.test("should generate a fingerprin w/ `characteristics`", async function () {
    const result = await generateFingerprint(
      { ...exampleContext, characteristics: ["a"] },
      { extra: { a: "b" }, ip: "127.0.0.1" },
    );

    assert.equal(result, "fp::2::83e4b462812b844fc17cd81eee04088c832ffbe00b714338a773ad458e472686");
  });

  await t.test("should generate another fingerprint", async function () {
    const result = await generateFingerprint(exampleContext, {
      ip: "76.76.21.21",
    });

    assert.equal(result, "fp::2::30cc6b092efff7b35f658730073f40ceae0a724873e1ff175826fc57e1462149");
  });

  await t.test("should skip a malformed cookie rather than fail", async function () {
    // A malformed cookie token is now skipped during request deserialization
    // instead of failing fingerprint generation, so the bad cookie is simply
    // dropped and the fingerprint matches the same request without it. See
    // arcjet/arcjet#8618.
    const withMalformedCookie = await generateFingerprint(exampleContext, {
      cookies: "a",
      ip: "127.0.0.1",
    });
    const withoutCookie = await generateFingerprint(exampleContext, {
      ip: "127.0.0.1",
    });

    assert.equal(withMalformedCookie, withoutCookie);
  });
});

test("isValidEmail", async function (t) {
  await t.test("should allow a regular email", async function () {
    const result = await isValidEmail(exampleContext, "a@b.c", {
      tag: "allow-email-validation-config",
      val: exampleEmailOptions,
    });

    assert.deepEqual(result, { blocked: [], validity: "valid" });
  });

  await t.test("should not allow something weird", async function () {
    const result = await isValidEmail(exampleContext, "example", {
      tag: "allow-email-validation-config",
      val: exampleEmailOptions,
    });

    assert.deepEqual(result, { blocked: ["INVALID"], validity: "invalid" });
  });

  await t.test(
    "should not allow a basic free email provider by default (gmail)",
    async function () {
      const result = await isValidEmail(exampleContext, "example@gmail.com", {
        tag: "allow-email-validation-config",
        val: exampleEmailOptions,
      });

      assert.deepEqual(result, { blocked: ["FREE"], validity: "invalid" });
    },
  );

  await t.test("should not allow a missing TLD by default", async function () {
    const result = await isValidEmail(exampleContext, "a@b", {
      tag: "allow-email-validation-config",
      val: exampleEmailOptions,
    });

    assert.deepEqual(result, { blocked: ["INVALID"], validity: "invalid" });
  });

  await t.test("should allow a missing TLD w/ `requireTopLevelDomain: false`", async function () {
    const result = await isValidEmail(exampleContext, "a@b", {
      tag: "allow-email-validation-config",
      val: { ...exampleEmailOptions, requireTopLevelDomain: false },
    });

    assert.deepEqual(result, { blocked: [], validity: "valid" });
  });

  await t.test("should not allow a domain literal by default", async function () {
    const result = await isValidEmail(exampleContext, "a@[127.0.0.1]", {
      tag: "allow-email-validation-config",
      val: exampleEmailOptions,
    });

    assert.deepEqual(result, { blocked: ["INVALID"], validity: "invalid" });
  });

  await t.test("should allow a domain literal w/ `allowDomainLiteral: true`", async function () {
    const result = await isValidEmail(exampleContext, "a@[127.0.0.1]", {
      tag: "allow-email-validation-config",
      val: { ...exampleEmailOptions, allowDomainLiteral: true },
    });

    assert.deepEqual(result, { blocked: [], validity: "valid" });
  });

  // TODO: test `allow` option.
});

test("matchFilters", async function (t) {
  await t.test("should allow w/ `allowIfMatch` and a match", async function () {
    assert.deepEqual(
      await matchFilters(exampleContext, { ip: "127.0.0.1" }, "{}", ["ip.src == 127.0.0.1"], true),
      {
        allowed: true,
        matchedExpressions: ["ip.src == 127.0.0.1"],
        undeterminedExpressions: [],
      },
    );
  });

  await t.test("should deny w/ `allowIfMatch` and no match", async function () {
    assert.deepEqual(
      await matchFilters(exampleContext, { ip: "127.0.0.1" }, "{}", ["ip.src == 127.0.0.2"], true),
      { allowed: false, matchedExpressions: [], undeterminedExpressions: [] },
    );
  });

  await t.test("should deny w/o `allowIfMatch` and a match", async function () {
    assert.deepEqual(
      await matchFilters(exampleContext, { ip: "127.0.0.1" }, "{}", ["ip.src == 127.0.0.1"], false),
      {
        allowed: false,
        matchedExpressions: ["ip.src == 127.0.0.1"],
        undeterminedExpressions: [],
      },
    );
  });

  await t.test("should allow w/o `allowIfMatch` and no match", async function () {
    assert.deepEqual(
      await matchFilters(exampleContext, { ip: "127.0.0.1" }, "{}", ["ip.src == 127.0.0.2"], false),
      { allowed: true, matchedExpressions: [], undeterminedExpressions: [] },
    );
  });

  const tenExpressions = Array.from({ length: 10 }, function (_, index) {
    return "ip.src == 127.0.0." + index;
  });

  await t.test("should work w/ `10` expressions", async function () {
    assert.deepEqual(
      await matchFilters(exampleContext, { ip: "127.0.0.127" }, "{}", tenExpressions, false),
      { allowed: true, matchedExpressions: [], undeterminedExpressions: [] },
    );
  });

  await t.test("should fail w/ `11` expressions", async function () {
    await assert.rejects(
      matchFilters(
        exampleContext,
        { ip: "127.0.0.127" },
        "{}",
        [...tenExpressions, "ip.src == 127.0.0.10"],
        false,
      ),
      /Failed to match filters: only `10` expressions may be passed/,
    );
  });

  await t.test("should work w/ `1024` bytes", async function () {
    const tenThousandTwentyFourBytes = 'http.host eq "' + "a".repeat(1009) + '"';
    assert.equal(new Blob([tenThousandTwentyFourBytes]).size, 1024);

    assert.deepEqual(
      await matchFilters(
        exampleContext,
        { ip: "127.0.0.1" },
        "{}",
        [tenThousandTwentyFourBytes],
        false,
      ),
      { allowed: true, matchedExpressions: [], undeterminedExpressions: [] },
    );
  });

  await t.test("should fail w/ `1025` bytes", async function () {
    const tenThousandTwentyFiveBytes = 'http.host eq "' + "a".repeat(1010) + '"';
    assert.equal(new Blob([tenThousandTwentyFiveBytes]).size, 1025);

    await assert.rejects(
      matchFilters(
        exampleContext,
        { ip: "127.0.0.127" },
        "{}",
        [tenThousandTwentyFiveBytes],
        false,
      ),
      /Failed to match filters: only `1024` bytes may be passed in expression/,
    );
  });
});
