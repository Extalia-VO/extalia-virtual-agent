import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentHostApi, ObservedCodexNativeQueueStatus, SessionSummary } from '@extalia/platform';
import type { Messages } from '../i18n';
import { ObservedCliResumeSetup, observedCliResumeSupported } from './ObservedCliResumeSetup';
import { CopyButton } from '../ui/CopyButton';
import { claudeGoalCommand, matchesClaudeGoal, reviewClaudeGoal, submitClaudeGoal, type ClaudeGoalRequest, type ClaudeGoalReview } from './claudeGoalTransfer';

export function ClaudeGoalPanel({ agents, t, session, request, status, close }: {
  agents: AgentHostApi; t: Messages; session: SessionSummary; request: ClaudeGoalRequest;
  status?: ObservedCodexNativeQueueStatus; close(): void;
}) {
  const c = t.observedCodexNativeQueue;
  const [attempt, setAttempt] = useState(0);
  const [review, setReview] = useState<ClaudeGoalReview>();
  const [phase, setPhase] = useState<'checking' | 'ready' | 'unavailable' | 'sending' | 'queued' | 'rejected' | 'unknown'>('checking');
  const live = useRef<symbol | undefined>(undefined), sent = useRef(false);
  const command = claudeGoalCommand(request);
  const ready = !session.running && !session.pendingApprovalId;
  useLayoutEffect(() => {
    live.current = ready ? Symbol() : undefined;
    return () => { live.current = undefined; };
  }, [agents, ready]);
  useEffect(() => {
    let active = true;
    if (sent.current) return;
    void reviewClaudeGoal(agents, session, request).catch(() => undefined).then(result => {
      if (active && !sent.current) { setReview(result); setPhase(result ? 'ready' : 'unavailable'); }
    });
    return () => { active = false; };
    // The parent keys the panel by source, workspace and request. Transcript updates must not reauthorize it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, request.operationId, attempt, ready]);
  const matches = status?.threadId === session.observation?.nativeSessionId && matchesClaudeGoal(request, status);
  async function send() {
    const ticket = live.current;
    if (!ticket || !ready || sent.current || !review || phase !== 'ready') return;
    sent.current = true; setPhase('sending');
    const outcome = await submitClaudeGoal(agents, session, request, review, () => live.current === ticket && !document.hidden);
    setPhase(outcome);
  }
  const message = matches ? (request.clear ? c.claudeCleared : c.claudeMatched)
    : phase === 'ready' && ready ? (request.clear ? c.claudeClearHint : c.claudeRunHint)
      : phase === 'checking' ? c.refreshing : phase === 'sending' ? t.observedCodexPrompt.sending
        : phase === 'queued' ? c.claudeWaiting : phase === 'unknown' ? c.directUnknown
          : phase === 'rejected' ? c.changedTarget : c.claudeUnavailable;
  return <section className="observed-codex-native-queue claude-goal-review" aria-label={c.claudeReview}>
    <strong>{c.claudeReview}</strong>
    <p className="claude-goal-text">{request.objective}</p>
    <p role="status">{message}</p>
    {!matches && phase === 'unavailable' && command && observedCliResumeSupported(agents) &&
      <ObservedCliResumeSetup agents={agents} t={t.observedCliResume} sessionId={session.id}
        sourceKey={JSON.stringify([session.workspaceId, session.observation?.nativeSessionId])}
        onChanged={() => setAttempt(value => value + 1)} />}
    <div className="native-sync-actions">
      {!matches && phase === 'unavailable' && command &&
        <button type="button" disabled={!ready} onClick={() => setAttempt(value => value + 1)}>{c.refresh}</button>}
      {!matches && phase === 'ready' && ready && <button type="button" onClick={() => void send()}>
        {request.clear ? c.claudeClear : c.claudeRun}
      </button>}
      {!matches && command && !request.clear && phase === 'unavailable' && <CopyButton text={command} label="/goal" />}
      <button type="button" onClick={close} disabled={phase === 'sending'}>{c.claudeDismiss}</button>
    </div>
  </section>;
}
