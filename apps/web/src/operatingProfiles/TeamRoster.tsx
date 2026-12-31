import type { AgentTeam } from '@extalia/core';
import type { HostState } from '@extalia/platform';
import type { Messages } from '../i18n';
import { memberAllowedModels } from '../office/team';
import { Select } from '../ui/Select';
import { selectWorkerModel } from './teamLibrary';
import './operatingProfiles.css';

interface Props {
  t: Messages;
  team: AgentTeam;
  connections: HostState['connections'];
  disabled?: boolean;
  onChange?(team: AgentTeam): void;
}

/** Shared view of the edited roster in settings and the actual one in the Chat inspector. */
export function TeamRoster({ t, team, connections, onChange, disabled = false }: Props) {
  const text = t.operatingProfiles;
  return <div className="profile-roster">
    {team.goal && <p className="small">{team.goal}</p>}
    <ul aria-label={text.team}>
      {team.members.map(member => {
        const approved = memberAllowedModels(member, team.allowedModels, team.connections);
        const models = member.models.length ? member.models : approved;
        const source = member.connectionId ? connections.find(item => item.id === member.connectionId)?.name : undefined;
        return <li key={member.id}>
          <div className="profile-worker">
            <div>
              <strong>{member.name}</strong>
              <span className="muted small">{member.role} · {member.access === 'write' ? t.team.accessWrite : t.team.accessRead}</span>
              {member.connectionId && <small>{source ?? t.settings.missingConnection}</small>}
            </div>
            {onChange && approved.length > 1
              ? <Select aria-label={text.workerModel(member.name)} disabled={disabled} value={models[0] ?? ''}
                options={approved.map(value => ({ value, label: value }))}
                onChange={model => onChange(selectWorkerModel(team, member.id, model))} />
              : <code>{models[0] ?? t.team.noApprovedModels}</code>}
          </div>
          {(member.task || member.soul || models.length > 1) && <details>
            <summary>{text.workerDetails}</summary>
            <dl>
              {member.task && <><dt>{text.responsibility}</dt><dd>{member.task}</dd></>}
              {member.soul && <><dt>{text.ownPersonality}</dt><dd>{member.soul}</dd></>}
              {models.length > 1 && <><dt>{t.team.memberModels}</dt><dd>{models.join(' → ')}</dd></>}
            </dl>
          </details>}
        </li>;
      })}
    </ul>
  </div>;
}
