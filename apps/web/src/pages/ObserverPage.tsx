import { AntigravityGoalReview } from '../observe/AntigravityGoalReview';
import type { NativeDestination } from '../observe/observeDelivery';
import { queuedSourceSession } from '../observe/observeTeamGoals';
import { ObserveTeam } from '../observe/ObserveTeam';
import { DelegationViews } from '../observe/DelegationViews';
import { sourceLabel, type PortableSession } from '@extalia/core';
import { useObservedInputs } from '../observe/ObservedInputProvider';
import { useObservedRead } from '../observe/useObservedRead';
import { useObserveScroll } from '../observe/useObserveScroll';
import { SupervisorThread } from '../observe/SupervisorThread';
import { teamSourceInbox, validTeamFeedSource, type TeamFeedSource } from '@extalia/platform';
import type { AgentHostApi, HostState, ObservedCodexNativeQueueStatus, SessionSummary, TeamActivity, TeamPolicy, TeamSourceLink } from '@extalia/platform';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { SessionList } from '../chat/SessionList';
import { SessionBrowser } from '../sessions/SessionBrowser';
import { observeProject, type ObserveSessionFilter } from '../observe/observeSessionGroups';
import { ObservedWorkspaceLinkButton } from '../observe/ObservedWorkspaceLinkDialog';
import { ObservedCodexNativeQueue } from '../observe/ObservedCodexNativeQueue';
import { OriginMark } from '../ui/OriginMark';
import { observedSource } from '../office/agentOrigin';
import { errorMessage } from '../host/remote';
import type { Messages } from '../i18n';
import { ContinueInExtalia } from '../library/ContinueInExtalia';
import type { ContinueHandlers } from '../library/HistoryPage';
import { LibraryTranscript } from '../library/LibraryTranscript';
import { NativeSessionPicker } from '../library/NativeSessionPicker';
import { LIVE_SELECTION_LIMIT, nativeSelectableIds, useNativeDiscovery, useOperationScope } from '../library/nativeDiscovery';
import { Icon } from '../ui/Icon';
import { Select } from '../ui/Select';
import { MessageFileProvider } from '../chat/MessageFilePreview';
import { useSessionEvents } from '../chat/useSessionEvents';
import { projectTranscript, type WorkerItem } from '../chat/transcript';
import { ObservedSubagentList, ObservedSubagentPreview, observedSubagentRows } from '../observe/ObservedSubagents';
import { TranscriptView } from '../chat/TranscriptView';
import { ResourceUsagePanel } from '../chat/ResourceUsagePanel';
import { ConversationTabs } from '../chat/ChangedFilesView';
import { projectChangedFiles } from '../chat/changedFiles';
import { attachmentPreviewLoader } from '../chat/attachments';
import './observer.css';
import { ObservedCodexControls } from '../observe/ObservedCodexControls';
import { ObservedCodexQueueControls } from '../observe/ObservedCodexQueueControls';
import { ObservedPromptDestination } from '../observe/ObservedPromptDestination';
import { ObservedCodexPermissionControls } from '../observe/ObservedCodexPermissionControls';
import { ManualReplyControls, ObservedReplyControls } from '../observe/ObservedReplyControls';
import { ObservedMemoryPanel } from '../observe/ObservedMemoryPanel';
import { ObservedAntigravityRecovery } from '../observe/ObservedAntigravityRecovery';
import { ObservedHermesControls } from '../observe/ObservedHermesControls';
import { ObservedSessionControl, ObservedSessionTools, ManualObservedInboxControls } from '../observe/ObservedSessionControl';
import { observedSessionControlFor, type ObservedSessionControlView } from '../observe/observedSessionControlModel';
import { OBSERVE_SECTIONS, observeTabForKey, type ObserveSection } from '../observe/observerTabs';

const noSubscription = () => () => undefined;
const emptyControlView: ObservedSessionControlView = { phase: 'loading', draft: '', selected: '', busy: false };
const getEmptyControlView = () => emptyControlView;
const inspectorWideQuery = '(min-width: 1101px)';
const inspectorWideSnapshot = () => typeof window === 'undefined' || typeof window.matchMedia !== 'function' || window.matchMedia(inspectorWideQuery).matches;
const inspectorServerSnapshot = () => true;
const subscribeInspectorWidth = (listener: () => void) => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined;
  const media = window.matchMedia(inspectorWideQuery);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
};

function AddObservedSessions({ t, language, agents, onWatched }: {
  t: Messages; language: string; agents: AgentHostApi; onWatched: (state: HostState, selectedId?: string) => void;
}) {
  const discovery = useNativeDiscovery(agents, 'observe');
  const { scope, scan, selected, consent } = discovery;
  const [operation, setOperation] = useState<{ scope: typeof scope; busy: boolean; error?: string }>({ scope, busy: false });
  const busy = operation.scope === scope && operation.busy;
  const error = operation.scope === scope ? operation.error : undefined;
  async function watch() {
    if (!scan || !consent || !selected.size || selected.size > LIVE_SELECTION_LIMIT) return;
    const candidates = scan.sessions.filter(item => selected.has(item.id));
    if (nativeSelectableIds(candidates, 'observe').length !== selected.size) return;
    const lease = scope.acquire();
    if (!lease) return;
    setOperation({ scope, busy: true });
    try {
      const state = await agents.observeImports(scan.scanId, [...selected]);
      if (!lease.isCurrent()) return;
      const watched = state.sessions.find(session => session.control === 'observed' && candidates.some(candidate =>
        session.observation?.sourceId === candidate.sourceId && session.observation.nativeSessionId === candidate.nativeSessionId));
      onWatched(state, watched?.id);
    } catch (failure) {
      if (lease.isCurrent()) setOperation({ scope, busy: false, error: errorMessage(failure) });
    } finally {
      if (lease.isCurrent()) setOperation(current => ({ ...current, busy: false }));
      lease.release();
    }
  }
  return <div className="observe-discovery">
    <NativeSessionPicker t={t} language={language} discovery={discovery} purpose="observe" busy={busy}>
      <p className="muted small" role="status">{t.observer.watchLimit}</p>
      <div className="actions"><button type="button" className="primary" disabled={busy || !consent || !selected.size || selected.size > LIVE_SELECTION_LIMIT} onClick={() => { void watch(); }}>
        <Icon name={busy ? 'refresh' : 'plus'} />{t.observer.watch}
      </button></div>
    </NativeSessionPicker>
    {error && <p className="form-error" role="alert">{error}</p>}
    {!!scan?.diagnostics.length && <section className="card settings-section"><h3>{t.imports.diagnostics}</h3><ul className="diagnostics">{scan.diagnostics.map((item, index) => <li className="muted small" key={index}>{item.message}</li>)}</ul></section>}
  </div>;
}

