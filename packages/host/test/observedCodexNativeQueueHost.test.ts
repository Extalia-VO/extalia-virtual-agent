import { randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { AGENT_HOST_METHODS, teamPromptSyncPlan, teamQueueGoalLink, type AgentHostApi, type TeamSourceLink } from '@extalia/platform';
import { createCodexObservedRpc } from '../src/codexObservedControl.js';
import { handleMcpJsonRpc } from '../src/hooks/mcp.js';
import { ObserveTeams } from '../src/observeTeam.js';
import { createAgentHost } from '../src/service.js';
import { useTempDirs } from './helpers.js';

const teamAsk = vi.hoisted(() => vi.fn<() => Promise<string>>(async () => { throw new Error('Draft validation must not ask the team.'); }));
vi.mock('../src/observeTeamAdapters.js', () => ({ observeTeamAdapters: () => ({
  discover: async () => ({ runtimes: [{ id: 'test-runtime', name: 'Test Runtime', models: ['example-model'] }], partial: false }),
  ask: teamAsk,
}) }));
vi.mock(import('../src/codexObservedControl.js'), async importOriginal => {
  const original = await importOriginal();
  return { ...original, createCodexObservedRpc: vi.fn(original.createCodexObservedRpc) };
});

const temporary = useTempDirs();

async function observeWorkspace(host: AgentHostApi, folder: string, name: string) {
  const state = await host.saveWorkspace({ mode: 'observe', name, projectLocation: folder, permissions: { fileWrite: 'ask', commands: 'ask' } });
  return state.workspaces.find(item => item.name === name)!.id;
}

async function pausedTeam(host: AgentHostApi, workspaceId: string) {
  const saved = await host.observeTeam!({ action: 'save', workspaceId, revision: 0, policy: { supervisor: { id: 'test-runtime', model: 'example-model' }, workers: [] } });
  const paused = await host.observeTeam!({ action: 'pauseQueue', workspaceId, revision: saved.revision });
  return (source: TeamSourceLink, goal: string) => host.observeTeam!({ action: 'submit', workspaceId, routeKey: paused.routeKey!, id: randomUUID(), source, goal });
}

it.skipIf(process.platform === 'win32')('links a paused goal and syncs selected Codex prompts only from the owning Team workspace', async () => {
  const root = await realpath(await mkdtemp(path.join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'evq-h-')));
  const home = path.join(root, 'h'), project = path.join(root, 'project'), other = path.join(root, 'other');
  const codexHome = path.join(home, '.codex'), sessions = path.join(codexHome, 'sessions'), threadId = randomUUID();
  const transcriptPath = path.join(sessions, 'rollout.jsonl');
  const control = path.join(codexHome, 'app-server-control'), socket = path.join(control, 'app-server-control.sock');
  const server = createServer();
  let runtime: Awaited<ReturnType<typeof createAgentHost>> | undefined;
  const objective = 'Review the pending work', createdAt = 1_700_000_001;
  let goal: { threadId: string; objective: string; status: string; createdAt: number } | null = null;
  const pending = { id: 'pending-one', clientUserMessageId: 'client-one', input: [{ type: 'text', text: 'Existing waiting prompt' }] };
  const messages = [pending];
  const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === 'initialize') return {};
    if (method === 'thread/loaded/list') return { data: [threadId] };
    if (method === 'thread/read') return { thread: { id: threadId, path: transcriptPath, cwd: project,
      model: 'fixture-model', modelProvider: 'fixture-provider', status: { type: 'active' } } };
    if (method === 'thread/queue/list') return { data: structuredClone(messages) };
    if (method === 'thread/queue/add') {
      const added = { id: randomUUID(), clientUserMessageId: String(params.clientUserMessageId), input: params.input as typeof pending.input };
      messages.push(added);
      return { queuedSubmission: added };
    }
    if (method === 'thread/goal/get') return { goal };
    if (method === 'thread/goal/set') {
      goal = { threadId, objective: String(params.objective), status: String(params.status), createdAt };
      return { goal };
    }
    throw new Error(`Unexpected native request ${method}`);
  });
  const calls = (method: string) => request.mock.calls.filter(([name]) => method === name);
  try {
    await mkdir(sessions, { recursive: true }); await mkdir(project); await mkdir(other); await mkdir(control, { mode: 0o700 });
    await writeFile(transcriptPath, [
      { type: 'session_meta', payload: { id: threadId, cwd: project, timestamp: '2026-11-08T00:00:00.000Z' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Existing source task' }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
    await chmod(socket, 0o600);
    vi.mocked(createCodexObservedRpc).mockResolvedValue({ request, notify: vi.fn(async () => {}), respond: vi.fn(async () => {}), close: vi.fn(async () => {}) });
    const fetch = vi.fn(async () => { throw new Error('Goal linking must not request a model.'); });
    runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
      env: { EXTALIA_SECRET_STORE: 'memory', EXTALIA_CODEX_BIN: process.execPath, PATH: '' }, fetch, observationIntervalMs: 60_000 });
    const { host } = runtime;
    const asks = teamAsk.mock.calls.length;
    const workspaceId = await observeWorkspace(host, project, 'Source workspace');
    const otherId = await observeWorkspace(host, other, 'Other workspace');
    const addDraft = async (id: string) => {
      const saved = await host.observeTeam!({ action: 'save', workspaceId: id, revision: 0,
        policy: { supervisor: { id: 'test-runtime', model: 'example-model' }, workers: [] } });
      const paused = await host.observeTeam!({ action: 'pauseQueue', workspaceId: id, revision: saved.revision });
      await host.observeTeam!({ action: 'submit', workspaceId: id, routeKey: paused.routeKey!, id: randomUUID(), goal: objective });
      return host.observeTeam!({ action: 'read', workspaceId: id });
    };
    const queued = await addDraft(workspaceId), elsewhere = await addDraft(otherId);
    expect(queued.queueGoalCreate).toBe(true);
    const scan = await host.scanImports(['codex']);
    const watched = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const id = watched.sessions[0]!.id;
    expect(await host.setObservedCodexQueue!(id, true)).toMatchObject({ enabled: true });
    const native = await host.observedNativeQueueStatus!(id);
    const item = queued.queue![0]!;
    const target = teamQueueGoalLink(item, 'codex', native);
    expect(target?.kind).toBe('create');
    const link = { action: 'linkQueuedGoal', workspaceId, revision: queued.revision, itemId: item.id, target: target! } as const;
    await expect(host.observeTeam!({ ...link, workspaceId: otherId, revision: elsewhere.revision, itemId: elsewhere.queue![0]!.id })).rejects.toThrow();
    expect(calls('thread/goal/set')).toEqual([]);
    const linked = await host.observeTeam!(link);
    expect(linked).toMatchObject({ queuePaused: true, runs: [], revision: queued.revision + 1,
      queue: [{ ...item, source: { sourceId: 'codex', sessionId: id, threadId, codexCreatedAt: createdAt } }] });
    await expect(host.observeTeam!(link)).rejects.toThrow();
    expect(calls('thread/goal/set')).toEqual([['thread/goal/set', { threadId, origin: 'user', status: 'paused', objective }]]);
    expect(calls('turn/start')).toEqual([]);
    expect(calls('thread/resume')).toEqual([]);
    const current = await host.observedNativeQueueStatus!(id);
    expect(current.items).toEqual(native.items);
    let waiting = linked;
    for (const text of ['Existing waiting prompt', 'Review changes', 'Check documentation', 'Remain local'])
      waiting = await host.observeTeam!({ action: 'enqueue', workspaceId, revision: waiting.revision, goal: text });
    const ids = waiting.queue!.slice(1, 4).map(row => row.id);
    const plan = teamPromptSyncPlan(waiting, 'codex', current, ids)!;
    expect(plan.entries[0]!.nativeId).toBe(current.items[0]!.id);
    const sync = { action: 'syncQueuedPrompts', workspaceId, revision: waiting.revision, plan } as const;
    await expect(host.observeTeam!({ ...sync, workspaceId: otherId, revision: elsewhere.revision,
      plan: teamPromptSyncPlan(elsewhere, 'codex', current)! })).rejects.toThrow();
    expect(calls('thread/queue/add')).toHaveLength(0);
    const synced = await host.observeTeam!(sync);
    expect(synced.promptSyncReceipt).toEqual({ outcome: 'confirmed', linkedIds: ids });
    expect(synced.queuePaused).toBe(true);
    expect(synced.queueReviewIds).toEqual(ids);
    expect(synced.queue![0]).toEqual(linked.queue![0]);
    expect(synced.queue![4]).toEqual(waiting.queue![4]);
    const updated = await host.observedNativeQueueStatus!(id);
    expect(updated.goal).toEqual(current.goal);
    expect(updated.items.map(row => row.text)).toEqual(['Existing waiting prompt', 'Review changes', 'Check documentation']);
    expect(synced.queue!.slice(1, 4).map(row => row.source?.itemId)).toEqual(updated.items.map(row => row.id));
    await expect(host.observeTeam!(sync)).rejects.toThrow();
    expect(calls('thread/queue/add')).toHaveLength(2);
    expect(teamAsk).toHaveBeenCalledTimes(asks);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await runtime?.close();
    vi.mocked(createCodexObservedRpc).mockReset();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

it('binds a linked Codex draft to the watched workspace and bypasses stale queue content', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project'), other = path.join(root, 'other');
  const sessions = path.join(home, '.codex', 'sessions'), threadId = '11111111-1111-4111-8111-111111111111';
  await mkdir(sessions, { recursive: true }); await mkdir(project); await mkdir(other);
  await writeFile(path.join(sessions, 'rollout.jsonl'), [
    { type: 'session_meta', payload: { id: threadId, cwd: project, timestamp: '2026-11-08T00:00:00.000Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Existing source task' }] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  let content = 'Original pending text';
  const read = vi.fn(async () => ({ items: [{ id: 'native-pending', text: content, nonTextItems: 0 }] }));
  const fetch = vi.fn(async () => { throw new Error('No provider request belongs to queue inspection.'); });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', EXTALIA_CODEX_BIN: process.execPath, PATH: '' }, observedCodexNativeQueueRead: read, fetch, observationIntervalMs: 60_000 });
  const { host } = runtime;
  let finishRead: ((snapshot: Awaited<ReturnType<typeof read>>) => void) | undefined;
  try {
    const workspaceId = await observeWorkspace(host, project, 'Source workspace');
    const otherId = await observeWorkspace(host, other, 'Other workspace');
    const submit = await pausedTeam(host, workspaceId);
    const submitElsewhere = await pausedTeam(host, otherId);
    const scan = await host.scanImports(['codex']);
    const state = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    expect(state.sessions[0]).toMatchObject({ workspaceId,
      observation: { sourceId: 'codex', nativeSessionId: threadId, projectPath: project, status: 'watching' } });
    const source = { sourceId: 'codex', sessionId: state.sessions[0]!.id, threadId, itemId: 'native-pending' } as const;
    expect(await submitElsewhere(source, content)).toMatchObject({ admission: { state: 'rejected' } });
    expect(await submit({ ...source, threadId: randomUUID() }, content)).toMatchObject({ admission: { state: 'rejected' } });
    expect(read).not.toHaveBeenCalled();

    expect((await host.observedNativeQueueStatus!(source.sessionId)).items[0]?.text).toBe(content);
    const original = content;
    content = 'Replacement queue text';
    expect(await submit(source, original)).toMatchObject({ admission: { state: 'rejected' } });
    expect(read).toHaveBeenCalledTimes(2);

    read.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const inFlight = submit(source, content);
    await vi.waitFor(() => expect(finishRead).toBeDefined());
    await host.saveWorkspace({ id: workspaceId, mode: 'observe', name: 'Source workspace', projectLocation: project,
      permissions: { fileWrite: 'ask', commands: 'allow' } });
    finishRead!({ items: [{ id: 'native-pending', text: content, nonTextItems: 0 }] });
    expect(await inFlight).toMatchObject({ admission: { state: 'rejected' } });
    expect(await submit(source, content)).toMatchObject({ admission: { state: 'accepted', source } });
    expect(read).toHaveBeenCalledTimes(4);
    const queued = await host.observeTeam!({ action: 'read', workspaceId });
    const item = queued.queue![0]!;
    expect(item.source).toEqual(source);
    content = 'Check the new draft';
    const inspected = await host.observeTeam!({ action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId: queued.queue![0]!.id });
    expect(inspected.queuedSources).toEqual([{ itemId: queued.queue![0]!.id, state: 'updated', text: content }]);
    expect(inspected.queue).toBeUndefined();
    const refresh = { action: 'refreshQueuedSource', workspaceId, itemId: item.id, goal: content, revision: queued.revision } as const;
    await expect(host.observeTeam!({ ...refresh, goal: 'Unapproved change' })).rejects.toThrow();
    const reviewed = await host.observeTeam!(refresh);
    expect(reviewed).toMatchObject({ queuePaused: true, queue: [{ ...item, goal: content }] });
    await host.setHookPrivacy({ labelsOnly: true });
    content = 'Hidden text';
    const hidden = await host.observeTeam!({ action: 'inspectQueuedSource', workspaceId, revision: reviewed.revision, itemId: item.id });
    expect(hidden.queuedSources).toEqual([{ itemId: item.id, state: 'unavailable' }]);
    await expect(host.observeTeam!({ ...refresh, revision: reviewed.revision, goal: content })).rejects.toThrow();
    expect((await host.observeTeam!({ action: 'read', workspaceId })).queue).toEqual(reviewed.queue);
    expect(teamAsk).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally { finishRead?.({ items: [] }); await runtime.close(); }
});

it('attaches a waiting Team goal to the identified Claude journal entry without writing to the journal', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const sessions = path.join(home, '.claude', 'projects', 'project'), threadId = randomUUID(), goalId = randomUUID();
  const journal = path.join(sessions, threadId + '.jsonl'), goal = 'Check the current report';
  await mkdir(sessions, { recursive: true }); await mkdir(project);
  const row = (fields: object) => JSON.stringify({ sessionId: threadId, timestamp: '2026-11-08T00:00:00.000Z', ...fields }) + '\n';
  const original = row({ type: 'assistant', cwd: project, message: { content: 'Initial reply', stop_reason: 'end_turn' } })
    + row({ type: 'queue-operation', operation: 'enqueue', content: 'Different task' })
    + row({ type: 'attachment', uuid: goalId, attachment: { type: 'goal_status', condition: goal, sentinel: true, met: false } });
  await writeFile(journal, original);
  const fetch = vi.fn(async () => { throw new Error('No provider calls expected'); });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home,
    importHome: home, env: { EXTALIA_SECRET_STORE: 'memory', PATH: '' }, fetch, observationIntervalMs: 60_000 });
  const { host } = runtime, asks = teamAsk.mock.calls.length;
  try {
    const workspaceId = await observeWorkspace(host, project, 'Journal workspace');
    await pausedTeam(host, workspaceId);
    const paused = await host.observeTeam!({ action: 'read', workspaceId });
    const queued = await host.observeTeam!({ action: 'enqueue', workspaceId, revision: paused.revision, goal });
    const scan = await host.scanImports(['claude-code']);
    const state = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const sessionId = state.sessions[0]!.id, item = queued.queue![0]!;
    const target = teamQueueGoalLink(item, 'claude-code', await host.observedNativeQueueStatus!(sessionId));
    const source = { sourceId: 'claude-code', sessionId, threadId, goalId };
    expect(target).toEqual({ kind: 'link', status: 'active', source });
    const linked = await host.observeTeam!({ action: 'linkQueuedGoal', workspaceId, itemId: item.id, revision: queued.revision, target: target! });
    expect(linked.queue).toEqual([{ ...item, source }]);
    expect(linked.queuePaused).toBe(true);
    expect(await readFile(journal, 'utf8')).toBe(original);
    expect(teamAsk).toHaveBeenCalledTimes(asks);
    expect(fetch).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('checks a linked Claude goal against the current journal before the next observation poll', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project'), other = path.join(root, 'other');
  const sessions = path.join(home, '.claude', 'projects', 'project');
  const threadId = '33333333-3333-4333-8333-333333333333', timestamp = '2026-11-08T00:00:00.000Z';
  const journal = path.join(sessions, threadId + '.jsonl'), goal = 'Verify local example';
  await mkdir(sessions, { recursive: true }); await mkdir(project); await mkdir(other);
  const goalRow = (met: boolean) => ({ type: 'attachment', sessionId: threadId, timestamp, attachment: { type: 'goal_status', condition: goal, sentinel: true, met } });
  await writeFile(journal, [
    { type: 'assistant', sessionId: threadId, cwd: project, timestamp, message: { content: 'Existing reply', stop_reason: 'end_turn' } },
    goalRow(false),
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const fetch = vi.fn(async () => { throw new Error('No provider request belongs to journal inspection.'); });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', PATH: '' }, fetch, observationIntervalMs: 60_000 });
  const { host } = runtime;
  try {
    const workspaceId = await observeWorkspace(host, project, 'Claude workspace');
    const submit = await pausedTeam(host, workspaceId);
    const scan = await host.scanImports(['claude-code']);
    const state = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const source = { sourceId: 'claude-code', sessionId: state.sessions[0]!.id, threadId } as const;
    expect((await host.observedNativeQueueStatus!(source.sessionId)).goal).toMatchObject({ status: 'active', objective: goal });
    await appendFile(journal, JSON.stringify(goalRow(true)) + '\n');
    expect(await submit(source, goal)).toMatchObject({ admission: { state: 'rejected' } });
    expect((await host.observedNativeQueueStatus!(source.sessionId)).goal).toBeNull();
    await appendFile(journal, JSON.stringify(goalRow(false)) + '\n');
    expect(await submit(source, goal)).toMatchObject({ admission: { state: 'accepted', source } });
    const queued = await host.observeTeam!({ action: 'read', workspaceId });
    const updated = 'Review the revised local example';
    const row = goalRow(false);
    row.attachment.condition = updated;
    await appendFile(journal, JSON.stringify(row) + '\n');
    const item = queued.queue![0]!;
    const inspected = await host.observeTeam!({ action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId: queued.queue![0]!.id });
    expect(inspected.queuedSources).toEqual([{ itemId: queued.queue![0]!.id, state: 'updated', text: updated }]);
    expect(inspected.queue).toBeUndefined();
    const reviewed = await host.observeTeam!({ action: 'refreshQueuedSource', workspaceId, itemId: item.id,
      revision: queued.revision, goal: updated });
    expect(reviewed).toMatchObject({ queuePaused: true, queue: [{ ...item, goal: updated }] });
    await appendFile(journal, JSON.stringify(goalRow(true)) + '\n');
    const held = await host.observeTeam!({ action: 'resumeQueue', workspaceId, revision: reviewed.revision });
    expect(held).toMatchObject({ queuePaused: true, queue: reviewed.queue, runs: [] });
    expect(teamAsk).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('follows a stable Antigravity prompt across a reorder without resending or consuming it', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const dataDirectory = path.join(root, 'data'), nativeSessionId = randomUUID();
  await mkdir(home); await mkdir(project);
  const entry = { clientMessageId: randomUUID(), text: 'Review the selected item' };
  const queue = [entry];
  const methods: string[] = [];
  const runtime = await createAgentHost({
    kind: 'bridge', version: 'test', dataDirectory, homeDirectory: home, importHome: home, observationIntervalMs: 60_000,
    env: { EXTALIA_SECRET_STORE: 'memory', PATH: '', ANTIGRAVITY_LS_ADDRESS: 'localhost:63388', ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-agy-read' },
    fetch: async input => {
      methods.push(String(input).split('/').at(-1)!);
      if (!String(input).endsWith('/GetCascadeTrajectory')) throw new Error('Unexpected Antigravity request');
      return Response.json({ trajectory: { cascadeId: nativeSessionId, queuedMessages: queue } });
    },
  });
  try {
    const { host } = runtime;
    const workspaceId = await observeWorkspace(host, project, 'Observed project');
    const submit = await pausedTeam(host, workspaceId);
    await runtime.hooks!.listen();
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: nativeSessionId, cwd: project, intent: 'Watching native queue' } },
    }, { extaliaHome: dataDirectory, app: 'antigravity' });
    const observed = async () => (await host.getState()).sessions.find(item => item.observation?.nativeSessionId === nativeSessionId);
    await vi.waitFor(async () => expect((await observed())?.workspaceId).toBe(workspaceId));
    const sessionId = (await observed())!.id;
    const source = { sourceId: 'antigravity', sessionId, threadId: nativeSessionId, itemId: entry.clientMessageId } as const;
    expect((await host.observedNativeQueueStatus!(sessionId)).items[0]?.id).toBe(entry.clientMessageId);
    expect((await submit(source, 'Outdated text')).admission?.state).toBe('rejected');
    expect((await submit({ ...source, itemId: 'queuedMessages-0' }, entry.text)).admission?.state).toBe('rejected');
    queue.unshift({ clientMessageId: randomUUID(), text: 'Different request' });
    expect((await submit(source, entry.text)).admission?.state).toBe('accepted');
    expect((await submit(source, entry.text)).admission?.state).toBe('rejected');
    const queued = await host.observeTeam!({ action: 'read', workspaceId });
    const thread = async () => (await host.observeTeam!({ action: 'readSupervisorThread', workspaceId,
      conversation: { sourceId: 'antigravity', sessionId, threadId: nativeSessionId } })).supervisorThread?.entries;
    const beforeRead = methods.length;
    expect(await thread()).toMatchObject([{ linked: 'prompt', status: 'queued', position: 1, goal: entry.text }]);
    expect(methods).toHaveLength(beforeRead);
    entry.text = 'Revised original prompt';
    const inspected = await host.observeTeam!({ action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId: queued.queue![0]!.id });
    expect(inspected.queuedSources).toEqual([{ itemId: queued.queue![0]!.id, state: 'updated', text: entry.text }]);
    expect(inspected.queue).toBeUndefined();
    const item = queued.queue![0]!;
    const refresh = { action: 'refreshQueuedSource', workspaceId, itemId: item.id, revision: queued.revision, goal: entry.text } as const;
    await expect(host.observeTeam!({ ...refresh, goal: queue[0]!.text })).rejects.toThrow();
    expect(await host.observeTeam!(refresh)).toMatchObject({ queuePaused: true, queue: [{ ...item, goal: entry.text }] });
    expect(await thread()).toMatchObject([{ id: item.id, linked: 'prompt', goal: entry.text }]);
    expect(methods).not.toContain('SendUserCascadeMessage');
    expect(teamAsk).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('exposes a source-bound read-only snapshot through the actual host without enabling submission or creating a session', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const codexHome = path.join(home, '.codex'), sessions = path.join(codexHome, 'sessions');
  const threadId = '11111111-1111-4111-8111-111111111111';
  await mkdir(sessions, { recursive: true }); await mkdir(project);
  await writeFile(path.join(sessions, 'rollout.jsonl'), [
    { type: 'session_meta', payload: { id: threadId, cwd: project, timestamp: '2026-11-08T00:00:00.000Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Existing source task' }] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const read = vi.fn(async () => ({ items: [{ id: 'native-pending', text: 'Source-owned waiting prompt', nonTextItems: 0 }] }));
  const fetch = vi.fn(async () => { throw new Error('No provider request belongs to queue inspection.'); });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', EXTALIA_CODEX_BIN: process.execPath, PATH: '' }, observedCodexNativeQueueRead: read, fetch, observationIntervalMs: 60_000 });
  try {
    expect(AGENT_HOST_METHODS).toContain('observedCodexNativeQueueStatus');
    const scan = await runtime.host.scanImports(['codex']);
    const state = await runtime.host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const id = state.sessions[0]!.id;
    const status = await runtime.host.observedCodexNativeQueueStatus!(id);
    expect(status).toMatchObject({ sessionId: id, threadId, state: 'ready', items: [{ text: 'Source-owned waiting prompt' }] });
    expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ codexHome, cwd: project, threadId, signal: expect.any(AbortSignal) }));
    expect(JSON.stringify(status)).not.toContain(root);
    expect((await runtime.host.observedCodexQueueStatus!(id)).enabled).toBe(false);
    expect((await runtime.host.getState()).sessions.map(session => session.control)).toEqual(['observed']);
    expect(JSON.stringify(await runtime.host.observationSession(id))).not.toContain('Source-owned waiting prompt');
    await runtime.host.setHookPrivacy({ labelsOnly: true });
    expect(await runtime.host.observedCodexNativeQueueStatus!(id)).toMatchObject({ state: 'private', items: [] });
    expect(read).toHaveBeenCalledTimes(1);
    await runtime.host.setHookPrivacy({ labelsOnly: false });
    expect((await runtime.host.observedCodexNativeQueueStatus!(id)).state).toBe('ready');
    expect(read).toHaveBeenCalledTimes(2);
    await runtime.host.setObservation(id, false);
    expect(await runtime.host.observedCodexNativeQueueStatus!(id)).toMatchObject({ state: 'unavailable', items: [] });
    expect(read).toHaveBeenCalledTimes(2); expect(fetch).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('shows a Claude Code journal only while watching and never imports its pending items as messages', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const sessions = path.join(home, '.claude', 'projects', 'project');
  const sessionId = '22222222-2222-4222-8222-222222222222', timestamp = '2026-11-08T00:00:00.000Z';
  await mkdir(sessions, { recursive: true }); await mkdir(project);
  await writeFile(path.join(sessions, sessionId + '.jsonl'), [
    { type: 'user', sessionId, cwd: project, timestamp, message: { role: 'user', content: 'Existing conversation' } },
    { type: 'queue-operation', operation: 'enqueue', sessionId, timestamp, content: 'Pending journal entry' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const fetch = vi.fn(async () => { throw new Error('No provider request belongs to journal inspection.'); });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', PATH: '' }, fetch, observationIntervalMs: 60_000 });
  try {
    const scan = await runtime.host.scanImports(['claude-code']);
    const state = await runtime.host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const id = state.sessions[0]!.id;
    const status = await runtime.host.observedNativeQueueStatus!(id);
    expect(status).toMatchObject({ sessionId: id, threadId: sessionId, state: 'ready', items: [{ text: 'Pending journal entry' }] });
    expect(status.writeEnabled).toBeFalsy();
    expect(JSON.stringify(await runtime.host.observationSession(id))).not.toContain('Pending journal entry');
    await runtime.host.setHookPrivacy({ labelsOnly: true });
    expect(await runtime.host.observedNativeQueueStatus!(id)).toMatchObject({ state: 'private', items: [] });
    await runtime.host.setObservation(id, false);
    expect((await runtime.host.observedNativeQueueStatus!(id)).items).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('follows the same watched Claude goal through evaluation and explicit clear, never invoking a provider', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const sessions = path.join(home, '.claude', 'projects', 'project');
  const sessionId = '33333333-3333-4333-8333-333333333333', timestamp = '2026-11-08T00:00:00.000Z';
  await mkdir(sessions, { recursive: true }); await mkdir(project);
  const rows: unknown[] = [{ type: 'assistant', sessionId, cwd: project, timestamp, message: { content: 'Existing reply', stop_reason: 'end_turn' } }];
  async function append(attachment: object) {
    rows.push({ type: 'attachment', sessionId, timestamp, attachment: { type: 'goal_status', condition: 'Verify local example', ...attachment } });
    await writeFile(path.join(sessions, sessionId + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  await append({ sentinel: true, met: false });
  const fetch = vi.fn(async () => { throw new Error('No provider'); });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', PATH: '' }, fetch, observationIntervalMs: 50 });
  try {
    const scan = await runtime.host.scanImports(['claude-code']);
    const state = await runtime.host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const id = state.sessions[0]!.id;
    const read = () => runtime.host.observedNativeQueueStatus!(id);
    expect(await read()).toMatchObject({ threadId: sessionId, items: [], queueUnavailable: true, goal: { objective: 'Verify local example', status: 'active' } });
    await append({ met: true, iterations: 1 });
    await vi.waitFor(async () => expect((await read()).goal?.status).toBe('complete'), { timeout: 4000 });
    await append({ met: true, sentinel: true });
    await vi.waitFor(async () => expect((await read()).goal).toBeNull(), { timeout: 4000 });
    await runtime.host.setHookPrivacy({ labelsOnly: true });
    expect(await read()).toEqual({ sessionId: id, state: 'private', items: [] });
    expect(fetch).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('accepts a linked Team draft only while the exact Antigravity goal instance is active', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const nativeSessionId = randomUUID(), dataDirectory = path.join(root, 'data');
  await mkdir(home); await mkdir(project);
  let goal: { goalText: string; state: string; startedAt: string } = {
    goalText: 'Check', state: 'STATE_ACTIVE', startedAt: '2026-12-31T01:00:00Z',
  };
  const streamResponse = () => {
    const payload = Buffer.from(JSON.stringify({ update: { conversationId: nativeSessionId, trajectoryId: 'goal-trajectory',
      accumulatedSectionsUpdate: { accumulatedSections: [{ key: 'goal', items: [{ id: 'active', value: {
        '@type': 'type.googleapis.com/exa.cortex_pb.GoalState', ...goal, startStepIndex: '0',
      } }] }] }, pendingAgentMessagesUpdate: {} } }));
    const header = Buffer.alloc(5); header.writeUInt32BE(payload.length, 1);
    return new Response(Buffer.concat([header, payload]), { headers: { 'Content-Type': 'application/connect+json' } });
  };
  const fetch = vi.fn(async input => String(input).endsWith('/GetCascadeTrajectory')
    ? Response.json({ trajectory: { cascadeId: nativeSessionId, trajectoryId: 'goal-trajectory', queuedMessages: [] } })
    : streamResponse());
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory, homeDirectory: home, importHome: home,
    observationIntervalMs: 60_000, env: { EXTALIA_SECRET_STORE: 'memory', PATH: '', ANTIGRAVITY_LS_ADDRESS: 'localhost:63388', ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-goal' }, fetch });
  try {
    const { host } = runtime;
    const workspaceId = await observeWorkspace(host, project, 'Observed project');
    const submit = await pausedTeam(host, workspaceId);
    await runtime.hooks!.listen();
    await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: nativeSessionId, cwd: project, intent: 'Watching native goal' } },
    }, { extaliaHome: dataDirectory, app: 'antigravity' });
    const observed = async () => (await host.getState()).sessions.find(item => item.observation?.nativeSessionId === nativeSessionId);
    await vi.waitFor(async () => expect((await observed())?.workspaceId).toBe(workspaceId));
    const sessionId = (await observed())!.id;
    const read = () => host.observedNativeQueueStatus!(sessionId);
    const active = await read();
    expect(active).toMatchObject({ threadId: nativeSessionId, state: 'ready', items: [], goal: { objective: 'Check', status: 'active' } });
    const goalId = active.goal && active.goal !== null ? active.goal.instanceId : '';
    expect(goalId).toMatch(/^[a-f0-9]{64}$/);
    const source = { sourceId: 'antigravity', sessionId, threadId: nativeSessionId, goalId } as TeamSourceLink & { goalId: string };
    const withoutId = { sourceId: 'antigravity', sessionId, threadId: nativeSessionId } as TeamSourceLink;
    expect((await submit(withoutId, 'Check')).admission?.state).toBe('rejected');
    expect((await submit({ ...source, goalId: '0'.repeat(64) }, 'Check')).admission?.state).toBe('rejected');
    expect((await submit(source, 'Different text')).admission?.state).toBe('rejected');
    expect((await submit(source, 'Check')).admission?.state).toBe('accepted');

    goal = { ...goal, state: 'STATE_CANCELLED' };
    expect((await submit(source, 'Check')).admission?.state).toBe('rejected');
    goal = { ...goal, state: 'STATE_COMPLETE' };
    expect((await submit(source, 'Check')).admission?.state).toBe('rejected');
    goal = { goalText: 'Check', state: 'STATE_ACTIVE', startedAt: '2026-12-31T02:00:00Z' };
    const replacement = await read();
    expect(replacement.goal?.instanceId).not.toBe(goalId);
    expect((await submit(source, 'Check')).admission?.state).toBe('rejected');
    expect(replacement.items).toEqual([]);
    const queued = await host.observeTeam!({ action: 'read', workspaceId });
    goal = { ...goal, goalText: 'Same session but a different goal' };
    const inspected = await host.observeTeam!({ action: 'inspectQueuedSource', workspaceId, revision: queued.revision, itemId: queued.queue![0]!.id });
    expect(inspected.queuedSources).toEqual([{ itemId: queued.queue![0]!.id, state: 'changed' }]);
    await expect(host.observeTeam!({ action: 'refreshQueuedSource', workspaceId, revision: queued.revision,
      itemId: queued.queue![0]!.id, goal: goal.goalText })).rejects.toThrow();
    expect((await host.observeTeam!({ action: 'read', workspaceId })).queue).toEqual(queued.queue);
    expect(fetch.mock.calls.some(([input]) => String(input).endsWith('/SendUserCascadeMessage'))).toBe(false);
    expect(teamAsk).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('keeps a Codex consultation on hold through the real host until the same goal is active and access is restored', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const sessions = path.join(home, '.codex', 'sessions'), threadId = randomUUID();
  await mkdir(sessions, { recursive: true }); await mkdir(project);
  await writeFile(path.join(sessions, 'rollout.jsonl'), [
    { type: 'session_meta', payload: { id: threadId, cwd: project, timestamp: '2026-11-08T00:00:00.000Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check goal status' }] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const objective = 'Examine the status report';
  let status: 'active' | 'paused' = 'active';
  const read = vi.fn(async () => ({ items: [], goal: { objective, status, codexCreatedAt: 123 } }));
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', EXTALIA_CODEX_BIN: process.execPath, PATH: '' }, observedCodexNativeQueueRead: read,
    fetch: async () => { throw new Error('Unexpected external request'); }, observationIntervalMs: 60_000 });
  const { host } = runtime;
  try {
    const workspaceId = await observeWorkspace(host, project, 'Held goal workspace');
    const submit = await pausedTeam(host, workspaceId);
    const scan = await host.scanImports(['codex']);
    const state = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const source = { sourceId: 'codex', sessionId: state.sessions[0]!.id, threadId } as const;
    const queued = await submit(source, objective);
    expect(queued.admission?.state).toBe('accepted');
    teamAsk.mockImplementationOnce(async () => {
      status = 'paused';
      return JSON.stringify({ action: 'final', text: 'The check is complete.' });
    });
    await host.observeTeam!({ action: 'resumeQueue', workspaceId, revision: queued.revision });
    const current = () => host.observeTeam!({ action: 'read', workspaceId });
    await vi.waitFor(async () => expect((await current()).runs[0]).toMatchObject({ status: 'paused', sourcePaused: true }));
    const held = await current();
    const runId = held.runs[0]!.id;
    const thread = async () => (await host.observeTeam!({ action: 'readSupervisorThread', workspaceId,
      conversation: source })).supervisorThread?.entries;
    expect(await thread()).toEqual([{ id: runId, goal: objective, supervisor: held.supervisor, linked: 'goal',
      status: 'paused', sourceState: 'paused' }]);
    const resume = () => host.observeTeam!({ action: 'resume', workspaceId, revision: held.revision, runId });
    await expect(resume()).rejects.toThrow();
    await host.setHookPrivacy({ labelsOnly: true });
    status = 'active';
    await expect(thread()).rejects.toThrow();
    await expect(resume()).rejects.toThrow();
    expect((await current()).runs[0]).toMatchObject({ status: 'paused', sourcePaused: true });
    await host.setHookPrivacy({ labelsOnly: false });
    await resume();
    await vi.waitFor(async () => expect((await current()).runs[0]).toMatchObject({ id: runId, status: 'completed',
      steps: [{ status: 'completed', text: 'The check is complete.' }] }));
    expect(await thread()).toEqual([{ id: runId, goal: objective, supervisor: held.supervisor, linked: 'goal',
      status: 'completed', answer: 'The check is complete.' }]);
    expect(teamAsk).toHaveBeenCalledTimes(1);
  } finally {
    teamAsk.mockReset();
    await runtime.close();
  }
});

it('reconciles paused links without an inspector and stops reading while the host is private', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const sessions = path.join(home, '.codex', 'sessions'), threadId = randomUUID();
  await mkdir(sessions, { recursive: true }); await mkdir(project);
  await writeFile(path.join(sessions, 'rollout.jsonl'), [
    { type: 'session_meta', payload: { id: threadId, cwd: project, timestamp: '2026-11-08T00:00:00.000Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review the example' }] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const objective = 'Review the report', prompt = 'Verify the test count';
  let completed = false;
  const read = vi.fn(async () => ({
    items: completed ? [] : [{ id: 'pending', text: prompt, nonTextItems: 0 }],
    goal: { objective, status: completed ? 'complete' as const : 'active' as const, codexCreatedAt: 123 },
  }));
  const fetch = vi.fn(async () => { throw new Error('Unexpected external request'); });
  const watch = ObserveTeams.prototype.startSourceWatch;
  let ticks = 0;
  // Exercise the actual service wiring and privacy boundary, shortening only the timer.
  const start = vi.spyOn(ObserveTeams.prototype, 'startSourceWatch').mockImplementationOnce(function (this: ObserveTeams, scopes) {
    watch.call(this, () => { ticks++; return scopes(); }, 25);
  });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', EXTALIA_CODEX_BIN: process.execPath, PATH: '' }, observedCodexNativeQueueRead: read,
    fetch, observationIntervalMs: 60_000 }).finally(() => start.mockRestore());
  const { host } = runtime;
  const asks = teamAsk.mock.calls.length;
  try {
    const workspaceId = await observeWorkspace(host, project, 'Queue workspace');
    const submit = await pausedTeam(host, workspaceId);
    const scan = await host.scanImports(['codex']);
    const state = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const link = { sourceId: 'codex', sessionId: state.sessions[0]!.id, threadId } as const;
    const saved = await submit({ ...link, itemId: 'pending' }, prompt);
    const queued = await submit({ ...link, codexCreatedAt: 123 }, objective);
    expect(saved.admission?.state).toBe('accepted');
    expect(queued.admission?.state).toBe('accepted');
    await host.setHookPrivacy({ labelsOnly: true });
    completed = true;
    const baseline = ticks;
    read.mockClear();
    await vi.waitFor(() => expect(ticks).toBeGreaterThan(baseline + 1));
    expect(read).not.toHaveBeenCalled();
    const policy = () => host.observeTeam!({ action: 'policy', workspaceId });
    expect((await policy()).activity).toEqual({ queued: 2, paused: true });
    await host.setHookPrivacy({ labelsOnly: false });
    await vi.waitFor(async () => expect((await policy()).activity).toEqual({ queued: 0, paused: true, held: 1 }), { timeout: 3000 });
    expect(JSON.stringify(await policy())).not.toContain(prompt);
    const result = await host.observeTeam!({ action: 'read', workspaceId });
    expect(result.heldPrompts).toMatchObject([{ item: { goal: prompt, id: saved.admission!.id } }]);
    expect(result.sourceClosures).toMatchObject([{ goal: objective, itemId: queued.admission!.id, outcome: 'complete' }]);
    expect(result.revision).toBe(queued.revision + 2);
    expect(result.runs).toEqual([]);
    expect(teamAsk).toHaveBeenCalledTimes(asks);
    expect(fetch).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('follows new Claude journal entries and a goal into the paused supervisor queue, then stops offline', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const sessions = path.join(home, '.claude', 'projects', 'project'), threadId = randomUUID();
  const journal = path.join(sessions, threadId + '.jsonl'), timestamp = '2026-11-08T00:00:00.000Z';
  await mkdir(sessions, { recursive: true }); await mkdir(project);
  const row = (fields: object) => JSON.stringify({ sessionId: threadId, timestamp, ...fields }) + '\n';
  const prompt = (content: string) => row({ type: 'queue-operation', operation: 'enqueue', content });
  await writeFile(journal, row({ type: 'assistant', cwd: project, message: { content: 'Initial reply', stop_reason: 'end_turn' } })
    + prompt('Already waiting'));
  const fetch = vi.fn(async () => { throw new Error('No provider calls expected'); });
  const original = ObserveTeams.prototype.startSourceWatch;
  const start = vi.spyOn(ObserveTeams.prototype, 'startSourceWatch').mockImplementationOnce(function (this: ObserveTeams, scopes) {
    original.call(this, scopes, 30);
  });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', PATH: '' }, fetch, observationIntervalMs: 60_000 }).finally(() => start.mockRestore());
  const { host } = runtime;
  const asks = teamAsk.mock.calls.length;
  try {
    const workspaceId = await observeWorkspace(host, project, 'Journal workspace');
    const saved = await host.observeTeam!({ action: 'save', workspaceId, revision: 0,
      policy: { supervisor: { id: 'test-runtime', model: 'example-model' }, workers: [] } });
    const scan = await host.scanImports(['claude-code']);
    const state = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const source = { sourceId: 'claude-code', sessionId: state.sessions[0]!.id, threadId } as const;
    const active = await host.observeTeam!({ action: 'startSourceFeed', workspaceId, source, revision: saved.revision, routeKey: saved.routeKey! });
    expect(active.queue).toEqual([]);
    expect(active.sourceFeeds).toEqual([{ source }]);
    const goalId = randomUUID();
    await appendFile(journal, prompt('Verify the result') + prompt('/clear') + row({ type: 'attachment', uuid: goalId,
      attachment: { type: 'goal_status', condition: 'Check the example', sentinel: true, met: false } }));
    const inspect = () => host.observeTeam!({ action: 'read', workspaceId });
    await vi.waitFor(async () => expect((await inspect()).queue).toHaveLength(2), { timeout: 3000 });
    const queued = await inspect();
    expect(queued.queuePaused).toBe(true);
    expect(queued.queue).toMatchObject([
      { source: { ...source, goalId }, goal: 'Check the example', supervisor: saved.supervisor },
      { source: { ...source, itemId: 'event-2' }, goal: 'Verify the result', supervisor: saved.supervisor },
    ]);
    expect(queued.runs).toEqual([]);
    const summary = await host.observeTeam!({ action: 'policy', workspaceId });
    expect(summary.sourceFeeds).toBeUndefined();
    expect(JSON.stringify(summary)).not.toContain(threadId);
    await host.setHookPrivacy({ labelsOnly: true });
    const stopped = await host.observeTeam!({ action: 'stopSourceFeed', workspaceId, source, revision: queued.revision, routeKey: queued.routeKey! });
    expect(stopped.sourceFeeds).toEqual([]);
    expect(stopped.queue).toEqual(queued.queue);
    expect(teamAsk).toHaveBeenCalledTimes(asks);
    expect(fetch).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('uses an open Observe queue refresh to wake its subscribed Team feed before the background interval', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project'), other = path.join(root, 'other');
  const sessions = path.join(home, '.claude', 'projects', 'project'), threadId = randomUUID();
  const journal = path.join(sessions, threadId + '.jsonl'), timestamp = '2026-11-08T00:00:00.000Z';
  await mkdir(sessions, { recursive: true }); await mkdir(project); await mkdir(other);
  const row = (fields: object) => JSON.stringify({ sessionId: threadId, timestamp, ...fields }) + '\n';
  const prompt = (content: string) => row({ type: 'queue-operation', operation: 'enqueue', content });
  await writeFile(journal, row({ type: 'assistant', cwd: project, message: { content: 'Initial reply', stop_reason: 'end_turn' } }) + prompt('Already waiting'));
  const fetch = vi.fn(async () => { throw new Error('No provider calls expected'); });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', PATH: '' }, fetch, observationIntervalMs: 60_000 });
  const { host } = runtime;
  const asks = teamAsk.mock.calls.length;
  try {
    const workspaceId = await observeWorkspace(host, project, 'Prompt refresh workspace');
    const otherId = await observeWorkspace(host, other, 'Other workspace');
    const saved = await host.observeTeam!({ action: 'save', workspaceId, revision: 0,
      policy: { supervisor: { id: 'test-runtime', model: 'example-model' }, workers: [] } });
    const scan = await host.scanImports(['claude-code']);
    const state = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const source = { sourceId: 'claude-code', sessionId: state.sessions[0]!.id, threadId } as const;
    const followed = await host.observeTeam!({ action: 'startSourceFeed', workspaceId, source,
      revision: saved.revision, routeKey: saved.routeKey! });
    expect(followed.sourceFeeds).toEqual([{ source }]);
    expect(followed.queue).toEqual([]);

    const goalId = randomUUID();
    await appendFile(journal, prompt('Write a short report')
      + row({ type: 'attachment', uuid: goalId, attachment: { type: 'goal_status', condition: 'Check the final result', sentinel: true, met: false } }));

    // A real status read represents the open Observe queue poll. The 15-second
    // background timer remains at its production interval for this integration.
    const native = await host.observedNativeQueueStatus!(source.sessionId);
    expect(native).toMatchObject({ state: 'ready', sessionId: source.sessionId, threadId });
    expect(native.items.map(item => item.text)).toContain('Write a short report');
    const inspect = () => host.observeTeam!({ action: 'read', workspaceId });
    const updated = await vi.waitFor(async () => {
      const snapshot = await inspect();
      expect(snapshot.queue).toHaveLength(2);
      return snapshot;
    }, { timeout: 3000, interval: 20 });

    expect(updated.queuePaused).toBe(true);
    expect(updated.queue).toMatchObject([
      { source: { ...source, goalId }, goal: 'Check the final result', supervisor: saved.supervisor },
      { source: { ...source, itemId: 'event-2' }, goal: 'Write a short report', supervisor: saved.supervisor },
    ]);
    const thread = (id: string) => host.observeTeam!({ action: 'readSupervisorThread', workspaceId: id, conversation: source });
    const entries = (await thread(workspaceId)).supervisorThread?.entries;
    expect(entries).toMatchObject([
      { linked: 'goal', goal: 'Check the final result', position: 1 },
      { linked: 'prompt', goal: 'Write a short report', position: 2 },
    ]);
    expect(JSON.stringify(entries)).not.toContain(goalId);
    expect(JSON.stringify(entries)).not.toContain('Already waiting');
    await expect(thread(otherId)).rejects.toThrow();
    const otherPolicy = await host.observeTeam!({ action: 'policy', workspaceId: otherId });
    expect(JSON.stringify(otherPolicy)).not.toContain(threadId);
    expect(teamAsk).toHaveBeenCalledTimes(asks);
    expect(fetch).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it('opens a Team conversation only while Claude Code is watched in its own workspace and privacy permits it', async () => {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const other = path.join(root, 'other'), threadId = randomUUID();
  const sessions = path.join(home, '.claude', 'projects', 'project');
  await mkdir(sessions, { recursive: true }); await mkdir(project); await mkdir(other);
  const journal = path.join(sessions, threadId + '.jsonl');
  const original = JSON.stringify({ sessionId: threadId, timestamp: '2026-11-08T00:00:00.000Z', type: 'assistant',
    cwd: project, message: { content: 'Private transcript', stop_reason: 'end_turn' } }) + '\n';
  await writeFile(journal, original);
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home,
    importHome: home, env: { EXTALIA_SECRET_STORE: 'memory', PATH: '' }, observationIntervalMs: 60_000 });
  const { host } = runtime;
  try {
    const workspaceId = await observeWorkspace(host, project, 'Conversation');
    const otherId = await observeWorkspace(host, other, 'Unrelated');
    const scan = await host.scanImports(['claude-code']);
    const state = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const conversation = { sourceId: 'claude-code', sessionId: state.sessions[0]!.id, threadId } as const;
    await pausedTeam(host, workspaceId);
    const policy = () => host.observeTeam!({ action: 'policy', workspaceId, threadFor: conversation });
    const read = (id = workspaceId) => host.observeTeam!({ action: 'readSupervisorThread', workspaceId: id, conversation });
    const saved = await policy();
    expect(saved.supervisorThreads).toBe(true);
    const goal = 'Review these changes';
    await host.observeTeam!({ action: 'submit', workspaceId, routeKey: saved.routeKey!, conversation, id: randomUUID(), goal });
    const snapshot = await read();
    expect(snapshot.supervisorThread?.entries).toMatchObject([{ goal, position: 1, status: 'queued' }]);
    expect(JSON.stringify(snapshot)).not.toContain('Private transcript');
    await expect(read(otherId)).rejects.toThrow();
    await host.setHookPrivacy({ labelsOnly: true });
    expect((await policy()).supervisorThreads).toBeUndefined();
    await expect(read()).rejects.toThrow();
    expect(await readFile(journal, 'utf8')).toBe(original);
  } finally { await runtime.close(); }
});
