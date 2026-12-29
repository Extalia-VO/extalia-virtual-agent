import type { Workspace } from '@extalia/core';
import {
  sessionBrowserProject, suggestDiscordProject, type AgentHostApi, type DiscordChannel, type DiscordConfigInput,
  type DiscordMapping, type DiscordOverview, type OperatingProfile,
} from '@extalia/platform';
import { useEffect, useId, useRef, useState } from 'react';
import { registeredSessionFolders } from '../../chat/nativeSessionTreeModel';
import type { Messages } from '../../i18n';
import { DiscordMark } from '../../ui/DiscordMark';
import { Icon } from '../../ui/Icon';
import { Select } from '../../ui/Select';

type Team = Pick<OperatingProfile, 'id' | 'name'>;
type Props = {
  t: Messages;
  agents: AgentHostApi;
  workspaces: Workspace[];
  onOpenProfiles?: () => void;
};
type DirectoryProps = Omit<Props, 'agents'> & {
  overview: DiscordOverview;
  profiles: Team[];
  guildId: string;
  channels: DiscordChannel[];
  busy: boolean;
  onAssign?: (mappings: DiscordMapping[]) => Promise<boolean>;
  onMap: (mapping: DiscordMapping | undefined, channelId: string) => Promise<boolean>;
};

/** Re-mounted on host/profile changes. Credentials never enter a URL or the returned view. */
export function DiscordSettings({ t, agents, workspaces, onOpenProfiles }: Props) {
  const d = t.gatewaySettings.discord;
  const heading = useId();
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ overview: DiscordOverview; profiles: Team[]; revision: number }>();
  const [error, setError] = useState<'loadError' | 'mapError' | 'retry'>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [selected, select] = useState('');
  const [editing, edit] = useState(false);
  const overview = snapshot?.revision === revision ? snapshot.overview : undefined;
  const loading = snapshot?.revision !== revision && error !== 'loadError';
  const guildId = overview?.guilds.find(item => item.id === selected)?.id ?? overview?.guilds[0]?.id;

  useEffect(() => {
    let active = true;
    void Promise.all([agents.discordOverview!(), agents.listOperatingProfiles!()]).then(([current, profiles]) => {
      if (active) setSnapshot({ overview: current, profiles: profiles.map(({ id, name }) => ({ id, name })), revision });
    }, () => { if (active) setError('loadError'); });
    return () => { active = false; };
  }, [agents, revision]);

  useEffect(() => {
    if (overview?.status !== 'connecting' || busy || loading || error || editing) return;
    const timer = setTimeout(() => setRevision(previous => previous + 1), 3000);
    return () => clearTimeout(timer);
  }, [overview?.status, busy, loading, error, editing]);

  async function update(action: () => Promise<DiscordOverview>, failure: 'mapError' | 'retry') {
    if (pending.current || !snapshot || loading) return false;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const next = await action();
      setSnapshot({ ...snapshot, overview: next });
      if (failure === 'retry') edit(false);
      return true;
    } catch {
      // Never render transport exceptions that could include the submitted token.
      setError(failure);
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const showForm = overview && (!overview.enabled || editing || overview.status === 'error');
  return <section className="card settings-section discord-settings" aria-labelledby={heading} aria-busy={busy || loading}>
    <div className="section-head">
      <h2 id={heading}><DiscordMark />{d.title} {overview && <span className={'badge ' + (overview.status === 'connected' ? 'ok' : 'subtle')} role="status">{d.status[overview.status]}</span>}</h2>
      <div className="row-actions">
        {overview?.enabled && overview.status !== 'error' && <button className="button small" type="button" disabled={busy || loading} aria-expanded={editing} onClick={() => { edit(!editing); setError(undefined); }}>
          <Icon name="settings" />{editing ? t.common.cancel : d.botSettings}
        </button>}
        <button className="button small" type="button" disabled={busy || loading} onClick={() => { setError(undefined); setRevision(value => value + 1); }}>
          <Icon name="refresh" className={loading ? 'spin' : ''} />{t.gatewaySettings.refresh}
        </button>
      </div>
    </div>
    <p className="muted small">{overview?.botName && <strong>{overview.botName} · </strong>}{d.lead}</p>
    {error && <p className="form-error" role="alert">{d[error]}</p>}
    {loading && <span className="small muted" role="status">{t.gatewaySettings.loading}</span>}
    {overview && <p className="note small"><Icon name="shield" />{d.visibility}</p>}
    {showForm && <DiscordBotForm key={revision} t={t} overview={overview} busy={busy || loading}
      onConfigure={input => update(() => agents.configureDiscord!(input), 'retry')} />}
    {overview?.enabled && snapshot && !editing && overview.status === 'connected' && <>
      <p className="muted small">{d.commands}</p>
      {guildId ? <>
        <Select label={d.guild} value={guildId} disabled={busy} onChange={select}
          options={overview.guilds.map(item => ({ value: item.id, label: item.name, description: item.id }))} />
        <ChannelLoader key={guildId} t={t} agents={agents} busy={busy} guildId={guildId} overview={overview}
          workspaces={workspaces.filter(item => item.mode !== 'observe' && item.runtimeId !== 'hermes')}
          profiles={snapshot.profiles} onOpenProfiles={onOpenProfiles}
          onAssign={agents.assignDiscordChannels ? rows => update(() => agents.assignDiscordChannels!(rows), 'mapError') : undefined}
          onMap={(mapping, channelId) => update(() => mapping ? agents.mapDiscordChannel!(mapping) : agents.unmapDiscordChannel!(guildId, channelId), 'mapError')} />
      </> : <p className="muted small">{d.noGuild}</p>}
    </>}
  </section>;
}

