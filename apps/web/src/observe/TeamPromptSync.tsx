import { sourceLabel } from '@extalia/core';
import {
  sameTeamRecipients, teamFeedKey, teamPromptSyncPlan, validTeamHandoffTarget, type ObservedCodexNativeQueueStatus,
  type ObserveTeamSnapshot, type TeamFeedSource, type TeamPromptSyncPlan, type TeamQueuedGoal, type TeamSourceLink,
} from '@extalia/platform';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { Messages } from '../i18n';
import { sameTeamSourceLink } from './observeTeamGoals';

export type SubmitTeamPromptSync = (plan: TeamPromptSyncPlan, evidence: string) => Promise<void>;

interface SubmittedPromptSource {
  status: ObservedCodexNativeQueueStatus;
  revision?: number;
}

export function promptSyncAwaitingSourceRead(submitted: SubmittedPromptSource | undefined, status: ObservedCodexNativeQueueStatus | undefined,
  workspaceId: string) {
  if (!submitted) return false;
  if (!status || status === submitted.status) return true;
  return status.sessionId === submitted.status.sessionId && status.threadId === submitted.status.threadId
    && submitted.revision !== undefined && status.teamProgress?.workspaceId === workspaceId
    && status.teamProgress.revision < submitted.revision;
}

export function usePromptSyncSource(status: ObservedCodexNativeQueueStatus | undefined, workspaceId: string, refresh?: () => void) {
  const [submitted, setSubmitted] = useState<SubmittedPromptSource>();
  const pending = promptSyncAwaitingSourceRead(submitted, status, workspaceId);
  if (submitted && !pending) setSubmitted(undefined);
  const source = useRef({ status, refresh });
  useLayoutEffect(() => { source.current = { status, refresh }; }, [status, refresh]);
  const refreshSource = useCallback((revision?: number, fallback?: ObservedCodexNativeQueueStatus) => {
    const baseline = source.current.status ?? fallback;
    if (baseline) setSubmitted({ status: baseline, revision });
    source.current.refresh?.();
  }, []);
  return [pending, refreshSource] as const;
}

function rowFields(row: TeamQueuedGoal) {
  return [row.id, row.goal, [row.supervisor.id, row.supervisor.model], row.workers.map(worker => [worker.id, worker.model])];
}

export function reviewableTeamPromptSync(snapshot: ObserveTeamSnapshot, sourceId: TeamSourceLink['sourceId'],
  status?: ObservedCodexNativeQueueStatus) {
  const plan = teamPromptSyncPlan(snapshot, sourceId, status);
  if (!snapshot.workspaceId || !plan || !status) return;
  // Poll timestamps and presentation data can change without changing the approval.
  const evidence = JSON.stringify([snapshot.workspaceId, snapshot.routeKey, snapshot.revision, snapshot.supervisor, snapshot.workers,
    snapshot.queue, plan, status.revision, status.goal, status.items.map(row => [row.id, row.text, row.nonTextItems]),
    status.antigravityEnqueue, status.claudeHandoff]);
  return { plan, evidence };
}

function samePausedQueueScope(previous: ObserveTeamSnapshot, next: ObserveTeamSnapshot, workspaceId: string) {
  return previous.workspaceId === workspaceId && next.workspaceId === workspaceId
    && previous.routeKey === next.routeKey && previous.queuePaused === true && next.queuePaused === true
    && previous.defaultForObserve === next.defaultForObserve && sameTeamRecipients(previous, next);
}

