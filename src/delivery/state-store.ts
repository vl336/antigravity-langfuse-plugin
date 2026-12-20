import fs from 'node:fs';
import path from 'node:path';

export interface ConversationState {
  conversationId: string;
  lastStepIndex: number;
  exportedSubagentSteps?: Record<string, number>;
  updatedAt: string;
}

export interface SubagentLink {
  childConversationId: string;
  parentConversationId: string;
  parentTraceId: string;
  parentSessionId: string;
  parentSpanId: string;
  role?: string;
  typeName?: string;
  updatedAt: string;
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

export class StateStore {
  private readonly stateDir: string;
  private readonly subagentLinksPath: string;

  constructor(pluginDataDir: string) {
    this.stateDir = path.join(pluginDataDir, 'state');
    this.subagentLinksPath = path.join(this.stateDir, 'subagent-links.json');
  }

  private convPath(conversationId: string): string {
    return path.join(this.stateDir, `${safeId(conversationId)}.json`);
  }

  getState(conversationId: string): ConversationState {
    try {
      const p = this.convPath(conversationId);
      if (!fs.existsSync(p)) {
        return {
          conversationId,
          lastStepIndex: -1,
          updatedAt: new Date(0).toISOString(),
        };
      }
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<ConversationState>;
      return {
        conversationId,
        lastStepIndex: typeof parsed.lastStepIndex === 'number' ? parsed.lastStepIndex : -1,
        exportedSubagentSteps: parsed.exportedSubagentSteps ?? {},
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
    } catch {
      return {
        conversationId,
        lastStepIndex: -1,
        updatedAt: new Date(0).toISOString(),
      };
    }
  }

  saveState(state: ConversationState): void {
    atomicWriteJson(this.convPath(state.conversationId), {
      ...state,
      updatedAt: new Date().toISOString(),
    });
  }

  getSubagentLinks(): Record<string, SubagentLink> {
    try {
      if (!fs.existsSync(this.subagentLinksPath)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.subagentLinksPath, 'utf8'));
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, SubagentLink>) : {};
    } catch {
      return {};
    }
  }

  getSubagentLink(childConversationId: string): SubagentLink | undefined {
    return this.getSubagentLinks()[childConversationId];
  }

  upsertSubagentLink(link: SubagentLink): void {
    const links = this.getSubagentLinks();
    links[link.childConversationId] = {
      ...link,
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJson(this.subagentLinksPath, links);
  }
}