export function DiscordBotForm({ t, overview, busy, onConfigure }: {
  t: Messages; overview: DiscordOverview; busy: boolean; onConfigure: (input: DiscordConfigInput) => Promise<boolean>;
}) {
  const d = t.gatewaySettings.discord;
  const [owners, setOwners] = useState(overview.allowedUserIds.join(', '));
  const [readAll, setReadAll] = useState(!!overview.readAllMessages);
  const token = useRef<HTMLInputElement>(null);
  const allowedUserIds = [...new Set(owners.split(/[,\s]+/).filter(Boolean))];
  const invalidOwners = allowedUserIds.length > 100 || allowedUserIds.some(id => !/^[1-9]\d{0,19}$/.test(id));
  return <form className="gateway-form" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (!allowedUserIds.length || invalidOwners || busy) return;
    const botToken = token.current?.value.trim();
    if (token.current) token.current.value = '';
    void onConfigure({ enabled: true, ...(botToken ? { botToken } : {}), allowedUserIds, readAllMessages: readAll });
  }}>
    <p className="small muted">{d.invite}</p>
    <div className="gateway-form-grid">
      <label className="field">{d.token}
        <input type="password" autoComplete="new-password" ref={token} disabled={busy} required={!overview.configured}
          placeholder={overview.configured ? d.keep : undefined} />
        {overview.configured && <small className="muted">{d.replace}</small>}
      </label>
      <label className="field">{d.owners}
        <input type="text" value={owners} required aria-invalid={invalidOwners} disabled={busy} onChange={event => setOwners(event.target.value)} />
        <small className="muted">{d.ownersHint}</small>
        {invalidOwners && <small className="form-error" role="alert">{d.invalidOwners}</small>}
      </label>
    </div>
    <div>
      <label className="check"><input type="checkbox" checked={readAll} disabled={busy} onChange={event => setReadAll(event.target.checked)} /> {d.readAll}</label>
      <p className="muted small">{d.intent}</p>
    </div>
    <div className="actions">
      <button className="button primary" disabled={busy || invalidOwners || !allowedUserIds.length} type="submit">{overview.enabled ? d.save : d.connect}</button>
      {overview.enabled && <button type="button" className="button" disabled={busy} onClick={() => void onConfigure({
        enabled: false, allowedUserIds: overview.allowedUserIds, readAllMessages: overview.readAllMessages,
      })}>{d.disconnect}</button>}
    </div>
  </form>;
}

