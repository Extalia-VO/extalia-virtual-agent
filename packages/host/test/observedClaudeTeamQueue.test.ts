import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { ObservedControlReceipt, ObservedControlStatus } from '@extalia/platform';
import { ObservedClaudeTeamQueue } from '../src/observedClaudeTeamQueue.js';
import { ObservedControlService } from '../src/observedControlService.js';

const sessionId = 'watched', threadId = randomUUID(), text = 'Check these notes';
const target = { sourceId: 'claude-code' as const, sessionId, threadId };

function fixture() {
  const state = { paired: true, scope: 'one', pending: [] as string[], generation: 1, evidence: false,
    outcome: 'pending' as 'pending' | 'confirmed' | 'unknown', atDispatch: () => {} };
  const messageId = randomUUID(), operationId = randomUUID();
  const observations = {
    claudeQueueSnapshot: () => ({ items: state.pending.map((value, i) => ({ id: String(i), text: value, nonTextItems: 0 })),
      observedAt: new Date().toISOString() }),
    claudeTeamEvidence: vi.fn(() => state.evidence),
  };
  const cli = { hasClaudeQueuePairing: () => state.paired, claudeTeamReceipt: vi.fn(async () => state.outcome) };
  const send = vi.fn();
  const control = new ObservedControlService({
    target: () => ({ sourceId: 'claude-code', nativeSessionId: threadId, watching: true, fingerprint: 'original', revision: 1 }),
    drivers: [{ route: 'official-cli-resume', status: () => ({ bindingId: 'pairing', actions: ['queue'], generation: state.generation }),
      async dispatch(_id, input, snapshot) {
        state.atDispatch();
        if (!snapshot.beforeWrite?.()) return { state: 'unknown' };
        send(input);
        return { state: 'queued', messageId };
      } }],
  });
  const controls = { status: vi.fn(control.status.bind(control)), dispatch: vi.fn(control.dispatch.bind(control)) };
  const queue = new ObservedClaudeTeamQueue(observations, cli, controls, () => state.scope);
  const status = () => queue.status(sessionId, threadId);
  const move = (revision: string) => queue.handoff(target, text, revision, () => true, operationId);
  return { state, observations, cli, controls, status, move, send, messageId, operationId };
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
