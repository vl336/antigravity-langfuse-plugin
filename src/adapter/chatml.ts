import type { ChatMessage } from '../domain/ir.js';

function estimateMessageChars(msg: ChatMessage): number {
  let len = msg.content.length + msg.role.length + 12;
  if (msg.name) len += msg.name.length;
  if (msg.tool_call_id) len += msg.tool_call_id.length;
  if (msg.tool_calls) {
    len += JSON.stringify(msg.tool_calls).length;
  }
  return len;
}

/**
 * Build a character-bounded ChatML history for Langfuse generation input,
 * preserving the newest messages and (when space allows) the initial user prompt.
 */
export function buildBoundedConversation(
  messages: ChatMessage[],
  maxHistoryChars: number,
): ChatMessage[] {
  if (messages.length === 0) {
    return [];
  }

  const limit = Math.max(256, maxHistoryChars);
  const sizes = messages.map(estimateMessageChars);
  const total = sizes.reduce((acc, n) => acc + n, 0);
  if (total <= limit) {
    return messages.map((m) => ({ ...m }));
  }

  // Always include the latest message; walk backwards until budget is full.
  const selectedIndices: number[] = [];
  let used = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const size = sizes[i] ?? 0;
    if (selectedIndices.length === 0 || used + size <= limit) {
      selectedIndices.push(i);
      used += size;
    } else {
      break;
    }
  }

  selectedIndices.reverse();

  // If the first user message was dropped and there is enough remaining budget, prepend it.
  const firstIdx = 0;
  if (
    selectedIndices[0] !== firstIdx &&
    messages[firstIdx]?.role === 'user' &&
    used + (sizes[firstIdx] ?? 0) <= limit
  ) {
    selectedIndices.unshift(firstIdx);
  }

  return selectedIndices.map((idx) => {
    const msg = messages[idx]!;
    if (selectedIndices.length === 1 && estimateMessageChars(msg) > limit) {
      const overhead = estimateMessageChars({ ...msg, content: '' });
      const allowed = Math.max(64, limit - overhead);
      const omitted = Math.max(0, msg.content.length - allowed);
      return {
        ...msg,
        content: `${msg.content.slice(0, allowed)}\n...[truncated ${omitted} chars]`,
      };
    }
    return { ...msg };
  });
}
