import type { GeneralSchedule } from '@extalia/platform';
import { useEffect, useId, useState } from 'react';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import { formatTimestampInZone } from './scheduleFormatting';
import { groupScheduleDays, scheduleAttention } from './scheduleOverviewModel';
import './scheduleOverview.css';

export type ScheduleStatusFilter = 'all' | GeneralSchedule['state'];

export function filterWorkspaceSchedules(schedules: readonly GeneralSchedule[], workspaceId: string, status: ScheduleStatusFilter, query: string): GeneralSchedule[] {
  const name = query.trim().toLocaleLowerCase();
  return schedules.filter(schedule => schedule.workspaceId === workspaceId && (status === 'all' || schedule.state === status)
    && (!name || schedule.name.toLocaleLowerCase().includes(name)));
}

/** The catalog already distinguishes recovery retries from actual planned runs. */
export function upcomingWorkspaceSchedules(schedules: readonly GeneralSchedule[], workspaceId: string): GeneralSchedule[] {
  return schedules.filter(schedule => schedule.workspaceId === workspaceId && schedule.enabled && !schedule.recovery
    && (schedule.state === 'scheduled' || schedule.state === 'failed') && Number.isFinite(Date.parse(schedule.nextRunAt ?? '')))
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

const UPCOMING_LIMIT = 5;
const ATTENTION_LIMIT = 4;

export function ScheduleAgenda({ text, items, schedules, localZone, onShowSchedule, onHistory, now }: {
  text: Messages['schedules']; items: readonly GeneralSchedule[]; localZone: string;
  schedules?: readonly GeneralSchedule[];
  onShowSchedule(schedule: GeneralSchedule): void;
  onHistory?(scheduleId: string): void;
  now?: number;
}) {
  const id = useId(), copy = text.overview;
  const [showUpcoming, setShowUpcoming] = useState(false);
  const [showAttention, setShowAttention] = useState(false);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    if (now !== undefined || !items.length) return;
    const timer = setInterval(() => setClock(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [now, items.length]);
  const { groups, count } = groupScheduleDays(items, now ?? clock, localZone, copy, showUpcoming ? undefined : UPCOMING_LIMIT);
  const attention = scheduleAttention(schedules ?? []);
  if (!count && !schedules?.length) return null;
  return <div className={`schedule-overview${attention.length ? ' has-attention' : ''}`}>
    <section className="card schedule-overview-card" aria-labelledby={`${id}-upcoming`}>
      <header className="schedule-overview-header">
        <h2 id={`${id}-upcoming`}><Icon name="clock" />{text.upcoming}</h2>
        <span className="muted small">{text.yourTimeZone(localZone)}</span>
      </header>
      <div id={`${id}-days`}>
        {!count && <p className="muted small">{copy.noUpcoming}</p>}
        {groups.map(group => <div className="schedule-overview-day" key={group.id}>
          <h3>{group.label}</h3>
          <ol className="schedule-overview-list">{group.runs.map(run => <li key={run.id}>
            <button type="button" className="schedule-overview-focus" onClick={() => onShowSchedule(run.schedule)}>
              <span>{run.schedule.name}</span><time dateTime={run.at}>{run.time}</time><Icon name="chevron" />
            </button>
          </li>)}</ol>
        </div>)}
      </div>
      {count > UPCOMING_LIMIT && <button type="button" className="button small schedule-overview-more"
        aria-expanded={showUpcoming} aria-controls={`${id}-days`} onClick={() => setShowUpcoming(open => !open)}>
        {showUpcoming ? copy.showFewer : copy.showMore.replace('{count}', String(count - UPCOMING_LIMIT))}
      </button>}
    </section>
    {attention.length > 0 && <section className="card schedule-overview-card schedule-overview-attention" aria-labelledby={`${id}-attention`}>
      <header className="schedule-overview-header"><h2 id={`${id}-attention`}><Icon name="alert" />{copy.attention}</h2></header>
      <ul id={`${id}-issues`} className="schedule-overview-list">{attention.slice(0, showAttention ? attention.length : ATTENTION_LIMIT).map(({ schedule, reason, retryAt }) => <li key={schedule.id}>
        <div className="schedule-overview-issue">
          <button type="button" className="schedule-overview-issue-link" onClick={() => onShowSchedule(schedule)}>{schedule.name}</button>
          <p className="muted small">{copy[reason]}{retryAt && <> · <time dateTime={retryAt}>{copy.retryAt.replace('{time}', formatTimestampInZone(retryAt, localZone))}</time></>}</p>
        </div>
        {onHistory && <button type="button" className="button small schedule-overview-history"
          aria-label={copy.historyFor.replace('{name}', () => schedule.name)} onClick={() => onHistory(schedule.id)}>{copy.reviewHistory}</button>}
      </li>)}</ul>
      {attention.length > ATTENTION_LIMIT && <button type="button" className="button small schedule-overview-more"
        aria-expanded={showAttention} aria-controls={`${id}-issues`} onClick={() => setShowAttention(open => !open)}>
        {showAttention ? copy.showFewer : copy.showMore.replace('{count}', String(attention.length - ATTENTION_LIMIT))}
      </button>}
    </section>}
  </div>;
}
