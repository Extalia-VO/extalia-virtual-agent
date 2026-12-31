import type { ObserveTeamRequest, TeamQueuedGoal, TeamRuntime, TeamTarget } from '@extalia/platform';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import type { Messages } from '../i18n';
import { useUnsavedDraft } from '../restart/unsavedDrafts';
import { Icon } from '../ui/Icon';
import { MAX_TEAM_GOAL_LENGTH, moveQueuedGoal, validTeamGoal } from './observeTeamGoals';

type QueueAction = 'removeQueued' | 'editQueued' | 'reorderQueued' | 'pauseQueue' | 'resumeQueue';
type WithoutQueueScope<T> = T extends ObserveTeamRequest ? Omit<T, 'revision' | 'workspaceId'> : never;
export type TeamGoalQueueChange = WithoutQueueScope<Extract<ObserveTeamRequest, { action: QueueAction }>>;

export function teamTargetLabel(target: TeamTarget, runtimes: readonly TeamRuntime[]): string {
  const agent = runtimes.find(runtime => runtime.id === target.id)?.name;
  return agent ? `${agent} · ${target.model}` : target.model;
}

export function ObserveTeamGoalQueue({ t, items, paused, runtimes, revision, disabled, onChange }: {
  t: Messages; items: readonly TeamQueuedGoal[]; paused: boolean; runtimes: readonly TeamRuntime[];
  revision: number; disabled: boolean; onChange: (input: TeamGoalQueueChange) => Promise<boolean>;
}) {
  const copy = t.observeTeam, id = useId();
  const [edit, setEdit] = useState<{ item: TeamQueuedGoal; text: string }>();
  const [remove, setRemove] = useState<TeamQueuedGoal>();
  const [dropTarget, setDropTarget] = useState<string>();
  const [moved, setMoved] = useState('');
  const drag = useRef<{ id: string; revision: number } | undefined>(undefined);
  const confirming = remove && items.find(item => item.id === remove.id && item.goal === remove.goal);
  const stale = !!edit && !items.some(item => item.id === edit.item.id && item.goal === edit.item.goal);
  const canSave = !!edit && !disabled && !stale && validTeamGoal(edit.text) && edit.text.trim() !== edit.item.goal;
  const canReorder = !disabled && !edit && !confirming && items.length > 1;
  useUnsavedDraft(id, !!edit && edit.text !== edit.item.goal);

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

  return <section className="observe-team-section observe-team-queue" aria-labelledby={`${id}-heading`}>
    <div className="observe-team-section-head">
      <h4 id={`${id}-heading`}>{copy.goalQueue}{items.length ? ` (${items.length})` : ''}</h4>
      {paused && <span className="observe-team-status paused" role="status">{copy.queuePaused}</span>}
      <button type="button" className="observe-team-btn observe-team-queue-control" disabled={disabled || !!edit || !!confirming}
        onClick={() => void onChange({ action: paused ? 'resumeQueue' : 'pauseQueue' })}>
        <Icon name={paused ? 'play' : 'pause'} />{paused ? copy.resumeQueue : copy.pauseQueue}
      </button>
    </div>
    <span role="status" className="visually-hidden">{moved}</span>
    {!items.length && !edit && <p className="observe-team-muted">{copy.queueEmpty}</p>}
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
    {!!items.length && <ol className="observe-team-queue-list">
      {items.map((item, index) => <li key={item.id} data-team-queue-id={item.id}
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
          <button type="button" className="observe-team-icon-btn" aria-label={copy.queueEdit} title={copy.queueEdit}
            disabled={disabled || !!edit || !!confirming} onClick={() => setEdit({ item, text: item.goal })}><Icon name="edit" /></button>
          <button type="button" className="observe-team-icon-btn" aria-label={copy.queueRemove} title={copy.queueRemove}
            disabled={disabled || !!edit || !!confirming} onClick={() => setRemove(item)}><Icon name="trash" /></button>
        </div>
        {confirming?.id === item.id && <div className="observe-team-actions observe-team-queue-remove">
          <span>{copy.queueRemoveConfirm}</span>
          <button type="button" className="observe-team-btn" onClick={() => setRemove(undefined)}>{copy.cancelGoalEdit}</button>
          <button type="button" className="observe-team-btn danger" disabled={disabled}
            onClick={async () => { if (await onChange({ action: 'removeQueued', itemId: item.id })) setRemove(undefined); }}>{copy.queueRemove}</button>
        </div>}
      </li>)}
    </ol>}
  </section>;
}
