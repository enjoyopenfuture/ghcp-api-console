import { TextDecoder } from 'node:util';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { apiError } from '@ghcp/shared';
import { config } from '../config.js';
import { recordRequestStat as persistRequestStat } from '../db/requestStatsRepo.js';
import { Logger } from '../logger.js';
import {
  DiagnosticBodyCapture,
  createErrorDiagnosticContext,
  recordFetchFailure,
  recordHttpFailure,
  recordStreamFailure,
  type CapturedResponseBody,
  type ErrorDiagnosticContext,
} from '../diagnostics/errorDiagnostics.js';
import type { CopilotAuthContext } from '../copilot/copilotAuth.js';
import { copilotAuthManager, CopilotAuthNotReadyError } from '../copilot/copilotAuthManager.js';
import {
  assertModelSupportsPath,
  CopilotApiError,
  CopilotModelPathError,
  executePreparedCopilotRequest,
  listModels,
  modelSupportsPath,
  prepareCopilotRequest,
  type CopilotApiPath,
  type ForwardCopilotRequestOptions,
  type ModelInfo,
  type PreparedCopilotRequest,
} from '../copilot/copilotClient.js';
import {
  evictImageAttachments,
  postChatAttachment,
  prepareImageAttachments,
  sanitizeAttachmentName,
} from '../copilot/imageAttachments.js';
import { evaluateDangerousToolUses } from '../copilot/safeguardsClassifier.js';
import {
  estimateInputTokens,
  isTokenCountFallbackStatus,
  prepareClaudeCodeMessagesRequest,
  shouldTranslateWebSearchError,
  webSearchUnsupportedMessage,
} from './claudeCodeCompat.js';
import { resolveClaudeCodeOptimized } from './claudeCodeMode.js';
import { containsImageContent } from './imageContent.js';
import { resolveInteractionId } from './interactionId.js';
import { resolveRequestIntent } from './requestIntent.js';
import {
  extractAndStripSafeguards,
  extractToolUsesFromMessageResponse,
  unavailableSafeguardResults,
  type SafeguardsRequestContext,
} from './safeguards.js';
import { SafeguardsSseRelay } from './safeguardsStream.js';

export const compatibleRouter = Router();
const requestStatsLogger = new Logger('request-stats');
const attachmentLogger = new Logger('attachment-upload');
const ATTACHMENT_UPLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
// Copilot answers these when a request carries an attachment URL it cannot use (expired, unknown, invalid).
const ATTACHMENT_REJECTION_STATUSES = new Set([400, 404, 422]);

interface UsageStats {
  inputTokens?: number;
  outputTokens?: number;
  cacheTokens?: number;
  cacheInputTokens?: number;
  cacheWriteTokens?: number;
}

compatibleRouter.get('/v1/models', async (req, res) => {
  const identity = requireIdentity(req, res);
  if (!identity) return;
  const claudeCodeOptimized = requireClaudeCodeOptimized(req, res);
  if (claudeCodeOptimized === undefined) return;
  let accessToken: string | undefined;
  try {
    const copilot = await copilotAuthManager.getAuth(identity);
    accessToken = copilot.accessToken;
    const useCache = req.get('x-cache')?.trim().toLowerCase() !== 'false';
    const diagnostics = createErrorDiagnosticContext(req, identity, '/v1/models');
    const models = await listModels(copilot, { useCache, diagnostics });
    const visibleModels = claudeCodeOptimized ? models.filter((m) => modelSupportsPath(m, '/v1/messages')) : models;
    await recordRequestStat({ identity, path: '/v1/models', success: true });
    if (claudeCodeOptimized) {
      const data = visibleModels.map(toClaudeCodeModel);
      res.json({
        data,
        has_more: false,
        first_id: data[0]?.id ?? null,
        last_id: data[data.length - 1]?.id ?? null,
      });
      return;
    }
    res.json({ object: 'list', data: visibleModels.map((m) => ({ object: 'model', owned_by: 'github-copilot', ...m })) });
  } catch (err) {
    await invalidateUnauthorizedAuth(identity, accessToken, err);
    await recordRequestStat({ identity, path: '/v1/models', success: false, failureReason: errorMessage(err) });
    sendCompatibleError(req, res, err);
  }
});

compatibleRouter.post('/chat/completions', async (req, res) => {
  await handleForward(req, res, '/chat/completions');
});

compatibleRouter.post('/responses', async (req, res) => {
  await handleForward(req, res, '/responses');
});

compatibleRouter.post('/v1/messages/count_tokens', async (req, res) => {
  const claudeCodeOptimized = requireClaudeCodeOptimized(req, res);
  if (claudeCodeOptimized === undefined) return;
  if (!claudeCodeOptimized) {
    sendUnsupportedCompatiblePath(req, res, claudeCodeOptimized);
    return;
  }
  await handleCountTokens(req, res, claudeCodeOptimized);
});

