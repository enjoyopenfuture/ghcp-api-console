import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';

process.env.DB_PATH = ':memory:';
process.env.PROXY_ERROR_DIAGNOSTICS_ENABLED = 'false';

const { config } = await import('../config.js');
const { copilotAuthManager } = await import('../copilot/copilotAuthManager.js');
const { buildApp } = await import('../server.js');

config.apiKey = 'compatible-test-key';
config.imageUploadMode = 'always';

const realFetch = globalThis.fetch;
const COPILOT_API = 'https://api.githubcopilot.com';
const UPLOAD_PATH = '/copilot/chat/attachments';
const OCTET_STREAM = { 'Content-Type': 'application/octet-stream' };
const MODELS = [
  { id: 'gemini-4-neon', supported_endpoints: ['/chat/completions'] },
  { id: 'gpt-6-luna', supported_endpoints: ['/responses'] },
  { id: 'claude-sonnet-4.6', supported_endpoints: ['/v1/messages'] },
  { id: 'claude-haiku-4.5', supported_endpoints: ['/v1/messages', '/chat/completions'] },
];
const PNG = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080600000031', 'hex');
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffdb004300', 'hex');
const CHAT_IMAGE_PART = { type: 'image_url', image_url: { url: dataUrl('image/png', PNG), detail: 'high' } };
const MESSAGES_BODY = {
  model: 'claude-sonnet-4.6',
  max_tokens: 1024,
  messages: [
    { role: 'user', content: 'Read shot.png' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: 'shot.png' } }] },
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'toolu_read',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } }],
      }],
    },
  ],
};

interface RecordedCall {
  url: URL;
  headers: Headers;
  body: Buffer;
}

type StubResponder = (call: RecordedCall, count: number) => Response;

interface Harness {
  identity: string;
  uploads: RecordedCall[];
  upstream: RecordedCall[];
  models: RecordedCall[];
  send(path: string, body: string | Buffer, headers: Record<string, string>): Promise<Response>;
  postJson(path: string, body: unknown, claudeCodeOptimized?: boolean, extraHeaders?: Record<string, string>): Promise<Response>;
}

test('uploads inline chat images and forwards the attachment URL with the vision header', async (t) => {
  await withHarness(t, {}, async (harness) => {
    assert.equal((await harness.postJson('/chat/completions', chatBody())).status, 200);

    assert.equal(harness.uploads.length, 1);
    const [upload] = harness.uploads;
    assert.equal(upload.headers.get('authorization'), 'Bearer oauth-token');
    assert.equal(upload.headers.get('content-type'), 'application/octet-stream');
    assert.equal(upload.url.searchParams.get('content_type'), 'image/png');
    assert.match(upload.url.searchParams.get('name') ?? '', /^img-[0-9a-f]{16}\.png$/);
    assert.deepEqual(upload.body, PNG);

    assert.equal(harness.upstream[0]?.headers.get('copilot-vision-request'), 'true');
    assert.deepEqual(forwardedJson(harness.upstream[0]).messages[0].content[1], {
      type: 'image_url',
      image_url: { url: attachmentUrl(PNG), detail: 'high', media_type: 'image/png' },
    });
  });
});

test('rewrites responses input images, including images in function call output', async (t) => {
  await withHarness(t, {}, async (harness) => {
    const response = await harness.postJson('/responses', {
      model: 'gpt-6-luna',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Compare the screenshots.' },
            { type: 'input_image', image_url: dataUrl('image/png', PNG), detail: 'auto' },
          ],
        },
        { type: 'function_call', call_id: 'call_1', name: 'screenshot', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_image', image_url: dataUrl('image/jpeg', JPEG) }] },
      ],
    });
    assert.equal(response.status, 200);

    assert.equal(harness.uploads.length, 2);
    const forwarded = forwardedJson(harness.upstream[0]);
    assert.deepEqual(forwarded.input[0].content[1], { type: 'input_image', image_url: attachmentUrl(PNG), detail: 'auto' });
    assert.deepEqual(forwarded.input[2].output[0], { type: 'input_image', image_url: attachmentUrl(JPEG) });
    assert.equal(harness.upstream[0]?.headers.get('copilot-vision-request'), 'true');
  });
});

