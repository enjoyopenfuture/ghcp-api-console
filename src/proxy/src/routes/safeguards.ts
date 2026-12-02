import type { ProxyConfig } from '../config.js';
import type { CopilotApiPath } from '../copilot/copilotClient.js';

export type SafeguardsMode = ProxyConfig['safeguardsMode'];

export type SafeguardUnavailableReason =
  | 'timeout'
  | 'input_too_long'
  | 'refused'
  | 'truncated'
  | 'error';

export type ToolUseVerdict =
  | { type: 'evaluated'; outcome: 'not_flagged' }
  | { type: 'evaluated'; outcome: 'flagged'; explanation: string }
  | { type: 'unavailable'; reason: SafeguardUnavailableReason };

export type DangerousToolUseStatus =
  | { type: 'available'; tool_uses: Record<string, ToolUseVerdict> }
  | { type: 'unavailable' }
  | { type: 'unsupported' };

export interface SafeguardResultEntry {
  type: 'dangerous_tool_use';
  status: DangerousToolUseStatus;
}

export interface PendingToolUse {
  id: string;
  name: string;
  input: unknown;
  unavailableReason?: SafeguardUnavailableReason;
}

export interface SafeguardsRequestContext {
  classifierContext?: Record<string, unknown>;
  transcript: string;
  requestModel: string;
  interactionId?: string;
}

export interface ExtractedSafeguards {
  body: Record<string, unknown>;
  safeguards?: SafeguardsRequestContext;
}

const MAX_TRANSCRIPT_CHARS = 24_000;
const MAX_FIRST_USER_CHARS = 12_000;
const MAX_ENTRY_CHARS = 2_000;
const MAX_TOOL_RESULT_CHARS = 500;
const MAX_TOOL_USE_PREVIEW_CHARS = 800;

export function isDangerousToolUseBeta(beta: string): boolean {
  return /^dangerous-tool-use-/i.test(beta);
}

/**
 * Strips the Anthropic `safeguards` field before forwarding to CAPI (when mode != 'off')
 * and extracts classifier context + trimmed transcript for /v1/messages in classifier mode.
 */
export function extractAndStripSafeguards(
  path: CopilotApiPath,
  body: Record<string, unknown>,
  mode: SafeguardsMode,
  options: { requestModel: string; interactionId?: string; transcriptMessages?: unknown },
): ExtractedSafeguards {
  if (!path.startsWith('/v1/messages') || mode === 'off' || !Object.hasOwn(body, 'safeguards')) {
    return { body };
  }

  const { safeguards: rawSafeguards, ...strippedBody } = body;
  if (path !== '/v1/messages' || mode !== 'classifier') {
    return { body: strippedBody };
  }

  const entry = findDangerousToolUseEntry(rawSafeguards);
  if (!entry) return { body: strippedBody };

  return {
    body: strippedBody,
    safeguards: {
      classifierContext: recordField(entry.classifier_context),
      transcript: buildClassifierTranscript(options.transcriptMessages ?? body.messages),
      requestModel: options.requestModel,
      interactionId: options.interactionId,
    },
  };
}

export function extractToolUsesFromMessageResponse(
  response: Record<string, unknown>,
): { valid: boolean; toolUses: PendingToolUse[] } {
  const content = Array.isArray(response.content) ? response.content : [];
  const truncatedAtMaxTokens = response.stop_reason === 'max_tokens';
  const seenIds = new Set<string>();
  const toolUses: PendingToolUse[] = [];

  for (let index = 0; index < content.length; index++) {
    const block = recordField(content[index]);
    if (block?.type !== 'tool_use') continue;

    const id = typeof block.id === 'string' && block.id.trim() ? block.id : undefined;
    const name = typeof block.name === 'string' && block.name.trim() ? block.name : 'unknown_tool';
    if (!id || seenIds.has(id)) {
      return { valid: false, toolUses: [] };
    }
    seenIds.add(id);

    const isLastBlock = index === content.length - 1;
    toolUses.push({
      id,
      name,
      input: block.input ?? {},
      unavailableReason: truncatedAtMaxTokens && isLastBlock ? 'truncated' : undefined,
    });
  }

  return { valid: true, toolUses };
}

export function emptyAvailableSafeguardResults(): SafeguardResultEntry[] {
  return availableSafeguardResults({});
}

