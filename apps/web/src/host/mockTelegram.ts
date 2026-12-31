import type { AgentHostApi, HostState, OperatingProfile, TelegramOverview } from '@extalia/platform';

/** Synthetic Telegram chats for browser previews. Never persist a credential. */
export function createMockTelegram(state: HostState, listProfiles: () => Promise<OperatingProfile[]>, ready: boolean):
  Pick<Required<AgentHostApi>, 'telegramOverview' | 'configureTelegram' | 'mapTelegramChat' | 'unmapTelegramChat'> {
  let overview: TelegramOverview = {
    configured: ready, enabled: ready, status: ready ? 'connected' : 'disabled',
    allowedUserIds: ready ? ['123'] : [], botName: ready ? 'ExampleBot' : undefined,
    chats: ready ? [{ id: '123', kind: 'private', title: 'Demo' }, { id: '-456', kind: 'forum', title: 'Studio' }] : [],
  };
  return {
    async telegramOverview() { return structuredClone(overview); },
    async configureTelegram(input) {
      const configured = overview.configured || !!input.botToken?.trim();
      if (input.enabled && (!configured || !input.allowedUserIds.length)) throw new Error('Check Telegram settings.');
      overview = { ...overview, configured, enabled: input.enabled, allowedUserIds: [...input.allowedUserIds],
        status: input.enabled ? 'connected' : 'disabled', botName: configured ? 'ExampleBot' : undefined };
      return structuredClone(overview);
    },
    async mapTelegramChat(input) {
      const chat = overview.chats.find(c => c.id === input.chatId);
      const profile = (await listProfiles()).some(p => p.id === input.operatingProfileId);
      const workspace = state.workspaces.find(w => w.id === input.workspaceId && w.mode !== 'observe' && w.runtimeId !== 'hermes');
      if (!chat || !overview.enabled || !profile || (input.workspaceId && !workspace)
        || (input.projectLocation && ![workspace?.projectLocation, ...workspace?.additionalProjectLocations ?? []].includes(input.projectLocation))) {
        throw new Error('Invalid Telegram mapping.');
      }
      chat.mapping = structuredClone(input);
      return structuredClone(overview);
    },
    async unmapTelegramChat(chatId) {
      const chat = overview.chats.find(c => c.id === chatId);
      if (chat) delete chat.mapping;
      return structuredClone(overview);
    },
  };
}
