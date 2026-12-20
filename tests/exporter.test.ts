import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import type { CanonicalTurn } from '../src/domain/ir.js';
import { createOtelRuntime } from '../src/export/instrumentation.js';
import { LangfuseTraceExporter } from '../src/export/langfuse-exporter.js';
import {
  deriveSpanId,
  deriveTraceId,
  parseTraceparent,
} from '../src/export/parent-context.js';

function makeSampleTurn(): CanonicalTurn {
  return {
    conversationId: 'conv-exp-1',
    turnStartStep: 0,
    lastStepIndex: 4,
    traceName: 'Run tests',
    userInput: 'Run tests',
    mentionedSkills: ['e2e-ping'],
    slashCommands: [],
    surface: 'antigravity-app',
    userId: 'dev@example.com',
    startMs: 1_700_000_000_000,
    endMs: 1_700_000_005_000,
    generations: [
      {
        stepIndex: 1,
        model: 'gemini-4-hydrogen',
        rawModel: 'gemini-4-hydrogen-medium',
        reasoningEffort: 'medium',
        usage: { input: 100, input_cache_read: 50, output: 20 },
        startMs: 1_700_000_000_100,
        endMs: 1_700_000_001_000,
        input: [{ role: 'user', content: 'Run tests' }],
        thinking: 'Checking test runner.',
        content: 'Running...',
      },
    ],
    toolCalls: [
      {
        stepIndex: 2,
        name: 'run_command',
        displayName: 'run_command',
        kind: 'standard',
        args: { CommandLine: 'npm test' },
        output: 'All passed',
        originalChars: 10,
        truncated: false,
        exitCode: 0,
        startMs: 1_700_000_001_000,
        endMs: 1_700_000_003_000,
      },
    ],
    checkpoints: [
      {
        stepIndex: 3,
        content: 'Compacted context.',
        chars: 18,
        startMs: 1_700_000_003_000,
        endMs: 1_700_000_003_500,
      },
    ],
    events: [
      {
        stepIndex: 4,
        kind: 'system_message',
        content: 'Task done',
        timestampMs: 1_700_000_004_000,
      },
    ],
    finalOutput: 'Done',
    tags: ['antigravity', 'skill:e2e-ping'],
    metadata: { 'ag.conversation_id': 'conv-exp-1' },
  };
}

