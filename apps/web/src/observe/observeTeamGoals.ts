export const MAX_TEAM_GOAL_LENGTH = 8000;

export interface ImportedTeamGoal { key: string; text: string }
export interface TeamGoalDraft {
  text: string;
  incoming: ImportedTeamGoal[];
  seen: ReadonlySet<string>;
}

export function emptyTeamGoalDraft(): TeamGoalDraft {
  return { text: '', incoming: [], seen: new Set() };
}

/** An explicit handoff can fill an empty consultation; another draft always keeps its text. */
export function importTeamGoal(draft: TeamGoalDraft, incoming: ImportedTeamGoal, canFill: boolean): TeamGoalDraft {
  if (!incoming.text.trim() || draft.seen.has(incoming.key)) return draft;
  const seen = new Set([...draft.seen, incoming.key]);
  if (canFill && !draft.text.trim() && !draft.incoming.length) return { ...draft, text: incoming.text, seen };
  return { ...draft, incoming: [...draft.incoming, incoming], seen };
}

export function resolveImportedGoal(draft: TeamGoalDraft, key: string, include: boolean): TeamGoalDraft {
  const incoming = draft.incoming.find(item => item.key === key);
  if (!incoming) return draft;
  const text = include ? [draft.text, incoming.text].filter(part => part.trim()).join('\n\n') : draft.text;
  return { ...draft, text, incoming: draft.incoming.filter(item => item !== incoming) };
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
