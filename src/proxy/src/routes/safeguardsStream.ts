import type { Response } from 'express';
import {
  unavailableSafeguardResults,
  type PendingToolUse,
  type SafeguardResultEntry,
} from './safeguards.js';

const MAX_STREAM_TOOL_JSON_BYTES = 512 * 1024;

interface TrackedToolBlock {
  index: number;
  order: number;
  id?: string;
  name: string;
  initialInput: unknown;
  jsonChunks: string[];
  jsonBytes: number;
  oversized: boolean;
  stopped: boolean;
}

export interface SafeguardsSseRelayOptions {
  res: Response;
  filterCopilotDone: boolean;
  onEvent: (eventText: string) => void;
  evaluate: (toolUses: PendingToolUse[]) => Promise<SafeguardResultEntry[]>;
}

/**
 * Relays Anthropic Messages SSE events in real time while aggregating tool_use blocks
 * and holding only the final `message_delta` (plus trailing `message_stop`) until
 * `delta.safeguard_results` can be injected.
 */
export class SafeguardsSseRelay {
  private buffer = '';
  private readonly toolBlocks = new Map<number, TrackedToolBlock>();
  private blockOrder = 0;
  private lastBlockIndex: number | undefined;
  private stopReason: string | undefined;
  private upstreamProvidedSafeguards = false;
  private heldMessageDelta: { eventText: string; separator: string } | undefined;
  private heldTrailingFrames: string[] = [];

  constructor(private readonly options: SafeguardsSseRelayOptions) {}

