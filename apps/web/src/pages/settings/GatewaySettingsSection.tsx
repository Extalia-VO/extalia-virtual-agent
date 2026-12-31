import type {
  AgentHostApi,
  ConnectorHealth,
  ConnectorHealthDimension,
  GatewayAudience,
  GatewayConnectorState,
  GatewayDiagnosticsView,
  GatewayLinkChallengeView,
  GatewayOverview,
  GatewayPermissionBand,
  GatewayProvider,
  GatewayRouteMode,
  HostState,
  HostWatchdogHealthState,
  WorkspaceReportsInboxView,
} from '@extalia/platform';
import { useEffect, useId, useRef, useState } from 'react';
import { ChatSystemReportCard } from '../../chat/ChatSystemReportCard';
import { errorMessage } from '../../host/remote';
import type { Messages } from '../../i18n';
import { CopyButton } from '../../ui/CopyButton';
import { DiscordMark } from '../../ui/DiscordMark';
import { TelegramMark } from '../../ui/TelegramMark';
import { GatewaySelect } from './GatewaySelect';
import { Icon } from '../../ui/Icon';
import { Select } from '../../ui/Select';
import { TelegramSettings } from './TelegramSettings';
import { WhatsAppSettings } from './WhatsAppSettings';
import { DiscordSettings } from './DiscordSettings';
import './gatewaySettings.css';

const HEALTH_DIMENSIONS = ['transport', 'host', 'runtime', 'progress', 'notification'] as const;
const PERMISSION_BANDS: readonly GatewayPermissionBand[] = [
  'read_status',
  'view_reports',
  'submit_prompt',
  'manage_own_session',
  'manage_schedule',
  'manage_gateway_route',
  'approve_sensitive_action',
];
const PROVIDERS: readonly GatewayProvider[] = ['discord', 'telegram', 'whatsapp'];
const ROUTE_MODES: readonly GatewayRouteMode[] = ['explicit-only', 'thread-new-session', 'reuse-pinned'];
const AUDIENCES: readonly GatewayAudience[] = ['private', 'team', 'public'];

function connectorStatusTone(status: GatewayConnectorState): string {
  if (status === 'connected') return 'ok';
  if (status === 'degraded' || status === 'configuring') return 'warn';
  if (status === 'blocked' || status === 'revoked') return 'error';
  return 'subtle';
}

function healthChipTone(dimension: ConnectorHealthDimension): string {
  if (dimension.status === 'healthy') return 'ok';
  if (dimension.status === 'degraded' || dimension.status === 'verification_insufficient') return 'warn';
  if (dimension.status === 'blocked') return 'error';
  return '';
}

function watchdogStateTone(state: HostWatchdogHealthState): string {
  if (state === 'healthy') return 'ok';
  if (state === 'host_down') return 'error';
  return 'warn';
}

function defaultHealthDimensions(status: GatewayConnectorState): Pick<ConnectorHealth, typeof HEALTH_DIMENSIONS[number]> {
  const dimStatus = status === 'connected' ? 'healthy' : status === 'degraded' ? 'degraded' : status === 'blocked' ? 'blocked' : status === 'disabled' ? 'disconnected' : 'unknown';
  return {
    transport: { status: dimStatus },
    host: { status: 'healthy' },
    runtime: { status: 'unknown' },
    progress: { status: 'unknown' },
    notification: { status: dimStatus },
  };
}

type Props = {
  t: Messages;
  agents: AgentHostApi;
  state: HostState;
  profileCatalogRevision?: number;
  onOpenProfiles?: () => void;
  initialOverview?: GatewayOverview;
  initialInbox?: WorkspaceReportsInboxView;
  initialDiagnostics?: GatewayDiagnosticsView;
};

