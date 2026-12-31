import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ObservedCliFamily } from '@extalia/platform';
import { ObservedCliResumeService, type ObservedCliResumeTarget } from '../src/observedCliResumeService.js';
import { isExecutableFile } from '../src/executableDiscovery.js';

class FakeChild extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough();
  input = ''; kill = vi.fn(() => true);
  constructor() { super(); this.stdin.on('data', chunk => { this.input += chunk.toString(); }); }
  send(value: unknown) { this.stdout.write(`${JSON.stringify(value)}\n`); }
  close(code = 0) { this.stdout.end(); this.stderr.end(); this.emit('close', code, null); }
}
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map(work => work())); });
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
const settled = async (service: ObservedCliResumeService) => { await expect.poll(() => service.isBusy(), { timeout: 5000 }).toBe(false); };
async function fixture(family: ObservedCliFamily = 'codex', claudeQueueLifetimeMs?: number) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'extalia-resume-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, 'official-cli');
  await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  let target: ObservedCliResumeTarget | undefined = { family, sourceId: family, nativeSessionId: 'original-native-id', fingerprint: 'original-source', revision: 'generation-one', watching: true, idle: true, cwd: directory, profilePath: path.join(directory, '.profile'), model: 'original-model' };
  const children: FakeChild[] = [];
  let failSpawn = false;
  const spawnMock = vi.fn((_command: string, args: readonly string[]) => {
    if (failSpawn && !args.includes('--version')) throw new Error('secret transport error');
    const child = new FakeChild();
    if (args.includes('--version')) queueMicrotask(() => { child.emit('spawn'); child.stdout.write(family === 'claude' ? '2.1.352 (Claude Code)\n' : `${family} 1.2.3\n`); child.close(); });
    else { children.push(child); queueMicrotask(() => child.emit('spawn')); }
    return child as unknown as ChildProcessWithoutNullStreams;
  });
  const options = { file: path.join(directory, 'resume.json'), homeDirectory: directory,
    ...(claudeQueueLifetimeMs === undefined ? {} : { claudeQueueLifetimeMs }),
    env: { PATH: '', [`EXTALIA_${family.toUpperCase()}_BIN`]: executable, CODEX_API_KEY: 'codex-secret', ANTHROPIC_AUTH_TOKEN: 'claude-secret', GEMINI_API_KEY: 'gemini-secret', EXTALIA_SECRET: 'unrelated-secret' },
    checkExecutable: (file: string) => file.startsWith(directory + path.sep) ? isExecutableFile(file) : Promise.resolve(false),
    target: async () => target, archiveCommand: async () => ({ command: executable, args: ['archive-reader'] }), spawn: spawnMock as unknown as typeof spawn };
  const service = new ObservedCliResumeService(options);
  const pair = async (enableClaudeQueue?: boolean) => { const preview = await service.preview('observed-one'); return service.pair('observed-one', { reviewId: preview.reviewId, exclusiveOwnerConfirmed: true, ...(enableClaudeQueue === undefined ? {} : { enableClaudeQueue }) }); };
  const dispatch = async (operationId = 'operation-one') => service.dispatch('observed-one', { action: 'start', text: 'Continue exactly where work stopped.', operationId }, (await service.driverStatus('observed-one'))!);
  return { service, options, pair, dispatch, children, spawnMock, executable, target: () => target!, setTarget: (value: ObservedCliResumeTarget | undefined) => { target = value; }, failSpawn: () => { failSpawn = true; } };
}

