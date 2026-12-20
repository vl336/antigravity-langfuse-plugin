import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DeliveryQueue } from '../../src/delivery/queue.js';
import { StateStore } from '../../src/delivery/state-store.js';
import { invokeAntigravityHook, runPluginCli } from './hook-harness.js';
import { OtlpProxyServer } from './otlp-proxy.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lf-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('dist/index.mjs integration E2E', () => {
  it('runs hooks.json command, handles 503 offline spool, and drains cleanly on 200', async () => {
    const dataDir = makeTempDir();
    const brainDir = makeTempDir();
    const convId = 'e2e-conv-1';
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const transcriptFull = path.join(logsDir, 'transcript_full.jsonl');
    const transcriptCompact = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptCompact, '');
    fs.writeFileSync(
      transcriptFull,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-10T12:00:00Z',
          content: '<USER_REQUEST>\nPing with sk-lf-secret1234567890\n</USER_REQUEST>\n<SKILL>e2e-ping</SKILL>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-10T12:00:01Z',
          model: 'gemini-4-flash-medium',
          input_tokens: 150,
          cache_read_tokens: 50,
          output_tokens: 25,
          thinking: 'Loading skill.',
          tool_calls: [
            {
              id: 'tc1',
              name: 'read_file',
              args: {
                Path: path.resolve(
                  import.meta.dirname,
                  'fixture-workspace',
                  'skills',
                  'e2e-ping',
                  'SKILL.md',
                ),
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          created_at: '2026-12-10T12:00:02Z',
          content: 'Created At: 2026-12-10T12:00:02Z\nCompleted At: 2026-12-10T12:00:03Z\n# E2E Ping Skill',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-10T12:00:04Z',
          model: 'gemini-4-flash-medium',
          input_tokens: 200,
          output_tokens: 10,
          content: 'pong',
        }),
      ].join('\n'),
    );

    const proxy = new OtlpProxyServer();
    proxy.mode = '503';
    const baseUrl = await proxy.start();

    try {
      const env = {
        PLUGIN_DATA: dataDir,
        LANGFUSE_ANTIGRAVITY_PUBLIC_KEY: 'pk-lf-e2e',
        LANGFUSE_ANTIGRAVITY_SECRET_KEY: 'sk-lf-e2e',
        LANGFUSE_ANTIGRAVITY_BASE_URL: baseUrl,
      };

      // 1. SessionStart -> healthy {}
      const startRes = await invokeAntigravityHook(
        'SessionStart',
        {
          conversationId: convId,
          cwd: path.resolve(import.meta.dirname, 'fixture-workspace'),
        },
        env,
      );
      expect(startRes.status).toBe(0);
      expect(startRes.parsedStdout).toEqual({});

      // 2. Enqueue via Stop-like drain directly (avoid race with detached worker in test)
      const queue = new DeliveryQueue(dataDir);
      queue.enqueue({
        conversationId: convId,
        hookEventName: 'Stop',
        transcriptPath: transcriptCompact,
        cwd: path.resolve(import.meta.dirname, 'fixture-workspace'),
      });

      // 3. Drain while proxy returns 503 -> stays in queue, watermark stays -1
      const drain503 = await runPluginCli(['drain'], env);
      expect(drain503.status).toBe(0);
      expect(queue.listItems()).toHaveLength(1);
      expect(new StateStore(dataDir).getState(convId).lastStepIndex).toBe(-1);

      // 4. Switch proxy to 200 -> drain succeeds, queue empty, watermark=3
      proxy.mode = 'ok';
      const drain200 = await runPluginCli(['drain'], env);
      expect(drain200.status).toBe(0);
      expect(queue.listItems()).toHaveLength(0);
      expect(new StateStore(dataDir).getState(convId).lastStepIndex).toBe(3);
      expect(proxy.requests.length).toBeGreaterThanOrEqual(2);

      // Verify secret was redacted from OTLP payload
      const lastReq = proxy.requests[proxy.requests.length - 1]!;
      expect(lastReq.url).toBe('/api/public/otel/v1/traces');
      expect(lastReq.bodyText).not.toContain('sk-lf-secret1234567890');
    } finally {
      await proxy.stop();
    }
  }, 25_000);
});
