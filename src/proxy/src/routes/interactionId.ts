import { createHash, randomUUID, type Hash } from 'node:crypto';
import type { CopilotApiPath } from '../copilot/copilotClient.js';

export type HeaderGetter = (name: string) => string | undefined;

// Fixed namespace UUID (16 bytes) dedicated to deterministic proxy X-Interaction-Id generation.
const INTERACTION_ID_NAMESPACE = Buffer.from('6b2f9e34c8a14d5e9f071b4c2d8a6e31', 'hex');
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const METADATA_SESSION_SUFFIX = /(?:^|_)session_(.+)$/i;

const EXPLICIT_SESSION_HEADERS = [
  'x-interaction-id',
  'x-claude-code-session-id',
  'x-session-affinity',
  'x-opencode-session',
  'x-opencode-parent-session-id',
  'x-parent-session-id',
  'x-opencode-session-id',
  'x-session-id',
  'session_id',
] as const;

const SUBAGENT_HEADERS = [
  'x-claude-code-agent-id',
  'x-opencode-parent-session-id',
  'x-parent-session-id',
] as const;

/**
 * Resolves a stable, stateless session-scoped X-Interaction-Id for Copilot API calls.
 * All resolved inputs are hashed with `identity` into an RFC 4122 UUIDv5 to keep accounts isolated.
 */
export function resolveInteractionId(
  identity: string,
  path: CopilotApiPath,
  body: Record<string, unknown>,
  getHeader?: HeaderGetter,
): string {
  const explicit = readExplicitSessionHeader(getHeader) ?? readBodySessionToken(body);
  if (explicit) return uuidv5(`explicit\0${identity}\0${explicit}`);

  const fingerprint = computeConversationFingerprint(path, body);
  if (fingerprint) {
    return uuidv5(`fingerprint\0${identity}\0${fingerprint.systemHash}\0${fingerprint.firstUserHash}`);
  }

  return randomUUID();
}

export function hasSubagentHeader(getHeader?: HeaderGetter): boolean {
  if (!getHeader) return false;
  return SUBAGENT_HEADERS.some((name) => normalizeSessionToken(getHeader(name)) !== undefined);
}

function readExplicitSessionHeader(getHeader?: HeaderGetter): string | undefined {
  if (!getHeader) return undefined;
  for (const name of EXPLICIT_SESSION_HEADERS) {
    const token = normalizeSessionToken(getHeader(name));
    if (token) return token;
  }
  return undefined;
}

function readBodySessionToken(body: Record<string, unknown>): string | undefined {
  const cacheKey = normalizeSessionToken(body.prompt_cache_key);
  if (cacheKey) return cacheKey;

  const metadata = recordField(body.metadata);
  if (typeof metadata?.user_id === 'string') {
    return extractSessionFromMetadataUserId(metadata.user_id);
  }
  return undefined;
}

function extractSessionFromMetadataUserId(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = recordField(JSON.parse(trimmed));
      const sessionId = normalizeSessionToken(parsed?.session_id);
      if (sessionId) return sessionId;
    } catch {
      // Not valid JSON; fall through to suffix matching.
    }
  }

  const match = METADATA_SESSION_SUFFIX.exec(trimmed);
  return match ? normalizeSessionToken(match[1]) : undefined;
}

function normalizeSessionToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return undefined;
  return trimmed;
}

interface ConversationFingerprint {
  systemHash: string;
  firstUserHash: string;
}

function computeConversationFingerprint(
  path: CopilotApiPath,
  body: Record<string, unknown>,
): ConversationFingerprint | undefined {
  const extracted = extractOpeningContext(path, body);
  const firstUserHash = hashSemanticValue(extracted.firstUser);
  if (!firstUserHash) return undefined;
  const systemHash = hashSemanticValue(extracted.system) ?? '';
  return { systemHash, firstUserHash };
}

