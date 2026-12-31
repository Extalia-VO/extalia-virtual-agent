import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ObserveTeams } from '../src/observeTeam.js';
import { createAgentHost } from '../src/service.js';
import { useTempDirs } from './helpers.js';

const ask = vi.hoisted(() => vi.fn(async () => JSON.stringify({ action: 'final', text: 'Checked' })));
vi.mock('../src/observeTeamAdapters.js', () => ({ observeTeamAdapters: () => ({
  discover: async () => ({ runtimes: [{ id: 'test', name: 'Supervisor', models: ['primary', 'alternate'] }], partial: false }),
  ask,
}) }));
const temporary = useTempDirs();
afterEach(() => { vi.restoreAllMocks(); ask.mockClear(); });

async function fixture() {
  const root = await realpath(await temporary()), home = path.join(root, 'home'), project = path.join(root, 'project');
  const sessions = path.join(home, '.claude', 'projects', 'project'), threadId = randomUUID();
  await mkdir(sessions, { recursive: true }); await mkdir(project);
  const journal = path.join(sessions, threadId + '.jsonl');
  const original = JSON.stringify({ sessionId: threadId, timestamp: '2026-11-08T00:00:00.000Z', type: 'assistant',
    cwd: project, message: { content: 'Other conversation text', stop_reason: 'end_turn' } }) + '\n';
  await writeFile(journal, original);
  const open = () => createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: path.join(root, 'data'), homeDirectory: home,
    importHome: home, env: { EXTALIA_SECRET_STORE: 'memory', PATH: '' }, observationIntervalMs: 60_000 });
  const runtime = await open();
  const { host } = runtime;
  try {
    const saved = await host.saveWorkspace({ mode: 'observe', name: 'Review', projectLocation: project,
      permissions: { fileWrite: 'ask', commands: 'ask' } });
    const workspaceId = saved.workspaces.find(workspace => workspace.name === 'Review')!.id;
    const scan = await host.scanImports(['claude-code']);
    const state = await host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const sessionId = state.sessions[0]!.id;
    const conversation = { sourceId: 'claude-code', sessionId, threadId } as const;
    const policy = { supervisor: { id: 'test', model: 'primary' }, workers: [] };
    const team = await host.observeTeam!({ action: 'save', workspaceId, revision: 0, policy });
    const route = { workspaceId, routeKey: team.routeKey! };
    const initial = await host.promptQueueStatus!(sessionId);
    const first = await host.changePromptQueue!(sessionId, { action: 'add', revision: initial.revision,
      text: 'Review this draft', attachmentIds: [], start: false });
    const second = await host.changePromptQueue!(sessionId, { action: 'add', revision: first.revision,
      text: 'Keep this local', attachmentIds: [], start: false });
    const itemId = second.items[0]!.id;
    const move = { action: 'moveToSupervisor', itemId, revision: second.revision, route, conversation } as const;
    return { runtime, open, host, conversation, sessionId, workspaceId, move, journal, original, team, second };
  } catch (error) { await runtime.close(); throw error; }
}

it('moves a local prompt to its watched supervisor once, leaving the neighboring prompt and native transcript alone', async () => {
  const { runtime, host, workspaceId, conversation, sessionId, move, journal, original, second } = await fixture();
  try {
    expect(second).toMatchObject({ paused: true, canMoveToSupervisor: true });
    await expect(host.changePromptQueue!(sessionId, { ...move, conversation: { ...conversation, threadId: randomUUID() } })).rejects.toThrow();
    await expect(host.changePromptQueue!(sessionId, { ...move, route: { workspaceId, routeKey: '0'.repeat(64) } })).rejects.toThrow();
    expect((await host.promptQueueStatus!(sessionId)).revision).toEqual(move.revision);
    const result = await host.changePromptQueue!(sessionId, move);
    expect(result).toMatchObject({ paused: true, supervisorMove: { itemId: move.itemId, outcome: 'accepted' } });
    expect(result.items).toEqual([second.items[1]]);
    await expect(host.changePromptQueue!(sessionId, move)).rejects.toThrow();
    await vi.waitFor(async () => {
      const thread = await host.observeTeam!({ action: 'readSupervisorThread', workspaceId, conversation });
      expect(thread.supervisorThread?.entries).toMatchObject([{ id: move.itemId, goal: 'Review this draft',
        status: 'completed', answer: 'Checked' }]);
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(ask.mock.calls)).not.toMatch(/Keep this local|Other conversation text/);
    expect(await readFile(journal, 'utf8')).toBe(original);
  } finally { await runtime.close(); }
});

it('checks a lost admission after restart against the original route even if the supervisor has changed', async () => {
  const prepare = ObserveTeams.prototype.prepareSupervisorTransfer;
  const spy = vi.spyOn(ObserveTeams.prototype, 'prepareSupervisorTransfer').mockImplementation(function (this: ObserveTeams, ...args) {
    const admit = prepare.apply(this, args);
    if (!admit || args[4]) return admit;
    return async () => { await admit(); throw new Error('Response dropped after Team admission'); };
  });
  const { runtime, open, host, workspaceId, conversation, sessionId, team, move, second } = await fixture();
  try {
    await host.observeTeam!({ action: 'pauseQueue', workspaceId, revision: team.revision });
    const uncertain = await host.changePromptQueue!(sessionId, move);
    expect(uncertain.items[0]).toMatchObject({ state: 'unknown', supervisorTransfer: move.route });
    const current = await host.observeTeam!({ action: 'read', workspaceId });
    expect(current.queue).toHaveLength(1);
    await host.observeTeam!({ action: 'save', workspaceId, revision: current.revision,
      policy: { supervisor: { id: 'test', model: 'alternate' }, workers: [] } });
  } finally { await runtime.close(); spy.mockRestore(); }
  const reopened = await open();
  try {
    const api = reopened.host;
    const pending = await api.promptQueueStatus!(sessionId);
    expect(pending.items[0]?.state).toBe('unknown');
    const result = await api.changePromptQueue!(sessionId, { action: 'verifySupervisor', itemId: move.itemId,
      revision: pending.revision, conversation });
    expect(result.supervisorMove).toEqual({ itemId: move.itemId, outcome: 'accepted' });
    expect(result.items).toEqual([second.items[1]]);
    const current = await api.observeTeam!({ action: 'read', workspaceId });
    expect(current.queue).toMatchObject([{ id: move.itemId, supervisor: { model: 'primary' } }]);
    expect(current.supervisor?.model).toBe('alternate');
    expect(ask).not.toHaveBeenCalled();
  } finally { await reopened.close(); }
});