  push(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const boundary = nextSseEventBoundary(this.buffer);
      if (!boundary) return;
      const eventText = this.buffer.slice(0, boundary.eventEnd);
      const separator = this.buffer.slice(boundary.eventEnd, boundary.nextEventStart);
      this.buffer = this.buffer.slice(boundary.nextEventStart);
      this.processEvent(eventText, separator);
    }
  }

  async finish(): Promise<void> {
    if (this.buffer) {
      const remainder = this.buffer;
      this.buffer = '';
      this.processEvent(remainder, '');
    }

    if (!this.heldMessageDelta || this.upstreamProvidedSafeguards) {
      this.flushHeldAsIs();
      return;
    }

    const assembled = this.assembleToolUses();
    const results = assembled.valid
      ? await this.options.evaluate(assembled.toolUses)
      : unavailableSafeguardResults();

    if (this.options.res.destroyed || this.options.res.writableEnded) {
      this.clearHeld();
      return;
    }

    const updatedDelta = injectSafeguardResultsIntoSseEvent(this.heldMessageDelta.eventText, results);
    this.options.res.write(updatedDelta + this.heldMessageDelta.separator);
    for (const frame of this.heldTrailingFrames) {
      this.options.res.write(frame);
    }
    this.clearHeld();
  }

  /** Flushes any held frames verbatim if the upstream stream fails mid-flight. */
  abortFlush(): void {
    if (this.options.res.destroyed || this.options.res.writableEnded) {
      this.clearHeld();
      return;
    }
    this.flushHeldAsIs();
  }

  private processEvent(eventText: string, separator: string): void {
    this.options.onEvent(eventText);
    if (this.options.filterCopilotDone && isCopilotDoneEvent(eventText)) return;

    const rawFrame = eventText + separator;
    const data = parseSseJsonData(eventText);
    const eventType = typeof data?.type === 'string' ? data.type : sseEventName(eventText);

    if (eventType === 'content_block_start' && data) {
      this.handleContentBlockStart(data);
    } else if (eventType === 'content_block_delta' && data) {
      this.handleContentBlockDelta(data);
    } else if (eventType === 'content_block_stop' && data) {
      this.handleContentBlockStop(data);
    } else if (eventType === 'message_delta' && data) {
      const delta = recordField(data.delta);
      if (typeof delta?.stop_reason === 'string') this.stopReason = delta.stop_reason;

      if (Array.isArray(delta?.safeguard_results)) {
        this.upstreamProvidedSafeguards = true;
        this.flushHeldAsIs();
        this.options.res.write(rawFrame);
        return;
      }

      if (!this.upstreamProvidedSafeguards) {
        // Only the final message_delta carries safeguard_results; release any earlier one.
        if (this.heldMessageDelta) this.flushHeldAsIs();
        this.heldMessageDelta = { eventText, separator };
        this.heldTrailingFrames = [];
        return;
      }
    } else if (this.heldMessageDelta && !this.upstreamProvidedSafeguards) {
      // Keep message_stop (and any trailing event) strictly after the held message_delta.
      this.heldTrailingFrames.push(rawFrame);
      return;
    }

    this.options.res.write(rawFrame);
  }

  private handleContentBlockStart(data: Record<string, unknown>): void {
    const index = typeof data.index === 'number' ? data.index : undefined;
    if (index === undefined) return;
    this.lastBlockIndex = index;

    const block = recordField(data.content_block);
    if (block?.type !== 'tool_use') return;

    const id = typeof block.id === 'string' && block.id.trim() ? block.id : undefined;
    const name = typeof block.name === 'string' && block.name.trim() ? block.name : 'unknown_tool';
    this.toolBlocks.set(index, {
      index,
      order: this.blockOrder++,
      id,
      name,
      initialInput: block.input ?? {},
      jsonChunks: [],
      jsonBytes: 0,
      oversized: false,
      stopped: false,
    });
  }

  private handleContentBlockDelta(data: Record<string, unknown>): void {
    const index = typeof data.index === 'number' ? data.index : undefined;
    if (index === undefined) return;
    const block = this.toolBlocks.get(index);
    if (!block || block.oversized) return;

    const delta = recordField(data.delta);
    if (delta?.type !== 'input_json_delta' || typeof delta.partial_json !== 'string') return;

    block.jsonBytes += Buffer.byteLength(delta.partial_json, 'utf8');
    if (block.jsonBytes > MAX_STREAM_TOOL_JSON_BYTES) {
      block.oversized = true;
      block.jsonChunks = [];
      return;
    }
    block.jsonChunks.push(delta.partial_json);
  }

  private handleContentBlockStop(data: Record<string, unknown>): void {
    const index = typeof data.index === 'number' ? data.index : undefined;
    if (index === undefined) return;
    const block = this.toolBlocks.get(index);
    if (block) block.stopped = true;
  }

  private assembleToolUses(): { valid: boolean; toolUses: PendingToolUse[] } {
    const ordered = [...this.toolBlocks.values()].sort((a, b) => a.order - b.order);
    const seenIds = new Set<string>();
    const toolUses: PendingToolUse[] = [];

    for (const block of ordered) {
      if (!block.id || seenIds.has(block.id)) {
        return { valid: false, toolUses: [] };
      }
      seenIds.add(block.id);

      if (block.oversized) {
        toolUses.push({ id: block.id, name: block.name, input: {}, unavailableReason: 'input_too_long' });
        continue;
      }

      const truncatedByStopReason = this.stopReason === 'max_tokens' && block.index === this.lastBlockIndex;
      if (!block.stopped || truncatedByStopReason) {
        toolUses.push({ id: block.id, name: block.name, input: {}, unavailableReason: 'truncated' });
        continue;
      }

      const joined = block.jsonChunks.join('').trim();
      if (!joined) {
        toolUses.push({ id: block.id, name: block.name, input: block.initialInput ?? {} });
        continue;
      }

      try {
        toolUses.push({ id: block.id, name: block.name, input: JSON.parse(joined) });
      } catch {
        toolUses.push({ id: block.id, name: block.name, input: {}, unavailableReason: 'truncated' });
      }
    }

    return { valid: true, toolUses };
  }

  private flushHeldAsIs(): void {
    if (this.heldMessageDelta) {
      this.options.res.write(this.heldMessageDelta.eventText + this.heldMessageDelta.separator);
    }
    for (const frame of this.heldTrailingFrames) {
      this.options.res.write(frame);
    }
    this.clearHeld();
  }

  private clearHeld(): void {
    this.heldMessageDelta = undefined;
    this.heldTrailingFrames = [];
  }
}

export function injectSafeguardResultsIntoSseEvent(
  eventText: string,
  results: SafeguardResultEntry[],
): string {
  const data = parseSseJsonData(eventText);
  if (!data) return eventText;

  const existingDelta = recordField(data.delta) ?? {};
  const updated = {
    ...data,
    delta: {
      ...existingDelta,
      safeguard_results: results,
    },
  };

  const newline = eventText.includes('\r\n') ? '\r\n' : '\n';
  const nonDataLines = eventText.split(/\r?\n/).filter((line) => !line.startsWith('data:'));
  return [...nonDataLines, `data: ${JSON.stringify(updated)}`].join(newline);
}

function nextSseEventBoundary(buffer: string): { eventEnd: number; nextEventStart: number } | undefined {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return undefined;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { eventEnd: crlf, nextEventStart: crlf + 4 };
  return { eventEnd: lf, nextEventStart: lf + 2 };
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

function parseSseJsonData(eventText: string): Record<string, unknown> | undefined {
  const raw = sseData(eventText);
  if (!raw || raw === '[DONE]') return undefined;
  try {
    return recordField(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function recordField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
