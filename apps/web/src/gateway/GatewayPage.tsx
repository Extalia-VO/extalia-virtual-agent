import {
  GATEWAY_UNASSIGNED_WORKSPACE_ID,
  type AgentHostApi,
  type GatewayAudience,
  type GatewayConnectorState,
  type GatewayConnectorTestResult,
  type GatewayConnectorView,
  type GatewayDiagnosticsView,
  type GatewayOverview,
  type GatewayPermissionBand,
  type GatewayRouteMode,
  type GatewayServiceActionPreview,
  type GatewayServiceMode,
  type GatewayServiceRuntimeView,
  type HostState,
  type WorkspaceReportsInboxView,
} from '@extalia/platform';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChatSystemReportCard } from '../chat/ChatSystemReportCard';
import { errorMessage } from '../host/remote';
import type { Messages } from '../i18n';
import '../pages/settings/gatewaySettings.css';
import { Icon } from '../ui/Icon';
import { Select } from '../ui/Select';
import './gatewayPage.css';

export type KnownGatewayProvider = 'discord' | 'telegram' | 'whatsapp';
export type GatewayPageTab = KnownGatewayProvider | 'diagnostics';
export type PermissionPreset = 'operator' | 'admin' | 'readonly';

const TABS: readonly GatewayPageTab[] = ['discord', 'telegram', 'whatsapp', 'diagnostics'];
const ROUTE_MODES: readonly GatewayRouteMode[] = ['reuse-pinned', 'thread-new-session', 'explicit-only'];
const AUDIENCES: readonly GatewayAudience[] = ['private', 'team', 'public'];
const PERMISSION_BANDS: readonly GatewayPermissionBand[] = [
  'read_status',
  'view_reports',
  'submit_prompt',
  'manage_own_session',
  'manage_schedule',
  'manage_gateway_route',
  'approve_sensitive_action',
];

export const PRESET_BANDS: Record<PermissionPreset, readonly GatewayPermissionBand[]> = {
  operator: ['read_status', 'view_reports', 'submit_prompt', 'manage_own_session'],
  admin: [...PERMISSION_BANDS],
  readonly: ['read_status', 'view_reports'],
};

function connectorStatusTone(status: GatewayConnectorState): string {
  if (status === 'connected') return 'ok';
  if (status === 'degraded' || status === 'configuring') return 'warn';
  if (status === 'blocked' || status === 'revoked') return 'error';
  return 'subtle';
}

function liveStateTone(state?: string): string {
  if (state === 'connected') return 'ok';
  if (state === 'degraded' || state === 'connecting') return 'warn';
  if (state === 'error') return 'error';
  return 'subtle';
}

function defaultAccountPlaceholder(provider: KnownGatewayProvider, pg: Messages['gatewayPage']): string {
  return pg.guides[provider].connectorAccountPlaceholder;
}

function defaultTargetAccountId(connector?: GatewayConnectorView): string {
  if (!connector) return '';
  if (connector.provider === 'discord') {
    return connector.liveState?.guilds?.[0]?.id || connector.providerAccountId;
  }
  return connector.providerAccountId;
}

function GatewayAdvancedWrapper({
  collapsed,
  summary,
  children,
}: {
  collapsed: boolean;
  summary: string;
  children: ReactNode;
}) {
  if (!collapsed) return <>{children}</>;
  return (
    <details className="gateway-advanced-details">
      <summary>{summary}</summary>
      <div className="gateway-advanced-body gateway-wizard-grid">
        {children}
      </div>
    </details>
  );
}

type Props = {
  t: Messages;
  agents: AgentHostApi;
  state: HostState;
  onOpenWorkspaces?: () => void;
  onOpenChat?: () => void;
  onOpenMissions?: () => void;
  initialTab?: GatewayPageTab;
  initialOverview?: GatewayOverview;
  initialInbox?: WorkspaceReportsInboxView;
  initialDiagnostics?: GatewayDiagnosticsView;
  initialServiceStatus?: GatewayServiceRuntimeView;
};

export function GatewayPage(props: Props) {
  const [scope, setScope] = useState({
    agents: props.agents,
    profile: props.state.profile.id,
    directory: props.state.dataDirectory,
    revision: 0,
  });
  const changed =
    scope.agents !== props.agents
    || scope.profile !== props.state.profile.id
    || scope.directory !== props.state.dataDirectory;
  const revision = scope.revision + (changed ? 1 : 0);
  if (changed) {
    setScope({
      agents: props.agents,
      profile: props.state.profile.id,
      directory: props.state.dataDirectory,
      revision,
    });
  }
  return <GatewayPageContent key={revision} {...props} />;
}

