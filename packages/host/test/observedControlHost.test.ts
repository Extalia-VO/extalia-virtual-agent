import type * as childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AGENT_HOST_METHODS, requiredBridgeScopeForMethod, type ObservedControlStatus } from '@extalia/platform';
import { afterEach, expect, it, vi } from 'vitest';
import { createAgentHost } from '../src/service.js';
import { AttachmentStore } from '../src/attachments.js';
import { pollObservedInbox } from '../src/observedInboxClient.js';
import { handleMcpJsonRpc } from '../src/hooks/mcp.js';
import { useTempDirs } from './helpers.js';

const shellFixtures = vi.hoisted(() => new Set<string>());
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, spawn: vi.fn((bin: string, args: string[], options: childProcess.SpawnOptions) =>
    // Execute only registered temporary fixtures through their declared interpreter.
    shellFixtures.has(bin) ? actual.spawn('/bin/sh', [bin, ...args], options) : actual.spawn(bin, args, options)) };
});
afterEach(() => { shellFixtures.clear(); });

const temporary = useTempDirs();
async function fixture(extraEnv: Record<string, string> = {}, observationIntervalMs = 60_000) {
  const root = await temporary(), home = path.join(root, 'home'), data = path.join(root, 'data');
  await mkdir(home);
  const fetch = vi.fn(async (_input?: unknown): Promise<Response> => { throw new Error('No provider call belongs to cooperative messaging.'); });
  const runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: data,
    homeDirectory: home, importHome: home, env: { EXTALIA_SECRET_STORE: 'memory', PATH: '', ...extraEnv }, fetch, observationIntervalMs });
  return { root, home, data, runtime, host: runtime.host, fetch };
}
const inboxCapability = (status: ObservedControlStatus) => status.routes.find(route => route.route === 'cooperative-inbox')!.capabilities.find(capability => capability.available)!.capabilityId!;

it('routes two manual agents independently through the actual host and MCP without creating native sessions', async () => {
  const f = await fixture();
  try {
    for (const method of ['observedControlStatus', 'dispatchObservedControl', 'createObservedInbox', 'listManualObservedInboxes']) expect(AGENT_HOST_METHODS).toContain(method);
    const first = await f.host.createManualObservedInbox!('Claude Code');
    const second = await f.host.createManualObservedInbox!('Gemini CLI');
    expect((await f.host.listManualObservedInboxes!()).map(item => item.label)).toEqual(['Claude Code', 'Gemini CLI']);
    const status = await f.host.observedControlStatus!(first.sessionId);
    expect(status.routes.filter(route => route.state === 'ready').map(route => route.route)).toEqual(['cooperative-inbox']);
    expect(JSON.stringify(status)).not.toContain(first.token);
    const input = { operationId: 'message-one', capabilityId: inboxCapability(status), text: 'Review the current change.' };
    const receipt = await f.host.dispatchObservedControl!(first.sessionId, input);
    expect(receipt.state).toBe('queued');
    expect(await f.host.dispatchObservedControl!(first.sessionId, input)).toEqual(receipt);
    expect((await f.host.observedInboxStatus!(first.sessionId)).queued).toBe(1);
    expect(await pollObservedInbox({ url: second.url!, token: second.token!, waitMs: 0 })).toEqual({ status: 'empty' });
    const response = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'poll_inbox', arguments: { url: first.url, token: first.token, waitMs: 0 },
    } }, { extaliaHome: f.data, app: 'claude' });
    const result = response as { result: { content: { text: string }[] } };
    const message = JSON.parse(result.result.content[0]!.text) as { status: string; message: { messageId: string; text: string } };
    expect(message).toMatchObject({ status: 'message', message: { messageId: receipt.messageId, text: input.text } });
    expect(await pollObservedInbox({ url: first.url!, token: first.token!, ack: message.message.messageId })).toMatchObject({ status: 'empty', acknowledged: receipt.messageId });
    expect((await f.host.observedInboxStatus!(first.sessionId)).receipts?.[0]?.state).toBe('acknowledged');
    expect((await f.host.getState()).sessions).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
  } finally { await f.runtime.close(); }
});

it('seals an observed inbox and capability on pause/resume, including an ABA watch transition', async () => {
  const f = await fixture();
  try {
    const folder = path.join(f.home, '.codex', 'sessions'); await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'rollout.jsonl'), [
      { type: 'session_meta', payload: { id: '11111111-1111-4111-8111-111111111111', cwd: '/projects/example', timestamp: '2026-11-10T00:00:00.000Z' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Source request' }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const scan = await f.host.scanImports(['codex']);
    const state = await f.host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const id = state.sessions[0]!.id;
    const inbox = await f.host.createObservedInbox!(id);
    const before = await f.host.observedControlStatus!(id), capabilityId = inboxCapability(before);
    const waiting = pollObservedInbox({ url: inbox.url!, token: inbox.token!, waitMs: 25_000 });
    await f.host.setObservation(id, false);
    expect((await waiting).status).toBe('unavailable');
    await f.host.setObservation(id, true);
    const after = await f.host.observedControlStatus!(id);
    expect(after.bindingId).not.toBe(before.bindingId);
    expect(await f.host.dispatchObservedControl!(id, { operationId: 'stale-operation', capabilityId, text: 'Must not send' })).toMatchObject({ state: 'rejected' });
    expect((await f.host.observedCodexQueueStatus!(id)).enabled).toBe(false);
    const replacement = await f.host.createObservedInbox!(id);
    expect(replacement.channelId).not.toBe(inbox.channelId);
    await f.host.deleteSession(id);
    expect((await pollObservedInbox({ url: replacement.url!, token: replacement.token!, waitMs: 0 })).status).toBe('unavailable');
  } finally { await f.runtime.close(); }
});

it('keeps concurrent manual creations independent and revokes them all at host close', async () => {
  const f = await fixture();
  const channels = await Promise.all(Array.from({ length: 8 }, (_, index) => f.host.createManualObservedInbox!(`CLI ${index + 1}`)));
  try {
    expect(channels.every(channel => channel.state === 'connected')).toBe(true);
    expect(new Set(channels.map(channel => channel.channelId)).size).toBe(8);
    expect((await f.host.listManualObservedInboxes!()).length).toBe(8);
  } finally { await f.runtime.close(); }
  expect((await pollObservedInbox({ url: channels[0]!.url!, token: channels[0]!.token!, waitMs: 0 })).status).toBe('unknown');
});

it.each([
  { app: 'gemini' as const, sourceId: 'gemini-cli', nativeSessionId: 'gem-session-101' },
  { app: 'antigravity' as const, sourceId: 'antigravity', nativeSessionId: 'agy-session-202' },
])('queues and delivers observed messages for watched $sourceId sessions via PromptQueues and session-bound MCP poll_inbox', async ({ app, sourceId, nativeSessionId }) => {
  const f = await fixture();
  try {
    await f.runtime.hooks!.listen();
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: nativeSessionId, intent: 'Inspecting workspace' } },
    }, { extaliaHome: f.data, app });

    await vi.waitFor(async () => {
      const state = await f.host.getState();
      expect(state.sessions.some(s => s.observation?.sourceId === sourceId && s.observation.nativeSessionId === nativeSessionId)).toBe(true);
    });
    const observed = (await f.host.getState()).sessions.find(
      s => s.observation?.sourceId === sourceId && s.observation.nativeSessionId === nativeSessionId,
    )!;

    expect(observed.running).toBe(true);

    // observedControlStatus automatically prepares the session-bound inbox for watched Gemini CLI / Antigravity sessions
    const controlStatus = await f.host.observedControlStatus!(observed.id);
    expect(controlStatus.state).toBe('ready');
    expect(controlStatus.routes.filter(r => r.state === 'ready').map(r => r.route)).toEqual(['cooperative-inbox']);

    // PromptQueues supports watched Gemini CLI / Antigravity sessions and dispatches into the session inbox
    const initialQueue = await f.host.promptQueueStatus!(observed.id);
    expect(initialQueue.supported).toBe(true);
    await f.host.changePromptQueue!(observed.id, {
      action: 'add',
      text: `Please run unit tests in ${sourceId}.`,
      start: true,
      revision: initialQueue.revision,
    });

    await vi.waitFor(async () => {
      const inbox = await f.host.observedInboxStatus!(observed.id);
      expect(inbox.queued).toBe(1);
    });
    if (sourceId === 'antigravity') {
      expect(await f.host.observedNativeQueueStatus!(observed.id)).toEqual({ sessionId: observed.id, state: 'unavailable', items: [] });
    }

    // Session-bound MCP poll_inbox retrieves and acknowledges the message using session_id without manual URL/token pairing
    const pollRes = await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'poll_inbox', arguments: { session_id: nativeSessionId, waitMs: 0 } },
    }, { extaliaHome: f.data, app }) as { result: { content: { text: string }[]; isError: boolean } };
    expect(pollRes.result.isError).toBe(false);
    const delivered = JSON.parse(pollRes.result.content[0]!.text) as { status: string; message: { messageId: string; text: string } };
    expect(delivered).toMatchObject({
      status: 'message',
      message: { text: `Please run unit tests in ${sourceId}.` },
    });
    if (sourceId === 'antigravity') {
      expect((await f.host.observedInboxStatus!(observed.id)).receipts?.[0]?.state).toBe('delivered');
      expect(await f.host.observedNativeQueueStatus!(observed.id)).toEqual({ sessionId: observed.id, state: 'unavailable', items: [] });
    }

    const ackRes = await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'poll_inbox', arguments: { session_id: nativeSessionId, ack: delivered.message.messageId } },
    }, { extaliaHome: f.data, app }) as { result: { content: { text: string }[]; isError: boolean } };
    expect(ackRes.result.isError).toBe(false);
    expect(JSON.parse(ackRes.result.content[0]!.text)).toMatchObject({
      status: 'empty',
      acknowledged: delivered.message.messageId,
    });
    expect((await f.host.observedInboxStatus!(observed.id)).receipts?.[0]?.state).toBe('acknowledged');
  } finally {
    await f.runtime.close();
  }
});

