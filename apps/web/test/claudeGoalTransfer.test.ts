import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { AgentHostApi, ObservedCodexNativeQueueStatus, SessionSummary } from '@extalia/platform';
import { MESSAGES } from '../src/i18n';
import { claudeGoalCommand, matchesClaudeGoal, reviewClaudeGoal, submitClaudeGoal } from '../src/observe/claudeGoalTransfer';
import { ObservedCodexNativeQueueContent } from '../src/observe/ObservedCodexNativeQueue';
import { createCodexNativeQueueControl } from '../src/observe/observedCodexNativeQueueModel';

const id = 'observed', threadId = '11111111-1111-4111-8111-111111111111';
const session = { id, workspaceId: 'project', control: 'observed', observation: { sourceId: 'claude-code', nativeSessionId: threadId,
  watching: true, status: 'watching' } } as SessionSummary;
const request = { objective: 'Check the report', operationId: 'operation' };
const status: ObservedCodexNativeQueueStatus = { sessionId: id, state: 'ready', threadId, items: [] };
const goal = { objective: request.objective, status: 'active' as const };
function setup() {
  const source = structuredClone(status);
  const pairing = { sessionId: id, nativeSessionId: threadId, state: 'ready', family: 'claude', pairingId: 'pair' };
  const route = { route: 'official-cli-resume', evidence: 'official-cli', state: 'ready', limit: 'reviewed-cli-owner',
    capabilities: [{ action: 'start', available: true, capabilityId: 'cap' }] };
  const controls = { sessionId: id, state: 'ready', sourceId: 'claude-code', nativeSessionId: threadId, bindingId: 'binding', routes: [route] };
  const queue = { supported: true, sessionId: id, revision: 'empty', paused: true, items: [] as {state: string}[] };
  const dispatch = vi.fn().mockResolvedValue({ sessionId: id, operationId: request.operationId, state: 'queued', action: 'start', route: route.route });
  const api = { observedCliResumeStatus: async () => pairing, observedControlStatus: async () => controls,
    promptQueueStatus: async () => queue, observedNativeQueueStatus: async () => source, dispatchObservedControl: dispatch } as unknown as AgentHostApi;
  return { source, pairing, route, controls, queue, dispatch, api };
}
it('requires an explicit command review and a matching source objective to confirm the write', async () => {
  const { api, dispatch } = setup();
  const review = await reviewClaudeGoal(api, session, request);
  expect(dispatch).not.toHaveBeenCalled();
  expect(await submitClaudeGoal(api, session, request, review!, () => true)).toBe('queued');
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(id, { capabilityId: 'cap', operationId: request.operationId, text: '/goal Check the report' });
  expect(matchesClaudeGoal(request, status)).toBe(false);
  expect(matchesClaudeGoal(request, { ...status, goal })).toBe(true);
  expect(matchesClaudeGoal(request, { ...status, goal: { ...goal, truncated: true } })).toBe(false);
  expect(matchesClaudeGoal(request, { ...status, goal, state: 'private' })).toBe(false);
});
it('does not overwrite an active goal or parse a team goal as a clear command', async () => {
  const { api, source } = setup();
  source.goal = goal;
  const clear = { ...request, clear: true };
  expect(await reviewClaudeGoal(api, session, request)).toBeUndefined();
  expect((await reviewClaudeGoal(api, session, clear))?.command).toBe('/goal clear');
  expect(await reviewClaudeGoal(api, session, { ...clear, objective: 'Another' })).toBeUndefined();
  expect(matchesClaudeGoal(clear, status)).toBe(false);
  expect(matchesClaudeGoal(clear, { ...status, goal: null })).toBe(true);
  for (const objective of ['  clear ', 'CLEAR', '', 't\0', '界'.repeat(6000)]) expect(claudeGoalCommand({ ...request, objective })).toBeUndefined();
});
it.each(['binding', 'capability', 'visibility', 'pairing', 'session', 'pending', 'source', 'working', 'authority', 'cooperative', 'revision', 'unknown journal'])(
  'rejects a change in %s between review and confirmation', async kind => {
    const f = setup();
    const review = await reviewClaudeGoal(f.api, session, request);
    expect(review).toBeDefined();
    if (kind === 'binding') f.controls.bindingId = 'other';
    if (kind === 'capability') f.route.capabilities[0]!.capabilityId = 'other';
    if (kind === 'pairing') f.pairing.pairingId = 'other';
    if (kind === 'session') f.source.threadId = 'other';
    if (kind === 'pending') f.queue.items.push({ state: 'pending' });
    if (kind === 'source') f.source.items.push({ id: 'item', text: 'Earlier', nonTextItems: 0 });
    if (kind === 'working') f.pairing.state = 'running';
    if (kind === 'authority') f.controls.nativeSessionId = 'other';
    if (kind === 'cooperative') f.route.route = 'cooperative-inbox';
    if (kind === 'unknown journal') f.source.queueUnavailable = true;
    if (kind === 'revision') f.queue.revision = 'new';
    const current = vi.fn().mockReturnValueOnce(true).mockReturnValue(kind !== 'visibility');
    expect(await submitClaudeGoal(f.api, session, request, review!, current)).toBe('rejected');
    expect(f.dispatch).not.toHaveBeenCalled();
  });
it('never falls back to another route after losing a receipt', async () => {
  const f = setup();
  const review = await reviewClaudeGoal(f.api, session, request);
  f.dispatch.mockRejectedValueOnce(new Error('offline'));
  expect(await submitClaudeGoal(f.api, session, request, review!, () => true)).toBe('unknown');
  expect(f.dispatch).toHaveBeenCalledTimes(1);
});
it('renders a Claude-only goal with supervisor review, without the Codex editor', () => {
  const { api } = setup(), t = MESSAGES.id;
  const control = createCodexNativeQueueControl(api, id, threadId, 'claude-code');
  const html = renderToStaticMarkup(createElement(ObservedCodexNativeQueueContent, { t, control, sourceLabel: 'Claude Code',
    view: { phase: 'ready', status: { ...status, goal }, refreshing: false }, onTeamGoal: vi.fn(), onClearClaudeGoal: vi.fn() }));
  expect(html).toContain(request.objective);
  expect(html).toContain(t.observedCodexNativeQueue.reviewTeam);
  expect(html).toContain(t.observedCodexNativeQueue.claudeClearReview);
  expect(html).not.toContain('Codex');
});
