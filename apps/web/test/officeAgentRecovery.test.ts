import type { AgentHostApi, HostState } from '@extalia/platform';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MESSAGES, type Language } from '../src/i18n';
import { OfficePage } from '../src/pages/OfficePage';

function board(language: Language, workflow: 'managed' | 'observe', empty = false) {
  const state = {
    workflow, profile: { id: 'test' }, connections: [], workspaces: [{ id: 'w', name: 'Demo', mode: workflow }],
    sessions: empty ? [] : [{ id: 's', workspaceId: 'w', title: 'Example', control: 'observed',
      createdAt: '2025-01-01T00:00:00Z', lastActiveAt: '2025-01-01T00:00:00Z', running: false }],
  } as unknown as HostState;
  const noop = () => undefined;
  const html = renderToStaticMarkup(createElement(OfficePage, {
    t: MESSAGES[language], language, agents: { planTeam: noop, saveSessionTeam: noop, saveWorkspaceTeam: noop } as unknown as AgentHostApi, state, onState: noop,
    onWorkspace: noop, onOpenSession: noop, onStartChat: noop, onOpenSettings: noop,
  }));
  return html.split('<aside class="office-panel')[1]?.split('</aside>')[0];
}

describe('Office agent recovery', () => {
  it.each(['en', 'id'] as const)('keeps offline controls and session guidance visible in %s', language => {
    const t = MESSAGES[language];
    const html = board(language, 'managed');
    expect(html).toContain(t.officeUx.composer.showOffline(1));
    expect(html).toContain(t.officeUx.composer.offlineFoldNote);
    expect(html).toContain(t.office.openChat);
    expect(html).toContain(t.officeUx.composer.teamGuide);
  });

  it('keeps recovery available without offering managed actions in Observe', () => {
    const html = board('en', 'observe');
    expect(html).toContain(MESSAGES.en.officeUx.composer.showOffline(1));
    expect(html).not.toContain(MESSAGES.en.officeUx.composer.teamGuide);
    expect(html).not.toContain(MESSAGES.en.office.openChat);
  });

  it('directs an empty Observe office to the external app workflow', () => {
    const html = board('id', 'observe', true);
    expect(html).toContain(MESSAGES.id.office.sourceFilter.observeEmpty);
    expect(html).not.toContain(MESSAGES.id.office.startSession);
  });

  it('does not imply that an empty office has hidden characters', () => {
    const html = board('id', 'managed', true);
    expect(html).not.toContain(MESSAGES.id.officeUx.composer.offlineFoldNote);
    expect(html).toContain(MESSAGES.id.office.startSession);
  });
});
