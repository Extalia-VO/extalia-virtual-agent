import { useId, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import type { AgentHostApi, SessionSummary } from '@extalia/platform';
import { Icon } from '../ui/Icon';
import type { Messages } from '../i18n';
import { QueuedPromptPreview, previewLine } from '../chat/QueuedPromptPreview';
import { createCodexNativeQueueControl, type CodexNativeQueueControl, type CodexNativeQueueView } from './observedCodexNativeQueueModel';
import './observedCodexNativeQueue.css';

export interface ObservedCodexNativeQueueProps { t: Messages; agents: AgentHostApi; session: SessionSummary; disabled?: boolean }
export function ObservedCodexNativeQueue(props: ObservedCodexNativeQueueProps) {
  const observation = props.session.observation;
  const sourceId = observation?.sourceId;
  if (props.session.control !== 'observed' || (sourceId !== 'codex' && sourceId !== 'antigravity')) return null;
  return <NativeQueueSession key={`${props.session.id}:${sourceId}:${observation!.nativeSessionId}`} {...props} />;
}
function NativeQueueSession({ t, agents, session, disabled }: ObservedCodexNativeQueueProps) {
  const sourceId = session.observation!.sourceId;
  const nativeSessionId = session.observation!.nativeSessionId;
  const read = sourceId === 'antigravity' ? agents.observedNativeQueueStatus : (agents.observedCodexNativeQueueStatus ?? agents.observedNativeQueueStatus);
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
  const sourceLabel = sourceId === 'antigravity' ? 'Antigravity' : 'Codex';
  return <ObservedCodexNativeQueueContent t={t} control={control} view={view} disabled={paused} sourceLabel={sourceLabel} />;
}

export function ObservedCodexNativeQueueContent({ t, control, view, disabled = false, sourceLabel = 'Codex' }: {
  t: Messages; control: CodexNativeQueueControl; view: CodexNativeQueueView; disabled?: boolean; sourceLabel?: string;
}) {
  const c = t.observedCodexNativeQueue, id = useId();
  const sourceCopy = (value: string) => sourceLabel === 'Codex' ? value : value.replaceAll('Codex', sourceLabel);
  // Render-time masking prevents a previous snapshot flashing before layout cleanup.
  const phase = disabled ? 'paused' : view.phase;
  const status = phase === 'ready' ? view.status : undefined;
  const items = status?.items ?? [];
  if (phase === 'ready' && !items.length) return null;
  const preview = items[0] && previewLine(items[0].text);
  return <details className="observed-codex-native-queue">
    <summary>
      <Icon name="chevron" />
      <span className="observed-codex-native-queue-summary-title">{sourceCopy(c.title)}</span>
      {phase === 'ready'
        ? <span className="observed-queue-count" aria-label={c.count.replace('{count}', String(items.length))}>{items.length}</span>
        : <span className="observed-codex-native-queue-summary-status">{sourceCopy(c.states[phase])}</span>}
      {phase === 'ready' && preview && <span className="observed-codex-native-queue-summary-preview">{preview}</span>}
    </summary>
    <div className="observed-codex-native-queue-body" aria-labelledby={`${id}-title`}>
      <div className="observed-codex-native-queue-toolbar">
        <span role="status">{sourceCopy(phase === 'ready' ? c.snapshot : c.states[phase])}</span>
        {control.hasCapability && <button type="button" onClick={() => { void control.refresh(); }}
          disabled={disabled || phase === 'paused' || view.refreshing} aria-busy={view.refreshing}>{view.refreshing ? c.refreshing : c.refresh}</button>}
      </div>
      {!!items.length && <ol aria-label={sourceCopy(c.items)} tabIndex={0}>{items.map(item => <li key={item.id}>
        {item.text.trim() ? <details className="observed-queue-item">
          <summary><Icon name="chevron" /><span>{previewLine(item.text) || c.noText}</span></summary>
          <QueuedPromptPreview t={t} text={item.text} attachments={item.attachments} />
        </details> : <QueuedPromptPreview t={t} text={item.text} attachments={item.attachments} />}
        {item.nonTextItems > (item.attachments?.length ?? 0) && <p className="observed-codex-native-queue-hint">{c.nonText.replace('{count}', String(item.nonTextItems - (item.attachments?.length ?? 0)))}</p>}
        {!item.text && item.nonTextItems === 0 && <p className="observed-codex-native-queue-hint">{c.noText}</p>}
        {item.truncated && <p className="observed-codex-native-queue-hint">{c.itemTruncated}</p>}
      </li>)}</ol>}
      {status?.observedAt && <p className="observed-codex-native-queue-hint">{c.observedAt} <time dateTime={status.observedAt}>{status.observedAt}</time></p>}
      <p id={`${id}-title`} className="observed-codex-native-queue-hint observed-codex-native-queue-helper">{sourceCopy(c.helper)}</p>
      {status?.truncated && <p className="observed-codex-native-queue-hint">{c.truncated}</p>}
    </div>
  </details>;
}
