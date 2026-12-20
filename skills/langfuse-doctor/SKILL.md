---
name: langfuse-doctor
description: Diagnose Antigravity Langfuse plugin health, verify credentials, send a test trace, drain the offline queue, or replay DLQ items.
---

# Langfuse Doctor

Use this skill when the user runs `/langfuse-doctor` or asks to check Langfuse plugin status, troubleshoot missing traces, drain queued turns, or replay DLQ entries.

## Commands

Run the plugin CLI from the plugin root (or using `node "$env:PLUGIN_ROOT/dist/index.mjs"` on Windows / `node "$PLUGIN_ROOT/dist/index.mjs"` on POSIX):

1. **Inspect health, config, and queue status:**
   ```bash
   node dist/index.mjs doctor
   ```
   (Add `--json` for machine-readable output.)

2. **Send a live test trace to verify credentials and connectivity:**
   ```bash
   node dist/index.mjs doctor --test-trace
   ```

3. **Drain all queued turns immediately (ignoring exponential backoff):**
   ```bash
   node dist/index.mjs doctor --drain
   ```

4. **Replay permanently failed items from DLQ back into the queue and drain:**
   ```bash
   node dist/index.mjs doctor --replay
   ```

## Guidance

- Never print raw `secret_key` or `LANGFUSE_SECRET_KEY` values in chat.
- If `authPaused: true` (HTTP 401/403), ask the user to update their `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` in `PLUGIN_DATA/.env` (or `PLUGIN_DATA/config.json`) and then run `node dist/index.mjs doctor --drain`.
- If `logs/langfuse.log` exists inside `PLUGIN_DATA`, inspect the last 30 lines to explain any recent export errors.