compatibleRouter.post('/v1/messages', async (req, res) => {
  await handleForward(req, res, '/v1/messages');
});

compatibleRouter.post(
  '/copilot/chat/attachments',
  skipWhenImageUploadDisabled,
  express.raw({ type: 'application/octet-stream', limit: ATTACHMENT_UPLOAD_LIMIT_BYTES }),
  handleAttachmentUpload,
);

compatibleRouter.use('/v1/files', handleFilesApiUnsupported);

function skipWhenImageUploadDisabled(_req: Request, _res: Response, next: NextFunction): void {
  // Falls through to the app's 404 handler, as if the route did not exist.
  if (config.imageUploadMode === 'off') {
    next('route');
    return;
  }
  next();
}

async function handleAttachmentUpload(req: Request, res: Response): Promise<void> {
  const identity = requireIdentity(req, res);
  if (!identity) return;
  if (!Buffer.isBuffer(req.body)) {
    sendOpenAiLikeError(req, res, 415, 'Content-Type must be application/octet-stream.', 'invalid_request_error');
    return;
  }
  const data = req.body;
  if (data.byteLength === 0) {
    sendOpenAiLikeError(req, res, 400, 'Request body must contain the attachment bytes.', 'invalid_request_error');
    return;
  }
  const contentType = req.query.content_type;
  if (typeof contentType !== 'string' || !MIME_TYPE.test(contentType)) {
    sendOpenAiLikeError(req, res, 400, 'Query parameter "content_type" must be a MIME type such as image/png.', 'invalid_request_error');
    return;
  }
  const name = sanitizeAttachmentName(typeof req.query.name === 'string' ? req.query.name : '');
  const logFields = { identity, bytes: data.byteLength, contentType };
  try {
    const copilot = await copilotAuthManager.getAuth(identity);
    // The OAuth token is deliberately not invalidated on 401: the upload host may differ from the Copilot API.
    const upstream = await postChatAttachment(copilot, { data, name, contentType });
    const payload = Buffer.from(await upstream.arrayBuffer());
    attachmentLogger.info('attachment-upload-proxied', 'Proxied a Copilot chat attachment upload', {
      ...logFields,
      status: upstream.status,
    });
    res.status(upstream.status);
    res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/json');
    res.send(payload);
  } catch (err) {
    attachmentLogger.warn('attachment-upload-failed', 'Failed to proxy a Copilot chat attachment upload', {
      ...logFields,
      error: errorMessage(err),
    });
    if (!res.headersSent) sendCompatibleError(req, res, err);
  }
}

function handleFilesApiUnsupported(req: Request, res: Response, next: NextFunction): void {
  const claudeCodeOptimized = requireClaudeCodeOptimized(req, res);
  if (claudeCodeOptimized === undefined) return;
  if (!claudeCodeOptimized) {
    next();
    return;
  }
  sendAnthropicError(
    res,
    404,
    'not_supported',
    'The Anthropic Files API is not supported by the GitHub Copilot backend. Disable Claude Code features that require /v1/files or use a separate Anthropic-compatible file service.',
  );
}

async function handleForward(req: Request, res: Response, path: CopilotApiPath): Promise<void> {
  const identity = requireIdentity(req, res);
  if (!identity) return;
  const claudeCodeOptimized = requireClaudeCodeOptimized(req, res);
  if (claudeCodeOptimized === undefined) return;
  const body = readJsonObject(req.body);
  if (!body) {
    sendOpenAiLikeError(req, res, 400, 'Request body must be a JSON object.', 'invalid_request_error');
    return;
  }
  const requestedModel = typeof body.model === 'string' ? body.model : undefined;
  try {
    if (!requestedModel) throw new CopilotModelPathError('Request body must include a string "model".');
    const prepared = prepareForward(req, identity, path, body, claudeCodeOptimized);
    if (prepared.preflightError) {
      await recordRequestStat({ identity, path, model: requestedModel, success: false, failureReason: prepared.preflightError.message });
      sendAnthropicError(res, prepared.preflightError.status, prepared.preflightError.type, prepared.preflightError.message);
      return;
    }
    const model = typeof prepared.body.model === 'string' ? prepared.body.model : requestedModel;
    const diagnostics = createErrorDiagnosticContext(req, identity, path, model);
    const upstream = await forwardAuthenticated(identity, path, prepared.body, model, diagnostics, prepared.forwardOptions);
    if (upstream.tokenValid) {
      await sendUpstreamContentRejection(req, res, upstream.response, upstream.request, { identity, path, model }, diagnostics);
      return;
    }
    const pipeOptions: PipeOptions | undefined = prepared.safeguards
      ? { ...prepared.pipeOptions, safeguards: { context: prepared.safeguards, copilot: upstream.copilot } }
      : prepared.pipeOptions;
    await pipeAndRecord(upstream.response, upstream.request, res, { identity, path, model }, diagnostics, pipeOptions);
  } catch (err) {
    if (!(err instanceof HandledUpstreamStreamError)) {
      await recordRequestStat({ identity, path, model: requestedModel, success: false, failureReason: errorMessage(err) });
    }
    const responseError = err instanceof HandledUpstreamStreamError ? err.cause : err;
    if (!res.headersSent) sendCompatibleError(req, res, responseError);
    else if (!res.writableEnded) res.end();
  }
}

