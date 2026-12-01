import path from 'node:path';
import {
  type AgentHostOptions,
  type AgentHostRuntime,
  GatewayStore,
  HostLockedError,
  inspectServiceStatus,
  SERVICE_UNDO_COMMAND,
  type ServiceStatusReport,
} from '@extalia/host';
import { resolveDataDirectory } from '@extalia/platform';
import type { CliHost } from './cli';
import { FORWARDED_SIGNALS, type SignalSource } from './relaunch';

const GATEWAY_USAGE = `Usage: extalia gateway <subcommand> [options]

Subcommands:
  start [--data-dir <path>] [--quiet]   Start only the headless gateway host (no browser or desktop UI)
  status [--data-dir <path>] [--json]   Inspect standalone gateway connectors, routes, and OS service status`;

export interface GatewayStartOptions {
  dataDirectory?: string;
  quiet: boolean;
}

export type ParsedGatewayArgs =
  | { action: 'start'; dataDirectory?: string; quiet: boolean }
  | { action: 'status'; dataDirectory?: string; json: boolean };

export interface GatewayStartDeps {
  version: string;
  out(line: string): void;
  err(line: string): void;
  env: Readonly<Record<string, string | undefined>>;
  dataDirectory: string;
  createAgentHost(options: AgentHostOptions): Promise<AgentHostRuntime>;
  daemonBinary?: NonNullable<AgentHostOptions['daemon']>['binary'];
  cliResumeArchiveReader?: string;
  signals: SignalSource;
  shutdownTimeoutMs?: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const withTimeout = (promise: Promise<unknown>, ms: number) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  void promise.catch(() => undefined).finally(() => {
    clearTimeout(timer);
    resolve();
  });
});

export function parseGatewayArgs(args: readonly string[]): ParsedGatewayArgs | string {
  const [subcommand, ...rest] = args;
  if (subcommand === 'start') {
    let dataDirectory: string | undefined;
    let quiet = false;
    for (let index = 0; index < rest.length; index++) {
      const arg = rest[index] as string;
      const equals = arg.indexOf('=');
      const flag = equals > 0 ? arg.slice(0, equals) : arg;
      const value = () => (equals > 0 ? arg.slice(equals + 1) : rest[++index]);
      if (flag === '--quiet' && equals < 0) quiet = true;
      else if (flag === '--data-dir') {
        const raw = (value() ?? '').trim();
        if (!raw) return '--data-dir requires a path.';
        dataDirectory = path.resolve(raw);
      } else {
        return `Unknown option for gateway start: ${arg}`;
      }
    }
    return { action: 'start', quiet, ...(dataDirectory ? { dataDirectory } : {}) };
  }

  if (subcommand === 'status') {
    let dataDirectory: string | undefined;
    let json = false;
    for (let index = 0; index < rest.length; index++) {
      const arg = rest[index] as string;
      const equals = arg.indexOf('=');
      const flag = equals > 0 ? arg.slice(0, equals) : arg;
      const value = () => (equals > 0 ? arg.slice(equals + 1) : rest[++index]);
      if (flag === '--json' && equals < 0) json = true;
      else if (flag === '--data-dir') {
        const raw = (value() ?? '').trim();
        if (!raw) return '--data-dir requires a path.';
        dataDirectory = path.resolve(raw);
      } else {
        return `Unknown option for gateway status: ${arg}`;
      }
    }
    return { action: 'status', json, ...(dataDirectory ? { dataDirectory } : {}) };
  }

  return GATEWAY_USAGE;
}

/**
 * Start ONLY the headless Agent Host with enabled Discord, Telegram, and WhatsApp
 * gateways, schedules, and orchestration — without launching the Web UI server,
 * browser tab, or Desktop window. Holds the single-owner `state/host.lock`.
 */
