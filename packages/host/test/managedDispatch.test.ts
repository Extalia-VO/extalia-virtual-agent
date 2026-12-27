import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CONTROL_CAPABILITY_NAMES, type ControlCapabilityManifest, type ManagedDispatchIntent } from '@extalia/protocol';
import { ManagedWorkerDispatcher, type ManagedSendGrant, type ManagedWorkerBinding, type MissionMessage, type MissionRouteAuthority } from '../src/managedDispatch.js';
import { ManagedDispatchLedger } from '../src/managedDispatchLedger.js';
import { WorkerLeaseRegistry } from '../src/workerLease.js';
import { useTempDirs } from './helpers.js';

const temp = useTempDirs();
const prompt = 'Inspect the release notes.';
async function fixture() {
  const directory = await temp();
  const now = Date.now();
  const leases = await WorkerLeaseRegistry.open({ registryFile: path.join(directory, 'leases.json'), ownerId: 'test-host', now: () => now });
  const task = { missionId: randomUUID(), taskId: randomUUID(), sessionId: randomUUID() };
  const lease = await leases.acquire(task);
  const intent: ManagedDispatchIntent = {
    ...task, schemaVersion: 1, operation: 'sendPrompt', profileId: randomUUID(), workspaceId: randomUUID(),
    attemptId: randomUUID(), runtimeInstanceId: randomUUID(), turnId: randomUUID(), grantId: randomUUID(),
    idempotencyKey: randomUUID(), leaseGeneration: lease.fencingToken, workerId: 'codex',
    payloadDigest: createHash('sha256').update(prompt).digest('hex'),
  };
  const grant: ManagedSendGrant = {
    intent: { ...intent }, leaseId: lease.leaseId, expiresAtMs: now + 60_000,
    adapterVersion: '1', runtimeVersion: '1', policyRef: 'project-policy', configurationRef: 'session-configuration',
  };
  const at = new Date(now).toISOString();
  const manifest: ControlCapabilityManifest = {
    protocol: 'extalia.control.v1', schemaVersion: 1, profileId: intent.profileId, workspaceId: intent.workspaceId,
    mode: 'managed', subject: { kind: 'worker', id: 'codex', adapterVersion: '1' },
    detectedAt: at, authMethod: 'external_official_login',
    capabilities: Object.fromEntries(CONTROL_CAPABILITY_NAMES.map(name => [name, {
      state: 'unsupported', reason: 'Not implemented', interface: 'cli',
    }])) as ControlCapabilityManifest['capabilities'],
  };
  manifest.capabilities.sendPrompt = { state: 'supported', reason: 'Verified test transport', interface: 'cli',
    verification: { runtimeVersion: '1', policyRef: grant.policyRef, configurationRef: grant.configurationRef,
      evidenceRefs: ['test-evidence'], checkedAt: at } };
  const ledger = await ManagedDispatchLedger.open(directory);
  const activeGrant = vi.fn((id: string): ManagedSendGrant | undefined => id === intent.grantId ? grant : undefined);
  const dispatcher = new ManagedWorkerDispatcher({ ledger, leases, activeGrant, now: () => now });
  const send = vi.fn<ManagedWorkerBinding['send']>(async () => 'accepted');
  const binding = { runtimeInstanceId: intent.runtimeInstanceId, sessionId: task.sessionId, manifest, ready: () => true, send };
  const detach = dispatcher.attach(binding);
  return { dispatcher, binding, detach, ledger, intent, grant, activeGrant, leases, send, directory, now };
}

it('records the exact attempt before handoff and coalesces concurrent and completed retries', async () => {
  const { dispatcher, ledger, intent, send } = await fixture();
  try {
    send.mockImplementation(async (request, body) => {
      expect(ledger.lookup(request)).toBe('unknown');
      expect(body).toBe(prompt);
      return 'accepted';
    });
    const first = dispatcher.dispatch(intent, prompt);
    const second = dispatcher.dispatch(intent, prompt);
    expect(await first).toBe('accepted');
    expect(await second).toBe('unknown');
    expect(await dispatcher.dispatch(intent, prompt)).toBe('accepted');
    expect(send).toHaveBeenCalledTimes(1);
  } finally { ledger.close(); }
});

