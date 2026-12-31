import { sourceLabel } from '@extalia/core';
import { teamHandoffGrant, teamPolicyRetainsGoal, type ObservedCodexNativeQueueStatus, type ObserveTeamRequest,
  type TeamHandoffTarget, type TeamPolicy, type TeamQueuedGoal, type TeamSourceLink } from '@extalia/platform';
import { useId, type ReactNode } from 'react';
import type { Messages } from '../i18n';

type HandoffChange = Omit<Extract<ObserveTeamRequest, { action: 'handoffQueued' }>, 'workspaceId' | 'revision'>;

export function buildTeamQueueHandoff(item: TeamQueuedGoal, policy: TeamPolicy, revision: number, sourceId?: TeamSourceLink['sourceId'],
  status?: ObservedCodexNativeQueueStatus) {
  if (item.source || !sourceId || !teamPolicyRetainsGoal(policy, item)) return;
  const grant = teamHandoffGrant(item.goal, sourceId, status);
  if (!grant) return;
  const target = { ...grant.target };
  const approved = { supervisor: { ...item.supervisor }, workers: item.workers.map(worker => ({ ...worker })) };
  const savedRecipients = [policy.supervisor && [policy.supervisor.id, policy.supervisor.model], policy.workers.map(worker => [worker.id, worker.model])];
  const evidence = JSON.stringify([revision, item.id, item.goal, approved, savedRecipients,
    [target.sourceId, target.sessionId, target.threadId, target.model], grant.revision]);
  return { itemId: item.id, goal: item.goal, ...approved, revision, target, sourceRevision: grant.revision, evidence };
}

export type TeamQueueHandoffReview = NonNullable<ReturnType<typeof buildTeamQueueHandoff>>;

export function teamQueueHandoffChange(review: TeamQueueHandoffReview): HandoffChange {
  const { itemId, target, goal, sourceRevision } = review;
  return { action: 'handoffQueued', itemId, target, goal, sourceRevision };
}

function focusHeading(heading: HTMLElement | null) {
  heading?.focus();
}

function HandoffDestination({ t, target }: { t: Messages; target: TeamHandoffTarget }) {
  const copy = t.observeTeam;
  return <div className="observe-team-queued-goal">
    <strong>{copy.queueHandoffDestination(sourceLabel(target.sourceId))}</strong>
    <small>{copy.queueHandoffSession(target.threadId)}</small>
    <small>{copy.queueHandoffModel(target.model ?? copy.queueHandoffSessionModel)}</small>
  </div>;
}

export function TeamQueueHandoff({ t, review, recipients, disabled, onCancel, onConfirm }: {
  t: Messages; review: TeamQueueHandoffReview; recipients: ReactNode; disabled: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const copy = t.observeTeam, id = useId();
  const provider = sourceLabel(review.target.sourceId);
  return <section className="observe-team-import observe-team-queue-handoff-review" aria-labelledby={id}>
    <strong id={id} ref={focusHeading} tabIndex={-1}>{copy.queueHandoffReview(provider)}</strong>
    <HandoffDestination t={t} target={review.target} />
    <p className="observe-team-run-goal">{review.goal}</p>
    {recipients}
    <p className="observe-team-muted">{review.target.sourceId === 'claude-code'
      ? copy.queueHandoffClaudeConsequence : copy.queueHandoffConsequence}</p>
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={onCancel}>{copy.cancelGoalEdit}</button>
      <button type="button" className="observe-team-btn primary" disabled={disabled} onClick={onConfirm}>{copy.queueHandoffConfirm(provider)}</button>
    </div>
  </section>;
}

export function TeamQueueHandoffHold({ t, target, goal, reviewing, disabled, onCheck, onReview, onCancel, onConfirm }: {
  t: Messages; target: TeamHandoffTarget; goal?: string; reviewing: boolean; disabled: boolean;
  onCheck?: () => void; onReview: () => void; onCancel: () => void; onConfirm: () => void;
}) {
  const copy = t.observeTeam, id = useId();
  return <section className="observe-team-import observe-team-queue-handoff-hold" aria-labelledby={id}>
    <strong id={id} ref={reviewing ? focusHeading : undefined} tabIndex={-1}>{copy.queueHandoffCheck}</strong>
    <HandoffDestination t={t} target={target} />
    {goal && <p className="observe-team-run-goal">{goal}</p>}
    <p className="observe-team-muted">{reviewing ? copy.queueHandoffKeepHint
      : target.sourceId === 'claude-code' ? copy.queueHandoffClaudeCheckHint
      : onCheck ? copy.queueHandoffNativeCheckHint : copy.queueHandoffCheckHint}</p>
    {!reviewing && onCheck && target.sourceId === 'antigravity' && <p className="observe-team-muted">{copy.queueHandoffModelHint}</p>}
    <div className="observe-team-actions">
      {!reviewing && onCheck && <button type="button" className="observe-team-btn primary" disabled={disabled}
        onClick={onCheck}>{copy.queueHandoffCheckNow}</button>}
      {reviewing ? <>
        <button type="button" className="observe-team-btn" onClick={onCancel}>{copy.cancelGoalEdit}</button>
        <button type="button" className="observe-team-btn primary" disabled={disabled} onClick={onConfirm}>{copy.queueHandoffKeepConfirm}</button>
      </> : <button type="button" className="observe-team-btn" disabled={disabled} onClick={onReview}>{copy.queueHandoffReviewKeep}</button>}
    </div>
  </section>;
}