function extractOpeningContext(
  path: CopilotApiPath,
  body: Record<string, unknown>,
): { system: unknown; firstUser: unknown } {
  if (path.startsWith('/v1/messages')) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const firstUser = messages.find((item) => recordField(item)?.role === 'user');
    return { system: body.system, firstUser: recordField(firstUser)?.content };
  }

  if (path === '/chat/completions') {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system: unknown[] = [];
    for (const item of messages) {
      const record = recordField(item);
      if (record?.role === 'system' || record?.role === 'developer') system.push(record.content);
      else break;
    }
    const firstUser = messages.find((item) => recordField(item)?.role === 'user');
    return { system, firstUser: recordField(firstUser)?.content };
  }

  // /responses
  const system: unknown[] = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) system.push(body.instructions);
  if (typeof body.input === 'string') return { system, firstUser: body.input };

  const input = Array.isArray(body.input) ? body.input : [];
  for (const item of input) {
    const record = recordField(item);
    if (record?.role === 'system' || record?.role === 'developer') system.push(record.content);
    else break;
  }
  const firstUser = input.find((item) => recordField(item)?.role === 'user');
  return { system, firstUser: recordField(firstUser)?.content };
}

function hashSemanticValue(value: unknown): string | undefined {
  const hash = createHash('sha256');
  return updateSemanticHash(hash, value) ? hash.digest('hex') : undefined;
}

function updateSemanticHash(hash: Hash, value: unknown): boolean {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return false;
    hash.update('str:');
    hash.update(trimmed);
    hash.update('\0');
    return true;
  }

  if (Array.isArray(value)) {
    let contributed = false;
    for (const item of value) {
      if (updateSemanticHash(hash, item)) contributed = true;
    }
    return contributed;
  }

  const record = recordField(value);
  if (!record) return false;

  if (typeof record.text === 'string') {
    const trimmed = record.text.trim();
    if (!trimmed) return false;
    hash.update('text:');
    hash.update(trimmed);
    hash.update('\0');
    return true;
  }

  if (record.type === 'image_url') {
    const url = typeof record.image_url === 'string'
      ? record.image_url
      : typeof recordField(record.image_url)?.url === 'string'
        ? (recordField(record.image_url)?.url as string)
        : undefined;
    if (!url) return false;
    hash.update('img:');
    hash.update(url);
    hash.update('\0');
    return true;
  }

  if (record.type === 'input_image') {
    const src = typeof record.image_url === 'string'
      ? record.image_url
      : typeof record.file_id === 'string'
        ? record.file_id
        : undefined;
    if (!src) return false;
    hash.update('img:');
    hash.update(src);
    hash.update('\0');
    return true;
  }

  if (record.type === 'image') {
    const source = recordField(record.source);
    if (!source) return false;
    if (typeof source.url === 'string' && source.url) {
      hash.update('img:url:');
      hash.update(source.url);
      hash.update('\0');
      return true;
    }
    if (typeof source.data === 'string' && source.data) {
      hash.update('img:b64:');
      if (typeof source.media_type === 'string') hash.update(source.media_type);
      hash.update(':');
      hash.update(source.data);
      hash.update('\0');
      return true;
    }
    return false;
  }

  if (record.content !== undefined) {
    let contributed = false;
    if (typeof record.type === 'string') {
      hash.update('block:');
      hash.update(record.type);
      hash.update('\0');
      contributed = true;
    }
    if (typeof record.tool_use_id === 'string') {
      hash.update('tool_use_id:');
      hash.update(record.tool_use_id);
      hash.update('\0');
      contributed = true;
    }
    if (updateSemanticHash(hash, record.content)) contributed = true;
    return contributed;
  }

  // Fallback for other structured blocks (e.g. document/file blocks), skipping volatile cache_control metadata.
  const keys = Object.keys(record).filter((key) => key !== 'cache_control').sort();
  let contributed = false;
  for (const key of keys) {
    const child = record[key];
    if (child === undefined || child === null) continue;
    hash.update('k:');
    hash.update(key);
    hash.update('=');
    if (typeof child === 'string' || typeof child === 'number' || typeof child === 'boolean') {
      hash.update(String(child));
      hash.update('\0');
      contributed = true;
    } else if (updateSemanticHash(hash, child)) {
      contributed = true;
    }
  }
  return contributed;
}

function uuidv5(name: string): string {
  const digest = createHash('sha1').update(INTERACTION_ID_NAMESPACE).update(name, 'utf8').digest();
  const bytes = digest.subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function recordField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
