---
name: integrate-arcjet-guard-eve
description: Integrate Arcjet security into a Vercel Eve agent using @arcjet/guard — add guard gates to tools and connections, screen inbound messages, and record agent lifecycle events correlated to the session. Use when asked to add Arcjet to an Eve agent, rate limit its tools, guard connection access, or screen inbound messages.
license: Apache-2.0
compatibility: Requires the target app to use Vercel Eve on Node.js >= 24. Eve 1.x uses @arcjet/guard/vercel-eve/v1 (available from @arcjet/guard 1.17.0; check package.json exports if pinned to ≤1.16.0). Eve 0.x (>= 0.34.0) uses @arcjet/guard/vercel-eve/v0.
metadata:
  author: arcjet
  type: core
  library: "@arcjet/guard"
  library_version: "1.18.0" # x-release-please-version
sources:
  # Reviewed 2026-11-05: the README adds @arcjet/guard/tanstack-ai/v1 for TanStack AI 1.x and scopes /v0 to 0.x; this skill is unaffected.
  # Reviewed 2026-11-05: the README adds claude-managed-agents/v1 for @anthropic-ai/sdk 1.x; cross-references point at /v1.
  # Reviewed 2026-11-19: the README adds @arcjet/guard/vercel-eve/v1 for Eve 1.x and scopes /v0 to 0.x; examples stay on /v1 with a ≤1.16.0 export check.
  # Reviewed 2026-11-23: the README adds content moderation detectedCategories; this skill is unaffected.
  # Reviewed 2026-12-29: README examples that keyed rate limits on toolName alone now include the user; this skill has no such example.
  - README.md
---

# Integrate Arcjet Guard into a Vercel Eve agent

`@arcjet/guard`'s Vercel Eve namespace wraps the agent's existing Arcjet
client. It never talks to the Arcjet API itself. Four surfaces, one decision
rule:

- **An authored tool** (`agent/tools/*.ts`) → `guardTool()` if you need its
  execution outcome at the call site, or `guardApproval()` if you only need to
  gate it. Only `guardTool` observes success or failure.
- **A connection's operations** (`agent/connections/*.ts`) → `guardApproval()`
  on the connection's `approval` field. There is no local `execute`; nothing
  else can gate these.
- **An inbound message** (`agent/channels/*.ts`) → `guardInbound()` to screen
  text before the agent sees it. This is the only place a turn can be declined
  before it starts.
- **Everything else** → `arcjetHooks()` to observe agent lifecycle events.
  Hooks are observe-only by design and cannot block.

The three in-session helpers correlate by session id, so their decisions land
on one Sequence. `guardInbound` runs before the session exists and correlates
by whatever identity the channel has, so its decision lands on a _second_
Sequence. `arcjetHooks` emits an `eve.session-started` record carrying both, which
is what lets you pivot from one to the other. This is not hosted Claude
Managed Agents (`@arcjet/guard/claude-managed-agents/v1`).

## Questions to ask the human first

Ask only what you cannot infer from the code; suggest defaults.

1. Which tools and connections are **risky** (external side effects,
   irreversible, spends money, sends messages)? Those get gates. Purely
   informational tools can be left unguarded or gated with no `rules`.
2. What **limits**? (e.g. "10 lookups/min per order" → `tokenBucket`;
   "5 integrations/hour" → `slidingWindow`.)
3. Who is the **user** for metadata — an opaque user/tenant/installation ID
   (never PII)? Default: the Eve principal from the session context.
4. Is an Arcjet outage unacceptable? Should the agent be blocked if the guard
   is unavailable? Every helper defaults to `onGuardError: "deny"`, including
   the channel. Ask explicitly about the channel anyway: failing closed there
   means the agent stops answering entirely for the duration of the outage,
   so `"allow"` is a routine and legitimate choice at that one call site.

## The six things readers get wrong

State plainly why each applies to Eve, not other frameworks:

1. **Hooks cannot reject a turn.** Their handlers return `void`. If the request
   is "block prompt injection", the answer is `guardInbound` at the channel, not
   a hook. Hooks are for audit trails, not enforcement.

2. **The import path is versioned and there is no alias.** Eve 1.x →
   `@arcjet/guard/vercel-eve/v1` (available from `@arcjet/guard` 1.17.0; check
   `package.json` `exports` if pinned to ≤1.16.0). Eve 0.x →
   `@arcjet/guard/vercel-eve/v0`. `@arcjet/guard/vercel-eve` does not resolve.
   The segment tracks Eve's major: check the installed `eve` version before
   choosing. Eve 1.x rejects a hook file that names an Eve 0.x event key, so
   `/v0`'s `arcjetHooks` fails to load there (the check arrived in Eve 0.84) —
   use `/v1` for hooks on Eve 1.x whenever that export exists. The other
   helpers are the same functions through both paths.

