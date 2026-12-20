import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { PluginConfig } from '../config/schema.js';
import type { ParsedTranscriptResult, TranscriptAdapter } from '../domain/interfaces.js';
import type {
  AntigravitySurface,
  CanonicalCheckpoint,
  CanonicalEvent,
  CanonicalGeneration,
  CanonicalToolCall,
  CanonicalTurn,
  ChatMessage,
  HookPayload,
  RawToolCall,
  TokenUsage,
} from '../domain/ir.js';
import { buildBoundedConversation } from './chatml.js';

interface RawTranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  reasoning_tokens?: number;
  thinking?: string;
  tool_calls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>;
  error?: string;
  media?: unknown[];
}

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const SKILL_TAG_RE = /<SKILL>\s*([^\s<]+)\s*<\/SKILL>/g;
const SLASH_CMD_RE = /(?:^|\s)(\/[a-zA-Z0-9_-]{2,40})(?=\s|$)/g;
const CREATED_AT_LINE_RE = /^Created At:\s*(.+)$/i;
const COMPLETED_AT_LINE_RE = /^Completed At:\s*(.+)$/i;
const EXIT_CODE_RE = /Command exited with code (-?\d+)/;

export function resolveTranscriptPath(transcriptPath?: string): string | undefined {
  if (!transcriptPath) return undefined;
  const normalized = path.resolve(transcriptPath);
  const base = path.basename(normalized);
  if (base === 'transcript.jsonl') {
    const fullSibling = path.join(path.dirname(normalized), 'transcript_full.jsonl');
    if (fs.existsSync(fullSibling)) {
      return fullSibling;
    }
  }
  if (fs.existsSync(normalized)) {
    return normalized;
  }
  return undefined;
}

export function detectSurface(transcriptPath?: string): AntigravitySurface {
  if (!transcriptPath) return 'unknown';
  const norm = transcriptPath.replace(/\\/g, '/').toLowerCase();
  if (norm.includes('/.gemini/antigravity-cli/')) return 'antigravity-cli';
  if (norm.includes('/.gemini/antigravity-ide/')) return 'antigravity-ide';
  if (norm.includes('/.gemini/antigravity/')) return 'antigravity-app';
  return 'unknown';
}

export function resolveWorkspacePath(hookPayload: HookPayload): string | undefined {
  const raw = hookPayload.cwd?.trim() || hookPayload.workspacePaths?.[0]?.trim();
  if (!raw) return undefined;
  return path.resolve(raw).replace(/\\/g, '/');
}

export function parseIsoMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso.trim());
  return Number.isFinite(ms) ? ms : undefined;
}

export function cleanUserInput(rawText?: string): {
  clean: string;
  mentionedSkills: string[];
  slashCommands: string[];
} {
  if (!rawText) {
    return { clean: '', mentionedSkills: [], slashCommands: [] };
  }

  const skills = new Set<string>();
  for (const match of rawText.matchAll(SKILL_TAG_RE)) {
    if (match[1]) skills.add(match[1].trim());
  }

  const reqMatch = USER_REQUEST_RE.exec(rawText);
  const clean = (reqMatch?.[1] ?? rawText).trim();

  const slashCommands = new Set<string>();
  for (const match of clean.matchAll(SLASH_CMD_RE)) {
    if (match[1]) slashCommands.add(match[1]);
  }

  return {
    clean,
    mentionedSkills: Array.from(skills),
    slashCommands: Array.from(slashCommands),
  };
}

export function makeTraceName(cleanInput: string, fallback = 'antigravity-turn'): string {
  for (const line of cleanInput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed.length > 60 ? `${trimmed.slice(0, 60)}...` : trimmed;
    }
  }
  return fallback;
}

function extractToolTimingAndBody(content: string): {
  body: string;
  createdAtMs?: number;
  completedAtMs?: number;
} {
  if (!content) return { body: '' };
  const lines = content.split(/\r?\n/);
  let createdAtMs: number | undefined;
  let completedAtMs: number | undefined;
  let idx = 0;

  while (idx < Math.min(lines.length, 6)) {
    const line = lines[idx]?.trim() ?? '';
    const cMatch = CREATED_AT_LINE_RE.exec(line);
    if (cMatch) {
      createdAtMs = createdAtMs ?? parseIsoMs(cMatch[1]);
      idx++;
      continue;
    }
    const dMatch = COMPLETED_AT_LINE_RE.exec(line);
    if (dMatch) {
      completedAtMs = parseIsoMs(dMatch[1]);
      idx++;
      continue;
    }
    break;
  }

  return {
    body: lines.slice(idx).join('\n').trim(),
    createdAtMs,
    completedAtMs,
  };
}

