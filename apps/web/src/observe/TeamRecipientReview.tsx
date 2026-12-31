import { teamPolicyRetainsGoal, type ObserveTeamSnapshot, type TeamPolicy, type TeamTarget } from '@extalia/platform';
import { useId, useState, type ReactNode } from 'react';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import { TeamGoalSourceLabel, teamTargetLabel } from './ObserveTeamGoalQueue';
import type { teamRecipientReview } from './teamQueueRecipients';

type Review = NonNullable<ReturnType<typeof teamRecipientReview>>;
export type RecipientSelection = { evidence: string; itemIds: string[] };

function focusHeading(element: HTMLElement | null) { element?.focus(); }

export function TeamRecipientReview({ t, snapshot, draft, review, disabled, onApply, children }: {
  t: Messages; snapshot: ObserveTeamSnapshot; draft: TeamPolicy; review: Review; disabled: boolean;
  onApply: (selection: RecipientSelection) => void; children?: ReactNode;
}) {
  const copy = t.observeTeam, id = useId();
  const [selection, setSelection] = useState<RecipientSelection>();
  const [confirming, setConfirming] = useState(false);
  const { evidence, candidates, saving } = review;
  const blocked = candidates.filter(row => !teamPolicyRetainsGoal(draft, row));
  if (selection && selection.evidence !== evidence) {
    setSelection(undefined);
    setConfirming(false);
  }
  const name = (target: TeamTarget) => snapshot.runtimes.some(runtime => runtime.id === target.id)
    ? teamTargetLabel(target, snapshot.runtimes) : target.id + ' · ' + target.model;
  function recipients(policy: TeamPolicy) {
    return <div className="observe-team-recipient-models">
      <span>{copy.supervisor} · <b>{name(policy.supervisor!)}</b></span>
      <span>{policy.workers.length ? copy.workers + ' · ' + policy.workers.map(name).join(', ') : copy.queueNoWorkers}</span>
    </div>;
  }
  if (!selection || selection.evidence !== evidence) return <div className="observe-team-actions">
    {children}
    <button type="button" className="observe-team-btn" disabled={disabled} onClick={() => {
      setConfirming(false);
      setSelection({ evidence, itemIds: [] });
    }}><Icon name="swap" />{copy.recipientReview(candidates.length)}</button>
    <small className="observe-team-muted">{blocked.length ? copy.recipientBlocked(blocked.length) : copy.recipientOptional}</small>
  </div>;
  const selected = new Set(selection.itemIds);
  const remaining = blocked.filter(row => !selected.has(row.id)).length;
  const shown = confirming ? candidates.filter(row => selected.has(row.id)) : candidates;
  return <section className="observe-team-import observe-team-recipient-review" aria-labelledby={id}>
    <strong key={String(confirming)} id={id} tabIndex={-1} ref={focusHeading}>
      {confirming ? copy.recipientConfirm(selected.size) : copy.recipientChoose}
    </strong>
    <div className="observe-team-recipient-destination">
      <strong>{copy.queueRebindNext}</strong>
      {recipients(draft)}
      {saving && <small>{draft.defaultForObserve ? copy.recipientDefaultOn : copy.recipientDefaultOff}</small>}
    </div>
    <p className="observe-team-muted">{copy.recipientScope}</p>
    <ol className="observe-team-queue-list">
      {shown.map(row => {
        const position = snapshot.queue!.indexOf(row) + 1;
        return <li key={row.id}>
          <label className="observe-team-toggle" data-confirming={confirming || undefined}>
            {!confirming && <input type="checkbox" checked={selected.has(row.id)} disabled={disabled}
              onChange={event => setSelection({ evidence, itemIds: event.currentTarget.checked
                ? [...selection.itemIds, row.id] : selection.itemIds.filter(key => key !== row.id) })} />}
            <span>{position}. {row.goal}</span>
          </label>
          {row.source && <TeamGoalSourceLabel t={t} source={row.source} />}
          <small>{copy.queueRebindCurrent}</small>
          {recipients(row)}
        </li>;
      })}
    </ol>
    {remaining > 0 && <small role="status">{copy.recipientRemaining(remaining)}</small>}
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={() => {
        if (confirming) setConfirming(false);
        else setSelection(undefined);
      }}>{confirming ? copy.recipientBack : copy.cancelGoalEdit}</button>
      <button type="button" className="observe-team-btn primary" disabled={disabled || !selected.size}
        onClick={() => {
          if (disabled || !selected.size || document.hidden) return;
          if (!confirming) { setConfirming(true); return; }
          setSelection(undefined);
          setConfirming(false);
          onApply(selection);
        }}>{confirming ? saving ? copy.recipientSave : copy.recipientApply : copy.recipientCheck(selected.size)}</button>
    </div>
  </section>;
}
