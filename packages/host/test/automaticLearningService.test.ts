import { generatedSkillMetadata, completeSkillInstructions } from './generatedSkillFixtures.js';
import { skillStoragePaths } from '../src/skillStorage.js';
import { createAgentHost } from '../src/service.js';
import { chmod, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtaliaEvent } from '@extalia/protocol';
import type { ToolSpec } from '@extalia/runtime';
import { type AgentHostRuntime } from '../src/service.js';
import { useTempDirs } from './helpers.js';
import { DAEMON_BINARY, HAS_DAEMON } from './daemonBackend.js';
import { learningObservedFixture } from './learningObservedFixture.js';
import { DaemonSidecar } from '../src/daemon/index.js';
import { RustLearningBackend, type RustLearningAction, type RustLearningInputs, type RustLearningResults } from '../src/rustLearning.js';

const temp = useTempDirs();
const runtimes: AgentHostRuntime[] = [];
const importedSkillStores: string[] = [];
afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.close();
  while (importedSkillStores.length) await unlockStore(importedSkillStores.pop()!);
});
/** Imported registry objects are deliberately immutable; unlock only after the host closes for temp cleanup. */
async function unlockStore(directory: string): Promise<void> {
  const info = await lstat(directory).catch(() => undefined);
  if (!info || info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory)) await unlockStore(path.join(directory, entry));
  } else await chmod(directory, 0o600);
}
interface Body { model: string; messages: { role: string; content?: string }[]; tools?: { function: { name: string } }[] }
type Reply = { text: string } | { tool: string; args: Record<string, unknown> };
const curator = (body: Body) => body.messages[0]?.content?.startsWith('You are a bounded post-task Skills curator.') ?? false;
function response(reply: Reply, call: number) {
  const delta = 'tool' in reply ? { tool_calls: [{ index: 0, id: `call-${call}`, function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] } : { content: reply.text };
  return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: 'tool' in reply ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};

async function fixture(options: { enabled?: boolean; history?: boolean; skills?: boolean; isolated?: boolean; holdCurator?: Promise<void>; holdSource?: Promise<void>;
  lesson?: string; curatorFailure?: 'invalid-request' | 'refusal'; sourceReadCount?: number;
  defaultScope?: 'managed' | 'custom'; profileAlias?: string } = {}) {
  const root = await temp('extalia-automatic-learning-'), data = path.join(root, 'data'), home = path.join(root, 'home'), project = path.join(root, 'project');
  if (options.skills) importedSkillStores.push(skillStoragePaths(data).root);
  await mkdir(home); await mkdir(project); await writeFile(path.join(project, 'parser.txt'), 'Validate input before saving parsed data.');
  if (options.profileAlias) {
    await mkdir(path.join(data, 'config'), { recursive: true });
    await writeFile(path.join(data, 'config', 'extalia.json'), JSON.stringify({ schema: 'extalia.host-config.v1', setupComplete: false,
      profile: { id: options.profileAlias, name: 'Fixture profile' }, connections: [], workspaces: [] }));
  }
  const requests: Body[] = [], events: ExtaliaEvent[] = [], curatorSignals: (AbortSignal | null | undefined)[] = [], readPrompts = new Map<string, number>();
  const runtimeOptions = {
    kind: 'bridge', version: 'test', dataDirectory: data, homeDirectory: home, importHome: home,
    env: { EXTALIA_SECRET_STORE: 'memory', EXTALIA_NATIVE_CORE: 'typescript', EXTALIA_DAEMON_PATH: DAEMON_BINARY, EXTALIA_HERMES_BIN: path.join(root, 'missing'), PATH: '' },
    fetch: async (url, init) => {
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'fixture-model' }] });
      const body = JSON.parse(String(init?.body)) as Body; requests.push(body);
      const call = requests.length;
      if (curator(body)) {
        curatorSignals.push(init?.signal);
        if (body.messages.at(-1)?.role === 'tool') throw new Error('A terminal submission must not request another model completion.');
        await options.holdCurator;
        if (options.curatorFailure === 'invalid-request') return Response.json({ error: { message: 'Synthetic provider rejection with private fixture details.', type: 'invalid_request_error' } }, { status: 400 });
        if (options.curatorFailure === 'refusal') return new Response(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'content_filter' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
        const prompt = body.messages.find(item => item.role === 'user')!.content!;
        const evidence = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { id: string }[];
        return response({ tool: 'submit_learning', args: { title: 'Completed-task finding', lesson: options.lesson ?? 'Validate input before saving parsed data and report validation failures.', evidenceIds: evidence.map(item => item.id),
          ...(options.skills ? { skill: { name: 'validate-before-saving', description: 'Validate before saving', ...generatedSkillMetadata(), instructions: completeSkillInstructions('Validate input before saving and report failures.') } } : {}),
        } }, call);
      }
      const prompt = body.messages.filter(item => item.role === 'user').at(-1)?.content ?? '';
      if (prompt.startsWith('Recall')) {
        const results = body.messages.filter(item => item.role === 'tool');
        if (!results.length) return response({ tool: 'knowledge_search', args: { query: 'parser' } }, call);
        if (results.length === 1) {
          const hits = JSON.parse(results[0]!.content!).hits as { path: string }[];
          if (hits[0]) return response({ tool: 'knowledge_read', args: { path: hits[0].path } }, call);
        }
        return response({ text: 'Recalled the managed note.' }, call);
      }
      if (prompt.startsWith('Hold')) await options.holdSource;
      if (prompt.startsWith('Read') && (readPrompts.get(prompt) ?? 0) < (options.sourceReadCount ?? 1)) {
        readPrompts.set(prompt, (readPrompts.get(prompt) ?? 0) + 1); return response({ tool: 'read_file', args: { path: 'parser.txt' } }, call);
      }
      return response({ text: 'Source task completed.' }, call);
    },
  } satisfies Parameters<typeof createAgentHost>[0];
  let runtime = await createAgentHost(runtimeOptions);
  runtimes.push(runtime);
  const host = runtime.host; host.subscribe(event => events.push(event));
  const connection = (await host.saveConnection({ name: 'Fixture', preset: 'custom', api: 'openai-chat', baseUrl: 'https://example.com/v1', model: 'fixture-model', credential: { kind: 'none' }, features: { memory: 'off', skills: options.skills ? 'extalia' : 'off', history: options.history ?? true }, orchestration: { enabled: false, maxDelegations: 0, tiers: {} } })).connections[0]!;
  const workspace = (await host.saveWorkspace({ name: 'Fixture', projectLocation: project, connectionId: connection.id, ...(options.isolated ? { crossWorkspaceAccess: 'isolated' } : {}), permissions: { fileWrite: 'ask', commands: 'ask' } })).workspaces[0]!;
  let otherWorkspace: typeof workspace | undefined, otherSession: { id: string } | undefined;
  if (options.isolated) {
    const otherProject = path.join(root, 'other-project'); await mkdir(otherProject);
    const saved = await host.saveConnection({ name: 'Other profile connection', preset: 'custom', api: 'openai-chat', baseUrl: 'https://other.example/v1', model: 'fixture-model', credential: { kind: 'none' }, features: { memory: 'off', skills: 'off', history: true } });
    const otherConnection = saved.connections.find(item => item.name === 'Other profile connection')!;
    otherWorkspace = (await host.saveWorkspace({ name: 'Other project', projectLocation: otherProject, connectionId: otherConnection.id, permissions: { fileWrite: 'ask', commands: 'ask' } })).workspaces.find(item => item.id !== workspace.id)!;
    otherSession = await host.createSession(otherWorkspace.id);
  }
  if (options.defaultScope === 'custom') {
    const vault = path.join(root, 'custom-default'); await mkdir(vault); await mkdir(path.join(vault, '.obsidian'));
    await writeFile(path.join(vault, '.obsidian', 'preferences.json'), '{"unchanged":true}\n');
    await host.setKnowledgeVaultRoot!(vault);
  }
  const before = await host.listVaultProfiles!();
  const catalog = await host.saveVaultProfile!({ ...(options.defaultScope ? { id: before.defaultProfileId } : {}), name: 'Learning fixture', vaultRoot: null, workspaceIds: [workspace.id], minutesEnabled: false,
    automaticLearning: { enabled: options.enabled ?? true, skills: options.skills ?? false, notes: true }, expectedRevision: before.revision });
  const profile = catalog.profiles.find(item => item.workspaceIds.includes(workspace.id))!;
  const session = await host.createSession(workspace.id);
  return { root, data, requests, curatorSignals, events, session, workspace, profile, connection, otherWorkspace, otherSession,
    get runtime() { return runtime; }, get host() { return runtime.host; },
    async restart() {
      await runtime.close();
      runtime = await createAgentHost(runtimeOptions); runtimes.push(runtime);
      runtime.host.subscribe(event => events.push(event));
    },
  };
}
// Real daemon startup and durable publication share the full suite's filesystem/CPU.
// Keep the exact physical-idle assertion within the repository's 15-second test budget.
const idle = async (runtime: AgentHostRuntime) => { await vi.waitFor(() => expect(runtime.isBusy()).toBe(false), { timeout: 10_000, interval: 5 }); };
const noteFiles = async (root: string, workspace: string) => readdir(path.join(root, 'Learning', workspace)).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });

