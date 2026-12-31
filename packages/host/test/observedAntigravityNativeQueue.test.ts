import { describe, expect, it, vi } from 'vitest';
import { linkedPromptMissing, type TeamQueuedGoal } from '@extalia/platform';
import { AntigravityNativeQueue, antigravityDaemonKey, readAntigravityNativeQueue } from '../src/observedAntigravityNativeQueue.js';

const sessionId = 'extalia-session';
const nativeSessionId = '11111111-1111-4111-8111-111111111111';
const daemon = { lsAddress: 'localhost:4402', csrfToken: 'test-csrf' };
const unavailable = { sessionId, state: 'unavailable', items: [] };
const snapshot = (trajectory: Record<string, unknown>) => ({ trajectory: { cascadeId: nativeSessionId, ...trajectory } });
const step = (status: string, clientMessageId: string, text: string) => ({
  type: 'CORTEX_STEP_TYPE_USER_INPUT', status: `CORTEX_STEP_STATUS_${status}`, userInput: { clientMessageId, text },
});

function read(payload: unknown) {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json(payload));
  return readAntigravityNativeQueue({ sessionId, nativeSessionId, canRead: () => true, daemons: [daemon], fetchFn });
}

it.each([
  ['missing trajectory', {}],
  ['missing cascade ID', { trajectory: { queuedMessages: ['Unbound text'] } }],
  ['different cascade', snapshot({ cascadeId: 'other-cascade', queuedMessages: ['Other conversation'] })],
  ['contradictory cascade identity', { ...snapshot({ queuedMessages: [] }), cascadeId: 'other-cascade' }],
  ['absent queue data', snapshot({ steps: [] })],
  ['only historical steps', snapshot({ steps: [step('DONE', 'finished', 'An old prompt')] })],
  ['malformed queue list', snapshot({ queuedMessages: {} })],
  ['malformed queue item', snapshot({ queuedMessages: ['Valid entry', null] })],
  ['malformed item text', snapshot({ queuedUserInputs: [{ items: [{ text: 5 }] }] })],
  ['malformed steps', snapshot({ steps: [null] })],
])('reports unavailable for %s', async (_name, payload) => {
  expect(await read(payload)).toEqual(unavailable);
});

it('reports an explicit empty list even when historical steps still claim to be waiting', async () => {
  expect(await read(snapshot({ queuedMessages: [], steps: [step('WAITING', 'stale', 'Old waiting prompt')] })))
    .toMatchObject({ sessionId, threadId: nativeSessionId, state: 'ready', items: [], antigravityQueueComplete: true });
});

const reviewedPrompt: TeamQueuedGoal = { id: 'team-row', goal: 'Original prompt',
  source: { sourceId: 'antigravity', sessionId, threadId: nativeSessionId, itemId: 'original' },
  supervisor: { id: 'supervisor', model: 'local-medium' }, workers: [] };

it('verifies absence against a complete identified list and detects a replacement ID with the same text', async () => {
  const neighbor = await read(snapshot({ queuedMessages: [{ id: 'neighbor', text: 'Another pending prompt' }] }));
  expect(neighbor.antigravityQueueComplete).toBe(true);
  expect(linkedPromptMissing(reviewedPrompt, neighbor)).toBe(true);
  const sameText = await read(snapshot({ queuedMessages: [{ id: 'replacement', text: 'Original prompt' }] }));
  expect(sameText.antigravityQueueComplete).toBe(true);
  expect(linkedPromptMissing(reviewedPrompt, sameText)).toBe(false);
});

it.each([
  ['steps alone', { steps: [step('WAITING', 'neighbor', 'Only a visible step')] }],
  ['positional messages', { queuedMessages: ['No stable ID'] }],
  ['duplicate native IDs', { queuedMessages: [{ id: 'neighbor', text: 'One' }, { id: 'neighbor', text: 'Two' }] }],
  ['duplicate native IDs across lists', { queuedMessages: [{ id: 'neighbor', text: 'One' }],
    queuedUserInputs: [{ id: 'neighbor', text: 'Two' }] }],
  ['conflicting ID aliases', { queuedMessages: [{ clientMessageId: 'neighbor', id: 'original', text: 'Edited text' }] }],
  ['clipped provider rows', { queuedMessages: [{ id: 'neighbor', text: 'First part', truncated: true }] }],
  ['conflicting projected content', { queuedMessages: [{ id: 'neighbor', text: 'One', userResponse: 'Two' }] }],
  ['conflicting explicit rows and history', { queuedMessages: [{ id: 'original', text: 'Edited text' }],
    steps: [step('DONE', 'original', 'Old text')] }],
])('leaves %s visible without evidence of absence', async (_name, trajectory) => {
  const status = await read(snapshot(trajectory));
  expect(status.state).toBe('ready');
  expect(status.antigravityQueueComplete).toBeUndefined();
  expect(linkedPromptMissing(reviewedPrompt, status)).toBe(false);
});

it('keeps native queued inputs in their reported order and suppresses consumed messages', async () => {
  const result = await read(snapshot({
    queuedMessages: ['First queued message', { clientMessageId: 'finished', text: 'Finished prompt' }, { id: 'active', text: 'Running prompt' }],
    queuedUserInputs: ['Second queued message', { messageId: 'last', items: [{ text: 'Third queued message' }, { media: {} }] }],
    steps: [step('COMPLETED', 'finished', 'Finished prompt'), step('RUNNING', 'active', 'Running prompt')],
  }));
  expect(result).toMatchObject({ state: 'ready', items: [
    { text: 'First queued message', nonTextItems: 0 },
    { text: 'Second queued message', nonTextItems: 0 },
    { id: 'last', text: 'Third queued message', nonTextItems: 1 },
  ] });
});

it('recognizes explicit waiting steps and omits unclassified trailing text', async () => {
  const result = await read({ status: 'CASCADE_RUN_STATUS_RUNNING', ...snapshot({ steps: [
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_RUNNING' },
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { text: 'Unclassified prompt' } },
    step('WAITING', 'pending', 'Explicit waiting prompt'),
    step('PENDING', 'finished', 'Previously pending prompt'),
    step('DONE', 'finished', 'Completed prompt'),
  ] }) });
  expect(result).toMatchObject({ state: 'ready', items: [{ id: 'pending', text: 'Explicit waiting prompt' }] });
});

