import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getDefaultPluginDataDir,
  hasValidCredentials,
  resolveConfig,
} from './config/resolver.js';
import { HealthMonitor } from './delivery/health.js';
import { DeliveryQueue } from './delivery/queue.js';
import { handleHookPayload, readPluginVersion, runWorker } from './delivery/runner.js';
import type { CanonicalTurn, HookPayload } from './domain/ir.js';
import { createOtelRuntime } from './export/instrumentation.js';
import { LangfuseTraceExporter } from './export/langfuse-exporter.js';

function readStdinSync(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function getBundlePath(): string {
  return fileURLToPath(import.meta.url);
}

async function runDoctor(args: string[]): Promise<number> {
  const shouldDrain = args.includes('--drain');
  const shouldReplay = args.includes('--replay');
  const shouldTestTrace = args.includes('--test-trace');
  const asJson = args.includes('--json');

  const { config, pluginDataDir, fallbackDataDir, warnings } = resolveConfig();
  const health = new HealthMonitor(pluginDataDir).read();
  const queue = new DeliveryQueue(pluginDataDir);
  const queueItems = queue.listItems();
  const dlqItems = queue.listDlq();
  const pluginRoot = path.resolve(path.dirname(getBundlePath()), '..');
  const pluginVersion = readPluginVersion(pluginRoot);

  // Discover client-specific PLUGIN_DATA directories used by Antigravity hooks
  const clientDirs = ['antigravity', 'antigravity-cli', 'antigravity-ide']
    .map((surface) => ({
      surface,
      dir: path.join(os.homedir(), '.gemini', surface, 'plugin_data', 'antigravity-langfuse'),
    }))
    .filter((entry) => entry.dir !== pluginDataDir && fs.existsSync(entry.dir))
    .map((entry) => {
      const q = new DeliveryQueue(entry.dir);
      const h = new HealthMonitor(entry.dir).read();
      return {
        surface: entry.surface,
        dir: entry.dir,
        hasLocalEnv: fs.existsSync(path.join(entry.dir, '.env')),
        hasLocalConfig: fs.existsSync(path.join(entry.dir, 'config.json')),
        queueCount: q.listItems().length,
        dlqCount: q.listDlq().length,
        health: h,
      };
    });

  let replayedCount = 0;
  if (shouldReplay) {
    replayedCount = queue.replayDlq();
  }

  let drainSummary;
  if (shouldDrain || shouldReplay) {
    drainSummary = await runWorker({
      pluginDataDir,
      pluginVersion,
      ignoreBackoff: true,
      maxItems: 1000,
    });
  }

  let testTraceResult: unknown = undefined;
  if (shouldTestTrace) {
    if (!hasValidCredentials(config)) {
      testTraceResult = { ok: false, error: 'Missing public_key or secret_key' };
    } else {
      const runtime = createOtelRuntime({
        publicKey: config.public_key!,
        secretKey: config.secret_key!,
        baseUrl: config.base_url,
        environment: config.environment,
        release: pluginVersion,
      });
      const exporter = new LangfuseTraceExporter(runtime, {
        traceReasoningSpan: false,
        environment: config.environment,
        pluginVersion,
      });
      const now = Date.now();
      const testTurn: CanonicalTurn = {
        conversationId: `doctor-test-${now}`,
        turnStartStep: 0,
        lastStepIndex: 0,
        traceName: 'Antigravity Langfuse Doctor Test',
        userInput: 'langfuse-doctor --test-trace',
        mentionedSkills: [],
        slashCommands: ['/langfuse-doctor'],
        surface: 'antigravity-cli',
        startMs: now,
        endMs: now + 50,
        generations: [],
        toolCalls: [],
        checkpoints: [],
        events: [],
        finalOutput: 'Doctor connectivity test succeeded.',
        tags: ['antigravity', 'doctor-test'],
        metadata: { 'ag.plugin_version': pluginVersion },
      };
      testTraceResult = await exporter.exportTurn(testTurn);
      await exporter.shutdown();
    }
  }

  const report = {
    pluginVersion,
    pluginDataDir,
    fallbackDataDir: fallbackDataDir ?? getDefaultPluginDataDir(),
    pluginDataEnvSet: Boolean(process.env.PLUGIN_DATA),
    enabled: config.enabled,
    hasCredentials: hasValidCredentials(config),
    baseUrl: config.base_url,
    environment: config.environment ?? '(auto)',
    queueCount: queueItems.length,
    dlqCount: dlqItems.length,
    health,
    clientDirs,
    warnings,
    replayedCount,
    drainSummary,
    testTraceResult,
  };

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      [
        `Antigravity Langfuse Plugin v${pluginVersion}`,
        `Data dir:      ${pluginDataDir}${process.env.PLUGIN_DATA ? '' : ' (PLUGIN_DATA unset, using fallback)'}`,
        ...(fallbackDataDir ? [`Fallback dir:  ${fallbackDataDir}`] : []),
        `Enabled:       ${report.enabled}`,
        `Credentials:   ${report.hasCredentials ? 'configured' : 'MISSING'}`,
        `Base URL:      ${report.baseUrl}`,
        `Environment:   ${report.environment}`,
        `Queue / DLQ:   ${report.queueCount} queued, ${report.dlqCount} in DLQ`,
        `Health:        failures=${health.consecutiveFailures}, authPaused=${health.authPaused}`,
        ...(health.lastError ? [`Last error:    ${health.lastError}`] : []),
        ...clientDirs.map(
          (c) =>
            `Client [${c.surface}]: ${c.dir} (queue=${c.queueCount}, dlq=${c.dlqCount}, failures=${c.health.consecutiveFailures})`,
        ),
        ...(replayedCount > 0 ? [`Replayed DLQ:  ${replayedCount}`] : []),
        ...(drainSummary ? [`Drain result:  ${JSON.stringify(drainSummary)}`] : []),
        ...(testTraceResult ? [`Test trace:    ${JSON.stringify(testTraceResult)}`] : []),
      ].join('\n') + '\n',
    );
  }

  return 0;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);

  if (cmd === 'hook') {
    try {
      const raw = readStdinSync();
      const payload = raw.trim() ? (JSON.parse(raw) as HookPayload) : ({} as HookPayload);
      const output = handleHookPayload(payload, {
        bundlePath: getBundlePath(),
      });
      process.stdout.write(`${JSON.stringify(output)}\n`);
    } catch {
      // Fail-open: never block Antigravity agent loop
      process.stdout.write('{}\n');
    }
    return;
  }

  if (cmd === 'worker') {
    const pluginRoot = path.resolve(path.dirname(getBundlePath()), '..');
    await runWorker({
      pluginVersion: readPluginVersion(pluginRoot),
    });
    return;
  }

  if (cmd === 'drain') {
    const pluginRoot = path.resolve(path.dirname(getBundlePath()), '..');
    const summary = await runWorker({
      pluginVersion: readPluginVersion(pluginRoot),
      ignoreBackoff: true,
      maxItems: 1000,
    });
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return;
  }

  if (cmd === 'replay') {
    const { pluginDataDir } = resolveConfig();
    const queue = new DeliveryQueue(pluginDataDir);
    const replayed = queue.replayDlq();
    const pluginRoot = path.resolve(path.dirname(getBundlePath()), '..');
    const summary = await runWorker({
      pluginDataDir,
      pluginVersion: readPluginVersion(pluginRoot),
      ignoreBackoff: true,
      maxItems: 1000,
    });
    process.stdout.write(`${JSON.stringify({ replayed, summary })}\n`);
    return;
  }

  if (cmd === 'doctor') {
    const code = await runDoctor(rest);
    process.exitCode = code;
    return;
  }

  process.stderr.write(
    'Usage: antigravity-langfuse <hook|worker|doctor|drain|replay>\n',
  );
  process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
