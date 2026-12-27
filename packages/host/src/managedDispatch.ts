import { createHash } from 'node:crypto';
import {
  parseControlCapabilityManifest, parseManagedDispatchIntent,
  type ControlCapabilityManifest, type ManagedDispatchIntent,
} from '@extalia/protocol';
import type { ManagedDispatchLedger } from './managedDispatchLedger.js';
import { parseMissionMessage, parseMissionRouteAuthority, readOwnRecord, sameMissionMessage, verifyMissionAuthority, type MissionMessage, type MissionParentQuestion, type MissionRouteAuthority } from './missionMessage.js';
import type { WorkerLeaseRegistry } from './workerLease.js';
export { MISSION_MESSAGE_KINDS, parseMissionMessage, parseMissionRouteAuthority, sameMissionMessage, type MissionBudgetReservation, type MissionLoopGuard, type MissionMessage, type MissionMessageKind, type MissionParentQuestion, type MissionParseResult, type MissionPeerRoute, type MissionRouteAuthority } from './missionMessage.js';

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
  /** Optional host-bound addressed Mission message. Grants with a message require dispatchMessage(). */
  message?: MissionMessage;
}

export interface DispatchOptions {
  ledger: ManagedDispatchLedger;
  leases: Pick<WorkerLeaseRegistry, 'assertFenced'>;
  /** Look up the current approved record. Revoked or missing grants return undefined. */
  activeGrant(grantId: string): ManagedSendGrant | undefined;
  /** Look up current trusted Mission route, budget, source, loop-guard and parent authority per grant. */
  missionAuthority?(grantId: string): MissionRouteAuthority | undefined;
  now?: () => number;
}

const GRANT_KEYS = ['intent', 'leaseId', 'expiresAtMs', 'adapterVersion', 'runtimeVersion', 'configurationRef', 'policyRef', 'message'] as const;
const validPrompt = (prompt: string, digest: string): boolean =>
  typeof prompt === 'string' && prompt.length <= 100_000 && Boolean(prompt.trim()) && !prompt.includes('\0')
  && Buffer.from(prompt).toString() === prompt && createHash('sha256').update(prompt).digest('hex') === digest;
