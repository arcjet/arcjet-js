---
name: guard
description: "Add Arcjet Guard to non-HTTP JavaScript: agent tool calls, MCP handlers, queue workers, and background jobs. Use when there is no HTTP request object, or when the user asks to guard tools, rate-limit agent actions, or block prompt injection on tool arguments."
license: Apache-2.0
compatibility: JavaScript and TypeScript apps using @arcjet/guard on Node.js >=22.21.0 <23 || >=24.5.0.
metadata:
  author: arcjet
  type: core
  library: "@arcjet/skills"
  library_version: "1.18.0" # x-release-please-version
sources:
  # Reviewed 2026-11-05: docs/guard.md adds the claude-managed-agents/v1 row; this skill has no per-SDK import table.
  # Synced with arcjet/skills#77 for required checks and availability handling.
  # Reviewed 2026-11-19: docs/guard.md scopes vercel-eve/v1 to ≥1.17.0 with a ≤1.16.0 export check; this skill has no per-SDK import table.
  # Reviewed 2026-11-19: docs/choose-protections.md / protect.md add CATEGORY:AI_AGENT; this skill is unaffected.
  # Reviewed 2026-11-23: docs/guard.md adds moderateContent detectedCategories.
  # Reviewed 2026-12-11: docs/guard.md fail-closed core guard() + published detectedCategories.
  - docs/guard.md
---

# Guard non-HTTP JavaScript

Use `@arcjet/guard` when there is no HTTP request. MCP tools, queue workers,
and agent tool calls are Guard. HTTP routes are `@arcjet/skills#protect`.

For a specific vendor SDK, load the matching skill from `@arcjet/guard`
(`@arcjet/guard#integrate-arcjet-guard-agents`, `-eve`, `-mastra`,
`-langgraph`, `-langchain`, `-openai-agents`, `-genkit`, `-google-adk`,
`-strands-agents`, `-tanstack-ai`, `-cloudflare-think`,
`-claude-agent-sdk`, `-claude-managed-agents`).

Coding-agent hooks (Claude Code, Copilot, Codex, Cursor, Muse Code) are not
this package. Publish a coding-agent policy from a Console starter
(**Execute on**: Tool call, Prompt, or Model switch) and install the hooks
from the vendor's page under https://docs.arcjet.com/coding-agents. Don't add
a `matcher`, `label`, or `?surface=`. Claude Code and Copilot HTTP hooks generally fail open on timeout, network errors, or non-2xx responses. Claude Code blocks a model switch if its `PreModelSwitch` hook times out. See the [hook behavior reference](https://docs.arcjet.com/coding-agents/hooks/).

## Client

```ts
import { launchArcjet } from "@arcjet/guard";

// Use an actor (site) key (ajkey_...), not a project key (aj_prj_key_...).
export const arcjet = launchArcjet({ key: process.env.ARCJET_KEY! });
```

One client at module scope. Get the key with `@arcjet/skills#cli` first.
Declare rules at module scope so `.deniedResult(decision)` works.

## One `guard()` per operation

Hardcode the `label`. Do not interpolate in a generic dispatcher.

Hardcode labels as slugs: ASCII letters of either case, digits, `-`, `.`, and
`_` (`tools.get-weather`). Start and end with a letter or digit; max 256 bytes.
Labels match case-sensitively.
Prefer dash/dot in new labels. Check a label you build yourself with
`validateGuardLabel`.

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
      return { error: `rate limited, retry after ${rateLimited.resetAtUnixSeconds}` };
    }
    return { error: decision.reason };
  }
  // ... run the tool
}
```

In 1.17.0+, an incomplete required live check returns `DENY` with reason `ERROR`. Proceed only on `ALLOW`. The example also rejects legacy failed-open allows from older SDKs and custom clients. Read `errorResults()` for failures and log warnings separately. Rate-limit rules need `key` and `bucket`. Nested `metadata`
is Console-only; no secrets or PII. `decision.reason` is a flat string on
DENY and `undefined` on ALLOW.

Use `localDetectSensitiveInfo({ backend: rampart() })` from
`@arcjet/sensitive-info-rampart` for PII (names, addresses, government IDs,
card, email, phone, IP). Always pass the backend on the rule – it doesn't
inherit the client's `sensitiveInfoBackend`, so share one instance. On
Cloudflare Workers or edge runtimes, pass `rampart()` a `classify` function.
`moderateContent()` is Guard-only. Result includes `detectedCategories`
(`SEXUALLY_EXPLICIT`, `MISCONDUCT`, `HATE_SPEECH`, `INSULTS`); decide on
`detected`. The field is available in 1.17.0+.

Rampart denies input longer than `maxInputChars` (default `100_000`)
without scanning it: the rule returns DENY with no detected entities, and a
`LOCAL` policy input is denied the same way. For longer text or PHI, send a
`SERVER` input to the server-side detector (~100 KB per value; at most two
values over 2 KB per call). Allow enough time for the scan. If the action relies on this policy, require `decision.policyEvaluation?.status === "APPLIED"` as well as `ALLOW`.

`capture()` is visibility, never a deny. `flush()` on shutdown.

## Versioned wrappers

Import `@arcjet/guard/<vendor>/v<major>` — unversioned paths do not resolve.
Wrappers block unavailable checks by default. Use `onGuardError: "allow"` per operation to proceed after eligible availability failures. Service denials and completed live-rule denials still block.

HITL (`needsApproval`, `interrupt()`,
`requireConfirmation`, `canUseTool`) is not a policy gate; Guard still runs
after a human yes.

Every wrapper policy accepts optional `actor` and `inputs` (static or a
resolver over that adapter's native call — parsed input plus trusted
runtime/context) so a remote policy that declares those names can evaluate. Build
each input with `policyInput`.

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

Google ADK is `guardPlugin` (no `guardTool`). TanStack AI is
`guardMiddleware` (do not wrap `execute`): `/tanstack-ai/v1` for
TanStack AI 1.x, `/tanstack-ai/v0` for 0.x. LangChain `createAgent` is
`/langchain/v1`, not LangGraph.

Load `@arcjet/skills#choose-protections` to pick rules. Exact signatures live
in the installed `@arcjet/guard` types.
