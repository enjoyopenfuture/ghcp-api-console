import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTOMATIC_CONTINUE_PROMPT, resolveRequestIntent } from './requestIntent.js';

test('normalizes a valid incoming initiator and lets it override inference', () => {
  const intent = resolveRequestIntent(
    '/v1/messages',
    { messages: [{ role: 'user', content: '<compact-summary>state</compact-summary>' }] },
    ' User ',
  );

  assert.deepEqual(intent, {
    initiator: 'user',
    interactionType: 'conversation-compaction',
  });
});

test('ignores an invalid incoming initiator and infers Anthropic tool continuations', () => {
  const intent = resolveRequestIntent(
    '/v1/messages',
    {
      messages: [{
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }],
      }],
    },
    'service',
  );

  assert.deepEqual(intent, {
    initiator: 'agent',
    interactionType: 'conversation-agent',
  });
});

test('identifies Anthropic automatic continuation and ordinary user prompts', () => {
  assert.deepEqual(
    resolveRequestIntent('/v1/messages', {
      messages: [{ role: 'user', content: [{ type: 'text', text: AUTOMATIC_CONTINUE_PROMPT }] }],
    }),
    { initiator: 'agent', interactionType: 'conversation-agent' },
  );
  assert.deepEqual(
    resolveRequestIntent('/v1/messages', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Explain this code.' }] }],
    }),
    { initiator: 'user', interactionType: 'conversation-agent' },
  );
});

test('identifies Chat Completions tool continuations', () => {
  assert.deepEqual(
    resolveRequestIntent('/chat/completions', {
      messages: [{ role: 'tool', tool_call_id: 'call_1', content: 'done' }],
    }),
    { initiator: 'agent', interactionType: 'conversation-agent' },
  );
  assert.deepEqual(
    resolveRequestIntent('/chat/completions', {
      messages: [{ role: 'user', content: 'Continue.' }],
    }),
    { initiator: 'user', interactionType: 'conversation-agent' },
  );
});

test('identifies Responses tool call outputs', () => {
  assert.deepEqual(
    resolveRequestIntent('/responses', {
      input: [{ type: 'function_call_output', call_id: 'call_1', output: 'done' }],
    }),
    { initiator: 'agent', interactionType: 'conversation-agent' },
  );
  assert.deepEqual(
    resolveRequestIntent('/responses', {
      input: [{ type: 'message', role: 'user', content: 'Continue.' }],
    }),
    { initiator: 'user', interactionType: 'conversation-agent' },
  );
});

test('infers conversation-subagent and agent initiator from subagent headers and respects valid x-interaction-type', () => {
  const subagentIntent = resolveRequestIntent(
    '/v1/messages',
    { messages: [{ role: 'user', content: 'Inspect module.' }] },
    headerGetter({ 'x-claude-code-agent-id': 'subagent-1' }),
  );
  assert.deepEqual(subagentIntent, {
    initiator: 'agent',
    interactionType: 'conversation-subagent',
  });

  const explicitType = resolveRequestIntent(
    '/chat/completions',
    { messages: [{ role: 'user', content: 'Generate title' }] },
    headerGetter({ 'x-interaction-type': ' Agent-Session-Name-Generation ', 'x-initiator': 'agent' }),
  );
  assert.deepEqual(explicitType, {
    initiator: 'agent',
    interactionType: 'agent-session-name-generation',
  });

  const invalidType = resolveRequestIntent(
    '/responses',
    { input: [{ role: 'user', content: 'Hello' }] },
    headerGetter({ 'x-interaction-type': 'bad header\r\nvalue' }),
  );
  assert.deepEqual(invalidType, {
    initiator: 'user',
    interactionType: 'conversation-agent',
  });
});

function headerGetter(headers: Record<string, string>): (name: string) => string | undefined {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return (name) => lower.get(name.toLowerCase());
}
