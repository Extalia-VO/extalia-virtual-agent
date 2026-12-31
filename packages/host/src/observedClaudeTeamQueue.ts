import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { teamHandoffGrant, validTeamHandoffTarget, type ObservedCodexNativeQueueStatus, type TeamHandoffTarget } from '@extalia/platform';
import type { Observations } from './observations.js';
import type { ObservedCliResumeService } from './observedCliResumeService.js';
import { claudeMessageId } from './observedClaudeQueueOwner.js';
import type { ObservedControlService } from './observedControlService.js';

type Status = ObservedCodexNativeQueueStatus;
type Outcome = 'confirmed' | 'changed' | 'unknown';

function revisionOf(snapshot: Status, scope: string, capability: string) {
  // observedAt changes on every poll. Bind the reviewed contents to the one-use
  // capability without exposing that capability to Team or storing it on disk.
  return createHash('sha256').update(JSON.stringify([snapshot.sessionId, snapshot.threadId, snapshot.items,
    snapshot.goal, snapshot.queueUnavailable, snapshot.truncated, scope, capability])).digest('hex');
}

/** Only a previously paired, exclusive Claude CLI can receive Team moves. */
export class ObservedClaudeTeamQueue {
  constructor(
    private observations: Pick<Observations, 'claudeQueueSnapshot' | 'claudeTeamEvidence'>,
    private cli: Pick<ObservedCliResumeService, 'hasClaudeQueuePairing' | 'claudeTeamReceipt'>,
    private controls: Pick<ObservedControlService, 'status' | 'dispatch'>,
    private scope: (id: string, threadId: string) => string | undefined,
  ) {}

  private snapshot(sessionId: string, threadId: string): Status {
    // The active Observe queue can be newer than the transcript scan even
    // without a paired CLI. Only reread the journal when its revision changed.
    const queue = this.observations.claudeQueueSnapshot(sessionId, { fresh: true });
    return queue ? { sessionId, threadId, state: 'ready', ...queue } : { sessionId, state: 'unavailable', items: [] };
  }

  private async review(id: string, threadId: string) {
    if (!this.cli.hasClaudeQueuePairing(id)) return;
    const scope = this.scope(id, threadId);
    if (!scope) return;
    const status = await this.controls.status(id);
    if (status.sessionId !== id || status.sourceId !== 'claude-code' || status.nativeSessionId !== threadId
      || !status.bindingId || status.state !== 'ready' || this.scope(id, threadId) !== scope) return;
    const route = status.routes.find(row => row.route === 'official-cli-resume' && row.state === 'ready'
      && row.limit === 'reviewed-cli-owner' && row.evidence === 'official-cli');
    const capabilityId = route?.capabilities.find(row => row.action === 'queue' && row.available)?.capabilityId;
    if (!capabilityId) return;
    const snapshot = this.snapshot(id, threadId);
    if (snapshot.state !== 'ready' || snapshot.queueUnavailable || snapshot.truncated) return;
    const revision = revisionOf(snapshot, scope, capabilityId);
    return { scope, capabilityId, snapshot: { ...snapshot, claudeHandoff: { revision } } };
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
    if (!validTeamHandoffTarget(target) || target.sourceId !== 'claude-code' || !current()) return 'changed';
    const { sessionId: id, threadId } = target;
    const review = await this.review(id, threadId).catch(() => undefined);
    if (!review || !current() || teamHandoffGrant(goal, 'claude-code', review.snapshot)?.revision !== revision) return 'changed';
    const { scope, capabilityId } = review;
    const beforeWrite = () => {
      if (!current() || this.scope(id, threadId) !== scope) return false;
      const fresh = this.snapshot(id, threadId);
      return fresh.state === 'ready' && revisionOf(fresh, scope, capabilityId) === revision;
    };
    if (!claudeMessageId(operationId)) return 'changed';
    try {
      const receipt = await this.controls.dispatch(id, { capabilityId, operationId, text: goal }, beforeWrite);
      if (receipt.sessionId !== id || receipt.operationId !== operationId) return 'unknown';
      if (receipt.state === 'rejected') return 'changed';
      const { messageId } = receipt;
      if (receipt.route !== 'official-cli-resume' || receipt.action !== 'queue' || receipt.state !== 'queued'
        || !claudeMessageId(messageId)) return 'unknown';
      // A pipe write alone is not evidence. Check only the original operation,
      // never resend. A completed CLI result can also cover batched prompts.
      for (const wait of [0, 120, 280, 600, 1000, 1500, 2000]) {
        if (wait) await delay(wait);
        if (!current()) return 'unknown';
        const result = await this.cli.claudeTeamReceipt(id, threadId, operationId, messageId, goal);
        if (!current() || result === 'unknown') return 'unknown';
        if ((result === 'confirmed' || this.observations.claudeTeamEvidence(id, threadId, messageId, goal))
          && this.canSettle(id, threadId, goal) && current()) return 'confirmed';
      }
    } catch { /* Retain the durable Team hold on any ambiguous reply. */ }
    return 'unknown';
  }
}