function truncateText(
  text: string,
  maxChars: number,
): { text: string; originalChars: number; truncated: boolean } {
  const originalChars = text.length;
  if (originalChars <= maxChars) {
    return { text, originalChars, truncated: false };
  }
  const omitted = originalChars - maxChars;
  return {
    text: `${text.slice(0, maxChars)}\n...[truncated ${omitted} chars]`,
    originalChars,
    truncated: true,
  };
}

function extractUsage(step: RawTranscriptStep): TokenUsage | undefined {
  const usage: TokenUsage = {};
  if (typeof step.input_tokens === 'number') usage.input = step.input_tokens;
  if (typeof step.cache_read_tokens === 'number') usage.input_cache_read = step.cache_read_tokens;
  if (typeof step.output_tokens === 'number') usage.output = step.output_tokens;
  if (typeof step.reasoning_tokens === 'number') usage.reasoning = step.reasoning_tokens;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function isSkillDocRead(toolName: string, args?: Record<string, unknown>): boolean {
  if (toolName !== 'read_file' && toolName !== 'view_file') return false;
  const p =
    typeof args?.Path === 'string'
      ? args.Path
      : typeof args?.path === 'string'
        ? args.path
        : typeof args?.AbsolutePath === 'string'
          ? args.AbsolutePath
          : typeof args?.file_path === 'string'
            ? args.file_path
            : '';
  return p.replace(/\\/g, '/').toLowerCase().endsWith('/skill.md');
}

async function readTranscriptSteps(
  filePath: string,
): Promise<{ steps: RawTranscriptStep[]; lastValidStepIndex: number }> {
  const steps: RawTranscriptStep[] = [];
  let lastValidStepIndex = -1;

  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Skip incomplete/corrupted trailing JSONL line without advancing watermark
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }
    const step = parsed as RawTranscriptStep;
    if (typeof step.step_index !== 'number') {
      continue;
    }
    if (step.step_index > lastValidStepIndex) {
      lastValidStepIndex = step.step_index;
    }
    steps.push(step);
  }

  steps.sort((a, b) => (a.step_index ?? 0) - (b.step_index ?? 0));
  return { steps, lastValidStepIndex };
}

function groupStepsIntoTurns(
  steps: RawTranscriptStep[],
  fallbackStartStep: number,
): Array<{ turnStartStep: number; steps: RawTranscriptStep[] }> {
  const groups: Array<{ turnStartStep: number; steps: RawTranscriptStep[] }> = [];
  let currentStart = fallbackStartStep;
  let currentSteps: RawTranscriptStep[] = [];

  for (const step of steps) {
    if (step.type === 'USER_INPUT') {
      if (currentSteps.length > 0) {
        groups.push({ turnStartStep: currentStart, steps: currentSteps });
      }
      currentStart = step.step_index ?? currentStart;
      currentSteps = [step];
    } else {
      currentSteps.push(step);
    }
  }

  if (currentSteps.length > 0) {
    groups.push({ turnStartStep: currentStart, steps: currentSteps });
  }

  return groups;
}

