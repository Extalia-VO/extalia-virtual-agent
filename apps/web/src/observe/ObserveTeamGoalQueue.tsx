import { editableTeamCodexSource, identifiedTeamGoal, linkedCodexGoalState, teamPolicyRetainsGoal, teamSourceText, validTeamSourceLink, withdrawableTeamSource, type ObservedCodexNativeQueueStatus, type ObserveTeamRequest, type ObserveTeamSnapshot, type TeamFeedSource, type TeamPolicy, type TeamQueuedGoal, type TeamRuntime, type TeamSourceInspection, type TeamSourceLink, type TeamTarget } from '@extalia/platform';
import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { mirroredQueueLinks, teamQueueFollowPlan } from './teamQueueFollow';
import type { Messages } from '../i18n';
import { useUnsavedDraft } from '../restart/unsavedDrafts';
import { CopyButton } from '../ui/CopyButton';
import { Icon } from '../ui/Icon';
import { MAX_TEAM_GOAL_LENGTH, moveQueuedGoal, sameTeamSourceLink, teamSourceState, validTeamGoal } from './observeTeamGoals';
import { buildTeamQueueHandoff, TeamQueueHandoff, TeamQueueHandoffHold, teamQueueHandoffChange, type TeamQueueHandoffReview } from './TeamQueueHandoff';
import { buildTeamQueueGoalLink, TeamQueueGoalLink } from './TeamQueueGoalLink';
import { TeamPromptSync, type SubmitTeamPromptSync, type TeamPromptSyncReview } from './TeamPromptSync';
import { buildTeamQueueOrderReview, pairedQueueReview, PairedQueueReview, TeamQueueOrderReview, teamQueueOrderChange, type TeamQueueOrderDirection, type TeamQueueOrderReviewState } from './TeamQueueOrderReview';

type QueueAction = 'restoreHeldPrompt' | 'dismissHeldPrompt' | 'recoverGoal' | 'removeQueued' | 'withdrawQueuedSource' | 'editQueued' | 'editQueuedCodexSource' | 'refreshQueuedSource' | 'rebindQueued'
  | 'reorderQueued' | 'reorderLinkedCodex' | 'syncQueuedOrder' | 'pauseQueue' | 'resumeQueue' | 'handoffQueued' | 'resolveQueuedHandoff' | 'linkQueuedGoal';
type WithoutQueueScope<T> = T extends ObserveTeamRequest ? Omit<T, 'revision' | 'workspaceId'> : never;
export type TeamGoalQueueChange = WithoutQueueScope<Extract<ObserveTeamRequest, { action: QueueAction }>>;

export function teamTargetLabel(target: TeamTarget, runtimes: readonly TeamRuntime[]): string {
  const agent = runtimes.find(runtime => runtime.id === target.id)?.name;
  return agent ? `${agent} · ${target.model}` : target.model;
}

const SOURCE_NAMES: Record<TeamSourceLink['sourceId'], string> = {
  codex: 'Codex', 'claude-code': 'Claude Code', antigravity: 'Antigravity',
};

export function TeamGoalSourceLabel({ t, source }: { t: Messages; source: TeamSourceLink }) {
  return <span className="observe-team-pill observe-team-source-label">
    {t.observeTeam.linkedSource(SOURCE_NAMES[source.sourceId])}
  </span>;
}

interface TeamGoalSourceOptions {
  copySourceGoal?: boolean | 'text';
  onSendGoalToSource?: (text: string) => void;
}

export function TeamGoalSourceActions({ t, text, disabled, copySourceGoal, onSendGoalToSource }: TeamGoalSourceOptions & {
  t: Messages; text: string; disabled?: boolean;
}) {
  if (!text.trim() || (!copySourceGoal && !onSendGoalToSource)) return null;
  return <fieldset className="observe-team-actions observe-team-source-actions" disabled={disabled}>
    {copySourceGoal === 'text' ? <CopyButton text={text.trim()} label={t.observeTeam.copyGoalText} /> : copySourceGoal && <>
      <span className="muted small">{t.observeTeam.copyGoal}</span>
      <CopyButton text={`/goal ${text.trim()}`} label="/goal" />
    </>}
    {onSendGoalToSource && <button type="button" className="observe-team-btn" onClick={() => {
      if (!disabled) onSendGoalToSource(text);
    }}>{t.observeTeam.reviewInSource}</button>}
  </fieldset>;
}

type QueuedSource = { state: 'updated'; text: string }
  | { state: 'matches' | Exclude<ReturnType<typeof teamSourceState>, 'ready'> };

export function queuedTeamSource(item: TeamQueuedGoal, snapshot?: ObservedCodexNativeQueueStatus): QueuedSource | undefined {
  if (!item.source) return;
  if (snapshot?.sessionId !== item.source.sessionId) return { state: 'unavailable' };
  const state = teamSourceState(item.source, snapshot, item.goal);
  if (state !== 'ready') return { state };
  const text = teamSourceText(item.source, snapshot);
  return text && text !== item.goal ? { state: 'updated', text } : { state: 'matches' };
}

