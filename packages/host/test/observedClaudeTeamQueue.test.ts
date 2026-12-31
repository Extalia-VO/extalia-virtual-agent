import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { ObservedControlReceipt, ObservedControlStatus } from '@extalia/platform';
import { ObservedClaudeTeamQueue } from '../src/observedClaudeTeamQueue.js';
import { ObservedControlService } from '../src/observedControlService.js';

const sessionId = 'watched', threadId = randomUUID(), text = 'Check these notes';
const target = { sourceId: 'claude-code' as const, sessionId, threadId };

function fixture(reportPairingIdentity = true) {
  const state = { paired: true, pairingId: 'pairing', scope: 'one', pending: [] as string[], generation: 1, evidence: false,
    outcome: 'pending' as 'pending' | 'confirmed' | 'unknown', atDispatch: () => {} };
  const messageId = randomUUID(), operationId = randomUUID();
  const observations = {
    claudeQueueSnapshot: () => ({ items: state.pending.map((value, i) => ({ id: String(i), text: value, nonTextItems: 0 })),
      observedAt: new Date().toISOString() }),
    claudeTeamEvidence: vi.fn(() => state.evidence),
  };
  const cli = { hasClaudeQueuePairing: () => state.paired, claudeTeamReceipt: vi.fn(async () => state.outcome),
    ...(reportPairingIdentity ? { claudeQueuePairingId: () => state.paired ? state.pairingId : undefined } : {}) };
  const send = vi.fn();
  const control = new ObservedControlService({
    target: () => ({ sourceId: 'claude-code', nativeSessionId: threadId, watching: true, fingerprint: 'original', revision: 1 }),
    drivers: [{ route: 'official-cli-resume', status: () => ({ bindingId: state.pairingId, actions: ['queue'], generation: state.generation }),
      async dispatch(_id, input, snapshot) {
        state.atDispatch();
        if (!snapshot.beforeWrite?.()) return { state: 'unknown' };
        send(input);
        return { state: 'queued', messageId: send.mock.calls.length === 1 ? messageId : randomUUID() };
      } }],
  });
  const controls = { status: vi.fn(control.status.bind(control)), dispatch: vi.fn(control.dispatch.bind(control)) };
  const queue = new ObservedClaudeTeamQueue(observations, cli, controls, () => state.scope);
  const status = () => queue.status(sessionId, threadId);
  const move = (revision: string) => queue.handoff(target, text, revision, () => true, operationId);
  const prepare = (revision: string, current = () => true) => queue.prepareTeamPromptSync(target, revision, current);
  return { state, observations, cli, controls, control, status, move, prepare, send, messageId, operationId };
}

it('never connects, polls drivers or returns a grant for an unpaired CLI', async () => {
  const f = fixture();
  f.state.paired = false;
  expect(await f.status()).not.toHaveProperty('claudeHandoff');
  expect(f.controls.status).not.toHaveBeenCalled();
  expect(await f.move('a'.repeat(64))).toBe('changed');
  expect(f.send).not.toHaveBeenCalled();
});

it.each(['scope', 'duplicate', 'queue', 'generation', 'target', 'lost pairing'])('rejects a stale Claude %s before dispatch', async kind => {
  const f = fixture();
  const { revision } = (await f.status()).claudeHandoff!;
  if (kind === 'scope') f.state.scope = 'two';
  if (kind === 'queue' || kind === 'duplicate') f.state.pending.push(kind === 'queue' ? 'Another prompt' : text);
  if (kind === 'generation') f.state.generation++;
  if (kind === 'target') f.controls.status.mockResolvedValueOnce({ nativeSessionId: 'other' } as ObservedControlStatus);
  if (kind === 'lost pairing') f.state.paired = false;
  expect(await f.move(revision)).toBe('changed');
  expect(f.controls.dispatch).not.toHaveBeenCalled();
});

it('checks the queue again at the write boundary', async () => {
  const f = fixture();
  const { revision } = (await f.status()).claudeHandoff!;
  f.state.atDispatch = () => { f.state.pending.push(text); };
  expect(await f.move(revision)).toBe('unknown');
  expect(f.send).not.toHaveBeenCalled();
});

