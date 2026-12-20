import {
  LangfuseOtelSpanAttributes,
  propagateAttributes,
  startObservation,
} from '@langfuse/tracing';
import type { SpanContext } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import type { ExportOutcome, TraceExporter } from '../domain/interfaces.js';
import type { CanonicalTurn } from '../domain/ir.js';
import { type OtelRuntime } from './instrumentation.js';
import {
  deriveSpanId,
  deriveTraceId,
  resolveExternalParentContext,
} from './parent-context.js';

export class LangfuseTraceExporter implements TraceExporter {
  constructor(
    private readonly runtime: OtelRuntime,
    private readonly options: {
      traceReasoningSpan: boolean;
      environment?: string;
      pluginVersion: string;
      env?: Record<string, string | undefined>;
    },
  ) {}

  async exportTurn(turn: CanonicalTurn): Promise<ExportOutcome> {
    this.runtime.checkedExporter.resetLastResult();

    const externalParent = resolveExternalParentContext(this.options.env);
    const traceId =
      turn.parentTraceId ??
      externalParent?.traceId ??
      deriveTraceId(`antigravity:${turn.conversationId}:${turn.turnStartStep}`);
    const sessionId = turn.parentSessionId ?? turn.conversationId;
    const environment =
      turn.metadata['ag.environment'] || this.options.environment || turn.surface;

    const emitSubtree = (
      t: CanonicalTurn,
      parentCtx: SpanContext | undefined,
      isRootTurn: boolean,
    ): void => {
      const rootSpanId = deriveSpanId(
        `antigravity:${t.conversationId}:${t.turnStartStep}:agent`,
      );
      const rootStart = new Date(t.startMs);
      const rootEnd = new Date(Math.max(t.endMs, t.startMs + 1));

      const hasError = t.terminationReason === 'ERROR' || Boolean(t.error);
      const isCanceled = t.terminationReason === 'USER_CANCELED';

      const rootObs = this.runtime.idGenerator.withIds(
        parentCtx?.traceId ?? traceId,
        rootSpanId,
        () =>
          startObservation(
            t.traceName,
            {
              input: {
                prompt: t.userInput,
                ...(t.mentionedSkills.length > 0 ? { skills: t.mentionedSkills } : {}),
                ...(t.slashCommands.length > 0 ? { slash_commands: t.slashCommands } : {}),
              },
              output: t.finalOutput,
              metadata: t.metadata,
              level: hasError ? 'ERROR' : isCanceled ? 'WARNING' : 'DEFAULT',
              ...(t.error ? { statusMessage: t.error } : {}),
              environment,
              version: this.options.pluginVersion,
            },
            {
              asType: 'agent',
              startTime: rootStart,
              parentSpanContext: parentCtx,
            },
          ),
      );

      if (isRootTurn) {
        rootObs.otelSpan.setAttribute(
          LangfuseOtelSpanAttributes.AS_ROOT,
          externalParent ? false : true,
        );
      }

      const rootSpanCtx = rootObs.otelSpan.spanContext();

      // 1. Generations (+ optional reasoning spans)
      for (const gen of t.generations) {
        const genSpanId = deriveSpanId(
          `antigravity:${t.conversationId}:${gen.stepIndex}:generation`,
        );
        const genStart = new Date(gen.startMs);
        const genEnd = new Date(Math.max(gen.endMs, gen.startMs + 1));

        const genObs = this.runtime.idGenerator.withIds(rootSpanCtx.traceId, genSpanId, () =>
          startObservation(
            t.isSubagent ? 'LLM Subagent' : 'LLM',
            {
              model: gen.model,
              modelParameters: gen.reasoningEffort
                ? { reasoning_effort: gen.reasoningEffort }
                : undefined,
              usageDetails: gen.usage as Record<string, number> | undefined,
              input: gen.input,
              output: {
                content: gen.content ?? '',
                ...(gen.toolCalls ? { tool_calls: gen.toolCalls } : {}),
                has_thinking: Boolean(gen.thinking),
                ...(!this.options.traceReasoningSpan && gen.thinking
                  ? { thinking: gen.thinking }
                  : {}),
              },
              metadata: {
                'ag.step_index': gen.stepIndex,
                ...(gen.rawModel ? { 'ag.raw_model': gen.rawModel } : {}),
              },
              environment,
            },
            {
              asType: 'generation',
              startTime: genStart,
              parentSpanContext: rootSpanCtx,
            },
          ),
        );

        if (this.options.traceReasoningSpan && gen.thinking) {
          const reasonSpanId = deriveSpanId(
            `antigravity:${t.conversationId}:${gen.stepIndex}:reasoning`,
          );
          const reasonObs = this.runtime.idGenerator.withIds(
            rootSpanCtx.traceId,
            reasonSpanId,
            () =>
              startObservation(
                'reasoning',
                {
                  output: gen.thinking,
                  metadata: {
                    'ag.step_index': gen.stepIndex,
                    ...(gen.reasoningEffort ? { 'ag.reasoning_effort': gen.reasoningEffort } : {}),
                    'ag.thinking_chars': gen.thinking!.length,
                  },
                },
                {
                  asType: 'span',
                  startTime: genStart,
                  parentSpanContext: genObs.otelSpan.spanContext(),
                },
              ),
          );
          reasonObs.end(genEnd);
        }

        genObs.end(genEnd);
      }

      // 2. Tool calls (standard, MCP, skill, subagent)
      for (const tc of t.toolCalls) {
        const toolSpanId = deriveSpanId(
          `antigravity:${t.conversationId}:${tc.stepIndex}:tool`,
        );
        const tcStart = new Date(tc.startMs);
        const tcEnd = new Date(Math.max(tc.endMs, tc.startMs + 1));

        const toolMeta: Record<string, unknown> = {
          'ag.tool_name': tc.name,
          'ag.step_index': tc.stepIndex,
          'ag.duration_ms': tc.endMs - tc.startMs,
          'ag.truncated': tc.truncated,
          'ag.original_chars': tc.originalChars,
        };
        if (tc.status) toolMeta['ag.status'] = tc.status;
        if (tc.exitCode !== undefined) toolMeta['ag.exit_code'] = tc.exitCode;
        if (tc.mediaCount !== undefined) toolMeta['ag.media_count'] = tc.mediaCount;
        if (tc.mcpServer) toolMeta['ag.mcp_server'] = tc.mcpServer;
        if (tc.mcpTool) toolMeta['ag.mcp_tool'] = tc.mcpTool;
        if (tc.skillName) toolMeta['ag.skill_name'] = tc.skillName;
        if (tc.skillPath) toolMeta['ag.skill_path'] = tc.skillPath;

        const toolObs = this.runtime.idGenerator.withIds(rootSpanCtx.traceId, toolSpanId, () =>
          startObservation(
            tc.displayName,
            {
              input: tc.args,
              output: tc.output,
              level: tc.error ? 'ERROR' : 'DEFAULT',
              ...(tc.error ? { statusMessage: tc.error } : {}),
              metadata: toolMeta,
              environment,
            },
            {
              asType: 'tool',
              startTime: tcStart,
              parentSpanContext: rootSpanCtx,
            },
          ),
        );

        if (tc.subagentRef?.childTurn) {
          emitSubtree(tc.subagentRef.childTurn, toolObs.otelSpan.spanContext(), false);
        }

        toolObs.end(tcEnd);
      }

      // 3. Checkpoints
      for (const cp of t.checkpoints) {
        const cpSpanId = deriveSpanId(
          `antigravity:${t.conversationId}:${cp.stepIndex}:checkpoint`,
        );
        const cpObs = this.runtime.idGenerator.withIds(rootSpanCtx.traceId, cpSpanId, () =>
          startObservation(
            'checkpoint',
            {
              output: cp.content,
              metadata: {
                'ag.step_index': cp.stepIndex,
                'ag.checkpoint_chars': cp.chars,
              },
            },
            {
              asType: 'span',
              startTime: new Date(cp.startMs),
              parentSpanContext: rootSpanCtx,
            },
          ),
        );
        cpObs.end(new Date(Math.max(cp.endMs, cp.startMs + 1)));
      }

      // 4. System & Error events
      for (const ev of t.events) {
        const evSpanId = deriveSpanId(
          `antigravity:${t.conversationId}:${ev.stepIndex}:event`,
        );
        this.runtime.idGenerator.withIds(rootSpanCtx.traceId, evSpanId, () =>
          startObservation(
            ev.kind,
            {
              output: ev.content,
              level: ev.kind === 'error' ? 'ERROR' : 'DEFAULT',
              ...(ev.error ? { statusMessage: ev.error } : {}),
              metadata: {
                'ag.step_index': ev.stepIndex,
                ...(ev.kind === 'system_message' ? { 'ag.source': 'SYSTEM' } : {}),
                ...(ev.mediaCount !== undefined ? { 'ag.media_count': ev.mediaCount } : {}),
              },
            },
            {
              asType: 'event',
              startTime: new Date(ev.timestampMs),
              parentSpanContext: rootSpanCtx,
            },
          ),
        );
      }

      rootObs.end(rootEnd);
    };

    const initialParent: SpanContext | undefined =
      externalParent ??
      (turn.parentTraceId
        ? {
            traceId: turn.parentTraceId,
            spanId: turn.parentSpanId || deriveSpanId(`antigravity:${turn.parentConversationId ?? turn.conversationId}:root`),
            traceFlags: 1,
            isRemote: true,
          }
        : undefined);

    const isChildIncremental = Boolean(turn.parentTraceId);
    propagateAttributes(
      {
        userId: turn.userId,
        sessionId,
        tags: turn.tags,
        version: this.options.pluginVersion,
        ...(isChildIncremental
          ? {}
          : {
              metadata: turn.metadata,
              traceName: turn.traceName,
            }),
      },
      () => {
        emitSubtree(turn, initialParent, !isChildIncremental);
      },
    );

    let flushError: string | undefined;
    try {
      await this.runtime.provider.forceFlush();
    } catch (err) {
      flushError = err instanceof Error ? err.message : String(err);
    }

    const result = this.runtime.checkedExporter.consumeLastResult();
    if (!result) {
      if (flushError) {
        return {
          ok: false,
          retryable: true,
          authError: false,
          badPayload: false,
          errorMessage: flushError,
          exportedCount: 0,
        };
      }
      // No spans exported (e.g. filtered out)
      return {
        ok: true,
        statusCode: 200,
        retryable: false,
        authError: false,
        badPayload: false,
        exportedCount: 0,
      };
    }

    if (result.code === ExportResultCode.SUCCESS) {
      return {
        ok: true,
        statusCode: result.statusCode ?? 200,
        retryable: false,
        authError: false,
        badPayload: false,
        exportedCount: result.spanCount,
      };
    }

    const code = result.statusCode;
    const authError = code === 401 || code === 403;
    const badPayload = code === 400 || code === 422;
    const retryable = !authError && !badPayload;

    return {
      ok: false,
      statusCode: code,
      retryable,
      authError,
      badPayload,
      errorMessage: result.errorMessage ?? `OTLP export failed with status ${code ?? 'unknown'}`,
      exportedCount: 0,
    };
  }

  async shutdown(): Promise<void> {
    await this.runtime.shutdown();
  }
}