3. **Correlation is not passed; it is read from the session.** Never call
   `createAgentContext` inside an Eve callback — the session id already is the
   run identity, and generating a second one splits the Sequence. `eveAgentContext`
   is exported for callers who need the context explicitly. Three of the four
   helpers call it themselves; `guardInbound` runs before the session exists,
   so it takes an explicit `correlationId` instead.

4. **`approval` is one field per tool or connection.** It can be a function
   (request-time only) or `{ request, response }`. You still cannot assign
   `always()`/`once()`/`never()` from `eve/tools/approval` _alongside_
   `guardApproval` — the slot holds one value. `onAllow: "user-approval"` is
   how you require a human after the request-time gate. The optional `response`
   policy is how you authorize who may approve the parked request. A rejected
   response leaves the approval pending; it does not deny the tool. Eve 1.x
   HITL clients answer `approve` or `deny` (Eve 0.69–0.83 used `cancel`).
   Request-time denials are still `{ type: "denied" }`. Same trap as Google ADK `requireConfirmation`
   and Cloudflare Think `needsApproval`: HITL is not a policy gate.

5. **`defineDynamic` tools are not covered.** Eve's compiler hoists a dynamic
   tool's inline `execute` to a module-scope step function, so a wrapper is not
   visible to it. Gate those with `guardApproval()` instead — the approval gate
   runs at decision time.

6. **A denial from `guardTool` throws** (Eve 1.x projects it as a failed `call.settled`),
   whereas a denial from `guardApproval` is a `denied` status carrying a reason the
   model reads. Prefer the gate when you want the model to adapt; use `guardTool`
   when you need the outcome.

## Step 1: Install and find the guard client

Install `@arcjet/guard` (required), plus `eve` (optional peer, needed for
`@arcjet/guard/vercel-eve/v1` and must be on Node 24+). Eve 1.x helpers live on
`/v1` (available from `@arcjet/guard` 1.17.0; check `package.json` `exports` if
pinned to ≤1.16.0 and use `/v0` only for Eve 0.x). Always use an explicit
version: `@arcjet/guard/vercel-eve` does not resolve — omitting the version is
deliberate (it prevents silent API breaking changes when a new major version is
supported). Attempting to import from an unversioned path throws
`ERR_PACKAGE_PATH_NOT_EXPORTED`.

```sh
npm install @arcjet/guard eve
```

**Note:** Eve requires Node.js >= 24. `@arcjet/guard` supports Node >= 22, but
the Eve integration does not. Verify the agent's `engines` declares `">=24"` or
note the floor in deployment docs.

If the agent has no guard client yet, launch one **once at module scope**:

```ts
import { launchArcjet } from "@arcjet/guard";

// Use an actor (site) key (ajkey_...), not a project key (aj_prj_key_...).
export const arcjet = launchArcjet({ key: process.env.ARCJET_KEY! });
```

## Step 2: Gate authored tools

```ts
import { tokenBucket, policyInput } from "@arcjet/guard";
import { guardTool } from "@arcjet/guard/vercel-eve/v1";
import { defineTool } from "eve/tools";
import { z } from "zod";

import { arcjet } from "../arcjet.js";

const lookupLimit = tokenBucket({
  bucket: "lookups",
  refillRate: 10,
  intervalSeconds: 60,
  maxTokens: 10,
});

export default guardTool<{ orderId: string }, { orderId: string; status: string }>(
  arcjet,
  defineTool({
    description: "Look up an order by ID",
    inputSchema: z.object({ orderId: z.string() }),
    async execute(input) {
      return { orderId: input.orderId, status: "shipped" };
    },
  }),
  {
    action: "order.looked-up",
    actor: userId,
    inputs: (input) => ({
      orderId: policyInput.server.string(input.orderId),
    }),
    rules: (input) => [lookupLimit({ key: input.orderId, requested: 1 })],
  },
);
```

- Omit `rules` to submit none. The guard call still happens, so the decision is
  correlatable and the tool can be managed via policy configured outside the
  code.