it('blocks altered payloads, foreign scopes, unverified capabilities, expired grants and stale leases before reservation', async () => {
  const { dispatcher, binding, intent, ledger, grant, send, now } = await fixture();
  try {
    const dispatch = () => dispatcher.dispatch(intent, prompt);
    await expect(dispatcher.dispatch(intent, prompt + ' ')).rejects.toThrow();
    await expect(dispatcher.dispatch({ ...intent, turnId: randomUUID() }, prompt)).rejects.toThrow();
    await expect(dispatcher.dispatch({ ...intent, profileId: randomUUID() }, prompt)).rejects.toThrow();
    binding.manifest.mode = 'observer';
    await expect(dispatch()).rejects.toThrow();
    binding.manifest.mode = 'managed';
    const supported = binding.manifest.capabilities.sendPrompt;
    binding.manifest.capabilities.sendPrompt = { state: 'needs_verification', reason: 'Unavailable', interface: 'cli' };
    await expect(dispatch()).rejects.toThrow();
    binding.manifest.capabilities.sendPrompt = supported;
    grant.runtimeVersion = 'changed';
    await expect(dispatch()).rejects.toThrow();
    grant.runtimeVersion = '1';
    grant.expiresAtMs = now;
    await expect(dispatch()).rejects.toThrow();
    grant.expiresAtMs = now + 1;
    grant.leaseId = 'wl-000000000000';
    await expect(dispatch()).rejects.toThrow();
    expect(ledger.lookup(intent)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  } finally { ledger.close(); }
});

it('rechecks revocation after the reservation commits and before the send', async () => {
  const { dispatcher, intent, grant, activeGrant, ledger, send } = await fixture();
  try {
    activeGrant.mockReturnValueOnce(grant).mockReturnValue(undefined);
    expect(await dispatcher.dispatch(intent, prompt)).toBe('rejected');
    expect(ledger.lookup(intent)).toBe('rejected');
    expect(send).not.toHaveBeenCalled();
  } finally { ledger.close(); }
});

it.each(['disconnect', 'lease loss', 'binding replaced', 'grant revoked', 'receipt write failed', 'no acknowledgment'])('never retries ambiguous delivery after %s and restart', async reason => {
  const { dispatcher, intent, ledger, send, directory, leases, activeGrant, grant, detach, binding } = await fixture();
  try {
    send.mockImplementation(async () => {
      if (reason === 'grant revoked') activeGrant.mockReturnValueOnce(undefined);
      if (reason === 'receipt write failed') vi.spyOn(ledger, 'settle').mockImplementationOnce(() => { throw new Error('Storage unavailable'); });
      if (reason === 'no acknowledgment') return 'unknown';
      if (reason === 'disconnect') throw new Error('Transport closed');
      if (reason === 'lease loss') await leases.settle(grant.leaseId, intent.leaseGeneration, 'cancelled');
      if (reason === 'binding replaced') { detach(); dispatcher.attach(binding); }
      return 'accepted';
    });
    expect(await dispatcher.dispatch(intent, prompt)).toBe('unknown');
  } finally { ledger.close(); }
  const reopened = await ManagedDispatchLedger.open(directory);
  try {
    expect(reopened.lookup(intent)).toBe('unknown');
    const next = new ManagedWorkerDispatcher({ ledger: reopened, leases, activeGrant });
    next.attach(binding);
    if (reason === 'lease loss') await expect(next.dispatch(intent, prompt)).rejects.toThrow();
    else expect(await next.dispatch(intent, prompt)).toBe('unknown');
    expect(send).toHaveBeenCalledTimes(1);
  } finally { reopened.close(); }
});

const digest = (body: string): string => createHash('sha256').update(body).digest('hex');

function makeManifest(profileId: string, workspaceId: string, at: string, ref: { runtimeVersion: string; policyRef: string; configurationRef: string }): ControlCapabilityManifest {
  const manifest: ControlCapabilityManifest = {
    protocol: 'extalia.control.v1', schemaVersion: 1, profileId, workspaceId, mode: 'managed',
    subject: { kind: 'worker', id: 'codex', adapterVersion: '1' }, detectedAt: at, authMethod: 'external_official_login',
    capabilities: Object.fromEntries(CONTROL_CAPABILITY_NAMES.map(name => [name, {
      state: 'unsupported', reason: 'Not implemented', interface: 'cli',
    }])) as ControlCapabilityManifest['capabilities'],
  };
  manifest.capabilities.sendPrompt = {
    state: 'supported', reason: 'Verified test transport', interface: 'cli',
    verification: { ...ref, evidenceRefs: ['test-evidence'], checkedAt: at },
  };
  return manifest;
}

async function messageFixture(options?: {
  kind?: MissionMessage['kind'];
  sender?: 'supervisor' | 'peer' | 'recipient';
  approvedPeerRoute?: boolean;
  clock?: () => number;
}) {
  const directory = await temp();
  let currentNow = Date.now();
  const now = options?.clock ?? (() => currentNow);
  const leases = await WorkerLeaseRegistry.open({ registryFile: path.join(directory, 'leases.json'), ownerId: 'test-host', now });
  const ledger = await ManagedDispatchLedger.open(directory);
  const profileId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const missionId = randomUUID();
  const taskId = randomUUID();
  const supervisorSessionId = randomUUID();
  const recipientSessionId = randomUUID();
  const peerSessionId = randomUUID();
  const senderSessionId = options?.sender === 'peer' ? peerSessionId : supervisorSessionId;
  const lease = await leases.acquire({ missionId, taskId, sessionId: recipientSessionId });
  const ref = { runtimeVersion: '1', policyRef: 'project-policy', configurationRef: 'session-configuration' };
  const at = new Date(now()).toISOString();
  const grants = new Map<string, ManagedSendGrant>();
  const authorities = new Map<string, MissionRouteAuthority>();
  const activeGrant = vi.fn((id: string) => grants.get(id));
  const missionAuthority = vi.fn((id: string) => authorities.get(id));
  const dispatcher = new ManagedWorkerDispatcher({ ledger, leases, activeGrant, missionAuthority, now });

  const attach = (sessionId: string, runtimeInstanceId = randomUUID()) => {
    const send = vi.fn<ManagedWorkerBinding['send']>(async () => 'accepted');
    const binding: ManagedWorkerBinding = { runtimeInstanceId, sessionId, manifest: makeManifest(profileId, workspaceId, at, ref), ready: () => true, send };
    const detach = dispatcher.attach(binding);
    return { runtimeInstanceId, binding, send, detach };
  };
  const supervisor = attach(supervisorSessionId);
  const recipient = attach(recipientSessionId);
  const peer = attach(peerSessionId);

  const register = (input: {
    sessionId: string; runtimeInstanceId: string; leaseId: string; leaseGeneration: number;
    senderSessionId: string; recipientSessionId: string; kind: MissionMessage['kind']; body?: string;
    missionGeneration?: number; parent?: MissionRouteAuthority['parent']; parentMessageId?: string;
  }) => {
    const body = input.body ?? prompt;
    const idempotencyKey = randomUUID();
    const intent: ManagedDispatchIntent = {
      schemaVersion: 1, operation: 'sendPrompt', profileId, workspaceId, missionId, taskId,
      sessionId: input.sessionId, attemptId: randomUUID(), runtimeInstanceId: input.runtimeInstanceId,
      turnId: randomUUID(), grantId: randomUUID(), idempotencyKey, leaseGeneration: input.leaseGeneration,
      workerId: 'codex', payloadDigest: digest(body),
    };
    const message: MissionMessage = {
      messageId: idempotencyKey, projectId, missionGeneration: input.missionGeneration ?? 1,
      kind: input.kind, senderSessionId: input.senderSessionId, recipientSessionId: input.recipientSessionId,
      deadlineAtMs: now() + 60_000, ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
    };
    const grant: ManagedSendGrant = {
      intent: { ...intent }, leaseId: input.leaseId, expiresAtMs: now() + 60_000, adapterVersion: '1', ...ref, message,
    };
    const authority: MissionRouteAuthority = {
      grantId: intent.grantId, profileId, workspaceId, projectId, missionId, currentMissionGeneration: 1,
      supervisorSessionId, memberSessionIds: [supervisorSessionId, recipientSessionId, peerSessionId],
      approvedPeerRoutes: options?.approvedPeerRoute ? [{ senderSessionId: peerSessionId, recipientSessionId }] : [],
      budget: { messageId: message.messageId, state: 'reserved', remainingTurns: 3, remainingTimeMs: 30_000, remainingCostMicrousd: 1_000 },
      sourceAccessGranted: true,
      loopGuard: { unresolvedQuestionCount: 0, maxUnresolvedQuestions: 2 },
      ...(input.parent ? { parent: input.parent } : {}),
    };
    grants.set(intent.grantId, grant);
    authorities.set(intent.grantId, authority);
    return { intent, message, grant, authority, body };
  };

  const primary = register({
    sessionId: recipientSessionId, runtimeInstanceId: recipient.runtimeInstanceId, leaseId: lease.leaseId,
    leaseGeneration: lease.fencingToken, senderSessionId, recipientSessionId, kind: options?.kind ?? 'question',
  });
  return {
    directory, ledger, leases, dispatcher, grants, authorities, activeGrant, missionAuthority,
    supervisor, recipient, peer, lease, register, primary, setNow: (v: number) => { currentNow = v; },
    profileId, workspaceId, projectId, missionId, taskId, supervisorSessionId, recipientSessionId, peerSessionId,
  };
}
type MsgFixture = Awaited<ReturnType<typeof messageFixture>>;

it('delivers addressed message only to the authenticated explicit recipient', async () => {
  const f = await messageFixture({ kind: 'assignment' });
  try {
    expect(await f.dispatcher.dispatchMessage(f.primary.intent, f.primary.message, f.primary.body)).toBe('accepted');
    expect(f.recipient.send).toHaveBeenCalledTimes(1);
    expect(f.supervisor.send).not.toHaveBeenCalled();
    expect(f.peer.send).not.toHaveBeenCalled();
    expect(f.ledger.lookup(f.primary.intent)).toBe('accepted');
  } finally { f.ledger.close(); }
});

it('blocks ordinary dispatch bypass, spoofing, re-targeting, and ambient text without message grant', async () => {
  const f = await messageFixture({ kind: 'question' });
  try {
    await expect(f.dispatcher.dispatch(f.primary.intent, f.primary.body)).rejects.toThrow();
    await expect(f.dispatcher.dispatchMessage(f.primary.intent, { ...f.primary.message, messageId: randomUUID() }, f.primary.body)).rejects.toThrow();
    await expect(f.dispatcher.dispatchMessage(f.primary.intent, { ...f.primary.message, recipientSessionId: f.peerSessionId }, f.primary.body)).rejects.toThrow();
    await expect(f.dispatcher.dispatchMessage(f.primary.intent, { ...f.primary.message, senderSessionId: f.peerSessionId }, f.primary.body)).rejects.toThrow();
    await expect(f.dispatcher.dispatchMessage(f.primary.intent, { ...f.primary.message, projectId: randomUUID() }, f.primary.body)).rejects.toThrow();
    f.grants.set(f.primary.grant.intent.grantId, { ...f.primary.grant, message: undefined });
    await expect(f.dispatcher.dispatchMessage(f.primary.intent, f.primary.message, f.primary.body)).rejects.toThrow();
    expect(f.ledger.lookup(f.primary.intent)).toBeUndefined();
    expect(f.recipient.send).not.toHaveBeenCalled();
    expect(f.supervisor.send).not.toHaveBeenCalled();
    expect(f.peer.send).not.toHaveBeenCalled();
  } finally { f.ledger.close(); }
});

it.each([
  ['unapproved peer route', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, approvedPeerRoutes: [] }); }, { kind: 'question', sender: 'peer' }],
  ['non-supervisor assignment', () => {}, { kind: 'assignment', sender: 'peer', approvedPeerRoute: true }],
  ['non-member sender', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, memberSessionIds: [f.supervisorSessionId, f.recipientSessionId] }); }, { kind: 'question', sender: 'peer', approvedPeerRoute: true }],
  ['source access denied', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, sourceAccessGranted: false }); }, { kind: 'question' }],
  ['paused loop guard', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, loopGuard: { unresolvedQuestionCount: 0, maxUnresolvedQuestions: 2, paused: true } }); }, { kind: 'question' }],
  ['stale mission generation', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, currentMissionGeneration: 2 }); }, { kind: 'question' }],
  ['exhausted turns budget', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, budget: { ...f.primary.authority.budget, remainingTurns: 0 } }); }, { kind: 'question' }],
  ['exhausted time budget', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, budget: { ...f.primary.authority.budget, remainingTimeMs: 0 } }); }, { kind: 'question' }],
  ['exhausted cost budget', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, budget: { ...f.primary.authority.budget, remainingCostMicrousd: 0 } }); }, { kind: 'question' }],
  ['wrong budget messageId', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, budget: { ...f.primary.authority.budget, messageId: randomUUID() } }); }, { kind: 'question' }],
  ['repeated unresolved question', (f: MsgFixture) => { f.authorities.set(f.primary.intent.grantId, { ...f.primary.authority, loopGuard: { unresolvedQuestionCount: 2, maxUnresolvedQuestions: 2 } }); }, { kind: 'question' }],
] as [string, (f: MsgFixture) => void, Parameters<typeof messageFixture>[0]][])('rejects addressed delivery on %s', async (_, mutate, opts) => {
  const f = await messageFixture(opts);
  try {
    mutate(f);
    await expect(f.dispatcher.dispatchMessage(f.primary.intent, f.primary.message, f.primary.body)).rejects.toThrow();
    expect(f.ledger.lookup(f.primary.intent)).toBeUndefined();
    expect(f.recipient.send).not.toHaveBeenCalled();
  } finally { f.ledger.close(); }
});

