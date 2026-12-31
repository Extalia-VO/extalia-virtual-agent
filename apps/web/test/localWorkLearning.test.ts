import type { AgentHostApi, HostState, LearningScheduleJob, LearningSkillNotice, VaultProfilesCatalog } from '@extalia/platform';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { LocalWorkLearning } from '../src/skills/LocalWorkLearning';
import { buildLocalWorkLearningPrompt, eligibleLearningSessions, learningProfileForWorkspace, localSkillCandidates, patternDraft } from '../src/skills/localWorkLearningModel';

const createdAt = '2026-12-31T10:00:00Z';
const scope = { workspaceId: 'project-a', profileId: 'vault-a', sessionId: 'session-a' };
const candidate: LearningSkillNotice = {
  ...scope, id: 'receipt', runId: 'run-a', createdAt, kind: 'skill-candidate', packageId: 'procedure', revisionId: 'revision-a',
  change: 'saved', state: 'quarantined', activationPerformed: false,
};
const job: LearningScheduleJob = {
  ...scope, id: 'job-a', profileName: 'Learning A', state: 'completed', dueAt: createdAt, createdAt, result: { skill: candidate },
};
const draft = { when: 'Configuration changes', steps: '1. Inspect the current values.', pitfalls: 'Cached values can be stale.', verification: 'Check the resulting state.' };

it('verifies workspace and vault identity on both the job and the saved receipt', () => {
  const unrelated = [
    { ...job, workspaceId: 'project-b' },
    { ...job, profileId: 'vault-b' },
    { ...job, result: { skill: { ...candidate, workspaceId: 'project-b' } } },
    { ...job, result: { skill: { ...candidate, profileId: 'vault-b' } } },
    { ...job, result: { skill: { ...candidate, sessionId: 'foreign' } } },
    { ...job, result: { knowledge: { status: 'saved' as const, path: '/example/private-note' } } },
  ];
  expect(localSkillCandidates(unrelated, 'project-a', 'vault-a')).toEqual([]);
  expect(localSkillCandidates([job], 'project-a', '')).toEqual([]);
  expect(localSkillCandidates([job], 'project-a', 'vault-a')).toMatchObject([{ packageId: 'procedure', revisionId: 'revision-a' }]);
});

it('deduplicates confirmed revisions and retains partial provenance and only allowed display fields', () => {
  const duplicate: LearningScheduleJob = { ...job, id: 'retry', state: 'failed', result: {
    skill: { ...candidate, id: 'another-receipt', change: 'revised', label: 'Reset defaults' },
    knowledge: { status: 'saved', path: '/example/hidden-note' },
  } };
  const expanded = { ...duplicate, rawPrompt: 'private prompt' };
  const items = localSkillCandidates([expanded, job], 'project-a', 'vault-a');
  expect(items).toEqual([{ packageId: 'procedure', revisionId: 'revision-a', label: 'Reset defaults', createdAt, change: 'revised', partial: true }]);
  expect(JSON.stringify(items)).not.toMatch(/hidden-note|private prompt|session-a|run-a/);
});

it('reads the explicit vault binding without falling back to the profile of another workspace', () => {
  const vault = { id: 'vault-a', name: 'Learning A', root: '/example/vault' };
  const catalog = { defaultProfileId: vault.id, profiles: [vault], workspaces: [{ id: 'project-a', profileId: vault.id }] } as VaultProfilesCatalog;
  expect(learningProfileForWorkspace(catalog, 'project-a')).toBe(vault);
  expect(learningProfileForWorkspace(catalog, 'project-b')).toBeUndefined();
});

it.each(['en', 'id'] as const)('localizes a reviewable plain-text prompt with explicit source and activation boundaries (%s)', language => {
  const text = MESSAGES[language].skillsPage.localLearning;
  const prompt = buildLocalWorkLearningPrompt(draft, text);
  expect(prompt.startsWith(`/learn --draft-only ${text.request}`)).toBe(true);
  expect(prompt).toContain(`${text.fields.pitfalls.label}\n${draft.pitfalls}`);
  expect(prompt).toContain(`${text.fields.verification.label}\n${draft.verification}`);
  expect(prompt).toContain(text.requestBoundary);
  expect(buildLocalWorkLearningPrompt({ ...draft, when: '' }, text)).toBe('');
  expect(buildLocalWorkLearningPrompt({ ...draft, steps: 'x'.repeat(2001) }, text)).toBe('');
  expect(buildLocalWorkLearningPrompt({ ...draft, verification: 'Read HTTPS://example.com/evidence' }, text)).toBe('');
});