function ChannelLoader({ agents, ...props }: Omit<DirectoryProps, 'channels'> & Pick<Props, 'agents'>) {
  const [channels, setChannels] = useState<DiscordChannel[] | null>();
  const { guildId, t } = props;
  useEffect(() => {
    let active = true;
    void agents.discordChannels!(guildId).then(
      rows => { if (active) setChannels(rows); },
      () => { if (active) setChannels(null); },
    );
    return () => { active = false; };
  }, [agents, guildId]);
  if (channels === undefined) return <p role="status">{t.gatewaySettings.loading}</p>;
  if (channels === null) return <p className="form-error" role="alert">{t.gatewaySettings.discord.channelError}</p>;
  return <DiscordDirectory {...props} channels={channels} />;
}

export function DiscordDirectory({ t, overview, channels, profiles, guildId, workspaces, onOpenProfiles, busy, onMap, onAssign }: DirectoryProps) {
  const d = t.gatewaySettings.discord;
  const [query, search] = useState('');
  const [editing, edit] = useState<string>();
  const [batch, setBatch] = useState<string>();
  const [filter, setFilter] = useState('all');
  const mappings = new Map(overview.mappings.filter(row => row.guildId === guildId).map(row => [row.channelId, row]));
  const needsReview = new Set(overview.reviewChannelIds);
  for (const saved of mappings.values()) {
    const workspace = workspaces.find(item => item.id === saved.workspaceId);
    if (!profiles.some(item => item.id === saved.operatingProfileId) || (saved.workspaceId && !workspace)
      || (saved.projectLocation && (!workspace || !registeredSessionFolders(workspace).includes(saved.projectLocation)))) {
      needsReview.add(saved.channelId);
    }
  }
  const groups = new Map<string, DiscordChannel[]>();
  for (const channel of channels) {
    const category = channel.category || d.channels;
    if (!(category + ' ' + channel.name).toLowerCase().includes(query.trim().toLowerCase())) continue;
    const status = !mappings.has(channel.id) ? 'unassigned' : needsReview.has(channel.id) ? 'review' : 'assigned';
    if (filter !== 'all' && filter !== status) continue;
    const key = channel.categoryId ?? category;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(channel);
  }
  return <div className="discord-directory">
    {!profiles.length && <div className="actions">
      <span className="muted small">{d.profilesEmpty}</span>
      {onOpenProfiles && <button type="button" className="button small" onClick={onOpenProfiles}>{d.addProfile}</button>}
    </div>}
    <div className="discord-search">
      <input type="search" aria-label={d.search} placeholder={d.search} value={query} disabled={busy} onChange={event => { search(event.target.value); setBatch(undefined); }} />
      <Select label={d.filter} value={filter} disabled={busy} onChange={value => { setFilter(value); setBatch(undefined); }}
        options={(['all', 'assigned', 'unassigned', 'review'] as const).map(value => ({ value, label: d[value] }))} />
      <span className="muted small" role="status">{d.mapped(channels.filter(item => mappings.has(item.id)).length, channels.length)}</span>
    </div>
    {!groups.size && <p className="muted small">{d.empty}</p>}
    {Array.from(groups, ([key, rows]) => {
      const available = rows.filter(channel => !mappings.has(channel.id));
      const showBatch = profiles.length > 0 && available.length > 1;
      return <section key={key}>
      <div className="gateway-subcard-head">
        <h3>{rows[0]?.category || d.channels}</h3>
        {onAssign && showBatch && <button type="button" className="button small" disabled={busy} aria-expanded={batch === key}
          onClick={() => { edit(undefined); setBatch(batch === key ? undefined : key); }}>{batch === key ? t.common.cancel : d.batch}</button>}
      </div>
      {onAssign && showBatch && batch === key && <DiscordBatch key={JSON.stringify(available.map(item => item.id))} t={t} guildId={guildId}
        channels={available} profiles={profiles} workspaces={workspaces} busy={busy}
        onAssign={async mappings => { const done = await onAssign(mappings); if (done) setBatch(undefined); return done; }} />}
      {rows.map(channel => {
        const saved = mappings.get(channel.id);
        const profile = profiles.find(item => item.id === saved?.operatingProfileId);
        const workspace = workspaces.find(item => item.id === saved?.workspaceId);
        const stale = needsReview.has(channel.id);
        const summary = !saved ? d.ask : stale ? d.missing : [profile?.name, workspace?.name ?? d.noProject, sessionBrowserProject(saved.projectLocation)?.name].filter(Boolean).join(' · ');
        const open = editing === channel.id;
        const action = open ? t.common.cancel : saved ? d.edit : d.map;
        return <div key={channel.id} className="discord-channel">
          <div className="discord-channel-row">
            <strong title={channel.id}><span aria-hidden="true"># </span>{channel.name}</strong>
            <span className={stale ? 'badge warn' : 'muted small'}>{summary}</span>
            <button type="button" className="button small" aria-expanded={open} disabled={busy || (!profiles.length && !saved)}
              aria-label={action + ' · #' + channel.name} onClick={() => { setBatch(undefined); edit(open ? undefined : channel.id); }}>{action}</button>
          </div>
          {open && <DiscordChannelEditor t={t} guildId={guildId} channel={channel} saved={saved} workspaces={workspaces} profiles={profiles} busy={busy}
            onApply={async mapping => { if (await onMap(mapping, channel.id)) edit(undefined); }} />}
        </div>;
      })}
    </section>;
    })}
  </div>;
}

