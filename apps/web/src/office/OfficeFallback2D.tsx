import type { CharacterAppearances, Workspace } from '@extalia/core';
import type { SessionSummary } from '@extalia/platform';
import { useRef, useState, type ReactNode } from 'react';
import type { PendingApproval } from '../approvals/model';
import type { Language, Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import { OriginChip } from '../ui/OriginMark';
import { agentStatusLabel, statusTone, type StatusTone } from './overlay/status';
import { DESKS, Studio, Workstation } from './OfficeStudio2D';
import type { OfficeAgent } from './presence';
import './officeFallback2D.css';

export interface OfficeFallback2DProps {
  t: Messages;
  language: Language;
  reason: 'webgl-unavailable' | 'manual-2d';
  agents: readonly OfficeAgent[];
  selectedId?: string | null;
  appearances?: CharacterAppearances;
  onSelect?: (id: string) => void;
  sessions: readonly SessionSummary[];
  workspaces: readonly Workspace[];
  statusLabelOf?: (agent: OfficeAgent) => string;
  approvalFor?: (agent: OfficeAgent) => PendingApproval | undefined;
  renderApprovalActions?: (approval: PendingApproval) => ReactNode;
  onOpenSession?: (agent: OfficeAgent) => void;
  onOpenChat?: () => void;
  chatLabel?: string | undefined;
  emptyMessage?: string | undefined;
  emptyAction?: { label: string; onClick: () => void } | undefined;
  onOpenMissions?: () => void;
  onSwitchTo3D?: () => void;
}

const TITLE_ID = 'office-fallback-2d-title';

function toneBadgeClass(tone: StatusTone): string {
  switch (tone) {
    case 'work':
      return 'ok';
    case 'warn':
    case 'wait':
      return 'warn';
    case 'error':
      return 'error';
    default:
      return '';
  }
}

function approvalRiskClass(risk: PendingApproval['risk']): string {
  if (risk === 'high') return 'error';
  if (risk === 'medium') return 'warn';
  return '';
}

// Studio pages are a fixed-angle illustration, independent of 3D camera and seat capacity.
export function OfficeFallback2D({
  t,
  language,
  reason,
  agents,
  selectedId,
  appearances,
  onSelect,
  sessions,
  workspaces,
  statusLabelOf,
  approvalFor,
  renderApprovalActions,
  onOpenSession,
  onOpenChat,
  chatLabel,
  emptyMessage,
  emptyAction,
  onOpenMissions,
  onSwitchTo3D,
}: OfficeFallback2DProps) {
  const f = t.office.fallback2d;
  const [localId, setLocalId] = useState<string>();
  const select = onSelect ?? setLocalId;
  const approvalArea = useRef<HTMLDivElement>(null);
  const pending = agents.filter(agent => agent.pendingApprovalId && approvalFor?.(agent));
  const active = agents.find(agent => agent.id === (selectedId ?? localId)) ?? pending[0] ?? agents[0];
  const index = active ? agents.indexOf(active) : 0;
  const page = Math.floor(index / DESKS.length);
  const pages = Math.ceil(agents.length / DESKS.length);
  const jump = (step: number) => {
    const target = agents[(page + step) * DESKS.length];
    if (target) select(target.id);
  };
  const review = () => {
    const next = pending[(pending.findIndex(agent => agent.id === active?.id) + 1) % pending.length];
    if (!next) return;
    select(next.id);
    requestAnimationFrame(() => approvalArea.current?.scrollIntoView({ block: 'nearest' }));
  };
  const sessionById = new Map(sessions.map(session => [session.id, session]));
  const workspaceById = new Map(workspaces.map(workspace => [workspace.id, workspace]));
  const workspaceOf = (agent: OfficeAgent) => {
    const id = sessionById.get(agent.sessionId)?.workspaceId;
    return id ? workspaceById.get(id)?.name ?? id : f.workspaceUnassigned;
  };
  const statusOf = (agent: OfficeAgent) => statusLabelOf?.(agent) ?? agentStatusLabel(t, agent, language);
  const roleOf = (agent: OfficeAgent) => agent.control === 'observed' ? t.characterPopover.roles.observed
    : agent.agentId === 'primary' ? t.characterPopover.roles.lead : t.characterPopover.roles.worker;
  const approval = active && approvalFor?.(active);
  const channel = active?.origin?.channel ? t.observedOrigin.channels[active.origin.channel] : undefined;

  return (
    <section className="office-fallback-2d" aria-labelledby={TITLE_ID}>
      <header className="office-fallback-2d-header">
        <div className="office-fallback-2d-title-row">
          <h2 id={TITLE_ID}>{f.title}</h2>
          <span className="badge">{f.agentCount(agents.length)}</span>
        </div>
        {pages > 1 && <div className="office-studio-pages">
          <button type="button" className="icon-button" aria-label={f.previous} disabled={page === 0} onClick={() => jump(-1)}>
            <Icon name="chevron" />
          </button>
          <span aria-live="polite">{f.studio(page + 1, pages)}</span>
          <button type="button" className="icon-button" aria-label={f.next} disabled={page + 1 >= pages} onClick={() => jump(1)}>
            <Icon name="chevron" />
          </button>
        </div>}
        <div className="office-fallback-2d-actions">
          {pending.length > 0 && (
            <button type="button" className="button small" onClick={review}>
              <Icon name="alert" /><span>{f.approvals(pending.length)}</span>
            </button>
          )}
          {reason === 'webgl-unavailable' && onSwitchTo3D && (
            <button type="button" className="button primary small" onClick={onSwitchTo3D}>
              <Icon name="refresh" />
              <span>{f.retry3d}</span>
            </button>
          )}
          {reason === 'manual-2d' && onSwitchTo3D && (
            <button type="button" className="button small" onClick={onSwitchTo3D} aria-label={t.office.viewMode.switchTo3d} title={t.office.viewMode.switchTo3d}>
              <Icon name="monitor" />
              <span>{t.office.viewMode.mode3d}</span>
            </button>
          )}
          {onOpenChat && (
            <button type="button" className="button small" onClick={onOpenChat} aria-label={chatLabel ?? f.openChat} title={chatLabel ?? f.openChat}>
              <Icon name="chat" />
              <span>{chatLabel ?? f.openChat}</span>
            </button>
          )}
          {onOpenMissions && (
            <button type="button" className="button small" onClick={onOpenMissions} aria-label={f.openMissions} title={f.openMissions}>
              <Icon name="mission" />
              <span>{f.openMissions}</span>
            </button>
          )}
        </div>
      </header>

      {reason === 'webgl-unavailable' &&
        <p className="office-fallback-2d-banner" role="status">{f.leadWebglUnavailable}</p>}

      <div className="office-studio-viewport" role="group" aria-label={f.leadManual2d}>
        <div className="office-studio">
          <Studio />
          {DESKS.map(([x, y], slot) => {
            const agent = agents[page * DESKS.length + slot];
            const style = { left: `${x / 10}%`, top: `${y / 6.1}%` };
            if (!agent) return <div key={slot} className="office-studio-desk" style={style}>
              <Workstation agent={undefined} appearance={undefined} />
            </div>;
            const label = [agent.displayName, statusOf(agent), roleOf(agent), workspaceOf(agent),
              agent.control === 'observed' && f.observedReadOnly, agent.model].filter(Boolean).join(' · ');
            return <button key={agent.id} type="button" className="office-studio-desk" style={style}
              title={label} aria-label={label} aria-pressed={agent === active}
              data-control={agent.control} data-tone={statusTone(agent)} onClick={() => select(agent.id)}>
              <Workstation agent={agent} appearance={appearances?.[agent.id]} />
              <span className="office-studio-label">
                <span aria-hidden="true">{agent.pendingApprovalId ? '!' : ''}</span>
                <strong>{agent.displayName}</strong>
              </span>
            </button>;
          })}
        </div>
      </div>

      {!active ? (
        <div className="office-fallback-2d-empty">
          <p>{emptyMessage ?? f.empty}</p>
          {emptyAction && (
            <button type="button" className="button primary small" onClick={emptyAction.onClick}>
              <span>{emptyAction.label}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="office-studio-inspector" key={active.id}>
          <div className="office-fallback-2d-meta">
            <strong>{active.displayName}</strong>
            <span className="office-fallback-2d-role">{roleOf(active)}</span>
            <span className={`badge office-fallback-2d-status ${toneBadgeClass(statusTone(active))}`}
              data-tone={statusTone(active)}>{statusOf(active)}</span>
            <span className="office-fallback-2d-workspace"><Icon name="folder" /><span>{workspaceOf(active)}</span></span>
            {active.origin && <OriginChip origin={active.origin} channel={channel} showChannel />}
            {active.control === 'observed' && <span className="badge office-fallback-2d-observed">{f.observedReadOnly}</span>}
            {active.model && <code className="office-fallback-2d-model">{active.model}</code>}
            {onOpenSession && <button type="button" className="button small" data-focus-key="studio:session" onClick={() => onOpenSession(active)}>
              <Icon name="external" /><span>{f.openSession}</span>
            </button>}
          </div>
          {active.title && active.title !== active.summary && <p className="office-fallback-2d-task">{active.title}</p>}
          {active.summary && <p className="office-fallback-2d-detail">{active.summary}</p>}
          {approval && (
            <div className="office-fallback-2d-approval" ref={approvalArea} data-risk={approval.risk} key={approval.id}>
              <div className="office-fallback-2d-approval-head">
                <strong>{t.approval.title}</strong>
                <span className={`badge ${approvalRiskClass(approval.risk)}`}>{t.approval.risk[approval.risk]}</span>
              </div>
              <p className="office-fallback-2d-approval-action">{approval.action}</p>
              {approval.detail && <pre className="office-fallback-2d-approval-detail">{approval.detail}</pre>}
              {renderApprovalActions?.(approval)}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
