import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AntigravityTranscriptAdapter,
  resolveTranscriptPath,
} from '../src/adapter/antigravity-transcript.js';
import { buildBoundedConversation } from '../src/adapter/chatml.js';
import { ConfigSchema } from '../src/config/schema.js';

const FIXTURES = path.resolve(import.meta.dirname, 'fixtures');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AntigravityTranscriptAdapter', () => {
  it('prefers transcript_full.jsonl over transcript.jsonl', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lf-tr-'));
    tempDirs.push(dir);
    const compact = path.join(dir, 'transcript.jsonl');
    const full = path.join(dir, 'transcript_full.jsonl');
    fs.writeFileSync(compact, '{}');
    fs.writeFileSync(full, '{}');
    expect(resolveTranscriptPath(compact)).toBe(full);
  });

  it('matches 3 parallel tool_calls 1-to-1 via FIFO and parses checkpoints & system messages', async () => {
    const adapter = new AntigravityTranscriptAdapter();
    const config = ConfigSchema.parse({});

    const result = await adapter.parseTurns(
      {
        conversationId: 'conv-1',
        transcriptPath: path.join(FIXTURES, 'parallel-tools.jsonl'),
        cwd: '/repo',
      },
      -1,
      config,
    );

    expect(result.lastValidStepIndex).toBe(7);
    expect(result.turns).toHaveLength(1);
    const turn = result.turns[0]!;
    expect(turn.userInput).toBe('Check git status and read skill');
    expect(turn.mentionedSkills).toEqual(['e2e-ping']);
    expect(turn.generations).toHaveLength(2);
    expect(turn.toolCalls).toHaveLength(3);

    expect(turn.toolCalls[0]?.name).toBe('run_command');
    expect(turn.toolCalls[0]?.exitCode).toBe(0);
    expect(turn.toolCalls[0]!.endMs - turn.toolCalls[0]!.startMs).toBe(2000);

    expect(turn.toolCalls[1]?.name).toBe('read_file');
    expect(turn.toolCalls[1]?.output).toContain('# e2e-ping skill');

    expect(turn.toolCalls[2]?.name).toBe('call_mcp_tool');
    expect(turn.toolCalls[2]?.output).toBe('{"datasets":[]}');

    expect(turn.checkpoints).toHaveLength(1);
    expect(turn.checkpoints[0]?.content).toBe('Compacted summary of previous steps.');

    expect(turn.events).toHaveLength(1);
    expect(turn.events[0]?.kind).toBe('system_message');

    expect(turn.finalOutput).toBe('All checks passed.');
  });

  it('skips malformed trailing JSONL line without advancing watermark past last valid step', async () => {
    const adapter = new AntigravityTranscriptAdapter();
    const config = ConfigSchema.parse({});

    const result = await adapter.parseTurns(
      {
        conversationId: 'conv-2',
        transcriptPath: path.join(FIXTURES, 'truncated-line.jsonl'),
      },
      -1,
      config,
    );

    expect(result.lastValidStepIndex).toBe(1);
    expect(result.turns).toHaveLength(1);
    expect(result.turns[0]?.generations[0]?.content).toBe('Hi there');
  });

  it('creates a turn on USER_CANCELED with 0 new steps', async () => {
    const adapter = new AntigravityTranscriptAdapter();
    const config = ConfigSchema.parse({});

    const result = await adapter.parseTurns(
      {
        conversationId: 'conv-canceled',
        lastUserInput: '<USER_REQUEST>\nDo something\n</USER_REQUEST>',
        terminationReason: 'USER_CANCELED',
      },
      -1,
      config,
    );

    expect(result.turns).toHaveLength(1);
    expect(result.turns[0]?.userInput).toBe('Do something');
    expect(result.turns[0]?.terminationReason).toBe('USER_CANCELED');
  });

  it('preserves original turnStartStep and USER_INPUT on continuation (afterStepIndex >= 0)', async () => {
    const adapter = new AntigravityTranscriptAdapter();
    const config = ConfigSchema.parse({});

    const result = await adapter.parseTurns(
      {
        conversationId: 'conv-cont',
        transcriptPath: path.join(FIXTURES, 'parallel-tools.jsonl'),
      },
      2,
      config,
    );

    expect(result.lastValidStepIndex).toBe(7);
    expect(result.turns).toHaveLength(1);
    expect(result.turns[0]?.turnStartStep).toBe(0);
    expect(result.turns[0]?.userInput).toBe('Check git status and read skill');
    expect(result.turns[0]?.toolCalls[1]?.name).toBe('read_file');
    expect(result.turns[0]?.toolCalls[2]?.name).toBe('call_mcp_tool');
  });

  it('bounds ChatML conversation history to maxHistoryChars', () => {
    const msgs = [
      { role: 'user' as const, content: 'A'.repeat(200) },
      { role: 'assistant' as const, content: 'B'.repeat(200) },
      { role: 'user' as const, content: 'C'.repeat(200) },
    ];
    const bounded = buildBoundedConversation(msgs, 300);
    expect(bounded.length).toBeLessThan(msgs.length);
    expect(bounded[bounded.length - 1]?.content).toBe('C'.repeat(200));
  });
});
