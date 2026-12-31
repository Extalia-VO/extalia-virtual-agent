import { expect, it } from 'vitest';
import { AGENT_HOST_METHODS, requiredBridgeScopeForMethod } from '../src/index.js';

it('keeps Telegram owner IDs, bot configuration and team assignments behind Bridge administration', () => {
  for (const name of ['telegramOverview', 'configureTelegram', 'mapTelegramChat', 'unmapTelegramChat'] as const) {
    expect(AGENT_HOST_METHODS).toContain(name);
    expect(requiredBridgeScopeForMethod(name)).toBe('admin');
  }
});
