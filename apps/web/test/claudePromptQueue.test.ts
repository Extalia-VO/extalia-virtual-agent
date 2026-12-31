import { expect, it, vi } from 'vitest';
import type { AgentHostApi, SessionSummary } from '@extalia/platform';
import { readClaudeQueueGrant, submitClaudeQueue, validClaudeQueueText } from '../src/observe/claudePromptQueue';

const id = 'observed', threadId = '11111111-1111-4111-8111-111111111111';
const session = { id, workspaceId: 'project', control: 'observed', observation: { sourceId: 'claude-code', nativeSessionId: threadId,
  watching: true, status: 'watching' } } as SessionSummary;

function setup() {
  const pairing = { sessionId: id, nativeSessionId: threadId, state: 'ready', family: 'claude', pairingId: 'pair', claudeQueueEnabled: true };
  const route = { route: 'official-cli-resume', evidence: 'official-cli', state: 'ready', limit: 'reviewed-cli-owner',
    capabilities: [{ action: 'queue', available: true, capabilityId: 'cap' }] };
  const controls = { sessionId: id, state: 'ready', sourceId: 'claude-code', nativeSessionId: threadId, bindingId: 'binding', routes: [route] };
  const queue = { supported: true, sessionId: id, revision: 'empty', paused: true, items: [] as {state: string}[] };
  const receipt = { sessionId: id, state: 'queued', messageId: 'message', action: 'queue', route: route.route };
  const dispatch = vi.fn(async (_: string, input: { operationId: string }) => ({ operationId: input.operationId, ...receipt }));
  const api = { observedCliResumeStatus: async () => pairing, observedControlStatus: async () => controls,
    promptQueueStatus: async () => queue, dispatchObservedControl: dispatch } as unknown as AgentHostApi;
  return { pairing, route, controls, queue, dispatch, api, receipt };
}

it.each(['ready', 'running'])('admits plain text to the explicitly paired %s CLI only', async state => {
  const { api, pairing, dispatch } = setup();
  pairing.state = state;
  const grant = await readClaudeQueueGrant(api, id, threadId);
  expect(grant?.running).toBe(state === 'running');
  expect(await submitClaudeQueue(api, session, grant!, 'Check the report', 'empty', () => true)).toBe('accepted');
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(id, { capabilityId: 'cap', operationId: expect.any(String), text: 'Check the report' });
});

it.each(['pairing', 'binding', 'route', 'permission', 'scope', 'capability', 'earlier', 'revision', 'hidden', 'owner', 'old grant'])(
  'does not issue a command when %s changes', async kind => {
    const f = setup();
    const grant = await readClaudeQueueGrant(f.api, id, threadId);
    if (kind === 'pairing') f.pairing.pairingId = 'other';
    if (kind === 'binding') f.controls.bindingId = 'other';
    if (kind === 'route') f.route.route = 'cooperative-inbox';
    if (kind === 'permission') f.pairing.claudeQueueEnabled = false;
    if (kind === 'scope') f.controls.nativeSessionId = 'other';
    if (kind === 'capability') f.route.capabilities[0]!.available = false;
    if (kind === 'earlier') f.queue.items.push({ state: 'pending' });
    if (kind === 'revision') f.queue.revision = 'new';
    if (kind === 'owner') f.pairing.state = 'running';
    if (kind === 'old grant') f.route.capabilities[0]!.action = 'start';
    expect(await submitClaudeQueue(f.api, session, grant!, 'Check', 'empty', () => kind !== 'hidden')).toBe('failed');
    expect(f.dispatch).not.toHaveBeenCalled();
  });

it.each(['', '   ', ' /goal clear', '\n!command', 'bad\0text', '語'.repeat(6000)])('refuses command or invalid text %#', text => {
  expect(validClaudeQueueText(text)).toBe(false);
});

it.each(['route', 'message', 'session', 'error'])('preserves uncertain drafts without replay on a %s mismatch', async kind => {
  const f = setup();
  const grant = await readClaudeQueueGrant(f.api, id, threadId);
  if (kind === 'route') f.receipt.route = 'cooperative-inbox';
  if (kind === 'session') f.receipt.sessionId = 'other';
  if (kind === 'message') f.receipt.messageId = '';
  if (kind === 'error') f.dispatch.mockRejectedValueOnce(new Error('disconnected'));
  expect(await submitClaudeQueue(f.api, session, grant!, 'Check', 'empty', () => true)).toBe('unknown');
  expect(f.dispatch).toHaveBeenCalledTimes(1);
});
