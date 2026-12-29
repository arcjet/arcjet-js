# Guard non-HTTP JavaScript with Arcjet

Source documentation for the `guard` Agent Skill. JavaScript and TypeScript
only. For HTTP routes, see `docs/protect.md`.

## When to use Guard

Use `@arcjet/guard` when there is no HTTP request object: agent tool calls,
MCP server handlers, queue workers, and background jobs.

Apply Guard at each tool invocation regardless of the MCP transport. Use HTTP protection on the Streamable HTTP route when it needs network-level protection.

Coding-agent hooks (Claude Code, Copilot, Codex, Cursor, Muse Code) are not
`@arcjet/guard`. Publish a coding-agent policy from a Console starter
(**Execute on**: Tool call, Prompt, or Model switch) and install the hooks
from the vendor's page under https://docs.arcjet.com/coding-agents. Don't add
a `matcher`, `label`, or `?surface=`. Claude Code and Copilot HTTP hooks generally fail open on timeout, network errors, or non-2xx responses. Claude Code blocks a model switch if its `PreModelSwitch` hook times out. See the [hook behavior reference](https://docs.arcjet.com/coding-agents/hooks/).

## Client

```ts
import { launchArcjet } from "@arcjet/guard";

// Use an actor (site) key (ajkey_...), not a project key (aj_prj_key_...).
export const arcjet = launchArcjet({ key: process.env.ARCJET_KEY! });
```

Create the client once at module scope. Prefer passing the client explicitly.
`registerArcjet` enables free `guard()` / `capture()` / `flush()` when you
cannot thread a client. In 1.17.0+, free `guard()` returns `DENY` with reason `ERROR` if no client is registered.

Declare rules at module scope so `.deniedResult(decision)` and
`.errorResult(decision)` have a stable reference.

## One `guard()` per operation

Call `guard()` where you already know the operation. Hardcode the `label`.
Do not interpolate names in a generic dispatcher.

Hardcode labels as slugs: ASCII letters of either case, digits, `-`, `.`, and
`_` (`tools.get-weather`). Start and end with a letter or digit; max 256 bytes.
Labels match case-sensitively.
Prefer dash/dot in new labels. Do not interpolate user input. Check a label
you build yourself with `validateGuardLabel`. A valid label without a published policy can return `ALLOW` with policy status `NOT_CONFIGURED`.

```ts
async function getWeather(userId: string) {
  const decision = await arcjet.guard({
    label: "tools.get-weather",
    rules: [/* ... */],
    metadata: { user: { id: userId } },
  });

  if (decision.conclusion !== "ALLOW" || decision.hasFailedOpen()) {
    if (decision.reason === "ERROR" || decision.hasFailedOpen()) {
      console.warn("Guard check unavailable", decision.errorResults().map((result) => result.code));
      return { error: "unavailable" };
    }
    const rateLimited = toolCallLimit.deniedResult(decision);
    if (rateLimited) {
      throw new Error(`rate limited – retry after unix ${rateLimited.resetAtUnixSeconds}`);
    }
    if (decision.reason === "PROMPT_INJECTION") {
      throw new Error("input flagged as prompt injection");
    }
    return { error: decision.reason };
  }
  // ... run the tool
}
```

`decision.reason` is a flat string on DENY (`"RATE_LIMIT"`,
`"PROMPT_INJECTION"`, `"SENSITIVE_INFO"`, `"MODERATE_CONTENT"`, …) and
`undefined` on ALLOW. Branch on which rule denied, not only on `DENY`.

`metadata` is nested JSON for the Console. It does not affect the decision.
Do not put secrets or PII in it.

Every rate-limit rule needs a `key` and a `bucket`. Use a user or session id
when you have one; otherwise a stable identifier you control (`"default"`,
deployment name). Do not pass an empty string.

A denial by one rule can still spend the others' budget in the same `guard()`
call. Split rules across two calls if a PII false positive must not drain a
rate-limit bucket.

In 1.17.0+, `guard()` returns `DENY` with reason `ERROR` if a required live check cannot complete. Guard can still evaluate independent checks. Completed live-rule denials remain binding. Use `decision.errorResults()` to diagnose failures, and handle rejection from a caller-supplied abort signal at the call site. Reject a legacy failed-open allow with `hasFailedOpen()` when supporting older SDKs or custom clients. Prefer `errorResults()` and `hasFailedOpen()` over the deprecated `hasError()`. Warnings never change the conclusion; log them separately.

Pass `correlationId` to join a guard decision with a request or agent
trace. It is a dedicated field, not metadata.

Use `localDetectSensitiveInfo({ backend: rampart() })` from
`@arcjet/sensitive-info-rampart` for PII: it detects names, addresses,
government / financial identifiers, card, email, phone, and IP on-device.
Always pass the backend; a Rampart entity listed without it never matches. Unknown or lookalike entity names throw; `user@localhost` is not email.
The rule doesn't inherit `launchArcjet({ sensitiveInfoBackend })`, so share
one Rampart instance between the client and the rule. Rampart's bundled loader
needs a filesystem; on Cloudflare Workers or other edge runtimes, pass
`rampart()` a `classify` function that runs the model on your runtime.
`moderateContent()` is Guard-only. The result includes `detected`,
`detectedCategories` (`SEXUALLY_EXPLICIT`, `MISCONDUCT`, `HATE_SPEECH`,
`INSULTS`, plus any future string), and optional `billing` (`text_units`).
Scores and thresholds are never returned. Decide on `detected`; the list can
be empty even when `detected` is true. The field is available in `@arcjet/guard` 1.17.0+.

Rampart denies input longer than `maxInputChars` (default `100_000`)
without scanning it: the rule returns DENY with no detected entities, and a
`LOCAL` policy input is denied the same way. For longer text or PHI, send a
`SERVER` input to the server-side detector (~100 KB per value; at most two
values over 2 KB per call). Allow enough time for the scan. If the action relies on this policy, require `decision.policyEvaluation?.status === "APPLIED"` as well as `ALLOW`.

## Framework wrappers

Prefer the versioned Guard namespaces over hand-wrapping every tool:

| SDK | Import |
| --- | ------ |
| Vercel AI SDK v7 | `@arcjet/guard/vercel-ai/v7` |
| Vercel Eve 1.x | `@arcjet/guard/vercel-eve/v1` (available from `@arcjet/guard` 1.17.0; check `exports` if pinned to ≤1.16.0) |
| Vercel Eve 0.x | `@arcjet/guard/vercel-eve/v0` |
| Mastra | `@arcjet/guard/mastra/v1` |
| Claude Agent SDK | `@arcjet/guard/claude-agent-sdk/v0` |
| Claude Managed Agents (`@anthropic-ai/sdk` 1.x) | `@arcjet/guard/claude-managed-agents/v1` |
| Claude Managed Agents (`@anthropic-ai/sdk` 0.x) | `@arcjet/guard/claude-managed-agents/v0` |
| LangGraph JS | `@arcjet/guard/langgraph/v1` |
| LangChain JS `createAgent` | `@arcjet/guard/langchain/v1` |
| OpenAI Agents | `@arcjet/guard/openai-agents/v0` |
| Genkit JS | `@arcjet/guard/genkit/v1` |
| Google ADK JS | `@arcjet/guard/google-adk/v2` |
| Strands Agents JS | `@arcjet/guard/strands-agents/v1` |
| TanStack AI 1.x | `@arcjet/guard/tanstack-ai/v1` |
| TanStack AI 0.x | `@arcjet/guard/tanstack-ai/v0` |
| Cloudflare Think | `@arcjet/guard/cloudflare-think/v0` |

Unversioned aliases do not resolve. Load the matching
`@arcjet/guard#integrate-arcjet-guard-*` skill for the integration you are
implementing. Those skills ship in the `@arcjet/guard` package.

Wrappers block unavailable checks by default. Use `onGuardError: "allow"` per operation to proceed after eligible availability failures. Service denials and completed live-rule denials still block.

JS LangChain `createAgent` is `@arcjet/guard/langchain/v1`, not LangGraph.
JS Google ADK is `guardPlugin` on the Runner — there is no `guardTool`.
TanStack AI is `guardMiddleware` — do not use `guardTool` (an `execute`
throw is swallowed). Cloudflare Think is `guardHooks` on
`beforeToolCall` — default DENY is substitute. JS Strands Agents is
official `@strands-agents/sdk`, not Python `strands`.

Every JS wrapper policy accepts optional `actor` and `inputs` (static values
or a resolver over that adapter's native call — parsed input plus trusted
runtime/context, like Vercel AI's `(input, ctx)`). Build each
input with `policyInput` so a remote policy that declares those names can
evaluate.

`rules`, `metadata`, `action`, and `sessionId` callbacks must be
synchronous; `actor` and `inputs` may be async. A callback that throws,
returns an unusable value, or (for the synchronous ones) returns a Promise is
treated as failed: Guard still runs without that value, a
remote DENY stands, then `onGuardError` (`"deny"` by default) decides.

A required policy input that is missing or has the wrong kind is `AJP1003`
(actor `AJP1002`) and leaves policy evaluation `INCOMPLETE`. A required live check that cannot run produces an error denial. An input the policy does not declare is dropped with
warning `AJ1060`. Copy **Generate the SDK call** from the Console policy so
names match.

Limits per call: 50 rules (`AJ1003`), 64 inputs, ~100 KB per server string,
256 items per list. Prompt injection and moderation deny text over 128 KiB
and evaluate only about the first 60 KB (`AJ1132`, `AJ1142`), so split long
text. Empty text in a policy input is allowed unscreened (`AJ1062`); empty text
to an SDK rule is an error (`AJ1130`, `AJ1140`), so a live rule denies. Validate that there is text to scan if the action requires it. Before using the text, require `ALLOW` and reject legacy failed-open allows. Log `decision.warnings` in the application.

Every adapter uses one `ArcjetDenialResult` payload
(`{ arcjetDenied: true, reason, message, retryable }`). Delivery is
per-framework: return the object (AI SDK, Mastra, OpenAI Agents, Genkit
`toolResponse.output`, LangGraph, LangChain `guardTool`, Google ADK plugin
dict, Strands `guardTool`); wrap it (Claude Agent SDK `isError: true`,
LangChain `guardMiddleware` `ToolMessage`, Strands `guardHooks` cancel
string, TanStack `onGuardToolCall` (v1) or `onBeforeToolCall` (v0) skip, Cloudflare Think
`beforeToolCall` substitute); or throw `ArcjetDeniedError`
(Eve, unless `onDeny: "result"`). A throw from a return-style adapter
drops the fields.

Human-in-the-loop APIs (`needsApproval`, `interrupt()`, `requireApproval`,
`requireConfirmation`, `canUseTool`) are not policy gates. After a human
yes, Guard still runs.

## Capture and flush

`capture()` records that something happened. It never denies. Call `flush()`
on shutdown. On serverless, pass a platform `waitUntil`.

## Verify

Invoke the protected function directly. Do not `curl` an HTTP route to test
Guard. Confirm with `npx @arcjet/cli@latest guards list --site-id <id>`.
