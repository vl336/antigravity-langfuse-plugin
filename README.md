# Antigravity Langfuse Plugin

Native, self-contained OpenTelemetry observability plugin for **Google Antigravity** (`antigravity-langfuse`). It captures agent turns, LLM generations, reasoning summaries, parallel tool calls, MCP server invocations, skill loads, checkpoints, and nested subagents, and exports structured traces to **Langfuse** (Cloud or self-hosted).

## Features

- **Zero-Impact / Fail-Open Hooks:** `Stop` and `SessionStart` hooks return in `< 150 ms` and spawn a detached background worker so the Antigravity agent loop is never blocked by network I/O.
- **Full Langfuse OTel Mapping:**
  - Root `[agent]` span per turn with clean `<USER_REQUEST>` input, final output, `sessionId` (`conversationId`), `userId` (explicit, `git config user.email`, or OS username), `environment` (`antigravity-app` / `antigravity-cli` / `antigravity-ide`), and deterministic seeded `traceId`/`spanId` for idempotent upserts.
  - `[generation]` spans with normalized model names (effort suffixes `-low`/`-medium`/`-high`/`-minimal`/`-max` mapped to `modelParameters.reasoning_effort`), bounded ChatML history, and `{ input, input_cache_read, output }` token usage.
  - Optional `[span]` `"reasoning"` child spans for model thinking.
  - 1-to-1 FIFO-matched `[tool]` spans with accurate `Created At` / `Completed At` durations, `mcp:<server>/<tool>` normalization, elevated `64 KB` limit for `SKILL.md` reads, and recursive subagent trees (`invoke_subagent` → nested `[agent]`).
  - `[span]` `"checkpoint"` for context compaction and `[event]` for system/error messages.
  - W3C `traceparent` support via `LANGFUSE_ANTIGRAVITY_TRACEPARENT`.
- **Offline Spool & Recovery:** Confirmed `2xx`-only watermark advancement, per-conversation coalesced disk queue (`PLUGIN_DATA/queue/`) with capped exponential backoff, auth-pause protection on `401`/`403`, Dead Letter Queue (`PLUGIN_DATA/dlq/`) for `400`/`422`, and `SessionStart` user-only alerts (`user_markdown`) on repeated failures.
- **Built-in Secret Redaction:** Scrubs Langfuse keys, OpenAI/Anthropic keys, GitHub/Google/AWS/Slack tokens, JWTs, PEM private keys, `Bearer`/`Basic` headers, URL credentials, and `*_API_KEY`/`PASSWORD`/`TOKEN`/`SECRET` pairs before export.

## Quickstart

### Option 1: Install via Antigravity CLI

```bash
agy plugin install https://github.com/vl336/antigravity-langfuse-plugin
```

### Option 2: Local / Manual Install

Clone this repository into `~/.gemini/config/plugins/antigravity-langfuse/` (no `npm install` needed — `dist/index.mjs` is pre-bundled; requires Node.js >= 20).

### Configure Credentials

Create `~/.gemini/config/plugin-data/antigravity-langfuse/.env` (or `$PLUGIN_DATA/.env`):

```env
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_BASE_URL=https://cloud.langfuse.com
```

Verify your setup in Antigravity with `/langfuse-doctor` or from the terminal:

```bash
node dist/index.mjs doctor --test-trace
```

## Configuration Hierarchy

Resolved from lowest to highest priority:

1. Built-in defaults (`base_url: "https://cloud.langfuse.com"`, `user_id_strategy: "git_email_or_os"`, `trace_reasoning_span: true`, `trace_subagents: true`)
2. `PLUGIN_DATA/config.json` and `PLUGIN_DATA/.env`
3. `<workspace>/.agents/langfuse.json` (non-routing fields only: `enabled`, `environment`, `tags`, `metadata`, `exclude_workspaces`, `trace_reasoning_span`, `trace_subagents`)
4. `LANGFUSE_*` environment variables
5. `LANGFUSE_ANTIGRAVITY_*` environment variables

## CLI & Skills

- `/langfuse-setup` — Guided configuration of keys, host, and workspace overrides.
- `/langfuse-doctor` — Inspect `health.json`, queue/DLQ counts, send `--test-trace`, `--drain` offline queue, or `--replay` DLQ items.

## Development

```bash
npm install
npm run typecheck
npm test
npm run test:integration
npm run build
```
