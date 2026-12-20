import path from 'node:path';
import type { Enricher } from '../domain/interfaces.js';
import type { CanonicalTurn } from '../domain/ir.js';

function extractSkillNameFromPath(filePath: string): string | undefined {
  const norm = filePath.replace(/\\/g, '/');
  if (!norm.toLowerCase().endsWith('/skill.md')) {
    return undefined;
  }
  const parentDir = path.posix.basename(path.posix.dirname(norm));
  return parentDir && parentDir !== '.' && parentDir !== '/' ? parentDir : undefined;
}

export class SkillsEnricher implements Enricher {
  readonly name = 'skills';

  enrich(turn: CanonicalTurn): void {
    const skills = new Set<string>(turn.mentionedSkills);

    for (const tc of turn.toolCalls) {
      if (tc.name !== 'read_file' && tc.name !== 'view_file') continue;
      const rawPath =
        typeof tc.args?.Path === 'string'
          ? tc.args.Path
          : typeof tc.args?.path === 'string'
            ? tc.args.path
            : typeof tc.args?.AbsolutePath === 'string'
              ? tc.args.AbsolutePath
              : typeof tc.args?.file_path === 'string'
                ? tc.args.file_path
                : undefined;
      if (!rawPath) continue;

      const skillName = extractSkillNameFromPath(rawPath);
      if (skillName) {
        tc.kind = 'skill';
        tc.skillName = skillName;
        tc.skillPath = rawPath.replace(/\\/g, '/');
        skills.add(skillName);
      }
    }

    if (skills.size > 0) {
      const sorted = Array.from(skills).sort();
      for (const s of sorted) {
        turn.tags.push(`skill:${s}`);
      }
      turn.metadata['ag.skills'] = sorted.join(',');
    }
  }
}
