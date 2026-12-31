import { sourceLabel } from '@extalia/core';
import { teamPolicyRetainsGoal, type TeamFeedSource, type ObserveTeamSnapshot, type TeamPolicy, type TeamTarget } from '@extalia/platform';
import { useId, useState, type ReactNode } from 'react';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import { AgentAppLogo } from '../ui/OriginMark';
import { sameFeed } from './teamFeedSync';
import { TeamGoalSourceLabel, teamTargetLabel } from './ObserveTeamGoalQueue';
import type { teamRecipientReview } from './teamQueueRecipients';

type Review = NonNullable<ReturnType<typeof teamRecipientReview>>;
export type RecipientSelection = { evidence: string; itemIds: string[]; retainFeeds?: TeamFeedSource[] };

function focusHeading(element: HTMLElement | null) { element?.focus(); }

export function TeamRecipientReview({ t, snapshot, draft, review, disabled, titleFor, onApply, children }: {
  t: Messages; snapshot: ObserveTeamSnapshot; draft: TeamPolicy; review: Review; disabled: boolean;
  titleFor?: (source: TeamFeedSource) => string | undefined;
  onApply: (selection: RecipientSelection) => void; children?: ReactNode;
}) {
  const copy = t.observeTeam, id = useId();
  const [selection, setSelection] = useState<RecipientSelection>();
  const [confirming, setConfirming] = useState(false);
  const { evidence, candidates, saving, feeds } = review;
  const hasFeeds = feeds.length > 0;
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
    }}><Icon name="swap" />{hasFeeds ? copy.recipientReviewFeeds(feeds.length) : copy.recipientReview(candidates.length)}</button>
    {candidates.length > 0 && <small className="observe-team-muted">{blocked.length ? copy.recipientBlocked(blocked.length) : copy.recipientOptional}</small>}
  </div>;
  const selected = new Set(selection.itemIds);
  const retained = selection.retainFeeds ?? [];
  const total = selected.size + retained.length;
  const feedSelected = (source: TeamFeedSource) => retained.some(row => sameFeed(row, source));
  const remaining = blocked.filter(row => !selected.has(row.id)).length;
  const mirrorBlocked = blocked.some(row => !selected.has(row.id) && feeds.some(feed =>
    feed.mirror && feedSelected(feed.source) && sameFeed(feed.source, row.source)));
  const shown = confirming ? candidates.filter(row => selected.has(row.id)) : candidates;
  return <section className="observe-team-import observe-team-recipient-review" aria-labelledby={id}>
    <strong key={String(confirming)} id={id} tabIndex={-1} ref={focusHeading}>
      {hasFeeds ? confirming ? copy.recipientConfirmFeeds : copy.recipientChooseFeeds
        : confirming ? copy.recipientConfirm(selected.size) : copy.recipientChoose}
    </strong>
    <div className="observe-team-recipient-destination">
      <strong>{copy.queueRebindNext}</strong>
      {recipients(draft)}
      {saving && <small>{draft.defaultForObserve ? copy.recipientDefaultOn : copy.recipientDefaultOff}</small>}
    </div>
    {hasFeeds && <>
      <strong>{copy.feedHeading}</strong>
      <p className="observe-team-muted">{copy.recipientFeedScope}</p>
      <ul className="observe-team-queue-list">
        {feeds.map(({ source, mirror, full, goalsOnly, matchWaiting }, index) => {
          const name = sourceLabel(source.sourceId);
          const checked = feedSelected(source);
          return <li key={JSON.stringify(source)}>
            <label className="observe-team-toggle" data-confirming={confirming || undefined}>
              {!confirming && <input type="checkbox" checked={checked} disabled={disabled}
                onChange={event => setSelection({ ...selection, retainFeeds: event.currentTarget.checked
                  ? [...retained, source] : retained.filter(row => !sameFeed(row, source)) })} />}
              <span><AgentAppLogo app={name} /> {name} · {titleFor?.(source) || copy.feedSaved(index + 1)}</span>
            </label>
            <small>{confirming && !checked ? copy.recipientFeedStop
              : goalsOnly ? copy.feedGoalsFollowing : mirror ? copy.feedMirroring : copy.feedStart}</small>
            {matchWaiting && (!confirming || checked) && <small>{copy.feedMatching}</small>}
            {full && (!confirming || checked) && <small>{copy.feedFull}</small>}
          </li>;
        })}
      </ul>
    </>}
    {candidates.length > 0 && <p className="observe-team-muted">{copy.recipientScope}</p>}
    {shown.length > 0 && <ol className="observe-team-queue-list">
      {shown.map(row => {
        const position = snapshot.queue!.indexOf(row) + 1;
        return <li key={row.id}>
          <label className="observe-team-toggle" data-confirming={confirming || undefined}>
            {!confirming && <input type="checkbox" checked={selected.has(row.id)} disabled={disabled}
              onChange={event => setSelection({ ...selection, itemIds: event.currentTarget.checked
                ? [...selection.itemIds, row.id] : selection.itemIds.filter(key => key !== row.id) })} />}
            <span>{position}. {row.goal}</span>
          </label>
          {row.source && <TeamGoalSourceLabel t={t} source={row.source} />}
          <small>{copy.queueRebindCurrent}</small>
          {recipients(row)}
        </li>;
      })}
    </ol>}
    {mirrorBlocked ? <small role="status">{copy.feedMirrorRecipients}</small>
      : remaining > 0 && <small role="status">{copy.recipientRemaining(remaining)}</small>}
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={() => {
        if (confirming) setConfirming(false);
        else setSelection(undefined);
      }}>{confirming ? copy.recipientBack : copy.cancelGoalEdit}</button>
      <button type="button" className="observe-team-btn primary" disabled={disabled || !total}
        onClick={() => {
          if (disabled || !total || document.hidden) return;
          if (!confirming) { setConfirming(true); return; }
          setSelection(undefined);
          setConfirming(false);
          onApply(selection);
        }}>{confirming ? hasFeeds ? copy.recipientSaveFeeds : saving ? copy.recipientSave : copy.recipientApply : copy.recipientCheck(total)}</button>
    </div>
  </section>;
}
