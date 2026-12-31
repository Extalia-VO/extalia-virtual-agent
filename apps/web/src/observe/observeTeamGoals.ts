import { linkedTeamGoalState, teamSourceText, validTeamSourceLink, type ObservedCodexNativeQueueStatus, type SessionSummary, type TeamSourceLink } from '@extalia/platform';

export const MAX_TEAM_GOAL_LENGTH = 8000;

export interface ImportedTeamGoal { key: string; text: string; source?: TeamSourceLink; attachMatchingDraft?: true }
export interface TeamGoalDraft {
  text: string;
  source?: TeamSourceLink;
  revision: number;
  incoming: ImportedTeamGoal[];
  seen: ReadonlySet<string>;
}

export function emptyTeamGoalDraft(): TeamGoalDraft {
  return { text: '', revision: 0, incoming: [], seen: new Set() };
}

/** An explicit handoff can fill an empty consultation; another draft always keeps its text. */
export function importTeamGoal(draft: TeamGoalDraft, incoming: ImportedTeamGoal, canFill: boolean): TeamGoalDraft {
  if (!incoming.text.trim() || draft.seen.has(incoming.key)
    || (incoming.source !== undefined && !validTeamSourceLink(incoming.source))) return draft;
  const seen = new Set([...draft.seen, incoming.key]);
  const attach = incoming.attachMatchingDraft && incoming.source?.sourceId === 'antigravity'
    && incoming.source.goalId !== undefined && draft.text === incoming.text;
  if (canFill && !draft.source && (!draft.text.trim() || attach) && !draft.incoming.length) {
    return { ...draft, text: incoming.text, source: incoming.source, revision: draft.revision + 1, seen };
  }
  return { ...draft, incoming: [...draft.incoming, incoming], seen };
}

export function resolveImportedGoal(draft: TeamGoalDraft, key: string, include: boolean): TeamGoalDraft {
  const incoming = draft.incoming.find(item => item.key === key);
  if (!incoming) return draft;
  if (include && (draft.source || (incoming.source && draft.text.trim()))) return draft;
  const remaining = draft.incoming.filter(item => item !== incoming);
  if (!include) return { ...draft, incoming: remaining };
  const text = [draft.text, incoming.text].filter(part => part.trim()).join('\n\n');
  return { ...draft, text, source: incoming.source, revision: draft.revision + 1, incoming: remaining };
}

export function editTeamGoalDraft(draft: TeamGoalDraft, text: string): TeamGoalDraft {
  return draft.source || draft.text === text ? draft : { ...draft, text, revision: draft.revision + 1 };
}

export function refreshTeamGoalDraft(draft: TeamGoalDraft, status?: ObservedCodexNativeQueueStatus): TeamGoalDraft {
  const text = draft.source && teamSourceText(draft.source, status);
  return text && text !== draft.text ? { ...draft, text } : draft;
}

export function detachTeamGoalDraft(draft: TeamGoalDraft, status?: ObservedCodexNativeQueueStatus): TeamGoalDraft {
  return draft.source
    ? { ...refreshTeamGoalDraft(draft, status), source: undefined, revision: draft.revision + 1 }
    : draft;
}

/** Source refreshes keep the same draft. Local edits and explicit handoffs create a new revision. */
export function clearTeamGoalDraft(draft: TeamGoalDraft, revision: number): TeamGoalDraft {
  return draft.revision === revision ? { ...draft, text: '', source: undefined, revision: revision + 1 } : draft;
}

export function sameTeamSourceLink(a?: TeamSourceLink, b?: TeamSourceLink): boolean {
  if (a === undefined && b === undefined) return true;
  return validTeamSourceLink(a) && validTeamSourceLink(b)
    && a.sourceId === b.sourceId && a.sessionId === b.sessionId && a.threadId === b.threadId && a.itemId === b.itemId && a.goalId === b.goalId
    && a.codexCreatedAt === b.codexCreatedAt;
}

export function teamSourceState(source: TeamSourceLink, status?: ObservedCodexNativeQueueStatus, approvedText?: string) {
  if (!validTeamSourceLink(source)) return 'changed';
  if (!status) return 'unavailable';
  if (status.sessionId !== source.sessionId) return 'changed';
  if (status.state !== 'ready') return status.state;
  if (status.threadId !== source.threadId) return 'changed';
  if (source.goalId !== undefined && !status.goal?.instanceId) return 'unavailable';
  if (source.codexCreatedAt !== undefined && status.goal?.codexCreatedAt !== source.codexCreatedAt) return 'changed';
  if (source.itemId === undefined && approvedText !== undefined && status.goal?.status !== 'active') {
    const state = linkedTeamGoalState(source, approvedText, status);
    return state === 'active' ? 'ready' : state;
  }
  if (source.sourceId !== 'antigravity' && source.itemId === undefined
    && status.goal?.instanceId === undefined && status.goal?.status === 'paused') return 'paused';
  return teamSourceText(source, status) ? 'ready' : 'changed';
}

export function validTeamGoal(goal: string): boolean {
  return !!goal.trim() && !goal.includes('\0') && goal.length <= MAX_TEAM_GOAL_LENGTH;
}

export function moveQueuedGoal(ids: readonly string[], source: string, target: string): string[] | undefined {
  const from = ids.indexOf(source), to = ids.indexOf(target);
  if (from < 0 || to < 0 || from === to) return undefined;
  const next = [...ids];
  next.splice(from, 1);
  next.splice(to, 0, source);
  return next;
}

/** Navigation never falls back to a different conversation in the same workspace. */
export function queuedSourceSession(sessions: readonly SessionSummary[], workspaceId: string, source: TeamSourceLink) {
  if (!workspaceId || !validTeamSourceLink(source)) return;
  const matches = sessions.filter(session => session.control === 'observed'
    && session.observation?.sourceId === source.sourceId && session.observation.nativeSessionId === source.threadId);
  const session = matches[0];
  if (matches.length === 1 && session?.id === source.sessionId && session.workspaceId === workspaceId
    && !session.pendingApprovalId && session.observation?.watching && session.observation.status === 'watching') return session;
}
