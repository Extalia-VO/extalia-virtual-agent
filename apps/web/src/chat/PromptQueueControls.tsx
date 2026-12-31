import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  eligibleSupervisorPrompt, validPromptSupervisorRoute, validTeamFeedSource,
  type AgentHostApi, type PromptQueueItem, type PromptSupervisorRoute, type SessionSummary, type TeamFeedSource, type TeamPolicy,
} from '@extalia/platform';
import type { Messages } from '../i18n';
import { useUnsavedDraft } from '../restart/unsavedDrafts';
import type { SupervisorDestination } from '../observe/observeDelivery';
import { supportsObservedPromptQueue } from '../observe/observedCodexPromptModel';
import { Icon } from '../ui/Icon';
import { hasQueuedFileTag, type PromptQueueControl, type PromptQueueDrag, type PromptQueueView, type PromptSupervisorResult } from './promptQueueModel';
import { usePromptQueue } from './usePromptQueue';
import { QueuedPromptPreview, previewLine } from './QueuedPromptPreview';
import { queuePreviewLoader } from './attachments';
import { QueueAttachments, QueueEditFiles } from './QueueAttachments';
import './promptQueue.css';

function sameFiles(left: PromptQueueItem['attachments'], right: PromptQueueItem['attachments']) {
  return (left?.length ?? 0) === (right?.length ?? 0) && !left?.some((file, i) => file.id !== right?.[i]?.id);
}

function sameRoute(left?: PromptSupervisorRoute, right?: PromptSupervisorRoute) {
  return left === undefined ? right === undefined
    : !!right && left.workspaceId === right.workspaceId && left.routeKey === right.routeKey;
}

function sameConversation(left?: TeamFeedSource, right?: TeamFeedSource) {
  return !!left && !!right && left.sourceId === right.sourceId && left.sessionId === right.sessionId && left.threadId === right.threadId;
}

function sameRow(left: PromptQueueItem | undefined, right: PromptQueueItem) {
  return !!left && left.id === right.id && left.state === right.state && left.text === right.text
    && left.createdAt === right.createdAt && (left.attachments === undefined) === (right.attachments === undefined)
    && sameFiles(left.attachments, right.attachments) && sameRoute(left.supervisorTransfer, right.supervisorTransfer);
}

function itemLabel(item: PromptQueueItem) {
  return previewLine(item.text) || item.attachments?.map(file => file.name).join(', ') || item.text;
}

function supervisorIdentity(destination: SupervisorDestination) {
  return JSON.stringify([destination.workspaceId, destination.policy.supervisor, destination.policy.workers, destination.routeKey]);
}

function boundTeamRoute(destination?: SupervisorDestination) {
  if (!destination?.policy.supervisor || !destination.routeKey || !validTeamFeedSource(destination.conversation)) return undefined;
  const route: PromptSupervisorRoute = { workspaceId: destination.workspaceId, routeKey: destination.routeKey };
  if (!validPromptSupervisorRoute(route)) return undefined;
  return {
    route,
    conversation: { ...destination.conversation },
    policy: {
      supervisor: { ...destination.policy.supervisor },
      workers: destination.policy.workers.map(worker => ({ ...worker })),
    } satisfies Pick<TeamPolicy, 'supervisor' | 'workers'>,
    identity: supervisorIdentity(destination),
    onThread: destination.onThread,
  };
}

/** Receipt verification only needs the current workspace and conversation, even after route rotation. */
function boundVerifyTarget(destination?: SupervisorDestination) {
  if (!destination?.workspaceId || !validTeamFeedSource(destination.conversation)) return undefined;
  return {
    workspaceId: destination.workspaceId,
    conversation: { ...destination.conversation },
    onThread: destination.onThread,
  };
}

interface SupervisorMoveReview {
  item: PromptQueueItem;
  revision: string;
  route: PromptSupervisorRoute;
  conversation: TeamFeedSource;
  supervisor: NonNullable<TeamPolicy['supervisor']>;
  workers: TeamPolicy['workers'];
  identity: string;
  onThread?: () => void;
}

type SupervisorNotice = { kind: 'move' | 'verify'; outcome: PromptSupervisorResult };

