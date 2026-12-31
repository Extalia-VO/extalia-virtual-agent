import type { ObserveDestinations } from './observeDelivery';
import { sourceLabel } from '@extalia/core';
import type { AgentHostApi, HostState, SessionSummary } from '@extalia/platform';
import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import { PromptSuggestions } from '../chat/PromptSuggestions';
import { ObservedCodexNativeQueue } from './ObservedCodexNativeQueue';
import { ObservedCodexPromptComposer } from './ObservedCodexPromptComposer';
import { supportsObservedPromptQueue } from './observedCodexPromptModel';
import { ObservedInputCards } from './ObservedInputCards';
import { useObservedInputs } from './ObservedInputProvider';
import { observePromptPins } from './observePromptPin';
import './observedPromptDestination.css';

function useObservedPromptPin(agents: AgentHostApi, state: HostState, session: SessionSummary | undefined) {
  const promptPins = useMemo(() => observePromptPins(agents), [agents]);
  useSyncExternalStore(promptPins.subscribe, promptPins.getSnapshot, promptPins.getSnapshot);
  const promptPin = promptPins.resolve(state, session);
  const activePin = promptPin.pin;
  const promptTarget = promptPin.status === 'pinned' ? promptPin.target : promptPin.status === 'free' ? session : undefined;
  const pinnedDifferent = promptPin.status === 'pinned' && !!promptTarget && promptTarget.id !== session?.id;
  return { promptPins, promptPin, activePin, promptTarget, pinnedDifferent };
}


export interface ObservedPromptDestinationProps {
  destinations?: ObserveDestinations;
  t: Messages;
  agents: AgentHostApi;
  state: HostState;
  session: SessionSummary;
  disabled?: boolean;
  /** Observe allows creating new pins and jumping to a pinned recipient; Office and Chat do not. */
  allowPin?: boolean;
  onJump?: (sessionId: string) => void;
  /** Render source native queue scoped to the inspected session when applicable. */
  showNativeQueue?: boolean;
  /** Render copy-only prompt suggestions for unpinned non-queue sessions. */
  showCopySuggestions?: boolean;
  /** Unpinned non-queue control, rendered only when status is 'free'. */
  renderFreeFallback?: () => ReactNode;
}

export function ObservedPromptDestination({
  t,
  agents,
  state,
  session,
  disabled,
  allowPin = false,
  onJump,
  showNativeQueue = false,
  showCopySuggestions = false,
  destinations,
  renderFreeFallback,
}: ObservedPromptDestinationProps) {
  const { promptPins, promptPin, activePin, promptTarget, pinnedDifferent } = useObservedPromptPin(agents, state, session);
  const input = useObservedInputs()?.view.entries[session.id];
  const hasInput = !!input && input.phase !== 'loading' && (input.phase !== 'ready' || input.requests.length > 0);
  if (session.control !== 'observed' || !state.profile?.id?.trim()) return null;

  const pinnedWorkspaceId = activePin?.workspaceId ?? promptTarget?.workspaceId;
  const pinnedWorkspaceName = state.workspaces.find(workspace => workspace.id === pinnedWorkspaceId)?.name || pinnedWorkspaceId || t.observer.unlinkedWorkspace;
  const pinnedSourceLabel = sourceLabel(activePin?.sourceId ?? promptTarget?.observation?.sourceId ?? '');
  const promptQueueTarget = promptTarget && supportsObservedPromptQueue(promptTarget.observation?.sourceId) ? promptTarget : undefined;
  const inlinePin = allowPin && promptPin.status === 'free' && promptPin.canPin && promptQueueTarget
    && agents.promptQueueStatus && agents.changePromptQueue ? () => { promptPins.pin(state, session); } : undefined;
  const showPinBar = promptPin.status === 'pinned' || promptPin.status === 'unavailable' || (!inlinePin && allowPin && promptPin.canPin);


  return <>
    {pinnedDifferent && hasInput && <p className="observe-input-scope-label muted small">{t.observer.inspectedApprovals(session.title || t.chat.untitled)}</p>}
    <ObservedInputCards t={t} sessionId={session.id} />
    {showPinBar && (
      <div className={`observe-prompt-pin${promptPin.status === 'pinned' ? ' pinned' : promptPin.status === 'unavailable' ? ' unavailable' : ''}`} role="region" aria-label={t.observer.promptPinLabel}>
        <div className="observe-prompt-pin-info">
          <Icon name={promptPin.status === 'unavailable' ? 'alert' : 'pin'} />
          {promptPin.status === 'pinned' && promptTarget ? (
            <span>
              <strong>{t.observer.pinnedTo(promptTarget.title || t.chat.untitled, pinnedSourceLabel, pinnedWorkspaceName)}</strong>
              {pinnedDifferent && <span className="muted"> · {t.observer.pinnedDifferentHint}</span>}
            </span>
          ) : promptPin.status === 'unavailable' && activePin ? (
            <span role="status">{t.observer.pinUnavailable(pinnedSourceLabel, pinnedWorkspaceName)}</span>
          ) : (
            <span className="muted">{t.observer.promptPinLabel}</span>
          )}
        </div>
        <div className="observe-prompt-pin-actions">
          {allowPin && promptPin.status === 'free' && promptPin.canPin && (
            <button type="button" className="button small" disabled={disabled} onClick={() => { promptPins.pin(state, session); }}>
              <Icon name="pin" />{t.observer.pinPrompt}
            </button>
          )}
          {onJump && pinnedDifferent && promptTarget && (
            <button type="button" className="button small" onClick={() => onJump(promptTarget.id)}>
              <Icon name="external" />{t.observer.jumpToPinned}
            </button>
          )}
          {(promptPin.status === 'pinned' || promptPin.status === 'unavailable') && activePin && (
            <button type="button" className="button small" onClick={() => { promptPins.unpin(state, activePin.workspaceId); }}>
              <Icon name="close" />{t.observer.unpinPrompt}
            </button>
          )}
        </div>
      </div>
    )}
    {showNativeQueue && <ObservedCodexNativeQueue t={t} agents={agents} session={session} disabled={disabled} />}
    {promptQueueTarget ? (
      <ObservedCodexPromptComposer key={`codex-prompt:${promptQueueTarget.id}`} t={t} agents={agents} session={promptQueueTarget} profileId={state.profile.id} disabled={disabled} onPin={inlinePin} showNativeQueue={false}
        destinations={promptPin.status === 'free' && session.id === promptQueueTarget.id ? destinations : undefined} />
    ) : promptPin.status === 'free' && (
      <>
        {renderFreeFallback?.()}
        {showCopySuggestions && <PromptSuggestions t={t} agents={agents} session={session} disabled={disabled} copyOnly />}
      </>
    )}
  </>;
}
