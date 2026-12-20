import type { Enricher, EnricherContext } from '../domain/interfaces.js';
import type { CanonicalTurn } from '../domain/ir.js';
import { GitContextEnricher } from './git-context.js';
import { McpEnricher } from './mcp.js';
import { ModelNormalizerEnricher } from './model-normalizer.js';
import { SkillsEnricher } from './skills.js';
import { SubagentsEnricher } from './subagents.js';

const ABNORMAL_TERMINATIONS = new Set([
  'ERROR',
  'USER_CANCELED',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'TERMINAL_CUSTOM_HOOK',
]);

export function applyBaseAttributes(turn: CanonicalTurn, ctx: EnricherContext): void {
  turn.tags.push('antigravity');
  if (turn.surface !== 'unknown') {
    const shortSurface = turn.surface.replace(/^antigravity-/, '');
    turn.tags.push(`surface:${shortSurface}`);
  }
  if (turn.checkpoints.length > 0) {
    turn.tags.push('compacted');
  }
  if (turn.terminationReason && ABNORMAL_TERMINATIONS.has(turn.terminationReason)) {
    turn.tags.push(`termination:${turn.terminationReason.toLowerCase()}`);
  }
  for (const cfgTag of ctx.config.tags) {
    turn.tags.push(cfgTag);
  }
  turn.tags = Array.from(new Set(turn.tags));

  const meta: Record<string, string> = {
    'ag.conversation_id': turn.conversationId,
    'ag.turn_start_step': String(turn.turnStartStep),
    'ag.surface': turn.surface,
    'ag.tool_call_count': String(turn.toolCalls.length),
    'ag.generation_count': String(turn.generations.length),
    'ag.plugin_version': ctx.pluginVersion,
  };
  if (turn.workspacePath) meta['ag.workspace_path'] = turn.workspacePath;
  if (turn.gitRepo) meta['ag.git_repo'] = turn.gitRepo;
  if (turn.gitBranch) meta['ag.git_branch'] = turn.gitBranch;
  if (turn.terminationReason) meta['ag.termination_reason'] = turn.terminationReason;
  if (turn.executionNum !== undefined) meta['ag.execution_num'] = String(turn.executionNum);
  if (turn.continuationActive !== undefined) {
    meta['ag.continuation_active'] = String(turn.continuationActive);
  }
  if (turn.fullyIdle !== undefined) meta['ag.fully_idle'] = String(turn.fullyIdle);
  if (turn.isSubagent) {
    meta['ag.is_subagent'] = 'true';
    if (turn.subagentRole) meta['ag.subagent_role'] = turn.subagentRole;
    if (turn.subagentType) meta['ag.subagent_type'] = turn.subagentType;
    if (turn.parentConversationId) meta['ag.parent_conversation_id'] = turn.parentConversationId;
  }

  turn.metadata = {
    ...ctx.config.metadata,
    ...meta,
    ...turn.metadata,
  };
}

export async function runEnricherPipeline(
  turn: CanonicalTurn,
  ctx: EnricherContext,
): Promise<CanonicalTurn> {
  const enrichers: Enricher[] = [
    new ModelNormalizerEnricher(),
    new SkillsEnricher(),
    new McpEnricher(),
    new GitContextEnricher(),
    new SubagentsEnricher(async (childTurn, childCtx) => {
      await runEnricherPipeline(childTurn, childCtx);
    }),
  ];

  for (const enricher of enrichers) {
    await enricher.enrich(turn, ctx);
  }
  applyBaseAttributes(turn, ctx);
  return turn;
}