async function handleCountTokens(req: Request, res: Response, claudeCodeOptimized: boolean): Promise<void> {
  const identity = requireIdentity(req, res);
  if (!identity) return;
  const path: CopilotApiPath = '/v1/messages/count_tokens';
  const body = readJsonObject(req.body);
  if (!body) {
    sendOpenAiLikeError(req, res, 400, 'Request body must be a JSON object.', 'invalid_request_error');
    return;
  }
  const requestedModel = typeof body.model === 'string' ? body.model : undefined;
  try {
    if (!requestedModel) throw new CopilotModelPathError('Request body must include a string "model".');
    const prepared = prepareForward(req, identity, path, body, claudeCodeOptimized);
    if (prepared.preflightError) {
      await recordRequestStat({ identity, path, model: requestedModel, success: false, failureReason: prepared.preflightError.message });
      sendAnthropicError(res, prepared.preflightError.status, prepared.preflightError.type, prepared.preflightError.message);
      return;
    }
    const model = typeof prepared.body.model === 'string' ? prepared.body.model : requestedModel;
    const diagnostics = createErrorDiagnosticContext(req, identity, path, model);
    const upstream = await forwardAuthenticated(identity, path, prepared.body, model, diagnostics, prepared.forwardOptions);
    if (upstream.tokenValid) {
      await sendUpstreamContentRejection(req, res, upstream.response, upstream.request, { identity, path, model }, diagnostics);
      return;
    }
    if (isTokenCountFallbackStatus(upstream.response.status)) {
      await recordTokenCountFallbackFailure(upstream.response, upstream.request, diagnostics);
      const inputTokens = estimateInputTokens(prepared.body);
      await recordRequestStat({ identity, path, model, success: true, inputTokens });
      res.json({ input_tokens: inputTokens });
      return;
    }
    await pipeAndRecord(upstream.response, upstream.request, res, { identity, path, model }, diagnostics, prepared.pipeOptions);
  } catch (err) {
    if (!(err instanceof HandledUpstreamStreamError)) {
      await recordRequestStat({ identity, path, model: requestedModel, success: false, failureReason: errorMessage(err) });
    }
    const responseError = err instanceof HandledUpstreamStreamError ? err.cause : err;
    if (!res.headersSent) sendCompatibleError(req, res, responseError);
    else if (!res.writableEnded) res.end();
  }
}

export async function recordTokenCountFallbackFailure(
  upstream: globalThis.Response,
  upstreamRequest: PreparedCopilotRequest,
  diagnostics: ErrorDiagnosticContext,
): Promise<void> {
  if (!upstream.body) {
    await recordHttpFailure(diagnostics, upstreamRequest, upstream);
    return;
  }
  try {
    const body = await readBufferedBody(upstream.body);
    await recordHttpFailure(diagnostics, upstreamRequest, upstream, body.capture);
  } catch (err) {
    if (!(err instanceof ResponseStreamReadError)) throw err;
    await recordStreamFailure(diagnostics, upstreamRequest, upstream, err.capture, err.cause);
  }
}

