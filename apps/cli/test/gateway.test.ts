import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GatewayStore, HostLockedError, type AgentHostRuntime } from '@extalia/host';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run, type CliHost } from '../src/cli';
import { parseGatewayArgs, startStandaloneGateway } from '../src/gateway';
import type { SignalSource } from '../src/relaunch';

async function exists(file: string): Promise<boolean> {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

describe('extalia gateway standalone CLI', () => {
  let root: string;
  let homeDirectory: string;
  let extaliaHome: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'extalia-cli-gateway-'));
    homeDirectory = path.join(root, 'home');
    extaliaHome = path.join(root, 'extalia-home');
    await mkdir(homeDirectory, { recursive: true });
    await mkdir(extaliaHome, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function makeCliHost(overrides: Partial<CliHost> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const value: CliHost = {
      version: '0.0.0-test',
      out: line => out.push(line),
      err: line => err.push(line),
      readFile: file => readFile(file, 'utf8'),
      exists,
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v24.1.0',
      env: { EXTALIA_HOME: extaliaHome },
      homeDirectory,
      serviceRunCommand: async (_cmd, args) => {
        if (args.includes('is-active')) return { code: 0, stdout: 'inactive\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
      serviceUid: 1000,
      serviceNow: () => new Date('2026-11-30T12:00:00.000Z'),
      serviceUptimeSeconds: () => 3600,
      start: async () => 0,
      startGateway: async () => 0,
      update: async () => 0,
      ...overrides,
    };
    return { value, out, err };
  }

  it('parses gateway start and status arguments and rejects invalid options', () => {
    expect(parseGatewayArgs(['start', '--quiet', '--data-dir', '/tmp/extalia-custom'])).toEqual({
      action: 'start',
      quiet: true,
      dataDirectory: path.resolve('/tmp/extalia-custom'),
    });
    expect(parseGatewayArgs(['status', '--json'])).toEqual({
      action: 'status',
      json: true,
    });
    expect(typeof parseGatewayArgs([])).toBe('string');
    expect(typeof parseGatewayArgs(['start', '--unknown'])).toBe('string');
    expect(typeof parseGatewayArgs(['status', '--port', '4310'])).toBe('string');
  });

  it('starts standalone gateway host without Web UI/browser and shuts down cleanly on SIGINT', async () => {
    const emitter = new EventEmitter();
    const signals: SignalSource = {
      on: (event, listener) => { emitter.on(event, listener); },
      off: (event, listener) => { emitter.off(event, listener); },
    };
    const out: string[] = [];
    const err: string[] = [];
    let closed = false;
    let createOpts: Record<string, unknown> | undefined;

    const fakeRuntime: AgentHostRuntime = {
      host: {
        gatewayOverview: async () => ({
          connectors: [
            {
              id: 'gw-dc-1',
              provider: 'discord',
              providerAccountId: 'guild-demo-001',
              secretRef: 'keychain:extalia-gateway-discord-1',
              status: 'connected',
              policyVersion: 1,
              capabilityRevision: 1,
              createdAt: '2026-11-30T12:00:00.000Z',
              updatedAt: '2026-11-30T12:00:00.000Z',
              credentialStored: true,
              liveState: { state: 'connected', botTag: 'extalia-bot' },
            },
          ],
          routes: [],
          links: [],
          recentAudit: [],
        }),
      } as unknown as AgentHostRuntime['host'],
      isBusy: () => false,
      onIdle: () => () => undefined,
      close: async () => { closed = true; },
    };

    const runPromise = startStandaloneGateway(
      { quiet: false },
      {
        version: '0.0.0-test',
        out: line => out.push(line),
        err: line => err.push(line),
        env: { EXTALIA_HOME: extaliaHome },
        dataDirectory: extaliaHome,
        createAgentHost: async opts => {
          createOpts = opts as unknown as Record<string, unknown>;
          return fakeRuntime;
        },
        signals,
      },
    );

    // Allow host creation + banner output to settle before signaling shutdown.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(createOpts?.kind).toBe('bridge');
    expect(createOpts?.dataDirectory).toBe(path.resolve(extaliaHome));
    expect(out.join('\n')).toContain('standalone mode (no app/browser UI)');
    expect(out.join('\n')).toContain('[discord] guild-demo-001');

    emitter.emit('SIGINT');
    const code = await runPromise;
    expect(code).toBe(0);
    expect(closed).toBe(true);
  });

  it('waits briefly for connecting gateways to settle before printing standalone banner', async () => {
    const emitter = new EventEmitter();
    const out: string[] = [];
    let pollCount = 0;
    const runtime: AgentHostRuntime = {
      host: {
        gatewayOverview: async () => {
          pollCount += 1;
          return {
            connectors: [
              {
                id: 'gw-wa-1',
                provider: 'whatsapp',
                providerAccountId: 'phone-demo-001',
                secretRef: 'keychain:extalia-gateway-whatsapp-1',
                status: 'connected',
                policyVersion: 1,
                capabilityRevision: 1,
                createdAt: '2026-11-30T12:00:00.000Z',
                updatedAt: '2026-11-30T12:00:00.000Z',
                credentialStored: true,
                liveState: { state: pollCount >= 2 ? 'connected' : 'connecting' },
              },
            ],
            routes: [],
            links: [],
            recentAudit: [],
          };
        },
      } as unknown as AgentHostRuntime['host'],
      isBusy: () => false,
      onIdle: () => () => undefined,
      close: async () => undefined,
    };

    const runPromise = startStandaloneGateway(
      { quiet: false },
      {
        version: '0.0.0-test',
        out: line => out.push(line),
        err: () => undefined,
        env: { EXTALIA_HOME: extaliaHome },
        dataDirectory: extaliaHome,
        createAgentHost: async () => runtime,
        signals: {
          on: (event, listener) => { emitter.on(event, listener); },
          off: (event, listener) => { emitter.off(event, listener); },
        },
      },
    );

    await new Promise(resolve => setTimeout(resolve, 260));
    expect(pollCount).toBeGreaterThanOrEqual(2);
    expect(out.join('\n')).toContain('[whatsapp] phone-demo-001 — status=connected live=connected credential=stored');

    emitter.emit('SIGINT');
    expect(await runPromise).toBe(0);
  });

  it('exits with code 1 when another Extalia host holds single-owner lock', async () => {
    const emitter = new EventEmitter();
    const err: string[] = [];
    const code = await startStandaloneGateway(
      { quiet: false },
      {
        version: '0.0.0-test',
        out: () => undefined,
        err: line => err.push(line),
        env: { EXTALIA_HOME: extaliaHome },
        dataDirectory: extaliaHome,
        createAgentHost: async () => {
          throw new HostLockedError('desktop', 12345, path.join(extaliaHome, 'state', 'host.lock'));
        },
        signals: {
          on: (event, listener) => { emitter.on(event, listener); },
          off: (event, listener) => { emitter.off(event, listener); },
        },
      },
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('already running');
  });

  it('reports gateway status --json offline from local store without starting a host', async () => {
    const stateDir = path.join(extaliaHome, 'state');
    await mkdir(stateDir, { recursive: true });
    const dbPath = path.join(stateDir, 'gateway.sqlite');
    const store = await GatewayStore.open(dbPath);
    try {
      store.upsertConnector({
        id: 'gw-tg-1',
        provider: 'telegram',
        providerAccountId: 'tg-main',
        secretRef: 'keychain:extalia-gateway-telegram-1',
        status: 'connected',
        now: '2026-11-30T12:00:00.000Z',
      });
    } finally {
      store.close();
    }

    await writeFile(
      path.join(homeDirectory, '.config', 'systemd', 'user', 'extalia-bridge.service').replace('extalia-bridge.service', ''),
      '',
    ).catch(() => undefined);

    const io = makeCliHost();
    const code = await run(['gateway', 'status', '--json'], io.value);
    expect(code).toBe(0);
    const parsed = JSON.parse(io.out.join('\n')) as {
      dataDirectory: string;
      connectors: Array<{ id: string; provider: string }>;
      commands: { standalone: string; installGatewayService: string };
    };
    expect(parsed.dataDirectory).toBe(extaliaHome);
    expect(parsed.connectors).toHaveLength(1);
    expect(parsed.connectors[0]?.provider).toBe('telegram');
    expect(parsed.commands.standalone).toBe('extalia gateway start');
    expect(parsed.commands.installGatewayService).toBe('extalia service install --gateway-only');
  });
});