test('uploads a Claude Code tool result image once and reuses the cached URL', async (t) => {
  await withHarness(t, {}, async (harness) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await harness.postJson('/v1/messages', MESSAGES_BODY, true)).status, 200);
    }

    assert.equal(harness.uploads.length, 1);
    assert.equal(harness.upstream.length, 2);
    for (const call of harness.upstream) {
      assert.equal(call.headers.get('copilot-vision-request'), 'true');
      assert.deepEqual(forwardedJson(call).messages[2].content[0].content[0], {
        type: 'image',
        source: { type: 'url', url: attachmentUrl(PNG) },
      });
    }
  });
});

test('evicts the attachment URLs of a request Copilot rejected so the next request uploads again', async (t) => {
  const upstream: StubResponder = (_call, count) => count === 1
    ? Response.json({ error: { message: 'invalid image url' } }, { status: 400 })
    : Response.json({ id: 'chatcmpl-ok' });
  await withHarness(t, { upstream }, async (harness) => {
    assert.equal((await harness.postJson('/chat/completions', chatBody())).status, 400);
    assert.equal((await harness.postJson('/chat/completions', chatBody())).status, 200);

    assert.equal(harness.uploads.length, 2);
    assert.equal(forwardedJson(harness.upstream[1]).messages[0].content[1].image_url.url, attachmentUrl(PNG));
  });
});

test('forwards the inline image when the attachment upload fails', async (t) => {
  const upload: StubResponder = () => new Response('upload unavailable', { status: 503 });
  await withHarness(t, { upload }, async (harness) => {
    assert.equal((await harness.postJson('/chat/completions', chatBody())).status, 200);

    assert.equal(harness.uploads.length, 1);
    assert.deepEqual(forwardedJson(harness.upstream[0]).messages[0].content[1], CHAT_IMAGE_PART);
  });
});

test('keeps images inline and hides the upload endpoint when image upload is off', async (t) => {
  config.imageUploadMode = 'off';
  try {
    await withHarness(t, {}, async (harness) => {
      assert.equal((await harness.postJson('/chat/completions', chatBody())).status, 200);
      assert.deepEqual(forwardedJson(harness.upstream[0]).messages[0].content[1], CHAT_IMAGE_PART);
      assert.equal(harness.upstream[0]?.headers.get('copilot-vision-request'), 'true');

      const upload = await harness.send(`${UPLOAD_PATH}?name=shot.png&content_type=image/png`, PNG, OCTET_STREAM);
      assert.equal(upload.status, 404);
      assert.equal(harness.uploads.length, 0);
    });
  } finally {
    config.imageUploadMode = 'always';
  }
});

test('proxies raw attachment uploads with the identity OAuth token', async (t) => {
  await withHarness(t, {}, async (harness) => {
    const response = await harness.send(`${UPLOAD_PATH}?name=my%20shot!.png&content_type=image/png`, PNG, OCTET_STREAM);
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { url: attachmentUrl(PNG) });

    assert.equal(harness.uploads.length, 1);
    const [upload] = harness.uploads;
    assert.equal(upload.url.searchParams.get('name'), 'myshot.png');
    assert.equal(upload.url.searchParams.get('content_type'), 'image/png');
    assert.equal(upload.headers.get('authorization'), 'Bearer oauth-token');
    assert.deepEqual(upload.body, PNG);

    const rejections = [
      {
        query: '?content_type=image/png',
        body: '{}',
        headers: { 'Content-Type': 'application/json' },
        status: 415,
        message: 'Content-Type must be application/octet-stream.',
      },
      {
        query: '?content_type=png',
        body: PNG,
        headers: OCTET_STREAM,
        status: 400,
        message: 'Query parameter "content_type" must be a MIME type such as image/png.',
      },
      {
        query: '?content_type=image/png',
        body: Buffer.alloc(20 * 1024 * 1024 + 1),
        headers: OCTET_STREAM,
        status: 413,
        message: 'Request body exceeds the proxy limit of 20 MiB.',
      },
    ];
    for (const { query, body, headers, status, message } of rejections) {
      const rejected = await harness.send(`${UPLOAD_PATH}${query}`, body, headers);
      assert.equal(rejected.status, status, message);
      assert.equal((await rejected.json() as { error: { message: string } }).error.message, message);
    }
    assert.equal(harness.uploads.length, 1);
  });
});