function prepareForward(
  req: Request,
  identity: string,
  path: CopilotApiPath,
  body: Record<string, unknown>,
  claudeCodeOptimized: boolean,
): {
  body: Record<string, unknown>;
  forwardOptions?: ForwardCopilotRequestOptions;
  pipeOptions?: PipeOptions;
  safeguards?: SafeguardsRequestContext;
  preflightError?: { status: number; type: string; message: string };
} {
  const getHeader = (name: string): string | undefined => req.get(name);
  if (!claudeCodeOptimized || !path.startsWith('/v1/messages')) {
    const intent = resolveRequestIntent(path, body, getHeader);
    const interactionId = resolveInteractionId(identity, path, body, getHeader);
    const requestModel = typeof body.model === 'string' ? body.model : '';
    const extracted = extractAndStripSafeguards(path, body, config.safeguardsMode, { requestModel, interactionId });
    return {
      body: extracted.body,
      forwardOptions: {
        initiator: intent.initiator,
        interactionType: intent.interactionType,
        interactionId,
        visionRequest: containsImageContent(path, extracted.body),
      },
      safeguards: extracted.safeguards,
    };
  }
  const prepared = prepareClaudeCodeMessagesRequest(req, body, { tokenCounting: path === '/v1/messages/count_tokens' });
  const interactionId = resolveInteractionId(identity, path, prepared.body, getHeader);
  const requestModel = typeof prepared.body.model === 'string' ? prepared.body.model : '';
  const extracted = extractAndStripSafeguards(path, prepared.body, config.safeguardsMode, {
    requestModel,
    interactionId,
    transcriptMessages: body.messages,
  });
  return {
    body: extracted.body,
    forwardOptions: {
      ...prepared.forwardOptions,
      interactionId,
    },
    pipeOptions: { claudeCodeOptimized: true, requestBody: extracted.body },
    safeguards: extracted.safeguards,
    preflightError: prepared.preflightError,
  };
}

async function forwardAuthenticated(
  identity: string,
  path: CopilotApiPath,
  body: Record<string, unknown>,
  model: string,
  diagnostics: ErrorDiagnosticContext,
  options?: ForwardCopilotRequestOptions,
): Promise<{ copilot: CopilotAuthContext; response: globalThis.Response; request: PreparedCopilotRequest; tokenValid: boolean }> {
  const copilot = await copilotAuthManager.getAuth(identity);
  try {
    await assertModelSupportsPath(copilot, path, model, diagnostics);
  } catch (err) {
    await invalidateUnauthorizedAuth(identity, copilot.accessToken, err);
    throw err;
  }
  const attachments = await prepareImageAttachments(copilot, path, body);
  const request = prepareCopilotRequest(copilot, path, attachments.body, options);
  let response: globalThis.Response;
  try {
    response = await executePreparedCopilotRequest(request);
  } catch (err) {
    await recordFetchFailure(diagnostics, request, err);
    throw err;
  }
  let tokenValid = false;
  if (response.status === 401) {
    tokenValid = await copilotAuthManager.handleUpstreamUnauthorized(identity, copilot.accessToken) === 'token_valid';
  }
  if (attachments.attachmentKeys.length > 0 && ATTACHMENT_REJECTION_STATUSES.has(response.status)) {
    // No automatic retry: evicting lets the next request re-upload instead of reusing a bad URL.
    evictImageAttachments(identity, attachments.attachmentKeys);
  }
  return { copilot, response, request, tokenValid };
}

/**
 * Upstream answered 401 although the OAuth token is still valid, so Copilot rejected the request content
 * (e.g. Responses history items produced by another account). Report it as a client request error.
 */
async function sendUpstreamContentRejection(
  req: Request,
  res: Response,
  upstream: globalThis.Response,
  upstreamRequest: PreparedCopilotRequest,
  stat: { identity: string; path: CopilotApiPath; model?: string },
  diagnostics: ErrorDiagnosticContext,
): Promise<void> {
  let text = '';
  if (!upstream.body) {
    await recordHttpFailure(diagnostics, upstreamRequest, upstream);
  } else {
    try {
      const body = await readBufferedBody(upstream.body);
      await recordHttpFailure(diagnostics, upstreamRequest, upstream, body.capture);
      text = body.buffer.toString('utf8');
    } catch (err) {
      if (!(err instanceof ResponseStreamReadError)) throw err;
      await recordStreamFailure(diagnostics, upstreamRequest, upstream, err.capture, err.cause);
    }
  }
  const detail = upstreamErrorMessage(text);
  const message = 'Copilot rejected the request content with HTTP 401 although the account credential is valid'
    + (detail ? `: ${detail}${/[.!?。]$/.test(detail) ? '' : '.'}` : '.')
    + ' The request may carry conversation history (e.g. Responses items) produced by another account; start a new session or remove those items.';
  sendOpenAiLikeError(req, res, 400, message, 'invalid_request_error');
  await recordRequestStat({ ...stat, success: false, failureReason: `HTTP ${upstream.status}` });
}

function upstreamErrorMessage(text: string): string {
  let message = text.trim();
  try {
    const error = recordField(recordField(JSON.parse(message))?.error);
    const nested = stringField(error?.message)?.trim();
    if (nested) message = nested;
  } catch {
    // Not JSON; keep the raw text.
  }
  return message.length > 500 ? `${message.slice(0, 500)}…` : message;
}

