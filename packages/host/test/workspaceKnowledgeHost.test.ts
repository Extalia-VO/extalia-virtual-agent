import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentHostApi, KnowledgeOverview, KnowledgeSearchResult, KnowledgeVaultSettings, KnowledgeWriteResult, WorkspaceKnowledgeMethod } from '@extalia/platform';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentHost, type AgentHostOptions, type AgentHostRuntime } from '../src/service.js';
import { DAEMON_BINARY, HAS_DAEMON } from './daemonBackend.js';

const roots: string[] = [];
const runtimes: AgentHostRuntime[] = [];
afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'extalia-workspace-knowledge-'))); roots.push(root);
  const home = path.join(root, 'home'), data = path.join(root, 'data');
  await mkdir(home);
  const requests: string[] = [];
  const options: AgentHostOptions = {
    kind: 'bridge', version: 'test', dataDirectory: data, homeDirectory: home, importHome: home, observationIntervalMs: 60_000,
    env: { EXTALIA_SECRET_STORE: 'memory', EXTALIA_NATIVE_CORE: 'typescript', EXTALIA_DAEMON_PATH: DAEMON_BINARY,
      EXTALIA_HERMES_BIN: path.join(root, 'missing-runtime'), PATH: '' },
    knowledge: { watcher: false, autoSyncAfterMs: Number.POSITIVE_INFINITY },
    daemon: { log: () => undefined },
    fetch: async url => {
      requests.push(url);
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'fixture-model' }] });
      throw new Error('Knowledge indexing must not request a model.');
    },
  };
  const runtime = await createAgentHost(options); runtimes.push(runtime);
  const host = runtime.host;
  const connection = (await host.saveConnection({ name: 'Fixture', preset: 'custom', api: 'openai-chat',
    baseUrl: 'https://example.com/v1', model: 'fixture-model', credential: { kind: 'none' },
    features: { memory: 'off', skills: 'off', history: true }, orchestration: { enabled: false, maxDelegations: 0, tiers: {} } })).connections[0]!;
  const add = async (name: string, isolated = true) => {
    const project = path.join(root, name); await mkdir(project);
    const state = await host.saveWorkspace({ name, projectLocation: project, connectionId: connection.id,
      crossWorkspaceAccess: isolated ? 'isolated' : 'read-only', permissions: { fileWrite: 'ask', commands: 'ask' } });
    return state.workspaces.find(workspace => workspace.name === name)!;
  };
  return { root, data, options, runtime, host, add, requests };
}
async function scoped<T = unknown>(host: AgentHostApi, workspaceId: string, method: WorkspaceKnowledgeMethod, args: unknown[] = []): Promise<T> {
  return await host.workspaceKnowledge!(workspaceId, method, args) as T;
}
async function paths(host: AgentHostApi, workspaceId: string): Promise<string[]> {
  return (await scoped<KnowledgeOverview>(host, workspaceId, 'knowledgeOverview')).nodes.map(node => node.path).sort();
}

