import assert from 'node:assert/strict';
import test from 'node:test';
import { hasSubagentHeader, resolveInteractionId, type HeaderGetter } from './interactionId.js';

const UUID_V5_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function headers(map: Record<string, string | undefined>): HeaderGetter {
  const lower = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(map)) lower.set(key.toLowerCase(), value);
  return (name) => lower.get(name.toLowerCase());
}

test('derives identity-scoped UUIDv5 from explicit session headers in priority order', () => {
  const body = { model: 'claude-sonnet-4.6', messages: [{ role: 'user', content: 'hi' }] };
  const fromInteraction = resolveInteractionId('alice', '/v1/messages', body, headers({
    'x-interaction-id': 'raw-interaction-1',
    'x-claude-code-session-id': 'cc-session-1',
    'x-session-id': 'generic-1',
  }));
  const fromInteractionOnly = resolveInteractionId('alice', '/v1/messages', body, headers({
    'x-interaction-id': '  raw-interaction-1  ',
  }));
  assert.match(fromInteraction, UUID_V5_PATTERN);
  assert.equal(fromInteraction, fromInteractionOnly);

  // Even a valid incoming UUID is normalized with identity isolation instead of passed through verbatim.
  const incomingUuid = '11111111-2222-4333-8444-555555555555';
  const aliceUuid = resolveInteractionId('alice', '/v1/messages', body, headers({ 'x-interaction-id': incomingUuid }));
  const bobUuid = resolveInteractionId('bob', '/v1/messages', body, headers({ 'x-interaction-id': incomingUuid }));
  assert.match(aliceUuid, UUID_V5_PATTERN);
  assert.notEqual(aliceUuid, incomingUuid);
  assert.notEqual(aliceUuid, bobUuid);
});

test('reuses parent/main session ID for Claude Code and OpenCode subagents', () => {
  const body = { model: 'claude-sonnet-4.6', messages: [{ role: 'user', content: 'subtask' }] };

  const ccMain = resolveInteractionId('alice', '/v1/messages', body, headers({
    'x-claude-code-session-id': 'cc-main-session',
  }));
  const ccSubagent = resolveInteractionId('alice', '/v1/messages', body, headers({
    'x-claude-code-session-id': 'cc-main-session',
    'x-claude-code-agent-id': 'agent-worker-7',
  }));
  assert.equal(ccSubagent, ccMain);
  assert.equal(hasSubagentHeader(headers({ 'x-claude-code-agent-id': 'agent-worker-7' })), true);

  const ocParent = resolveInteractionId('alice', '/responses', body, headers({
    'x-opencode-session-id': 'ses_parent',
  }));
  const ocChildWithParentHeader = resolveInteractionId('alice', '/responses', body, headers({
    'x-opencode-parent-session-id': 'ses_parent',
    'x-opencode-session-id': 'ses_child',
  }));
  assert.equal(ocChildWithParentHeader, ocParent);
  assert.equal(hasSubagentHeader(headers({ 'x-opencode-parent-session-id': 'ses_parent' })), true);
  assert.equal(hasSubagentHeader(headers({ 'x-opencode-session-id': 'ses_parent' })), false);
});

test('skips invalid header values containing control characters and falls back to body session fields', () => {
  const fromPromptCacheKey = resolveInteractionId('alice', '/responses', {
    model: 'gpt-5',
    prompt_cache_key: 'codex-session-42',
    input: 'hello',
  }, headers({
    'x-interaction-id': 'bad\r\nvalue',
    'x-session-id': '   ',
  }));
  const fromHeaderSameToken = resolveInteractionId('alice', '/responses', { model: 'gpt-5', input: 'other' }, headers({
    session_id: 'codex-session-42',
  }));
  assert.match(fromPromptCacheKey, UUID_V5_PATTERN);
  assert.equal(fromPromptCacheKey, fromHeaderSameToken);

  const fromLegacyMetadata = resolveInteractionId('alice', '/v1/messages', {
    model: 'claude-sonnet-4.6',
    metadata: { user_id: 'user_abc123_account_def456_session_99999999-aaaa-4bbb-8ccc-dddddddddddd' },
    messages: [{ role: 'user', content: 'turn 1' }],
  });
  const fromJsonMetadata = resolveInteractionId('alice', '/v1/messages', {
    model: 'claude-sonnet-4.6',
    metadata: { user_id: JSON.stringify({ device_id: 'dev', session_id: '99999999-aaaa-4bbb-8ccc-dddddddddddd' }) },
    messages: [{ role: 'user', content: 'turn 2' }],
  });
  assert.equal(fromLegacyMetadata, fromJsonMetadata);

  // Plain metadata.user_id without a session segment must not pin distinct conversations to the same ID.
  const convA = resolveInteractionId('alice', '/v1/messages', {
    model: 'claude-sonnet-4.6',
    metadata: { user_id: 'plain-user-id' },
    messages: [{ role: 'user', content: 'first topic' }],
  });
  const convB = resolveInteractionId('alice', '/v1/messages', {
    model: 'claude-sonnet-4.6',
    metadata: { user_id: 'plain-user-id' },
    messages: [{ role: 'user', content: 'second topic' }],
  });
  assert.notEqual(convA, convB);
});

test('falls back to a stable opening-context fingerprint across multi-turn agent loops and cache_control shifts', () => {
  const turn1 = resolveInteractionId('alice', '/v1/messages', {
    model: 'claude-sonnet-4.6',
    system: [{ type: 'text', text: 'You are a coding assistant.', cache_control: { type: 'ephemeral' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Fix the failing test.', cache_control: { type: 'ephemeral' } }] },
    ],
  });
  const turn2 = resolveInteractionId('alice', '/v1/messages', {
    model: 'claude-sonnet-4.6',
    system: [{ type: 'text', text: 'You are a coding assistant.' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Fix the failing test.' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' }] },
    ],
  });
  const differentFirstUser = resolveInteractionId('alice', '/v1/messages', {
    model: 'claude-sonnet-4.6',
    system: [{ type: 'text', text: 'You are a coding assistant.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Refactor the parser.' }] }],
  });
  assert.match(turn1, UUID_V5_PATTERN);
  assert.equal(turn2, turn1);
  assert.notEqual(differentFirstUser, turn1);

  const chatTurn1 = resolveInteractionId('alice', '/chat/completions', {
    model: 'gpt-4.1',
    messages: [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Investigate latency' },
    ],
  });
  const chatTurn2 = resolveInteractionId('alice', '/chat/completions', {
    model: 'gpt-4.1',
    messages: [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Investigate latency' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1' }] },
      { role: 'tool', tool_call_id: 'c1', content: 'metrics' },
    ],
  });
  assert.equal(chatTurn2, chatTurn1);

  const respTurn1 = resolveInteractionId('alice', '/responses', {
    model: 'gpt-5',
    instructions: 'Be concise.',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Explain mutexes.' }] }],
  });
  const respTurn2 = resolveInteractionId('alice', '/responses', {
    model: 'gpt-5',
    instructions: 'Be concise.',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Explain mutexes.' }] },
      { type: 'function_call', call_id: 'call_1', name: 'search', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'docs' },
    ],
  });
  assert.equal(respTurn2, respTurn1);
});

test('falls back to a random UUID when neither explicit session nor opening user message exists', () => {
  const first = resolveInteractionId('alice', '/responses', { model: 'gpt-5', input: [] });
  const second = resolveInteractionId('alice', '/responses', { model: 'gpt-5', input: [] });
  assert.match(first, UUID_PATTERN);
  assert.match(second, UUID_PATTERN);
  assert.notEqual(first, second);
});