it.each(['transcript', 'result', 'revoked', 'wrong receipt'])('requires native Claude evidence (%s)', async kind => {
  const f = fixture();
  const review = await f.status();
  const { revision } = review.claudeHandoff!;
  expect(Object.keys(review.claudeHandoff!)).toEqual(['revision']);
  expect((await f.status()).claudeHandoff?.revision).toBe(revision);
  f.state.evidence = kind !== 'result';
  f.state.outcome = kind === 'result' ? 'confirmed' : kind === 'revoked' ? 'unknown' : 'pending';
  if (kind === 'wrong receipt') f.controls.dispatch.mockResolvedValueOnce({
    state: 'queued', action: 'queue', route: 'official-cli-resume', messageId: f.messageId, operationId: 'other',
    sessionId, retryable: false,
  } satisfies ObservedControlReceipt);
  expect(await f.move(revision)).toBe(kind === 'transcript' || kind === 'result' ? 'confirmed' : 'unknown');
  expect(f.controls.dispatch).toHaveBeenCalledTimes(1);
  if (kind !== 'wrong receipt') expect(f.cli.claudeTeamReceipt).toHaveBeenCalledWith(sessionId, threadId, f.operationId, f.messageId, text);
  if (kind === 'transcript') expect(f.observations.claudeTeamEvidence).toHaveBeenCalledWith(sessionId, threadId, f.messageId, text);
  else expect(f.observations.claudeTeamEvidence).not.toHaveBeenCalled();
});

it.each(['transcript', 'result'])('waits for a pending Claude echo to leave the journal even with a verified %s', async kind => {
  const f = fixture();
  const { revision } = (await f.status()).claudeHandoff!;
  f.state.evidence = kind === 'transcript';
  f.state.outcome = kind === 'result' ? 'confirmed' : 'pending';
  f.send.mockImplementation(() => { f.state.pending.push(text); });
  f.cli.claudeTeamReceipt.mockImplementationOnce(async () => f.state.outcome)
    .mockImplementationOnce(async () => {
      f.state.pending = ['Unrelated prompt'];
      return f.state.outcome;
    });
  expect(await f.move(revision)).toBe('confirmed');
  expect(f.cli.claudeTeamReceipt).toHaveBeenCalledTimes(2);
  expect(f.send).toHaveBeenCalledTimes(1);
});

