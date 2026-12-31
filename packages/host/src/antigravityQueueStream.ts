import { randomUUID } from 'node:crypto';
import type { ObservedCodexNativeGoal } from '@extalia/platform';
import { readAntigravityGoal } from './antigravityGoal.js';

interface QueueStreamOptions {
  origin: string;
  csrfToken: string;
  fetchFn: typeof fetch;
  canRead(): boolean;
  conversationId: string;
  trajectoryId: string;
  goalOnly?: boolean;
  waitForGoal?: boolean;
  attestQueue?: boolean | 'receipt';
}

type Message = Record<string, unknown>;
type Snapshot = { messages?: Message[]; attestedMessages?: Message[]; status?: string; goal?: ObservedCodexNativeGoal };

const STREAM_PATH = '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates';
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 1_500;
const HEADER_BYTES = 5;
const GOAL_GRACE_MS = 75;

function record(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function streamUrl(origin: string): URL | undefined {
  try {
    const url = new URL(origin);
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.port &&
      !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) {
      url.pathname = STREAM_PATH;
      return url;
    }
  } catch { /* A malformed origin cannot receive a token. */ }
}

function streamRequest(conversationId: string): Uint8Array<ArrayBuffer> {
  const page = { startIndex: 0, endIndexExclusive: 1 };
  const json = new TextEncoder().encode(JSON.stringify({
    conversationId,
    subscriberId: randomUUID(),
    disableRehydration: true,
    initialStepsPageBounds: page,
    initialGeneratorMetadatasPageBounds: page,
    initialExecutorMetadatasPageBounds: page,
  }));
  const frame = new Uint8Array(HEADER_BYTES + json.length);
  new DataView(frame.buffer).setUint32(1, json.length);
  frame.set(json, HEADER_BYTES);
  return frame;
}

function completeMessages(update: unknown): Message[] | undefined {
  if (!record(update) || Object.keys(update).some(key => !['indices', 'pendingAgentMessages', 'totalLength'].includes(key))) return;
  const { totalLength = 0, indices = [], pendingAgentMessages = [] } = update;
  if (typeof totalLength !== 'number' || !Number.isSafeInteger(totalLength) || totalLength < 0 ||
    !Array.isArray(indices) || !Array.isArray(pendingAgentMessages) ||
    indices.length !== totalLength || pendingAgentMessages.length !== totalLength) return;
  const ordered = new Array<Message>(totalLength);
  for (let position = 0; position < totalLength; position++) {
    const index: unknown = indices[position];
    const message: unknown = pendingAgentMessages[position];
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= totalLength || ordered[index] || !record(message)) return;
    ordered[index] = message;
  }
  return ordered;
}