it('rejects altered message identity on retry and enforces post-reserve revocation', async () => {
  const f = await messageFixture({ kind: 'question' });
  try {
    expect(await f.dispatcher.dispatchMessage(f.primary.intent, f.primary.message, f.primary.body)).toBe('accepted');
    await expect(f.dispatcher.dispatchMessage(f.primary.intent, { ...f.primary.message, kind: 'review' }, f.primary.body)).rejects.toThrow();
    expect(f.recipient.send).toHaveBeenCalledTimes(1);
  } finally { f.ledger.close(); }

  const r = await messageFixture({ kind: 'question' });
  try {
    r.missionAuthority.mockReturnValueOnce(r.primary.authority).mockReturnValue(undefined);
    expect(await r.dispatcher.dispatchMessage(r.primary.intent, r.primary.message, r.primary.body)).toBe('rejected');
    expect(r.ledger.lookup(r.primary.intent)).toBe('rejected');
    expect(r.recipient.send).not.toHaveBeenCalled();
  } finally { r.ledger.close(); }
});

it('deduplicates lost message response across restart', async () => {
  const f = await messageFixture({ kind: 'question' });
  try {
    f.recipient.send.mockRejectedValueOnce(new Error('Transport lost'));
    expect(await f.dispatcher.dispatchMessage(f.primary.intent, f.primary.message, f.primary.body)).toBe('unknown');
  } finally { f.ledger.close(); }

  const reopened = await ManagedDispatchLedger.open(f.directory);
  try {
    expect(reopened.lookup(f.primary.intent)).toBe('unknown');
    const next = new ManagedWorkerDispatcher({ ledger: reopened, leases: f.leases, activeGrant: f.activeGrant, missionAuthority: f.missionAuthority });
    next.attach(f.recipient.binding);
    expect(await next.dispatchMessage(f.primary.intent, f.primary.message, f.primary.body)).toBe('unknown');
    expect(f.recipient.send).toHaveBeenCalledTimes(1);
  } finally { reopened.close(); }
});

