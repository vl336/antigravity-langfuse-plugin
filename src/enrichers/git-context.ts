import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Enricher, EnricherContext } from '../domain/interfaces.js';
import type { CanonicalTurn } from '../domain/ir.js';

const execFileAsync = promisify(execFile);

async function runGit(args: string[], cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 1500,
      windowsHide: true,
    });
    const trimmed = stdout.trim();
    return trimmed || undefined;
  } catch {
    return undefined;
  }
}

export class GitContextEnricher implements Enricher {
  readonly name = 'git-context';

  async enrich(turn: CanonicalTurn, ctx: EnricherContext): Promise<void> {
    const wsPath = turn.workspacePath;
    let gitEmail: string | undefined;

    if (wsPath) {
      const [topLevel, branch, email] = await Promise.all([
        runGit(['rev-parse', '--show-toplevel'], wsPath),
        runGit(['rev-parse', '--abbrev-ref', 'HEAD'], wsPath),
        ctx.config.user_id_strategy === 'git_email_or_os' && !ctx.config.user_id
          ? runGit(['config', 'user.email'], wsPath)
          : Promise.resolve(undefined),
      ]);

      if (topLevel) {
        turn.gitRepo = path.basename(topLevel);
      }
      if (branch) {
        turn.gitBranch = branch;
      }
      gitEmail = email;

      const wsTagName = (turn.gitRepo || path.basename(wsPath)).replace(/[^a-zA-Z0-9._-]/g, '-');
      if (wsTagName) {
        turn.tags.push(`workspace:${wsTagName}`);
      }
    }

    if (ctx.config.user_id) {
      turn.userId = ctx.config.user_id;
    } else if (ctx.config.user_id_strategy === 'git_email_or_os') {
      turn.userId = gitEmail || os.userInfo().username;
    } else if (ctx.config.user_id_strategy === 'os') {
      turn.userId = os.userInfo().username;
    }
  }
}
