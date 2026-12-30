# Arcjet MCP Server

The MCP server connects AI coding tools to the Arcjet API over HTTP with OAuth authentication. Use it when the CLI isn't available or the client has built-in MCP support.

**Endpoint:** `https://api.arcjet.com/mcp`

## Setup

### VS Code

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "arcjet": {
      "type": "http",
      "url": "https://api.arcjet.com/mcp"
    }
  }
}
```

Or via Command Palette: `MCP: Add Server` → HTTP → `https://api.arcjet.com/mcp` → name `Arcjet`.

### Claude Code

```bash
claude mcp add arcjet --transport http https://api.arcjet.com/mcp
```

### Cursor

Add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "arcjet": {
      "type": "streamable-http",
      "url": "https://api.arcjet.com/mcp"
    }
  }
}
```

### Windsurf

Add to `mcp_config.json`:

```json
{
  "mcpServers": {
    "arcjet": {
      "serverUrl": "https://api.arcjet.com/mcp"
    }
  }
}
```

### Codex CLI

```bash
codex mcp add arcjet --url https://api.arcjet.com/mcp
```

### Claude Desktop

Settings → Connectors → Add custom connector → Name: `Arcjet`, URL: `https://api.arcjet.com/mcp`

### ChatGPT

Settings → Connectors → Add connection → URL: `https://api.arcjet.com/mcp` → OAuth

## Authentication

OAuth for a human sign-in: the first connection redirects to the Arcjet sign-in.

**Agent registration** (the agent registers its own identity): follow https://arcjet.com/auth.md exactly. Do not invent registration, claim, or token-exchange flows, and do not print secrets.

## Available tools

Use `tools/list` to discover what the current session can call. Tool access depends on the account, credentials, and permissions. The [MCP server reference](https://docs.arcjet.com/mcp-server) describes the full catalog.

| Area | Tools |
| --- | --- |
| Teams, projects, sites | `list-teams`, `list-projects`, `get-project`, `create-project`, `get-project-key`, `get-project-quota`, `list-sites`, `create-site`, `get-site-key`, `get-site-quota` |
| Credentials | `list-project-credentials`, `list-site-credentials`, `rotate-project-credential` (requires a permitted first-party session) |
| Requests | `list-requests` (`ALLOW`/`DENY`/`ERROR`), `get-request-details`, `explain-decision` |
| Guard decisions | `list-guards` (filter by `correlationId` for one session), `get-guard` (per-rule results, matched policy, detector results) |
| Analysis | `analyze-traffic`, `get-anomalies`, `investigate-ip`, `get-security-briefing` |
| Remote rules | `list-rules`, `create-rule`, `update-rule`, `delete-rule`, `get-dry-run-impact`, `promote-rule` |
| Guard policies | `list-guard-policies`, `get-guard-policy`, `validate-guard-policy`, `evaluate-guard-policy`, `put-guard-policy`, `suggest-guard-policies`, `retry-guard-policy`, `delete-guard-policy` |
| Coding-agent sessions and project activity | `get-session-taint`, `clear-session-taint`, project activity and review reports |
| Discovery | `get-discovery-summary`, `list-discovery-device-statuses`, `list-discovery-app-usage`, `list-discovery-provider-usage` |
| Feedback | `submit-error-report`, `submit-feedback` |

Use MCP for Guard policy authoring, session analysis, and error reports. Use the CLI to poll live decisions with `watch`.

Use `get-site-key` for the key that `protect()`, `guard()`, and coding agent hooks need. Use `get-project-key` only for telemetry that belongs to no single site, such as OpenTelemetry export. `get-site-quota` and `get-project-quota` report the usage of each key separately.

## Common workflows

**Bootstrap a project:** `list-teams` → `list-projects` → `list-sites` → `get-site-key` → write the actor key (`ajkey_`) to `.env` as `ARCJET_KEY`.

**Investigate suspicious traffic:** `analyze-traffic` → `list-requests` (DENY) → `investigate-ip` → `create-rule` (DRY_RUN) → `get-dry-run-impact` → `promote-rule`

**Add protection without redeploying:** `create-rule` (bot/filter in DRY_RUN) → `get-dry-run-impact` → `promote-rule`

## Author a Guard policy

The Console policy editor is the main authoring surface. MCP is the agent path to the same service.

1. `get-guard-policy` – for an existing policy, read its contract (label, each input's kind and exposure). Write the `guard()` call from it, or copy **Generate the SDK call** from the Console, so input names don't drift.
2. Read the `author-guard-policy` MCP resource (`skill://author-guard-policy/SKILL.md`) for the rule and test format, then draft or update the policy.
3. `validate-guard-policy` – compiles and runs stored tests. Use it to read why a save was rejected.
4. `put-guard-policy` – publishes.

Rules:

- **Saving is publishing.** There is no draft and no rollback; to revert, edit and save again. A label is unique per site.
- Start new rules in `DRY_RUN`. A live expression rule needs at least one stored test (`AJV2015`). Tests use `inputJson` and `expectRuleIds` (empty list = expect allow).
- Application policies select by `label` / wrapper `action`. Coding-agent policies attach by **Execute on** (Tool call, Prompt, Model switch), stored as `codingAgentMoments` (for example `["tool-call"]`); publishing turns them on.
- Coding-agent policies: start from a Console starter (`coding-agent.*`). Don't declare inputs by hand and don't copy the session-analysis Rego into a fresh policy – the starter's detector declarations are what turn on its screens. A coding-agent policy can't use a detector that runs in the SDK.
- A detector that lists PHI types must stay server-side.
- Use `get-session-taint` to inspect a flagged session. Clearing it requires a permitted first-party user in the Console or through `clear-session-taint`. An error report does not clear taint.

## Security notes

- Verify the endpoint is `https://api.arcjet.com/mcp`
- Enable confirmation prompts in your AI client for write operations
- Only connect from trusted AI clients
