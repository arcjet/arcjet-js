---
name: integrate-arcjet-guard-cloudflare-think
description: Integrate Arcjet security into a Cloudflare Think app using @arcjet/guard — assign guardHooks().beforeToolCall on a Think subclass so the hook gates tools, and read a caller-owned id from helper options. Use when asked to add Arcjet to Cloudflare Think, @cloudflare/think, rate limit its tools, screen inbound messages, or block prompt injection / PII. This is Cloudflare Think, not the Vercel AI SDK.
license: Apache-2.0
compatibility: Requires official @cloudflare/think >=0.3.0 <1 as a peer of published @arcjet/guard. Install with npm install or pnpm add. Local Node.js follows the @arcjet/guard runtime floor (>=22.21.0 <23 || >=24.5.0). This is Think + class beforeToolCall. There is no /v1 until Think ships 1.x. Path is /v0. Do not use @arcjet/guard/vercel-ai/v7.
metadata:
  author: arcjet
  type: core
  library: "@arcjet/guard"
  library_version: "1.18.0" # x-release-please-version
sources:
  # Reviewed 2026-11-05: the README adds @arcjet/guard/tanstack-ai/v1 for TanStack AI 1.x and scopes /v0 to 0.x; this skill is unaffected.
  # Reviewed 2026-11-05: the README adds claude-managed-agents/v1 for @anthropic-ai/sdk 1.x; cross-references point at /v1.
  # Reviewed 2026-11-19: the README adds @arcjet/guard/vercel-eve/v1 for Eve 1.x and scopes /v0 to Eve 0.x; this skill is unaffected.
  # Reviewed 2026-11-23: the README adds content moderation detectedCategories; this skill is unaffected.
  # Reviewed 2026-12-11: inbound fail-closed teaching for core guard().
  # Reviewed 2026-12-11: review follow-up — inbound DENY gate / outage wording.
  - README.md
---

# Integrate Arcjet Guard into Cloudflare Think

`@arcjet/guard`'s Cloudflare Think v0 namespace wraps the agent's existing
Arcjet client. It never talks to the Arcjet API itself. Two surfaces, one
decision rule:

- **Tool calls** → `guardHooks()`. A `{ beforeToolCall }` object assigned
  on a `Think` subclass. Default DENY is
  `{ action: "substitute", output: ArcjetDenialResult }` so the tool
  never runs and the model sees the payload. Optional `onDeny: "block"`
  returns `{ action: "block", reason }` and skips the tool — the model
  does not get `ArcjetDenialResult`. Do not throw from the hook.
  Fail-closed unavailable stays substitute even when `onDeny` is
  `"block"`.
- **Correlation** → `cloudflareThinkContext()` reads a caller-owned id
  from helper options (`guardHooks({ sessionId })`) or a wrap
  (`cloudflareThinkContext({ context: appContext })`). It never mints a
  new id. It never reads `toolCallId` (Think always generates it). It
  never reads `requestId` / `traceId` / Durable Object `name` / `id`.

There is **no `guardTool`**. There is no `guardInbound`, no
`guardApproval`, and no `afterToolCall` capture hook.

This namespace is Cloudflare Think **`Think` + class `beforeToolCall`**.
Not the Vercel AI SDK. Do not also wrap with
`@arcjet/guard/vercel-ai/v7` or `@arcjet/guard/claude-managed-agents/v1`.
Client tools with no local `execute` are out of scope.

