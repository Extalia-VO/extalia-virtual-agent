import type { Workspace } from '@extalia/core';
import {
  sessionBrowserProject, suggestDiscordProject, type AgentHostApi, type OperatingProfile,
  type TelegramConfigInput, type TelegramMapping, type TelegramOverview,
} from '@extalia/platform';
import { useEffect, useId, useRef, useState } from 'react';
import { registeredSessionFolders } from '../../chat/nativeSessionTreeModel';
import type { Messages } from '../../i18n';
import { TelegramMark } from '../../ui/TelegramMark';
import { Icon } from '../../ui/Icon';
import { Select } from '../../ui/Select';
import './telegramSettings.css';

type Team = Pick<OperatingProfile, 'id' | 'name'>;
interface Props {
  t: Messages;
  agents: AgentHostApi;
  workspaces: Workspace[];
  onOpenProfiles?: () => void;
}

export function TelegramSettings({ t, agents, workspaces, onOpenProfiles }: Props) {
  const d = t.gatewaySettings.telegram;
  const heading = useId();
  const [snapshot, setSnapshot] = useState<{ overview: TelegramOverview; profiles: Team[] }>();
  const [error, setError] = useState<'load' | 'save' | 'mapping'>();
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [editing, edit] = useState(false);
  const pending = useRef(false);
  const overview = snapshot?.overview;

  useEffect(() => {
    let active = true;
    void Promise.all([agents.telegramOverview!(), agents.listOperatingProfiles!()]).then(([overview, profiles]) => {
      if (active) setSnapshot({ overview, profiles: profiles.map(({ id, name }) => ({ id, name })) });
    }, () => { if (active) setError('load'); });
    return () => { active = false; };
  }, [agents, revision]);

  async function save(work: () => Promise<TelegramOverview>, failure: 'save' | 'mapping') {
    if (!snapshot || pending.current) return false;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      setSnapshot({ ...snapshot, overview: await work() });
      edit(false);
      return true;
    } catch {
      setError(failure);
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const needsSettings = !overview?.enabled || overview.status === 'error' || overview.status === 'conflict';
  return <section className="card settings-section telegram-settings" aria-labelledby={heading} aria-busy={busy}>
    <div className="section-head">
      <h2 id={heading}><TelegramMark />{d.title} {overview &&
        <span role="status" className={'badge ' + (overview.status === 'connected' ? 'ok' : 'subtle')}>{d.status[overview.status]}</span>}</h2>
      <div className="row-actions">
        {!needsSettings && <button type="button" className="button small" disabled={busy} aria-expanded={editing}
          onClick={() => { edit(!editing); setError(undefined); }}><Icon name="settings" />{editing ? t.common.cancel : d.settings}</button>}
        <button type="button" className="button small" disabled={busy || (!overview && !error)} onClick={() => {
          setError(undefined); setSnapshot(undefined); refresh(value => value + 1);
        }}><Icon name="refresh" />{t.gatewaySettings.refresh}</button>
      </div>
    </div>
    <p className="muted small">{overview?.botName && <strong>@{overview.botName} · </strong>}{d.lead}</p>
    {error && <p className="form-error" role="alert">{d.errors[error]}</p>}
    {!overview && !error && <span role="status">{t.gatewaySettings.loading}</span>}
    {overview && (needsSettings || editing) && <TelegramBotForm t={t} overview={overview} busy={busy}
      onSave={input => save(() => agents.configureTelegram!(input), 'save')} />}
    {snapshot && overview && !needsSettings && !editing && <>
      <p className="note small">{d.discover(overview.botName ?? '')}</p>
      <p className="small muted">{d.visibility}</p>
      {!snapshot.profiles.length && <div className="actions">
        <span className="muted small">{t.gatewaySettings.discord.profilesEmpty}</span>
        {onOpenProfiles && <button type="button" className="button small" onClick={onOpenProfiles}>{t.gatewaySettings.discord.addProfile}</button>}
      </div>}
      {!overview.chats.length && <p className="muted small">{d.empty}</p>}
      {overview.chats.map(chat => <TelegramChatRow key={chat.id} chat={chat} profiles={snapshot.profiles} t={t} busy={busy}
        workspaces={workspaces.filter(w => w.mode !== 'observe' && w.runtimeId !== 'hermes')}
        onMap={m => save(() => m ? agents.mapTelegramChat!(m) : agents.unmapTelegramChat!(chat.id), 'mapping')} />)}
    </>}
  </section>;
}

export function TelegramBotForm({ t, overview, onSave, busy }: {
  t: Messages; overview: TelegramOverview; onSave: (input: TelegramConfigInput) => Promise<boolean>; busy: boolean;
}) {
  const d = t.gatewaySettings.telegram, common = t.gatewaySettings.discord;
  const [owners, setOwners] = useState(overview.allowedUserIds.join(', '));
  const token = useRef<HTMLInputElement>(null);
  const allowedUserIds = [...new Set(owners.split(/[,\s]+/u).filter(Boolean))];
  const invalid = allowedUserIds.length > 100 || allowedUserIds.some(id => !/^[1-9]\d{0,15}$/u.test(id) || !Number.isSafeInteger(Number(id)));
  return <form className="gateway-form" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (!allowedUserIds.length || invalid || busy) return;
    const botToken = token.current?.value.trim();
    if (token.current) token.current.value = '';
    void onSave({ enabled: true, allowedUserIds, ...(botToken ? { botToken } : {}) });
  }}>
    <p className="muted small">{d.setup}</p>
    <div className="gateway-form-grid">
      <label className="field">{d.token}
        <input type="password" ref={token} autoComplete="new-password" disabled={busy} required={!overview.configured}
          placeholder={overview.configured ? common.keep : undefined} />
        {overview.configured && <small className="muted">{d.replace}</small>}
      </label>
      <label className="field">{common.owners}
        <input type="text" value={owners} required aria-invalid={invalid} disabled={busy} onChange={event => setOwners(event.target.value)} />
        <small className="muted">{d.owners}</small>
        {invalid && <small className="form-error" role="alert">{d.invalid}</small>}
      </label>
    </div>
    <div className="actions">
      <button className="button primary" type="submit" disabled={busy || invalid || !allowedUserIds.length}>{overview.enabled ? common.save : d.connect}</button>
      {overview.enabled && <button className="button" type="button" disabled={busy} onClick={() => void onSave({
        enabled: false, allowedUserIds: overview.allowedUserIds,
      })}>{common.disconnect}</button>}
    </div>
  </form>;
}