export async function startStandaloneGateway(
  options: GatewayStartOptions,
  deps: GatewayStartDeps,
): Promise<number> {
  const resolvedDataDir = options.dataDirectory
    ? path.resolve(options.dataDirectory)
    : path.resolve(deps.dataDirectory);

  let runtime: AgentHostRuntime;
  try {
    runtime = await deps.createAgentHost({
      kind: 'bridge',
      version: deps.version,
      dataDirectory: resolvedDataDir,
      env: deps.env,
      commandSandbox: 'probe',
      ...(deps.cliResumeArchiveReader ? { cliResumeArchiveReader: deps.cliResumeArchiveReader } : {}),
      ...(deps.daemonBinary ? { daemon: { binary: deps.daemonBinary } } : {}),
    });
  } catch (error) {
    if (error instanceof HostLockedError) {
      deps.err(error.message);
      return 1;
    }
    deps.err(`Could not start standalone gateway host: ${errorText(error)}`);
    return 1;
  }

  const shutdownTimeout = deps.shutdownTimeoutMs ?? 5000;
  let closingPromise: Promise<void> | undefined;
  const closeOnce = () => closingPromise ??= withTimeout(runtime.close(), shutdownTimeout);

  let stopRequested = false;
  let onStopSignal: (() => void) | undefined;
  const onSignal = () => {
    stopRequested = true;
    onStopSignal?.();
  };
  for (const signal of FORWARDED_SIGNALS) {
    deps.signals.on(signal, onSignal);
  }
  const releaseSignals = () => {
    for (const signal of FORWARDED_SIGNALS) {
      deps.signals.off(signal, onSignal);
    }
  };

  let overview = await runtime.host.gatewayOverview?.().catch(() => undefined);
  const needsSettle = () => Boolean(
    overview?.connectors.some(
      c => c.credentialStored
        && (c.status === 'connected' || c.status === 'degraded')
        && c.liveState?.state === 'connecting',
    ),
  );
  if (needsSettle() && !stopRequested) {
    const settleDeadline = Date.now() + 1500;
    while (!stopRequested && needsSettle() && Date.now() < settleDeadline) {
      await new Promise(resolve => setTimeout(resolve, 150));
      if (stopRequested) break;
      overview = await runtime.host.gatewayOverview?.().catch(() => overview);
    }
  }

  if (stopRequested) {
    await closeOnce();
    releaseSignals();
    return 0;
  }

  if (!options.quiet) {
    deps.out(`Extalia Gateway ${deps.version} running in standalone mode (no app/browser UI).`);
    deps.out(`EXTALIA_HOME: ${resolvedDataDir}`);
    const connectors = overview?.connectors ?? [];
    if (connectors.length === 0) {
      deps.out('No gateway connectors configured yet. Configure them in the Extalia Gateway page first.');
    } else {
      for (const item of connectors) {
        const cred = item.credentialStored ? 'stored' : 'missing';
        const live = item.liveState?.state ?? 'idle';
        deps.out(`  [${item.provider}] ${item.providerAccountId} — status=${item.status} live=${live} credential=${cred}`);
      }
      const activeCount = connectors.filter(c => (c.status === 'connected' || c.status === 'degraded') && c.credentialStored).length;
      if (activeCount === 0) {
        deps.out('No enabled gateway connectors have stored credentials yet.');
      }
    }
    deps.out('Press Ctrl+C to stop.');
  }

  return await new Promise<number>(resolve => {
    let stopping = false;
    onStopSignal = () => {
      if (stopping) return;
      stopping = true;
      if (!options.quiet) deps.out('Stopping Extalia Gateway…');
      void closeOnce().then(() => {
        releaseSignals();
        resolve(0);
      });
    };
  });
}

export async function runGateway(host: CliHost, args: readonly string[]): Promise<number> {
  const parsed = parseGatewayArgs(args);
  if (typeof parsed === 'string') {
    host.err(`gateway: ${parsed}`);
    return 2;
  }

  const dataDirectory = parsed.dataDirectory ?? resolveDataDirectory({
    platform: host.platform,
    env: host.env,
    homeDirectory: host.homeDirectory,
  });

  if (parsed.action === 'start') {
    if (!host.startGateway) {
      host.err('gateway start is unavailable in this host.');
      return 1;
    }
    return await host.startGateway({
      dataDirectory,
      quiet: parsed.quiet,
    });
  }

  const serviceStatus: ServiceStatusReport = await inspectServiceStatus({
    platform: host.platform,
    homeDirectory: host.homeDirectory,
    dataDirectory,
    env: host.env,
    ...(host.serviceRunCommand ? { runCommand: host.serviceRunCommand } : {}),
    ...(host.serviceUid !== undefined ? { uid: host.serviceUid } : {}),
    ...(host.serviceNow ? { now: host.serviceNow } : {}),
    ...(host.serviceIsProcessAlive ? { isProcessAlive: host.serviceIsProcessAlive } : {}),
    ...(host.serviceUptimeSeconds ? { uptimeSeconds: host.serviceUptimeSeconds } : {}),
  });

  const gatewayDbPath = path.join(dataDirectory, 'state', 'gateway.sqlite');
  let connectors: Array<{
    id: string;
    provider: string;
    providerAccountId: string;
    status: string;
  }> = [];
  let routeCount = 0;
  let activeLinkCount = 0;

  if (await host.exists(gatewayDbPath)) {
    const store = await GatewayStore.open(gatewayDbPath);
    try {
      connectors = store.listConnectors().map(item => ({
        id: item.id,
        provider: item.provider,
        providerAccountId: item.providerAccountId,
        status: item.status,
      }));
      routeCount = (store.database.prepare("SELECT COUNT(*) AS count FROM gateway_routes WHERE state = 'active'").get() as { count?: number })?.count ?? 0;
      activeLinkCount = (store.database.prepare("SELECT COUNT(*) AS count FROM gateway_principal_links WHERE state = 'active'").get() as { count?: number })?.count ?? 0;
    } finally {
      store.close();
    }
  }

  if (parsed.json) {
    host.out(JSON.stringify({
      dataDirectory,
      service: serviceStatus,
      connectors,
      activeRoutes: routeCount,
      activeLinks: activeLinkCount,
      commands: {
        standalone: 'extalia gateway start',
        installGatewayService: 'extalia service install --gateway-only',
        installBridgeService: 'extalia service install',
        uninstallService: SERVICE_UNDO_COMMAND,
      },
    }, null, 2));
    return 0;
  }

  host.out(`EXTALIA_HOME      ${dataDirectory}`);
  host.out(`OS service        ${serviceStatus.installed ? `${serviceStatus.osService.state} (${serviceStatus.mode})` : 'not-installed'}`);
  host.out(`Host lock         ${serviceStatus.lock.state}${serviceStatus.lock.ownerPid ? ` (${serviceStatus.lock.ownerKind}, pid ${serviceStatus.lock.ownerPid})` : ''}`);
  host.out(`Connectors        ${connectors.length} (${activeLinkCount} linked account(s), ${routeCount} active route(s))`);
  for (const connector of connectors) {
    host.out(`  - [${connector.provider}] ${connector.providerAccountId} (${connector.status})`);
  }
  host.out('Standalone run    extalia gateway start');
  host.out('Auto-start setup  extalia service install --gateway-only');
  return 0;
}
