import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MESSAGES } from '../src/i18n';
import { composerDraftKey, composerDraftStore } from '../src/chat/composerDrafts';
import { ObservedPromptDestination } from '../src/observe/ObservedPromptDestination';
import type { Workspace } from '@extalia/core';
import type { AgentHostApi, HostState, SessionSummary } from '@extalia/platform';
import { describe, expect, it, vi } from 'vitest';
import { observePromptPins } from '../src/observe/observePromptPin';

const ISO = '2026-01-01T00:00:00Z';
const makeHost = (overrides: Partial<AgentHostApi> = {}): AgentHostApi => ({
  promptQueueStatus: vi.fn(), changePromptQueue: vi.fn(), setObservation: vi.fn(), saveProfile: vi.fn(), ...overrides,
}) as unknown as AgentHostApi;
const makeWorkspace = (id: string, name = id): Workspace => ({
  id, profileId: 'default', name, projectLocation: `/projects/${id}`, createdAt: ISO, updatedAt: ISO,
});
const makeSession = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id, workspaceId: 'w1', connectionId: 'conn-1', title: `Session ${id}`, control: 'observed',
  createdAt: ISO, lastActiveAt: ISO, running: false, ...overrides,
  observation: 'observation' in overrides ? overrides.observation : {
    sourceId: 'codex', nativeSessionId: `native-${id}`, projectPath: '/projects/w1', watching: true, status: 'watching',
  },
});
const makeState = (sessions: SessionSummary[], opts: { profileId?: string; workspaces?: Workspace[] } = {}): HostState => ({
  setupComplete: true, dataDirectory: '/tmp/extalia-test',
  profile: { id: opts.profileId ?? 'profile-a', name: opts.profileId ?? 'profile-a' },
  connections: [], workspaces: opts.workspaces ?? [makeWorkspace('w1'), makeWorkspace('w2')],
  sessions, library: [], storage: { dataDirectory: '/tmp/extalia-test', secretStore: 'memory' },
  host: { kind: 'bridge', version: '0.0.0' },
});