export function TelegramChatRow({ t, chat, profiles, workspaces, busy, onMap }: {
  t: Messages; chat: TelegramOverview['chats'][number]; profiles: Team[]; workspaces: Workspace[]; busy: boolean;
  onMap: (mapping?: TelegramMapping) => Promise<boolean>;
}) {
  const d = t.gatewaySettings.telegram, common = t.gatewaySettings.discord;
  const m = chat.mapping;
  const [editing, edit] = useState(false);
  const [teamId, team] = useState(m?.operatingProfileId ?? '');
  const [workspaceId, space] = useState(m?.workspaceId ?? '');
  const [folder, project] = useState(m?.projectLocation ?? '');
  const workspace = workspaces.find(w => w.id === workspaceId);
  const folders = workspace ? registeredSessionFolders(workspace) : [];
  const suggestion = chat.kind !== 'private' ? suggestDiscordProject(chat.title, workspaces) : undefined;
  const valid = profiles.some(p => p.id === teamId) && (!workspaceId || !!workspace) && (!folder || folders.includes(folder));
  const summary = !m ? d.unassigned : chat.needsReview ? common.missing : [
    profiles.find(p => p.id === m.operatingProfileId)?.name,
    workspaces.find(w => w.id === m.workspaceId)?.name ?? common.noProject,
    sessionBrowserProject(m.projectLocation)?.name,
  ].filter(Boolean).join(' · ');
  const action = editing ? t.common.cancel : m ? common.edit : common.map;
  return <div className="telegram-chat">
    <div className="telegram-summary">
      <strong>{chat.title}<small>{d.kind[chat.kind]} · {chat.id}</small></strong>
      <span className={chat.needsReview ? 'badge warn' : 'muted small'}>{summary}</span>
      <button className="button small" type="button" disabled={busy || (!profiles.length && !m)} aria-expanded={editing}
        aria-label={action + ' · ' + chat.title} onClick={() => {
          team(m?.operatingProfileId ?? ''); space(m?.workspaceId ?? ''); project(m?.projectLocation ?? ''); edit(!editing);
        }}>{action}</button>
    </div>
    {editing && <form className="gateway-form" onSubmit={event => {
      event.preventDefault();
      if (!busy && valid) void onMap({ chatId: chat.id, operatingProfileId: teamId, ...(workspaceId ? { workspaceId } : {}),
        ...(folder ? { projectLocation: folder } : {}) }).then(ok => { if (ok) edit(false); });
    }}>
      {suggestion && suggestion.projectLocation !== folder && <button type="button" className="button small" disabled={busy}
        onClick={() => { space(suggestion.workspaceId); project(suggestion.projectLocation); }}>
        <Icon name="folder" />{common.suggestion(workspaces.find(w => w.id === suggestion.workspaceId)!.name,
          sessionBrowserProject(suggestion.projectLocation)?.name ?? suggestion.projectLocation)}
      </button>}
      <div className="gateway-form-grid">
        <Select label={common.profile} value={teamId} onChange={team} disabled={busy || !profiles.length} placeholder={common.choose}
          options={profiles.map(p => ({ value: p.id, label: p.name }))} />
        <Select label={common.workspace} value={workspaceId} onChange={id => { space(id); project(''); }} disabled={busy}
          options={[{ value: '', label: common.noProject }, ...workspaces.map(w => ({ value: w.id, label: w.name, description: w.projectLocation }))]} />
        <Select label={common.project} value={folder} onChange={project} disabled={busy || !workspace}
          options={[{ value: '', label: workspace ? common.root : common.noProject },
            ...folders.map(path => ({ value: path, label: sessionBrowserProject(path)?.name ?? path, description: path }))]} />
      </div>
      <div className="actions">
        <button type="submit" className="button primary small" disabled={busy || !valid}>{common.apply}</button>
        {m && <button type="button" className="button small" disabled={busy}
          onClick={() => void onMap().then(ok => { if (ok) edit(false); })}>{common.unmap}</button>}
      </div>
    </form>}
  </div>;
}
