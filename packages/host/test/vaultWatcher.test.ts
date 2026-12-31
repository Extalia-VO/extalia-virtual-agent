import { EventEmitter } from 'node:events';
import type { FSWatcher, WatchEventType, WatchListener } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeSyncReport } from '@extalia/platform';
import { VaultWatcher, isVaultChange, scanVault, type VaultWatcherOptions } from '../src/vaultWatcher.js';

const roots: string[] = [];
const watchers: VaultWatcher[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (watchers.length) watchers.pop()!.stop();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function vault(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'extalia-watch-'))); roots.push(root);
  return root;
}

function report(patch: Partial<KnowledgeSyncReport> = {}): KnowledgeSyncReport {
  return { mode: 'incremental', at: new Date().toISOString(), generation: 1, notes: 1, added: 0, updated: 1, removed: 0, unchanged: 0, unresolvedLinks: 0, renamed: [], renamedTotal: 0, skipped: [], skippedTotal: 0, vaultCreated: false, ...patch };
}

function fakeWatch() {
  const watchers: Array<{ emitter: FSWatcher; close: ReturnType<typeof vi.fn>; emitChange: (eventType: WatchEventType, filename: string | null) => void }> = [];
  const watch = ((_root: string, _options: unknown, listener?: WatchListener<string | Buffer>) => {
    const emitter = new EventEmitter() as FSWatcher;
    const close = vi.fn();
    emitter.close = close;
    watchers.push({
      emitter,
      close,
      emitChange: (eventType, filename) => { listener?.(eventType, filename); },
    });
    return emitter;
  }) as unknown as NonNullable<VaultWatcherOptions['watch']>;
  return { watch, watchers };
}

function harness(root: string | undefined, patch: Partial<VaultWatcherOptions> = {}) {
  const calls: number[] = [];
  const indexed: KnowledgeSyncReport[] = [];
  let active = true;
  let result: () => Promise<KnowledgeSyncReport> = async () => report();
  const watcher = new VaultWatcher({
    root: () => root, active: () => active, mode: 'poll', pollMs: 60_000, tickMs: 60_000, quietMs: 1_500, maxWaitMs: 10_000, retryBaseMs: 5_000, retryMaxMs: 40_000,
    sync: () => { calls.push(Date.now()); return result(); }, onIndexed: value => { indexed.push(value); }, ...patch,
  });
  watchers.push(watcher);
  return { watcher, calls, indexed, setActive: (value: boolean) => { active = value; }, setResult: (next: () => Promise<KnowledgeSyncReport>) => { result = next; } };
}

describe('vault change filter', () => {
  it('counts Markdown notes and possible folders, never hidden paths or other files', () => {
    expect(isVaultChange('change', 'Notes/Idea.md')).toBe(true);
    expect(isVaultChange('rename', 'Idea.MD')).toBe(true);
    expect(isVaultChange('rename', 'Projects')).toBe(true);
    expect(isVaultChange('change', null)).toBe(true);
    expect(isVaultChange('change', '.obsidian/workspace.json')).toBe(false);
    expect(isVaultChange('rename', '.trash/Old.md')).toBe(false);
    expect(isVaultChange('change', 'Notes/.draft.md')).toBe(false);
    expect(isVaultChange('change', '.git\\index')).toBe(false);
    expect(isVaultChange('change', 'Images/photo.png')).toBe(false);
    expect(isVaultChange('change', 'Projects')).toBe(false);
  });

  it('scans names, sizes and mtimes of visible Markdown notes only, bounded', async () => {
    const root = await vault();
    await mkdir(path.join(root, 'A', '.hidden'), { recursive: true });
    await mkdir(path.join(root, '.obsidian'), { recursive: true });
    await writeFile(path.join(root, 'A', 'One.md'), '# One');
    await writeFile(path.join(root, 'A', '.hidden', 'Two.md'), '# Two');
    await writeFile(path.join(root, '.obsidian', 'app.json'), '{}');
    await writeFile(path.join(root, 'picture.png'), 'x');
    expect([...(await scanVault(root, 100))!.keys()]).toEqual([path.join('A', 'One.md')]);
    expect(await scanVault(root, 2)).toBeUndefined();
  });
});

