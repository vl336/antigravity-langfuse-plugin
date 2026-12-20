import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AntigravityTranscriptAdapter } from '../adapter/antigravity-transcript.js';
import {
  hasValidCredentials,
  isWorkspaceExcluded,
  resolveConfig,
} from '../config/resolver.js';
import type { PluginConfig } from '../config/schema.js';
import type { TraceExporter } from '../domain/interfaces.js';
import type { CanonicalTurn, HookPayload } from '../domain/ir.js';
import { runEnricherPipeline } from '../enrichers/index.js';
import { DryRunTraceExporter } from '../export/dry-run-exporter.js';
import { createOtelRuntime } from '../export/instrumentation.js';
import { LangfuseTraceExporter } from '../export/langfuse-exporter.js';
import { deriveSpanId, deriveTraceId } from '../export/parent-context.js';
import { SecretRedactor } from '../redaction/redactor.js';
import { HealthMonitor } from './health.js';
import { withFileLock } from './lock.js';
import { DeliveryQueue } from './queue.js';
import { StateStore } from './state-store.js';

export interface WorkerOptions {
  pluginDataDir?: string;
  pluginVersion: string;
  ignoreBackoff?: boolean;
  maxItems?: number;
  exporterFactory?: (config: PluginConfig, turnEnv?: string) => TraceExporter;
  env?: Record<string, string | undefined>;
}

export interface WorkerSummary {
  processed: number;
  succeeded: number;
  retried: number;
  dlq: number;
  authPaused: boolean;
}

export function handleHookPayload(
  hookPayload: HookPayload,
  options: {
    bundlePath: string;
    pluginDataDir?: string;
    env?: Record<string, string | undefined>;
    spawnWorker?: (bundlePath: string, pluginDataDir: string) => void;
  },
): Record<string, unknown> {
  const wsDir = hookPayload.cwd || hookPayload.workspacePaths?.[0];
  const { config, pluginDataDir, fallbackDataDir } = resolveConfig({
    pluginDataDir: options.pluginDataDir,
    workspaceDir: wsDir,
    env: options.env,
  });

  const eventName = hookPayload.hookEventName ?? 'Stop';
  const health = new HealthMonitor(pluginDataDir);

  if (!config.enabled) {
    return {};
  }
  if (!config.dry_run && !hasValidCredentials(config)) {
    health.log(
      'WARN',
      `Hook ${eventName} skipped: missing LANGFUSE_PUBLIC_KEY or LANGFUSE_SECRET_KEY (checked ${pluginDataDir}${fallbackDataDir ? ` and fallback ${fallbackDataDir}` : ''})`,
    );
    return {};
  }
  if (isWorkspaceExcluded(config, wsDir)) {
    health.log('INFO', `Hook ${eventName} skipped: workspace "${wsDir}" is excluded`);
    return {};
  }

  if (eventName === 'SessionStart') {
    if (!config.alerts.enabled) return {};
    const status = health.read();
    if (status.authPaused || status.consecutiveFailures >= config.alerts.failure_threshold) {
      const reason = status.authPaused
        ? `Authentication failed (HTTP ${status.lastStatusCode ?? 401}).`
        : `${status.consecutiveFailures} consecutive export failures (${status.lastError ?? 'network error'}).`;
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: `> **Langfuse Observability Warning:** ${reason} Run \`/langfuse-doctor\` to diagnose.`,
              },
            },
          },
        ],
      };
    }
    return {};
  }

  if (eventName === 'Stop' && hookPayload.conversationId) {
    const queue = new DeliveryQueue(pluginDataDir);
    queue.enqueue(hookPayload);

    const doSpawn =
      options.spawnWorker ??
      ((bundlePath: string, dataDir: string) => {
        const child = spawn(process.execPath, [bundlePath, 'worker'], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
          env: { ...process.env, PLUGIN_DATA: dataDir },
        });
        child.unref();
      });

    doSpawn(options.bundlePath, pluginDataDir);
    return {};
  }

  return {};
}

