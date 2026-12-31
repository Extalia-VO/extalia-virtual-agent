import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { teamHandoffGrant, validTeamHandoffTarget, type ObservedCodexNativeQueueStatus, type TeamHandoffTarget } from '@extalia/platform';
import type { Observations } from './observations.js';
import type { ObservedCliResumeService } from './observedCliResumeService.js';
import { claudeMessageId } from './observedClaudeQueueOwner.js';
import type { ObservedControlService } from './observedControlService.js';

type Status = ObservedCodexNativeQueueStatus;
type Outcome = 'confirmed' | 'changed' | 'unknown';
type ClaudeCli = Pick<ObservedCliResumeService, 'hasClaudeQueuePairing' | 'claudeTeamReceipt'>
  & Partial<Pick<ObservedCliResumeService, 'claudeQueuePairingId'>>;
interface Review {
  scope: string;
  pairingId: string | undefined;
  bindingId: string;
  capabilityId: string;
  snapshot: Status;
}

function revisionOf(snapshot: Status, { scope, pairingId, bindingId, capabilityId }: Omit<Review, 'snapshot'>) {
  // observedAt changes on every poll. Bind the reviewed contents to the one-use
  // capability without exposing that capability to Team or storing it on disk.
  return createHash('sha256').update(JSON.stringify([snapshot.sessionId, snapshot.threadId, snapshot.items,
    snapshot.goal, snapshot.queueUnavailable, snapshot.truncated, scope, pairingId, bindingId, capabilityId])).digest('hex');
}

/** Only a previously paired, exclusive Claude CLI can receive Team moves. */
export class ObservedClaudeTeamQueue {
  constructor(
    private observations: Pick<Observations, 'claudeQueueSnapshot' | 'claudeTeamEvidence'>,
    private cli: ClaudeCli,
    private controls: Pick<ObservedControlService, 'status' | 'dispatch'>,
    private scope: (id: string, threadId: string) => string | undefined,
  ) {}

  private snapshot(sessionId: string, threadId: string): Status {
    // The active Observe queue can be newer than the transcript scan even
    // without a paired CLI. Only reread the journal when its revision changed.
    const queue = this.observations.claudeQueueSnapshot(sessionId, { fresh: true });
    return queue ? { sessionId, threadId, state: 'ready', ...queue } : { sessionId, state: 'unavailable', items: [] };
  }

  private pairingCurrent(id: string, threadId: string, { scope, pairingId }: Pick<Review, 'scope' | 'pairingId'>) {
    return this.cli.hasClaudeQueuePairing(id) && this.cli.claudeQueuePairingId?.(id) === pairingId
      && this.scope(id, threadId) === scope;
  }

  private async review(id: string, threadId: string): Promise<Review | undefined> {
    if (!this.cli.hasClaudeQueuePairing(id)) return;
    const scope = this.scope(id, threadId);
    if (!scope) return;
    const pairing = { scope, pairingId: this.cli.claudeQueuePairingId?.(id) };
    const status = await this.controls.status(id);
    if (status.sessionId !== id || status.sourceId !== 'claude-code' || status.nativeSessionId !== threadId
      || !status.bindingId || status.state !== 'ready' || !this.pairingCurrent(id, threadId, pairing)) return;
    const route = status.routes.find(row => row.route === 'official-cli-resume' && row.state === 'ready'
      && row.limit === 'reviewed-cli-owner' && row.evidence === 'official-cli');
    const capabilityId = route?.capabilities.find(row => row.action === 'queue' && row.available)?.capabilityId;
    if (!capabilityId) return;
    const snapshot = this.snapshot(id, threadId);
    if (snapshot.state !== 'ready' || snapshot.queueUnavailable || snapshot.truncated) return;
    const authority = { ...pairing, bindingId: status.bindingId, capabilityId };
    const revision = revisionOf(snapshot, authority);
    return { ...authority, snapshot: { ...snapshot, claudeHandoff: { revision } } };
  }

  async status(id: string, threadId: string): Promise<Status> {
    const review = await this.review(id, threadId).catch(() => undefined);
    return review?.snapshot ?? this.snapshot(id, threadId);
  }

  // Queue-operation rows lack message IDs. Never attribute a pending lookalike
  // to the receipt or release its hold until the fresh journal rules it out.
  canSettle(id: string, threadId: string, goal: string): boolean {
    const fresh = this.snapshot(id, threadId);
    return fresh.state === 'ready' && !fresh.queueUnavailable && !fresh.truncated
      && fresh.items.every(item => !item.truncated && item.text.trim() !== goal);
  }

