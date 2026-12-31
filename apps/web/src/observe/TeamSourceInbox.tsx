import { sourceLabel } from '@extalia/core';
import { MAX_TEAM_QUEUED_GOALS, teamSourceInbox, type ObservedCodexNativeQueueStatus, type ObserveTeamSnapshot,
  type TeamSourceImport, type TeamSourceLink } from '@extalia/platform';
import { useId, useRef, useState } from 'react';
import type { Messages } from '../i18n';
import { teamTargetLabel } from './ObserveTeamGoalQueue';
import './TeamSourceInbox.css';

type SourceCandidate = Omit<TeamSourceImport, 'id'> & { key: string };
interface SourceInboxSelection { scope: string; keys: string[]; reviewedKeys?: string[] }

export function buildTeamSourceInbox(snapshot: ObserveTeamSnapshot, sourceId: TeamSourceLink['sourceId'], status: ObservedCodexNativeQueueStatus) {
  const { workspaceId, routeKey, sourceLinks, sourceInbox, queue, supervisor, workers, revision, runs, runtimes } = snapshot;
  if (!workspaceId || !routeKey || !sourceLinks || !sourceInbox || !queue || !supervisor) return;
  const candidates = teamSourceInbox(sourceId, status, queue, runs, snapshot).map(({ goal, source }): SourceCandidate => ({
    goal, source,
    key: JSON.stringify([source.sourceId, source.sessionId, source.threadId, source.itemId, source.goalId, source.codexCreatedAt, goal]),
  }));
  if (!candidates.length) return;
  const scope = JSON.stringify([workspaceId, revision, routeKey, sourceId, status.sessionId, status.threadId,
    [supervisor.id, supervisor.model], workers.map(worker => [worker.id, worker.model])]);
  const room = Math.max(0, MAX_TEAM_QUEUED_GOALS - queue.length);
  return { candidates, scope, room, revision, supervisor, workers, runtimes };
}

type SourceInboxModel = NonNullable<ReturnType<typeof buildTeamSourceInbox>>;

export function currentSourceInboxSelection(inbox?: SourceInboxModel, selection?: SourceInboxSelection) {
  if (!inbox || !selection || selection.scope !== inbox.scope || selection.keys.length > inbox.room) return;
  const selected = inbox.candidates.filter(candidate => selection.keys.includes(candidate.key));
  if (selected.length !== selection.keys.length) return;
  const reviewed = selection.reviewedKeys?.length === selected.length
    && selected.every((entry, index) => entry.key === selection.reviewedKeys?.[index]);
  return { selected, reviewed };
}

function focusHeading(heading: HTMLElement | null) {
  heading?.focus();
}

function SourceInboxText({ candidate, kind }: { candidate: SourceCandidate; kind: string }) {
  return <div className="team-source-inbox-text">
    <small className="observe-team-muted">{kind}</small>
    <details className="observe-team-queued-goal">
      <summary title={candidate.goal}>{candidate.goal}</summary>
      <p>{candidate.goal}</p>
    </details>
  </div>;
}

function sourceKind(t: Messages, candidate: SourceCandidate) {
  return candidate.source.itemId === undefined ? t.observeTeam.sourceInboxGoal : t.observeTeam.sourceInboxPrompt;
}

export function TeamSourceInboxReview({ t, inbox, entries, disabled, onCancel, onConfirm }: {
  t: Messages; inbox: SourceInboxModel; entries: readonly SourceCandidate[]; disabled: boolean;
  onCancel: () => void; onConfirm: () => void;
}) {
  const copy = t.observeTeam, id = useId();
  return <section className="observe-team-import team-source-inbox-review" aria-labelledby={id}>
    <strong id={id} ref={focusHeading} tabIndex={-1}>{copy.sourceInboxReviewHeading(entries.length)}</strong>
    <ol className="team-source-inbox-order">
      {entries.map(candidate => <li key={candidate.key}><SourceInboxText candidate={candidate} kind={sourceKind(t, candidate)} /></li>)}
    </ol>
    <div className="observe-team-queued-goal">
      <strong>{copy.queueSourceRecipients}</strong>
      <small>{copy.supervisor} · {teamTargetLabel(inbox.supervisor, inbox.runtimes)}</small>
      <small>{inbox.workers.length ? `${copy.workers} · ${inbox.workers.map(worker => teamTargetLabel(worker, inbox.runtimes)).join(', ')}` : copy.queueNoWorkers}</small>
    </div>
    <p className="observe-team-muted">{copy.sourceInboxConsequence}</p>
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={onCancel}>{copy.cancelGoalEdit}</button>
      <button type="button" className="observe-team-btn primary" disabled={disabled} onClick={onConfirm}>{copy.sourceInboxConfirm}</button>
    </div>
  </section>;
}

