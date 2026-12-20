export type AntigravitySurface =
  | 'antigravity-app'
  | 'antigravity-cli'
  | 'antigravity-ide'
  | 'unknown';

export interface HookPayload {
  conversationId: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: string;
  cwd?: string;
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id?: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface TokenUsage {
  input?: number;
  input_cache_read?: number;
  output?: number;
  reasoning?: number;
}

export interface RawToolCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface CanonicalGeneration {
  stepIndex: number;
  model?: string;
  rawModel?: string;
  reasoningEffort?: string;
  usage?: TokenUsage;
  startMs: number;
  endMs: number;
  input: ChatMessage[];
  thinking?: string;
  toolCalls?: RawToolCall[];
  content?: string;
}

export interface SubagentRef {
  childConversationId?: string;
  role?: string;
  typeName?: string;
  prompt?: string;
  model?: string;
  workspace?: string;
  childTurn?: CanonicalTurn;
}

export type ToolKind = 'standard' | 'mcp' | 'skill' | 'subagent';

export interface CanonicalToolCall {
  stepIndex: number;
  id?: string;
  name: string;
  displayName: string;
  kind: ToolKind;
  args?: Record<string, unknown>;
  output?: string;
  originalChars: number;
  truncated: boolean;
  status?: string;
  error?: string;
  exitCode?: number;
  mediaCount?: number;
  startMs: number;
  endMs: number;
  mcpServer?: string;
  mcpTool?: string;
  skillName?: string;
  skillPath?: string;
  subagentRef?: SubagentRef;
}

export interface CanonicalCheckpoint {
  stepIndex: number;
  content: string;
  chars: number;
  startMs: number;
  endMs: number;
}

export interface CanonicalEvent {
  stepIndex: number;
  kind: 'system_message' | 'error';
  content: string;
  error?: string;
  mediaCount?: number;
  timestampMs: number;
}

export interface CanonicalTurn {
  conversationId: string;
  turnStartStep: number;
  lastStepIndex: number;
  traceName: string;
  userInput: string;
  rawUserInput?: string;
  mentionedSkills: string[];
  slashCommands: string[];
  surface: AntigravitySurface;
  workspacePath?: string;
  transcriptPath?: string;
  startMs: number;
  endMs: number;
  generations: CanonicalGeneration[];
  toolCalls: CanonicalToolCall[];
  checkpoints: CanonicalCheckpoint[];
  events: CanonicalEvent[];
  finalOutput?: string;
  terminationReason?: string;
  error?: string;
  executionNum?: number;
  continuationActive?: boolean;
  fullyIdle?: boolean;
  tags: string[];
  metadata: Record<string, string>;
  userId?: string;
  gitRepo?: string;
  gitBranch?: string;
  isSubagent?: boolean;
  subagentRole?: string;
  subagentType?: string;
  parentConversationId?: string;
  parentTraceId?: string;
  parentSessionId?: string;
  parentSpanId?: string;
}