export async function pipeAndRecord(
  upstream: globalThis.Response,
  upstreamRequest: PreparedCopilotRequest,
  res: Response,
  stat: { identity: string; path: CopilotApiPath; model?: string },
  diagnostics: ErrorDiagnosticContext,
  options: PipeOptions = {},
): Promise<void> {
  res.status(upstream.status);
  const contentType = upstream.headers.get('content-type') ?? 'application/json';
  res.setHeader('content-type', contentType);
  if (!upstream.body) {
    if (!upstream.ok) await recordHttpFailure(diagnostics, upstreamRequest, upstream);
    res.end();
    await recordRequestStat({ ...stat, success: upstream.ok, failureReason: upstream.ok ? undefined : `HTTP ${upstream.status}` });
    return;
  }
  const shouldBuffer = contentType.includes('application/json')
    || (!upstream.ok && (contentType.includes('text/event-stream') || options.claudeCodeOptimized));
  if (shouldBuffer) {
    let body: BufferedResponseBody;
    try {
      body = await readBufferedBody(upstream.body);
    } catch (err) {
      if (!(err instanceof ResponseStreamReadError)) throw err;
      await handleStreamReadFailure(upstream, upstreamRequest, res, stat, diagnostics, err);
      throw new HandledUpstreamStreamError(err.cause);
    }
    if (!upstream.ok) await recordHttpFailure(diagnostics, upstreamRequest, upstream, body.capture);
    const text = body.buffer.toString('utf8');
    if (options.claudeCodeOptimized && shouldTranslateWebSearchError(upstream.status, text, options.requestBody)) {
      sendAnthropicError(res, 400, 'not_supported', webSearchUnsupportedMessage(options.requestBody));
      await recordRequestStat({ ...stat, success: false, failureReason: `HTTP ${upstream.status}` });
      return;
    }
    const outboundBody = upstream.ok && contentType.includes('application/json') && options.safeguards
      ? await applyNonStreamingSafeguards(body.buffer, text, options.safeguards, res)
      : body.buffer;
    if (!res.destroyed && !res.writableEnded) {
      res.send(outboundBody);
    }
    const usage = parseUsage(text);
    await recordRequestStat({
      ...stat,
      success: upstream.ok,
      failureReason: upstream.ok ? undefined : `HTTP ${upstream.status}`,
      ...usageStatFields(usage),
    });
    return;
  }
  const reader = upstream.body.getReader();
  const usage: UsageStats = {};
  const capture = new DiagnosticBodyCapture();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const filterCopilotDone = Boolean(options.claudeCodeOptimized && contentType.includes('text/event-stream'));
  const safeguardsRelay = upstream.ok && contentType.includes('text/event-stream') && options.safeguards
    ? new SafeguardsSseRelay({
      res,
      filterCopilotDone,
      onEvent: (eventText) => collectSseEventUsage(eventText, usage),
      evaluate: (toolUses) => withResponseDisconnectSignal(res, (signal) =>
        evaluateDangerousToolUses(options.safeguards!.copilot, options.safeguards!.context, toolUses, { signal }),
      ),
    })
    : undefined;
  for (;;) {
    let result: { done: boolean; value?: Uint8Array };
    try {
      result = await reader.read();
    } catch (err) {
      safeguardsRelay?.abortFlush();
      const streamError = new ResponseStreamReadError(err, capture.result(false));
      await handleStreamReadFailure(upstream, upstreamRequest, res, stat, diagnostics, streamError);
      throw new HandledUpstreamStreamError(err);
    }
    if (result.done || !result.value) break;
    capture.add(result.value);
    if (safeguardsRelay) {
      safeguardsRelay.push(decoder.decode(result.value, { stream: true }));
    } else if (filterCopilotDone) {
      sseBuffer = forwardSseEvents(sseBuffer + decoder.decode(result.value, { stream: true }), res, usage);
    } else {
      sseBuffer = collectSseUsage(sseBuffer + decoder.decode(result.value, { stream: true }), usage);
      res.write(result.value);
    }
  }
  const remaining = decoder.decode();
  if (safeguardsRelay) {
    if (remaining) safeguardsRelay.push(remaining);
    await safeguardsRelay.finish();
  } else if (filterCopilotDone) {
    if (remaining) sseBuffer = forwardSseEvents(sseBuffer + remaining, res, usage);
    flushSseRemainder(sseBuffer, res, usage);
  } else {
    if (remaining) sseBuffer = collectSseUsage(sseBuffer + remaining, usage);
    collectSseEventUsage(sseBuffer, usage);
  }
  const capturedBody = capture.result(true);
  if (!upstream.ok) await recordHttpFailure(diagnostics, upstreamRequest, upstream, capturedBody);
  if (!res.writableEnded) res.end();
  await recordRequestStat({
    ...stat,
    success: upstream.ok,
    failureReason: upstream.ok ? undefined : `HTTP ${upstream.status}`,
    ...usageStatFields(usage),
  });
}