export function DiscordChannelEditor({ t, channel, guildId, saved, profiles, workspaces, busy, onApply }:
  Pick<DirectoryProps, 't' | 'guildId' | 'profiles' | 'workspaces' | 'busy'> & {
    channel: DiscordChannel; saved?: DiscordMapping; onApply: (mapping?: DiscordMapping) => Promise<void>;
  }) {
  const d = t.gatewaySettings.discord;
  const [profileId, selectProfile] = useState(saved?.operatingProfileId ?? '');
  const [workspaceId, selectWorkspace] = useState(saved?.workspaceId ?? '');
  const [location, selectFolder] = useState(saved?.projectLocation ?? '');
  const workspace = workspaces.find(item => item.id === workspaceId);
  const folders = workspace ? registeredSessionFolders(workspace) : [];
  const suggestion = suggestDiscordProject(channel.name, workspaces);
  const suggestedWorkspace = workspaces.find(item => item.id === suggestion?.workspaceId);
  const valid = profiles.some(item => item.id === profileId) && (!workspaceId || workspace) && (!location || folders.includes(location));

  return <form className="gateway-form discord-editor" onSubmit={event => {
    event.preventDefault();
    if (valid && !busy) void onApply({ guildId, channelId: channel.id, operatingProfileId: profileId,
      ...(workspaceId ? { workspaceId } : {}), ...(location ? { projectLocation: location } : {}) });
  }}>
    {suggestion && suggestedWorkspace && suggestion.projectLocation !== location && <button type="button" disabled={busy} className="button small discord-suggestion"
      onClick={() => { selectWorkspace(suggestion.workspaceId); selectFolder(suggestion.projectLocation); }}>
      <Icon name="folder" />{d.suggestion(suggestedWorkspace.name, sessionBrowserProject(suggestion.projectLocation)?.name ?? suggestion.projectLocation)}
    </button>}
    <div className="gateway-form-grid">
      <Select label={d.profile} value={profileId} onChange={selectProfile} disabled={busy || !profiles.length} placeholder={d.choose}
        options={profiles.map(item => ({ value: item.id, label: item.name }))} />
      <Select label={d.workspace} value={workspaceId} onChange={value => { selectWorkspace(value); selectFolder(''); }} disabled={busy}
        placeholder={d.missing} options={[{ value: '', label: d.noProject }, ...workspaces.map(item => ({ value: item.id, label: item.name, description: item.projectLocation }))]} />
      <Select label={d.project} value={location} onChange={selectFolder} disabled={busy || !workspace}
        placeholder={d.missing} options={[{ value: '', label: workspace ? d.root : d.noProject }, ...folders.map(path => ({ value: path, label: sessionBrowserProject(path)?.name ?? path, description: path }))]} />
    </div>
    <div className="actions">
      <button className="button small primary" type="submit" disabled={busy || !valid}>{d.apply}</button>
      {saved && <button className="button small" type="button" disabled={busy} onClick={() => void onApply()}>{d.unmap}</button>}
    </div>
  </form>;
}