function buildCanonicalTurn(
  turnStartStep: number,
  steps: RawTranscriptStep[],
  hookPayload: HookPayload,
  resolvedPath: string | undefined,
  config: PluginConfig,
): CanonicalTurn {
  const nowMs = Date.now();
  const stepTimes = steps.map((s) => parseIsoMs(s.created_at));
  const validTimes = stepTimes.filter((t): t is number => t !== undefined);
  const turnStartMs = validTimes[0] ?? nowMs;
  const turnEndMs = validTimes.length > 0 ? Math.max(validTimes[validTimes.length - 1]!, turnStartMs + 1) : nowMs + 1;

  let userInput = '';
  let rawUserInput: string | undefined;
  const mentionedSkills = new Set<string>();
  const slashCommands = new Set<string>();

  const generations: CanonicalGeneration[] = [];
  const toolCalls: CanonicalToolCall[] = [];
  const checkpoints: CanonicalCheckpoint[] = [];
  const events: CanonicalEvent[] = [];
  const conversationHistory: ChatMessage[] = [];
  const pendingToolQueue: RawToolCall[] = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const stepIndex = step.step_index ?? turnStartStep + i;
    const stepStartMs = stepTimes[i] ?? turnStartMs;
    let nextStepMs: number | undefined;
    for (let j = i + 1; j < steps.length; j++) {
      if (stepTimes[j] !== undefined) {
        nextStepMs = stepTimes[j];
        break;
      }
    }
    const defaultEndMs = Math.max(stepStartMs + 1, nextStepMs ?? turnEndMs);

    switch (step.type) {
      case 'USER_INPUT': {
        rawUserInput = step.content ?? '';
        const parsedInput = cleanUserInput(rawUserInput);
        userInput = parsedInput.clean;
        for (const s of parsedInput.mentionedSkills) mentionedSkills.add(s);
        for (const c of parsedInput.slashCommands) slashCommands.add(c);
        conversationHistory.push({ role: 'user', content: userInput });
        break;
      }

      case 'PLANNER_RESPONSE': {
        const rawModel = step.model || hookPayload.modelName;
        const calls: RawToolCall[] = Array.isArray(step.tool_calls)
          ? step.tool_calls
              .filter((tc): tc is { id?: string; name: string; args?: Record<string, unknown> } =>
                Boolean(tc && typeof tc.name === 'string'),
              )
              .map((tc) => ({ id: tc.id, name: tc.name, args: tc.args }))
          : [];

        for (const tc of calls) {
          pendingToolQueue.push(tc);
        }

        const boundedInput = buildBoundedConversation(conversationHistory, config.max_history_chars);
        generations.push({
          stepIndex,
          model: rawModel,
          rawModel,
          usage: extractUsage(step),
          startMs: stepStartMs,
          endMs: defaultEndMs,
          input: boundedInput,
          thinking: step.thinking,
          toolCalls: calls.length > 0 ? calls : undefined,
          content: step.content,
        });

        conversationHistory.push({
          role: 'assistant',
          content: step.content ?? '',
          tool_calls:
            calls.length > 0
              ? calls.map((c) => ({
                  id: c.id,
                  type: 'function' as const,
                  function: {
                    name: c.name,
                    arguments: JSON.stringify(c.args ?? {}),
                  },
                }))
              : undefined,
        });
        break;
      }

      case 'CHECKPOINT': {
        const content = step.content ?? '';
        checkpoints.push({
          stepIndex,
          content,
          chars: content.length,
          startMs: stepStartMs,
          endMs: defaultEndMs,
        });
        break;
      }

      case 'SYSTEM_MESSAGE': {
        events.push({
          stepIndex,
          kind: 'system_message',
          content: step.content ?? '',
          mediaCount: Array.isArray(step.media) ? step.media.length : undefined,
          timestampMs: stepStartMs,
        });
        break;
      }

      case 'ERROR_MESSAGE': {
        events.push({
          stepIndex,
          kind: 'error',
          content: step.content ?? step.error ?? 'Unknown error',
          error: step.error ?? step.content,
          timestampMs: stepStartMs,
        });
        break;
      }

      default: {
        // GENERIC / tool result step: match 1-to-1 with FIFO pendingToolQueue
        const matchedCall = pendingToolQueue.shift();
        const toolName = matchedCall?.name ?? `tool-step-${stepIndex}`;
        const rawContent = step.content ?? '';
        const { body, createdAtMs, completedAtMs } = extractToolTimingAndBody(rawContent);

        const actualStartMs = createdAtMs ?? stepStartMs;
        const actualEndMs =
          completedAtMs && completedAtMs >= actualStartMs
            ? Math.max(actualStartMs + 1, completedAtMs)
            : defaultEndMs;

        const maxChars = isSkillDocRead(toolName, matchedCall?.args)
          ? config.max_skill_doc_chars
          : config.max_tool_output_chars;
        const { text: output, originalChars, truncated } = truncateText(body, maxChars);

        const exitMatch = toolName === 'run_command' ? EXIT_CODE_RE.exec(body) : null;
        const exitCode = exitMatch?.[1] ? Number.parseInt(exitMatch[1], 10) : undefined;
        const hasError =
          Boolean(step.error) ||
          step.status === 'ERROR' ||
          (exitCode !== undefined && exitCode !== 0);

        toolCalls.push({
          stepIndex,
          id: matchedCall?.id,
          name: toolName,
          displayName: toolName,
          kind: 'standard',
          args: matchedCall?.args,
          output,
          originalChars,
          truncated,
          status: step.status,
          error: step.error ?? (hasError && exitCode !== undefined ? `Command exited with code ${exitCode}` : undefined),
          exitCode,
          mediaCount: Array.isArray(step.media) && step.media.length > 0 ? step.media.length : undefined,
          startMs: actualStartMs,
          endMs: actualEndMs,
        });

        conversationHistory.push({
          role: 'tool',
          name: toolName,
          tool_call_id: matchedCall?.id,
          content: output,
        });
        break;
      }
    }
  }

  if (!userInput && hookPayload.lastUserInput) {
    const parsedFallback = cleanUserInput(hookPayload.lastUserInput);
    userInput = parsedFallback.clean;
    for (const s of parsedFallback.mentionedSkills) mentionedSkills.add(s);
    for (const c of parsedFallback.slashCommands) slashCommands.add(c);
  }

  const lastGenWithContent = [...generations].reverse().find((g) => Boolean(g.content?.trim()));
  const lastTool = toolCalls[toolCalls.length - 1];
  const finalOutput =
    lastGenWithContent?.content ??
    (lastTool ? `[${lastTool.displayName}] ${lastTool.output ?? ''}`.trim() : undefined);

  const lastStepIndex = steps[steps.length - 1]?.step_index ?? turnStartStep;

  return {
    conversationId: hookPayload.conversationId,
    turnStartStep,
    lastStepIndex,
    traceName: makeTraceName(userInput),
    userInput,
    rawUserInput,
    mentionedSkills: Array.from(mentionedSkills),
    slashCommands: Array.from(slashCommands),
    surface: detectSurface(resolvedPath ?? hookPayload.transcriptPath),
    workspacePath: resolveWorkspacePath(hookPayload),
    transcriptPath: resolvedPath ?? hookPayload.transcriptPath,
    startMs: turnStartMs,
    endMs: turnEndMs,
    generations,
    toolCalls,
    checkpoints,
    events,
    finalOutput,
    terminationReason: hookPayload.terminationReason,
    error: hookPayload.error,
    executionNum: hookPayload.executionNum,
    continuationActive: hookPayload.continuationActive,
    fullyIdle: hookPayload.fullyIdle,
    tags: [],
    metadata: {},
  };
}