export function TeamSourceInbox({ t, snapshot, sourceId, status, disabled, onImport }: {
  t: Messages; snapshot: ObserveTeamSnapshot; sourceId: TeamSourceLink['sourceId']; status: ObservedCodexNativeQueueStatus;
  disabled: boolean; onImport: (entries: TeamSourceImport[], revision: number) => Promise<boolean>;
}) {
  const copy = t.observeTeam;
  const [selection, setSelection] = useState<SourceInboxSelection>();
  const [sending, setSending] = useState(false);
  const [submitted, setSubmitted] = useState<ObserveTeamSnapshot>();
  const pending = useRef(false);
  const inbox = buildTeamSourceInbox(snapshot, sourceId, status);
  const current = currentSourceInboxSelection(inbox, selection);
  if (selection && !current) setSelection(undefined);
  else if (selection?.reviewedKeys && !current?.reviewed) setSelection({ scope: selection.scope, keys: selection.keys });
  const awaitingRead = submitted === snapshot;
  if (submitted && !awaitingRead) setSubmitted(undefined);
  if (!inbox) return null;

  const selected = current?.selected ?? [];
  const locked = disabled || sending || awaitingRead;
  const setChecked = (key: string, checked: boolean) => {
    if (locked || current?.reviewed || pending.current || document.hidden) return;
    setSelection(previous => {
      const keys = previous?.scope === inbox.scope ? previous.keys : [];
      if (checked && (keys.length >= inbox.room || keys.includes(key))) return previous;
      return { scope: inbox.scope, keys: checked ? [...keys, key] : keys.filter(value => value !== key) };
    });
  };
  const confirm = async () => {
    if (locked || !current?.reviewed || !selected.length || pending.current || document.hidden
      || typeof globalThis.crypto?.randomUUID !== 'function') return;
    const ids = new Set(snapshot.queue?.map(entry => entry.id));
    const entries = selected.map(({ source, goal }) => ({ id: globalThis.crypto.randomUUID(), source, goal }));
    if (entries.some(({ id }) => ids.has(id)) || new Set(entries.map(entry => entry.id)).size !== entries.length) return;
    pending.current = true;
    setSending(true);
    setSubmitted(snapshot);
    setSelection(undefined);
    try {
      await onImport(entries, inbox.revision).catch(() => false);
    } finally {
      pending.current = false;
      setSending(false);
    }
  };

  return <details className="observe-team-section team-source-inbox">
    <summary className="team-source-inbox-heading">
      <strong>{copy.sourceInboxHeading(sourceLabel(sourceId))}</strong>
      <span className="observe-team-pill">{copy.sourceInboxAvailable(inbox.candidates.length)}</span>
    </summary>
    <div className="team-source-inbox-body">
      {current?.reviewed && selection ? <TeamSourceInboxReview t={t} inbox={inbox} entries={selected} disabled={locked}
        onCancel={() => setSelection({ scope: inbox.scope, keys: selection.keys })} onConfirm={() => void confirm()} /> : <>
        <ul className="observe-team-queue-list team-source-inbox-list">
          {inbox.candidates.map((candidate, index) => {
            const checked = !!selection && !!current && selection.keys.includes(candidate.key);
            const kind = sourceKind(t, candidate);
            return <li key={candidate.key} data-selected={checked || undefined}>
              <input type="checkbox" aria-label={copy.sourceInboxSelect(index + 1, kind)} checked={checked}
                disabled={locked || (!checked && selected.length >= inbox.room)} onChange={event => setChecked(candidate.key, event.currentTarget.checked)} />
              <SourceInboxText candidate={candidate} kind={kind} />
            </li>;
          })}
        </ul>
        <div className="observe-team-actions team-source-inbox-selection">
          <span className="observe-team-muted" role="status">
            {sending ? copy.sourceInboxWorking : copy.sourceInboxSelection(selected.length, inbox.room)}
          </span>
          <button type="button" className="observe-team-btn" disabled={locked || !selected.length}
            onClick={() => {
              if (!locked && selected.length && !pending.current && !document.hidden) {
                const keys = selected.map(entry => entry.key);
                setSelection({ scope: inbox.scope, keys, reviewedKeys: keys });
              }
            }}>{copy.sourceInboxReview}</button>
        </div>
      </>}
    </div>
  </details>;
}
