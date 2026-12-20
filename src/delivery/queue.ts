import fs from 'node:fs';
import path from 'node:path';
import type { HookPayload } from '../domain/ir.js';

export interface QueueItem {
  conversationId: string;
  hookPayload: HookPayload;
  attempts: number;
  firstQueuedAt: number;
  nextRetryAt: number;
  lastError?: string;
  lastStatusCode?: number;
}

export interface DlqItem extends QueueItem {
  failedAt: number;
  reason: string;
}

function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export class DeliveryQueue {
  readonly queueDir: string;
  readonly dlqDir: string;

  constructor(pluginDataDir: string) {
    this.queueDir = path.join(pluginDataDir, 'queue');
    this.dlqDir = path.join(pluginDataDir, 'dlq');
  }

  private itemPath(conversationId: string): string {
    return path.join(this.queueDir, `${safeId(conversationId)}.json`);
  }

  /**
   * Coalesce a hook payload into queue/<convId>.json (1 file per conversation).
   */
  enqueue(hookPayload: HookPayload, nowMs = Date.now()): QueueItem {
    const p = this.itemPath(hookPayload.conversationId);
    let existing: QueueItem | null = null;
    try {
      if (fs.existsSync(p)) {
        existing = JSON.parse(fs.readFileSync(p, 'utf8')) as QueueItem;
      }
    } catch {
      existing = null;
    }

    const item: QueueItem = {
      conversationId: hookPayload.conversationId,
      hookPayload,
      attempts: existing?.attempts ?? 0,
      firstQueuedAt: existing?.firstQueuedAt ?? nowMs,
      nextRetryAt: nowMs, // New activity should be attempted immediately
      lastError: existing?.lastError,
      lastStatusCode: existing?.lastStatusCode,
    };

    atomicWriteJson(p, item);
    return item;
  }

  listItems(): QueueItem[] {
    if (!fs.existsSync(this.queueDir)) return [];
    const items: QueueItem[] = [];
    for (const entry of fs.readdirSync(this.queueDir)) {
      if (!entry.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(this.queueDir, entry), 'utf8'),
        ) as QueueItem;
        if (parsed?.conversationId) items.push(parsed);
      } catch {
        // Ignore corrupted queue file
      }
    }
    items.sort((a, b) => a.firstQueuedAt - b.firstQueuedAt);
    return items;
  }

  markRetry(
    item: QueueItem,
    backoffSeconds: number[],
    errorMessage?: string,
    statusCode?: number,
    nowMs = Date.now(),
  ): QueueItem {
    const attempts = item.attempts + 1;
    const idx = Math.min(attempts - 1, Math.max(0, backoffSeconds.length - 1));
    const delaySec = backoffSeconds[idx] ?? 300;
    const updated: QueueItem = {
      ...item,
      attempts,
      nextRetryAt: nowMs + delaySec * 1000,
      lastError: errorMessage,
      lastStatusCode: statusCode,
    };
    atomicWriteJson(this.itemPath(item.conversationId), updated);
    return updated;
  }

  remove(conversationId: string): void {
    fs.rmSync(this.itemPath(conversationId), { force: true });
  }

  moveToDlq(item: QueueItem, reason: string, nowMs = Date.now()): void {
    const dlqItem: DlqItem = {
      ...item,
      failedAt: nowMs,
      reason,
    };
    const dlqPath = path.join(this.dlqDir, `${safeId(item.conversationId)}-${nowMs}.json`);
    atomicWriteJson(dlqPath, dlqItem);
    this.remove(item.conversationId);
    this.enforceDlqQuota();
  }

  listDlq(): Array<{ filePath: string; item: DlqItem }> {
    if (!fs.existsSync(this.dlqDir)) return [];
    const out: Array<{ filePath: string; item: DlqItem }> = [];
    for (const entry of fs.readdirSync(this.dlqDir)) {
      if (!entry.endsWith('.json')) continue;
      const fp = path.join(this.dlqDir, entry);
      try {
        const item = JSON.parse(fs.readFileSync(fp, 'utf8')) as DlqItem;
        out.push({ filePath: fp, item });
      } catch {
        // ignore
      }
    }
    out.sort((a, b) => a.item.failedAt - b.item.failedAt);
    return out;
  }

  replayDlq(): number {
    const entries = this.listDlq();
    let replayed = 0;
    for (const { filePath, item } of entries) {
      this.enqueue(item.hookPayload);
      fs.rmSync(filePath, { force: true });
      replayed++;
    }
    return replayed;
  }

  enforceQueueQuota(maxAgeDays: number, maxBytes: number, nowMs = Date.now()): void {
    if (!fs.existsSync(this.queueDir)) return;
    const maxAgeMs = maxAgeDays * 86_400_000;
    const items = this.listItems();

    // 1. Evict expired items
    const remaining: Array<{ item: QueueItem; size: number }> = [];
    let totalBytes = 0;
    for (const item of items) {
      const p = this.itemPath(item.conversationId);
      if (nowMs - item.firstQueuedAt > maxAgeMs) {
        fs.rmSync(p, { force: true });
        continue;
      }
      try {
        const size = fs.statSync(p).size;
        remaining.push({ item, size });
        totalBytes += size;
      } catch {
        // ignore
      }
    }

    // 2. FIFO eviction if over byte quota
    while (totalBytes > maxBytes && remaining.length > 0) {
      const oldest = remaining.shift()!;
      fs.rmSync(this.itemPath(oldest.item.conversationId), { force: true });
      totalBytes -= oldest.size;
    }
  }

  private enforceDlqQuota(maxFiles = 50, maxBytes = 10 * 1024 * 1024): void {
    const entries = this.listDlq();
    let totalBytes = entries.reduce((acc, e) => {
      try {
        return acc + fs.statSync(e.filePath).size;
      } catch {
        return acc;
      }
    }, 0);

    while ((entries.length > maxFiles || totalBytes > maxBytes) && entries.length > 0) {
      const oldest = entries.shift()!;
      try {
        totalBytes -= fs.statSync(oldest.filePath).size;
      } catch {
        // ignore
      }
      fs.rmSync(oldest.filePath, { force: true });
    }
  }
}
