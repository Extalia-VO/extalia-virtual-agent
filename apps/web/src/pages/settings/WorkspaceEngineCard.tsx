import {
  ENGINE_KINDS,
  type AgentHostApi,
  type EngineAvailabilityView,
  type EngineKind,
  type WorkspaceEngineIdentity,
  type WorkspaceEngineOverview,
  type WorkspaceEngineStatus,
  type WorkspaceEngineSwitchPreview,
  type WorkspaceEngineSwitchReceipt,
} from '@extalia/platform';
import { useEffect, useId, useRef, useState } from 'react';
import type { Messages } from '../../i18n';
import { CopyButton } from '../../ui/CopyButton';
import { Icon } from '../../ui/Icon';
import './workspaceEngine.css';

export interface WorkspaceEngineViewProps {
  t: Messages;
  overview: WorkspaceEngineOverview | null;
  selectedWorkspaceId: string;
  targetEngineId: EngineKind;
  preview: WorkspaceEngineSwitchPreview | null;
  receipt: WorkspaceEngineSwitchReceipt | null;
  actor: string;
  reason: string;
  loading?: boolean;
  previewing?: boolean;
  switching?: boolean;
  error?: string | null;
  onRefresh?: () => void;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSelectTargetEngine?: (engineId: EngineKind) => void;
  onPreviewSwitch?: () => void;
  onActorChange?: (actor: string) => void;
  onReasonChange?: (reason: string) => void;
  onConfirmSwitch?: () => void;
}

const ENGINE_STATUS_TONE: Record<WorkspaceEngineStatus, 'ok' | 'warn' | 'error' | 'subtle'> = {
  active: 'ok',
  draining: 'warn',
  switched: 'subtle',
  quarantined: 'error',
};

function formatError(failure: unknown): string {
  if (failure instanceof Error && failure.message.trim()) return failure.message.trim();
  if (typeof failure === 'string' && failure.trim()) return failure.trim();
  return 'Unknown error.';
}

function defaultAvailabilityList(overview: WorkspaceEngineOverview | null): EngineAvailabilityView[] {
  if (!overview) return [];
  const byId = new Map(overview.availableEngines.map(item => [item.engineId, item]));
  return ENGINE_KINDS.map(engineId => byId.get(engineId) ?? {
    engineId,
    available: false,
    certified: false,
  });
}

function retiredGenerationsFor(identity: WorkspaceEngineIdentity) {
  return identity.history
    .filter(record => record.generation !== identity.currentGeneration || Boolean(record.retiredAt))
    .slice()
    .sort((a, b) => b.generation - a.generation);
}