it('accepts valid reverse answer for accepted exact parent and rejects invalid parents', async () => {
  const f = await messageFixture({ kind: 'question' });
  try {
    expect(await f.dispatcher.dispatchMessage(f.primary.intent, f.primary.message, f.primary.body)).toBe('accepted');
    await f.leases.settle(f.lease.leaseId, f.lease.fencingToken, 'completed');
    const replyLease = await f.leases.acquire({ missionId: f.missionId, taskId: f.taskId, sessionId: f.supervisorSessionId });
    const answer = f.register({
      sessionId: f.supervisorSessionId, runtimeInstanceId: f.supervisor.runtimeInstanceId,
      leaseId: replyLease.leaseId, leaseGeneration: replyLease.fencingToken,
      senderSessionId: f.recipientSessionId, recipientSessionId: f.supervisorSessionId,
      kind: 'answer', body: 'Here is the answer.', parentMessageId: f.primary.message.messageId,
      parent: { intent: f.primary.intent, message: f.primary.message, open: true },
    });
    expect(await f.dispatcher.dispatchMessage(answer.intent, answer.message, answer.body)).toBe('accepted');
    expect(f.supervisor.send).toHaveBeenCalledTimes(1);
    expect(f.peer.send).not.toHaveBeenCalled();

    for (const [label, mutate] of [
      ['closed parent', (a: MissionRouteAuthority) => ({ ...a, parent: { ...a.parent!, open: false } })],
      ['expired parent', (a: MissionRouteAuthority) => ({ ...a, parent: { ...a.parent!, message: { ...a.parent!.message, deadlineAtMs: 1 } } })],
      ['foreign project parent', (a: MissionRouteAuthority) => ({ ...a, parent: { ...a.parent!, message: { ...a.parent!.message, projectId: randomUUID() } } })],
      ['stale parent generation', (a: MissionRouteAuthority) => ({ ...a, parent: { ...a.parent!, message: { ...a.parent!.message, missionGeneration: 2 } } })],
      ['wrong parentMessageId', (a: MissionRouteAuthority) => ({ ...a, parent: { ...a.parent!, message: { ...a.parent!.message, messageId: randomUUID() } } })],
    ] as const) {
      await f.leases.settle(replyLease.leaseId, replyLease.fencingToken, 'completed').catch(() => {});
      const badLease = await f.leases.acquire({ missionId: f.missionId, taskId: f.taskId, sessionId: f.supervisorSessionId });
      const bad = f.register({
        sessionId: f.supervisorSessionId, runtimeInstanceId: f.supervisor.runtimeInstanceId,
        leaseId: badLease.leaseId, leaseGeneration: badLease.fencingToken,
        senderSessionId: f.recipientSessionId, recipientSessionId: f.supervisorSessionId,
        kind: 'answer', body: `Bad: ${label}`, parentMessageId: f.primary.message.messageId,
        parent: { intent: f.primary.intent, message: f.primary.message, open: true },
      });
      f.authorities.set(bad.intent.grantId, mutate(bad.authority));
      await expect(f.dispatcher.dispatchMessage(bad.intent, bad.message, bad.body)).rejects.toThrow();
      await f.leases.settle(badLease.leaseId, badLease.fencingToken, 'cancelled');
    }
    expect(f.supervisor.send).toHaveBeenCalledTimes(1);
  } finally { f.ledger.close(); }
});

