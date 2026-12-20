import type { PluginConfig } from '../config/schema.js';
import type { CanonicalTurn, HookPayload } from './ir.js';

export interface ParsedTranscriptResult {
  turns: CanonicalTurn[];
  lastValidStepIndex: number;
  resolvedTranscriptPath?: string;
}

export interface TranscriptAdapter {
  parseTurns(
    hookPayload: HookPayload,
    afterStepIndex: number,
    config: PluginConfig,
  ): Promise<ParsedTranscriptResult>;
}

export interface EnricherContext {
  config: PluginConfig;
  pluginDataDir: string;
  pluginVersion: string;
  hookPayload: HookPayload;
  transcriptAdapter: TranscriptAdapter;
  visitedConversations: Set<string>;
}

export interface Enricher {
  readonly name: string;
  enrich(turn: CanonicalTurn, ctx: EnricherContext): Promise<void> | void;
}

export interface Redactor {
  redactTurn(turn: CanonicalTurn): CanonicalTurn;
  redactString(input: string): string;
}

export interface ExportOutcome {
  ok: boolean;
  statusCode?: number;
  retryable: boolean;
  authError: boolean;
  badPayload: boolean;
  errorMessage?: string;
  exportedCount: number;
}

export interface TraceExporter {
  exportTurn(turn: CanonicalTurn): Promise<ExportOutcome>;
  shutdown(): Promise<void>;
}