export function GatewaySettingsSection(props: Props) {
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
  const { agents, state, t } = props;
  const [selected, select] = useState('discord');
  const gateway = <GatewaySettingsContent key={revision} {...props} />;
  const common = { t, agents, workspaces: state.workspaces, onOpenProfiles: props.onOpenProfiles };
  const copy = t.gatewaySettings.providersHub;
  const providers = [
    { id: 'discord', title: t.gatewaySettings.discord.title, icon: <DiscordMark />, hint: copy.discord, panel: agents.discordOverview && agents.configureDiscord
      && agents.discordChannels && agents.mapDiscordChannel && agents.unmapDiscordChannel && agents.listOperatingProfiles
      && <DiscordSettings {...common} /> },
    { id: 'telegram', title: t.gatewaySettings.telegram.title, icon: <TelegramMark />, hint: copy.telegram, panel: agents.telegramOverview && agents.configureTelegram
      && agents.mapTelegramChat && agents.unmapTelegramChat && agents.listOperatingProfiles
      && <TelegramSettings {...common} /> },
    { id: 'whatsapp', title: t.gatewaySettings.directory.whatsapp, icon: <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round">
      <path d="M3.6 17.4A10 10 0 1 1 7 20.7L2 22Z" />
      <path fill="currentColor" stroke="none" d="M7.3 6.6q.6-.5 1.8-.3l1.5 3.4-1.2 1.4q1.2 2.4 3.9 3.5l1.4-1.6 3.3 1.6c.2 2.2-1.4 3.5-3.7 2.9-4-1-7.7-5.3-8-8.2q-.2-1.5 1-2.7Z" />
    </svg>, hint: copy.whatsapp, panel: agents.whatsAppOverview && agents.configureWhatsApp
      && <WhatsAppSettings {...common} /> },
  ].filter(item => item.panel);
  const active = providers.find(item => item.id === selected) ?? providers[0];
  if (!active) return gateway;
  return <div className="gateway-settings-stack gateway-hub">
    <div role="group" aria-label={copy.label} className="gateway-providers">
      {providers.map(item => <button type="button" key={item.id} data-service={item.id} aria-pressed={item === active} onClick={() => select(item.id)}>
        <span className="gateway-service-mark" aria-hidden="true">{item.icon}</span>
        <span><strong>{item.title}</strong><span className="small muted">{item.hint}</span></span>
      </button>)}
    </div>
    <div key={JSON.stringify([active.id, revision, props.profileCatalogRevision, state.host.instanceId])}>{active.panel}</div>
    <details className="discord-advanced"><summary>{t.gatewaySettings.discord.advanced}</summary>{gateway}</details>
  </div>;
}