Docs live at
[docs.arcjet.com/guards/cloudflare-think/](https://docs.arcjet.com/guards/cloudflare-think/).
Do **not** overwrite any other `/guards/...` slug.

The floor is `@cloudflare/think@0.3.0` because that is the first
release whose `beforeToolCall` returns a functional `ToolCallDecision`
(`allow` / `block` / `substitute`) and wraps every server-side tool's
`execute` so the hook runs first.

## Screen inbound before the Think turn — there is no inbound hook.

There is no first-class inbound deny channel, so there is no
`guardInbound`. Call `guard()` with inbound rules in the application before the turn. In 1.17.0+, an incomplete required live check returns `DENY` with reason `ERROR`. Proceed only on `ALLOW`. With older SDKs, also reject a legacy failed-open result.

## `needsApproval` is HITL, not a policy gate.

Think `needsApproval` is human-in-the-loop. After a human yes, Guard
still runs on the tool call. Same trap as Mastra `requireApproval`,
Claude `canUseTool`, LangGraph `interrupt()`, Genkit `toolApproval`,
OpenAI Agents `needsApproval`, LangChain `humanInTheLoopMiddleware`,
TanStack `needsApproval`, and Google ADK `requireConfirmation`. There
is no `guardApproval`.

## Questions to ask the human first

Ask only what you cannot infer from the code; suggest defaults.

1. Which tools are **risky** (external side effects, irreversible, spends
   money, sends messages)? Those are gated by `guardHooks`.
2. What **limits**? (e.g. "10 lookups/min per order" → `tokenBucket`.)
3. Who is the **user** for metadata — an opaque user/tenant ID (never PII)?
   Default: none. Pass it via `metadata` on the policy. Put the
   conversation / session id you already have on
   `guardHooks({ sessionId })`. That id is the correlation id.
   Do not use `toolCallId`.
4. Is an Arcjet outage unacceptable for inbound screening? Core
   `guard()` returns `DENY`+`ERROR` when a check cannot run. Never proceed
   because `reason === "ERROR"`: it also covers a bad key, exhausted
   quota, an `INCOMPLETE` policy, and a local denial made while Arcjet
   was unreachable. To keep the agent running during an outage, start the
   turn inside `guardAction(..., { onGuardError: "allow" }, startTurn)`
   from `@arcjet/guard/cloudflare-think/v0` and catch `ArcjetDeniedError`. It proceeds
   only on eligible availability failures.

## The six things readers get wrong

1. **There is no `guardInbound`.** Screen prompt injection before
   the turn with `guard()`. Require `ALLOW` and reject legacy failed-open allows when supporting older SDKs.
2. **`needsApproval` is not a policy gate.** It is HITL. After a
   human yes, Guard still runs.
3. **The import path is versioned and there is no alias.**
   `@arcjet/guard/cloudflare-think/v0`. `@arcjet/guard/cloudflare-think`
   does not resolve. There is no `/v1` until Think ships 1.x. Docs
   are `/guards/cloudflare-think/`.
4. **Correlation is read, never minted.** Do not call
   `createAgentContext` inside a hook — that generates a second id
   and splits the Sequence. Put the id you already chose on
   `guardHooks({ sessionId })`. Do not read `toolCallId`, `requestId`,
   `traceId`, or the Durable Object `name` / `id`.
5. **Default DENY is substitute, not block.** The model sees
   `ArcjetDenialResult`. `onDeny: "block"` is real DENY only;
   unavailable stays substitute.
6. **Do not add `guardTool` and do not double-wrap with
   `@arcjet/guard/vercel-ai/v7`.** Think is not the Vercel AI SDK.

## Step 1: Install and find the guard client

Install published `@arcjet/guard` and the `@cloudflare/think` peer —
do not pin a git SHA. Always use the versioned path:
`@arcjet/guard/cloudflare-think/v0` resolves;
`@arcjet/guard/cloudflare-think` throws `ERR_PACKAGE_PATH_NOT_EXPORTED`.
The peer range is `>=0.3.0 <1`. Use one of:

```sh
npm install @arcjet/guard @cloudflare/think
```

```sh
pnpm add @arcjet/guard @cloudflare/think
```

If the agent has no guard client yet, launch one **once at module scope**:

```ts
import { launchArcjet } from "@arcjet/guard";

// Use an actor (site) key (ajkey_...), not a project key (aj_prj_key_...).
export const arcjet = launchArcjet({ key: process.env.ARCJET_KEY! });
```

## Step 2: Gate tool calls

```ts
import { tokenBucket, policyInput } from "@arcjet/guard";
import { guardHooks } from "@arcjet/guard/cloudflare-think/v0";
import { Think } from "@cloudflare/think";

import { arcjet } from "./arcjet.js";

const lookupLimit = tokenBucket({
  bucket: "lookups",
  refillRate: 10,
  intervalSeconds: 60,
  maxTokens: 10,
});

export class SupportAgent extends Think<Env> {
  // Set from auth middleware or Durable Object state you already trust.
  // Not this.ctx.id / this.name, and not a model-produced argument.
  private userId!: string;
  private conversationId!: string;

  // Per instance: several Durable Objects can share one isolate, so
  // module-level identity would leak across conversations.
  private hooks = guardHooks(arcjet, {
    action: ({ toolName }) => `${toolName}.invoked`,
    actor: () => this.userId,
    inputs: ({ toolName }) => ({
      tool: policyInput.server.string(toolName),
    }),
    // Keyed on the authenticated caller, not the tool or a model argument.
    rules: () => [lookupLimit({ key: this.userId, requested: 1 })],
    sessionId: () => this.conversationId,
  });

  override beforeToolCall = this.hooks.beforeToolCall;
}
```

- Keep `arcjet` and the rule factories at module scope. Never capture a
  caller or conversation id there.

- Omit `rules` to submit none. The guard call still happens.
- The example screens no PII. To add PII screening on Think, use
  `localDetectSensitiveInfo({ backend: rampart({ classify }) })` from
  `@arcjet/sensitive-info-rampart`. Rampart's bundled model loader needs a
  filesystem, which Workers do not provide, so you must supply a `classify`
  function that runs the model on your own runtime. See the package README's
  Custom runtimes section.
- Optional `actor` and `inputs` (static, or a resolver over this adapter's native call — parsed input plus trusted runtime/context) are forwarded on the
  guard call so a remote policy that declares those names can evaluate.
  Build each input with `policyInput`. A missing required input is
  `AJP1003` (actor `AJP1002`) and the wrapper denies; an undeclared one is
  dropped with warning `AJ1060`. A resolver that throws
  or returns a value Guard cannot use is left out of the guard call,
  and `onGuardError` decides.
- On DENY the original `execute` never runs. Default delivery is
  `{ action: "substitute", output: { arcjetDenied: true, reason, message, retryable } }`.
- `onDeny: "block"` skips the tool with `{ action: "block", reason }`
  (the denial `message` string). The model does not get
  `ArcjetDenialResult`. Prefer default substitute when the model should
  see the payload. `onDeny: "block"` applies to real DENY only;
  unavailable stays substitute.
- Default `onGuardError: "deny"` blocks the tool if Arcjet is unreachable,
  or if an `action`, `rules`, `metadata` or `sessionId` callback throws or
  returns a value Guard cannot use. A failed callback never skips the guard
  call: Guard is called without its value (a failed `action` falls back to
  `"tool.invoked"`), so remote policy still evaluates the call and a DENY
  stands.
- ALLOW captures `outcome: "success"` when the policy lets the tool
  run, not when `execute` finishes. `beforeToolCall` cannot wrap
  the tool; a later tool throw does not flip that capture.

## Step 3: Screen inbound before the turn

```ts
import { detectPromptInjection } from "@arcjet/guard";
import { cloudflareThinkContext, guardHooks } from "@arcjet/guard/cloudflare-think/v0";

import { arcjet } from "./arcjet.js";

const inbound = detectPromptInjection();
const decision = await arcjet.guard({
  label: "message.received",
  rules: [inbound(userText)],
  ...cloudflareThinkContext({ context: { sessionId: conversationId } }),
});

if (decision.conclusion !== "ALLOW" || decision.hasFailedOpen()) {
  throw new Error("message blocked");
}

const hooks = guardHooks(arcjet, { sessionId: conversationId });
```

There is no `guardInbound`. `guard()` returns an error denial when a required check is incomplete.

## Step 4: Correlation

Put the id you already have on `guardHooks({ sessionId })`:

```ts
const hooks = guardHooks(arcjet, { sessionId: conversationId });
```

Preference order: `context.correlationId`, then `context.sessionId`,
then `context.conversationId`, then `init.sessionId` /
`init.correlationId`. If none is a valid 1–256 printable-ASCII
string, the call is uncorrelated rather than joined to a generated
id nobody has.

Pass a caller-owned bag as `cloudflareThinkContext({ context: appContext })`.
A `beforeToolCall` context that has `toolName` and `toolCallId` looks
like Think's tool-call envelope, so top-level `sessionId` on that
object is ignored.

Never mint a new id. Never read `toolCallId` (Think auto-generates
it). Never read `requestId` / `traceId` / Durable Object `name` /
`id`. `needsApproval` resumes after a human yes — Guard still runs
on the tool call. Do not treat the approval or its resume value as
correlation.

## Verify the integration

1. `npm run typecheck` passes.
2. Exercise inbound PI (before the turn, including an unavailable scan),
   a hook substitute-deny, a block-deny, block+unavailable still
   substitute, no-throw, never-mint, actor/inputs, resolver throw,
   and fail-closed (an unreachable guard). Confirm the denial is
   `{ action: "substitute", output }` (or block) and the run is not
   an approval pause.
3. Confirm in the Arcjet dashboard that decisions share the
   caller-owned session id as their correlation id — not
   `toolCallId`.
4. Manual E2E with a real `ARCJET_KEY` is still-to-verify until you run it.

A full working demo will land in
[`arcjet/examples` `cloudflare-think-agent`](https://github.com/arcjet/examples/tree/main/examples/cloudflare-think-agent)
as a later follow-up. Do not add an example under `examples/` in the
JS SDK repo.

Note: capture events are fire-and-forget and batched, so events can lag the
decisions they accompany by a few seconds. A dropped event is diagnosed,
never thrown.

## Guard availability

Only proceed on an allow decision from a direct `guard()` call. The SDK
returns an error denial when a required check cannot run. A wrapper's explicit
`onGuardError: "allow"` override applies to eligible availability failures.
Service denials and known live-rule denials still block.
