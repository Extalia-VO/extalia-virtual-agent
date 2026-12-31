import {
  MAX_TEAM_QUEUED_GOALS, teamSourceInbox,
  type AgentHostApi, type ObservedCodexNativeQueueStatus, type ObserveTeamSnapshot, type TeamPolicy,
  type TeamSourceImport, type TeamSourceLink,
} from '@extalia/platform';
import { sameTeamSourceLink } from './observeTeamGoals';

function sameRecipients(a: TeamPolicy, b: TeamPolicy): boolean {
  return !!a.supervisor && a.supervisor.id === b.supervisor?.id && a.supervisor.model === b.supervisor.model
    && a.workers.length === b.workers.length
    && a.workers.every((worker, i) => worker.id === b.workers[i]?.id && worker.model === b.workers[i]?.model);
}

export function matchesSourceSelection(snapshot: ObserveTeamSnapshot, sourceId: TeamSourceLink['sourceId'],
  status: ObservedCodexNativeQueueStatus, entries: readonly TeamSourceImport[]): boolean {
  if (!snapshot.sourceInbox || !snapshot.sourceLinks || !snapshot.routeKey || !snapshot.supervisor || !snapshot.queue
    || !entries.length || snapshot.queue.length + entries.length > MAX_TEAM_QUEUED_GOALS
    || new Set(entries.map(entry => entry.id)).size !== entries.length) return false;
  const available = teamSourceInbox(sourceId, status, snapshot.queue, snapshot.runs, snapshot);
  let offset = 0;
  for (const entry of entries) {
    if (!entry.id || snapshot.queue.some(row => row.id === entry.id) || snapshot.runs.some(run => run.id === entry.id)) return false;
    while (offset < available.length && !sameTeamSourceLink(available[offset]?.source, entry.source)) offset++;
    if (available[offset++]?.goal !== entry.goal) return false;
  }
  return true;
}

/** Check every original and appended row, including the bindings that were actually approved. */
export function confirmsSourceImport(before: ObserveTeamSnapshot, after: ObserveTeamSnapshot, entries: readonly TeamSourceImport[]) {
  if (!entries.length || !before.queue || !after.queue || !before.workspaceId || before.workspaceId !== after.workspaceId
    || after.revision !== before.revision + 1 || after.queuePaused !== true || !after.sourceInbox || !after.sourceLinks
    || after.queue.length !== before.queue.length + entries.length || !sameRecipients(before, after)
    || !!before.defaultForObserve !== !!after.defaultForObserve) return false;
  const rows = after.queue, existing = before.queue;
  return [...existing, ...entries].every((item, i) => {
    const row = rows[i];
    return !!row && row.id === item.id && row.goal === item.goal && sameTeamSourceLink(row.source, item.source)
      && sameRecipients(existing[i] ?? before, row);
  });
}

/** A lost acknowledgement can follow an atomic commit. Read once, never replay an import. */
export async function importTeamSources(rpc: NonNullable<AgentHostApi['observeTeam']>, before: ObserveTeamSnapshot,
  entries: TeamSourceImport[]): Promise<ObserveTeamSnapshot | undefined> {
  const { workspaceId, routeKey, revision } = before;
  if (!workspaceId || !routeKey) return;
  try {
    const result = await rpc({ action: 'importSourceQueue', workspaceId, revision, routeKey, entries });
    if (confirmsSourceImport(before, result, entries)) return result;
  } catch { /* Confirm a possible commit using a separate read. */ }
  const latest = await rpc({ action: 'read', workspaceId });
  if (confirmsSourceImport(before, latest, entries)) return latest;
}