it.each(['unknown', 'rejected'] as const)('rejects reverse answer when parent delivery is %s', async state => {
  const f = await messageFixture({ kind: 'question' });
  try {
    f.recipient.send.mockResolvedValueOnce(state);
    expect(await f.dispatcher.dispatchMessage(f.primary.intent, f.primary.message, f.primary.body)).toBe(state);
    await f.leases.settle(f.lease.leaseId, f.lease.fencingToken, 'failed');
    const replyLease = await f.leases.acquire({ missionId: f.missionId, taskId: f.taskId, sessionId: f.supervisorSessionId });
    const answer = f.register({
      sessionId: f.supervisorSessionId, runtimeInstanceId: f.supervisor.runtimeInstanceId,
      leaseId: replyLease.leaseId, leaseGeneration: replyLease.fencingToken,
      senderSessionId: f.recipientSessionId, recipientSessionId: f.supervisorSessionId,
      kind: 'answer', body: 'Should fail.', parentMessageId: f.primary.message.messageId,
      parent: { intent: f.primary.intent, message: f.primary.message, open: true },
    });
    await expect(f.dispatcher.dispatchMessage(answer.intent, answer.message, answer.body)).rejects.toThrow();
    expect(f.supervisor.send).not.toHaveBeenCalled();
  } finally { f.ledger.close(); }
});