it('keeps the move on hold if the matching Claude journal entry is still pending', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const { revision } = (await f.status()).claudeHandoff!;
    f.state.outcome = 'confirmed';
    f.send.mockImplementation(() => { f.state.pending.push(text); });
    const move = f.move(revision);
    await vi.runAllTimersAsync();
    expect(await move).toBe('unknown');
    expect(f.send).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it('requires the exact initial grant and an identifiable queue pairing to prepare a Claude batch', async () => {
  const f = fixture();
  const { revision } = (await f.status()).claudeHandoff!;
  f.state.generation++;
  expect(await f.prepare(revision)).toBeUndefined();
  f.state.paired = false;
  expect(await f.prepare(revision)).toBeUndefined();

  const legacy = fixture(false);
  expect(await legacy.prepare((await legacy.status()).claudeHandoff!.revision)).toBeUndefined();
  expect(f.send).not.toHaveBeenCalled();
  expect(legacy.send).not.toHaveBeenCalled();
});

it('uses a fresh grant and exact receipt for each Claude batch row', async () => {
  const f = fixture();
  f.state.outcome = 'confirmed';
  const { revision } = (await f.status()).claudeHandoff!;
  const move = (await f.prepare(revision))!;
  expect(await move(text, revision, () => true, f.operationId)).toBe('confirmed');
  f.state.generation++;
  const secondRevision = (await f.status()).claudeHandoff!.revision;
  expect(secondRevision).not.toBe(revision);
  expect(await move(text, secondRevision, () => true, f.operationId)).toBe('changed');

  const secondText = 'Review these edits', secondOperation = randomUUID();
  expect(await move(secondText, secondRevision, () => true, secondOperation)).toBe('confirmed');
  expect(f.send.mock.calls.map(([input]) => input)).toEqual([
    { action: 'queue', operationId: f.operationId, text },
    { action: 'queue', operationId: secondOperation, text: secondText },
  ]);
  const [first, second] = f.controls.dispatch.mock.calls;
  expect(first?.[1].capabilityId).not.toBe(second?.[1].capabilityId);
  const secondReceipt = await f.controls.dispatch.mock.results[1]?.value;
  expect(secondReceipt?.messageId).not.toBe(f.messageId);
  expect(f.cli.claudeTeamReceipt).toHaveBeenNthCalledWith(1, sessionId, threadId, f.operationId, f.messageId, text);
  expect(f.cli.claudeTeamReceipt).toHaveBeenNthCalledWith(2, sessionId, threadId, secondOperation, secondReceipt?.messageId, secondText);
  expect(f.cli.claudeTeamReceipt).toHaveBeenCalledTimes(2);
});

it.each(['scope', 'pairing', 'binding'])('rejects a fresh Claude grant after the reviewed %s changes', async kind => {
  const f = fixture();
  f.state.outcome = 'confirmed';
  const { revision } = (await f.status()).claudeHandoff!;
  const move = (await f.prepare(revision))!;
  expect(await move(text, revision, () => true, f.operationId)).toBe('confirmed');
  if (kind === 'scope') f.state.scope = 'two';
  if (kind === 'pairing') f.state.pairingId = 'different-pairing';
  if (kind === 'binding') f.control.drop(sessionId);
  const fresh = (await f.status()).claudeHandoff!.revision;
  expect(fresh).not.toBe(revision);
  expect(await move('A separate prompt', fresh, () => true, randomUUID())).toBe('changed');
  expect(f.controls.dispatch).toHaveBeenCalledTimes(1);
});

it('stops a Claude batch if a later row uses a stale capability revision', async () => {
  const f = fixture();
  f.state.outcome = 'confirmed';
  const { revision } = (await f.status()).claudeHandoff!;
  const move = (await f.prepare(revision))!;
  expect(await move(text, revision, () => true, f.operationId)).toBe('confirmed');
  f.state.generation++;
  expect(await move('A separate prompt', revision, () => true, randomUUID())).toBe('changed');
  const fresh = (await f.status()).claudeHandoff!.revision;
  expect(await move('A separate prompt', fresh, () => true, randomUUID())).toBe('changed');
  expect(f.controls.dispatch).toHaveBeenCalledTimes(1);
});

it.each(['request', 'row', 'pairing'])('checks the Claude batch %s at the transport write and stops', async kind => {
  const f = fixture();
  let requestCurrent = true, rowCurrent = true;
  const { revision } = (await f.status()).claudeHandoff!;
  const move = (await f.prepare(revision, () => requestCurrent))!;
  f.state.atDispatch = () => {
    if (kind === 'request') requestCurrent = false;
    if (kind === 'row') rowCurrent = false;
    if (kind === 'pairing') f.state.pairingId = 'different-pairing';
  };
  expect(await move(text, revision, () => rowCurrent, f.operationId)).toBe('unknown');
  requestCurrent = rowCurrent = true;
  f.state.pairingId = 'pairing';
  expect(await move('A separate prompt', revision, () => true, randomUUID())).toBe('changed');
  expect(f.controls.dispatch).toHaveBeenCalledTimes(1);
  expect(f.send).not.toHaveBeenCalled();
});

it('does not replay or continue a Claude batch after an uncertain native receipt', async () => {
  const f = fixture();
  const { revision } = (await f.status()).claudeHandoff!;
  const move = (await f.prepare(revision))!;
  f.state.outcome = 'unknown';
  expect(await move(text, revision, () => true, f.operationId)).toBe('unknown');
  f.state.outcome = 'confirmed';
  const fresh = (await f.status()).claudeHandoff!.revision;
  expect(await move(text, fresh, () => true, f.operationId)).toBe('changed');
  expect(await move('A separate prompt', fresh, () => true, randomUUID())).toBe('changed');
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.cli.claudeTeamReceipt).toHaveBeenCalledTimes(1);
});