describe('exporter & parent-context', () => {
  it('parses W3C traceparent and derives deterministic IDs', () => {
    const ctx = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    expect(ctx).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: 1,
      isRemote: true,
    });
    expect(parseTraceparent('invalid')).toBeUndefined();
    expect(deriveTraceId('seed-1')).toBe(deriveTraceId('seed-1'));
    expect(deriveSpanId('seed-1')).toHaveLength(16);
  });

  it('exports full hierarchy with deterministic traceId and Langfuse attributes', async () => {
    const memory = new InMemorySpanExporter();
    const runtime = createOtelRuntime({
      publicKey: 'pk-test',
      secretKey: 'sk-test',
      baseUrl: 'https://cloud.langfuse.com',
      environment: 'test-env',
      release: '0.1.0',
      customExporter: memory,
    });

    const exporter = new LangfuseTraceExporter(runtime, {
      traceReasoningSpan: true,
      environment: 'test-env',
      pluginVersion: '0.1.0',
      env: {},
    });

    const turn = makeSampleTurn();
    const outcome = await exporter.exportTurn(turn);
    expect(outcome.ok).toBe(true);
    expect(outcome.exportedCount).toBe(5); // generation, reasoning, tool, checkpoint, event (no redundant root agent)

    const spans = memory.getFinishedSpans();
    const traceIds = new Set(spans.map((s) => s.spanContext().traceId));
    expect(traceIds.size).toBe(1);
    expect(traceIds.has(deriveTraceId('antigravity:conv-exp-1:0'))).toBe(true);

    expect(spans.some((s) => s.attributes['langfuse.observation.type'] === 'agent')).toBe(false);
    const firstSpan = spans.find((s) => s.name === 'LLM');
    expect(firstSpan?.attributes['langfuse.observation.type']).toBe('generation');
    expect(firstSpan?.attributes['session.id']).toBe('conv-exp-1');
    expect(firstSpan?.attributes['user.id']).toBe('dev@example.com');
    expect(firstSpan?.attributes['langfuse.internal.as_root']).toBe(true);
    expect(firstSpan?.attributes['langfuse.trace.input']).toContain('Run tests');
    expect(firstSpan?.attributes['langfuse.trace.output']).toBe('"Done"');

    await exporter.shutdown();
  });

  it('links to external LANGFUSE_ANTIGRAVITY_TRACEPARENT with AS_ROOT=false', async () => {
    const memory = new InMemorySpanExporter();
    const runtime = createOtelRuntime({
      publicKey: 'pk-test',
      secretKey: 'sk-test',
      baseUrl: 'https://cloud.langfuse.com',
      customExporter: memory,
    });

    const externalTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const exporter = new LangfuseTraceExporter(runtime, {
      traceReasoningSpan: false,
      pluginVersion: '0.1.0',
      env: {
        LANGFUSE_ANTIGRAVITY_TRACEPARENT: `00-${externalTraceId}-00f067aa0ba902b7-01`,
      },
    });

    const outcome = await exporter.exportTurn(makeSampleTurn());
    expect(outcome.ok).toBe(true);

    const spans = memory.getFinishedSpans();
    const firstSpan = spans.find((s) => s.name === 'LLM');
    expect(firstSpan?.spanContext().traceId).toBe(externalTraceId);
    expect(firstSpan?.attributes['langfuse.internal.as_root']).toBe(false);

    await exporter.shutdown();
  });

  it('classifies 401 as authError and 503 as retryable', async () => {
    const makeFailingExporter = (code: number): SpanExporter => ({
      export(_spans: ReadableSpan[], cb: (result: ExportResult) => void) {
        const err = Object.assign(new Error(`HTTP ${code}`), { code });
        cb({ code: ExportResultCode.FAILED, error: err });
      },
      shutdown: async () => {},
    });

    const rt401 = createOtelRuntime({
      publicKey: 'pk',
      secretKey: 'sk',
      baseUrl: 'https://cloud.langfuse.com',
      customExporter: makeFailingExporter(401),
    });
    const exp401 = new LangfuseTraceExporter(rt401, {
      traceReasoningSpan: false,
      pluginVersion: '0.1.0',
      env: {},
    });
    const out401 = await exp401.exportTurn(makeSampleTurn());
    expect(out401.ok).toBe(false);
    expect(out401.authError).toBe(true);
    expect(out401.retryable).toBe(false);
    await exp401.shutdown();

    const rt503 = createOtelRuntime({
      publicKey: 'pk',
      secretKey: 'sk',
      baseUrl: 'https://cloud.langfuse.com',
      customExporter: makeFailingExporter(503),
    });
    const exp503 = new LangfuseTraceExporter(rt503, {
      traceReasoningSpan: false,
      pluginVersion: '0.1.0',
      env: {},
    });
    const out503 = await exp503.exportTurn(makeSampleTurn());
    expect(out503.ok).toBe(false);
    expect(out503.retryable).toBe(true);
    expect(out503.authError).toBe(false);
    await exp503.shutdown();
  });

  it('preserves parent traceName/metadata on incremental child subagent export', async () => {
    const memory = new InMemorySpanExporter();
    const runtime = createOtelRuntime({
      publicKey: 'pk',
      secretKey: 'sk',
      baseUrl: 'https://cloud.langfuse.com',
      customExporter: memory,
    });

    const exporter = new LangfuseTraceExporter(runtime, {
      traceReasoningSpan: false,
      pluginVersion: '0.1.0',
      env: {},
    });

    const childTurn = makeSampleTurn();
    childTurn.parentTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    childTurn.parentSessionId = 'parent-session-1';
    childTurn.parentSpanId = '00f067aa0ba902b7';
    childTurn.traceName = 'Antigravity Subagent Turn (Researcher)';

    const out = await exporter.exportTurn(childTurn);
    expect(out.ok).toBe(true);

    const spans = memory.getFinishedSpans();
    const rootSpan = spans.find((s) => s.name === 'Antigravity Subagent Turn (Researcher)');
    expect(rootSpan?.spanContext().traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(rootSpan?.attributes['session.id']).toBe('parent-session-1');
    expect(rootSpan?.attributes['langfuse.trace.name']).toBeUndefined();

    await exporter.shutdown();
  });

  it('aggregates multi-batch exports (>15 spans) and fails if any batch fails', async () => {
    let batchNum = 0;
    const partialFailExporter: SpanExporter = {
      export(_spans: ReadableSpan[], cb: (result: ExportResult) => void) {
        batchNum++;
        if (batchNum === 1) {
          cb({ code: ExportResultCode.SUCCESS });
        } else {
          const err = Object.assign(new Error('HTTP 503'), { code: 503 });
          cb({ code: ExportResultCode.FAILED, error: err });
        }
      },
      shutdown: async () => {},
    };

    const runtime = createOtelRuntime({
      publicKey: 'pk',
      secretKey: 'sk',
      baseUrl: 'https://cloud.langfuse.com',
      customExporter: partialFailExporter,
    });
    const exporter = new LangfuseTraceExporter(runtime, {
      traceReasoningSpan: false,
      pluginVersion: '0.1.0',
      env: {},
    });

    const bigTurn = makeSampleTurn();
    bigTurn.toolCalls = Array.from({ length: 18 }, (_, i) => ({
      stepIndex: 10 + i,
      name: 'run_command',
      displayName: 'run_command',
      kind: 'standard' as const,
      originalChars: 4,
      truncated: false,
      startMs: 1_700_000_001_000 + i * 10,
      endMs: 1_700_000_001_005 + i * 10,
      output: 'ok',
    }));

    const out = await exporter.exportTurn(bigTurn);
    expect(batchNum).toBeGreaterThanOrEqual(2);
    expect(out.ok).toBe(false);
    expect(out.retryable).toBe(true);
    expect(out.statusCode).toBe(503);

    await exporter.shutdown();
  });
});
