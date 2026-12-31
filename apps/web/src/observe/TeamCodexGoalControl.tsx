import { teamCodexGoalControl, type ObservedCodexNativeQueueStatus, type TeamRun, type TeamSourceLink, type TeamTarget } from '@extalia/platform';
import { useId, useRef, useState } from 'react';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import { sameTeamSourceLink } from './observeTeamGoals';

type CodexGoalControl = NonNullable<ReturnType<typeof teamCodexGoalControl>>;
type CodexGoalReview = CodexGoalControl & {
  runId: string;
  revision: number;
  goal: string;
  goalCreatedAt: number;
  source: TeamSourceLink;
  recipients: NonNullable<TeamRun['recipients']>;
};

function sameTarget(reviewed: TeamTarget, current?: TeamTarget): boolean {
  return current?.id === reviewed.id && current.model === reviewed.model;
}

export function matchesTeamCodexGoalReview(review: CodexGoalReview, run: TeamRun, revision: number, snapshot?: ObservedCodexNativeQueueStatus): boolean {
  const control = teamCodexGoalControl(run, snapshot);
  const { recipients } = run;
  return control?.intent === review.intent && control.sourceRevision === review.sourceRevision
    && snapshot?.goal?.codexCreatedAt === review.goalCreatedAt
    && run.id === review.runId && revision === review.revision && run.goal === review.goal && sameTeamSourceLink(run.source, review.source)
    && !!recipients && sameTarget(review.recipients.supervisor, recipients.supervisor)
    && review.recipients.workers.length === recipients.workers.length
    && review.recipients.workers.every((target, index) => sameTarget(target, recipients.workers[index]));
}

function focusReviewHeading(heading: HTMLElement | null) {
  heading?.focus();
}

export function TeamCodexGoalControl({ t, run, revision, sourceSnapshot, busy, onControl }: {
  t: Messages;
  run: TeamRun;
  revision: number;
  sourceSnapshot?: ObservedCodexNativeQueueStatus;
  busy: boolean;
  onControl: (runId: string, intent: 'pause' | 'resume', revision: number, sourceRevision: string) => Promise<boolean>;
}) {
  const copy = t.observeTeam, headingId = useId();
  const [review, setReview] = useState<CodexGoalReview>();
  const [sending, setSending] = useState(false);
  const pending = useRef(false);
  const control = teamCodexGoalControl(run, sourceSnapshot);
  const goalCreatedAt = sourceSnapshot?.goal?.codexCreatedAt;
  const { recipients, source } = run;
  const reviewed = review && matchesTeamCodexGoalReview(review, run, revision, sourceSnapshot) ? review : undefined;
  if (review && !reviewed) setReview(undefined);

  if (sending) return <p className="observe-team-muted" role="status">{copy.codexControlWorking}</p>;
  if (!control || !recipients || !source || goalCreatedAt === undefined) return null;
  if (!reviewed) return <div className="observe-team-actions">
    <button type="button" className="observe-team-btn" disabled={busy} onClick={() => {
      if (busy || pending.current || document.hidden) return;
      setReview({ ...control, runId: run.id, revision, goal: run.goal, goalCreatedAt, source: { ...source },
        recipients: { supervisor: { ...recipients.supervisor }, workers: recipients.workers.map(target => ({ ...target })) } });
    }}>
      <Icon name={control.intent === 'pause' ? 'pause' : 'play'} />
      {control.intent === 'pause' ? copy.codexPauseBoth : copy.codexResumeBoth}
    </button>
  </div>;

  const pausing = reviewed.intent === 'pause';
  const targetLabel = (target: TeamTarget) => `${target.id} · ${target.model}`;
  return <section className="observe-team-import observe-team-codex-goal-review" aria-labelledby={headingId}>
    <strong id={headingId} ref={focusReviewHeading} tabIndex={-1}>{pausing ? copy.codexPauseReview : copy.codexResumeReview}</strong>
    <p className="observe-team-run-goal">{reviewed.goal}</p>
    <div className="observe-team-queued-goal">
      <small>{copy.supervisor} · {targetLabel(reviewed.recipients.supervisor)}</small>
      <small>{reviewed.recipients.workers.length ? `${copy.workers} · ${reviewed.recipients.workers.map(targetLabel).join(', ')}` : copy.queueNoWorkers}</small>
    </div>
    <p className="observe-team-muted">{pausing ? copy.codexPauseBothHint : copy.codexResumeBothHint}</p>
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={() => setReview(undefined)}>{copy.cancelGoalEdit}</button>
      <button type="button" className="observe-team-btn primary" disabled={busy} onClick={async () => {
        if (busy || pending.current) return;
        if (document.hidden) { setReview(undefined); return; }
        pending.current = true;
        setSending(true);
        setReview(undefined);
        try {
          await onControl(reviewed.runId, reviewed.intent, reviewed.revision, reviewed.sourceRevision).catch(() => false);
        } finally {
          pending.current = false;
          setSending(false);
        }
      }}>{pausing ? copy.codexPauseBothConfirm : copy.codexResumeBothConfirm}</button>
    </div>
  </section>;
}