export class AntigravityTranscriptAdapter implements TranscriptAdapter {
  async parseTurns(
    hookPayload: HookPayload,
    afterStepIndex: number,
    config: PluginConfig,
  ): Promise<ParsedTranscriptResult> {
    const resolvedPath = resolveTranscriptPath(hookPayload.transcriptPath);
    if (!resolvedPath) {
      // Handle USER_CANCELED / ERROR with no transcript file yet
      if (hookPayload.lastUserInput || hookPayload.terminationReason) {
        const emptyTurn = buildCanonicalTurn(
          Math.max(0, afterStepIndex + 1),
          [],
          hookPayload,
          undefined,
          config,
        );
        return {
          turns: [emptyTurn],
          lastValidStepIndex: afterStepIndex,
          resolvedTranscriptPath: undefined,
        };
      }
      return { turns: [], lastValidStepIndex: afterStepIndex, resolvedTranscriptPath: undefined };
    }

    const { steps, lastValidStepIndex } = await readTranscriptSteps(resolvedPath);
    const newSteps = steps.filter((s) => (s.step_index ?? -1) > afterStepIndex);

    if (newSteps.length === 0) {
      if (
        hookPayload.terminationReason === 'USER_CANCELED' ||
        hookPayload.terminationReason === 'ERROR'
      ) {
        const canceledTurn = buildCanonicalTurn(
          Math.max(0, lastValidStepIndex + 1),
          [],
          hookPayload,
          resolvedPath,
          config,
        );
        return {
          turns: [canceledTurn],
          lastValidStepIndex: Math.max(afterStepIndex, lastValidStepIndex),
          resolvedTranscriptPath: resolvedPath,
        };
      }
      return {
        turns: [],
        lastValidStepIndex: Math.max(afterStepIndex, lastValidStepIndex),
        resolvedTranscriptPath: resolvedPath,
      };
    }

    // Group all steps into full turns so continued turns preserve their original USER_INPUT,
    // turnStartStep (deterministic traceId), ChatML history, and FIFO tool_calls matching.
    const allGroups = groupStepsIntoTurns(steps, 0);
    const activeGroups = allGroups.filter((g) =>
      g.steps.some((s) => (s.step_index ?? -1) > afterStepIndex),
    );
    const turns = activeGroups.map((g) =>
      buildCanonicalTurn(g.turnStartStep, g.steps, hookPayload, resolvedPath, config),
    );

    return {
      turns,
      lastValidStepIndex: Math.max(afterStepIndex, lastValidStepIndex),
      resolvedTranscriptPath: resolvedPath,
    };
  }
}
