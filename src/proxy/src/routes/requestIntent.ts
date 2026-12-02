import type { CopilotApiPath } from '../copilot/copilotClient.js';
import { hasSubagentHeader, type HeaderGetter } from './interactionId.js';

export type RequestInitiator = 'user' | 'agent';

export interface RequestIntent {
  initiator: RequestInitiator;
  interactionType: string;
}

export const AUTOMATIC_CONTINUE_PROMPT = 'Please continue.';
const VALID_INTERACTION_TYPE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export function resolveRequestIntent(
  path: CopilotApiPath,
  body: Record<string, unknown>,
  incoming?: string | HeaderGetter,
): RequestIntent {
  const getHeader: HeaderGetter | undefined = typeof incoming === 'function' ? incoming : undefined;
  const incomingInitiator = typeof incoming === 'function' ? incoming('x-initiator') : incoming;
  const incomingInteractionType = getHeader ? getHeader('x-interaction-type') : undefined;
  const subagent = hasSubagentHeader(getHeader);
  const inferred = inferRequestIntent(path, body, subagent);
  return {
    initiator: parseInitiator(incomingInitiator) ?? inferred.initiator,
    interactionType: parseInteractionType(incomingInteractionType) ?? inferred.interactionType,
  };
}

function parseInitiator(value: string | undefined): RequestInitiator | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized === 'user' || normalized === 'agent' ? normalized : undefined;
}

function parseInteractionType(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && VALID_INTERACTION_TYPE.test(normalized) ? normalized : undefined;
}

function inferRequestIntent(path: CopilotApiPath, body: Record<string, unknown>, subagent: boolean): RequestIntent {
  if (path.startsWith('/v1/messages')) return inferMessagesIntent(body, subagent);
  if (path === '/chat/completions') return inferChatCompletionsIntent(body, subagent);
  return inferResponsesIntent(body, subagent);
}

function inferMessagesIntent(body: Record<string, unknown>, subagent: boolean): RequestIntent {
  if (isCompactRequest(body)) return { initiator: 'agent', interactionType: 'conversation-compaction' };

  const interactionType = subagent ? 'conversation-subagent' : 'conversation-agent';
  if (subagent) return { initiator: 'agent', interactionType };

  const last = lastRecord(body.messages);
  if (last && containsBlockType(last.content, 'tool_result')) return { initiator: 'agent', interactionType };
  if (last && collectText(last.content).trim() === AUTOMATIC_CONTINUE_PROMPT) return { initiator: 'agent', interactionType };
  return { initiator: 'user', interactionType };
}

function inferChatCompletionsIntent(body: Record<string, unknown>, subagent: boolean): RequestIntent {
  const interactionType = subagent ? 'conversation-subagent' : 'conversation-agent';
  const last = lastRecord(body.messages);
  return { initiator: subagent || last?.role === 'tool' ? 'agent' : 'user', interactionType };
}

function inferResponsesIntent(body: Record<string, unknown>, subagent: boolean): RequestIntent {
  const interactionType = subagent ? 'conversation-subagent' : 'conversation-agent';
  const last = lastRecord(body.input);
  const type = typeof last?.type === 'string' ? last.type : undefined;
  return { initiator: subagent || type?.endsWith('_call_output') ? 'agent' : 'user', interactionType };
}

function isCompactRequest(body: Record<string, unknown>): boolean {
  const systemText = collectText(body.system).trimStart();
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const lastUserText = collectText(lastRecordWithRole(messages, 'user')?.content).trimStart();
  return (
    systemText.startsWith('<compact-summary>') ||
    lastUserText.startsWith('<compact-summary>') ||
    /^(compact|summarize|summary of (the )?conversation|continue (from|with) (the )?summary)/i.test(lastUserText)
  );
}

function lastRecord(value: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined;
  for (let index = value.length - 1; index >= 0; index--) {
    const record = recordField(value[index]);
    if (record) return record;
  }
  return undefined;
}

function lastRecordWithRole(value: unknown[], role: string): Record<string, unknown> | undefined {
  for (let index = value.length - 1; index >= 0; index--) {
    const record = recordField(value[index]);
    if (record?.role === role) return record;
  }
  return undefined;
}

function containsBlockType(value: unknown, blockType: string): boolean {
  if (Array.isArray(value)) return value.some((item) => containsBlockType(item, blockType));
  const object = recordField(value);
  if (!object) return false;
  if (object.type === blockType) return true;
  return Object.values(object).some((item) => containsBlockType(item, blockType));
}

function collectText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(collectText).filter(Boolean).join('\n');
  const object = recordField(value);
  if (!object) return '';
  if (typeof object.text === 'string') return object.text;
  if (object.content !== undefined) return collectText(object.content);
  return '';
}

function recordField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
