import { validTeamSourceLink, type ObserveTeamRequest, type ObserveTeamSnapshot, type TeamSourceInspection, type TeamSourceLink } from '@extalia/platform';
import { useEffect, useState } from 'react';

type ReadTeam = (request: ObserveTeamRequest) => Promise<ObserveTeamSnapshot>;
type OpenSource = (source: TeamSourceLink) => (() => void) | undefined;
type Results = ReadonlyMap<string, TeamSourceInspection>;

/** One read per distinct watched conversation. The selected conversation has its own reader. */
export function inspectionGroups(snapshot: ObserveTeamSnapshot, selected: string | undefined, openSource: OpenSource) {
  const groups = new Map<string, string[]>();
  for (const { source, id } of snapshot.queue ?? []) {
    if (!validTeamSourceLink(source) || source.sessionId === selected || !openSource(source)) continue;
    const key = JSON.stringify([source.sourceId, source.sessionId, source.threadId]);
    const ids = groups.get(key) ?? [];
    ids.push(id);
    groups.set(key, ids);
  }
  return [...groups.values()];
}

/** Stagger reads to avoid competing with dispatch. A failed, hidden or expired read revokes the review. */
export function watchTeamSources(read: ReadTeam, workspaceId: string, revision: number, groups: string[][],
  publish: (rows: Results) => void) {
  const rows = new Map<string, TeamSourceInspection>();
  const expiry = new Map<string[], ReturnType<typeof setTimeout>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let epoch = 0, index = 0;
  async function poll() {
    if (!groups.length || document.hidden) return;
    const current = epoch, ids = groups[index]!;
    let reply: ObserveTeamSnapshot | undefined;
    try {
      reply = await read({ action: 'inspectQueuedSource', workspaceId, revision, itemId: ids[0]! });
    } catch { /* A disappeared session must also clear any earlier comparison text. */ }
    if (current !== epoch || document.hidden) return;
    const results = reply?.workspaceId === workspaceId && reply.revision === revision && Array.isArray(reply.queuedSources)
      ? reply.queuedSources : [];
    for (const itemId of ids) {
      const matching = results.filter(row => row?.itemId === itemId);
      rows.set(itemId, matching.length === 1 ? matching[0]! : { itemId, state: 'unavailable' });
    }
    publish(new Map(rows));
    clearTimeout(expiry.get(ids));
    expiry.set(ids, setTimeout(() => {
      for (const id of ids) rows.delete(id);
      publish(new Map(rows));
    }, 20_000));
    index = (index + 1) % groups.length;
    timer = setTimeout(poll, index === 0 ? 6000 : 400);
  }
  function stop() {
    epoch++;
    clearTimeout(timer);
    for (const timeout of expiry.values()) clearTimeout(timeout);
    expiry.clear();
    rows.clear();
    index = 0;
  }
  function visibility() {
    stop();
    publish(new Map());
    if (!document.hidden) timer = setTimeout(poll, 0);
  }
  if (!document.hidden) timer = setTimeout(poll, 0);
  document.addEventListener('visibilitychange', visibility);
  return () => {
    stop();
    document.removeEventListener('visibilitychange', visibility);
  };
}

export function useTeamSourceInspections(read: ReadTeam | undefined, workspaceId: string, active: boolean,
  snapshot: ObserveTeamSnapshot | null, selected: string | undefined, openSource?: OpenSource): Results | undefined {
  const [view, setView] = useState<{ key: string; read: ReadTeam; rows: Results }>();
  const groups = read && active && openSource && snapshot?.sourceLinks && snapshot.queueSourceInspection
    && snapshot.workspaceId === workspaceId ? inspectionGroups(snapshot, selected, openSource) : [];
  const revision = snapshot?.revision;
  // Session navigation callbacks are recreated on every host refresh. Restart only if eligibility changed.
  const key = groups.length ? JSON.stringify(groups) : '';
  const scope = JSON.stringify([workspaceId, revision, key]);
  useEffect(() => {
    if (!key || !read || revision === undefined) return;
    return watchTeamSources(read, workspaceId, revision, JSON.parse(key), rows => setView({ key: scope, read, rows }));
  }, [read, workspaceId, revision, key, scope]);
  if (view && (view.key !== scope || view.read !== read)) setView(undefined);
  if (!key) return;
  return view?.key === scope && view.read === read ? view.rows : new Map();
}