// This fake agentapi executable is a POSIX shell script.
it.skipIf(process.platform === 'win32').each([0, 1])('records native Antigravity agentapi exit %i without duplicate delivery', async exitCode => {
  const f = await fixture();
  try {
    const binDir = path.join(f.home, '.gemini', 'antigravity', 'bin');
    const daemonDir = path.join(f.home, '.gemini', 'antigravity', 'daemon');
    const logPath = path.join(f.home, 'agentapi-calls.json');
    const agentApiPath = path.join(binDir, 'agentapi');
    await mkdir(binDir, { recursive: true });
    await mkdir(daemonDir, { recursive: true });
    await writeFile(
      path.join(daemonDir, 'hub_63377.json'),
      JSON.stringify({ pid: process.pid, httpPort: 63377, httpsPort: 63376, csrfToken: 'test-csrf-123' }),
    );
    await writeFile(
      path.join(daemonDir, 'hub_63378.json'),
      JSON.stringify({ pid: 2147483647, httpPort: 63378, csrfToken: 'test-csrf-fallback' }),
    );
    await writeFile(
      agentApiPath,
      `#!/bin/sh\nprintf '{"args":["%s","%s","%s","%s"],"ls":"%s","csrf":"%s"}\n' "$1" "$2" "$3" "$4" "$ANTIGRAVITY_LS_ADDRESS" "$ANTIGRAVITY_CSRF_TOKEN" >> ${JSON.stringify(logPath)}\nexit ${exitCode}\n`,
    );
    await chmod(agentApiPath, 0o755);
    shellFixtures.add(agentApiPath);

    await f.runtime.hooks!.listen();
    const nativeSessionId = '88888888-8888-4888-8888-888888888888';
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: nativeSessionId, intent: 'Ready in Antigravity' } },
    }, { extaliaHome: f.data, app: 'antigravity' });

    await vi.waitFor(async () => {
      const state = await f.host.getState();
      expect(state.sessions.some(s => s.observation?.sourceId === 'antigravity' && s.observation.nativeSessionId === nativeSessionId)).toBe(true);
    });
    const observed = (await f.host.getState()).sessions.find(
      s => s.observation?.sourceId === 'antigravity' && s.observation.nativeSessionId === nativeSessionId,
    )!;

    expect(observed.running).toBe(true);
    await f.host.createObservedInbox!(observed.id);
    const initialQueue = await f.host.promptQueueStatus!(observed.id);
    await f.host.changePromptQueue!(observed.id, {
      action: 'add',
      text: 'Hello directly from Extalia composer!',
      start: true,
      revision: initialQueue.revision,
    });

    await vi.waitFor(async () => {
      const status = await f.host.promptQueueStatus!(observed.id);
      expect(status).toMatchObject({ paused: exitCode !== 0, items: [{ state: exitCode === 0 ? 'sent' : 'unknown' }] });
    });
    const calls = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(calls).toEqual([{
      args: ['send-message', '--title=Extalia Prompt', nativeSessionId, 'Hello directly from Extalia composer!'],
      ls: 'localhost:63377', csrf: 'test-csrf-123',
    }]);
    expect((await f.host.observedInboxStatus!(observed.id)).queued).toBe(0);

    const events = await f.host.sessionEvents(observed.id);
    expect(events.some(e => e.body.type === 'prompt.submitted' && e.body.text === 'Hello directly from Extalia composer!')).toBe(exitCode === 0);
  } finally {
    await f.runtime.close();
  }
});

it('discovers only available models for watched Antigravity and Gemini CLI sessions', async () => {
  const f = await fixture();
  try {
    const daemonDir = path.join(f.home, '.gemini', 'antigravity', 'daemon');
    await mkdir(daemonDir, { recursive: true });
    await writeFile(
      path.join(daemonDir, 'hub_63377.json'),
      JSON.stringify({ pid: process.pid, httpPort: 63377, httpsPort: 63376, csrfToken: 'test-csrf-models' }),
    );
    await writeFile(
      path.join(f.home, '.gemini', 'settings.json'),
      JSON.stringify({
        model: { name: 'gemini-2.5-pro' },
        models: [
          { modelId: 'gemini-2.5-pro' },
          { modelId: 'gemini-2.5-flash' },
          { modelId: 'gemini-ultra-disabled', disabled: true },
        ],
      }),
    );

    f.fetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url === 'http://localhost:63377/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        return new Response(JSON.stringify({
          defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' } },
          clientModelConfigs: [
            {
              label: 'Gemini 4 Argon (Medium)',
              modelId: 'gemini-4-argon-medium',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' },
              quotaInfo: { remainingFraction: 0.75, resetTime: '2026-11-17T00:00:00Z' },
            },
            {
              label: 'Claude Sonnet 5.5 (High)',
              modelId: 'claude-sonnet-5-5-high',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M405' },
              quotaInfo: { remainingFraction: 1, resetTime: '2026-11-17T00:00:00Z' },
            },
            {
              label: 'Gemini 4 Carbon',
              modelId: 'gemini-4-carbon-disabled',
              disabled: true,
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M670' },
              quotaInfo: {},
            },
            {
              label: 'Exhausted Model',
              modelId: 'exhausted-model',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M999' },
              quotaInfo: { remainingFraction: 0 },
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await f.runtime.hooks!.listen();
    const agySessionId = '99999999-9999-4999-8999-999999999999';
    const geminiSessionId = '77777777-7777-4777-8777-777777777777';
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: agySessionId, intent: 'Antigravity model test' } },
    }, { extaliaHome: f.data, app: 'antigravity' });
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: geminiSessionId, intent: 'Gemini model test' } },
    }, { extaliaHome: f.data, app: 'gemini' });

    await vi.waitFor(async () => {
      const state = await f.host.getState();
      expect(state.sessions.some(s => s.observation?.nativeSessionId === agySessionId)).toBe(true);
      expect(state.sessions.some(s => s.observation?.nativeSessionId === geminiSessionId)).toBe(true);
    });
    const sessions = (await f.host.getState()).sessions;
    const observedAgy = sessions.find(s => s.observation?.nativeSessionId === agySessionId)!;
    const observedGemini = sessions.find(s => s.observation?.nativeSessionId === geminiSessionId)!;

    const agyChoices = await f.host.modelChoices('', observedAgy.id);
    expect(agyChoices).toMatchObject({
      runtime: 'extalia-native',
      defaultModel: 'gemini-4-argon',
      models: ['gemini-4-argon', 'claude-sonnet-5-5'],
      efforts: ['medium'],
      modelEfforts: {
        'gemini-4-argon': ['medium'],
        'claude-sonnet-5-5': ['high'],
      },
      observedSelection: {
        model: 'gemini-4-argon',
        effort: 'medium',
        canSetSettings: true,
        connectionId: 'antigravity-native',
        settingsRevision: 0,
      },
    });
    expect(agyChoices.models).not.toContain('gemini-4-carbon-disabled');
    expect(agyChoices.models).not.toContain('exhausted-model');

    const geminiChoices = await f.host.modelChoices('', observedGemini.id);
    expect(geminiChoices).toMatchObject({
      runtime: 'extalia-native',
      defaultModel: 'gemini-2.5-pro',
      models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    });
    expect(geminiChoices.efforts).toEqual([]);
    expect(geminiChoices.models).not.toContain('gemini-ultra-disabled');
  } finally {
    await f.runtime.close();
  }
});