describe('observePromptPins', () => {
  it('keeps a stable per-host store, notifies only on mutations, and avoids localStorage and host calls', () => {
    const hostA = makeHost(), hostB = makeHost(), storeA = observePromptPins(hostA);
    expect(observePromptPins(hostA)).toBe(storeA);
    expect(observePromptPins(hostB)).not.toBe(storeA);

    const storageSpy = vi.fn(() => { throw new Error('localStorage forbidden'); });
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: storageSpy });
    try {
      const { subscribe, getSnapshot } = storeA;
      const listener = vi.fn(), boom = vi.fn(() => { throw new Error('boom'); });
      const offBoom = subscribe(boom), off = subscribe(listener);
      const owner = makeSession('s1'), state = makeState([owner]);

      expect(storeA.resolve(state, owner)).toEqual({ status: 'free', canPin: true, target: owner });
      expect(getSnapshot()).toBe(0);
      expect(storeA.pin(state, owner)).toBe(true);
      expect(getSnapshot()).toBe(1);
      expect(boom).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
      offBoom();

      expect(storeA.pin(state, owner)).toBe(false);
      storeA.unpin(state, 'w2');
      expect(getSnapshot()).toBe(1);
      storeA.unpin(state, 'w1');
      expect(getSnapshot()).toBe(2);
      off();
      expect(storeA.pin(state, owner)).toBe(true);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(storageSpy).not.toHaveBeenCalled();
      expect(hostA.promptQueueStatus).not.toHaveBeenCalled();
      expect(hostA.changePromptQueue).not.toHaveBeenCalled();
      expect(hostA.setObservation).not.toHaveBeenCalled();
      expect(hostA.saveProfile).not.toHaveBeenCalled();
    } finally {
      if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
      else delete (globalThis as Record<string, unknown>).localStorage;
    }
  });

  it('enforces eligibility for supported sources and rejects invalid/foreign/unknown states', () => {
    const store = observePromptPins(makeHost());
    expect(store.resolve(makeState([]), undefined)).toEqual({ status: 'free', canPin: false });
    for (const sourceId of ['codex', 'gemini-cli', 'antigravity', 'claude-code'] as const) {
      const s = makeSession(`ok-${sourceId}`, {
        observation: { sourceId, nativeSessionId: `nat-${sourceId}`, projectPath: '/projects/w1', watching: true, status: 'watching' },
      });
      const st = makeState([s]);
      expect(store.resolve(st, s)).toEqual({ status: 'free', canPin: true, target: s });
      expect(store.pin(st, s)).toBe(true);
      store.unpin(st, 'w1');
    }

    const obs = { sourceId: 'codex', nativeSessionId: 'nat-1', projectPath: '/projects/w1', watching: true, status: 'watching' as const };
    const ineligible: Array<[string, SessionSummary, HostState?, AgentHostApi?]> = [
      ['null workspace', makeSession('a', { workspaceId: null })],
      ['unlinked workspace', makeSession('b', { workspaceId: 'w-missing' })],
      ['duplicate workspace', makeSession('c'), makeState([makeSession('c')], { workspaces: [makeWorkspace('w1'), makeWorkspace('w1')] })],
      ['invalid linkState', makeSession('d', { observation: { ...obs, workspaceLinkState: 'invalid' } })],
      ['unknown linkState', makeSession('e', { observation: { ...obs, workspaceLinkState: 'future-mode' as never } })],
      ['managed', makeSession('f', { control: 'managed', observation: undefined })],
      ['watching=false', makeSession('g', { observation: { ...obs, watching: false } })],
      ['status=paused', makeSession('h', { observation: { ...obs, status: 'paused' } })],
      ['blank nativeId', makeSession('i', { observation: { ...obs, nativeSessionId: '   ' } })],
      ['unsupported source', makeSession('j', { observation: { ...obs, sourceId: 'hermes' } })],
      ['missing promptQueueStatus', makeSession('k'), undefined, makeHost({ promptQueueStatus: undefined })],
      ['missing changePromptQueue', makeSession('l'), undefined, makeHost({ changePromptQueue: undefined })],
      ['blank profile', makeSession('m'), makeState([makeSession('m')], { profileId: ' ' })],
      ['foreign session not in state', makeSession('foreign'), makeState([makeSession('other')])],
      ['duplicate native identity', makeSession('dup1', { observation: obs }), makeState([makeSession('dup1', { observation: obs }), makeSession('dup2', { observation: obs })])],
    ];
    for (const [label, session, customState, customHost] of ineligible) {
      const st = customState ?? makeState([session]);
      const s = observePromptPins(customHost ?? makeHost());
      expect(s.resolve(st, session), label).toEqual({ status: 'free', canPin: false, target: session });
      expect(s.pin(st, session), label).toBe(false);
    }
  });

  it('resolves fresh pinned owner across workspace sessions and isolates profiles, hosts, and workspaces', () => {
    const hostA = makeHost(), hostB = makeHost(), storeA = observePromptPins(hostA), storeB = observePromptPins(hostB);
    const ownerV1 = makeSession('s1', { title: 'v1' });
    const worker = makeSession('s-worker', { observation: { sourceId: 'hermes', nativeSessionId: 'nat-w', projectPath: '/projects/w1/sub', watching: false, status: 'paused' } });
    const managed = makeSession('s-man', { control: 'managed', observation: undefined });
    const w2Owner = makeSession('s2', { workspaceId: 'w2', observation: { sourceId: 'claude-code', nativeSessionId: 'nat-2', projectPath: '/projects/w2', watching: true, status: 'watching' } });

    expect(storeA.pin(makeState([ownerV1, worker, managed, w2Owner]), ownerV1)).toBe(true);
    const ownerV2 = makeSession('s1', { title: 'v2', running: true });
    const st2 = makeState([ownerV2, worker, managed, w2Owner]);
    const expectedPin = { sessionId: 's1', sourceId: 'codex', nativeSessionId: 'native-s1', workspaceId: 'w1' };

    for (const inspected of [ownerV2, worker, managed]) {
      expect(storeA.resolve(st2, inspected)).toEqual({ status: 'pinned', canPin: false, target: ownerV2, pin: expectedPin });
    }
    const leaked = storeA.resolve(st2, worker);
    leaked.pin!.sessionId = 'tampered';
    ownerV1.observation!.nativeSessionId = 'tampered';
    expect(storeA.resolve(st2, worker).pin).toEqual(expectedPin);

    // No overwrite; independent workspace, profile, and host pins.
    const otherW1 = makeSession('s3');
    const st3 = makeState([ownerV2, otherW1, w2Owner]);
    expect(storeA.pin(st3, otherW1)).toBe(false);
    expect(storeA.pin(st3, w2Owner)).toBe(true);
    const stP2 = makeState([ownerV2, otherW1], { profileId: 'profile-b' });
    expect(storeA.pin(stP2, otherW1)).toBe(true);
    expect(storeB.pin(st3, otherW1)).toBe(true);
    expect(storeA.resolve(st3, otherW1).target).toBe(ownerV2);
    expect(storeA.resolve(stP2, ownerV2).target).toBe(otherW1);
    expect(storeB.resolve(st3, ownerV2).target).toBe(otherW1);

    // Moving pinned s1 into already-pinned w2 must stay unavailable with s1's old pin, never w2's target.
    const movedS1 = makeSession('s1', { workspaceId: 'w2' });
    expect(storeA.resolve(makeState([movedS1, otherW1, w2Owner]), movedS1)).toEqual({
      status: 'unavailable', canPin: false, pin: expectedPin,
    });

    storeA.unpin(stP2, 'w1');
    expect(storeA.resolve(stP2, ownerV2).status).toBe('free');
    expect(storeA.resolve(st3, w2Owner).status).toBe('pinned');
  });

  it('never retargets on broken states, recovers when healthy, and rejects stale snapshots', () => {
    const host = makeHost(), store = observePromptPins(host);
    const owner = makeSession('s1'), bystander = makeSession('s2', {
      observation: { sourceId: 'claude-code', nativeSessionId: 'nat-2', projectPath: '/projects/w1', watching: true, status: 'watching' },
    });
    expect(store.pin(makeState([owner, bystander]), owner)).toBe(true);
    const pin = { sessionId: 's1', sourceId: 'codex', nativeSessionId: 'native-s1', workspaceId: 'w1' };
    const snap = store.getSnapshot();

    const broken: Array<[string, HostState, SessionSummary?]> = [
      ['missing', makeState([bystander])],
      ['source link revoked', makeState([makeSession('s1', { observation: { ...owner.observation!,
        workspaceLink: { workspaceId: 'w1', sourceMatches: false, projectCanonicalPath: '/projects/w1', root: '/projects/w1' },
      } }), bystander])],
      ['paused', makeState([makeSession('s1', { observation: { ...owner.observation!, watching: false } }), bystander])],
      ['status unavailable', makeState([makeSession('s1', { observation: { ...owner.observation!, status: 'unavailable' } }), bystander])],
      ['duplicate id', makeState([owner, makeSession('s1', { title: 'dup' }), bystander])],
      ['duplicate native', makeState([owner, makeSession('s-dup', { observation: { ...owner.observation! } }), bystander])],
      ['source mismatch', makeState([makeSession('s1', { observation: { ...owner.observation!, sourceId: 'claude-code' } }), bystander])],
      ['native mismatch', makeState([makeSession('s1', { observation: { ...owner.observation!, nativeSessionId: 'nat-x' } }), bystander])],
      ['projectPath mismatch', makeState([makeSession('s1', { observation: { ...owner.observation!, projectPath: '/projects/other' } }), bystander])],
      ['projectPath cleared', makeState([makeSession('s1', { observation: { ...owner.observation!, projectPath: undefined } }), bystander])],
      ['control managed', makeState([makeSession('s1', { control: 'managed', observation: undefined }), bystander])],
      ['unlinked owner', makeState([makeSession('s1', { workspaceId: '' }), bystander]), makeSession('s1', { workspaceId: '' })],
      ['lost workspace', makeState([owner, bystander], { workspaces: [makeWorkspace('w2')] }), owner],
      ['no transfer', makeState([makeSession('s-new', { observation: { ...owner.observation! } }), bystander])],
      ['stale healthy owner on paused state', makeState([makeSession('s1', { observation: { ...owner.observation!, watching: false } })]), owner],
    ];
    for (const [label, st, sel] of broken) {
      expect(store.resolve(st, sel ?? bystander), label).toEqual({ status: 'unavailable', canPin: false, pin });
      expect(store.pin(st, bystander), label).toBe(false);
    }

    // Missed workspace move of bystander: never applies w1 pin or allows pinning stale snapshot.
    const movedBystander = makeState([owner, makeSession('s2', { workspaceId: 'w2', observation: { ...bystander.observation!, projectPath: '/projects/w2' } })]);
    expect(store.resolve(movedBystander, bystander)).toEqual({ status: 'free', canPin: false, target: bystander });
    expect(store.pin(movedBystander, bystander)).toBe(false);

    // No side effects across unavailable resolves; recovery restores pin; lost workspace still allows unpin.
    expect(store.getSnapshot()).toBe(snap);
    const recovered = makeSession('s1', { title: 'Recovered' });
    expect(store.resolve(makeState([recovered, bystander]), bystander)).toEqual({ status: 'pinned', canPin: false, target: recovered, pin });
    const lostWs = makeState([owner, bystander], { workspaces: [makeWorkspace('w2')] });
    store.unpin(lostWs, pin.workspaceId);
    expect(store.resolve(makeState([recovered, bystander]), bystander)).toEqual({ status: 'free', canPin: true, target: bystander });

    // Capability loss after pin returns unavailable.
    expect(store.pin(makeState([recovered, bystander]), recovered)).toBe(true);
    (host as { changePromptQueue?: AgentHostApi['changePromptQueue'] }).changePromptQueue = undefined;
    expect(store.resolve(makeState([recovered, bystander]), bystander)).toEqual({ status: 'unavailable', canPin: false, pin });
  });
});