interface PipeOptions {
  claudeCodeOptimized?: boolean;
  requestBody?: Record<string, unknown>;
  safeguards?: {
    context: SafeguardsRequestContext;
    copilot: CopilotAuthContext;
  };
}

async function applyNonStreamingSafeguards(
  originalBuffer: Buffer,
  responseText: string,
  safeguards: NonNullable<PipeOptions['safeguards']>,
  res: Response,
): Promise<Buffer> {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = recordField(JSON.parse(responseText));
  } catch {
    return originalBuffer;
  }
  if (!parsed || Array.isArray(parsed.safeguard_results)) {
    return originalBuffer;
  }

  const extracted = extractToolUsesFromMessageResponse(parsed);
  const results = extracted.valid
    ? await withResponseDisconnectSignal(res, (signal) =>
      evaluateDangerousToolUses(safeguards.copilot, safeguards.context, extracted.toolUses, { signal }),
    )
    : unavailableSafeguardResults();

  return Buffer.from(JSON.stringify({ ...parsed, safeguard_results: results }), 'utf8');
}

async function withResponseDisconnectSignal<T>(res: Response, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  if (typeof res.once === 'function') res.once('close', onClose);
  try {
    return await run(controller.signal);
  } finally {
    if (typeof res.off === 'function') res.off('close', onClose);
  }
}

interface BufferedResponseBody {
  buffer: Buffer;
  capture: CapturedResponseBody;
}

class ResponseStreamReadError extends Error {
  constructor(
    readonly cause: unknown,
    readonly capture: CapturedResponseBody,
  ) {
    super(errorMessage(cause));
    this.name = 'ResponseStreamReadError';
  }
}

class HandledUpstreamStreamError extends Error {
  constructor(readonly cause: unknown) {
    super(errorMessage(cause));
    this.name = 'HandledUpstreamStreamError';
  }
}

async function readBufferedBody(body: ReadableStream<Uint8Array>): Promise<BufferedResponseBody> {
  const reader = body.getReader();
  const capture = new DiagnosticBodyCapture();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for (;;) {
    let result: { done: boolean; value?: Uint8Array };
    try {
      result = await reader.read();
    } catch (err) {
      throw new ResponseStreamReadError(err, capture.result(false));
    }
    if (result.done || !result.value) break;
    const chunk = Buffer.from(result.value);
    chunks.push(chunk);
    totalBytes += chunk.byteLength;
    capture.add(result.value);
  }
  return {
    buffer: Buffer.concat(chunks, totalBytes),
    capture: capture.result(true),
  };
}

async function handleStreamReadFailure(
  upstream: globalThis.Response,
  upstreamRequest: PreparedCopilotRequest,
  res: Response,
  stat: { identity: string; path: CopilotApiPath; model?: string },
  diagnostics: ErrorDiagnosticContext,
  err: ResponseStreamReadError,
): Promise<void> {
  const diagnosticId = await recordStreamFailure(diagnostics, upstreamRequest, upstream, err.capture, err.cause);
  await recordRequestStat({
    ...stat,
    success: false,
    failureReason: `Upstream stream failed (${diagnosticId}): ${errorMessage(err.cause)}`,
  });
  if (res.headersSent) res.end();
}

function usageStatFields(usage: UsageStats): UsageStats {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheTokens: cacheTokenTotal(usage),
    cacheInputTokens: usage.cacheInputTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
  };
}

function parseUsage(text: string): UsageStats {
  try {
    const usage: UsageStats = {};
    collectUsageFromValue(JSON.parse(text) as unknown, usage);
    return usage;
  } catch {
    return {};
  }
}

function collectSseUsage(buffer: string, usage: UsageStats): string {
  let remaining = buffer;
  for (;;) {
    const boundary = nextSseEventBoundary(remaining);
    if (!boundary) return remaining;
    collectSseEventUsage(remaining.slice(0, boundary.eventEnd), usage);
    remaining = remaining.slice(boundary.nextEventStart);
  }
}

function forwardSseEvents(buffer: string, res: Response, usage: UsageStats): string {
  let remaining = buffer;
  for (;;) {
    const boundary = nextSseEventBoundary(remaining);
    if (!boundary) return remaining;
    const eventText = remaining.slice(0, boundary.eventEnd);
    collectSseEventUsage(eventText, usage);
    if (!isCopilotDoneEvent(eventText)) res.write(remaining.slice(0, boundary.nextEventStart));
    remaining = remaining.slice(boundary.nextEventStart);
  }
}

function flushSseRemainder(buffer: string, res: Response, usage: UsageStats): void {
  if (!buffer) return;
  collectSseEventUsage(buffer, usage);
  if (!isCopilotDoneEvent(buffer)) res.write(buffer);
}

