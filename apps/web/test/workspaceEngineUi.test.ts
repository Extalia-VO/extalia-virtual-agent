import type * as React from 'react';
import {
  ENGINE_KINDS,
  type AgentHostApi,
  type WorkspaceEngineOverview,
  type WorkspaceEngineSwitchPreview,
  type WorkspaceEngineSwitchReceipt,
} from '@extalia/platform';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockPlatform } from '../src/host/mockHost';
import { MESSAGES } from '../src/i18n';
import { SettingsPage } from '../src/pages/SettingsPage';
import { WorkspaceEngineCard, WorkspaceEngineView } from '../src/pages/settings/WorkspaceEngineCard';
import { DEFAULT_PREFERENCES } from '../src/preferences';
import { MessagesContext } from '../src/ui/messages';

const hooks = vi.hoisted(() => ({
  enabled: false,
  index: 0,
  values: [] as unknown[],
  pending: [] as (() => void)[],
}));

vi.mock('react', async original => {
  const actual = await original<typeof React>();
  return {
    ...actual,
    useId: () => {
      if (!hooks.enabled) return actual.useId();
      hooks.index++;
      return 'workspace-engine-test';
    },
    useRef: (initial: unknown) => {
      if (!hooks.enabled) return actual.useRef(initial);
      const index = hooks.index++;
      return hooks.values[index] ??= { current: initial };
    },
    useState: (initial: unknown) => {
      if (!hooks.enabled) return actual.useState(initial);
      const index = hooks.index++;
      if (!(index in hooks.values)) {
        hooks.values[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      }
      return [
        hooks.values[index],
        (next: unknown) => {
          hooks.values[index] = typeof next === 'function'
            ? (next as (current: unknown) => unknown)(hooks.values[index])
            : next;
        },
      ];
    },
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      if (!hooks.enabled) return actual.useEffect(effect, deps);
      const index = hooks.index++;
      const slot = hooks.values[index] as { deps?: unknown[]; cleanup?: () => void } | undefined;
      const unchanged = slot?.deps && deps && slot.deps.length === deps.length
        && slot.deps.every((value, at) => Object.is(value, deps[at]));
      if (unchanged) return;
      hooks.pending.push(() => {
        slot?.cleanup?.();
        const cleanup = effect();
        hooks.values[index] = { deps, cleanup: cleanup || undefined };
      });
    },
  };
});

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textContent(node.props.children);
  return '';
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function decodeHtml(html: string): string {
  return html.replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"');
}

beforeEach(() => {
  hooks.enabled = false;
  hooks.index = 0;
  hooks.values = [];
  hooks.pending = [];
});

afterEach(() => {
  hooks.enabled = false;
});