function defaultExporterFactory(
  config: PluginConfig,
  pluginVersion: string,
  env?: Record<string, string | undefined>,
): TraceExporter {
  if (config.dry_run) {
    return new DryRunTraceExporter();
  }
  const runtime = createOtelRuntime({
    publicKey: config.public_key!,
    secretKey: config.secret_key!,
    baseUrl: config.base_url,
    environment: config.environment,
    release: pluginVersion,
  });
  return new LangfuseTraceExporter(runtime, {
    traceReasoningSpan: config.trace_reasoning_span,
    environment: config.environment,
    pluginVersion,
    env,
  });
}

function recordSubagentLinks(
  turn: CanonicalTurn,
  stateStore: StateStore,
): void {
  const traceId =
    turn.parentTraceId ??
    deriveTraceId(`antigravity:${turn.conversationId}:${turn.turnStartStep}`);
  const sessionId = turn.parentSessionId ?? turn.conversationId;

  for (const tc of turn.toolCalls) {
    const ref = tc.subagentRef;
    if (!ref?.childConversationId) continue;
    const toolSpanId = deriveSpanId(
      `antigravity:${turn.conversationId}:${tc.stepIndex}:tool`,
    );
    stateStore.upsertSubagentLink({
      childConversationId: ref.childConversationId,
      parentConversationId: turn.conversationId,
      parentTraceId: traceId,
      parentSessionId: sessionId,
      parentSpanId: toolSpanId,
      role: ref.role,
      typeName: ref.typeName,
      updatedAt: new Date().toISOString(),
    });

    if (ref.childTurn) {
      // Mark child's already-embedded steps so Stop-hook on child doesn't duplicate them
      const childState = stateStore.getState(ref.childConversationId);
      if (ref.childTurn.lastStepIndex > childState.lastStepIndex) {
        stateStore.saveState({
          ...childState,
          lastStepIndex: ref.childTurn.lastStepIndex,
        });
      }
      recordSubagentLinks(ref.childTurn, stateStore);
    }
  }
}