function nextSseEventBoundary(buffer: string): { eventEnd: number; nextEventStart: number } | undefined {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return undefined;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { eventEnd: crlf, nextEventStart: crlf + 4 };
  return { eventEnd: lf, nextEventStart: lf + 2 };
}

function collectSseEventUsage(eventText: string, usage: UsageStats): void {
  const data = sseData(eventText);
  if (!data || data === '[DONE]') return;
  try {
    collectUsageFromValue(JSON.parse(data) as unknown, usage);
  } catch {
    return;
  }
}

function sseData(eventText: string): string | undefined {
  const dataLines: string[] = [];
  for (const line of eventText.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5);
    dataLines.push(data.startsWith(' ') ? data.slice(1) : data);
  }
  return dataLines.length > 0 ? dataLines.join('\n') : undefined;
}

function sseEventName(eventText: string): string | undefined {
  for (const line of eventText.split(/\r?\n/)) {
    if (!line.startsWith('event:')) continue;
    const eventName = line.slice(6).trim();
    return eventName || undefined;
  }
  return undefined;
}

function isCopilotDoneEvent(eventText: string): boolean {
  const data = sseData(eventText)?.trim();
  if (data !== '[DONE]') return false;
  const eventName = sseEventName(eventText);
  return eventName === undefined || eventName === 'message';
}

function collectUsageFromValue(value: unknown, usage: UsageStats): void {
  if (Array.isArray(value)) {
    for (const item of value) collectUsageFromValue(item, usage);
    return;
  }

  const object = recordField(value);
  if (!object) return;

  const usageObject = recordField(object.usage);
  if (usageObject) mergeUsage(usage, usageFromObject(usageObject));

  const copilotUsage = recordField(object.copilot_usage);
  if (copilotUsage) mergeUsage(usage, usageFromCopilotObject(copilotUsage));

  for (const childValue of Object.values(object)) collectUsageFromValue(childValue, usage);
}

function usageFromObject(usage: Record<string, unknown>): UsageStats {
  const promptDetails = recordField(usage.prompt_tokens_details);
  const inputDetails = recordField(usage.input_tokens_details);
  const cacheInputTokens =
    numberField(usage.cache_read_input_tokens) ??
    numberField(usage.input_cached_tokens) ??
    numberField(promptDetails?.cached_tokens) ??
    numberField(inputDetails?.cached_tokens);
  const cacheWriteTokens =
    numberField(usage.cache_creation_input_tokens) ?? cacheCreationInputTokens(recordField(usage.cache_creation));
  return {
    inputTokens: numberField(usage.prompt_tokens) ?? numberField(usage.input_tokens),
    outputTokens: numberField(usage.completion_tokens) ?? numberField(usage.output_tokens),
    cacheTokens: numberField(usage.cache_tokens) ?? sumDefined(cacheInputTokens, cacheWriteTokens),
    cacheInputTokens,
    cacheWriteTokens,
  };
}

function usageFromCopilotObject(copilotUsage: Record<string, unknown>): UsageStats {
  const details = Array.isArray(copilotUsage.token_details) ? copilotUsage.token_details : [];
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheTokens: number | undefined;
  let cacheInputTokens: number | undefined;
  let cacheWriteTokens: number | undefined;

  for (const detail of details) {
    const detailObject = recordField(detail);
    const tokenType = typeof detailObject?.token_type === 'string' ? detailObject.token_type : undefined;
    const tokenCount = numberField(detailObject?.token_count);
    if (!tokenType || tokenCount === undefined) continue;

    if (tokenType === 'input') inputTokens = addDefined(inputTokens, tokenCount);
    else if (tokenType === 'output') outputTokens = addDefined(outputTokens, tokenCount);
    else if (tokenType === 'cache_read') cacheInputTokens = addDefined(cacheInputTokens, tokenCount);
    else if (tokenType === 'cache_write' || tokenType === 'cache_creation') {
      cacheWriteTokens = addDefined(cacheWriteTokens, tokenCount);
    } else if (tokenType.startsWith('cache_')) {
      cacheTokens = addDefined(cacheTokens, tokenCount);
    }
  }

  return { inputTokens, outputTokens, cacheTokens, cacheInputTokens, cacheWriteTokens };
}

function mergeUsage(target: UsageStats, source: UsageStats): void {
  if (source.inputTokens !== undefined) target.inputTokens = source.inputTokens;
  if (source.outputTokens !== undefined) target.outputTokens = source.outputTokens;
  if (source.cacheTokens !== undefined) target.cacheTokens = source.cacheTokens;
  if (source.cacheInputTokens !== undefined) target.cacheInputTokens = source.cacheInputTokens;
  if (source.cacheWriteTokens !== undefined) target.cacheWriteTokens = source.cacheWriteTokens;
}