describe('shared observed prompt destination', () => {
  it.each(['en', 'id'] as const)('keeps the recipient draft isolated across views and blocks unavailable pins (%s)', language => {
    const agents = makeHost(), pins = observePromptPins(agents), drafts = composerDraftStore(agents);
    const recipient = makeSession('recipient'), worker = makeSession('worker');
    const other = makeSession('other', { workspaceId: 'w2' });
    const state = makeState([recipient, worker, other]);
    const fallback = vi.fn(() => 'direct-control');
    const t = MESSAGES[language];
    const render = (session: SessionSummary, snapshot = state, showNativeQueue = false) =>
      renderToStaticMarkup(createElement(ObservedPromptDestination, {
        t, agents, state: snapshot, session, showNativeQueue, renderFreeFallback: fallback,
      }));
    for (const session of state.sessions) drafts.entry(composerDraftKey(session)).setText('draft-' + session.id);
    expect(render(worker)).not.toContain(t.observer.pinPrompt);
    expect(pins.pin(state, recipient)).toBe(true);
    for (const native of [false, true]) {
      const html = render(worker, state, native);
      expect(html).toContain(t.observer.unpinPrompt);
      expect(html).toContain('draft-recipient');
      expect(html).not.toContain('draft-worker');
      expect(html.match(/<textarea/g)).toHaveLength(1);
      const blocked = render(worker, makeState([worker, other]), native);
      expect(blocked).toContain(t.observer.unpinPrompt);
      expect(blocked).not.toContain('<textarea');
      expect(blocked).not.toContain('draft-');
    }
    expect(fallback).not.toHaveBeenCalled();
    expect(render(other)).toContain('draft-other');
    pins.unpin(state, 'w1');
    expect(render(worker)).toContain('draft-worker');
    expect(render(recipient)).toContain('draft-recipient');
  });
});