it('discovers listed Codex models and configured Claude Code models for observed sessions', async () => {
  const f = await fixture({}, 20);
  try {
    const codexRoot = path.join(f.home, '.codex'), sessionsDir = path.join(codexRoot, 'sessions');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(path.join(codexRoot, 'config.toml'), 'model = "example-model-a"\nmodel_reasoning_effort = "low"\n');
    await writeFile(path.join(codexRoot, 'models_cache.json'), JSON.stringify({ models: [
      { slug: 'example-model-a', visibility: 'list', supported_in_api: true },
      { slug: 'example-model-b', visibility: 'list', supported_in_api: false },
      { slug: 'example-hidden', visibility: 'hide', supported_in_api: true },
    ] }));
    await writeFile(path.join(sessionsDir, 'rollout.jsonl'), [
      { type: 'session_meta', payload: { id: '22222222-2222-4222-8222-222222222222', cwd: '/projects/example', timestamp: '2026-11-10T00:00:00.000Z' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Example' }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const scan = await f.host.scanImports(['codex']);
    const state = await f.host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const codexChoices = await f.host.modelChoices('', state.sessions[0]!.id);
    expect(codexChoices.models).toEqual(['example-model-a', 'example-model-b']);
    expect(codexChoices.defaultModel).toBe('example-model-a');
    expect(codexChoices.defaultEffort).toBe('low');
    expect(codexChoices.observedSelection).toMatchObject({ canSetSettings: false });
    const transcript = path.join(sessionsDir, 'rollout.jsonl');
    await writeFile(transcript, (await readFile(transcript, 'utf8')) + JSON.stringify({
      type: 'turn_context', timestamp: '2026-11-11T00:00:00Z', payload: { model: 'example-model-b', effort: 'high' },
    }) + '\n');
    await vi.waitFor(async () => {
      const current = (await f.host.getState()).sessions.find(item => item.id === state.sessions[0]!.id);
      expect(current).toMatchObject({ model: 'example-model-b', effort: 'high' });
    }, { timeout: 5000 });
    const activeChoices = await f.host.modelChoices('', state.sessions[0]!.id);
    expect(activeChoices).toMatchObject({ defaultModel: 'example-model-b', defaultEffort: 'high',
      observedSelection: { model: 'example-model-b', effort: 'high', canSetSettings: false } });


    const claudeRoot = path.join(f.home, '.claude');
    await mkdir(claudeRoot, { recursive: true });
    await writeFile(path.join(claudeRoot, 'settings.json'), JSON.stringify({ model: 'sonnet', env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'example-opus' } }));
    await f.runtime.hooks!.listen();
    const claudeSessionId = '33333333-3333-4333-8333-333333333333';
    await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: claudeSessionId, intent: 'Claude model test' } } }, { extaliaHome: f.data, app: 'claude' });
    await vi.waitFor(async () => expect((await f.host.getState()).sessions.some(s => s.observation?.nativeSessionId === claudeSessionId)).toBe(true));
    const observed = (await f.host.getState()).sessions.find(s => s.observation?.nativeSessionId === claudeSessionId)!;
    const claudeChoices = await f.host.modelChoices('', observed.id);
    expect(claudeChoices.defaultModel).toBe('sonnet');
    expect(claudeChoices.models).toEqual(expect.arrayContaining(['sonnet', 'example-opus']));
  } finally {
    await f.runtime.close();
  }
});

it('stages unique per-attachment files for observed prompts, avoids stale or duplicated tags, and cleans up on remove/delete', async () => {
  const f = await fixture();
  let releaseFirstFinalization!: () => void;
  const firstFinalization = new Promise<void>(resolve => { releaseFirstFinalization = resolve; });
  const consumeAttachments = AttachmentStore.prototype.consume;
  // The inbox can be consumed before attachment persistence and the queue's own receipt settle.
  // Hold that real boundary once so the sequential-prompt test does not rely on fast local disk I/O.
  const consume = vi.spyOn(AttachmentStore.prototype, 'consume').mockImplementationOnce(async function (this: AttachmentStore, sessionId, ids) {
    await firstFinalization;
    await consumeAttachments.call(this, sessionId, ids);
  });
  let firstInboxReceipt = true;
  const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const pngA = Buffer.from([...PNG_HEAD, 1, 2, 3, 4]);
  const pngB = Buffer.from([...PNG_HEAD, 5, 6, 7, 8]);
  try {
    await f.runtime.hooks!.listen();
    const nativeSessionId = 'gem-attach-lifecycle';
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: nativeSessionId, intent: 'Inspect attachments' } },
    }, { extaliaHome: f.data, app: 'gemini' });

    await vi.waitFor(async () => {
      const state = await f.host.getState();
      expect(state.sessions.some(s => s.observation?.nativeSessionId === nativeSessionId)).toBe(true);
    });
    const observed = (await f.host.getState()).sessions.find(s => s.observation?.nativeSessionId === nativeSessionId)!;

    const firstShot = await f.host.uploadAttachment(observed.id, { name: 'shot.png', mimeType: 'image/png', data: pngA.toString('base64') });
    const secondShot = await f.host.uploadAttachment(observed.id, { name: 'shot.png', mimeType: 'image/png', data: pngB.toString('base64') });
    const notes = await f.host.uploadAttachment(observed.id, { name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('note-payload', 'utf8').toString('base64') });
    const pre = await f.host.uploadAttachment(observed.id, { name: 'pre.txt', mimeType: 'text/plain', data: Buffer.from('pre-payload', 'utf8').toString('base64') });
    const discard = await f.host.uploadAttachment(observed.id, { name: 'discard.txt', mimeType: 'text/plain', data: Buffer.from('discard', 'utf8').toString('base64') });

    const filesRoot = path.join(f.data, 'attachments', observed.id, 'files');
    const pathA = path.join(filesRoot, firstShot.id, 'shot.png');
    const pathB = path.join(filesRoot, secondShot.id, 'shot.png');
    const pathNotes = path.join(filesRoot, notes.id, 'notes.txt');
    const pathPre = path.join(filesRoot, pre.id, 'pre.txt');
    const pathDiscardDir = path.join(filesRoot, discard.id);
    expect(existsSync(pathA)).toBe(true);
    expect(existsSync(pathB)).toBe(true);
    expect(existsSync(pathDiscardDir)).toBe(true);
    if (process.platform !== 'win32') {
      expect((await stat(path.join(filesRoot, firstShot.id))).mode & 0o777).toBe(0o700);
      expect((await stat(pathA)).mode & 0o777).toBe(0o600);
    }

    await f.host.removeAttachment(observed.id, discard.id);
    expect(existsSync(pathDiscardDir)).toBe(false);

    const pollNext = async (): Promise<string> => {
      let delivered: { status: string; message?: { messageId: string; text: string } } = { status: 'empty' };
      await vi.waitFor(async () => {
        const res = await handleMcpJsonRpc({
          jsonrpc: '2.0', id: 10, method: 'tools/call',
          params: { name: 'poll_inbox', arguments: { session_id: nativeSessionId, waitMs: 0 } },
        }, { extaliaHome: f.data, app: 'gemini' }) as { result: { content: { text: string }[]; isError: boolean } };
        expect(res.result.isError).toBe(false);
        delivered = JSON.parse(res.result.content[0]!.text) as { status: string; message?: { messageId: string; text: string } };
        expect(delivered.status).toBe('message');
      });
      await handleMcpJsonRpc({
        jsonrpc: '2.0', id: 11, method: 'tools/call',
        params: { name: 'poll_inbox', arguments: { session_id: nativeSessionId, ack: delivered.message!.messageId } },
      }, { extaliaHome: f.data, app: 'gemini' });
      if (firstInboxReceipt) {
        firstInboxReceipt = false;
        await vi.waitFor(() => expect(consume).toHaveBeenCalledOnce());
        const sending = await f.host.promptQueueStatus!(observed.id);
        expect(sending.items).toHaveLength(1);
        expect(sending.items[0]!.state).toBe('sending');
        await expect(f.host.changePromptQueue!(observed.id, {
          action: 'add', text: 'Must wait for the prior dispatch receipt', start: true, revision: sending.revision,
        })).rejects.toThrow('Inspect and acknowledge the unknown receipt, or wait for sending, before starting.');
        releaseFirstFinalization();
      }
      // MCP acknowledgement is independent of the sender's persisted dispatch receipt.
      // Starting the next prompt requires the actual queue to settle, without acknowledging uncertainty.
      await vi.waitFor(async () => {
        const settled = await f.host.promptQueueStatus!(observed.id);
        expect(settled.items.length).toBeGreaterThan(0);
        expect(settled.items.every(item => item.state === 'sent')).toBe(true);
      });
      return delivered.message!.text;
    };

    const queueAdd = async (text: string) => {
      const q = await f.host.promptQueueStatus!(observed.id);
      await f.host.changePromptQueue!(observed.id, { action: 'add', text, start: true, revision: q.revision });
    };

    // Prompt 1: two bare attachments sharing a filename resolve 1:1 in upload order without touching unrelated pending files.
    await queueAdd('[Attached file: shot.png]\n\n[Attached file: shot.png]\n\nCompare both');
    const delivered1 = await pollNext();
    expect(delivered1).toBe(`[Attached file: shot.png (${pathA})]\n\n[Attached file: shot.png (${pathB})]\n\nCompare both`);
    expect(await readFile(pathA)).toEqual(pngA);
    expect(await readFile(pathB)).toEqual(pngB);
    expect(existsSync(pathNotes)).toBe(true);
    expect(existsSync(pathPre)).toBe(true);

    // Prompt 2: already-pathed attachment keeps its original path (no duplicate tag) and cleans redundant staging.
    await queueAdd('[Attached file: pre.txt (/projects/example/pre.txt)]\n\nCheck pathed');
    const delivered2 = await pollNext();
    expect(delivered2).toBe('[Attached file: pre.txt (/projects/example/pre.txt)]\n\nCheck pathed');
    await vi.waitFor(() => {
      expect(existsSync(path.join(filesRoot, pre.id))).toBe(false);
    });

    // Prompt 3: consumes remaining pending notes.txt.
    await queueAdd('[Attached file: notes.txt]\n\nCheck notes');
    const delivered3 = await pollNext();
    expect(delivered3).toBe(`[Attached file: notes.txt (${pathNotes})]\n\nCheck notes`);
    expect(await readFile(pathNotes, 'utf8')).toBe('note-payload');

    // Prompt 4: plain prompt carries zero leftover attachment tags even though staged files remain readable for prior turns.
    await queueAdd('Follow-up without files');
    const delivered4 = await pollNext();
    expect(delivered4).toBe('Follow-up without files');

    await f.host.uploadAttachment(observed.id, { name: 'leftover.txt', mimeType: 'text/plain', data: Buffer.from('cleanup', 'utf8').toString('base64') });
    expect((await readdir(filesRoot)).length).toBeGreaterThanOrEqual(4);

    await f.host.deleteSession(observed.id);
    expect(existsSync(path.join(f.data, 'attachments', observed.id))).toBe(false);
  } finally {
    releaseFirstFinalization();
    consume.mockRestore();
    await f.runtime.close();
  }
});