/** The preview is also the submitted list. Only unique registered folder matches are proposed. */
export function DiscordBatch({ t, guildId, channels, profiles, workspaces, busy, onAssign }:
  Pick<DirectoryProps, 't' | 'guildId' | 'channels' | 'profiles' | 'workspaces' | 'busy'> & Required<Pick<DirectoryProps, 'onAssign'>>) {
  const d = t.gatewaySettings.discord;
  const [profile, selectProfile] = useState('');
  const [workspaceId, selectWorkspace] = useState('');
  const [match, setMatch] = useState(false);
  const [excluded, exclude] = useState<string[]>([]);
  const workspace = workspaces.find(item => item.id === workspaceId);
  const preview = channels.map(channel => {
    const folder = workspace && match ? suggestDiscordProject(channel.name, [workspace])?.projectLocation : undefined;
    const mapping: DiscordMapping = {
      guildId, channelId: channel.id, operatingProfileId: profile,
      ...(workspace ? { workspaceId } : {}), ...(folder ? { projectLocation: folder } : {}),
    };
    return { channel, mapping };
  });
  const selected = preview.filter(row => !excluded.includes(row.channel.id)).map(row => row.mapping);
  const valid = selected.length > 0 && profiles.some(item => item.id === profile) && (!workspaceId || workspace);
  return <form className="gateway-form discord-editor" onSubmit={event => {
    event.preventDefault();
    if (valid && !busy) void onAssign(selected);
  }}>
    <p className="small muted">{d.batchHelp}</p>
    <div className="gateway-form-grid">
      <Select label={d.profile} value={profile} disabled={busy} onChange={selectProfile} placeholder={d.choose}
        options={profiles.map(item => ({ value: item.id, label: item.name }))} />
      <Select label={d.workspace} value={workspaceId} onChange={id => { selectWorkspace(id); setMatch(false); }} disabled={busy}
        options={[{ value: '', label: d.noProject }, ...workspaces.map(item => ({ value: item.id, label: item.name, description: item.projectLocation }))]} />
    </div>
    {workspace && <label className="check"><input type="checkbox" disabled={busy} checked={match}
      onChange={event => setMatch(event.target.checked)} />{d.match}</label>}
    <div className="discord-batch-preview">
      {preview.map(({ channel, mapping }) => <label key={channel.id} className="check">
        <input type="checkbox" disabled={busy} checked={!excluded.includes(channel.id)}
          onChange={event => exclude(event.target.checked ? excluded.filter(id => id !== channel.id) : [...excluded, channel.id])} />
        <span title={channel.id}>#{channel.name}</span>
        <span className="small muted" title={mapping.projectLocation}>{workspace
          ? workspace.name + ' · ' + (sessionBrowserProject(mapping.projectLocation)?.name ?? d.root)
          : d.noProject}</span>
      </label>)}
    </div>
    <div className="actions"><button type="submit" className="button primary small" disabled={!valid || busy}>{d.selected(selected.length)}</button></div>
  </form>;
}
