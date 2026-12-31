import type { NativeDestination } from './observeDelivery';
import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { teamSourceText, validatedTeamProgress, type AgentHostApi, type ObservedCodexNativeQueueStatus, type SessionSummary, type TeamSourceLink } from '@extalia/platform';
import { Icon } from '../ui/Icon';
import type { Messages } from '../i18n';
import { QueuedPromptPreview, previewLine } from '../chat/QueuedPromptPreview';
import { codexGoalCompletion, createCodexNativeQueueControl, isAntigravityNativeGoal, type CodexNativeQueueControl, type CodexNativeQueueView } from './observedCodexNativeQueueModel';
import { MAX_TEAM_GOAL_LENGTH } from './observeTeamGoals';
import { NativeQueueEditor, useNativeReorder, type NativeEditor } from './NativeQueueEditor';
import { ClaudeGoalPanel } from './ClaudeGoalReview';
import './observedCodexNativeQueue.css';


interface Transfers {
  onNativeTarget?: (target?: NativeDestination) => void;
  onTeamGoal?: (text: string) => void;
  onFollowSource?: (text: string, source: TeamSourceLink) => void;
  onSourceSnapshot?: (snapshot?: ObservedCodexNativeQueueStatus) => void;
  onGoalAccess?: (writable: boolean) => void;
  incomingGoal?: { key: string; text: string; clear?: boolean };
  onClearClaudeGoal?: (objective: string) => void;
  onDismissGoal?: () => void;
}

