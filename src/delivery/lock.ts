import fs from 'node:fs';
import path from 'node:path';

export interface LockOptions {
  timeoutMs?: number;
  staleTtlMs?: number;
  pollMs?: number;
}

interface LockPayload {
  pid: number;
  createdAt: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists but belongs to another user
    return code === 'EPERM';
  }
}

function tryBreakStaleLock(lockPath: string, staleTtlMs: number): boolean {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    const ageMs = Date.now() - (parsed.createdAt ?? 0);
    const pidDead = parsed.pid !== undefined && !isPidAlive(parsed.pid);
    if (pidDead || ageMs > staleTtlMs) {
      fs.rmSync(lockPath, { force: true });
      return true;
    }
  } catch {
    // If lock file disappeared or is unreadable, check mtime
    try {
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs > staleTtlMs) {
        fs.rmSync(lockPath, { force: true });
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  options: LockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const staleTtlMs = options.staleTtlMs ?? 120_000;
  const pollMs = options.pollMs ?? 50;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const payload: LockPayload = { pid: process.pid, createdAt: Date.now() };
        fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }
      if (tryBreakStaleLock(lockPath, staleTtlMs)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring lock: ${lockPath}`);
      }
      await sleep(pollMs);
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      fs.rmSync(lockPath, { force: true });
    }
  }
}
