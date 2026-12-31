import { expect, it, vi } from 'vitest';
import type { ObserveTeamRequest, ObserveTeamSnapshot, TeamFeedSource, TeamSourceLink } from '@extalia/platform';
import { sameTeamConversation, submitWithReceipt } from '../src/observe/teamAdmission';

const conversation: TeamFeedSource = {
  sourceId: 'codex',
  sessionId: 'observed-1',
  threadId: '11111111-1111-4111-8111-111111111111',
};
const sourceLink: TeamSourceLink = {
  sourceId: 'codex',
  sessionId: 'observed-1',
  threadId: '11111111-1111-4111-8111-111111111111',
  itemId: 'item-1',
};
const policy = { supervisor: { id: 'codex', model: 'one' }, workers: [{ id: 'second', model: 'two' }] };
const baseSnapshot: ObserveTeamSnapshot = {
  workspaceId: 'w',
  revision: 3,
  ...policy,
  routeKey: 'saved',
  runs: [],
  runtimes: [],
  activity: { queued: 1, paused: false },
};
const baseRequest: Extract<ObserveTeamRequest, { action: 'submit' }> = {
  action: 'submit',
  workspaceId: 'w',
  id: 'req-1',
  routeKey: 'saved',
  goal: 'Review this change',
};

it('compares supervisor conversations strictly and rejects malformed values', () => {
  expect(sameTeamConversation(undefined, undefined)).toBe(true);
  expect(sameTeamConversation(conversation, undefined)).toBe(false);
  expect(sameTeamConversation(undefined, conversation)).toBe(false);
  expect(sameTeamConversation(conversation, { ...conversation })).toBe(true);
  expect(sameTeamConversation(conversation, { ...conversation, sourceId: 'claude-code' })).toBe(false);
  expect(sameTeamConversation(conversation, { ...conversation, sessionId: 'other' })).toBe(false);
  expect(sameTeamConversation(conversation, { ...conversation, threadId: 'other' })).toBe(false);
  expect(sameTeamConversation(
    conversation,
    { ...conversation, extra: true } as unknown as TeamFeedSource,
  )).toBe(false);
  expect(sameTeamConversation(
    { ...conversation, sessionId: ' ' },
    { ...conversation, sessionId: ' ' },
  )).toBe(false);
});

it('rejects mutually exclusive conversation+source or invalid conversation before contacting the host', async () => {
  const rpc = vi.fn();
  await expect(submitWithReceipt(rpc, { ...baseRequest, conversation, source: sourceLink }, () => true))
    .rejects.toThrow('Invalid supervisor submission');
  await expect(submitWithReceipt(rpc, { ...baseRequest, conversation: { ...conversation, threadId: '' } }, () => true))
    .rejects.toThrow('Invalid supervisor submission');
  await expect(submitWithReceipt(
    rpc,
    { ...baseRequest, conversation: { ...conversation, sourceId: 'gemini-cli' } as unknown as TeamFeedSource },
    () => true,
  )).rejects.toThrow('Invalid supervisor submission');
  expect(rpc).not.toHaveBeenCalled();
});

it.each([false, true])('accepts a direct submit reply with an exact conversation echo (paused=%s)', async paused => {
  const rpc = vi.fn(async (_input: ObserveTeamRequest): Promise<ObserveTeamSnapshot> => ({
    ...baseSnapshot,
    activity: { queued: 1, paused },
    admission: { id: 'req-1', state: 'accepted', conversation: { ...conversation } },
  }));
  const result = await submitWithReceipt(rpc, { ...baseRequest, conversation }, () => true);
  expect(result.reconciled).toBe(false);
  expect(result.snapshot.activity?.paused).toBe(paused);
  expect(rpc).toHaveBeenCalledExactlyOnceWith({ ...baseRequest, conversation });
  expect('source' in rpc.mock.calls[0]![0]).toBe(false);
});

