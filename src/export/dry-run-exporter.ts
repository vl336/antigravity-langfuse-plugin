import type { ExportOutcome, TraceExporter } from '../domain/interfaces.js';
import type { CanonicalTurn } from '../domain/ir.js';

export class DryRunTraceExporter implements TraceExporter {
  readonly exportedTurns: CanonicalTurn[] = [];

  async exportTurn(turn: CanonicalTurn): Promise<ExportOutcome> {
    this.exportedTurns.push(turn);
    return {
      ok: true,
      statusCode: 200,
      retryable: false,
      authError: false,
      badPayload: false,
      exportedCount: 1,
    };
  }

  async shutdown(): Promise<void> {
    // no-op
  }
}