it('refuses redirected data and never sends a native credential to an off-device endpoint', async () => {
  const redirected = Response.json(snapshot({ queuedMessages: ['Untrusted prompt'] }));
  Object.defineProperty(redirected, 'redirected', { value: true });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(redirected);
  await expect(readAntigravityNativeQueue({ sessionId, nativeSessionId, canRead: () => true,
    daemons: [{ lsAddress: 'example.com:4402', csrfToken: 'test-csrf' }, daemon], fetchFn,
  })).resolves.toEqual(unavailable);
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
    'http://localhost:4402/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory',
    expect.objectContaining({ redirect: 'error', body: JSON.stringify({ cascadeId: nativeSessionId }) }),
  );
});

type SentInput = { clientMessageId: string; items: [{ text: string }] };

function directFixture(echoSubmission = false) {
  const owner = new AntigravityNativeQueue();
  const model = { modelId: 'local-medium', planModel: 'PLAN', daemonKey: antigravityDaemonKey(daemon), revision: 1 };
  const operationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const text = 'Review the queue';
  const state = { quota: 1, trajectoryId: 'current', workspaceUri: 'file:///project/subfolder' as string | undefined,
    authorized: true, sent: 0, after: {} as Record<string, unknown>, onSend: (_message: SentInput) => {} };
  const scope = { sessionId, nativeSessionId, model, boundary: 'local', workspaceUri: state.workspaceUri,
    canRead: () => state.authorized, canSend: () => state.authorized, daemons: [daemon],
    fetchFn: vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/GetCascadeModelConfigData')) return Response.json({ clientModelConfigs: [{
        modelId: model.modelId, modelOrAlias: { model: model.planModel }, quotaInfo: { remainingFraction: state.quota },
      }] });
      if (String(url).endsWith('/SendUserCascadeMessage')) {
        state.sent++;
        const message = JSON.parse(String(init?.body)) as SentInput;
        if (echoSubmission) {
          state.after = { steps: [step('DONE', message.clientMessageId, message.items[0].text)] };
        }
        state.onSend(message);
        throw new Error('The transport closed after submission');
      }
      return Response.json({ status: 'CASCADE_RUN_STATUS_RUNNING', ...snapshot({
        trajectoryId: state.trajectoryId, metadata: state.workspaceUri ? { workspaceUris: [state.workspaceUri] } : {},
        ...state.sent ? state.after : { queuedMessages: [] },
      }) });
    }) };
  const submit = (revision: string) => owner.enqueue(scope, { revision, text, operationId });
  return { owner, scope, state, operationId, text, submit };
}

it.each([true, false])('checks exact Antigravity Team handoff receipts after a lost response (echo %s)', async echo => {
  const { owner, scope, state, text } = directFixture(echo);
  const grant = (await owner.status(scope)).antigravityEnqueue!;
  const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: grant.model };
  expect(await owner.handoff(scope, { ...target, model: 'other' }, text, grant.revision, () => true)).toBe('changed');
  expect(await owner.handoff(scope, { ...target, threadId: 'other' }, text, grant.revision, () => true)).toBe('changed');
  expect(await owner.handoff(scope, target, text, grant.revision, () => false)).toBe('changed');
  expect(state.sent).toBe(0);
  const pending = vi.fn();
  expect(await owner.handoff(scope, target, text, grant.revision, () => true, pending)).toBe(echo ? 'confirmed' : 'unknown');
  expect(pending).not.toHaveBeenCalled();
  expect(state.sent).toBe(1);
});

const queueRowId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('reviewed Team prompt synchronization with Antigravity', () => {
  const secondOperationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  it.each(['same route', 'daemon', 'model revision', 'trajectory', 'workspace'] as const)(
    'checks a fresh grant for each append after %s', async mode => {
      const { owner, scope, state, operationId, text } = directFixture();
      const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: scope.model.modelId };
      const pending: SentInput[] = [];
      state.onSend = message => {
        pending.push(message);
        state.after = { queuedMessages: pending.map(({ clientMessageId, items }) => ({ id: clientMessageId, clientMessageId, items })) };
      };
      const first = (await owner.status(scope)).antigravityEnqueue!;
      const send = await owner.prepareTeamPromptSync(scope, target, first.revision, () => true);
      expect(send).toBeTypeOf('function');
      await expect(send!(text, first.revision, () => true, operationId)).resolves.toEqual({ outcome: 'confirmed', nativeItemId: operationId });
      if (mode === 'daemon') {
        const replacement = { lsAddress: 'localhost:4403', csrfToken: 'replacement-csrf' };
        scope.daemons = [replacement];
        scope.model.daemonKey = antigravityDaemonKey(replacement);
      }
      if (mode === 'model revision') scope.model.revision++;
      if (mode === 'trajectory') state.trajectoryId = 'replacement';
      if (mode === 'workspace') state.workspaceUri = scope.workspaceUri = 'file:///other-project';
      const second = (await owner.status(scope)).antigravityEnqueue!;
      expect(second.revision).not.toBe(first.revision);
      await expect(send!('Next prompt', second.revision, () => true, secondOperationId)).resolves.toEqual(mode === 'same route'
        ? { outcome: 'confirmed', nativeItemId: secondOperationId } : 'changed');
      expect(pending.map(row => row.clientMessageId)).toEqual(mode === 'same route' ? [operationId, secondOperationId] : [operationId]);
    });

  it('requires the initial reviewed grant and keeps consumed delivery unconfirmed', async () => {
    const { owner, scope, state, operationId, text } = directFixture(true);
    const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: scope.model.modelId };
    const grant = (await owner.status(scope)).antigravityEnqueue!;
    await expect(owner.prepareTeamPromptSync(scope, target, '0'.repeat(64), () => true)).resolves.toBeUndefined();
    const send = await owner.prepareTeamPromptSync(scope, target, grant.revision, () => true);
    await expect(send!(text, grant.revision, () => true, operationId)).resolves.toBe('unknown');
    await expect(send!('Next prompt', grant.revision, () => true, secondOperationId)).resolves.toBe('changed');
    expect(state.sent).toBe(1);
  });
});

