import type { AgentTeam, OperatingProfile } from '@extalia/core';
import type { AgentHostApi, HostState } from '@extalia/platform';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WorkspaceProfilePicker } from '../src/operatingProfiles/WorkspaceProfilePicker';
import { MESSAGES } from '../src/i18n';
import { TeamRoster } from '../src/operatingProfiles/TeamRoster';
import { profileInput } from '../src/operatingProfiles/profileDraft';
import { copyProfile, selectWorkerModel, startProfile } from '../src/operatingProfiles/teamLibrary';
import { teamProblem } from '../src/office/team';

const state = { connections: [{ id: 'conn-1', name: 'Local', model: 'model-a' }], sessions: [] } as unknown as HostState;
const team: AgentTeam = {
  enabled: true, allowedModels: ['model-a', 'model-b', 'model-c'],
  connections: [{ connectionId: 'conn-2', allowedModels: ['worker-a', 'worker-b'] }],
  members: [
    { id: 'worker-1', name: 'Reviewer', role: 'Testing', task: 'Find missing tests', models: ['model-b', 'model-c'], soul: 'Be precise', access: 'read' },
    { id: 'worker-2', name: 'Writer', role: 'Documentation', connectionId: 'conn-2', models: [], access: 'write', scope: ['docs'] },
  ],
};

describe('reusable team library', () => {
  it.each(['en', 'id'] as const)('creates editable read-only workers from the selected model in %s without a workspace', language => {
    const text = MESSAGES[language].operatingProfiles;
    expect(text.starters[0]!.members).toHaveLength(5);
    for (const starter of text.starters) {
      const draft = startProfile(starter, state);
      const saved = profileInput(draft);
      expect(saved.defaults.connectionId).toBe('conn-1');
      expect(saved.purpose).toBe(starter.purpose);
      expect(saved.defaults.lead?.task).toBe(starter.leadTask);
      const roster = saved.defaults.team!;
      expect(teamProblem(roster)).toBeUndefined();
      expect(new Set(roster.members.map(item => item.id)).size).toBe(starter.members.length);
      expect(new Set(roster.members.map(item => item.name)).size).toBe(starter.members.length);
      starter.members.forEach((member, index) => {
        expect(roster.members[index]).toMatchObject({ ...member, access: 'read', models: ['model-a'] });
      });
      roster.members[0]!.role = 'Edited';
      expect(startProfile(starter, state).team!.members[0]!.role).toBe(starter.members[0]!.role);
    }
  });

  it('keeps model approval pending when connections are ambiguous', () => {
    const draft = startProfile(MESSAGES.en.operatingProfiles.starters[0]!, {
      sessions: [], connections: [...state.connections, { ...state.connections[0]!, id: 'conn-2' }],
    });
    expect(draft.connectionId).toBe('');
    expect(teamProblem(draft.team!)).toBe('models');
  });

  it('duplicates a saved roster as an independent create operation, including nested settings', () => {
    const stamp = '2026-01-01T00:00:00.000Z';
    const source: OperatingProfile = { id: 'op-test', name: 'Review', revision: 4, createdAt: stamp, updatedAt: stamp,
      defaults: { connectionId: 'conn-1', lead: { soul: 'Direct' }, team: { ...team, updatedAt: stamp } } };
    const draft = copyProfile(source, 'Copy');
    expect(draft.team!.members[0]!.id).not.toBe(team.members[0]!.id);
    expect(draft.team!.updatedAt).toBeUndefined();
    draft.team!.members[1]!.scope!.push('notes');
    draft.team!.connections![0]!.allowedModels.push('worker-c');
    const payload = profileInput(draft);
    expect(payload.id).toBeUndefined();
    expect(payload.expectedRevision).toBeUndefined();
    expect(payload.createRequestId).toBeTruthy();
    expect(payload.defaults.lead?.soul).toBe('Direct');
    expect(team.members[1]!.scope).toEqual(['docs']);
    expect(team.connections![0]!.allowedModels).toEqual(['worker-a', 'worker-b']);
  });

  it('allows reordering within an approved connection and never crosses a connection boundary', () => {
    expect(selectWorkerModel(team, 'worker-2', 'model-a')).toBe(team);
    expect(selectWorkerModel(team, 'worker-1', 'worker-a')).toBe(team);
    const next = selectWorkerModel(team, 'worker-1', 'model-c');
    expect(next.members[0]!.models).toEqual(['model-c', 'model-b']);
    expect(next.members[1]).toBe(team.members[1]);
    expect(selectWorkerModel(next, 'worker-2', 'worker-b').members[1]!.models).toEqual(['worker-b', 'worker-a']);
    expect(team.members[1]!.models).toEqual([]);
  });

  it('also supports a folder override for the only registered folder in a workspace', () => {
    const stamp = '2026-01-01T00:00:00.000Z';
    const profiles: OperatingProfile[] = [{ id: 'op-test', name: 'Review', revision: 1, createdAt: stamp, updatedAt: stamp, defaults: {} }];
    const markup = renderToStaticMarkup(createElement(WorkspaceProfilePicker, {
      t: MESSAGES.en, profiles, onState: () => undefined,
      agents: { setWorkspaceOperatingProfile: async () => state } as unknown as AgentHostApi,
      workspace: { id: 'ws-test', name: 'Test', projectLocation: '/example/docs' } as HostState['workspaces'][number],
    }));
    expect(markup).toContain(MESSAGES.en.operatingProfiles.projectTeam('docs'));
  });

  it('renders the actual model fallback, task and personality in read-only mode', () => {
    const markup = renderToStaticMarkup(createElement(TeamRoster, { t: MESSAGES.en, team, connections: state.connections }));
    expect(markup).toContain('model-b → model-c');
    expect(markup).toContain('worker-a → worker-b');
    expect(markup).toContain('Find missing tests');
    expect(markup).toContain('Be precise');
    expect(markup).not.toContain('combobox');
  });
});