function useSupervisorLink(agents: AgentHostApi, teamKey: string, refreshKey: number, teamWorkspaceId?: string, threadFor?: TeamFeedSource) {
  const [sourceView, setSourceView] = useState<{ key: string; value: ObservedCodexNativeQueueStatus }>();
  const onSourceSnapshot = useCallback((value?: ObservedCodexNativeQueueStatus) => {
    setSourceView(value ? { key: teamKey, value } : undefined);
  }, [teamKey]);
  const [nativeTarget, setNativeTarget] = useState<{ key: string; target: NativeDestination }>();
  const onNativeTarget = useCallback((target?: NativeDestination) => {
    setNativeTarget(target ? { key: teamKey, target } : undefined);
  }, [teamKey]);
  const [policy, setPolicy] = useState<{ key: string; value: TeamPolicy; revision?: number; routeKey?: string; activity?: TeamActivity; sourceLinks?: boolean; sourceInbox?: boolean; threadFor?: TeamFeedSource }>();
  const policyEpoch = useRef(0);
  const policyReady = useCallback((value: TeamPolicy, routeKey?: string, activity?: TeamActivity, sourceLinks = false, revision?: number, sourceInbox = false) => {
    policyEpoch.current++;
    setPolicy(previous => previous?.key === teamKey && previous.revision !== undefined && revision !== undefined && previous.revision > revision
      ? previous : { key: teamKey, value, revision, routeKey, activity, sourceLinks, sourceInbox,
        threadFor: previous?.key === teamKey ? previous.threadFor : undefined });
  }, [teamKey]);
  useEffect(() => {
    if (!teamWorkspaceId || !agents.observeTeam) return;
    let live = true, pending = false, timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      clearTimeout(timer);
      if (!live || pending || document.hidden || !agents.observeTeam) return;
      pending = true;
      const epoch = ++policyEpoch.current;
      let delay = 15_000;
      try {
        const result = await agents.observeTeam({ action: 'policy', workspaceId: teamWorkspaceId, ...(threadFor && { threadFor }) });
        if (!live || result.workspaceId !== teamWorkspaceId) return;
        // The inspector may have delivered a newer team while the scoped
        // permission check was pending. Keep its recipients and revision.
        if (epoch !== policyEpoch.current) {
          setPolicy(previous => previous?.key === teamKey
            ? { ...previous, threadFor: result.supervisorThreads === true ? threadFor : undefined } : previous);
          return;
        }
        const { supervisor, workers, defaultForObserve, routeKey, activity } = result;
        if (activity?.latest === 'running' || activity?.queued) delay = 2000;
        const next = { key: teamKey, value: { supervisor, workers, defaultForObserve }, revision: result.revision, routeKey, activity, sourceLinks: result.sourceLinks === true, sourceInbox: result.sourceInbox === true,
          threadFor: result.supervisorThreads === true ? threadFor : undefined };
        setPolicy(previous => previous?.threadFor === next.threadFor && JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
      } catch { /* The saved recipients stay visible. A changed host grant cannot accept their drafts. */ }
      finally {
        pending = false;
        if (live && !document.hidden) timer = setTimeout(refresh, delay);
      }
    };
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [agents, teamKey, teamWorkspaceId, refreshKey, threadFor]);
  const selectedPolicy = policy?.key === teamKey ? policy : undefined;
  const supervisor = selectedPolicy?.value.supervisor;
  const [sourceAccess, setSourceAccess] = useState<string>();
  const onGoalAccess = useCallback((ready: boolean) => setSourceAccess(ready ? teamKey : undefined), [teamKey]);
  return { onSourceSnapshot, sourceSnapshot: sourceView?.key === teamKey ? sourceView.value : undefined,
    conversationSource: selectedPolicy?.threadFor === threadFor ? threadFor : undefined,
    sourceInbox: selectedPolicy?.sourceInbox === true,
    teamRevision: selectedPolicy?.revision, sourceLinks: selectedPolicy?.sourceLinks === true, supervisor, policyReady, sourceAccess, onGoalAccess, nativeTarget, onNativeTarget, policy: selectedPolicy?.value, routeKey: selectedPolicy?.routeKey, activity: selectedPolicy?.activity };
}

export function ObserverPage({ t, language, agents, state, initialSessionId, onState, onContinued, onOpenSettings, onOpenAgentSettings, onOpenWorkspaces, onOpenImport }: ContinueHandlers & {
  t: Messages; language: string; agents: AgentHostApi; state: HostState; onState: (state: HostState) => void;
  initialSessionId?: string;
  onOpenAgentSettings?: () => void;
  onOpenWorkspaces?: () => void;
  onOpenImport?: () => void;
}) {
  const scope = useOperationScope(agents);
  const inspectorWide = useSyncExternalStore(subscribeInspectorWidth, inspectorWideSnapshot, inspectorServerSnapshot);
  const sessions = state.sessions.filter(item => item.control === 'observed');
  const inputContext = useObservedInputs();
  const [section, setSection] = useState<ObserveSection>('sessions');
  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ObserveSessionFilter>('all');
  const [mobileList, setMobileList] = useState(false);
  const [inspector, setInspector] = useState<{ scope: typeof scope; sessionId: string; open: boolean; view: 'tools' | 'subagent' | 'team'; workerId?: string }>();
  const [toolsHistory, setToolsHistory] = useState<{ scope: typeof scope; ids: Set<string> }>(() => ({ scope, ids: new Set() }));
  const inspectorClose = useRef<HTMLButtonElement>(null);
  const inspectorReturnFocus = useRef<HTMLElement | null>(null);
  const transcriptRegion = useRef<HTMLDivElement>(null);
  const followScroll = useRef({ sessionId: '', pinned: true });
  const [jumpSession, setJumpSession] = useState<string>();
  const tabsId = useId();
  const moveTab = (event: KeyboardEvent<HTMLButtonElement>, current: ObserveSection) => {
    const next = observeTabForKey(current, event.key);
    if (next === undefined) return;
    event.preventDefault();
    setSection(next);
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role=tab]')[OBSERVE_SECTIONS.indexOf(next)]?.focus();
  };
  const [chosen, setChosen] = useState(() => sessions.find(item => item.id === initialSessionId)?.id);
  // Only auto-select on entry. Losing a conversation must never switch the
  // composer to another workspace just because its session is sorted first.
  const selected = chosen === undefined ? sessions[0] : sessions.find(item => item.id === chosen);
  if (selected && chosen !== selected.id) setChosen(selected.id);
  const selectedId = selected ? String(selected.id) : undefined;
  const inspectorState = inspector?.scope === scope && inspector.sessionId === (selectedId ?? '') ? inspector : undefined;
  const toolsOpen = inspectorState?.open ?? false;
  const contextFor = (session?: SessionSummary) => JSON.stringify([
    state.host?.kind, state.host?.instanceId, state.profile?.id, state.dataDirectory ?? state.storage?.dataDirectory,
    session?.id, session?.workspaceId, session?.observation?.sourceId, session?.observation?.nativeSessionId,
  ]);
  const teamContext = contextFor(selected);
  const [openedTeam, setOpenedTeam] = useState<{ scope: typeof scope; context: string; workspaceId?: string }>();
  const currentTeam = agents.observeTeam && openedTeam?.scope === scope && openedTeam.context === teamContext ? openedTeam : undefined;
  if (openedTeam && !currentTeam) setOpenedTeam(undefined);
  const teamProjects = state.workspaces.filter(item => item.profileId === state.profile?.id);
  const projectChoice = currentTeam?.workspaceId ?? selected?.workspaceId;
  const teamProject = teamProjects.find(item => item.id === projectChoice)
    ?? (!selected && !projectChoice && teamProjects.length === 1 ? teamProjects[0] : undefined);
  // A shortcut is scoped to the workspace and source selected by the user. It never
  // retargets the normal composer, pinned conversations, attachments or an existing draft.
  const teamKey = JSON.stringify([teamContext, teamProject?.id, teamProject?.projectLocation, teamProject?.additionalProjectLocations]);
  const teamWorkspaceId = teamProject ? String(teamProject.id) : undefined;
  const [teamRefresh, setTeamRefresh] = useState(0);
  const [sourceRefresh, setSourceRefresh] = useState(0);
  const linked = !!agents.observeTeam && !!selected?.workspaceId && selected.workspaceId === teamWorkspaceId
    && !!selected.observation?.watching && selected.observation.status === 'watching';
  const observedProvider = selected?.observation?.sourceId;
  const threadId = selected?.observation?.nativeSessionId;
  const eligible = linked && !selected.pendingApprovalId;
  const threadFor = useMemo(() => {
    const source = { sourceId: observedProvider, sessionId: selectedId, threadId };
    return eligible && validTeamFeedSource(source) ? source : undefined;
  }, [eligible, observedProvider, selectedId, threadId]);
  const [reveal, setReveal] = useState<{ key: string; count: number }>();
  if (reveal && reveal.key !== teamKey) setReveal(undefined);
  const { conversationSource, sourceLinks, sourceInbox, teamRevision, onSourceSnapshot, sourceSnapshot, supervisor, policy, routeKey, activity, policyReady, sourceAccess, onGoalAccess, nativeTarget, onNativeTarget } = useSupervisorLink(agents, teamKey, teamRefresh, teamWorkspaceId, threadFor);
  const [goalTransfer, setGoalTransfer] = useState<{ scope: string; to: 'team' | 'source'; key: string; text: string; source?: TeamSourceLink; attachMatchingDraft?: true; clear?: boolean; cascade?: Extract<NativeDestination, { sourceId: 'antigravity' }> }>();
  const transfer = goalTransfer?.scope === teamKey ? goalTransfer : undefined;
  if (goalTransfer && !transfer) setGoalTransfer(undefined);
  const inboxSourceId = linked && !selected.pendingApprovalId && selected.id === sourceSnapshot?.sessionId
    && selected.observation?.nativeSessionId === sourceSnapshot.threadId
    && (observedProvider === 'codex' || observedProvider === 'claude-code' || observedProvider === 'antigravity')
    ? observedProvider : undefined;
  // An open native queue can discover new work before the Team shortcut's idle
  // poll. Request a fresh workspace snapshot, never import the displayed data.
  const progress = inboxSourceId && sourceSnapshot?.teamProgress?.sourceId === inboxSourceId
    && sourceSnapshot.teamProgress.workspaceId === teamWorkspaceId ? sourceSnapshot.teamProgress : undefined;
  const progressRevision = progress?.revision;
  const requestedTeam = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!progress || teamRevision === undefined || document.hidden || progress.revision < teamRevision) return;
    const ahead = progress.revision > teamRevision;
    if (!ahead && !progress.checking) return;
    const key = JSON.stringify([teamKey, progress.revision, ahead]);
    if (requestedTeam.current === key) return;
    const timer = setTimeout(() => {
      if (document.hidden) return;
      requestedTeam.current = key;
      setTeamRefresh(value => value + 1);
    }, ahead ? 0 : 450);
    return () => clearTimeout(timer);
  }, [teamKey, teamRevision, progress]);

  // Refresh the native badges once when Team moves ahead of the native poll.
  const requestedProgress = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!inboxSourceId || progressRevision === undefined || teamRevision === undefined || teamRevision <= progressRevision) return;
    const request = JSON.stringify([teamKey, teamRevision]);
    if (requestedProgress.current === request) return;
    requestedProgress.current = request;
    setSourceRefresh(value => value + 1);
  }, [teamKey, inboxSourceId, teamRevision, progressRevision]);
  const atSource = useMemo(() => sourceLinks && sourceInbox && inboxSourceId
    ? teamSourceInbox(inboxSourceId, sourceSnapshot, [], [], { workspaceId: teamWorkspaceId, revision: teamRevision }).length : 0,
  [sourceLinks, sourceInbox, inboxSourceId, sourceSnapshot, teamWorkspaceId, teamRevision]);
  const supervisorStatus = [
    activity?.held ? t.observeTeam.heldCount(activity.held) : '',
    activity?.latest && t.observeTeam.statuses[activity.latest],
    activity?.queued ? t.observeTeam.waitingCount(activity.queued) : '',
    activity?.paused ? t.observeTeam.queuePaused : '',
    atSource ? t.observeTeam.sourceInboxCount(atSource) : '',
  ].filter(Boolean).join(' · ');
  const claudeTransfer = linked && selected.observation?.sourceId === 'claude-code' && !!agents.observedCliResumeStatus
    && !!agents.observedControlStatus && !!agents.dispatchObservedControl;
  const antigravityTransfer = linked && selected.observation?.sourceId === 'antigravity';
  const cascade = antigravityTransfer && !selected.pendingApprovalId
    && nativeTarget?.key === teamKey && nativeTarget.target.sourceId === 'antigravity' ? nativeTarget.target : undefined;
  const canTransfer = linked && (selected.observation?.sourceId === 'codex' || claudeTransfer);
  const teamVisible = !!currentTeam && inspectorState?.view === 'team';
  const teamActive = teamVisible && (inspectorWide || toolsOpen) && section === 'sessions' && !mobileList;
  const openTeam = () => {
    if (!toolsOpen && document.activeElement instanceof HTMLElement) inspectorReturnFocus.current = document.activeElement;
    if (!currentTeam) setOpenedTeam({ scope, context: teamContext });
    setInspector({ scope, sessionId: selectedId ?? '', open: true, view: 'team' });
    setMobileList(false);
    setSection('sessions');
  };
  const toolsSeen = toolsHistory.scope === scope ? toolsHistory.ids : new Set<string>();
  const selectedOutputRevision = selected?.observation?.outputRevision;
  const selectedProjectPath = selected?.observation?.projectPath ? String(selected.observation.projectPath) : undefined;
  const [loaded, setLoaded] = useState<{ scope: typeof scope; id: string; session?: PortableSession; outputRevision?: string; error?: string }>();
  const [operation, setOperation] = useState<{ scope: typeof scope; busy: boolean; error?: string }>({ scope, busy: false });
  const busy = operation.scope === scope && operation.busy;
  const error = operation.scope === scope ? operation.error : undefined;
  const { events, error: eventError, loading: eventsLoading } = useSessionEvents(agents, selectedId);
  const transcript = useMemo(() => projectTranscript(events), [events]);
  const subagents = useMemo(() => observedSubagentRows(transcript), [transcript]);
  const selectedWorker = subagents.find(row => row.worker.id === inspectorState?.workerId)?.worker;
  const childVisible = inspectorState?.view === 'subagent' && !!selectedWorker;
  const changedFiles = useMemo(() => projectChangedFiles(events, selectedProjectPath), [events, selectedProjectPath]);
  const previewAttachment = useMemo(() => selectedId ? attachmentPreviewLoader(agents, selectedId) : undefined, [agents, selectedId]);

  useEffect(() => {
    if (!selected?.id) return;
    const id = selected.id;
    let active = true, version = 0;
    const load = () => {
      const started = ++version;
      agents.observationSession(id).then(session => { if (active && started === version) setLoaded({ scope, id, session, outputRevision: selectedOutputRevision }); },
        failure => { if (active && started === version) setLoaded({ scope, id, error: errorMessage(failure) }); });
    };
    const stop = agents.subscribe(event => { if (event.sessionId === id && event.body.type === 'session.updated') load(); });
    load();
    return () => { active = false; stop(); };
  }, [agents, scope, selected?.id, selectedOutputRevision]);

  const run = async (action: () => Promise<HostState>) => {
    const lease = scope.acquire();
    if (!lease) return;
    setOperation({ scope, busy: true });
    try { const state = await action(); if (lease.isCurrent()) onState(state); }
    catch (failure) { if (lease.isCurrent()) setOperation({ scope, busy: false, error: errorMessage(failure) }); throw failure; }
    finally { if (lease.isCurrent()) setOperation(current => ({ ...current, busy: false })); lease.release(); }
  };
  const observation = selected?.observation;
  const controlModel = useMemo(() => selectedId ? observedSessionControlFor(agents, selectedId) : undefined, [agents, selectedId]);
  const controlView = useSyncExternalStore(controlModel?.subscribe ?? noSubscription, controlModel?.getSnapshot ?? getEmptyControlView, getEmptyControlView);
  const controlHub = !!agents.observedControlStatus && !!agents.dispatchObservedControl && controlView.phase !== 'unsupported';
  const content = loaded?.scope === scope && loaded?.id === selected?.id ? loaded : undefined;
  const attentionIds = useMemo(() => new Set(Object.entries(inputContext?.view.entries ?? {}).filter(([, entry]) => entry.requests.some(request => request.identityVerified && (request.state === 'pending' || request.state === 'unknown'))).map(([id]) => id)), [inputContext?.view.entries]);
  const browserAttentionIds = useMemo(() => [...attentionIds], [attentionIds]);
  const browserRefresh = JSON.stringify(sessions.map(item => [item.id, item.title, item.lastActiveAt, item.running, item.pendingApprovalId, item.observation?.watching, item.observation?.outputRevision, item.observation?.unreadOutput]));
  const project = selected ? observeProject(selected, state.workspaces) : undefined;
  const memoryWorkspace = selected ? state.workspaces.find(workspace => workspace.id === selected.workspaceId) : undefined;
  const memoryScopeKey = JSON.stringify([state.profile?.id, memoryWorkspace?.profileId, memoryWorkspace?.projectLocation, memoryWorkspace?.additionalProjectLocations, memoryWorkspace?.permissions, memoryWorkspace?.crossWorkspaceAccess]);
  useLayoutEffect(() => { followScroll.current = { sessionId: selectedId ?? '', pinned: true }; }, [agents, selectedId]);
  const viewport = useObserveScroll({ region: transcriptRegion, selector: ':scope > .conversation-panel', owner: agents,
    sessionKey: selectedId ?? '', contentReady: !eventsLoading && !eventError,
    onPinnedChange: pinned => {
      followScroll.current = { sessionId: selectedId ?? '', pinned };
      setJumpSession(pinned ? undefined : selectedId);
    },
  });

  const latestAssistant = content?.session?.messages.slice().reverse().find(message => message.role === 'assistant')?.content;
  const renderedAssistant = transcript.length ? transcript.slice().reverse().find(item => item.kind === 'assistant')?.text : latestAssistant;
  useObservedRead({ agents, sessionId: selectedId, revision: selectedOutputRevision, loadedRevision: content?.outputRevision,
    unread: observation?.unreadOutput, latestAssistant, renderedAssistant, active: section === 'sessions' && !mobileList && (inspectorWide || !toolsOpen), viewKey: JSON.stringify([mobileList, toolsOpen, inspectorWide]), region: transcriptRegion, follow: followScroll });

  const closeInspector = () => { setInspector(current => current && ({ ...current, open: false })); inspectorReturnFocus.current?.focus({ preventScroll: true }); };
  const openTools = () => {
    if (!selectedId) return;
    if (!toolsOpen && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) inspectorReturnFocus.current = document.activeElement;
    setToolsHistory(current => ({ scope, ids: new Set(current.scope === scope ? current.ids : []).add(selectedId) }));
    setInspector({ scope, sessionId: selectedId, open: true, view: 'tools', workerId: inspectorState?.workerId });
    setMobileList(false);
  };
  const openWorker = (worker: WorkerItem) => {
    if (!selectedId) return;
    if (!toolsOpen && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) inspectorReturnFocus.current = document.activeElement;
    setInspector({ scope, sessionId: selectedId, open: true, view: 'subagent', workerId: worker.id });
    setMobileList(false);
  };
  useEffect(() => { if (toolsOpen && !inspectorWide) inspectorClose.current?.focus({ preventScroll: true }); }, [toolsOpen, inspectorWide]);
  const choose = (id: string) => { setChosen(id); setMobileList(false); setInspector(undefined); setJumpSession(undefined); };
  const nativeControls = selected && <div className="observe-native-tools">
    {selected.observation?.sourceId === 'codex' && <>
      <details className="observed-codex-entry"><summary>{t.observedCodexPrompt.settings}</summary><ObservedCodexQueueControls key={selected.id} t={t} agents={agents} session={selected} settingsOnly /></details>
      <details className="observed-codex-entry"><summary>{t.observedCodexPermission.title}</summary><ObservedCodexPermissionControls key={selected.id} t={t} agents={agents} session={selected} /></details>
      <details className="observed-codex-entry"><summary>{t.observedCodex.title}</summary><ObservedCodexControls key={selected.id} t={t} agents={agents} session={selected} showQuestions={!(inputContext?.view.entries[selected.id]?.phase === 'ready' || inputContext?.view.entries[selected.id]?.phase === 'private' || inputContext?.view.entries[selected.id]?.requests.some(request => request.origin === 'codex-native'))} /></details>
    </>}
    {selected.observation?.sourceId === 'antigravity' && <>
      <ObservedAntigravityRecovery t={t.observedAntigravity} agents={agents} session={selected} disabled={busy} onChanged={() => { void controlModel?.refresh(); }} />
    </>}
    {selected.observation?.sourceId === 'hermes' && <ObservedHermesControls key={selected.id} t={t} agents={agents} session={selected} settingsOnly={controlHub} />}
    {!controlHub && <ObservedReplyControls key={selected.id} t={t} agents={agents} session={selected} />}
  </div>;
  const sessionFacts = selected && <div className="observe-session-facts"><h3>{t.observer.sessionDetails}</h3><dl>
            <div><dt>{t.observer.harness}</dt><dd>{sourceLabel(observation?.sourceId || '')}</dd></div>
            <div><dt>{t.observer.workspace}</dt><dd>{project?.workspaceName || t.observer.unlinkedWorkspace}</dd></div>
            <div><dt>{t.observer.folder}</dt><dd>{project?.projectPath ? <code>{project.projectPath}</code> : t.observer.unknownProject}</dd></div>
            {selected.model && <div><dt>{t.observer.model}</dt><dd><code>{selected.model}</code></dd></div>}
            <div><dt>{t.observer.status}</dt><dd>{observation && t.observer[observation.status]}</dd></div>
            {observation?.lastCheckedAt && <div><dt>{t.observer.lastUpdated}</dt><dd><time dateTime={observation.lastCheckedAt}>{new Intl.DateTimeFormat(language, { timeStyle: 'medium' }).format(new Date(observation.lastCheckedAt))}</time></dd></div>}
          </dl></div>;
  const conversation = selected && <ConversationTabs key={teamKey} t={t} language={language} files={changedFiles}
    supervisorReveal={reveal?.key === teamKey ? reveal.count : 0}
    supervisor={conversationSource && teamWorkspaceId && supervisor && <SupervisorThread key={teamKey}
      t={t} agents={agents} workspaceId={teamWorkspaceId} conversation={conversationSource}
      refreshKey={teamRefresh} teamRevision={teamRevision} onInspect={openTeam} />}
    wrapContent={children => <MessageFileProvider t={t} agents={agents} workspaces={state.workspaces} workspaceId={selected.workspaceId} projectPath={observation?.projectPath}>{children}</MessageFileProvider>}>
      {transcript.length ? <TranscriptView t={t} items={transcript} language={language} onDecide={async () => false} approvalsEnabled={false} previewAttachment={previewAttachment} onOpenWorker={openWorker} selectedWorkerId={childVisible ? selectedWorker.id : undefined} />
        : eventError ? null : content?.session ? <LibraryTranscript t={t} messages={content.session.messages} latest />
          : content?.error ? <p className="form-error" role="alert">{content.error}</p> : <p className="muted observe-loading" role="status">{t.common.loading}</p>}
  </ConversationTabs>;
  return <div className="page observe-page">
    <header className="observe-page-header">
      <div className="observe-page-heading"><h1>{t.observer.title}</h1><span className="badge">{sessions.length}</span></div>
      <div className="observe-navigation-bar">
        <div className="observe-tabs" role="tablist" aria-label={t.observer.sections.label}>
          {OBSERVE_SECTIONS.map(item => <button key={item} type="button" role="tab" id={`${tabsId}-${item}-tab`} aria-controls={`${tabsId}-${item}-panel`} aria-selected={section === item} tabIndex={section === item ? 0 : -1} onClick={() => setSection(item)} onKeyDown={event => moveTab(event, item)}>{t.observer.sections[item]}</button>)}
        </div>
        {section === 'sessions' && <button type="button" className="button small observe-mobile-list-toggle" aria-label={t.observer.browseSessions} title={t.observer.browseSessions} aria-expanded={mobileList} aria-controls={`${tabsId}-session-list`} onClick={() => setMobileList(!mobileList)}><Icon name="panel" /><span className="observe-toolbar-label">{t.observer.browseSessions}</span></button>}
      </div>
      <div className="observe-page-actions">
        {agents.observeTeam && <button type="button" className="button small observe-discovery-toggle" aria-label={t.observeTeam.title} title={t.observeTeam.title} aria-expanded={teamActive} onClick={openTeam}><Icon name="users" /><span className="observe-toolbar-label">{t.observeTeam.title}</span></button>}
        <button type="button" className="button small primary observe-discovery-toggle" aria-label={discoveryOpen ? t.observer.closeDiscovery : t.observer.add} title={discoveryOpen ? t.observer.closeDiscovery : t.observer.add} aria-expanded={discoveryOpen} aria-controls={`${tabsId}-discovery`} onClick={() => { setDiscoveryOpen(!discoveryOpen); setSection('sessions'); }}><Icon name="plus" /><span className="observe-toolbar-label">{discoveryOpen ? t.observer.closeDiscovery : t.observer.add}</span></button>
        {onOpenAgentSettings && <button type="button" className="icon-button small" aria-label={t.pageRoles.manageAgentApps} title={t.pageRoles.manageAgentApps} onClick={onOpenAgentSettings}><Icon name="settings" /></button>}
        {onOpenImport && <button type="button" className="icon-button small" aria-label={t.pageRoles.openImport} title={t.pageRoles.openImport} onClick={onOpenImport}><Icon name="files" /></button>}
      </div>
    </header>
    {discoveryOpen && <section className="observe-discovery" id={`${tabsId}-discovery`} aria-labelledby={`${tabsId}-discovery-title`}>
      <div className="section-head"><h2 id={`${tabsId}-discovery-title`}>{t.observer.discoveryTitle}</h2></div>
      <p className="muted small">{t.observer.addHint}</p>
      <AddObservedSessions t={t} language={language} agents={agents} onWatched={(next, selectedId) => { onState(next); if (selectedId) choose(selectedId); setDiscoveryOpen(false); setSection('sessions'); }} />
    </section>}
    {error && <p role="alert" className="form-error">{error}</p>}

    <div className="observe-panel" role="tabpanel" id={`${tabsId}-sessions-panel`} aria-labelledby={`${tabsId}-sessions-tab`} hidden={section !== 'sessions'} tabIndex={0}>
      <div className={`observe-workspace${toolsOpen ? ' tools-open' : ''}${mobileList ? ' list-open' : ''}`}>
        <aside className="observe-session-nav" id={`${tabsId}-session-list`} aria-label={t.observer.browseSessions}>
          <div className="observe-session-search"><label className="observe-search-field"><Icon name="search" /><input type="search" value={query} aria-label={t.observer.searchSessions} placeholder={t.observer.searchSessions} onChange={event => setQuery(event.target.value)} /></label>
            <select value={filter} aria-label={t.observer.filterSessions} onChange={event => setFilter(event.target.value as ObserveSessionFilter)}>{(['all', 'running', 'attention', 'paused'] as const).map(value => <option key={value} value={value}>{t.observer.filters[value]}</option>)}</select>
          </div>
          <div className="observe-session-groups">
            <SessionBrowser t={t} agents={agents} state={state} collection="observed" query={query} status={filter} attentionIds={browserAttentionIds} refreshKey={browserRefresh} emptyLabel={sessions.length ? t.observer.noMatches : t.observer.empty}
              renderRows={rows => rows.length ? <SessionList t={t} sessions={rows.filter((row): row is SessionSummary => 'lastActiveAt' in row)} activeId={selectedId} compactIndicators language={language} onSelect={choose} onRename={async (id, title) => { await run(() => agents.renameSession(id, title)); }} onDelete={async id => { await run(() => agents.deleteSession(id)); }} /> : null} />
          </div>
        </aside>
        <section className="observe-conversation" aria-label={t.characterConsole.messages}>
          {!selected ? <div className="observe-empty"><Icon name="chat" /><h2>{t.observer.select}</h2><p className="muted">{t.observer.lead}</p></div> : <>
            <header className="observe-session-header">
              <div className="observe-session-heading"><h2 title={selected.title}>{selected.title || t.chat.untitled}</h2>
                <div className="observe-session-meta"><span className="observe-harness-label"><OriginMark mark={observedSource(observation?.sourceId).mark} />{sourceLabel(observation?.sourceId || '')}</span><span className={`observe-session-status${selected.pendingApprovalId || attentionIds.has(selected.id) ? ' attention' : selected.running ? ' running' : ''}`} role="status">{selected.pendingApprovalId || attentionIds.has(selected.id) ? t.chat.waiting : selected.running ? t.chat.running : observation && t.observer[observation.status]}</span>
                  <div className="observe-session-location"><Icon name="folder" /><span title={project?.projectPath}>{project?.folderName || project?.workspaceName || t.observer.unknownProject}</span>{!project?.workspaceId && project?.projectPath && <span className="badge">{t.observer.folderOnly}</span>}<ObservedWorkspaceLinkButton t={t} agents={agents} state={state} session={selected} onState={onState} /></div>
                </div>
              </div>
              <div className="observe-session-actions">
                <button type="button" className="icon-button small" disabled={busy} aria-label={observation?.watching ? t.observer.pause : t.observer.resume} title={observation?.watching ? t.observer.pause : t.observer.resume} onClick={() => { void run(() => agents.setObservation(selected.id, !observation?.watching)).catch(() => undefined); }}><Icon name={observation?.watching ? 'stop' : 'refresh'} /></button>
                {agents.previewHandover || content?.session?.messages.length ? <ContinueInExtalia compact t={t} agents={agents} state={state} source={{ kind: 'observed', id: selected.id }} {...(observation?.projectPath ? { projectPath: observation.projectPath } : {})} onContinued={onContinued} onOpenSettings={onOpenSettings} onState={onState} /> : null}
                <button type="button" className="icon-button small observe-tools-toggle" aria-label={t.characterConsole.tools} title={t.characterConsole.tools} aria-expanded={inspectorWide || toolsOpen} aria-controls={`${tabsId}-tools`} onClick={openTools}><Icon name="settings" /></button>
              </div>
            </header>
            <div className="observe-transcript-region" ref={transcriptRegion}>{eventError && <p className="observe-activity-error note small" role="alert">{t.observer.activityUnavailable}</p>}{conversation}{jumpSession === selected.id && <button type="button" className="button small observe-jump-latest" onClick={() => { viewport.jumpToLatest(); followScroll.current.pinned = true; setJumpSession(undefined); }}>{t.observer.latestMessages}<Icon name="chevron" /></button>}</div>
            <footer className="observe-composer-region">
              {observation?.error && <p role="alert" className="form-error">{observation.error}</p>}
              {supervisor && <button type="button" className="observe-supervisor-shortcut" onClick={openTeam}>
                <Icon name="users" /><span>{t.observedCodexNativeQueue.supervisor} · {supervisor.model}</span>
                <small title={[teamProject?.name, supervisorStatus].filter(Boolean).join(' · ')}>
                  {supervisorStatus || teamProject?.name}
                </small><Icon name="chevron" />
              </button>}
              <ObservedCodexNativeQueue key={teamKey} refreshKey={sourceRefresh} t={t} agents={agents} session={selected}
                onNativeTarget={onNativeTarget} onGoalAccess={onGoalAccess}
                onDismissGoal={() => setGoalTransfer(undefined)}
                onClearClaudeGoal={claudeTransfer ? text => setGoalTransfer({ scope: teamKey, to: 'source', key: crypto.randomUUID(), text, clear: true }) : undefined}
                incomingGoal={canTransfer && transfer?.to === 'source' ? transfer : undefined}
                onSourceSnapshot={linked ? onSourceSnapshot : undefined}
                onFollowSource={linked && sourceLinks && !selected.pendingApprovalId ? (text, source) => {
                  setGoalTransfer({ scope: teamKey, to: 'team', key: crypto.randomUUID(), text, source });
                  openTeam();
                } : undefined}
                onTeamGoal={linked ? text => {
                  setGoalTransfer({ scope: teamKey, to: 'team', key: crypto.randomUUID(), text });
                  openTeam();
                } : undefined} />
              {antigravityTransfer && transfer?.to === 'source' && <AntigravityGoalReview key={transfer.key} t={t} text={transfer.text}
                sessionId={selected.id} threadId={selected.observation?.nativeSessionId}
                snapshot={selected.pendingApprovalId ? undefined : sourceSnapshot}
                onFollow={sourceLinks && !selected.pendingApprovalId && !busy ? source => {
                  setGoalTransfer({ scope: teamKey, to: 'team', key: crypto.randomUUID(), text: transfer.text, source, attachMatchingDraft: true });
                  openTeam();
                } : undefined}
                target={transfer.cascade} current={busy ? undefined : cascade} close={() => setGoalTransfer(undefined)} />}
              <ObservedPromptDestination
                destinations={{
                  scope: teamKey,
                  native: nativeTarget?.key === teamKey ? nativeTarget.target : undefined,
                  team: linked && teamWorkspaceId && policy?.supervisor ? {
                    ...(conversationSource && { conversation: conversationSource, onThread: () => {
                      setTeamRefresh(value => value + 1);
                      setReveal(previous => ({ key: teamKey, count: (previous?.count ?? 0) + 1 }));
                    } }),
                    policy, routeKey, workspaceId: teamWorkspaceId, onInspect: () => { setTeamRefresh(value => value + 1); openTeam(); },
                  } : undefined,
                }}
                t={t}
                agents={agents}
                state={state}
                session={selected}
                disabled={busy}
                allowPin
                onJump={choose}
                showCopySuggestions
                renderFreeFallback={() => controlHub
                  ? <ObservedSessionControl key={`control:${selected.id}`} t={t} agents={agents} session={selected} disabled={busy} compact onOpenTools={openTools} />
                  : <p className="muted small">{t.observer.readOnly}</p>}
              />
            </footer>
          </>}
        </section>
        {(selected || teamVisible) && (
          <aside className="observe-tools-panel observe-inspector" id={`${tabsId}-tools`} aria-label={t.observer.inspector} onKeyDown={event => { if (event.key === 'Escape' && toolsOpen) { closeInspector(); } }}>
            <header className="observe-tools-heading"><h2>{t.observer.inspector}</h2><button ref={inspectorClose} type="button" className="icon-button small observe-inspector-close" aria-label={t.observer.closeInspector} onClick={closeInspector}><Icon name="close" /></button></header>
            <div className="observe-inspector-tabs" role="group" aria-label={t.observer.inspector}>
              {agents.observeTeam && <button type="button" aria-pressed={teamVisible} onClick={openTeam}><Icon name="users" />{t.observeTeam.title}</button>}
              {selected && <button type="button" aria-pressed={!teamVisible && !childVisible} onClick={openTools}><Icon name="settings" />{agents.observeTeam ? t.observeTeam.detail : t.characterConsole.tools}</button>}
              {!!subagents.length && <button type="button" aria-pressed={childVisible} onClick={() => { const worker = selectedWorker ?? subagents.find(({ worker }) => worker.status === 'running')?.worker ?? subagents[0]?.worker; if (worker) openWorker(worker); }}><Icon name="users" />{t.observer.subagents}<span className="badge">{subagents.length}</span></button>}
            </div>
            <div className="observe-inspector-body">
            {currentTeam && <div className="observe-inspector-team" hidden={!teamVisible}>
              {teamProjects.length > 0 && <Select className="observe-team-project" label={t.observeTeam.workspace}
                value={teamProject?.id ?? ''} placeholder="—" options={teamProjects.map(item => ({ value: item.id, label: item.name }))}
                onChange={workspaceId => setOpenedTeam({ ...currentTeam, workspaceId })} />}
              {!teamProjects.length && onOpenWorkspaces && <button type="button" className="button small" onClick={onOpenWorkspaces}>{t.diagnostics.manageWorkspaces}</button>}
              {teamProject ? <ObserveTeam key={JSON.stringify([teamProject.id, teamProject.projectLocation, teamProject.additionalProjectLocations])}
                agents={agents} t={t} workspaceId={teamProject.id} active={teamActive} refreshKey={teamRefresh} teamRevision={teamRevision} onPolicyReady={policyReady}
                onSourceEdit={() => setSourceRefresh(value => value + 1)}
                inboxSourceId={inboxSourceId}
                feedTitle={source => sessions.find(row => row.id === source.sessionId && row.workspaceId === teamProject.id
                  && row.observation?.sourceId === source.sourceId && row.observation.nativeSessionId === source.threadId
                  && row.observation.watching && row.observation.status === 'watching' && !row.pendingApprovalId)?.title}
                sourceSnapshot={linked && !selected.pendingApprovalId ? sourceSnapshot : undefined}
                openSource={source => {
                  if (busy || source.sessionId === selectedId) return;
                  const original = queuedSourceSession(sessions, teamProject.id, source);
                  if (!original) return;
                  // Keep the workspace's Team editor mounted while the native reader changes session.
                  return () => {
                    setChosen(original.id);
                    setMobileList(false);
                    setJumpSession(undefined);
                    setOpenedTeam({ scope, context: contextFor(original), workspaceId: teamProject.id });
                    setInspector({ scope, sessionId: original.id, open: true, view: 'team' });
                  };
                }}
                goalDraft={linked && transfer?.to === 'team' ? transfer : undefined}
                copySourceGoal={antigravityTransfer ? !cascade && 'text'
                  : linked && !claudeTransfer && sourceAccess !== teamKey && ['codex', 'claude-code'].includes(selected.observation?.sourceId ?? '')}
                onSendGoalToSource={antigravityTransfer || canTransfer && (claudeTransfer || sourceAccess === teamKey) ? text => {
                  setGoalTransfer({ scope: teamKey, to: 'source', key: crypto.randomUUID(), text, cascade });
                  if (!inspectorWide) closeInspector();
                } : undefined} /> : <p className="muted small">{t.observeTeam.noWorkspace}</p>}
            </div>}
            {/* File preview roots can change independently of the Team workspace. */}
            {!teamVisible && selected && <MessageFileProvider key={`inspector:${selected.id}`} t={t} agents={agents} workspaces={state.workspaces} workspaceId={selected.workspaceId} projectPath={observation?.projectPath}>
            <DelegationViews items={transcript} key={selected.id} t={t} rows={subagents} events={events} sessionId={selected.id}
              primaryName={observation?.sourceId ? sourceLabel(observation.sourceId) : selected.agentName || t.resourceUsage.mainAgent}
              selectedWorkerId={childVisible ? selectedWorker.id : undefined} onOpenWorker={openWorker}>
              <ObservedSubagentList t={t} rows={subagents} selectedWorkerId={childVisible ? selectedWorker.id : undefined} onOpenWorker={openWorker} />
            </DelegationViews>
            <ResourceUsagePanel key={`usage:${selected.id}`} primaryName={selected.agentName || (observation?.sourceId ? sourceLabel(observation.sourceId) : undefined)} live={Boolean(observation?.watching && observation.status === 'watching' && !eventsLoading && !eventError)} events={events} sessionId={selected.id} scopeKey={JSON.stringify([state.profile?.id, state.dataDirectory, selected.workspaceId])} t={t} language={language} />
            {childVisible ? <ObservedSubagentPreview t={t} language={language} worker={selectedWorker} onOpenWorker={openWorker} previewAttachment={previewAttachment} /> : <div className="observe-inspector-tools">
              {sessionFacts}
              {memoryWorkspace && !memoryWorkspace.providerProfileId && <p className="muted small">{t.observer.captureOnly}</p>}
              {toolsSeen.has(selected.id) && <ObservedMemoryPanel agents={agents} session={selected} scopeKey={memoryScopeKey} t={t.observedMemory} disabled={busy} />}
              {toolsSeen.has(selected.id) && (controlHub ? <ObservedSessionTools key={`tools:${selected.id}`} t={t} agents={agents} session={selected} disabled={busy} nativeControls={nativeControls} /> : nativeControls)}
              <p className="muted small observe-tools-note"><Icon name="shield" />{t.observer.note}</p>
            </div>}
            </MessageFileProvider>}
            </div>
          </aside>
        )}
      </div>
    </div>
    <div className="observe-panel observe-pairing-panel" role="tabpanel" id={`${tabsId}-pairing-panel`} aria-labelledby={`${tabsId}-pairing-tab`} hidden={section !== 'pairing'} tabIndex={0}>
      {controlHub && <ManualObservedInboxControls t={t} agents={agents} />}
      <ManualReplyControls t={t} agents={agents} />
    </div>
  </div>;
}
