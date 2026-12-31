import { expect, it, vi } from 'vitest';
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
    .toMatchObject({ sessionId, threadId: nativeSessionId, state: 'ready', items: [] });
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

function directFixture() {
  const owner = new AntigravityNativeQueue();
  const model = { modelId: 'local-medium', planModel: 'PLAN', daemonKey: antigravityDaemonKey(daemon), revision: 1 };
  const operationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const text = 'Review the queue';
  const state = { quota: 1, trajectoryId: 'current', workspaceUri: 'file:///project/subfolder' as string | undefined,
    authorized: true, sent: 0, after: {} as Record<string, unknown> };
  const scope = { sessionId, nativeSessionId, model, boundary: 'local', workspaceUri: state.workspaceUri,
    canRead: () => state.authorized, canSend: () => state.authorized, daemons: [daemon],
    fetchFn: vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/GetCascadeModelConfigData')) return Response.json({ clientModelConfigs: [{
        modelId: model.modelId, modelOrAlias: { model: model.planModel }, quotaInfo: { remainingFraction: state.quota },
      }] });
      if (String(url).endsWith('/SendUserCascadeMessage')) {
        state.sent++;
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
    status: 'CASCADE_RUN_STATUS_RUNNING', stepPayload: sentPrompt };
  const { scope, state } = fixture;
  const previous = scope.fetchFn.getMockImplementation()!;
  scope.fetchFn = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/GetCascadeTrajectory')) return Response.json({
      status: 'CASCADE_RUN_STATUS_RUNNING', numTotalSteps: 1,
      ...snapshot({ trajectoryId: state.trajectoryId, metadata: { workspaceUris: [state.workspaceUri] },
        steps: [step('DONE', 'past', 'Finished')] }),
    });
    if (String(url).endsWith('/StreamAgentStateUpdates')) {
      const messages = state.sent ? [...stream.messages, { id: 'out', stepPayload: stream.stepPayload }] : stream.messages;
      const body = Buffer.from(JSON.stringify({ update: {
        conversationId: nativeSessionId, trajectoryId: stream.trajectoryId, status: stream.status,
        pendingAgentMessagesUpdate: { totalLength: stream.total ?? messages.length,
          pendingAgentMessages: messages, indices: messages.map((_, index) => index) },
      } }));
      const header = Buffer.alloc(5);
      header.writeUInt32BE(body.length, 1);
      return new Response(Buffer.concat([header, body]), { headers: { 'Content-Type': 'application/connect+json' } });
    }
    return previous(url, init);
  });
  return { ...fixture, stream };
}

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
