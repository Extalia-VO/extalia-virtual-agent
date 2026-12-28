import type { AgentHostApi, HostState, SessionSummary } from '@extalia/platform';
import { supportsObservedPromptQueue } from './observedCodexPromptModel';

export interface ObservePromptPin {
  sessionId: string;
  sourceId: string;
  nativeSessionId: string;
  workspaceId: string;
}

export interface ObservePromptPinResolution {
  status: 'free' | 'pinned' | 'unavailable';
  canPin: boolean;
  target?: SessionSummary;
  pin?: ObservePromptPin;
}

export interface ObservePromptPinStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): number;
  pin(state: HostState, selected: SessionSummary): boolean;
  unpin(state: HostState, workspaceId: string): void;
  resolve(state: HostState, selected: SessionSummary | undefined): ObservePromptPinResolution;
}

interface StoredPin {
  profileId: string;
  pin: ObservePromptPin;
  projectPath: string | undefined;
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

const pinKey = (profileId: string, workspaceId: string): string => JSON.stringify([profileId, workspaceId]);

const hasModernPromptQueue = (agents: AgentHostApi): boolean =>
  typeof agents?.promptQueueStatus === 'function' && typeof agents?.changePromptQueue === 'function';

function validLink(session: SessionSummary): boolean {
  const { workspaceLinkState: mode, workspaceLink: link } = session.observation ?? {};
  return (mode === undefined || mode === 'automatic' || mode === 'explicit')
    && (!link || (link.sourceMatches === true && link.workspaceId === session.workspaceId));
}

function unique<T>(items: readonly T[], matches: (item: T) => boolean): T | undefined {
  let result: T | undefined;
  for (const item of items) {
    if (!matches(item)) continue;
    if (result !== undefined) return undefined;
    result = item;
  }
  return result;
}

const findUniqueSessionById = (state: HostState, id: string) => unique(state.sessions, item => item.id === id);

function isEligibleFreshSession(agents: AgentHostApi, state: HostState, session: SessionSummary): boolean {
  if (!hasModernPromptQueue(agents) || !nonEmpty(state?.profile?.id)) return false;
  if (!session || !nonEmpty(session.id) || session.control !== 'observed') return false;
  if (!nonEmpty(session.workspaceId) || !unique(state.workspaces, workspace => workspace.id === session.workspaceId)) return false;
  const observation = session.observation;
  if (!observation || observation.watching !== true || observation.status !== 'watching') return false;
  if (!nonEmpty(observation.nativeSessionId) || !supportsObservedPromptQueue(observation.sourceId)) return false;
  if (!validLink(session)) return false;
  return unique(state.sessions, item => item.control === 'observed'
    && item.observation?.sourceId === observation.sourceId
    && item.observation.nativeSessionId === observation.nativeSessionId) === session;
}

function verifiedCurrentSession(agents: AgentHostApi, state: HostState, selected: SessionSummary | undefined): SessionSummary | undefined {
  if (!selected || !nonEmpty(selected.id)) return undefined;
  const fresh = findUniqueSessionById(state, selected.id);
  if (!fresh || !isEligibleFreshSession(agents, state, fresh)) return undefined;
  const selectedObs = selected.observation;
  const freshObs = fresh.observation!;
  if (selected.control !== 'observed'
    || selected.workspaceId !== fresh.workspaceId
    || !selectedObs
    || selectedObs.watching !== true
    || selectedObs.status !== 'watching'
    || selectedObs.sourceId !== freshObs.sourceId
    || selectedObs.nativeSessionId !== freshObs.nativeSessionId
    || selectedObs.projectPath !== freshObs.projectPath
    || !validLink(selected)) {
    return undefined;
  }
  return fresh;
}

function resolveStoredPin(agents: AgentHostApi, state: HostState, stored: StoredPin): SessionSummary | undefined {
  const { pin, projectPath } = stored;
  if (!hasModernPromptQueue(agents) || !nonEmpty(state?.profile?.id) || state.profile.id !== stored.profileId) return undefined;
  const fresh = findUniqueSessionById(state, pin.sessionId);
  if (!fresh || !isEligibleFreshSession(agents, state, fresh)) return undefined;
  const observation = fresh.observation!;
  if (fresh.workspaceId !== pin.workspaceId
    || observation.sourceId !== pin.sourceId
    || observation.nativeSessionId !== pin.nativeSessionId
    || observation.projectPath !== projectPath) {
    return undefined;
  }
  return fresh;
}

/** In-memory per-host prompt recipient pin store, scoped by profile and linked workspace. */
function createObservePromptPinStore(agents: AgentHostApi): ObservePromptPinStore {
  const pins = new Map<string, StoredPin>();
  const listeners = new Set<() => void>();
  let version = 0;

  const notify = () => {
    version += 1;
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* A subscriber failure cannot alter pin state. */ }
    }
  };

  const findPinBySession = (profileId: string, sessionId: string): StoredPin | undefined => {
    for (const stored of pins.values()) {
      if (stored.profileId === profileId && stored.pin.sessionId === sessionId) return stored;
    }
    return undefined;
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  const getSnapshot = (): number => version;

  const pin = (state: HostState, selected: SessionSummary): boolean => {
    const fresh = verifiedCurrentSession(agents, state, selected);
    if (!fresh) return false;
    const profileId = state.profile.id;
    const workspaceId = fresh.workspaceId!;
    const key = pinKey(profileId, workspaceId);
    if (pins.has(key) || findPinBySession(profileId, fresh.id)) return false;
    const observation = fresh.observation!;
    pins.set(key, {
      profileId,
      pin: {
        sessionId: fresh.id,
        sourceId: observation.sourceId,
        nativeSessionId: observation.nativeSessionId,
        workspaceId,
      },
      projectPath: observation.projectPath,
    });
    notify();
    return true;
  };

  const unpin = (state: HostState, workspaceId: string): void => {
    const profileId = state?.profile?.id;
    if (!nonEmpty(profileId) || !nonEmpty(workspaceId)) return;
    const key = pinKey(profileId, workspaceId);
    if (!pins.delete(key)) return;
    notify();
  };

  const resolve = (state: HostState, selected: SessionSummary | undefined): ObservePromptPinResolution => {
    if (!selected) return { status: 'free', canPin: false };
    const profileId = state?.profile?.id;
    if (!nonEmpty(profileId)) return { status: 'free', canPin: false, target: selected };

    const freshSelected = nonEmpty(selected.id) ? findUniqueSessionById(state, selected.id) : undefined;
    const workspaceId = freshSelected ? freshSelected.workspaceId : selected.workspaceId;
    // A moved owner must not inherit another workspace's existing recipient.
    const stored = findPinBySession(profileId, selected.id)
      ?? (nonEmpty(workspaceId) ? pins.get(pinKey(profileId, workspaceId)) : undefined);

    if (!stored) {
      const canPin = verifiedCurrentSession(agents, state, selected) !== undefined;
      return { status: 'free', canPin, target: selected };
    }

    const target = resolveStoredPin(agents, state, stored);
    if (!target) {
      return { status: 'unavailable', canPin: false, pin: { ...stored.pin } };
    }
    return { status: 'pinned', canPin: false, target, pin: { ...stored.pin } };
  };

  return { subscribe, getSnapshot, pin, unpin, resolve };
}

const stores = new WeakMap<AgentHostApi, ObservePromptPinStore>();

export function observePromptPins(agents: AgentHostApi): ObservePromptPinStore {
  let store = stores.get(agents);
  if (!store) {
    store = createObservePromptPinStore(agents);
    stores.set(agents, store);
  }
  return store;
}
