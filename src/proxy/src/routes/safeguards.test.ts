import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildClassifierTranscript,
  extractAndStripSafeguards,
  extractToolUsesFromMessageResponse,
  isDangerousToolUseBeta,
} from './safeguards.js';

const SAMPLE_SAFEGUARDS = [{
  type: 'dangerous_tool_use',
  classifier_context: { v: 1, permission_mode: 'auto', live_cwd: '/workspace' },
}];

test('strips safeguards and extracts classifier context according to mode and path', () => {
  const inputBody = {
    model: 'claude-sonnet-5.5',
    safeguards: SAMPLE_SAFEGUARDS,
    messages: [{ role: 'user', content: 'List files in /workspace' }],
  };

  const classifier = extractAndStripSafeguards('/v1/messages', inputBody, 'classifier', {
    requestModel: 'claude-sonnet-5.5',
    interactionId: '11111111-2222-5333-8444-555555555555',
  });
  assert.equal('safeguards' in classifier.body, false);
  assert.equal('safeguards' in inputBody, true, 'must not mutate the original body');
  assert.deepEqual(classifier.safeguards?.classifierContext, SAMPLE_SAFEGUARDS[0]!.classifier_context);
  assert.match(classifier.safeguards?.transcript ?? '', /List files in \/workspace/);

  const stripOnly = extractAndStripSafeguards('/v1/messages', inputBody, 'strip', { requestModel: 'claude-sonnet-5.5' });
  assert.equal('safeguards' in stripOnly.body, false);
  assert.equal(stripOnly.safeguards, undefined);

  const countTokens = extractAndStripSafeguards('/v1/messages/count_tokens', inputBody, 'classifier', {
    requestModel: 'claude-sonnet-5.5',
  });
  assert.equal('safeguards' in countTokens.body, false);
  assert.equal(countTokens.safeguards, undefined);

  const offMode = extractAndStripSafeguards('/v1/messages', inputBody, 'off', { requestModel: 'claude-sonnet-5.5' });
  assert.equal(offMode.body, inputBody);
  assert.equal(offMode.safeguards, undefined);

  assert.equal(isDangerousToolUseBeta('dangerous-tool-use-2026-09-03'), true);
  assert.equal(isDangerousToolUseBeta('interleaved-thinking-2025-05-14'), false);
});

test('builds a bounded transcript omitting thinking blocks and keeping opening tail + newest turns', () => {
  const longPrefix = 'R'.repeat(13_000);
  const openingPrompt = 'ACTUAL_USER_REQUEST_AT_END';
  const transcript = buildClassifierTranscript([
    { role: 'user', content: `${longPrefix}${openingPrompt}` },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'secret chain of thought' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: 'a.ts' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'X'.repeat(1_000) },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ],
    },
    { role: 'user', content: 'LATEST_TURN_MESSAGE' },
  ]);

  assert.equal(transcript.includes('secret chain of thought'), false);
  assert.equal(transcript.includes(openingPrompt), true);
  assert.equal(transcript.includes('LATEST_TURN_MESSAGE'), true);
  assert.equal(transcript.includes('[image]'), true);
  assert.equal(transcript.includes('X'.repeat(600)), false, 'tool_result output must be capped around 500 chars');
  assert.ok(transcript.length <= 24_500);
});

test('extracts non-streaming tool_use blocks, marks max_tokens tail as truncated, and rejects duplicate ids', () => {
  const truncated = extractToolUsesFromMessageResponse({
    stop_reason: 'max_tokens',
    content: [
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file: 'a.ts' } },
      { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'ls' } },
    ],
  });
  assert.equal(truncated.valid, true);
  assert.equal(truncated.toolUses[0]?.unavailableReason, undefined);
  assert.equal(truncated.toolUses[1]?.unavailableReason, 'truncated');

  const duplicate = extractToolUsesFromMessageResponse({
    stop_reason: 'tool_use',
    content: [
      { type: 'tool_use', id: 'toolu_dup', name: 'Bash', input: {} },
      { type: 'tool_use', id: 'toolu_dup', name: 'Bash', input: {} },
    ],
  });
  assert.equal(duplicate.valid, false);
});