function GatewaySettingsContent({ t, agents, state, initialOverview, initialInbox, initialDiagnostics }: Props) {
  const g = t.gatewaySettings;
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
  const [refreshTick, setRefreshTick] = useState(0);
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
  const [runningDiagnostics, setRunningDiagnostics] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Connector form
  const [connectorProvider, setConnectorProvider] = useState<GatewayProvider>('discord');
  const [connectorAccountId, setConnectorAccountId] = useState('');
  const [connectorSecretRef, setConnectorSecretRef] = useState('');

  // Identity linking
  const [linkConnectorId, setLinkConnectorId] = useState(initialOverview?.connectors[0]?.id ?? '');
  const [extaliaPrincipalId, setExtaliaPrincipalId] = useState('');
  const [issuedChallenge, setChallenge] = useState<GatewayLinkChallengeView | null>(null);
  const [confirmAccountId, setConfirmAccountId] = useState('');
  const [externalActorId, setExternalActorId] = useState('');
  const [permissionBands, setPermissionBands] = useState<GatewayPermissionBand[]>(['read_status', 'view_reports']);

  // Route form
  const [routeConnectorId, setRouteConnectorId] = useState(initialOverview?.connectors[0]?.id ?? '');
  const [routeAccountInput, setRouteAccountInput] = useState<string | undefined>();
  const [routeChannelId, setRouteChannelId] = useState('');
  const [routeThreadId, setRouteThreadId] = useState('');
  const [routeWorkspaceId, setRouteWorkspaceId] = useState(managedWorkspaces[0]?.id ?? '');
  const [routeMode, setRouteMode] = useState<GatewayRouteMode>('explicit-only');
  const [routeAudience, setRouteAudience] = useState<GatewayAudience>('private');
  const [routeInbound, setRouteInbound] = useState(true);
  const [routeOutbound, setRouteOutbound] = useState(true);

  // Workspace Reports Inbox
  const [inboxWorkspaceId, setInboxWorkspaceId] = useState(initialInbox?.workspaceId ?? managedWorkspaces[0]?.id ?? '');

  const overview = overviewState.data;
  const diagnostics = diagnosticsState.data;
  const loadingOverview = supported && overviewState.tick !== refreshTick && !overviewState.error;
  const error = actionError ?? overviewState.error;
  const setError = setActionError;
  const setOverview = (next: GatewayOverview) => setOverviewState({ tick: refreshTick, data: next, error: null });

  // Never redirect a draft to another account or workspace after an overview refresh.
  const linkConnector = overview?.connectors.find(item => item.id === linkConnectorId);
  const routeConnector = overview?.connectors.find(item => item.id === routeConnectorId);
  const effectiveLinkConnectorId = linkConnector?.id ?? '';
  const effectiveRouteConnectorId = routeConnector?.id ?? '';
  const effectiveRouteWorkspaceId = managedWorkspaces.some(item => item.id === routeWorkspaceId)
    ? routeWorkspaceId
    : '';
  const challenge = issuedChallenge?.connectorId === effectiveLinkConnectorId ? issuedChallenge : null;
  const routeAccountId = routeConnector ? routeAccountInput ?? routeConnector.providerAccountId : '';
  const canSaveRoute = Boolean(effectiveRouteConnectorId && effectiveRouteWorkspaceId && routeAccountId.trim() && routeChannelId.trim());
  const canConfirmLink = Boolean(challenge && confirmAccountId.trim() && externalActorId.trim() && permissionBands.length);
  const effectiveInboxWorkspaceId = managedWorkspaces.some(item => item.id === inboxWorkspaceId)
    ? inboxWorkspaceId
    : managedWorkspaces[0]?.id ?? '';

  const inboxKey = effectiveInboxWorkspaceId ? `${effectiveInboxWorkspaceId}:${refreshTick}:${overview?.connectors.length ?? 0}` : '';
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
        if (next.connectors[0]) {
          setLinkConnectorId(current => current || next.connectors[0]!.id);
          setRouteConnectorId(current => current || next.connectors[0]!.id);
        }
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

  const inbox = effectiveInboxWorkspaceId && inboxState.workspaceId === effectiveInboxWorkspaceId ? inboxState.data : null;
  const inboxError = effectiveInboxWorkspaceId && inboxState.workspaceId === effectiveInboxWorkspaceId ? inboxState.error : null;
  const inboxLoading = supported && Boolean(effectiveInboxWorkspaceId) && inboxState.key !== inboxKey && !inboxError;

  async function runAction(action: (isActive: () => boolean) => Promise<void>) {
    const current = owner.current;
    if (!current.active || current.busy) return;
    current.busy = true;
    setBusy(true);
    setError(null);
    try {
      await action(() => current.active);
    } catch (failure) {
      if (current.active) setError(errorMessage(failure));
    } finally {
      current.busy = false;
      if (current.active) setBusy(false);
    }
  }

  if (!supported) {
    return (
      <section className="card settings-section" aria-labelledby={headingId}>
        <h2 id={headingId}>{g.title}</h2>
        <p className="muted">{g.unsupported}</p>
      </section>
    );
  }

  const connectors = overview?.connectors ?? [];
  const links = overview?.links ?? [];
  const routes = overview?.routes ?? [];
  const recentAudit = overview?.recentAudit ?? [];
  const connectorOptions = connectors.map(item => ({
    value: item.id,
    label: `${g.connectors.providers[item.provider as keyof typeof g.connectors.providers] ?? item.provider} · ${item.providerAccountId}`,
    description: item.id,
  }));
  const workspaceOptions = managedWorkspaces.map(item => ({
    value: item.id,
    label: item.name,
    description: item.projectLocation,
  }));

  const saveConnector = () => runAction(async isActive => {
    const next = await agents.saveGatewayConnector!({
      provider: connectorProvider,
      providerAccountId: connectorAccountId.trim(),
      secretRef: connectorSecretRef.trim(),
      status: 'connected',
    });
    if (!isActive()) return;
    setOverview(next);
    if (next.connectors[0]) {
      setLinkConnectorId(current => current || next.connectors[0]!.id);
      setRouteConnectorId(current => current || next.connectors[0]!.id);
    }
    setConnectorAccountId('');
    setConnectorSecretRef('');
  });

  const toggleConnector = (connectorId: string, nextStatus: GatewayConnectorState) => runAction(async isActive => {
    const next = await agents.setGatewayConnectorStatus!(connectorId, nextStatus);
    if (!isActive()) return;
    setOverview(next);
  });

  const resetChallenge = () => {
    setChallenge(null);
    setConfirmAccountId('');
    setExternalActorId('');
    setPermissionBands(['read_status', 'view_reports']);
  };

  const issueChallenge = () => runAction(async isActive => {
    if (!linkConnector) return;
    resetChallenge();
    const issued = await agents.issueGatewayLinkChallenge!({
      connectorId: effectiveLinkConnectorId,
      ...(extaliaPrincipalId.trim() ? { extaliaPrincipalId: extaliaPrincipalId.trim() } : {}),
    });
    if (!isActive()) return;
    setChallenge(issued);
    setConfirmAccountId(linkConnector.providerAccountId);
    const refreshed = await agents.gatewayOverview!();
    if (isActive()) setOverview(refreshed);
  });

  const confirmLink = () => runAction(async isActive => {
    if (!challenge || !canConfirmLink) return;
    const next = await agents.confirmGatewayPrincipalLink!({
      challengeId: challenge.challengeId,
      providerAccountId: confirmAccountId.trim(),
      externalActorId: externalActorId.trim(),
      permissionBands: [...permissionBands],
    });
    if (!isActive()) return;
    setOverview(next);
    resetChallenge();
  });

  const revokeLink = (linkId: string) => runAction(async isActive => {
    const next = await agents.revokeGatewayPrincipalLink!(linkId);
    if (!isActive()) return;
    setOverview(next);
  });

  const saveRoute = () => runAction(async isActive => {
    if (!canSaveRoute) return;
    const next = await agents.saveGatewayRoute!({
      connectorId: effectiveRouteConnectorId,
      providerAccountId: routeAccountId.trim(),
      channelId: routeChannelId.trim(),
      ...(routeThreadId.trim() ? { threadId: routeThreadId.trim() } : {}),
      workspaceId: effectiveRouteWorkspaceId,
      mode: routeMode,
      audience: routeAudience,
      inboundEnabled: routeInbound,
      outboundEnabled: routeOutbound,
    });
    if (!isActive()) return;
    setOverview(next);
    setRouteChannelId('');
    setRouteThreadId('');
  });

  const removeRoute = (routeId: string) => runAction(async isActive => {
    const next = await agents.deleteGatewayRoute!(routeId);
    if (!isActive()) return;
    setOverview(next);
  });

  const togglePermission = (band: GatewayPermissionBand) => {
    setPermissionBands(current =>
      current.includes(band) ? current.filter(item => item !== band) : [...current, band]);
  };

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

  const passedConformanceChecks = diagnostics?.conformance.checks.filter(check => check.passed).length ?? 0;
  const totalConformanceChecks = diagnostics?.conformance.checks.length ?? 0;

  return (
    <section className="card settings-section" aria-labelledby={headingId} aria-busy={busy || loadingOverview || undefined}>
      <div className="section-head">
        <div>
          <h2 id={headingId}>{g.title}</h2>
          <p className="muted small">{g.lead}</p>
        </div>
        <button type="button" className="button small" disabled={busy || loadingOverview} onClick={() => { setError(null); setRefreshTick(value => value + 1); }}>
          <Icon name="refresh" className={loadingOverview ? 'spin' : ''} />{g.refresh}
        </button>
      </div>

      {loadingOverview && !overview && <p className="muted small" role="status">{g.loading}</p>}
      {error && <p className="form-error" role="alert"><Icon name="alert" />{error}</p>}

      <div className="gateway-settings-stack">
        {/* 1. Connectors card */}
        <details className="gateway-subcard gateway-disclosure" aria-labelledby={`${headingId}-connectors`}>
          <summary className="gateway-disclosure-summary">
            <h3 id={`${headingId}-connectors`}>{g.connectors.title}</h3>
            <span className="muted small">{overview && connectors.length}</span>
          </summary>
          <p className="muted small">{g.connectors.lead}</p>

          {connectors.length === 0 ? (
            <p className="muted small">{g.connectors.empty}</p>
          ) : (
            <ul className="entity-list">
              {connectors.map(connector => {
                const health = connector.health ?? {
                  connectorId: connector.id,
                  provider: connector.provider,
                  connectorState: connector.status,
                  ...defaultHealthDimensions(connector.status),
                  checkedAt: connector.updatedAt,
                };
                const enabled = connector.status !== 'disabled' && connector.status !== 'revoked';
                return (
                  <li key={connector.id} className="entity">
                    <div className="entity-main">
                      <strong>{g.connectors.providers[connector.provider as keyof typeof g.connectors.providers] ?? connector.provider} · {connector.providerAccountId}</strong>
                      <span className="muted small"><code>{connector.secretRef}</code></span>
                      <div className="gateway-health-grid" aria-label={g.connectors.healthLabel}>
                        {HEALTH_DIMENSIONS.map(dimension => {
                          const entry = health[dimension];
                          const dimLabel = g.connectors.healthDimensions[dimension];
                          const statusLabel = g.connectors.healthStatuses[entry.status] ?? entry.status;
                          return (
                            <span
                              key={dimension}
                              className={`gateway-health-chip ${healthChipTone(entry)}`}
                              title={entry.detail ? `${dimLabel}: ${statusLabel} — ${entry.detail}` : `${dimLabel}: ${statusLabel}`}
                            >
                              {dimLabel}: {statusLabel}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                    <span className={`badge ${connectorStatusTone(connector.status)}`}>
                      {g.connectors.statuses[connector.status] ?? connector.status}
                    </span>
                    <div className="row-actions">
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

          <form className="gateway-form" onSubmit={event => { event.preventDefault(); void saveConnector(); }}>
            <h4>{g.connectors.addTitle}</h4>
            <div className="gateway-form-grid">
              <div className="field">
                <Select
                  label={g.connectors.provider}
                  value={connectorProvider}
                  options={PROVIDERS.map(provider => ({
                    value: provider,
                    label: g.connectors.providers[provider as keyof typeof g.connectors.providers] ?? provider,
                  }))}
                  onChange={value => setConnectorProvider(value)}
                />
              </div>
              <div className="field">
                <label htmlFor={`${headingId}-conn-account`}>{g.connectors.accountId}</label>
                <input
                  id={`${headingId}-conn-account`}
                  type="text"
                  value={connectorAccountId}
                  placeholder={g.connectors.accountIdPlaceholder}
                  disabled={busy}
                  onChange={event => setConnectorAccountId(event.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor={`${headingId}-conn-secret`}>{g.connectors.secretRef}</label>
                <input
                  id={`${headingId}-conn-secret`}
                  type="text"
                  value={connectorSecretRef}
                  placeholder={g.connectors.secretRefPlaceholder}
                  disabled={busy}
                  onChange={event => setConnectorSecretRef(event.target.value)}
                />
                <small className="muted">{g.connectors.secretRefHint}</small>
              </div>
            </div>
            <div className="actions">
              <button
                type="submit"
                className="button primary small"
                disabled={busy || !connectorAccountId.trim() || !connectorSecretRef.trim()}
              >
                {busy ? g.connectors.saving : g.connectors.save}
              </button>
            </div>
          </form>
        </details>

        {/* Gateway runtime diagnostics & watchdog */}
        <details className="gateway-subcard gateway-disclosure" aria-labelledby={`${headingId}-diagnostics`}>
          <summary className="gateway-disclosure-summary">
            <h3 id={`${headingId}-diagnostics`}>{g.diagnostics.title}</h3>
            <span className="muted small">{diagnostics && <>{passedConformanceChecks}/{totalConformanceChecks}</>}</span>
          </summary>
          <div className="gateway-subcard-head">
            <p className="muted small">{g.diagnostics.lead}</p>
            {diagnosticsSupported && (
              <button
                type="button"
                className="button small"
                disabled={busy || runningDiagnostics}
                onClick={() => void runDiagnostics()}
              >
                <Icon name="refresh" className={runningDiagnostics ? 'spin' : ''} />
                {runningDiagnostics ? g.diagnostics.running : g.diagnostics.runCheck}
              </button>
            )}
          </div>

          {diagnosticsState.error && (
            <p className="form-error" role="alert"><Icon name="alert" />{diagnosticsState.error}</p>
          )}

          {!diagnostics && !diagnosticsSupported && (
            <p className="muted small">{g.diagnostics.unavailable}</p>
          )}

          {!diagnostics && diagnosticsSupported && !diagnosticsState.error && (
            <p className="muted small" role="status">{g.diagnostics.running}</p>
          )}

          {diagnostics && (
            <div className="gateway-diagnostics-grid">
              <div className="gateway-diagnostic-item">
                <div className="gateway-diagnostic-head">
                  <strong>{g.diagnostics.watchdogTitle}</strong>
                  <span className={`badge ${watchdogStateTone(diagnostics.watchdog.state)}`}>
                    {g.diagnostics.watchdogStates[diagnostics.watchdog.state] ?? diagnostics.watchdog.state}
                  </span>
                </div>
                <span className="muted small">
                  {diagnostics.watchdog.leaseAgeMs !== undefined
                    ? `${g.diagnostics.leaseAge(diagnostics.watchdog.leaseAgeMs)} · `
                    : ''}
                  {diagnostics.watchdog.reason}
                </span>
              </div>

              <div className="gateway-diagnostic-item">
                <div className="gateway-diagnostic-head">
                  <strong>{g.diagnostics.conformanceTitle}</strong>
                  <span className={`badge ${diagnostics.conformance.passed ? 'ok' : 'error'}`}>
                    {diagnostics.conformance.passed ? g.diagnostics.conformancePassed : g.diagnostics.conformanceFailed}
                  </span>
                </div>
                <span className="muted small">
                  {g.diagnostics.conformanceSummary(
                    passedConformanceChecks,
                    totalConformanceChecks,
                    diagnostics.conformance.provider,
                  )}
                </span>
                <div className="gateway-conformance-checks">
                  {diagnostics.conformance.checks.map(check => (
                    <span
                      key={check.id}
                      className={`gateway-conformance-pill ${check.passed ? 'ok' : 'error'}`}
                      title={check.detail}
                    >
                      <span className="gateway-conformance-dot" aria-hidden="true" />
                      <code>{check.id}</code>
                    </span>
                  ))}
                </div>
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
        </details>

        {/* 2. Identity Linking card */}
        <details className="gateway-subcard gateway-disclosure" aria-labelledby={`${headingId}-linking`}>
          <summary className="gateway-disclosure-summary">
            <h3 id={`${headingId}-linking`}>{g.linking.title}</h3>
            <span className="muted small">{overview && links.length}</span>
          </summary>
          <p className="muted small">{g.linking.lead}</p>

          <div className="gateway-form-grid">
            <div className="field">
              <GatewaySelect
                t={t}
                label={g.linking.connectorLabel}
                value={effectiveLinkConnectorId}
                options={connectorOptions}
                disabled={busy || connectorOptions.length === 0}
                onChange={next => {
                  if (next === effectiveLinkConnectorId) return;
                  setLinkConnectorId(next);
                  resetChallenge();
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={`${headingId}-principal`}>{g.linking.principalLabel}</label>
              <input
                id={`${headingId}-principal`}
                type="text"
                value={extaliaPrincipalId}
                placeholder={g.linking.principalPlaceholder}
                disabled={busy}
                onChange={event => {
                  setExtaliaPrincipalId(event.target.value);
                  if (issuedChallenge) resetChallenge();
                }}
              />
            </div>
          </div>

          <div className="actions">
            <button
              type="button"
              className="button small"
              disabled={busy || !effectiveLinkConnectorId}
              onClick={() => void issueChallenge()}
            >
              <Icon name="key" />{busy ? g.linking.issuing : g.linking.issueChallenge}
            </button>
          </div>

          {challenge && (
            <div className="gateway-challenge-box" role="status">
              <div className="gateway-challenge-details">
                <strong>{g.linking.challengeCode}: <code>{challenge.code}</code></strong>
                <span className="muted small">{g.linking.challengeId}: <code>{challenge.challengeId}</code> · {g.linking.challengeExpires}: {challenge.expiresAt}</span>
              </div>
              <CopyButton text={challenge.code} label={g.linking.copyCode} />
            </div>
          )}

          {challenge && (
            <form className="gateway-form" onSubmit={event => { event.preventDefault(); void confirmLink(); }}>
              <h4>{g.linking.confirmTitle}</h4>
              <p className="muted small">{g.linking.confirmLead}</p>
              <div className="gateway-form-grid">
                <div className="field">
                  <label htmlFor={`${headingId}-confirm-account`}>{g.linking.accountId}</label>
                  <input
                    id={`${headingId}-confirm-account`}
                    type="text"
                    value={confirmAccountId}
                    placeholder={g.linking.accountIdPlaceholder}
                    disabled={busy}
                    onChange={event => setConfirmAccountId(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${headingId}-confirm-actor`}>{g.linking.externalActorId}</label>
                  <input
                    id={`${headingId}-confirm-actor`}
                    type="text"
                    value={externalActorId}
                    placeholder={g.linking.externalActorPlaceholder}
                    disabled={busy}
                    onChange={event => setExternalActorId(event.target.value)}
                  />
                </div>
              </div>

              <fieldset>
                <legend className="small">{g.linking.permissionsLabel}</legend>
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
              </fieldset>

              <div className="actions">
                <button
                  type="submit"
                  className="button primary small"
                  disabled={busy || !canConfirmLink}
                >
                  {busy ? g.linking.confirming : g.linking.confirm}
                </button>
              </div>
            </form>
          )}

          <div>
            <h4 className="small">{g.linking.linksHeading}</h4>
            {links.length === 0 ? (
              <p className="muted small">{g.linking.emptyLinks}</p>
            ) : (
              <ul className="entity-list">
                {links.map(link => (
                  <li key={link.id} className="entity">
                    <div className="entity-main">
                      <strong><code>{link.externalActorId}</code> · {link.providerAccountId}</strong>
                      <span className="muted small">{link.extaliaPrincipalId}</span>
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
                        <button
                          type="button"
                          className="button small danger"
                          disabled={busy}
                          onClick={() => void revokeLink(link.id)}
                        >
                          {g.linking.revoke}
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>

        {/* 3. Workspace Routes & ACL card */}
        <details className="gateway-subcard gateway-disclosure" aria-labelledby={`${headingId}-routes`}>
          <summary className="gateway-disclosure-summary">
            <h3 id={`${headingId}-routes`}>{g.routes.title}</h3>
            <span className="muted small">{overview && routes.length}</span>
          </summary>
          <p className="muted small">{g.routes.lead}</p>

          {routes.length === 0 ? (
            <p className="muted small">{g.routes.empty}</p>
          ) : (
            <ul className="entity-list">
              {routes.map(route => {
                const workspaceName = state.workspaces.find(item => item.id === route.workspaceId)?.name ?? route.workspaceId;
                return (
                  <li key={route.id} className="entity">
                    <div className="entity-main">
                      <strong>
                        <code>{route.channelId}</code>
                        {route.threadId ? <> · <code>{route.threadId}</code></> : null}
                        {' → '}
                        {workspaceName}
                      </strong>
                      <span className="muted small">
                        {route.providerAccountId} · {g.routes.modes[route.mode] ?? route.mode} · {g.routes.audiences[route.audience] ?? route.audience}
                      </span>
                      <div className="gateway-health-grid">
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
                      <button
                        type="button"
                        className="button small danger"
                        disabled={busy}
                        onClick={() => void removeRoute(route.id)}
                      >
                        <Icon name="trash" />{g.routes.delete}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {managedWorkspaces.length === 0 ? (
            <p className="muted small">{g.routes.noWorkspaces}</p>
          ) : (
            <form className="gateway-form" onSubmit={event => { event.preventDefault(); void saveRoute(); }}>
              <h4>{g.routes.createTitle}</h4>
              <div className="gateway-form-grid">
                <div className="field">
                  <GatewaySelect
                    t={t}
                    label={g.routes.connector}
                    value={effectiveRouteConnectorId}
                    options={connectorOptions}
                    disabled={busy || connectorOptions.length === 0}
                    onChange={next => {
                      if (next === effectiveRouteConnectorId) return;
                      setRouteConnectorId(next);
                      setRouteAccountInput(undefined);
                      setRouteChannelId('');
                      setRouteThreadId('');
                      setRouteMode('explicit-only');
                      setRouteAudience('private');
                    }}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${headingId}-route-account`}>{g.routes.accountId}</label>
                  <input
                    id={`${headingId}-route-account`}
                    type="text"
                    value={routeAccountId}
                    placeholder={g.connectors.accountIdPlaceholder}
                    disabled={busy || !effectiveRouteConnectorId}
                    onChange={event => {
                      setRouteAccountInput(event.target.value);
                      setRouteChannelId('');
                      setRouteThreadId('');
                    }}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${headingId}-route-channel`}>{g.routes.channelId}</label>
                  <input
                    id={`${headingId}-route-channel`}
                    type="text"
                    value={routeChannelId}
                    placeholder={g.routes.channelIdPlaceholder}
                    disabled={busy || !routeAccountId.trim()}
                    onChange={event => {
                      setRouteChannelId(event.target.value);
                      setRouteThreadId('');
                    }}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${headingId}-route-thread`}>{g.routes.threadId}</label>
                  <input
                    id={`${headingId}-route-thread`}
                    type="text"
                    value={routeThreadId}
                    placeholder={g.routes.threadIdPlaceholder}
                    disabled={busy || !routeChannelId.trim()}
                    onChange={event => setRouteThreadId(event.target.value)}
                  />
                </div>
                <div className="field">
                  <GatewaySelect
                    t={t}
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
                  disabled={busy || !canSaveRoute}
                >
                  {busy ? g.routes.saving : g.routes.save}
                </button>
              </div>
            </form>
          )}
        </details>

        {/* 4. Workspace Reports Inbox card */}
        <details className="gateway-subcard gateway-disclosure" aria-labelledby={`${headingId}-inbox`}>
          <summary className="gateway-disclosure-summary">
            <h3 id={`${headingId}-inbox`}>{g.inbox.title}</h3>
            <span className="muted small">{inbox && !inboxLoading && inbox.reports.length}</span>
          </summary>
          <p className="muted small">{g.inbox.lead}</p>

          <p className="note small"><Icon name="shield" />{g.inbox.candidateSeparationNote}</p>

          {managedWorkspaces.length === 0 ? (
            <p className="muted small">{g.inbox.noWorkspaces}</p>
          ) : (
            <>
              <div className="gateway-form-grid">
                <div className="field">
                  <GatewaySelect
                    t={t}
                    label={g.inbox.workspaceLabel}
                    value={effectiveInboxWorkspaceId}
                    options={workspaceOptions}
                    onChange={setInboxWorkspaceId}
                  />
                </div>
              </div>
              {inboxLoading && <p className="muted small" role="status">{g.inbox.loading}</p>}
              {inboxError && <p className="form-error" role="alert"><Icon name="alert" />{inboxError}</p>}
              {inbox && !inboxLoading && (
                <>
                  <p className="muted small">{g.inbox.projectionsCount(inbox.projections.length)}</p>
                  {inbox.reports.length === 0 ? (
                    <p className="muted small">{g.inbox.empty}</p>
                  ) : (
                    <div className="gateway-reports-list">
                      {inbox.reports.map(report => (
                        <ChatSystemReportCard key={report.id} t={t} report={report} variant="inbox" />
                      ))}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </details>

        {/* 5. Audit Log */}
        <details className="gateway-subcard gateway-disclosure">
          <summary className="gateway-disclosure-summary">
            <h3>{g.audit.title}</h3>
            <span className="muted small">{g.audit.count(recentAudit.length)}</span>
          </summary>
          {recentAudit.length === 0 ? (
            <p className="muted small">{g.audit.empty}</p>
          ) : (
            <ul className="gateway-audit-list">
              {recentAudit.map(entry => (
                <li key={entry.sequence} className="gateway-audit-entry">
                  <div className="gateway-audit-meta">
                    <strong>#{entry.sequence} · {entry.action}</strong>
                    <span className="badge subtle">{entry.outcome}</span>
                    <span className="muted small">{entry.actor} → <code>{entry.resource}</code></span>
                    <span className="muted small">{entry.at}</span>
                  </div>
                  {entry.reason && <span className="muted small">{g.audit.reason}: {entry.reason}</span>}
                </li>
              ))}
            </ul>
          )}
        </details>
      </div>
    </section>
  );
}
