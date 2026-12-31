import { sourceLabel } from '@extalia/core';
import type { ExtaliaEvent } from '@extalia/protocol';
import type { WorkerItem } from '../chat/transcript';
import type { Messages } from '../i18n';
import { AgentAppLogo } from '../ui/OriginMark';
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

function Status({ t, status }: { t: Messages; status: WorkerItem['status'] }) {
  return <span className={`tool-status ${status}`}>
    {status === 'running' ? <span className="pulse" aria-hidden="true" />
      : <Icon name={status === 'ok' ? 'check' : status === 'failed' ? 'alert' : 'stop'} />}
    {t.tool.status[status]}
  </span>;
}

function CallNodes({ t, calls }: { t: Messages; calls: Calls }) {
  return calls.map(call => <li key={call.id}>
    <div className="delegation-call">
      <span className="delegation-mark"><Icon name="tool" /></span>
      <span className="delegation-worker"><strong>{call.target}</strong><small>{t.observer.delegationCall}</small></span>
      <Status t={t} status={call.status} />
    </div>
  </li>);
}

type Branch = { row: ObservedSubagentRow; children: Branch[] };
// Rows arrive in pre-order. Bound DOM depth in narrow inspectors and keep the
// explicit parent label once further indentation would obscure the worker.
const MAX_INDENT = 3;
function branches(rows: readonly ObservedSubagentRow[]) {
  const roots: Branch[] = [];
  const levels = [roots];
  for (const row of rows) {
    const depth = Math.max(0, Math.min(row.depth, MAX_INDENT, levels.length - 1));
    const children: Branch[] = [];
    levels[depth]!.push({ row, children });
    levels.length = depth + 1;
    levels.push(children);
  }
  return roots;
}

export function DelegationTree({ t, rows, primaryName, events, sessionId, selectedWorkerId, onOpenWorker, calls }: {
  t: Messages; rows: readonly ObservedSubagentRow[]; primaryName: string; events: readonly ExtaliaEvent[];
  sessionId: string; selectedWorkerId?: string | undefined; onOpenWorker: (worker: WorkerItem) => void; calls: Calls;
}) {
  const evidence = workerEvidence(events, sessionId);
  const done = rows.reduce((total, { worker }) => total + Number(worker.status === 'ok'), 0);
  function renderBranch({ row: { worker, depth, parentLabel }, children }: Branch) {
    const info = evidence.get(worker.id);
    const requests = delegationCalls(worker.preview ?? []);
    const name = worker.label || worker.subagentId;
    return <li key={worker.id}>
      <button type="button" className="delegation-node" aria-pressed={worker.id === selectedWorkerId}
        onClick={() => onOpenWorker(worker)}>
        <span className="delegation-mark">
          {info?.runtime ? <AgentAppLogo app={info.runtime} /> : <Icon name="users" />}
        </span>
        <span className="delegation-worker">
          <strong>{name}</strong>
          {parentLabel && <small className={depth > MAX_INDENT ? undefined : 'visually-hidden'}>{t.observer.delegatedBy(parentLabel)}</small>}
          {(info?.runtime || info?.model) && <small>
            {info?.runtime}{info?.runtime && info.model && ' · '}
            {info.model && <span title={t.observer.reportedModel}>{info.model}</span>}
          </small>}
        </span>
        <Status t={t} status={worker.status} />
      </button>
      {(children.length > 0 || requests.length > 0) && <ul>
        <CallNodes calls={requests} t={t} />
        {children.map(renderBranch)}
      </ul>}
    </li>;
  }

  return <div className="delegation-tree" role="region" aria-label={t.observer.delegationTree}>
    <details open>
      <summary className="delegation-root">
        <span className="delegation-mark"><AgentAppLogo app={primaryName} size={20} /></span>
        <span className="delegation-worker"><strong>{primaryName}</strong><small>{t.observer.supervisor}</small></span>
        {rows.length > 0 && <span className="delegation-progress">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <circle cx="12" cy="12" r="9" pathLength="100" strokeDasharray={`${100 * done / rows.length} 100`} />
            {done === rows.length && <path d="m8 12 3 3 5-6" stroke="var(--ok)" strokeWidth="2" transform="rotate(90 12 12)" />}
          </svg>
          <span>{done}/{rows.length}</span> {t.tool.status.ok}
        </span>}
        <Icon name="chevron" />
      </summary>
      <ul>
        {branches(rows).map(renderBranch)}
        <CallNodes calls={calls} t={t} />
      </ul>
    </details>
  </div>;
}
