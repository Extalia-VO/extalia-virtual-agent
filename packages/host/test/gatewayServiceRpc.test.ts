import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentHost, type AgentHostRuntime } from '../src/service.js';
import type { ServiceRunCommand } from '../src/serviceManager.js';

const tempDirs: string[] = [];
const runtimes: AgentHostRuntime[] = [];

afterEach(async () => {
  while (runtimes.length) {
    await runtimes.pop()!.close();
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

describe('Host Gateway Reviewed OS Auto-Start Service RPCs', () => {
  it('previews, installs (gateway-only), inspects status, and uninstalls safely in temp dirs', async () => {
    const root = await makeTempDir('extalia-gw-svc-rpc-');
    const homeDir = path.join(root, 'home');
    const extaliaHome = path.join(root, 'extalia-home');
    await mkdir(homeDir, { recursive: true });

    const calls: Array<{ command: string; args: string[] }> = [];
    let active = false;
    const runCommand: ServiceRunCommand = async (command, args) => {
      calls.push({ command, args });
      if (args.includes('bootstrap') || args.includes('enable') || args.includes('start') || args.includes('/Create')) {
        active = true;
      } else if (args.includes('bootout') || args.includes('disable') || args.includes('/Delete')) {
        active = false;
      } else if (args.includes('print')) {
        return active
          ? { code: 0, stdout: 'state = running\npid = 4242', stderr: '' }
          : { code: 1, stdout: '', stderr: 'not loaded' };
      } else if (args.includes('is-active')) {
        return active
          ? { code: 0, stdout: 'active\n', stderr: '' }
          : { code: 3, stdout: 'inactive\n', stderr: '' };
      } else if (args.includes('/Query')) {
        return active
          ? { code: 0, stdout: 'TaskName: \\ExtaliaBridge\nStatus: Running\n', stderr: '' }
          : { code: 0, stdout: 'TaskName: \\ExtaliaBridge\nStatus: Ready\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const runtime = await createAgentHost({
      kind: 'bridge',
      version: '0.0.0-test',
      homeDirectory: homeDir,
      importHome: homeDir,
      dataDirectory: extaliaHome,
      observationIntervalMs: 60_000,
      env: {
        EXTALIA_HOME: extaliaHome,
        EXTALIA_SECRET_STORE: 'memory',
        EXTALIA_HERMES_BIN: path.join(root, 'not-installed'),
      },
      serviceLaunch: {
        executablePath: '/usr/local/bin/node',
        entryPath: '/usr/local/lib/extalia/extalia.mjs',
        port: 4310,
        uid: 501,
        runCommand,
      },
    });
    runtimes.push(runtime);

    // 1. Status before install
    const before = await runtime.host.gatewayServiceStatus!();
    expect(before.canManageFromUi).toBe(true);
    expect(before.installed).toBe(false);

    // 2. Preview gateway-only install makes zero writes or command invocations and includes single-owner lock warning
    const installPreview = await runtime.host.previewGatewayServiceInstall!('gateway-only');
    expect(installPreview.action).toBe('install');
    expect(installPreview.supported).toBe(true);
    expect(installPreview.mode).toBe('gateway-only');
    expect(installPreview.diff).toContain('gateway');
    expect(installPreview.commands).toEqual([]);
    expect(installPreview.warnings.some(w => w.includes('single-owner lock'))).toBe(true);
    const expectedBase = process.platform === 'win32' ? extaliaHome : homeDir;
    expect(installPreview.targetPath.startsWith(expectedBase)).toBe(true);
    expect(await exists(installPreview.targetPath)).toBe(false);
    expect(calls).toHaveLength(0);

    // 3. Apply install refuses wrong targetPath
    await expect(runtime.host.applyGatewayServiceInstall!('gateway-only', {
      approved: true,
      expectedTargetPath: '/tmp/wrong-target',
    })).rejects.toThrow(/changed since preview/i);

    // 4. Apply install with matching targetPath writes unit safely WITHOUT activating a colliding host
    const afterInstall = await runtime.host.applyGatewayServiceInstall!('gateway-only', {
      approved: true,
      expectedTargetPath: installPreview.targetPath,
    });
    expect(afterInstall.installed).toBe(true);
    expect(afterInstall.serviceMode).toBe('gateway-only');
    expect(afterInstall.osServiceState).toBe('stopped');
    expect(calls.some(c => c.args.includes('bootstrap') || c.args.includes('enable') || c.args.includes('/Create'))).toBe(false);
    expect(await exists(installPreview.targetPath)).toBe(true);
    const writtenContent = await readFile(installPreview.targetPath, 'utf8');
    expect(writtenContent).toContain('gateway');

    // 5. Preview uninstall + apply uninstall removes unit cleanly
    const uninstallPreview = await runtime.host.previewGatewayServiceUninstall!();
    expect(uninstallPreview.action).toBe('uninstall');
    expect(uninstallPreview.changes).toBe(true);
    expect(uninstallPreview.targetPath).toBe(installPreview.targetPath);

    const afterUninstall = await runtime.host.applyGatewayServiceUninstall!({
      approved: true,
      expectedTargetPath: uninstallPreview.targetPath,
    });
    expect(afterUninstall.installed).toBe(false);
    expect(await exists(installPreview.targetPath)).toBe(false);
  });

  it('activates OS service immediately only when serviceLaunch.activate is explicitly true', async () => {
    const root = await makeTempDir('extalia-gw-svc-activate-');
    const homeDir = path.join(root, 'home');
    const extaliaHome = path.join(root, 'extalia-home');
    await mkdir(homeDir, { recursive: true });

    let active = false;
    const runtime = await createAgentHost({
      kind: 'bridge',
      version: '0.0.0-test',
      homeDirectory: homeDir,
      importHome: homeDir,
      dataDirectory: extaliaHome,
      observationIntervalMs: 60_000,
      env: {
        EXTALIA_HOME: extaliaHome,
        EXTALIA_SECRET_STORE: 'memory',
        EXTALIA_HERMES_BIN: path.join(root, 'not-installed'),
      },
      serviceLaunch: {
        executablePath: '/usr/local/bin/node',
        entryPath: '/usr/local/lib/extalia/extalia.mjs',
        port: 4310,
        uid: 501,
        activate: true,
        runCommand: async (_cmd, args) => {
          if (args.includes('bootstrap') || args.includes('enable') || args.includes('/Create')) active = true;
          if (args.includes('print')) return active ? { code: 0, stdout: 'state = running', stderr: '' } : { code: 1, stdout: '', stderr: '' };
          if (args.includes('is-active')) return active ? { code: 0, stdout: 'active\n', stderr: '' } : { code: 3, stdout: 'inactive\n', stderr: '' };
          if (args.includes('/Query')) return active ? { code: 0, stdout: 'Status: Running\n', stderr: '' } : { code: 0, stdout: 'Status: Ready\n', stderr: '' };
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    });
    runtimes.push(runtime);

    const preview = await runtime.host.previewGatewayServiceInstall!('gateway-only');
    expect(preview.commands.length).toBeGreaterThan(0);
    const applied = await runtime.host.applyGatewayServiceInstall!('gateway-only', {
      approved: true,
      expectedTargetPath: preview.targetPath,
    });
    expect(applied.installed).toBe(true);
    expect(applied.osServiceState).toBe('running');
  });

  it('returns supported: false preview fallback when host has no serviceLaunch context', async () => {
    const root = await makeTempDir('extalia-gw-svc-nolaunch-');
    const homeDir = path.join(root, 'home');
    const extaliaHome = path.join(root, 'extalia-home');
    await mkdir(homeDir, { recursive: true });

    const runtime = await createAgentHost({
      kind: 'desktop',
      version: '0.0.0-test',
      homeDirectory: homeDir,
      importHome: homeDir,
      dataDirectory: extaliaHome,
      observationIntervalMs: 60_000,
      env: {
        EXTALIA_HOME: extaliaHome,
        EXTALIA_SECRET_STORE: 'memory',
        EXTALIA_HERMES_BIN: path.join(root, 'not-installed'),
      },
    });
    runtimes.push(runtime);

    const status = await runtime.host.gatewayServiceStatus!();
    expect(status.canManageFromUi).toBe(false);

    const preview = await runtime.host.previewGatewayServiceInstall!('gateway-only');
    expect(preview.supported).toBe(false);
    expect(preview.warnings[0]).toContain('extalia service install --gateway-only');
  });
});
