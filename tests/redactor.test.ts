import { describe, expect, it } from 'vitest';
import { SecretRedactor } from '../src/redaction/redactor.js';
import type { CanonicalTurn } from '../src/domain/ir.js';

describe('SecretRedactor', () => {
  it('masks all built-in secret patterns and custom rules across nested turn fields', () => {
    const redactor = new SecretRedactor(true, [
      { pattern: 'CORP_SECRET_[0-9]+', replacement: '[REDACTED_CORP]' },
    ]);

    const sampleText = [
      'sk-lf-1234567890abcdef',
      'sk-proj-abcdefghijklmnopqrstuvwxyz',
      'ghp_123456789012345678901234',
      'github_pat_123456789012345678901234',
      'AIzaSyDummyGoogleApiKey1234567890',
      'AKIAIOSFODNN7EXAMPLE',
      'xoxb-1234567890-abcdef',
      'Bearer my-secret-bearer-token',
      'https://admin:superpass@db.internal.local/pg',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'DB_PASSWORD=mysecretpass',
      'CORP_SECRET_9988',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const turn: CanonicalTurn = {
      conversationId: 'c1',
      turnStartStep: 0,
      lastStepIndex: 1,
      traceName: 'Test sk-lf-1234567890abcdef',
      userInput: sampleText,
      mentionedSkills: [],
      slashCommands: [],
      surface: 'antigravity-app',
      startMs: 1000,
      endMs: 2000,
      generations: [
        {
          stepIndex: 1,
          startMs: 1000,
          endMs: 2000,
          input: [{ role: 'user', content: 'AIzaSyDummyGoogleApiKey1234567890' }],
          thinking: 'Token is ghp_123456789012345678901234',
          content: 'Done',
        },
      ],
      toolCalls: [
        {
          stepIndex: 2,
          name: 'run_command',
          displayName: 'run_command',
          kind: 'standard',
          originalChars: 20,
          truncated: false,
          startMs: 1100,
          endMs: 1200,
          output: 'API_KEY=supersecret123',
        },
      ],
      checkpoints: [],
      events: [],
      tags: [],
      metadata: {},
    };

    const redacted = redactor.redactTurn(turn);
    expect(redacted.traceName).not.toContain('sk-lf-1234567890abcdef');
    expect(redacted.userInput).not.toContain('sk-lf-1234567890abcdef');
    expect(redacted.userInput).not.toContain('sk-proj-');
    expect(redacted.userInput).not.toContain('ghp_123456789012345678901234');
    expect(redacted.userInput).not.toContain('github_pat_');
    expect(redacted.userInput).not.toContain('AIzaSyDummyGoogleApiKey1234567890');
    expect(redacted.userInput).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(redacted.userInput).not.toContain('xoxb-1234567890-abcdef');
    expect(redacted.userInput).not.toContain('my-secret-bearer-token');
    expect(redacted.userInput).not.toContain('superpass');
    expect(redacted.userInput).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted.userInput).not.toContain('mysecretpass');
    expect(redacted.userInput).not.toContain('CORP_SECRET_9988');
    expect(redacted.userInput).not.toContain('MIIEpAIBAAKCAQEA');

    expect(redacted.generations[0]?.thinking).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(redacted.toolCalls[0]?.output).toContain('[REDACTED_ENV_SECRET]');
  });
});
