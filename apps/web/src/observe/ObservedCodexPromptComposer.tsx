import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { type Effort } from '@extalia/core';
import { isCredentialFileName, sanitizeAttachmentName, type AgentHostApi, type SessionSummary } from '@extalia/platform';
import { errorMessage } from '../host/remote';
import type { Messages } from '../i18n';
import { useUnsavedDraft } from '../restart/unsavedDrafts';
import { Icon } from '../ui/Icon';
import { Select } from '../ui/Select';
import { formatBytes, uploadAttachments, type AttachmentHostApi } from '../chat/attachments';
import { choiceFromValue, choiceValue, effortSelectOptions, modelSelectOptions } from '../chat/composerOptions';
import { PromptQueueContent } from '../chat/PromptQueueControls';
import { hasQueuedFileTag, type PromptQueueView } from '../chat/promptQueueModel';
import { usePromptQueue } from '../chat/usePromptQueue';
import { useComposerDraft } from '../chat/useComposerDraft';
import { PromptDeliveryStatus } from '../chat/PromptDeliveryStatus';
import { observedSource } from '../office/agentOrigin';
import { ObservedCodexNativeQueue } from './ObservedCodexNativeQueue';
import { PromptSuggestions } from '../chat/PromptSuggestions';
import { createObservedModelChoicesControl } from './observedModelChoices';
import {
  useObservedAttachmentDrafts,
  type ObservedAttachmentDraft,
  type ObservedAttachmentSendLease,
} from './observedAttachmentDrafts';
import { CODEX_PROMPT_LIMIT, createObservedCodexPromptControl, supportsObservedPromptQueue, type ObservedCodexPromptControl, type ObservedCodexPromptView } from './observedCodexPromptModel';
import { boundSupervisorDestination, defaultToSupervisor, nativeDraftScope, nativeSubmissionReady, plainNativeText, revealSupervisorDelivery, submitNativeText, submitSupervisorGoal, supervisorIdentity, type ObserveDestinations } from './observeDelivery';
import { validAntigravityQueueText } from './observedCodexNativeQueueModel';
import { validTeamGoal, MAX_TEAM_GOAL_LENGTH } from './observeTeamGoals';
import { canUseClaudeQueue, submitClaudeQueue, useClaudeQueueGrant, validClaudeQueueText } from './claudePromptQueue';
import { ObservedCliResumeSetup, observedCliResumeSupported } from './ObservedCliResumeSetup';
import './observedCodex.css';

export interface ObservedCodexPromptComposerProps { destinations?: ObserveDestinations; t: Messages; agents: AgentHostApi; session: SessionSummary; profileId?: string; disabled?: boolean; showNativeQueue?: boolean; onPin?: () => void }
export function ObservedCodexPromptComposer(props: ObservedCodexPromptComposerProps) {
  if (props.session.control !== 'observed' || !supportsObservedPromptQueue(props.session.observation?.sourceId)) return null;
  const key = `${props.session.id}:${props.session.observation.sourceId}:${props.session.observation.nativeSessionId}`;
  const supportsNativeQueue = props.session.observation.sourceId === 'codex' || props.session.observation.sourceId === 'antigravity';
  return <>{props.showNativeQueue !== false && supportsNativeQueue && <ObservedCodexNativeQueue key={`native:${key}`} {...props} />}
    {props.agents.promptQueueStatus && props.agents.changePromptQueue
      ? <QueuedPromptSession key={key} {...props} /> : <><PromptSession key={key} {...props} />
        <PromptSuggestions t={props.t} agents={props.agents} session={props.session} disabled={props.disabled} /></>}
  </>;
}

export async function buildObservedQueueSubmission(host: AttachmentHostApi, sessionId: string, text: string,
  lease: ObservedAttachmentSendLease, { supportsAttachments, maxTextLength, tooLong, uploadFailed, fileTag }: {
    supportsAttachments: boolean; maxTextLength: number; tooLong: string; uploadFailed: string; fileTag: string;
  }): Promise<{ text: string; attachmentIds?: string[] }> {
  if (text.length > maxTextLength) throw new Error(tooLong);
  if (supportsAttachments) {
    if (hasQueuedFileTag(text)) throw new Error(fileTag);
    const attachmentIds = await uploadAttachments(host, sessionId, lease.chips, lease.patch);
    return { text, attachmentIds };
  }
  // Older queue hosts only accept text. Never stage uploads they cannot bind.
  const parts: string[] = [];
  for (const chip of lease.chips) {
    const name = sanitizeAttachmentName(chip.name);
    if (isCredentialFileName(chip.name) || isCredentialFileName(name)) throw new Error(uploadFailed);
    const filePath = (chip.file as File & { path?: string }).path;
    if (filePath) parts.push(`[Attached file: ${name} (${filePath})]`);
    else {
      const content = chip.kind === 'text' ? await chip.file.text() : '';
      parts.push(content ? `[Attached file: ${name}]\n${content}` : `[Attached file: ${name}]`);
    }
  }
  if (text.trim()) parts.push(text);
  const composed = parts.join('\n\n');
  if (composed.length > maxTextLength) throw new Error(tooLong);
  return { text: composed };
}

