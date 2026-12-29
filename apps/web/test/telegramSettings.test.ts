import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { SessionList } from '../src/chat/SessionList';
import { createMockPlatform } from '../src/host/mockHost';
import { MESSAGES } from '../src/i18n';
import { filterTelegramChats, TelegramBotForm, TelegramChatRow } from '../src/pages/settings/TelegramSettings';

it('searches Telegram destinations and separates unavailable mappings from team-only chats', () => {
  const profiles = [{ id: 'team', name: 'Editorial' }];
  const active = {
    id: '-18', title: 'Weekly review', kind: 'forum' as const,
    mapping: { chatId: '-18', operatingProfileId: 'team' },
  };
  const missing = { ...active, id: '-19', mapping: { ...active.mapping, chatId: '-19', workspaceId: 'removed' } };
  const open = { id: '20', kind: 'private' as const, title: 'Sample' };
  const chats = [active, missing, open];
  expect(filterTelegramChats(chats, profiles, [], ' EDIT ', 'assigned')).toEqual([active]);
  expect(filterTelegramChats(chats, profiles, [], '-19', 'review')).toEqual([missing]);
  expect(filterTelegramChats(chats, profiles, [], 'sample', 'unassigned')).toEqual([open]);
  expect(filterTelegramChats(chats, profiles, [], 'none', 'all')).toEqual([]);
  expect(filterTelegramChats(chats, [], [], '', 'review')).toEqual([active, missing]);
  expect(filterTelegramChats([{ ...active, needsReview: true }], profiles, [], '', 'assigned')).toEqual([]);
  for (const t of [MESSAGES.en, MESSAGES.id]) {
    const html = renderToStaticMarkup(createElement(TelegramChatRow, {
      t, chat: missing, profiles, workspaces: [], busy: false, onMap: vi.fn(),
    }));
    expect(html).toContain(t.gatewaySettings.discord.missing);
    expect(html).not.toContain(t.gatewaySettings.discord.noProject);
  }
});

it('keeps credentials write-only and presents a profile per Telegram chat in both languages', async () => {
  const agents = createMockPlatform({ seed: 'ready', host: 'bridge' }).capabilities.agents!;
  const state = await agents.getState();
  const profile = await agents.saveOperatingProfile!({ name: 'Review team', defaults: {} });
  const botToken = 'discard-after-use';
  const overview = await agents.configureTelegram!({ enabled: true, botToken, allowedUserIds: ['123'] });
  expect(JSON.stringify(await agents.telegramOverview!())).not.toContain(botToken);
  const chat = overview.chats.find(c => c.kind === 'forum')!;
  const mapping = { chatId: chat.id, operatingProfileId: profile.id };
  await expect(agents.mapTelegramChat!({ ...mapping, chatId: 'unseen' })).rejects.toThrow();
  await expect(agents.mapTelegramChat!({ ...mapping, projectLocation: '/outside' })).rejects.toThrow();
  const updated = await agents.mapTelegramChat!(mapping);
  const assigned = updated.chats.find(c => c.id === chat.id)!;
  for (const t of [MESSAGES.en, MESSAGES.id]) {
    const form = renderToStaticMarkup(createElement(TelegramBotForm, { t, overview, onSave: vi.fn(), busy: false }));
    expect(form).toContain('type="password"');
    expect(form).toContain(t.gatewaySettings.telegram.owners);
    expect(form).not.toContain(botToken);
    const row = renderToStaticMarkup(createElement(TelegramChatRow, {
      t, chat: assigned, profiles: [profile], workspaces: state.workspaces, busy: false, onMap: vi.fn(),
    }));
    expect(row).toContain(t.gatewaySettings.telegram.kind.forum);
    expect(row).toContain(t.gatewaySettings.discord.noProject);
    expect(row).toContain(profile.name);
  }
  expect((await agents.unmapTelegramChat!(chat.id)).chats.some(c => c.mapping)).toBe(false);
  const session = state.sessions[0]!;
  const html = renderToStaticMarkup(createElement(SessionList, {
    t: MESSAGES.en, language: 'en', activeId: undefined, onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(),
    sessions: [{ ...session, title: 'Telegram' }, { ...session, id: 'remote', title: 'Renamed', telegramOrigin: true }],
  }));
  expect(html.match(/aria-label="Telegram session"/g)).toHaveLength(1);
  expect(html).toContain('</svg>Renamed');
});