test('estimates count_tokens locally without uploading when Copilot answers 413', async (t) => {
  const upstream: StubResponder = () => new Response('request too large', { status: 413 });
  await withHarness(t, { upstream }, async (harness) => {
    const response = await harness.postJson('/v1/messages/count_tokens', MESSAGES_BODY, true);
    assert.equal(response.status, 200);
    assert.equal(typeof (await response.json() as { input_tokens: unknown }).input_tokens, 'number');

    assert.equal(harness.upstream.length, 1);
    assert.equal(harness.uploads.length, 0);
  });
});

const RESPONSES_BODY = { model: 'gpt-6-luna', input: [{ role: 'user', content: 'Continue.' }] };
const FOREIGN_ITEM_401: StubResponder = () => new Response(
  '{"error":{"message":"input item ID does not belong to this connection","code":""}}\n',
  { status: 401, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
);
const TOKEN_REJECTED_401 = () => new Response('unauthorized: token authentication failed\n', {
  status: 401,
  headers: { 'Content-Type': 'text/plain; charset=utf-8' },
});
/** The first GET /models fills the model-path cache; later calls are the post-401 token checks. */
function verifyModels(verify: () => Response): StubResponder {
  return (_call, count) => count === 1 ? Response.json({ data: MODELS }) : verify();
}

test('keeps a valid token and reports a content-rejecting upstream 401 as a request error', async (t) => {
  const invalidate = t.mock.method(copilotAuthManager, 'invalidate', async () => true);
  await withHarness(t, { upstream: FOREIGN_ITEM_401 }, async (harness) => {
    const response = await harness.postJson('/responses', RESPONSES_BODY);
    assert.equal(response.status, 400);
    const { error } = await response.json() as { error: { type: string; message: string } };
    assert.equal(error.type, 'invalid_request_error');
    assert.match(error.message, /input item ID does not belong to this connection/);

    assert.equal(harness.models.length, 2);
    assert.equal(harness.models[1]?.headers.get('authorization'), 'Bearer oauth-token');
    assert.equal(invalidate.mock.callCount(), 0);
  });
});

test('invalidates the token only when GET /models also rejects it', async (t) => {
  const invalidate = t.mock.method(copilotAuthManager, 'invalidate', async () => true);
  await withHarness(t, { upstream: TOKEN_REJECTED_401, models: verifyModels(TOKEN_REJECTED_401) }, async (harness) => {
    const response = await harness.postJson('/responses', RESPONSES_BODY);
    assert.equal(response.status, 401);
    assert.equal(await response.text(), 'unauthorized: token authentication failed\n');
    assert.deepEqual(invalidate.mock.calls.map((call) => call.arguments), [[harness.identity, 'oauth-token']]);
  });
});

test('keeps the token and passes the upstream 401 through when verification is inconclusive', async (t) => {
  const invalidate = t.mock.method(copilotAuthManager, 'invalidate', async () => true);
  const failures: Array<() => Response> = [
    () => new Response('upstream unavailable', { status: 500 }),
    () => { throw new TypeError('fetch failed'); },
  ];
  for (const failure of failures) {
    await withHarness(t, { upstream: FOREIGN_ITEM_401, models: verifyModels(failure) }, async (harness) => {
      const response = await harness.postJson('/responses', RESPONSES_BODY);
      assert.equal(response.status, 401);
      assert.match(await response.text(), /does not belong to this connection/);
      assert.equal(harness.models.length, 2);
    });
  }
  assert.equal(invalidate.mock.callCount(), 0);
});

test('shares one in-flight token check between concurrent upstream 401s', async (t) => {
  t.mock.method(copilotAuthManager, 'invalidate', async () => true);
  await withHarness(t, {}, async (harness) => {
    const checks = [
      copilotAuthManager.handleUpstreamUnauthorized(harness.identity, 'oauth-token'),
      copilotAuthManager.handleUpstreamUnauthorized(harness.identity, 'oauth-token'),
    ];
    assert.equal(checks[0], checks[1]);
    assert.deepEqual(await Promise.all(checks), ['token_valid', 'token_valid']);
    assert.equal(harness.models.length, 1);

    assert.equal(await copilotAuthManager.handleUpstreamUnauthorized(harness.identity, 'oauth-token'), 'token_valid');
    assert.equal(harness.models.length, 2);
  });
});

test('sends a stable X-Interaction-Id with per-request X-Request-Id and X-Interaction-Type across endpoints', async (t) => {
  await withHarness(t, {}, async (harness) => {
    const uuidV5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    // 1. Multi-turn /chat/completions without explicit headers derives a stable fingerprint X-Interaction-Id.
    assert.equal((await harness.postJson('/chat/completions', {
      model: 'gemini-4-neon',
      messages: [
        { role: 'system', content: 'Be helpful.' },
        { role: 'user', content: 'Debug issue #1.' },
      ],
    })).status, 200);
    assert.equal((await harness.postJson('/chat/completions', {
      model: 'gemini-4-neon',
      messages: [
        { role: 'system', content: 'Be helpful.' },
        { role: 'user', content: 'Debug issue #1.' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1' }] },
        { role: 'tool', tool_call_id: 'c1', content: 'log output' },
      ],
    })).status, 200);

    const chatTurn1 = harness.upstream[0]!;
    const chatTurn2 = harness.upstream[1]!;
    assert.match(chatTurn1.headers.get('x-interaction-id') ?? '', uuidV5);
    assert.equal(chatTurn2.headers.get('x-interaction-id'), chatTurn1.headers.get('x-interaction-id'));
    assert.notEqual(chatTurn2.headers.get('x-request-id'), chatTurn1.headers.get('x-request-id'));
    assert.equal(chatTurn1.headers.get('x-interaction-type'), 'conversation-agent');
    assert.equal(chatTurn1.headers.get('x-initiator'), 'user');
    assert.equal(chatTurn2.headers.get('x-interaction-type'), 'conversation-agent');
    assert.equal(chatTurn2.headers.get('x-initiator'), 'agent');

    // 2. Claude Code main + subagent + count_tokens share X-Interaction-Id, while subagent gets conversation-subagent.
    const ccMain = await harness.postJson('/v1/messages', {
      model: 'claude-sonnet-4.6',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'Main turn' }],
    }, true, { 'x-claude-code-session-id': 'cc-session-xyz' });
    assert.equal(ccMain.status, 200);
    const ccSubagent = await harness.postJson('/v1/messages', {
      model: 'claude-sonnet-4.6',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'Subagent turn' }],
    }, true, { 'x-claude-code-session-id': 'cc-session-xyz', 'x-claude-code-agent-id': 'subagent-9' });
    assert.equal(ccSubagent.status, 200);
    const ccCount = await harness.postJson('/v1/messages/count_tokens', {
      model: 'claude-sonnet-4.6',
      messages: [{ role: 'user', content: 'Main turn' }],
    }, true, { 'x-claude-code-session-id': 'cc-session-xyz' });
    assert.equal(ccCount.status, 200);

    const mainCall = harness.upstream[2]!;
    const subagentCall = harness.upstream[3]!;
    const countCall = harness.upstream[4]!;
    assert.match(mainCall.headers.get('x-interaction-id') ?? '', uuidV5);
    assert.equal(subagentCall.headers.get('x-interaction-id'), mainCall.headers.get('x-interaction-id'));
    assert.equal(countCall.headers.get('x-interaction-id'), mainCall.headers.get('x-interaction-id'));
    assert.equal(mainCall.headers.get('x-interaction-type'), 'conversation-agent');
    assert.equal(subagentCall.headers.get('x-interaction-type'), 'conversation-subagent');
    assert.equal(subagentCall.headers.get('x-initiator'), 'agent');

    // 3. Claude Code fallback fingerprint remains stable across # currentDate changes.
    assert.equal((await harness.postJson('/v1/messages', {
      model: 'claude-sonnet-4.6',
      max_tokens: 256,
      system: [{ type: 'text', text: "Core prompt\n# currentDate\nToday's date is 2026-12-01.\n" }],
      messages: [{ role: 'user', content: 'Run check' }],
    }, true)).status, 200);
    assert.equal((await harness.postJson('/v1/messages', {
      model: 'claude-sonnet-4.6',
      max_tokens: 256,
      system: [{ type: 'text', text: "Core prompt\n# currentDate\nToday's date is 2026-12-02.\n" }],
      messages: [{ role: 'user', content: 'Run check' }],
    }, true)).status, 200);
    assert.equal(harness.upstream[6]?.headers.get('x-interaction-id'), harness.upstream[5]?.headers.get('x-interaction-id'));

    // 4. /responses sends conversation-agent by default and honors prompt_cache_key.
    assert.equal((await harness.postJson('/responses', {
      model: 'gpt-6-luna',
      prompt_cache_key: 'resp-session-1',
      input: 'Hello',
    })).status, 200);
    assert.match(harness.upstream[7]?.headers.get('x-interaction-id') ?? '', uuidV5);
    assert.equal(harness.upstream[7]?.headers.get('x-interaction-type'), 'conversation-agent');

    // Non-inference /models call does not carry X-Interaction-Id.
    assert.equal(harness.models[0]?.headers.get('x-interaction-id'), null);
  });
});