export interface ObservedCodexNativeQueueProps extends Transfers { refreshKey?: number; t: Messages; agents: AgentHostApi; session: SessionSummary; disabled?: boolean }
export function ObservedCodexNativeQueue(props: ObservedCodexNativeQueueProps) {
  const observation = props.session.observation;
  const sourceId = observation?.sourceId;
  if (props.session.control !== 'observed' || (sourceId !== 'codex' && sourceId !== 'antigravity' && sourceId !== 'claude-code')) return null;
  return <NativeQueueSession key={`${props.session.id}:${sourceId}:${observation!.nativeSessionId}`} {...props} />;
}
function NativeQueueSession({ t, agents, session, disabled, refreshKey, ...links }: ObservedCodexNativeQueueProps) {
  const sourceId = session.observation!.sourceId;
  const nativeSessionId = session.observation!.nativeSessionId;
  const read = sourceId !== 'codex' ? agents.observedNativeQueueStatus : (agents.observedCodexNativeQueueStatus ?? agents.observedNativeQueueStatus);
  const control = useMemo(() => createCodexNativeQueueControl(agents, session.id, nativeSessionId, sourceId),
    // A host may replace a capability without replacing the API object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agents, read, agents.mutateObservedCodexNativeQueue, agents.enqueueObservedAntigravity, agents.removeObservedAntigravity, session.id, nativeSessionId, sourceId]);
  const view = useSyncExternalStore(control.subscribe, control.getSnapshot, control.getSnapshot);
  const paused = !!disabled || !session.observation?.watching || session.observation.status !== 'watching';
  useLayoutEffect(() => { control.setDisabled(paused); }, [control, paused]);
  useLayoutEffect(() => {
    const visibility = () => control.setVisible(!document.hidden);
    visibility(); document.addEventListener('visibilitychange', visibility);
    const stop = control.start();
    return () => { document.removeEventListener('visibilitychange', visibility); stop(); };
  }, [control]);
  const lastRefresh = useRef(refreshKey);
  useLayoutEffect(() => {
    if (lastRefresh.current === refreshKey) return;
    lastRefresh.current = refreshKey;
    if ((sourceId === 'codex' || sourceId === 'antigravity' || sourceId === 'claude-code') && !paused) void control.refreshAfterTeamWrite();
  }, [refreshKey, control, sourceId, paused]);
  // Share the existing poll with Team, including disappearance and privacy changes.
  const { onSourceSnapshot } = links;
  const snapshot = useMemo<ObservedCodexNativeQueueStatus | undefined>(() => {
    if (paused || view.writing) return;
    if (view.phase === 'ready') return view.status?.threadId === nativeSessionId ? view.status : undefined;
    if (view.phase === 'private' || view.phase === 'unavailable' || view.phase === 'unsupported') {
      return { sessionId: session.id, state: view.phase, items: [] };
    }
  }, [paused, view.writing, view.phase, view.status, nativeSessionId, session.id]);
  useLayoutEffect(() => {
    onSourceSnapshot?.(snapshot);
    return () => onSourceSnapshot?.(undefined);
  }, [onSourceSnapshot, snapshot]);
  const sourceLabel = sourceId === 'antigravity' ? 'Antigravity' : sourceId === 'claude-code' ? 'Claude Code' : 'Codex';
  const incoming = sourceId === 'claude-code' ? links.incomingGoal : undefined;
  const showSnapshot = sourceId !== 'claude-code' || !paused && !!(view.status?.items.length || view.status?.goal);
  return <>
    {showSnapshot && <ObservedCodexNativeQueueContent {...links} t={t} control={control} view={view} disabled={paused}
      sourceLabel={sourceLabel} sourceId={sourceId} workspaceId={session.workspaceId ?? undefined} />}
    {incoming && !paused && view.phase !== 'private' && (!incoming.clear || view.status?.threadId === nativeSessionId) && links.onDismissGoal && <ClaudeGoalPanel key={incoming.key} agents={agents} t={t} session={session}
      request={{ operationId: incoming.key, objective: incoming.text, clear: incoming.clear }}
      status={view.status} close={links.onDismissGoal} />}
  </>;
}

export function ObservedCodexNativeQueueContent({ t, control, view, disabled = false, sourceLabel = 'Codex',
  sourceId = sourceLabel === 'Antigravity' ? 'antigravity' : sourceLabel === 'Claude Code' ? 'claude-code' : 'codex',
  workspaceId, onTeamGoal, onFollowSource, onGoalAccess, onNativeTarget, incomingGoal, onClearClaudeGoal }: Transfers & {
  t: Messages; control: CodexNativeQueueControl; view: CodexNativeQueueView; disabled?: boolean; sourceLabel?: string; sourceId?: string; workspaceId?: string;
}) {
  const c = t.observedCodexNativeQueue, id = useId();
  const isAntigravity = sourceLabel === 'Antigravity';
  const sourceCopy = (value: string) => sourceLabel === 'Codex' ? value : value.replaceAll('Codex', sourceLabel);
  // Render-time masking prevents a previous snapshot flashing before layout cleanup.
  const phase = disabled ? 'paused' : view.phase;
  const status = phase === 'ready' ? view.status : undefined;
  const teamProgressByItem = useMemo(() => {
    if (!workspaceId || !status || status.teamProgress?.workspaceId !== workspaceId) return;
    const progress = validatedTeamProgress(status, sourceId);
    return progress && new Map(progress.entries.map(({ itemId, state }) => [itemId, state]));
  }, [sourceId, status, workspaceId]);
  const antigravityGoal = isAntigravity && status?.threadId && isAntigravityNativeGoal(status.goal) ? status.goal : undefined;
  const goal = isAntigravity ? antigravityGoal
    : sourceLabel === 'Codex' || sourceLabel === 'Claude Code' && status?.threadId ? status?.goal : undefined;
  const queueUnavailable = isAntigravity && status?.queueUnavailable === true;
  const items = queueUnavailable ? [] : status?.items ?? [];
  let phaseText = sourceCopy(phase === 'ready' ? c.snapshot : c.states[phase]);
  if (isAntigravity) {
    if (phase === 'ready') phaseText = queueUnavailable
      ? antigravityGoal ? c.antigravityGoalSnapshot : c.antigravityStatusUnavailable
      : c.antigravitySnapshot;
    if (phase === 'unavailable' || phase === 'unsupported') phaseText = c.antigravityStatusUnavailable;
    if (phase === 'private') phaseText = c.antigravityPrivate;
  }
  const countText = isAntigravity ? c.antigravityCount : c.count;
  const itemLabel = isAntigravity ? c.antigravityItems : sourceCopy(c.items);
  const revision = sourceLabel === 'Codex' && control.canMutate && status?.writeEnabled ? status.revision : undefined;
  const antigravityEnqueue = isAntigravity && !queueUnavailable && control.canEnqueueAntigravity ? status?.antigravityEnqueue : undefined;
  const completion = sourceId === 'codex' && revision && phase === 'ready' ? codexGoalCompletion(status) : undefined;
  const canSetGoal = !!revision && goal !== undefined && !goal?.truncated && (!goal || goal.status === 'paused');
  const [editor, setEditor] = useState<NativeEditor>();
  const details = useRef<HTMLDetailsElement>(null);
  const removalTrigger = useRef<HTMLButtonElement>(null);
  const [consumed, setConsumed] = useState('');
  const pendingGoal = incomingGoal && incomingGoal.key !== consumed ? incomingGoal : undefined;
  const removalReview = isAntigravity && status && control.canRemoveAntigravity ? view.antigravityRemoval : undefined;
  const removalNotice = isAntigravity && (phase === 'ready' || phase === 'unavailable' || phase === 'unsupported') ? view.antigravityRemovalNotice : undefined;
  const busy = !!view.writing || !!editor || !!removalReview;
  const reorder = useNativeReorder(status, control, !!revision && !busy);
  const antigravityRevision = antigravityEnqueue?.revision, antigravityModel = antigravityEnqueue?.model;
  useLayoutEffect(() => {
    if (!onNativeTarget || !status?.threadId || busy) return;
    const target = { control, threadId: status.threadId, sessionId: status.sessionId };
    if (antigravityRevision && antigravityModel) {
      onNativeTarget({ ...target, sourceId: 'antigravity', revision: antigravityRevision, model: antigravityModel });
    } else if (revision && status.addEnabled) {
      onNativeTarget({ ...target, revision });
    } else return;
    return () => onNativeTarget(undefined);
  }, [busy, control, onNativeTarget, revision, status?.addEnabled, status?.sessionId, status?.threadId, antigravityRevision, antigravityModel]);
  useLayoutEffect(() => {
    onGoalAccess?.(canSetGoal);
    return () => onGoalAccess?.(false);
  }, [canSetGoal, onGoalAccess]);
  useLayoutEffect(() => {
    if (pendingGoal && canSetGoal && details.current) details.current.open = true;
  }, [pendingGoal, canSetGoal]);
  useLayoutEffect(() => {
    if (removalReview || !removalTrigger.current) return;
    const trigger = removalTrigger.current;
    removalTrigger.current = null;
    if (!disabled && document.activeElement === document.body) {
      if (trigger.isConnected && !trigger.disabled) trigger.focus();
      else details.current?.querySelector('summary')?.focus();
    }
  }, [disabled, removalReview]);
  if (!isAntigravity && onGoalAccess && !status && !editor) return null;
  if (!isAntigravity && phase === 'ready' && !items.length && !goal && !revision && !editor) return null;
  function followButton(itemId?: string) {
    if (!onFollowSource || !status?.threadId) return null;
    const source: TeamSourceLink = {
      sessionId: status.sessionId, threadId: status.threadId,
      sourceId: isAntigravity ? 'antigravity' : sourceLabel === 'Claude Code' ? 'claude-code' : 'codex',
      ...(itemId !== undefined ? { itemId } : sourceId !== 'codex' && goal?.instanceId ? { goalId: goal.instanceId }
        : sourceLabel === 'Codex' && goal?.codexCreatedAt !== undefined ? { codexCreatedAt: goal.codexCreatedAt } : {}),
    };
    const text = teamSourceText(source, status);
    if (!text) return null;
    return <button type="button" disabled={busy} title={c.followTeamHint}
      onClick={() => onFollowSource(text, source)}>{c.followTeam}</button>;
  }
  function teamProgress(itemId?: string) {
    const state = teamProgressByItem?.get(itemId);
    return state && <span className="native-team-progress" data-state={state}>{c.teamProgress[state]}</span>;
  }
  const preview = items[0] ? previewLine(items[0].text) : goal?.objective;
  const goalState = goal ? c.statesGoal[goal.status] : '';
  const helper = revision ? c.live : sourceLabel === 'Claude Code' ? (goal ? c.claudeGoalJournal : c.claudeJournal)
    : isAntigravity ? (antigravityGoal ? c.antigravityGoalReadOnly : status && !queueUnavailable ? c.antigravitySnapshotHint : undefined)
      : sourceCopy(c.helper);
  return <details ref={details} className="observed-codex-native-queue">
    <summary>
      <Icon name="chevron" />
      <span id={`${id}-title`} className="observed-codex-native-queue-summary-title">{goal && !items.length ? t.chat.goalUpdate + ' · ' + sourceLabel : sourceCopy(c.title)}</span>
      {phase === 'ready' && !queueUnavailable
        ? (!goal || !!items.length) && <span className="observed-queue-count" aria-label={countText.replace('{count}', String(items.length))}>{items.length}</span>
        : !goal && <span className="observed-codex-native-queue-summary-status">{phaseText}</span>}
      {goal && <span className="native-goal-state"><Icon name="crosshair" />{goalState}</span>}
      {phase === 'ready' && preview && <span className="observed-codex-native-queue-summary-preview">{preview}</span>}
    </summary>
    <div className="observed-codex-native-queue-body" aria-labelledby={`${id}-title`}>
      <div className="observed-codex-native-queue-toolbar">
        <span role="status">{revision ? c.sync : phaseText}</span>
        {control.hasCapability && <button type="button" onClick={() => { void control.refresh(); }}
          disabled={disabled || phase === 'paused' || view.refreshing || view.antigravityRemoving} aria-busy={view.refreshing}>{view.refreshing ? c.refreshing : c.refresh}</button>}
      </div>
      {status && (goal || revision) && <div className="native-sync-panel">
        {goal && <div className="native-goal">
          <div className="native-goal-heading">
            <strong>{t.chat.goalUpdate} · {goalState}</strong>
            {teamProgress()}
          </div>
          <p>{goal.objective}</p>
          {goal.truncated && <p>{c.itemTruncated}</p>}
        </div>}
        <div className="native-sync-actions">
          {sourceLabel === 'Claude Code' && onClearClaudeGoal && !incomingGoal && goal?.status === 'active' && !goal.truncated &&
            <button type="button" disabled={busy} onClick={() => onClearClaudeGoal(goal.objective)}>{c.claudeClearReview}</button>}
          {revision && status.addEnabled && <button type="button" disabled={busy} onClick={() => setEditor({ action: 'add', text: '', revision })}>{c.addNative}</button>}
          {revision && canSetGoal && <button type="button" disabled={busy}
            onClick={() => setEditor({ action: 'saveGoal', objective: goal?.objective ?? '', revision })}>{goal ? c.editGoal : c.newGoal}</button>}
          {revision && goal?.status === 'active' && <button type="button" disabled={busy}
            onClick={() => { void control.mutate({ action: 'pauseGoal', revision }); }}>{c.pauseGoal}</button>}
          {revision && goal?.status === 'paused' && !goal.truncated && <button type="button" disabled={busy}
            onClick={() => setEditor({ action: 'resumeGoal', revision })}>{c.resumeGoal}</button>}
          {completion && <button type="button" disabled={busy}
            onClick={() => setEditor(completion)}>{c.completeGoalReview}</button>}
          {revision && goal && goal.status !== 'active' && !goal.truncated && <button type="button" disabled={busy}
            onClick={() => setEditor({ action: 'clearGoal', objective: goal.objective, revision })}>{c.clearGoalReview}</button>}
          {onTeamGoal && goal && !goal.truncated && goal.objective.length <= MAX_TEAM_GOAL_LENGTH && <button type="button" disabled={busy}
            onClick={() => onTeamGoal(goal.objective)}>{c.reviewTeam}</button>}
          {goal && followButton()}
          {pendingGoal && revision && canSetGoal && <button type="button" disabled={busy} onClick={() => {
            setEditor({ action: 'saveGoal', objective: pendingGoal.text, revision });
            setConsumed(pendingGoal.key);
          }}>{c.transfer}</button>}
        </div>
        {pendingGoal && editor && <p>{c.pendingGoal}</p>}
      </div>}
      {status && editor && <NativeQueueEditor t={t} control={control} editor={editor} revision={
        (editor.action === 'add' && !status.addEnabled) || (editor.action === 'completeGoal' && (!completion
          || completion.objective !== editor.objective || completion.codexCreatedAt !== editor.codexCreatedAt)) ? undefined : revision}
        busy={!!view.writing} close={() => setEditor(undefined)} />}
      {status && view.notice && <p role="status">{c.syncNotice[view.notice]}</p>}
      {isAntigravity && !disabled && <p role="status" className="observed-queue-removal-status">
        {view.antigravityRemoving ? c.antigravityRemovePending : removalNotice ? c.antigravityRemoveNotice[removalNotice] : ''}
      </p>}
      {!!items.length && <ol aria-label={itemLabel} tabIndex={0}>{items.map((item, index) => <li key={item.id}
        onDragOver={event => { if (event.dataTransfer.types.includes('application/x-extalia-native-queue')) event.preventDefault(); }}
        onDrop={event => { if (event.dataTransfer.types.includes('application/x-extalia-native-queue')) { event.preventDefault(); reorder.drop(item.id); } }}>
        {revision && item.editable && <div className="native-sync-actions native-item-actions">
          {reorder.handle(item.id, t)}
          <button type="button" disabled={busy} aria-label={t.promptQueue.edit} title={t.promptQueue.edit}
            onClick={() => setEditor({ action: 'update', text: item.text, itemId: item.id, revision })}><Icon name="edit" /></button>
          <button type="button" disabled={busy} aria-label={t.promptQueue.delete} title={t.promptQueue.delete}
            onClick={() => setEditor({ action: 'delete', itemId: item.id, revision })}><Icon name="trash" /></button>
        </div>}
        {item.text.trim() ? <details className="observed-queue-item">
          <summary>
            <Icon name="chevron" />
            <span className="observed-queue-item-preview">{previewLine(item.text) || c.noText}</span>
            {teamProgress(item.id)}
          </summary>
          <QueuedPromptPreview t={t} text={item.text} attachments={item.attachments} />
          {teamProgressByItem?.get(item.id) === 'review' ? <p className="observed-codex-native-queue-hint">{c.transferPending}</p>
            : teamProgressByItem?.get(item.id) === 'held' ? <p className="observed-codex-native-queue-hint">{c.promptHeld}</p>
            : onTeamGoal && !item.truncated && !item.nonTextItems && !item.attachments?.length && item.text.length <= MAX_TEAM_GOAL_LENGTH &&
            <div className="native-sync-actions">
              <button type="button" disabled={busy} onClick={() => onTeamGoal(item.text)}>{c.reviewTeam}</button>
              {followButton(item.id)}
              <small>{teamProgressByItem?.get(item.id) === 'forwarded' ? c.transferred : c.keepOriginal}</small>
            </div>}
        </details> : <QueuedPromptPreview t={t} text={item.text} attachments={item.attachments} />}
        {item.nonTextItems > (item.attachments?.length ?? 0) && <p className="observed-codex-native-queue-hint">{c.nonText.replace('{count}', String(item.nonTextItems - (item.attachments?.length ?? 0)))}</p>}
        {!item.text && item.nonTextItems === 0 && <p className="observed-codex-native-queue-hint">{c.noText}</p>}
        {item.truncated && <p className="observed-codex-native-queue-hint">{c.itemTruncated}</p>}
        {isAntigravity && control.canRemoveAntigravity && item.antigravityRemoval && <div className="native-sync-actions observed-queue-removal-action">
          <button type="button" disabled={busy || view.refreshing || !!removalNotice && removalNotice !== 'confirmed'}
            aria-label={c.antigravityRemoveReviewItem.replace('{number}', String(index + 1))}
            onClick={event => {
              if (item.antigravityRemoval && control.reviewAntigravityRemoval({ itemId: item.id, revision: item.antigravityRemoval.revision, text: item.text })) {
                removalTrigger.current = event.currentTarget;
              }
            }}>{c.antigravityRemoveReview}</button>
        </div>}
        {removalReview?.itemId === item.id && <AntigravityQueueRemovalReview t={t} text={removalReview.text} busy={view.refreshing || !!view.writing}
          confirm={() => { void control.removeAntigravity(); }} cancel={control.cancelAntigravityRemoval} />}
      </li>)}</ol>}
      {antigravityModel && !items.length && <p className="observed-codex-native-queue-hint">{c.antigravityEmpty}</p>}
      {status?.queueUnavailable && (!isAntigravity || antigravityGoal) &&
        <p className="observed-codex-native-queue-hint">{isAntigravity ? c.antigravitySnapshotUnavailable : sourceCopy(c.states.unavailable)}</p>}
      {isAntigravity && status && !queueUnavailable && !antigravityGoal &&
        <p className="observed-codex-native-queue-hint">{c.antigravityGoalUnavailable}</p>}
      {status?.observedAt && <p className="observed-codex-native-queue-hint">{c.observedAt} <time dateTime={status.observedAt}>{status.observedAt}</time></p>}
      {helper && <p className="observed-codex-native-queue-hint observed-codex-native-queue-helper">{helper}</p>}
      {sourceLabel === 'Codex' && status && !revision && control.canMutate && <p className="observed-codex-native-queue-hint">{c.readOnly}</p>}
      {status?.truncated && <p className="observed-codex-native-queue-hint">{c.truncated}</p>}
    </div>
  </details>;
}

function AntigravityQueueRemovalReview({ t, text, busy, confirm, cancel }: {
  t: Messages; text: string; busy: boolean; confirm(): void; cancel(): void;
}) {
  const c = t.observedCodexNativeQueue, id = useId();
  const title = useRef<HTMLElement>(null);
  useLayoutEffect(() => { title.current?.focus(); }, []);
  return <form className="observed-queue-removal-review" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); }
    }} onSubmit={event => { event.preventDefault(); if (!busy) confirm(); }}>
    <strong id={`${id}-title`} tabIndex={-1} ref={title}>{c.antigravityRemoveTitle}</strong>
    <p id={`${id}-hint`}>{c.antigravityRemoveHint}</p>
    <blockquote dir="auto">{text}</blockquote>
    <div className="native-sync-actions">
      <button type="submit" disabled={busy}>{c.antigravityRemoveConfirm}</button>
      <button type="button" onClick={cancel}>{t.promptQueue.cancel}</button>
    </div>
  </form>;
}
