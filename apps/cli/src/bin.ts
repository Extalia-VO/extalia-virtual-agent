import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentHost, createConnectService, migrateLegacyDataDirectory, resolveNodePath } from '@extalia/host';
import { resolveDataDirectory } from '@extalia/platform';
import { run } from './cli';
import { defaultPrompt } from './connect';
import { takeRelaunchToken } from './relaunch';
import { startStandaloneGateway } from './gateway';
import { startBridge } from './start';
import { openBrowser, runNpmInstall } from './system';
import { createUpdater, installKind, readInstalledVersion, runUpdateCommand } from './update';

declare const __CLI_VERSION__: string;

// Taken first so agents and the commands they run never inherit it.
const relaunchToken = takeRelaunchToken(process.env);
// The bundle itself (Node resolves the npm bin symlink); dist/web sits next to it.
const binPath = fileURLToPath(import.meta.url);
const homeDirectory = homedir();
const dataDirectory = resolveDataDirectory({ platform: process.platform, env: process.env, homeDirectory });
const out = (line: string) => { process.stdout.write(`${line}\n`); };
const err = (line: string) => { process.stderr.write(`${line}\n`); };

const updater = () => createUpdater({
  current: __CLI_VERSION__,
  kind: installKind(binPath),
  cacheFile: path.join(dataDirectory, 'state', 'update-check.json'),
  fetch: globalThis.fetch,
  runInstall: () => runNpmInstall(process.platform),
  installedVersion: () => readInstalledVersion(binPath),
});

const code = await run(process.argv.slice(2), {
  version: __CLI_VERSION__,
  out,
  err,
  readFile: file => readFile(file, 'utf8'),
  exists: file => access(file).then(() => true, () => false),
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  env: process.env,
  homeDirectory,
  binPath,
  connectService: async () => {
    // Hooks connected before 0.0.21 live in the old data folder; copy it first (once) so they are found.
    if (!process.env.EXTALIA_HOME?.trim()) {
      await migrateLegacyDataDirectory({ target: dataDirectory, platform: process.platform, env: process.env, homeDirectory })
        .catch((error: unknown) => err(`Could not copy data from the previous Extalia folder: ${error instanceof Error ? error.message : String(error)}`));
    }
    const nodePath = await resolveNodePath({
      execPath: process.execPath,
      electron: Boolean(process.versions.electron),
      env: process.env,
      platform: process.platform,
      homeDirectory,
    });
    return createConnectService({
      platform: process.platform,
      env: process.env,
      homeDirectory,
      extaliaHome: dataDirectory,
      ...(nodePath ? { nodePath } : {}),
      ...(process.versions.electron ? { electronPath: process.execPath } : {}),
    });
  },
  prompt: defaultPrompt,
  start: options => startBridge(options, {
    version: __CLI_VERSION__,
    out,
    err,
    env: process.env,
    dataDirectory,
    webRoot: path.join(path.dirname(binPath), 'web'),
    ...(relaunchToken ? { token: relaunchToken } : {}),
    createAgentHost,
    cliResumeArchiveReader: path.join(path.dirname(binPath), 'continuity-reader.mjs'),
    // The optional `@extalia/daemon-<platform>-<arch>` package beside this bundle, or a workspace build in development.
    daemonBinary: { packageFrom: binPath, repoRoot: path.resolve(path.dirname(binPath), '../../..') },
    updater: updater(),
    openBrowser: url => openBrowser(url, process.platform, err),
    signals: process,
    relaunch: { execPath: process.execPath, execArgv: process.execArgv, binPath, args: process.argv.slice(2) },
    spawn: (command, args, options) => spawn(command, args, options),
  }),
  startGateway: options => startStandaloneGateway(options, {
    version: __CLI_VERSION__,
    out,
    err,
    env: process.env,
    dataDirectory,
    createAgentHost,
    cliResumeArchiveReader: path.join(path.dirname(binPath), 'continuity-reader.mjs'),
    daemonBinary: { packageFrom: binPath, repoRoot: path.resolve(path.dirname(binPath), '../../..') },
    signals: process,
  }),
  update: options => runUpdateCommand(options, updater(), { out, err }),
});
process.exitCode = code;
// Exit even if a library left a handle open (for example the agent host after a timed-out close).
setTimeout(() => process.exit(code), 1000).unref();
