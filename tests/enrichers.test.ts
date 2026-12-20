import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AntigravityTranscriptAdapter } from '../src/adapter/antigravity-transcript.js';
import { ConfigSchema } from '../src/config/schema.js';
import { runEnricherPipeline } from '../src/enrichers/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('enrichers pipeline', () => {
  it('normalizes model effort suffixes, enriches skills, MCP, and recursive subagents', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lf-enr-'));
    tempDirs.push(root);

    const parentId = '11111111-1111-1111-1111-111111111111';
    const childId = '22222222-2222-2222-2222-222222222222';

    const parentDir = path.join(root, parentId, '.system_generated', 'logs');
    const childDir = path.join(root, childId, '.system_generated', 'logs');
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(childDir, { recursive: true });

    const parentTranscript = path.join(parentDir, 'transcript_full.jsonl');
    const childTranscript = path.join(childDir, 'transcript_full.jsonl');

    fs.writeFileSync(
      childTranscript,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-10T10:00:02Z',
          content: '<USER_REQUEST>\nFind auth files\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-10T10:00:03Z',
          model: 'gemini-4-flash-low',
          input_tokens: 200,
          output_tokens: 30,
          content: 'Found auth.ts',
        }),
      ].join('\n'),
    );

    fs.writeFileSync(
      parentTranscript,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-10T10:00:00Z',
          content: '<USER_REQUEST>\nInspect project\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-10T10:00:01Z',
          model: 'gemini-4-hydrogen-high',
          input_tokens: 500,
          output_tokens: 50,
          tool_calls: [
            {
              id: 't1',
              name: 'read_file',
              args: { Path: '/repo/skills/my-skill/SKILL.md' },
            },
            {
              id: 't2',
              name: 'call_mcp_tool',
              args: { ServerName: 'langfuse', ToolName: 'listPrompts', Arguments: {} },
            },
            {
              id: 't3',
              name: 'invoke_subagent',
              args: { TypeName: 'research', Role: 'Codebase Researcher', Prompt: 'Find auth files' },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          created_at: '2026-12-10T10:00:01Z',
          content: '# My Skill',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          created_at: '2026-12-10T10:00:01Z',
          content: '{"prompts":[]}',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'GENERIC',
          created_at: '2026-12-10T10:00:05Z',
          content: `Subagent finished. conversationId: ${childId}`,
        }),
      ].join('\n'),
    );

    const adapter = new AntigravityTranscriptAdapter();
    const config = ConfigSchema.parse({ user_id: 'tester@example.com' });
    const hookPayload = {
      conversationId: parentId,
      transcriptPath: parentTranscript,
      cwd: root,
    };

    const parsed = await adapter.parseTurns(hookPayload, -1, config);
    const turn = await runEnricherPipeline(parsed.turns[0]!, {
      config,
      pluginDataDir: root,
      pluginVersion: '0.1.0',
      hookPayload,
      transcriptAdapter: adapter,
      visitedConversations: new Set([parentId]),
    });

    expect(turn.userId).toBe('tester@example.com');
    expect(turn.generations[0]?.model).toBe('gemini-4-hydrogen');
    expect(turn.generations[0]?.reasoningEffort).toBe('high');

    expect(turn.toolCalls[0]?.kind).toBe('skill');
    expect(turn.toolCalls[0]?.skillName).toBe('my-skill');

    expect(turn.toolCalls[1]?.kind).toBe('mcp');
    expect(turn.toolCalls[1]?.displayName).toBe('mcp:langfuse/listPrompts');

    expect(turn.toolCalls[2]?.kind).toBe('subagent');
    expect(turn.toolCalls[2]?.subagentRef?.childConversationId).toBe(childId);
    const childTurn = turn.toolCalls[2]?.subagentRef?.childTurn;
    expect(childTurn).toBeDefined();
    expect(childTurn?.isSubagent).toBe(true);
    expect(childTurn?.generations[0]?.model).toBe('gemini-4-flash');
    expect(childTurn?.generations[0]?.reasoningEffort).toBe('low');

    expect(turn.tags).toContain('skill:my-skill');
    expect(turn.tags).toContain('mcp:langfuse');
    expect(turn.tags).toContain('subagent');
    expect(turn.tags).toContain('subagent:research');
  });
});