it('accepts reverse answer on a new dispatcher after reopening DB and refuses a second answer to the same question', async () => {
  const f = await messageFixture({ kind: 'question' });
  try {
    expect(await f.dispatcher.dispatchMessage(f.primary.intent, f.primary.message, f.primary.body)).toBe('accepted');
    await f.leases.settle(f.lease.leaseId, f.lease.fencingToken, 'completed');
  } finally { f.ledger.close(); }

  const reopened = await ManagedDispatchLedger.open(f.directory);
  try {
    const next = new ManagedWorkerDispatcher({ ledger: reopened, leases: f.leases, activeGrant: f.activeGrant, missionAuthority: f.missionAuthority });
    next.attach(f.supervisor.binding);
    const firstLease = await f.leases.acquire({ missionId: f.missionId, taskId: f.taskId, sessionId: f.supervisorSessionId });
    const first = f.register({
      sessionId: f.supervisorSessionId, runtimeInstanceId: f.supervisor.runtimeInstanceId,
      leaseId: firstLease.leaseId, leaseGeneration: firstLease.fencingToken,
      senderSessionId: f.recipientSessionId, recipientSessionId: f.supervisorSessionId,
      kind: 'answer', body: 'Accepted after restart.', parentMessageId: f.primary.message.messageId,
      parent: { intent: f.primary.intent, message: f.primary.message, open: true },
    });
    expect(await next.dispatchMessage(first.intent, first.message, first.body)).toBe('accepted');
    expect(f.supervisor.send).toHaveBeenCalledTimes(1);

    await f.leases.settle(firstLease.leaseId, firstLease.fencingToken, 'completed');
    const secondLease = await f.leases.acquire({ missionId: f.missionId, taskId: f.taskId, sessionId: f.supervisorSessionId });
    const second = f.register({
      sessionId: f.supervisorSessionId, runtimeInstanceId: f.supervisor.runtimeInstanceId,
      leaseId: secondLease.leaseId, leaseGeneration: secondLease.fencingToken,
      senderSessionId: f.recipientSessionId, recipientSessionId: f.supervisorSessionId,
      kind: 'answer', body: 'Duplicate answer.', parentMessageId: f.primary.message.messageId,
      parent: { intent: f.primary.intent, message: f.primary.message, open: true },
    });
    await expect(next.dispatchMessage(second.intent, second.message, second.body)).rejects.toThrow();
    expect(reopened.lookup(second.intent)).toBeUndefined();
    expect(f.supervisor.send).toHaveBeenCalledTimes(1);
  } finally { reopened.close(); }
});

