import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SessionList } from '../src/chat/SessionList';
import { createMockPlatform } from '../src/host/mockHost';
import { MESSAGES } from '../src/i18n';
import { DiscordBatch, DiscordBotForm, DiscordChannelEditor, DiscordDirectory, discordDirectoryRows } from '../src/pages/settings/DiscordSettings';

async function fixture() {
  const agents = createMockPlatform({ seed: 'ready', host: 'bridge' }).capabilities.agents!;
  const state = await agents.getState();
  const overview = await agents.discordOverview!();
  const guildId = overview.guilds[0]!.id;
  const channels = await agents.discordChannels!(guildId);
  const channel = channels.find(item => item.name === 'demo-app')!;
  const profile = await agents.saveOperatingProfile!({ name: 'Review team', defaults: {} });
  const workspace = state.workspaces.find(item => item.name === 'demo-app')!;
  const mapping = { guildId, channelId: channel.id, operatingProfileId: profile.id, workspaceId: workspace.id, projectLocation: workspace.projectLocation };
  return { agents, state, overview, guildId, channels, channel, profile, workspace, mapping };
}

describe('Discord settings', () => {
  it('sends a masked write-only token and keeps broader message access opt-in', async () => {
    const { agents, overview } = await fixture();
    const input = { enabled: true, botToken: 'discard-after-use', allowedUserIds: overview.allowedUserIds };
    const configured = await agents.configureDiscord!(input);
    expect(configured.readAllMessages).toBe(false);
    expect(JSON.stringify(await agents.discordOverview!())).not.toContain(input.botToken);
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const html = renderToStaticMarkup(createElement(DiscordBotForm, { t, overview: configured, busy: false, onConfigure: vi.fn() }));
      expect(html).toContain('type="password"');
      expect(html).toContain(t.gatewaySettings.discord.ownersHint);
      expect(html).toContain(t.gatewaySettings.discord.readAll);
      expect(html).not.toContain(input.botToken);
    }
    const disabled = await agents.configureDiscord!({ ...input, enabled: false, botToken: undefined });
    expect(disabled.configured).toBe(true);
    await expect(agents.discordChannels!(overview.guilds[0]!.id)).rejects.toThrow();
  });

  it('renders server categories and registered project suggestions in both languages', async () => {
    const { agents, channels, channel, guildId, state, profile, workspace, mapping } = await fixture();
    const overview = await agents.mapDiscordChannel!(mapping);
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const props = { t, guildId, channels, busy: false, workspaces: state.workspaces, profiles: [profile] };
      const html = renderToStaticMarkup(createElement(DiscordDirectory, { ...props, overview, onMap: vi.fn() }));
      expect(html).toContain(channel.category);
      expect(html).toContain(profile.name);
      expect(html).toContain(t.gatewaySettings.discord.mapped(1, channels.length));
      expect(html).toContain(t.gatewaySettings.discord.ask);
      const editor = renderToStaticMarkup(createElement(DiscordChannelEditor, { ...props, channel, onApply: vi.fn() }));
      expect(editor).toContain(t.gatewaySettings.discord.suggestion(workspace.name, channel.name));
      expect(editor).toContain(t.gatewaySettings.discord.noProject);
      expect(editor).not.toContain(t.gatewaySettings.discord.unmap);
      const stale = renderToStaticMarkup(createElement(DiscordDirectory, { ...props, overview, profiles: [], onMap: vi.fn() }));
      expect(stale).toContain(t.gatewaySettings.discord.missing);
    }
  });

  it('searches team names, channel IDs and folder paths without counting stale or hidden mappings as ready', async () => {
    const { agents, channels, channel, guildId, profile, workspace, mapping } = await fixture();
    const overview = await agents.mapDiscordChannel!(mapping);
    const props = { t: MESSAGES.id, channels, guildId, overview, profiles: [profile], workspaces: [workspace] };
    for (const query of ['TEAM review', '#' + channel.name, channel.id, mapping.projectLocation!]) {
      const { groups, counts } = discordDirectoryRows(props, query, 'assigned');
      expect([...groups.values()].flat().map(row => row.channel.id)).toEqual([channel.id]);
      expect(counts).toEqual({ all: channels.length, assigned: 1, review: 0, unassigned: channels.length - 1 });
    }
    const stale = discordDirectoryRows({ ...props, workspaces: [] }, '', 'review');
    expect(stale.counts.assigned).toBe(0);
    expect(stale.counts.review).toBe(1);
    expect([...stale.groups.values()].flat().map(row => row.channel.id)).toEqual([channel.id]);
    const other = discordDirectoryRows({ ...props, guildId: 'other' }, '', 'assigned');
    expect(other.groups.size).toBe(0);
    expect(other.counts.unassigned).toBe(channels.length);
    expect(discordDirectoryRows(props, 'nothing-found', 'all').groups.size).toBe(0);
  });

  it('replaces or removes only the selected channel assignment and rejects stale references', async () => {
    const { agents, mapping, overview } = await fixture();
    await agents.mapDiscordChannel!(mapping);
    const otherGuild = overview.guilds[1]!.id;
    const other = { guildId: otherGuild, channelId: (await agents.discordChannels!(otherGuild))[0]!.id, operatingProfileId: mapping.operatingProfileId };
    await agents.mapDiscordChannel!(other);
    await expect(agents.mapDiscordChannel!({ ...mapping, guildId: otherGuild })).rejects.toThrow();
    await expect(agents.mapDiscordChannel!({ ...mapping, projectLocation: '/outside' })).rejects.toThrow();
    await expect(agents.mapDiscordChannel!({ ...mapping, operatingProfileId: 'missing' })).rejects.toThrow();
    const unassigned = { guildId: mapping.guildId, channelId: mapping.channelId, operatingProfileId: mapping.operatingProfileId };
    expect((await agents.mapDiscordChannel!(unassigned)).mappings).toEqual([other, unassigned]);
    expect((await agents.unmapDiscordChannel!(mapping.guildId, mapping.channelId)).mappings).toEqual([other]);
  });

  it('previews unassigned channels together and preserves assignments if any selection conflicts', async () => {
    const { agents, channels, profile, guildId, state, mapping } = await fixture();
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const html = renderToStaticMarkup(createElement(DiscordBatch, {
        t, guildId, profiles: [profile], workspaces: state.workspaces, channels, busy: false, onAssign: vi.fn(),
      }));
      for (const item of channels) expect(html).toContain(item.name);
      expect(html).toContain(t.gatewaySettings.discord.batchHelp);
    }
    await agents.mapDiscordChannel!(mapping);
    const open = channels.filter(item => item.id !== mapping.channelId).map(item => ({ ...mapping, channelId: item.id }));
    await expect(agents.assignDiscordChannels!([...open, mapping])).rejects.toThrow();
    expect((await agents.discordOverview!()).mappings).toEqual([mapping]);
    expect((await agents.assignDiscordChannels!(open)).mappings).toEqual([mapping, ...open]);
  });

  it('shows the Discord mark only on host-identified sessions, even after a rename', async () => {
    const { state } = await fixture();
    const session = state.sessions[0]!;
    const html = renderToStaticMarkup(createElement(SessionList, {
      t: MESSAGES.en, language: 'en', activeId: undefined, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(),
      sessions: [{ ...session, title: 'Discord' }, { ...session, id: 'external', title: 'Renamed', discordOrigin: true }],
    }));
    expect(html.match(/aria-label="Discord session"/g)).toHaveLength(1);
    expect(html).toContain('</svg>Renamed');
  });
});