it('recovers a late pending handoff using the retained operation ID after the owner restarts', async () => {
  const { owner, scope, state, text, operationId } = directFixture();
  const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: scope.model.modelId };
  const grant = (await owner.status(scope)).antigravityEnqueue!;
  const current = () => true;
  const pending = vi.fn();
  let submission: SentInput | undefined;
  state.onSend = message => { submission = message; };
  expect(await owner.handoff(scope, target, text, grant.revision, current, pending, 'invalid')).toBe('changed');
  expect(state.sent).toBe(0);
  expect(await owner.handoff(scope, target, text, grant.revision, current, pending, operationId)).toBe('unknown');
  expect(submission).toEqual(expect.objectContaining({ clientMessageId: operationId, items: [{ text }] }));
  expect(pending).not.toHaveBeenCalled();

  const restarted = new AntigravityNativeQueue();
  scope.fetchFn.mockClear();
  expect(await restarted.pendingTeamHandoff(scope, target, text, operationId, current)).toBeUndefined();
  state.after = { queuedMessages: [{ id: queueRowId, clientMessageId: operationId, items: [{ text }] }] };
  expect(await restarted.pendingTeamHandoff(scope, target, text, operationId, current)).toBe(operationId);
  expect(state.sent).toBe(1);
  expect(scope.fetchFn.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual([
    'GetCascadeTrajectory', 'StreamAgentStateUpdates', 'GetCascadeTrajectory', 'StreamAgentStateUpdates',
  ]);
});

it.each([
  'positional row', 'different text', 'duplicate tag', 'alias collision', 'mixed row', 'hidden row',
  'past delivery', 'history conflict', 'historical envelope alias', 'no trajectory ID', 'different workspace', 'different owner', 'different model',
  'no selected model', 'changed session', 'scope revoked',
] as const)('keeps an unresolved handoff when the fresh Antigravity evidence reports %s', async kind => {
  const { owner, scope, state, text, operationId } = directFixture();
  const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: scope.model.modelId };
  const row = { id: queueRowId, clientMessageId: operationId, items: [{ text }] };
  state.sent = 1;
  state.after = { queuedMessages: [row] };
  const checked: Parameters<typeof owner.pendingTeamHandoff>[0] = { ...scope };
  if (kind === 'positional row') state.after.queuedMessages = [text];
  if (kind === 'different text') state.after.queuedMessages = [{ ...row, items: [{ text: 'Other text' }] }];
  if (kind === 'duplicate tag') state.after.queuedMessages = [row, { ...row, id: 'other-row' }];
  if (kind === 'alias collision') state.after.queuedMessages = [row, { messageId: queueRowId, text: 'Another prompt' }];
  if (kind === 'mixed row') state.after.queuedMessages = [{ ...row, items: [{ text, image: {} }] }];
  if (kind === 'hidden row') state.after.queuedMessages = [{ ...row, hideFromUser: true }];
  if (kind === 'past delivery') state.after = { queuedMessages: [], steps: [step('DONE', operationId, text)] };
  if (kind === 'history conflict') state.after.steps = [step('WAITING', queueRowId, text)];
  if (kind === 'historical envelope alias') state.after.steps = [{ ...step('DONE', 'past', text), metadata: { envelopeId: queueRowId } }];
  if (kind === 'no trajectory ID') state.after.trajectoryId = undefined;
  if (kind === 'different workspace') state.workspaceUri = 'file:///different';
  if (kind === 'different owner') checked.model = { ...scope.model, daemonKey: 'other-daemon' };
  if (kind === 'different model') target.model = 'other-model';
  if (kind === 'no selected model') checked.model = undefined;
  if (kind === 'changed session') target.threadId = 'other-session';
  if (kind === 'scope revoked') {
    const fetchFn = scope.fetchFn.getMockImplementation()!;
    scope.fetchFn.mockImplementation(async (url, init) => {
      const response = await fetchFn(url, init);
      state.authorized = false;
      return response;
    });
  }

  expect(await owner.pendingTeamHandoff(checked, target, text, operationId, () => true)).toBeUndefined();
  expect(scope.fetchFn.mock.calls.every(([url]) => /\/(GetCascadeTrajectory|StreamAgentStateUpdates)$/.test(String(url)))).toBe(true);
  expect(state.sent).toBe(1);
});

it('reports the projected receipt item even when the native row carries a distinct UUID', async () => {
  const { owner, scope, state, text } = directFixture();
  state.onSend = ({ clientMessageId, items }) => {
    state.after = { queuedMessages: [{ id: queueRowId, clientMessageId, items }] };
  };
  const grant = (await owner.status(scope)).antigravityEnqueue!;
  const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: grant.model };
  const pending = vi.fn();
  scope.fetchFn.mockClear();

  expect(await owner.handoff(scope, target, text, grant.revision, () => true, pending)).toBe('confirmed');
  expect(scope.fetchFn.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual([
    'GetCascadeTrajectory', 'StreamAgentStateUpdates', 'GetCascadeModelConfigData', 'GetCascadeTrajectory',
    'SendUserCascadeMessage', 'GetCascadeTrajectory',
  ]);
  const [item] = (await owner.status(scope)).items;
  const [row] = state.after.queuedMessages as { clientMessageId: string }[];
  expect(item).toMatchObject({ id: row!.clientMessageId, text });
  expect(item?.id).not.toBe(queueRowId);
  expect(pending).toHaveBeenCalledExactlyOnceWith(item?.id);
});

it.each([
  ['duplicate receipt', 'confirmed'], ['row ID collision', 'confirmed'], ['historical item', 'confirmed'],
  ['consumed row UUID', 'confirmed'], ['positional row', 'confirmed'], ['conflicting text', 'confirmed'],
  ['unrecognized state', 'unknown'], ['media', 'unknown'], ['truncated row', 'confirmed'],
  ['changed trajectory', 'unknown'], ['scope revoked', 'unknown'],
] as const)('does not report a pending identity after %s', async (kind, outcome) => {
  const { owner, scope, state, text } = directFixture();
  let current = true;
  state.onSend = ({ clientMessageId, items }) => {
    const row = { id: queueRowId, clientMessageId, items };
    state.after = { queuedMessages: [row] };
    if (kind === 'duplicate receipt') state.after.queuedMessages = [row, { ...row, id: 'other-row' }];
    if (kind === 'row ID collision') state.after.queuedMessages = [row, { id: queueRowId, text: 'Another prompt' }];
    if (kind === 'historical item') state.after.steps = [step('WAITING', clientMessageId, text)];
    if (kind === 'consumed row UUID') state.after.steps = [step('DONE', queueRowId, text)];
    if (kind === 'positional row') state.after = { queuedMessages: [text], steps: [step('DONE', clientMessageId, text)] };
    if (kind === 'conflicting text') state.after.queuedMessages = [{ ...row, userResponse: 'Another prompt' }];
    if (kind === 'unrecognized state') state.after.queuedMessages = [{ ...row, status: 'OTHER' }];
    if (kind === 'media') state.after.queuedMessages = [{ ...row, images: [{}] }];
    if (kind === 'truncated row') state.after.queuedMessages = [{ ...row, truncated: true }];
    if (kind === 'changed trajectory') state.after.trajectoryId = 'replacement';
    if (kind === 'scope revoked') current = false;
  };
  const grant = (await owner.status(scope)).antigravityEnqueue!;
  const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: grant.model };
  const pending = vi.fn();
  expect(await owner.handoff(scope, target, text, grant.revision, () => current, pending)).toBe(outcome);
  expect(state.sent).toBe(1);
  expect(pending).not.toHaveBeenCalled();
});

