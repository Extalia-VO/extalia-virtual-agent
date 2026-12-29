import { newTeamMemberId, type AgentTeam, type OperatingProfile, type TeamMember } from '@extalia/core';
import type { HostState } from '@extalia/platform';
import type { Messages } from '../i18n';
import { manualMember, memberAllowedModels, TEAM_MAX_MEMBER_MODELS } from '../office/team';
import { profileDraft, type ProfileDraft } from './profileDraft';

export type Starter = Messages['operatingProfiles']['starters'][number];

/** A starter never authorizes writes, contacts a planner, or picks among multiple connections. */
export function startProfile(starter: Starter, state: Pick<HostState, 'connections' | 'sessions'>): ProfileDraft {
  const connection = state.connections.length === 1 ? state.connections[0] : undefined;
  const allowedModels = connection?.model ? [connection.model] : [];
  const members: TeamMember[] = [];
  const occupied = state.sessions.flatMap(session => session.agentName ? [session.agentName] : []);
  for (const { role, task, soul } of starter.members) {
    members.push({ ...manualMember(members, allowedModels, role, undefined, occupied), task, soul, access: 'read' });
  }
  return {
    ...profileDraft(), name: starter.name, purpose: starter.purpose, personality: starter.personality,
    leadRole: starter.leadRole, leadTask: starter.leadTask, connectionId: connection?.id ?? '',
    team: { enabled: true, members, allowedModels },
  };
}

/** Carry over reviewed defaults. Assignments, session history and character IDs stay separate. */
export function copyProfile(source: OperatingProfile, name: string): ProfileDraft {
  const draft = profileDraft(source);
  delete draft.id;
  delete draft.expectedRevision;
  if (draft.team) {
    delete draft.team.updatedAt;
    for (const member of draft.team.members) member.id = newTeamMemberId();
  }
  return { ...draft, name: name.slice(0, 120), createRequestId: crypto.randomUUID() };
}

/** Quick choices reorder approved models only. The full editor owns adding models and connections. */
export function selectWorkerModel(team: AgentTeam, memberId: string, model: string): AgentTeam {
  const member = team.members.find(item => item.id === memberId);
  if (!member) return team;
  const approved = memberAllowedModels(member, team.allowedModels, team.connections);
  if (!approved.includes(model)) return team;
  const previous = member.models.length ? member.models : approved;
  const models = [model, ...previous.filter(item => item !== model)].slice(0, TEAM_MAX_MEMBER_MODELS);
  return { ...team, members: team.members.map(item => item === member ? { ...member, models } : item) };
}