describe('V2-07 Workspace Engine Identity & Safe Switch UI', () => {
  it('renders overview with profileId, engine availability badges, workspace identities, and gen #1 in EN and ID', () => {
    const sampleOverview: WorkspaceEngineOverview = {
      profileId: 'profile-default',
      availableEngines: [
        { engineId: 'extalia-native', available: true, certified: true },
        { engineId: 'hermes', available: true, certified: true },
        { engineId: 'observe-only', available: true, certified: true },
        { engineId: 'opencode', available: false, certified: false, reason: 'OpenCode adapter is uncertified.' },
        { engineId: 'openclaw', available: false, certified: false, reason: 'OpenClaw adapter is uncertified.' },
      ],
      identities: [
        {
          workspaceId: 'ws-alpha',
          workspaceName: 'alpha-app',
          profileId: 'profile-default',
          currentGeneration: 1,
          engineId: 'extalia-native',
          engineInstanceId: 'eng_extalia-native_g1_0123456789ab',
          status: 'active',
          stateDigest: 'a'.repeat(64),
          updatedAt: '2026-11-29T10:00:00.000Z',
          history: [
            {
              generation: 1,
              engineId: 'extalia-native',
              profileId: 'profile-default',
              engineInstanceId: 'eng_extalia-native_g1_0123456789ab',
              startedAt: '2026-11-29T10:00:00.000Z',
              preservedSourceRefs: true,
            },
          ],
        },
      ],
      recentReceipts: [],
    };

    const sampleBlockedPreview: WorkspaceEngineSwitchPreview = {
      workspaceId: 'ws-alpha',
      profileId: 'profile-default',
      currentEngineId: 'extalia-native',
      currentGeneration: 1,
      targetEngineId: 'opencode',
      nextGeneration: 2,
      expectedStateDigest: 'b'.repeat(64),
      canSwitch: false,
      blockers: [
        { kind: 'engine-unavailable', id: 'opencode', message: 'OpenCode adapter is uncertified.' },
        { kind: 'active-worker-lease', id: 'wl-1', message: 'Worker lease wl-1 is active.' },
      ],
      warnings: [],
      preservedSessionCount: 2,
      preservedSourceRefCount: 1,
    };

    const sampleReceipt: WorkspaceEngineSwitchReceipt = {
      receiptId: 'rcpt-eng-0123456789ab',
      switchKey: 'sw-0123456789ab',
      workspaceId: 'ws-alpha',
      profileId: 'profile-default',
      fromEngineId: 'extalia-native',
      toEngineId: 'hermes',
      previousGeneration: 1,
      newGeneration: 2,
      newEngineInstanceId: 'eng_hermes_g2_fedcba987654',
      actor: 'operator',
      reason: 'Switch to Hermes for runtime workflow',
      committedAt: '2026-11-29T10:05:00.000Z',
      preservedSourceRefs: true,
      oldGenerationFenced: true,
    };

    for (const language of ['en', 'id'] as const) {
      const t = MESSAGES[language];
      const m = t.workspaceEngine;
      const html = decodeHtml(
        renderToStaticMarkup(
          createElement(
            MessagesContext.Provider,
            { value: t },
            createElement(WorkspaceEngineView, {
              t,
              overview: sampleOverview,
              selectedWorkspaceId: 'ws-alpha',
              targetEngineId: 'opencode',
              preview: sampleBlockedPreview,
              receipt: sampleReceipt,
              actor: 'operator',
              reason: 'Switch test',
            }),
          ),
        ),
      );

      expect(html).toContain(m.title);
      expect(html).toContain(m.lead);
      expect(html).toContain(m.profileBadge('profile-default'));
      for (const engineId of ENGINE_KINDS) {
        expect(html).toContain(m.engines[engineId]);
        expect(html).toContain(engineId);
      }
      expect(html).toContain(m.availableBadge);
      expect(html).toContain(m.unavailableBadge);
      expect(html).toContain(m.certifiedBadge);
      expect(html).toContain(m.uncertifiedBadge);
      expect(html).toContain('alpha-app');
      expect(html).toContain('eng_extalia-native_g1_0123456789ab');
      expect(html).toContain(m.identities.generationBadge(1));
      expect(html).toContain(m.statuses.active);
      expect(html).toContain(m.switchFlow.blockedBadge);
      expect(html).toContain(m.switchFlow.blockerKinds['engine-unavailable']);
      expect(html).toContain(m.switchFlow.blockerKinds['active-worker-lease']);
      expect(html).toContain('OpenCode adapter is uncertified.');
      expect(html).toContain(m.switchFlow.receiptHeading);
      expect(html).toContain('rcpt-eng-0123456789ab');
      expect(html).toContain('eng_hermes_g2_fedcba987654');
      expect(html).toContain(m.switchFlow.fencedBadge);
    }
  });

  it('enforces mockHost preview blockers, digest/generation/same-engine checks, and generation fencing', async () => {
    const platform = createMockPlatform({ seed: 'ready', host: 'desktop' });
    const agents = platform.capabilities.agents!;

    const overview = await agents.listWorkspaceEngines!();
    expect(overview.profileId).toBe('profile-default');
    expect(overview.availableEngines.map(item => item.engineId)).toEqual([...ENGINE_KINDS]);
    const opencodeAvail = overview.availableEngines.find(item => item.engineId === 'opencode');
    const openclawAvail = overview.availableEngines.find(item => item.engineId === 'openclaw');
    expect(opencodeAvail?.available).toBe(false);
    expect(opencodeAvail?.certified).toBe(false);
    expect(opencodeAvail?.reason).toBeTruthy();
    expect(openclawAvail?.available).toBe(false);
    expect(openclawAvail?.certified).toBe(false);
    expect(openclawAvail?.reason).toBeTruthy();

    expect(overview.identities.length).toBeGreaterThanOrEqual(2);
    const demoIdentity = overview.identities.find(item => item.workspaceName === 'demo-app')!;
    const docsIdentity = overview.identities.find(item => item.workspaceName === 'docs-site')!;
    expect(demoIdentity.currentGeneration).toBe(1);
    expect(docsIdentity.currentGeneration).toBe(1);

    // demo-app has a quarantined worker lease -> blocked
    const blockedByLease = await agents.previewWorkspaceEngineSwitch!(demoIdentity.workspaceId, 'hermes');
    expect(blockedByLease.canSwitch).toBe(false);
    expect(blockedByLease.blockers.some(b => b.kind === 'quarantined-worker-lease')).toBe(true);

    // docs-site -> opencode -> blocked by engine-unavailable
    const blockedByEngine = await agents.previewWorkspaceEngineSwitch!(docsIdentity.workspaceId, 'opencode');
    expect(blockedByEngine.canSwitch).toBe(false);
    expect(blockedByEngine.blockers.some(b => b.kind === 'engine-unavailable')).toBe(true);

    // docs-site -> extalia-native -> blocked by same-engine
    const blockedBySame = await agents.previewWorkspaceEngineSwitch!(docsIdentity.workspaceId, 'extalia-native');
    expect(blockedBySame.canSwitch).toBe(false);
    expect(blockedBySame.blockers.some(b => b.kind === 'same-engine')).toBe(true);

    // docs-site -> hermes -> allowed
    const allowedPreview = await agents.previewWorkspaceEngineSwitch!(docsIdentity.workspaceId, 'hermes');
    expect(allowedPreview.canSwitch).toBe(true);
    expect(allowedPreview.currentGeneration).toBe(1);
    expect(allowedPreview.nextGeneration).toBe(2);

    // Rejects stale digest & wrong generation
    await expect(
      agents.commitWorkspaceEngineSwitch!({
        workspaceId: docsIdentity.workspaceId,
        targetEngineId: 'hermes',
        expectedGeneration: 1,
        expectedStateDigest: '0'.repeat(64),
        actor: 'operator',
        reason: 'Wrong digest',
      }),
    ).rejects.toThrow(/digest/i);

    await expect(
      agents.commitWorkspaceEngineSwitch!({
        workspaceId: docsIdentity.workspaceId,
        targetEngineId: 'hermes',
        expectedGeneration: 99,
        expectedStateDigest: allowedPreview.expectedStateDigest,
        actor: 'operator',
        reason: 'Wrong generation',
      }),
    ).rejects.toThrow(/generation/i);

    // Valid commit advances gen #1 -> gen #2 and fences gen #1
    const receipt = await agents.commitWorkspaceEngineSwitch!({
      workspaceId: docsIdentity.workspaceId,
      targetEngineId: 'hermes',
      expectedGeneration: allowedPreview.currentGeneration,
      expectedStateDigest: allowedPreview.expectedStateDigest,
      actor: 'operator',
      reason: 'Enable Hermes runtime for docs-site',
      switchKey: 'sw-test-1',
    });
    expect(receipt.previousGeneration).toBe(1);
    expect(receipt.newGeneration).toBe(2);
    expect(receipt.oldGenerationFenced).toBe(true);
    expect(receipt.preservedSourceRefs).toBe(true);

    // Idempotent replay with same switchKey
    const replayed = await agents.commitWorkspaceEngineSwitch!({
      workspaceId: docsIdentity.workspaceId,
      targetEngineId: 'hermes',
      expectedGeneration: 1,
      expectedStateDigest: allowedPreview.expectedStateDigest,
      actor: 'operator',
      reason: 'Enable Hermes runtime for docs-site',
      switchKey: 'sw-test-1',
    });
    expect(replayed.receiptId).toBe(receipt.receiptId);

    const gen1Check = await agents.verifyWorkspaceEngineGeneration!(docsIdentity.workspaceId, 1);
    expect(gen1Check.valid).toBe(false);
    expect(gen1Check.reason).toBe('old_generation_fenced');

    const gen2Check = await agents.verifyWorkspaceEngineGeneration!(docsIdentity.workspaceId, 2);
    expect(gen2Check.valid).toBe(true);
    expect(gen2Check.currentEngineId).toBe('hermes');
  });

  it('drives blocked preview, disabled confirm gating, and allowed switch commit to gen #2 with retired gen #1 history', async () => {
    hooks.enabled = true;
    const platform = createMockPlatform({ seed: 'ready', host: 'desktop' });
    const agents = platform.capabilities.agents!;
    let pendingOp: Promise<unknown> = Promise.resolve();
    const track = <Args extends unknown[], R>(fn: (...args: Args) => Promise<R>) =>
      vi.fn((...args: Args) => {
        const promise = fn(...args);
        pendingOp = promise;
        return promise;
      });
    const listSpy = track(agents.listWorkspaceEngines!.bind(agents));
    const previewSpy = track(agents.previewWorkspaceEngineSwitch!.bind(agents));
    const commitSpy = track(agents.commitWorkspaceEngineSwitch!.bind(agents));
    agents.listWorkspaceEngines = listSpy;
    agents.previewWorkspaceEngineSwitch = previewSpy;
    agents.commitWorkspaceEngineSwitch = commitSpy;

    const t = MESSAGES.en;
    const draw = () => {
      hooks.index = 0;
      const viewEl = WorkspaceEngineCard({ t, agents }) as ReactElement<Parameters<typeof WorkspaceEngineView>[0]>;
      const rendered = WorkspaceEngineView(viewEl.props);
      for (const effect of hooks.pending.splice(0)) effect();
      return rendered;
    };

    const waitOp = async () => {
      await flushMicrotasks();
      await pendingOp;
      await flushMicrotasks();
    };

    draw();
    await waitOp();
    let tree = draw();

    expect(listSpy).toHaveBeenCalledOnce();
    const initialText = textContent(tree);
    expect(initialText).toContain('Profile: profile-default');
    expect(initialText).toContain('demo-app');
    expect(initialText).toContain('docs-site');
    expect(initialText).toContain('gen #1');

    // Find docs-site workspace ID from initial overview
    const selects = elements(tree).filter(el => el.type === 'select');
    expect(selects).toHaveLength(2);
    const [workspaceSelect, targetEngineSelect] = selects;
    const docsOption = elements(workspaceSelect!).find(el => el.type === 'option' && textContent(el).includes('docs-site'))!;
    const docsWorkspaceId = String(docsOption.props.value);

    // 1. Select docs-site + opencode -> Preview switch -> blocked, confirm button disabled
    (workspaceSelect!.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: docsWorkspaceId },
    });
    (targetEngineSelect!.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'opencode' },
    });
    tree = draw();

    const previewBtn1 = elements(tree).find(el => el.type === 'button' && textContent(el).includes(t.workspaceEngine.switchFlow.previewButton))!;
    (previewBtn1.props.onClick as () => void)();
    await waitOp();
    tree = draw();

    expect(previewSpy).toHaveBeenLastCalledWith(docsWorkspaceId, 'opencode');
    const blockedText = textContent(tree);
    expect(blockedText).toContain(t.workspaceEngine.switchFlow.blockedBadge);
    expect(blockedText).toContain('OpenCode adapter is uncertified');
    const blockedConfirmBtn = elements(tree).find(
      el => el.type === 'button' && textContent(el).includes(t.workspaceEngine.switchFlow.confirmButton),
    )!;
    expect(blockedConfirmBtn.props.disabled).toBe(true);

    // 2. Switch target engine to 'hermes' -> Preview switch -> eligible, confirm disabled until reason is entered
    const targetEngineSelect2 = elements(tree).filter(el => el.type === 'select')[1]!;
    (targetEngineSelect2.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'hermes' },
    });
    tree = draw();

    const previewBtn2 = elements(tree).find(el => el.type === 'button' && textContent(el).includes(t.workspaceEngine.switchFlow.previewButton))!;
    (previewBtn2.props.onClick as () => void)();
    await waitOp();
    tree = draw();

    const eligibleText = textContent(tree);
    expect(eligibleText).toContain(t.workspaceEngine.switchFlow.eligibleBadge);
    expect(eligibleText).toContain('gen #1 → gen #2');

    // Confirm button still disabled when reason is empty
    const confirmBeforeReason = elements(tree).find(
      el => el.type === 'button' && textContent(el).includes(t.workspaceEngine.switchFlow.confirmButton),
    )!;
    expect(confirmBeforeReason.props.disabled).toBe(true);

    // Enter reason -> Confirm button becomes enabled
    const inputs = elements(tree).filter(el => el.type === 'input' && el.props.type === 'text');
    const reasonInput = inputs[1]!;
    (reasonInput.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'Migrate docs-site to Hermes runtime' },
    });
    tree = draw();

    const confirmReady = elements(tree).find(
      el => el.type === 'button' && textContent(el).includes(t.workspaceEngine.switchFlow.confirmButton),
    )!;
    expect(confirmReady.props.disabled).toBe(false);

    // Click Confirm -> commits switch, refreshes overview, shows gen #2, retired gen #1 history, and switch receipt
    (confirmReady.props.onClick as () => void)();
    await waitOp();
    await waitOp();
    tree = draw();

    expect(commitSpy).toHaveBeenCalledOnce();
    const afterCommitText = textContent(tree);
    expect(afterCommitText).toContain(t.workspaceEngine.switchFlow.receiptHeading);
    expect(afterCommitText).toContain(t.workspaceEngine.switchFlow.fencedBadge);
    expect(afterCommitText).toContain('gen #2');
    expect(afterCommitText).toContain('rcpt-eng-');
    expect(afterCommitText).toContain('eng_hermes_g2_');
    expect(afterCommitText).toContain('Migrate docs-site to Hermes runtime');
    expect(afterCommitText).toContain(t.workspaceEngine.identities.retiredAtLabel);
  });

  it('mounts inside SettingsPage workspaces section only when workspace engine capabilities exist', async () => {
    const platform = createMockPlatform({ seed: 'ready', host: 'desktop' });
    const hostState = await platform.capabilities.agents!.getState();
    const legacyAgents: AgentHostApi = { ...platform.capabilities.agents! };
    delete legacyAgents.listWorkspaceEngines;
    delete legacyAgents.previewWorkspaceEngineSwitch;
    delete legacyAgents.commitWorkspaceEngineSwitch;

    hooks.enabled = true;
    hooks.index = 0;
    expect(WorkspaceEngineCard({ t: MESSAGES.en, agents: legacyAgents })).toBeNull();

    hooks.enabled = false;
    const legacyHtml = renderToStaticMarkup(
      createElement(
        MessagesContext.Provider,
        { value: MESSAGES.en },
        createElement(SettingsPage, {
          t: MESSAGES.en,
          platform: {
            ...platform,
            capabilities: { ...platform.capabilities, agents: legacyAgents },
          },
          preferences: DEFAULT_PREFERENCES,
          onChange: () => {},
          hostState,
          onHostState: () => {},
          updateStatus: null,
          section: 'workspaces',
        }),
      ),
    );
    expect(legacyHtml).not.toContain('settings-workspace-engines');

    const modernHtml = renderToStaticMarkup(
      createElement(
        MessagesContext.Provider,
        { value: MESSAGES.en },
        createElement(SettingsPage, {
          t: MESSAGES.en,
          platform,
          preferences: DEFAULT_PREFERENCES,
          onChange: () => {},
          hostState,
          onHostState: () => {},
          updateStatus: null,
          section: 'workspaces',
        }),
      ),
    );
    expect(modernHtml).toContain('settings-workspace-engines');
  });
});
