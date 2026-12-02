import assert from 'node:assert/strict';
import test from 'node:test';
import type { Response } from 'express';
import { availableSafeguardResults, emptyAvailableSafeguardResults, type PendingToolUse } from './safeguards.js';
import { SafeguardsSseRelay } from './safeguardsStream.js';

function fakeResponse() {
  const writes: string[] = [];
  const res = {
    destroyed: false,
    writableEnded: false,
    write(chunk: string) {
      writes.push(chunk);
      return true;
    },
  } as unknown as Response;
  return { res, writes };
}

test('relays content events immediately, holds terminal message_delta, and injects delta.safeguard_results', async () => {
  const { res, writes } = fakeResponse();
  let evaluated: PendingToolUse[] = [];
  const seenEvents: string[] = [];

  const relay = new SafeguardsSseRelay({
    res,
    filterCopilotDone: true,
    onEvent: (eventText) => seenEvents.push(eventText),
    evaluate: async (toolUses) => {
      evaluated = toolUses;
      return availableSafeguardResults({
        toolu_1: { type: 'evaluated', outcome: 'not_flagged' },
      });
    },
  });

  relay.push(
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":10}}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"Bash","input":{}}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":"}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"ls\\"}"}}\n\n' +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  );

  // All 5 pre-delta events must have streamed immediately without waiting for message_delta.
  assert.equal(writes.length, 5);

  relay.push(
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":20}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n' +
    'data: [DONE]\n\n',
  );
  // Terminal message_delta and message_stop stay held until finish().
  assert.equal(writes.length, 5);

  await relay.finish();
  assert.equal(writes.length, 7);
  assert.deepEqual(evaluated, [{ id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }]);

  const deltaLine = writes[5]!.split('\n').find((line) => line.startsWith('data: '))!;
  const deltaJson = JSON.parse(deltaLine.slice(6));
  assert.equal(deltaJson.delta.stop_reason, 'tool_use');
  assert.equal(deltaJson.usage.output_tokens, 20);
  assert.deepEqual(deltaJson.delta.safeguard_results, [{
    type: 'dangerous_tool_use',
    status: {
      type: 'available',
      tool_uses: { toolu_1: { type: 'evaluated', outcome: 'not_flagged' } },
    },
  }]);
  assert.match(writes[6]!, /"type":"message_stop"/);
  assert.equal(writes.some((w) => w.includes('[DONE]')), false);
  assert.equal(seenEvents.length, 8);
});

test('marks malformed streamed tool_use JSON as truncated and skips evaluate when upstream provides safeguard_results', async () => {
  const { res, writes } = fakeResponse();
  let captured: PendingToolUse[] = [];

  const relay = new SafeguardsSseRelay({
    res,
    filterCopilotDone: true,
    onEvent: () => {},
    evaluate: async (toolUses) => {
      captured = toolUses;
      return emptyAvailableSafeguardResults();
    },
  });

  relay.push(
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_bad","name":"Bash","input":{}}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"unterminated"}}\n\n' +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  );
  await relay.finish();
  assert.equal(captured[0]?.unavailableReason, 'truncated');
  assert.equal(writes.length, 5);

  // Native upstream safeguard_results must pass through unmodified without calling evaluate.
  const native = fakeResponse();
  let nativeEvaluated = false;
  const nativeRelay = new SafeguardsSseRelay({
    res: native.res,
    filterCopilotDone: true,
    onEvent: () => {},
    evaluate: async () => {
      nativeEvaluated = true;
      return emptyAvailableSafeguardResults();
    },
  });
  nativeRelay.push(
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","safeguard_results":[{"type":"dangerous_tool_use","status":{"type":"available","tool_uses":{}}}]}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  );
  await nativeRelay.finish();
  assert.equal(nativeEvaluated, false);
  assert.equal(native.writes.length, 2);
});
