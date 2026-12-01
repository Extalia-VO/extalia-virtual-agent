import { PORTABLE_SESSION_FORMAT, previewImport } from '@extalia/core';
import type { ConnectService, ServiceRunCommand } from '@extalia/host';
import { DATA_DIRECTORY_OVERRIDE, legacyDataDirectories, resolveDataDirectory } from '@extalia/platform';
import { PROTOCOL_VERSION, parseEvent, parseEventLines, type ParseResult } from '@extalia/protocol';
import { runBridgeClients } from './bridgeClients';
import { runConnect, runConnections, runDisconnect, runMcp, runReply } from './connect';
import { runCodexPermissions } from './codexPermissions';
import { runEngineCommand } from './engineIdentity';
import { runGateway, type GatewayStartOptions } from './gateway';
import { runInbox } from './inbox';
import { runMissionAuthority } from './missionAuthority';
import { runService } from './service';
import { runSnapshot } from './snapshot';
import type { StartOptions } from './start';

export type { StartOptions } from './start';
export interface UpdateOptions { check: boolean }

/** Everything the CLI touches on the host, injected so commands are testable. */
export interface CliHost {
  version: string;
  out(line: string): void;
  err(line: string): void;
  readFile(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
  platform: string;
  arch: string;
  nodeVersion: string;
  env: Readonly<Record<string, string | undefined>>;
  homeDirectory: string;
  /** Run the local Bridge until it stops; resolves to the exit code. */
  start(options: StartOptions): Promise<number>;
  /** Run only the headless Gateway host (without Web UI / Browser); resolves to the exit code. */
  startGateway?(options: GatewayStartOptions): Promise<number>;
  update(options: UpdateOptions): Promise<number>;
  connectService?(): Promise<ConnectService>;
  prompt?(question: string): Promise<boolean>;
  mcpInput?: NodeJS.ReadableStream;
  binPath?: string;
  serviceExecutablePath?: string;
  serviceRunCommand?: ServiceRunCommand;
  serviceUid?: number;
  serviceNow?: () => Date;
  serviceIsProcessAlive?: (pid: number) => boolean;
  serviceUptimeSeconds?: () => number;
}

export const DEFAULT_PORT = 4310;

const HELP = `Usage: extalia [command] [options]

Commands:
  start               Start the local Bridge and open Extalia in your browser
                      (the default command)
    --port <number>     Port on 127.0.0.1 (default ${DEFAULT_PORT})
    --no-open           Do not open a browser
    --no-update-check   Skip the update check (or set EXTALIA_NO_UPDATE_CHECK=1)
  service <action>    Manage the single-owner headless OS service (install, uninstall, status, start, stop)
    --dry-run           Preview OS service changes without writing (install/uninstall)
    --yes, -y           Apply without asking for confirmation (install/uninstall)
    --port <number>     Loopback Bridge port on 127.0.0.1 (install)
    --gateway-only      Run standalone gateways only without Web UI HTTP server (install)
    --json              Output machine-readable JSON (status)
  gateway <action>    Run or inspect standalone gateways without launching the desktop/browser app
    start [--data-dir] [--quiet]  Run only Discord, Telegram, and WhatsApp gateways headlessly
    status [--data-dir] [--json]  Show gateway connectors, host lock, and auto-start service state
  bridge <action>     Manage scoped Bridge client grants (clients, pair, revoke)
    clients [--json]  List paired scoped Bridge clients
    pair              Issue/confirm a scoped client token (--name, --scopes, --url, --token)
    revoke <id>       Revoke a scoped Bridge client (--yes, --dry-run, optional --url/--token)
  connect <app>       Connect an agent app (codex, claude, gemini, antigravity, hermes)
    --dry-run           Preview configuration changes without writing
    --yes, -y           Apply changes without asking for confirmation
    --port <number>     Hook endpoint port
    --rotate            Rotate the local hook ingest token
    --trust             Approve Extalia hooks in Codex via codex app-server
  connect codex-permission --session <UUID> [--codex-home <absolute path>]
    --dry-run           Review a synchronous permission hook (default; no writes)
    --apply <revision>  Apply that exact reviewed configuration revision
    --undo              Review removal; add --apply <revision> to confirm
  disconnect <app>    Remove Extalia hooks from an agent app
  connections         Show hook connection status for all agent apps
    --recover           Review an interrupted connect or disconnect (preview only)
    --rollback          With --recover: restore the files to their state before it
    --keep              With --recover: keep the current files and forget the record
    --yes, -y           With --recover --rollback|--keep: confirm without asking
  mcp                 Run the stdio MCP server (reports and cooperative await_reply)
  reply               Wait for a reply through the original calling tool
    --url <url> --token <secret> [--question <text>]
  inbox               Poll a manually paired external-agent inbox (no automatic retry)
    --url <url> --token <secret> [--ack <message ID>] [--wait-ms <0..25000>]
  snapshot <action>   Manage owned-data snapshots (<export|verify|preview-restore|restore|backups|rollback>)
    export            Export owned data (--sections, --workspace, --session, --mission, --out, --force, --url, --token, --data-dir, --json)
    verify <file>     Verify snapshot checksums and secret-free integrity offline (--json)
    preview-restore <file>  Dry-run restore preview without modifying state (--url, --token, --data-dir, --json)
    restore <file>    Apply snapshot restore with pre-restore backup (--on-collision, --yes, --url, --token, --data-dir, --json)
    backups           List pre-restore backups (--url, --token, --data-dir, --json)
    rollback <id>     Roll back to a pre-restore backup (--yes, --url, --token, --data-dir, --json)
  mission <action>    Reconcile mission recovery and inspect evidence or waivers
    reconcile-preview Preview reviewed terminal reconciliation (--session, --mission, --url, --token, --data-dir, --json)
    reconcile-commit  Commit reviewed terminal reconciliation (--session, --mission, --digest, --decision, --actor, --reason, [--key], --url, --token, --data-dir, --json)
    evidence          Inspect task evidence and acceptance gates (--session, --mission, --url, --token, --data-dir, --json)
    waive             Grant an expiring task acceptance waiver (--session, --mission, --task, --digest, --actor, --reason, --policy-version, [--scope], [--ttl-ms], --url, --token, --data-dir, --json)
    revoke-waiver     Revoke an active task waiver (--session, --mission, --waiver, --url, --token, --data-dir, --json)
  engine <action>     Inspect and switch profile-bound workspace engines
    status            List workspace engine identities and availability ([--workspace], --url, --token, --data-dir, --json)
    preview-switch    Preview a workspace engine switch (--workspace, --target, --url, --token, --data-dir, --json)
    switch            Commit a reviewed workspace engine switch (--workspace, --target, --generation, --digest, --actor, --reason, [--key], --url, --token, --data-dir, --json)
    verify            Verify an expected workspace engine generation (--workspace, --generation, [--profile], --url, --token, --data-dir, --json)
  update              Install the latest version from npm
    --check             Only report whether a newer version exists
  doctor              Show versions, platform and the user-data location
  validate <file>     Validate Extalia Protocol events (.jsonl, or a JSON array)
                      or Extalia portable sessions (${PORTABLE_SESSION_FORMAT})
  version             Print the CLI version
  help                Show this help`;

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost']);

function disabled(value: string | undefined): boolean {
  return ['1', 'true', 'yes'].includes(value?.trim().toLowerCase() ?? '');
}

/** Parse `start` options; returns an error message for invalid input. */
export function parseStartArgs(args: readonly string[], env: Readonly<Record<string, string | undefined>>): StartOptions | string {
  const options: StartOptions = { port: DEFAULT_PORT, open: true, updateCheck: !disabled(env.EXTALIA_NO_UPDATE_CHECK) };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    const equals = arg.indexOf('=');
    const flag = equals > 0 ? arg.slice(0, equals) : arg;
    const value = () => (equals > 0 ? arg.slice(equals + 1) : args[++index]);
    if (flag === '--no-open' && equals < 0) options.open = false;
    else if (flag === '--no-update-check' && equals < 0) options.updateCheck = false;
    else if (flag === '--port') {
      const port = value() ?? '';
      if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) return `--port needs a number from 0 to 65535 (got "${port}").`;
      options.port = Number(port);
    } else if (flag === '--host') {
      // Accepted for clarity only: the Bridge never listens beyond this computer.
      const host = value() ?? '';
      if (!LOOPBACK_NAMES.has(host.toLowerCase())) return `--host must be 127.0.0.1 or localhost; the Bridge only listens on this computer (got "${host}").`;
    } else return `Unknown option: ${arg}`;
  }
  return options;
}

