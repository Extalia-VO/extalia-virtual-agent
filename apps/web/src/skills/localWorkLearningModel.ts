import type { LocalSkillPattern } from '@extalia/core';
import type { LearningScheduleJob, LearningSkillNotice, SessionSummary, VaultProfilesCatalog } from '@extalia/platform';
import type { Messages } from '../i18n';

export const LEARNING_PROMPT_FIELDS = ['when', 'steps', 'pitfalls', 'verification'] as const;
export type LearningPromptDraft = Record<typeof LEARNING_PROMPT_FIELDS[number], string>;
export const MAX_LEARNING_FIELD_LENGTH = 2000;

/** Native learning can read public HTTP(S) sources named in its prompt. This draft is for local evidence. */
export function hasLearningDraftLink(draft: LearningPromptDraft): boolean {
  return LEARNING_PROMPT_FIELDS.some(field => /https?:\/\/[^\s<>"'`]+/iu.test(draft[field]));
}

export function buildLocalWorkLearningPrompt(draft: LearningPromptDraft, text: Messages['skillsPage']['localLearning']): string {
  if (!draft.when.trim() || !draft.steps.trim() || hasLearningDraftLink(draft)
    || LEARNING_PROMPT_FIELDS.some(field => draft[field].length > MAX_LEARNING_FIELD_LENGTH || draft[field].includes('\0'))) return '';
  const sections = LEARNING_PROMPT_FIELDS.flatMap(field => {
    const value = draft[field].trim();
    return value ? [`${text.fields[field].label}\n${value}`] : [];
  });
  return [`/learn --draft-only ${text.request}`, ...sections, text.requestBoundary].join('\n\n');
}

export function learningProfileForWorkspace(catalog: VaultProfilesCatalog, workspaceId: string) {
  const profileId = catalog.workspaces.find(workspace => workspace.id === workspaceId)?.profileId;
  return catalog.profiles.find(profile => profile.id === profileId);
}

export type LocalSkillCandidate = Pick<LearningSkillNotice, 'packageId' | 'revisionId' | 'label' | 'createdAt' | 'change'> & { partial: boolean };

/** Project durable scoped receipts only. Never retain jobs, source transcripts or note paths in the panel. */
export function localSkillCandidates(jobs: readonly LearningScheduleJob[], workspaceId: string, profileId: string): LocalSkillCandidate[] {
  if (!workspaceId || !profileId) return [];
  const receipts = new Map<string, LocalSkillCandidate>();
  for (const job of jobs) {
    if (job.workspaceId !== workspaceId || job.profileId !== profileId) continue;
    const skill = job.result?.skill;
    if (!skill || skill.workspaceId !== workspaceId || skill.profileId !== profileId || skill.sessionId !== job.sessionId
      || skill.kind !== 'skill-candidate' || skill.activationPerformed !== false || !skill.packageId || !skill.revisionId
      || !Number.isFinite(Date.parse(skill.createdAt)) || !['new', 'revised', 'saved'].includes(skill.change)) continue;
    const key = JSON.stringify([skill.packageId, skill.revisionId]);
    const previous = receipts.get(key);
    const partial = Boolean(previous?.partial || skill.partial || ['partial', 'failed', 'cancelled'].includes(job.state));
    const change = skill.change === 'saved' && previous ? previous.change : skill.change;
    const createdAt = previous && Date.parse(previous.createdAt) > Date.parse(skill.createdAt) ? previous.createdAt : skill.createdAt;
    receipts.set(key, { packageId: skill.packageId, revisionId: skill.revisionId, createdAt, change, partial,
      label: skill.label?.trim().slice(0, 160) || previous?.label });
  }
  return [...receipts.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.revisionId.localeCompare(b.revisionId)).slice(0, 6);
}

/** Do not combine a previous workspace, imported history or a gateway conversation with local work. */
export function eligibleLearningSessions(sessions: readonly SessionSummary[], workspaceId: string): SessionSummary[] {
  return sessions.filter(s => workspaceId && s.id && s.workspaceId === workspaceId && s.control === 'managed'
    && !s.runtime && !s.observation && !s.transient && !s.workspaceReviewRequired && !s.workspaceFileScopes?.length
    && !s.continuedFrom && !s.discordOrigin && !s.telegramOrigin && !s.running && !s.pendingApprovalId)
    .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
}

export function patternDraft(draft: LearningPromptDraft, pattern: LocalSkillPattern, text: Messages['skillsPage']['localLearning']['experience']): LearningPromptDraft {
  if (draft.steps.trim()) return draft;
  return {
    ...draft,
    steps: pattern.steps.map((action, index) => `${index + 1}. ${text.instructions[action]}`).join('\n'),
    pitfalls: !draft.pitfalls.trim() && pattern.errorTurns ? text.caution : draft.pitfalls,
    verification: draft.verification.trim() ? draft.verification : text.verify,
  };
}
