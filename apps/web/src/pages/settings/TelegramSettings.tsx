import type { Workspace } from '@extalia/core';
import {
  sessionBrowserProject, suggestDiscordProject, type AgentHostApi, type OperatingProfile,
  type TelegramConfigInput, type TelegramMapping, type TelegramOverview,
} from '@extalia/platform';
import { useEffect, useId, useRef, useState } from 'react';
import { registeredSessionFolders } from '../../chat/nativeSessionTreeModel';
import type { Messages } from '../../i18n';
import { Icon } from '../../ui/Icon';
import { Select } from '../../ui/Select';
import { TelegramMark } from '../../ui/TelegramMark';
import { GatewaySelect } from './GatewaySelect';
import './telegramSettings.css';

type Team = Pick<OperatingProfile, 'id' | 'name'>;
interface Props {
  t: Messages;
  agents: AgentHostApi;
  workspaces: Workspace[];
  onOpenProfiles?: () => void;
}

export function TelegramSettings({ t, agents, workspaces, onOpenProfiles }: Props) {
  const { telegram: d, companions: copy, discord: common } = t.gatewaySettings;
  const heading = useId();
  const [snapshot, setSnapshot] = useState<{ overview: TelegramOverview; profiles: Team[] }>();
  const [error, setError] = useState<'load' | 'save' | 'mapping'>();
  const [query, search] = useState('');
  const [filter, setFilter] = useState('all');
  const [notice, notify] = useState('');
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
    notify('');
    setError(undefined);
    try {
      const next = await work();
      setSnapshot({ ...snapshot, overview: next });
      if (failure === 'save') { setFilter('all'); search(''); }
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

  const warning = overview?.status === 'error' || overview?.status === 'conflict';
  const needsSettings = !overview?.enabled || warning;
  const available = workspaces.filter(w => w.mode !== 'observe' && w.runtimeId !== 'hermes');
  const chats = filterTelegramChats(overview?.chats ?? [], snapshot?.profiles ?? [], available, query, filter);
  return <section className="card settings-section gateway-provider telegram-settings" aria-labelledby={heading} aria-busy={busy}>
    <div className="section-head">
      <h2 id={heading}><TelegramMark />{d.title} {overview &&
        <span role="status" className={'badge ' + (overview.status === 'connected' ? 'ok' : warning ? 'warn' : 'subtle')}>{d.status[overview.status]}</span>}</h2>
      <div className="row-actions">
        {!needsSettings && <button type="button" className="button small" disabled={busy} aria-expanded={editing}
          onClick={() => { edit(!editing); setError(undefined); notify(''); }}><Icon name="settings" />{editing ? t.common.cancel : d.settings}</button>}
        <button type="button" className="button small" disabled={busy || (!overview && !error)} onClick={() => {
          setError(undefined); notify(''); setSnapshot(undefined); refresh(value => value + 1);
        }}><Icon name="refresh" />{t.gatewaySettings.refresh}</button>
      </div>
    </div>
    <p className="muted small">{overview?.botName && <strong>@{overview.botName} · </strong>}{d.lead}</p>
    {error && <p className="form-error" role="alert">{d.errors[error]}</p>}
    {notice && <p role="status" className="tg-saved small"><Icon name="check" />{notice}</p>}
    {!overview && !error && <span role="status">{t.gatewaySettings.loading}</span>}
    {overview && (needsSettings || editing) && <TelegramBotForm t={t} overview={overview} busy={busy}
      onSave={input => save(() => agents.configureTelegram!(input), 'save')} />}
    {snapshot && overview && !needsSettings && !editing && <>
      <details key={overview.chats.length ? 'ready' : 'empty'} className="gateway-guide" open={!overview.chats.length}>
        <summary>{copy.chatGuide}</summary>
        <p className="small">{d.discover(overview.botName ?? '')}</p>
      </details>
      <p className="small muted tg-visibility"><Icon name="shield" />{d.visibility}</p>
      {!snapshot.profiles.length && <div className="actions">
        <span className="muted small">{t.gatewaySettings.discord.profilesEmpty}</span>
        {onOpenProfiles && <button type="button" className="button small" onClick={onOpenProfiles}>{t.gatewaySettings.discord.addProfile}</button>}
      </div>}
      {!overview.chats.length && <p className="muted small">{d.empty}</p>}
      {overview.chats.length > 0 && <>
        <div className="gateway-subcard-head">
          <h3>{copy.chats}</h3>
          <span className="small muted" role="status">{chats.length} / {overview.chats.length}</span>
        </div>
        <div className="gateway-toolbar">
          <div className="gateway-search">
            <Icon name="search" />
            <input type="search" placeholder={copy.searchChats} aria-label={copy.searchChats} disabled={busy}
              value={query} onChange={event => { search(event.target.value); notify(''); }} />
          </div>
          <Select className="gateway-filter" label={copy.showChats} value={filter} disabled={busy} onChange={value => { setFilter(value); notify(''); }}
            options={(['all', 'assigned', 'unassigned', 'review'] as const).map(value => ({ value, label: common[value] }))} />
        </div>
        {!chats.length && <div className="actions tg-empty">
          <span className="small muted">{copy.empty}</span>
          <button type="button" className="button small" onClick={() => { search(''); setFilter('all'); }}>{copy.clear}</button>
        </div>}
        <div className="tg-directory">
          {chats.map(chat => <TelegramChatRow key={chat.id} chat={chat} profiles={snapshot.profiles} t={t} busy={busy}
            workspaces={available}
            onMap={async m => {
              const ok = await save(() => m ? agents.mapTelegramChat!(m) : agents.unmapTelegramChat!(chat.id), 'mapping');
              if (ok) notify(chat.title + ' · ' + (m ? copy.assigned : copy.removed));
              return ok;
            }} />)}
        </div>
      </>}
    </>}
  </section>;
}

export function TelegramBotForm({ t, overview, onSave, busy }: {
  t: Messages; overview: TelegramOverview; onSave: (input: TelegramConfigInput) => Promise<boolean>; busy: boolean;
}) {
  const d = t.gatewaySettings.telegram, common = t.gatewaySettings.discord;
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [owners, setOwners] = useState(overview.allowedUserIds.join(', '));
  const token = useRef<HTMLInputElement>(null);
  const allowedUserIds = [...new Set(owners.split(/[,\s]+/u).filter(Boolean))];
  const invalid = allowedUserIds.length > 100 || allowedUserIds.some(id => !/^[1-9]\d{0,15}$/u.test(id) || !Number.isSafeInteger(Number(id)));
  return <form className="gateway-form" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (confirmDisable || !allowedUserIds.length || invalid || busy) return;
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
    {confirmDisable ? <div className="tg-confirm">
      <p className="small" role="alert">{t.gatewaySettings.companions.disableBot}</p>
      <div className="actions">
        <button type="button" className="button small" disabled={busy} onClick={() => setConfirmDisable(false)}>{t.common.cancel}</button>
        <button type="button" className="button danger small" disabled={busy} onClick={() => void onSave({
          enabled: false, allowedUserIds: overview.allowedUserIds,
        }).then(ok => { if (ok) setConfirmDisable(false); })}>{common.disconnect}</button>
      </div>
    </div> : <div className="actions">
      <button className="button primary" type="submit" disabled={busy || invalid || !allowedUserIds.length}>{overview.enabled ? common.save : d.connect}</button>
      {overview.enabled && <button className="button" type="button" disabled={busy} onClick={() => setConfirmDisable(true)}>{common.disconnect}</button>}
    </div>}
  </form>;
}

type Chat = TelegramOverview['chats'][number];

function chatAssignment(chat: Chat, profiles: Team[], workspaces: Workspace[]) {
  const m = chat.mapping;
  const profile = profiles.find(p => p.id === m?.operatingProfileId);
  const workspace = workspaces.find(w => w.id === m?.workspaceId);
  const stale = !!m && (chat.needsReview || !profile || (!!m.workspaceId && !workspace)
    || (!!m.projectLocation && (!workspace || !registeredSessionFolders(workspace).includes(m.projectLocation))));
  return { profile, workspace, status: !m ? 'unassigned' : stale ? 'review' : 'assigned' };
}

export function filterTelegramChats(chats: Chat[], profiles: Team[], workspaces: Workspace[], query: string, filter: string) {
  const term = query.trim().toLowerCase();
  return chats.filter(chat => {
    const { status, profile, workspace } = chatAssignment(chat, profiles, workspaces);
    if (filter !== 'all' && filter !== status) return false;
    return !term || [chat.title, chat.id, profile?.name, workspace?.name, chat.mapping?.projectLocation]
      .some(value => value?.toLowerCase().includes(term));
  });
}

export function TelegramChatRow({ t, chat, profiles, workspaces, busy, onMap }: {
  t: Messages; chat: TelegramOverview['chats'][number]; profiles: Team[]; workspaces: Workspace[]; busy: boolean;
  onMap: (mapping?: TelegramMapping) => Promise<boolean>;
}) {
  const d = t.gatewaySettings.telegram, common = t.gatewaySettings.discord;
  const m = chat.mapping;
  const copy = t.gatewaySettings.companions;
  const id = useId();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [editing, edit] = useState(false);
  const [teamId, team] = useState(m?.operatingProfileId ?? '');
  const [workspaceId, space] = useState(m?.workspaceId ?? '');
  const [folder, project] = useState(m?.projectLocation ?? '');
  const workspace = workspaces.find(w => w.id === workspaceId);
  const folders = workspace ? registeredSessionFolders(workspace) : [];
  const suggestion = editing && chat.kind !== 'private' ? suggestDiscordProject(chat.title, workspaces) : undefined;
  const valid = profiles.some(p => p.id === teamId) && (!workspaceId || !!workspace) && (!folder || folders.includes(folder));
  const saved = chatAssignment(chat, profiles, workspaces);
  const action = editing ? t.common.cancel : m ? common.edit : common.map;
  return <div className="telegram-chat" data-editing={editing}>
    <div className="telegram-summary">
      <div className="tg-chat-name">
        <Icon name={chat.kind === 'private' ? 'send' : 'users'} />
        <div><strong>{chat.title}</strong><small>{d.kind[chat.kind]} · {chat.id}</small></div>
      </div>
      {saved.status === 'review' ? <span className="badge warn">{common.missing}</span>
        : !m ? <span className="muted small">{d.unassigned}</span>
        : <div className="tg-assignment"><strong>{saved.profile?.name}</strong>
          <small>{saved.workspace?.name ?? common.noProject}{m.projectLocation && ' · ' + (sessionBrowserProject(m.projectLocation)?.name ?? m.projectLocation)}</small>
        </div>}
      <button className="button small" type="button" disabled={busy || (!profiles.length && !m)} aria-expanded={editing}
        aria-controls={editing ? id : undefined} aria-label={action + ' · ' + chat.title} onClick={() => {
          setConfirmRemove(false);
          team(m?.operatingProfileId ?? ''); space(m?.workspaceId ?? ''); project(m?.projectLocation ?? ''); edit(!editing);
        }}>{action}</button>
    </div>
    {editing && <form className="gateway-form" id={id} aria-label={copy.target + ' ' + chat.title} onSubmit={event => {
      event.preventDefault();
      if (!busy && valid && !confirmRemove) void onMap({ chatId: chat.id, operatingProfileId: teamId, ...(workspaceId ? { workspaceId } : {}),
        ...(folder ? { projectLocation: folder } : {}) }).then(ok => { if (ok) edit(false); });
    }}>
      <strong className="small">{copy.target} {chat.title}</strong>
      {saved.status === 'review' && <p className="tg-warning small">{copy.review}</p>}
      {suggestion && suggestion.projectLocation !== folder && <button type="button" className="button small" disabled={busy}
        onClick={() => { space(suggestion.workspaceId); project(suggestion.projectLocation); }}>
        <Icon name="folder" />{common.suggestion(workspaces.find(w => w.id === suggestion.workspaceId)!.name,
          sessionBrowserProject(suggestion.projectLocation)?.name ?? suggestion.projectLocation)}
      </button>}
      <div className="gateway-form-grid">
        <GatewaySelect t={t} label={common.profile} value={teamId} onChange={team} disabled={busy || !profiles.length} placeholder={common.choose}
          options={profiles.map(p => ({ value: p.id, label: p.name }))} />
        <GatewaySelect t={t} label={common.workspace} value={workspaceId} placeholder={common.missing} onChange={id => { space(id); project(''); }} disabled={busy}
          options={[{ value: '', label: common.noProject }, ...workspaces.map(w => ({ value: w.id, label: w.name, description: w.projectLocation }))]} />
        <GatewaySelect t={t} label={common.project} value={folder} placeholder={common.missing} onChange={project} disabled={busy || !workspace}
          options={[{ value: '', label: workspace ? common.root : common.noProject },
            ...folders.map(path => ({ value: path, label: sessionBrowserProject(path)?.name ?? path, description: path }))]} />
      </div>
      {confirmRemove ? <div className="tg-confirm">
        <p role="alert" className="small">{copy.remove}</p>
        <div className="actions">
          <button type="button" className="button small" disabled={busy} onClick={() => setConfirmRemove(false)}>{t.common.cancel}</button>
          <button type="button" className="button small danger" disabled={busy}
            onClick={() => void onMap().then(ok => { if (ok) edit(false); })}>{common.unmap}</button>
        </div>
      </div> : <div className="actions">
        <button type="submit" className="button primary small" disabled={busy || !valid}>{common.apply}</button>
        {m && <button type="button" className="button small" disabled={busy} onClick={() => setConfirmRemove(true)}>{common.unmap}</button>}
      </div>}
    </form>}
  </div>;
}
