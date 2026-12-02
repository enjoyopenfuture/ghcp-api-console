import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request } from 'express';
import { config } from '../config.js';
import { estimateInputTokens, prepareClaudeCodeMessagesRequest, preprocessClaudeCodeMessagesBody } from './claudeCodeCompat.js';

test('keeps text outside a tool result that contains a tool reference', () => {
  const prepared = preprocessClaudeCodeMessagesBody({
    model: 'claude-opus-4.7',
    messages: [{
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_search',
          content: [{ tool_name: 'Bash', type: 'tool_reference' }],
        },
        { type: 'text', text: 'Tool loaded.' },
        { type: 'text', text: 'Run the loaded tool.' },
      ],
    }],
  });

  assert.deepEqual(prepared.messages, [{
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'toolu_search',
        content: [{ tool_name: 'Bash', type: 'tool_reference' }],
      },
      { type: 'text', text: 'Run the loaded tool.' },
    ],
  }]);
});

test('still merges sibling text into a normal tool result', () => {
  const prepared = preprocessClaudeCodeMessagesBody({
    model: 'claude-opus-4.7',
    messages: [{
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_bash',
          content: [{ type: 'text', text: 'command output' }],
        },
        { type: 'text', text: 'Continue from this output.' },
      ],
    }],
  });

  assert.deepEqual(prepared.messages, [{
    role: 'user',
    content: [{
      type: 'tool_result',
      tool_use_id: 'toolu_bash',
      content: [
        { type: 'text', text: 'command output' },
        { type: 'text', text: 'Continue from this output.' },
      ],
    }],
  }]);
});

test('classifies an optimized generated continuation as agent initiated', () => {
  const prepared = prepareClaudeCodeMessagesRequest(request(), {
    model: 'claude-opus-4.7',
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Partial answer' }] }],
  });

  assert.equal(prepared.forwardOptions.initiator, 'agent');
  assert.deepEqual(
    (prepared.body.messages as Array<Record<string, unknown>>).at(-1),
    { role: 'user', content: [{ type: 'text', text: 'Please continue.' }] },
  );
});

test('lets a valid incoming initiator override optimized compact inference', () => {
  const prepared = prepareClaudeCodeMessagesRequest(request({ 'x-initiator': ' User ' }), {
    model: 'claude-opus-4.7',
    messages: [{ role: 'user', content: '<compact-summary>state</compact-summary>' }],
  });

  assert.equal(prepared.forwardOptions.initiator, 'user');
  assert.equal(prepared.forwardOptions.interactionType, 'conversation-compaction');
});

test('marks Claude Code subagent requests with conversation-subagent and agent initiator', () => {
  const prepared = prepareClaudeCodeMessagesRequest(request({ 'x-claude-code-agent-id': 'agent-42' }), {
    model: 'claude-opus-4.7',
    messages: [{ role: 'user', content: 'Inspect tests.' }],
  });

  assert.equal(prepared.forwardOptions.initiator, 'agent');
  assert.equal(prepared.forwardOptions.interactionType, 'conversation-subagent');
});

test('estimates image blocks at a fixed token cost instead of their base64 length', () => {
  const text = { type: 'text', text: 'Describe these screenshots.' };
  const withoutImages = estimateInputTokens({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: [text] }] });
  const withImages = estimateInputTokens({
    model: 'claude-sonnet-4.5',
    messages: [{
      role: 'user',
      content: [
        text,
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(4_000_000) } },
        {
          type: 'tool_result',
          tool_use_id: 'toolu_read',
          content: [{ type: 'image', source: { type: 'url', url: 'https://github.com/github-copilot/chat/attachments/a' } }],
        },
      ],
    }],
  });

  assert.ok(withImages >= withoutImages + 2 * 1600, `estimate ${withImages} should include both images`);
  assert.ok(withImages < withoutImages + 2 * 1600 + 50, `estimate ${withImages} should not count base64 bytes`);
});

test('strips dangerous-tool-use beta unless safeguardsMode is off', () => {
  const originalMode = config.safeguardsMode;
  try {
    config.safeguardsMode = 'classifier';
    const stripped = prepareClaudeCodeMessagesRequest(
      request({ 'anthropic-beta': 'interleaved-thinking-2025-05-14,dangerous-tool-use-2026-09-03' }),
      { model: 'claude-opus-4.7', messages: [{ role: 'user', content: 'Hi' }] },
    );
    assert.equal(stripped.forwardOptions.anthropicBeta, 'interleaved-thinking-2025-05-14');

    config.safeguardsMode = 'off';
    const passthrough = prepareClaudeCodeMessagesRequest(
      request({ 'anthropic-beta': 'interleaved-thinking-2025-05-14,dangerous-tool-use-2026-09-03' }),
      { model: 'claude-opus-4.7', messages: [{ role: 'user', content: 'Hi' }] },
    );
    assert.equal(passthrough.forwardOptions.anthropicBeta, 'interleaved-thinking-2025-05-14,dangerous-tool-use-2026-09-03');
  } finally {
    config.safeguardsMode = originalMode;
  }
});

function request(headers: Record<string, string> = {}): Request {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const header = (name: string): string | undefined => lower.get(name.toLowerCase());
  return { get: header, header } as Request;
}
