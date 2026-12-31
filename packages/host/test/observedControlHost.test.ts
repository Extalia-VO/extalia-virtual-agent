import type * as childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AGENT_HOST_METHODS, type ObservedControlStatus } from '@extalia/platform';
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
it.skipIf(process.platform === 'win32')('delivers observed Antigravity prompts directly via native agentapi send-message when installed', async () => {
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
      agentApiPath,
      `#!/bin/sh\nprintf '{"args":["%s","%s","%s","%s"],"ls":"%s","csrf":"%s"}' "$1" "$2" "$3" "$4" "$ANTIGRAVITY_LS_ADDRESS" "$ANTIGRAVITY_CSRF_TOKEN" > ${JSON.stringify(logPath)}\n`,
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
    const initialQueue = await f.host.promptQueueStatus!(observed.id);
    await f.host.changePromptQueue!(observed.id, {
      action: 'add',
      text: 'Hello directly from Extalia composer!',
      start: true,
      revision: initialQueue.revision,
    });

    await vi.waitFor(async () => {
      const recorded = JSON.parse(await readFile(logPath, 'utf8')) as { args: string[]; ls: string; csrf: string };
      expect(recorded).toEqual({
        args: [
          'send-message',
          '--title=Extalia Prompt',
          nativeSessionId,
          'Hello directly from Extalia composer!',
        ],
        ls: 'localhost:63377',
        csrf: 'test-csrf-123',
      });
    });

    await vi.waitFor(async () => {
      const events = await f.host.sessionEvents(observed.id);
      expect(events.some(e => e.body.type === 'prompt.submitted' && e.body.text === 'Hello directly from Extalia composer!')).toBe(true);
    });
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
