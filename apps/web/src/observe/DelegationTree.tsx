import { sourceLabel } from '@extalia/core';
import type { ExtaliaEvent } from '@extalia/protocol';
import type { WorkerItem } from '../chat/transcript';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import type { ObservedSubagentRow } from './ObservedSubagents';
import { delegationCalls } from './delegationCalls';
import './delegationTree.css';

type Evidence = { runtime?: string; model?: string };
/** A spawn is reported by the parent. Attribute child activity only after
 * that invocation starts, ending the association when the id is reused. */
export function workerEvidence(events: readonly ExtaliaEvent[], sessionId: string) {
  const active = new Map<string, Evidence>();
  const evidence = new Map<string, Evidence>();
  const seen = new Set<string>();
  for (const { id, sessionId: owner, agentId, body, source } of events) {
    if (owner !== sessionId || seen.has(id)) continue;
    seen.add(id);
    const actor = agentId && active.get(agentId);
    if (actor && body.type !== 'subagent.state' && source.runtime && !actor.runtime) actor.runtime = sourceLabel(source.runtime);
    if (body.type !== 'subagent.spawned') continue;
    const entry: Evidence = body.model ? { model: body.model } : {};
    active.set(body.subagentId, entry);
    evidence.set(id, entry);
  }
  return evidence;
}

type Calls = ReturnType<typeof delegationCalls>;
function CallNodes({ t, calls }: { t: Messages; calls: Calls }) {
  return calls.map(call => <li key={call.id} className="delegation-call">
    <span>{call.target} · {t.observer.delegationCall}</span>
    <span className={`tool-status ${call.status}`}>{t.tool.status[call.status]}</span>
  </li>);
}

export function DelegationTree({ t, rows, primaryName, events, sessionId, selectedWorkerId, onOpenWorker, calls }: {
  t: Messages; rows: readonly ObservedSubagentRow[]; primaryName: string; events: readonly ExtaliaEvent[];
  sessionId: string; selectedWorkerId?: string | undefined; onOpenWorker: (worker: WorkerItem) => void; calls: Calls;
}) {
  const evidence = workerEvidence(events, sessionId);
  return <div className="delegation-tree" role="region" aria-label={t.observer.delegationTree}>
    <div className="delegation-root"><Icon name="users" /><strong>{primaryName}</strong><small>{t.observer.supervisor}</small></div>
    <ul>
      {rows.map(({ worker, depth, parentLabel }) => {
        const info = evidence.get(worker.id);
        const requests = delegationCalls(worker.preview ?? []);
        return <li key={worker.id} style={{ marginInlineStart: Math.min(5, depth) * 12 }}>
          <button type="button" aria-pressed={worker.id === selectedWorkerId} onClick={() => onOpenWorker(worker)}>
            <span className="delegation-worker">
              <strong>{worker.label || worker.subagentId}</strong>
              {parentLabel && <small>{t.observer.delegatedBy(parentLabel)}</small>}
              {(info?.runtime || info?.model) && <small>{info.runtime}{info.runtime && info.model && ' · '}{info.model && <span title={t.observer.reportedModel}>{info.model}</span>}</small>}
            </span>
            <span className={`tool-status ${worker.status}`}>{worker.status === 'running' && <span className="pulse" aria-hidden="true" />}{t.tool.status[worker.status]}</span>
          </button>
          {!!requests.length && <ul><CallNodes calls={requests} t={t} /></ul>}
        </li>;
      })}
      <CallNodes calls={calls} t={t} />
    </ul>
  </div>;
}