async function readSnapshot(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: QueueStreamOptions,
  signal: AbortSignal,
  progress: { snapshot?: Snapshot; waitForSection(): void },
): Promise<Snapshot | undefined> {
  const buffer = Buffer.allocUnsafe(MAX_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let received = 0;
  let offset = 0;
  let lastStatus: string | undefined;
  let goal: ObservedCodexNativeGoal | undefined;
  let queue: Snapshot | undefined;
  let sawSections = false;
  let attested = false;
  const finish = () => queue || goal ? {
    ...queue,
    ...(options.attestQueue && attested && queue?.messages ? { attestedMessages: queue.messages } : {}),
    ...(lastStatus === undefined ? {} : { status: lastStatus }),
    ...(goal ? { goal } : {}),
  } : undefined;

  while (!signal.aborted && options.canRead()) {
    const next = await reader.read();
    if (signal.aborted || !options.canRead()) return;
    if (next.done) return progress.snapshot;
    progress.snapshot = queue;
    if (!next.value.byteLength || next.value.byteLength > MAX_BYTES - received) return;
    buffer.set(next.value, received);
    received += next.value.byteLength;

    while (received - offset >= HEADER_BYTES) {
      const flags = buffer[offset];
      if (flags !== 0 && flags !== 2) return queue;
      const length = buffer.readUInt32BE(offset + 1);
      const end = offset + HEADER_BYTES + length;
      if (end > MAX_BYTES) return queue;
      if (end > received) break;

      let payload: unknown;
      try {
        payload = JSON.parse(decoder.decode(buffer.subarray(offset + HEADER_BYTES, end)));
      } catch {
        return queue;
      }
      offset = end;
      if (flags === 2) {
        // A successful Connect end envelope closes a complete observation.
        if (end === received && record(payload) &&
          Object.keys(payload).every(key => key === 'metadata') &&
          (payload.metadata === undefined || (record(payload.metadata) &&
            Object.values(payload.metadata).every(values => Array.isArray(values) &&
              values.every(value => typeof value === 'string'))))) return finish();
        return queue;
      }
      if (!record(payload) || !record(payload.update)) return queue;
      const {
        conversationId, trajectoryId, pendingAgentMessagesUpdate, status, accumulatedSectionsUpdate, replayingSnapshot,
      } = payload.update;
      if (conversationId !== options.conversationId || trajectoryId !== options.trajectoryId ||
        (status !== undefined && (typeof status !== 'string' || status.length === 0))) return queue;
      if (status !== undefined) lastStatus = status;
      const replaying = (payload.replayingSnapshot !== undefined && payload.replayingSnapshot !== false) ||
        (replayingSnapshot !== undefined && replayingSnapshot !== false);
      if (replaying) {
        goal = undefined;
        attested = false;
      } else if (accumulatedSectionsUpdate !== undefined) {
        sawSections = true;
        goal = readAntigravityGoal(accumulatedSectionsUpdate, conversationId, trajectoryId);
      }
      if (pendingAgentMessagesUpdate !== undefined) {
        const messages = completeMessages(pendingAgentMessagesUpdate);
        if (signal.aborted || !options.canRead()) return;
        if (!messages) return queue;
        if (!options.goalOnly) {
          queue = { messages, ...(lastStatus === undefined ? {} : { status: lastStatus }) };
          attested = !replaying;
        }
      }
    }
    // A local daemon can split the initial queue and goal over separate chunks.
    // Only display reads wait briefly. Delivery and receipt checks return immediately.
    if (queue) {
      if (!options.waitForGoal || sawSections) {
        if (received === offset) return finish();
        // Receipt reads can attest a clean boundary without waiting on a partial next frame.
        if (options.attestQueue !== true) return queue;
      }
      // A partial trailing frame may contain a newer queue. Keep it display-only.
      progress.snapshot = options.attestQueue && received === offset ? finish() : queue;
      if (options.waitForGoal) progress.waitForSection();
    }
    if (received === offset) {
      progress.snapshot = finish();
      if (options.goalOnly && progress.snapshot) return progress.snapshot;
    }
  }
}

/** Observe a complete queue or a typed goal through a bounded live subscription. */
export async function readPendingAgentMessages(options: QueueStreamOptions): Promise<Snapshot | undefined> {
  const url = streamUrl(options.origin);
  if (!url || !options.conversationId || !options.trajectoryId || !options.csrfToken ||
    options.csrfToken.length > 4_096 || /[\0\r\n]/.test(options.csrfToken) || !options.canRead()) return;

  const controller = new AbortController();
  const { signal } = controller;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>(resolve => {
    timeout = setTimeout(() => resolve(undefined), TIMEOUT_MS);
  });
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  try {
    response = await Promise.race([deadline, options.fetchFn(url.href, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/connect+json',
        'Connect-Protocol-Version': '1',
        'Connect-Timeout-Ms': String(TIMEOUT_MS),
        'x-codeium-csrf-token': options.csrfToken,
      },
      body: streamRequest(options.conversationId),
      signal,
    }).then(result => {
      if (signal.aborted) {
        void result.body?.cancel().catch(() => {});
        return undefined;
      }
      return result;
    })]);

    if (!response?.ok || response.redirected || !response.body || signal.aborted || !options.canRead() ||
      !/^application\/connect\+json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')) return;
    const encoding = response.headers.get('content-encoding');
    if (encoding && encoding.toLowerCase() !== 'identity') return;
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) return;

    reader = response.body.getReader();
    let finishGrace!: () => void;
    const sectionDeadline = new Promise<void>(resolve => { finishGrace = resolve; });
    const progress = {
      snapshot: undefined as Snapshot | undefined,
      waitForSection() { grace ??= setTimeout(finishGrace, GOAL_GRACE_MS); },
    };
    const snapshot = await Promise.race([
      deadline.then(() => progress.snapshot),
      sectionDeadline.then(() => progress.snapshot),
      readSnapshot(reader, options, signal, progress),
    ]);
    return snapshot && !signal.aborted && options.canRead() ? snapshot : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    clearTimeout(grace);
    // Cancellation can wait on the stream's underlying source, so do not await it.
    if (reader) {
      const openReader = reader;
      void openReader.cancel().catch(() => {}).finally(() => openReader.releaseLock());
    } else if (response?.body) {
      void response.body.cancel().catch(() => {});
    }
    controller.abort();
  }
}
