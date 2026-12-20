import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DeliveryQueue } from '../../src/delivery/queue.js';
import { runPluginCli } from './hook-harness.js';
import { OtlpProxyServer } from './otlp-proxy.js';

const LANGFUSE_URL = process.env.LANGFUSE_E2E_BASE_URL;
const PUBLIC_KEY = process.env.LANGFUSE_E2E_PUBLIC_KEY ?? 'pk-lf-e2e-test';
const SECRET_KEY = process.env.LANGFUSE_E2E_SECRET_KEY ?? 'sk-lf-e2e-test';

describe.skipIf(!LANGFUSE_URL)('Full System Langfuse E2E', () => {
  it('exports trace through otlp-proxy to local Langfuse and verifies via Public API', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lf-full-e2e-'));
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lf-full-brain-'));
    const convId = `e2e-langfuse-${Date.now()}`;
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const transcriptFull = path.join(logsDir, 'transcript_full.jsonl');
    fs.writeFileSync(
      transcriptFull,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date().toISOString(),
          content: '<USER_REQUEST>\nE2E system check\n</USER_REQUEST>\n<SKILL>e2e-ping</SKILL>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: new Date().toISOString(),
          model: 'gemini-4-flash-low',
          input_tokens: 100,
          output_tokens: 15,
          content: 'pong',
        }),
      ].join('\n'),
    );

    const proxy = new OtlpProxyServer(LANGFUSE_URL);
    const proxyUrl = await proxy.start();

    try {
      const env = {
        PLUGIN_DATA: dataDir,
        LANGFUSE_ANTIGRAVITY_PUBLIC_KEY: PUBLIC_KEY,
        LANGFUSE_ANTIGRAVITY_SECRET_KEY: SECRET_KEY,
        LANGFUSE_ANTIGRAVITY_BASE_URL: proxyUrl,
      };

      const queue = new DeliveryQueue(dataDir);
      queue.enqueue({
        conversationId: convId,
        hookEventName: 'Stop',
        transcriptPath: transcriptFull,
        cwd: path.resolve(import.meta.dirname, 'fixture-workspace'),
      });

      const res = await runPluginCli(['drain'], env);
      expect(res.status).toBe(0);

      const auth = Buffer.from(`${PUBLIC_KEY}:${SECRET_KEY}`).toString('base64');
      const apiRes = await fetch(
        `${LANGFUSE_URL}/api/public/traces?sessionId=${encodeURIComponent(convId)}`,
        { headers: { Authorization: `Basic ${auth}` } },
      );
      expect(apiRes.status).toBe(200);
      const body = (await apiRes.json()) as { data?: Array<{ id: string; sessionId: string; tags?: string[] }> };
      expect(body.data?.length).toBeGreaterThanOrEqual(1);
      expect(body.data?.[0]?.sessionId).toBe(convId);
      expect(body.data?.[0]?.tags).toContain('skill:e2e-ping');
    } finally {
      await proxy.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });
});