- Optional `actor` and `inputs` (static, or a resolver over this adapter's native call — parsed input plus trusted runtime/context) are forwarded on the
  guard call so a remote policy that declares those names can evaluate.
  Build each input with `policyInput`. A resolver that throws or returns a
  value Guard cannot use is left out of the guard call, and `onGuardError`
  decides.
- `rules` may be a callback over the tool's parsed input, computed from the
  data being acted on.
- On DENY the tool's `execute` never runs; Eve projects it as a failed
  `call.settled`. The model receives details about the denial.
- Guard policy unavailability: if the guard cannot be evaluated (e.g. Arcjet
  API unreachable), the default is `onGuardError: "deny"` — the tool is blocked
  and Eve reports the error. For read-only operations like lookups, set
  `onGuardError: "allow"` if availability matters more than enforcement.
- A `rules` or `metadata` callback that throws, or returns a value Guard
  cannot use, never skips the guard call: Guard is called without that
  value (no local rules, or no policy metadata), so remote policy still
  evaluates the call and a DENY stands. Otherwise `onGuardError` decides
  as for an outage. `guardApproval` handles its callbacks the same way.

**Tool-only:** `guardTool` is called at tool invocation time and observes the
outcome. If you only need to gate the tool without observing its result, use
`guardApproval()` instead. To require a human after the request-time gate,
set `onAllow: "user-approval"` and, when you need to authorize the responder,
add a `response` policy.

## Step 3: Gate connection operations

```ts
import { tokenBucket } from "@arcjet/guard";
import { guardApproval } from "@arcjet/guard/vercel-eve/v1";
import { defineOpenAPIConnection } from "eve/connections";

import { arcjet } from "../arcjet.js";

const apiLimit = tokenBucket({
  bucket: "api-access",
  refillRate: 30,
  intervalSeconds: 60,
  maxTokens: 30,
});

export default defineOpenAPIConnection({
  description: "Orders API",
  spec: "https://api.example.com/openapi.json",
  approval: guardApproval(arcjet, {
    action: "orders-api.read",
    rules: (ctx) => [apiLimit({ key: ctx.session.id, requested: 1 })],
    onAllow: "user-approval",
    response: {
      action: "orders-api.approved",
      rules: (ctx) => [apiLimit({ key: ctx.response.principal.principalId, requested: 1 })],
    },
  }),
  operations: {
    allow: ["GetOrder"],
  },
});
```

- The request-time callback receives the `ApprovalContext` which carries
  `session.id`, so you can key limits per user/session.
- On request-time DENY the operation is blocked; Eve returns a `denied` status
  the model can read and adapt to. Contrast `guardTool`, which throws.
- `onAllow: "user-approval"` parks the call for a human, who answers
  `approve` or `deny`. A request-time denial is still `{ type: "denied" }`.
- The optional `response` policy authorizes the responder, which Eve passes
  as `ctx.response.principal`. Its capture carries the parked request's
  `ctx.request.interactionId` as `eve.request`. ALLOW returns
  `{ status: "allowed" }`. DENY returns `{ status: "rejected", reason }` and
  leaves the approval pending.
- This gate is the only way to protect connection operations — there is no
  middleware or hook alternative.
- Eve 1.x also accepts one agent-wide `approval` in `agent.ts`, which runs
  beside each entry's own and the stricter result wins. It takes only the
  function form, so pass `guardApproval` without `response` there.

## Step 4: Screen inbound messages

```ts
import { detectPromptInjection } from "@arcjet/guard";
import { guardInbound } from "@arcjet/guard/vercel-eve/v1";
import { defineChannel, POST } from "eve/channels";

import { arcjet } from "../arcjet.js";

export default defineChannel({
  routes: [
    POST("/webhook", async (req, args) => {
      const body = (await req.json()) as Record<string, unknown>;
      const message = body.message as string | undefined;
      const conversationId = body.conversationId as string | undefined;

      if (!message || typeof message !== "string") {
        return new Response(JSON.stringify({ error: "Missing message" }), { status: 400 });
      }

      // Require a stable conversation identity. A generated or per-request id
      // joins to nothing, and `from()` would mint a new continuation every
      // time, so no session is ever resumed.
      if (!conversationId || typeof conversationId !== "string") {
        return new Response(JSON.stringify({ error: "Missing conversationId" }), { status: 400 });
      }

      // Authenticate the caller before trusting a body-supplied conversation
      // id: `from()` resolves it to whichever session currently owns that
      // address, so an unauthenticated route lets anyone post into — and read
      // the decisions of — a conversation whose id they can guess.
      //
      // The same value is the guard's correlation id and the channel-local
      // continuation address, which is what makes the two Sequences joinable.
      const correlationId = conversationId;
      const verdict = await guardInbound(arcjet, message, {
        rules: [detectPromptInjection()(message)],
        action: "message.received",
        correlationId,
      });

      if (!verdict.allowed) {
        // `verdict.outcome` is "DENY" | "UNAVAILABLE" — a policy denial versus
        // an Arcjet outage. The rule category that fired ("PROMPT_INJECTION")
        // is `verdict.decision?.reason`, matching every other Arcjet surface.
        // `verdict.reason` is a deprecated alias for `outcome`; do not return
        // it as if it were the category.
        return new Response(
          JSON.stringify({
            error: verdict.message,
            outcome: verdict.outcome,
            reason: verdict.decision?.reason ?? "UNKNOWN",
          }),
          { status: 403 },
        );
      }

      // Message passed; create a session and run the agent. Eve 1.x returns a
      // delivery receipt naming the session.
      const delivery = await args.from(correlationId).send(message, {
        auth: null,
      });

      return new Response(JSON.stringify({ success: true, sessionId: delivery.sessionId }), {
        headers: { "Content-Type": "application/json" },
      });
    }),
  ],
});
```

- `guardInbound` is the only place in the agent's lifecycle where a turn can be
  declined _before_ it starts. Hooks are observe-only.
- To screen PII in the message, add
  `localDetectSensitiveInfo({ backend: rampart() })(message)` to `rules`.
  `rampart` comes from `@arcjet/sensitive-info-rampart`, which detects PII
  on-device.
- A guarded tool can be invoked directly (no Eve execution context) for
  verification: `tool.execute(input, undefined)` runs the guard and skips
  `execute` on DENY.
- The `correlationId` is passed explicitly and should be a value the app already
  has (request ID, session ID, a derived identifier). Pass it to `args.from()` to
  join the inbound decision with the agent's session in the Arcjet Console.
- On DENY the handler returns an HTTP error; the agent never runs.
- Guard policy unavailability: default is `onGuardError: "deny"` — if the guard
  cannot be evaluated, the message is rejected. This is the safe choice where
  the agent stops answering during an Arcjet outage. For channels where the human
  cost of rejecting a legitimate message exceeds the security cost of an outage,
  use `onGuardError: "allow"` to let it through anyway.

## Step 5: Record agent lifecycle events

```ts
import { arcjetHooks } from "@arcjet/guard/vercel-eve/v1";
import { defineHook } from "eve/hooks";

import { arcjet } from "../arcjet.js";

export default defineHook(arcjetHooks(arcjet));
```

This hook registers for Eve 1.x session facts and emits capture events joined to
the session's correlation ID. The hook is observe-only and cannot block anything.
Pass `{ events: [...] }` to pick families:

- `"session"` → `eve.session-started` (the join record) and `eve.session-failed`.
- `"turn"` → `eve.turn-started`, then `eve.turn-completed`, `eve.turn-failed`, or
  `eve.turn-cancelled`.
- `"tool"` → `eve.action-result` per settled call. Eve 1.x's `call.settled`
  does not name the tool, so the record has `eve.call` but no `eve.tool`; the
  `guardTool` or `guardApproval` record for the same `eve.call` has both.
- `"subagent"` → `eve.subagent-called`, `eve.agent-started` (child session), and
  `eve.task-ended`. `task.ended` names neither the task's kind nor its name, so
  `eve.task-ended` fires for every task; join it to `eve.subagent-called` on
  `eve.task`.

## Eve 0.x

On Eve 0.34–0.83, import every helper from `@arcjet/guard/vercel-eve/v0`
instead. The code above is otherwise the same, with three differences: failed
calls surface as `action.result`, Eve 0.69–0.83 HITL clients answer `cancel`
rather than `deny`, and releases before 0.69 pass the responder as
`ctx.responder`. `/v0`'s `arcjetHooks` listens for the Eve 0.x event keys and
records `eve.subagent-completed` instead of `eve.task-ended`. On Eve 0.84–0.91,
Eve rejects those keys: upgrade to Eve 1.x and `/v1` rather than adding
`arcjetHooks` there.

## Verify the integration

1. `npm run typecheck` passes; `npm run build` (or `eve build`) succeeds.
2. Exercise the agent with a test message or tool call.
3. Confirm in the Arcjet dashboard (`list-requests`, `list-guards`) that the
   tool and connection gate decisions and the lifecycle captures share the
   session id as their correlation id. The inbound decision is on its own
   Sequence, correlated by the conversation id; find the `eve.session-started`
   capture to pivot between the two. Eve namespaces continuation tokens per
   channel, so that record's `eve.continuation-token` reads
   `<channel-name>:<conversation-id>` rather than the bare id.
4. Trip a rate limit deliberately; confirm the model receives the denial and
   does not loop on retries (tools that throw) or attempts the operation (gates
   that deny).

Note: capture events are fire-and-forget and batched, so events can lag the
decisions they accompany by a few seconds. A dropped event is diagnosed, never
thrown.

## Guard availability

Only proceed on an allow decision from a direct `guard()` call. The SDK
returns an error denial when a required check cannot run. A wrapper's explicit
`onGuardError: "allow"` override applies to eligible availability failures.
Service denials and known live-rule denials still block.
