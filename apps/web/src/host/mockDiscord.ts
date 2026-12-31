import type { AgentHostApi, DiscordChannel, DiscordMapping, DiscordOverview, HostState, OperatingProfile } from '@extalia/platform';

type DiscordApi = Pick<Required<AgentHostApi>, 'discordOverview' | 'configureDiscord' | 'discordChannels' | 'assignDiscordChannels' | 'mapDiscordChannel' | 'unmapDiscordChannel'>;

/** Synthetic directory only. Do not persist input, especially the test credential. */
export function createMockDiscord(state: HostState, listProfiles: () => Promise<OperatingProfile[]>, ready: boolean): DiscordApi {
  const guilds = [{ id: '100000000000000001', name: 'Studio' }, { id: '100000000000000002', name: 'Sandbox' }];
  const channels: DiscordChannel[] = [
    { id: '200000000000000001', name: 'general' },
    { id: '200000000000000002', name: 'demo-app', category: 'Engineering' },
    { id: '200000000000000003', name: 'docs-site', category: 'Publishing' },
  ];
  let current: DiscordOverview = {
    enabled: ready, configured: ready, status: ready ? 'connected' : 'disabled', mappings: [],
    allowedUserIds: ready ? ['300000000000000001'] : [], guilds: ready ? guilds : [],
    ...(ready ? { botName: 'Demo bot' } : {}),
  };
  function directory(guildId: string) {
    if (!current.enabled || !current.guilds.some(guild => guild.id === guildId)) throw new Error('Server unavailable.');
    return guildId === guilds[0]!.id ? channels : [{ id: '200000000000000004', name: 'general' }];
  }
  function validate(input: DiscordMapping, profiles: OperatingProfile[]) {
    const workspace = state.workspaces.find(item => item.id === input.workspaceId && item.mode !== 'observe' && item.runtimeId !== 'hermes');
    if (!directory(input.guildId).some(row => row.id === input.channelId)
      || !profiles.some(profile => profile.id === input.operatingProfileId)
      || (input.workspaceId && !workspace)
      || (input.projectLocation && ![workspace?.projectLocation, ...(workspace?.additionalProjectLocations ?? [])].includes(input.projectLocation))) {
      throw new Error('Invalid channel mapping.');
    }
  }
  return {
    async assignDiscordChannels(inputs) {
      const profiles = await listProfiles();
      if (!inputs.length || inputs.length > 500 || new Set(inputs.map(row => row.channelId)).size !== inputs.length) throw new Error('Check selection.');
      for (const row of inputs) {
        validate(row, profiles);
        if (row.guildId !== inputs[0]?.guildId || current.mappings.some(item => item.channelId === row.channelId)) throw new Error('Refresh channels.');
      }
      current.mappings.push(...structuredClone(inputs));
      return structuredClone(current);
    },
    async discordOverview() { return structuredClone(current); },
    async configureDiscord(input) {
      const configured = current.configured || Boolean(input.botToken?.trim());
      if (input.enabled && (!configured || !input.allowedUserIds.length)) throw new Error('Check bot settings.');
      current = {
        configured, enabled: input.enabled, status: input.enabled ? 'connected' : 'disabled',
        readAllMessages: !!input.readAllMessages, allowedUserIds: [...input.allowedUserIds], mappings: current.mappings,
        guilds: input.enabled ? guilds : [], ...(configured ? { botName: 'Demo bot' } : {}),
      };
      return structuredClone(current);
    },
    async discordChannels(guildId) { return structuredClone(directory(guildId)); },
    async mapDiscordChannel(input) {
      validate(input, await listProfiles());
      current.mappings = current.mappings.filter(item => item.guildId !== input.guildId || item.channelId !== input.channelId);
      current.mappings.push(structuredClone(input));
      return structuredClone(current);
    },
    async unmapDiscordChannel(guildId, channelId) {
      current.mappings = current.mappings.filter(item => item.guildId !== guildId || item.channelId !== channelId);
      return structuredClone(current);
    },
  };
}
