import { localSkillPatterns, type LocalSkillPattern } from '@extalia/core';
import type { AgentHostApi, SessionSummary } from '@extalia/platform';
import { useState } from 'react';
import type { Messages } from '../i18n';
import { Select } from '../ui/Select';
import { eligibleLearningSessions, patternDraft, type LearningPromptDraft } from './localWorkLearningModel';

type Copy = Messages['skillsPage']['localLearning']['experience'];
type Props = {
  agents: AgentHostApi;
  sessions: readonly SessionSummary[];
  workspaceId: string;
  text: Copy;
  draft: LearningPromptDraft;
  onApply: (draft: LearningPromptDraft) => void;
};

export function LocalExperiencePicker({ agents, sessions, workspaceId, ...props }: Props) {
  const { text } = props;
  const available = eligibleLearningSessions(sessions, workspaceId);
  const [picked, setPicked] = useState<string[]>([]);
  const selected = available.filter(item => picked.includes(item.id));
  const ids = selected.map(item => item.id);
  if (ids.length !== picked.length) setPicked(ids);
  if (!agents.sessionEvents || !available.length) return <p className="muted small">{text.noSessions}</p>;
  const selection = JSON.stringify(selected.map(s => [s.id, s.createdAt, s.lastActiveAt, s.connectionId, s.projectLocation]));
  return <div className="skill-experience">
    <strong>{text.title}</strong>
    <p className="muted small">{text.guide}</p>
    {ids.length < 3 && ids.length < available.length && <Select aria-label={text.pick} value="" placeholder={text.pick}
      options={available.filter(s => !ids.includes(s.id)).map(s => ({
        value: s.id, label: s.title || text.untitled, description: new Date(s.lastActiveAt).toLocaleString(),
      }))} onChange={id => setPicked([...ids, id])} />}
    {selected.length > 0 && <>
      <ul className="skill-experience-sources">
        {selected.map(s => <li key={s.id}><button type="button" className="button small"
          aria-label={text.remove(s.title || text.untitled)} onClick={() => setPicked(ids.filter(id => id !== s.id))}>
          <span>{s.title || text.untitled}</span><span aria-hidden="true">×</span>
        </button></li>)}
      </ul>
      <PatternReview key={selection} agents={agents} ids={ids} {...props} />
    </>}
  </div>;
}

// Selection, workspace and host changes remount the review, including during a pending read.
function PatternReview({ ids, agents, text, draft, onApply }: Omit<Props, 'sessions' | 'workspaceId'> & { ids: string[] }) {
  const [result, setResult] = useState<'loading' | 'failed' | LocalSkillPattern[]>();
  async function review() {
    setResult('loading');
    try {
      const sources = await Promise.all(ids.map(async sessionId => ({
        sessionId, events: (await agents.sessionEvents(sessionId)).slice(-4000),
      })));
      setResult(localSkillPatterns(sources));
    } catch {
      setResult('failed');
    }
  }
  const hasSteps = !!draft.steps.trim();
  return <>
    <button className="button small" type="button" disabled={result === 'loading'} onClick={() => void review()}>
      {result === 'loading' ? text.reading : text.analyze}
    </button>
    <p className="muted small" role="status">{result === 'failed' ? text.failed : Array.isArray(result)
      ? !result.length ? text.none : hasSteps ? text.keepSteps : text.review : ''}</p>
    {Array.isArray(result) && result.length > 0 && <ol className="skill-experience-results">
      {result.map(pattern => <li key={pattern.steps.join('-')}>
        <div>
          <strong>{pattern.steps.map(action => text.actions[action]).join(' → ')}</strong>
          <p className="small muted">{text.counts(pattern.turns, pattern.sessions)}</p>
          {pattern.errorTurns > 0 && <p className="small">{text.failures(pattern.errorTurns)}</p>}
          {pattern.steps.includes('change') && <p className="small muted">{text.commands(pattern.commandAfterChangeTurns)}</p>}
        </div>
        <button type="button" className="button small" disabled={hasSteps}
          onClick={() => onApply(patternDraft(draft, pattern, text))}>{text.use}</button>
      </li>)}
    </ol>}
  </>;
}