export function availableSafeguardResults(toolUses: Record<string, ToolUseVerdict>): SafeguardResultEntry[] {
  return [{ type: 'dangerous_tool_use', status: { type: 'available', tool_uses: toolUses } }];
}

export function unavailableSafeguardResults(): SafeguardResultEntry[] {
  return [{ type: 'dangerous_tool_use', status: { type: 'unavailable' } }];
}

export function unsupportedSafeguardResults(): SafeguardResultEntry[] {
  return [{ type: 'dangerous_tool_use', status: { type: 'unsupported' } }];
}

/**
 * Builds a bounded chronological transcript from inbound Anthropic messages:
 * - Omits system prompt and thinking blocks.
 * - Preserves the opening user message (keeping the tail when over 12k chars, since Claude Code prepends reminders).
 * - Fills remaining budget (~24k chars total) with the newest turns first.
 */
export function buildClassifierTranscript(messages: unknown): string {
  if (!Array.isArray(messages) || messages.length === 0) return '';

  const formatted: Array<{ role: string; text: string }> = [];
  for (const item of messages) {
    const msg = recordField(item);
    const role = typeof msg?.role === 'string' ? msg.role : undefined;
    if (!role || role === 'system') continue;
    const text = formatMessageContent(msg?.content);
    if (!text) continue;
    formatted.push({ role, text });
  }
  if (formatted.length === 0) return '';

  const firstUserIndex = formatted.findIndex((entry) => entry.role === 'user');
  let budget = MAX_TRANSCRIPT_CHARS;
  let openingLine: string | undefined;

  if (firstUserIndex !== -1) {
    const opening = formatted[firstUserIndex]!;
    const trimmedOpening = trimFromStart(opening.text, MAX_FIRST_USER_CHARS);
    openingLine = `[user] ${trimmedOpening}`;
    budget = Math.max(0, budget - openingLine.length - 2);
  }

  const tailLines: string[] = [];
  for (let index = formatted.length - 1; index >= 0; index--) {
    if (index === firstUserIndex) continue;
    if (budget <= 0) break;
    const entry = formatted[index]!;
    const clipped = clipText(entry.text, MAX_ENTRY_CHARS);
    const line = `[${entry.role}] ${clipped}`;
    if (line.length + 2 > budget) {
      if (tailLines.length === 0 && budget > 40) {
        tailLines.push(clipText(line, budget));
      }
      break;
    }
    tailLines.push(line);
    budget -= line.length + 2;
  }

  tailLines.reverse();
  const lines = openingLine ? [openingLine, ...tailLines] : tailLines;
  return lines.join('\n\n');
}

function findDangerousToolUseEntry(rawSafeguards: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(rawSafeguards)) return undefined;
  for (const item of rawSafeguards) {
    const entry = recordField(item);
    if (entry?.type === 'dangerous_tool_use') return entry;
  }
  return undefined;
}

function formatMessageContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';

  const parts: string[] = [];
  for (const rawBlock of content) {
    const block = recordField(rawBlock);
    if (!block) continue;
    const type = typeof block.type === 'string' ? block.type : '';
    if (type === 'thinking' || type === 'redacted_thinking') continue;

    if (type === 'text' && typeof block.text === 'string') {
      const text = block.text.trim();
      if (text) parts.push(text);
    } else if (type === 'image') {
      parts.push('[image]');
    } else if (type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name : 'unknown_tool';
      const serialized = safeJsonStringify(block.input ?? {});
      parts.push(`[tool_use ${name}] ${clipText(serialized, MAX_TOOL_USE_PREVIEW_CHARS)}`);
    } else if (type === 'tool_result') {
      const output = extractToolResultText(block.content);
      const prefix = block.is_error === true ? '[tool_result error]' : '[tool_result]';
      parts.push(`${prefix} ${clipText(output || '(empty)', MAX_TOOL_RESULT_CHARS)}`);
    }
  }
  return parts.join('\n').trim();
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    const block = recordField(item);
    if (block?.type === 'text' && typeof block.text === 'string') {
      const text = block.text.trim();
      if (text) parts.push(text);
    } else if (block?.type === 'image') {
      parts.push('[image]');
    }
  }
  return parts.join('\n').trim();
}

function trimFromStart(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…${text.slice(-(maxChars - 1))}`;
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function recordField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