/** Pure, hook-free presentation for Workspace Engine Identity, monotonic generation history, and reviewed switch. */
export function WorkspaceEngineView({
  t,
  overview,
  selectedWorkspaceId,
  targetEngineId,
  preview,
  receipt,
  actor,
  reason,
  loading = false,
  previewing = false,
  switching = false,
  error = null,
  onRefresh,
  onSelectWorkspace,
  onSelectTargetEngine,
  onPreviewSwitch,
  onActorChange,
  onReasonChange,
  onConfirmSwitch,
}: WorkspaceEngineViewProps) {
  const m = t.workspaceEngine;
  const headingId = 'settings-workspace-engines';
  const baseId = useId();
  const workspaceSelectId = `${baseId}-workspace`;
  const targetEngineSelectId = `${baseId}-target-engine`;
  const actorInputId = `${baseId}-actor`;
  const reasonInputId = `${baseId}-reason`;

  const identities = overview?.identities ?? [];
  const availabilityList = defaultAvailabilityList(overview);
  const busy = Boolean(loading || previewing || switching);
  const canPreview = Boolean(selectedWorkspaceId) && !busy;
  const canConfirm = Boolean(preview && preview.canSwitch && reason.trim() && !switching);

  return (
    <section
      className="card settings-section workspace-engine-card"
      aria-labelledby={headingId}
      aria-busy={busy || undefined}
    >
      <div className="section-head">
        <div>
          <h2 id={headingId}>{m.title}</h2>
          <p className="muted small">{m.lead}</p>
        </div>
        <div className="workspace-engine-head-meta">
          {overview && (
            <span className="badge subtle">
              <code>{m.profileBadge(overview.profileId)}</code>
            </span>
          )}
          <button
            type="button"
            className="button small"
            disabled={busy || !onRefresh}
            aria-label={m.refresh}
            onClick={onRefresh}
          >
            <Icon name="refresh" className={loading ? 'spin' : ''} />
            {m.refresh}
          </button>
        </div>
      </div>

      {error && (
        <p className="form-error" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
        </p>
      )}

      {loading && !overview ? (
        <p className="muted small" role="status">{m.loading}</p>
      ) : (
        <>
          <div className="workspace-engine-block">
            <h3>{m.availabilityHeading}</h3>
            <div className="workspace-engine-availability">
              {availabilityList.map(item => (
                <div
                  key={item.engineId}
                  className={`workspace-engine-chip${!item.available || !item.certified ? ' is-unavailable' : ''}`}
                >
                  <div className="workspace-engine-chip-head">
                    <strong>{m.engines[item.engineId]}</strong>
                    <code>{item.engineId}</code>
                  </div>
                  <div className="workspace-engine-chip-badges">
                    <span className={`badge ${item.available ? 'ok' : 'warn'}`}>
                      {item.available ? m.availableBadge : m.unavailableBadge}
                    </span>
                    <span className={`badge ${item.certified ? 'subtle' : 'error'}`}>
                      {item.certified ? m.certifiedBadge : m.uncertifiedBadge}
                    </span>
                  </div>
                  {item.reason && (
                    <p className="muted small" style={{ margin: 0 }}>{item.reason}</p>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="workspace-engine-block">
            <h3>{m.identities.heading}</h3>
            {identities.length === 0 ? (
              <p className="muted small">{m.identities.empty}</p>
            ) : (
              <ul className="workspace-engine-identities">
                {identities.map(identity => {
                  const retired = retiredGenerationsFor(identity);
                  return (
                    <li key={identity.workspaceId} className="workspace-engine-identity-card">
                      <div className="workspace-engine-identity-head">
                        <div className="workspace-engine-badges">
                          <strong>{identity.workspaceName || identity.workspaceId}</strong>
                          <code>{identity.workspaceId}</code>
                        </div>
                        <div className="workspace-engine-badges">
                          <span className="badge subtle">{m.engines[identity.engineId]}</span>
                          <span className="badge subtle">{m.identities.generationBadge(identity.currentGeneration)}</span>
                          <span className={`badge ${ENGINE_STATUS_TONE[identity.status]}`}>
                            {m.statuses[identity.status]}
                          </span>
                        </div>
                      </div>

                      <div className="workspace-engine-code-row small">
                        <span className="muted">{m.identities.instanceLabel}:</span>
                        <code>{identity.engineInstanceId}</code>
                        <CopyButton text={identity.engineInstanceId} label={m.identities.copyInstanceId} />
                      </div>

                      <div className="workspace-engine-meta small muted">
                        <span>{m.identities.digestLabel}: <code>{identity.stateDigest.slice(0, 16)}…</code></span>
                        <span>{m.identities.updatedAtLabel}: {identity.updatedAt}</span>
                      </div>

                      <div className="workspace-engine-history">
                        <strong className="small">{m.identities.historyHeading}</strong>
                        {retired.length === 0 ? (
                          <span className="muted small">{m.identities.noHistory}</span>
                        ) : (
                          <ul className="workspace-engine-history-list">
                            {retired.map(record => (
                              <li key={`${record.generation}:${record.engineInstanceId}`} className="workspace-engine-history-row small">
                                <span className="badge subtle">{m.identities.generationBadge(record.generation)}</span>
                                <span>{m.engines[record.engineId]}</span>
                                <code>{record.engineInstanceId}</code>
                                {record.retiredAt && (
                                  <span className="muted">{m.identities.retiredAtLabel}: {record.retiredAt}</span>
                                )}
                                {record.switchedBy && (
                                  <span className="muted">{m.identities.switchedByLabel}: {record.switchedBy}</span>
                                )}
                                {record.switchReason && (
                                  <span>{m.identities.reasonLabel}: {record.switchReason}</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="workspace-engine-block">
            <div>
              <h3>{m.switchFlow.heading}</h3>
              <p className="muted small">{m.switchFlow.lead}</p>
            </div>

            <div className="workspace-engine-form-grid">
              <div className="workspace-engine-field">
                <label className="small" htmlFor={workspaceSelectId}>{m.switchFlow.workspaceLabel}</label>
                <select
                  id={workspaceSelectId}
                  value={selectedWorkspaceId}
                  disabled={busy || identities.length === 0}
                  onChange={event => onSelectWorkspace?.(event.target.value)}
                >
                  {identities.map(identity => (
                    <option key={identity.workspaceId} value={identity.workspaceId}>
                      {identity.workspaceName ? `${identity.workspaceName} (${identity.workspaceId})` : identity.workspaceId}
                    </option>
                  ))}
                </select>
              </div>

              <div className="workspace-engine-field">
                <label className="small" htmlFor={targetEngineSelectId}>{m.switchFlow.targetEngineLabel}</label>
                <select
                  id={targetEngineSelectId}
                  value={targetEngineId}
                  disabled={busy || identities.length === 0}
                  onChange={event => onSelectTargetEngine?.(event.target.value as EngineKind)}
                >
                  {ENGINE_KINDS.map(engineId => (
                    <option key={engineId} value={engineId}>
                      {m.engines[engineId]} ({engineId})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="actions">
              <button
                type="button"
                className="button small"
                disabled={!canPreview}
                onClick={onPreviewSwitch}
              >
                <Icon name="eye" />
                {previewing ? m.switchFlow.previewing : m.switchFlow.previewButton}
              </button>
            </div>

            {preview && (
              <div
                className={`workspace-engine-panel ${preview.canSwitch ? 'is-eligible' : 'is-blocked'}`}
                role="status"
                aria-label={m.switchFlow.previewHeading}
              >
                <div className="workspace-engine-badges">
                  <h4>{m.switchFlow.previewHeading}</h4>
                  <span className={`badge ${preview.canSwitch ? 'ok' : 'error'}`}>
                    {preview.canSwitch ? m.switchFlow.eligibleBadge : m.switchFlow.blockedBadge}
                  </span>
                </div>

                <div className="workspace-engine-metrics small">
                  <span>
                    {m.switchFlow.transitionLabel}:{' '}
                    <strong>{m.engines[preview.currentEngineId]} → {m.engines[preview.targetEngineId]}</strong>
                  </span>
                  <span>
                    {m.switchFlow.generationTransitionLabel}:{' '}
                    <strong>{m.switchFlow.generationTransition(preview.currentGeneration, preview.nextGeneration)}</strong>
                  </span>
                  <span>
                    {m.switchFlow.preservedSessionsLabel}: <strong>{preview.preservedSessionCount}</strong>
                  </span>
                  <span>
                    {m.switchFlow.preservedSourceRefsLabel}: <strong>{preview.preservedSourceRefCount}</strong>
                  </span>
                </div>

                <div className="workspace-engine-code-row small">
                  <span className="muted">{m.switchFlow.expectedDigestLabel}:</span>
                  <code>{preview.expectedStateDigest}</code>
                  <CopyButton text={preview.expectedStateDigest} label={m.switchFlow.copyExpectedDigest} />
                </div>

                {preview.warnings.length > 0 && (
                  <div className="workspace-engine-field">
                    <strong className="small">{m.switchFlow.warningsHeading}</strong>
                    <ul className="workspace-engine-warnings small muted">
                      {preview.warnings.map((warning, index) => (
                        <li key={index}>{warning}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {preview.blockers.length === 0 ? (
                  <p className="muted small" style={{ margin: 0 }}>{m.switchFlow.noBlockers}</p>
                ) : (
                  <div className="workspace-engine-field">
                    <strong className="small">{m.switchFlow.blockersHeading}</strong>
                    <ul className="workspace-engine-blockers">
                      {preview.blockers.map((blocker, index) => (
                        <li key={`${blocker.kind}:${blocker.id ?? index}`} className="workspace-engine-blocker-row small">
                          <span className="badge error">{m.switchFlow.blockerKinds[blocker.kind]}</span>
                          {blocker.id && <code>{blocker.id}</code>}
                          <span>{blocker.message}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="workspace-engine-commit-panel">
                  <div className="workspace-engine-form-grid">
                    <div className="workspace-engine-field">
                      <label className="small" htmlFor={actorInputId}>{m.switchFlow.actorLabel}</label>
                      <input
                        id={actorInputId}
                        type="text"
                        value={actor}
                        placeholder={m.switchFlow.actorPlaceholder}
                        maxLength={120}
                        disabled={switching}
                        onChange={event => onActorChange?.(event.target.value)}
                      />
                    </div>

                    <div className="workspace-engine-field">
                      <label className="small" htmlFor={reasonInputId}>{m.switchFlow.reasonLabel}</label>
                      <input
                        id={reasonInputId}
                        type="text"
                        value={reason}
                        placeholder={m.switchFlow.reasonPlaceholder}
                        maxLength={500}
                        disabled={switching}
                        onChange={event => onReasonChange?.(event.target.value)}
                      />
                    </div>
                  </div>

                  <div className="actions">
                    <button
                      type="button"
                      className="button primary small"
                      disabled={!canConfirm}
                      onClick={onConfirmSwitch}
                    >
                      <Icon name="check" />
                      {switching ? m.switchFlow.confirming : m.switchFlow.confirmButton}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {receipt && (
              <div
                className="workspace-engine-panel is-eligible"
                role="status"
                aria-label={m.switchFlow.receiptHeading}
              >
                <div className="workspace-engine-badges">
                  <h4>{m.switchFlow.receiptHeading}</h4>
                  {receipt.oldGenerationFenced && (
                    <span className="badge ok">{m.switchFlow.fencedBadge}</span>
                  )}
                  {receipt.preservedSourceRefs && (
                    <span className="badge subtle">{m.switchFlow.preservedRefsBadge}</span>
                  )}
                </div>

                <div className="workspace-engine-metrics small">
                  <span>{m.switchFlow.receiptIdLabel}: <code>{receipt.receiptId}</code></span>
                  <span>
                    {m.switchFlow.transitionLabel}:{' '}
                    <strong>{m.engines[receipt.fromEngineId]} → {m.engines[receipt.toEngineId]}</strong>
                  </span>
                  <span>
                    {m.switchFlow.newGenerationLabel}: <strong>{m.identities.generationBadge(receipt.newGeneration)}</strong>
                  </span>
                  <span>{m.switchFlow.committedAtLabel}: {receipt.committedAt}</span>
                </div>

                <div className="workspace-engine-code-row small">
                  <span className="muted">{m.switchFlow.newInstanceLabel}:</span>
                  <code>{receipt.newEngineInstanceId}</code>
                  <CopyButton text={receipt.newEngineInstanceId} label={m.identities.copyInstanceId} />
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/** Stateful Settings card for Workspace Engine Identity, generation history, and safe reviewed switch. */
export function WorkspaceEngineCard({
  t,
  agents,
}: {
  t: Messages;
  agents: AgentHostApi;
}) {
  const [overview, setOverview] = useState<WorkspaceEngineOverview | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');
  const [targetEngineId, setTargetEngineId] = useState<EngineKind>('hermes');
  const [preview, setPreview] = useState<WorkspaceEngineSwitchPreview | null>(null);
  const [receipt, setReceipt] = useState<WorkspaceEngineSwitchReceipt | null>(null);
  const [actor, setActor] = useState('operator');
  const [reason, setReason] = useState('');
  const [loading, setLoading] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const mountedRef = useRef(true);
  const loadGenRef = useRef(0);
  const previewGenRef = useRef(0);
  const commitGenRef = useRef(0);

  const supported = Boolean(
    agents.listWorkspaceEngines
    && agents.previewWorkspaceEngineSwitch
    && agents.commitWorkspaceEngineSwitch,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const listFn = agents.listWorkspaceEngines;
    if (!listFn || !agents.previewWorkspaceEngineSwitch || !agents.commitWorkspaceEngineSwitch) return;
    let active = true;
    const generation = ++loadGenRef.current;
    const isCurrent = () => active && mountedRef.current && generation === loadGenRef.current;
    void (async () => {
      setLoading(true);
      setError(null);
      try {
        const next = await listFn();
        if (!isCurrent()) return;
        setOverview(next);
        setSelectedWorkspaceId(current => (
          current && next.identities.some(item => item.workspaceId === current)
            ? current
            : (next.identities[0]?.workspaceId ?? '')
        ));
      } catch (failure) {
        if (!isCurrent()) return;
        setError(formatError(failure));
      } finally {
        if (isCurrent()) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [agents, refreshTick]);

  if (!supported) return null;

  const handleSelectWorkspace = (workspaceId: string) => {
    setSelectedWorkspaceId(workspaceId);
    setPreview(null);
    setError(null);
  };

  const handleSelectTargetEngine = (engineId: EngineKind) => {
    setTargetEngineId(engineId);
    setPreview(null);
    setError(null);
  };

  const handlePreviewSwitch = () => {
    const previewFn = agents.previewWorkspaceEngineSwitch;
    if (!previewFn || !selectedWorkspaceId) return;
    const generation = ++previewGenRef.current;
    const isCurrent = () => mountedRef.current && generation === previewGenRef.current;
    setPreviewing(true);
    setReceipt(null);
    setError(null);
    void (async () => {
      try {
        const next = await previewFn(selectedWorkspaceId, targetEngineId);
        if (!isCurrent()) return;
        setPreview(next);
      } catch (failure) {
        if (!isCurrent()) return;
        setError(formatError(failure));
      } finally {
        if (isCurrent()) setPreviewing(false);
      }
    })();
  };

  const handleConfirmSwitch = () => {
    const commitFn = agents.commitWorkspaceEngineSwitch;
    const listFn = agents.listWorkspaceEngines;
    if (!commitFn || !preview || !preview.canSwitch || !reason.trim()) return;
    const generation = ++commitGenRef.current;
    const isCurrent = () => mountedRef.current && generation === commitGenRef.current;
    setSwitching(true);
    setError(null);
    void (async () => {
      try {
        const nextReceipt = await commitFn({
          workspaceId: preview.workspaceId,
          targetEngineId: preview.targetEngineId,
          expectedGeneration: preview.currentGeneration,
          expectedStateDigest: preview.expectedStateDigest,
          actor: actor.trim() || 'operator',
          reason: reason.trim(),
        });
        if (!isCurrent()) return;
        setReceipt(nextReceipt);
        setPreview(null);
        setReason('');
        if (listFn) {
          const refreshed = await listFn();
          if (isCurrent()) setOverview(refreshed);
        }
      } catch (failure) {
        if (!isCurrent()) return;
        setError(formatError(failure));
      } finally {
        if (isCurrent()) setSwitching(false);
      }
    })();
  };

  return (
    <WorkspaceEngineView
      t={t}
      overview={overview}
      selectedWorkspaceId={selectedWorkspaceId}
      targetEngineId={targetEngineId}
      preview={preview}
      receipt={receipt}
      actor={actor}
      reason={reason}
      loading={loading}
      previewing={previewing}
      switching={switching}
      error={error}
      onRefresh={() => setRefreshTick(value => value + 1)}
      onSelectWorkspace={handleSelectWorkspace}
      onSelectTargetEngine={handleSelectTargetEngine}
      onPreviewSwitch={handlePreviewSwitch}
      onActorChange={setActor}
      onReasonChange={setReason}
      onConfirmSwitch={handleConfirmSwitch}
    />
  );
}
