import type { AgentHostApi, HostState } from '@extalia/platform';
import { useEffect, useId, useRef, useState } from 'react';
import type { Messages } from '../i18n';
import { useUnsavedDraft } from '../restart/unsavedDrafts';
import { Icon } from '../ui/Icon';
import { Select } from '../ui/Select';
import { revealSkillManagement } from './SkillManagementDisclosure';
import {
  buildLocalWorkLearningPrompt, hasLearningDraftLink, learningProfileForWorkspace, LEARNING_PROMPT_FIELDS, localSkillCandidates, MAX_LEARNING_FIELD_LENGTH,
  type LearningPromptDraft, type LocalSkillCandidate,
} from './localWorkLearningModel';
import { LocalExperiencePicker } from './LocalExperiencePicker';
import './skillLearning.css';

type Workspace = HostState['workspaces'][number];
type CandidateStatus = 'loading' | 'ready' | 'unavailable';
interface CandidateView { status: CandidateStatus; profile?: { id: string; name: string; root: string }; candidates: LocalSkillCandidate[] }

export function LocalWorkLearning({ t, agents, state, preferredWorkspaceId, refresh, canReview }: {
  t: Messages; agents: AgentHostApi; state: HostState; preferredWorkspaceId?: string | null; refresh: number; canReview: boolean;
}) {
  const text = t.skillsPage.localLearning;
  const authority = JSON.stringify([state.host.instanceId, state.profile.id, state.dataDirectory]);
  return <section className="card settings-section skill-local-learning" aria-labelledby="skills-local-learning-title">
    <div className="section-head"><h2 id="skills-local-learning-title"><Icon name="spark" />{text.title}</h2></div>
    {state.workspaces.length > 0 ? <LearningWorkspacePicker key={authority} t={t} agents={agents} workspaces={state.workspaces} sessions={state.sessions ?? []}
      preferred={preferredWorkspaceId} refresh={refresh} canReview={canReview} /> : <p className="muted small">{text.noWorkspace}</p>}
  </section>;
}

function LearningWorkspacePicker({ t, agents, workspaces, sessions, preferred, refresh, canReview }: {
  t: Messages; agents: AgentHostApi; workspaces: readonly Workspace[]; sessions: HostState['sessions']; preferred?: string | null; refresh: number; canReview: boolean;
}) {
  const text = t.skillsPage.localLearning;
  const [chosen, setChosen] = useState(() => workspaces.some(workspace => workspace.id === preferred) ? preferred! : workspaces.length === 1 ? workspaces[0]!.id : '');
  const [binding, setBinding] = useState(() => ({ agents, epoch: 0 }));
  if (binding.agents !== agents) setBinding({ agents, epoch: binding.epoch + 1 });
  const workspace = workspaces.find(item => item.id === chosen);
  const scope = workspace && JSON.stringify([binding.epoch, workspace.id, workspace.profileId,
    workspace.mode, workspace.runtimeId, workspace.projectLocation, workspace.additionalProjectLocations]);
  return <>
    <Select label={t.skillLibrary.workspace} value={workspace?.id ?? ''} options={[
      { value: '', label: text.selectWorkspace }, ...workspaces.map(item => ({ value: item.id, label: item.name })),
    ]} onChange={setChosen} />
    {workspace && <WorkspaceLearning key={scope} t={t} agents={agents} workspace={workspace} sessions={sessions} refresh={refresh} canReview={canReview} />}
  </>;
}

