import { validTeamSourceClosure, type ObserveTeamSnapshot, type TeamSourceClosure } from '@extalia/platform';
import { useId } from 'react';
import type { Messages } from '../i18n';
import './TeamSourceClosures.css';

const SOURCE_NAMES: Record<TeamSourceClosure['source']['sourceId'], string> = {
  codex: 'Codex', 'claude-code': 'Claude Code', antigravity: 'Antigravity',
};

function safeClosures(snapshot: ObserveTeamSnapshot): TeamSourceClosure[] {
  const input = snapshot.sourceClosures;
  if (!Array.isArray(input) || input.length === 0) return [];
  if (input.length > 5 || !input.every(validTeamSourceClosure)) return [];
  return new Set(input.map(item => item.itemId)).size === input.length ? input : [];
}

export function TeamSourceClosures({ t, snapshot }: { t: Messages; snapshot: ObserveTeamSnapshot }) {
  const id = useId();
  const closures = safeClosures(snapshot);
  const latest = closures[0];
  if (!latest) return null;
  const copy = t.observeTeam;
  const outcome = (item: TeamSourceClosure) => item.outcome === 'complete' ? copy.sourceClosureComplete : copy.sourceClosureCancelled;
  const time = (item: TeamSourceClosure) => new Intl.DateTimeFormat(copy.quotaLocale, {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(item.observedAt);

  return <section className="team-source-closures" aria-labelledby={id}>
    <details>
      <summary>
        <span id={id}>{copy.sourceClosureSummary(SOURCE_NAMES[latest.source.sourceId], outcome(latest))}</span>
        <span className="team-source-closures-count">{copy.sourceClosureCount(closures.length)}</span>
      </summary>
      <p className="team-source-closures-note">{copy.sourceClosureTeamNote}</p>
      <ol>
        {closures.map(item => {
          const source = SOURCE_NAMES[item.source.sourceId];
          return <li key={`${item.itemId}-${item.observedAt}`}>
            <div>
              <strong>{copy.sourceClosureSummary(source, outcome(item))}</strong>
              <dl>
                <dt>{copy.sourceClosureGoal}</dt><dd>{item.goal}</dd>
                <dt>{copy.sourceClosureClosedAt}</dt><dd><time dateTime={new Date(item.observedAt).toISOString()}>{time(item)}</time></dd>
              </dl>
            </div>
          </li>;
        })}
      </ol>
    </details>
  </section>;
}