it('preserves bound image previews and exact same-name delivery across edits, reorder, and restart', async () => {
  const f = await fixture();
  let runtime = f.runtime;
  const nativeId = 'gem-bound-images';
  const otherNativeId = 'gem-bound-other';
  const png = (marker: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, marker]).toString('base64');
  const report = (id: string) => handleMcpJsonRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'report_intent', arguments: { session_id: id, intent: 'Inspect images' } },
  }, { extaliaHome: f.data, app: 'gemini' });
  try {
    await runtime.hooks!.listen();
    await report(nativeId);
    await report(otherNativeId);
    await vi.waitFor(async () => {
      const ids = (await runtime.host.getState()).sessions.map(session => session.observation?.nativeSessionId);
      expect(ids).toEqual(expect.arrayContaining([nativeId, otherNativeId]));
    });
    const sessions = (await runtime.host.getState()).sessions;
    const id = sessions.find(session => session.observation?.nativeSessionId === nativeId)!.id;
    const otherId = sessions.find(session => session.observation?.nativeSessionId === otherNativeId)!.id;
    const upload = (marker: number, owner = id) => runtime.host.uploadAttachment(owner, { name: 'folder/shot.png', mimeType: 'image/png', data: png(marker) });
    const first = await upload(1);
    const second = await upload(2);
    const dropped = await upload(3);
    const deleted = await upload(4);
    const foreign = await upload(5, otherId);
    const notes = await runtime.host.uploadAttachment(id, { name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('notes').toString('base64') });
    const attachmentsRoot = path.join(f.data, 'attachments', id);
    const staged = (attachmentId: string) => path.join(attachmentsRoot, 'files', attachmentId, 'shot.png');
    const tag = (attachmentId: string) => `[Attached file: shot.png (${staged(attachmentId)})]`;
    const status = () => runtime.host.promptQueueStatus!(id);
    const preview = (attachmentId: string, owner = id) => runtime.host.attachmentPreview(owner, `queue:${attachmentId}`);
    let queue = await status();
    expect(queue.supportsAttachments).toBe(true);
    expect(await preview(first.id)).toBeUndefined();
    expect(await preview(foreign.id)).toBeUndefined();
    await expect(runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'add', text: 'Foreign file', attachmentIds: [foreign.id] })).rejects.toThrow(/no longer available/);
    await expect(runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'add', text: '[Attached file: forged.png]', attachmentIds: [] })).rejects.toThrow(/attachment tags/);
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'add', text: '', attachmentIds: [first.id, dropped.id] });
    const firstItem = queue.items[0]!.id;
    expect(queue.items[0]).toMatchObject({ text: '', attachments: [first, dropped] });
    await expect(runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'add', text: '', attachmentIds: [first.id] })).rejects.toThrow(/already belongs/);
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'add', text: 'Original', attachmentIds: [second.id] });
    const secondItem = queue.items[1]!.id;
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'add', text: 'Delete me', attachmentIds: [deleted.id, notes.id] });
    expect(await preview(notes.id)).toBeUndefined();
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'delete', itemId: queue.items[2]!.id });
    const cleared = await upload(7);
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'add', text: 'Clear my file', attachmentIds: [cleared.id] });
    const clearedItem = queue.items[2]!.id;
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'edit', itemId: clearedItem, text: 'Now plain text', attachmentIds: [] });
    expect(queue.items[2]).toMatchObject({ text: 'Now plain text', attachments: [] });
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'delete', itemId: clearedItem });
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'edit', itemId: firstItem, text: '', attachmentIds: [first.id] });
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'edit', itemId: secondItem, text: 'Edited' });
    expect(queue.items[1]).toMatchObject({ text: 'Edited', attachments: [second] });
    for (const removed of [dropped.id, deleted.id, cleared.id]) {
      expect(await preview(removed)).toBeUndefined();
      expect(existsSync(staged(removed))).toBe(false);
      expect(existsSync(path.join(attachmentsRoot, `${removed}.bin`))).toBe(false);
    }
    await runtime.host.removeAttachment(id, second.id);
    expect(existsSync(staged(second.id))).toBe(true);
    expect(await preview(second.id, otherId)).toBeUndefined();
    expect(await preview(second.id)).toEqual({ mimeType: 'image/png', data: png(2) });

    await runtime.close();
    runtime = await createAgentHost({ kind: 'bridge', version: 'test', dataDirectory: f.data, homeDirectory: f.home, importHome: f.home,
      env: { EXTALIA_SECRET_STORE: 'memory', PATH: '' }, fetch: f.fetch, observationIntervalMs: 60_000 });
    await runtime.hooks!.listen();
    await report(nativeId);
    expect(await preview(first.id)).toEqual({ mimeType: 'image/png', data: png(1) });
    expect(await preview(second.id)).toEqual({ mimeType: 'image/png', data: png(2) });
    expect((await status()).paused).toBe(true);

    const legacy = await upload(6);
    queue = await status();
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'add', text: '[Attached file: shot.png]\n\nLegacy uses its unbound upload' });
    queue = await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'reorder', itemIds: [queue.items[2]!.id, secondItem, firstItem] });
    const inbox = await runtime.host.createObservedInbox!(id);
    await runtime.host.changePromptQueue!(id, { revision: queue.revision, action: 'pause', paused: false });
    const poll = (ack?: string) => pollObservedInbox({ url: inbox.url!, token: inbox.token!, ...(ack ? { ack } : { waitMs: 0 }) });
    for (const expected of [`${tag(legacy.id)}\n\nLegacy uses its unbound upload`, `${tag(second.id)}\n\nEdited`, tag(first.id)]) {
      let messageId: string | undefined;
      await vi.waitFor(async () => {
        const response = await poll();
        expect(response).toMatchObject({ status: 'message', message: { text: expected } });
        if (response.status === 'message') messageId = response.message.messageId;
      }, { timeout: 3000 });
      expect((await poll(messageId)).status).toBe('empty');
    }
    await vi.waitFor(async () => expect((await status()).items.map(item => item.state)).toEqual(['sent', 'sent', 'sent']));
    expect(await preview(first.id)).toBeUndefined();
    expect(await preview(second.id)).toBeUndefined();
    expect((await readFile(staged(first.id))).toString('base64')).toBe(png(1));
    expect((await readFile(staged(second.id))).toString('base64')).toBe(png(2));
  } finally {
    await runtime.close();
  }
});

