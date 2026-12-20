import type { Enricher } from '../domain/interfaces.js';
import type { CanonicalTurn } from '../domain/ir.js';

const EFFORT_SUFFIX_RE = /-(low|medium|high|minimal|max)$/i;

export function normalizeModelName(rawModel?: string): {
  model?: string;
  reasoningEffort?: string;
} {
  if (!rawModel) return {};
  const match = EFFORT_SUFFIX_RE.exec(rawModel.trim());
  if (!match) {
    return { model: rawModel.trim() };
  }
  return {
    model: rawModel.trim().slice(0, match.index),
    reasoningEffort: match[1]!.toLowerCase(),
  };
}

export class ModelNormalizerEnricher implements Enricher {
  readonly name = 'model-normalizer';

  enrich(turn: CanonicalTurn): void {
    for (const gen of turn.generations) {
      const raw = gen.rawModel ?? gen.model;
      if (!raw) continue;
      const { model, reasoningEffort } = normalizeModelName(raw);
      gen.rawModel = raw;
      gen.model = model;
      if (reasoningEffort) {
        gen.reasoningEffort = reasoningEffort;
      }
    }
  }
}
