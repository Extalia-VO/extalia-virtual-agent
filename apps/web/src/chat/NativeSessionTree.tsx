import type { Workspace } from '@extalia/core';
import { sessionBrowserProject, type AgentHostApi, type HostState, type SessionSummary } from '@extalia/platform';
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { Messages } from '../i18n';
import { errorMessage } from '../host/remote';
import { Icon } from '../ui/Icon';
import { SessionBrowserIndicators } from '../sessions/SessionBrowser';
import { SessionBrowserExpansion, sessionBrowserNodeKey } from '../sessions/sessionBrowserState';
import { TREE_FOLDER_SELECTOR, TREE_ROW_SELECTOR, useTreeReorderMotion } from '../sessions/treeReorderMotion';
import { useStableRunningFirst } from '../sessions/useStableRunningFirst';
import { SessionList } from './SessionList';
import { NATIVE_SESSION_DRAG_TYPE, nativeSession, nativeSessionDrop, parseNativeSessionDrag, registeredSessionFolders, type NativeSessionDrag } from './nativeSessionTreeModel';
import type { ChatSelection } from './selection';
import './nativeSessionTree.css';

type Props = {
  t: Messages; language: string; agents: AgentHostApi; state: HostState; workspaceId: string | null; activeId?: string; locked?: boolean;
  onSelect: (selection: ChatSelection) => void; onState: (state: HostState) => void;
  onSettings: (session: SessionSummary) => void; onRename: (id: string, title: string) => Promise<void>; onDelete: (id: string) => Promise<void>;
};

/** Native folders are registered workspace metadata, never inferred grants. */
export function NativeSessionTree(props: Props) {
  const source = JSON.stringify([props.state.profile?.id, props.state.dataDirectory, props.state.storage?.dataDirectory]);
  const [scope, setScope] = useState(() => ({ agents: props.agents, source, revision: 0, memory: new SessionBrowserExpansion() }));
  if (scope.agents !== props.agents || scope.source !== source) setScope({ agents: props.agents, source, revision: scope.revision + 1, memory: new SessionBrowserExpansion() });
  return <NativeTreeContents key={scope.revision} {...props} memory={scope.memory} />;
}

function useExpanded(memory: SessionBrowserExpansion, key: string, initial: boolean, slot?: string) {
  const [open, update] = useState(() => memory.read(key, initial, slot));
  return [open, (value: boolean) => { memory.set(key, value); update(value); }] as const;
}

const sessionId = (session: SessionSummary) => session.id;
const sessionRunning = (session: SessionSummary) => session.running;
const newestSessionFirst = (a: SessionSummary, b: SessionSummary) => b.lastActiveAt.localeCompare(a.lastActiveAt) || a.id.localeCompare(b.id);

function NativeTreeContents({ memory, ...props }: Props & { memory: SessionBrowserExpansion }) {
  const { t, state, agents, locked, onState } = props;
  const drag = useRef<NativeSessionDrag | undefined>(undefined);
  const admitting = useRef(false), alive = useRef(true);
  const tree = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState(false), [error, setError] = useState<string>();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const clearDrag = () => {
    drag.current = undefined;
    tree.current?.querySelectorAll<HTMLElement>('[data-drop-target]').forEach(node => { delete node.dataset.dropTarget; });
  };
  const candidate = (workspaceId: string, path: string) => !locked && !admitting.current && agents.setSessionProjectRoot
    ? nativeSessionDrop(state.sessions, state.workspaces, drag.current, workspaceId, path) : undefined;
  const rowDrag = (session: SessionSummary) => nativeSession(session) && !session.transient && agents.setSessionProjectRoot ? {
    draggable: !locked && !pending && !session.running && !session.pendingApprovalId,
    onDragStart: (event: DragEvent<HTMLLIElement>) => {
      const current = state.sessions.find(row => row.id === session.id);
      if (!current || !current.workspaceId || locked || admitting.current || current.running || current.pendingApprovalId || !nativeSession(current) || current.transient) { event.preventDefault(); return; }
      drag.current = { sessionId: current.id, workspaceId: current.workspaceId };
      event.dataTransfer.setData(NATIVE_SESSION_DRAG_TYPE, JSON.stringify(drag.current));
      event.dataTransfer.effectAllowed = 'move';
      setError(undefined);
    },
    onDragEnd: clearDrag,
  } : undefined;
  const dropProps = (workspaceId: string, path: string) => ({
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes(NATIVE_SESSION_DRAG_TYPE) || !candidate(workspaceId, path)) return;
      event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move';
      event.currentTarget.dataset.dropTarget = 'true';
    },
    onDragLeave: (event: DragEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) delete event.currentTarget.dataset.dropTarget;
    },
    onDrop: async (event: DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes(NATIVE_SESSION_DRAG_TYPE)) return;
      event.preventDefault(); event.stopPropagation();
      const payload = parseNativeSessionDrag(event.dataTransfer.getData(NATIVE_SESSION_DRAG_TYPE));
      const source = candidate(workspaceId, path);
      const ours = payload && payload.sessionId === drag.current?.sessionId && payload.workspaceId === drag.current?.workspaceId;
      clearDrag();
      if (!ours || !source || !agents.setSessionProjectRoot) return;
      admitting.current = true; setPending(true); setError(undefined);
      try {
        const next = await agents.setSessionProjectRoot(source.id, { workspaceId, projectLocation: path });
        if (alive.current) onState(next);
      } catch (failure) { if (alive.current) setError(errorMessage(failure)); }
      finally { admitting.current = false; if (alive.current) setPending(false); }
    },
  });
  const unassignedRows = useMemo(() => state.sessions.filter(session => session.workspaceId === null)
    .sort(newestSessionFirst), [state.sessions]);
  const managedWorkspaces = state.workspaces.filter(workspace => workspace.mode !== 'observe');
  return <div ref={tree} className="session-browser native-session-tree" aria-busy={pending || undefined}>
    <p className="muted small native-tree-hint">{managedWorkspaces.length ? (agents.setSessionProjectRoot ? t.chat.sessionSettings.dragHint : t.chat.sessionSettings.unavailable) : t.chat.unassigned.treeHint}</p>
    {pending && <p className="small" role="status"><span className="session-browser-spinner spin" /> {t.chat.sessionSettings.moving}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="session-browser-harness-list">
      {unassignedRows.length > 0 && <NativeUnassignedGroup {...props} rows={unassignedRows} memory={memory} pending={pending} />}
      {managedWorkspaces.map(workspace =>
        <NativeWorkspace key={workspace.id} {...props} workspace={workspace} memory={memory} pending={pending} rowDrag={rowDrag} dropProps={dropProps} />)}
    </div>
  </div>;
}

