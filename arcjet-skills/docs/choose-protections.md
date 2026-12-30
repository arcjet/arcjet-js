# Choose Arcjet protections

Map a product problem to Arcjet rules. JavaScript and TypeScript SDK names.

## Automated traffic and bot abuse

**Rule:** `detectBot` (request-based only). Pass exactly one of `allow` or
`deny`. `allow` is a safelist. `deny` blocks listed categories. Empty
`allow: []` blocks every detected bot. Combine with rate limiting.

`CATEGORY:AI_AGENT` (1.16.0+) is the on-demand AI-agent slice of
`CATEGORY:AI` (ChatGPT-User, Claude-User, coding agents, …). Denying
`CATEGORY:AI` also blocks agents. To block AI crawlers but allow agents,
include `CATEGORY:AI_AGENT` on an `allow` list instead. Check a LIVE result
with `isAiAgent` from `@arcjet/inspect` — identity is not authorization;
read `evidence` when strength matters.

Signed agents (Web Bot Auth, 1.15.0+): list signers in the same `allow` /
`deny` by catalog name (`CHATGPT_AGENT`, `BROWSERBASE`, …) or as
`SIGNED_BOT:https://<host>/.well-known/http-message-signatures-directory`.

- An existing allow list such as `CATEGORY:SEARCH_ENGINE` now denies verified
  browser agents. Add the signers you want.
- Check `isDenied()` before `isVerifiedBot`.
- A signature is identity, not authorization. Keep rate limits on. The first
  request from an uncached signer is unverified.
- Signatures covering `@path` verify only on `@arcjet/node` (Express),
  `@arcjet/fastify`, `@arcjet/nest`, and Next.js Pages API routes.

Bot rules can also be configured as remote rules via the CLI or MCP server.

## Cost explosion and budget control

**Rules:** `tokenBucket`, `fixedWindow`, `slidingWindow` (request-based and
Guard).

Token bucket fits variable-cost AI work — set `requested` per call. Fixed
window is a hard cap at period boundaries. Sliding window avoids boundary
bursts.

Request-based rate limits default to the client IP. Use
`characteristics: ["userId"]` to key by something else. Guard rate limits
always need an explicit `key` and `bucket`.

## Prompt injection

**Rule:** `detectPromptInjection` (request-based and Guard). Use on untrusted
text before it reaches a model or tool argument, and on tool results that
fetch untrusted content. The rule is a binary detect — there is no
`threshold` or `score`. Text over 128 KiB is denied in LIVE. Empty or
missing text can be left unscreened. Validate the text before a required scan. On HTTP routes, return 503 if the decision errored. For Guard, require `ALLOW` and reject legacy failed-open decisions if supporting older SDKs. Arcjet stores the submitted text with the decision by default.

## Unsafe content

**Rule:** Guard `moderateContent` only (not available on `protect()`). The
result is `{ detected, detectedCategories, billing? }` (`text_units` when
present). `detectedCategories` lists `SEXUALLY_EXPLICIT`, `MISCONDUCT`,
`HATE_SPEECH`, `INSULTS` (plus any future string) in fixed catalogue order;
scores and thresholds are never returned. Use the decision to gate the operation and `detected` for diagnostics. Never gate on `reason === "MODERATE_CONTENT"` alone. The category field ships in `@arcjet/guard` 1.17.0+ and can be empty even when `detected` is true. Only the first 60 KB is evaluated (`AJ1142`); over
128 KiB is denied (`AJ1141`). Don't copy the checked text into `metadata`.

## Data loss prevention

Detection runs on-device with `@arcjet/sensitive-info-rampart`
(`backend: rampart()`), which finds names, addresses, government and
financial identifiers, card numbers, email addresses, phone numbers, and IP
addresses. It needs a server runtime with filesystem access (Node.js, Bun, or
Deno), so its bundled loader can't run on Cloudflare Workers or edge
runtimes. Always pass the backend; a Rampart entity listed without it never
matches. The rule doesn't inherit the client's backend. Only each finding's
entity type and position leave the process, never the matched text. Input
over `maxInputChars` (default `100_000`) is denied without scanning. Fail closed: deny (503)
when the decision errored.

PHI types (`MEDICAL_RECORD_NUMBER`, `HEALTH_PLAN_BENEFICIARY_NUMBER`,
`LICENSE_PLATE_NUMBER`, `VEHICLE_IDENTIFICATION_NUMBER`, `DEVICE_IDENTIFIER`)
are detected only by the server-side detector in a remote Guard policy reading
a `SERVER` input. When the operation depends on this policy, require `ALLOW` and status `APPLIED`.

**Rules:** `sensitiveInfo` (request-based) and `localDetectSensitiveInfo`
(Guard).

## Unauthorized tool invocation

Guard protection with per-tool rate limits and labels. `capture()` records
that an action happened; it is not a protection rule.

## Common web attacks

**Rule:** `shield` (request-based only). Include it on the shared client as a
base rule. Omitted `mode` is dry run — pass `LIVE` to enforce.

Shield allows the request that makes a client suspicious and blocks later
requests from the same fingerprint. An IP-only fingerprint blocks everyone
behind a shared IP. Test with `x-arcjet-suspicious: true`: five requests pass,
the sixth is denied.

## Signup abuse

**Rules:** `validateEmail` plus `protectSignup` (request-based only).
`protectSignup` is one composite rule: bot detection, email validation, and
rate limiting.

## IP-based filtering

**Rule:** `filter` (request-based only). Can also be a remote rule via CLI or
MCP.

## Coding agents (no application SDK)

Claude Code, Copilot, Codex, Cursor, and Muse Code are not `protect()` or
`@arcjet/guard`. Publish a coding-agent policy from a Console starter,
attached to **Execute on** (Tool call, Prompt, or Model switch), then install
the hooks from the vendor's page under https://docs.arcjet.com/coding-agents.
Hooks take an actor (site) key (`ajkey_`), and refuse a project key
(`aj_prj_key_`). Don't add a `matcher`, `label`,
or `?surface=`. Claude Code and Copilot HTTP hooks generally fail open on timeouts, network errors, or non-2xx responses. Claude Code blocks a model switch if its `PreModelSwitch` hook times out. See the [hook behavior reference](https://docs.arcjet.com/coding-agents/hooks/).

## Shadow AI discovery

Which AI tools employees use is Arcjet Discovery, an MDM-deployed endpoint
agent. View inventory and usage in the Console or through Arcjet MCP. Follow the [deployment guide](https://docs.arcjet.com/shadow-ai/deploy/); contact Arcjet support for Windows deployment.