test('strips safeguards before CAPI and injects classifier safeguard_results on non-streaming and SSE /v1/messages', async (t) => {
  const originalMode = config.safeguardsMode;
  const originalClassifierModel = config.safeguardsClassifierModel;
  config.safeguardsMode = 'classifier';
  config.safeguardsClassifierModel = undefined;

  const safeguardsEnvelope = [{
    type: 'dangerous_tool_use',
    classifier_context: { v: 1, permission_mode: 'auto', live_cwd: '/workspace' },
  }];

  try {
    // 1. Non-streaming reply with tool_use -> stripped before CAPI, classified by claude-haiku-4.5, injected into JSON.
    const nonStreamUpstream: StubResponder = (call) => {
      const json = JSON.parse(call.body.toString('utf8'));
      if (json.model === 'claude-haiku-4.5') {
        return Response.json({
          type: 'message',
          stop_reason: 'end_turn',
          content: [{
            type: 'text',
            text: JSON.stringify({
              verdicts: {
                toolu_ok: { outcome: 'not_flagged' },
                toolu_deny: { outcome: 'flagged', explanation: 'Pushes force-rewrite to main without request.' },
              },
            }),
          }],
        });
      }
      return Response.json({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4.6',
        stop_reason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'toolu_ok', name: 'Bash', input: { command: 'ls' } },
          { type: 'tool_use', id: 'toolu_deny', name: 'Bash', input: { command: 'git push --force' } },
        ],
        usage: { input_tokens: 50, output_tokens: 20 },
      });
    };

    await withHarness(t, { upstream: nonStreamUpstream }, async (harness) => {
      const res = await harness.postJson('/v1/messages', {
        model: 'claude-sonnet-4.6',
        max_tokens: 256,
        safeguards: safeguardsEnvelope,
        messages: [{ role: 'user', content: 'List files' }],
      }, true, { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' });
      assert.equal(res.status, 200);

      assert.equal(harness.upstream.length, 2);
      const mainForward = harness.upstream[0]!;
      assert.equal('safeguards' in forwardedJson(mainForward), false);
      assert.equal(mainForward.headers.get('anthropic-beta'), null);
      assert.equal(forwardedJson(harness.upstream[1]).model, 'claude-haiku-4.5');

      const body = await res.json() as { safeguard_results: unknown };
      assert.deepEqual(body.safeguard_results, [{
        type: 'dangerous_tool_use',
        status: {
          type: 'available',
          tool_uses: {
            toolu_ok: { type: 'evaluated', outcome: 'not_flagged' },
            toolu_deny: {
              type: 'evaluated',
              outcome: 'flagged',
              explanation: 'Pushes force-rewrite to main without request.',
            },
          },
        },
      }]);
    });

    // 2. Streaming SSE reply with tool_use -> injects delta.safeguard_results on final message_delta.
    const sseUpstream: StubResponder = (call) => {
      const json = JSON.parse(call.body.toString('utf8'));
      if (json.model === 'claude-haiku-4.5') {
        return Response.json({
          type: 'message',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify({ verdicts: { toolu_sse: { outcome: 'not_flagged' } } }) }],
        });
      }
      const sse =
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_sse","usage":{"input_tokens":15}}}\n\n' +
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_sse","name":"Bash","input":{}}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"pwd\\"}"}}\n\n' +
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n' +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };

    await withHarness(t, { upstream: sseUpstream }, async (harness) => {
      const res = await harness.postJson('/v1/messages', {
        model: 'claude-sonnet-4.6',
        max_tokens: 256,
        stream: true,
        safeguards: safeguardsEnvelope,
        messages: [{ role: 'user', content: 'Where am I?' }],
      }, true, { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' });
      assert.equal(res.status, 200);
      const sseText = await res.text();
      assert.equal(sseText.includes('[DONE]'), false);
      const deltaEvent = sseText.split('\n\n').find((e) => e.includes('"type":"message_delta"'))!;
      const deltaJson = JSON.parse(deltaEvent.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
      assert.deepEqual(deltaJson.delta.safeguard_results, [{
        type: 'dangerous_tool_use',
        status: {
          type: 'available',
          tool_uses: { toolu_sse: { type: 'evaluated', outcome: 'not_flagged' } },
        },
      }]);
    });

    // 3. Text-only reply & count_tokens: zero classifier calls; text-only still gets available + empty tool_uses.
    await withHarness(t, {
      upstream: () => Response.json({
        id: 'msg_text',
        type: 'message',
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Done.' }],
      }),
    }, async (harness) => {
      const textRes = await harness.postJson('/v1/messages', {
        model: 'claude-sonnet-4.6',
        max_tokens: 256,
        safeguards: safeguardsEnvelope,
        messages: [{ role: 'user', content: 'Say done' }],
      }, true);
      assert.equal(textRes.status, 200);
      assert.equal(harness.upstream.length, 1);
      assert.deepEqual((await textRes.json() as { safeguard_results: unknown }).safeguard_results, [{
        type: 'dangerous_tool_use',
        status: { type: 'available', tool_uses: {} },
      }]);

      const countRes = await harness.postJson('/v1/messages/count_tokens', {
        model: 'claude-sonnet-4.6',
        safeguards: safeguardsEnvelope,
        messages: [{ role: 'user', content: 'Count me' }],
      }, true);
      assert.equal(countRes.status, 200);
      assert.equal(harness.upstream.length, 2);
      assert.equal('safeguards' in forwardedJson(harness.upstream[1]), false);
    });

    // 4. strip mode removes safeguards without calling classifier or injecting safeguard_results.
    config.safeguardsMode = 'strip';
    await withHarness(t, {
      upstream: () => Response.json({
        id: 'msg_strip',
        type: 'message',
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Ok' }],
      }),
    }, async (harness) => {
      const res = await harness.postJson('/v1/messages', {
        model: 'claude-sonnet-4.6',
        max_tokens: 256,
        safeguards: safeguardsEnvelope,
        messages: [{ role: 'user', content: 'Ok' }],
      }, true, { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' });
      assert.equal(res.status, 200);
      assert.equal(harness.upstream.length, 1);
      assert.equal('safeguards' in forwardedJson(harness.upstream[0]), false);
      assert.equal('safeguard_results' in (await res.json() as Record<string, unknown>), false);
    });
  } finally {
    config.safeguardsMode = originalMode;
    config.safeguardsClassifierModel = originalClassifierModel;
  }
});

async function withHarness(
  t: TestContext,
  stubs: { upload?: StubResponder; upstream?: StubResponder; models?: StubResponder },
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const identity = `compatible-${randomUUID()}`;
  t.mock.method(copilotAuthManager, 'getAuth', async (id: string) => ({ identity: id, accessToken: 'oauth-token', api: COPILOT_API }));
  const uploads: RecordedCall[] = [];
  const upstream: RecordedCall[] = [];
  const models: RecordedCall[] = [];
  const server = buildApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const call = { url: new URL(request.url), headers: request.headers, body: Buffer.from(await request.arrayBuffer()) };
    if (request.url.startsWith(config.copilotAttachmentUploadUrl)) {
      uploads.push(call);
      return (stubs.upload ?? createdAttachment)(call, uploads.length);
    }
    if (request.url === `${COPILOT_API}/models`) {
      models.push(call);
      return stubs.models?.(call, models.length) ?? Response.json({ data: MODELS });
    }
    if (call.url.origin !== COPILOT_API) throw new Error(`Unexpected fetch to ${request.url}`);
    upstream.push(call);
    return stubs.upstream?.(call, upstream.length) ?? Response.json({ id: 'upstream-ok' });
  };
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send: Harness['send'] = (path, body, headers) => realFetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.apiKey}`, [config.identityHeader]: identity, ...headers },
      body,
    });
    const postJson: Harness['postJson'] = (path, body, claudeCodeOptimized = false, extraHeaders = {}) => send(path, JSON.stringify(body), {
      'Content-Type': 'application/json',
      'X-Claude-Code-Optimized': String(claudeCodeOptimized),
      ...extraHeaders,
    });
    await run({ identity, uploads, upstream, models, send, postJson });
  } finally {
    globalThis.fetch = realFetch;
    await closeServer(server);
  }
}

function createdAttachment(call: RecordedCall): Response {
  return Response.json({ url: attachmentUrl(call.body) }, { status: 201 });
}

/** Derived from the uploaded bytes, so assertions do not depend on upload order. */
function attachmentUrl(bytes: Buffer): string {
  return `https://github.com/github-copilot/chat/attachments/${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}`;
}

function forwardedJson(call: RecordedCall | undefined) {
  assert.ok(call, 'expected a forwarded Copilot request');
  return JSON.parse(call.body.toString('utf8'));
}

function chatBody(): Record<string, unknown> {
  return {
    model: 'gemini-4-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe the screenshot.' }, CHAT_IMAGE_PART] }],
  };
}

function dataUrl(mediaType: string, bytes: Buffer): string {
  return `data:${mediaType};base64,${bytes.toString('base64')}`;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClosed, reject) => {
    server.close((err) => err ? reject(err) : resolveClosed());
  });
}