function NativeUnassignedGroup({ rows: newestRows, memory, ...props }: Props & { rows: SessionSummary[]; memory: SessionBrowserExpansion; pending: boolean }) {
  const { t, language, agents, activeId, workspaceId, onSelect, onSettings, onRename, onDelete, pending, locked } = props;
  const [open, setOpen] = useExpanded(memory, sessionBrowserNodeKey('native-unassigned'), workspaceId === null || newestRows.some(row => row.id === activeId));
  const [limit, setLimit] = useState(12);
  const list = useRef<HTMLDivElement>(null);
  useTreeReorderMotion(list, TREE_ROW_SELECTOR);
  const rows = useStableRunningFirst(newestRows, sessionId, sessionRunning);
  const hiddenRunning = rows.some((row, index) => row.running && (!open || index >= limit));
  return <article className={`session-browser-harness native-workspace native-unassigned${workspaceId === null ? ' is-selected' : ''}`}>
    <div className="native-workspace-heading">
      <button type="button" className="session-browser-harness-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" /><Icon name="chat" /><span>{t.chat.unassigned.group}</span><SessionBrowserIndicators t={t} running={hiddenRunning} /><span className="badge">{rows.length}</span>
      </button>
      <button type="button" className="icon-button small" aria-label={`${t.chat.newSession}: ${t.chat.unassigned.group}`} title={t.chat.newSession} disabled={pending || locked} onClick={() => onSelect({ workspaceId: null, sessionId: null })}><Icon name="plus" /></button>
    </div>
    {open && <div className="session-browser-harness-children"><div ref={list} className="session-browser-rows">
      <SessionList t={t} language={language} sessions={rows.slice(0, limit)} activeId={activeId} compactIndicators showSource
        onSelect={id => onSelect({ workspaceId: null, sessionId: id })} onRename={onRename} onDelete={onDelete} actionsDisabled={pending || locked}
        onSettings={agents.previewSessionMove && agents.moveSession ? onSettings : undefined} />
      {rows.length > limit && <button type="button" className="session-browser-more" onClick={() => setLimit(value => value + 12)}>{t.sessionBrowser.older}</button>}
    </div></div>}
  </article>;
}