export async function runWorker(options: WorkerOptions): Promise<WorkerSummary> {
  const { config, pluginDataDir, fallbackDataDir } = resolveConfig({
    pluginDataDir: options.pluginDataDir,
    env: options.env,
  });

  const summary: WorkerSummary = {
    processed: 0,
    succeeded: 0,
    retried: 0,
    dlq: 0,
    authPaused: false,
  };

  if (!config.enabled || (!config.dry_run && !hasValidCredentials(config))) {
    return summary;
  }

  const health = new HealthMonitor(pluginDataDir);
  const currentHealth = health.read();
  if (currentHealth.authPaused && !options.ignoreBackoff) {
    summary.authPaused = true;
    return summary;
  }

  const locksDir = path.join(pluginDataDir, 'locks');
  const drainLockPath = path.join(locksDir, 'drain.lock');

  try {
    await withFileLock(
      drainLockPath,
      async () => {
      const queue = new DeliveryQueue(pluginDataDir);
      queue.enforceQueueQuota(config.queue.max_age_days, config.queue.max_bytes);

      const stateStore = new StateStore(pluginDataDir);
      const adapter = new AntigravityTranscriptAdapter();
      const allItems = queue.listItems();
      const now = Date.now();
      const maxBatch = options.maxItems ?? config.queue.drain_batch_size;

      const dueItems = allItems
        .filter((item) => options.ignoreBackoff || item.nextRetryAt <= now)
        .slice(0, maxBatch);

      if (dueItems.length === 0) return;

      const exporter =
        options.exporterFactory?.(config, config.environment) ??
        defaultExporterFactory(config, options.pluginVersion, options.env);

      try {
        for (const item of dueItems) {
          if (summary.authPaused) break;

          const convLockPath = path.join(
            locksDir,
            `${item.conversationId.replace(/[^a-zA-Z0-9._-]/g, '_')}.lock`,
          );

          await withFileLock(convLockPath, async () => {
            summary.processed++;
            const wsDir = item.hookPayload.cwd || item.hookPayload.workspacePaths?.[0];
            const { config: itemConfig } = resolveConfig({
              pluginDataDir,
              fallbackDataDir: fallbackDataDir ?? false,
              workspaceDir: wsDir,
              env: options.env,
            });

            if (!itemConfig.enabled || isWorkspaceExcluded(itemConfig, wsDir)) {
              queue.remove(item.conversationId);
              return;
            }

            const convState = stateStore.getState(item.conversationId);
            const parsed = await adapter.parseTurns(
              item.hookPayload,
              convState.lastStepIndex,
              itemConfig,
            );

            if (parsed.turns.length === 0) {
              queue.remove(item.conversationId);
              return;
            }

            const redactor = new SecretRedactor(
              itemConfig.redaction.enabled,
              itemConfig.redaction.custom_patterns,
            );

            const subagentLink = stateStore.getSubagentLink(item.conversationId);
            let allOk = true;

            for (const rawTurn of parsed.turns) {
              if (subagentLink) {
                rawTurn.isSubagent = true;
                rawTurn.subagentRole = subagentLink.role;
                rawTurn.subagentType = subagentLink.typeName;
                rawTurn.parentConversationId = subagentLink.parentConversationId;
                rawTurn.parentTraceId = subagentLink.parentTraceId;
                rawTurn.parentSessionId = subagentLink.parentSessionId;
                rawTurn.parentSpanId = subagentLink.parentSpanId;
                rawTurn.traceName = subagentLink.role
                  ? `Antigravity Subagent Turn (${subagentLink.role})`
                  : 'Antigravity Subagent Turn';
              }

              const enriched = await runEnricherPipeline(rawTurn, {
                config: itemConfig,
                pluginDataDir,
                pluginVersion: options.pluginVersion,
                hookPayload: item.hookPayload,
                transcriptAdapter: adapter,
                visitedConversations: new Set([item.conversationId]),
              });
              if (itemConfig.environment) {
                enriched.metadata['ag.environment'] = itemConfig.environment;
              }

              const redacted = redactor.redactTurn(enriched);
              const outcome = await exporter.exportTurn(redacted);

              if (!outcome.ok) {
                allOk = false;
                const errMsg = outcome.errorMessage ?? 'Export failed';
                health.log('ERROR', `Export failed for ${item.conversationId}: ${errMsg}`);
                health.recordFailure(errMsg, outcome.statusCode, outcome.authError);

                if (outcome.authError) {
                  summary.authPaused = true;
                  queue.markRetry(
                    item,
                    itemConfig.queue.backoff_seconds,
                    errMsg,
                    outcome.statusCode,
                  );
                  summary.retried++;
                } else if (outcome.badPayload) {
                  queue.moveToDlq(item, errMsg);
                  summary.dlq++;
                } else {
                  queue.markRetry(
                    item,
                    itemConfig.queue.backoff_seconds,
                    errMsg,
                    outcome.statusCode,
                  );
                  summary.retried++;
                }
                break;
              }

              recordSubagentLinks(enriched, stateStore);
              const checkpointStep = Math.min(rawTurn.lastStepIndex, parsed.lastValidStepIndex);
              if (checkpointStep > convState.lastStepIndex) {
                convState.lastStepIndex = checkpointStep;
                stateStore.saveState(convState);
              }
            }

            if (allOk) {
              stateStore.saveState({
                ...convState,
                lastStepIndex: parsed.lastValidStepIndex,
              });
              queue.remove(item.conversationId);
              health.recordSuccess();
              summary.succeeded++;
            }
          });
        }
      } finally {
        await exporter.shutdown();
      }
    },
    { timeoutMs: 60_000, staleTtlMs: 300_000 },
  );
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Timed out acquiring lock:')) {
      health.log('WARN', 'Another worker is already draining; exiting cleanly.');
      return summary;
    }
    throw err;
  }

  return summary;
}

export function readPluginVersion(pluginRoot?: string): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = pluginRoot
    ? [pluginRoot]
    : [path.resolve(selfDir, '..'), path.resolve(selfDir, '..', '..')];

  for (const dir of candidates) {
    try {
      const pkgPath = path.join(dir, 'plugin.json');
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        if (parsed.version) return parsed.version;
      }
    } catch {
      // ignore
    }
  }
  return '0.1.0';
}