it('requires the same trajectory, project path and available model at dispatch', async () => {
  const { owner, scope, state, submit } = directFixture();
  const grant = (await owner.status(scope)).antigravityEnqueue!;
  state.workspaceUri = undefined;
  expect((await owner.status(scope)).antigravityEnqueue).toBeUndefined();
  state.workspaceUri = 'file:///other';
  expect((await submit(grant.revision)).outcome).toBe('changed');
  state.workspaceUri = scope.workspaceUri;
  state.trajectoryId = 'different';
  expect((await submit(grant.revision)).outcome).toBe('changed');
  state.trajectoryId = 'current';
  state.quota = 0;
  expect((await submit(grant.revision)).outcome).toBe('changed');
  expect(state.sent).toBe(0);
});

it('recognizes a consumed message by its ID and content after response loss, even without a queue list', async () => {
  const { owner, scope, state, submit, operationId, text } = directFixture();
  const grant = (await owner.status(scope)).antigravityEnqueue!;
  state.after = { steps: [step('DONE', operationId, text)] };
  const first = submit(grant.revision);
  expect(owner.isBusy).toBe(true);
  expect((await submit(grant.revision)).outcome).toBe('unknown');
  expect((await first).outcome).toBe('confirmed');
  expect(owner.isBusy).toBe(false);
  expect(state.sent).toBe(1);
});

it.each(['different text', 'failed input', 'replaced trajectory'])('never confirms a %s with a matching message ID', async kind => {
  const { owner, scope, state, submit, operationId, text } = directFixture();
  const grant = (await owner.status(scope)).antigravityEnqueue!;
  state.after = { steps: [step(kind === 'failed input' ? 'FAILED' : 'WAITING', operationId, kind === 'different text' ? 'Unrelated prompt' : text)],
    ...(kind === 'replaced trajectory' ? { trajectoryId: 'replacement' } : {}) };
  expect((await submit(grant.revision)).outcome).toBe('unknown');
  expect(state.sent).toBe(1);
});

// Synthetic Step fixtures encoded independently with the provider field numbers.
// User inputs contain text, text with an image, and a client-tagged submission.
const checkRelease = 'CA6aARoaEwoRQ2hlY2sgdGhlIHJlbGVhc2WaAQJxMQ==';
const withImage = 'CA6aARgaDwoNQ2F0YXRhbiByYXBhdCoAmgECcTI=';
const sentPrompt = 'CA6aATsaEgoQUmV2aWV3IHRoZSBxdWV1ZZoBJGFhYWFhYWFhLWFhYWEtNGFhYS04YWFhLWFhYWFhYWFhYWFhYQ==';

function streamFixture() {
  const fixture = directFixture();
  const stream = { messages: [] as Record<string, unknown>[], trajectoryId: 'current', total: undefined as number | undefined,
    status: 'CASCADE_RUN_STATUS_RUNNING', stepPayload: sentPrompt, envelope: {} as Record<string, unknown>, replay: false, partialTail: false };
  const { scope, state } = fixture;
  const previous = scope.fetchFn.getMockImplementation()!;
  scope.fetchFn = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/GetCascadeTrajectory')) return Response.json({
      status: 'CASCADE_RUN_STATUS_RUNNING', numTotalSteps: 1,
      ...snapshot({ trajectoryId: state.trajectoryId, metadata: { workspaceUris: [state.workspaceUri] },
        steps: [step('DONE', 'past', 'Finished')] }),
    });
    if (String(url).endsWith('/StreamAgentStateUpdates')) {
      const messages = state.sent ? [...stream.messages, { id: 'out', stepPayload: stream.stepPayload, ...stream.envelope }] : stream.messages;
      const frame = queueFrame({ update: {
        conversationId: nativeSessionId, trajectoryId: stream.trajectoryId, status: stream.status,
        replayingSnapshot: stream.replay,
        pendingAgentMessagesUpdate: { totalLength: stream.total ?? messages.length,
          pendingAgentMessages: messages, indices: messages.map((_, index) => index) },
      } });
      const body = stream.partialTail ? Buffer.concat([frame, frame.subarray(0, 3)]) : frame;
      return new Response(body, { headers: { 'Content-Type': 'application/connect+json' } });
    }
    return previous(url, init);
  });
  return { ...fixture, stream };
}

