import type * as React from 'react';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import type { AgentHostApi, HostState } from '@extalia/platform';
import { describe, expect, it, vi } from 'vitest';
import { ChatPage } from '../src/chat/ChatPage';
import { ConversationTabs } from '../src/chat/ChangedFilesView';
import { chatScheduleTarget } from '../src/chat/chatSchedule';
import { resolveChat, type ChatSelection } from '../src/chat/selection';
import { MESSAGES } from '../src/i18n';

vi.mock('react', async original => ({
  ...await original<typeof React>(),
  useState: (initial: unknown) => [typeof initial === 'function' ? initial() : initial, vi.fn()],
  useMemo: (compute: () => unknown) => compute(),
  useRef: (current: unknown) => ({ current }),
  useId: () => 'test-chat',
  useEffect: () => undefined,
  useLayoutEffect: () => undefined,
}));
vi.mock('../src/chat/useSessionEvents', () => ({ useSessionEvents: () => ({ events: [], loading: false, error: null }) }));
vi.mock('../src/chat/chatTeam', () => ({ useChatTeam: () => ({ supported: false, isUpdating: () => false }) }));

const date = '2026-01-01T00:00:00Z';
const state: HostState = {
  setupComplete: true, profile: { id: 'profile', name: 'Example' }, connections: [],
  workspaces: [
    { id: 'alpha', profileId: 'profile', name: 'Alpha', projectLocation: '/projects/alpha', createdAt: date, updatedAt: date },
    { id: 'beta', profileId: 'profile', name: 'Beta', projectLocation: '/projects/beta', createdAt: date, updatedAt: date },
  ],
  sessions: [
    { id: 'alpha-session', workspaceId: 'alpha', connectionId: 'connection', title: 'Alpha', control: 'managed', running: false, createdAt: date, lastActiveAt: date },
    { id: 'beta-session', workspaceId: 'beta', connectionId: 'connection', title: 'Beta', control: 'managed', running: true, createdAt: date, lastActiveAt: date },
  ],
  library: [], dataDirectory: '/example/data', storage: { dataDirectory: '/example/data', secretStore: 'memory' }, host: { kind: 'bridge', version: 'test' },
};
const beta = { workspaceId: 'beta', sessionId: 'beta-session' };
const nodes = (node: ReactNode): ReactElement<Record<string, unknown>>[] => Array.isArray(node) ? node.flatMap(nodes)
  : isValidElement<Record<string, unknown>>(node) ? [node, ...nodes(node.props.children as ReactNode)] : [];

function render(active: HostState, selection: ChatSelection = beta, supported = true) {
  const saveSchedule = vi.fn(), sendPrompt = vi.fn(), onOpenSchedule = vi.fn();
  const agents = (supported ? { saveSchedule, sendPrompt, listSchedules: vi.fn(), setScheduleEnabled: vi.fn(), runScheduleNow: vi.fn(), deleteSchedule: vi.fn() } : { sendPrompt }) as unknown as AgentHostApi;
  const tree = ChatPage({ t: MESSAGES.en, language: 'en', state: active, agents, selection, onOpenSchedule,
    onState: vi.fn(), onSelect: vi.fn(), onOpenSettings: vi.fn(), onReviewSkills: vi.fn() });
  const tabs = nodes(tree).find(node => node.type === ConversationTabs);
  const action = nodes(tabs?.props.header as ReactNode).find(node => node.type === 'button' && node.props['aria-label'] === MESSAGES.en.schedules.fromChat);
  return { action, onOpenSchedule, saveSchedule, sendPrompt };
}

describe('Native Chat schedule draft entry', () => {
  it('opens a blank draft for the selected retained session without saving or sending', () => {
    const { action, onOpenSchedule, saveSchedule, sendPrompt } = render(state);
    expect(action?.props.type).toBe('button');
    (action?.props.onClick as () => void)();
    expect(onOpenSchedule).toHaveBeenCalledExactlyOnceWith(beta);
    expect(saveSchedule).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it.each([
    { control: 'observed' as const },
    { runtime: { id: 'hermes' as const, profile: 'default' } },
    { transient: true },
    { workspaceReviewRequired: true },
    { workspaceId: null },
  ])('hides the action for an ineligible target (%j)', session => {
    const active = { ...state, sessions: [state.sessions[0]!, { ...state.sessions[1]!, ...session }] };
    expect(render(active).action).toBeUndefined();
  });

  it('refuses stale fallbacks, missing schedule support and unsaved new chat', () => {
    const staleWorkspace = { workspaceId: 'removed', sessionId: undefined };
    const staleSession = { workspaceId: 'beta', sessionId: 'alpha-session' };
    for (const selection of [staleWorkspace, staleSession]) {
      expect(resolveChat(state, selection).session).toBeDefined();
      expect(chatScheduleTarget(selection, resolveChat(state, selection))).toBeUndefined();
      expect(render(state, selection).action).toBeUndefined();
    }
    expect(render(state, { workspaceId: 'beta', sessionId: null }).action).toBeUndefined();
    expect(render(state, beta, false).action).toBeUndefined();
  });
});