function addDefined(current: number | undefined, value: number): number {
  return (current ?? 0) + value;
}

function sumDefined(...values: Array<number | undefined>): number | undefined {
  let total: number | undefined;
  for (const value of values) {
    if (value !== undefined) total = addDefined(total, value);
  }
  return total;
}

function cacheCreationInputTokens(cacheCreation: Record<string, unknown> | undefined): number | undefined {
  if (!cacheCreation) return undefined;
  return sumDefined(
    numberField(cacheCreation.ephemeral_5m_input_tokens),
    numberField(cacheCreation.ephemeral_1h_input_tokens),
  );
}

function cacheTokenTotal(usage: UsageStats): number | undefined {
  return usage.cacheTokens ?? sumDefined(usage.cacheInputTokens, usage.cacheWriteTokens);
}

function recordField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readJsonObject(body: unknown): Record<string, unknown> | undefined {
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
}

function requireIdentity(req: Request, res: Response): string | undefined {
  if (req.identity) return req.identity;
  res.status(400).json(apiError('missing_identity', 'Request identity has not been resolved.'));
  return undefined;
}

function requireClaudeCodeOptimized(req: Request, res: Response): boolean | undefined {
  const resolved = resolveClaudeCodeOptimized(req);
  if (resolved.ok) return resolved.enabled;
  sendOpenAiLikeError(req, res, 400, resolved.message, 'invalid_request_error');
  return undefined;
}

function sendCompatibleError(req: Request, res: Response, err: unknown): void {
  if (err instanceof CopilotAuthNotReadyError) {
    res.status(err.status).json(apiError(err.code, err.message, err.details));
    return;
  }
  const status = proxyErrorStatus(err);
  sendOpenAiLikeError(req, res, status, errorMessage(err), proxyErrorType(err));
}

function sendOpenAiLikeError(req: Request, res: Response, status: number, message: string, type = 'api_error'): void {
  if (req.path.startsWith('/v1/messages')) {
    res.status(status).json({ type: 'error', error: { type, message } });
    return;
  }
  res.status(status).json({ error: { message, type } });
}

function sendAnthropicError(res: Response, status: number, type: string, message: string): void {
  res.status(status).type('application/json').json({ type: 'error', error: { type, message } });
}

function sendUnsupportedCompatiblePath(req: Request, res: Response, claudeCodeOptimized: boolean): void {
  const message =
    `Unsupported Copilot API path: ${req.originalUrl}. ` +
    supportedPathsMessage(claudeCodeOptimized);
  sendOpenAiLikeError(req, res, 404, message, 'invalid_request_error');
}

function supportedPathsMessage(claudeCodeOptimized: boolean): string {
  const paths = ['GET /v1/models', 'POST /chat/completions', 'POST /v1/messages', 'POST /responses'];
  if (claudeCodeOptimized) paths.splice(3, 0, 'POST /v1/messages/count_tokens');
  if (config.imageUploadMode !== 'off') paths.push('POST /copilot/chat/attachments');
  return `Supported paths: ${paths.join(', ')}.`;
}

function toClaudeCodeModel(model: ModelInfo): Record<string, unknown> {
  const capabilities = recordField(model.capabilities);
  const limits = recordField(capabilities?.limits);
  return {
    type: 'model',
    id: model.id,
    display_name: stringField(model.name) ?? model.id,
    created_at: '1970-01-01T00:00:00Z',
    max_input_tokens: numberField(limits?.max_context_window_tokens),
    max_tokens: numberField(limits?.max_output_tokens),
  };
}

function proxyErrorStatus(err: unknown): number {
  if (err instanceof CopilotModelPathError) return err.status;
  if (err instanceof CopilotApiError && (err.status === 401 || err.status === 403)) return err.status;
  return 502;
}

function proxyErrorType(err: unknown): string {
  return err instanceof CopilotModelPathError ? 'invalid_request_error' : 'api_error';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function recordRequestStat(input: Parameters<typeof persistRequestStat>[0]): Promise<void> {
  try {
    await persistRequestStat(input);
  } catch (err) {
    requestStatsLogger.error('write-failed', 'Failed to persist Proxy request statistics', {
      identity: input.identity,
      path: input.path,
      error: errorMessage(err),
    });
  }
}

async function invalidateUnauthorizedAuth(identity: string, accessToken: string | undefined, err: unknown): Promise<void> {
  if (accessToken && err instanceof CopilotApiError && err.status === 401) {
    await copilotAuthManager.invalidate(identity, accessToken);
  }
}
