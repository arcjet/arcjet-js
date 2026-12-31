---
name: choose-protections
description: Choose which Arcjet rules address a security problem. Use when deciding between detectBot, shield, rate limits, detectPromptInjection, sensitiveInfo, validateEmail, filter, or Guard-only content moderation.
license: Apache-2.0
compatibility: JavaScript and TypeScript Arcjet SDK.
metadata:
  author: arcjet
  type: core
  library: "@arcjet/skills"
  library_version: "1.18.0" # x-release-please-version
sources:
  # Reviewed 2026-11-19: docs/choose-protections.md adds CATEGORY:AI_AGENT + isAiAgent.
  # Reviewed 2026-11-23: docs/choose-protections.md adds moderateContent detectedCategories.
  # Reviewed 2026-12-11: docs/choose-protections.md published detectedCategories + fail-closed gate.
  # Reviewed 2026-12-30: docs/choose-protections.md says hooks take an actor key; this skill names no key for hooks.
  - docs/choose-protections.md
---

# Choose Arcjet protections

Load this skill when you need to pick rules. Then load `@arcjet/skills#protect`
or `@arcjet/skills#guard` to implement them.

| Problem | Rule | Where |
| --- | --- | --- |
| Bots, scrapers, signed agents, AI agents | `detectBot` (`allow` **or** `deny`, not both; `CATEGORY:AI_AGENT`; `SIGNED_BOT:<directory URL>`; `isAiAgent`) | Request only |
| SQLi / XSS / common probes | `shield` (`mode: "LIVE"`) | Request only |
| Cost / abuse quotas | `tokenBucket`, `fixedWindow`, `slidingWindow` | Request and Guard |
| Jailbreaks, instruction overrides | `detectPromptInjection` (binary; no `threshold`) | Request and Guard |
| PII in text (names, addresses, gov IDs, card, email, phone, IP) | `sensitiveInfo` / `localDetectSensitiveInfo` + `backend: rampart()` | Request and Guard (server runtime) |
| PHI (medical record, health plan, VIN, plate, device IDs) | Server-side sensitive-info detector in a remote Guard policy | Guard policy only |
| Unsafe / abusive text | `moderateContent` | Guard only |
| Signup spam, disposable email | `validateEmail` + `protectSignup` | Request only |
| VPN / Tor / country / IP lists | `filter` | Request only |
| Dangerous tool calls | Guard per-tool `label` + rate limits | Guard only |

Token bucket: variable-cost AI (`requested` per call). Fixed window: hard cap.
Sliding window: no boundary burst. Request rate limits default to IP; set
`characteristics: ["userId"]` for a user key. Guard rate limits always need
`key` and `bucket`.

Sensitive-info rules use `@arcjet/sensitive-info-rampart`. Always pass
`backend: rampart()` on the rule; Rampart entities never match without it.
Rampart needs Node.js, Bun, or Deno – not Cloudflare Workers or edge
runtimes.

`capture()` records that an action happened. It is not a protection rule.

Remote bot and filter rules can be managed with the CLI or MCP without a
redeploy — load `@arcjet/skills#cli` or `@arcjet/skills#mcp`.

Do not:

- Fail open on AI or PII routes. Deny (503) when a prompt-injection or
  sensitive-info HTTP decision errored. For Guard moderation, require `ALLOW`; also reject legacy failed-open results when supporting older SDKs.
- Send more than 128 KiB to prompt injection or moderation (denied in LIVE).
  Moderation evaluates only the first 60 KB.
- Expect on-device sensitive-info rules to find PHI types.
- Treat a verified signed agent as authorized. Keep rate limits on, and
  check `isDenied()` before `isVerifiedBot`.
- Deny `CATEGORY:AI` when you meant to keep on-demand AI agents — use
  `CATEGORY:AI_AGENT` on an allow list instead (1.16.0+).
- Write SDK code for coding agents (Claude Code, Copilot, Codex, Cursor, Muse
  Code) or shadow AI discovery. Coding agents use a Console policy plus the
  hooks from https://docs.arcjet.com/coding-agents (no `matcher`, `label`, or
  `?surface=`). Discovery is an MDM endpoint agent.
