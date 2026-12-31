import { MAX_TEAM_QUEUED_GOALS, sameTeamRecipients, validHoldablePrompt, type ObserveTeamSnapshot } from '@extalia/platform';
import { useId, useState } from 'react';
import type { Messages } from '../i18n';
import { CopyButton } from '../ui/CopyButton';
import { TeamGoalSourceLabel, teamTargetLabel, type TeamGoalQueueChange } from './ObserveTeamGoalQueue';
import './TeamSourceClosures.css';

export function TeamHeldPromptList({ t, snapshot, disabled, onChange }: {
  t: Messages; snapshot: ObserveTeamSnapshot; disabled: boolean;
  onChange: (change: TeamGoalQueueChange, revision: number) => Promise<boolean>;
}) {
  const title = useId();
  const [confirm, setConfirm] = useState<{ id: string; revision: number }>();
  const rows = snapshot.heldPrompts;
  if (!snapshot.queuePromptSync || !Array.isArray(rows) || !rows.length || rows.length > MAX_TEAM_QUEUED_GOALS
    || !rows.every(row => row?.item && validHoldablePrompt(row.item))) return null;
  const copy = t.observeTeam;
  const locked = disabled || !snapshot.queuePaused || !!snapshot.queueHandoff;
  const full = (snapshot.queue?.length ?? 0) >= MAX_TEAM_QUEUED_GOALS;
  return <section className="team-source-closures" aria-labelledby={title}>
    <details onToggle={event => { if (!event.currentTarget.open) setConfirm(undefined); }}>
      <summary>
        <span id={title}>{copy.heldPrompts}</span>
        <span className="team-source-closures-count">{rows.length}</span>
      </summary>
      <p className="team-source-closures-note">{copy.heldPromptHint}</p>
      {!snapshot.queuePaused && <p>{copy.heldPromptPause}</p>}
      {full && <p>{copy.queueFull}</p>}
      <ol>
        {rows.map(({ item, position }) => {
          const confirming = confirm?.id === item.id && confirm.revision === snapshot.revision;
          const retained = sameTeamRecipients(snapshot, item);
          return <li key={item.id}>
            <div className="observe-team-actions">
              <TeamGoalSourceLabel t={t} source={item.source!} />
              <span>{copy.heldPromptSlot(position)}</span>
              <CopyButton text={item.goal} label={copy.heldPromptCopy} />
            </div>
            <p className="team-held-prompt-text" tabIndex={0}>{item.goal}</p>
            <dl>
              <dt>{copy.supervisor}</dt><dd>{teamTargetLabel(item.supervisor, snapshot.runtimes)}</dd>
              {!!item.workers.length && <><dt>{copy.workers}</dt><dd>{item.workers.map(worker => teamTargetLabel(worker, snapshot.runtimes)).join(', ')}</dd></>}
            </dl>
            {!retained && <p>{copy.heldPromptTeam}</p>}
            {confirming && <p role="status">{copy.heldPromptRemove}</p>}
            <div className="observe-team-actions">
              {confirming ? <>
                <button type="button" className="observe-team-btn" onClick={() => setConfirm(undefined)}>{copy.cancelGoalEdit}</button>
                <button type="button" className="observe-team-btn" disabled={locked} onClick={() => {
                  setConfirm(undefined);
                  void onChange({ action: 'dismissHeldPrompt', itemId: item.id }, snapshot.revision);
                }}>{copy.queueRemoveTeamOnly}</button>
              </> : <>
                <button type="button" className="observe-team-btn" disabled={locked || full || !retained} onClick={() =>
                  void onChange({ action: 'restoreHeldPrompt', itemId: item.id }, snapshot.revision)}>{copy.heldPromptRestore}</button>
                <button type="button" className="observe-team-btn" disabled={locked} onClick={() =>
                  setConfirm({ id: item.id, revision: snapshot.revision })}>{copy.queueRemoveTeamOnly}</button>
              </>}
            </div>
          </li>;
        })}
      </ol>
    </details>
  </section>;
}