async function runNow(f: Awaited<ReturnType<typeof fixture>>) {
  const snapshot = await f.host.learningSchedule!();
  const job = snapshot.jobs.find(item => item.state === 'scheduled')!;
  expect(job).toBeDefined();
  return f.host.changeLearningSchedule!(job.id, snapshot.revision, 'run-now');
}
const settledLearning = async (f: Awaited<ReturnType<typeof fixture>>) => {
  // The full suite shares CPU with several real daemon and filesystem owners.
  await vi.waitFor(async () => expect((await f.host.learningSchedule!()).jobs.some(job => ['completed', 'partial', 'failed'].includes(job.state))).toBe(true), { timeout: 10_000, interval: 5 });
  await idle(f.runtime);
};

describe.skipIf(process.platform === 'win32')('saved profile automatic learning through the Native host', () => {
  it.skipIf(!HAS_DAEMON).each([{ isolated: false, snooze: false }, { isolated: true, snooze: true }])('restores an unentered source and its full chosen quiet interval after restart (%j)', async settings => {
    const f = await fixture({ isolated: settings.isolated });
    await f.host.sendPrompt(f.session.id, 'Read the parser and retain this completed task before idle.'); await idle(f.runtime);
    let snapshot = await f.host.learningSchedule!();
    const initial = snapshot.jobs.find(job => job.state === 'scheduled')!;
    expect(initial).toMatchObject({ workspaceId: f.workspace.id, profileId: f.profile.id });
    if (settings.snooze) await f.host.changeLearningSchedule!(initial.id, snapshot.revision, 'snooze');
    expect(f.requests.filter(curator)).toHaveLength(0);
    expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
    await f.restart();
    snapshot = await f.host.learningSchedule!();
    const restored = snapshot.jobs.find(job => job.id === initial.id)!;
    expect(restored).toMatchObject({ state: 'scheduled', workspaceId: f.workspace.id, profileId: f.profile.id,
      sessionId: f.session.id, delaySeconds: settings.snooze ? 600 : 60 });
    expect(Date.parse(restored.dueAt) - Date.now()).toBeGreaterThan(settings.snooze ? 595_000 : 55_000);
    expect(snapshot.jobs.filter(job => job.recovery)).toEqual([]);
    expect(f.requests.filter(curator)).toHaveLength(0);
    await runNow(f); await settledLearning(f);
    expect(f.requests.filter(curator)).toHaveLength(1);
    expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
    await f.restart();
    expect((await f.host.learningSchedule!()).jobs).toEqual([]);
    expect(f.requests.filter(curator)).toHaveLength(1);
  });

  it.skipIf(!HAS_DAEMON)('drains a source capture accepted before shutdown even while evidence intake is pending', async () => {
    const f = await fixture(), entered = deferred(), release = deferred();
    const original = RustLearningBackend.prototype.process;
    let intercepted = false;
    const spy = vi.spyOn(RustLearningBackend.prototype, 'process').mockImplementation(async function<A extends RustLearningAction>(this: RustLearningBackend, action: A, input: RustLearningInputs[A]): Promise<RustLearningResults[A]> {
      if (!intercepted && action === 'evidence.append') { intercepted = true; entered.resolve(); await release.promise; }
      return original.call(this, action, input) as Promise<RustLearningResults[A]>;
    });
    try {
      await f.host.sendPrompt(f.session.id, 'Read the parser and retain the completed source during shutdown.');
      await entered.promise;
      let closed = false;
      const closing = f.runtime.close().then(() => { closed = true; });
      await Promise.resolve(); expect(closed).toBe(false);
      release.resolve(); await closing;
      expect(spy.mock.calls.some(call => call[0] === 'queue.capture')).toBe(true);
      expect(f.requests.filter(curator)).toHaveLength(0);
    } finally { release.resolve(); spy.mockRestore(); }
    await f.restart();
    expect((await f.host.learningSchedule!()).jobs).toEqual([expect.objectContaining({ state: 'scheduled', sessionId: f.session.id, profileId: f.profile.id })]);
    await runNow(f); await settledLearning(f);
    expect(f.requests.filter(curator)).toHaveLength(1);
  });

  it.skipIf(!HAS_DAEMON)('never restores queued work after its profile consent is revoked', async () => {
    const f = await fixture();
    await f.host.sendPrompt(f.session.id, 'Read the parser before the learning setting changes.'); await idle(f.runtime);
    expect((await f.host.learningSchedule!()).jobs.some(job => job.state === 'scheduled')).toBe(true);
    const profiles = await f.host.listVaultProfiles!();
    await f.host.saveVaultProfile!({ id: f.profile.id, name: f.profile.name, vaultRoot: null, workspaceIds: [f.workspace.id], minutesEnabled: false,
      automaticLearning: { enabled: false, skills: false, notes: true }, expectedRevision: profiles.revision });
    await f.restart();
    expect((await f.host.learningSchedule!()).jobs).toEqual([]);
    expect(f.requests.filter(curator)).toHaveLength(0);
    expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
  });


  it.skipIf(!HAS_DAEMON).each(['resumable', 'publication'] as const)('resumes a real %s checkpoint through the restarted host and current profile', async retained => {
    const f = await fixture();
    await f.host.sendPrompt(f.session.id, 'Read the parser and preserve verified validation guidance.');
    await idle(f.runtime); await runNow(f); await settledLearning(f);
    const curatorRequest = f.requests.find(curator)!;
    await f.runtime.close();
    const daemon = new DaemonSidecar({ binary: () => DAEMON_BINARY, dataDirectory: f.data, profile: 'default', clientVersion: 'test', env: {}, log: () => {} });
    let savedId = '';
    try {
      const backend = new RustLearningBackend(() => daemon.connect());
      const original = (await backend.process('job.list', { profileId: f.profile.id, workspaceId: f.workspace.id })).jobs[0]!;
      expect(original.state).toBe('terminal');
      const tools = (curatorRequest.tools as { function: ToolSpec }[])
        .filter(tool => tool.function.name !== 'submit_learning').map(tool => tool.function);
      let job = (await backend.process('job.begin', { profileId: original.profileId, revision: original.destinationRevision,
        workspaceId: original.workspaceId, sessionId: original.sessionId, runId: 'recovery-fixture-run', promptSha256: original.promptSha256,
        routeFingerprint: original.routeFingerprint, policy: original.policy, tools,
        evidence: [{ toolCallId: 'recovery-read', name: 'read_file', content: 'Reject malformed parser input before writing a durable result.', isError: false }],
      })).job;
      savedId = job.jobId;
      if (retained === 'publication') {
        const effectId = job.effect!.effectId;
        await backend.process('job.enter', { jobId: job.jobId, effectId });
        job = (await backend.process('job.advance', { jobId: job.jobId, effectId, completion: { kind: 'model', result: {
          text: '', stop: 'tool_use', toolCalls: [{ id: 'saved-submission', name: 'submit_learning', input: {
            title: 'Retained parser validation', lesson: 'Reject malformed input before writing a durable result.', evidenceIds: job.evidence.map(item => item.id),
          } }],
        } } })).job;
        expect(job.status).toBe('ready');
      }
      await backend.process('job.release', { jobId: job.jobId });
    } finally { await daemon.stop(); }
    const resumedRequests: Body[] = [];
    const home = path.join(f.root, 'home');
    const resumed = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: f.data, homeDirectory: home, importHome: home,
      env: { EXTALIA_SECRET_STORE: 'memory', EXTALIA_NATIVE_CORE: 'typescript', EXTALIA_DAEMON_PATH: DAEMON_BINARY, EXTALIA_HERMES_BIN: path.join(f.root, 'missing'), PATH: '' },
      fetch: async (url, init) => {
        if (url.endsWith('/models')) return Response.json({ data: [{ id: 'fixture-model' }] });
        const body = JSON.parse(String(init?.body)) as Body; resumedRequests.push(body);
        expect(curator(body)).toBe(true);
        const prompt = body.messages.find(item => item.role === 'user')!.content!;
        const evidence = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { id: string }[];
        return response({ tool: 'submit_learning', args: { title: 'Resumed parser validation', lesson: 'Reject malformed parser input before durable writes.', evidenceIds: evidence.map(item => item.id) } }, resumedRequests.length);
      },
    });
    runtimes.push(resumed);
    const snapshot = await resumed.host.learningSchedule!();
    const recovered = snapshot.jobs.find(job => job.id === `recovery:${savedId}`);
    expect(recovered).toMatchObject({ workspaceId: f.workspace.id, profileId: f.profile.id, recovery: { state: retained } });
    expect(resumedRequests).toHaveLength(0);
    await resumed.host.changeLearningSchedule!(recovered!.id, snapshot.revision, 'resume');
    await vi.waitFor(async () => expect((await resumed.host.learningSchedule!()).jobs.some(job => job.state === 'completed' && job.result?.knowledge?.status === 'saved')).toBe(true), { timeout: 10_000, interval: 10 });
    await idle(resumed);
    expect(resumedRequests).toHaveLength(retained === 'publication' ? 0 : 1);
    expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(2);
    expect((await resumed.host.learningSchedule!()).jobs.some(job => job.recovery)).toBe(false);
  });

  it.skipIf(!HAS_DAEMON).each(['same', 'foreign'] as const)('isolated learning waits only for %s-profile Native foreground work', async scope => {
    const release = deferred(), f = await fixture({ isolated: true, holdSource: release.promise });
    const target = scope === 'same' ? f.session.id : f.otherSession!.id;
    try {
      await f.host.sendPrompt(f.session.id, 'Read the parser before checking Native profile ownership.'); await idle(f.runtime);
      await f.host.sendPrompt(target, 'Hold Native profile work.');
      await vi.waitFor(() => expect(f.requests.some(body => body.messages.at(-1)?.content === 'Hold Native profile work.')).toBe(true), { timeout: 5_000, interval: 5 });
      await runNow(f);
      if (scope === 'foreign') {
        await vi.waitFor(async () => expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('completed'), { timeout: 5_000, interval: 5 });
        expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
      } else {
        expect((await f.host.learningSchedule!()).jobs[0]).toMatchObject({ state: 'scheduled', waitingForIdle: true, reason: 'busy' });
        expect(f.requests.some(curator)).toBe(false);
      }
      expect((await f.host.getState()).sessions.find(item => item.id === target)?.running).toBe(true);
    } finally { release.resolve(); await idle(f.runtime); }
  });

  it.skipIf(!HAS_DAEMON)('keeps an entered isolated curator active through foreign observed events and workspace memory work', async () => {
    const release = deferred(), f = await fixture({ isolated: true, holdCurator: release.promise });
    const observed = await learningObservedFixture(f.runtime, f.otherWorkspace!.projectLocation!);
    try {
      await f.host.sendPrompt(f.session.id, 'Read the parser before keeping independent learning active.'); await idle(f.runtime);
      await runNow(f);
      await vi.waitFor(() => expect(f.requests.some(curator)).toBe(true), { timeout: 5_000, interval: 5 });
      await observed.pulse();
      expect(await f.host.nativeMemoryWrite!(f.otherWorkspace!.id, { name: 'foreign-note', content: 'Foreign workspace decision.', expectedRevision: null })).toMatchObject({ status: 'saved' });
      expect(f.curatorSignals[0]?.aborted).toBe(false);
      expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('running');
      release.resolve(); await settledLearning(f);
      expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('completed');
      expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
    } finally { release.resolve(); }
  });

  it.skipIf(!HAS_DAEMON).each(['same', 'foreign', 'unbound', 'ambiguous', 'invalid'] as const)('isolated learning checks %s observed ownership and retains its paused queue', async scope => {
    const f = await fixture({ isolated: true });
    const unregistered = path.join(f.root, 'unregistered-project'); await mkdir(unregistered);
    if (scope === 'ambiguous') await f.host.saveWorkspace({ name: 'Overlapping project', projectLocation: f.otherWorkspace!.projectLocation!, connectionId: f.otherWorkspace!.providerProfileId, permissions: { fileWrite: 'ask', commands: 'ask' } });
    const project = scope === 'same' ? f.workspace.projectLocation! : scope === 'unbound' ? unregistered : f.otherWorkspace!.projectLocation!;
    const observed = await learningObservedFixture(f.runtime, project);
    if (scope === 'invalid') {
      const link = await f.host.observedWorkspaceLink!(observed.sessionId);
      await f.host.setObservedWorkspaceLink!(observed.sessionId, { revision: link.revision, workspaceId: f.otherWorkspace!.id });
      await observed.changeProject(unregistered);
    }
    const expectedLink = scope === 'ambiguous' || scope === 'invalid' || scope === 'unbound' ? scope : 'automatic';
    await vi.waitFor(async () => expect((await f.host.observedWorkspaceLink!(observed.sessionId)).mode).toBe(expectedLink), { timeout: 5_000, interval: 5 });
    const queue = await f.host.promptQueueStatus!(observed.sessionId);
    await f.host.changePromptQueue!(observed.sessionId, { revision: queue.revision, action: 'add', text: 'Keep this external draft paused.' });
    await f.host.sendPrompt(f.session.id, 'Read the parser before checking observed ownership.'); await idle(f.runtime);
    await runNow(f);
    if (scope === 'foreign' || scope === 'unbound') {
      await vi.waitFor(async () => {
        const snapshot = await f.host.learningSchedule!();
        expect(snapshot.jobs[0]?.state, JSON.stringify({ now: Date.now(), job: snapshot.jobs[0], requests: f.requests.length })).toBe('completed');
      }, { timeout: 5_000, interval: 5 });
      expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
    } else {
      expect((await f.host.learningSchedule!()).jobs[0]).toMatchObject({ state: 'scheduled', waitingForIdle: true, reason: 'busy' });
      expect(f.requests.some(curator)).toBe(false);
    }
    expect((await f.host.getState()).sessions.find(item => item.id === observed.sessionId)?.running).toBe(true);
    expect(await f.host.promptQueueStatus!(observed.sessionId)).toMatchObject({ paused: true, items: [expect.objectContaining({ state: 'pending' })] });
    expect(JSON.stringify(f.requests.filter(curator))).not.toContain('foreign project research');
  });

  it.skipIf(!HAS_DAEMON).each(['foreign', 'unbound'] as const)('retains and expires an isolated countdown through repeated %s observed hooks and memory admission', async scope => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const f = await fixture({ isolated: true });
      const unboundProject = path.join(f.root, 'unbound-project'); await mkdir(unboundProject);
      const observed = await learningObservedFixture(f.runtime, scope === 'unbound' ? unboundProject : f.otherWorkspace!.projectLocation!);
      await f.host.sendPrompt(f.session.id, 'Read the parser before the independent countdown.'); await idle(f.runtime);
      const initial = (await f.host.learningSchedule!()).jobs[0]!;
      expect(initial).toMatchObject({ state: 'scheduled', waitingForIdle: false, delaySeconds: 60 });
      for (let index = 0; index < 5; index++) {
        await vi.advanceTimersByTimeAsync(10_000);
        await observed.pulse();
        expect((await f.host.learningSchedule!()).jobs[0]).toMatchObject({ dueAt: initial.dueAt, waitingForIdle: false, state: 'scheduled' });
      }
      expect(f.requests.some(curator)).toBe(false);
      await vi.advanceTimersByTimeAsync(Math.max(0, Date.parse(initial.dueAt) - Date.now()));
      await vi.waitFor(async () => {
        const snapshot = await f.host.learningSchedule!();
        expect(snapshot.jobs[0]?.state, JSON.stringify({ now: Date.now(), job: snapshot.jobs[0], requests: f.requests.length })).toBe('completed');
      }, { timeout: 5_000, interval: 5 });
      expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
      expect((await f.host.getState()).sessions.find(item => item.id === observed.sessionId)?.running).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it.skipIf(!HAS_DAEMON).each([
    { defaultScope: 'managed' as const }, { defaultScope: 'custom' as const },
    { defaultScope: 'managed' as const, profileAlias: 'profile-main' }, { defaultScope: 'custom' as const, profileAlias: 'profile-main' },
  ])('reads the published managed learning note through Native tools in the $defaultScope default vault ($profileAlias)', async options => {
    const f = await fixture(options);
    expect(f.profile.id).toBe((await f.host.listVaultProfiles!()).defaultProfileId);
    await f.host.sendPrompt(f.session.id, 'Read the parser and report its validation order.'); await idle(f.runtime);
    await runNow(f); await settledLearning(f);
    const files = await noteFiles(f.profile.root, f.workspace.id); expect(files).toHaveLength(1);
    const published = `Learning/${f.workspace.id}/${files[0]!}`;
    expect(await readFile(path.join(f.profile.root, published), 'utf8')).toContain(`profile: "${f.profile.id}"`);
    const session = await f.host.createSession(f.workspace.id);
    const start = f.requests.length;
    await f.host.sendPrompt(session.id, 'Recall the parser decision from this workspace Knowledge vault.'); await idle(f.runtime);
    const results = f.requests.slice(start).at(-1)!.messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content!));
    expect(results).toHaveLength(2);
    expect(results[0].hits.map((hit: { path: string }) => hit.path)).toContain(published);
    expect(results[1]).toMatchObject({ status: 'found', workspaceId: f.workspace.id, profileId: f.profile.id, path: published });
    expect(results[1].body).toContain('Validate input before saving parsed data');
    if (options.defaultScope === 'custom') {
      expect(await noteFiles(path.join(f.data, 'vaults', 'default'), f.workspace.id)).toEqual([]);
      expect(await readFile(path.join(f.profile.root, '.obsidian', 'preferences.json'), 'utf8')).toBe('{"unchanged":true}\n');
    }
  });

  it.skipIf(!HAS_DAEMON)('completes the source before the countdown and runs a real curator only in the assigned profile', async () => {
    const f = await fixture();
    await f.host.sendPrompt(f.session.id, 'Read the parser and report its validation order.'); await idle(f.runtime);
    expect(f.requests.some(curator)).toBe(false);
    expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
    const schedule = await f.host.learningSchedule!();
    expect(schedule.jobs).toHaveLength(1);
    expect(schedule.jobs[0]).toMatchObject({ state: 'scheduled', workspaceId: f.workspace.id, sessionId: f.session.id, profileId: f.profile.id, profileName: f.profile.name });
    expect(Date.parse(schedule.jobs[0]!.dueAt) - Date.now()).toBeGreaterThan(55_000);
    expect((await f.host.getState()).sessions.find(item => item.id === f.session.id)?.running).toBe(false);
    expect(f.events.filter(event => event.agentId === 'primary' && event.body.type === 'turn.completed')).toHaveLength(1);
    await runNow(f); await settledLearning(f);
    expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('completed');
    const completedAt = f.events.findIndex(event => event.agentId === 'primary' && event.body.type === 'turn.completed');
    const curatorAt = f.events.findIndex(event => event.body.type === 'subagent.spawned');
    expect(curatorAt).toBeGreaterThan(completedAt);
    const worker = f.requests.filter(curator);
    expect(worker).toHaveLength(1);
    expect(worker.every(body => body.model === 'fixture-model')).toBe(true);
    expect(worker[0]!.tools?.map(item => item.function.name)).toContain('submit_learning');
    expect(worker[0]!.tools?.some(item => /write|command|delegat|manage|skill_propose/.test(item.function.name))).toBe(false);
    const source = worker[0]!.messages.find(item => item.role === 'user')!.content!;
    const evidence = JSON.parse(source.slice(source.indexOf('\n') + 1)) as { name: string; content: string }[];
    expect(evidence.map(item => item.name)).toEqual(['conversation_user', 'conversation_assistant', 'read_file']);
    expect(evidence[0]!.content).toContain('UNVERIFIED CURRENT-TURN USER CLAIM');
    expect(evidence[1]!.content).toContain('UNVERIFIED CURRENT-TURN ASSISTANT CLAIM');
    const spawns = f.events.filter(event => event.body.type === 'subagent.spawned'); expect(spawns).toHaveLength(1);
    const agentId = spawns[0]!.body.type === 'subagent.spawned' ? spawns[0]!.body.subagentId : '';
    expect(f.events.some(event => event.agentId === agentId && event.body.type === 'agent.state' && event.body.activity === 'knowledge')).toBe(true);
    const files = await noteFiles(f.profile.root, f.workspace.id); expect(files).toHaveLength(1);
    const note = await readFile(path.join(f.profile.root, 'Learning', f.workspace.id, files[0]!), 'utf8');
    expect(note).toContain(`profile: "${f.profile.id}"`); expect(note).toContain(`session: "${f.session.id}"`);
    expect(note).toContain('Validate input before saving parsed data.'); expect(note).toContain('## Current-turn evidence');
    expect(note).toContain('User and assistant statements are not tool results or independent verification');
    expect((await f.host.learningSchedule!()).jobs[0]?.result?.knowledge).toMatchObject({ status: 'saved', path: `Learning/${f.workspace.id}/${files[0]!}` });
    expect(await noteFiles(path.join(f.data, 'vaults', 'default'), f.workspace.id)).toEqual([]);
    expect(f.events.filter(event => event.agentId === 'primary' && event.body.type === 'turn.completed')).toHaveLength(1);
    expect(f.events.some(event => event.body.type === 'tool.completed' && event.body.tool === 'automatic_learning' && event.body.ok)).toBe(true);
  });

  it.skipIf(!HAS_DAEMON)('snoozes without starting curator execution and rejects an action with a stale revision', async () => {
    const f = await fixture();
    await f.host.sendPrompt(f.session.id, 'Read the parser before snoozing.'); await idle(f.runtime);
    const initial = await f.host.learningSchedule!();
    const job = initial.jobs[0]!;
    const snoozed = await f.host.changeLearningSchedule!(job.id, initial.revision, 'snooze');
    expect(snoozed.jobs[0]).toMatchObject({ id: job.id, state: 'scheduled', profileId: f.profile.id });
    expect(Date.parse(snoozed.jobs[0]!.dueAt) - Date.now()).toBeGreaterThan(595_000);
    expect(snoozed.revision).not.toBe(initial.revision);
    await expect(f.host.changeLearningSchedule!(job.id, initial.revision, 'run-now')).rejects.toThrow(/changed|Refresh/i);
    expect(f.runtime.isBusy()).toBe(false);
    expect(f.requests.some(curator)).toBe(false);
    expect(f.events.some(event => event.body.type === 'subagent.spawned')).toBe(false);
    expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
  });

  it.skipIf(!HAS_DAEMON)('learns a short text-only correction as an attributed claim while the team is paused', async () => {
    const correction = 'Use pnpm.', lesson = 'The user requested pnpm for this workspace; this is a user preference, not a verified command outcome.';
    const f = await fixture({ lesson });
    await f.host.saveSessionTeam(f.session.id, { enabled: false, allowedModels: ['fixture-model'], members: [{ id: 'paused-member', name: 'Reviewer', role: 'Review', models: ['fixture-model'] }] });
    await f.host.sendPrompt(f.session.id, correction); await idle(f.runtime);
    expect(f.events.filter(event => event.body.type === 'tool.completed')).toEqual([]);
    expect((await f.host.learningSchedule!()).jobs).toHaveLength(1);
    await runNow(f); await settledLearning(f);
    const job = (await f.host.learningSchedule!()).jobs[0]!;
    expect(job.state).toBe('completed');
    expect(job.result?.knowledge?.status).toBe('saved');
    expect(f.requests.filter(curator)).toHaveLength(1);
    const prompt = f.requests.find(curator)!.messages.find(message => message.role === 'user')!.content!;
    const evidence = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { name: string; content: string }[];
    expect(evidence.map(item => item.name)).toEqual(['conversation_user', 'conversation_assistant']);
    expect(evidence[0]!.content).toContain(correction);
    const note = await readFile(path.join(f.profile.root, job.result!.knowledge!.path!), 'utf8');
    expect(note).toContain(lesson);
    expect(note).toContain('UNVERIFIED CURRENT-TURN USER CLAIM');
    expect(note).toContain('User and assistant statements are not tool results or independent verification');
    expect(note).not.toContain('Evidence is limited to successful tool results');
    expect(f.events.filter(event => event.body.type === 'subagent.spawned')).toHaveLength(1);
  });

  it.skipIf(!HAS_DAEMON)('keeps the latest successful tool outcomes alongside both current-turn claims', async () => {
    const f = await fixture({ sourceReadCount: 12 });
    await f.host.sendPrompt(f.session.id, 'Read the parser repeatedly before the final validation report.'); await idle(f.runtime);
    const sourceIds = f.events.flatMap(event => event.agentId === 'primary' && event.body.type === 'tool.completed'
      && event.body.tool === 'read_file' && event.body.ok ? [event.body.toolCallId] : []);
    expect(sourceIds).toHaveLength(12);
    await runNow(f); await settledLearning(f);
    const prompt = f.requests.find(curator)!.messages.find(message => message.role === 'user')!.content!;
    const evidence = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { id: string; name: string }[];
    expect(evidence).toHaveLength(10);
    expect(evidence.slice(0, 2).map(item => item.name)).toEqual(['conversation_user', 'conversation_assistant']);
    expect(evidence.slice(2).map(item => item.id)).toEqual(sourceIds.slice(-8));
    expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('completed');
  });

  it.skipIf(!HAS_DAEMON).each(['invalid-request', 'refusal'] as const)('retains the successful source turn when the actual curator provider returns %s', async curatorFailure => {
    const f = await fixture({ curatorFailure });
    await f.host.sendPrompt(f.session.id, 'Read the parser before checking curator failure isolation.'); await idle(f.runtime);
    await runNow(f); await settledLearning(f);
    const job = (await f.host.learningSchedule!()).jobs[0]!;
    expect(job.state).toBe('failed');
    expect(job.result?.knowledge?.status).not.toBe('saved');
    if (curatorFailure === 'invalid-request') expect(job.result?.problem).toBe('invalid-request');
    expect(f.requests.filter(curator)).toHaveLength(1);
    expect(f.events.filter(event => event.agentId === 'primary' && event.body.type === 'turn.completed')).toHaveLength(1);
    expect(f.events.some(event => event.agentId === 'primary' && event.body.type === 'turn.failed')).toBe(false);
    expect(f.events.some(event => event.body.type === 'tool.completed' && event.body.tool === 'automatic_learning' && !event.body.ok)).toBe(true);
    expect(JSON.stringify(job)).not.toContain('private fixture details');
    expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
  });

  it.skipIf(!HAS_DAEMON)('reuses separately confirmed note and skill artifacts without reporting a new skill twice', async () => {
    const f = await fixture({ skills: true });
    await f.host.sendPrompt(f.session.id, 'Read the parser and learn its reusable validation order.'); await idle(f.runtime);
    await runNow(f); await settledLearning(f);
    const first = (await f.host.learningSchedule!()).jobs[0]!;
    expect(first.state).toBe('completed');
    expect(first.result?.skill).toBeDefined();
    const before = await f.host.skillRegistry();
    await f.host.sendPrompt(f.session.id, 'Read the parser again and confirm the same reusable validation order.'); await idle(f.runtime);
    const second = (await f.host.learningSchedule!()).jobs.find(job => job.id !== first.id)!;
    await runNow(f);
    await vi.waitFor(async () => expect((await f.host.learningSchedule!()).jobs.find(job => job.id === second.id)?.state).toBe('completed'), { timeout: 10_000, interval: 5 });
    await idle(f.runtime);
    const completed = (await f.host.learningSchedule!()).jobs.find(job => job.id === second.id)!;
    expect(completed.result?.knowledge).toMatchObject({ status: 'saved', path: first.result!.knowledge!.path });
    expect(completed.result?.skill).toBeUndefined();
    expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
    expect((await f.host.skillRegistry()).revisions).toEqual(before.revisions);
    expect(f.requests.filter(curator)).toHaveLength(2);
  });

  it.skipIf(!HAS_DAEMON)('defers an unstarted job for new foreground work and keeps its source identity', async () => {
    const release = deferred(), f = await fixture({ holdSource: release.promise });
    try {
      await f.host.sendPrompt(f.session.id, 'Read the parser before the next prompt.'); await idle(f.runtime);
      const original = (await f.host.learningSchedule!()).jobs[0]!;
      await f.host.sendPrompt(f.session.id, 'Hold while I review the parser.');
      await vi.waitFor(() => expect(f.requests.some(body => body.messages.some(message => message.content === 'Hold while I review the parser.'))).toBe(true), { timeout: 5_000, interval: 5 });
      const deferredJob = (await f.host.learningSchedule!()).jobs[0]!;
      expect(deferredJob).toMatchObject({ id: original.id, sessionId: original.sessionId, profileId: original.profileId, state: 'scheduled', reason: 'busy', waitingForIdle: true });
      expect(f.requests.some(curator)).toBe(false);
      expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
      const releasedAt = Date.now(); release.resolve(); await idle(f.runtime);
      await vi.waitFor(async () => {
        const restarted = (await f.host.learningSchedule!()).jobs[0]!;
        expect(restarted.waitingForIdle).toBe(false);
        expect(Date.parse(restarted.dueAt)).toBeGreaterThanOrEqual(releasedAt + 60_000);
      }, { timeout: 5_000, interval: 5 });
      await runNow(f); await settledLearning(f);
      expect(f.requests.filter(curator)).toHaveLength(1);
      const jobs = (await f.host.learningSchedule!()).jobs;
      // Both conversation-only turns (the hold and the one after release) went through keepWaiting: the
      // original job kept its richer tool evidence and stayed the only learning job, then ran and completed.
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ id: original.id, state: 'completed' });
      expect(jobs[0]!.result?.knowledge).toMatchObject({ status: 'saved' });
      expect(f.requests.find(curator)?.messages.find(message => message.role === 'user')?.content).not.toContain('Hold while I review the parser.');
      expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
      expect(f.events.filter(event => event.agentId === 'primary' && event.body.type === 'turn.completed')).toHaveLength(2);
    } finally { release.resolve(); }
  });

  it.skipIf(!HAS_DAEMON).each(['folder', 'profile'] as const)('invalidates pending source evidence when the %s changes without retargeting it', async change => {
    const f = await fixture();
    await f.host.sendPrompt(f.session.id, 'Read the parser before changing its destination.'); await idle(f.runtime);
    const scheduled = await f.host.learningSchedule!();
    const catalog = await f.host.listVaultProfiles!();
    const destination = path.join(f.root, 'new-vault'); await mkdir(destination);
    const next = await f.host.saveVaultProfile!({ ...(change === 'folder' ? { id: f.profile.id } : {}),
      name: change === 'folder' ? f.profile.name : 'Different profile', vaultRoot: destination, workspaceIds: [f.workspace.id],
      minutesEnabled: false, automaticLearning: { enabled: true, skills: false, notes: true }, expectedRevision: catalog.revision });
    expect(next.profiles.find(item => item.workspaceIds.includes(f.workspace.id))?.root).toBe(await realpath(destination));
    const cancelled = (await f.host.learningSchedule!()).jobs.find(job => job.id === scheduled.jobs[0]!.id)!;
    expect(cancelled).toMatchObject({ state: 'cancelled', reason: 'changed', profileId: f.profile.id });
    await expect(f.host.changeLearningSchedule!(cancelled.id, scheduled.revision, 'run-now')).rejects.toThrow(/changed|Refresh/i);
    expect(f.requests.some(curator)).toBe(false);
    expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
    expect(await noteFiles(destination, f.workspace.id)).toEqual([]);
  });

  it.skipIf(!HAS_DAEMON)('owns active background learning independently and drains the physical provider before host shutdown', async () => {
    const release = deferred(), f = await fixture({ holdCurator: release.promise });
    let closing: Promise<void> | undefined;
    let closed = false;
    try {
      await f.host.sendPrompt(f.session.id, 'Read the parser before background learning.'); await idle(f.runtime);
      await runNow(f);
      await vi.waitFor(() => expect(f.requests.some(curator)).toBe(true), { timeout: 5_000, interval: 5 });
      expect(f.runtime.isBusy()).toBe(true);
      expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('running');
      expect((await f.host.getState()).sessions.find(item => item.id === f.session.id)?.running).toBe(false);
      expect(f.events.filter(event => event.agentId === 'primary' && event.body.type === 'turn.completed')).toHaveLength(1);
      const catalog = await f.host.listVaultProfiles!();
      await expect(f.host.saveVaultProfile!({ id: f.profile.id, name: f.profile.name, vaultRoot: null, workspaceIds: [f.workspace.id],
        minutesEnabled: false, automaticLearning: { enabled: false, skills: false, notes: false }, expectedRevision: catalog.revision })).rejects.toThrow(/learning|settle/i);
      expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
      closing = f.runtime.close().then(() => { closed = true; });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(closed).toBe(false);
      expect(f.runtime.isBusy()).toBe(true);
      release.resolve(); await closing;
      expect(closed).toBe(true);
      expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
    } finally { release.resolve(); await closing; }
  });

  it.skipIf(!HAS_DAEMON).each([false, true])('preempts a curator and drains its physical provider before same-profile foreground work (isolated: %s)', async isolated => {
    const release = deferred(), f = await fixture({ isolated, holdCurator: release.promise });
    let sending: Promise<unknown> | undefined;
    try {
      await f.host.sendPrompt(f.session.id, 'Read the parser before learning.'); await idle(f.runtime);
      await runNow(f);
      await vi.waitFor(() => expect(f.requests.some(curator)).toBe(true), { timeout: 5_000, interval: 5 });
      let returned = false;
      sending = f.host.sendPrompt(f.session.id, 'Thanks.').then(result => { returned = true; return result; });
      await vi.waitFor(() => expect(f.curatorSignals[0]?.aborted).toBe(true), { timeout: 5_000, interval: 5 });
      expect(returned).toBe(false);
      expect(f.requests.some(body => body.messages.at(-1)?.content === 'Thanks.')).toBe(false);
      expect(f.events.filter(event => event.agentId === 'primary' && event.body.type === 'turn.completed')).toHaveLength(1);
      expect(f.runtime.isBusy()).toBe(true);
      expect((await f.host.learningSchedule!()).jobs).toHaveLength(1);
      release.resolve(); await sending; await idle(f.runtime);
      expect((await f.host.learningSchedule!()).jobs[0]).toMatchObject({ state: 'cancelled', reason: 'busy' });
      expect(f.events.filter(event => event.agentId === 'primary' && event.body.type === 'turn.completed')).toHaveLength(2);
      expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
    } finally { release.resolve(); await sending; }
  });

  it.skipIf(!HAS_DAEMON)('saves isolated-profile learning while a different profile prompt remains physically active', async () => {
    const release = deferred(), f = await fixture({ isolated: true, holdSource: release.promise });
    const foreignPrompt = 'Hold unrelated profile work and its private decision.';
    try {
      await f.host.sendPrompt(f.session.id, 'Read the parser before learning independently.'); await idle(f.runtime);
      await f.host.sendPrompt(f.otherSession!.id, foreignPrompt);
      await vi.waitFor(() => expect(f.requests.some(body => body.messages.at(-1)?.content === foreignPrompt)).toBe(true), { timeout: 5_000, interval: 5 });
      await runNow(f);
      await vi.waitFor(async () => expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('completed'), { timeout: 5_000, interval: 5 });
      expect((await f.host.getState()).sessions.find(item => item.id === f.otherSession!.id)?.running).toBe(true);
      expect(f.curatorSignals.every(signal => !signal?.aborted)).toBe(true);
      const files = await noteFiles(f.profile.root, f.workspace.id); expect(files).toHaveLength(1);
      const note = await readFile(path.join(f.profile.root, 'Learning', f.workspace.id, files[0]!), 'utf8');
      expect(note).toContain(`profile: "${f.profile.id}"`);
      expect(note).toContain('Validate input before saving parsed data.');
      expect(note).not.toContain(foreignPrompt);
      expect(await noteFiles(path.join(f.data, 'vaults', 'default'), f.workspace.id)).toEqual([]);
      expect(f.events.filter(event => event.sessionId === f.otherSession!.id && event.body.type === 'turn.completed')).toEqual([]);
    } finally { release.resolve(); await idle(f.runtime); }
  });

  it.skipIf(!HAS_DAEMON).each(['same', 'other'] as const)('isolated learning respects only the %s-profile paused pending queue', async scope => {
    const f = await fixture({ isolated: true });
    const queueSession = scope === 'same' ? f.session.id : f.otherSession!.id;
    const text = `Paused ${scope}-profile draft must never be submitted by learning.`;
    const clearDraft = async () => {
      const queue = await f.host.promptQueueStatus!(queueSession);
      const item = queue.items.find(item => item.text === text && item.state === 'pending');
      if (item) await f.host.changePromptQueue!(queueSession, { revision: queue.revision, action: 'delete', itemId: item.id });
    };
    try {
      await f.host.sendPrompt(f.session.id, 'Read the parser before checking profile queue ownership.'); await idle(f.runtime);
      const initial = await f.host.promptQueueStatus!(queueSession);
      await f.host.changePromptQueue!(queueSession, { revision: initial.revision, action: 'add', text });
      expect(await f.host.promptQueueStatus!(queueSession)).toMatchObject({ paused: true, items: [expect.objectContaining({ text, state: 'pending' })] });
      await runNow(f);
      if (scope === 'same') {
        await vi.waitFor(async () => expect((await f.host.learningSchedule!()).jobs[0]).toMatchObject({ state: 'scheduled', waitingForIdle: true, reason: 'busy' }), { timeout: 5_000, interval: 5 });
        expect(f.requests.some(curator)).toBe(false);
        expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
        // The earlier Run now remains admitted; clearing the queue releases it.
        await clearDraft();
      }
      await settledLearning(f);
      expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('completed');
      expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
      if (scope === 'other') expect(await f.host.promptQueueStatus!(queueSession)).toMatchObject({ paused: true, items: [expect.objectContaining({ text, state: 'pending' })] });
      expect(f.events.some(event => event.body.type === 'prompt.submitted' && event.body.text === text)).toBe(false);
    } finally { await clearDraft(); }
  });

  it.skipIf(!HAS_DAEMON)('keeps an isolated curator active while another profile starts and leaves its generated skill inactive', async () => {
    const release = deferred(), f = await fixture({ isolated: true, skills: true, holdCurator: release.promise });
    let sending: Promise<unknown> | undefined;
    try {
      await f.host.sendPrompt(f.session.id, 'Read the parser and learn its validation sequence independently.'); await idle(f.runtime);
      await runNow(f);
      await vi.waitFor(() => expect(f.requests.some(curator)).toBe(true), { timeout: 5_000, interval: 5 });
      let returned = false;
      sending = f.host.sendPrompt(f.otherSession!.id, 'Finish unrelated profile work.').then(result => { returned = true; return result; });
      await vi.waitFor(() => expect(returned).toBe(true), { timeout: 5_000, interval: 5 });
      await sending;
      await vi.waitFor(() => expect(f.events.some(event => event.sessionId === f.otherSession!.id && event.body.type === 'turn.completed')).toBe(true), { timeout: 5_000, interval: 5 });
      expect(f.curatorSignals[0]?.aborted).toBe(false);
      expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('running');
      release.resolve(); await settledLearning(f);
      const learned = (await f.host.learningSchedule!()).jobs[0]!;
      expect(learned.state).toBe('completed');
      const curatorTools = f.requests.find(curator)?.tools?.map(item => item.function.name) ?? [];
      expect(curatorTools).toEqual(expect.arrayContaining(['knowledge_search', 'knowledge_read', 'skill_read', 'skill_list', 'skill_search', 'submit_learning']));
      expect(learned.result?.skill).toMatchObject({ kind: 'skill-candidate', profileId: f.profile.id, workspaceId: f.workspace.id, sessionId: f.session.id, activationPerformed: false });
      expect(learned.result?.skill?.state).not.toBe('active');
      expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
      const registry = await f.host.skillRegistry();
      expect(registry.revisions).toEqual(expect.arrayContaining([expect.objectContaining({ revisionId: learned.result!.skill!.revisionId, state: learned.result!.skill!.state })]));
    } finally { release.resolve(); await sending; }
  });

  it.skipIf(!HAS_DAEMON)('records a new skill independently when the preceding Rust note export fails', async () => {
    const f = await fixture({ skills: true });
    await f.host.sendPrompt(f.session.id, 'Read the parser and learn its validation sequence.'); await idle(f.runtime);
    const job = (await f.host.learningSchedule!()).jobs[0]!;
    const folder = path.join(f.profile.root, 'Learning', f.workspace.id);
    await mkdir(folder, { recursive: true });
    const existingNote = path.join(folder, `${job.id}.md`);
    await writeFile(existingNote, 'Unrelated existing note that must not be overwritten.');
    await runNow(f); await settledLearning(f);
    const completed = (await f.host.learningSchedule!()).jobs.find(item => item.id === job.id)!;
    expect(completed.state).toBe('partial');
    expect(completed.result?.knowledge).toEqual({ status: 'failed' });
    const notice = completed.result?.skill;
    expect(notice).toMatchObject({ kind: 'skill-candidate', profileId: f.profile.id, workspaceId: f.workspace.id,
      sessionId: f.session.id, runId: job.id, change: 'new', partial: true, activationPerformed: false });
    const registry = await f.host.skillRegistry();
    expect(registry).toMatchObject({ mode: 'registry', status: 'ready' });
    expect(registry.revisions).toEqual(expect.arrayContaining([expect.objectContaining({ packageId: notice!.packageId, revisionId: notice!.revisionId, state: notice!.state })]));
    expect(notice!.state).not.toBe('active');
    expect(await readFile(existingNote, 'utf8')).toBe('Unrelated existing note that must not be overwritten.');
    expect(f.events.some(event => event.body.type === 'tool.completed' && event.body.tool === 'automatic_learning' && !event.body.ok)).toBe(true);
  });

  it.skipIf(!HAS_DAEMON)('preserves an inactive skill when a workspace vault has no note-write grant', async () => {
    const f = await fixture({ skills: true });
    const projectVault = path.join(f.workspace.projectLocation!, 'knowledge');
    await mkdir(projectVault);
    const catalog = await f.host.listVaultProfiles!();
    await f.host.saveVaultProfile!({ id: f.profile.id, name: f.profile.name, vaultRoot: projectVault,
      workspaceIds: [f.workspace.id], minutesEnabled: false,
      automaticLearning: { enabled: true, skills: true, notes: true }, expectedRevision: catalog.revision });
    await f.host.sendPrompt(f.session.id, 'Read the parser and retain its reusable validation order.'); await idle(f.runtime);
    await runNow(f); await settledLearning(f);
    const job = (await f.host.learningSchedule!()).jobs[0]!;
    expect(job.state).toBe('partial');
    expect(job.result?.knowledge).toEqual({ status: 'failed' });
    expect(job.result?.skill).toMatchObject({ activationPerformed: false, partial: true });
    expect(job.result?.skill?.state).not.toBe('active');
    expect((await f.host.skillRegistry()).revisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ revisionId: job.result!.skill!.revisionId, state: job.result!.skill!.state }),
    ]));
    expect(await noteFiles(projectVault, f.workspace.id)).toEqual([]);
    expect(f.requests.filter(curator)).toHaveLength(1);
  });

  it.each(['profile-off', 'plan', 'history-off', 'trivial'] as const)('skips %s source work without invoking a curator or saving a note', async mode => {
    const f = await fixture({ enabled: mode !== 'profile-off', history: mode !== 'history-off' });
    if (mode === 'plan') await f.host.setSessionOptions(f.session.id, { permissionMode: 'plan' });
    await f.host.sendPrompt(f.session.id, mode === 'trivial' ? 'Hello.' : 'Read the parser and explain it.'); await idle(f.runtime);
    expect(f.requests.some(curator)).toBe(false);
    expect((await f.host.learningSchedule!()).jobs).toEqual([]);
    expect(f.events.some(event => event.body.type === 'subagent.spawned')).toBe(false);
    expect(await noteFiles(f.profile.root, f.workspace.id)).toEqual([]);
    expect(f.events.filter(event => event.agentId === 'primary' && event.body.type === 'turn.completed')).toHaveLength(1);
  });

  it.skipIf(!HAS_DAEMON)('never replays successful older-turn evidence into learning for a later trivial turn', async () => {
    const f = await fixture();
    await f.host.sendPrompt(f.session.id, 'Read the parser and explain validation.'); await idle(f.runtime);
    await runNow(f); await settledLearning(f);
    expect(f.requests.filter(curator)).toHaveLength(1); expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
    await f.host.sendPrompt(f.session.id, 'Thanks.'); await idle(f.runtime);
    expect(f.requests.filter(curator)).toHaveLength(1); expect(await noteFiles(f.profile.root, f.workspace.id)).toHaveLength(1);
    expect((await f.host.learningSchedule!()).jobs).toHaveLength(1);
    expect((await f.host.learningSchedule!()).jobs[0]?.state).toBe('completed');
    const lastLead = f.requests.filter(body => !curator(body)).at(-1)!;
    expect(lastLead.messages.some(message => message.role === 'tool' && message.content?.includes('Validate input before saving parsed data.'))).toBe(true);
  });
});
