import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AgentHostApi, SessionSummary } from '@extalia/platform';
import { Icon } from '../ui/Icon';
import type { Messages } from '../i18n';
import { QueuedPromptPreview, previewLine } from '../chat/QueuedPromptPreview';
import { createCodexNativeQueueControl, type CodexNativeQueueControl, type CodexNativeQueueView } from './observedCodexNativeQueueModel';
import { MAX_TEAM_GOAL_LENGTH } from './observeTeamGoals';
import { NativeQueueEditor, useNativeReorder, type NativeEditor } from './NativeQueueEditor';
import './observedCodexNativeQueue.css';

interface Transfers {
  onTeamGoal?: (text: string) => void;
  onGoalAccess?: (writable: boolean) => void;
  incomingGoal?: { key: string; text: string };
}

export interface ObservedCodexNativeQueueProps extends Transfers { t: Messages; agents: AgentHostApi; session: SessionSummary; disabled?: boolean }
export function ObservedCodexNativeQueue(props: ObservedCodexNativeQueueProps) {
  const observation = props.session.observation;
  const sourceId = observation?.sourceId;
  if (props.session.control !== 'observed' || (sourceId !== 'codex' && sourceId !== 'antigravity' && sourceId !== 'claude-code')) return null;
  return <NativeQueueSession key={`${props.session.id}:${sourceId}:${observation!.nativeSessionId}`} {...props} />;
}
function NativeQueueSession({ t, agents, session, disabled, ...links }: ObservedCodexNativeQueueProps) {
  const sourceId = session.observation!.sourceId;
  const nativeSessionId = session.observation!.nativeSessionId;
  const read = sourceId !== 'codex' ? agents.observedNativeQueueStatus : (agents.observedCodexNativeQueueStatus ?? agents.observedNativeQueueStatus);
  const control = useMemo(() => createCodexNativeQueueControl(agents, session.id, nativeSessionId, sourceId),
    // A host may replace a capability without replacing the API object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agents, read, session.id, nativeSessionId, sourceId]);
  const view = useSyncExternalStore(control.subscribe, control.getSnapshot, control.getSnapshot);
  const paused = !!disabled || !session.observation?.watching || session.observation.status !== 'watching';
  useLayoutEffect(() => { control.setDisabled(paused); }, [control, paused]);
  useLayoutEffect(() => {
    const visibility = () => control.setVisible(!document.hidden);
    visibility(); document.addEventListener('visibilitychange', visibility);
    const stop = control.start();
    return () => { document.removeEventListener('visibilitychange', visibility); stop(); };
  }, [control]);
  const sourceLabel = sourceId === 'antigravity' ? 'Antigravity' : sourceId === 'claude-code' ? 'Claude Code' : 'Codex';
  if (sourceId === 'claude-code' && (paused || !view.status?.items.length)) return null;
  return <ObservedCodexNativeQueueContent {...links} t={t} control={control} view={view} disabled={paused} sourceLabel={sourceLabel} />;
}

export function ObservedCodexNativeQueueContent({ t, control, view, disabled = false, sourceLabel = 'Codex', onTeamGoal, onGoalAccess, incomingGoal }: Transfers & {
  t: Messages; control: CodexNativeQueueControl; view: CodexNativeQueueView; disabled?: boolean; sourceLabel?: string;
}) {
  const c = t.observedCodexNativeQueue, id = useId();
  const sourceCopy = (value: string) => sourceLabel === 'Codex' ? value : value.replaceAll('Codex', sourceLabel);
  // Render-time masking prevents a previous snapshot flashing before layout cleanup.
  const phase = disabled ? 'paused' : view.phase;
  const status = phase === 'ready' ? view.status : undefined;
  const items = status?.items ?? [];
  const goal = sourceLabel === 'Codex' ? status?.goal : undefined;
  const revision = sourceLabel === 'Codex' && control.canMutate && status?.writeEnabled ? status.revision : undefined;
  const canSetGoal = !!revision && goal !== undefined && !goal?.truncated && (!goal || goal.status === 'paused');
  const [editor, setEditor] = useState<NativeEditor>();
  const details = useRef<HTMLDetailsElement>(null);
  const [consumed, setConsumed] = useState('');
  const pendingGoal = incomingGoal && incomingGoal.key !== consumed ? incomingGoal : undefined;
  const busy = !!view.writing || !!editor;
  const reorder = useNativeReorder(status, control, !!revision && !busy);
  useLayoutEffect(() => {
    onGoalAccess?.(canSetGoal);
    return () => onGoalAccess?.(false);
  }, [canSetGoal, onGoalAccess]);
  useLayoutEffect(() => {
    if (pendingGoal && canSetGoal && details.current) details.current.open = true;
  }, [pendingGoal, canSetGoal]);
  if (onGoalAccess && !status && !editor) return null;
  if (phase === 'ready' && !items.length && !goal && !revision && !editor) return null;
  const preview = items[0] ? previewLine(items[0].text) : goal?.objective;
  const goalState = goal ? c.statesGoal[goal.status] : '';
  return <details ref={details} className="observed-codex-native-queue">
    <summary>
      <Icon name="chevron" />
      <span className="observed-codex-native-queue-summary-title">{goal && !items.length ? t.chat.goalUpdate + ' · ' + sourceLabel : sourceCopy(c.title)}</span>
      {phase === 'ready'
        ? (!goal || !!items.length) && <span className="observed-queue-count" aria-label={c.count.replace('{count}', String(items.length))}>{items.length}</span>
        : <span className="observed-codex-native-queue-summary-status">{sourceCopy(c.states[phase])}</span>}
      {goal && <span className="native-goal-state"><Icon name="crosshair" />{goalState}</span>}
      {phase === 'ready' && preview && <span className="observed-codex-native-queue-summary-preview">{preview}</span>}
    </summary>
    <div className="observed-codex-native-queue-body" aria-labelledby={`${id}-title`}>
      <div className="observed-codex-native-queue-toolbar">
        <span role="status">{revision ? c.sync : sourceCopy(phase === 'ready' ? c.snapshot : c.states[phase])}</span>
        {control.hasCapability && <button type="button" onClick={() => { void control.refresh(); }}
          disabled={disabled || phase === 'paused' || view.refreshing} aria-busy={view.refreshing}>{view.refreshing ? c.refreshing : c.refresh}</button>}
      </div>
      {status && (goal || revision) && <div className="native-sync-panel">
        {goal && <div className="native-goal">
          <strong>{t.chat.goalUpdate} · {goalState}</strong>
          <p>{goal.objective}</p>
          {goal.truncated && <p>{c.itemTruncated}</p>}
        </div>}
        <div className="native-sync-actions">
          {revision && status.addEnabled && <button type="button" disabled={busy} onClick={() => setEditor({ action: 'add', text: '', revision })}>{c.addNative}</button>}
          {revision && canSetGoal && <button type="button" disabled={busy}
            onClick={() => setEditor({ action: 'saveGoal', objective: goal?.objective ?? '', revision })}>{goal ? c.editGoal : c.newGoal}</button>}
          {revision && goal?.status === 'active' && <button type="button" disabled={busy}
            onClick={() => { void control.mutate({ action: 'pauseGoal', revision }); }}>{c.pauseGoal}</button>}
          {revision && goal?.status === 'paused' && !goal.truncated && <button type="button" disabled={busy}
            onClick={() => setEditor({ action: 'resumeGoal', revision })}>{c.resumeGoal}</button>}
          {onTeamGoal && goal && !goal.truncated && goal.objective.length <= MAX_TEAM_GOAL_LENGTH && <button type="button" disabled={busy}
            onClick={() => onTeamGoal(goal.objective)}>{c.reviewTeam}</button>}
          {pendingGoal && revision && canSetGoal && <button type="button" disabled={busy} onClick={() => {
            setEditor({ action: 'saveGoal', objective: pendingGoal.text, revision });
            setConsumed(pendingGoal.key);
          }}>{c.transfer}</button>}
        </div>
        {pendingGoal && editor && <p>{c.pendingGoal}</p>}
      </div>}
      {status && editor && <NativeQueueEditor t={t} control={control} editor={editor} revision={editor.action === 'add' && !status.addEnabled ? undefined : revision}
        busy={!!view.writing} close={() => setEditor(undefined)} />}
      {status && view.notice && <p role="status">{c.syncNotice[view.notice]}</p>}
      {!!items.length && <ol aria-label={sourceCopy(c.items)} tabIndex={0}>{items.map(item => <li key={item.id}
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
          <summary><Icon name="chevron" /><span>{previewLine(item.text) || c.noText}</span></summary>
          <QueuedPromptPreview t={t} text={item.text} attachments={item.attachments} />
          {onTeamGoal && !item.truncated && !item.nonTextItems && !item.attachments?.length && item.text.length <= MAX_TEAM_GOAL_LENGTH &&
            <div className="native-sync-actions">
              <button type="button" disabled={busy} onClick={() => onTeamGoal(item.text)}>{c.reviewTeam}</button>
              <small>{c.keepOriginal}</small>
            </div>}
        </details> : <QueuedPromptPreview t={t} text={item.text} attachments={item.attachments} />}
        {item.nonTextItems > (item.attachments?.length ?? 0) && <p className="observed-codex-native-queue-hint">{c.nonText.replace('{count}', String(item.nonTextItems - (item.attachments?.length ?? 0)))}</p>}
        {!item.text && item.nonTextItems === 0 && <p className="observed-codex-native-queue-hint">{c.noText}</p>}
        {item.truncated && <p className="observed-codex-native-queue-hint">{c.itemTruncated}</p>}
      </li>)}</ol>}
      {status?.observedAt && <p className="observed-codex-native-queue-hint">{c.observedAt} <time dateTime={status.observedAt}>{status.observedAt}</time></p>}
      <p id={`${id}-title`} className="observed-codex-native-queue-hint observed-codex-native-queue-helper">{revision ? c.live : sourceLabel === 'Claude Code' ? c.claudeJournal : sourceCopy(c.helper)}</p>
      {sourceLabel === 'Codex' && status && !revision && control.canMutate && <p className="observed-codex-native-queue-hint">{c.readOnly}</p>}
      {status?.truncated && <p className="observed-codex-native-queue-hint">{c.truncated}</p>}
    </div>
  </details>;
}