/** Acknowledge only the reviewed prefix, with links marked for review and verified moves removed. */
export function verifiedPromptSyncReceipt(previous: ObserveTeamSnapshot, next: ObserveTeamSnapshot, plan: TeamPromptSyncPlan,
  workspaceId: string): ObserveTeamSnapshot['promptSyncReceipt'] {
  const { queue: before } = previous;
  const { queue: after, promptSyncReceipt: receipt, queueHandoff: hold } = next;
  if (!samePausedQueueScope(previous, next, workspaceId) || previous.queueHandoff || !Array.isArray(before) || !Array.isArray(after)
    || !receipt || !['confirmed', 'changed', 'unknown'].includes(receipt.outcome) || !Array.isArray(receipt.linkedIds)
    || !Number.isSafeInteger(next.revision) || next.revision < previous.revision) return;
  const movedIds = receipt.movedIds === undefined ? [] : receipt.movedIds;
  if (!Array.isArray(movedIds) || after.length !== before.length - movedIds.length) return;
  const count = receipt.linkedIds.length + movedIds.length;
  const prefix = plan.entries.slice(0, count);
  const writes = prefix.filter(entry => entry.nativeId === undefined).length;
  if (count > plan.entries.length || (receipt.outcome === 'confirmed') !== (count === plan.entries.length)
    || next.revision < previous.revision + count + writes + Number(!!hold)) return;

  const unconfirmed = plan.entries[count];
  if (hold) {
    const target = plan.append?.target;
    if (receipt.outcome !== 'unknown' || !unconfirmed || !target || unconfirmed.nativeId !== undefined
      || hold.link !== (unconfirmed.move ? undefined : true) || hold.itemId !== unconfirmed.itemId
      || !validTeamHandoffTarget(hold.target) || hold.target.sourceId !== target.sourceId
      || hold.target.sessionId !== target.sessionId || hold.target.threadId !== target.threadId || hold.target.model !== target.model) return;
  } else if (receipt.outcome === 'unknown' && unconfirmed?.move) return;

  const confirmed = new Map<string, TeamPromptSyncPlan['entries'][number]>();
  let linkIndex = 0, moveIndex = 0;
  for (const entry of prefix) {
    const id = entry.move ? movedIds[moveIndex++] : receipt.linkedIds[linkIndex++];
    if (id !== entry.itemId || confirmed.has(id)) return;
    confirmed.set(id, entry);
  }
  const recorded = [...before, ...(previous.heldPrompts ?? []).map(held => held.item)];
  const used = new Set(recorded.flatMap(row => row.source ? [teamFeedKey(row.source)] : []));
  const review = new Set([...(previous.queueReviewIds ?? []), ...receipt.linkedIds]);
  let index = 0;
  for (const original of before) {
    const entry = confirmed.get(original.id);
    if (entry) {
      if (original.source !== undefined || entry.goal !== original.goal) return;
      confirmed.delete(original.id);
      if (entry.move) continue;
    }
    const row = after[index++];
    if (!row || JSON.stringify(rowFields(row)) !== JSON.stringify(rowFields(original))) return;
    if (!entry) {
      if (!sameTeamSourceLink(row.source, original.source)) return;
      continue;
    }
    const nativeId = row.source?.itemId;
    const source = { ...plan.source, itemId: nativeId };
    const key = nativeId && teamFeedKey(source);
    if (!key || used.has(key)
      || (entry.nativeId !== undefined && nativeId !== entry.nativeId)
      || !sameTeamSourceLink(row.source, source)) return;
    used.add(key);
  }
  const expectedReviewIds = after.filter(row => review.has(row.id)).map(row => row.id);
  const actualReviewIds = next.queueReviewIds === undefined ? [] : next.queueReviewIds;
  if (!confirmed.size && index === after.length && Array.isArray(actualReviewIds) && actualReviewIds.length === expectedReviewIds.length
    && expectedReviewIds.every((id, position) => actualReviewIds[position] === id)) return receipt;
}

export function recoveredTeamPromptLink(previous: ObserveTeamSnapshot | null, next: ObserveTeamSnapshot, workspaceId: string) {
  const hold = previous?.queueHandoff, receipt = next.handoffReceipt;
  if (!previous || !hold?.link || next.queueHandoff || receipt?.outcome !== 'confirmed' || receipt.itemId !== hold.itemId
    || receipt.recoveredFrom !== hold.target.sourceId || next.revision !== previous.revision + 1
    || !samePausedQueueScope(previous, next, workspaceId) || !previous.queue || previous.queue.length !== next.queue?.length) return false;
  const { sourceId, sessionId, threadId } = hold.target;
  const original = previous.queue.find(row => row.id === hold.itemId);
  if (!original || original.source) return false;
  return previous.queue.every((item, index) => {
    const row = next.queue![index];
    if (!row || JSON.stringify(rowFields(row)) !== JSON.stringify(rowFields(item))) return false;
    if (item !== original) return sameTeamSourceLink(row.source, item.source);
    const source = { sourceId, sessionId, threadId, itemId: row.source?.itemId };
    return !!source.itemId && !!teamFeedKey(source) && sameTeamSourceLink(row.source, source)
      && !previous.queue!.some(queued => sameTeamSourceLink(queued.source, source));
  });
}

function focusHeading(heading: HTMLElement | null) {
  heading?.focus();
}

function promptAction(copy: Messages['observeTeam'], entry: TeamPromptSyncPlan['entries'][number]) {
  if (entry.move) return copy.queuePromptSyncMove;
  return entry.nativeId === undefined ? copy.queuePromptSyncAppend : copy.queuePromptSyncLink;
}

