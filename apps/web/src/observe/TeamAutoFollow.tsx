import { sourceLabel } from '@extalia/core';
import { MAX_TEAM_QUEUED_GOALS, MAX_TEAM_SOURCE_FEEDS,
  type ObservedCodexNativeQueueStatus, type ObserveTeamSnapshot, type TeamFeedSource } from '@extalia/platform';
import { useId, useState } from 'react';
import type { Messages } from '../i18n';
import { AgentAppLogo } from '../ui/OriginMark';
import { teamTargetLabel } from './ObserveTeamGoalQueue';
import { feedRequest, sameFeed, validTeamFeedRows, type FeedChange } from './teamFeedSync';
import './TeamAutoFollow.css';

export interface TeamAutoFollowProps {
  t: Messages;
  snapshot: ObserveTeamSnapshot;
  sourceId?: TeamFeedSource['sourceId'];
  status?: ObservedCodexNativeQueueStatus;
  titleFor?: (source: TeamFeedSource) => string | undefined;
  disabled: boolean;
  editing: boolean;
  onChange: (request: FeedChange) => Promise<boolean>;
}

type FeedReview =
  | { scope: string; action: 'startSourceFeed'; mirror?: true; goalsOnly?: true }
  | { scope: string; action: 'setSourceFeedMirror'; mirror: true };