function WorkspaceLearning({ t, agents, workspace, sessions, refresh, canReview }: {
  t: Messages; agents: AgentHostApi; workspace: Workspace; sessions: HostState['sessions']; refresh: number; canReview: boolean;
}) {
  const text = t.skillsPage.localLearning;
  const workspaceId = workspace.id;
  const [result, setResult] = useState<CandidateView>();
  const [reloading, setReloading] = useState(0);
  const catalogAvailable = typeof agents.listVaultProfiles === 'function';
  const receiptsAvailable = typeof agents.learningSchedule === 'function';
  useEffect(() => {
    if (!agents.listVaultProfiles) return;
    let active = true, reading = false;
    const load = async () => {
      if (reading) return;
      reading = true;
      let profile: CandidateView['profile'];
      try {
        const catalog = await agents.listVaultProfiles!();
        if (!active) return;
        const bound = learningProfileForWorkspace(catalog, workspaceId);
        profile = bound && { id: bound.id, name: bound.name, root: bound.root };
        if (!profile || !agents.learningSchedule) { setResult({ status: 'unavailable', profile, candidates: [] }); return; }
        setResult(previous => previous?.profile?.id === profile?.id && previous?.profile?.root === profile?.root
          ? previous : { status: 'loading', profile, candidates: [] });
        const snapshot = await agents.learningSchedule();
        if (active) setResult({ status: 'ready', profile, candidates: localSkillCandidates(snapshot.jobs, workspaceId, profile.id) });
      } catch {
        if (active) setResult(previous => ({ status: 'unavailable', profile: profile ?? previous?.profile, candidates: [] }));
      } finally { reading = false; }
    };
    void load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 15_000);
    return () => { active = false; clearInterval(timer); };
  }, [agents, workspaceId, refresh, reloading]);
  const profile = result?.profile;
  return <>
    <div className="skill-local-recent">
      <div className="section-head">
        <div><h3>{text.recent}</h3>{profile && <p className="muted small">{text.profile(profile.name)}</p>}</div>
        {catalogAvailable && receiptsAvailable && result && <button type="button" className="button small"
          onClick={() => setReloading(value => value + 1)}>{text.refresh}</button>}
      </div>
      {!catalogAvailable || !receiptsAvailable || result?.status === 'unavailable' ? <p className="muted small" role="status">{text.unavailable}</p>
        : !result || result.status === 'loading' ? <p className="muted small" role="status">{text.loading}</p>
          : !result.candidates.length ? <p className="muted small">{text.empty}</p>
            : <>
              <ul className="skill-local-receipts">{result.candidates.map(candidate => <li key={JSON.stringify([candidate.packageId, candidate.revisionId])}>
                <div><strong>{candidate.label || candidate.packageId}</strong><time dateTime={candidate.createdAt}>{new Date(candidate.createdAt).toLocaleDateString()}</time></div>
                <div className="skill-local-badges"><span className="badge">{text.changes[candidate.change]}</span>{candidate.partial && <span className="badge warn">{text.partial}</span>}</div>
              </li>)}</ul>
              <p className="muted small">{text.reviewGuide}</p>
              {canReview && <a className="button small" href="#skill-management" onClick={() => revealSkillManagement('skill-management')}>{t.skillLibrary.manage}</a>}
            </>}
    </div>
    {workspace.mode !== 'observe' && !workspace.runtimeId && (!catalogAvailable || profile) &&
      <LearningPromptBuilder key={JSON.stringify([profile?.id, profile?.root])} t={t} workspace={workspace} agents={agents} sessions={sessions} />}
  </>;
}

function LearningPromptBuilder({ t, workspace, agents, sessions }: {
  t: Messages; workspace: Workspace; agents: AgentHostApi; sessions: HostState['sessions'];
}) {
  const text = t.skillsPage.localLearning, id = useId();
  const [draft, setDraft] = useState<LearningPromptDraft>({ when: '', steps: '', pitfalls: '', verification: '' });
  const [copyState, setCopyState] = useState<'copied' | 'manual'>();
  const preview = useRef<HTMLTextAreaElement>(null);
  const prompt = buildLocalWorkLearningPrompt(draft, text);
  useUnsavedDraft(id, LEARNING_PROMPT_FIELDS.some(field => !!draft[field].trim()));

  async function copy() {
    if (!prompt) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(prompt);
      setCopyState('copied');
    } catch {
      preview.current?.focus(); preview.current?.select(); setCopyState('manual');
    }
  }
  return <details className="skill-local-builder">
    <summary>{text.builder}</summary>
    <p className="muted small">{text.builderGuide(workspace.name)}</p>
    <LocalExperiencePicker agents={agents} sessions={sessions} workspaceId={workspace.id} text={text.experience}
      draft={draft} onApply={next => { setDraft(next); setCopyState(undefined); }} />
    <div className="skill-local-fields">
      {LEARNING_PROMPT_FIELDS.map(field => <label className="field" key={field}><span>{text.fields[field].label}</span>
        <textarea rows={field === 'steps' && draft.steps.includes('\n') ? 5 : 2} required={field === 'when' || field === 'steps'} placeholder={text.fields[field].placeholder}
          maxLength={MAX_LEARNING_FIELD_LENGTH} value={draft[field]} onChange={event => {
            const value = event.target.value;
            setDraft(current => ({ ...current, [field]: value })); setCopyState(undefined);
          }} />
      </label>)}
    </div>
    {prompt && <label className="field skill-local-preview"><span>{text.preview}</span><textarea rows={5} value={prompt} readOnly ref={preview} /></label>}
    <button type="button" className="button small" disabled={!prompt} onClick={() => void copy()}><Icon name="copy" />{text.copy}</button>
    <p className="muted small" role="status">{copyState === 'copied' ? text.copied : copyState === 'manual' ? text.copyManually
      : hasLearningDraftLink(draft) ? text.removeLinks : !prompt ? text.required : ''}</p>
  </details>;
}