export function TeamPromptSyncPreview({ t, plan, title, disabled, onBack, onCancel, onConfirm }: {
  t: Messages; plan: TeamPromptSyncPlan; title?: string; disabled: boolean; onBack: () => void; onCancel: () => void; onConfirm: () => void;
}) {
  const copy = t.observeTeam, headingId = useId();
  const { source, append, entries } = plan;
  const moves = entries.filter(entry => entry.move).length;
  const links = entries.length - moves;
  const confirmLabel = moves ? (links ? copy.queuePromptSyncConfirmLinksAndMoves : copy.queuePromptSyncConfirmMoves)
    : append ? copy.queuePromptSyncConfirm : copy.queuePromptSyncConfirmLinks;
  return <section className="team-prompt-sync-preview" aria-labelledby={headingId}>
    <strong id={headingId} ref={focusHeading} tabIndex={-1}>{copy.queuePromptSyncReviewHeading}</strong>
    <div className="observe-team-queued-goal">
      <strong>{copy.queueHandoffDestination(sourceLabel(source.sourceId))}</strong>
      <small>{copy.queueHandoffSession(title || source.threadId)}</small>
      {moves > 0 && title && title !== source.threadId && <small>{source.threadId}</small>}
      {(append?.target.model || moves > 0) && <small>{copy.queueHandoffModel(append?.target.model ?? copy.queueHandoffSessionModel)}</small>}
    </div>
    <ol className="team-prompt-sync-order">
      {entries.map(entry => <li key={entry.itemId}>
        <small>{promptAction(copy, entry)}</small>
        <p>{entry.goal}</p>
      </li>)}
    </ol>
    {moves > 0 && <p><strong>{copy.queuePromptSyncMoveCounts(links, moves)}</strong></p>}
    <p className="observe-team-queue-review-status">{moves ? copy.queuePromptSyncClaudeConsequence : copy.queuePromptSyncConsequence}</p>
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={onBack}>{copy.queuePromptSyncBack}</button>
      <button type="button" className="observe-team-btn" onClick={onCancel}>{copy.queuePromptSyncCancel}</button>
      <button type="button" className="observe-team-btn primary" disabled={disabled} onClick={onConfirm}>{confirmLabel}</button>
    </div>
  </section>;
}

export type TeamPromptSyncReview = NonNullable<ReturnType<typeof reviewableTeamPromptSync>>;

export function TeamPromptSync({ t, snapshot, status, disabled, titleFor, onSync, model, reviewing, onReview }: {
  t: Messages;
  snapshot: ObserveTeamSnapshot;
  status?: ObservedCodexNativeQueueStatus;
  disabled: boolean;
  titleFor?: (source: TeamFeedSource) => string | undefined;
  onSync: SubmitTeamPromptSync;
  model: TeamPromptSyncReview;
  reviewing: boolean;
  onReview: (reviewing: boolean) => void;
}) {
  const copy = t.observeTeam;
  const disclosure = useRef<HTMLDetailsElement>(null);
  const pending = useRef(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const { sourceId } = model.plan.source;
  const selection = teamPromptSyncPlan(snapshot, sourceId, status, selectedIds);
  const locked = disabled || sending;
  const nextAppend = model.plan.entries.find(entry => entry.nativeId === undefined && !selectedIds.includes(entry.itemId));
  const atCapacity = !!nextAppend && !teamPromptSyncPlan(snapshot, sourceId, status, [...selectedIds, nextAppend.itemId]);
  const title = titleFor?.(model.plan.source);
  function clearReview() {
    onReview(false);
    setSelectedIds([]);
  }

  async function confirm() {
    if (locked || !reviewing || !selection || !disclosure.current?.open || pending.current || document.hidden) return;
    pending.current = true;
    setSending(true);
    clearReview();
    try {
      await onSync(selection, model.evidence);
    } finally {
      if (disclosure.current) disclosure.current.open = false;
      pending.current = false;
      setSending(false);
    }
  }

  return <details className="observe-team-import team-prompt-sync" ref={disclosure} onToggle={event => {
    if (!event.currentTarget.open) clearReview();
  }}>
    <summary>{copy.queuePromptSyncHeading}</summary>
    {sending ? <p role="status" className="observe-team-muted">{copy.queuePromptSyncWorking}</p>
      : reviewing && selection ? <TeamPromptSyncPreview t={t} plan={selection} title={title} disabled={locked}
        onBack={() => onReview(false)} onCancel={clearReview} onConfirm={() => { void confirm(); }} />
        : <>
          <fieldset className="team-prompt-sync-choices" disabled={locked}>
            <legend>{copy.queuePromptSyncChoose}</legend>
            {model.plan.entries.map(entry => {
              const checked = selectedIds.includes(entry.itemId);
              return <label key={entry.itemId}>
                <input type="checkbox" checked={checked} disabled={!checked && entry.nativeId === undefined && atCapacity}
                  onChange={event => {
                    if (locked || document.hidden || pending.current) return;
                    const next = event.currentTarget.checked
                      ? [...selectedIds, entry.itemId] : selectedIds.filter(id => id !== entry.itemId);
                    if (!next.length || teamPromptSyncPlan(snapshot, sourceId, status, next)) setSelectedIds(next);
                  }} />
                <span><small>{promptAction(copy, entry)}</small><span>{entry.goal}</span></span>
              </label>;
            })}
          </fieldset>
          <div className="observe-team-actions">
            <button type="button" className="observe-team-btn" disabled={locked || !selection}
              onClick={() => {
                if (!locked && selection && !pending.current && !document.hidden) onReview(true);
              }}>{copy.queuePromptSyncReview}</button>
          </div>
        </>}
  </details>;
}