it.each(['ordinary', 'assignment'] as const)('rejects answer after restart when accepted %s send is relabelled as a question', async origin => {
  const f = await messageFixture({ kind: 'assignment' });
  const parentIntent = f.primary.intent;
  let parentMessage: MissionMessage = { ...f.primary.message, kind: 'question' };
  try {
    if (origin === 'ordinary') {
      const { message: _omitted, ...ordinaryGrant } = f.primary.grant;
      void _omitted;
      f.grants.set(parentIntent.grantId, ordinaryGrant);
      expect(await f.dispatcher.dispatch(parentIntent, f.primary.body)).toBe('accepted');
      parentMessage = {
        messageId: parentIntent.idempotencyKey, projectId: f.projectId, missionGeneration: 1, kind: 'question',
        senderSessionId: f.supervisorSessionId, recipientSessionId: f.recipientSessionId, deadlineAtMs: f.primary.message.deadlineAtMs,
      };
    } else {
      expect(await f.dispatcher.dispatchMessage(parentIntent, f.primary.message, f.primary.body)).toBe('accepted');
    }
    await f.leases.settle(f.lease.leaseId, f.lease.fencingToken, 'completed');
  } finally { f.ledger.close(); }

  const reopened = await ManagedDispatchLedger.open(f.directory);
  try {
    const next = new ManagedWorkerDispatcher({ ledger: reopened, leases: f.leases, activeGrant: f.activeGrant, missionAuthority: f.missionAuthority });
    next.attach(f.supervisor.binding);
    const replyLease = await f.leases.acquire({ missionId: f.missionId, taskId: f.taskId, sessionId: f.supervisorSessionId });
    const answer = f.register({
      sessionId: f.supervisorSessionId, runtimeInstanceId: f.supervisor.runtimeInstanceId,
      leaseId: replyLease.leaseId, leaseGeneration: replyLease.fencingToken,
      senderSessionId: f.recipientSessionId, recipientSessionId: f.supervisorSessionId,
      kind: 'answer', body: 'Forged parent reply.', parentMessageId: parentMessage.messageId,
      parent: { intent: parentIntent, message: parentMessage, open: true },
    });
    await expect(next.dispatchMessage(answer.intent, answer.message, answer.body)).rejects.toThrow();
    expect(reopened.lookup(answer.intent)).toBeUndefined();
    expect(f.supervisor.send).not.toHaveBeenCalled();
  } finally { reopened.close(); }
});

