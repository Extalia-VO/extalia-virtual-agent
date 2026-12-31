import { sourceLabel } from '@extalia/core';
import {
  identifiedTeamGoal, overlapsTeamSource, teamPolicyRetainsGoal, teamQueueGoalLink, type ObservedCodexNativeQueueStatus,
  type ObserveTeamRequest, type ObserveTeamSnapshot, type TeamFeedSource, type TeamQueuedGoal, type TeamSourceLink,
} from '@extalia/platform';
import { useId, type ReactNode } from 'react';
import type { Messages } from '../i18n';
import { sameTeamSourceLink } from './observeTeamGoals';

type LinkChange = Omit<Extract<ObserveTeamRequest, { action: 'linkQueuedGoal' }>, 'workspaceId' | 'revision'>;

function queuedGoalApproval(item: TeamQueuedGoal) {
  return [item.id, item.goal, [item.supervisor.id, item.supervisor.model], item.workers.map(worker => [worker.id, worker.model])];
}

export function buildTeamQueueGoalLink(snapshot: ObserveTeamSnapshot, item: TeamQueuedGoal, sourceId: TeamSourceLink['sourceId'],
  status?: ObservedCodexNativeQueueStatus) {
  if (!snapshot.workspaceId || !snapshot.queueGoalLink || !snapshot.queuePaused || snapshot.queueHandoff || !snapshot.queue
    || !teamPolicyRetainsGoal(snapshot, item) || snapshot.runs.some(run => run.status === 'running' || run.status === 'paused')) return;
  const target = teamQueueGoalLink(item, sourceId, status);
  if (!target || target.kind === 'create' && !snapshot.queueGoalCreate) return;
  // An older Codex link without an instance ID can overlap any goal in its conversation.
  const duplicate = (source?: TeamSourceLink) => (target.kind === 'link' || source?.codexCreatedAt === undefined)
    && overlapsTeamSource(source, target.source);
  if (snapshot.queue.some(row => duplicate(row.source))
    || snapshot.runs.some(run => run.status === 'completed' && run.goal === item.goal && duplicate(run.source))) return;

  const change: LinkChange = { action: 'linkQueuedGoal', itemId: item.id, target };
  const evidence = JSON.stringify([snapshot.workspaceId, snapshot.revision, snapshot.routeKey, status?.revision, status?.claudeHandoff?.revision,
    status?.antigravityEnqueue?.revision, queuedGoalApproval(item), target]);
  return { item, change, evidence, revision: snapshot.revision };
}

export function confirmsTeamQueueGoalLink(previous: ObserveTeamSnapshot, next: ObserveTeamSnapshot, change: LinkChange, workspaceId: string) {
  const before = previous.queue, after = next.queue;
  if (!before || !after || next.workspaceId !== workspaceId || previous.workspaceId !== workspaceId || next.revision !== previous.revision + 1
    || next.queuePaused !== true || after.length !== before.length || next.routeKey !== previous.routeKey
    || before.filter(row => row.id === change.itemId).length !== 1) return false;
  const { target } = change;
  return before.every((original, index) => {
    const linked = after[index];
    if (!linked || JSON.stringify(queuedGoalApproval(original)) !== JSON.stringify(queuedGoalApproval(linked))) return false;
    if (original.id !== change.itemId) return sameTeamSourceLink(linked.source, original.source);
    if (original.source || !identifiedTeamGoal(linked.source)) return false;
    if (target.kind === 'link') return sameTeamSourceLink(linked.source, target.source);
    return linked.source.sourceId === 'codex' && target.source.sourceId === 'codex'
      && linked.source.sessionId === target.source.sessionId && linked.source.threadId === target.source.threadId;
  });
}

function focusHeading(heading: HTMLElement | null) {
  heading?.focus();
}

export function TeamQueueGoalLink({ t, review, titleFor, recipients, disabled, onCancel, onConfirm }: {
  t: Messages; review: NonNullable<ReturnType<typeof buildTeamQueueGoalLink>>;
  titleFor?: (source: TeamFeedSource) => string | undefined; recipients: ReactNode;
  disabled: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const copy = t.observeTeam, id = useId();
  const { target } = review.change;
  const provider = sourceLabel(target.source.sourceId);
  const creating = target.kind === 'create';
  return <section className="observe-team-import observe-team-queue-source-review" aria-labelledby={id}>
    <strong id={id} tabIndex={-1} ref={focusHeading}>
      {creating ? copy.queueGoalLinkReviewCreate : copy.queueGoalLinkReview(provider)}
    </strong>
    <div>{provider} · {titleFor?.(target.source) || copy.feedCurrent}</div>
    <p className="observe-team-run-goal">{review.item.goal}</p>
    {recipients}
    <p className="observe-team-muted">
      {creating ? copy.queueGoalLinkCreateHint : target.status === 'paused' ? copy.queueGoalLinkPausedHint : copy.queueGoalLinkActiveHint}
    </p>
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={onCancel}>{copy.cancelGoalEdit}</button>
      <button type="button" className="observe-team-btn primary" disabled={disabled} onClick={onConfirm}>
        {creating ? copy.queueGoalLinkSave : copy.queueGoalLinkConfirm}
      </button>
    </div>
  </section>;
}