type TreeHandlers = {
  memory: SessionBrowserExpansion; pending: boolean;
  rowDrag: (session: SessionSummary) => { draggable: boolean; onDragStart: (event: DragEvent<HTMLLIElement>) => void; onDragEnd: () => void } | undefined;
  dropProps: (workspaceId: string, path: string) => { onDragOver: (event: DragEvent<HTMLDivElement>) => void; onDragLeave: (event: DragEvent<HTMLDivElement>) => void; onDrop: (event: DragEvent<HTMLDivElement>) => Promise<void> };
};
function NativeWorkspace({ workspace, memory, ...props }: Props & TreeHandlers & { workspace: Workspace }) {
  const { t, state, activeId, workspaceId, onSelect } = props;
  const [open, setOpen] = useExpanded(memory, sessionBrowserNodeKey('native-workspace', workspace.id), workspace.id === workspaceId);
  const folders = useRef<HTMLDivElement>(null);
  useTreeReorderMotion(folders, TREE_FOLDER_SELECTOR);
  const newestRows = useMemo(() => state.sessions.filter(session => session.workspaceId === workspace.id).sort(newestSessionFirst), [state.sessions, workspace.id]);
  const rows = useStableRunningFirst(newestRows, sessionId, sessionRunning);
  const newestGroups = useMemo(() => {
    const registered = new Map(registeredSessionFolders(workspace).map(path => [path, { path, lastActiveAt: '', rows: [] as SessionSummary[] }]));
    const other = { path: undefined, lastActiveAt: '', rows: [] as SessionSummary[] };
    const groupFor = (row: SessionSummary) => {
      const path = row.projectLocation ?? workspace.projectLocation;
      return path && nativeSession(row) ? registered.get(path) ?? other : other;
    };
    for (const row of newestRows) groupFor(row).lastActiveAt ||= row.lastActiveAt;
    for (const row of rows) groupFor(row).rows.push(row);
    const groups = [...registered.values(), ...(other.rows.length ? [other] : [])];
    return groups.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }, [workspace, newestRows, rows]);
  const groups = useStableRunningFirst(newestGroups, group => group.path ?? '', group => group.rows.some(sessionRunning));
  const chosen = newestRows.find(row => row.id === activeId);
  const firstOpen = chosen && nativeSession(chosen) ? chosen.projectLocation ?? workspace.projectLocation : workspace.projectLocation;
  return <article className={`session-browser-harness native-workspace${workspace.id === workspaceId ? ' is-selected' : ''}`}>
    <div className="native-workspace-heading">
      <button type="button" className="session-browser-harness-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" /><Icon name="folder" /><span>{workspace.name}</span><SessionBrowserIndicators t={t} running={!open && rows.some(sessionRunning)} /><span className="badge">{rows.length}</span>
      </button>
      <button type="button" className="icon-button small" aria-label={`${t.chat.newSession}: ${workspace.name}`} title={t.chat.newSession} disabled={props.pending || props.locked} onClick={() => onSelect({ workspaceId: workspace.id, sessionId: null })}><Icon name="plus" /></button>
    </div>
    {open && <div className="session-browser-harness-children"><div ref={folders} className="session-browser-section-body">
      {groups.map(group => <NativeFolder key={group.path ?? ''} {...props} workspace={workspace} memory={memory} path={group.path} rows={group.rows} initiallyOpen={!group.path || group.path === firstOpen} duplicateName={Boolean(group.path) && groups.some(other => other.path && other.path !== group.path && sessionBrowserProject(other.path)?.name === sessionBrowserProject(group.path)?.name)} />)}
    </div></div>}
  </article>;
}

function NativeFolder({ workspace, memory, path, rows, initiallyOpen, duplicateName, ...props }: Props & TreeHandlers & { workspace: Workspace; path?: string; rows: SessionSummary[]; initiallyOpen: boolean; duplicateName?: boolean }) {
  const { t, language, agents, onSettings, onRename, onDelete, onSelect, activeId, pending, locked, rowDrag, dropProps } = props;
  const [open, setOpen] = useExpanded(memory, sessionBrowserNodeKey('native-folder', workspace.id, path ?? 'other'), initiallyOpen, path ? sessionBrowserNodeKey('initial-native-folder', workspace.id) : undefined);
  const [limit, setLimit] = useState(12);
  const list = useRef<HTMLDivElement>(null);
  useTreeReorderMotion(list, TREE_ROW_SELECTOR);
  const label = path ? sessionBrowserProject(path)?.name ?? path : t.chat.sessionSettings.other;
  const hiddenRunning = rows.some((row, index) => row.running && (!open || index >= limit));
  return <div className="session-browser-folder native-session-folder" {...(path ? dropProps(workspace.id, path) : {})}>
    <button type="button" className="session-browser-folder-toggle" aria-expanded={open} title={path} onClick={() => setOpen(!open)}>
      <Icon name="chevron" /><Icon name={path ? 'folder' : 'chat'} /><span>{label}{duplicateName && <small className="session-browser-folder-path">{path}</small>}</span><SessionBrowserIndicators t={t} running={hiddenRunning} /><small>{rows.length}</small>
    </button>
    {open && <div ref={list} className="session-browser-rows"><SessionList t={t} language={language} sessions={rows.slice(0, limit)} activeId={activeId} compactIndicators showSource
      onSelect={id => onSelect({ workspaceId: workspace.id, sessionId: id })} onRename={onRename} onDelete={onDelete} actionsDisabled={pending || locked}
      onSettings={agents.setSessionProjectRoot || (agents.previewSessionMove && agents.moveSession) ? onSettings : undefined} rowDrag={rowDrag} />
      {rows.length > limit && <button type="button" className="session-browser-more" onClick={() => setLimit(value => value + 12)}>{t.sessionBrowser.older}</button>}
    </div>}
  </div>;
}