it('withholds queued previews in labels-only mode and keeps a missing image editable when steering', async () => {
  const f = await fixture();
  try {
    await f.runtime.hooks!.listen();
    const nativeSessionId = 'gem-bound-steer';
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: nativeSessionId, intent: 'Inspect an image' } },
    }, { extaliaHome: f.data, app: 'gemini' });
    await vi.waitFor(async () => expect((await f.host.getState()).sessions.some(session => session.observation?.nativeSessionId === nativeSessionId)).toBe(true));
    const id = (await f.host.getState()).sessions.find(session => session.observation?.nativeSessionId === nativeSessionId)!.id;
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const upload = () => f.host.uploadAttachment(id, { name: 'image.png', mimeType: 'image/png', data: png });
    const first = await upload();
    const staged = (attachmentId: string) => path.join(f.data, 'attachments', id, 'files', attachmentId, 'image.png');
    let queue = await f.host.promptQueueStatus!(id);
    expect(queue.canSteer).toBe(true);
    queue = await f.host.changePromptQueue!(id, { revision: queue.revision, action: 'add', text: 'Inspect', attachmentIds: [first.id] });
    const itemId = queue.items[0]!.id;
    expect(await f.host.attachmentPreview(id, `queue:${first.id}`)).toMatchObject({ data: png });
    await f.host.setHookPrivacy({ labelsOnly: true });
    expect(await f.host.attachmentPreview(id, `queue:${first.id}`)).toBeUndefined();
    await f.host.setHookPrivacy({ labelsOnly: false });
    await rm(staged(first.id));
    queue = await f.host.promptQueueStatus!(id);
    const inbox = await f.host.createObservedInbox!(id);
    queue = await f.host.changePromptQueue!(id, { revision: queue.revision, action: 'steer', itemId });
    expect(queue).toMatchObject({ paused: true, missingAttachmentItemId: itemId, items: [{ state: 'pending' }] });
    expect(await pollObservedInbox({ url: inbox.url!, token: inbox.token!, waitMs: 0 })).toEqual({ status: 'empty' });
    const second = await upload();
    queue = await f.host.changePromptQueue!(id, { revision: queue.revision, action: 'edit', itemId, text: 'Inspect replacement', attachmentIds: [second.id] });
    expect(queue.missingAttachmentItemId).toBeUndefined();
    queue = await f.host.changePromptQueue!(id, { revision: queue.revision, action: 'steer', itemId });
    expect(queue.items[0]?.state).toBe('sent');
    expect(await pollObservedInbox({ url: inbox.url!, token: inbox.token!, waitMs: 0 })).toMatchObject({
      status: 'message', message: { text: `[Attached file: image.png (${staged(second.id)})]\n\nInspect replacement` },
    });
  } finally {
    await f.runtime.close();
  }
});