export interface PromptQueueControlsProps { t: Messages; agents: AgentHostApi; session: SessionSummary; disabled?: boolean }
export function PromptQueueControls(props: PromptQueueControlsProps) {
  if (props.session.control === 'observed' && !supportsObservedPromptQueue(props.session.observation?.sourceId)) return null;
  return <QueueSession key={`${props.session.id}:${props.session.observation?.nativeSessionId ?? ''}`} {...props} />;
}
function QueueSession({ t, agents, session, disabled }: PromptQueueControlsProps) {
  const { control, view, locked } = usePromptQueue(agents, session, disabled);
  return <PromptQueueContent t={t} control={control} view={view} disabled={locked} compact={session.control === 'observed'} />;
}

export function PromptQueueContent({ t, control, view, disabled = false, compact = false, supervisor }: {
  t: Messages; control: PromptQueueControl; view: PromptQueueView; disabled?: boolean; compact?: boolean;
  supervisor?: SupervisorDestination;
}) {
  const c = t.promptQueue, id = useId(), status = view.status;
  const load = useMemo(() => queuePreviewLoader(id => control.previewAttachment(id)), [control]);
  const drag = useRef<PromptQueueDrag | undefined>(undefined);
  const [dropTarget, setDropTarget] = useState<string>();
  const localLocked = disabled || view.disabled || view.busy || view.phase !== 'ready' || !status?.revision;
  const locked = localLocked || !status?.supported;
  const pending = status?.items.filter(item => item.state === 'pending') ?? [];
  // Keep actionable waiting prompts ahead of completed receipts in the bounded viewport.
  const rank = { unknown: 0, sending: 0, pending: 1, sent: 2 };
  const visibleItems = [...(status?.items ?? [])].sort((left, right) => rank[left.state] - rank[right.state]);
  const blocked = status?.items.some(item => item.state === 'unknown' || item.state === 'sending');
  const uncertain = status?.items.some(item => item.state === 'unknown');
  const staleEdit = !!view.edit && !status?.items.some(item => item.id === view.edit!.original.id && item.state === 'pending'
    && item.text === view.edit!.original.text && sameFiles(item.attachments, view.edit!.original.attachments) && item.createdAt === view.edit!.original.createdAt);
  const canReorder = !locked && !view.edit && pending.length > 1;
  const stopDrag = () => { drag.current = undefined; setDropTarget(undefined); };
  const dropOn = (target?: PromptQueueItem) => {
    const source = drag.current;
    stopDrag();
    if (canReorder && source && target?.state === 'pending' && source.item.id !== target.id) void control.drop(source, target);
  };
  const touchTarget = (handle: HTMLElement, x: number, y: number) => {
    const list = handle.closest('ol');
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-queue-id]');
    return row && list && row.parentElement === list ? pending.find(item => item.id === row.dataset.queueId) : undefined;
  };
  const moveByKey = (event: React.KeyboardEvent<HTMLButtonElement>, item: PromptQueueItem) => {
    if (!compact || !canReorder || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = pending.indexOf(item);
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? pending.length - 1
      : event.key === 'ArrowUp' ? index - 1 : event.key === 'ArrowDown' ? index + 1 : undefined;
    if (to === undefined) return;
    event.preventDefault();
    const target = pending[to], source = control.beginDrag(item), handle = event.currentTarget;
    if (!source || !target || target === item) return;
    void control.drop(source, target).then(moved => {
      if (moved) requestAnimationFrame(() => {
        if (handle.isConnected && (document.activeElement === handle || document.activeElement === document.body)) {
          handle.focus({ preventScroll: true });
          handle.scrollIntoView({ block: 'nearest' });
        }
      });
    });
  };
  useUnsavedDraft(id, !!view.edit && (view.edit.text !== view.edit.original.text || !!view.edit.uploading
    || !sameFiles(view.edit.attachments, view.edit.original.attachments)));
  const [manualOpen, setManualOpen] = useState<boolean>();
  const activeCount = visibleItems.filter(item => item.state !== 'sent').length;
  const [remove, setRemove] = useState<PromptQueueItem>();
  const [expanded, setExpanded] = useState<string>();
  const [moveReview, setMoveReview] = useState<SupervisorMoveReview>();
  const [supervisorNotice, setSupervisorNotice] = useState<SupervisorNotice>();
  const reviewHeading = useRef<HTMLElement>(null);
  const teamTarget = useMemo(() => boundTeamRoute(supervisor), [supervisor]);
  const verifyTarget = useMemo(() => boundVerifyTarget(supervisor), [supervisor]);
  const mountedRef = useRef(true);
  const liveRef = useRef({ control, teamTarget, verifyTarget, view, disabled });
  useLayoutEffect(() => {
    mountedRef.current = true;
    liveRef.current = { control, teamTarget, verifyTarget, view, disabled };
  }, [control, teamTarget, verifyTarget, view, disabled]);
  useEffect(() => () => { mountedRef.current = false; }, []);
  useEffect(() => {
    if (moveReview) {
      reviewHeading.current?.focus({ preventScroll: true });
      reviewHeading.current?.parentElement?.scrollIntoView({ block: 'nearest' });
    }
  }, [moveReview]);
  const missing = status?.missingAttachmentItemId;
  const open = compact ? !!view.edit || !!moveReview || (manualOpen ?? !!(uncertain || missing)) : manualOpen ?? (pending.length > 0 || uncertain || view.phase === 'error');
  const pauseDisabled = locked || !!status?.paused && (!!blocked || !pending.length);
  const pauseLabel = status?.paused ? c.start : c.pause;
  const togglePause = () => { void control.setPaused(!status?.paused); };
  const canMoveItem = (item: PromptQueueItem) => compact && !locked && !view.edit && !blocked && !!status?.paused
    && status.canMoveToSupervisor === true && !!teamTarget && eligibleSupervisorPrompt(item);
  const showPauseToMoveHint = compact && !locked && !view.edit && !blocked && !!status && status.supported
    && !status.paused && status.canMoveToSupervisor === true && !!teamTarget && pending.some(eligibleSupervisorPrompt);
  const moveLiveRow = moveReview ? status?.items.find(row => row.id === moveReview.item.id) : undefined;
  const moveStale = !!moveReview && (
    !status?.paused || !!blocked || status.canMoveToSupervisor !== true || status.revision !== moveReview.revision
    || !sameRow(moveLiveRow, moveReview.item) || !moveLiveRow || !eligibleSupervisorPrompt(moveLiveRow) || !!view.edit
    || !teamTarget || !sameRoute(teamTarget.route, moveReview.route)
    || teamTarget.identity !== moveReview.identity || !sameConversation(teamTarget.conversation, moveReview.conversation)
  );
  const openMoveReview = (item: PromptQueueItem) => {
    if (!canMoveItem(item) || !teamTarget || !status?.revision) return;
    setRemove(undefined); setSupervisorNotice(undefined);
    setManualOpen(true);
    setMoveReview({
      item: { ...item },
      revision: status.revision,
      route: { ...teamTarget.route },
      conversation: { ...teamTarget.conversation },
      supervisor: { ...teamTarget.policy.supervisor! },
      workers: teamTarget.policy.workers.map(worker => ({ ...worker })),
      identity: teamTarget.identity,
      onThread: teamTarget.onThread,
    });
  };
  const confirmMove = async () => {
    const review = moveReview, currentControl = control;
    if (!review || locked || moveStale) return;
    const outcome = await currentControl.moveToSupervisor(review.item, review.route, review.conversation, fresh => {
      const live = liveRef.current;
      return mountedRef.current && live.control === currentControl && !live.disabled && !live.view.edit
        && fresh.revision === review.revision
        && !!live.teamTarget && sameRoute(live.teamTarget.route, review.route)
        && live.teamTarget.identity === review.identity
        && sameConversation(live.teamTarget.conversation, review.conversation);
    });
    if (!mountedRef.current || liveRef.current.control !== currentControl) return;
    setMoveReview(undefined);
    if (outcome === 'accepted') {
      setSupervisorNotice(undefined);
      setManualOpen(false);
      const live = liveRef.current.teamTarget;
      if (live && sameRoute(live.route, review.route) && sameConversation(live.conversation, review.conversation)) {
        review.onThread?.();
      }
    } else {
      setSupervisorNotice(outcome === 'unknown' && currentControl.getSnapshot().status?.items.some(row => row.supervisorTransfer)
        ? undefined : { kind: 'move', outcome });
    }
  };
  const checkReceipt = async (item: PromptQueueItem) => {
    if (locked || !status?.revision || !verifyTarget || !item.supervisorTransfer
      || item.supervisorTransfer.workspaceId !== verifyTarget.workspaceId || !status.paused) return;
    const currentControl = control;
    const review = { item, revision: status.revision, route: item.supervisorTransfer, ...verifyTarget };
    setSupervisorNotice(undefined);
    const outcome = await currentControl.verifySupervisor(review.item, review.conversation, fresh => {
      const live = liveRef.current;
      return mountedRef.current && live.control === currentControl && !live.disabled && !live.view.edit
        && fresh.revision === review.revision
        && !!live.verifyTarget && live.verifyTarget.workspaceId === review.route.workspaceId
        && sameConversation(live.verifyTarget.conversation, review.conversation);
    });
    if (!mountedRef.current || liveRef.current.control !== currentControl) return;
    if (outcome === 'accepted') {
      setSupervisorNotice(undefined);
      setManualOpen(false);
      const live = liveRef.current.verifyTarget;
      if (live && live.workspaceId === review.route.workspaceId && sameConversation(live.conversation, review.conversation)) {
        review.onThread?.();
      }
    } else {
      setSupervisorNotice({ kind: 'verify', outcome });
    }
  };
  const supervisorNoticeText = supervisorNotice && (
    supervisorNotice.kind === 'move'
      ? supervisorNotice.outcome === 'rejected' ? c.supervisorMoveRejected
        : supervisorNotice.outcome === 'unknown' ? c.supervisorMoveUnknown
        : supervisorNotice.outcome === 'stale' ? c.supervisorMoveChanged : c.supervisorMoveFailed
      : supervisorNotice.outcome === 'stale' ? c.supervisorMoveChanged
        : supervisorNotice.outcome === 'failed' ? c.supervisorMoveFailed : c.supervisorVerifyUnknown
  );
  if (!activeCount && !(compact && visibleItems.length) && !view.edit && view.phase !== 'error') return null;
  const body = <div className="prompt-queue-body" id={`${id}-list`} hidden={compact && !open}>
      {!compact && <div className="prompt-queue-toolbar">
        <p className="prompt-queue-hint" role="status">{view.phase === 'unsupported' || status && !status.supported ? c.unsupported : view.phase === 'loading' ? c.loading
          : view.phase === 'error' ? c.failed : view.notice === 'stale' ? c.stale : uncertain ? c.blocked : status?.paused ? c.paused : c.running}</p>
        {view.phase !== 'unsupported' && <div className="prompt-queue-actions">
          <button type="button" disabled={pauseDisabled} onClick={togglePause}>{pauseLabel}</button>
          <button type="button" disabled={view.busy} onClick={() => { void control.refresh(); }} aria-label={c.refresh} title={c.refresh}><Icon name="refresh" /></button>
        </div>}
      </div>}
      {view.phase !== 'unsupported' && (!compact || open) && <>
        {view.edit && <form className="prompt-queue-item" onSubmit={event => { event.preventDefault(); if (!locked) void control.save(); }}>
          <label htmlFor={`${id}-edit`}>{c.edit}</label>
          {compact && <QueueEditFiles t={t} edit={view.edit} control={control} load={load} disabled={locked || staleEdit} />}
          <textarea onPaste={event => {
            if (!view.edit?.attachments || view.edit.uploading || !event.clipboardData.files.length) return;
            event.preventDefault();
            void control.addEditFiles(Array.from(event.clipboardData.files));
          }} id={`${id}-edit`} rows={compact ? 2 : 3} autoFocus={compact}
            onKeyDown={e => {
              if (!compact || e.nativeEvent.isComposing || view.busy) return;
              if (e.key === 'Escape') { e.preventDefault(); control.cancelEdit(); }
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !locked && control.canSave()) { e.preventDefault(); void control.save(); }
            }} value={view.edit.text} onChange={event => control.setEditDraft(event.target.value)} disabled={disabled || view.disabled || view.busy || staleEdit} />
          {view.edit.attachments && hasQueuedFileTag(view.edit.text) && <p role="alert">{c.fileTag}</p>}
          {(staleEdit || view.notice === 'stale') && <p role="status">{c.stale}</p>}
          {status && view.edit.text.length > status.maxTextLength && <p role="status">{c.tooLong}</p>}
          <div className="prompt-queue-actions"><button type="submit" disabled={locked || !control.canSave()}>{c.save}</button>
            <button type="button" disabled={view.busy} onClick={() => control.cancelEdit()}>{c.cancel}</button></div>
        </form>}
        {!status?.items.length && !supervisorNotice && <p className="prompt-queue-hint">{c.empty}</p>}
        {compact && supervisorNoticeText && <p className="prompt-queue-supervisor-notice" role="status"
          data-tone={supervisorNotice?.outcome === 'accepted' ? undefined : 'warn'}>{supervisorNoticeText}</p>}
        {showPauseToMoveHint && <p className="prompt-queue-hint">{c.supervisorPauseToMove}</p>}
        {canReorder && <p id={`${id}-drop`} className="prompt-queue-hint prompt-queue-drop-hint">{compact ? c.reorderHint : c.dropHint}</p>}
        {(!compact || !view.edit) && <ol aria-label={c.queueLabel}>{visibleItems.map(item => {
          const isSupervisorUnknown = compact && item.state === 'unknown' && validPromptSupervisorRoute(item.supervisorTransfer);
          return <li className={`prompt-queue-item${dropTarget === item.id ? ' prompt-queue-drop-target' : ''}`} data-queue-state={item.state} data-queue-id={item.id} key={item.id}
          onDragOver={event => {
            if (canReorder && item.state === 'pending' && drag.current && drag.current.item.id !== item.id) {
              event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropTarget(item.id);
            }
          }}
          onDragLeave={event => {
            if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
            if (dropTarget === item.id) setDropTarget(undefined);
          }}
          onDrop={event => {
            if (!drag.current) return;
            event.preventDefault(); dropOn(item);
          }}>
          <div className="prompt-queue-item-heading">
            {item.state === 'pending' && (!compact || pending.length > 1) && <button type="button" className="prompt-queue-drag" disabled={!canReorder} draggable={canReorder}
              aria-label={c.dragHandle} title={compact ? c.reorderHint : c.dragHandle} aria-describedby={canReorder ? `${id}-drop` : undefined}
              aria-keyshortcuts={compact ? 'ArrowUp ArrowDown Home End' : undefined} onKeyDown={event => moveByKey(event, item)}
              onPointerDown={event => {
                if (!compact || !canReorder || event.pointerType === 'mouse' || !event.isPrimary || event.button !== 0) return;
                drag.current = control.beginDrag(item);
                if (drag.current) event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={event => {
                if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const body = event.currentTarget.closest('.prompt-queue-body');
                if (body) {
                  const bounds = body.getBoundingClientRect();
                  if (event.clientY < bounds.top + 14) body.scrollTop -= 8;
                  if (event.clientY > bounds.bottom - 14) body.scrollTop += 8;
                }
                const target = touchTarget(event.currentTarget, event.clientX, event.clientY);
                setDropTarget(target?.id !== item.id ? target?.id : undefined);
              }}
              onPointerUp={event => {
                if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) {
                  dropOn(touchTarget(event.currentTarget, event.clientX, event.clientY));
                }
              }}
              onLostPointerCapture={event => { if (event.pointerType !== 'mouse') stopDrag(); }}
              onDragStart={event => {
                const source = control.beginDrag(item);
                if (!canReorder || !source) { event.preventDefault(); return; }
                drag.current = source; event.dataTransfer.effectAllowed = 'move';
                if (compact) event.dataTransfer.setData('application/x-extalia-queue', 'reorder');
                else event.dataTransfer.setData('text/plain', item.id);
                const row = event.currentTarget.closest('li');
                if (compact && row) event.dataTransfer.setDragImage(row, 14, 16);
              }} onDragEnd={stopDrag}><Icon name={compact ? 'grip' : 'menu'} /></button>}
            <p className={`prompt-queue-hint${item.state === 'pending' ? ' visually-hidden' : ''}`}>{c.states[item.state]}</p>
          </div>
          {compact ? <div className="queue-prompt-summary">
            {item.state === 'pending' && !!item.attachments?.length && expanded !== item.id &&
              <QueueAttachments t={t} load={load} files={item.attachments} limit={3} onExpand={() => setExpanded(item.id)} />}
            <button type="button" className="queue-prompt-line"
              aria-expanded={expanded === item.id} onClick={() => setExpanded(expanded === item.id ? undefined : item.id)}>
              <span>{itemLabel(item)}</span><Icon name="chevron" />
            </button>
          </div> : <QueuedPromptPreview t={t} text={item.text} />}
          {compact && item.state === 'pending' && remove?.id === item.id && remove.text === item.text && sameFiles(remove.attachments, item.attachments) && remove.createdAt === item.createdAt
            ? <div className="prompt-queue-actions queue-remove">
              <span>{c.confirmRemove}</span>
              <button type="button" disabled={localLocked} onClick={() => { setRemove(undefined); void control.delete(item); }}>{c.remove}</button>
              <button type="button" onClick={() => setRemove(undefined)}>{c.cancel}</button>
            </div>
            : item.state === 'pending' ? <div className="prompt-queue-actions">
            {canMoveItem(item) && <button type="button" aria-label={c.supervisorMove} title={c.supervisorMove}
              onClick={() => openMoveReview(item)}><Icon name="users" /></button>}
            {status?.canSteer && <button type="button" aria-label={c.steer} title={c.steer} disabled={locked || !!view.edit || (compact && !!blocked)} onClick={() => { void control.steer(item); }}><Icon name="send" /></button>}
            <button type="button" aria-label={c.edit} title={c.edit} disabled={locked || !!view.edit} onClick={() => { setRemove(undefined); setMoveReview(undefined); control.beginEdit(item); }}><Icon name="edit" /></button>
            {!compact && <><button type="button" aria-label={c.moveUp} title={c.moveUp} disabled={!canReorder || pending[0]?.id === item.id} onClick={() => { void control.move(item, -1); }}><Icon name="chevron" className="queue-up" /></button>
            <button type="button" aria-label={c.moveDown} title={c.moveDown} disabled={!canReorder || pending.at(-1)?.id === item.id} onClick={() => { void control.move(item, 1); }}><Icon name="chevron" className="queue-down" /></button></>}
            <button type="button" aria-label={c.delete} title={c.delete} disabled={localLocked} onClick={() => {
              if (compact) { setMoveReview(undefined); setRemove(item); } else void control.delete(item);
            }}><Icon name="trash" /></button>
          </div> : <>
            {compact && expanded === item.id && <QueuedPromptPreview t={t} text={item.text} />}
            {isSupervisorUnknown
              ? <p className="prompt-queue-hint">{c.supervisorUncertainHint}</p>
              : <p className="prompt-queue-hint">{c.readonly}</p>}
            {(item.state === 'unknown' || item.state === 'sent') && <>{!isSupervisorUnknown && <p className="prompt-queue-hint">{c.acknowledgeHint}</p>}
              <div className="queue-unknown-actions">
                {isSupervisorUnknown && !!verifyTarget && verifyTarget.workspaceId === item.supervisorTransfer!.workspaceId && (
                  <button type="button" disabled={locked} onClick={() => { void checkReceipt(item); }}>{c.supervisorVerify}</button>
                )}
                <button type="button" disabled={localLocked} onClick={() => { void control.acknowledge(item); }}>
                  {isSupervisorUnknown ? c.supervisorAcknowledge : c.acknowledge}
                </button>
              </div></>}
          </>}
          {compact && moveReview?.item.id === item.id && (
            <section className="prompt-queue-supervisor-review" role="region" aria-labelledby={`${id}-move-${item.id}`}>
              <strong id={`${id}-move-${item.id}`} ref={reviewHeading} tabIndex={-1}>{c.supervisorMoveTitle}</strong>
              <dl className="prompt-queue-supervisor-meta">
                <div><dt>{c.supervisorMoveSupervisor}</dt><dd>{moveReview.supervisor.id} · {moveReview.supervisor.model}</dd></div>
                <div><dt>{c.supervisorMoveWorkers}</dt><dd>{moveReview.workers.length ? moveReview.workers.map(worker => `${worker.id} · ${worker.model}`).join(', ') : c.supervisorMoveNoWorkers}</dd></div>
              </dl>
              <pre className="prompt-queue-supervisor-prompt" aria-label={c.supervisorMovePrompt}>{moveReview.item.text}</pre>
              <p className="prompt-queue-hint">{c.supervisorMoveExplain}</p>
              {moveStale && <p className="prompt-queue-hint" role="alert">{c.supervisorMoveChanged}</p>}
              <div className="prompt-queue-supervisor-actions">
                <button type="button" disabled={view.busy} onClick={() => setMoveReview(undefined)}>{c.cancel}</button>
                <button type="button" className="primary" disabled={locked || moveStale} onClick={() => { void confirmMove(); }}>{c.supervisorMoveConfirm}</button>
              </div>
            </section>
          )}
          {compact && item.id === missing && <div className="queue-missing" role="alert">{c.repairFile}</div>}
          {compact && item.state === 'pending' && expanded === item.id && <div className="queue-expanded">
            {!!item.attachments?.length && <QueueAttachments t={t} load={load} files={item.attachments} />}
            {!!item.text && <QueuedPromptPreview t={t} text={item.text} />}
          </div>}
        </li>;
        })}</ol>}
        {view.busy && <p className="prompt-queue-hint" role="status">{c.busy}</p>}
      </>}
    </div>;
  if (!compact) return <details className="prompt-queue prompt-queue-list" open={open || undefined}>
    <summary title={c.sourceHint} onClick={event => { event.preventDefault(); setManualOpen(!open); }}>{c.title} <span className="badge">{activeCount}</span></summary>
    {body}
  </details>;

  const lead = visibleItems[0];
  const state = view.phase === 'error' ? c.failed : view.notice === 'stale' ? c.stale : missing ? c.missingFile : uncertain ? c.states.unknown
    : view.edit ? c.editing : lead?.state === 'sending' ? c.states.sending : !activeCount ? c.receipts
      : status?.paused ? c.paused : open ? c.pendingLabel : c.next;
  return <section className="prompt-queue prompt-queue-list observe-queue" aria-label={c.title}>
    <div className="queue-overview">
      <button type="button" className="queue-disclosure" title={c.sourceHint} aria-expanded={open}
        aria-controls={`${id}-list`} disabled={!!view.edit} onClick={() => {
          setManualOpen(!open); setRemove(undefined); setMoveReview(undefined); setSupervisorNotice(undefined);
        }}>
        <Icon name="chevron" />
        <strong>{c.shortTitle}</strong><span className="queue-count">{activeCount || visibleItems.length}</span>
        <span className="queue-state" role="status" data-next={state === c.next || undefined} data-attention={!!missing || !!uncertain || view.phase === 'error' || undefined}>{state}</span>
        {lead && !open && !!activeCount && !blocked && <span className="queue-next">{itemLabel(lead)}</span>}
      </button>
      {!open && !blocked && lead?.state === 'pending' && !!lead.attachments?.length &&
        <QueueAttachments t={t} load={load} files={lead.attachments} limit={1} onExpand={() => { setManualOpen(true); setExpanded(lead.id); }} />}
      {!!pending.length && <button type="button" aria-label={pauseLabel} title={pauseLabel} disabled={pauseDisabled} onClick={togglePause}>
        <Icon name={status?.paused ? 'play' : 'pause'} />
      </button>}
      <button type="button" disabled={view.busy} onClick={() => { void control.refresh(); }} aria-label={c.refresh} title={c.refresh}>
        <Icon name="refresh" className={view.busy ? 'spin' : ''} />
      </button>
    </div>
    {body}
  </section>;
}
