import { sourceLabel } from '@extalia/core';
import {
  identifiedTeamGoal,
  sameTeamRecipients,
  teamGoalResult,
  type ObservedCodexNativeQueueStatus,
  type ObserveTeamSnapshot,
  type TeamRun,
  type TeamSourceLink,
} from '@extalia/platform';
import { useId, useRef, useState } from 'react';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import { sameTeamSourceLink } from './observeTeamGoals';
import './TeamGoalResult.css';

export interface TeamGoalResultProps {
  t: Messages;
  snapshot: ObserveTeamSnapshot;
  run: TeamRun;
  sourceId?: TeamSourceLink['sourceId'];
  status?: ObservedCodexNativeQueueStatus;
  busy: boolean;
  onComplete?: (runId: string, revision: number, sourceRevision: string) => Promise<boolean>;
  openSource?: (source: TeamSourceLink) => (() => void) | undefined;
}

export interface GoalCompletionReview {
  workspaceId: string | undefined;
  routeKey: string | undefined;
  revision: number;
  runId: string;
  goal: string;
  answer: string;
  source: TeamSourceLink;
  sourceId: TeamSourceLink['sourceId'] | undefined;
  sourceRevision: string;
  goalCreatedAt: number | undefined;
  recipients: NonNullable<TeamRun['recipients']>;
}

export function finalSupervisorAnswer(run: TeamRun): string | undefined {
  const last = run.steps.at(-1);
  const supervisor = run.recipients?.supervisor;
  if (!last || last.role !== 'supervisor' || last.status !== 'completed' || !last.text?.trim()) return undefined;
  if (supervisor && (last.id !== supervisor.id || last.model !== supervisor.model)) return undefined;
  return last.text;
}

export function matchesGoalCompletionReview(
  review: GoalCompletionReview,
  snapshot: ObserveTeamSnapshot,
  run: TeamRun,
  sourceId: TeamSourceLink['sourceId'] | undefined,
  status: ObservedCodexNativeQueueStatus | undefined,
): boolean {
  const result = teamGoalResult(snapshot, run, sourceId, status);
  return Boolean(
    result?.sourceRevision
    && result.sourceRevision === review.sourceRevision
    && snapshot.workspaceId === review.workspaceId
    && snapshot.routeKey === review.routeKey
    && snapshot.revision === review.revision
    && run.id === review.runId
    && run.goal === review.goal
    && finalSupervisorAnswer(run) === review.answer
    && sameTeamSourceLink(run.source, review.source)
    && sourceId === review.sourceId
    && status?.goal?.codexCreatedAt === review.goalCreatedAt
    && run.recipients
    && sameTeamRecipients(review.recipients, run.recipients),
  );
}

const focusHeading = (element: HTMLElement | null) => element?.focus();

export function TeamGoalResult({ t, snapshot, run, sourceId, status, busy, onComplete, openSource }: TeamGoalResultProps) {
  const copy = t.observeTeam;
  const headingId = useId();
  const [review, setReview] = useState<GoalCompletionReview>();
  const [sending, setSending] = useState(false);
  const [submittedKey, setSubmittedKey] = useState<string>();
  const pendingRef = useRef(false);

  const result = teamGoalResult(snapshot, run, sourceId, status);
  const answer = finalSupervisorAnswer(run);
  const validReview = review && matchesGoalCompletionReview(review, snapshot, run, sourceId, status) ? review : undefined;

  // Discard stale consent even if the same selection later returns.
  if (review && !validReview) setReview(undefined);

  const source = run.source;
  const openLinkedSession = run.status === 'completed' && !run.editPaths && identifiedTeamGoal(source)
    && status?.sessionId !== source.sessionId
    ? openSource?.(source)
    : undefined;

  if (!source || (!result && !openLinkedSession)) return null;

  const sourceRevision = result?.sourceRevision;
  const completionKey = sourceRevision ? `${run.id}\0${sourceRevision}` : undefined;
  const canReview = Boolean(sourceRevision && onComplete && answer && run.recipients && submittedKey !== completionKey);

  return (
    <div className="team-goal-result" data-source-state={result?.state}>
      <div className="team-goal-result-head">
        {result && (
          <span role="status" className={`observe-team-pill team-goal-result-badge is-${result.state}`}>
            {copy.sourceGoalBadge(sourceLabel(source.sourceId), copy.sourceGoalStates[result.state])}
          </span>
        )}
        {openLinkedSession && (
          <button type="button" className="observe-team-btn" onClick={openLinkedSession}>
            <Icon name="external" />
            {copy.queueOpenSource}
          </button>
        )}
        {!sending && !validReview && canReview && sourceRevision && (
          <button
            type="button"
            className="observe-team-btn"
            disabled={busy}
            onClick={() => {
              if (busy || pendingRef.current || document.hidden || !answer || !run.recipients) return;
              setReview({
                workspaceId: snapshot.workspaceId,
                routeKey: snapshot.routeKey,
                revision: snapshot.revision,
                runId: run.id,
                goal: run.goal,
                answer,
                source: { ...source },
                sourceId,
                sourceRevision,
                goalCreatedAt: status?.goal?.codexCreatedAt,
                recipients: {
                  supervisor: { ...run.recipients.supervisor },
                  workers: run.recipients.workers.map(target => ({ ...target })),
                },
              });
            }}
          >
            <Icon name="check" />
            {copy.codexCompleteAction}
          </button>
        )}
      </div>

      {sending && <p className="observe-team-muted" role="status">{copy.codexCompletionWorking}</p>}

      {!sending && validReview && (
        <section className="observe-team-import team-goal-result-review" aria-labelledby={headingId}>
          <strong id={headingId} ref={focusHeading} tabIndex={-1}>{copy.codexCompleteReview}</strong>
          <div className="team-goal-result-block">
            <small className="observe-team-muted">{copy.codexCompleteObjective}</small>
            <p className="team-goal-result-text">{validReview.goal}</p>
          </div>
          <div className="team-goal-result-block">
            <small className="observe-team-muted">{copy.codexCompleteAnswer}</small>
            <p className="team-goal-result-text">{validReview.answer}</p>
          </div>
          <p className="observe-team-muted">{copy.codexCompleteQueueKept}</p>
          <div className="team-goal-result-actions">
            <button type="button" className="observe-team-btn" onClick={() => setReview(undefined)}>
              {copy.cancelGoalEdit}
            </button>
            <button
              type="button"
              className="observe-team-btn primary"
              disabled={busy}
              onClick={async () => {
                if (busy || pendingRef.current || !onComplete) return;
                if (document.hidden) {
                  setReview(undefined);
                  return;
                }
                pendingRef.current = true;
                setSubmittedKey(`${validReview.runId}\0${validReview.sourceRevision}`);
                setSending(true);
                setReview(undefined);
                try {
                  await onComplete(validReview.runId, validReview.revision, validReview.sourceRevision).catch(() => false);
                } finally {
                  pendingRef.current = false;
                  setSending(false);
                }
              }}
            >
              {copy.codexCompleteConfirm}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