it('leaves an addressed handoff unknown if project access disappears during delivery', async () => {
  const f = await messageFixture({ kind: 'review', sender: 'peer', approvedPeerRoute: true });
  try {
    const { intent, message, body, authority } = f.primary;
    f.recipient.send.mockImplementationOnce(async () => {
      f.authorities.set(intent.grantId, { ...authority, sourceAccessGranted: false });
      return 'accepted';
    });
    expect(await f.dispatcher.dispatchMessage(intent, message, body)).toBe('unknown');
    f.authorities.set(intent.grantId, authority);
    expect(await f.dispatcher.dispatchMessage(intent, message, body)).toBe('unknown');
    expect(f.recipient.send).toHaveBeenCalledTimes(1);
  } finally { f.ledger.close(); }
});

it('never wakes an unsupported recipient or treats a non-answer as a reply', async () => {
  const f = await messageFixture({ kind: 'assignment' });
  try {
    const { intent, message, body, grant } = f.primary;
    const invalid = { ...message, parentMessageId: randomUUID() };
    f.grants.set(intent.grantId, { ...grant, message: invalid });
    await expect(f.dispatcher.dispatchMessage(intent, invalid, body)).rejects.toThrow();
    f.grants.set(intent.grantId, grant);
    f.recipient.binding.manifest.capabilities.sendPrompt = {
      state: 'unsupported', reason: 'No managed send', interface: 'cli',
    };
    await expect(f.dispatcher.dispatchMessage(intent, message, body)).rejects.toThrow();
    expect(f.ledger.lookup(intent)).toBeUndefined();
    expect(f.recipient.send).not.toHaveBeenCalled();
  } finally { f.ledger.close(); }
});
