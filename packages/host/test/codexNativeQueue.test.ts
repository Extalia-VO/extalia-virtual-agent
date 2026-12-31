import * as childProcess from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexNativeQueueError, projectCodexNativeGoal, readCodexNativeQueue } from '../src/codexNativeQueue.js';

const fixtureSources = vi.hoisted(() => new Map<string, string>());
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, spawn: vi.fn((bin: string, args: string[], options: childProcess.SpawnOptions) => {
    const source = fixtureSources.get(bin);
    return source ? actual.spawn(process.execPath, [source, ...args], options) : actual.spawn(bin, args, options);
  }) };
});
const roots: string[] = [], threadId = '11111111-1111-4111-8111-111111111111';
afterEach(async () => { fixtureSources.clear(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const row = (input: unknown[] = [{ type: 'text', text: 'waiting prompt' }], id = 'queue-one') => ({ id, clientUserMessageId: `message-${id}`, input });
async function fixture(reply = `send({id:2,result:{data:[${JSON.stringify(row())}]}});`, setup = '', goalReply = `send({id:3,error:{code:-32601,message:'unsupported'}});`) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'extalia-native-queue-'))); roots.push(root);
  await mkdir(path.join(root, 'trusted-profile'));
  const bin = path.join(root, 'fixture-codex'), source = path.join(root, 'fixture.mjs'), capture = path.join(root, 'capture.jsonl');
  await writeFile(source, `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(process.env.CAPTURE,JSON.stringify({pid:process.pid,args:process.argv.slice(2),home:process.env.HOME,codexHome:process.env.CODEX_HOME,cwd:process.cwd()})+'\\n');
const send = value => process.stdout.write(JSON.stringify(value)+'\\n');
${setup}
createInterface({input:process.stdin}).on('line',line=>{
const message=JSON.parse(line); appendFileSync(process.env.CAPTURE,JSON.stringify(message)+'\\n');
if(message.method==='initialize')send({id:1,result:{userAgent:'fixture'}});
if(message.method==='thread/queue/list'){${reply}}
if(message.method==='thread/goal/get'){${goalReply}}
});`);
  fixtureSources.set(bin, source);
  return { bin, codexHome: path.join(root, 'trusted-profile'), env: { HOME: root, CODEX_HOME: path.join(root, 'wrong-profile'), CAPTURE: capture }, cwd: root, threadId, capture };
}
async function captured(file: string) { return (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }
function expectReaped(pid: number) { expect(() => process.kill(pid, 0)).toThrow(); }
function pngThumbnail(bytes = 68, width = 1, height = 1) {
  const image = Buffer.alloc(bytes);
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64').copy(image);
  image.writeUInt32BE(width, 16); image.writeUInt32BE(height, 20);
  return 'data:image/png;base64,' + image.toString('base64');
}

describe('read-only public native Codex queue', () => {
  it('reads the queue and optional goal in the exact supplied profile, then reaps the client', async () => {
    const f = await fixture();
    expect(await readCodexNativeQueue(f)).toEqual({ items: [{ id: 'queue-one', text: 'waiting prompt', nonTextItems: 0 }] });
    const [launch, ...messages] = await captured(f.capture);
    expect(launch).toMatchObject({ args: ['app-server', '--listen', 'stdio://'], home: f.env.HOME, codexHome: f.codexHome, cwd: f.cwd });
    expect(messages.map(message => message.method)).toEqual(['initialize', 'initialized', 'thread/queue/list', 'thread/goal/get']);
    expect(messages[0].params.capabilities).toEqual({ experimentalApi: true });
    expect(messages[2].params).toEqual({ threadId, limit: 50 });
    expect(messages[3].params).toEqual({ threadId });
    expectReaped(launch.pid);
  });
  it('keeps a valid Codex creation timestamp for distinguishing replacements without relying on usage counters', () => {
    const goal = { threadId, objective: 'Check changes', status: 'active', updatedAt: 125, tokensUsed: 7 };
    expect(projectCodexNativeGoal({ goal: { ...goal, createdAt: 120 } }, threadId))
      .toEqual({ objective: goal.objective, status: 'active', codexCreatedAt: 120 });
    for (const createdAt of [undefined, null, '121', 0, -1, 1.5, Infinity]) {
      expect(projectCodexNativeGoal({ goal: { ...goal, createdAt } }, threadId)).not.toHaveProperty('codexCreatedAt');
    }
  });

  it('projects a native goal, an absent goal, and a malformed goal independently of the queue', async () => {
    const ready = await fixture(undefined, '', `send({id:3,result:{goal:{threadId:${JSON.stringify(threadId)},objective:'Shared task',status:'paused',path:'/private/rollout.jsonl'}}});`);
    expect((await readCodexNativeQueue(ready)).goal).toEqual({ objective: 'Shared task', status: 'paused' });
    const absent = await fixture(undefined, '', `send({id:3,result:{goal:null}});`);
    expect((await readCodexNativeQueue(absent)).goal).toBeNull();
    const wrong = await fixture(undefined, '', `send({id:3,result:{goal:{threadId:'different',objective:'Unrelated private text',status:'active'}}});`);
    expect(await readCodexNativeQueue(wrong)).toEqual({ items: [{ id: 'queue-one', text: 'waiting prompt', nonTextItems: 0 }] });
  });
  it('joins text safely and returns bounded display metadata without paths, URLs or sensitive identities', async () => {
    const inputs = [{ type: 'text', text: '<b>first</b>', text_elements: [{ placeholder: 'hidden' }] }, { type: 'text', text: 'second' },
      { type: 'localImage', path: '/private/image.png' }, { type: 'image', fileId: 'private-file' }, { type: 'audio', url: 'https://example.com/private' },
      { type: 'localAudio', path: '/private/audio' }, { type: 'skill', name: 'private-name', path: '/private/skill' }, { type: 'mention', name: 'private-person', path: '/private/mention' },
      { type: 'image' }, { type: 'audio' }];
    const f = await fixture(`send({id:2,result:${JSON.stringify({ data: [row(inputs)] })}});`);
    const result = await readCodexNativeQueue(f);
    expect(result).toEqual({ items: [{ id: 'queue-one', text: '<b>first</b>\nsecond', nonTextItems: 8, attachments: [
      { kind: 'image', name: 'image.png' }, { kind: 'image' }, { kind: 'audio' }, { kind: 'audio', name: 'audio' },
      { kind: 'skill' }, { kind: 'file' }, { kind: 'image' }, { kind: 'audio' },
    ] }] });
    expect(JSON.stringify(result)).not.toMatch(/private|https:|\/private/);
  });
  it('sanitizes cross-platform local basenames and never reads local files', async () => {
    const inputs = [{ type: 'localImage', path: 'C:\\private\\image\n.png' }, { type: 'localAudio', path: '/missing/' + 'a'.repeat(201) },
      { type: 'localImage', path: '/private/..' }, { type: 'localAudio', path: '/private/' }];
    const f = await fixture(`send({id:2,result:${JSON.stringify({ data: [row(inputs)] })}});`);
    expect((await readCodexNativeQueue(f)).items[0]?.attachments).toEqual([
      { kind: 'image', name: 'image.png' }, { kind: 'audio', name: 'a'.repeat(200) }, { kind: 'image' }, { kind: 'audio' },
    ]);
  });
  it('includes only validated inline PNG previews while retaining invalid or remote image metadata', async () => {
    const valid = pngThumbnail();
    const urls = [valid, 'https://example.com/private.png', 'data:image/svg+xml;base64,PHN2Zy8+', pngThumbnail(68, 1025), valid + '=', 'file:///private/image.png'];
    const f = await fixture(`send({id:2,result:${JSON.stringify({ data: [row(urls.map(url => ({ type: 'image', url })))] })}});`);
    expect((await readCodexNativeQueue(f)).items[0]?.attachments).toEqual([
      { kind: 'image', thumbnail: valid }, ...urls.slice(1).map(() => ({ kind: 'image' })),
    ]);
  });
  it('counts every nontext input while bounding descriptors to eight per item and previews to eight globally', async () => {
    const url = pngThumbnail();
    const data = Array.from({ length: 50 }, (_, index) => row(Array.from({ length: 10 }, () => ({ type: 'image', url })), `queue-${index}`));
    const f = await fixture(`send({id:2,result:${JSON.stringify({ data })}});`);
    const result = await readCodexNativeQueue(f);
    expect(result.items.every(item => item.nonTextItems === 10 && item.attachments?.length === 8)).toBe(true);
    expect(result.items.flatMap(item => item.attachments ?? []).filter(item => item.thumbnail)).toHaveLength(8);
    expect(result.items.flatMap(item => item.attachments ?? [])).toHaveLength(400);
  });
  it('bounds aggregate preview URI bytes and preserves kind metadata when the budget is exhausted', async () => {
    const url = pngThumbnail(70_000);
    const data = Array.from({ length: 5 }, (_, index) => row([{ type: 'image', url }], `queue-${index}`));
    const f = await fixture(`send({id:2,result:${JSON.stringify({ data })}});`);
    const attachments = (await readCodexNativeQueue(f)).items.flatMap(item => item.attachments ?? []);
    expect(attachments.filter(item => item.thumbnail)).toHaveLength(2);
    expect(attachments.reduce((sum, item) => sum + (item.thumbnail?.length ?? 0), 0)).toBeLessThanOrEqual(256 * 1024);
    expect(attachments.at(-1)).toEqual({ kind: 'image' });
  });
  it('uses the exact profile directory as cwd when the observed source has no workspace', async () => {
    const f = await fixture();
    await readCodexNativeQueue({ ...f, cwd: undefined });
    expect((await captured(f.capture))[0].cwd).toBe(f.codexHome);
  });
  it('bounds entries, text length and aggregate UTF-8 bytes, and marks hidden remaining pages', async () => {
    const data = Array.from({ length: 50 }, (_, index) => row([{ type: 'text', text: '😀'.repeat(8001) }], `queue-${index}`));
    const f = await fixture(`send({id:2,result:${JSON.stringify({ data, nextCursor: 'more' })}});`);
    const result = await readCodexNativeQueue(f);
    expect(result.items).toHaveLength(50); expect(result.truncated).toBe(true);
    expect(result.items[0]?.text).toHaveLength(16_000);
    expect(result.items.every(item => item.text.length <= 16_000 && !item.text.endsWith('\ud83d'))).toBe(true);
    expect(result.items.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0)).toBeLessThanOrEqual(256 * 1024);
    expect(result.items.at(-1)).toMatchObject({ text: '', truncated: true });
  });
  it.each([-32601, -32602])('distinguishes unsupported method/params without exposing error text (%i)', async code => {
    const f = await fixture(`send({id:2,error:{code:${code},message:'/private/provider-secret'}});`);
    await expect(readCodexNativeQueue(f)).rejects.toMatchObject({ state: 'unsupported', message: expect.not.stringContaining('provider-secret') });
    expectReaped((await captured(f.capture))[0].pid);
  });
  it.each([
    `send({id:2,result:{data:[{id:'x',clientUserMessageId:'m',input:[{type:'text'}]}]}});`,
    `send({id:2,result:{data:[${JSON.stringify(row())},${JSON.stringify(row())}]}});`,
    `send({id:2,result:{data:[],nextCursor:123}});`,
    `send({id:2,result:{data:Array(51).fill(${JSON.stringify(row())})}});`,
    `send({id:99,result:{data:[]}});`,
    `process.stdout.write('invalid-json\\n');`,
    `process.stdout.write(Buffer.from([255,10]));`,
    `send({id:2,result:${JSON.stringify({ data: [row([{ type: 'localImage' }])] })}});`,
    `send({id:2,result:${JSON.stringify({ data: [row([{ type: 'localAudio', path: 'invalid\0path' }])] })}});`,
    `send({id:2,result:${JSON.stringify({ data: [row([{ type: 'skill', path: '/private/skill' }])] })}});`,
    `send({id:2,result:${JSON.stringify({ data: [row([{ type: 'mention', name: 'private' }])] })}});`,
  ])('fails closed on malformed responses without returning partial queue text', async reply => {
    const f = await fixture(reply);
    await expect(readCodexNativeQueue(f)).rejects.toBeInstanceOf(CodexNativeQueueError);
  });
  it('does not answer native callbacks or issue any follow-up request', async () => {
    const f = await fixture(`send({id:'approval',method:'item/permissions/requestApproval',params:{}}); setInterval(()=>{},1000);`);
    await expect(readCodexNativeQueue(f)).rejects.toMatchObject({ state: 'unavailable' });
    expect((await captured(f.capture)).slice(1).map(message => message.method)).toEqual(['initialize', 'initialized', 'thread/queue/list']);
  });
  it.each(['stdout', 'stderr'])('bounds %s and confirms watchdog cleanup', async stream => {
    const f = await fixture(`process.${stream}.write('x'.repeat(${stream === 'stdout' ? 2 * 1024 * 1024 + 1 : 64 * 1024 + 1})); setInterval(()=>{},1000);`);
    await expect(readCodexNativeQueue(f)).rejects.toMatchObject({ state: 'unavailable', cleanupUnconfirmed: false });
    expectReaped((await captured(f.capture))[0].pid);
  });
  it('times out an unresponsive reader without retrying and observes actual child exit', async () => {
    const f = await fixture('setInterval(()=>{},1000);');
    const spawn = vi.mocked(childProcess.spawn); spawn.mockClear();
    await expect(readCodexNativeQueue(f, { timeoutMs: 300 })).rejects.toMatchObject({ state: 'unavailable', cleanupUnconfirmed: false });
    expect(spawn).toHaveBeenCalledOnce(); expectReaped(spawn.mock.results[0]!.value.pid!);
  });
  it('aborts an admitted read and drains its exact child', async () => {
    const f = await fixture('setInterval(()=>{},1000);'), abort = new AbortController();
    const result = readCodexNativeQueue({ ...f, signal: abort.signal }).catch(error => error);
    await vi.waitFor(async () => expect((await captured(f.capture)).some(message => message.method === 'thread/queue/list')).toBe(true));
    abort.abort(); expect(await result).toMatchObject({ state: 'unavailable', cleanupUnconfirmed: false });
    expectReaped((await captured(f.capture))[0].pid);
  });
  it('rejects invalid or already-aborted inputs before spawn and never substitutes another profile', async () => {
    const f = await fixture(), abort = new AbortController(); abort.abort();
    const spawn = vi.mocked(childProcess.spawn); spawn.mockClear();
    for (const override of [{ threadId: '../wrong' }, { codexHome: 'relative' }, { cwd: 'relative' }, { signal: abort.signal }]) {
      await expect(readCodexNativeQueue({ ...f, ...override })).rejects.toBeInstanceOf(CodexNativeQueueError);
    }
    expect(spawn).not.toHaveBeenCalled();
  });
});