it.each(['complete', 'replay', 'partial tail', 'foreign trajectory', 'truncated', 'hidden', 'alias collision'] as const)(
  'recovers a persisted pending Team handoff from a bound stream with %s evidence', async kind => {
    const { owner, scope, stream, state, text, operationId } = streamFixture();
    const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: scope.model.modelId };
    stream.messages = [{ id: queueRowId, stepPayload: sentPrompt, recipient: nativeSessionId,
      deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE' }];
    if (kind === 'replay') stream.replay = true;
    if (kind === 'partial tail') stream.partialTail = true;
    if (kind === 'foreign trajectory') stream.trajectoryId = 'other';
    if (kind === 'truncated') stream.messages[0]!.truncated = true;
    if (kind === 'hidden') stream.messages[0]!.hideFromUser = true;
    if (kind === 'alias collision') stream.messages.push({ id: queueRowId, content: 'Another envelope' });
    expect(await owner.pendingTeamHandoff(scope, target, text, operationId, () => true))
      .toBe(kind === 'complete' ? operationId : undefined);
    expect(state.sent).toBe(0);
    expect(scope.fetchFn.mock.calls.map(([url]) => String(url).split('/').pop()))
      .toEqual(['GetCascadeTrajectory', 'StreamAgentStateUpdates']);
  },
);

it.each(['complete', 'replay', 'partial tail', 'truncated', 'wrong recipient', 'missing delivery', 'alias collision'] as const)(
  'reports a streamed handoff ID only with an attested envelope (%s)', async kind => {
    const { owner, scope, stream, state, text, operationId } = streamFixture();
    let sentId: string | undefined;
    state.onSend = ({ clientMessageId }) => {
      sentId = clientMessageId;
      const payload = Buffer.from(sentPrompt, 'base64');
      payload.write(clientMessageId, payload.indexOf(operationId));
      stream.stepPayload = payload.toString('base64');
      stream.envelope = { id: queueRowId, recipient: nativeSessionId, deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE' };
      if (kind === 'replay') stream.replay = true;
      if (kind === 'partial tail') stream.partialTail = true;
      if (kind === 'wrong recipient') stream.envelope.recipient = 'other-cascade';
      if (kind === 'missing delivery') delete stream.envelope.deliveryStrategy;
      if (kind === 'truncated') stream.envelope.truncated = true;
      if (kind === 'alias collision') stream.messages = [{ id: queueRowId, content: 'Another envelope' }];
    };
    const grant = (await owner.status(scope)).antigravityEnqueue!;
    const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: grant.model };
    const pending = vi.fn();
    expect(await owner.handoff(scope, target, text, grant.revision, () => true, pending)).toBe('confirmed');
    expect(state.sent).toBe(1);
    if (kind === 'complete') expect(pending).toHaveBeenCalledExactlyOnceWith(sentId);
    else expect(pending).not.toHaveBeenCalled();
  },
);

it('mirrors pending user messages outside trajectory history and confirms a streamed receipt after response loss', async () => {
  const { owner, scope, stream, state, submit } = streamFixture();
  const empty = await owner.status(scope);
  expect(empty).toMatchObject({ state: 'ready', items: [], antigravityEnqueue: { model: 'local-medium' } });
  stream.messages = [
    { id: 'hidden', stepPayload: checkRelease, hideFromUser: true },
    { id: 'system', content: 'Private system message' },
    { id: 'steer', stepPayload: checkRelease, deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION' },
    { id: 'first', stepPayload: checkRelease, deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE' },
    { id: 'second', stepPayload: withImage },
  ];
  expect((await submit(empty.antigravityEnqueue!.revision)).outcome).toBe('changed');
  expect(state.sent).toBe(0);
  const ready = await owner.status(scope);
  expect(ready.items).toEqual([
    { id: 'q1', text: 'Check the release', nonTextItems: 0 },
    { id: 'q2', text: 'Catatan rapat', nonTextItems: 1 },
  ]);
  expect((await submit(ready.antigravityEnqueue!.revision)).outcome).toBe('confirmed');
  expect(state.sent).toBe(1);
  expect((await owner.status(scope)).items.map(item => item.text)).toEqual(['Check the release', 'Catatan rapat', 'Review the queue']);
});

it.each(['wrong trajectory', 'incomplete update', 'bad wire data', 'missing payload', 'duplicate input', 'unknown delivery', 'now idle'] as const)(
  'does not send from a streamed queue after %s', async change => {
    const { owner, scope, stream, state, submit } = streamFixture();
    const before = await owner.status(scope);
    if (change === 'wrong trajectory') stream.trajectoryId = 'other';
    if (change === 'incomplete update') stream.total = 2;
    if (change === 'bad wire data') stream.messages = [{ id: 'bad', stepPayload: 'CA6aAfo=' }];
    if (change === 'missing payload') stream.messages = [{}];
    if (change === 'duplicate input') stream.messages = [{ id: 'one', stepPayload: checkRelease }, { id: 'two', stepPayload: checkRelease }];
    if (change === 'unknown delivery') stream.messages = [{ id: 'one', deliveryStrategy: 'OTHER', stepPayload: checkRelease }];
    if (change === 'now idle') stream.status = 'CASCADE_RUN_STATUS_IDLE';
    const current = await owner.status(scope);
    expect(current.antigravityEnqueue).toBeUndefined();
    if (change !== 'now idle') expect(current.state).toBe('unavailable');
    expect((await submit(before.antigravityEnqueue!.revision)).outcome).toBe('changed');
    expect(state.sent).toBe(0);
  });

it('does not turn a full history count into proof of an empty pending stream', async () => {
  const { owner, scope, stream } = streamFixture();
  stream.total = 1;
  expect(await owner.status(scope)).toEqual(unavailable);
});

it.each(['clean', 'replayed', 'partial tail'] as const)('verifies an empty stream only at a clean boundary (%s)', async evidence => {
  const { owner, scope, stream } = streamFixture();
  stream.replay = evidence === 'replayed';
  stream.partialTail = evidence === 'partial tail';
  const status = await owner.status(scope);
  expect(status.items).toEqual([]);
  expect(linkedPromptMissing(reviewedPrompt, status)).toBe(evidence === 'clean');
});

function goalStreamFixture(goal: { goalText: string; state: string; startedAt: string } | undefined, pending = true) {
  const payload = Buffer.from(JSON.stringify({ update: {
    conversationId: nativeSessionId,
    trajectoryId: 'goal-trajectory',
    ...(goal ? { accumulatedSectionsUpdate: { accumulatedSections: [{ key: 'goal', items: [{ id: 'active', value: {
      '@type': 'type.googleapis.com/exa.cortex_pb.GoalState', ...goal, startStepIndex: '0',
    } }] }] } } : {}),
    ...(pending ? { pendingAgentMessagesUpdate: {} } : {}),
  } }));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return new Response(Buffer.concat([header, payload]), { headers: { 'Content-Type': 'application/connect+json' } });
}

it('projects a goal from a complete identity-matched stream when no pending queue snapshot exists', async () => {
  const fetchFn = vi.fn<typeof fetch>(async url => String(url).endsWith('/GetCascadeTrajectory')
    ? Response.json(snapshot({ trajectoryId: 'goal-trajectory', steps: [] }))
    : goalStreamFixture({ goalText: 'Check', state: 'STATE_ACTIVE', startedAt: '2026-12-31T01:00:00Z' }, false));
  const status = await readAntigravityNativeQueue({ sessionId, nativeSessionId, canRead: () => true, daemons: [daemon], fetchFn });
  expect(status).toMatchObject({ sessionId, threadId: nativeSessionId, state: 'ready', items: [], queueUnavailable: true,
    goal: { objective: 'Check', status: 'active', instanceId: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(status.antigravityEnqueue).toBeUndefined();
});

it('projects streamed goals alongside a complete empty queue and tracks goal-instance replacement', async () => {
  let startedAt = '2026-12-31T01:00:00Z';
  const fetchFn = vi.fn<typeof fetch>(async url => String(url).endsWith('/GetCascadeTrajectory')
    ? Response.json(snapshot({ trajectoryId: 'goal-trajectory', queuedMessages: [] }))
    : goalStreamFixture({ goalText: 'Check', state: 'STATE_ACTIVE', startedAt }));
  const options = { sessionId, nativeSessionId, canRead: () => true, daemons: [daemon], fetchFn };
  const first = await readAntigravityNativeQueue(options);
  expect(first).toMatchObject({ state: 'ready', items: [], goal: { objective: 'Check', status: 'active' } });
  const firstId = first.goal && first.goal !== null ? first.goal.instanceId : undefined;
  expect(firstId).toMatch(/^[a-f0-9]{64}$/);
  startedAt = '2026-12-31T02:00:00Z';
  const replacement = await readAntigravityNativeQueue(options);
  expect(replacement.goal?.instanceId).not.toBe(firstId);
  expect(replacement.items).toEqual([]);
});

it('does not import a goal when the daemon contradicts the watched workspace', async () => {
  const fetchFn = vi.fn<typeof fetch>(async url => String(url).endsWith('/GetCascadeTrajectory')
    ? Response.json(snapshot({ trajectoryId: 'goal-trajectory', metadata: { workspaceUris: ['file:///another'] } }))
    : goalStreamFixture({ goalText: 'Other project', state: 'STATE_ACTIVE', startedAt: '2026-12-31T01:00:00Z' }));
  const status = await readAntigravityNativeQueue({ sessionId, nativeSessionId, workspaceUri: 'file:///one',
    canRead: () => true, daemons: [daemon], fetchFn });
  expect(status.goal).toBeUndefined();
  expect(status.antigravityQueueComplete).toBeUndefined();
});

const secondOperationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const whenIdle = 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE';
const pendingEnvelope = (id = 'native-envelope', overrides: Record<string, unknown> = {}) => ({
  id, recipient: nativeSessionId, deliveryStrategy: whenIdle, stepPayload: checkRelease, ...overrides,
});

function queueFrame(value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

function removalFixture(initial: Record<string, unknown>[] = [pendingEnvelope()]) {
  const fixture = directFixture();
  const { owner, operationId } = fixture;
  const state = {
    messages: initial, canRead: true, canSend: true, trajectoryId: 'current',
    workspaceUri: fixture.state.workspaceUri, status: 'CASCADE_RUN_STATUS_RUNNING',
    trajectory: {} as Record<string, unknown>, deleted: [] as unknown[],
    onStream: () => {}, onTrajectory: () => {}, onDelete: () => Response.json({}),
    streamUpdate: {} as Record<string, unknown>, endsWith: Buffer.alloc(0),
  };
  const previous = fixture.scope.fetchFn.getMockImplementation()!;
  const scope = {
    ...fixture.scope, model: undefined as typeof fixture.scope.model | undefined,
    canRead: () => state.canRead, canSend: () => state.canSend,
    fetchFn: vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/GetCascadeTrajectory')) {
        state.onTrajectory();
        return Response.json({ status: state.status, ...snapshot({
          trajectoryId: state.trajectoryId, metadata: { workspaceUris: [state.workspaceUri] }, steps: [],
          ...state.trajectory,
        }) });
      }
      if (String(url).endsWith('/StreamAgentStateUpdates')) {
        state.onStream();
        const messages = state.messages;
        return new Response(Buffer.concat([queueFrame({ update: {
          conversationId: nativeSessionId, trajectoryId: state.trajectoryId, status: state.status,
          pendingAgentMessagesUpdate: { totalLength: messages.length,
            pendingAgentMessages: messages, indices: messages.map((_, index) => index) },
          ...state.streamUpdate,
        } }), state.endsWith]), { headers: { 'Content-Type': 'application/connect+json' } });
      }
      if (String(url).endsWith('/DeleteAgentMessage')) {
        const body = JSON.parse(String(init?.body)) as { messageId: string; recipient: string };
        state.deleted.push(body);
        state.messages = state.messages.filter(message => message.id !== body.messageId);
        return state.onDelete();
      }
      return previous(url, init);
    }),
  };
  const getRevision = async (itemId = 'q1') => {
    const item = (await owner.status(scope)).items.find(item => item.id === itemId);
    expect(item?.antigravityRemoval?.revision).toMatch(/^[a-f0-9]{64}$/);
    return item!.antigravityRemoval!.revision;
  };
  const submit = (revision: string, itemId = 'q1', id = operationId) => owner.remove(scope, { operationId: id, revision, itemId });
  return { owner, scope, state, operationId, getRevision, submit, model: fixture.scope.model, text: fixture.text };
}

it('requires explicit and streamed receipts to agree when both describe the destination queue', async () => {
  const { owner, scope, state, operationId, model, text } = removalFixture([
    pendingEnvelope(queueRowId, { stepPayload: sentPrompt }),
  ]);
  const target = { sourceId: 'antigravity' as const, sessionId, threadId: nativeSessionId, model: model.modelId };
  const row = { id: queueRowId, clientMessageId: operationId, items: [{ text }] };
  state.trajectory.queuedMessages = [row];
  expect(await owner.pendingTeamHandoff({ ...scope, model }, target, text, operationId, () => true)).toBe(operationId);
  state.trajectory.queuedMessages = [{ ...row, id: 'other-envelope' }];
  expect(await owner.pendingTeamHandoff({ ...scope, model }, target, text, operationId, () => true)).toBeUndefined();
  state.trajectory.queuedMessages = [row, { id: 'direct-only', text: 'Contradictory queue' }];
  expect(await owner.pendingTeamHandoff({ ...scope, model }, target, text, operationId, () => true)).toBeUndefined();
  expect(state.deleted).toEqual([]);
});

it('follows a verified stream by client ID without exposing or confusing its delivery envelope', async () => {
  const { owner, scope, state } = removalFixture();
  const status = await owner.status(scope);
  expect(status.antigravityQueueComplete).toBe(true);
  expect(status.items.map(item => item.id)).toEqual(['q1']);
  expect(JSON.stringify(status)).not.toContain('native-envelope');
  state.trajectory = { steps: [step('DONE', 'native-envelope', 'Old input')] };
  expect((await owner.status(scope)).antigravityQueueComplete).toBeUndefined();
  state.trajectory = { queuedMessages: [{ clientMessageId: 'q1', envelopeId: 'native-envelope', text: 'Check the release' }] };
  expect((await owner.status(scope)).antigravityQueueComplete).toBeUndefined();
});

it.each([
  ['mixed input', pendingEnvelope('second', { stepPayload: withImage })],
  ['an alias collision', pendingEnvelope('q1', { stepPayload: sentPrompt })],
  ['an unclassified event', pendingEnvelope('event', { stepPayload: undefined, content: 'Event' })],
])('does not follow a stream containing %s', async (_label, other) => {
  const { owner, scope } = removalFixture([pendingEnvelope(), other]);
  expect((await owner.status(scope)).antigravityQueueComplete).toBeUndefined();
});

it('withdraws the reviewed envelope once with no model and preserves its remaining neighbors in order', async () => {
  const hidden = pendingEnvelope('unseen', { hideFromUser: true, stepPayload: sentPrompt });
  const last = pendingEnvelope('last', { stepPayload: withImage });
  const { owner, state, scope, operationId, getRevision, submit } = removalFixture([hidden, pendingEnvelope(), last]);
  const revision = await getRevision();
  const before = await owner.status(scope);
  expect(before.antigravityEnqueue).toBeUndefined();
  expect(before.items).toEqual([
    { id: 'q1', text: 'Check the release', nonTextItems: 0, antigravityRemoval: { revision } },
    { id: 'q2', text: 'Catatan rapat', nonTextItems: 1 },
  ]);
  expect(JSON.stringify(before)).not.toMatch(/native-envelope|test-csrf|unseen/);
  await expect(submit(revision)).resolves.toEqual({ sessionId, threadId: nativeSessionId, operationId, outcome: 'confirmed' });
  expect(state.messages).toEqual([hidden, last]);
  expect(state.deleted).toEqual([{ messageId: 'native-envelope', recipient: nativeSessionId }]);
  expect((await submit(revision)).outcome).toBe('unknown');
  expect((await submit(revision, 'q1', secondOperationId)).outcome).toBe('changed');
  expect(scope.fetchFn.mock.calls.map(([url]) => String(url).split('/').pop()))
    .not.toContain('SendUserCascadeMessage');
  expect(scope.fetchFn.mock.calls.map(([url]) => String(url).split('/').pop()))
    .not.toContain('GetCascadeModelConfigData');
  expect(state.deleted).toHaveLength(1);
});

it.each([
  ['missing envelope ID', [pendingEnvelope('native-envelope', { id: undefined })]],
  ['missing recipient', [pendingEnvelope('native-envelope', { recipient: undefined })]],
  ['different recipient', [pendingEnvelope('native-envelope', { recipient: 'other-session' })]],
  ['missing when-idle delivery', [pendingEnvelope('native-envelope', { deliveryStrategy: undefined })]],
  ['hidden message', [pendingEnvelope('native-envelope', { hideFromUser: true })]],
  ['truncated envelope', [pendingEnvelope('native-envelope', { truncated: true })]],
  ['ambiguous payload', [pendingEnvelope('native-envelope', { content: 'Another input' })]],
  ['media', [pendingEnvelope('native-envelope', { stepPayload: withImage })]],
  ['duplicate envelope ID', [pendingEnvelope(), pendingEnvelope('native-envelope', { content: 'Internal event', stepPayload: undefined })]],
  ['hidden input identity collision', [pendingEnvelope(), pendingEnvelope('neighbor', { hideFromUser: true })]],
  ['client ID crossing envelopes', [pendingEnvelope(), pendingEnvelope('q1', { stepPayload: withImage })]],
])('does not advertise withdrawal for %s', async (_case, messages) => {
  const { owner, scope } = removalFixture(messages);
  expect((await owner.status(scope)).items.every(item => !item.antigravityRemoval)).toBe(true);
});

it('does not use an echoed trajectory queue or a malformed trailing frame as withdrawal evidence', async () => {
  const { owner, scope, state } = removalFixture();
  state.trajectory = { queuedMessages: [{ id: 'q1', text: 'Check the release', recipient: nativeSessionId }] };
  state.streamUpdate = { pendingAgentMessagesUpdate: undefined };
  const first = await owner.status(scope);
  expect(first.items).toEqual([{ id: 'q1', text: 'Check the release', nonTextItems: 0 }]);
  state.streamUpdate = {};
  state.endsWith = queueFrame({ update: { conversationId: 'other-conversation', trajectoryId: 'current' } });
  expect((await owner.status(scope)).items).toEqual(first.items);
});

it('does not verify absence when two complete Antigravity queue views disagree', async () => {
  const { owner, scope, state } = removalFixture([pendingEnvelope()]);
  state.trajectory = { queuedMessages: [] };
  const status = await owner.status(scope);
  expect(status).toMatchObject({ state: 'ready', items: [] });
  expect(linkedPromptMissing(reviewedPrompt, status)).toBe(false);
});

it('does not confuse enqueue approval or item aliases with a withdrawal review', async () => {
  const { owner, scope, operationId, state, model, getRevision, submit } = removalFixture();
  scope.model = model;
  const status = await owner.status(scope);
  const revision = await getRevision();
  expect(status.antigravityEnqueue?.revision).not.toBe(revision);
  expect((await submit(status.antigravityEnqueue!.revision)).outcome).toBe('changed');
  expect((await submit(revision, 'native-envelope')).outcome).toBe('changed');
  const injected = { operationId, revision, itemId: 'q1', text: 'Replace the queued prompt' };
  expect((await owner.remove(scope, injected)).outcome).toBe('changed');
  expect(state.deleted).toEqual([]);
});

it.each(['approval', 'privacy'] as const)('invalidates the review if %s changes during the fresh stream fetch', async kind => {
  const { owner, scope, state, getRevision, submit } = removalFixture();
  const revision = await getRevision();
  state.onStream = () => {
    if (kind === 'approval') state.canSend = false;
    else state.canRead = false;
  };
  expect((await submit(revision)).outcome).toBe('changed');
  expect(state.deleted).toEqual([]);
  expect((await owner.status(scope)).items.every(item => !item.antigravityRemoval)).toBe(true);
  state.onStream = () => {};
  state.canRead = true;
  state.canSend = true;
  expect(await getRevision()).not.toBe(revision);
  expect((await submit(revision)).outcome).toBe('changed');
});

it.each(['queue order', 'neighbor payload', 'workspace', 'trajectory', 'boundary', 'history'] as const)(
  'rejects a stale review after %s changes before dispatch', async kind => {
    const { owner, scope, state, getRevision, submit } = removalFixture([
      pendingEnvelope(), pendingEnvelope('last', { stepPayload: withImage }),
    ]);
    const revision = await getRevision();
    if (kind === 'queue order') state.messages.reverse();
    if (kind === 'neighbor payload') state.messages[1] = { ...state.messages[1], timestamp: 1 };
    if (kind === 'workspace') state.workspaceUri = 'file:///different-project';
    if (kind === 'trajectory') state.trajectoryId = 'changed';
    if (kind === 'boundary') scope.boundary = 'different-boundary';
    if (kind === 'history') state.trajectory = { steps: [step('DONE', 'native-envelope', 'Consumed')] };
    expect((await submit(revision)).outcome).toBe('changed');
    expect(state.deleted).toEqual([]);
    expect(owner.isBusy).toBe(false);
  },
);

it('revokes outstanding approvals after observing a reordered queue even when its original order returns', async () => {
  const { state, getRevision, submit } = removalFixture([pendingEnvelope(), pendingEnvelope('last', { stepPayload: withImage })]);
  const first = await getRevision();
  state.messages.reverse();
  expect(await getRevision()).not.toBe(first);
  state.messages.reverse();
  expect(await getRevision()).not.toBe(first);
  expect((await submit(first)).outcome).toBe('changed');
  expect(state.deleted).toEqual([]);
});

it.each(['lost reply', 'error reply', 'unexpected body', 'stale trajectory list', 'consumed', 'neighbors reversed', 'incomplete stream', 'privacy revoked'] as const)(
  'keeps withdrawal uncertain after %s and never replays deletion', async kind => {
    const { state, getRevision, submit } = removalFixture([
      pendingEnvelope('first', { stepPayload: sentPrompt }), pendingEnvelope(), pendingEnvelope('last', { stepPayload: withImage }),
    ]);
    const revision = await getRevision();
    state.onDelete = () => {
      if (kind === 'lost reply') throw new Error('The daemon closed the connection');
      if (kind === 'error reply') return Response.json({}, { status: 503 });
      if (kind === 'stale trajectory list') state.trajectory = { queuedMessages: [{ id: 'q1', text: 'Check the release' }] };
      if (kind === 'unexpected body') return Response.json({ error: 'unexpected' });
      if (kind === 'neighbors reversed') state.messages.reverse();
      if (kind === 'incomplete stream') state.streamUpdate = { pendingAgentMessagesUpdate: { totalLength: 9 } };
      if (kind === 'privacy revoked') state.canRead = false;
      return Response.json({});
    };
    if (kind === 'consumed') {
      state.onStream = () => {
        if (state.deleted.length) state.trajectory = { steps: [step('RUNNING', 'q1', 'Consumed just before deletion')] };
      };
    }
    expect((await submit(revision)).outcome).toBe('unknown');
    expect((await submit(revision)).outcome).toBe('unknown');
    expect(state.deleted).toHaveLength(1);
  },
);

it('shares its submission lock with enqueue while withdrawal is in flight', async () => {
  const { owner, scope, model, text, state, getRevision, submit } = removalFixture();
  scope.model = model;
  const submitRevision = (await owner.status(scope)).antigravityEnqueue!.revision;
  const removeRevision = await getRevision();
  const removal = submit(removeRevision);
  expect(owner.isBusy).toBe(true);
  expect((await owner.enqueue(scope, { operationId: secondOperationId, revision: submitRevision, text })).outcome).toBe('unknown');
  expect((await submit(removeRevision, 'q1', secondOperationId)).outcome).toBe('unknown');
  expect((await removal).outcome).toBe('confirmed');
  expect(state.deleted).toHaveLength(1);
});

it('keeps a second provider list read-only when its neighbors disagree with the stream', async () => {
  const { owner, scope, state } = removalFixture();
  state.trajectory = { queuedMessages: [{ id: 'q1', text: 'Check the release' }, { id: 'other', text: 'Stale neighbor' }] };
  const snapshot = await owner.status(scope);
  expect(snapshot.items).toHaveLength(2);
  expect(snapshot.items.every(item => !item.antigravityRemoval)).toBe(true);
});

describe('linked Team withdrawals', () => {
  const source = { sourceId: 'antigravity', sessionId, threadId: nativeSessionId, itemId: 'q1' } as const;
  const original = 'Check the release';
  it('checks the linked message text and spends just its original envelope grant', async () => {
    const { owner, state, scope, getRevision } = removalFixture();
    const revision = await getRevision();
    const withdraw = () => owner.withdrawLinked(scope, source, original, revision, () => true);
    expect(await withdraw()).toBe('confirmed');
    expect(await withdraw()).toBe('changed');
    expect(state.deleted).toEqual([{ messageId: 'native-envelope', recipient: nativeSessionId }]);
  });

  it('rejects another session, goal, provider, stale text or revoked Team scope before delivery', async () => {
    const { owner, state, scope, getRevision } = removalFixture();
    const revision = await getRevision();
    for (const link of [{ ...source, sessionId: 'wrong' }, { ...source, threadId: 'wrong' },
      { ...source, itemId: undefined, goalId: 'a'.repeat(64) }, { ...source, sourceId: 'codex' as const }]) {
      expect(await owner.withdrawLinked(scope, link, original, revision, () => true)).toBe('changed');
    }
    expect(await owner.withdrawLinked(scope, source, 'Changed', revision, () => true)).toBe('changed');
    let current = true;
    state.onStream = () => { current = false; };
    expect(await owner.withdrawLinked(scope, source, original, revision, () => current)).toBe('changed');
    expect(state.deleted).toEqual([]);
  });

  it('never confirms the Team withdrawal when scope changes after the native write', async () => {
    const { owner, state, scope, getRevision } = removalFixture();
    const revision = await getRevision();
    let current = true;
    state.onDelete = () => { current = false; return Response.json({}); };
    expect(await owner.withdrawLinked(scope, source, original, revision, () => current)).toBe('unknown');
    expect(state.deleted).toHaveLength(1);
  });
});
