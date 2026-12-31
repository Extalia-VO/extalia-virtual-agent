import { useLayoutEffect, useRef, useState } from 'react';
import { teamSourceText, validTeamSourceLink, type ObservedCodexNativeQueueStatus, type TeamSourceLink } from '@extalia/platform';
import type { Messages } from '../i18n';
import { submitNativeText, type DirectOutcome, type NativeDestination } from './observeDelivery';
import { validAntigravityQueueText } from './observedCodexNativeQueueModel';
import { CopyButton } from '../ui/CopyButton';

type Cascade = Extract<NativeDestination, { sourceId: 'antigravity' }>;

/** Return the exact CLI line only for an unambiguous, single-line plain objective. */
export function antigravityGoalCommand(objective: string): string | undefined {
  if (!validAntigravityQueueText(objective) || /[\r\n\u2028\u2029\p{Cc}\p{Cf}]/u.test(objective)) return;
  // These first words can be read as command actions instead of goal text.
  if (/^(?:clear|cancel|help|list|show|status|stop)$/iu.test(objective.trim())) return;
  const command = `/goal ${objective}`;
  return new TextEncoder().encode(command).byteLength <= 16 * 1024 ? command : undefined;
}

/** Review a single copy. Native receipt does not change the supervisor's lifecycle. */
export function AntigravityGoalReview({ t, target, current, text, close, snapshot, sessionId, threadId, onFollow }: {
  sessionId?: string; threadId?: string; snapshot?: ObservedCodexNativeQueueStatus; onFollow?(source: TeamSourceLink): void;
  t: Messages; target?: Cascade; current?: NativeDestination; text: string; close(): void;
}) {
  const c = t.observedCodexNativeQueue;
  const [phase, setPhase] = useState<'review' | 'sending' | DirectOutcome>('review');
  const [copied, setCopied] = useState(false);
  const started = useRef(false);
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => { panel.current?.scrollIntoView?.({ block: 'nearest' }); }, []);
  const command = antigravityGoalCommand(text);
  // A copied command or a queue receipt proves nothing about the goal. Use only
  // the current typed record from the original watched conversation.
  const goal = snapshot?.state === 'ready' && snapshot.sessionId === sessionId && snapshot.threadId === threadId
    ? snapshot.goal : undefined;
  const source: TeamSourceLink | undefined = sessionId && threadId && goal?.instanceId && !goal.truncated
    ? { sourceId: 'antigravity', sessionId, threadId, goalId: goal.instanceId } : undefined;
  const verified = validTeamSourceLink(source) && goal?.objective === text;
  const active = verified && goal.status === 'active';
  const offer = phase === 'review' && !active && !copied;
  const matches = !!target && current?.sourceId === 'antigravity' && current.control === target.control
    && current.sessionId === target.sessionId && current.threadId === target.threadId
    && current.revision === target.revision && current.model === target.model;
  // Native delivery remains a plain text queue operation. The stricter CLI
  // command validation controls only the separate copy action.
  const ready = offer && matches && validAntigravityQueueText(text);
  async function send() {
    if (!target || !ready || started.current || document.hidden) return;
    started.current = true;
    setPhase('sending');
    setPhase(await submitNativeText(target, text).catch(() => 'unknown' as const));
  }
  return <section ref={panel} className="observed-codex-native-queue claude-goal-review" aria-label={c.antigravityGoalReviewTitle}>
    <strong>{c.antigravityGoalReviewTitle}{target ? ` · ${target.model}` : ''}</strong>
    {command && offer
      ? <div className="command-line"><code>{command}</code><CopyButton text={command} label={c.antigravityGoalCommandCopy} onCopied={() => setCopied(true)} /></div>
      : <div className="claude-goal-text">{text}</div>}
    {verified && <small role="status">{c.antigravityGoalMatched} · {c.statesGoal[goal.status]}</small>}
    {phase === 'review' && copied && !verified && <small role="status">{c.antigravityGoalWaiting}</small>}
    {phase === 'review' && !verified && goal?.status === 'active' && !goal.truncated && goal.objective !== text
      && <small>{c.antigravityGoalDifferent}</small>}
    {(offer || phase !== 'review') && <small role="status">{target ? phase === 'sending' ? t.observedCodexPrompt.sending
      : phase === 'accepted' ? c.antigravityQueueConfirmed : phase === 'unknown' ? c.directUnknown
        : phase === 'failed' || !matches ? c.directFailed : !ready ? c.antigravityQueueInvalid
          : command ? c.antigravityPlainDelivery : t.observeTeam.antigravityGoalReview : command ? c.antigravityGoalCopyHint : c.antigravityGoalPlainHint}</small>}
    {command && offer && <small>{c.antigravityGoalCopyWarning}</small>}
    <div className="native-sync-actions">
      {active && onFollow && teamSourceText(source, snapshot) && <button type="button" className="button small primary"
        title={c.followTeamHint} onClick={() => onFollow(source)}>{c.followTeam}</button>}
      {copied && !active && phase === 'review' && <button type="button" className="button small"
        onClick={() => setCopied(false)}>{c.antigravityGoalReviewAgain}</button>}
      {offer && !command && !target && <CopyButton text={text} label={t.chat.goalUpdate} />}
      {target && ready && <button type="button" className="button small primary" onClick={() => void send()}>{c.antigravityQueueSend}</button>}
      <button type="button" className="button small" disabled={phase === 'sending'} onClick={close}>{c.claudeDismiss}</button>
    </div>
  </section>;
}
