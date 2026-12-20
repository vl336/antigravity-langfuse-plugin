import type { Enricher } from '../domain/interfaces.js';
import type { CanonicalTurn } from '../domain/ir.js';

export class McpEnricher implements Enricher {
  readonly name = 'mcp';

  enrich(turn: CanonicalTurn): void {
    const servers = new Set<string>();

    for (const tc of turn.toolCalls) {
      if (tc.name !== 'call_mcp_tool') continue;
      const serverName =
        typeof tc.args?.ServerName === 'string' ? tc.args.ServerName.trim() : undefined;
      const toolName =
        typeof tc.args?.ToolName === 'string' ? tc.args.ToolName.trim() : undefined;

      if (serverName && toolName) {
        tc.kind = 'mcp';
        tc.mcpServer = serverName;
        tc.mcpTool = toolName;
        tc.displayName = `mcp:${serverName}/${toolName}`;
        servers.add(serverName);
      }
    }

    if (servers.size > 0) {
      const sorted = Array.from(servers).sort();
      for (const srv of sorted) {
        turn.tags.push(`mcp:${srv}`);
      }
      turn.metadata['ag.mcp_servers'] = sorted.join(',');
    }
  }
}
