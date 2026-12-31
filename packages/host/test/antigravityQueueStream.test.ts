import { describe, expect, it, vi } from 'vitest';
import { readPendingAgentMessages } from '../src/antigravityQueueStream.js';

const origin = 'http://127.0.0.1:4400';
const conversationId = 'test-conversation';
const trajectoryId = 'test-trajectory';
const csrfToken = 'fixture-token';
const identity = { conversationId, trajectoryId };
const headers = { 'Content-Type': 'application/connect+json' };
const fixture = { origin, csrfToken, conversationId, trajectoryId, canRead: () => true };

function frame(value: unknown, flags = 0) {
  const payload = Buffer.from(JSON.stringify(value));
  const bytes = Buffer.alloc(5 + payload.length);
  bytes[0] = flags;
  bytes.writeUInt32BE(payload.length, 1);
  payload.copy(bytes, 5);
  return bytes;
}

const update = (payload: Record<string, unknown>) => frame({ update: { ...identity, ...payload } });
const goalUpdate = (state = 'STATE_ACTIVE') => ({
  accumulatedSectionsUpdate: {
    accumulatedSections: [{
      key: 'goal',
      items: [{
        id: 'goal-record',
        value: {
          '@type': 'type.googleapis.com/exa.cortex_pb.GoalState',
          goalText: 'Verify the queue',
          state,
          startedAt: '2026-12-31T01:00:00Z',
          startStepIndex: '0',
        },
      }],
    }],
  },
});
const expectedGoal = { objective: 'Verify the queue', status: 'active', instanceId: expect.stringMatching(/^[a-f\d]{64}$/) };

function mockResponse(chunks: Uint8Array[], close = true) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (close) controller.close();
    },
    cancel,
  });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { headers }));
  return { fetchFn, cancel };
}

