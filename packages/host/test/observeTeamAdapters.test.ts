import { afterEach, expect, it, vi } from 'vitest';
import { requiredBridgeScopeForMethod } from '@extalia/platform';
import { ObserveTeamCli } from '../src/observeTeamCli.js';
import { ObserveClaude } from '../src/observeClaude.js';
import { observeTeamAdapters } from '../src/observeTeamAdapters.js';

afterEach(() => vi.restoreAllMocks());

it('keeps consultation RPC admin-only and maps only verified model families to automatic effort', async () => {
  expect(requiredBridgeScopeForMethod('observeTeam')).toBe('admin');
  const discover = vi.spyOn(ObserveTeamCli.prototype, 'discover').mockResolvedValue([
    { id: 'a', name: 'Antigravity', models: ['gemini-neon-medium', 'gemini-neon-high', 'gemini-helium-low'] },
    { id: 'old', name: 'Claude', models: [], issue: 'unsupported' },
  ]);
  vi.spyOn(ObserveClaude.prototype, 'discover').mockResolvedValue([{ id: 'b', name: 'Claude Code', models: ['Opus'] }]);
  const agy = vi.spyOn(ObserveTeamCli.prototype, 'ask').mockResolvedValue('answer');
  const claude = vi.spyOn(ObserveClaude.prototype, 'ask').mockResolvedValue('review');
  const adapters = observeTeamAdapters({ env: {}, homeDirectory: '' });
  const signal = new AbortController().signal;
  expect((await adapters.discover()).runtimes).toEqual([
    { id: 'a', name: 'Antigravity', models: ['gemini-neon', 'gemini-helium'] },
    { id: 'b', name: 'Claude Code', models: ['Opus'] },
  ]);
  await adapters.ask({ id: 'a', model: 'gemini-neon' }, 'check', signal);
  expect(agy).toHaveBeenCalledWith({ id: 'a', model: 'gemini-neon-medium' }, 'check', signal);
  await adapters.ask({ id: 'b', model: 'Opus' }, 'review', signal);
  expect(claude).toHaveBeenCalledTimes(1);
  discover.mockResolvedValue([]);
  await adapters.discover();
  await expect(adapters.ask({ id: 'a', model: 'gemini-neon' }, 'check', signal)).rejects.toThrow();
  expect(agy).toHaveBeenCalledTimes(1);
});

it.each([false, true])('keeps only verified routes when the Claude probe fails=%s', async claudeFails => {
  const local = { id: 'a', name: 'Codex', models: ['codex'] };
  const claude = { id: 'b', name: 'Claude Code', models: ['Opus'] };
  vi.spyOn(ObserveTeamCli.prototype, 'discover').mockResolvedValueOnce([local])
    .mockImplementation(async () => {
      if (!claudeFails) throw new Error('Local probe failed');
      return [local];
    });
  vi.spyOn(ObserveClaude.prototype, 'discover').mockResolvedValueOnce([claude])
    .mockImplementation(async () => {
      if (claudeFails) throw new Error('Claude probe failed');
      return [claude];
    });
  const askLocal = vi.spyOn(ObserveTeamCli.prototype, 'ask').mockResolvedValue('local');
  const askClaude = vi.spyOn(ObserveClaude.prototype, 'ask').mockResolvedValue('claude');
  const adapters = observeTeamAdapters({ env: {}, homeDirectory: '' });
  const signal = new AbortController().signal;
  expect(await adapters.discover()).toEqual({ runtimes: [local, claude], partial: false });
  const ready = claudeFails ? local : claude;
  const unavailable = claudeFails ? claude : local;
  expect(await adapters.discover()).toEqual({ runtimes: [ready], partial: true });
  await expect(adapters.ask({ id: ready.id, model: ready.models[0]! }, 'check', signal))
    .resolves.toBe(claudeFails ? 'local' : 'claude');
  await expect(adapters.ask({ id: unavailable.id, model: unavailable.models[0]! }, 'check', signal)).rejects.toThrow();
  expect(askLocal).toHaveBeenCalledTimes(claudeFails ? 1 : 0);
  expect(askClaude).toHaveBeenCalledTimes(claudeFails ? 0 : 1);
});

it('fails discovery if a probe rejects with no verified routes and recovers when both probes return', async () => {
  const local = { id: 'a', name: 'Codex', models: ['codex'] };
  const discoverLocal = vi.spyOn(ObserveTeamCli.prototype, 'discover').mockResolvedValueOnce([local]).mockResolvedValue([]);
  vi.spyOn(ObserveClaude.prototype, 'discover').mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('Transient probe failure')).mockResolvedValue([]);
  const askLocal = vi.spyOn(ObserveTeamCli.prototype, 'ask').mockResolvedValue('answer');
  const adapters = observeTeamAdapters({ env: {}, homeDirectory: '' });
  const signal = new AbortController().signal;
  await adapters.discover();
  await expect(adapters.discover()).rejects.toThrow('Team runtime discovery failed');
  await expect(adapters.ask({ id: local.id, model: local.models[0]! }, 'check', signal)).rejects.toThrow();
  expect(askLocal).not.toHaveBeenCalled();
  expect(await adapters.discover()).toEqual({ runtimes: [], partial: false });
  expect(discoverLocal).toHaveBeenCalledTimes(3);
});
