import { createHash } from 'node:crypto';
import {
  parseControlCapabilityManifest, parseManagedDispatchIntent,
  type ControlCapabilityManifest, type ManagedDispatchIntent,
} from '@extalia/protocol';
import type { ManagedDispatchLedger } from './managedDispatchLedger.js';
import type { WorkerLeaseRegistry } from './workerLease.js';

/** Accepted means the adapter acknowledged the handoff, never that the task passed review. */
export type ManagedHandoff = 'accepted' | 'rejected' | 'unknown';

export interface ManagedWorkerBinding {
  runtimeInstanceId: string;
  sessionId: string;
  manifest: ControlCapabilityManifest;
  /** Check the live transport, configuration and capability evidence. */
  ready(): boolean;
  /** Start the exact operation synchronously. A rejection must guarantee no effect. */
  send(intent: Readonly<ManagedDispatchIntent>, prompt: string): Promise<ManagedHandoff>;
}

/** Supplied by the trusted host authority only, never by the caller submitting the prompt. */
export interface ManagedSendGrant {
  intent: ManagedDispatchIntent;
  leaseId: string;
  expiresAtMs: number;
  adapterVersion: string;
  runtimeVersion: string;
  configurationRef: string;
  policyRef: string;
}

interface DispatchOptions {
  ledger: ManagedDispatchLedger;
  leases: Pick<WorkerLeaseRegistry, 'assertFenced'>;
  /** Look up the current approved record. Revoked or missing grants return undefined. */
  activeGrant(grantId: string): ManagedSendGrant | undefined;
  now?: () => number;
}

/** One host-local registry. Attach only verified managed sessions, never transcript readers. */
export class ManagedWorkerDispatcher {
  private readonly workers = new Map<string, { worker: ManagedWorkerBinding }>();
  private readonly options: DispatchOptions;

  constructor(options: DispatchOptions) { this.options = options; }

  attach(worker: ManagedWorkerBinding): () => void {
    const id = worker.runtimeInstanceId;
    const manifest = parseControlCapabilityManifest(worker.manifest);
    if (!manifest.ok || manifest.value.mode !== 'managed' || manifest.value.subject.kind !== 'worker'
      || !id || !worker.sessionId || this.workers.has(id)) throw new Error('Invalid or duplicate managed worker binding.');
    const binding = { worker };
    this.workers.set(id, binding);
    return () => { if (this.workers.get(id) === binding) this.workers.delete(id); };
  }

  private authorized(intent: ManagedDispatchIntent, binding: { worker: ManagedWorkerBinding }): boolean {
    const { worker } = binding;
    if (worker.ready() !== true || worker.runtimeInstanceId !== intent.runtimeInstanceId || worker.sessionId !== intent.sessionId) return false;
    const manifest = parseControlCapabilityManifest(worker.manifest);
    if (!manifest.ok) return false;
    const { mode, subject, profileId, workspaceId, capabilities } = manifest.value;
    const capability = capabilities.sendPrompt;
    if (mode !== 'managed' || subject.kind !== 'worker' || subject.id !== intent.workerId
      || profileId !== intent.profileId || workspaceId !== intent.workspaceId || capability.state !== 'supported') return false;
    const grant = this.options.activeGrant(intent.grantId);
    if (!grant || grant.adapterVersion !== subject.adapterVersion
      || grant.runtimeVersion !== capability.verification.runtimeVersion
      || grant.policyRef !== capability.verification.policyRef
      || grant.configurationRef !== capability.verification.configurationRef) return false;
    const approved = parseManagedDispatchIntent(grant.intent);
    if (!approved.ok || JSON.stringify(approved.value) !== JSON.stringify(intent)) return false;
    const now = (this.options.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(grant.expiresAtMs) || now >= grant.expiresAtMs) return false;
    const lease = this.options.leases.assertFenced(grant.leaseId, intent.leaseGeneration);
    return lease.taskId === intent.taskId && lease.missionId === intent.missionId && lease.sessionId === intent.sessionId
      && this.workers.get(intent.runtimeInstanceId) === binding;
  }

  async dispatch(raw: unknown, prompt: string): Promise<ManagedHandoff> {
    const parsed = parseManagedDispatchIntent(raw);
    if (!parsed.ok || typeof prompt !== 'string' || prompt.length > 100_000 || !prompt.trim() || prompt.includes('\0')
      || Buffer.from(prompt).toString() !== prompt
      || createHash('sha256').update(prompt).digest('hex') !== parsed.value.payloadDigest) throw new Error('Invalid managed send intent or prompt.');
    const intent = parsed.value;
    const { ledger } = this.options;
    const binding = this.workers.get(intent.runtimeInstanceId);
    if (!binding || !this.authorized(intent, binding)) throw new Error('Managed send is not authorized.');
    const receipt = ledger.reserve(intent);
    if (receipt !== 'reserved') return receipt;

    // The durable commit may block. Check the exact grant and lease again after
    // it returns, with no await between the last check and the driver call.
    let admitted = false;
    try { admitted = this.authorized(intent, binding); } catch { /* Lost authority before the call. */ }
    if (!admitted) {
      ledger.settle(intent, 'rejected');
      return 'rejected';
    }
    try {
      const result = await binding.worker.send(intent, prompt);
      if ((result !== 'accepted' && result !== 'rejected') || !this.authorized(intent, binding)) return 'unknown';
      ledger.settle(intent, result);
      return result;
    } catch {
      // Lost response, stale lease or failed receipt persistence. Never retry a possible effect.
      return 'unknown';
    }
  }
}