describe('vault watcher debounce', () => {
  it('syncs once after a quiet period, and at most maxWait after the first change of a burst', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { watcher, calls, indexed } = harness(undefined);
    watcher.start();
    const start = Date.now();
    watcher.notify('change', 'A.md');
    await vi.advanceTimersByTimeAsync(1_000);
    watcher.notify('change', 'B.md');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual([start + 2_500]);
    expect(indexed).toHaveLength(1);
    // A steady stream of edits: synced 10 s after its first change, not never.
    const burst = Date.now();
    for (let index = 0; index < 14; index++) { watcher.notify('change', `N${index}.md`); await vi.advanceTimersByTimeAsync(1_000); }
    expect(calls[1]).toBe(burst + 10_000);
    // Ignored paths never schedule anything.
    await vi.advanceTimersByTimeAsync(20_000);
    const count = calls.length;
    watcher.notify('change', '.obsidian/workspace.json');
    watcher.notify('change', 'img.png');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(count);
  });

  it('coalesces changes during a running sync into exactly one more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { watcher, calls, setResult } = harness(undefined);
    let finish!: () => void;
    setResult(() => new Promise(resolve => { finish = () => resolve(report()); }));
    watcher.start();
    watcher.notify('change', 'A.md');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(calls).toHaveLength(1);
    for (const name of ['B.md', 'C.md', 'D.md']) watcher.notify('change', name);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(1);
    setResult(async () => report({ updated: 0 }));
    finish();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(2);
  });

  it('backs off after failures and keeps the change pending; never syncs while the daemon is down', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { watcher, calls, setResult, setActive, indexed } = harness(undefined, { tickMs: 15_000 });
    setResult(async () => { throw new Error('vault_unavailable'); });
    watcher.start();
    watcher.notify('change', 'A.md');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(3);
    // Daemon down: the pending change waits; the watcher never starts it.
    setActive(false);
    setResult(async () => report());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3);
    setActive(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls).toHaveLength(4);
    expect(indexed).toHaveLength(1);
  });
});

describe('vault watcher on a real folder', () => {
  it('polls when recursive watching is not used, ignoring hidden and non-Markdown files', async () => {
    const root = await vault();
    await writeFile(path.join(root, 'A.md'), '# A');
    const { watcher, calls } = harness(root, { mode: 'poll', pollMs: 1_000, quietMs: 50, maxWaitMs: 100 });
    watcher.start();
    await vi.waitFor(() => expect(watcher.state()).toBe('polling'));
    await new Promise(resolve => setTimeout(resolve, 1_200));
    await mkdir(path.join(root, '.obsidian'));
    await writeFile(path.join(root, '.obsidian', 'workspace.json'), '{}');
    await writeFile(path.join(root, 'image.png'), 'x');
    await new Promise(resolve => setTimeout(resolve, 1_300));
    expect(calls).toHaveLength(0);
    await writeFile(path.join(root, 'B.md'), '# B');
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3_000, interval: 50 });
  }, 10_000);

  it.runIf(process.platform === 'darwin' || process.platform === 'win32')('watches recursively on macOS and Windows', async () => {
    const root = await vault();
    const notes = path.join(root, 'Notes');
    await mkdir(notes);
    const { watcher, calls, setResult } = harness(root, { mode: 'auto', pollMs: 1_000, quietMs: 50, maxWaitMs: 200 });
    const seen: string[] = [];
    const record = (file: string) => async () => {
      const content = await readFile(path.join(notes, file), 'utf8').catch(() => '');
      if (content) seen.push(content);
      return report();
    };
    setResult(record('Primer.md'));
    watcher.start();
    await vi.waitFor(() => expect(watcher.state()).toBe('watching'));
    // Let the initial metadata baseline scan finish before priming.
    await new Promise(resolve => setTimeout(resolve, 150));
    await writeFile(path.join(notes, 'Primer.md'), '# Primer');
    await vi.waitFor(() => expect(seen).toContain('# Primer'), { timeout: 3_000, interval: 50 });
    // Let duplicate setup or primer notifications settle before recording the baseline.
    await new Promise(resolve => setTimeout(resolve, 250));
    const baseline = calls.length;
    await mkdir(path.join(root, '.obsidian'));
    await writeFile(path.join(root, '.obsidian', 'workspace.json'), '{}');
    await new Promise(resolve => setTimeout(resolve, 1_200));
    expect(calls).toHaveLength(baseline);
    setResult(record('Deep.md'));
    await writeFile(path.join(notes, 'Deep.md'), '# Deep');
    await vi.waitFor(() => expect(seen).toContain('# Deep'), { timeout: 3_000, interval: 50 });
    expect(calls.length).toBeGreaterThan(baseline);
  }, 10_000);

  it('follows nothing while the daemon is down or the folder is missing', async () => {
    const root = await vault();
    const { watcher, setActive } = harness(path.join(root, 'missing'), { mode: 'poll' });
    watcher.start();
    await watcher.refresh();
    expect(watcher.state()).toBe('off');
    const other = harness(root, { mode: 'poll' });
    other.setActive(false);
    other.watcher.start();
    await other.watcher.refresh();
    expect(other.watcher.state()).toBe('off');
    setActive(false);
  });
});