describe('Antigravity pending messages stream', () => {
  it('requests a bounded page, reads fragmented envelopes, orders opaque entries, and cancels early', async () => {
    const notice = update({ status: 'CASCADE_RUN_STATUS_RUNNING' });
    const first = { id: 'first', stepPayload: 'opaque' };
    const second = { id: 'second', custom: ['data'] };
    const snapshot = update({
      status: 'CASCADE_RUN_STATUS_IDLE',
      pendingAgentMessagesUpdate: { indices: [1, 0], pendingAgentMessages: [second, first], totalLength: 2 },
    });
    const { fetchFn, cancel } = mockResponse([
      notice.subarray(0, 3),
      Buffer.concat([notice.subarray(3), snapshot.subarray(0, 11)]),
      snapshot.subarray(11),
    ], false);

    await expect(readPendingAgentMessages({ ...fixture, fetchFn })).resolves.toEqual({
      messages: [first, second], status: 'CASCADE_RUN_STATUS_IDLE',
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    const [url, request] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`${origin}/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates`);
    expect(request).toMatchObject({ method: 'POST', redirect: 'error', headers: {
      ...headers, 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': csrfToken,
    } });
    const requestBytes = Buffer.from(request!.body as Uint8Array);
    expect(requestBytes[0]).toBe(0);
    expect(requestBytes.readUInt32BE(1)).toBe(requestBytes.length - 5);
    expect(JSON.parse(requestBytes.toString('utf8', 5))).toMatchObject({
      conversationId,
      subscriberId: expect.stringMatching(/^[\da-f-]{36}$/i),
      initialStepsPageBounds: { startIndex: 0, endIndexExclusive: 1 },
      disableRehydration: true,
    });
  });

  it('accepts explicit proto3 empty evidence and requires it to be present', async () => {
    const absent = mockResponse([update({ status: 'CASCADE_RUN_STATUS_IDLE' })]);
    const explicit = mockResponse([update({ pendingAgentMessagesUpdate: {} })]);
    await expect(readPendingAgentMessages({ ...fixture, fetchFn: absent.fetchFn })).resolves.toBeUndefined();
    await expect(readPendingAgentMessages({ ...fixture, fetchFn: explicit.fetchFn })).resolves.toEqual({ messages: [] });
  });

  it('attests a receipt at a complete frame without following a partial next frame', async () => {
    const messages = [{ id: 'pending' }];
    const queue = update({ pendingAgentMessagesUpdate: { indices: [0], pendingAgentMessages: messages, totalLength: 1 } });
    const next = update({ pendingAgentMessagesUpdate: {} });
    const clean = mockResponse([queue]);
    await expect(readPendingAgentMessages({ ...fixture, fetchFn: clean.fetchFn, attestQueue: 'receipt' }))
      .resolves.toEqual({ messages, attestedMessages: messages });

    const chunks = [Buffer.concat([queue, next.subarray(0, 3)]), next.subarray(3)];
    for (const attestQueue of [undefined, 'receipt'] as const) {
      const { fetchFn } = mockResponse(chunks);
      await expect(readPendingAgentMessages({ ...fixture, fetchFn, attestQueue })).resolves.toEqual({ messages });
    }
    const full = mockResponse(chunks);
    await expect(readPendingAgentMessages({ ...fixture, fetchFn: full.fetchFn, attestQueue: true }))
      .resolves.toEqual({ messages: [], attestedMessages: [] });
  });

  it('carries the latest attested status into a later queue-only update', async () => {
    const { fetchFn } = mockResponse([
      update({ status: 'CASCADE_RUN_STATUS_RUNNING' }),
      update({ status: 'CASCADE_RUN_STATUS_IDLE' }),
      update({ pendingAgentMessagesUpdate: {} }),
    ]);
    await expect(readPendingAgentMessages({ ...fixture, fetchFn })).resolves.toEqual({
      messages: [], status: 'CASCADE_RUN_STATUS_IDLE',
    });
  });

  it('carries the latest typed goal before, in, or after the first queue frame in a single chunk', async () => {
    const queued = { id: 'first' };
    const queue = { pendingAgentMessagesUpdate: { indices: [0], pendingAgentMessages: [queued], totalLength: 1 } };
    for (const chunks of [
      [update(goalUpdate()), update({ ...goalUpdate('STATE_COMPLETED'), ...queue })],
      [Buffer.concat([update(goalUpdate()), update(queue), update(goalUpdate('STATE_COMPLETED'))])],
    ]) {
      const { fetchFn, cancel } = mockResponse(chunks, false);
      await expect(readPendingAgentMessages({ ...fixture, fetchFn })).resolves.toEqual({
        messages: [queued], goal: { ...expectedGoal, status: 'complete' },
      });
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });

  it('joins fragmented initial goal data across reads without waiting for a permanent subscription', async () => {
    const queue = update({ pendingAgentMessagesUpdate: {} });
    const section = update(goalUpdate());
    const split = mockResponse([queue, section.subarray(0, 2), section.subarray(2)], false);
    await expect(readPendingAgentMessages({ ...fixture, fetchFn: split.fetchFn, waitForGoal: true }))
      .resolves.toEqual({ messages: [], goal: expectedGoal });
    expect(split.cancel).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    try {
      const idle = mockResponse([queue], false);
      const lookup = readPendingAgentMessages({ ...fixture, fetchFn: idle.fetchFn, waitForGoal: true });
      await vi.advanceTimersByTimeAsync(80);
      expect(idle.cancel).toHaveBeenCalledTimes(1);
      await expect(lookup).resolves.toEqual({ messages: [] });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('reads only the goal and verified status for a caller that already has a queue', async () => {
    const { fetchFn, cancel } = mockResponse([
      update({ pendingAgentMessagesUpdate: {} }),
      update({ ...goalUpdate(), status: 'CASCADE_RUN_STATUS_IDLE' }),
    ], false);
    await expect(readPendingAgentMessages({ ...fixture, fetchFn, goalOnly: true })).resolves.toEqual({
      goal: expectedGoal, status: 'CASCADE_RUN_STATUS_IDLE',
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('returns a goal without inventing queue evidence on EOF or a clean Connect terminal frame', async () => {
    const goal = update(goalUpdate('STATE_CANCELLED'));
    for (const { fetchFn } of [
      mockResponse([goal]),
      mockResponse([goal, frame({ metadata: { 'test-trailer': ['ok'] } }, 2)], false),
    ]) {
      await expect(readPendingAgentMessages({ ...fixture, fetchFn })).resolves.toEqual({
        goal: { ...expectedGoal, status: 'cancelled' },
      });
    }
  });

  it('drops cached goal evidence after a replay, malformed or partial update, or identity mismatch', async () => {
    const queue = update({ pendingAgentMessagesUpdate: {} });
    for (const invalid of [
      frame({ update: { ...identity, ...goalUpdate() }, replayingSnapshot: true }),
      update({ accumulatedSectionsUpdate: { accumulatedSections: [] } }),
      update({ accumulatedSectionsUpdate: { accumulatedSections: null } }),
      update({ pendingAgentMessagesUpdate: { totalLength: 1 } }),
      update({ ...goalUpdate(), trajectoryId: 'another-trajectory' }),
      update({ ...goalUpdate(), conversationId: 'another-conversation' }),
      frame({ error: { code: 'unavailable' } }, 2),
      queue.subarray(0, queue.length - 1),
    ]) {
      const { fetchFn } = mockResponse([update(goalUpdate()), invalid]);
      await expect(readPendingAgentMessages({ ...fixture, fetchFn })).resolves.toBeUndefined();

      const queueFirst = mockResponse([Buffer.concat([queue, update(goalUpdate()), invalid])]);
      await expect(readPendingAgentMessages({ ...fixture, fetchFn: queueFirst.fetchFn })).resolves.toEqual({ messages: [] });
    }
  });

  it('preserves a goal at the deadline only at a full frame boundary and with current permission', async () => {
    vi.useFakeTimers();
    try {
      for (const condition of ['allowed', 'partial', 'revoked']) {
        let allowed = true;
        const chunks = [update({ ...goalUpdate(), status: 'CASCADE_RUN_STATUS_IDLE' })];
        if (condition === 'partial') chunks.push(update({}).subarray(0, 3));
        const { fetchFn, cancel } = mockResponse(chunks, false);
        const result = readPendingAgentMessages({ ...fixture, fetchFn, canRead: () => allowed });
        await vi.advanceTimersByTimeAsync(0);
        if (condition === 'revoked') allowed = false;
        await vi.advanceTimersByTimeAsync(1_500);
        await expect(result).resolves.toEqual(condition === 'allowed' ? {
          goal: expectedGoal, status: 'CASCADE_RUN_STATUS_IDLE',
        } : undefined);
        expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        expect(cancel).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { indices: [0], pendingAgentMessages: [{}], totalLength: 2 },
    { indices: [0, 0], pendingAgentMessages: [{}, {}], totalLength: 2 },
    { indices: [0, 2], pendingAgentMessages: [{}, {}], totalLength: 2 },
    { indices: [0], pendingAgentMessages: [null], totalLength: 1 },
    { indices: [0], pendingAgentMessages: [{}], totalLength: '1' },
    { totalLength: null },
    { unknown: [] },
    null,
  ])('rejects invalid or partial queue evidence %j', async pendingAgentMessagesUpdate => {
    const { fetchFn } = mockResponse([update({ pendingAgentMessagesUpdate })]);
    await expect(readPendingAgentMessages({ ...fixture, fetchFn })).resolves.toBeUndefined();
  });

  it('requires both matching identities in the same update', async () => {
    for (const payload of [
      { conversationId },
      { trajectoryId },
      { ...identity, conversationId: 'another-conversation' },
      { ...identity, trajectoryId: 'another-trajectory' },
    ]) {
      const bad = frame({ update: { ...payload, pendingAgentMessagesUpdate: {} } });
      const { fetchFn } = mockResponse([update({}), bad]);
      await expect(readPendingAgentMessages({ ...fixture, fetchFn })).resolves.toBeUndefined();
    }
  });

  it('rejects terminal, error, compressed, truncated and oversized frames', async () => {
    const valid = update({ pendingAgentMessagesUpdate: {} });
    const oversized = Buffer.alloc(5);
    oversized.writeUInt32BE(512 * 1024, 1);
    for (const bytes of [
      frame({}, 2),
      frame({ error: { code: 'unavailable' } }, 2),
      frame({ update: { ...identity, pendingAgentMessagesUpdate: {} } }, 1),
      valid.subarray(0, valid.length - 1),
      valid.subarray(0, 4),
      oversized,
      Buffer.concat([valid, Buffer.alloc(512 * 1024)]),
    ]) {
      const { fetchFn } = mockResponse([bytes]);
      await expect(readPendingAgentMessages({ ...fixture, fetchFn })).resolves.toBeUndefined();
    }
  });

  it('keeps credentials local and rechecks read permission before returning evidence', async () => {
    const { fetchFn } = mockResponse([]);
    for (const badOrigin of ['https://127.0.0.1:4400', 'http://example.com:4400', `${origin}/custom`, 'http://user@127.0.0.1:4400']) {
      await expect(readPendingAgentMessages({ ...fixture, origin: badOrigin, fetchFn })).resolves.toBeUndefined();
    }
    await expect(readPendingAgentMessages({ ...fixture, fetchFn, canRead: () => false })).resolves.toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();

    const stream = mockResponse([update({ pendingAgentMessagesUpdate: {} })], false);
    const canRead = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    await expect(readPendingAgentMessages({ ...fixture, ...stream, canRead })).resolves.toBeUndefined();
    expect(stream.cancel).toHaveBeenCalledTimes(1);
  });

  it('aborts and cancels a stalled stream within the deadline', async () => {
    vi.useFakeTimers();
    try {
      const { fetchFn, cancel } = mockResponse([], false);
      const result = readPendingAgentMessages({ ...fixture, fetchFn });
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(result).resolves.toBeUndefined();
      expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a stalled request before headers and cancels any late body', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const pending = new Promise<Response>(resolve => {
        setTimeout(() => resolve(new Response(new ReadableStream({ cancel }), { headers })), 2_000);
      });
      const fetchFn = vi.fn<typeof fetch>().mockReturnValue(pending);
      const result = readPendingAgentMessages({ ...fixture, fetchFn });
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(result).resolves.toBeUndefined();
      expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

      await vi.advanceTimersByTimeAsync(500);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('marks only a complete live queue as attested, preserving display-only fallback', async () => {
  const queue = { pendingAgentMessagesUpdate: { indices: [0], pendingAgentMessages: [{ id: 'message' }], totalLength: 1 } };
  const expected = [{ id: 'message' }];
  for (const buffer of [
    update(queue),
    Buffer.concat([update(queue), frame({}, 2)]),
  ]) {
    const { fetchFn } = mockResponse([buffer]);
    await expect(readPendingAgentMessages({ ...fixture, fetchFn, attestQueue: true })).resolves
      .toEqual({ messages: expected, attestedMessages: expected });
  }

  for (const buffer of [
    frame({ update: { ...identity, ...queue }, replayingSnapshot: true }),
    Buffer.concat([update(queue), update({ conversationId: 'different' })]),
    Buffer.concat([update(queue), update({ pendingAgentMessagesUpdate: { totalLength: 4 } })]),
    Buffer.concat([update(queue), update({ status: 'CASCADE_RUN_STATUS_IDLE' }).subarray(0, 2)]),
    Buffer.concat([update(queue), frame({ error: { code: 'unavailable' } }, 2)]),
  ]) {
    const { fetchFn } = mockResponse([buffer]);
    await expect(readPendingAgentMessages({ ...fixture, fetchFn, attestQueue: true })).resolves.toEqual({ messages: expected });
  }
});