/** One host-owned input keeps waiting prompts editable until their actual handoff. */
function QueuedPromptSession({ t, agents, session, profileId, disabled, onPin, destinations }: ObservedCodexPromptComposerProps) {
  const queue = usePromptQueue(agents, session, disabled);
  const draftState = useComposerDraft(agents, session);
  const { text: draft, setText: setDraft, sending } = draftState;
  const attachments = useObservedAttachmentDrafts(agents, session, profileId);
  const { chips, previewUrls } = attachments;
  const [notice, setNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<'unknown' | 'updated' | 'failed'>();
  const files = useRef<HTMLInputElement>(null);
  const id = useId(), area = useRef<HTMLTextAreaElement>(null), composing = useRef(false);
  const sourceId = session.observation?.sourceId;
  const modelRead = agents.modelChoices;
  const choiceControl = useMemo(() => createObservedModelChoicesControl(agents, session.id),
    // A host can replace just its catalog capability.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agents, modelRead, session.id, sourceId, session.observation?.nativeSessionId]);
  const choiceView = useSyncExternalStore(choiceControl.subscribe, choiceControl.getSnapshot, choiceControl.getSnapshot);
  const activeChoices = choiceView.choices;
  const sourceSignal = JSON.stringify([session.model, session.effort]);
  const previousSource = useRef({ control: choiceControl, signal: sourceSignal });
  useLayoutEffect(() => { choiceControl.setDisabled(!!disabled || !session.observation?.watching || session.observation.status !== 'watching'); },
    [choiceControl, disabled, session.observation?.watching, session.observation?.status]);
  useLayoutEffect(() => {
    const visibility = () => choiceControl.setVisible(!document.hidden);
    visibility(); document.addEventListener('visibilitychange', visibility);
    const stop = choiceControl.start();
    return () => { document.removeEventListener('visibilitychange', visibility); stop(); };
  }, [choiceControl]);
  useEffect(() => {
    const previous = previousSource.current;
    previousSource.current = { control: choiceControl, signal: sourceSignal };
    if (previous.control === choiceControl && previous.signal !== sourceSignal) choiceControl.invalidateSource();
  }, [choiceControl, sourceSignal]);
  const isAntigravity = sourceId === 'antigravity';
  const sourceModel = activeChoices?.observedSelection?.model ?? session.model;
  const sourceEffort = activeChoices?.observedSelection ? activeChoices.observedSelection.effort : session.effort;
  const canSetSourceSettings = activeChoices?.observedSelection?.canSetSettings === true
    && (isAntigravity
      ? typeof agents.updateObservedAntigravitySettings === 'function'
      : typeof agents.updateObservedCodexSettings === 'function');
  const pending = queue.view.status?.items.some(item => item.state === 'pending');
  const busySession = session.running || !!session.pendingApprovalId || pending;
  const locked = !!disabled || queue.view.disabled;
  const blocked = queue.view.status?.items.some(item => item.state === 'unknown');
  const hasQueue = !!queue.view.status?.items.length || !!queue.view.edit;
  const showDelivery = (!hasQueue && !queue.view.deliveryItemId)
    || queue.view.status?.items.some(item => item.state === 'unknown' && !item.supervisorTransfer) || queue.view.status?.items.some(item => item.state === 'sending')
    || [draftState.delivery, queue.view.delivery].some(phase => phase === 'unknown' || phase === 'failed' || phase === 'submitting');
  const c = t.observedCodexNativeQueue;
  const native = destinations?.native;
  const team = boundSupervisorDestination(session, destinations?.team);
  const supervisor = team?.policy.supervisor;
  const nativeReady = queue.view.phase === 'ready' && nativeSubmissionReady(session, queue.view.status, native) && !queue.view.edit;
  const choice = draftState.destination?.automatic && !draft && !sending && !chips.length
    && draftState.delivery !== 'unknown' ? undefined : draftState.destination;
  const scope = destinations?.scope ?? '';
  const teamKey = JSON.stringify([scope, team && supervisorIdentity(team)]);
  const nativeScope = nativeDraftScope(scope, native);
  const autoNative = sourceId === 'codex' && nativeReady && !chips.length && (!draft || plainNativeText(draft));
  const route = choice?.kind ?? (defaultToSupervisor(team, draft, chips.length) ? 'team' : autoNative ? 'native' : 'outbox');
  const toAntigravityQueue = route === 'native' && isAntigravity;
  const toTeam = route === 'team';
  const claudeOption = !!scope && sourceId === 'claude-code' && observedCliResumeSupported(agents)
    && !!agents.observedControlStatus && !!agents.dispatchObservedControl;
  const toClaude = route === 'claude';
  const claude = useClaudeQueueGrant(agents, session, toClaude && claudeOption && choice?.scope === scope && !locked && !queue.locked ? scope : undefined);
  const claudeReady = !!claude.grant && queue.view.phase === 'ready' && !queue.view.edit && canUseClaudeQueue(session, queue.view.status);
  const changed = (toClaude && (!claudeOption || choice?.scope !== scope)) || (toTeam && (!supervisor || !!choice && (choice.scope !== teamKey || !!choice.automatic && !team?.policy.defaultForObserve)))
    || (route === 'native' && (!nativeReady || (choice && choice.scope !== nativeScope)));
  const [pausedGoal, setPausedGoal] = useState(false);
  const authority = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    if (!locked && !queue.locked && (toTeam || toClaude) && !changed) authority.current = Symbol();
    return () => { authority.current = undefined; };
  }, [agents, teamKey, locked, queue.locked, toTeam, toClaude, changed]);
  const canAttach = !locked && !sending && !toTeam && !toClaude && !toAntigravityQueue && draftState.delivery !== 'unknown';
  const maxTextLength = queue.view.status?.maxTextLength ?? CODEX_PROMPT_LIMIT;
  const hasContent = !!draft.trim() || chips.length > 0;
  const ready = !settingsBusy && !locked && !queue.locked && !sending && draftState.delivery !== 'unknown'
    && (toTeam || !queue.view.busy && !blocked && queue.view.delivery !== 'unknown') && !changed;
  const validNativeText = toAntigravityQueue ? validAntigravityQueueText(draft) : plainNativeText(draft);
  const canSend = ready && (toTeam ? !!team && !chips.length && validTeamGoal(draft) && !hasQueuedFileTag(draft)
    : toClaude ? claudeReady && !chips.length && validClaudeQueueText(draft)
    : route === 'native' ? nativeReady && !chips.length && validNativeText
    : queue.view.phase === 'ready' && !!queue.view.status?.supported
    && hasContent && !draft.includes('\0') && draft.length <= maxTextLength
    && !chips.some(chip => chip.status === 'uploading'));
  useUnsavedDraft(id, !!draft.trim() || chips.length > 0);
  useLayoutEffect(() => {
    if (!area.current) return;
    area.current.style.height = 'auto';
    area.current.style.height = `${Math.min(area.current.scrollHeight, 240)}px`;
  }, [draft]);

  function bindNewText() {
    if (!choice && destinations) draftState.setDestination({ kind: route, scope: toTeam ? teamKey : route === 'native' ? nativeScope : scope, automatic: true });
  }

  function addFiles(incoming: File[]) {
    if (!canAttach || incoming.length === 0) return;
    const plan = attachments.addFiles(incoming);
    if (route === 'native' && plan.rejected.length < incoming.length) draftState.setDestination({ kind: 'outbox', scope });
    const messages = new Set<string>();
    for (const rejected of plan.rejected) {
      messages.add(rejected.rejection.reason === 'count'
        ? t.composer.tooMany
        : t.composer.tooLarge(rejected.name, formatBytes(rejected.rejection.limit)));
    }
    setNotice(messages.size ? [...messages].join(' ') : null);
  }

  function removeChip(chip: ObservedAttachmentDraft) {
    attachments.remove(chip.key);
    setNotice(null);
    if (chip.attachmentId && typeof agents.removeAttachment === 'function') {
      void agents.removeAttachment(session.id, chip.attachmentId).catch(() => undefined);
    }
  }

  const modelOptions = useMemo(() => {
    const models = activeChoices?.models ?? (sourceModel ? [sourceModel] : []);
    return models.length || sourceModel ? modelSelectOptions({ defaultModel: sourceModel ? undefined : activeChoices?.defaultModel, models, current: sourceModel }, {
      defaultLabel: value => t.composer.defaultModel(value),
    }) : [];
  }, [activeChoices, sourceModel, t.composer]);
  const effortOptions = useMemo(() => {
    const selectedModel = sourceModel ?? activeChoices?.defaultModel;
    const perModelEfforts = selectedModel ? activeChoices?.modelEfforts?.[selectedModel] : undefined;
    const efforts = perModelEfforts ?? activeChoices?.efforts ?? (sourceEffort ? [sourceEffort] : []);
    if (perModelEfforts && !perModelEfforts.length) return [];
    if (!sourceEffort && !activeChoices?.defaultEffort && !canSetSourceSettings) return [];
    if (!efforts.length && !sourceEffort) return [];
    return effortSelectOptions({ efforts: sourceEffort && !efforts.includes(sourceEffort) ? [...efforts, sourceEffort] : efforts,
      defaultEffort: activeChoices?.defaultEffort }, {
      effort: (value: Effort) => t.composer.effortLabel[value], defaultLabel: label => t.composer.defaultEffort(label),
    });
  }, [activeChoices, sourceModel, sourceEffort, canSetSourceSettings, t.composer]);

  async function changeSourceSettings(change: { model?: string; effort?: Effort }) {
    const selection = activeChoices?.observedSelection;
    if (!canSetSourceSettings || settingsBusy || locked || sending) return;
    if (!isAntigravity && (!selection?.connectionId || selection.settingsRevision === undefined)) return;
    setSettingsBusy(true); setSettingsNotice(undefined);
    try {
      if (isAntigravity) {
        const nextModel = change.model ?? sourceModel;
        const supportedForNext = nextModel ? activeChoices?.modelEfforts?.[nextModel] : undefined;
        const nextEffort = change.effort ?? (change.model && supportedForNext
          ? (sourceEffort && supportedForNext.includes(sourceEffort) ? sourceEffort : supportedForNext[0])
          : sourceEffort);
        await agents.updateObservedAntigravitySettings!(session.id, {
          ...(nextModel ? { model: nextModel } : {}),
          ...(nextEffort && (!supportedForNext || supportedForNext.includes(nextEffort)) ? { effort: nextEffort } : {}),
        });
        setSettingsNotice('updated');
      } else {
        const result = await agents.updateObservedCodexSettings!(session.id, { connectionId: selection!.connectionId!,
          settingsRevision: selection!.settingsRevision!, ...change });
        setSettingsNotice(result.settingsDelivery === 'unknown' ? 'unknown' : 'updated');
      }
    } catch { setSettingsNotice('failed'); }
    finally {
      await choiceControl.invalidateSource();
      if (choiceControl.getSnapshot().choices?.observedSelection?.uncertain) setSettingsNotice('unknown');
      setSettingsBusy(false);
    }
  }

  async function send() {
    if (!canSend) return;
    const targetSessionId = session.id;
    const text = draft;
    if (route !== 'outbox') {
      const ticket = authority.current;
      if (toTeam && (!team || !ticket)) return;
      if (toClaude && (!claude.grant || !ticket || !queue.view.status)) return;
      if (route === 'native' && (!native || document.hidden || !nativeSubmissionReady(session, queue.control.getSnapshot().status, native))) return;
      const direct = draftState.beginSend(route);
      if (!direct) return;
      setNotice(null);
      const result = toTeam
        ? await submitSupervisorGoal(agents, team!, text, () => authority.current === ticket)
        : toClaude ? await submitClaudeQueue(agents, session, claude.grant!, text, queue.view.status!.revision,
          () => authority.current === ticket && !document.hidden)
          : await submitNativeText(native!, text);
      if (toClaude) claude.refresh();
      setPausedGoal(result === 'paused');
      direct.finish(result === 'paused' ? 'accepted' : result, { clearDestinationOnAccept: toAntigravityQueue });
      if (toTeam && authority.current === ticket) revealSupervisorDelivery(team!, result);
      return;
    }
    const lease = draftState.beginSend();
    if (!lease) return;
    const attachmentLease = attachments.beginSend();
    setNotice(null);
    try {
      const composed = await buildObservedQueueSubmission(agents, targetSessionId, text, attachmentLease,
        { supportsAttachments: queue.view.status?.supportsAttachments === true, maxTextLength,
          tooLong: t.promptQueue.tooLong, uploadFailed: t.composer.uploadFailed, fileTag: t.promptQueue.fileTag });
      const accepted = await queue.control.submit(composed.text, { preservePause: true, attachmentIds: composed.attachmentIds });
      const outcome = accepted ? 'accepted' : queue.control.getSnapshot().delivery === 'unknown' ? 'unknown' : 'failed';
      lease.finish(outcome);
      attachmentLease.finish(outcome);
    } catch (failure) {
      lease.finish('failed');
      attachmentLease.finish('failed');
      setNotice(errorMessage(failure));
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = Array.from(event.clipboardData?.files ?? []);
    if (pasted.length) {
      if (!canAttach) return;
      event.preventDefault();
      addFiles(pasted);
    }
  }

  const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer.types).includes('Files');
  function onDragOver(event: DragEvent<HTMLFormElement>) {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = canAttach ? 'copy' : 'none';
    setDragging(canAttach);
  }
  function onDragLeave(event: DragEvent<HTMLFormElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragging(false);
  }
  function onDrop(event: DragEvent<HTMLFormElement>) {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    setDragging(false);
    addFiles(Array.from(event.dataTransfer.files));
  }

  const originLabel = observedSource(session.observation?.sourceId).label || 'Codex';
  const isCodex = session.observation?.sourceId === 'codex';
  const addNativeLabel = toAntigravityQueue ? c.antigravityQueueSend : c.addNative;
  const inputLabel = toAntigravityQueue ? addNativeLabel : toClaude ? c.claudeQueueSend : toTeam ? c.sendTeam : isCodex ? t.observedCodexPrompt.label : t.observedControl.message;
  const inputPlaceholder = toClaude ? c.claudeQueueSend : toTeam ? c.sendTeam : busySession ? t.promptQueue.placeholder : (isCodex ? t.observedCodexPrompt.placeholder : t.observedControl.placeholder);
  const sendLabel = sending ? t.observedCodexPrompt.sending : toClaude ? c.claudeQueueSend : toTeam ? c.sendTeam : route === 'native' ? addNativeLabel : busySession ? t.promptQueue.queueLabel : (isCodex ? t.observedCodexPrompt.send : t.observedControl.send);
  const chooseAntigravityModel = isAntigravity && !!scope && !!agents.enqueueObservedAntigravity && canSetSourceSettings
    && activeChoices?.observedSelection?.settingsRevision === 0;
  const confirmAntigravity = isAntigravity && draftState.direct === 'native';
  const showDirectStatus = draftState.direct && draftState.delivery
    && (draftState.delivery !== 'accepted' || !draft && (draftState.direct === route || confirmAntigravity));
  return <>
    {(hasQueue || team?.conversation) && <PromptQueueContent compact t={t} control={queue.control} view={queue.view} disabled={locked} supervisor={team} />}
    {showDirectStatus && <div className="observed-direct-status" role="status">
      {draftState.delivery === 'unknown' ? <>{c.directUnknown} <button type="button" className="button small" onClick={draftState.allowRetry}>{c.retryDirect}</button></>
        : draftState.delivery === 'failed' ? c.directFailed : draftState.delivery === 'submitting' ? t.observedCodexPrompt.sending
          : draftState.direct === 'claude' ? c.claudeQueueAdmitted : draftState.direct === 'native' ? (isAntigravity ? c.antigravityQueueConfirmed : c.acceptedNative) : pausedGoal ? c.pausedTeam : c.acceptedTeam}
    </div>}
    {!draftState.direct && showDelivery && <PromptDeliveryStatus t={t} queueView={queue.view} phase={draftState.delivery} observed sourceLabel={originLabel}
      onRecheck={() => { void queue.control.refresh(); }} rechecking={queue.view.busy}
      onRetryConfirmed={draftState.delivery === 'unknown' && queue.control.canAllowRetry() ? () => {
        if (queue.control.allowRetry()) draftState.allowRetry();
      } : undefined} />}
    {toClaude && !changed && !claude.checking && !claude.grant && !locked &&
      <div className="observed-codex-native-queue claude-goal-review">
        <ObservedCliResumeSetup agents={agents} sessionId={session.id} sourceKey={scope} t={t.observedCliResume} onChanged={claude.refresh} />
      </div>}
    <form className={`composer observed-codex-prompt has-toolbar ${dragging ? 'dragging' : ''}`} data-dragging={dragging || undefined}
      onSubmit={event => { event.preventDefault(); void send(); }}
      onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      {(nativeReady || claudeOption || supervisor || choice && choice.kind !== 'outbox') && <div className="observed-delivery-route">
        <Select<'outbox' | 'native' | 'team' | 'claude' | ''> aria-label={c.destination} disabled={locked || sending || draftState.delivery === 'unknown'}
          value={changed ? '' : route} placeholder={c.destination}
          options={[
            { value: 'outbox', label: c.outbox },
            ...claudeOption ? [{ value: 'claude' as const, label: c.claudeQueue }] : [],
            ...nativeReady ? [{ value: 'native' as const, label: native?.sourceId === 'antigravity' ? `${c.antigravityQueue} · ${native.model}` : c.native }] : [],
            ...supervisor ? [{ value: 'team' as const, label: `${c.supervisor} · ${supervisor.id} · ${supervisor.model}` }] : [],
          ]}
          onChange={kind => { if (kind) draftState.setDestination({ kind, scope: kind === 'team' ? teamKey : kind === 'native' ? nativeScope : scope }); }} />
        {changed ? (!toAntigravityQueue || !sending && draftState.delivery !== 'unknown') && <small role="alert">{c.changedTarget}</small> : route !== 'outbox' && (chips.length || hasQueuedFileTag(draft))
          ? <small>{c.nativeText}</small> : toTeam ? <small>{draft.length > MAX_TEAM_GOAL_LENGTH ? t.promptQueue.tooLong : c.shareGoal}</small>
            : toClaude ? <small>{claude.checking ? c.refreshing : !claudeReady ? c.claudeQueueBlocked
              : draft.trim() && !validClaudeQueueText(draft) ? c.claudeQueueInvalid : claude.grant?.running ? c.claudeQueueBusy : c.claudeQueueIdle}</small>
            : toAntigravityQueue ? <small>{draft.trim() && !validNativeText ? c.antigravityQueueInvalid : c.antigravityQueueHint}</small>
              : route === 'native' && <small>{c.addHint}</small>}
      </div>}
      <label className="visually-hidden" htmlFor={`${id}-input`}>{inputLabel}</label>
      {chips.length > 0 && <ul className="composer-chips">
        {chips.map(chip => {
          const previewUrl = previewUrls.get(chip.key);
          return (
          <li key={chip.key} className={`composer-chip kind-${chip.kind} status-${chip.status}`}>
            {previewUrl
              ? <img className="composer-chip-thumb" src={previewUrl} alt="" />
              : <span className="composer-chip-icon" aria-hidden="true"><Icon name="file" /></span>}
            <span className="composer-chip-text">
              <span className="composer-chip-name" title={chip.name}>{chip.name}</span>
              <span className="composer-chip-meta" title={chip.status === 'failed' ? chip.error : undefined}>
                {chip.status === 'uploading' ? t.composer.uploading
                  : chip.status === 'failed' ? <><Icon name="alert" />{t.composer.uploadFailed}</>
                    : formatBytes(chip.size)}
              </span>
            </span>
            <button type="button" className="composer-chip-remove" disabled={sending} aria-label={`${t.composer.removeFile} ${chip.name}`} title={t.composer.removeFile}
              onClick={() => removeChip(chip)}>
              <Icon name="close" />
            </button>
          </li>
          );
        })}
      </ul>}
      {!toTeam && !toClaude && chooseAntigravityModel && <p className="observed-source-settings-notice">{c.antigravityChooseModelHint}</p>}
      {settingsNotice && <p className="observed-source-settings-notice" role="status">{settingsNotice === 'unknown' ? t.observedCodexPrompt.settingsUnknown : settingsNotice === 'updated' ? t.observedCodexPrompt.settingsUpdated : t.observedCodexPrompt.settingsFailed}</p>}
      {notice && <p className="composer-notice" role="alert"><Icon name="alert" />{notice}</p>}
      <textarea ref={area} id={`${id}-input`} rows={1} value={draft} disabled={locked}
        placeholder={inputPlaceholder} autoComplete="off"
        onChange={event => {
          if (event.target.value) bindNewText();
          setDraft(event.target.value);
        }} onPaste={onPaste} onKeyDown={event => {
          if (!codexPromptEnterSends({ key: event.key, shiftKey: event.shiftKey, isComposing: composing.current || event.nativeEvent.isComposing, keyCode: event.nativeEvent.keyCode })) return;
          event.preventDefault(); void send();
        }} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} />
      {dragging && <div className="composer-drop" aria-hidden="true">{t.composer.dropHint}</div>}
      <div className="composer-toolbar">
        <div className="composer-tools">
          <button type="button" className="composer-attach" disabled={!canAttach} aria-label={t.composer.attach} title={`${t.composer.attach} · ${t.composer.attachHint}`}
            onClick={() => files.current?.click()}>
            <Icon name="paperclip" />
          </button>
          {!toTeam && !toClaude && onPin && <button type="button" className="composer-attach" aria-label={t.observer.pinPrompt}
            title={t.observer.pinPrompt} disabled={disabled} onClick={onPin}><Icon name="pin" /></button>}
          <input ref={files} type="file" multiple hidden tabIndex={-1} aria-hidden="true"
            onChange={event => { addFiles(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
        </div>
        <div className="composer-controls">
          {!toTeam && !toClaude && modelOptions.length > 0 && (
            <Select className="composer-picker composer-model" aria-label={t.composer.model}
              value={chooseAntigravityModel ? '' : choiceValue(sourceModel)} options={modelOptions} disabled={locked || sending || settingsBusy || !canSetSourceSettings}
              placeholder={chooseAntigravityModel ? c.antigravityChooseModel : t.composer.defaultModel(activeChoices?.defaultModel ?? session.model)}
              title={canSetSourceSettings ? t.observedCodexPrompt.settingsNative : t.observedCodexPrompt.settingsReadOnly}
              onChange={value => { const model = choiceFromValue(value); if (model) void changeSourceSettings({ model }); }} />
          )}
          {!toTeam && !toClaude && effortOptions.length > 0 && (
            <Select className="composer-picker composer-effort" aria-label={t.composer.effort}
              value={choiceValue(sourceEffort)} options={effortOptions} disabled={locked || sending || settingsBusy || !canSetSourceSettings}
              placeholder={t.composer.defaultEffort(activeChoices?.defaultEffort ? t.composer.effortLabel[activeChoices.defaultEffort] : undefined)}
              title={canSetSourceSettings ? t.observedCodexPrompt.settingsNative : t.observedCodexPrompt.settingsReadOnly}
              onChange={value => { const effort = choiceFromValue(value) as Effort | undefined; if (effort) void changeSourceSettings({ effort }); }} />
          )}
          <button type="submit" className="send-button" disabled={!canSend} aria-busy={sending}
            aria-label={sendLabel}
            title={sendLabel}>
            <Icon name={sending ? 'refresh' : 'send'} className={sending ? 'spin' : ''} />
          </button>
        </div>
      </div>
      <ObservedQueuedPromptFeedback t={t} view={queue.view} locked={locked} draftLength={draft.length} sourceLabel={originLabel}
        onRefresh={() => { void queue.control.refresh(); }} />
    </form>
    <PromptSuggestions t={t} agents={agents} session={session} disabled={disabled} onFilled={bindNewText} />
  </>;
}
/** The actionable retry row owns queue failures; independent input hints remain visible. */
export function ObservedQueuedPromptFeedback({ t, view, locked, draftLength, sourceLabel = 'Codex', onRefresh }: {
  t: Messages; view: Pick<PromptQueueView, 'phase' | 'status' | 'notice' | 'delivery' | 'busy'>;
  locked: boolean; draftLength: number; sourceLabel?: string; onRefresh(): void;
}) {
  const retry = (view.phase === 'error' || view.notice) && view.delivery !== 'unknown';
  const hint = locked ? t.observedCodexPrompt.paused : draftLength > CODEX_PROMPT_LIMIT ? t.observedCodexPrompt.tooLong.replaceAll('Codex', sourceLabel)
    : view.phase === 'loading' ? t.promptQueue.loading : view.phase === 'error' ? retry ? undefined : t.promptQueue.failed
      : view.phase !== 'ready' || !view.status?.supported ? t.promptQueue.unsupported : undefined;
  return <>
    {hint && <p role="status" className="observed-codex-prompt-hint">{hint}</p>}
    {retry && <p role="status">{view.notice === 'stale' ? t.promptQueue.stale : t.promptQueue.failed}
      <button type="button" disabled={view.busy} onClick={onRefresh}>{t.promptQueue.refresh}</button>
    </p>}
  </>;
}

function PromptSession({ t, agents, session, disabled }: ObservedCodexPromptComposerProps) {
  const draft = useComposerDraft(agents, session);
  const nativeSessionId = session.observation?.nativeSessionId;
  const control = useMemo(() => createObservedCodexPromptControl(agents, session.id, nativeSessionId), [agents, session.id, nativeSessionId]);
  const view = useSyncExternalStore(control.subscribe, control.getSnapshot, control.getSnapshot);
  const paused = !!disabled || !session.observation?.watching || session.observation.status !== 'watching';
  const originLabel = observedSource(session.observation?.sourceId).label || 'Codex';
  useLayoutEffect(() => { control.setDisabled(paused); }, [control, paused]);
  useLayoutEffect(() => control.start(), [control]);
  return <ObservedCodexPromptContent t={t} control={control} view={view} disabled={paused} draft={draft} sourceLabel={originLabel} />;
}

export function codexPromptEnterSends(event: { key: string; shiftKey: boolean; isComposing?: boolean; keyCode?: number }): boolean {
  return event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229;
}

export function ObservedCodexPromptContent({ t, control, view, disabled = false, draft, sourceLabel }: {
  t: Messages; control: ObservedCodexPromptControl; view: ObservedCodexPromptView; disabled?: boolean; draft?: ReturnType<typeof useComposerDraft>; sourceLabel?: string;
}) {
  const c = t.observedCodexPrompt, id = useId(), area = useRef<HTMLTextAreaElement>(null), composing = useRef(false);
  const targetLabel = sourceLabel?.trim() || 'Codex';
  const withSource = (message: string) => targetLabel !== 'Codex' ? message.replaceAll('Codex', targetLabel) : message;
  const locked = disabled || view.disabled || view.phase === 'unsupported';
  const text = draft?.text ?? view.draft, setText = draft?.setText ?? control.setDraft;
  const busy = !!draft?.sending || view.busy || !!view.status?.busy;
  useUnsavedDraft(id, text.trim().length > 0);
  useLayoutEffect(() => {
    if (!area.current) return;
    area.current.style.height = 'auto';
    area.current.style.height = `${Math.min(area.current.scrollHeight, 240)}px`;
  }, [text]);
  const canSend = !locked && !busy && draft?.delivery !== 'unknown' && control.canSend(text);
  async function send() {
    if (!canSend) return;
    const lease = draft?.beginSend();
    if (draft && !lease) return;
    try { const result = await control.send(text); lease?.finish(result); }
    catch { lease?.finish('unknown'); }
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!codexPromptEnterSends({ key: event.key, shiftKey: event.shiftKey, isComposing: composing.current || event.nativeEvent.isComposing, keyCode: event.nativeEvent.keyCode })) return;
    event.preventDefault();
    if (canSend) void send();
  }
  const notice = view.notice === 'unknown' || view.status?.delivery === 'unknown' ? withSource(c.unknown)
    : view.notice === 'queued' ? withSource(c.queued) : view.notice === 'failed' || view.phase === 'error' ? withSource(c.failed)
      : view.notice === 'unavailable' || view.phase === 'ready' && (!view.status?.threadId || view.status.enabled && !view.status.canQueue && !view.status.busy) ? withSource(c.unavailable)
        : view.phase === 'unsupported' ? withSource(c.unsupported) : view.phase === 'loading' ? c.loading : undefined;
  const delivery = draft?.delivery === 'unknown' || view.notice === 'unknown' ? 'unknown'
    : busy ? 'submitting' : view.notice === 'queued' || view.status?.delivery === 'queued' ? 'accepted' : draft?.delivery;
  return <><PromptDeliveryStatus t={t} phase={delivery} observed sourceLabel={targetLabel} onRecheck={() => { void control.refresh(); }} rechecking={busy}
    onRetryConfirmed={draft?.delivery === 'unknown' && control.canRetry() ? () => { if (control.allowRetry()) draft.allowRetry(); } : undefined} />
  <form className="composer observed-codex-prompt" onSubmit={event => { event.preventDefault(); if (canSend) void send(); }}
    onDragOver={event => { if (Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault(); }}
    onDrop={event => { if (Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault(); }}>
    <label className="visually-hidden" htmlFor={`${id}-input`}>{withSource(c.label)}</label>
    <textarea ref={area} id={`${id}-input`} rows={2} value={text}
      placeholder={withSource(c.placeholder)} disabled={locked} aria-describedby={`${id}-status`} autoComplete="off"
      onChange={event => setText(event.target.value)} onKeyDown={keyDown}
      onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} />
    <button type="submit" className="send-button" disabled={!canSend} aria-label={busy ? c.sending : c.send} title={busy ? c.sending : c.send} aria-busy={busy}>
      <Icon name={busy ? 'refresh' : 'send'} className={busy ? 'spin' : ''} />
    </button>
    <p className="observed-codex-prompt-hint" id={`${id}-status`} role="status">{disabled || view.disabled ? c.paused
      : text.length > CODEX_PROMPT_LIMIT ? withSource(c.tooLong) : delivery ? undefined : notice}</p>
    {view.phase === 'error' && <button type="button" disabled={view.busy || locked} onClick={() => { void control.refresh(); }}>{c.refresh}</button>}
  </form></>;
}
