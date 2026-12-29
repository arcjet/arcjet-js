---
name: protect
description: Add Arcjet request protection to JavaScript and TypeScript HTTP handlers. Use when protecting Next.js, Express, Fastify, SvelteKit, Remix, React Router, Hono, Astro, Nuxt, Bun, Deno, NestJS, or Node.js routes with rate limiting, bot detection, Shield, email validation, or sensitive info detection.
license: Apache-2.0
compatibility: JavaScript and TypeScript HTTP apps using an @arcjet/* framework adapter.
metadata:
  author: arcjet
  type: core
  library: "@arcjet/skills"
  library_version: "1.17.0" # x-release-please-version
sources:
  # Reviewed 2026-11-19: docs/protect.md adds CATEGORY:AI_AGENT + isAiAgent.
  # Reviewed 2026-11-23: docs/protect.md deprecates @arcjet/deno (use @arcjet/node) and notes @arcjet/redact deprecated.
  # Reviewed 2026-11-23: docs/protect.md protect() table puts Deno on req (node:http), not request.
  # Reviewed 2026-12-01: docs/protect.md drops @arcjet/deno and @arcjet/redact, now removed.
  - docs/protect.md
---

# Protect HTTP routes with Arcjet

Use this skill for HTTP route handlers. If there is no request object (tool
calls, MCP handlers, queue workers), load `@arcjet/skills#guard` instead.

Load `@arcjet/skills#choose-protections` when you need to pick rules.
Load `@arcjet/skills#cli` to get an `ARCJET_KEY` before writing code.

## Checklist

- [ ] Language is JS/TS (stop if not)
- [ ] Runtime is Node `>=22.21.0 <23 || >=24.5.0`, Bun ≥ 1.3.0, or Deno stable
- [ ] `ARCJET_KEY` is in the env file (CLI first; do not leave a TODO)
- [ ] Shared `arcjet()` client at module scope, `withRule()` for extras
- [ ] One `protect()` call per request, in the handler by default
- [ ] Rules that should block use `mode: "LIVE"`
- [ ] Client IP comes from trusted ingress, not a copied forwarding header
- [ ] Decisions verified with a real request plus CLI or Console

## Client

```ts
import arcjet, { shield, detectBot } from "@arcjet/next";

export const aj = arcjet({
  key: process.env.ARCJET_KEY!,
  rules: [
    shield({ mode: "LIVE" }),
    detectBot({ mode: "LIVE", allow: ["CATEGORY:SEARCH_ENGINE"] }),
  ],
});
```

Pick the adapter the app already uses (`@arcjet/next`, `@arcjet/node`,
`@arcjet/fastify`, …). Install it with the project's package manager. Do not
hand-edit `package.json` and guess a version.

Omitted `mode` is `DRY_RUN`. `detectBot` requires exactly one of `allow` or
`deny`. `CATEGORY:AI_AGENT` (1.16.0+) is the on-demand AI-agent slice of
`CATEGORY:AI` — denying `CATEGORY:AI` also blocks agents; check a LIVE result
with `isAiAgent` from `@arcjet/inspect`. `detectPromptInjection` takes `mode`
only — no `threshold`; text over 128 KiB is denied in LIVE, and a missing
message fails open.

Signed agents (Web Bot Auth) go in the same `allow` / `deny` lists, by
catalog name (`CHATGPT_AGENT`, `BROWSERBASE`, …) or as
`SIGNED_BOT:https://<host>/.well-known/http-message-signatures-directory`.
An allow list such as `CATEGORY:SEARCH_ENGINE` now denies verified browser
agents; add the signers you want. Check `isDenied()` before `isVerifiedBot`.
Signatures covering `@path` verify only on `@arcjet/node` (Express),
`@arcjet/fastify`, `@arcjet/nest`, and Next.js Pages API routes. A signature
is identity, not authorization; keep rate limits on.

One client. `withRule()` clones share the decision cache. A second
`arcjet()` constructor does not.

Astro is an integration (`arcjet:client`), not a shared file; add a
per-route rule with `aj.withRule()` on `arcjet:client`. Nuxt is a
module (`#arcjet`). NestJS is `ArcjetModule` + `@Inject(ARCJET)`. Bun wraps
fetch with `aj.handler()` for IP detection, then still call `protect()`.
Deno: use `@arcjet/node` with `node:http`; `@arcjet/deno` was removed.
Hono on Node passes `c.env.incoming`.

## Handler

```ts
export async function GET(request: Request) {
  const decision = await aj.protect(request);

  if (decision.isDenied()) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  return Response.json({ ok: true });
}
```

Call `protect()` once per request. Prefer the route handler; if using middleware, scope it to the intended routes.

Branch only when the status differs: rate limit → 429; email / PII /
prompt injection → 400; then a catch-all `isDenied()` → 403 (remote-rule
denials only reach it). Check `isErrored()` explicitly even when `isAllowed()` is true. On routes that require a content scan, return 503 before forwarding text when the check fails. Shield, bot, and rate-limit routes can log and continue.

In 1.17.0+, a failed live sensitive-info scan can turn an otherwise allowed request into an error decision. A known live denial still blocks. If text must stay on-device until it passes screening, run the local scan separately before submitting the text to a remote scanner.

Configure `sensitiveInfo` with `backend: rampart()` from
`@arcjet/sensitive-info-rampart` (on-device PII detection). It runs on
Node.js, Bun, and Deno – not Cloudflare Workers or edge runtimes. On Next.js,
list it, `@huggingface/transformers`, and `onnxruntime-node` in
`serverExternalPackages` and keep the route on the Node.js runtime. On Astro,
add the rule in the route with `aj.withRule()` (import `sensitiveInfo` from
`arcjet`), not in `astro.config.mjs`.

Rampart denies input longer than `maxInputChars` (default `100_000` UTF-16
code units) without scanning any of it. The decision is `isDenied()` with an
ERROR reason (`reason.isError()` true, `isSensitiveInfo()` false), so keep
the catch-all `isDenied()`; optionally answer 413. `DRY_RUN` logs a warning
and doesn't deny. For longer text or PHI, use the server-side detector in a
Guard policy. Don't add your own length pre-check.

Pass a trusted `userId` on the rule that needs it. Pass `correlationId`
when the decision must join another request or guard call.

## Client IP

If the app already has a trusted client IP, pass `ipSrc`. An empty string
is omitted. A malformed value is rejected. Never copy `X-Forwarded-For` or
another client-controlled header into `ipSrc` — that relabels attacker
input as trusted.

When no usable public address is available, adapters may fall back to
forwarding headers and log one `unverified-header` warning per client.
Configure `proxies` (or `cloudflare()`). Inspect with
`aj.clientIpDetails(request)` (`@arcjet/node`) or `findIpDetails()` /
`resolveClientIp()` (`@arcjet/ip`) before shipping.

Nested `metadata` is for the Console — no secrets, no PII.

## Common mistakes

- `@arcjet/guard` on an HTTP route (or a request adapter on a tool call)
- Double `protect()` (double-counts rate limits)
- Dry-run rules that look like they block
- Both `allow` and `deny` on `detectBot`
- `threshold` on `detectPromptInjection`
- No catch-all `isDenied()` after the reason-specific arms
- Allowing an errored decision on an AI or PII route
- Copying `X-Forwarded-For` into `ipSrc` to hide `unverified-header`
- Hardcoded `ARCJET_KEY`, or a project key (`aj_prj_key_`) instead of an actor (site) key (`ajkey_`)

## Verify

Type-check, then `curl` the route. Confirm with
`npx @arcjet/cli@latest requests list --site-id <id>` or
https://console.arcjet.com.

Exact signatures live in the installed adapter's types. This skill is about
where Arcjet goes and how its HTTP API is used — match the project's
conventions for everything else.