function snapshotGrant(raw: unknown): (ManagedSendGrant & { hasMessage: boolean }) | undefined {
  const d = readOwnRecord(raw, GRANT_KEYS);
  if (!d || typeof d.leaseId !== 'string' || typeof d.expiresAtMs !== 'number'
    || typeof d.adapterVersion !== 'string' || typeof d.runtimeVersion !== 'string'
    || typeof d.configurationRef !== 'string' || typeof d.policyRef !== 'string') return undefined;
  const intent = parseManagedDispatchIntent(d.intent), hasMessage = d.message !== undefined;
  const message = hasMessage ? parseMissionMessage(d.message) : undefined;
  if (!intent.ok || (hasMessage && !message?.ok)) return undefined;
  return Object.freeze({ intent: intent.value, leaseId: d.leaseId, expiresAtMs: d.expiresAtMs,
    adapterVersion: d.adapterVersion, runtimeVersion: d.runtimeVersion, configurationRef: d.configurationRef,
    policyRef: d.policyRef, hasMessage, ...(message?.ok ? { message: message.value } : {}) });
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

  private authorized(intent: ManagedDispatchIntent, binding: { worker: ManagedWorkerBinding },
    message?: MissionMessage, pin?: { supervisorSessionId?: string; parent?: MissionParentQuestion }): boolean {
    const { worker } = binding;
    if (worker.ready() !== true || worker.runtimeInstanceId !== intent.runtimeInstanceId || worker.sessionId !== intent.sessionId) return false;
    const manifest = parseControlCapabilityManifest(worker.manifest);
    if (!manifest.ok) return false;
    const { mode, subject, profileId, workspaceId, capabilities } = manifest.value;
    const capability = capabilities.sendPrompt;
    if (mode !== 'managed' || subject.kind !== 'worker' || subject.id !== intent.workerId
      || profileId !== intent.profileId || workspaceId !== intent.workspaceId || capability.state !== 'supported') return false;
    const grant = snapshotGrant(this.options.activeGrant(intent.grantId));
    if (!grant || grant.adapterVersion !== subject.adapterVersion
      || grant.runtimeVersion !== capability.verification.runtimeVersion
      || grant.policyRef !== capability.verification.policyRef
      || grant.configurationRef !== capability.verification.configurationRef) return false;
    if (JSON.stringify(grant.intent) !== JSON.stringify(intent)) return false;
    if (message === undefined ? grant.hasMessage : (!grant.message || !sameMissionMessage(grant.message, message))) return false;
    const now = (this.options.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now <= 0 || !Number.isSafeInteger(grant.expiresAtMs) || now >= grant.expiresAtMs) return false;
    if (message !== undefined) {
      const authority = parseMissionRouteAuthority(this.options.missionAuthority?.(intent.grantId));
      if (!authority.ok || !verifyMissionAuthority({
        intent, message, authority: authority.value, now, pin,
        lookupParent: (parentIntent, parentMessage) => this.options.ledger.lookupMessage(parentIntent, parentMessage),
      })) return false;
      if (pin) {
        pin.supervisorSessionId ??= authority.value.supervisorSessionId;
        pin.parent ??= authority.value.parent;
      }
    }
    const lease = this.options.leases.assertFenced(grant.leaseId, intent.leaseGeneration);
    return lease.taskId === intent.taskId && lease.missionId === intent.missionId && lease.sessionId === intent.sessionId
      && this.workers.get(intent.runtimeInstanceId) === binding;
  }

  async dispatch(raw: unknown, prompt: string): Promise<ManagedHandoff> {
    const parsed = parseManagedDispatchIntent(raw);
    if (!parsed.ok || !validPrompt(prompt, parsed.value.payloadDigest)) throw new Error('Invalid managed send intent or prompt.');
    return this.execute(parsed.value, prompt);
  }

  async dispatchMessage(rawIntent: unknown, rawMessage: unknown, prompt: string): Promise<ManagedHandoff> {
    const intent = parseManagedDispatchIntent(rawIntent), message = parseMissionMessage(rawMessage);
    if (!intent.ok || !message.ok || !validPrompt(prompt, intent.value.payloadDigest)
      || message.value.messageId !== intent.value.idempotencyKey || message.value.recipientSessionId !== intent.value.sessionId) {
      throw new Error('Invalid managed mission message, intent, or prompt.');
    }
    return this.execute(intent.value, prompt, message.value);
  }

  private async execute(intent: ManagedDispatchIntent, prompt: string, message?: MissionMessage): Promise<ManagedHandoff> {
    const { ledger } = this.options;
    const binding = this.workers.get(intent.runtimeInstanceId);
    const pin: { supervisorSessionId?: string; parent?: MissionParentQuestion } = {};
    if (!binding || !this.authorized(intent, binding, message, pin)) throw new Error('Managed send is not authorized.');
    const receipt = ledger.reserve(intent, message);
    if (receipt !== 'reserved') return receipt;

    // The durable commit may block. Check the exact grant and lease again after
    // it returns, with no await between the last check and the driver call.
    let admitted = false;
    try { admitted = this.authorized(intent, binding, message, pin); } catch { /* Lost authority before the call. */ }
    if (!admitted) {
      ledger.settle(intent, 'rejected');
      return 'rejected';
    }
    try {
      const result = await binding.worker.send(intent, prompt);
      if ((result !== 'accepted' && result !== 'rejected') || !this.authorized(intent, binding, message, pin)) return 'unknown';
      ledger.settle(intent, result);
      return result;
    } catch {
      // Lost response, stale lease or failed receipt persistence. Never retry a possible effect.
      return 'unknown';
    }
  }
}