describe('vault watcher native reconciliation', () => {
  it('reconciles silent nested edits in auto mode, ignores hidden paths and symlinks, and avoids redundant sync after fast native events', async () => {
    const root = await vault();
    const outside = await vault();
    await mkdir(path.join(root, 'Notes'), { recursive: true });
    await writeFile(path.join(root, 'Notes', 'Initial.md'), '# Initial');
    await writeFile(path.join(outside, 'Linked.md'), '# Linked');
    const injected = fakeWatch();
    const { watcher, calls } = harness(root, {
      mode: 'auto',
      platform: 'darwin',
      pollMs: 1_000,
      quietMs: 50,
      maxWaitMs: 200,
      watch: injected.watch,
    });
    watcher.start();
    await vi.waitFor(() => expect(watcher.state()).toBe('watching'));
    // Let the initial metadata baseline scan finish before creating files.
    await new Promise(resolve => setTimeout(resolve, 150));

    // Hidden paths and symlinks must not trigger reconciliation.
    await mkdir(path.join(root, '.obsidian'), { recursive: true });
    await writeFile(path.join(root, '.obsidian', 'workspace.json'), '{}');
    await writeFile(path.join(root, 'Notes', '.draft.md'), '# Hidden');
    if (process.platform !== 'win32') {
      await symlink(path.join(outside, 'Linked.md'), path.join(root, 'Notes', 'Linked.md'));
      await symlink(outside, path.join(root, 'External'));
    }
    await new Promise(resolve => setTimeout(resolve, 1_200));
    expect(calls).toHaveLength(0);

    // Silent nested edit (native watcher emits nothing) is caught by reconciliation.
    await writeFile(path.join(root, 'Notes', 'Silent.md'), '# Silent');
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3_000, interval: 50 });

    // Fast native event with a duplicate: single fast sync, no redundant reconcile sync after pollMs.
    await writeFile(path.join(root, 'Notes', 'Fast.md'), '# Fast');
    injected.watchers[0]!.emitChange('rename', 'Notes/Fast.md');
    injected.watchers[0]!.emitChange('change', 'Notes/Fast.md');
    await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 500, interval: 25 });
    await new Promise(resolve => setTimeout(resolve, 1_250));
    expect(calls).toHaveLength(2);

    // A silent edit after a successful native event must NOT be swallowed.
    await writeFile(path.join(root, 'Notes', 'SilentAfterFast.md'), '# SilentAfterFast');
    await vi.waitFor(() => expect(calls).toHaveLength(3), { timeout: 3_000, interval: 50 });
  }, 10_000);

  it('defaults native auto reconciliation to 60 seconds when pollMs is omitted', async () => {
    const root = await vault();
    await mkdir(path.join(root, 'Notes'), { recursive: true });
    await writeFile(path.join(root, 'Notes', 'Initial.md'), '# Initial');
    const injected = fakeWatch();
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const { watcher } = harness(root, {
        mode: 'auto',
        platform: 'darwin',
        pollMs: undefined,
        quietMs: 50,
        maxWaitMs: 200,
        tickMs: 120_000,
        watch: injected.watch,
      });
      watcher.start();
      await vi.waitFor(() => expect(watcher.state()).toBe('watching'));
      await vi.waitFor(() => expect(timeoutSpy.mock.calls.some(call => call[1] === 60_000)).toBe(true), { timeout: 2_000, interval: 25 });
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('delivers fast native events independently in watch mode', async () => {
    const root = await vault();
    await mkdir(path.join(root, 'Notes'), { recursive: true });
    const injected = fakeWatch();
    const { watcher, calls } = harness(root, {
      mode: 'watch',
      platform: 'darwin',
      pollMs: 1_000,
      quietMs: 50,
      maxWaitMs: 200,
      watch: injected.watch,
    });
    watcher.start();
    await vi.waitFor(() => expect(watcher.state()).toBe('watching'));
    injected.watchers[0]!.emitChange('change', 'Notes/Fast.md');
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 500, interval: 25 });
  });

  it('ignores native hidden folder events and syncs nested Markdown in watch mode', async () => {
    const root = await vault();
    const injected = fakeWatch();
    const { watcher, calls } = harness(root, { mode: 'watch', platform: 'darwin', pollMs: 60_000, quietMs: 50, maxWaitMs: 200, watch: injected.watch });
    watcher.start();
    await vi.waitFor(() => expect(watcher.state()).toBe('watching'));
    for (const [event, file] of [['rename', '.obsidian'], ['change', '.obsidian/workspace.json'], ['rename', '.obsidian\\app.json']] as const) {
      injected.watchers[0]!.emitChange(event, file);
    }
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(calls).toHaveLength(0);
    injected.watchers[0]!.emitChange('change', 'Notes/Deep.md');
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 500, interval: 25 });
  });

  it('closes native watcher and reconciler on root switch, daemon down, and stop', async () => {
    const first = await vault();
    const second = await vault();
    await mkdir(path.join(first, 'Notes'), { recursive: true });
    await mkdir(path.join(second, 'Notes'), { recursive: true });
    let currentRoot: string | undefined = first;
    let active = true;
    const calls: number[] = [];
    const injected = fakeWatch();
    const watcher = new VaultWatcher({
      root: () => currentRoot,
      active: () => active,
      mode: 'auto',
      platform: 'darwin',
      pollMs: 1_000,
      tickMs: 60_000,
      quietMs: 50,
      maxWaitMs: 200,
      watch: injected.watch,
      sync: async () => { calls.push(Date.now()); return report(); },
    });
    watchers.push(watcher);
    watcher.start();
    await vi.waitFor(() => expect(injected.watchers).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 100));

    // Root switch closes old watcher and ignores edits in the old root.
    currentRoot = second;
    await watcher.refresh();
    expect(injected.watchers[0]!.close).toHaveBeenCalledTimes(1);
    expect(injected.watchers).toHaveLength(2);
    await writeFile(path.join(first, 'Notes', 'OldRoot.md'), '# Old');
    await new Promise(resolve => setTimeout(resolve, 1_150));
    expect(calls).toHaveLength(0);

    // Daemon down closes watcher and ignores edits.
    active = false;
    await watcher.refresh();
    expect(injected.watchers[1]!.close).toHaveBeenCalledTimes(1);
    expect(watcher.state()).toBe('off');
    await writeFile(path.join(second, 'Notes', 'WhileDown.md'), '# Down');
    await new Promise(resolve => setTimeout(resolve, 1_150));
    expect(calls).toHaveLength(0);

    // Stop closes reopened watcher and prevents further syncs.
    active = true;
    await watcher.refresh();
    expect(injected.watchers).toHaveLength(3);
    watcher.stop();
    expect(injected.watchers[2]!.close).toHaveBeenCalledTimes(1);
    expect(watcher.state()).toBe('off');
    await writeFile(path.join(second, 'Notes', 'AfterStop.md'), '# Stopped');
    await new Promise(resolve => setTimeout(resolve, 1_150));
    expect(calls).toHaveLength(0);
  }, 10_000);

  it('does not sync the new root from a queued event or old listener after root switch', async () => {
    const first = await vault();
    const second = await vault();
    await mkdir(path.join(first, 'Notes'), { recursive: true });
    await mkdir(path.join(second, 'Notes'), { recursive: true });
    let currentRoot: string | undefined = first;
    const calls: string[] = [];
    const injected = fakeWatch();
    const watcher = new VaultWatcher({
      root: () => currentRoot,
      active: () => true,
      mode: 'auto',
      platform: 'darwin',
      pollMs: 60_000,
      tickMs: 60_000,
      quietMs: 150,
      maxWaitMs: 500,
      watch: injected.watch,
      sync: async () => { calls.push(currentRoot ?? 'none'); return report(); },
    });
    watchers.push(watcher);
    watcher.start();
    await vi.waitFor(() => expect(injected.watchers).toHaveLength(1));

    // Queue an event on the old root, then switch roots before the debounce fires.
    injected.watchers[0]!.emitChange('change', 'Notes/Queued.md');
    currentRoot = second;
    await watcher.refresh();
    expect(injected.watchers[0]!.close).toHaveBeenCalledTimes(1);
    expect(injected.watchers).toHaveLength(2);

    // Late event from the closed old listener must also be ignored.
    injected.watchers[0]!.emitChange('change', 'Notes/Stale.md');
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(calls).toHaveLength(0);
  });
});