export function TeamAutoFollow({ t, snapshot, sourceId, status, titleFor, disabled, editing, onChange }: TeamAutoFollowProps) {
  const mirrorHintId = useId();
  const [review, setReview] = useState<FeedReview>();
  const copy = t.observeTeam;
  const { sourceFeeds: feeds, supervisor, workers, runtimes, revision, routeKey } = snapshot;
  const selected = sourceId && status?.threadId ? { sourceId, sessionId: status.sessionId, threadId: status.threadId } : undefined;
  const canMirror = snapshot.sourceFeedMirror === true;
  const scope = JSON.stringify([snapshot.workspaceId, revision, routeKey, selected, supervisor, workers, canMirror, snapshot.sourceGoalFeed]);
  const currentReview = review?.scope === scope ? review : undefined;
  const fullFollow = selected && feedRequest(snapshot, 'startSourceFeed', selected, sourceId, status);
  const goalFollow = selected && feedRequest(snapshot, 'startSourceFeed', selected, sourceId, status, undefined, true);
  const request = selected && currentReview && feedRequest(snapshot, currentReview.action, selected,
    sourceId, status, currentReview.mirror, 'goalsOnly' in currentReview ? currentReview.goalsOnly : undefined);
  const goalsOnly = request?.action === 'startSourceFeed' && request.goalsOnly;
  const blocked = snapshot.queueHandoff || snapshot.runs.some(run => run.status === 'running' || run.status === 'paused');
  const reviewing = review?.scope === scope && !!request && !editing && !blocked;
  if (review && !reviewing) setReview(undefined);
  if (!validTeamFeedRows(feeds) || !routeKey || !supervisor || (!selected && !feeds.length)) return null;
  const following = feeds.some(row => sameFeed(row.source, selected));
  const currentName = selected && sourceLabel(selected.sourceId);
  return <details className="observe-team-section team-auto-follow" onToggle={event => {
    if (!event.currentTarget.open) setReview(undefined);
  }}>
    <summary>
      {currentName && <AgentAppLogo app={currentName} />}
      <strong>{copy.feedHeading}{currentName && !following ? ' · ' + currentName : ''}</strong>
      {!!feeds.length && <span className="observe-team-pill">{copy.feedActive(feeds.length)}</span>}
    </summary>
    <div className="team-auto-follow-body">
      {feeds.map(({ source, full, mirror, goalsOnly: goalsOnlyMode }, index) => {
        const name = sourceLabel(source.sourceId);
        const stop = feedRequest(snapshot, 'stopSourceFeed', source);
        const current = sameFeed(source, selected);
        const label = titleFor?.(source) || (current ? copy.feedCurrent : copy.feedSaved(index + 1));
        const enable = current && feedRequest(snapshot, 'setSourceFeedMirror', source, sourceId, status, true);
        const disable = feedRequest(snapshot, 'setSourceFeedMirror', source, undefined, undefined, false);
        return <div key={JSON.stringify(source)} className="team-auto-follow-entry">
          <div className="observe-team-section-head">
            <span title={label}>{name} · {label}</span>
            <button type="button" className="observe-team-btn" disabled={disabled || !stop}
              aria-label={copy.feedStop + ' · ' + label} onClick={() => { if (stop) void onChange(stop); }}>{copy.feedStop}</button>
          </div>
          {mirror === true && <p className="team-auto-follow-mirroring">{copy.feedMirroring}</p>}
          {goalsOnlyMode && <p className="team-auto-follow-mirroring">{copy.feedGoalsFollowing}</p>}
          {disable && <button type="button" className="observe-team-btn team-auto-follow-mode"
            disabled={disabled} aria-label={copy.feedMirrorTurnOff + ' · ' + label}
            onClick={() => { void onChange(disable); }}>{copy.feedMirrorTurnOff}</button>}
          {enable && !reviewing && <button type="button" className="observe-team-btn team-auto-follow-mode"
            disabled={disabled || editing || !!blocked} aria-label={copy.feedMirrorTurnOn + ' · ' + label}
            onClick={() => setReview({ scope, action: 'setSourceFeedMirror', mirror: true })}>{copy.feedMirrorTurnOn}</button>}
          {full && <p role="status">{copy.feedFull}</p>}
        </div>;
      })}
      {selected && !following && !reviewing && <>
        {feeds.length >= MAX_TEAM_SOURCE_FEEDS ? <p>{copy.feedLimit}</p>
          : blocked ? <p>{copy.feedBusy}</p>
            : !fullFollow && !goalFollow ? <p>{copy.feedUnavailable}</p>
              : <>
                <p className="observe-team-muted">{fullFollow ? copy.feedHint : copy.feedGoalsQueueUnavailable}</p>
                <div className="observe-team-actions">
                  {fullFollow && <button type="button" className="observe-team-btn" disabled={disabled || editing}
                    onClick={() => setReview({ scope, action: 'startSourceFeed' })}>{copy.feedStart}</button>}
                  {goalFollow && <button type="button" className="observe-team-btn" disabled={disabled || editing}
                    onClick={() => setReview({ scope, action: 'startSourceFeed', goalsOnly: true })}>{copy.feedGoalsStart}</button>}
                </div>
              </>}
      </>}
      {reviewing && <div className="team-auto-follow-review">
        <strong>{request.action === 'setSourceFeedMirror' ? copy.feedMirrorReview : goalsOnly ? copy.feedGoalsReview : copy.feedReview}</strong>
        <div>{currentName} · {titleFor?.(request.source) || copy.feedCurrent}</div>
        {goalsOnly && <p>{copy.feedGoalsConsent}</p>}
        <p>{copy.feedConsent}</p>
        <div><strong>{copy.supervisor}</strong> · {teamTargetLabel(supervisor, runtimes)}</div>
        {!!workers.length && <div><strong>{copy.workers}</strong> · {workers.map(worker => teamTargetLabel(worker, runtimes)).join(', ')}</div>}
        {canMirror && request.action === 'startSourceFeed' && !goalsOnly && <div className="team-auto-follow-mirror">
          <label className="observe-team-toggle">
            <input type="checkbox" checked={currentReview?.mirror === true} disabled={disabled} aria-describedby={mirrorHintId}
              onChange={event => setReview({ scope, action: 'startSourceFeed', mirror: event.currentTarget.checked ? true : undefined })} />
            <span>{copy.feedMirror}</span>
          </label>
          <p id={mirrorHintId} className="observe-team-muted">{copy.feedMirrorHint}</p>
        </div>}
        {request.action === 'setSourceFeedMirror' && <p className="observe-team-muted">{copy.feedMirrorHint}</p>}
        <div className="observe-team-actions">
          <button type="button" className="observe-team-btn" onClick={() => setReview(undefined)}>{copy.cancelGoalEdit}</button>
          <button type="button" className="observe-team-btn primary" disabled={disabled} onClick={() => {
            setReview(undefined);
            void onChange(request);
          }}>{request.action === 'setSourceFeedMirror' ? copy.feedMirrorConfirm : goalsOnly ? copy.feedGoalsConfirm : copy.feedConfirm}</button>
        </div>
      </div>}
      {(snapshot.queue?.length ?? 0) >= MAX_TEAM_QUEUED_GOALS && <p>{copy.feedQueueFull}</p>}
      <p className="observe-team-muted">{snapshot.queueFeedReview ? copy.feedReviewBoundary : copy.feedBoundary}</p>
    </div>
  </details>;
}
