import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CONTROL_CAPABILITY_NAMES, type ControlCapabilityManifest, type ManagedDispatchIntent } from '@extalia/protocol';
import { ManagedWorkerDispatcher, type ManagedSendGrant, type ManagedWorkerBinding } from '../src/managedDispatch.js';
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
