import { useEffect, useState } from 'react';
import type { AgentHostApi, PromptQueueStatus, SessionSummary } from '@extalia/platform';
import { hasQueuedFileTag } from '../chat/promptQueueModel';

export interface ClaudeQueueGrant {
  sessionId: string;
  threadId: string;
  pairingId: string;
  bindingId: string;
  capabilityId: string;
  running: boolean;
  dispatch: NonNullable<AgentHostApi['dispatchObservedControl']>;
}

export function canUseClaudeQueue(session: SessionSummary, queue?: PromptQueueStatus) {
  return session.control === 'observed' && session.observation?.sourceId === 'claude-code'
    && session.observation.watching && session.observation.status === 'watching' && !session.pendingApprovalId
    && !!queue?.supported && queue.sessionId === session.id && !queue.problem && !!queue.revision
    && (!queue.paused || !queue.items.length) && queue.items.every(item => item.state === 'sent');
}

export function validClaudeQueueText(text: string) {
  return !!text.trim() && !/^\s*[/!]/u.test(text) && !hasQueuedFileTag(text) && !text.includes('\0')
    && text.length <= 16_000 && new TextEncoder().encode(text).byteLength <= 16 * 1024;
}

export async function readClaudeQueueGrant(api: AgentHostApi, sessionId: string, threadId: string): Promise<ClaudeQueueGrant | undefined> {
  const dispatch = api.dispatchObservedControl;
  if (!threadId || !api.observedCliResumeStatus || !api.observedControlStatus || !dispatch) return;
  const cli = await api.observedCliResumeStatus(sessionId);
  if (cli.sessionId !== sessionId || cli.nativeSessionId !== threadId || cli.family !== 'claude' || !cli.pairingId
    || cli.claudeQueueEnabled !== true || (cli.state !== 'running' && cli.state !== 'ready')) return;
  const status = await api.observedControlStatus(sessionId);
  if (status.sessionId !== sessionId || status.sourceId !== 'claude-code' || status.nativeSessionId !== threadId
    || !status.bindingId || status.state !== 'ready') return;
  const route = status.routes.find(row => row.route === 'official-cli-resume' && row.state === 'ready'
    && row.limit === 'reviewed-cli-owner' && row.evidence === 'official-cli');
  const capabilityId = route?.capabilities.find(row => row.action === 'queue' && row.available)?.capabilityId;
  if (!capabilityId) return;
  return { sessionId, threadId, dispatch, pairingId: cli.pairingId, bindingId: status.bindingId, capabilityId, running: cli.state === 'running' };
}

/** The user explicitly chooses this route. Never fall back to an inbox or a one-shot command. */
export async function submitClaudeQueue(api: AgentHostApi, session: SessionSummary, grant: ClaudeQueueGrant, text: string,
  revision: string, current: () => boolean): Promise<'accepted' | 'failed' | 'unknown'> {
  let sent = false;
  try {
    if (!validClaudeQueueText(text) || !current() || !api.promptQueueStatus || grant.sessionId !== session.id
      || grant.threadId !== session.observation?.nativeSessionId) return 'failed';
    const [queue, latest] = await Promise.all([api.promptQueueStatus(session.id), readClaudeQueueGrant(api, session.id, grant.threadId)]);
    if (!current() || !canUseClaudeQueue(session, queue) || queue.revision !== revision || !latest
      || latest.pairingId !== grant.pairingId || latest.capabilityId !== grant.capabilityId || latest.bindingId !== grant.bindingId
      || latest.running !== grant.running || latest.dispatch !== grant.dispatch || api.dispatchObservedControl !== grant.dispatch) return 'failed';
    const operationId = crypto.randomUUID();
    sent = true;
    const receipt = await grant.dispatch.call(api, session.id, { operationId, capabilityId: grant.capabilityId, text });
    if (receipt.sessionId !== session.id || receipt.operationId !== operationId) return 'unknown';
    if (receipt.state === 'rejected') return 'failed';
    return receipt.route === 'official-cli-resume' && receipt.action === 'queue' && receipt.state === 'queued'
      && !!receipt.messageId ? 'accepted' : 'unknown';
  } catch { return sent ? 'unknown' : 'failed'; }
}

/** Only poll a selected, visible route. Do not create an inbox while checking for an unpaired CLI. */
export function useClaudeQueueGrant(agents: AgentHostApi, session: SessionSummary, scope?: string) {
  const id = session.id, thread = session.observation?.nativeSessionId;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ agents: AgentHostApi; scope: string; grant?: ClaudeQueueGrant }>();
  useEffect(() => {
    if (!scope || !thread) return;
    let live = true, pending = false;
    const check = async () => {
      if (!live || pending || document.hidden) return;
      pending = true;
      const grant = await readClaudeQueueGrant(agents, id, thread).catch(() => undefined);
      pending = false;
      if (live) setState({ agents, scope, grant });
    };
    void check();
    const timer = setInterval(check, 3000);
    document.addEventListener('visibilitychange', check);
    return () => { live = false; clearInterval(timer); document.removeEventListener('visibilitychange', check); };
  }, [agents, id, thread, scope, attempt]);
  const value = scope && state?.scope === scope && state.agents === agents ? state : undefined;
  return { grant: value?.grant, checking: !!scope && !value, refresh: () => setAttempt(n => n + 1) };
}
