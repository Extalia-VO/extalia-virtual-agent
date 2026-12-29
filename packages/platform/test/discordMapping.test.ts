import type { Workspace } from '@extalia/core';
import { describe, expect, it } from 'vitest';
import { AGENT_HOST_METHODS, requiredBridgeScopeForMethod, suggestDiscordProject } from '../src/index.js';

const space: Workspace = {
  id: 'studio', name: 'Studio', profileId: 'default',
  projectLocation: '/projects/demo', additionalProjectLocations: ['C:\\projects\\Web_Tools\\'],
  createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z',
};

describe('Discord management boundary', () => {
  it('only exposes the server directory, trusted owners and mapping commands to administrators', () => {
    for (const method of ['discordOverview', 'configureDiscord', 'discordChannels', 'mapDiscordChannel', 'assignDiscordChannels', 'unmapDiscordChannel'] as const) {
      expect(AGENT_HOST_METHODS).toContain(method);
      expect(requiredBridgeScopeForMethod(method)).toBe('admin');
    }
  });

  it('recognizes exact decorated folder basenames, preserving the registered path', () => {
    expect(suggestDiscordProject('✈️-web-tools', [space])).toEqual({ workspaceId: space.id, projectLocation: space.additionalProjectLocations![0] });
    expect(suggestDiscordProject('Demo', [space])).toEqual({ workspaceId: space.id, projectLocation: space.projectLocation });
    expect(suggestDiscordProject('demo-staging', [space])).toBeUndefined();
    expect(suggestDiscordProject('Studio', [space])).toBeUndefined();
    expect(suggestDiscordProject('🚀', [space])).toBeUndefined();
  });

  it('does not guess across ambiguous or unsupported folders', () => {
    const another = { ...space, id: 'second', projectLocation: '/other/demo' };
    expect(suggestDiscordProject('demo', [space, another])).toBeUndefined();
    expect(suggestDiscordProject('demo', [{ ...space, mode: 'observe' }, { ...another, runtimeId: 'hermes' }])).toBeUndefined();
    expect(suggestDiscordProject('demo', [{ ...space, additionalProjectLocations: ['/other/demo'] }])).toBeUndefined();
  });
});