it('offers a copy-only draft for Native workspaces and withholds Native directions for external runtimes', () => {
  const t = MESSAGES.en;
  const workspace = { id: 'project-a', name: 'Example project', profileId: 'host-profile' };
  const agents = { sendPrompt: vi.fn() } as unknown as AgentHostApi;
  const html = (runtimeId?: 'hermes') => renderToStaticMarkup(createElement(LocalWorkLearning, {
    t, agents, state: { host: {}, profile: { id: 'host-profile' }, workspaces: [{ ...workspace, runtimeId }] } as unknown as HostState,
    refresh: 0, canReview: false,
  }));
  expect(html()).toContain(t.skillsPage.localLearning.copy);
  expect(html()).toContain(t.skillsPage.localLearning.builderGuide(workspace.name));
  expect(html('hermes')).not.toContain(t.skillsPage.localLearning.copy);
  expect(agents.sendPrompt).not.toHaveBeenCalled();
});

it('limits the picker to saved idle Native sessions with an unambiguous local workspace', () => {
  const base = { id: 'local', workspaceId: 'w', control: 'managed', running: false, lastActiveAt: createdAt };
  const excluded = [
    { workspaceId: 'other' }, { workspaceId: null }, { running: true }, { pendingApprovalId: 'a' }, { transient: true },
    { control: 'observed' }, { runtime: {} }, { observation: {} }, { continuedFrom: {} }, { workspaceFileScopes: [{}] },
    { workspaceReviewRequired: true }, { telegramOrigin: true }, { discordOrigin: true },
  ];
  const sessions = [base, ...excluded.map((fields, index) => ({ ...base, id: String(index), ...fields }))] as HostState['sessions'];
  expect(eligibleLearningSessions(sessions, 'w')).toEqual([base]);
  expect(eligibleLearningSessions(sessions, '')).toEqual([]);
});

it.each(['en', 'id'] as const)('uses editable actions without inventing a trigger, asserting success or replacing manual input (%s)', language => {
  const text = MESSAGES[language].skillsPage.localLearning;
  const pattern = { steps: ['inspect', 'change', 'command'] as ('inspect' | 'change' | 'command')[], turns: 3, sessions: 2, errorTurns: 1, commandAfterChangeTurns: 1 };
  const empty = { when: '', steps: '', pitfalls: '', verification: '' };
  const suggested = patternDraft(empty, pattern, text.experience);
  expect(suggested.steps.split('\n')).toEqual(pattern.steps.map((step, i) => `${i + 1}. ${text.experience.instructions[step]}`));
  expect(suggested.pitfalls).toBe(text.experience.caution);
  expect(suggested.verification).toBe(text.experience.verify);
  expect(buildLocalWorkLearningPrompt(suggested, text)).toBe('');
  expect(patternDraft(draft, pattern, text.experience)).toEqual(draft);
  expect(patternDraft({ ...draft, steps: '' }, pattern, text.experience)).toEqual({ ...draft, steps: suggested.steps });
  expect(patternDraft(empty, { ...pattern, errorTurns: 0 }, text.experience).pitfalls).toBe('');
});

it('does not read saved events or send a prompt when Skills opens', () => {
  const agents = { sessionEvents: vi.fn(), sendPrompt: vi.fn() };
  const state = { host: {}, profile: {}, workspaces: [{ id: 'w', name: 'Demo' }],
    sessions: [{ id: 's', title: 'Local work', workspaceId: 'w', control: 'managed', running: false, lastActiveAt: createdAt }] };
  const html = renderToStaticMarkup(createElement(LocalWorkLearning, {
    agents: agents as unknown as AgentHostApi, state: state as unknown as HostState, t: MESSAGES.en, refresh: 0, canReview: false,
  }));
  expect(html).toContain(MESSAGES.en.skillsPage.localLearning.experience.pick);
  expect(agents.sessionEvents).not.toHaveBeenCalled();
  expect(agents.sendPrompt).not.toHaveBeenCalled();
});
