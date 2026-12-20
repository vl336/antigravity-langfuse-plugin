import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HookPayload } from '../../src/domain/ir.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

export function readHookCommand(eventName: 'SessionStart' | 'Stop'): string {
  const hooksRaw = fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8');
  const hooks = JSON.parse(hooksRaw) as Record<
    string,
    Record<string, Array<{ command?: string }>>
  >;
  const cmd = hooks['antigravity-langfuse']?.[eventName]?.[0]?.command;
  if (!cmd) {
    throw new Error(`Missing ${eventName} command in hooks.json`);
  }
  return cmd;
}

export async function invokeAntigravityHook(
  eventName: 'SessionStart' | 'Stop',
  payload: HookPayload,
  env: Record<string, string | undefined>,
): Promise<{ status: number | null; stdout: string; stderr: string; parsedStdout: unknown }> {
  const cmd = readHookCommand(eventName);
  const fullPayload: HookPayload = {
    ...payload,
    hookEventName: eventName,
  };

  return await new Promise((resolve, reject) => {
    const child = spawn(cmd, {
      cwd: REPO_ROOT,
      shell: true,
      env: { ...process.env, ...env },
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', reject);
    child.on('close', (status) => {
      let parsedStdout: unknown = null;
      try {
        parsedStdout = JSON.parse(stdout.trim() || '{}');
      } catch {
        parsedStdout = stdout;
      }
      resolve({ status, stdout, stderr, parsedStdout });
    });

    child.stdin.write(JSON.stringify(fullPayload));
    child.stdin.end();
  });
}

export async function runPluginCli(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'index.mjs'), ...args],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        windowsHide: true,
      },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}