  async handoff(target: TeamHandoffTarget, goal: string, revision: string, current: () => boolean, operationId: string): Promise<Outcome> {
    if (!validTeamHandoffTarget(target) || target.sourceId !== 'claude-code' || !current() || !claudeMessageId(operationId)) return 'changed';
    const destination = { ...target };
    const { sessionId: id, threadId } = destination;
    const review = await this.review(id, threadId).catch(() => undefined);
    return review ? this.deliver(destination, goal, revision, current, operationId, review) : 'changed';
  }

  /** Retain the reviewed CLI pairing and observed binding while each row acquires a fresh one-use grant. */
  async prepareTeamPromptSync(target: TeamHandoffTarget, revision: string, requestCurrent: () => boolean) {
    if (!validTeamHandoffTarget(target) || target.sourceId !== 'claude-code' || !requestCurrent()) return;
    const destination = { ...target };
    const { sessionId: id, threadId } = destination;
    const reviewed = await this.review(id, threadId).catch(() => undefined);
    if (!reviewed?.pairingId || reviewed.snapshot.claudeHandoff?.revision !== revision) return;
    let revoked = false, sending = false;
    const used = new Set<string>();
    const current = () => {
      revoked ||= !requestCurrent() || !this.pairingCurrent(id, threadId, reviewed);
      return !revoked;
    };
    if (!current()) return;
    return async (goal: string, rowRevision: string, rowCurrent: () => boolean, operationId: string): Promise<Outcome> => {
      if (!current() || sending || used.has(operationId) || !claudeMessageId(operationId) || !used.size && rowRevision !== revision)
        return 'changed';
      const active = () => {
        revoked ||= !rowCurrent();
        return current();
      };
      if (!active()) return 'changed';
      sending = true;
      used.add(operationId);
      try {
        const fresh = await this.review(id, threadId).catch(() => undefined);
        const result = fresh?.bindingId === reviewed.bindingId && fresh.scope === reviewed.scope && fresh.pairingId === reviewed.pairingId
          ? await this.deliver(destination, goal, rowRevision, active, operationId, fresh) : 'changed';
        if (result === 'confirmed' && active()) return result;
        revoked = true;
        return result === 'changed' ? result : 'unknown';
      } catch {
        revoked = true;
        return 'unknown';
      } finally { sending = false; }
    };
  }

  private async deliver(target: TeamHandoffTarget, goal: string, revision: string, current: () => boolean,
    operationId: string, review: Review): Promise<Outcome> {
    const { sessionId: id, threadId } = target;
    const active = () => current() && this.pairingCurrent(id, threadId, review);
    if (!active() || teamHandoffGrant(goal, 'claude-code', review.snapshot)?.revision !== revision) return 'changed';
    const beforeWrite = () => {
      if (!active()) return false;
      const fresh = this.snapshot(id, threadId);
      return fresh.state === 'ready' && revisionOf(fresh, review) === revision;
    };
    try {
      const receipt = await this.controls.dispatch(id, { capabilityId: review.capabilityId, operationId, text: goal }, beforeWrite);
      if (receipt.sessionId !== id || receipt.operationId !== operationId) return 'unknown';
      if (receipt.state === 'rejected') return 'changed';
      const { messageId } = receipt;
      if (receipt.route !== 'official-cli-resume' || receipt.action !== 'queue' || receipt.state !== 'queued'
        || !claudeMessageId(messageId)) return 'unknown';
      // A pipe write alone is not evidence. Check only the original operation,
      // never resend. A completed CLI result can also cover batched prompts.
      for (const wait of [0, 120, 280, 600, 1000, 1500, 2000]) {
        if (wait) await delay(wait);
        if (!active()) return 'unknown';
        const result = await this.cli.claudeTeamReceipt(id, threadId, operationId, messageId, goal);
        if (!active() || result === 'unknown') return 'unknown';
        if ((result === 'confirmed' || this.observations.claudeTeamEvidence(id, threadId, messageId, goal))
          && this.canSettle(id, threadId, goal) && active()) return 'confirmed';
      }
    } catch { /* Retain the durable Team hold on any ambiguous reply. */ }
    return 'unknown';
  }
}