describe('opt-in Claude queue', () => {
  const id = 'observed-one';
  const prompt = (operationId: string) => ({ action: 'queue' as const, operationId, text: `Prompt for ${operationId}` });
  const initialize = (child: FakeChild, session_id = 'original-native-id') => child.send({ type: 'system', subtype: 'init', session_id });
  const complete = (child: FakeChild, user_message_uuids: string[]) => child.send({ type: 'result', subtype: 'success', is_error: false,
    session_id: 'original-native-id', user_message_uuids });
  const streamFixture = async (lifetime?: number) => {
    const f = await fixture('claude', lifetime);
    f.setTarget({ ...f.target(), authorityRevision: 'reviewed-native-profile' });
    return f;
  };

  it.each(['claudeQueueBlocked', 'claudeQueueOccupied'])('rejects a stale idle grant when %s changes', async flag => {
    const f = await streamFixture(); await f.pair(true);
    const grant = (await f.service.driverStatus(id))!;
    f.setTarget({ ...f.target(), [flag]: true });
    expect((await f.service.driverStatus(id))?.actions).toEqual(['start']);
    await expect(f.service.dispatch(id, prompt('first'), grant)).rejects.toThrow();
    expect(f.children).toHaveLength(0);
    await f.service.close();
  });

  it('requires explicit consent and preserves the independently reviewed one-shot command', async () => {
    const f = await streamFixture();
    const preview = await f.service.preview(id);
    expect(preview.arguments).not.toContain('--input-format');
    expect(preview.claudeQueueArguments).toEqual(expect.arrayContaining(['--resume', 'original-native-id', '--input-format', 'stream-json', '--replay-user-messages']));
    await f.pair();
    expect((await f.service.driverStatus(id))?.actions).toEqual(['start']);
    await f.pair(true);
    expect((await f.service.driverStatus(id))?.actions).toEqual(['start', 'queue']);
    const first = await f.dispatch();
    expect(first.state).toBe('queued');
    const child = f.children[0]!;
    initialize(child); child.send({ type: 'result', subtype: 'success', is_error: false, session_id: 'original-native-id' });
    child.close(); await settled(f.service);
    expect(f.spawnMock.mock.calls.at(-1)?.[1]).not.toContain('--input-format');
    await f.service.close();
  });

  it('changes the queue pairing identity when the same Claude session is paired again', async () => {
    const f = await streamFixture();
    await f.pair();
    expect(f.service.claudeQueuePairingId(id)).toBeUndefined();
    await f.pair(true);
    const original = f.service.claudeQueuePairingId(id);
    expect(original).toEqual(expect.any(String));
    expect(original).toBe((await f.service.driverStatus(id))?.bindingId);
    await f.pair(true);
    expect(f.service.claudeQueuePairingId(id)).not.toBe(original);
    await f.service.disconnect(id);
    expect(f.service.claudeQueuePairingId(id)).toBeUndefined();
    await f.service.close();
  });

  it('submits later, verbatim UUID messages and settles merged results without replaying an operation', async () => {
    const f = await streamFixture(); await f.pair(true);
    const idle = (await f.service.driverStatus(id))!;
    await expect(f.service.dispatch(id, { ...prompt('command'), text: '/goal test' }, idle)).rejects.toThrow('plain text');
    const first = await f.service.dispatch(id, prompt('first'), idle);
    expect(first).toMatchObject({ state: 'queued', messageId: expect.any(String) });
    const child = f.children[0]!;
    expect(await f.service.driverStatus(id)).toBeUndefined();
    initialize(child);
    f.setTarget({ ...f.target(), idle: false, revision: 'transcript-has-progress' });
    const active = (await f.service.driverStatus(id))!;
    expect(active.actions).toEqual(['queue']);
    await expect(f.service.dispatch(id, prompt('stale-idle-capability'), idle)).rejects.toThrow('unavailable');
    const second = await f.service.dispatch(id, prompt('second'), active);
    expect(await f.service.dispatch(id, prompt('second'), active)).toEqual(second);
    const third = await f.service.dispatch(id, prompt('third'), active);
    const writes = child.input.trim().split('\n').map(line => JSON.parse(line));
    expect(writes).toHaveLength(3);
    expect(writes.map(row => row.uuid)).toEqual([first.messageId, second.messageId, third.messageId]);
    for (const write of writes) expect(write).toMatchObject({ priority: 'later', client_composed: true, origin: { kind: 'human' }, session_id: 'original-native-id' });
    complete(child, [first.messageId!]); complete(child, [second.messageId!, third.messageId!]);
    child.close(); await settled(f.service);
    const journal = JSON.parse(await readFile(f.options.file, 'utf8')).bindings[0].journals;
    expect(journal.map((row: { state: string }) => row.state)).toEqual(['completed', 'completed', 'completed']);
    expect(JSON.stringify(journal)).not.toContain('Prompt for');
    await f.service.close();
  });

  it('requires a saved Claude result for the same prompt, operation, session and authority', async () => {
    const f = await streamFixture();
    expect(f.service.hasClaudeQueuePairing(id)).toBe(false);
    await f.pair(true);
    expect(f.service.hasClaudeQueuePairing(id)).toBe(true);
    const request = prompt('team-move');
    const receipt = await f.service.dispatch(id, request, (await f.service.driverStatus(id))!);
    const messageId = receipt.messageId!;
    const threadId = f.target().nativeSessionId;
    const verify = (service = f.service) => service.claudeTeamReceipt(id, threadId, request.operationId, messageId, request.text);
    expect(receipt.state).toBe('queued');
    expect(await verify()).toBe('pending');
    expect(await f.service.claudeTeamCompleted(id, threadId, request.operationId, request.text)).toBe(false);
    expect(await f.service.claudeTeamReceipt(id, threadId, 'other-operation', messageId, request.text)).toBe('unknown');
    expect(await f.service.claudeTeamReceipt(id, threadId, request.operationId, 'bad-id', request.text)).toBe('unknown');
    expect(await f.service.claudeTeamReceipt(id, threadId, request.operationId, '12345678-0000-0000-0000-000000000000', request.text)).toBe('unknown');
    expect(await f.service.claudeTeamReceipt(id, threadId, request.operationId, messageId, 'Other text')).toBe('unknown');
    expect(await f.service.claudeTeamReceipt(id, 'other-thread', request.operationId, messageId, request.text)).toBe('unknown');

    const child = f.children[0]!;
    initialize(child);
    complete(child, [messageId]);
    // A receipt read races the journal write and must join that lane before it can succeed.
    expect(await verify()).toBe('confirmed');
    const journal = JSON.parse(await readFile(f.options.file, 'utf8')).bindings[0].journals[0];
    expect(journal).toMatchObject({ state: 'completed', messageId });
    expect(JSON.stringify(journal)).not.toContain(request.text);
    child.close(); await settled(f.service);
    await f.service.close();

    const restarted = await ObservedCliResumeService.create(f.options);
    expect(await verify(restarted)).toBe('confirmed');
    expect(await restarted.claudeTeamCompleted(id, threadId, request.operationId, request.text)).toBe(true);
    expect(await restarted.claudeTeamCompleted(id, threadId, request.operationId, 'Other text')).toBe(false);
    const original = f.target();
    f.setTarget({ ...original, revision: 'transcript-progress', model: 'reported-model' });
    expect(await verify(restarted)).toBe('confirmed');
    f.setTarget({ ...original, watching: false });
    expect(await verify(restarted)).toBe('unknown');
    f.setTarget({ ...original, claudeQueueBlocked: true });
    expect(await verify(restarted)).toBe('unknown');

    f.setTarget({ ...original, authorityRevision: 'different-authority' });
    expect(await verify(restarted)).toBe('unknown');
    expect(await restarted.claudeTeamCompleted(id, threadId, request.operationId, request.text)).toBe(false);
    const renewed = await restarted.preview(id);
    await restarted.pair(id, { reviewId: renewed.reviewId, exclusiveOwnerConfirmed: true, enableClaudeQueue: true });
    expect(await verify(restarted)).toBe('unknown');
    f.setTarget(original);
    const reviewed = await restarted.preview(id);
    await restarted.pair(id, { reviewId: reviewed.reviewId, exclusiveOwnerConfirmed: true, enableClaudeQueue: true });
    expect(await verify(restarted)).toBe('confirmed');
    await writeFile(f.executable, '#!/bin/sh\nexit 1\n');
    const newExecutable = await restarted.preview(id);
    await restarted.pair(id, { reviewId: newExecutable.reviewId, exclusiveOwnerConfirmed: true, enableClaudeQueue: true });
    expect(await verify(restarted)).toBe('unknown');
    await restarted.disconnect(id);
    expect(restarted.hasClaudeQueuePairing(id)).toBe(false);
    expect(await verify(restarted)).toBe('unknown');
    await restarted.close();
  });

  it('reports an unreadable receipt journal as uncertain', async () => {
    const f = await streamFixture(); await f.pair(true);
    await f.service.close();
    await writeFile(f.options.file, 'invalid JSON');
    const restarted = new ObservedCliResumeService(f.options);
    expect(await restarted.claudeTeamReceipt(id, f.target().nativeSessionId, 'team-move',
      '12345678-0000-0000-0000-000000000000', 'Review the prompt.')).toBe('unknown');
    expect(restarted.hasClaudeQueuePairing(id)).toBe(false);
    await restarted.close();
  });

  it.each(['failed result', 'missing result', 'failed save'])('retains uncertainty after %s', async failure => {
    const f = await streamFixture(); await f.pair(true);
    const request = prompt('team-move');
    const { messageId } = await f.service.dispatch(id, request, (await f.service.driverStatus(id))!);
    const child = f.children[0]!;
    initialize(child);
    if (failure === 'failed save') {
      await rm(f.options.file);
      await mkdir(f.options.file);
      complete(child, [messageId!]);
    } else if (failure === 'failed result') {
      child.send({ type: 'result', subtype: 'error_during_execution', is_error: true,
        session_id: f.target().nativeSessionId, user_message_uuids: [messageId] });
    }
    child.close(); await settled(f.service);
    expect(await f.service.claudeTeamReceipt(id, f.target().nativeSessionId, request.operationId, messageId!, request.text)).toBe('unknown');
    await f.service.close();
  });

  it.each(['throws', 'before spawn', 'before initial stdin'])('refuses a revoked Team handoff guard (%s)', async phase => {
    const f = await streamFixture(); await f.pair(true);
    const beforeWrite = vi.fn(() => true);
    if (phase === 'throws') beforeWrite.mockImplementation(() => { throw new Error('Changed'); });
    if (phase === 'before spawn') beforeWrite.mockReturnValueOnce(true).mockReturnValue(false);
    if (phase === 'before initial stdin') beforeWrite.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    const snapshot = { ...(await f.service.driverStatus(id))!, beforeWrite };
    const request = prompt('team-move');
    await expect(f.service.dispatch(id, request, snapshot)).rejects.toThrow('reviewed Claude queue');
    expect(f.children).toHaveLength(phase === 'before initial stdin' ? 1 : 0);
    if (f.children[0]) {
      expect(f.children[0].input).toBe('');
      f.children[0].close();
      await settled(f.service);
    }
    const journal = JSON.parse(await readFile(f.options.file, 'utf8')).bindings[0].journals;
    if (phase === 'throws') expect(journal).toEqual([]);
    else {
      expect(journal).toMatchObject([{ state: 'failed' }]);
      expect(await f.service.claudeTeamReceipt(id, f.target().nativeSessionId, request.operationId, journal[0].messageId, request.text)).toBe('unknown');
    }
    await f.service.close();
  });

  it('checks a revoked Team handoff guard before enqueueing to an active Claude stream', async () => {
    const f = await streamFixture(); await f.pair(true);
    const first = await f.service.dispatch(id, prompt('first'), (await f.service.driverStatus(id))!);
    const child = f.children[0]!;
    initialize(child);
    f.setTarget({ ...f.target(), idle: false, revision: 'transcript-progress' });
    const snapshot = { ...(await f.service.driverStatus(id))!, beforeWrite: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) };
    await expect(f.service.dispatch(id, prompt('team-move'), snapshot)).rejects.toThrow('changed before submission');
    expect(child.input.trim().split('\n').map(line => JSON.parse(line).uuid)).toEqual([first.messageId]);
    complete(child, [first.messageId!]);
    child.close(); await settled(f.service);
    const journal = JSON.parse(await readFile(f.options.file, 'utf8')).bindings[0].journals;
    expect(journal).toMatchObject([{ state: 'completed' }, { state: 'failed' }]);
    await f.service.close();
  });

  it.each(['mismatched identity', 'EOF', 'timeout'])('fences messages after %s with no replay', async failure => {
    const f = await streamFixture(failure === 'timeout' ? 100 : undefined); await f.pair(true);
    const snapshot = (await f.service.driverStatus(id))!;
    await f.service.dispatch(id, prompt('first'), snapshot);
    const child = f.children[0]!;
    if (failure === 'mismatched identity') initialize(child, 'different-session');
    if (failure !== 'EOF') await expect.poll(() => child.kill.mock.calls.length).toBeGreaterThan(0);
    child.close(); await settled(f.service);
    expect(await f.service.status(id)).toMatchObject({ state: 'uncertain', lastOutcome: 'unknown', operationId: 'first' });
    expect(await f.service.driverStatus(id)).toBeUndefined();
    expect((await f.service.dispatch(id, prompt('first'), snapshot)).state).toBe('unknown');
    expect(f.children).toHaveLength(1);
    await f.service.close();
  });
});

