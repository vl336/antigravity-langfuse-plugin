---
name: langfuse-setup
description: Configure Langfuse observability for Google Antigravity (API keys, host URL, environment, user_id strategy, and workspace overrides).
---

# Langfuse Setup

Use this skill when the user runs `/langfuse-setup` or asks to set up Langfuse tracing for Antigravity.

## Where Configuration Lives

- **Global persistent data (`PLUGIN_DATA`)**:
  - Installed plugin: `$PLUGIN_DATA`
  - Local fallback: `~/.gemini/config/plugin-data/antigravity-langfuse/`
  - Store secrets in `PLUGIN_DATA/.env`:
    ```env
    LANGFUSE_PUBLIC_KEY=pk-lf-...
    LANGFUSE_SECRET_KEY=sk-lf-...
    LANGFUSE_BASE_URL=https://cloud.langfuse.com
    ```
  - Store non-secret defaults in `PLUGIN_DATA/config.json`:
    ```json
    {
      "enabled": true,
      "user_id_strategy": "git_email_or_os",
      "trace_reasoning_span": true,
      "trace_subagents": true,
      "tags": [],
      "metadata": {}
    }
    ```
- **Optional workspace override (`<workspace>/.agents/langfuse.json`)**:
  - Supports only safe non-routing fields: `enabled`, `environment`, `tags`, `metadata`, `exclude_workspaces`, `trace_reasoning_span`, `trace_subagents`.
  - Routing/credential keys (`public_key`, `secret_key`, `base_url`) are ignored in workspace configs for security.

## Setup Steps

1. Ask the user for their Langfuse host (`https://cloud.langfuse.com`, `https://us.cloud.langfuse.com`, or self-hosted URL) and their `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` (or tell them where to place them in `PLUGIN_DATA/.env` if they prefer not to paste secrets in chat).
2. Write `PLUGIN_DATA/.env` and/or `PLUGIN_DATA/config.json`.
3. Verify connectivity by running:
   ```bash
   node dist/index.mjs doctor --test-trace
   ```