it.skipIf(process.platform === 'win32')('stages attachment paths into queued Codex messages and consumes pending state on acceptance', async () => {
  const f = await fixture();
  const threadId = '11111111-1111-4111-8111-111111111111';
  const messageId = '22222222-2222-4222-8222-222222222222';
  const codexBin = path.join(f.root, 'codex-queue-stub.sh');
  const logPath = path.join(f.root, 'codex-queue-call.json');
  await writeFile(
    codexBin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e 'require("node:fs").writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(1))); process.stdout.write("Queued message ${messageId} for thread ${threadId}.\\n");' "$@"\n`,
  );
  await chmod(codexBin, 0o755);
  shellFixtures.add(codexBin);
  await f.runtime.close();

  const f2 = await fixture({ EXTALIA_CODEX_BIN: codexBin });
  try {
    const folder = path.join(f2.home, '.codex', 'sessions');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'rollout.jsonl'), [
      { type: 'session_meta', payload: { id: threadId, cwd: '/projects/example', timestamp: '2026-11-10T00:00:00.000Z' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex request' }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');

    const scan = await f2.host.scanImports(['codex']);
    const state = await f2.host.observeImports(scan.scanId, [scan.sessions[0]!.id]);
    const observed = state.sessions[0]!;

    const attached = await f2.host.uploadAttachment(observed.id, {
      name: 'evidence.txt', mimeType: 'text/plain', data: Buffer.from('codex-evidence', 'utf8').toString('base64'),
    });
    const stagedPath = path.join(f2.data, 'attachments', observed.id, 'files', attached.id, 'evidence.txt');

    const q = await f2.host.promptQueueStatus!(observed.id);
    await f2.host.changePromptQueue!(observed.id, {
      action: 'add', text: 'Inspect this', attachmentIds: [attached.id], start: true, revision: q.revision,
    });

    await vi.waitFor(async () => {
      const args = JSON.parse(await readFile(logPath, 'utf8')) as string[];
      expect(args).toEqual(['queue', '--thread', threadId, '--message', `[Attached file: evidence.txt (${stagedPath})]\n\nInspect this`]);
    });
    expect(await readFile(stagedPath, 'utf8')).toBe('codex-evidence');
  } finally {
    await f2.runtime.close();
  }
});

it('updates Antigravity model and effort, preserves queue identity across async projectPath, and reads native queue', async () => {
  const f = await fixture();
  try {
    const projectDir = path.join(f.root, 'project-agy');
    await mkdir(projectDir, { recursive: true });
    const daemonDir = path.join(f.home, '.gemini', 'antigravity', 'daemon');
    await mkdir(daemonDir, { recursive: true });
    await writeFile(
      path.join(daemonDir, 'ls-queue.json'),
      JSON.stringify({ pid: process.pid, httpPort: 63388, httpsPort: 63387, csrfToken: 'test-csrf-agy-queue' }),
    );
    const sendBodies: unknown[] = [];
    f.fetch.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://127.0.0.1:63388/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData'
        || url === 'http://localhost:63388/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        return Response.json({
          defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' } },
          clientModelConfigs: [
            { label: 'Gemini 4 Argon (Medium)', modelId: 'gemini-4-argon-medium', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' }, quotaInfo: { remainingFraction: 0.9 } },
            { label: 'Gemini 4 Argon (High)', modelId: 'gemini-4-argon-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M419' }, quotaInfo: { remainingFraction: 0.9 } },
            { label: 'Claude Sonnet 5.5 (High)', modelId: 'claude-sonnet-5-5-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M405' }, quotaInfo: { remainingFraction: 0.9 } },
          ],
        });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory')) {
        return Response.json({
          trajectory: {
            cascadeId: agySessionId,
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_WAITING', userInput: { items: [{ text: 'Native queued Antigravity task' }] } },
            ],
          },
        });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        sendBodies.push(JSON.parse(String(init?.body)));
        return Response.json({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await f.runtime.hooks!.listen();
    const agySessionId = '88888888-8888-4888-8888-888888888888';
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: agySessionId, intent: 'Initial task without cwd' } },
    }, { extaliaHome: f.data, app: 'antigravity' });

    await vi.waitFor(async () => {
      expect((await f.host.getState()).sessions.some(s => s.observation?.nativeSessionId === agySessionId)).toBe(true);
    });
    const observedAgy = (await f.host.getState()).sessions.find(s => s.observation?.nativeSessionId === agySessionId)!;
    await f.host.createObservedInbox!(observedAgy.id);

    const q1 = await f.host.promptQueueStatus!(observedAgy.id);
    const q2 = await f.host.changePromptQueue!(observedAgy.id, { action: 'add', text: 'Queued before cwd', revision: q1.revision });
    expect(q2.items.map(i => i.text)).toEqual(['Queued before cwd']);

    // Populate projectPath asynchronously after queue initialization; queue identity must stay stable.
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: agySessionId, cwd: projectDir, intent: 'Populated cwd' } },
    }, { extaliaHome: f.data, app: 'antigravity' });
    await vi.waitFor(async () => {
      const s = (await f.host.getState()).sessions.find(item => item.id === observedAgy.id);
      expect(s?.observation?.projectPath).toBe(projectDir);
    });

    const updatedChoices = await f.host.updateObservedAntigravitySettings!(observedAgy.id, { model: 'claude-sonnet-5-5', effort: 'high' });
    expect(updatedChoices).toMatchObject({
      defaultModel: 'claude-sonnet-5-5',
      defaultEffort: 'high',
      efforts: ['high'],
      modelEfforts: {
        'gemini-4-argon': ['medium', 'high'],
        'claude-sonnet-5-5': ['high'],
      },
      observedSelection: {
        model: 'claude-sonnet-5-5',
        effort: 'high',
        canSetSettings: true,
        connectionId: 'antigravity-native',
        settingsRevision: 1,
      },
    });

    const q3 = await f.host.changePromptQueue!(observedAgy.id, { action: 'add', text: 'Send with sonnet', start: true, revision: q2.revision });
    expect(q3.items.map(i => i.text)).toContain('Send with sonnet');
    await vi.waitFor(() => {
      expect(sendBodies.length).toBeGreaterThanOrEqual(1);
    });
    expect(sendBodies[0]).toMatchObject({
      cascadeId: agySessionId,
      deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M405' } },
    });

    const nativeQueue = await f.host.observedNativeQueueStatus!(observedAgy.id);
    expect(nativeQueue.state).toBe('ready');
    expect(nativeQueue.items.map(item => item.text)).toContain('Native queued Antigravity task');

    await f.host.setHookPrivacy({ labelsOnly: true });
    const redactedQueue = await f.host.observedNativeQueueStatus!(observedAgy.id);
    expect(redactedQueue.state).toBe('private');
    expect(redactedQueue.items).toEqual([]);
  } finally {
    await f.runtime.close();
  }
});

it.each(['privacy', 'privacy restored', 'watch restored', 'workspace changed'])('withholds an in-flight Antigravity snapshot after %s', async change => {
  const f = await fixture({ ANTIGRAVITY_LS_ADDRESS: 'localhost:63388', ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-agy-read' });
  let finishRead!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { finishRead = resolve; });
  try {
    const nativeSessionId = '88888888-8888-4888-8888-888888888890';
    const project = path.join(f.root, 'project');
    await mkdir(project);
    f.fetch.mockImplementation(async (input: unknown) => {
      if (String(input).endsWith('/GetCascadeTrajectory')) return delayed;
      throw new Error('Unexpected Antigravity request');
    });
    await f.runtime.hooks!.listen();
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: nativeSessionId, cwd: project, intent: 'Watching native queue' } },
    }, { extaliaHome: f.data, app: 'antigravity' });
    const source = async () => (await f.host.getState()).sessions.find(item => item.observation?.nativeSessionId === nativeSessionId);
    await vi.waitFor(async () => { expect(await source()).toBeDefined(); });
    const id = (await source())!.id;
    const snapshot = f.host.observedNativeQueueStatus!(id);
    await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledWith(expect.stringContaining('/GetCascadeTrajectory'), expect.anything()));
    if (change.startsWith('privacy')) {
      await f.host.setHookPrivacy({ labelsOnly: true });
      if (change === 'privacy restored') await f.host.setHookPrivacy({ labelsOnly: false });
    } else if (change === 'watch restored') {
      await f.host.setObservation(id, false);
      await f.host.setObservation(id, true);
    } else {
      await f.host.saveWorkspace({ mode: 'observe', name: 'Observed project', projectLocation: project,
        permissions: { fileWrite: 'ask', commands: 'ask' },
      });
      expect((await source())!.workspaceId).toBeTruthy();
    }

    finishRead(Response.json({ trajectory: { cascadeId: nativeSessionId, queuedMessages: ['Late native prompt'] } }));
    expect(await snapshot).toEqual({ sessionId: id, state: change === 'privacy' ? 'private' : 'unavailable', items: [] });
  } finally {
    finishRead(Response.json({}));
    await f.runtime.close();
  }
});

it.each(['lost response', 'gateway error'])('pauses the Antigravity queue after a native write with %s', async failure => {
  const f = await fixture({ ANTIGRAVITY_LS_ADDRESS: 'localhost:63388', ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-agy-primary' });
  try {
    const daemonDir = path.join(f.home, '.gemini', 'antigravity', 'daemon');
    await mkdir(daemonDir, { recursive: true });
    await writeFile(path.join(daemonDir, 'ls-secondary.json'), JSON.stringify({ pid: process.pid, httpPort: 63389, csrfToken: 'test-csrf-agy-secondary' }));
    const sends: unknown[] = [];
    f.fetch.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/GetCascadeModelConfigData')) return Response.json({
        defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' } },
        clientModelConfigs: [
          { label: 'Gemini 4 Argon (Medium)', modelId: 'gemini-4-argon-medium', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' } },
        ],
      });
      if (url.endsWith('/GetCascadeTrajectory')) return Response.json({ status: 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps: [] } });
      if (url.endsWith('/SendUserCascadeMessage')) {
        sends.push({ port: new URL(url).port, body: JSON.parse(String(init?.body)) });
        if (new URL(url).port === '63389') return Response.json({});
        if (failure === 'lost response') throw new Error('Native response was lost after the message was handed off');
        return new Response(null, { status: 502 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await f.runtime.hooks!.listen();
    const nativeSessionId = '88888888-8888-4888-8888-888888888889';
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: nativeSessionId, intent: 'Antigravity ready' } },
    }, { extaliaHome: f.data, app: 'antigravity' });
    const source = async () => (await f.host.getState()).sessions.find(item => item.observation?.nativeSessionId === nativeSessionId);
    await vi.waitFor(async () => { expect(await source()).toBeDefined(); });
    const id = (await source())!.id;
    await f.host.createObservedInbox!(id);
    await f.host.updateObservedAntigravitySettings!(id, { model: 'gemini-4-argon', effort: 'medium' });
    let queue = await f.host.promptQueueStatus!(id);
    queue = await f.host.changePromptQueue!(id, { action: 'add', text: 'First prompt', revision: queue.revision });
    queue = await f.host.changePromptQueue!(id, { action: 'add', text: 'Second prompt', revision: queue.revision });
    await f.host.changePromptQueue!(id, { action: 'pause', paused: false, revision: queue.revision });

    await vi.waitFor(async () => {
      expect(await f.host.promptQueueStatus!(id)).toMatchObject({ paused: true,
        items: [{ text: 'First prompt', state: 'unknown' }, { text: 'Second prompt', state: 'pending' }],
      });
    });
    expect(sends).toEqual([{ port: '63388', body: expect.objectContaining({
      cascadeId: nativeSessionId, items: [{ text: 'First prompt' }], deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
    }) }]);
    expect((await f.host.observedInboxStatus!(id)).queued).toBe(0);
    expect((await f.host.sessionEvents(id)).every(event => event.body.type !== 'prompt.submitted' || event.body.text !== 'First prompt')).toBe(true);
  } finally {
    await f.runtime.close();
  }
});

it('holds Antigravity queue items as editable pending while cascade is running and dispatches once idle', async () => {
  const f = await fixture();
  try {
    const projectDir = path.join(f.root, 'project-agy-busy');
    await mkdir(projectDir, { recursive: true });
    const daemonDir = path.join(f.home, '.gemini', 'antigravity', 'daemon');
    await mkdir(daemonDir, { recursive: true });
    await writeFile(
      path.join(daemonDir, 'ls-busy.json'),
      JSON.stringify({ pid: process.pid, httpPort: 63389, httpsPort: 63387, csrfToken: 'test-csrf-agy-busy' }),
    );
    let cascadeStatus = 'CASCADE_RUN_STATUS_RUNNING';
    const sendBodies: Array<{ items?: Array<{ text?: string }> }> = [];
    f.fetch.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData')) {
        return Response.json({
          defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' } },
          clientModelConfigs: [
            { label: 'Gemini 4 Argon (Medium)', modelId: 'gemini-4-argon-medium', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' } },
          ],
        });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory')) {
        return Response.json({ status: cascadeStatus, trajectory: { steps: [] } });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        sendBodies.push(JSON.parse(String(init?.body)));
        return Response.json({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await f.runtime.hooks!.listen();
    const agySessionId = '99999999-9999-4999-8999-999999999999';
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: agySessionId, cwd: projectDir, intent: 'Running cascade step' } },
    }, { extaliaHome: f.data, app: 'antigravity' });

    await vi.waitFor(async () => {
      expect((await f.host.getState()).sessions.some(s => s.observation?.nativeSessionId === agySessionId)).toBe(true);
    });
    const observedAgy = (await f.host.getState()).sessions.find(s => s.observation?.nativeSessionId === agySessionId)!;
    await f.host.createObservedInbox!(observedAgy.id);
    await f.host.updateObservedAntigravitySettings!(observedAgy.id, { model: 'gemini-4-argon', effort: 'medium' });

    let q = await f.host.promptQueueStatus!(observedAgy.id);
    q = await f.host.changePromptQueue!(observedAgy.id, { action: 'add', text: 'First prompt', start: true, revision: q.revision });
    q = await f.host.changePromptQueue!(observedAgy.id, { action: 'add', text: 'Second prompt', start: true, revision: q.revision });
    q = await f.host.changePromptQueue!(observedAgy.id, { action: 'add', text: 'Third prompt', start: true, revision: q.revision });
    expect(q.paused).toBe(false);
    expect(q.canSteer).toBe(true);
    expect(q.items.every(item => item.state === 'pending')).toBe(true);
    expect(sendBodies).toHaveLength(0);

    const firstId = q.items[0]!.id;
    const secondId = q.items[1]!.id;
    const thirdId = q.items[2]!.id;

    q = await f.host.changePromptQueue!(observedAgy.id, { action: 'edit', itemId: firstId, text: 'First prompt updated', revision: q.revision });
    q = await f.host.changePromptQueue!(observedAgy.id, { action: 'reorder', itemIds: [secondId, firstId, thirdId], revision: q.revision });
    q = await f.host.changePromptQueue!(observedAgy.id, { action: 'delete', itemId: thirdId, revision: q.revision });
    expect(q.items.map(item => ({ id: item.id, text: item.text, state: item.state }))).toEqual([
      { id: secondId, text: 'Second prompt', state: 'pending' },
      { id: firstId, text: 'First prompt updated', state: 'pending' },
    ]);
    expect(sendBodies).toHaveLength(0);

    cascadeStatus = 'CASCADE_RUN_STATUS_IDLE';
    await vi.waitFor(async () => {
      const next = await f.host.promptQueueStatus!(observedAgy.id);
      expect(sendBodies.length).toBeGreaterThanOrEqual(1);
      expect(sendBodies[0]?.items).toEqual([{ text: 'Second prompt' }]);
      expect(next.items.find(item => item.id === secondId)?.state).toBe('sent');
    }, { timeout: 5000 });
  } finally {
    await f.runtime.close();
  }
});

it('retains thumbnail previews for attached images dispatched in observed Antigravity sessions', async () => {
  const f = await fixture();
  try {
    const projectDir = path.join(f.root, 'project-agy-thumb');
    await mkdir(projectDir, { recursive: true });
    const daemonDir = path.join(f.home, '.gemini', 'antigravity', 'daemon');
    await mkdir(daemonDir, { recursive: true });
    await writeFile(
      path.join(daemonDir, 'ls-thumb.json'),
      JSON.stringify({ pid: process.pid, httpPort: 63390, httpsPort: 63387, csrfToken: 'test-csrf-agy-thumb' }),
    );
    f.fetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData')) {
        return Response.json({
          defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' } },
          clientModelConfigs: [
            { label: 'Gemini 4 Argon (Medium)', modelId: 'gemini-4-argon-medium', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' } },
          ],
        });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory')) {
        return Response.json({ status: 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps: [] } });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        return Response.json({});
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await f.runtime.hooks!.listen();
    const agySessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await handleMcpJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_intent', arguments: { session_id: agySessionId, cwd: projectDir, intent: 'Ready for screenshot' } },
    }, { extaliaHome: f.data, app: 'antigravity' });

    await vi.waitFor(async () => {
      expect((await f.host.getState()).sessions.some(s => s.observation?.nativeSessionId === agySessionId)).toBe(true);
    });
    const observedAgy = (await f.host.getState()).sessions.find(s => s.observation?.nativeSessionId === agySessionId)!;
    await f.host.createObservedInbox!(observedAgy.id);
    await f.host.updateObservedAntigravitySettings!(observedAgy.id, { model: 'gemini-4-argon', effort: 'medium' });

    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const uploaded = await f.host.uploadAttachment(observedAgy.id, { name: 'shot.png', mimeType: 'image/png', data: png });
    const q = await f.host.promptQueueStatus!(observedAgy.id);
    await f.host.changePromptQueue!(observedAgy.id, {
      action: 'add',
      text: '[Attached file: shot.png]\n\nCheck screenshot',
      start: true,
      revision: q.revision,
    });

    let promptRef: string | undefined;
    await vi.waitFor(async () => {
      const events = await f.host.sessionEvents(observedAgy.id);
      const submitted = events.find(e => e.body.type === 'prompt.submitted' && e.body.text.includes('Check screenshot'));
      expect(submitted).toBeDefined();
      const body = submitted!.body as { attachments?: Array<{ name: string; kind: string; ref?: string }> };
      expect(body.attachments?.[0]).toMatchObject({ name: 'shot.png', kind: 'image' });
      expect(body.attachments?.[0]?.ref).toMatch(/^[0-9a-f]{64}$/);
      promptRef = body.attachments?.[0]?.ref;
    }, { timeout: 5000 });

    const preview = await f.host.attachmentPreview(observedAgy.id, promptRef!);
    expect(preview).toEqual({ mimeType: 'image/png', data: png });
    expect(uploaded.name).toBe('shot.png');
  } finally {
    await f.runtime.close();
  }
});

async function setupAntigravityNativeEnqueue(confirmSourceReceipt: boolean, options: { status?: string; explicitQueue?: boolean; pendingOutbox?: boolean; cascadeId?: string; extraDaemon?: boolean } = {}) {
  const f = await fixture(options.extraDaemon ? { ANTIGRAVITY_LS_ADDRESS: 'localhost:63392', ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-other' } : {});
  const nativeSessionId = '88888888-8888-4888-8888-888888888892';
  const daemonDir = path.join(f.home, '.gemini', 'antigravity', 'daemon');
  await mkdir(daemonDir, { recursive: true });
  await writeFile(path.join(daemonDir, 'ls-native-enqueue.json'), JSON.stringify({
    pid: process.pid, httpPort: 63391, csrfToken: 'test-csrf-agy-native-enqueue',
  }));
  const sourceQueue: Array<{ clientMessageId: string; text: string }> = [];
  const sentBodies: Array<Record<string, unknown>> = [];
  f.fetch.mockImplementation(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://localhost:63392/')) {
      if (url.endsWith('/GetCascadeTrajectory')) return Response.json({ trajectory: { cascadeId: 'a-different-session', queuedMessages: [] } });
      if (url.endsWith('/GetCascadeModelConfigData')) return Response.json({ clientModelConfigs: [
        { modelId: 'unrelated-medium', modelOrAlias: { model: 'OTHER_MODEL' } },
      ] });
      throw new Error('Unexpected delivery to the unrelated daemon');
    }
    if (url.endsWith('/GetCascadeModelConfigData')) return Response.json({
      defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' } },
      clientModelConfigs: [
        { label: 'Gemini 4 Argon (Medium)', modelId: 'gemini-4-argon-medium', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M418' }, quotaInfo: { remainingFraction: 0.9 } },
        { label: 'Gemini 4 Argon (High)', modelId: 'gemini-4-argon-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M419' }, quotaInfo: { remainingFraction: 0.9 } },
      ],
    });
    if (url.endsWith('/GetCascadeTrajectory')) return Response.json({
      status: options.status ?? 'CASCADE_RUN_STATUS_RUNNING',
      trajectory: { cascadeId: options.cascadeId ?? nativeSessionId, ...(options.explicitQueue === false ? {} : { queuedMessages: sourceQueue }) },
    });
    if (url.endsWith('/SendUserCascadeMessage')) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (confirmSourceReceipt) {
        const items = body.items as Array<{ text?: string }>;
        sourceQueue.push({ clientMessageId: String(body.clientMessageId), text: String(items?.[0]?.text ?? '') });
      }
      return Response.json({});
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  await f.runtime.hooks!.listen();
  await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'report_intent', arguments: { session_id: nativeSessionId, intent: 'Observe the native cascade' } },
  }, { extaliaHome: f.data, app: 'antigravity' });
  await vi.waitFor(async () => {
    expect((await f.host.getState()).sessions.some(s => s.observation?.nativeSessionId === nativeSessionId)).toBe(true);
  });
  const session = (await f.host.getState()).sessions.find(s => s.observation?.nativeSessionId === nativeSessionId)!;
  await f.host.updateObservedAntigravitySettings!(session.id, { model: 'gemini-4-argon', effort: 'medium' });
  const outbox = await f.host.promptQueueStatus!(session.id);
  if (options.pendingOutbox) await f.host.changePromptQueue!(session.id, { action: 'add', text: 'Wait in Extalia', revision: outbox.revision });
  else expect(outbox.items.filter(item => item.state !== 'sent')).toHaveLength(0);
  const status = await f.host.observedNativeQueueStatus!(session.id);
  return { f, id: session.id, nativeSessionId, sourceQueue, sentBodies, status };
}

it('enqueues Antigravity text into the selected running cascade and confirms by matching native receipt', async () => {
  const test = await setupAntigravityNativeEnqueue(true);
  try {
    expect(test.status.state).toBe('ready');
    expect(test.status.antigravityEnqueue).toMatchObject({ model: 'gemini-4-argon-medium' });
    const operationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const text = 'Review the open changes';
    const receipt = await test.f.host.enqueueObservedAntigravity!(test.id, {
      revision: test.status.antigravityEnqueue!.revision, text, operationId,
    });
    expect(receipt).toEqual({ sessionId: test.id, threadId: test.nativeSessionId, operationId, outcome: 'confirmed' });
    expect(test.sentBodies).toEqual([expect.objectContaining({
      cascadeId: test.nativeSessionId,
      clientMessageId: operationId,
      items: [{ text }],
      deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M418' } },
    })]);
    await expect(test.f.host.enqueueObservedAntigravity!(test.id, {
      revision: test.status.antigravityEnqueue!.revision, text, operationId,
    })).resolves.toMatchObject({ outcome: 'unknown' });
    expect(test.sentBodies).toHaveLength(1);
  } finally { await test.f.runtime.close(); }
});

it('does not claim Antigravity enqueue success from an HTTP response without a matching source receipt', async () => {
  const test = await setupAntigravityNativeEnqueue(false);
  try {
    const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const receipt = await test.f.host.enqueueObservedAntigravity!(test.id, {
      revision: test.status.antigravityEnqueue!.revision, text: 'Check the current behavior', operationId,
    });
    expect(receipt).toEqual({ sessionId: test.id, threadId: test.nativeSessionId, operationId, outcome: 'unknown' });
    expect(test.sentBodies).toHaveLength(1);
  } finally { await test.f.runtime.close(); }
});

it('rejects changed Antigravity source state and malformed or attachment-bearing direct submissions without sending', async () => {
  const test = await setupAntigravityNativeEnqueue(true);
  try {
    const revision = test.status.antigravityEnqueue!.revision;
    const invalidText = await test.f.host.enqueueObservedAntigravity!(test.id, {
      revision, text: 'Bad\0text', operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    });
    expect(invalidText.outcome).toBe('changed');
    const attachmentTag = await test.f.host.enqueueObservedAntigravity!(test.id, {
      revision, text: '[Attached file: private.txt]\n\nReview this file', operationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });
    expect(attachmentTag.outcome).toBe('changed');
    const attachmentPayload = await test.f.host.enqueueObservedAntigravity!(test.id, {
      revision, text: 'Review this file', operationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', attachments: ['private.txt'],
    } as never);
    expect(attachmentPayload.outcome).toBe('changed');
    test.sourceQueue.push({ clientMessageId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', text: 'Changed in Antigravity' });
    const changedQueue = await test.f.host.enqueueObservedAntigravity!(test.id, {
      revision, text: 'Review the old queue', operationId: '11111111-1111-4111-8111-111111111112',
    });
    expect(changedQueue.outcome).toBe('changed');
    expect(test.sentBodies).toHaveLength(0);
  } finally { await test.f.runtime.close(); }
});

it.each([
  ['idle cascade', { status: 'CASCADE_RUN_STATUS_IDLE' }],
  ['missing attested queue list', { explicitQueue: false }],
  ['different cascade identity', { cascadeId: 'different-cascade' }],
  ['pending Extalia outbox', { pendingOutbox: true }],
])('withholds Antigravity direct enqueue when the %s', async (_label, options) => {
  const test = await setupAntigravityNativeEnqueue(true, options);
  try {
    expect(test.status.antigravityEnqueue).toBeUndefined();
    expect(test.sentBodies).toHaveLength(0);
  } finally { await test.f.runtime.close(); }
});

it('invalidates a previously issued Antigravity enqueue grant when the selected model changes', async () => {
  const test = await setupAntigravityNativeEnqueue(true);
  try {
    const oldRevision = test.status.antigravityEnqueue!.revision;
    await test.f.host.updateObservedAntigravitySettings!(test.id, { model: 'gemini-4-argon', effort: 'high' });
    const receipt = await test.f.host.enqueueObservedAntigravity!(test.id, {
      revision: oldRevision, text: 'Use the old selection', operationId: '22222222-2222-4222-8222-222222222223',
    });
    expect(receipt.outcome).toBe('changed');
    expect(test.sentBodies).toHaveLength(0);
  } finally { await test.f.runtime.close(); }
});

it('selects the catalog and sends only to the daemon that owns the running conversation', async () => {
  const test = await setupAntigravityNativeEnqueue(true, { extraDaemon: true });
  try {
    const grant = test.status.antigravityEnqueue!;
    expect(grant.model).toBe('gemini-4-argon-medium');
    const receipt = await test.f.host.enqueueObservedAntigravity!(test.id, {
      revision: grant.revision, text: 'Use the matching conversation', operationId: '55555555-5555-4555-8555-555555555555',
    });
    expect(receipt.outcome).toBe('confirmed');
    expect(test.sentBodies).toHaveLength(1);
    expect(test.f.fetch.mock.calls.filter(([url]) => String(url).startsWith('http://localhost:63392/')
      && String(url).endsWith('/SendUserCascadeMessage'))).toHaveLength(0);
  } finally { await test.f.runtime.close(); }
});

async function setupAntigravityNativeRemoval(f: Awaited<ReturnType<typeof fixture>>, incompleteReadback = false) {
  const nativeSessionId = '88888888-8888-4888-8888-888888888893';
  const trajectoryId = 'observed-trajectory';
  const projectDirectory = path.join(f.root, 'project');
  await mkdir(projectDirectory);
  const project = await realpath(projectDirectory);
  const pending = { id: 'pending-envelope', recipient: nativeSessionId,
    deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
    // Provider Step fixture: user input “Check the release”, client message ID q1.
    stepPayload: 'CA6aARoaEwoRQ2hlY2sgdGhlIHJlbGVhc2WaAQJxMQ==' };
  const deletions: unknown[] = [];
  f.fetch.mockImplementation(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/GetCascadeTrajectory')) return Response.json({
      status: 'CASCADE_RUN_STATUS_RUNNING',
      trajectory: { cascadeId: nativeSessionId, trajectoryId, metadata: { workspaceUris: [pathToFileURL(project).href] } },
    });
    if (url.endsWith('/StreamAgentStateUpdates')) {
      const payload = Buffer.from(JSON.stringify({ update: {
        conversationId: nativeSessionId, trajectoryId, status: 'CASCADE_RUN_STATUS_RUNNING',
        pendingAgentMessagesUpdate: deletions.length
          ? { totalLength: incompleteReadback ? 1 : 0, indices: [], pendingAgentMessages: [] }
          : { totalLength: 1, indices: [0], pendingAgentMessages: [pending] },
      } }));
      const header = Buffer.alloc(5);
      header.writeUInt32BE(payload.length, 1);
      return new Response(Buffer.concat([header, payload]), { headers: { 'Content-Type': 'application/connect+json' } });
    }
    if (url.endsWith('/DeleteAgentMessage')) {
      deletions.push(JSON.parse(String(init?.body)));
      return Response.json({});
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  await f.host.saveWorkspace({ mode: 'observe', name: 'Observed project', projectLocation: project,
    permissions: { fileWrite: 'ask', commands: 'ask' } });
  await f.runtime.hooks!.listen();
  await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'report_intent', arguments: { session_id: nativeSessionId, cwd: project, intent: 'Observe the native queue' } },
  }, { extaliaHome: f.data, app: 'antigravity' });
  const findSource = async () => (await f.host.getState()).sessions.find(s => s.observation?.nativeSessionId === nativeSessionId);
  await vi.waitFor(async () => { expect(await findSource()).toBeDefined(); });
  const id = (await findSource())!.id;
  const status = await f.host.observedNativeQueueStatus!(id);
  expect(status).toMatchObject({ state: 'ready', threadId: nativeSessionId, items: [
    { id: 'q1', text: 'Check the release', antigravityRemoval: { revision: expect.any(String) } },
  ] });
  const [item] = status.items;
  return { id, nativeSessionId, deletions, envelopeId: pending.id, input: {
    itemId: item!.id, revision: item!.antigravityRemoval!.revision, operationId: '33333333-3333-4333-8333-333333333334',
  } };
}

const removalDaemon = { ANTIGRAVITY_LS_ADDRESS: 'localhost:63393', ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-agy-removal' };

it.each([
  { readback: 'complete', incomplete: false, outcome: 'confirmed' },
  { readback: 'incomplete', incomplete: true, outcome: 'unknown' },
])('reports $outcome for native Antigravity removal with $readback source readback', async ({ incomplete, outcome }) => {
  const f = await fixture(removalDaemon);
  try {
    expect(AGENT_HOST_METHODS).toContain('removeObservedAntigravity');
    expect(requiredBridgeScopeForMethod('removeObservedAntigravity')).toBe('admin');
    const test = await setupAntigravityNativeRemoval(f, incomplete);
    await expect(f.host.removeObservedAntigravity!(test.id, test.input)).resolves.toEqual({
      sessionId: test.id, threadId: test.nativeSessionId, operationId: test.input.operationId, outcome,
    });
    expect(test.deletions).toEqual([{ messageId: test.envelopeId, recipient: test.nativeSessionId }]);
    if (!incomplete) await expect(f.host.observedNativeQueueStatus!(test.id)).resolves.toMatchObject({ state: 'ready', items: [] });
    expect(f.fetch.mock.calls.map(([url]) => String(url))).not.toContainEqual(expect.stringMatching(/\/(GetCascadeModelConfigData|SendUserCascadeMessage)$/));
  } finally { await f.runtime.close(); }
});

it.each(['labels-only privacy', 'paused observation', 'pending Extalia queue'])('blocks native Antigravity removal after %s', async boundary => {
  const f = await fixture(removalDaemon);
  try {
    const test = await setupAntigravityNativeRemoval(f);
    if (boundary === 'labels-only privacy') await f.host.setHookPrivacy({ labelsOnly: true });
    else if (boundary === 'paused observation') await f.host.setObservation(test.id, false);
    else {
      const queue = await f.host.promptQueueStatus!(test.id);
      const changed = await f.host.changePromptQueue!(test.id, { action: 'add', text: 'Wait in Extalia', revision: queue.revision });
      expect(changed.items).toMatchObject([{ text: 'Wait in Extalia', state: 'pending' }]);
    }
    await expect(f.host.removeObservedAntigravity!(test.id, test.input)).resolves.toMatchObject({ outcome: 'changed' });
    expect(test.deletions).toEqual([]);
  } finally { await f.runtime.close(); }
});
