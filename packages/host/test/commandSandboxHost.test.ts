import { afterEach, describe, expect, it } from 'vitest';
import { createAgentHost, type AgentHostRuntime } from '../src/service.js';
import type { CommandSandboxExecutor } from '../src/tools/commandSandbox.js';
import { useTempDirs } from './helpers.js';

const tempDir = useTempDirs();
const runtimes: AgentHostRuntime[] = [];
afterEach(async () => { while (runtimes.length) await runtimes.pop()!.close(); });

async function start(extra: Partial<Parameters<typeof createAgentHost>[0]> = {}, env: Record<string, string> = {}) {
  const root = await tempDir('extalia-sandbox-host-');
  const runtime = await createAgentHost({
    kind: 'bridge', version: 'test', dataDirectory: `${root}/data`, homeDirectory: root, importHome: root, observationIntervalMs: 60_000,
    env: { EXTALIA_SECRET_STORE: 'memory', HOME: root, PATH: '', ...env },
    ...extra,
  });
  runtimes.push(runtime);
  return runtime.host;
}

const verified: CommandSandboxExecutor = {
  status: { supported: true, kind: 'linux-bwrap', platform: 'linux', networkAccess: 'denied', verifiedAt: '2026-01-01T00:00:00.000Z' },
  async spawn() { throw new Error('not used'); },
};

describe('host command sandbox wiring (ADR 0102)', () => {
  it('keeps commands refused by default and never falls back to a plain shell', async () => {
    const host = await start();
    expect(await host.commandSandboxStatus!()).toMatchObject({ supported: false, kind: 'none', networkAccess: 'denied' });
  });

  it('reports an injected verified executor', async () => {
    const host = await start({ commandSandbox: verified });
    expect(await host.commandSandboxStatus!()).toMatchObject({ supported: true, kind: 'linux-bwrap', networkAccess: 'denied' });
  });

  it('EXTALIA_COMMAND_SANDBOX=off keeps commands refused even when the entry point asks for a probe', async () => {
    const host = await start({ commandSandbox: 'probe' }, { EXTALIA_COMMAND_SANDBOX: 'off' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(await host.commandSandboxStatus!()).toMatchObject({ supported: false, kind: 'none' });
  });

  it('a requested probe starts refused, then settles to a verified or an explained refusal', async () => {
    const host = await start({ commandSandbox: 'probe' });
    const first = await host.commandSandboxStatus!();
    expect(first.networkAccess).toBe('denied');
    // The OS probe is bounded (two short commands); wait for it to settle on any platform.
    let settled = first;
    for (let attempt = 0; attempt < 100 && !settled.supported && settled.reason?.includes('still running'); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
      settled = await host.commandSandboxStatus!();
    }
    if (settled.supported) expect(['macos-seatbelt', 'linux-bwrap']).toContain(settled.kind);
    else {
      expect(settled.kind).toBe('none');
      expect(settled.reason).toBeTruthy();
    }
  });

  it('turns verified commands off and back on without a restart', async () => {
    const host = await start({ commandSandbox: verified });
    expect((await host.commandSandboxStatus!()).supported).toBe(true);
    await host.setCommandsEnabled!(false);
    expect(await host.commandSandboxStatus!()).toMatchObject({ supported: false, networkAccess: 'denied' });
    await host.setCommandsEnabled!(true);
    expect((await host.commandSandboxStatus!()).supported).toBe(true);
    await expect(host.setCommandsEnabled!('yes' as unknown as boolean)).rejects.toThrow(/on or off/);
  });

  it('opts in through EXTALIA_COMMAND_SANDBOX=verified for hosts without the option', async () => {
    const host = await start({}, { EXTALIA_COMMAND_SANDBOX: 'verified' });
    const first = await host.commandSandboxStatus!();
    expect(first.networkAccess).toBe('denied');
    let settled = first;
    for (let attempt = 0; attempt < 100 && !settled.supported && settled.reason?.includes('still running'); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
      settled = await host.commandSandboxStatus!();
    }
    if (settled.supported) expect(['macos-seatbelt', 'linux-bwrap']).toContain(settled.kind);
    else {
      expect(settled.kind).toBe('none');
      expect(settled.reason).toBeTruthy();
    }
  });
});
