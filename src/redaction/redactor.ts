import type { CustomRedactionRuleSchema } from '../config/schema.js';
import type { Redactor } from '../domain/interfaces.js';
import type { CanonicalTurn } from '../domain/ir.js';
import type { z } from 'zod';

type CustomRule = z.infer<typeof CustomRedactionRuleSchema>;

interface CompiledRule {
  regex: RegExp;
  replacement: string;
}

const BUILTIN_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  { pattern: /\bsk-lf-[A-Za-z0-9\-_]{10,}\b/g, replacement: '[REDACTED_LANGFUSE_SECRET]' },
  { pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9\-_]{16,}\b/g, replacement: '[REDACTED_SECRET_KEY]' },
  { pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\bAIza[0-9A-Za-z\-_]{25,}\b/g, replacement: '[REDACTED_GOOGLE_API_KEY]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_ACCESS_KEY]' },
  { pattern: /\bxox[bp]-[0-9A-Za-z\-]{10,}\b/g, replacement: '[REDACTED_SLACK_TOKEN]' },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  {
    pattern: /((?:Bearer|Basic)\s+)[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: '$1[REDACTED_AUTH_TOKEN]',
  },
  {
    pattern: /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    replacement: '$1[REDACTED_CREDENTIALS]@',
  },
  {
    pattern: /(\b[A-Z0-9_]*(?:API_KEY|PASSWORD|PASSWD|TOKEN|SECRET)[A-Z0-9_]*\s*[=:]\s*)(['"]?)([^\s'"]{4,})\2/gi,
    replacement: '$1$2[REDACTED_ENV_SECRET]$2',
  },
];

export class SecretRedactor implements Redactor {
  private readonly enabled: boolean;
  private readonly rules: CompiledRule[];

  constructor(enabled = true, customPatterns: CustomRule[] = []) {
    this.enabled = enabled;
    this.rules = BUILTIN_PATTERNS.map((p) => ({
      regex: new RegExp(p.pattern.source, p.pattern.flags),
      replacement: p.replacement,
    }));

    for (const custom of customPatterns) {
      try {
        this.rules.push({
          regex: new RegExp(custom.pattern, 'g'),
          replacement: custom.replacement ?? '[REDACTED_CUSTOM]',
        });
      } catch {
        // Ignore invalid user regex rather than crashing export
      }
    }
  }

  redactString(input: string): string {
    if (!this.enabled || !input) return input;
    let out = input;
    for (const rule of this.rules) {
      rule.regex.lastIndex = 0;
      out = out.replace(rule.regex, rule.replacement);
    }
    return out;
  }

  redactValue<T>(value: T): T {
    if (!this.enabled || value === null || value === undefined) return value;
    if (typeof value === 'string') {
      return this.redactString(value) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item)) as T;
    }
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.redactValue(v);
      }
      return out as T;
    }
    return value;
  }

  redactTurn(turn: CanonicalTurn): CanonicalTurn {
    if (!this.enabled) return turn;
    return {
      ...turn,
      traceName: this.redactString(turn.traceName),
      userInput: this.redactString(turn.userInput),
      rawUserInput: turn.rawUserInput ? this.redactString(turn.rawUserInput) : undefined,
      finalOutput: turn.finalOutput ? this.redactString(turn.finalOutput) : undefined,
      error: turn.error ? this.redactString(turn.error) : undefined,
      generations: turn.generations.map((g) => ({
        ...g,
        input: this.redactValue(g.input),
        thinking: g.thinking ? this.redactString(g.thinking) : undefined,
        toolCalls: g.toolCalls ? this.redactValue(g.toolCalls) : undefined,
        content: g.content ? this.redactString(g.content) : undefined,
      })),
      toolCalls: turn.toolCalls.map((tc) => ({
        ...tc,
        args: tc.args ? this.redactValue(tc.args) : undefined,
        output: tc.output ? this.redactString(tc.output) : undefined,
        error: tc.error ? this.redactString(tc.error) : undefined,
        subagentRef: tc.subagentRef
          ? {
              ...tc.subagentRef,
              prompt: tc.subagentRef.prompt
                ? this.redactString(tc.subagentRef.prompt)
                : undefined,
              childTurn: tc.subagentRef.childTurn
                ? this.redactTurn(tc.subagentRef.childTurn)
                : undefined,
            }
          : undefined,
      })),
      checkpoints: turn.checkpoints.map((cp) => ({
        ...cp,
        content: this.redactString(cp.content),
      })),
      events: turn.events.map((ev) => ({
        ...ev,
        content: this.redactString(ev.content),
        error: ev.error ? this.redactString(ev.error) : undefined,
      })),
      metadata: this.redactValue(turn.metadata),
    };
  }
}
