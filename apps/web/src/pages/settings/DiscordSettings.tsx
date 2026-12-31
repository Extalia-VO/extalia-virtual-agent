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
import { GatewaySelect } from './GatewaySelect';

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
  return <section className="card settings-section gateway-provider discord-settings" aria-labelledby={heading} aria-busy={busy || loading}>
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
    {showForm && <p className="note small"><Icon name="shield" />{d.visibility}</p>}
    {showForm && <DiscordBotForm key={revision} t={t} overview={overview} busy={busy || loading}
      onConfigure={input => update(() => agents.configureDiscord!(input), 'retry')} />}
    {overview?.enabled && snapshot && !editing && overview.status === 'connected' && <>
      <details className="gateway-guide">
        <summary>{t.gatewaySettings.directory.guide}</summary>
        <p className="small">{d.commands}</p>
        <p className="small muted">{d.invite}</p>
        <p className="small muted">{d.visibility}</p>
      </details>
      {guildId ? <div className="discord-browser">
        <GatewaySelect t={t} label={d.guild} value={guildId} disabled={busy} onChange={select}
          options={overview.guilds.map(item => ({ value: item.id, label: item.name, icon: 'globe', description: item.id }))} />
        <ChannelLoader key={guildId} t={t} agents={agents} busy={busy} guildId={guildId} overview={overview}
          workspaces={workspaces.filter(item => item.mode !== 'observe' && item.runtimeId !== 'hermes')}
          profiles={snapshot.profiles} onOpenProfiles={onOpenProfiles}
          onAssign={agents.assignDiscordChannels ? rows => update(() => agents.assignDiscordChannels!(rows), 'mapError') : undefined}
          onMap={(mapping, channelId) => update(() => mapping ? agents.mapDiscordChannel!(mapping) : agents.unmapDiscordChannel!(guildId, channelId), 'mapError')} />
      </div> : <p className="muted small">{d.noGuild}</p>}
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

const statuses = ['all', 'assigned', 'unassigned', 'review'] as const;
type Status = typeof statuses[number];

/** Count only channels in the selected server, before applying search and status filters. */
export function discordDirectoryRows({ t, overview, channels, profiles, guildId, workspaces }:
  Pick<DirectoryProps, 't' | 'overview' | 'channels' | 'profiles' | 'guildId' | 'workspaces'>, query: string, filter: Status) {
  const mappings = new Map(overview.mappings.filter(row => row.guildId === guildId).map(row => [row.channelId, row]));
  const needsReview = new Set(overview.reviewChannelIds);
  const teams = new Map(profiles.map(item => [item.id, item]));
  const spaces = new Map(workspaces.map(item => [item.id, { item, folders: new Set(registeredSessionFolders(item)) }]));
  const counts = { all: channels.length, assigned: 0, unassigned: 0, review: 0 };
  const terms = query.normalize('NFC').toLowerCase().split(/\s+/u).filter(Boolean);
  const rows = channels.map(channel => {
    const saved = mappings.get(channel.id);
    const profile = saved && teams.get(saved.operatingProfileId);
    const space = saved?.workspaceId ? spaces.get(saved.workspaceId) : undefined;
    const workspace = space?.item;
    const category = channel.category || t.gatewaySettings.discord.channels;
    const status: Exclude<Status, 'all'> = !saved ? 'unassigned' : needsReview.has(channel.id) || !profile || (saved.workspaceId && !space)
      || (saved.projectLocation && !space?.folders.has(saved.projectLocation)) ? 'review' : 'assigned';
    counts[status]++;
    return { channel, category, saved, profile, workspace, status };
  });
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const { channel, category, profile, workspace, saved, status } = row;
    if (filter !== 'all' && status !== filter) continue;
    if (terms.length) {
      const text = [category, '#' + channel.name, channel.id, profile?.name, workspace?.name, saved?.projectLocation]
        .join(' ').normalize('NFC').toLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
    }
    const key = channel.categoryId ?? category;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  return { groups, counts };
}

export function DiscordDirectory(props: DirectoryProps) {
  const { t, channels, profiles, guildId, workspaces, onOpenProfiles, busy, onMap, onAssign } = props;
  const { discord: d, directory: copy, companions } = t.gatewaySettings;
  const [query, search] = useState('');
  const [editing, edit] = useState<string>();
  const [batch, setBatch] = useState<string>();
  const [filter, setFilter] = useState<Status>('all');
  const [collapsed, collapse] = useState<string[]>([]);
  const [notice, notify] = useState('');
  const { groups, counts } = discordDirectoryRows(props, query, filter);
  const mapped = d.mapped(counts.assigned, counts.all);
  function changeFilter(nextQuery: string, nextFilter: Status) {
    search(nextQuery);
    setFilter(nextFilter);
    setBatch(undefined);
    edit(undefined);
    collapse([]);
    notify('');
  }
  return <div className="discord-directory">
    {channels.length > 0 && (
      <div className="discord-progress">
        <span className="small" role="status">{mapped}</span>
        <progress aria-label={mapped} max={counts.all} value={counts.assigned} />
        {counts.review > 0 && <button type="button" className="button small" disabled={busy} onClick={() => changeFilter('', 'review')}>
          <Icon name="alert" />{d.review} ({counts.review})
        </button>}
      </div>
    )}
    {!profiles.length && <div className="actions">
      <span className="muted small">{d.profilesEmpty}</span>
      {onOpenProfiles && <button type="button" className="button small" onClick={onOpenProfiles}>{d.addProfile}</button>}
    </div>}
    {channels.length > 0 && (
      <div className="gateway-toolbar">
        <div className="gateway-search">
          <Icon name="search" />
          <input type="search" aria-label={d.search} placeholder={d.search} value={query} disabled={busy}
            onChange={event => changeFilter(event.target.value, filter)} />
        </div>
        <Select<Status> className="gateway-filter" label={d.filter} value={filter} disabled={busy}
          onChange={value => changeFilter(query, value)}
          options={statuses.map(value => ({ value, label: d[value] + ' (' + counts[value] + ')' }))} />
      </div>
    )}
    {notice && <p className="gateway-feedback small" role="status"><Icon name="check" />{notice}</p>}
    {!groups.size && <div className="discord-empty">
      <span className="muted small" role="status">{channels.length ? copy.noMatch : d.empty}</span>
      {!!channels.length && <button type="button" className="button small" onClick={() => changeFilter('', 'all')}>{companions.clear}</button>}
    </div>}
    {!!groups.size && <div className="discord-table">
      <div className="discord-columns small muted" aria-hidden="true">
        <span>{copy.channel}</span><span>{copy.team}</span><span>{copy.destination}</span>
      </div>
      {Array.from(groups, ([key, rows]) => {
        const available = rows.filter(row => !row.saved).map(row => row.channel);
        const showBatch = onAssign && profiles.length > 0 && available.length > 1;
        const folded = collapsed.includes(key);
        return <section key={key} className="discord-category">
          <div className="discord-category-head">
            <h3><button type="button" aria-expanded={!folded} onClick={() => collapse(folded ? collapsed.filter(id => id !== key) : [...collapsed, key])}>
              <Icon name="chevron" />{rows[0]!.category}<span>{rows.length}</span>
            </button></h3>
            {showBatch && !folded && <button type="button" className="button small" disabled={busy} aria-expanded={batch === key}
              onClick={() => { notify(''); edit(undefined); setBatch(batch === key ? undefined : key); }}>
              {batch === key ? t.common.cancel : d.batch + ' (' + available.length + ')'}
            </button>}
          </div>
          <div hidden={folded}>
            {onAssign && showBatch && batch === key && <DiscordBatch key={JSON.stringify(available.map(item => item.id))} t={t} guildId={guildId}
              channels={available} profiles={profiles} workspaces={workspaces} busy={busy}
              onAssign={async mappings => {
                const done = await onAssign(mappings);
                if (done) { setBatch(undefined); notify(copy.saved(mappings.length)); }
                return done;
              }} />}
            {rows.map(({ channel, saved, profile, workspace, status }) => {
              const open = editing === channel.id;
              const action = open ? t.common.cancel : saved ? d.edit : d.map;
              const folder = sessionBrowserProject(saved?.projectLocation)?.name;
              return <div key={channel.id} className="discord-channel" data-open={open || undefined}>
                <div className="discord-channel-row">
                  <strong title={channel.id}><span aria-hidden="true"># </span>{channel.name}</strong>
                  <span className="discord-team" data-status={status}>
                    {status === 'review' ? <><Icon name="alert" />{d.missing}</> : profile ? <><Icon name="users" />{profile.name}</> : d.ask}
                  </span>
                  <span className="discord-destination" title={saved?.projectLocation}>
                    {workspace ? <>{workspace.name}{folder !== workspace.name && <small>{folder ?? d.root}</small>}</> : !saved ? null : saved.workspaceId ? d.missing : d.noProject}
                  </span>
                  <button type="button" className="button small" aria-expanded={open} disabled={busy || (!profiles.length && !saved)}
                    aria-label={action + ' · #' + channel.name} onClick={() => { notify(''); setBatch(undefined); edit(open ? undefined : channel.id); }}>
                    {action}
                  </button>
                </div>
                {open && <DiscordChannelEditor t={t} guildId={guildId} channel={channel} saved={saved} workspaces={workspaces} profiles={profiles} busy={busy}
                  onApply={async mapping => {
                    if (await onMap(mapping, channel.id)) {
                      edit(undefined);
                      notify('#' + channel.name + ' · ' + (mapping ? companions.assigned : companions.removed));
                    }
                  }} />}
              </div>;
            })}
          </div>
        </section>;
      })}
    </div>}
  </div>;
}

export function DiscordChannelEditor({ t, channel, guildId, saved, profiles, workspaces, busy, onApply }:
  Pick<DirectoryProps, 't' | 'guildId' | 'profiles' | 'workspaces' | 'busy'> & {
    channel: DiscordChannel; saved?: DiscordMapping; onApply: (mapping?: DiscordMapping) => Promise<void>;
  }) {
  const d = t.gatewaySettings.discord;
  const [profileId, selectProfile] = useState(saved?.operatingProfileId ?? '');
  const [workspaceId, selectWorkspace] = useState(saved?.workspaceId ?? '');
  const [removing, confirmRemoval] = useState(false);
  const [location, selectFolder] = useState(saved?.projectLocation ?? '');
  const workspace = workspaces.find(item => item.id === workspaceId);
  const folders = workspace ? registeredSessionFolders(workspace) : [];
  const suggestion = suggestDiscordProject(channel.name, workspaces);
  const suggestedWorkspace = workspaces.find(item => item.id === suggestion?.workspaceId);
  const team = profiles.find(item => item.id === profileId);
  const valid = team && (!workspaceId || workspace) && (!location || folders.includes(location));

  return <form className="gateway-form discord-editor" onSubmit={event => {
    event.preventDefault();
    if (valid && !busy && !removing) void onApply({ guildId, channelId: channel.id, operatingProfileId: profileId,
      ...(workspaceId ? { workspaceId } : {}), ...(location ? { projectLocation: location } : {}) });
  }}>
    <p className="small muted"><Icon name="shield" /> {d.visibility}</p>
    {suggestion && suggestedWorkspace && suggestion.projectLocation !== location && <button type="button" disabled={busy} className="button small discord-suggestion"
      onClick={() => { selectWorkspace(suggestion.workspaceId); selectFolder(suggestion.projectLocation); }}>
      <Icon name="folder" />{d.suggestion(suggestedWorkspace.name, sessionBrowserProject(suggestion.projectLocation)?.name ?? suggestion.projectLocation)}
    </button>}
    <div className="gateway-form-grid">
      <GatewaySelect t={t} label={d.profile} value={profileId} onChange={selectProfile} disabled={busy || !profiles.length} placeholder={profileId ? d.missing : d.choose}
        options={profiles.map(item => ({ value: item.id, label: item.name, description: item.id, icon: 'users' as const }))} />
      <GatewaySelect t={t} label={d.workspace} value={workspaceId} onChange={value => { selectWorkspace(value); selectFolder(''); }} disabled={busy}
        placeholder={d.missing} options={[{ value: '', label: d.noProject }, ...workspaces.map(item => ({ value: item.id, label: item.name, description: item.projectLocation, icon: 'files' as const }))]} />
      <GatewaySelect t={t} label={d.project} value={location} onChange={selectFolder} disabled={busy || !workspace}
        placeholder={d.missing} options={[{ value: '', label: workspace ? d.root : d.noProject }, ...folders.map(path => ({ value: path, label: sessionBrowserProject(path)?.name ?? path, description: path, icon: 'files' as const }))]} />
    </div>
    {valid && <p className="discord-preview small" role="status">
      <strong>#{channel.name}</strong><Icon name="chevron" />{team.name}<Icon name="chevron" />
      {workspace ? workspace.name + ' / ' + (sessionBrowserProject(location)?.name ?? d.root) : d.noProject}
    </p>}
    {saved && removing ? <div className="actions">
      <span className="small" role="alert">{t.gatewaySettings.directory.remove(channel.name)}</span>
      <button className="button small" type="button" disabled={busy} onClick={() => confirmRemoval(false)}>{t.common.cancel}</button>
      <button className="button small danger" type="button" disabled={busy} onClick={() => void onApply()}>{d.unmap}</button>
    </div> : <div className="actions">
      <button className="button small primary" type="submit" disabled={busy || !valid}>{d.apply}</button>
      {saved && <button className="button small" type="button" disabled={busy} onClick={() => confirmRemoval(true)}>{d.unmap}</button>}
    </div>}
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
    <p className="small muted"><Icon name="shield" /> {d.visibility}</p>
    <div className="gateway-form-grid">
      <GatewaySelect t={t} label={d.profile} value={profile} disabled={busy} onChange={selectProfile} placeholder={d.choose}
        options={profiles.map(item => ({ value: item.id, label: item.name, description: item.id, icon: 'users' as const }))} />
      <GatewaySelect t={t} label={d.workspace} value={workspaceId} onChange={id => { selectWorkspace(id); setMatch(false); }} disabled={busy}
        options={[{ value: '', label: d.noProject }, ...workspaces.map(item => ({ value: item.id, label: item.name, description: item.projectLocation, icon: 'files' as const }))]} />
    </div>
    {workspace && <label className="check"><input type="checkbox" disabled={busy} checked={match}
      onChange={event => setMatch(event.target.checked)} />{d.match}</label>}
    <label className="check">
      <input type="checkbox" checked={selected.length === channels.length} disabled={busy}
        ref={input => { if (input) input.indeterminate = !!selected.length && selected.length < channels.length; }}
        onChange={event => exclude(event.target.checked ? [] : channels.map(item => item.id))} />
      {t.gatewaySettings.directory.selectAll} ({selected.length}/{channels.length})
    </label>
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