function GatewayPageContent({
  t,
  agents,
  state,
  onOpenWorkspaces,
  onOpenChat,
  onOpenMissions,
  initialTab = 'discord',
  initialOverview,
  initialInbox,
  initialDiagnostics,
  initialServiceStatus,
}: Props) {
  const g = t.gatewaySettings;
  const pg = t.gatewayPage;
  const headingId = useId();
  const owner = useRef({ active: true, busy: false, diagnosticsBusy: false });
  useEffect(() => {
    const current = owner.current;
    current.active = true;
    return () => { current.active = false; };
  }, []);

  const supported =
    typeof agents.gatewayOverview === 'function'
    && typeof agents.saveGatewayConnector === 'function'
    && typeof agents.setGatewayConnectorStatus === 'function'
    && typeof agents.issueGatewayLinkChallenge === 'function'
    && typeof agents.confirmGatewayPrincipalLink === 'function'
    && typeof agents.revokeGatewayPrincipalLink === 'function'
    && typeof agents.saveGatewayRoute === 'function'
    && typeof agents.deleteGatewayRoute === 'function'
    && typeof agents.listWorkspaceReports === 'function';
  const diagnosticsSupported = typeof agents.gatewayDiagnostics === 'function';

  const managedWorkspaces = state.workspaces.filter(item => item.mode !== 'observe');
  const [tab, setTab] = useState<GatewayPageTab>(initialTab);
  const [refreshTick, setRefreshTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [runningDiagnostics, setRunningDiagnostics] = useState(false);

  const [overviewState, setOverviewState] = useState<{ tick: number; data: GatewayOverview | null; error: string | null }>({
    tick: initialOverview ? 0 : -1,
    data: initialOverview ?? null,
    error: null,
  });
  const [diagnosticsState, setDiagnosticsState] = useState<{ tick: number; data: GatewayDiagnosticsView | null; error: string | null }>({
    tick: initialDiagnostics ? 0 : -1,
    data: initialDiagnostics ?? null,
    error: null,
  });
  const [serviceStatusState, setServiceStatusState] = useState<GatewayServiceRuntimeView | null>(initialServiceStatus ?? null);
  const [testingConnectorId, setTestingConnectorId] = useState<string | null>(null);
  const [testFeedback, setTestFeedback] = useState<Record<string, GatewayConnectorTestResult>>({});
  const [copiedCommandKey, setCopiedCommandKey] = useState<string | null>(null);
  const [servicePreview, setServicePreview] = useState<GatewayServiceActionPreview | null>(null);
  const [serviceSuccess, setServiceSuccess] = useState<string | null>(null);

  // Step 1 form state
  const activeProvider: KnownGatewayProvider = tab === 'diagnostics' ? 'discord' : tab;
  const [editingConnectorId, setEditingConnectorId] = useState<string | null>(null);
  const [connectorAccountId, setConnectorAccountId] = useState('');
  const [connectorSecretRef, setConnectorSecretRef] = useState(`keychain:extalia-gateway-${activeProvider}-1`);
  const [connectorSecret, setConnectorSecret] = useState('');
  const [connectorAutoConnect, setConnectorAutoConnect] = useState(activeProvider === 'discord');

  // Step 2 (1-click link) state
  const [linkConnectorId, setLinkConnectorId] = useState('');
  const [linkAccountId, setLinkAccountId] = useState('');
  const [externalActorId, setExternalActorId] = useState('');
  const [preset, setPreset] = useState<PermissionPreset>('operator');
  const [permissionBands, setPermissionBands] = useState<GatewayPermissionBand[]>([...PRESET_BANDS.operator]);

  // Step 3 (Route & Orchestration) state
  const [routeConnectorId, setRouteConnectorId] = useState('');
  const [routeAccountId, setRouteAccountId] = useState('');
  const [routeChannelId, setRouteChannelId] = useState('');
  const [routeThreadId, setRouteThreadId] = useState('');
  const [routeWorkspaceId, setRouteWorkspaceId] = useState(managedWorkspaces[0]?.id ?? '');
  const [routeMode, setRouteMode] = useState<GatewayRouteMode>('reuse-pinned');
  const [routeAudience, setRouteAudience] = useState<GatewayAudience>('private');
  const [routeInbound, setRouteInbound] = useState(true);
  const [routeOutbound, setRouteOutbound] = useState(true);

  // Diagnostics / Reports inbox state
  const [inboxWorkspaceId, setInboxWorkspaceId] = useState(initialInbox?.workspaceId ?? managedWorkspaces[0]?.id ?? '');

  const overview = overviewState.data;
  const diagnostics = diagnosticsState.data;
  const serviceStatus = serviceStatusState;
  const loadingOverview = supported && overviewState.tick !== refreshTick && !overviewState.error;
  const error = actionError ?? overviewState.error;

  const connectors = overview?.connectors ?? [];
  const routes = overview?.routes ?? [];
  const links = overview?.links ?? [];
  const recentAudit = overview?.recentAudit ?? [];

  const providerConnectors = connectors.filter(item => item.provider === activeProvider);
  const providerConnectorIds = new Set(providerConnectors.map(item => item.id));
  const providerLinks = links.filter(item => providerConnectorIds.has(item.connectorId));
  const providerRoutes = routes.filter(item => providerConnectorIds.has(item.connectorId));

  const effectiveLinkConnector =
    providerConnectors.find(item => item.id === linkConnectorId) ?? providerConnectors[0];
  const effectiveRouteConnector =
    providerConnectors.find(item => item.id === routeConnectorId) ?? providerConnectors[0];
  const effectiveRouteWorkspaceId = managedWorkspaces.some(item => item.id === routeWorkspaceId)
    ? routeWorkspaceId
    : managedWorkspaces[0]?.id ?? '';
  const effectiveInboxWorkspaceId = managedWorkspaces.some(item => item.id === inboxWorkspaceId)
    ? inboxWorkspaceId
    : managedWorkspaces[0]?.id ?? '';

  const effectiveLinkAccountId = linkAccountId || defaultTargetAccountId(effectiveLinkConnector);
  const effectiveRouteAccountId = routeAccountId || defaultTargetAccountId(effectiveRouteConnector);

  const selectedWorkspace = managedWorkspaces.find(item => item.id === effectiveRouteWorkspaceId);
  const workspaceConnection = selectedWorkspace?.providerProfileId
    ? state.connections.find(item => item.id === selectedWorkspace.providerProfileId)
    : undefined;
  const activeTeamMembers = selectedWorkspace?.team?.enabled ? selectedWorkspace.team.members : [];

  const inboxKey = effectiveInboxWorkspaceId ? `${effectiveInboxWorkspaceId}:${refreshTick}:${connectors.length}` : '';
  const [inboxState, setInboxState] = useState<{ key: string; workspaceId: string; data: WorkspaceReportsInboxView | null; error: string | null }>({
    key: initialInbox ? `${initialInbox.workspaceId}:0:${initialOverview?.connectors.length ?? 0}` : '',
    workspaceId: initialInbox?.workspaceId ?? '',
    data: initialInbox ?? null,
    error: null,
  });

  useEffect(() => {
    if (!supported || typeof agents.gatewayOverview !== 'function') return;
    let active = true;
    void agents.gatewayOverview().then(
      next => {
        if (!active) return;
        setOverviewState({ tick: refreshTick, data: next, error: null });
      },
      failure => {
        if (!active) return;
        setOverviewState(current => ({ tick: refreshTick, data: current.data, error: errorMessage(failure) }));
      },
    );
    return () => { active = false; };
  }, [agents, supported, refreshTick]);

  useEffect(() => {
    if (!supported || !diagnosticsSupported || typeof agents.gatewayDiagnostics !== 'function') return;
    let active = true;
    void agents.gatewayDiagnostics().then(
      next => {
        if (!active) return;
        setDiagnosticsState({ tick: refreshTick, data: next, error: null });
      },
      failure => {
        if (!active) return;
        setDiagnosticsState(current => ({
          tick: refreshTick,
          data: current.data,
          error: errorMessage(failure),
        }));
      },
    );
    return () => { active = false; };
  }, [agents, supported, diagnosticsSupported, refreshTick]);

  useEffect(() => {
    if (!supported || typeof agents.gatewayServiceStatus !== 'function') return;
    let active = true;
    void agents.gatewayServiceStatus().then(
      next => {
        if (!active) return;
        setServiceStatusState(next);
      },
      () => undefined,
    );
    return () => { active = false; };
  }, [agents, supported, refreshTick]);

  useEffect(() => {
    if (!supported || !effectiveInboxWorkspaceId || typeof agents.listWorkspaceReports !== 'function') return;
    let active = true;
    const targetWorkspaceId = effectiveInboxWorkspaceId;
    const targetKey = inboxKey;
    void agents.listWorkspaceReports(targetWorkspaceId).then(
      next => {
        if (!active) return;
        setInboxState({ key: targetKey, workspaceId: targetWorkspaceId, data: next, error: null });
      },
      failure => {
        if (!active) return;
        setInboxState(current => ({
          key: targetKey,
          workspaceId: targetWorkspaceId,
          data: current.workspaceId === targetWorkspaceId ? current.data : null,
          error: errorMessage(failure),
        }));
      },
    );
    return () => { active = false; };
  }, [agents, supported, effectiveInboxWorkspaceId, inboxKey]);

  const isConnectingLive = Boolean(connectors.some(item => item.liveState?.state === 'connecting'));
  useEffect(() => {
    if (!supported || !isConnectingLive) return;
    const timer = setTimeout(() => {
      setRefreshTick(value => value + 1);
    }, 2000);
    return () => clearTimeout(timer);
  }, [supported, isConnectingLive, refreshTick]);

  const switchTab = (nextTab: GatewayPageTab) => {
    setTab(nextTab);
    setActionError(null);
    if (nextTab !== 'diagnostics') {
      setEditingConnectorId(null);
      setConnectorAccountId('');
      setConnectorSecretRef(`keychain:extalia-gateway-${nextTab}-1`);
      setConnectorSecret('');
      setConnectorAutoConnect(nextTab === 'discord');
      setLinkConnectorId('');
      setLinkAccountId('');
      setRouteConnectorId('');
      setRouteAccountId('');
      setRouteChannelId('');
      setRouteThreadId('');
    }
  };

  async function runAction(action: (isActive: () => boolean) => Promise<void>) {
    const current = owner.current;
    if (!current.active || current.busy) return;
    current.busy = true;
    setBusy(true);
    setActionError(null);
    try {
      await action(() => current.active);
    } catch (failure) {
      if (current.active) setActionError(errorMessage(failure));
    } finally {
      current.busy = false;
      if (current.active) setBusy(false);
    }
  }

  const syncServiceCounts = (nextOverview: GatewayOverview) => {
    const enabledCount = nextOverview.connectors.filter(item => item.status === 'connected' || item.status === 'degraded').length;
    const connectedCount = nextOverview.connectors.filter(item => item.liveState?.state === 'connected').length;
    setServiceStatusState(current => (current ? { ...current, enabledCount, connectedCount } : current));
  };

  const saveConnector = () => runAction(async isActive => {
    const accountId = connectorAccountId.trim()
      || (activeProvider === 'discord' ? `discord-auto-${providerConnectors.length + 1}` : '');
    const next = await agents.saveGatewayConnector!({
      ...(editingConnectorId ? { id: editingConnectorId } : {}),
      provider: activeProvider,
      providerAccountId: accountId,
      secretRef: connectorSecretRef.trim(),
      status: 'connected',
      ...(activeProvider === 'discord' ? { autoConnectChannels: connectorAutoConnect } : {}),
    }, connectorSecret.trim() || undefined);
    if (!isActive()) return;
    setOverviewState({ tick: refreshTick, data: next, error: null });
    syncServiceCounts(next);
    setEditingConnectorId(null);
    setConnectorAccountId('');
    setConnectorSecretRef(`keychain:extalia-gateway-${activeProvider}-1`);
    setConnectorSecret('');
    setConnectorAutoConnect(activeProvider === 'discord');
  });

  const toggleConnectorAutoConnect = (connector: GatewayConnectorView) => runAction(async isActive => {
    const next = await agents.saveGatewayConnector!({
      id: connector.id,
      provider: connector.provider,
      providerAccountId: connector.providerAccountId,
      secretRef: connector.secretRef,
      status: connector.status,
      autoConnectChannels: !connector.autoConnectChannels,
    });
    if (!isActive()) return;
    setOverviewState({ tick: refreshTick, data: next, error: null });
    syncServiceCounts(next);
  });

  const chooseAutoConnectWorkspace = (connector: GatewayConnectorView, workspaceId: string | null) => runAction(async isActive => {
    const next = await agents.saveGatewayConnector!({
      id: connector.id,
      provider: connector.provider,
      providerAccountId: connector.providerAccountId,
      secretRef: connector.secretRef,
      status: connector.status,
      autoConnectChannels: connector.autoConnectChannels,
      autoConnectWorkspaceId: workspaceId,
    });
    if (!isActive()) return;
    setOverviewState({ tick: refreshTick, data: next, error: null });
    syncServiceCounts(next);
  });

  const startEditConnector = (connector: GatewayConnectorView) => {
    setEditingConnectorId(connector.id);
    setConnectorAccountId(connector.providerAccountId);
    setConnectorSecretRef(connector.secretRef);
    setConnectorSecret('');
    setConnectorAutoConnect(Boolean(connector.autoConnectChannels));
    setActionError(null);
  };

  const toggleConnector = (connectorId: string, nextStatus: GatewayConnectorState) => runAction(async isActive => {
    const next = await agents.setGatewayConnectorStatus!(connectorId, nextStatus);
    if (!isActive()) return;
    setOverviewState({ tick: refreshTick, data: next, error: null });
    syncServiceCounts(next);
  });

  const testConnector = (connectorId: string) => runAction(async isActive => {
    if (typeof agents.testGatewayConnector !== 'function') return;
    setTestingConnectorId(connectorId);
    try {
      const result = await agents.testGatewayConnector(connectorId);
      if (!isActive()) return;
      setOverviewState({ tick: refreshTick, data: result.overview, error: null });
      syncServiceCounts(result.overview);
      setTestFeedback(current => ({ ...current, [connectorId]: result }));
    } finally {
      if (isActive()) setTestingConnectorId(null);
    }
  });

  const reconnectConnectors = (connectorId?: string) => runAction(async isActive => {
    if (typeof agents.reconnectGatewayConnector !== 'function') return;
    const next = await agents.reconnectGatewayConnector(connectorId);
    if (!isActive()) return;
    setOverviewState({ tick: refreshTick, data: next, error: null });
    syncServiceCounts(next);
    if (typeof agents.gatewayServiceStatus === 'function') {
      const nextService = await agents.gatewayServiceStatus().catch(() => null);
      if (isActive() && nextService) setServiceStatusState(nextService);
    }
  });

  const copyServiceCommand = (key: string, command: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(command).then(() => {
        if (!owner.current.active) return;
        setCopiedCommandKey(key);
        setTimeout(() => {
          if (owner.current.active) setCopiedCommandKey(prev => (prev === key ? null : prev));
        }, 1800);
      }).catch(() => undefined);
    }
  };

  const previewServiceInstall = (mode: GatewayServiceMode) => runAction(async isActive => {
    if (typeof agents.previewGatewayServiceInstall !== 'function') return;
    setServiceSuccess(null);
    const next = await agents.previewGatewayServiceInstall(mode);
    if (isActive()) setServicePreview(next);
  });

  const previewServiceUninstall = () => runAction(async isActive => {
    if (typeof agents.previewGatewayServiceUninstall !== 'function') return;
    setServiceSuccess(null);
    const next = await agents.previewGatewayServiceUninstall();
    if (isActive()) setServicePreview(next);
  });

  const confirmServicePreview = () => runAction(async isActive => {
    if (!servicePreview || !servicePreview.targetPath) return;
    if (servicePreview.action === 'install') {
      if (typeof agents.applyGatewayServiceInstall !== 'function') return;
      const mode = servicePreview.mode ?? 'gateway-only';
      const next = await agents.applyGatewayServiceInstall(mode, {
        approved: true,
        expectedTargetPath: servicePreview.targetPath,
      });
      if (!isActive()) return;
      setServiceStatusState(next);
      setServicePreview(null);
      const modeLabel = mode === 'gateway-only' ? pg.serviceCard.modeGatewayOnly : pg.serviceCard.modeBridge;
      setServiceSuccess(pg.serviceCard.previewSuccessInstall(modeLabel));
      return;
    }
    if (typeof agents.applyGatewayServiceUninstall !== 'function') return;
    const next = await agents.applyGatewayServiceUninstall({
      approved: true,
      expectedTargetPath: servicePreview.targetPath,
    });
    if (!isActive()) return;
    setServiceStatusState(next);
    setServicePreview(null);
    setServiceSuccess(pg.serviceCard.previewSuccessUninstall);
  });

  const selectPreset = (nextPreset: PermissionPreset) => {
    setPreset(nextPreset);
    setPermissionBands([...PRESET_BANDS[nextPreset]]);
  };

  const togglePermission = (band: GatewayPermissionBand) => {
    setPermissionBands(current =>
      current.includes(band) ? current.filter(item => item !== band) : [...current, band]);
  };

  const oneClickLink = () => runAction(async isActive => {
    if (!effectiveLinkConnector) return;
    const challenge = await agents.issueGatewayLinkChallenge!({
      connectorId: effectiveLinkConnector.id,
    });
    if (!isActive()) return;
    const next = await agents.confirmGatewayPrincipalLink!({
      challengeId: challenge.challengeId,
      providerAccountId: effectiveLinkAccountId.trim(),
      externalActorId: externalActorId.trim(),
      permissionBands: [...permissionBands],
    });
    if (!isActive()) return;
    setOverviewState({ tick: refreshTick, data: next, error: null });
    setExternalActorId('');
  });

  const revokeLink = (linkId: string) => runAction(async isActive => {
    const next = await agents.revokeGatewayPrincipalLink!(linkId);
    if (!isActive()) return;
    setOverviewState({ tick: refreshTick, data: next, error: null });
  });

  const saveRoute = () => runAction(async isActive => {
    if (!effectiveRouteConnector || !effectiveRouteWorkspaceId) return;
    const next = await agents.saveGatewayRoute!({
      connectorId: effectiveRouteConnector.id,
      providerAccountId: effectiveRouteAccountId.trim(),
      channelId: routeChannelId.trim(),
      ...(routeThreadId.trim() ? { threadId: routeThreadId.trim() } : {}),
      workspaceId: effectiveRouteWorkspaceId,
      mode: routeMode,
      audience: routeAudience,
      inboundEnabled: routeInbound,
      outboundEnabled: routeOutbound,
    });
    if (!isActive()) return;
    setOverviewState({ tick: refreshTick, data: next, error: null });
    setRouteChannelId('');
    setRouteThreadId('');
  });

  const removeRoute = (routeId: string) => runAction(async isActive => {
    const next = await agents.deleteGatewayRoute!(routeId);
    if (!isActive()) return;
    setOverviewState({ tick: refreshTick, data: next, error: null });
  });

  const runDiagnostics = async () => {
    const current = owner.current;
    if (!current.active || current.diagnosticsBusy || typeof agents.gatewayDiagnostics !== 'function') return;
    current.diagnosticsBusy = true;
    setRunningDiagnostics(true);
    setDiagnosticsState(previous => ({ ...previous, error: null }));
    try {
      const next = await agents.gatewayDiagnostics();
      if (!current.active) return;
      setDiagnosticsState({ tick: refreshTick, data: next, error: null });
    } catch (failure) {
      if (!current.active) return;
      setDiagnosticsState(previous => ({ ...previous, error: errorMessage(failure) }));
    } finally {
      current.diagnosticsBusy = false;
      if (current.active) setRunningDiagnostics(false);
    }
  };

  if (!supported) {
    return (
      <section className="page gateway-page" aria-labelledby={headingId}>
        <div className="page-head">
          <div>
            <h1 id={headingId}>{pg.title}</h1>
            <p className="muted">{g.unsupported}</p>
          </div>
        </div>
      </section>
    );
  }

  const liveBotCount = connectors.filter(
    item => item.liveState?.state === 'connected' || (item.status === 'connected' && item.credentialStored),
  ).length;
  const activeRouteCount = routes.filter(item => item.state === 'active').length;
  const activeLinkCount = links.filter(item => item.state === 'active').length;
  const orchestratedWorkspaceCount = managedWorkspaces.filter(
    item => item.team?.enabled && item.team.members.length > 0,
  ).length;

  const step1Done = providerConnectors.some(item => item.status === 'connected' || item.liveState?.state === 'connected');
  const discordAutoReady =
    activeProvider === 'discord'
    && providerConnectors.some(item => (item.status === 'connected' || item.liveState?.state === 'connected') && item.autoConnectChannels);
  const step2Done = discordAutoReady || providerLinks.some(item => item.state === 'active');
  const step3Done = discordAutoReady || providerRoutes.some(item => item.state === 'active');

  const workspaceOptions = managedWorkspaces.map(item => ({
    value: item.id,
    label: item.name,
    description: item.projectLocation,
  }));
  const connectorOptions = providerConnectors.map(item => ({
    value: item.id,
    label: `${g.connectors.providers[item.provider as keyof typeof g.connectors.providers] ?? item.provider} · ${item.providerAccountId}`,
  }));

  const inbox = effectiveInboxWorkspaceId && inboxState.workspaceId === effectiveInboxWorkspaceId ? inboxState.data : null;
  const inboxError = effectiveInboxWorkspaceId && inboxState.workspaceId === effectiveInboxWorkspaceId ? inboxState.error : null;
  const inboxLoading = supported && Boolean(effectiveInboxWorkspaceId) && inboxState.key !== inboxKey && !inboxError;
  const passedConformanceChecks = diagnostics?.conformance.checks.filter(check => check.passed).length ?? 0;
  const totalConformanceChecks = diagnostics?.conformance.checks.length ?? 0;

  const guide = pg.guides[activeProvider];

  return (
    <section className="page gateway-page" aria-labelledby={headingId} aria-busy={busy || loadingOverview || undefined}>
      <div className="page-head">
        <div>
          <h1 id={headingId}>{pg.title}</h1>
          <p className="muted">{pg.lead}</p>
        </div>
        <div className="row-actions">
          {onOpenChat && (
            <button type="button" className="button small" onClick={onOpenChat}>
              <Icon name="chat" />{pg.orchestration.openChat}
            </button>
          )}
          {onOpenMissions && (
            <button type="button" className="button small" onClick={onOpenMissions}>
              <Icon name="mission" />{pg.orchestration.openMissions}
            </button>
          )}
          {onOpenWorkspaces && (
            <button type="button" className="button small" onClick={onOpenWorkspaces}>
              <Icon name="users" />{pg.orchestration.manageTeam}
            </button>
          )}
          {typeof agents.reconnectGatewayConnector === 'function' && (
            <button type="button" className="button small" disabled={busy || loadingOverview} onClick={() => void reconnectConnectors()}>
              <Icon name="refresh" />{busy ? pg.reconnecting : pg.reconnectAll}
            </button>
          )}
          <button type="button" className="button small" disabled={busy || loadingOverview} onClick={() => { setActionError(null); setRefreshTick(v => v + 1); }}>
            <Icon name="refresh" className={loadingOverview ? 'spin' : ''} />{pg.refresh}
          </button>
        </div>
      </div>

      <div className="gateway-summary-grid">
        <div className="gateway-summary-card">
          <span className="muted small">{pg.summary.connectedBots}</span>
          <strong className="gateway-summary-value">{liveBotCount}</strong>
        </div>
        <div className="gateway-summary-card">
          <span className="muted small">{pg.summary.boundChannels}</span>
          <strong className="gateway-summary-value">{activeRouteCount}</strong>
        </div>
        <div className="gateway-summary-card">
          <span className="muted small">{pg.summary.linkedOperators}</span>
          <strong className="gateway-summary-value">{activeLinkCount}</strong>
        </div>
        <div className="gateway-summary-card">
          <span className="muted small">{pg.summary.orchestratedWorkspaces}</span>
          <strong className="gateway-summary-value">{orchestratedWorkspaceCount}</strong>
        </div>
      </div>

      <div className="gateway-tabs" role="tablist" aria-label={pg.title}>
        {TABS.map(item => (
          <button
            key={item}
            type="button"
            role="tab"
            className="gateway-tab-button"
            aria-selected={tab === item}
            onClick={() => switchTab(item)}
          >
            <span>{pg.tabs[item]}</span>
          </button>
        ))}
      </div>

      {error && <p className="form-error" role="alert"><Icon name="alert" />{error}</p>}

      {tab !== 'diagnostics' ? (
        <div className="gateway-wizard-grid" role="tabpanel">
          {activeProvider === 'whatsapp' && (
            <p className="note" role="note"><Icon name="shield" /><span>{pg.whatsappComplianceBanner}</span></p>
          )}

          {/* Step 1: Connect Bot */}
          <article className="gateway-step-card" aria-labelledby={`${headingId}-step1`}>
            <div className="gateway-step-head">
              <h2 id={`${headingId}-step1`}>{pg.steps.step1Title}</h2>
              <span className={`badge ${step1Done ? 'ok' : 'warn'}`}>
                {step1Done ? pg.steps.done : pg.steps.pending}
              </span>
            </div>

            {activeProvider === 'discord' && (
              <p className="muted small">{pg.discordSimpleLead}</p>
            )}

            <div className="gateway-guide-box">
              <strong>{guide.title}</strong>
              <ol className="gateway-guide-list">
                {guide.steps.map(item => (
                  <li key={item}>{item}</li>
                ))}
              </ol>
            </div>

            {providerConnectors.length > 0 && (
              <ul className="entity-list">
                {providerConnectors.map(connector => {
                  const enabled = connector.status !== 'disabled' && connector.status !== 'revoked';
                  const live = connector.liveState;
                  return (
                    <li key={connector.id} className="entity">
                      <div className="entity-main">
                        <strong>{g.connectors.providers[connector.provider as keyof typeof g.connectors.providers] ?? connector.provider} · {connector.providerAccountId}</strong>
                        <div className="gateway-live-box">
                          <div className="gateway-live-row">
                            {connector.credentialStored !== undefined && (
                              <span className={`badge ${connector.credentialStored ? 'ok' : 'warn'}`}>
                                {connector.credentialStored ? g.connectors.tokenStored : g.connectors.tokenMissing}
                              </span>
                            )}
                            {live && (
                              <span className={`badge ${liveStateTone(live.state)}`}>
                                {g.connectors.liveStates[live.state] ?? live.state}
                              </span>
                            )}
                            {live?.botTag && (
                              <span className="muted small">{g.connectors.connectedAs(live.botTag)}</span>
                            )}
                            {live?.intentsMode && (
                              <span className="muted small">{g.connectors.intentsModes[live.intentsMode]}</span>
                            )}
                            {connector.provider === 'discord' && (
                              <span className={`badge ${connector.autoConnectChannels ? 'ok' : 'subtle'}`}>
                                {connector.autoConnectChannels ? pg.autoConnectBadgeOn : pg.autoConnectBadgeOff}
                              </span>
                            )}
                          </div>
                          {connector.provider === 'discord' && (
                            <div className="gateway-switch-row">
                              <label className="switch">
                                <input
                                  type="checkbox"
                                  role="switch"
                                  checked={Boolean(connector.autoConnectChannels)}
                                  disabled={busy || connector.status === 'revoked'}
                                  onChange={() => void toggleConnectorAutoConnect(connector)}
                                />
                                <span className="switch-track" aria-hidden="true" />
                                <span>{pg.autoConnectToggle}</span>
                              </label>
                            </div>
                          )}
                          {connector.provider === 'discord' && connector.autoConnectChannels && managedWorkspaces.length > 0 && (
                            <div className="field">
                              <Select
                                label={pg.autoConnectWorkspaceLabel}
                                value={connector.autoConnectWorkspaceId ?? ''}
                                options={[
                                  { value: '', label: pg.autoConnectWorkspaceNone },
                                  ...managedWorkspaces.map(item => ({ value: item.id, label: item.name })),
                                ]}
                                disabled={busy || connector.status === 'revoked'}
                                onChange={next => void chooseAutoConnectWorkspace(connector, next || null)}
                              />
                              <p className="muted small">{pg.autoConnectWorkspaceHint}</p>
                            </div>
                          )}
                          {live?.lastError && <span className="muted small">{live.lastError}</span>}
                          {testFeedback[connector.id] && (
                            <span className={`small ${testFeedback[connector.id]!.ok ? '' : 'form-error'}`} role="status">
                              {testFeedback[connector.id]!.ok
                                ? pg.testResultOk(testFeedback[connector.id]!.identity, testFeedback[connector.id]!.latencyMs)
                                : pg.testResultFail(testFeedback[connector.id]!.detail, testFeedback[connector.id]!.latencyMs)}
                            </span>
                          )}
                          {live?.guilds && live.guilds.length > 0 && (
                            <div>
                              <span className="muted small">{g.connectors.detectedGuildsTitle}:</span>
                              {live.guilds.map(guild => (
                                <div key={guild.id} className="gateway-channel-list">
                                  <span className="badge subtle">{guild.name ?? guild.id} (<code>{guild.id}</code>)</span>
                                  {(guild.channels ?? []).map(channel => (
                                    <button
                                      key={channel.id}
                                      type="button"
                                      className="gateway-channel-chip"
                                      onClick={() => {
                                        const accountValue = activeProvider === 'discord' ? guild.id : connector.providerAccountId;
                                        setLinkConnectorId(connector.id);
                                        setLinkAccountId(accountValue);
                                        setRouteConnectorId(connector.id);
                                        setRouteAccountId(accountValue);
                                        setRouteChannelId(channel.id);
                                      }}
                                    >
                                      <span>#{channel.name}</span>
                                      <code>{channel.id}</code>
                                    </button>
                                  ))}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                      <span className={`badge ${connectorStatusTone(connector.status)}`}>
                        {g.connectors.statuses[connector.status] ?? connector.status}
                      </span>
                      <div className="row-actions">
                        {typeof agents.testGatewayConnector === 'function' && (
                          <button
                            type="button"
                            className="button small"
                            disabled={busy || connector.status === 'revoked'}
                            onClick={() => void testConnector(connector.id)}
                          >
                            {testingConnectorId === connector.id ? pg.testingConnection : pg.testConnection}
                          </button>
                        )}
                        {typeof agents.reconnectGatewayConnector === 'function' && (
                          <button
                            type="button"
                            className="button small"
                            disabled={busy || connector.status === 'revoked'}
                            onClick={() => void reconnectConnectors(connector.id)}
                          >
                            {pg.reconnect}
                          </button>
                        )}
                        <button
                          type="button"
                          className="button small"
                          disabled={busy || connector.status === 'revoked'}
                          onClick={() => startEditConnector(connector)}
                        >
                          {g.connectors.edit}
                        </button>
                        <button
                          type="button"
                          className="button small"
                          disabled={busy || connector.status === 'revoked'}
                          onClick={() => void toggleConnector(connector.id, enabled ? 'disabled' : 'connected')}
                        >
                          {enabled ? g.connectors.disable : g.connectors.enable}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <form className="gateway-form" autoComplete="off" onSubmit={event => { event.preventDefault(); void saveConnector(); }}>
              <div className="gateway-form-grid">
                <div className="field">
                  <label htmlFor={`${headingId}-step1-account`}>
                    {activeProvider === 'discord' ? pg.discordAccountOptionalLabel : guide.connectorAccountLabel}
                  </label>
                  <input
                    id={`${headingId}-step1-account`}
                    type="text"
                    value={connectorAccountId}
                    placeholder={activeProvider === 'discord' ? pg.discordAccountOptionalPlaceholder : defaultAccountPlaceholder(activeProvider, pg)}
                    disabled={busy}
                    onChange={event => setConnectorAccountId(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${headingId}-step1-token`}>{guide.tokenLabel}</label>
                  <input
                    id={`${headingId}-step1-token`}
                    type="password"
                    autoComplete="new-password"
                    value={connectorSecret}
                    placeholder={guide.tokenPlaceholder}
                    disabled={busy}
                    onChange={event => setConnectorSecret(event.target.value)}
                  />
                </div>
              </div>

              {activeProvider === 'discord' && (
                <div className="gateway-switch-row">
                  <label className="switch">
                    <input
                      type="checkbox"
                      role="switch"
                      checked={connectorAutoConnect}
                      disabled={busy}
                      onChange={event => setConnectorAutoConnect(event.target.checked)}
                    />
                    <span className="switch-track" aria-hidden="true" />
                    <span>{pg.autoConnectToggle}</span>
                  </label>
                  <small className="muted">{pg.autoConnectHint}</small>
                </div>
              )}

              <details className="gateway-advanced-details">
                <summary>{pg.advancedRefLabel}: <code>{connectorSecretRef}</code></summary>
                <div className="gateway-advanced-body">
                  <div className="field">
                    <label htmlFor={`${headingId}-step1-ref`}>{g.connectors.secretRef}</label>
                    <input
                      id={`${headingId}-step1-ref`}
                      type="text"
                      value={connectorSecretRef}
                      placeholder={g.connectors.secretRefPlaceholder}
                      disabled={busy}
                      onChange={event => setConnectorSecretRef(event.target.value)}
                    />
                    <small className="muted">{g.connectors.secretRefHint}</small>
                  </div>
                </div>
              </details>

              <div className="actions">
                <button
                  type="submit"
                  className="button primary small"
                  disabled={
                    busy
                    || !connectorSecretRef.trim()
                    || (activeProvider === 'discord'
                      ? (!editingConnectorId && !connectorSecret.trim())
                      : !connectorAccountId.trim())
                  }
                >
                  {busy ? pg.connectingBtn : pg.connectSave}
                </button>
                {editingConnectorId && (
                  <button
                    type="button"
                    className="button small"
                    disabled={busy}
                    onClick={() => {
                      setEditingConnectorId(null);
                      setConnectorAccountId('');
                      setConnectorSecretRef(`keychain:extalia-gateway-${activeProvider}-1`);
                      setConnectorSecret('');
                      setConnectorAutoConnect(activeProvider === 'discord');
                    }}
                  >
                    {g.connectors.cancelEdit}
                  </button>
                )}
              </div>
            </form>
          </article>

          <GatewayAdvancedWrapper collapsed={activeProvider === 'discord'} summary={pg.advancedDiscordSummary}>
          {/* Step 2: 1-Click Account Linking */}
          <article className="gateway-step-card" aria-labelledby={`${headingId}-step2`}>
            <div className="gateway-step-head">
              <h2 id={`${headingId}-step2`}>{pg.steps.step2Title}</h2>
              <span className={`badge ${step2Done ? 'ok' : 'warn'}`}>
                {step2Done ? pg.steps.done : pg.steps.pending}
              </span>
            </div>

            <p className="muted small">{guide.userIdHint}</p>

            <form className="gateway-form" onSubmit={event => { event.preventDefault(); void oneClickLink(); }}>
              <div className="gateway-form-grid">
                <div className="field">
                  <Select
                    label={g.linking.connectorLabel}
                    value={effectiveLinkConnector?.id ?? ''}
                    options={connectorOptions}
                    disabled={busy || connectorOptions.length === 0}
                    onChange={next => {
                      setLinkConnectorId(next);
                      const chosen = providerConnectors.find(item => item.id === next);
                      if (chosen) setLinkAccountId(defaultTargetAccountId(chosen));
                    }}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${headingId}-step2-account`}>{guide.accountLabel}</label>
                  <input
                    id={`${headingId}-step2-account`}
                    type="text"
                    value={effectiveLinkAccountId}
                    placeholder={guide.accountPlaceholder}
                    disabled={busy}
                    onChange={event => setLinkAccountId(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${headingId}-step2-actor`}>{guide.userIdLabel}</label>
                  <input
                    id={`${headingId}-step2-actor`}
                    type="text"
                    value={externalActorId}
                    placeholder={guide.userIdPlaceholder}
                    disabled={busy}
                    onChange={event => setExternalActorId(event.target.value)}
                  />
                </div>
              </div>

              <div>
                <span className="small muted">{pg.presets.label}</span>
                <div className="gateway-preset-grid" style={{ marginTop: 6 }}>
                  {(['operator', 'admin', 'readonly'] as const).map(key => (
                    <button
                      key={key}
                      type="button"
                      className="gateway-preset-card"
                      aria-pressed={preset === key}
                      onClick={() => selectPreset(key)}
                    >
                      <strong>{pg.presets[key].label}</strong>
                      <span className="muted small">{pg.presets[key].hint}</span>
                    </button>
                  ))}
                </div>
              </div>

              <details className="gateway-advanced-details">
                <summary>{pg.presets.customToggle}</summary>
                <div className="gateway-advanced-body">
                  <div className="gateway-permission-grid">
                    {PERMISSION_BANDS.map(band => (
                      <label key={band} className="gateway-permission-pill">
                        <input
                          type="checkbox"
                          checked={permissionBands.includes(band)}
                          disabled={busy}
                          onChange={() => togglePermission(band)}
                        />
                        <span>{g.linking.permissions[band]}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </details>

              <div className="actions">
                <button
                  type="submit"
                  className="button primary small"
                  disabled={busy || !effectiveLinkConnector || !effectiveLinkAccountId.trim() || !externalActorId.trim() || permissionBands.length === 0}
                >
                  <Icon name="key" />{busy ? pg.linkingBusy : pg.linkOneClick}
                </button>
              </div>
            </form>

            {providerLinks.length > 0 && (
              <ul className="entity-list">
                {providerLinks.map(link => (
                  <li key={link.id} className="entity">
                    <div className="entity-main">
                      <strong><code>{link.externalActorId}</code> · {link.providerAccountId}</strong>
                      <div className="gateway-health-grid">
                        {link.permissionBands.map(band => (
                          <span key={band} className="badge subtle">{g.linking.permissions[band] ?? band}</span>
                        ))}
                      </div>
                    </div>
                    <span className={`badge ${link.state === 'active' ? 'ok' : link.state === 'revoked' ? 'error' : 'warn'}`}>
                      {g.linking.linkStates[link.state] ?? link.state}
                    </span>
                    {link.state === 'active' && (
                      <div className="row-actions">
                        <button type="button" className="button small danger" disabled={busy} onClick={() => void revokeLink(link.id)}>
                          {g.linking.revoke}
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </article>

          {/* Step 3: Bind Channel & Workspace Orchestration */}
          <article className="gateway-step-card" aria-labelledby={`${headingId}-step3`}>
            <div className="gateway-step-head">
              <h2 id={`${headingId}-step3`}>{pg.steps.step3Title}</h2>
              <span className={`badge ${step3Done ? 'ok' : 'warn'}`}>
                {step3Done ? pg.steps.done : pg.steps.pending}
              </span>
            </div>

            {managedWorkspaces.length === 0 ? (
              <p className="muted small">{g.routes.noWorkspaces}</p>
            ) : (
              <form className="gateway-form" onSubmit={event => { event.preventDefault(); void saveRoute(); }}>
                <div className="gateway-form-grid">
                  <div className="field">
                    <Select
                      label={g.routes.connector}
                      value={effectiveRouteConnector?.id ?? ''}
                      options={connectorOptions}
                      disabled={busy || connectorOptions.length === 0}
                      onChange={next => {
                        setRouteConnectorId(next);
                        const chosen = providerConnectors.find(item => item.id === next);
                        if (chosen) setRouteAccountId(defaultTargetAccountId(chosen));
                      }}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={`${headingId}-step3-account`}>{guide.accountLabel}</label>
                    <input
                      id={`${headingId}-step3-account`}
                      type="text"
                      value={effectiveRouteAccountId}
                      placeholder={guide.accountPlaceholder}
                      disabled={busy}
                      onChange={event => setRouteAccountId(event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={`${headingId}-step3-channel`}>{guide.channelLabel}</label>
                    <input
                      id={`${headingId}-step3-channel`}
                      type="text"
                      value={routeChannelId}
                      placeholder={guide.channelPlaceholder}
                      disabled={busy}
                      onChange={event => setRouteChannelId(event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={`${headingId}-step3-thread`}>{guide.threadLabel}</label>
                    <input
                      id={`${headingId}-step3-thread`}
                      type="text"
                      value={routeThreadId}
                      placeholder={guide.threadPlaceholder}
                      disabled={busy}
                      onChange={event => setRouteThreadId(event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <Select
                      label={g.routes.workspace}
                      value={effectiveRouteWorkspaceId}
                      options={workspaceOptions}
                      disabled={busy}
                      onChange={setRouteWorkspaceId}
                    />
                  </div>
                  <div className="field">
                    <Select
                      label={g.routes.mode}
                      value={routeMode}
                      options={ROUTE_MODES.map(mode => ({ value: mode, label: g.routes.modes[mode] }))}
                      disabled={busy}
                      onChange={setRouteMode}
                    />
                  </div>
                  <div className="field">
                    <Select
                      label={g.routes.audience}
                      value={routeAudience}
                      options={AUDIENCES.map(audience => ({ value: audience, label: g.routes.audiences[audience] }))}
                      disabled={busy}
                      onChange={setRouteAudience}
                    />
                  </div>
                </div>

                {selectedWorkspace && (
                  <div className="gateway-orchestration-box">
                    <div className="gateway-orchestration-head">
                      <strong>{pg.orchestration.title}: {selectedWorkspace.name}</strong>
                      {onOpenWorkspaces && (
                        <button type="button" className="button small" onClick={onOpenWorkspaces}>
                          {pg.orchestration.manageTeam}
                        </button>
                      )}
                    </div>
                    <span className={`small ${workspaceConnection ? '' : 'form-error'}`}>
                      {workspaceConnection
                        ? pg.orchestration.connectionOk(workspaceConnection.name, workspaceConnection.model)
                        : pg.orchestration.connectionMissing}
                    </span>
                    <span className="muted small">
                      {activeTeamMembers.length > 0
                        ? pg.orchestration.teamActive(
                          activeTeamMembers.length,
                          activeTeamMembers.map(member => `${member.name} (${member.role})`).join(', '),
                        )
                        : pg.orchestration.teamSingle}
                    </span>
                  </div>
                )}

                <div className="gateway-switch-row">
                  <label className="switch">
                    <input type="checkbox" role="switch" checked={routeInbound} disabled={busy} onChange={event => setRouteInbound(event.target.checked)} />
                    <span className="switch-track" aria-hidden="true" />
                    <span>{g.routes.inboundEnabled}</span>
                  </label>
                  <label className="switch">
                    <input type="checkbox" role="switch" checked={routeOutbound} disabled={busy} onChange={event => setRouteOutbound(event.target.checked)} />
                    <span className="switch-track" aria-hidden="true" />
                    <span>{g.routes.outboundEnabled}</span>
                  </label>
                </div>

                <div className="actions">
                  <button
                    type="submit"
                    className="button primary small"
                    disabled={busy || !effectiveRouteConnector || !effectiveRouteAccountId.trim() || !routeChannelId.trim() || !effectiveRouteWorkspaceId}
                  >
                    {busy ? g.routes.saving : g.routes.save}
                  </button>
                </div>
              </form>
            )}

            {providerRoutes.length > 0 && (
              <ul className="entity-list">
                {providerRoutes.map(route => {
                  const ws = state.workspaces.find(item => item.id === route.workspaceId);
                  const wsTeamCount = ws?.team?.enabled ? ws.team.members.length : 0;
                  return (
                    <li key={route.id} className="entity">
                      <div className="entity-main">
                        <strong>
                          <code>{route.channelId}</code>
                          {route.threadId ? <> · <code>{route.threadId}</code></> : null}
                          {' → '}
                          {route.workspaceId === GATEWAY_UNASSIGNED_WORKSPACE_ID
                            ? pg.unassignedWorkspaceLabel
                            : (ws?.name ?? route.workspaceId)}
                        </strong>
                        <span className="muted small">
                          {route.providerAccountId} · {g.routes.modes[route.mode] ?? route.mode} · {g.routes.audiences[route.audience] ?? route.audience}
                        </span>
                        <div className="gateway-health-grid">
                          <span className={`badge ${wsTeamCount > 0 ? 'ok' : 'subtle'}`}>
                            {pg.orchestration.routeTeamBadge(wsTeamCount)}
                          </span>
                          <span className={`badge ${route.inboundEnabled ? 'ok' : 'subtle'}`}>
                            {route.inboundEnabled ? g.routes.inboundOn : g.routes.inboundOff}
                          </span>
                          <span className={`badge ${route.outboundEnabled ? 'ok' : 'subtle'}`}>
                            {route.outboundEnabled ? g.routes.outboundOn : g.routes.outboundOff}
                          </span>
                        </div>
                      </div>
                      <span className={`badge ${route.state === 'active' ? 'ok' : route.state === 'paused' ? 'warn' : 'error'}`}>
                        {g.routes.states[route.state] ?? route.state}
                      </span>
                      <div className="row-actions">
                        <button type="button" className="button small danger" disabled={busy} onClick={() => void removeRoute(route.id)}>
                          <Icon name="trash" />{g.routes.delete}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </article>
          </GatewayAdvancedWrapper>
        </div>
      ) : (
        <div className="gateway-wizard-grid" role="tabpanel">
          {/* Diagnostics & Watchdog */}
          <article className="gateway-step-card">
            <div className="gateway-step-head">
              <div>
                <h2>{g.diagnostics.title}</h2>
                <p className="muted small">{g.diagnostics.lead}</p>
              </div>
              {diagnosticsSupported && (
                <button type="button" className="button small" disabled={busy || runningDiagnostics} onClick={() => void runDiagnostics()}>
                  <Icon name="refresh" className={runningDiagnostics ? 'spin' : ''} />
                  {runningDiagnostics ? g.diagnostics.running : g.diagnostics.runCheck}
                </button>
              )}
            </div>
            {diagnosticsState.error && <p className="form-error" role="alert"><Icon name="alert" />{diagnosticsState.error}</p>}
            {diagnostics && (
              <div className="gateway-diagnostics-grid">
                <div className="gateway-diagnostic-item">
                  <div className="gateway-diagnostic-head">
                    <strong>{g.diagnostics.watchdogTitle}</strong>
                    <span className={`badge ${diagnostics.watchdog.state === 'healthy' ? 'ok' : diagnostics.watchdog.state === 'host_down' ? 'error' : 'warn'}`}>
                      {g.diagnostics.watchdogStates[diagnostics.watchdog.state] ?? diagnostics.watchdog.state}
                    </span>
                  </div>
                  <span className="muted small">{diagnostics.watchdog.reason}</span>
                </div>
                <div className="gateway-diagnostic-item">
                  <div className="gateway-diagnostic-head">
                    <strong>{g.diagnostics.conformanceTitle}</strong>
                    <span className={`badge ${diagnostics.conformance.passed ? 'ok' : 'error'}`}>
                      {diagnostics.conformance.passed ? g.diagnostics.conformancePassed : g.diagnostics.conformanceFailed}
                    </span>
                  </div>
                  <span className="muted small">
                    {g.diagnostics.conformanceSummary(passedConformanceChecks, totalConformanceChecks, diagnostics.conformance.provider)}
                  </span>
                </div>
                <div className="gateway-diagnostic-item">
                  <div className="gateway-diagnostic-head">
                    <strong>{g.diagnostics.whatsappTitle}</strong>
                    <span className={`badge ${diagnostics.whatsappPosture.failClosed ? 'ok' : 'error'}`}>
                      {g.diagnostics.whatsappFailClosed}
                    </span>
                  </div>
                  <span className="muted small">
                    {g.diagnostics.whatsappSummary(
                      diagnostics.whatsappPosture.enabledConnectors,
                      diagnostics.whatsappPosture.configuredConnectors,
                      diagnostics.whatsappPosture.allowedSignalCount,
                      diagnostics.whatsappPosture.serviceWindowHours,
                    )}
                  </span>
                </div>
              </div>
            )}
          </article>

          {/* Workspace Reports Inbox */}
          <article className="gateway-step-card">
            <div className="gateway-step-head">
              <div>
                <h2>{g.inbox.title}</h2>
                <p className="muted small">{g.inbox.lead}</p>
              </div>
            </div>
            <p className="note small"><Icon name="shield" />{g.inbox.candidateSeparationNote}</p>
            {managedWorkspaces.length > 0 && (
              <div className="gateway-form-grid">
                <div className="field">
                  <Select
                    label={g.inbox.workspaceLabel}
                    value={effectiveInboxWorkspaceId}
                    options={workspaceOptions}
                    disabled={busy}
                    onChange={setInboxWorkspaceId}
                  />
                </div>
              </div>
            )}
            {inboxLoading && <p className="muted small" role="status">{g.inbox.loading}</p>}
            {inboxError && <p className="form-error" role="alert"><Icon name="alert" />{inboxError}</p>}
            {inbox && inbox.reports.length === 0 && <p className="muted small">{g.inbox.empty}</p>}
            {inbox && inbox.reports.length > 0 && (
              <div className="gateway-reports-list">
                {inbox.reports.map(report => (
                  <ChatSystemReportCard key={report.id} t={t} report={report} />
                ))}
              </div>
            )}
          </article>

          {/* Audit log */}
          <article className="gateway-step-card">
            <div className="gateway-step-head">
              <h2>{g.audit.title}</h2>
              <span className="badge subtle">{g.audit.count(recentAudit.length)}</span>
            </div>
            {recentAudit.length === 0 ? (
              <p className="muted small">{g.audit.empty}</p>
            ) : (
              <ul className="entity-list">
                {recentAudit.slice(0, 20).map(entry => (
                  <li key={entry.sequence} className="entity">
                    <div className="entity-main">
                      <strong><code>{entry.action}</code> · {entry.resource}</strong>
                      <span className="muted small">
                        {g.audit.actor}: <code>{entry.actor}</code> · {entry.at}
                        {entry.reason ? ` · ${entry.reason}` : ''}
                      </span>
                    </div>
                    <span className={`badge ${entry.outcome === 'allowed' || entry.outcome === 'ok' || entry.outcome === 'connected' ? 'ok' : entry.outcome === 'denied' || entry.outcome === 'blocked' ? 'error' : 'subtle'}`}>
                      {entry.outcome}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </article>
        </div>
      )}

      {serviceStatus && (
        <article className="gateway-step-card" aria-labelledby={`${headingId}-service`}>
          <div className="gateway-step-head">
            <div>
              <h2 id={`${headingId}-service`}>{pg.serviceCard.title}</h2>
              <p className="muted small">{pg.serviceCard.lead}</p>
            </div>
            <div className="row-actions">
              <span className={`badge ${serviceStatus.autoStartGatewaysOnLaunch ? 'ok' : 'warn'}`}>
                {pg.serviceCard.autoStartBadge}
              </span>
              <span className="badge subtle">
                {pg.serviceCard.liveSummary(serviceStatus.connectedCount, serviceStatus.enabledCount)}
              </span>
              <span className={`badge ${
                serviceStatus.osServiceState === 'running'
                  ? 'ok'
                  : serviceStatus.osServiceState === 'stopped'
                    ? 'warn'
                    : 'subtle'
              }`}>
                {pg.serviceCard.osServiceLabel}: {
                  serviceStatus.osServiceState === 'running'
                    ? pg.serviceCard.running
                    : serviceStatus.osServiceState === 'stopped'
                      ? pg.serviceCard.stopped
                      : serviceStatus.osServiceState === 'unsupported'
                        ? pg.serviceCard.unsupported
                        : serviceStatus.osServiceState === 'unknown'
                          ? pg.serviceCard.unknown
                          : pg.serviceCard.notInstalled
                }
                {serviceStatus.installed && serviceStatus.serviceMode
                  ? ` (${serviceStatus.serviceMode === 'gateway-only' ? pg.serviceCard.modeGatewayOnly : pg.serviceCard.modeBridge})`
                  : ''}
              </span>
            </div>
          </div>

          {serviceStatus.canManageFromUi && typeof agents.previewGatewayServiceInstall === 'function' ? (
            <div className="row-actions">
              <button
                type="button"
                className="button primary small"
                disabled={busy}
                onClick={() => void previewServiceInstall('gateway-only')}
              >
                {pg.serviceCard.installGatewayOnlyBtn}
              </button>
              <button
                type="button"
                className="button small"
                disabled={busy}
                onClick={() => void previewServiceInstall('bridge')}
              >
                {pg.serviceCard.installBridgeBtn}
              </button>
              {serviceStatus.installed && typeof agents.previewGatewayServiceUninstall === 'function' && (
                <button
                  type="button"
                  className="button small danger"
                  disabled={busy}
                  onClick={() => void previewServiceUninstall()}
                >
                  {pg.serviceCard.uninstallBtn}
                </button>
              )}
            </div>
          ) : (
            <p className="muted small">{pg.serviceCard.cliFallbackNote}</p>
          )}

          {serviceSuccess && (
            <p className="note small" role="status"><Icon name="shield" /><span>{serviceSuccess}</span></p>
          )}

          {servicePreview && (
            <div className="gateway-service-preview" role="region" aria-label={servicePreview.action === 'install'
              ? pg.serviceCard.previewTitleInstall(servicePreview.mode === 'gateway-only' ? pg.serviceCard.modeGatewayOnly : pg.serviceCard.modeBridge)
              : pg.serviceCard.previewTitleUninstall}>
              <strong>
                {servicePreview.action === 'install'
                  ? pg.serviceCard.previewTitleInstall(servicePreview.mode === 'gateway-only' ? pg.serviceCard.modeGatewayOnly : pg.serviceCard.modeBridge)
                  : pg.serviceCard.previewTitleUninstall}
              </strong>
              {servicePreview.refusedUnmanaged && (
                <p className="form-error" role="alert"><Icon name="alert" />{pg.serviceCard.previewRefusedUnmanaged}</p>
              )}
              <span className="muted small">{pg.serviceCard.previewTarget}: <code>{servicePreview.targetPath || 'n/a'}</code></span>
              {servicePreview.backupPath && (
                <span className="muted small">{pg.serviceCard.previewBackup}: <code>{servicePreview.backupPath}</code></span>
              )}
              {servicePreview.commands.length > 0 && (
                <span className="muted small">{pg.serviceCard.previewCommands}: <code>{servicePreview.commands.join(' && ')}</code></span>
              )}
              {servicePreview.undoCommand && (
                <span className="muted small">{pg.serviceCard.previewUndo}: <code>{servicePreview.undoCommand}</code></span>
              )}
              {servicePreview.preservedDataNote && (
                <span className="muted small">{servicePreview.preservedDataNote}</span>
              )}
              {servicePreview.warnings.map(warn => (
                <span key={warn} className="muted small">{warn}</span>
              ))}
              {servicePreview.diff.trim() && (
                <pre className="gateway-diff-preview">{servicePreview.diff.trimEnd()}</pre>
              )}
              <div className="row-actions">
                <button
                  type="button"
                  className={`button small ${servicePreview.action === 'uninstall' ? 'danger' : 'primary'}`}
                  disabled={busy || !servicePreview.supported || servicePreview.refusedUnmanaged || !servicePreview.changes}
                  onClick={() => void confirmServicePreview()}
                >
                  {busy
                    ? pg.serviceCard.applyingService
                    : servicePreview.action === 'install'
                      ? pg.serviceCard.confirmApplyInstall
                      : pg.serviceCard.confirmApplyUninstall}
                </button>
                <button type="button" className="button small" disabled={busy} onClick={() => setServicePreview(null)}>
                  {pg.serviceCard.cancelPreview}
                </button>
              </div>
            </div>
          )}

          <div className="gateway-service-commands">
            <div className="gateway-command-item">
              <strong className="small">{pg.serviceCard.standaloneHeading}</strong>
              <div className="gateway-command-row">
                <code>{serviceStatus.standaloneGatewayCommand}</code>
                <button
                  type="button"
                  className="button small"
                  onClick={() => copyServiceCommand('standalone', serviceStatus.standaloneGatewayCommand)}
                >
                  {copiedCommandKey === 'standalone' ? pg.serviceCard.copiedCmd : pg.serviceCard.copyCmd}
                </button>
              </div>
            </div>

            <div className="gateway-command-item">
              <strong className="small">{pg.serviceCard.installGatewayOnlyLabel}</strong>
              <div className="gateway-command-row">
                <code>{serviceStatus.installGatewayOnlyCommand}</code>
                <button
                  type="button"
                  className="button small"
                  onClick={() => copyServiceCommand('gwOnly', serviceStatus.installGatewayOnlyCommand)}
                >
                  {copiedCommandKey === 'gwOnly' ? pg.serviceCard.copiedCmd : pg.serviceCard.copyCmd}
                </button>
              </div>
            </div>

            <div className="gateway-command-item">
              <strong className="small">{pg.serviceCard.installBridgeLabel}</strong>
              <div className="gateway-command-row">
                <code>{serviceStatus.installBridgeCommand}</code>
                <button
                  type="button"
                  className="button small"
                  onClick={() => copyServiceCommand('bridge', serviceStatus.installBridgeCommand)}
                >
                  {copiedCommandKey === 'bridge' ? pg.serviceCard.copiedCmd : pg.serviceCard.copyCmd}
                </button>
              </div>
            </div>

            <div className="gateway-command-item">
              <strong className="small">{pg.serviceCard.checkStatusLabel}</strong>
              <div className="gateway-command-row">
                <code>extalia gateway status · {serviceStatus.uninstallCommand}</code>
                <button
                  type="button"
                  className="button small"
                  onClick={() => copyServiceCommand('status', 'extalia gateway status')}
                >
                  {copiedCommandKey === 'status' ? pg.serviceCard.copiedCmd : pg.serviceCard.copyCmd}
                </button>
              </div>
            </div>
          </div>

          <p className="muted small">{pg.serviceCard.lockNote}</p>
        </article>
      )}
    </section>
  );
}