async function start(host: CliHost, args: readonly string[]): Promise<number> {
  const options = parseStartArgs(args, host.env);
  if (typeof options === 'string') { host.err(`start: ${options}\n\n${HELP}`); return 2; }
  return host.start(options);
}

async function update(host: CliHost, args: readonly string[]): Promise<number> {
  const unknown = args.find(arg => arg !== '--check');
  if (unknown !== undefined) { host.err(`update: unknown option ${unknown}\n\n${HELP}`); return 2; }
  return host.update({ check: args.includes('--check') });
}

const MIN_NODE = [22, 13] as const;
const NODE_REQUIREMENT = '22.13 or newer; Node 23 needs 23.4+';

function nodeSupported(version: string): boolean {
  const [major = 0, minor = 0] = version.replace(/^v/, '').split('.').map(Number);
  return major > 23 || (major === 23 && minor >= 4) || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

async function doctor(host: CliHost): Promise<number> {
  const dataDirectory = resolveDataDirectory({ platform: host.platform, env: host.env, homeDirectory: host.homeDirectory });
  const nodeOk = nodeSupported(host.nodeVersion);
  host.out(`Extalia CLI       ${host.version}`);
  host.out(`Protocol          ${PROTOCOL_VERSION}`);
  host.out(`Node.js           ${host.nodeVersion}${nodeOk ? '' : `  (requires ${NODE_REQUIREMENT})`}`);
  host.out(`Platform          ${host.platform} ${host.arch}`);
  host.out(`User data         ${dataDirectory}${(await host.exists(dataDirectory)) ? '' : '  (not created yet)'}`);
  // Versions up to 0.0.20 kept data in the system's application-data folder; it is copied once, never removed.
  if (!host.env[DATA_DIRECTORY_OVERRIDE]?.trim()) {
    let migratedAt: string | undefined;
    const sep = host.platform === 'win32' ? '\\' : '/';
    try { migratedAt = (JSON.parse(await host.readFile([dataDirectory, 'state', 'migrated-from.json'].join(sep))) as { at?: unknown }).at as string | undefined; } catch { /* not migrated */ }
    for (const legacy of legacyDataDirectories({ platform: host.platform, env: host.env, homeDirectory: host.homeDirectory })) {
      if (!(await host.exists(legacy))) continue;
      host.out(`Previous data     ${legacy}  (${typeof migratedAt === 'string' ? `copied on ${migratedAt}; safe to remove after checking` : 'copied into the folder above when Extalia next starts'})`);
      break;
    }
  }
  return nodeOk ? 0 : 1;
}

function report(host: CliHost, label: string, result: ParseResult): boolean {
  if (result.ok) return true;
  host.err(`${label}: ${result.code}: ${result.errors.join(' ')}`);
  return false;
}

async function validate(host: CliHost, file: string | undefined): Promise<number> {
  if (!file) { host.err('validate: missing file. Usage: extalia validate <file>'); return 2; }
  let content: string;
  try { content = await host.readFile(file); }
  catch (error) { host.err(`validate: cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`); return 2; }

  const trimmed = content.trim();
  // A whole-file JSON value is a single item or an array; anything else is read as JSON Lines.
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { parsed = undefined; }

  const items = parsed === undefined ? undefined : Array.isArray(parsed) ? parsed : [parsed];
  const looksLikeSessions = items?.some(item => typeof item === 'object' && item !== null && (item as { format?: unknown }).format === PORTABLE_SESSION_FORMAT);
  if (looksLikeSessions) {
    const preview = previewImport(trimmed);
    if (preview.rejectionReason) { host.err(`Invalid portable sessions: ${preview.rejectionReason}`); return 1; }
    const redactions = preview.results.reduce((sum, entry) => sum + entry.redactions, 0);
    host.out(`${preview.results.length} portable session(s) valid${redactions ? `; ${redactions} likely credential(s) would be redacted on import` : ''}.`);
    return 0;
  }

  const results = items
    ? items.map((item, index) => ({ label: `item ${index + 1}`, result: parseEvent(item) }))
    : parseEventLines(content).map(entry => ({ label: `line ${entry.line}`, result: entry.result }));
  if (!results.length) { host.err('validate: no events found.'); return 1; }
  const valid = results.filter(entry => report(host, entry.label, entry.result)).length;
  host.out(`${valid} of ${results.length} event(s) valid (${PROTOCOL_VERSION}).`);
  return valid === results.length ? 0 : 1;
}

/** Run a command and return the process exit code. */
export async function run(args: readonly string[], host: CliHost): Promise<number> {
  const [command, ...rest] = args;
  // `extalia` and `extalia --port 4400` start the Bridge.
  if (command === undefined || (command.startsWith('-') && !['-h', '--help', '-v', '--version'].includes(command))) return start(host, args);
  switch (command) {
    case 'start':
      return start(host, rest);
    case 'service':
      return runService(host, rest);
    case 'gateway':
      return runGateway(host, rest);
    case 'bridge':
      return runBridgeClients(host, rest);
    case 'connect':
      return rest[0] === 'codex-permission' ? runCodexPermissions(host, rest.slice(1)) : runConnect(host, rest);
    case 'disconnect':
      return runDisconnect(host, rest);
    case 'connections':
      return runConnections(host, rest);
    case 'mcp':
      return runMcp(host, rest);
    case 'reply':
      return runReply(host, rest);
    case 'inbox':
      return runInbox(host, rest);
    case 'snapshot':
      return runSnapshot(rest, host);
    case 'mission':
      return runMissionAuthority(rest, host);
    case 'engine':
      return runEngineCommand(host, rest);
    case 'update':
      return update(host, rest);
    case 'help':
    case '--help':
    case '-h':
      host.out(HELP);
      return 0;
    case 'version':
    case '--version':
    case '-v':
      host.out(host.version);
      return 0;
    case 'doctor':
      return doctor(host);
    case 'validate':
      return validate(host, rest[0]);
    default:
      host.err(`Unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}