// The current Rust learning/artifact path is Unix-only. These tests never touch an actual user profile.
describe.skipIf(!HAS_DAEMON || process.platform === 'win32')('workspace-scoped Knowledge through the actual host and Rust index', () => {
  it('returns distinct Obsidian matches and opens the chosen current note within its workspace', async () => {
    const f = await fixture(), main = await f.add('Main'), other = await f.add('Other');
    const mainVault = path.join(f.root, 'main-vault'), otherVault = path.join(f.root, 'other-vault');
    for (const [root, folder, text] of [[mainVault, 'Decisions', '# Current decision'], [mainVault, 'Archive', '# Earlier decision'], [otherVault, 'Decisions', '# Private decision']]) {
      await mkdir(path.join(root!, folder!), { recursive: true });
      await writeFile(path.join(root!, folder!, 'Launch.md'), text!);
    }
    await scoped(f.host, main.id, 'setKnowledgeVaultRoot', [mainVault]);
    await scoped(f.host, other.id, 'setKnowledgeVaultRoot', [otherVault]);
    for (const id of [main.id, other.id]) await scoped(f.host, id, 'syncKnowledge', ['incremental']);
    const search = (id: string, query: string) => scoped<KnowledgeSearchResult>(f.host, id, 'searchKnowledge', [query]);
    const matches = await search(main.id, '[[Launch#Overview|Decision]]');
    expect(matches.hits).toMatchObject([{ path: 'Archive/Launch.md', title: 'Earlier decision' }, { path: 'Decisions/Launch.md', title: 'Current decision' }]);
    const chosen = (await search(main.id, 'Decisions/Launch.md')).hits;
    expect(chosen).toEqual([matches.hits[1]]);
    expect(await scoped(f.host, main.id, 'knowledgeNode', [{ nodeId: chosen[0]!.nodeId }])).toMatchObject({ body: '# Current decision', bodyStatus: 'current' });
    expect((await search(other.id, '[[Launch]]')).hits).toMatchObject([{ path: 'Decisions/Launch.md', title: 'Private decision' }]);
    expect((await search(main.id, '[[../Decisions/Launch]]')).hits).toEqual([]);
    await writeFile(path.join(mainVault, 'Decisions', 'Launch.md'), '# Unsynced decision');
    expect((await search(main.id, 'Decisions/Launch.md')).hits).toEqual([]);
    await scoped(f.host, main.id, 'syncKnowledge', ['incremental']);
    expect((await search(main.id, 'Decisions/Launch.md')).hits).toMatchObject([{ title: 'Unsynced decision' }]);
    expect(f.requests).toEqual([]);
  });

  it('creates dedicated isolated profiles and indexes user CAS writes only in their own profile', async () => {
    const f = await fixture(), first = await f.add('Alpha'), second = await f.add('Beta');
    expect(first.profileId).toMatch(/^vp-[a-f0-9-]{36}$/);
    expect(second.profileId).toMatch(/^vp-[a-f0-9-]{36}$/);
    expect(second.profileId).not.toBe(first.profileId);
    const catalog = await f.host.listVaultProfiles!();
    expect(catalog.profiles.find(profile => profile.id === first.profileId)).toMatchObject({
      workspaceIds: [first.id], root: path.join(f.data, 'vaults', first.profileId), automaticLearning: { enabled: true, skills: true, notes: true },
    });
    expect(catalog.profiles.find(profile => profile.id === second.profileId)?.automaticLearning.notes).toBe(true);
    await scoped(f.host, first.id, 'syncKnowledge', ['incremental']);
    await scoped(f.host, second.id, 'syncKnowledge', ['incremental']);
    expect(await scoped<KnowledgeWriteResult>(f.host, first.id, 'writeKnowledgeNote', [{
      path: 'Alpha.md', content: '# Alpha\n\nAlphaterm knowledge.\n', expectedSha256: null,
    }])).toMatchObject({ outcome: 'written', path: 'Alpha.md' });
    expect(await scoped<KnowledgeWriteResult>(f.host, second.id, 'writeKnowledgeNote', [{
      path: 'Beta.md', content: '# Beta\n\nBetaterm knowledge.\n', expectedSha256: null,
    }])).toMatchObject({ outcome: 'written', path: 'Beta.md' });
    await scoped(f.host, first.id, 'syncKnowledge', ['incremental']);
    await scoped(f.host, second.id, 'syncKnowledge', ['incremental']);
    expect(await paths(f.host, first.id)).toEqual(['Alpha.md']);
    expect(await paths(f.host, second.id)).toEqual(['Beta.md']);
    expect((await scoped<KnowledgeSearchResult>(f.host, first.id, 'searchKnowledge', ['Alphaterm'])).hits).toHaveLength(1);
    expect((await scoped<KnowledgeSearchResult>(f.host, first.id, 'searchKnowledge', ['Betaterm'])).hits).toEqual([]);
    expect((await scoped<KnowledgeSearchResult>(f.host, second.id, 'searchKnowledge', ['Alphaterm'])).hits).toEqual([]);
    expect(await scoped(f.host, first.id, 'readKnowledgeNote', ['Beta.md'])).toBeNull();
    await f.host.syncKnowledge!('incremental');
    expect((await f.host.knowledgeOverview!()).nodes).toEqual([]);
    expect((await f.host.searchKnowledge!('Alphaterm')).hits).toEqual([]);
    expect(await readFile(path.join(f.data, 'vaults', first.profileId, 'Alpha.md'), 'utf8')).toContain('Alphaterm');
    expect(f.requests).toEqual([]);
  });

  it('switches a multi-project workspace between private and open without sharing previous notes or consent', async () => {
    const f = await fixture(), first = await f.add('Alpha', false), peer = await f.add('Peer', false);
    const additional = path.join(f.root, 'additional'); await mkdir(additional);
    const setAccess = async (access: 'isolated' | 'read-only' | 'read-write') => {
      const state = await f.host.saveWorkspace({ id: first.id, name: first.name, projectLocation: first.projectLocation!,
        connectionId: first.providerProfileId, permissions: first.permissions!, additionalProjectLocations: [additional],
        crossWorkspaceAccess: access });
      return state.workspaces.find(item => item.id === first.id)!;
    };
    const addNote = async (name: string) => {
      await scoped(f.host, first.id, 'syncKnowledge', ['incremental']);
      await scoped(f.host, first.id, 'writeKnowledgeNote', [{ path: name, content: '# Example notes\n', expectedSha256: null }]);
      await scoped(f.host, first.id, 'syncKnowledge', ['incremental']);
    };
    await addNote('Open.md');
    expect(await paths(f.host, peer.id)).toEqual(['Open.md']);
    const isolated = await setAccess('isolated');
    expect(isolated.profileId).not.toBe(peer.profileId);
    expect(isolated.additionalProjectLocations).toEqual([additional]);
    await addNote('Private.md');
    expect(await paths(f.host, first.id)).toEqual(['Private.md']);
    expect(await paths(f.host, peer.id)).toEqual(['Open.md']);
    await expect(scoped(f.host, first.id, 'importMemoryNotes', [{ workspaceId: first.id, dryRun: true }])).rejects.toThrow('Unknown workspace');
    expect(await scoped(f.host, first.id, 'knowledgeStatus')).toMatchObject({ editing: { memoryImport: false } });
    const privateCatalog = await f.host.listVaultProfiles!();
    const privateProfile = privateCatalog.profiles.find(item => item.id === isolated.profileId)!;
    expect(privateProfile.privateWorkspaceId).toBe(first.id);
    const settings = { id: privateProfile.id, name: privateProfile.name, vaultRoot: null, minutesEnabled: false,
      automaticLearning: { enabled: false, notes: false, skills: false } };
    await f.host.saveVaultProfile!({ ...settings, workspaceIds: [first.id], expectedRevision: privateCatalog.revision });
    expect((await setAccess('read-write')).profileId).toBe(peer.profileId);
    expect(await paths(f.host, first.id)).toEqual(['Open.md']);
    const opened = await f.host.listVaultProfiles!();
    await expect(f.host.saveVaultProfile!({ ...settings, workspaceIds: [peer.id], expectedRevision: opened.revision })).rejects.toThrow(/reserved/);
    await expect(f.host.workspaceKnowledge!(first.id, 'knowledgeOverview', [], { profileId: isolated.profileId, root: privateProfile.root })).rejects.toThrow(/vault changed/);
    expect((await setAccess('isolated')).profileId).toBe(isolated.profileId);
    expect(await paths(f.host, first.id)).toEqual(['Private.md']);
    expect((await f.host.listVaultProfiles!()).profiles.find(item => item.id === isolated.profileId)?.automaticLearning.enabled).toBe(false);
    expect(f.requests).toEqual([]);
  });

  it('keeps custom open vaults separate from private projects, including additional roots and a sole-member open vault', async () => {
    const f = await fixture(), first = await f.add('Alpha', false), peer = await f.add('Other', false);
    const custom = path.join(f.root, 'obsidian'), nested = path.join(custom, 'extra');
    await mkdir(nested, { recursive: true });
    const before = await f.host.listVaultProfiles!();
    const saved = await f.host.saveVaultProfile!({ name: 'Open vault', vaultRoot: custom, workspaceIds: [first.id],
      minutesEnabled: false, expectedRevision: before.revision });
    const open = saved.profiles.find(item => item.kind === 'custom')!;
    const input = { id: first.id, name: first.name, projectLocation: first.projectLocation!, connectionId: first.providerProfileId,
      permissions: first.permissions!, crossWorkspaceAccess: 'isolated' as const };
    await expect(f.host.previewProjectProvision!({ mode: 'create', parentPath: custom, folderName: 'example',
      connectionId: first.providerProfileId, crossWorkspaceAccess: 'isolated' })).rejects.toThrow(/overlap/);
    await expect(f.host.saveWorkspace({ ...input, additionalProjectLocations: [nested] })).rejects.toThrow(/overlap/);
    const state = await f.host.saveWorkspace(input);
    expect(state.workspaces.find(item => item.id === first.id)?.profileId).not.toBe(open.id);
    await expect(scoped(f.host, first.id, 'setKnowledgeVaultRoot', [peer.projectLocation])).rejects.toThrow(/overlap/);
    await expect(f.host.setKnowledgeVaultRoot!(first.projectLocation!)).rejects.toThrow(/overlap/);
  });

  it('routes real reads to each saved folder immediately, survives repeated switching and refuses symlink replacement without fallback', async () => {
    const f = await fixture(), workspace = await f.add('Alpha');
    await scoped(f.host, workspace.id, 'syncKnowledge', ['incremental']);
    await scoped(f.host, workspace.id, 'writeKnowledgeNote', [{ path: 'Managed.md', content: '# Managed\n\nOriginalterm\n', expectedSha256: null }]);
    await scoped(f.host, workspace.id, 'syncKnowledge', ['incremental']);
    expect(await paths(f.host, workspace.id)).toEqual(['Managed.md']);
    const first = path.join(f.root, 'custom-one'), second = path.join(f.root, 'custom-two');
    await mkdir(first); await mkdir(second);
    await writeFile(path.join(first, 'First.md'), '# First\n\nFirstterm.\n');
    await writeFile(path.join(second, 'Second.md'), '# Second\n\nSecondterm.\n');
    for (const [root, expected] of [[first, 'First.md'], [second, 'Second.md'], [first, 'First.md']] as const) {
      const saved = await scoped<KnowledgeVaultSettings>(f.host, workspace.id, 'setKnowledgeVaultRoot', [root]);
      expect(saved).toMatchObject({ kind: 'custom', path: root, available: true });
      expect(await scoped<KnowledgeVaultSettings>(f.host, workspace.id, 'knowledgeSettings')).toMatchObject({ kind: 'custom', path: root });
      await scoped(f.host, workspace.id, 'syncKnowledge', ['incremental']);
      expect(await paths(f.host, workspace.id)).toEqual([expected]);
      expect((await scoped<KnowledgeSearchResult>(f.host, workspace.id, 'searchKnowledge', ['Originalterm'])).hits).toEqual([]);
    }
    const alias = path.join(f.root, 'symlink-vault'); await symlink(second, alias);
    await expect(scoped(f.host, workspace.id, 'setKnowledgeVaultRoot', [alias])).rejects.toThrow(/symbolic link/);
    expect(await paths(f.host, workspace.id)).toEqual(['First.md']);
    await rename(first, `${first}-retained`); await symlink(second, first);
    await expect(scoped(f.host, workspace.id, 'knowledgeOverview')).rejects.toThrow(/symbolic link/);
    expect(await readFile(path.join(f.data, 'vaults', workspace.profileId, 'Managed.md'), 'utf8')).toContain('Originalterm');
    await f.host.syncKnowledge!('incremental');
    expect((await f.host.knowledgeOverview!()).nodes).toEqual([]);
  });

  it('refuses isolated-profile sharing and rejects unknown methods or workspace identities at the host boundary', async () => {
    const f = await fixture(), isolated = await f.add('Alpha'), shared = await f.add('Shared', false);
    const catalog = await f.host.listVaultProfiles!();
    const profile = catalog.profiles.find(item => item.id === isolated.profileId)!;
    await expect(f.host.saveVaultProfile!({ id: profile.id, name: profile.name, vaultRoot: null,
      workspaceIds: [isolated.id, shared.id], minutesEnabled: true, expectedRevision: catalog.revision })).rejects.toThrow(/isolated.*only workspace/i);
    expect((await f.host.getState()).workspaces.find(item => item.id === shared.id)?.profileId).toBe(catalog.defaultProfileId);
    await expect(f.host.workspaceKnowledge!(isolated.id, 'saveConnection' as never, [])).rejects.toThrow(/supported Knowledge action/);
    await expect(f.host.workspaceKnowledge!('../outside', 'knowledgeOverview', [])).rejects.toThrow(/workspace/);
    await expect(f.host.workspaceKnowledge!('missing-workspace', 'knowledgeOverview', [])).rejects.toThrow(/workspace.*no longer|workspace.*not found/i);
    await expect(f.host.workspaceKnowledge!(isolated.id, 'knowledgeOverview', 'bad' as never)).rejects.toThrow(/supported Knowledge action/);
  });

  it('reopens the same workspace-to-vault binding and preserves an explicitly disabled learning policy', async () => {
    const f = await fixture(), workspace = await f.add('Alpha');
    const custom = path.join(f.root, 'selected-vault'); await mkdir(custom);
    await writeFile(path.join(custom, 'Remember.md'), '# Remember\n\nPersistterm\n');
    await scoped(f.host, workspace.id, 'setKnowledgeVaultRoot', [custom]);
    const catalog = await f.host.listVaultProfiles!(), profile = catalog.profiles.find(item => item.id === workspace.profileId)!;
    await f.host.saveVaultProfile!({ id: profile.id, name: profile.name, vaultRoot: custom, workspaceIds: [workspace.id],
      minutesEnabled: false, automaticLearning: { enabled: false, skills: false, notes: false }, expectedRevision: catalog.revision });
    await f.runtime.close();
    const reopened = await createAgentHost(f.options); runtimes.push(reopened);
    expect((await reopened.host.getState()).workspaces.find(item => item.id === workspace.id)?.profileId).toBe(workspace.profileId);
    expect((await reopened.host.listVaultProfiles!()).profiles.find(item => item.id === profile.id)).toMatchObject({
      root: custom, automaticLearning: { enabled: false, skills: false, notes: false },
    });
    await scoped(reopened.host, workspace.id, 'syncKnowledge', ['incremental']);
    expect(await paths(reopened.host, workspace.id)).toEqual(['Remember.md']);
  });

  it('rejects a stale binding even when both vaults contain the same path and SHA', async () => {
    const f = await fixture(), workspace = await f.add('Alpha');
    const one = path.join(f.root, 'one'), two = path.join(f.root, 'two');
    for (const root of [one, two]) { await mkdir(root); await writeFile(path.join(root, 'Same.md'), '# Same\n'); }
    await scoped(f.host, workspace.id, 'setKnowledgeVaultRoot', [one]);
    const binding = { profileId: workspace.profileId, root: one };
    const note = await f.host.workspaceKnowledge!(workspace.id, 'readKnowledgeNote', ['Same.md'], binding) as { sha256: string };
    await scoped(f.host, workspace.id, 'setKnowledgeVaultRoot', [two]);
    for (const [method, args] of [
      ['writeKnowledgeNote', [{ path: 'Same.md', content: '# Stale draft\n', expectedSha256: note.sha256 }]],
      ['readKnowledgeNote', ['Same.md']], ['setKnowledgeVaultRoot', [one]],
    ] as const) await expect(f.host.workspaceKnowledge!(workspace.id, method, [...args], binding)).rejects.toThrow('vault changed');
    expect(await readFile(path.join(two, 'Same.md'), 'utf8')).toBe('# Same\n');
    expect(await readFile(path.join(one, 'Same.md'), 'utf8')).toBe('# Same\n');
    expect((await f.host.listVaultProfiles!()).profiles.find(profile => profile.id === workspace.profileId)?.root).toBe(two);
  });

  it('refuses foreign-profile legacy memory imports through default and scoped callers', async () => {
    const f = await fixture(), foreign = await f.add('Isolated'), shared = await f.add('Shared', false);
    await expect(f.host.importMemoryNotes!({ workspaceId: foreign.id, dryRun: true })).rejects.toThrow('Unknown workspace');
    await expect(scoped(f.host, shared.id, 'importMemoryNotes', [{ workspaceId: foreign.id, dryRun: false }])).rejects.toThrow('Unknown workspace');
    await expect(scoped(f.host, foreign.id, 'importMemoryNotes', [{ workspaceId: shared.id, dryRun: true }])).rejects.toThrow('Unknown workspace');
  });
});
