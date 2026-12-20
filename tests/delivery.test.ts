import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HealthMonitor } from '../src/delivery/health.js';
import { withFileLock } from '../src/delivery/lock.js';
import { DeliveryQueue } from '../src/delivery/queue.js';
import { handleHookPayload, runWorker } from '../src/delivery/runner.js';
import { StateStore } from '../src/delivery/state-store.js';
import type { ExportOutcome, TraceExporter } from '../src/domain/interfaces.js';
import type { CanonicalTurn } from '../src/domain/ir.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lf-del-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTranscript(dir: string, convId: string): string {
  const p = path.join(dir, `${convId}.jsonl`);
  fs.writeFileSync(
    p,
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-10T10:00:00Z',
        content: '<USER_REQUEST>\nPing\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T10:00:01Z',
        model: 'gemini-4-flash',
        input_tokens: 10,
        output_tokens: 5,
        content: 'Pong',
      }),
    ].join('\n'),
  );
  return p;
}

describe('delivery engine', () => {
  it('recovers stale lock files with dead PID or expired TTL', async () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, 'test.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: 0 }));

    let ran = false;
    await withFileLock(lockPath, () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('logs a warning when Stop hook is skipped due to missing credentials', () => {
    const dataDir = makeTempDir();
    const out = handleHookPayload(
      { conversationId: 'c-nokey', hookEventName: 'Stop' },
      {
        bundlePath: 'dist/index.mjs',
        pluginDataDir: dataDir,
        env: {},
      },
    );
    expect(out).toEqual({});
    const logPath = path.join(dataDir, 'logs', 'langfuse.log');
    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.readFileSync(logPath, 'utf8')).toContain('missing LANGFUSE_PUBLIC_KEY or LANGFUSE_SECRET_KEY');
  });

  it('SessionStart injects user_markdown warning on authPaused or >=3 failures', () => {
    const dataDir = makeTempDir();
    const health = new HealthMonitor(dataDir);
    health.recordFailure('Unauthorized', 401, true);

    const out = handleHookPayload(
      { conversationId: 'c1', hookEventName: 'SessionStart' },
      {
        bundlePath: 'dist/index.mjs',
        pluginDataDir: dataDir,
        env: { LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' },
      },
    ) as { injectSteps?: Array<{ systemMessage?: { systemMessage: string; metadata: { user_markdown: string } } }> };

    expect(out.injectSteps).toHaveLength(1);
    expect(out.injectSteps?.[0]?.systemMessage?.systemMessage).toBe('');
    expect(out.injectSteps?.[0]?.systemMessage?.metadata.user_markdown).toContain('Authentication failed');
  });

  it('handles 503 retry -> 200 success, 401 authPause, and 400 DLQ + replay', async () => {
    const dataDir = makeTempDir();
    const transcriptDir = makeTempDir();
    const env = { LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' };

    const transcript1 = makeTranscript(transcriptDir, 'conv-503');
    let spawned = 0;
    handleHookPayload(
      { conversationId: 'conv-503', hookEventName: 'Stop', transcriptPath: transcript1 },
      {
        bundlePath: 'dist/index.mjs',
        pluginDataDir: dataDir,
        env,
        spawnWorker: () => {
          spawned++;
        },
      },
    );
    expect(spawned).toBe(1);

    const makeMockExporter = (outcome: ExportOutcome, exported: CanonicalTurn[] = []): TraceExporter => ({
      async exportTurn(turn) {
        if (outcome.ok) exported.push(turn);
        return outcome;
      },
      async shutdown() {},
    });

    // 1. 503 -> stays in queue, state NOT updated
    const res503 = await runWorker({
      pluginDataDir: dataDir,
      pluginVersion: '0.1.0',
      env,
      exporterFactory: () =>
        makeMockExporter({
          ok: false,
          statusCode: 503,
          retryable: true,
          authError: false,
          badPayload: false,
          errorMessage: 'Service Unavailable',
          exportedCount: 0,
        }),
    });
    expect(res503.retried).toBe(1);
    expect(new DeliveryQueue(dataDir).listItems()).toHaveLength(1);
    expect(new StateStore(dataDir).getState('conv-503').lastStepIndex).toBe(-1);

    // 2. Drain with ignoreBackoff + 200 -> clears queue & updates state
    const exported: CanonicalTurn[] = [];
    const res200 = await runWorker({
      pluginDataDir: dataDir,
      pluginVersion: '0.1.0',
      ignoreBackoff: true,
      env,
      exporterFactory: () =>
        makeMockExporter(
          {
            ok: true,
            statusCode: 200,
            retryable: false,
            authError: false,
            badPayload: false,
            exportedCount: 2,
          },
          exported,
        ),
    });
    expect(res200.succeeded).toBe(1);
    expect(exported).toHaveLength(1);
    expect(new DeliveryQueue(dataDir).listItems()).toHaveLength(0);
    expect(new StateStore(dataDir).getState('conv-503').lastStepIndex).toBe(1);

    // 3. 401 -> authPaused, stays in queue (NOT moved to DLQ)
    const transcript2 = makeTranscript(transcriptDir, 'conv-401');
    new DeliveryQueue(dataDir).enqueue({
      conversationId: 'conv-401',
      hookEventName: 'Stop',
      transcriptPath: transcript2,
    });
    const res401 = await runWorker({
      pluginDataDir: dataDir,
      pluginVersion: '0.1.0',
      ignoreBackoff: true,
      env,
      exporterFactory: () =>
        makeMockExporter({
          ok: false,
          statusCode: 401,
          retryable: false,
          authError: true,
          badPayload: false,
          errorMessage: 'Unauthorized',
          exportedCount: 0,
        }),
    });
    expect(res401.authPaused).toBe(true);
    expect(new DeliveryQueue(dataDir).listItems()).toHaveLength(1);
    expect(new DeliveryQueue(dataDir).listDlq()).toHaveLength(0);

    // Clear auth pause via success or manual drain for 400 test
    new HealthMonitor(dataDir).recordSuccess();
    new DeliveryQueue(dataDir).remove('conv-401');

    // 4. 400 -> moved to DLQ, then replayed
    const transcript3 = makeTranscript(transcriptDir, 'conv-400');
    const q = new DeliveryQueue(dataDir);
    q.enqueue({
      conversationId: 'conv-400',
      hookEventName: 'Stop',
      transcriptPath: transcript3,
    });
    const res400 = await runWorker({
      pluginDataDir: dataDir,
      pluginVersion: '0.1.0',
      ignoreBackoff: true,
      env,
      exporterFactory: () =>
        makeMockExporter({
          ok: false,
          statusCode: 400,
          retryable: false,
          authError: false,
          badPayload: true,
          errorMessage: 'Bad Request',
          exportedCount: 0,
        }),
    });
    expect(res400.dlq).toBe(1);
    expect(q.listItems()).toHaveLength(0);
    expect(q.listDlq()).toHaveLength(1);

    const replayed = q.replayDlq();
    expect(replayed).toBe(1);
    expect(q.listItems()).toHaveLength(1);
    expect(q.listDlq()).toHaveLength(0);
  });

  it('checkpoints state per-turn when a later turn fails mid-batch', async () => {
    const dataDir = makeTempDir();
    const transcriptDir = makeTempDir();
    const env = { LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' };

    const multiTurnPath = path.join(transcriptDir, 'conv-multi.jsonl');
    fs.writeFileSync(
      multiTurnPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-10T10:00:00Z',
          content: '<USER_REQUEST>\nTurn 1\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-10T10:00:01Z',
          model: 'gemini-4-flash',
          content: 'Reply 1',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          created_at: '2026-12-10T10:00:02Z',
          content: '<USER_REQUEST>\nTurn 2\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-10T10:00:03Z',
          model: 'gemini-4-flash',
          content: 'Reply 2',
        }),
      ].join('\n'),
    );

    const q = new DeliveryQueue(dataDir);
    q.enqueue({
      conversationId: 'conv-multi',
      hookEventName: 'Stop',
      transcriptPath: multiTurnPath,
    });

    const exportedInputs: string[] = [];
    let callCount = 0;
    const res1 = await runWorker({
      pluginDataDir: dataDir,
      pluginVersion: '0.1.0',
      ignoreBackoff: true,
      env,
      exporterFactory: () => ({
        async exportTurn(turn) {
          callCount++;
          if (callCount === 1) {
            exportedInputs.push(turn.userInput);
            return {
              ok: true,
              statusCode: 200,
              retryable: false,
              authError: false,
              badPayload: false,
              exportedCount: 2,
            };
          }
          return {
            ok: false,
            statusCode: 503,
            retryable: true,
            authError: false,
            badPayload: false,
            errorMessage: 'Timeout on turn 2',
            exportedCount: 0,
          };
        },
        async shutdown() {},
      }),
    });

    expect(res1.retried).toBe(1);
    expect(exportedInputs).toEqual(['Turn 1']);
    // Turn 1 was checkpointed even though Turn 2 failed
    expect(new StateStore(dataDir).getState('conv-multi').lastStepIndex).toBe(1);

    // Retry only exports Turn 2
    const res2 = await runWorker({
      pluginDataDir: dataDir,
      pluginVersion: '0.1.0',
      ignoreBackoff: true,
      env,
      exporterFactory: () => ({
        async exportTurn(turn) {
          exportedInputs.push(turn.userInput);
          return {
            ok: true,
            statusCode: 200,
            retryable: false,
            authError: false,
            badPayload: false,
            exportedCount: 2,
          };
        },
        async shutdown() {},
      }),
    });

    expect(res2.succeeded).toBe(1);
    expect(exportedInputs).toEqual(['Turn 1', 'Turn 2']);
    expect(new StateStore(dataDir).getState('conv-multi').lastStepIndex).toBe(3);
  });
});