it('returns a clean rejection without querying receipt', async () => {
  const rpc = vi.fn(async (): Promise<ObserveTeamSnapshot> => ({
    ...baseSnapshot,
    admission: { id: 'req-1', state: 'rejected' },
  }));
  const result = await submitWithReceipt(rpc, { ...baseRequest, conversation }, () => true);
  expect(result.reconciled).toBe(false);
  expect(result.snapshot.admission?.state).toBe('rejected');
  expect(rpc).toHaveBeenCalledTimes(1);
});

it.each([
  ['missing conversation', { id: 'req-1', state: 'accepted' as const }],
  ['wrong thread', { id: 'req-1', state: 'accepted' as const, conversation: { ...conversation, threadId: 'other' } }],
  ['wrong session', { id: 'req-1', state: 'accepted' as const, conversation: { ...conversation, sessionId: 'other' } }],
  ['wrong sourceId', { id: 'req-1', state: 'accepted' as const, conversation: { ...conversation, sourceId: 'antigravity' as const } }],
  ['extra key', { id: 'req-1', state: 'accepted' as const, conversation: { ...conversation, extra: 1 } as unknown as TeamFeedSource }],
  ['unexpected source alongside conversation', { id: 'req-1', state: 'accepted' as const, conversation, source: sourceLink }],
])('checks receipt once and never resends submit on %s echo mismatch', async (_label, badAdmission) => {
  const rpc = vi.fn(async (input: ObserveTeamRequest): Promise<ObserveTeamSnapshot> => ({
    ...baseSnapshot,
    admission: input.action === 'receipt' ? { ...badAdmission, verifiedRoute: 'saved' } : badAdmission,
  }));
  await expect(submitWithReceipt(rpc, { ...baseRequest, conversation }, () => true))
    .rejects.toThrow('Supervisor receipt unavailable');
  expect(rpc.mock.calls.map(([input]) => input.action)).toEqual(['submit', 'receipt']);
  expect(rpc).toHaveBeenNthCalledWith(2, {
    action: 'receipt',
    workspaceId: 'w',
    id: 'req-1',
    routeKey: 'saved',
    goal: 'Review this change',
    conversation,
  });
  expect('source' in rpc.mock.calls[1]![0]).toBe(false);
});

it('reconciles a lost submit reply through receipt when conversation and verifiedRoute match', async () => {
  const rpc = vi.fn(async (input: ObserveTeamRequest): Promise<ObserveTeamSnapshot> => {
    if (input.action === 'submit') throw new Error('Lost reply');
    return {
      ...baseSnapshot,
      routeKey: 'rotated',
      activity: { queued: 1, paused: true },
      admission: { id: 'req-1', state: 'accepted', verifiedRoute: 'saved', conversation: { ...conversation } },
    };
  });
  const result = await submitWithReceipt(rpc, { ...baseRequest, conversation }, () => true);
  expect(result.reconciled).toBe(true);
  expect(result.snapshot.activity?.paused).toBe(true);
  expect(rpc.mock.calls.map(([input]) => input.action)).toEqual(['submit', 'receipt']);
  expect(rpc).toHaveBeenNthCalledWith(2, {
    action: 'receipt',
    workspaceId: 'w',
    id: 'req-1',
    routeKey: 'saved',
    goal: 'Review this change',
    conversation,
  });
});

it('rejects an unexpected conversation echo on unbound or source-linked submissions', async () => {
  for (const request of [baseRequest, { ...baseRequest, source: sourceLink }]) {
    const rpc = vi.fn(async (input: ObserveTeamRequest): Promise<ObserveTeamSnapshot> => ({
      ...baseSnapshot,
      admission: {
        id: 'req-1',
        state: 'accepted',
        ...(input.action === 'receipt' ? { verifiedRoute: 'saved' } : {}),
        ...(request.source ? { source: request.source } : {}),
        conversation,
      },
    }));
    await expect(submitWithReceipt(rpc, request, () => true)).rejects.toThrow('Supervisor receipt unavailable');
    expect(rpc.mock.calls.map(([input]) => input.action)).toEqual(['submit', 'receipt']);
    expect('conversation' in rpc.mock.calls[0]![0]).toBe(false);
    expect('conversation' in rpc.mock.calls[1]![0]).toBe(false);
  }
});