describe('reviewed official CLI resumes', () => {
  it('refuses an absent fixture CLI without probing a command from the host installation', async () => {
    const f = await fixture();
    delete f.options.env.EXTALIA_CODEX_BIN;
    await expect(f.service.preview('observed-one')).rejects.toThrow('official CLI is not installed');
    expect(f.spawnMock).not.toHaveBeenCalled();
    await f.service.close();
  });

  it('reviews configured request model separately and refuses a changed selection before pairing', async () => {
    const f = await fixture('claude');
    f.setTarget({ ...f.target(), model: 'canonical-reply-name', resumeModel: 'example-route/configured-model', resumeModelSource: 'profile' });
    const preview = await f.service.preview('observed-one');
    expect(preview).toMatchObject({ model: 'canonical-reply-name', resumeModel: 'example-route/configured-model', resumeModelSource: 'profile' });
    expect(preview.arguments).toContain('example-route/configured-model');
    expect(preview.arguments).not.toContain('canonical-reply-name');
    f.setTarget({ ...f.target(), resumeModel: 'example-route/changed-model' });
    await expect(f.service.pair('observed-one', { reviewId: preview.reviewId, exclusiveOwnerConfirmed: true })).rejects.toThrow();
    expect(f.children).toHaveLength(0);
    await f.service.close();
  });

  it('status is read-only and pairing requires the exact reviewed idle source', async () => {
    const f = await fixture();
    expect((await f.service.status('observed-one')).state).toBe('disconnected');
    expect(f.spawnMock).not.toHaveBeenCalled();
    const preview = await f.service.preview('observed-one');
    await expect(f.service.pair('observed-one', { reviewId: preview.reviewId, exclusiveOwnerConfirmed: false })).rejects.toThrow();
    f.setTarget({ ...f.target(), revision: 'replacement' });
    await expect(f.service.pair('observed-one', { reviewId: preview.reviewId, exclusiveOwnerConfirmed: true })).rejects.toThrow();
    expect(f.children).toHaveLength(0);
  });
  it('journals before spawn, resumes only the exact ID, and deduplicates while retaining ownership', async () => {
    const f = await fixture(); await f.pair();
    const snapshot = (await f.service.driverStatus('observed-one'))!;
    const input = { action: 'start' as const, text: 'Continue exactly where work stopped.', operationId: 'operation-one' };
    expect(await f.service.dispatch('observed-one', input, snapshot)).toEqual({ state: 'queued' });
    await tick();
    expect(JSON.parse(await readFile(f.options.file, 'utf8')).bindings[0].journals[0].state).toBe('inflight');
    expect(await f.service.dispatch('observed-one', input, snapshot)).toEqual({ state: 'queued' });
    await expect(f.service.dispatch('observed-one', { ...input, operationId: 'different-operation' }, snapshot)).rejects.toThrow();
    expect(f.children).toHaveLength(1); expect(f.service.isBusy()).toBe(true);
    const invocation = f.spawnMock.mock.calls.at(-1)!;
    expect(invocation[1]).toContain('original-native-id'); expect(invocation[1]).not.toContain('--last');
    const child = f.children[0]!;
    child.send({ type: 'thread.started', thread_id: 'original-native-id' }); child.send({ type: 'turn.completed' });
    expect(f.service.isBusy()).toBe(true);
    child.close(); await settled(f.service);
    expect(f.service.isBusy()).toBe(false);
    expect((await f.service.status('observed-one')).lastOutcome).toBe('completed');
    expect(await f.service.dispatch('observed-one', input, snapshot)).toEqual({ state: 'resolved' });
  });
  it('refuses stale executable and generation before spawning a resume', async () => {
    const f = await fixture(); await f.pair();
    const snapshot = (await f.service.driverStatus('observed-one'))!;
    f.setTarget({ ...f.target(), revision: 'replacement' });
    await expect(f.service.dispatch('observed-one', { action: 'start', text: 'Continue', operationId: 'operation-one' }, snapshot)).rejects.toThrow();
    f.setTarget({ ...f.target(), revision: 'generation-one' });
    await writeFile(f.executable, '#!/bin/sh\nexit 1\n');
    await expect(f.dispatch()).rejects.toThrow('executable changed');
    expect(f.children).toHaveLength(0);
  });
  it.each(['codex', 'claude'] as const)('retains one reviewed %s pairing across appended progress and repeated handovers after restart', async family => {
    const f = await fixture(family);
    f.setTarget({ ...f.target(), authorityRevision: 'stable-native-configuration',
      ...(family === 'claude' ? { resumeModel: 'configured-route', resumeModelSource: 'profile' as const } : {}) });
    const paired = await f.pair(), firstSnapshot = (await f.service.driverStatus('observed-one'))!;
    const complete = async (index: number) => {
      await tick(); const child = f.children[index]!;
      child.send(family === 'codex' ? { type: 'thread.started', thread_id: 'original-native-id' }
        : { type: 'system', subtype: 'init', session_id: 'original-native-id' });
      child.send(family === 'codex' ? { type: 'turn.completed' }
        : { type: 'result', subtype: 'success', is_error: false, session_id: 'original-native-id' });
      f.setTarget({ ...f.target(), revision: `progress-${index + 1}`,
        ...(family === 'claude' ? { model: `reported-response-model-${index + 1}` } : {}) });
      child.close();
    };
    expect(await f.dispatch('transfer-one')).toEqual({ state: 'queued' });
    await complete(0); await settled(f.service);
    expect(await f.service.status('observed-one')).toMatchObject({ state: 'ready', pairingId: paired.pairingId, lastOutcome: 'completed' });
    await expect(f.service.dispatch('observed-one', { action: 'start', text: 'Continue second handover.', operationId: 'stale-transfer' }, firstSnapshot)).rejects.toThrow();
    expect(f.children).toHaveLength(1);
    expect(await f.dispatch('transfer-two')).toEqual({ state: 'queued' });
    await complete(1); await settled(f.service); await f.service.close();
    const restarted = new ObservedCliResumeService(f.options);
    expect(await restarted.status('observed-one')).toMatchObject({ state: 'ready', pairingId: paired.pairingId, lastOutcome: 'completed' });
    expect(await restarted.dispatch('observed-one', { action: 'start', text: 'Continue exactly where work stopped.', operationId: 'transfer-two' }, firstSnapshot)).toEqual({ state: 'resolved' });
    expect(await restarted.dispatch('observed-one', { action: 'start', text: 'Continue third handover.', operationId: 'transfer-three' }, (await restarted.driverStatus('observed-one'))!)).toEqual({ state: 'queued' });
    await complete(2); await settled(restarted);
    expect(await restarted.status('observed-one')).toMatchObject({ state: 'ready', pairingId: paired.pairingId, lastOutcome: 'completed' });
    expect(f.spawnMock.mock.calls.filter(call => call[1].includes('--version'))).toHaveLength(1);
    expect(f.children).toHaveLength(3); await restarted.close();
  });
  it('still refuses changed pairing authority and a genuinely active source after its own continuation closes', async () => {
    const f = await fixture(); f.setTarget({ ...f.target(), authorityRevision: 'config-one' }); await f.pair();
    await f.dispatch(); await tick();
    const child = f.children[0]!; child.send({ type: 'thread.started', thread_id: 'original-native-id' }); child.send({ type: 'turn.completed' });
    f.setTarget({ ...f.target(), revision: 'appended-progress', idle: false }); child.close(); await settled(f.service);
    expect(await f.service.status('observed-one')).toMatchObject({ state: 'unavailable', lastOutcome: 'completed' });
    expect(await f.service.driverStatus('observed-one')).toBeUndefined();
    f.setTarget({ ...f.target(), idle: true }); expect(await f.service.status('observed-one')).toMatchObject({ state: 'ready' });
    f.setTarget({ ...f.target(), authorityRevision: 'config-two' });
    expect(await f.service.status('observed-one')).toMatchObject({ state: 'unavailable' });
    await expect(f.dispatch('changed-configuration')).rejects.toThrow(); expect(f.children).toHaveLength(1); await f.service.close();
  });
  it('requires one explicit review to upgrade a legacy pairing before accepting ordinary new progress', async () => {
    const f = await fixture(); await f.pair();
    f.setTarget({ ...f.target(), revision: 'later-progress', authorityRevision: 'stable-configuration' });
    expect(await f.service.status('observed-one')).toMatchObject({ state: 'unavailable' });
    const refreshed = await f.pair();
    f.setTarget({ ...f.target(), revision: 'even-later-progress' });
    expect(await f.service.status('observed-one')).toMatchObject({ state: 'ready', pairingId: refreshed.pairingId });
    expect(f.children).toHaveLength(0); await f.service.close();
  });
  it('refuses source mutation during archive preparation despite unchanged pairing authority', async () => {
    const f = await fixture(); f.setTarget({ ...f.target(), authorityRevision: 'stable-configuration' }); await f.pair();
    f.options.archiveCommand = async () => {
      f.setTarget({ ...f.target(), revision: 'new-progress-before-spawn' }); return { command: f.executable, args: ['archive-reader'] };
    };
    await expect(f.dispatch()).rejects.toThrow('source changed before submission');
    expect(f.children).toHaveLength(0); await f.service.close();
  });
  it('records positive failure before effect and never exposes raw spawn errors', async () => {
    const f = await fixture(); await f.pair(); f.failSpawn();
    await expect(f.dispatch()).rejects.toThrow('could not be started');
    expect((await f.service.status('observed-one')).lastOutcome).toBe('failed');
    expect(JSON.stringify(await f.service.status('observed-one'))).not.toContain('secret transport');
    expect(f.service.isBusy()).toBe(false);
  });
  it('marks wrong native identity uncertain; dropping cannot bypass reconciliation', async () => {
    const f = await fixture(); await f.pair(); await f.dispatch(); await tick();
    const child = f.children[0]!;
    child.send({ type: 'thread.started', thread_id: 'wrong-native-id' }); child.send({ type: 'turn.completed' });
    expect(child.kill).toHaveBeenCalled(); child.close(); await settled(f.service);
    expect((await f.service.status('observed-one')).state).toBe('uncertain');
    await f.service.drop('observed-one');
    await expect(f.service.preview('observed-one')).rejects.toThrow();
    await expect(f.service.reconcile('observed-one', { operationId: 'operation-one', inspected: false })).rejects.toThrow();
    f.setTarget({ ...f.target(), revision: 'new-history-after-failed-turn', model: 'updated-model' });
    await f.service.reconcile('observed-one', { operationId: 'operation-one', inspected: true });
    expect(await f.service.status('observed-one')).toMatchObject({ state: 'disconnected', lastOutcome: 'unknown' });
    const restored = new ObservedCliResumeService(f.options);
    expect(await restored.status('observed-one')).toMatchObject({ state: 'disconnected', lastOutcome: 'unknown' });
    const input = { action: 'start' as const, text: 'Continue exactly where work stopped.', operationId: 'operation-one' };
    expect(await restored.dispatch('observed-one', input, { bindingId: 'old', generation: 'old', actions: ['start'] })).toEqual({ state: 'unknown' });
    const preview = await restored.preview('observed-one');
    await restored.pair('observed-one', { reviewId: preview.reviewId, exclusiveOwnerConfirmed: true });
    expect(await restored.dispatch('observed-one', input, (await restored.driverStatus('observed-one'))!)).toEqual({ state: 'unknown' });
    expect(f.children).toHaveLength(1);
  });
  it('fences aliases of the same native conversation while running and after uncertainty', async () => {
    const f = await fixture(); await f.pair();
    const second = await f.service.preview('observed-alias');
    await f.service.pair('observed-alias', { reviewId: second.reviewId, exclusiveOwnerConfirmed: true });
    await f.dispatch(); await tick();
    expect((await f.service.status('observed-alias')).state).toBe('unavailable');
    await expect(f.service.preview('observed-alias')).rejects.toThrow();
    f.children[0]!.close(1); await settled(f.service);
    expect((await f.service.status('observed-alias')).state).toBe('uncertain');
    await expect(f.service.preview('observed-alias')).rejects.toThrow();
  });
  it('restores an unfinished journal as uncertain without spawning or replaying', async () => {
    const f = await fixture(); await f.pair(); await f.dispatch(); await tick();
    const restored = new ObservedCliResumeService(f.options);
    expect((await restored.status('observed-one')).state).toBe('uncertain');
    await expect(restored.preview('observed-one')).rejects.toThrow();
    expect(f.children).toHaveLength(1);
    const close = f.service.close(); await tick(); f.children[0]!.close(); await close;
  });
  it.each(['drop', 'close'] as const)('holds the owned-child lock until actual close during %s', async method => {
    const f = await fixture(); await f.pair(); await f.dispatch(); await tick();
    let done = false;
    const shutdown = (method === 'drop' ? f.service.drop('observed-one') : f.service.close()).then(() => { done = true; });
    await tick(); expect(done).toBe(false); expect(f.service.isBusy()).toBe(true); expect(f.children[0]!.kill).toHaveBeenCalled();
    f.children[0]!.close(); await shutdown; expect(f.service.isBusy()).toBe(false);
  });
  it('loads Gemini through ACP using the same session and cancels unsupported native approval requests', async () => {
    const f = await fixture('gemini'); await f.pair(); await f.dispatch(); await tick();
    const child = f.children[0]!;
    expect(child.input).toContain('initialize');
    child.send({ jsonrpc: '2.0', id: 1, result: { agentCapabilities: { loadSession: true } } });
    const load = child.input.trim().split('\n').map(v => JSON.parse(v)).find(v => v.method === 'session/load');
    expect(load.params).toMatchObject({ sessionId: 'original-native-id', cwd: f.target().cwd, mcpServers: [{ name: 'extalia_handover' }] });
    expect(child.input).not.toContain('session/new');
    child.send({ jsonrpc: '2.0', id: 2, result: {} });
    expect(child.input).toContain('session/prompt');
    child.send({ jsonrpc: '2.0', id: 42, method: 'session/request_permission', params: { sessionId: 'original-native-id', options: [{ optionId: 'allow', kind: 'allow_once' }] } });
    expect(child.input).toContain('"outcome":{"outcome":"cancelled"}');
    child.send({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } }); child.close(); await settled(f.service);
    expect((await f.service.status('observed-one')).lastOutcome).toBe('completed');
  });
  it('does not accept a success event without native identity or malformed stream', async () => {
    const f = await fixture('claude'); await f.pair(); await f.dispatch(); await tick();
    const child = f.children[0]!;
    child.send({ type: 'result', subtype: 'success', is_error: false }); child.stdout.write('not-json\n'); child.close(); await settled(f.service);
    expect((await f.service.status('observed-one')).state).toBe('uncertain');
  });
});