export function inspectedTeamSource(item: TeamQueuedGoal, snapshot: ObservedCodexNativeQueueStatus | undefined,
  inspection: TeamSourceInspection | undefined, canOpen: boolean): QueuedSource | undefined {
  if (!canOpen || !validTeamSourceLink(item.source) || snapshot?.sessionId === item.source.sessionId || inspection?.itemId !== item.id) {
    return queuedTeamSource(item, snapshot);
  }
  if (inspection.state === 'updated') {
    const text = inspection.text;
    return typeof text === 'string' && validTeamGoal(text) && text === text.trim() && text !== item.goal && !/\[Attached file:/iu.test(text)
      ? { state: 'updated', text } : { state: 'unavailable' };
  }
  const { state } = inspection;
  switch (state) {
    case 'missing':
      return { state: item.source.itemId ? 'changed' : 'unavailable' };
    case 'matches':
    case 'changed':
    case 'paused':
      return { state };
    case 'usageLimited':
    case 'budgetLimited':
    case 'blocked':
    case 'complete':
    case 'cancelled':
      return { state: item.source.itemId === undefined ? state : 'unavailable' };
    default:
      return { state: 'unavailable' };
  }
}

interface QueuedSourceReview { item: TeamQueuedGoal; revision: number; text: string; inspected?: boolean }

function sameApprovedQueuedGoal(current: TeamQueuedGoal, approved: TeamQueuedGoal): boolean {
  return current.id === approved.id && current.goal === approved.goal && sameTeamSourceLink(current.source, approved.source)
    && current.workers.length === approved.workers.length && teamPolicyRetainsGoal(current, approved);
}

export function matchesQueuedSourceReview(review: QueuedSourceReview, item: TeamQueuedGoal, revision: number, snapshot?: ObservedCodexNativeQueueStatus,
  inspection?: TeamSourceInspection, canOpen = false): boolean {
  if (review.revision !== revision || !sameApprovedQueuedGoal(item, review.item) || !item.source
    || Boolean(review.inspected) !== (canOpen && snapshot?.sessionId !== item.source.sessionId)) return false;
  const source = inspectedTeamSource(item, snapshot, inspection, canOpen);
  return source?.state === 'updated' && source.text === review.text;
}

type CodexSourceOwner = NonNullable<ReturnType<typeof editableTeamCodexSource>>;
interface QueuedCodexEdit extends QueuedSourceReview {
  owner: CodexSourceOwner;
  phase: 'editing' | 'sending' | 'stale';
}

export function matchesQueuedCodexEdit(edit: QueuedCodexEdit, item: TeamQueuedGoal, revision: number, snapshot?: ObservedCodexNativeQueueStatus): boolean {
  if (edit.revision !== revision || !sameApprovedQueuedGoal(item, edit.item)) return false;
  const owner = editableTeamCodexSource(item, snapshot);
  return owner?.revision === edit.owner.revision && owner.kind === edit.owner.kind && owner.maxLength === edit.owner.maxLength;
}

type WithdrawalOwner = NonNullable<ReturnType<typeof withdrawableTeamSource>>;
interface QueuedSourceWithdrawal { item: TeamQueuedGoal; revision: number; owner: WithdrawalOwner }

export function matchesQueuedSourceWithdrawal(review: QueuedSourceWithdrawal, item: TeamQueuedGoal, revision: number,
  snapshot?: ObservedCodexNativeQueueStatus): boolean {
  if (review.revision !== revision || !sameApprovedQueuedGoal(item, review.item)) return false;
  const owner = withdrawableTeamSource(item, snapshot);
  return owner?.revision === review.owner.revision && owner.sourceId === review.owner.sourceId;
}

export function canShowCodexEditDraft(source?: TeamSourceLink, snapshot?: ObservedCodexNativeQueueStatus): boolean {
  if (source?.sourceId !== 'codex' || snapshot?.state !== 'ready' || snapshot.sessionId !== source.sessionId
    || snapshot.threadId !== source.threadId) return false;
  if (source.itemId !== undefined) return teamSourceText(source, snapshot) !== undefined;
  const goal = snapshot.goal;
  // Reviewable text may belong to a paused Codex goal; apply the same text eligibility checks.
  const readable = goal?.status === 'paused' ? { ...snapshot, goal: { ...goal, status: 'active' as const } } : snapshot;
  return teamSourceText(source, readable) !== undefined;
}

function focusReviewHeading(heading: HTMLElement | null) {
  heading?.focus();
}

export function ObserveTeamGoalQueue({ t, items, paused, policy, runtimes, revision, disabled, onChange, copySourceGoal, onSendGoalToSource,
  sourceSnapshot, sourceReadPendingSession, queueSourceReview, openSource, codexSourceEdit, inspections, queueSourceWithdrawal, queueOrderSync, codexOrderSync, queueLinkedReorder,
  handoffSourceId, queueHandoff, onCheckHandoff, followSourceId, workspaceId, routeKey, sourceFeeds, queueReviewIds, goalLink, promptSync }: TeamGoalSourceOptions & {
  t: Messages; items: readonly TeamQueuedGoal[]; paused: boolean; policy: TeamPolicy; runtimes: readonly TeamRuntime[];
  queueReviewIds?: readonly string[];
  revision: number; disabled: boolean; onChange: (input: TeamGoalQueueChange, reviewedRevision?: number) => Promise<boolean>;
  sourceSnapshot?: ObservedCodexNativeQueueStatus; sourceReadPendingSession?: string; queueSourceReview?: boolean; openSource?: (source: TeamSourceLink) => (() => void) | undefined;
  codexSourceEdit?: boolean; inspections?: ReadonlyMap<string, TeamSourceInspection>; queueSourceWithdrawal?: boolean;
  queueOrderSync?: boolean; codexOrderSync?: boolean; queueLinkedReorder?: boolean;
  followSourceId?: TeamSourceLink['sourceId']; workspaceId?: string; routeKey?: string;
  sourceFeeds?: ObserveTeamSnapshot['sourceFeeds'];
  handoffSourceId?: TeamSourceLink['sourceId']; queueHandoff?: ObserveTeamSnapshot['queueHandoff']; onCheckHandoff?: () => void;
  goalLink?: { snapshot: ObserveTeamSnapshot; sourceId: TeamSourceLink['sourceId']; titleFor?: (source: TeamFeedSource) => string | undefined };
  promptSync?: { snapshot: ObserveTeamSnapshot; model: TeamPromptSyncReview; titleFor?: (source: TeamFeedSource) => string | undefined;
    onSync: SubmitTeamPromptSync; checking?: boolean; reviewing: boolean; onReview: (reviewing: boolean) => void };
}) {
  const copy = t.observeTeam, id = useId();
  const reviewIds = new Set(queueReviewIds ?? []);
  const reviewCount = items.reduce((count, item) => count + Number(reviewIds.has(item.id)), 0);
  const first = items[0];
  const pausedForCodexGoal = paused && first && identifiedTeamGoal(first.source)
    && linkedCodexGoalState(first.source, first.goal, sourceSnapshot) === 'paused';
  const [edit, setEdit] = useState<{ item: TeamQueuedGoal; text: string }>();
  const [remove, setRemove] = useState<TeamQueuedGoal>();
  const [review, setReview] = useState<{ itemId: string; revision: number }>();
  const [sourceReview, setSourceReview] = useState<QueuedSourceReview>();
  const [codexEdit, setCodexEdit] = useState<QueuedCodexEdit>();
  const [withdrawal, setWithdrawal] = useState<QueuedSourceWithdrawal>();
  const [withdrawing, setWithdrawing] = useState(false);
  const [submittedWithdrawalSnapshot, setSubmittedWithdrawalSnapshot] = useState<ObservedCodexNativeQueueStatus>();
  const [orderReview, setOrderReview] = useState<TeamQueueOrderReviewState>();
  const [syncingOrder, setSyncingOrder] = useState(false);
  const [following, setFollowing] = useState<string>();
  const [pair, setPair] = useState<{ revision: number; sourceRevision: string; itemId: string; toItemId: string }>();
  const [readback, setReadback] = useState<{ before: string; expected: string[] }>();
  const [followStopped, setFollowStopped] = useState(false);
  const [submittedOrderSnapshot, setSubmittedOrderSnapshot] = useState<ObservedCodexNativeQueueStatus>();
  const [handoff, setHandoff] = useState<TeamQueueHandoffReview>();
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [goalLinkEvidence, setGoalLinkEvidence] = useState<string>();
  const [goalLinkBusy, setGoalLinkBusy] = useState(false);
  const [submittedGoalLinkSnapshot, setSubmittedGoalLinkSnapshot] = useState<ObservedCodexNativeQueueStatus>();
  const [submittedHandoffSnapshot, setSubmittedHandoffSnapshot] = useState<ObservedCodexNativeQueueStatus>();
  const [keepHandoff, setKeepHandoff] = useState<string>();
  const [dropTarget, setDropTarget] = useState<string>();
  const [moved, setMoved] = useState('');
  const drag = useRef<{ id: string; revision: number; pairedRevision?: string } | undefined>(undefined);
  const withdrawalPending = useRef(false);
  const orderPending = useRef(false);
  const handoffPending = useRef(false);
  const goalLinkPending = useRef(false);
  const confirming = remove && items.find(item => item.id === remove.id && item.goal === remove.goal);
  const canRebind = (item: TeamQueuedGoal) => paused && !queueHandoff && !!policy.supervisor && !teamPolicyRetainsGoal(policy, item);
  const reviewedItem = review && review.revision === revision ? items.find(item => item.id === review.itemId && canRebind(item)) : undefined;
  if (queueHandoff && review) setReview(undefined);
  const rows = items.map(item => ({
    item,
    inspection: inspections?.get(item.id),
    navigateToSource: validTeamSourceLink(item.source) && sourceReadPendingSession !== item.source.sessionId && sourceSnapshot?.sessionId !== item.source.sessionId
      ? openSource?.(item.source) : undefined,
    handoffOption: paused && !queueHandoff ? buildTeamQueueHandoff(item, policy, revision, handoffSourceId, sourceSnapshot) : undefined,
    linkOption: goalLink && paused && !queueHandoff ? buildTeamQueueGoalLink(goalLink.snapshot, item, goalLink.sourceId, sourceSnapshot) : undefined,
  }));
  const reviewedSource = paused && !queueHandoff && queueSourceReview && sourceReview
    ? rows.find(({ item, inspection, navigateToSource }) => matchesQueuedSourceReview(sourceReview, item, revision,
      sourceSnapshot, inspection, !!navigateToSource))?.item : undefined;
  // Invalidate before rendering so a temporarily missing snapshot cannot reopen a stale review.
  if (sourceReview && !reviewedSource) setSourceReview(undefined);
  const reviewedWithdrawal = paused && !queueHandoff && queueSourceWithdrawal && withdrawal
    ? items.find(item => matchesQueuedSourceWithdrawal(withdrawal, item, revision, sourceSnapshot)) : undefined;
  if (withdrawal && !reviewedWithdrawal) setWithdrawal(undefined);
  const awaitingWithdrawalRead = !!submittedWithdrawalSnapshot && submittedWithdrawalSnapshot === sourceSnapshot;
  if (submittedWithdrawalSnapshot && sourceSnapshot && !awaitingWithdrawalRead) setSubmittedWithdrawalSnapshot(undefined);
  const currentOrder = paused && !queueHandoff && queueOrderSync ? buildTeamQueueOrderReview(items, revision, sourceSnapshot, codexOrderSync) : undefined;
  const reviewedOrder = orderReview?.evidence === currentOrder?.evidence ? orderReview : undefined;
  if (orderReview && !reviewedOrder) setOrderReview(undefined);
  const awaitingOrderRead = !!submittedOrderSnapshot && submittedOrderSnapshot === sourceSnapshot;
  if (submittedOrderSnapshot && sourceSnapshot && !awaitingOrderRead) setSubmittedOrderSnapshot(undefined);
  const reviewedHandoff = handoff && rows.some(row => row.handoffOption?.evidence === handoff.evidence) ? handoff : undefined;
  if (handoff && !reviewedHandoff) setHandoff(undefined);
  const awaitingHandoffRead = !!submittedHandoffSnapshot && submittedHandoffSnapshot === sourceSnapshot;
  if (submittedHandoffSnapshot && sourceSnapshot && !awaitingHandoffRead) setSubmittedHandoffSnapshot(undefined);
  const reviewedGoalLink = goalLinkEvidence
    ? rows.find(row => row.linkOption?.evidence === goalLinkEvidence)?.linkOption : undefined;
  if (goalLinkEvidence && !reviewedGoalLink) setGoalLinkEvidence(undefined);
  const awaitingGoalLinkRead = !!submittedGoalLinkSnapshot && submittedGoalLinkSnapshot === sourceSnapshot;
  if (submittedGoalLinkSnapshot && sourceSnapshot && !awaitingGoalLinkRead) setSubmittedGoalLinkSnapshot(undefined);
  const handoffItem = queueHandoff && items.find(item => item.id === queueHandoff.itemId);
  const holdKey = queueHandoff && handoffItem && JSON.stringify([revision, queueHandoff, handoffItem.goal]);
  const reviewingKeep = !!holdKey && keepHandoff === holdKey;
  if (keepHandoff && !reviewingKeep) setKeepHandoff(undefined);
  const codexEditCurrent = !!(codexEdit && paused && !queueHandoff && codexSourceEdit
    && items.some(item => matchesQueuedCodexEdit(codexEdit, item, revision, sourceSnapshot)));
  if (codexEdit?.phase === 'editing' && !codexEditCurrent) setCodexEdit({ ...codexEdit, phase: 'stale' });
  const codexDraftVisible = codexEdit && canShowCodexEditDraft(codexEdit.item.source, sourceSnapshot);
  const codexDraftHasAttachment = !!codexEdit && /\[Attached file:/iu.test(codexEdit.text);
  const canSaveCodexEdit = codexEdit?.phase === 'editing' && codexEditCurrent && !disabled && validTeamGoal(codexEdit.text)
    && !codexDraftHasAttachment && codexEdit.text.length <= codexEdit.owner.maxLength && codexEdit.text.trim() !== codexEdit.item.goal;
  const follow = useMemo(() => paused && queueOrderSync && !queueHandoff && followSourceId
    ? teamQueueFollowPlan(items, policy, followSourceId, sourceSnapshot, workspaceId, routeKey) : undefined,
  [paused, queueOrderSync, queueHandoff, followSourceId, items, policy, sourceSnapshot, workspaceId, routeKey]);
  const mirrors = mirroredQueueLinks(items, sourceFeeds);
  const mirrorBlocked = paused && items.some(item => item.source && mirrors.has(item.source) && !teamPolicyRetainsGoal(policy, item));
  const mirrored = follow && followSourceId && sourceSnapshot?.threadId && mirrors.has({
    sourceId: followSourceId, sessionId: sourceSnapshot.sessionId, threadId: sourceSnapshot.threadId,
  }) ? follow : undefined;
  const live = !mirrored && following && follow?.scope === following ? follow : undefined;
  if (following && !live) {
    setFollowing(undefined);
    setFollowStopped(paused && !mirrored);
  }
  if (!paused && followStopped) setFollowStopped(false);
  const paired = queueLinkedReorder && codexOrderSync ? (live ?? mirrored)?.paired : undefined;
  const preview = pair && paired && pair.revision === revision && pair.sourceRevision === paired.sourceRevision
    ? pairedQueueReview(items, sourceSnapshot, pair.itemId, pair.toItemId) : undefined;
  if (pair && !preview) setPair(undefined);
  // A stale native read after a confirmed write must never be projected back onto Team.
  if (readback && ((!live && !mirrored) || sourceSnapshot?.revision !== readback.before)) {
    setReadback(undefined);
    if (live && (!paired || readback.expected.length !== sourceSnapshot?.items.length
      || !readback.expected.every((key, index) => key === sourceSnapshot.items[index]?.id))) {
      setFollowing(undefined);
      setFollowStopped(true);
    }
  }
  useEffect(() => {
    if (!readback) return;
    const timer = setTimeout(() => {
      setReadback(undefined);
      setFollowing(undefined);
      setFollowStopped(true);
    }, 10_000);
    return () => clearTimeout(timer);
  }, [readback]);
  const otherBusy = disabled || !!preview || !!readback || !!edit || !!confirming || !!reviewedItem || !!reviewedSource
    || !!reviewedWithdrawal || withdrawing || !!reviewedOrder || syncingOrder || !!reviewedHandoff || handoffBusy || reviewingKeep
    || !!reviewedGoalLink || goalLinkBusy || !!codexEdit && codexEdit.phase !== 'stale';
  const busy = otherBusy || !!promptSync?.reviewing;
  const controlsLocked = busy || !!live;
  const queueChangesLocked = controlsLocked || !!queueHandoff;
  const pauseControlLocked = busy || !!queueHandoff || !!live?.change || followStopped || mirrorBlocked || !!pausedForCodexGoal;
  // Only previously linked slots can move. Do not replay an unconfirmed change, or
  // silently carry a subscription into a new session or edited batch.
  const needsSync = !!live?.change && !busy;
  const syncOrder = useEffectEvent(() => {
    if (!live?.change || busy || document.hidden || orderPending.current) return;
    orderPending.current = true;
    setSyncingOrder(true);
    void onChange(live.change, revision).catch(() => false).then(confirmed => {
      if (!confirmed) {
        setFollowing(undefined);
        setFollowStopped(true);
      }
    }).finally(() => {
      orderPending.current = false;
      setSyncingOrder(false);
    });
  });
  useEffect(() => {
    if (!needsSync) return;
    const sync = () => syncOrder();
    const timer = setTimeout(sync, 120);
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [needsSync, revision]);
  const stale = !!edit && (!!queueHandoff || !items.some(item => item.id === edit.item.id && item.goal === edit.item.goal && !item.source));
  const canSave = !!edit && !disabled && !stale && validTeamGoal(edit.text) && edit.text.trim() !== edit.item.goal;
  const movable = live ? paired?.linkedIds ?? [] : items.map(item => item.id);
  const allowMove = !busy && !queueHandoff && !followStopped && movable.length > 1;
  useUnsavedDraft(id, !!edit && edit.text !== edit.item.goal || !!codexEdit && codexEdit.text !== codexEdit.item.goal);

  async function move(source: string, target: string) {
    if (!allowMove || !movable.includes(source) || !movable.includes(target) || source === target) return false;
    if (live || (paired?.linkedIds.includes(source) && paired.linkedIds.includes(target))) {
      if (paired && !document.hidden) setPair({ revision, sourceRevision: paired.sourceRevision, itemId: source, toItemId: target });
      return false;
    }
    const itemIds = moveQueuedGoal(items.map(item => item.id), source, target);
    if (itemIds && !mirrors.permits(itemIds)) {
      setMoved(copy.feedMirrorQueue);
      return false;
    }
    if (itemIds && await onChange({ action: 'reorderQueued', itemIds })) {
      setMoved(copy.queueMoved(itemIds.indexOf(source) + 1, itemIds.length));
      return true;
    }
    return false;
  }
  function endDrag() { drag.current = undefined; setDropTarget(undefined); }
  function drop(target?: string) {
    const source = drag.current;
    endDrag();
    if (source?.revision === revision && source.pairedRevision === paired?.sourceRevision && target) void move(source.id, target);
  }
  function touchTarget(handle: HTMLElement, x: number, y: number) {
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-team-queue-id]');
    const target = row?.parentElement === handle.closest('ol') ? row?.dataset.teamQueueId : undefined;
    return target && movable.includes(target) ? target : undefined;
  }
  function moveByKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const source = items[index]?.id;
    if (!source || !allowMove || !movable.includes(source) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const position = movable.indexOf(source);
    const to = event.key === 'ArrowUp' ? position - 1 : event.key === 'ArrowDown' ? position + 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? movable.length - 1 : undefined;
    if (to === undefined) return;
    event.preventDefault();
    const target = movable[to], handle = event.currentTarget;
    if (!target) return;
    void move(source, target).then(changed => {
      if (changed) requestAnimationFrame(() => {
        if (handle.isConnected && (document.activeElement === handle || document.activeElement === document.body)) {
          handle.focus({ preventScroll: true });
          handle.scrollIntoView({ block: 'nearest' });
        }
      });
    });
  }

  const recipientLabel = (target: TeamTarget) => runtimes.some(runtime => runtime.id === target.id)
    ? teamTargetLabel(target, runtimes)
    : `${target.id} · ${target.model}`;
  function recipients(label: string, supervisor: TeamTarget, workers: readonly TeamTarget[]) {
    return <div className="observe-team-queued-goal">
      <strong>{label}</strong>
      <small>{copy.supervisor} · {recipientLabel(supervisor)}</small>
      <small>{workers.length ? `${copy.workers} · ${workers.map(recipientLabel).join(', ')}` : copy.queueNoWorkers}</small>
    </div>;
  }

  async function confirmWithdrawal() {
    if (disabled || !withdrawal || !reviewedWithdrawal || awaitingWithdrawalRead || withdrawalPending.current) return;
    if (document.hidden) { setWithdrawal(undefined); return; }
    withdrawalPending.current = true;
    setSubmittedWithdrawalSnapshot(sourceSnapshot);
    setWithdrawing(true);
    setWithdrawal(undefined);
    try {
      await onChange({ action: 'withdrawQueuedSource', itemId: withdrawal.item.id, sourceRevision: withdrawal.owner.revision },
        withdrawal.revision).catch(() => false);
    } finally {
      withdrawalPending.current = false;
      setWithdrawing(false);
    }
  }

  async function confirmPair() {
    if (!preview || disabled || orderPending.current || document.hidden) return;
    orderPending.current = true;
    setSyncingOrder(true);
    setPair(undefined);
    try {
      if (await onChange(preview.change, revision).catch(() => false)) {
        setReadback({ before: preview.change.sourceRevision, expected: preview.expected });
      } else {
        setFollowing(undefined);
        setFollowStopped(true);
      }
    } finally {
      orderPending.current = false;
      setSyncingOrder(false);
    }
  }

  async function confirmOrder(direction: TeamQueueOrderDirection) {
    if (disabled || !reviewedOrder || awaitingOrderRead || orderPending.current) return;
    if (document.hidden) { setOrderReview(undefined); return; }
    const change = teamQueueOrderChange(reviewedOrder, direction);
    if (!change) return;
    orderPending.current = true;
    setSubmittedOrderSnapshot(sourceSnapshot);
    setSyncingOrder(true);
    setOrderReview(undefined);
    try {
      await onChange(change, reviewedOrder.revision).catch(() => false);
    } finally {
      orderPending.current = false;
      setSyncingOrder(false);
    }
  }

  async function confirmHandoff() {
    if (disabled || !reviewedHandoff || awaitingHandoffRead || handoffPending.current) return;
    if (document.hidden) { setHandoff(undefined); return; }
    handoffPending.current = true;
    setHandoffBusy(true);
    setSubmittedHandoffSnapshot(sourceSnapshot);
    setHandoff(undefined);
    try {
      await onChange(teamQueueHandoffChange(reviewedHandoff), reviewedHandoff.revision).catch(() => false);
    } finally {
      handoffPending.current = false;
      setHandoffBusy(false);
    }
  }

  async function confirmGoalLink() {
    if (disabled || !reviewedGoalLink || awaitingGoalLinkRead || goalLinkPending.current) return;
    setGoalLinkEvidence(undefined);
    if (document.hidden) return;
    goalLinkPending.current = true;
    setGoalLinkBusy(true);
    setSubmittedGoalLinkSnapshot(sourceSnapshot);
    try {
      await onChange(reviewedGoalLink.change, reviewedGoalLink.revision).catch(() => false);
    } finally {
      goalLinkPending.current = false;
      setGoalLinkBusy(false);
    }
  }

  async function confirmKeepHandoff() {
    if (disabled || !queueHandoff || !reviewingKeep || handoffPending.current || document.hidden) return;
    handoffPending.current = true;
    setHandoffBusy(true);
    setKeepHandoff(undefined);
    try {
      await onChange({ action: 'resolveQueuedHandoff', itemId: queueHandoff.itemId }, revision).catch(() => false);
    } finally {
      handoffPending.current = false;
      setHandoffBusy(false);
    }
  }

  return <section className="observe-team-section observe-team-queue" aria-labelledby={`${id}-heading`}>
    <div className="observe-team-section-head">
      <h4 id={`${id}-heading`}>{copy.goalQueue}{items.length ? ` (${items.length})` : ''}</h4>
      {paused && <span className={`observe-team-status paused${reviewCount ? ' review' : ''}`} role="status">
        {copy.queuePaused}
      </span>}
      <button type="button" className="observe-team-btn observe-team-queue-control"
        disabled={pauseControlLocked}
        aria-describedby={pausedForCodexGoal ? `${id}-codex-resume` : undefined}
        onClick={() => {
          if (pauseControlLocked || document.hidden) return;
          if (live) {
            if (orderPending.current) return;
            void onChange({ action: 'resumeQueue', followOrderItemId: live.itemId }, revision).then(ok => {
              if (!ok) { setFollowing(undefined); setFollowStopped(true); }
            });
          } else void onChange({ action: paused ? 'resumeQueue' : 'pauseQueue' });
        }}>
        <Icon name={paused ? 'play' : 'pause'} />{paused ? copy.resumeQueue : copy.pauseQueue}
      </button>
    </div>
    {promptSync && <TeamPromptSync key={promptSync.model.evidence} t={t} snapshot={promptSync.snapshot} model={promptSync.model}
      status={sourceSnapshot} titleFor={promptSync.titleFor} reviewing={promptSync.reviewing} onReview={promptSync.onReview}
      onSync={promptSync.onSync} disabled={otherBusy || !!live || !!queueHandoff || !!promptSync.checking} />}
    {pausedForCodexGoal && <p id={`${id}-codex-resume`} className="observe-team-muted" role="status">{copy.queueGoalLinkResumeCodexFirst}</p>}
    {reviewCount > 0 && <p className="observe-team-queue-review-status" role="status">
      {paused ? copy.queueReviewPausedHint(reviewCount) : copy.queueReviewPendingHint(reviewCount)}
    </p>}
    {mirrorBlocked ? <p className="observe-team-alert warn" role="status">{copy.feedMirrorRecipients}</p>
      : mirrors.active && paused && !reviewCount && <p className="observe-team-muted">{copy.feedMirrorQueue}{mirrored?.paired && <> {copy.queuePairHint}</>}</p>}
    <span role="status" className="visually-hidden">{moved}</span>
    {withdrawing && <p role="status" className="observe-team-muted">{copy.queueWithdrawalWorking}</p>}
    {(syncingOrder || readback) && <p role="status" className="observe-team-muted">{copy.queueOrderWorking}</p>}
    {handoffBusy && <p role="status" className="observe-team-muted">{copy.queueHandoffWorking}</p>}
    {queueHandoff && <TeamQueueHandoffHold t={t} onCheck={onCheckHandoff} target={queueHandoff.target} goal={handoffItem?.goal} reviewing={reviewingKeep}
      disabled={disabled || handoffBusy || !holdKey || (!reviewingKeep && controlsLocked)}
      onReview={() => { if (holdKey && !controlsLocked && !document.hidden) { endDrag(); setKeepHandoff(holdKey); } }}
      onCancel={() => setKeepHandoff(undefined)} onConfirm={() => void confirmKeepHandoff()} />}
    {followStopped && <div className="observe-team-actions">
      <span role="status" className="observe-team-muted">{copy.queueFollowStopped}</span>
      <button type="button" className="observe-team-btn" onClick={() => setFollowStopped(false)}>{copy.queueFollowDismiss}</button>
    </div>}
    {!mirrored && follow && followSourceId && !followStopped && (!follow.change || live) && <div className="observe-team-follow">
      <label>
        <input type="checkbox" checked={!!live} disabled={busy || awaitingOrderRead}
          onChange={event => {
            if (busy || awaitingOrderRead || document.hidden || orderPending.current) return;
            endDrag();
            setFollowing(event.currentTarget.checked ? follow.scope : undefined);
          }} aria-describedby={id + '-follow-hint'} />
        {copy.queueFollowLabel(SOURCE_NAMES[followSourceId], follow.count)}
      </label>
      <small className="observe-team-muted" id={id + '-follow-hint'}>{paired ? copy.queuePairHint : copy.queueFollowHint}</small>
    </div>}
    {!live && currentOrder && !reviewedOrder && !syncingOrder && <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" disabled={controlsLocked || awaitingOrderRead} onClick={() => {
        if (controlsLocked || awaitingOrderRead || orderPending.current || document.hidden) return;
        endDrag();
        setOrderReview(currentOrder);
      }}><Icon name="swap" />{copy.queueOrderReview}</button>
    </div>}
    {preview && <PairedQueueReview t={t} review={preview} disabled={disabled}
      onCancel={() => setPair(undefined)} onConfirm={() => void confirmPair()} />}
    {reviewedOrder && <TeamQueueOrderReview t={t} review={reviewedOrder} provider={SOURCE_NAMES[reviewedOrder.source.sourceId]}
      disabled={disabled} onCancel={() => setOrderReview(undefined)} onConfirm={direction => void confirmOrder(direction)}
      onFollow={!mirrored && follow && !followStopped ? () => {
        if (disabled || document.hidden || awaitingOrderRead || orderPending.current) return;
        setOrderReview(undefined);
        setFollowing(follow.scope);
      } : undefined} />}
    {!items.length && !edit && !codexEdit && <p className="observe-team-muted">{copy.queueEmpty}</p>}
    {edit && <form className="observe-team-field" onSubmit={async event => {
      event.preventDefault();
      if (canSave && await onChange({ action: 'editQueued', itemId: edit.item.id, goal: edit.text.trim() })) setEdit(undefined);
    }}>
      <label htmlFor={`${id}-goal`}>{copy.queueEdit}</label>
      <textarea id={`${id}-goal`} value={edit.text} maxLength={MAX_TEAM_GOAL_LENGTH} disabled={disabled} readOnly={stale}
        onChange={event => setEdit({ ...edit, text: event.currentTarget.value })} />
      {stale && <p role="alert" className="observe-team-field-error">{copy.queueStale}</p>}
      <div className="observe-team-actions">
        <button type="button" className="observe-team-btn" onClick={() => setEdit(undefined)}>{copy.cancelGoalEdit}</button>
        <button type="submit" className="observe-team-btn primary" disabled={!canSave}>{copy.saveGoal}</button>
      </div>
    </form>}
    {codexEdit && <form className="observe-team-import observe-team-queue-codex-edit" aria-labelledby={`${id}-codex-edit`}
      onSubmit={async event => {
        event.preventDefault();
        if (!canSaveCodexEdit) return;
        const sending = { ...codexEdit, phase: 'sending' as const };
        setCodexEdit(sending);
        const saved = await onChange({ action: 'editQueuedCodexSource', itemId: codexEdit.item.id,
          sourceRevision: codexEdit.owner.revision, goal: codexEdit.text.trim() }, codexEdit.revision).catch(() => false);
        setCodexEdit(current => current === sending ? saved ? undefined : { ...sending, phase: 'stale' } : current);
      }}>
      <strong id={`${id}-codex-edit`} ref={focusReviewHeading} tabIndex={-1}>{copy.codexSourceEdit}</strong>
      {codexDraftVisible && <div className="observe-team-source-comparison">
        {codexEdit.phase !== 'stale' && <div><strong>{copy.queueApprovedText}</strong><p>{codexEdit.item.goal}</p></div>}
        <div className="observe-team-field">
          <label htmlFor={`${id}-codex-goal`}>{copy.codexSourceDraft}</label>
          <textarea id={`${id}-codex-goal`} value={codexEdit.text} rows={4} maxLength={codexEdit.owner.maxLength}
            disabled={codexEdit.phase === 'sending'} readOnly={disabled || codexEdit.phase === 'stale'}
            aria-invalid={codexEdit.phase === 'editing' && codexDraftHasAttachment}
            aria-describedby={codexEdit.phase === 'editing' && codexDraftHasAttachment ? `${id}-codex-attachment` : undefined}
            onChange={event => setCodexEdit({ ...codexEdit, text: event.currentTarget.value })} />
          {codexEdit.phase === 'editing' && codexDraftHasAttachment && <p id={`${id}-codex-attachment`} className="observe-team-field-error">
            {copy.codexSourceTextOnly}
          </p>}
        </div>
      </div>}
      {codexDraftVisible && codexEdit.phase !== 'stale' && <>
        {recipients(copy.queueSourceRecipients, codexEdit.item.supervisor, codexEdit.item.workers)}
        <p className="observe-team-muted">{codexEdit.owner.kind === 'goal' ? copy.codexSourceGoalHint : copy.codexSourcePromptHint}</p>
      </>}
      {codexEdit.phase === 'stale' && <p role="status" className="observe-team-muted">
        {codexDraftVisible ? copy.codexSourceDraftStale : copy.codexSourceDraftHidden}
      </p>}
      <div className="observe-team-actions">
        <button type="button" className="observe-team-btn" disabled={codexEdit.phase === 'sending'} onClick={() => setCodexEdit(undefined)}>
          {codexEdit.phase === 'stale' ? copy.codexSourceDiscardDraft : copy.cancelGoalEdit}
        </button>
        {codexEdit.phase === 'stale' && codexDraftVisible && <CopyButton text={codexEdit.text} label={copy.codexSourceCopyDraft} />}
        {codexEdit.phase !== 'stale' && <button type="submit" className="observe-team-btn primary" disabled={!canSaveCodexEdit}>
          {codexEdit.phase === 'sending' ? copy.codexSourceSaving : copy.codexSourceSave}
        </button>}
      </div>
    </form>}
    {!!items.length && <ol className="observe-team-queue-list">
      {rows.map(({ item, inspection, navigateToSource, handoffOption, linkOption }, index) => {
        const link = item.source;
        const source = inspectedTeamSource(item, sourceSnapshot, inspection, !!navigateToSource);
        const pendingSourceRead = !!link && link.sessionId === sourceReadPendingSession;
        const codexOwner = paused && !queueHandoff && codexSourceEdit ? editableTeamCodexSource(item, sourceSnapshot) : undefined;
        const withdrawalOwner = paused && !queueHandoff && queueSourceWithdrawal ? withdrawableTeamSource(item, sourceSnapshot) : undefined;
        const canReorder = allowMove && movable.includes(item.id);
        const gripLabel = paired?.linkedIds.includes(item.id) ? copy.queuePairGrip : copy.queueReorder;
        const localRemovalLabel = handoffItem?.id === item.id ? copy.queueRemoveTeamOnly : copy.queueRemove;
        const needsReview = reviewIds.has(item.id);
        return <li key={item.id} data-team-queue-id={item.id} data-team-review={needsReview || undefined}
          data-team-drop={dropTarget === item.id || undefined}
          onDragOver={event => {
            if (!canReorder || !drag.current) return;
            event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropTarget(item.id);
          }} onDrop={event => {
            if (!drag.current) return;
            event.preventDefault(); drop(item.id);
          }}>
          <div className="observe-team-queue-row">
            <button type="button" className="observe-team-icon-btn observe-team-queue-grip" draggable={canReorder}
              aria-label={gripLabel} title={gripLabel} disabled={!canReorder}
              onKeyDown={event => moveByKey(event, index)} onDragEnd={endDrag}
              onDragStart={event => {
                if (!canReorder) { event.preventDefault(); return; }
                drag.current = { id: item.id, revision, pairedRevision: paired?.sourceRevision };
                event.dataTransfer.setData('application/x-extalia-team-queue', 'reorder');
                event.dataTransfer.effectAllowed = 'move';
              }} onPointerDown={event => {
                if (!canReorder || event.pointerType === 'mouse') return;
                drag.current = { id: item.id, revision, pairedRevision: paired?.sourceRevision }; event.currentTarget.setPointerCapture(event.pointerId);
              }} onPointerMove={event => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) setDropTarget(touchTarget(event.currentTarget, event.clientX, event.clientY));
              }} onPointerUp={event => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) drop(touchTarget(event.currentTarget, event.clientX, event.clientY));
              }} onLostPointerCapture={event => { if (event.pointerType !== 'mouse') endDrag(); }}>
              <Icon name="grip" />
            </button>
            <details className="observe-team-queued-goal">
              <summary title={item.goal}><span className="observe-team-queue-summary-text">{item.goal}</span>{needsReview && <span className="observe-team-review-marker" role="note"
                aria-label={copy.queueNeedsReview}>{copy.queueNeedsReview}</span>}</summary>
              <p>{item.goal}</p>
              <small>{copy.supervisor}: {teamTargetLabel(item.supervisor, runtimes)}</small>
              {item.workers.length > 0 && <small>{copy.workers}: {item.workers.map(worker => teamTargetLabel(worker, runtimes)).join(', ')}</small>}
            </details>
            {!item.source && <button type="button" className="observe-team-icon-btn" aria-label={copy.queueEdit} title={copy.queueEdit}
              disabled={queueChangesLocked} onClick={() => setEdit({ item, text: item.goal })}><Icon name="edit" /></button>}
            {!item.source && <button type="button" className="observe-team-icon-btn" aria-label={localRemovalLabel} title={localRemovalLabel}
              disabled={controlsLocked} onClick={() => setRemove(item)}><Icon name="trash" /></button>}
          </div>
          {link && source
            ? <div className="observe-team-queue-source">
              <TeamGoalSourceLabel t={t} source={link} />
              {navigateToSource && <button type="button" className="observe-team-btn" disabled={controlsLocked}
                onClick={navigateToSource}>{copy.queueOpenSource}</button>}
              {(pendingSourceRead || (navigateToSource && inspections && !inspection)) && <span className="observe-team-muted" role="status">{copy.queueSourceChecking}</span>}
              {!pendingSourceRead && (!navigateToSource || inspection) && <>
                <span className="observe-team-muted" role="status" data-team-source-state={source.state}>{copy.queueSourceStates[source.state]}</span>
                {!queueHandoff && queueSourceReview && source.state === 'updated' && (paused
                  ? reviewedSource?.id !== item.id && <button type="button" className="observe-team-btn" disabled={controlsLocked}
                    onClick={() => setSourceReview({ item, revision, text: source.text, inspected: !!navigateToSource })}>{copy.queueReviewSource}</button>
                  : <span className="observe-team-muted">{copy.queueSourcePauseHint}</span>)}
                {codexOwner && <button type="button" className="observe-team-btn" disabled={controlsLocked || !!codexEdit}
                  onClick={() => setCodexEdit({ item, revision, owner: codexOwner, text: item.goal, phase: 'editing' })}>{copy.codexSourceEdit}</button>}
              </>}
              {confirming?.id !== item.id && <button type="button" className="observe-team-btn" disabled={controlsLocked} onClick={() => setRemove(item)}>
                {copy.queueRemoveTeamOnly}
              </button>}
              {withdrawalOwner && reviewedWithdrawal?.id !== item.id && <button type="button" className="observe-team-btn"
                disabled={controlsLocked || awaitingWithdrawalRead}
                onClick={() => {
                  if (controlsLocked || awaitingWithdrawalRead || withdrawalPending.current || document.hidden) return;
                  const reviewedItem = {
                    ...item,
                    source: { ...link },
                    supervisor: { ...item.supervisor },
                    workers: item.workers.map(worker => ({ ...worker })),
                  };
                  setWithdrawal({ revision, owner: withdrawalOwner, item: reviewedItem });
                }}>{copy.queueWithdrawBoth(SOURCE_NAMES[withdrawalOwner.sourceId])}</button>}
            </div>
            : <TeamGoalSourceActions t={t} text={item.goal} disabled={queueChangesLocked} copySourceGoal={copySourceGoal}
              onSendGoalToSource={onSendGoalToSource} />}
          {(linkOption && reviewedGoalLink?.item.id !== item.id || handoffOption && reviewedHandoff?.itemId !== item.id) && <div className="observe-team-actions">
            {linkOption && reviewedGoalLink?.item.id !== item.id && <button type="button" className="observe-team-btn"
              disabled={queueChangesLocked || awaitingGoalLinkRead} onClick={() => {
                if (queueChangesLocked || awaitingGoalLinkRead || goalLinkPending.current || document.hidden) return;
                endDrag();
                setGoalLinkEvidence(linkOption.evidence);
              }}>{linkOption.change.target.kind === 'create' ? copy.queueGoalLinkCreateAction
                : copy.queueGoalLinkAction(SOURCE_NAMES[linkOption.change.target.source.sourceId])}</button>}
            {handoffOption && reviewedHandoff?.itemId !== item.id && <button type="button" className="observe-team-btn" disabled={queueChangesLocked || awaitingHandoffRead} onClick={() => {
              if (queueChangesLocked || awaitingHandoffRead || handoffPending.current || document.hidden) return;
              endDrag();
              setHandoff(handoffOption);
            }}>{copy.queueHandoffMove(SOURCE_NAMES[handoffOption.target.sourceId])}</button>}
          </div>}
          {reviewedGoalLink?.item.id === item.id && <TeamQueueGoalLink t={t} review={reviewedGoalLink} titleFor={goalLink?.titleFor}
            recipients={recipients(copy.queueHandoffRecipients, item.supervisor, item.workers)}
            disabled={disabled} onCancel={() => setGoalLinkEvidence(undefined)} onConfirm={() => void confirmGoalLink()} />}
          {reviewedHandoff?.itemId === item.id && <TeamQueueHandoff t={t} review={reviewedHandoff}
            recipients={recipients(copy.queueHandoffRecipients, reviewedHandoff.supervisor, reviewedHandoff.workers)}
            disabled={disabled} onCancel={() => setHandoff(undefined)} onConfirm={() => void confirmHandoff()} />}
          {reviewedSource?.id === item.id && sourceReview && <div className="observe-team-import observe-team-queue-source-review"
            role="group" aria-labelledby={`${id}-source-review`}>
            <strong id={`${id}-source-review`} ref={focusReviewHeading} tabIndex={-1}>{copy.queueSourceReviewHeading}</strong>
            <div className="observe-team-source-comparison">
              <div><strong>{copy.queueApprovedText}</strong><p>{item.goal}</p></div>
              <div><strong>{copy.queueCurrentSourceText}</strong><p>{sourceReview.text}</p></div>
            </div>
            {recipients(copy.queueSourceRecipients, item.supervisor, item.workers)}
            <p className="observe-team-muted">{copy.queueSourceReviewHint(index + 1, items.length)}</p>
            <div className="observe-team-actions">
              <button type="button" className="observe-team-btn" onClick={() => setSourceReview(undefined)}>{copy.cancelGoalEdit}</button>
              <button type="button" className="observe-team-btn primary" disabled={disabled}
                onClick={async () => {
                  if (await onChange({ action: 'refreshQueuedSource', itemId: item.id, goal: sourceReview.text }, sourceReview.revision)) {
                    setSourceReview(current => current === sourceReview ? undefined : current);
                  }
                }}>{copy.queueAcceptSource}</button>
            </div>
          </div>}
          {reviewedWithdrawal?.id === item.id && withdrawal && <div className="observe-team-import observe-team-queue-withdrawal-review"
            role="group" aria-labelledby={`${id}-withdrawal`}>
            <strong id={`${id}-withdrawal`} ref={focusReviewHeading} tabIndex={-1}>
              {copy.queueWithdrawalHeading(SOURCE_NAMES[withdrawal.owner.sourceId])}
            </strong>
            <p className="observe-team-run-goal">{withdrawal.item.goal}</p>
            {recipients(copy.queueSourceRecipients, withdrawal.item.supervisor, withdrawal.item.workers)}
            <p className="observe-team-muted">{copy.queueWithdrawalHint}</p>
            <div className="observe-team-actions">
              <button type="button" className="observe-team-btn" onClick={() => setWithdrawal(undefined)}>{copy.cancelGoalEdit}</button>
              <button type="button" className="observe-team-btn danger" disabled={disabled}
                onClick={() => void confirmWithdrawal()}>{copy.queueWithdrawalConfirm}</button>
            </div>
          </div>}
          {canRebind(item) && reviewedItem?.id !== item.id && <button type="button" className="observe-team-btn" disabled={controlsLocked}
            onClick={() => setReview({ itemId: item.id, revision })}><Icon name="swap" />{copy.queueRebind}</button>}
          {reviewedItem?.id === item.id && policy.supervisor && <div className="observe-team-import" role="group" aria-labelledby={`${id}-rebind`}>
            <strong id={`${id}-rebind`}>{copy.queueRebindHeading}</strong>
            {recipients(copy.queueRebindCurrent, item.supervisor, item.workers)}
            {recipients(copy.queueRebindNext, policy.supervisor, policy.workers)}
            <p className="observe-team-muted">{copy.queueRebindHint}</p>
            <div className="observe-team-actions">
              <button type="button" className="observe-team-btn" onClick={() => setReview(undefined)}>{copy.cancelGoalEdit}</button>
              <button type="button" className="observe-team-btn primary" disabled={disabled}
                onClick={async () => {
                  if (await onChange({ action: 'rebindQueued', itemId: item.id })) setReview(undefined);
                }}>{copy.queueRebind}</button>
            </div>
          </div>}
          {confirming?.id === item.id && <div className="observe-team-actions observe-team-queue-remove">
            <span>{item.source || handoffItem?.id === item.id ? copy.queueRemoveTeamOnlyConfirm : copy.queueRemoveConfirm}</span>
            <button type="button" className="observe-team-btn" onClick={() => setRemove(undefined)}>{copy.cancelGoalEdit}</button>
            <button type="button" className="observe-team-btn danger" disabled={disabled}
              onClick={async () => { if (await onChange({ action: 'removeQueued', itemId: item.id })) setRemove(undefined); }}>
              {item.source ? copy.queueRemoveTeamOnly : localRemovalLabel}
            </button>
          </div>}
        </li>;
      })}
    </ol>}
  </section>;
}
