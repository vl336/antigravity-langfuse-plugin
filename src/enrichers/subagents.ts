import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Enricher, EnricherContext } from '../domain/interfaces.js';
import type { CanonicalTurn } from '../domain/ir.js';

const CONVERSATION_UUID_RE =
  /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

export function extractSubagentConversationId(output?: string): string | undefined {
  if (!output) return undefined;
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>;
    if (typeof parsed.conversationId === 'string') return parsed.conversationId;
    if (typeof parsed.conversation_id === 'string') return parsed.conversation_id;
  } catch {
    // Fallback to regex extraction from text output
  }
  const match = CONVERSATION_UUID_RE.exec(output);
  return match?.[1];
}

export function resolveChildTranscriptPath(
  childConvId: string,
  parentTranscriptPath?: string,
): string | undefined {
  const candidates: string[] = [];

  if (parentTranscriptPath) {
    // Typical layout: <root>/<parentConvId>/.system_generated/logs/transcript_full.jsonl
    const norm = path.resolve(parentTranscriptPath);
    const logsDir = path.dirname(norm);
    const sysDir = path.dirname(logsDir);
    const parentConvDir = path.dirname(sysDir);
    const brainRoot = path.dirname(parentConvDir);
    candidates.push(
      path.join(brainRoot, childConvId, '.system_generated', 'logs', 'transcript_full.jsonl'),
      path.join(brainRoot, childConvId, '.system_generated', 'logs', 'transcript.jsonl'),
      path.join(brainRoot, `${childConvId}.jsonl`),
    );
  }

  const homeBrain = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', childConvId);
  candidates.push(
    path.join(homeBrain, '.system_generated', 'logs', 'transcript_full.jsonl'),
    path.join(homeBrain, '.system_generated', 'logs', 'transcript.jsonl'),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export class SubagentsEnricher implements Enricher {
  readonly name = 'subagents';

  constructor(private readonly runPipelineOnChild?: (turn: CanonicalTurn, ctx: EnricherContext) => Promise<void>) {}

  async enrich(turn: CanonicalTurn, ctx: EnricherContext): Promise<void> {
    if (!ctx.config.trace_subagents) return;

    let hasSubagent = Boolean(turn.isSubagent);
    if (turn.isSubagent) {
      turn.tags.push('subagent');
      if (turn.subagentType) {
        turn.tags.push(`subagent:${turn.subagentType}`);
      }
    }

    for (const tc of turn.toolCalls) {
      if (tc.name !== 'invoke_subagent') continue;
      hasSubagent = true;

      const typeName = typeof tc.args?.TypeName === 'string' ? tc.args.TypeName : undefined;
      const role = typeof tc.args?.Role === 'string' ? tc.args.Role : undefined;
      const prompt = typeof tc.args?.Prompt === 'string' ? tc.args.Prompt : undefined;
      const model = typeof tc.args?.Model === 'string' ? tc.args.Model : undefined;
      const workspace = typeof tc.args?.Workspace === 'string' ? tc.args.Workspace : undefined;
      const childConvId = extractSubagentConversationId(tc.output);

      tc.kind = 'subagent';
      tc.displayName = role ? `invoke_subagent:${role}` : 'invoke_subagent';
      tc.subagentRef = {
        childConversationId: childConvId,
        typeName,
        role,
        prompt,
        model,
        workspace,
      };

      if (typeName) {
        turn.tags.push(`subagent:${typeName}`);
      }

      if (childConvId && !ctx.visitedConversations.has(childConvId)) {
        ctx.visitedConversations.add(childConvId);
        const childTranscriptPath = resolveChildTranscriptPath(childConvId, turn.transcriptPath);
        if (childTranscriptPath) {
          const parsed = await ctx.transcriptAdapter.parseTurns(
            {
              conversationId: childConvId,
              transcriptPath: childTranscriptPath,
              cwd: turn.workspacePath,
              lastUserInput: prompt,
            },
            -1,
            ctx.config,
          );
          const childTurn = parsed.turns[0];
          if (childTurn) {
            childTurn.isSubagent = true;
            childTurn.subagentRole = role;
            childTurn.subagentType = typeName;
            childTurn.parentConversationId = turn.conversationId;
            childTurn.traceName = role
              ? `Antigravity Subagent Turn (${role})`
              : 'Antigravity Subagent Turn';
            if (this.runPipelineOnChild) {
              await this.runPipelineOnChild(childTurn, ctx);
            }
            tc.subagentRef.childTurn = childTurn;
          }
        }
      }
    }

    if (hasSubagent && !turn.tags.includes('subagent')) {
      turn.tags.push('subagent');
    }
  }
}
