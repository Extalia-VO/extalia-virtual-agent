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
  expect(await adapters.discover()).toEqual([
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
