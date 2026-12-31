import { editableTeamCodexSource, teamPolicyRetainsGoal, teamSourceText, validTeamSourceLink, type ObservedCodexNativeQueueStatus, type ObserveTeamRequest, type TeamPolicy, type TeamQueuedGoal, type TeamRuntime, type TeamSourceInspection, type TeamSourceLink, type TeamTarget } from '@extalia/platform';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import type { Messages } from '../i18n';
import { useUnsavedDraft } from '../restart/unsavedDrafts';
import { CopyButton } from '../ui/CopyButton';
import { Icon } from '../ui/Icon';
import { MAX_TEAM_GOAL_LENGTH, moveQueuedGoal, sameTeamSourceLink, teamSourceState, validTeamGoal } from './observeTeamGoals';

type QueueAction = 'recoverGoal' | 'removeQueued' | 'editQueued' | 'editQueuedCodexSource' | 'refreshQueuedSource' | 'rebindQueued' | 'reorderQueued' | 'pauseQueue' | 'resumeQueue';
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
  const state = teamSourceState(item.source, snapshot);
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
  return { state: state === 'matches' || state === 'changed' || state === 'paused' ? state : 'unavailable' };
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
  sourceSnapshot, queueSourceReview, openSource, codexSourceEdit, inspections }: TeamGoalSourceOptions & {
  t: Messages; items: readonly TeamQueuedGoal[]; paused: boolean; policy: TeamPolicy; runtimes: readonly TeamRuntime[];
  revision: number; disabled: boolean; onChange: (input: TeamGoalQueueChange, reviewedRevision?: number) => Promise<boolean>;
  sourceSnapshot?: ObservedCodexNativeQueueStatus; queueSourceReview?: boolean; openSource?: (source: TeamSourceLink) => (() => void) | undefined;
  codexSourceEdit?: boolean; inspections?: ReadonlyMap<string, TeamSourceInspection>;
}) {
  const copy = t.observeTeam, id = useId();
  const [edit, setEdit] = useState<{ item: TeamQueuedGoal; text: string }>();
  const [remove, setRemove] = useState<TeamQueuedGoal>();
  const [review, setReview] = useState<{ itemId: string; revision: number }>();
  const [sourceReview, setSourceReview] = useState<QueuedSourceReview>();
  const [codexEdit, setCodexEdit] = useState<QueuedCodexEdit>();
  const [dropTarget, setDropTarget] = useState<string>();
  const [moved, setMoved] = useState('');
  const drag = useRef<{ id: string; revision: number } | undefined>(undefined);
  const confirming = remove && items.find(item => item.id === remove.id && item.goal === remove.goal);
  const canRebind = (item: TeamQueuedGoal) => paused && !!policy.supervisor && !teamPolicyRetainsGoal(policy, item);
  const reviewedItem = review && review.revision === revision ? items.find(item => item.id === review.itemId && canRebind(item)) : undefined;
  const rows = items.map(item => ({
    item,
    inspection: inspections?.get(item.id),
    navigateToSource: validTeamSourceLink(item.source) && sourceSnapshot?.sessionId !== item.source.sessionId
      ? openSource?.(item.source) : undefined,
  }));
  const reviewedSource = paused && queueSourceReview && sourceReview
    ? rows.find(({ item, inspection, navigateToSource }) => matchesQueuedSourceReview(sourceReview, item, revision,
      sourceSnapshot, inspection, !!navigateToSource))?.item : undefined;
  // Invalidate before rendering so a temporarily missing snapshot cannot reopen a stale review.
  if (sourceReview && !reviewedSource) setSourceReview(undefined);
  const codexEditCurrent = !!(codexEdit && paused && codexSourceEdit
    && items.some(item => matchesQueuedCodexEdit(codexEdit, item, revision, sourceSnapshot)));
  if (codexEdit?.phase === 'editing' && !codexEditCurrent) setCodexEdit({ ...codexEdit, phase: 'stale' });
  const codexDraftVisible = codexEdit && canShowCodexEditDraft(codexEdit.item.source, sourceSnapshot);
  const codexDraftHasAttachment = !!codexEdit && /\[Attached file:/iu.test(codexEdit.text);
  const canSaveCodexEdit = codexEdit?.phase === 'editing' && codexEditCurrent && !disabled && validTeamGoal(codexEdit.text)
    && !codexDraftHasAttachment && codexEdit.text.length <= codexEdit.owner.maxLength && codexEdit.text.trim() !== codexEdit.item.goal;
  const controlsLocked = disabled || !!edit || !!confirming || !!reviewedItem || !!reviewedSource || !!codexEdit && codexEdit.phase !== 'stale';
  const stale = !!edit && !items.some(item => item.id === edit.item.id && item.goal === edit.item.goal && !item.source);
  const canSave = !!edit && !disabled && !stale && validTeamGoal(edit.text) && edit.text.trim() !== edit.item.goal;
  const canReorder = !controlsLocked && items.length > 1;
  useUnsavedDraft(id, !!edit && edit.text !== edit.item.goal || !!codexEdit && codexEdit.text !== codexEdit.item.goal);

  async function move(source: string, target: string) {
    if (!canReorder) return false;
    const itemIds = moveQueuedGoal(items.map(item => item.id), source, target);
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
    if (source?.revision === revision && target) void move(source.id, target);
  }
  function touchTarget(handle: HTMLElement, x: number, y: number) {
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-team-queue-id]');
    return row?.parentElement === handle.closest('ol') ? row?.dataset.teamQueueId : undefined;
  }
  function moveByKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!canReorder || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const to = event.key === 'ArrowUp' ? index - 1 : event.key === 'ArrowDown' ? index + 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : undefined;
    if (to === undefined) return;
    event.preventDefault();
    const item = items[index], target = items[to], handle = event.currentTarget;
    if (!item || !target) return;
    void move(item.id, target.id).then(changed => {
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

  return <section className="observe-team-section observe-team-queue" aria-labelledby={`${id}-heading`}>
    <div className="observe-team-section-head">
      <h4 id={`${id}-heading`}>{copy.goalQueue}{items.length ? ` (${items.length})` : ''}</h4>
      {paused && <span className="observe-team-status paused" role="status">{copy.queuePaused}</span>}
      <button type="button" className="observe-team-btn observe-team-queue-control" disabled={controlsLocked}
        onClick={() => void onChange({ action: paused ? 'resumeQueue' : 'pauseQueue' })}>
        <Icon name={paused ? 'play' : 'pause'} />{paused ? copy.resumeQueue : copy.pauseQueue}
      </button>
    </div>
    <span role="status" className="visually-hidden">{moved}</span>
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
      {rows.map(({ item, inspection, navigateToSource }, index) => {
        const source = inspectedTeamSource(item, sourceSnapshot, inspection, !!navigateToSource);
        const codexOwner = paused && codexSourceEdit ? editableTeamCodexSource(item, sourceSnapshot) : undefined;
        return <li key={item.id} data-team-queue-id={item.id}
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
              aria-label={copy.queueReorder} title={copy.queueReorder} disabled={!canReorder}
              onKeyDown={event => moveByKey(event, index)} onDragEnd={endDrag}
              onDragStart={event => {
                if (!canReorder) { event.preventDefault(); return; }
                drag.current = { id: item.id, revision };
                event.dataTransfer.setData('application/x-extalia-team-queue', 'reorder');
                event.dataTransfer.effectAllowed = 'move';
              }} onPointerDown={event => {
                if (!canReorder || event.pointerType === 'mouse') return;
                drag.current = { id: item.id, revision }; event.currentTarget.setPointerCapture(event.pointerId);
              }} onPointerMove={event => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) setDropTarget(touchTarget(event.currentTarget, event.clientX, event.clientY));
              }} onPointerUp={event => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) drop(touchTarget(event.currentTarget, event.clientX, event.clientY));
              }} onLostPointerCapture={event => { if (event.pointerType !== 'mouse') endDrag(); }}>
              <Icon name="grip" />
            </button>
            <details className="observe-team-queued-goal">
              <summary title={item.goal}>{item.goal}</summary>
              <p>{item.goal}</p>
              <small>{copy.supervisor}: {teamTargetLabel(item.supervisor, runtimes)}</small>
              {item.workers.length > 0 && <small>{copy.workers}: {item.workers.map(worker => teamTargetLabel(worker, runtimes)).join(', ')}</small>}
            </details>
            {!item.source && <button type="button" className="observe-team-icon-btn" aria-label={copy.queueEdit} title={copy.queueEdit}
              disabled={controlsLocked} onClick={() => setEdit({ item, text: item.goal })}><Icon name="edit" /></button>}
            <button type="button" className="observe-team-icon-btn" aria-label={copy.queueRemove} title={copy.queueRemove}
              disabled={controlsLocked} onClick={() => setRemove(item)}><Icon name="trash" /></button>
          </div>
          {item.source && source
            ? <div className="observe-team-queue-source">
              <TeamGoalSourceLabel t={t} source={item.source} />
              {navigateToSource && <button type="button" className="observe-team-btn" disabled={controlsLocked}
                onClick={navigateToSource}>{copy.queueOpenSource}</button>}
              {navigateToSource && inspections && !inspection && <span className="observe-team-muted" role="status">{copy.queueSourceChecking}</span>}
              {(!navigateToSource || inspection) && <>
                <span className="observe-team-muted" role="status" data-team-source-state={source.state}>{copy.queueSourceStates[source.state]}</span>
                {queueSourceReview && source.state === 'updated' && (paused
                  ? reviewedSource?.id !== item.id && <button type="button" className="observe-team-btn" disabled={controlsLocked}
                    onClick={() => setSourceReview({ item, revision, text: source.text, inspected: !!navigateToSource })}>{copy.queueReviewSource}</button>
                  : <span className="observe-team-muted">{copy.queueSourcePauseHint}</span>)}
                {codexOwner && <button type="button" className="observe-team-btn" disabled={controlsLocked || !!codexEdit}
                  onClick={() => setCodexEdit({ item, revision, owner: codexOwner, text: item.goal, phase: 'editing' })}>{copy.codexSourceEdit}</button>}
              </>}
            </div>
            : <TeamGoalSourceActions t={t} text={item.goal} disabled={controlsLocked} copySourceGoal={copySourceGoal}
              onSendGoalToSource={onSendGoalToSource} />}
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
            <span>{copy.queueRemoveConfirm}</span>
            <button type="button" className="observe-team-btn" onClick={() => setRemove(undefined)}>{copy.cancelGoalEdit}</button>
            <button type="button" className="observe-team-btn danger" disabled={disabled}
              onClick={async () => { if (await onChange({ action: 'removeQueued', itemId: item.id })) setRemove(undefined); }}>{copy.queueRemove}</button>
          </div>}
        </li>;
      })}
    </ol>}
  </section>;
}
