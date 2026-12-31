import {
  ATTACHMENT_ID_PATTERN, IMAGE_MIME_TYPES, MAX_PROMPT_ATTACHMENTS, eligibleSupervisorPrompt, normalizePromptAttachmentIds,
  validPromptSupervisorRoute, validTeamFeedSource,
  type AgentHostApi, type AttachmentPreview, type ImageMimeType, type PromptAttachment, type PromptQueueChange,
  type PromptQueueItem, type PromptQueueStatus, type PromptSupervisorOutcome, type PromptSupervisorRoute, type TeamFeedSource,
} from '@extalia/platform';
import { fileToBase64, planAttachments } from './attachments';
import { presentUserMessage } from './messagePresentation';

interface PromptQueueEdit {
  original: PromptQueueItem;
  text: string;
  attachments?: PromptAttachment[];
  uploading?: boolean;
  attachmentError?: 'failed' | 'tooMany' | 'tooLarge';
}

export interface PromptQueueView {
  phase: 'loading' | 'ready' | 'error' | 'unsupported';
  status?: PromptQueueStatus;
  busy: boolean;
  disabled: boolean;
  draft: string;
  edit?: PromptQueueEdit;
  notice?: 'failed' | 'stale' | 'unknown';
  /** Local submission evidence; acceptance is distinct from the item's later handoff. */
  delivery?: 'submitting' | 'accepted' | 'unknown' | 'failed';
  deliveryItemId?: string;
}
export type PromptSupervisorResult = PromptSupervisorOutcome | 'stale' | 'failed';
export interface PromptQueueDrag { sessionId: string; revision: string; item: PromptQueueItem }
type Change = PromptQueueChange extends infer T ? T extends PromptQueueChange ? Omit<T, 'revision'> : never : never;
const attachmentIds = (attachments?: PromptAttachment[]) => attachments?.map(attachment => attachment.id) ?? [];
const sameAttachments = (attachments: PromptAttachment[] | undefined, ids: string[]) =>
  (attachments?.length ?? 0) === ids.length && ids.every((id, index) => attachments![index]!.id === id);
const confirmedAttachments = (attachments: PromptAttachment[] | undefined, ids: string[] | undefined) =>
  ids === undefined ? attachments === undefined : attachments !== undefined && sameAttachments(attachments, ids);
const sameRoute = (left?: PromptSupervisorRoute, right?: PromptSupervisorRoute) =>
  left === undefined ? right === undefined
    : !!right && left.workspaceId === right.workspaceId && left.routeKey === right.routeKey;
const neighborsUnmodified = (before: PromptQueueStatus, after: PromptQueueStatus, itemId: string) => {
  const left = before.items.filter(current => current.id !== itemId);
  const right = after.items.filter(current => current.id !== itemId);
  return left.length === right.length && left.every((current, index) => sameItem(right[index], current));
};
const hasInFlightOrUnknown = (status?: PromptQueueStatus) =>
  !!status?.items.some(item => item.state === 'unknown' || item.state === 'sending');
const validAttachment = (file: PromptAttachment) => !!file && typeof file.id === 'string' && ATTACHMENT_ID_PATTERN.test(file.id)
  && typeof file.name === 'string' && !!file.name.trim() && typeof file.mimeType === 'string'
  && Number.isSafeInteger(file.size) && file.size >= 0 && ['image', 'text', 'file'].includes(file.kind);
const sameItem = (left: PromptQueueItem | undefined, right: PromptQueueItem) => !!left && left.id === right.id
  && left.text === right.text && left.state === right.state && left.createdAt === right.createdAt
  && sameRoute(left.supervisorTransfer, right.supervisorTransfer)
  && (left.attachments === undefined) === (right.attachments === undefined)
  && sameAttachments(left.attachments, attachmentIds(right.attachments));
export const hasQueuedFileTag = (text: string) => /\[Attached file:/i.test(text);
const hasLegacyFiles = (item: PromptQueueItem) => !item.attachments
  && (hasQueuedFileTag(item.text) || presentUserMessage(item.text).attachments.length > 0);

/** Pending edits use the displayed revision and a fresh read; receipts never become editable prompts. */
export function createPromptQueueControl(api: AgentHostApi, sessionId: string) {
  const supported = !!(api.promptQueueStatus && api.changePromptQueue);
  let view: PromptQueueView = { phase: supported ? 'loading' : 'unsupported', busy: false, disabled: false, draft: '' };
  let active = false, epoch = 0, draftRevision = 0, editGeneration = 0, mutating = false;
  let refreshedEpoch: number | undefined;
  let read: Promise<void> | undefined, timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  const editUploads = new Map<string, AttachmentPreview | undefined>();
  const savingUploads = new Set<string>();
  const update = (next: PromptQueueView) => { view = next; listeners.forEach(listener => listener()); };
  function validate(status: PromptQueueStatus): PromptQueueStatus {
    if (!status || status.sessionId !== sessionId || typeof status.revision !== 'string' || !status.revision && (status.supported || !Array.isArray(status.items) || status.items.length > 0)
      || typeof status.supported !== 'boolean' || typeof status.paused !== 'boolean'
      || status.canSteer !== undefined && typeof status.canSteer !== 'boolean'
      || status.canMoveToSupervisor !== undefined && status.canMoveToSupervisor !== true
      || status.supervisorMove !== undefined && (!status.supervisorMove || typeof status.supervisorMove.itemId !== 'string'
        || !status.supervisorMove.itemId || !['accepted', 'rejected', 'unknown'].includes(status.supervisorMove.outcome))
      || status.supportsAttachments !== undefined && typeof status.supportsAttachments !== 'boolean'
      || !Number.isSafeInteger(status.maxTextLength) || status.maxTextLength < 1 || !Array.isArray(status.items)
      || status.items.some(item => !item || typeof item.id !== 'string' || !item.id || typeof item.text !== 'string'
        || !['pending', 'sending', 'sent', 'unknown'].includes(item.state) || typeof item.createdAt !== 'string'
        || item.supervisorTransfer !== undefined && (item.state !== 'unknown' || !validPromptSupervisorRoute(item.supervisorTransfer))
        || item.attachments !== undefined && (!Array.isArray(item.attachments) || item.attachments.length > MAX_PROMPT_ATTACHMENTS
          || item.attachments.some(file => !validAttachment(file)) || new Set(attachmentIds(item.attachments)).size !== item.attachments.length))
      || new Set(status.items.map(item => item.id)).size !== status.items.length) throw new Error('Invalid queue status');
    return status;
  }
  const receive = (status: PromptQueueStatus) => update({ ...view, phase: 'ready', status });
  const writable = (requireSupported = true) => active && supported && view.phase === 'ready' && !!view.status?.revision
    && (!requireSupported || !!view.status.supported) && !view.disabled && !mutating;
  const validPrompt = (text: string, status = view.status, ids?: string[]) => !!status && !text.includes('\0')
    && text.length <= status.maxTextLength && (!!text.trim() || !!ids?.length)
    && (ids === undefined || status.supportsAttachments === true && !hasQueuedFileTag(text));
  const pendingItem = (item: PromptQueueItem) => item.state === 'pending' && sameItem(view.status?.items.find(current => current.id === item.id), item);
  const canSave = () => writable() && !savingUploads.size && !!view.edit && !view.edit.uploading && pendingItem(view.edit.original)
    && validPrompt(view.edit.text, view.status, view.edit.attachments && attachmentIds(view.edit.attachments));
  async function releaseUpload(id: string) {
    if (!editUploads.delete(id)) return;
    try { await api.removeAttachment?.(sessionId, id); } catch { /* Host also expires unclaimed uploads. */ }
  }
  function closeEdit() {
    ++editGeneration;
    for (const id of editUploads.keys()) if (!savingUploads.has(id)) void releaseUpload(id);
    if (view.edit) update({ ...view, edit: undefined });
  }
  const canAllowRetry = () => writable() && refreshedEpoch === epoch
    && !view.status!.items.some(item => item.state === 'unknown' || item.state === 'sending');
  function refresh(): Promise<void> {
    if (!active || !supported || mutating) return Promise.resolve();
    if (read) return read;
    const ticket = epoch;
    const pending = (async () => {
      try {
        const status = validate(await api.promptQueueStatus!(sessionId));
        if (active && ticket === epoch) {
          refreshedEpoch = ticket;
          update({ ...view, status, phase: 'ready', notice: view.notice === 'failed' ? undefined : view.notice });
        }
      } catch {
        if (active && ticket === epoch) update({ ...view, phase: 'error', notice: view.delivery === 'unknown' ? 'unknown' : 'failed' });
      }
    })();
    read = pending;
    void pending.finally(() => { if (read === pending) read = undefined; });
    return pending;
  }
  async function change(input: Change, guard: (status: PromptQueueStatus) => boolean = () => true, accepted?: (status: PromptQueueStatus) => void, requireSupported = true, settleSubmission = false) {
    if (!writable(requireSupported)) return false;
    const isSupervisor = input.action === 'moveToSupervisor' || input.action === 'verifySupervisor';
    const revision = view.status!.revision, ticket = ++epoch;
    const current = () => active && ticket === epoch && !view.disabled;
    let dispatched = false;
    mutating = true; update({ ...view, busy: true, notice: undefined,
      ...(settleSubmission ? { delivery: 'submitting' as const, deliveryItemId: undefined } : {}) });
    try {
      await read;
      if (!current()) return false;
      const status = validate(await api.promptQueueStatus!(sessionId));
      if (!current()) return false;
      receive(status);
      if (!current()) return false;
      if (requireSupported && !status.supported || status.revision !== revision || !guard(status)) { update({ ...view, notice: 'stale' }); return false; }
      // Effects are admitted only while current. Once admitted, a validated receipt
      // still belongs to this submission even if its composer has since unmounted.
      dispatched = true;
      const result = validate(await api.changePromptQueue!(sessionId, { ...input, revision } as PromptQueueChange));
      const stillCurrent = current();
      if (stillCurrent) receive(result);
      if (stillCurrent || settleSubmission || input.action === 'edit' || isSupervisor) accepted?.(result);
      return stillCurrent || settleSubmission;
    } catch {
      const unknown = (settleSubmission || isSupervisor) && dispatched;
      if (current()) update({ ...view, phase: 'error', notice: unknown ? 'unknown' : 'failed' });
      if (settleSubmission && unknown) update({ ...view, delivery: 'unknown' });
      return false;
    }
    finally {
      mutating = false;
      const delivery = settleSubmission && view.delivery === 'submitting' ? 'failed' : view.delivery;
      update({ ...view, busy: false, delivery });
    }
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => view,
    start() {
      active = true; ++epoch; clearInterval(timer); void refresh();
      timer = setInterval(() => { void refresh(); }, 1000);
      return () => { active = false; ++epoch; clearInterval(timer); timer = undefined; closeEdit(); };
    },
    setDisabled(disabled: boolean) { if (disabled !== view.disabled) { ++epoch; update({ ...view, disabled }); } },
    setDraft(draft: string) { ++draftRevision; update({ ...view, draft }); },
    canAdd: () => writable() && validPrompt(view.draft),
    add() {
      if (!validPrompt(view.draft)) return Promise.resolve();
      const text = view.draft, draftTicket = draftRevision;
      return change({ action: 'add', text }, status => text.length <= status.maxTextLength, () => {
        if (active && draftTicket === draftRevision) update({ ...view, draft: '' });
      });
    },
    async submit(text: string, { preservePause = false, attachmentIds: requestedIds }: { preservePause?: boolean; attachmentIds?: string[] } = {}): Promise<boolean> {
      let ids: string[] | undefined;
      try { if (requestedIds !== undefined) ids = normalizePromptAttachmentIds({ attachmentIds: requestedIds }); }
      catch { return false; }
      if (!writable() || !validPrompt(text, view.status, ids) || view.delivery === 'unknown' || view.status?.items.some(item => item.state === 'unknown')) return false;
      const { items, paused, revision } = view.status!;
      const knownIds = new Set(items.map(item => item.id));
      // An in-flight handoff already owns queue progress. Add behind it without
      // restarting it. A paused Observe queue keeps its pending prompts paused.
      const start = !items.some(item => item.state === 'sending' || preservePause && paused && item.state === 'pending');
      let accepted = false;
      const changed = await change({ action: 'add', text, start, ...(ids ? { attachmentIds: ids } : {}) }, status => validPrompt(text, status, ids)
        && !status.items.some(item => item.state === 'unknown'), result => {
        const item = result.revision !== revision
          ? result.items.find(item => !knownIds.has(item.id) && item.text === text && confirmedAttachments(item.attachments, ids)) : undefined;
        accepted = !!item && item.state !== 'unknown';
        update({ ...view, delivery: accepted ? 'accepted' : 'unknown', deliveryItemId: item?.id });
      }, true, true);
      return changed && accepted;
    },
    beginDrag(item: PromptQueueItem): PromptQueueDrag | undefined {
      if (!writable() || view.edit || !pendingItem(item)) return undefined;
      return { sessionId, revision: view.status!.revision, item: { ...item } };
    },
    drop(drag: PromptQueueDrag, target: PromptQueueItem) {
      if (!writable() || view.edit || drag.sessionId !== sessionId || drag.revision !== view.status!.revision
        || !pendingItem(drag.item) || !pendingItem(target)) return Promise.resolve(false);
      const ids = view.status!.items.filter(item => item.state === 'pending').map(item => item.id);
      const from = ids.indexOf(drag.item.id), to = ids.indexOf(target.id);
      if (from === to) return Promise.resolve(false);
      ids.splice(from, 1); ids.splice(to, 0, drag.item.id);
      return change({ action: 'reorder', itemIds: ids }, status => {
        const pending = status.items.filter(item => item.state === 'pending');
        return pending.length === ids.length && pending.every(item => ids.includes(item.id))
          && sameItem(pending.find(item => item.id === drag.item.id), drag.item)
          && sameItem(pending.find(item => item.id === target.id), target);
      });
    },
    steer(item: PromptQueueItem) {
      if (!view.status?.canSteer || !pendingItem(item)) return Promise.resolve(false);
      return change({ action: 'steer', itemId: item.id }, status => !!status.canSteer
        && sameItem(status.items.find(current => current.id === item.id), item));
    },
    beginEdit(item: PromptQueueItem) {
      if (!writable() || !pendingItem(item)) return;
      closeEdit();
      if (!writable() || !pendingItem(item)) return;
      const attachments = view.status?.supportsAttachments && !hasLegacyFiles(item) ? [...item.attachments ?? []] : undefined;
      update({ ...view, edit: { original: { ...item }, text: item.text, attachments } });
    },
    setEditDraft(text: string) { if (view.edit && !mutating) update({ ...view, edit: { ...view.edit, text } }); },
    cancelEdit() { if (!mutating) closeEdit(); },
    async addEditFiles(files: File[]): Promise<void> {
      const edit = view.edit;
      if (!writable() || !edit?.attachments || edit.uploading || !pendingItem(edit.original) || !view.status?.supportsAttachments || !files.length) return;
      const generation = editGeneration, ticket = epoch;
      const current = () => writable() && generation === editGeneration && ticket === epoch
        && !!view.status?.supportsAttachments && pendingItem(edit.original);
      const plan = planAttachments(edit.attachments.length, files);
      const rejection = plan.rejected[0]?.rejection.reason;
      const attachmentError = rejection === 'count' ? 'tooMany' : rejection === 'size' ? 'tooLarge' : undefined;
      update({ ...view, edit: { ...edit, uploading: plan.accepted.length > 0, attachmentError } });
      try {
        for (const file of plan.accepted) {
          if (!current()) return;
          const data = await fileToBase64(file);
          if (!current()) return;
          const uploaded = await api.uploadAttachment(sessionId, { name: file.name, mimeType: file.type, data });
          if (!validAttachment(uploaded) || editUploads.has(uploaded.id)
            || view.status?.items.some(item => item.attachments?.some(attachment => attachment.id === uploaded.id))) throw new Error();
          const mimeType = uploaded.mimeType as ImageMimeType;
          editUploads.set(uploaded.id, uploaded.kind === 'image' && IMAGE_MIME_TYPES.includes(mimeType) ? { mimeType, data } : undefined);
          if (!current()) { await releaseUpload(uploaded.id); return; }
          update({ ...view, edit: { ...view.edit!, attachments: [...view.edit!.attachments!, uploaded] } });
        }
      } catch {
        if (current()) update({ ...view, edit: { ...view.edit!, attachmentError: 'failed' } });
      } finally {
        if (generation === editGeneration && view.edit?.uploading) update({ ...view, edit: { ...view.edit, uploading: false } });
      }
    },
    removeEditAttachment(id: string) {
      const edit = view.edit;
      if (!writable() || !edit?.attachments?.some(file => file.id === id) || !pendingItem(edit.original)) return;
      update({ ...view, edit: { ...edit, attachments: edit.attachments.filter(file => file.id !== id), attachmentError: undefined } });
      void releaseUpload(id);
    },
    async previewAttachment(id: string): Promise<AttachmentPreview | undefined> {
      const listed = () => active && (!!view.edit?.attachments?.some(file => file.id === id && file.kind === 'image')
        || !!view.status?.items.some(item => item.attachments?.some(file => file.id === id && file.kind === 'image')));
      if (!listed()) return undefined;
      const local = editUploads.get(id);
      if (local) return local;
      try {
        const preview = await api.attachmentPreview?.(sessionId, `queue:${id}`);
        return listed() ? preview : undefined;
      } catch { return undefined; }
    },
    canSave,
    async save() {
      if (!canSave()) return;
      const edit = view.edit!, generation = editGeneration, revision = view.status!.revision;
      const ids = edit.attachments && attachmentIds(edit.attachments);
      const freshIds = ids?.filter(id => editUploads.has(id)) ?? [];
      for (const id of freshIds) savingUploads.add(id);
      let adopted = false;
      const changed = await change({ action: 'edit', itemId: edit.original.id, text: edit.text, ...(ids ? { attachmentIds: ids } : {}) }, status =>
        sameItem(status.items.find(item => item.id === edit.original.id), edit.original) && validPrompt(edit.text, status, ids), result => {
        const item = result.items.find(item => item.id === edit.original.id);
        adopted = !!item && result.revision !== revision && item.text === edit.text
          && confirmedAttachments(item.attachments, ids ?? edit.original.attachments?.map(file => file.id));
        if (adopted) for (const id of freshIds) editUploads.delete(id);
        if (adopted && generation === editGeneration) closeEdit();
      });
      for (const id of freshIds) savingUploads.delete(id);
      if (!adopted && generation === editGeneration && view.edit && (freshIds.length || changed)) {
        update({ ...view, notice: view.notice ?? 'failed', edit: { ...view.edit,
          attachments: view.edit.attachments?.filter(file => !freshIds.includes(file.id)) } });
      }
      if (!adopted) await Promise.all(freshIds.map(releaseUpload));
      return changed && adopted;
    },
    delete(item: PromptQueueItem) {
      if (!pendingItem(item)) return Promise.resolve();
      return change({ action: 'delete', itemId: item.id }, status => sameItem(status.items.find(current => current.id === item.id), item), undefined, false);
    },
    move(item: PromptQueueItem, offset: -1 | 1) {
      if (!pendingItem(item)) return Promise.resolve();
      const ids = view.status!.items.filter(current => current.state === 'pending').map(current => current.id);
      const from = ids.indexOf(item.id), to = from + offset;
      if (from < 0 || to < 0 || to >= ids.length) return Promise.resolve();
      [ids[from], ids[to]] = [ids[to]!, ids[from]!];
      return change({ action: 'reorder', itemIds: ids }, status => {
        const pending = status.items.filter(current => current.state === 'pending');
        return pending.length === ids.length && pending.every(current => ids.includes(current.id)) && sameItem(pending.find(current => current.id === item.id), item);
      });
    },
    setPaused(paused: boolean) {
      if (!paused && view.status?.items.some(item => item.state === 'unknown' || item.state === 'sending')) return Promise.resolve();
      return change({ action: 'pause', paused }, status => paused || !status.items.some(item => item.state === 'unknown' || item.state === 'sending'));
    },
    acknowledge(item: PromptQueueItem) {
      if (!['sent', 'unknown'].includes(item.state) || !sameItem(view.status?.items.find(current => current.id === item.id), item)) return Promise.resolve();
      return change({ action: 'acknowledge', itemId: item.id }, status => sameItem(status.items.find(current => current.id === item.id), item), undefined, false);
    },
    async moveToSupervisor(item: PromptQueueItem, route: PromptSupervisorRoute, conversation: TeamFeedSource,
      extraGuard?: (status: PromptQueueStatus) => boolean): Promise<PromptSupervisorResult> {
      if (!writable() || view.edit || !view.status?.paused || !view.status.canMoveToSupervisor
        || hasInFlightOrUnknown(view.status)
        || !validPromptSupervisorRoute(route) || !validTeamFeedSource(conversation)
        || !eligibleSupervisorPrompt(item) || !pendingItem(item)) return 'stale';
      let outcome: PromptSupervisorOutcome | undefined;
      let expected: PromptQueueStatus | undefined;
      const changed = await change(
        { action: 'moveToSupervisor', itemId: item.id, route: { workspaceId: route.workspaceId, routeKey: route.routeKey }, conversation: { ...conversation } },
        status => {
          const ok = status.paused && status.canMoveToSupervisor === true
            && !hasInFlightOrUnknown(status)
            && sameItem(status.items.find(current => current.id === item.id), item)
            && eligibleSupervisorPrompt(status.items.find(current => current.id === item.id)!)
            && (!extraGuard || extraGuard(status));
          if (ok) expected = status;
          return ok;
        },
        result => {
          const direct = result.supervisorMove?.itemId === item.id ? result.supervisorMove.outcome : undefined;
          const row = result.items.find(current => current.id === item.id);
          const consistent = !!expected && result.revision !== expected.revision && result.paused
            && neighborsUnmodified(expected, result, item.id);
          if (consistent && direct === 'accepted' && !row) outcome = 'accepted';
          else if (consistent && direct === 'rejected' && row && sameItem(row, item)) outcome = 'rejected';
          else if (direct === 'unknown' && row?.state === 'unknown' && sameRoute(row.supervisorTransfer, route)) outcome = 'unknown';
          else outcome = 'unknown';
        },
      );
      if (outcome) return outcome;
      return view.notice === 'stale' ? 'stale' : view.notice === 'unknown' ? 'unknown' : changed ? 'unknown' : 'failed';
    },
    async verifySupervisor(item: PromptQueueItem, conversation: TeamFeedSource,
      extraGuard?: (status: PromptQueueStatus) => boolean): Promise<PromptSupervisorResult> {
      const route = item.supervisorTransfer;
      if (!writable() || view.edit || !view.status?.paused || item.state !== 'unknown'
        || !route || !validPromptSupervisorRoute(route) || !validTeamFeedSource(conversation)
        || !sameItem(view.status.items.find(current => current.id === item.id), item)) return 'stale';
      let outcome: PromptSupervisorOutcome | undefined;
      let expected: PromptQueueStatus | undefined;
      const changed = await change(
        { action: 'verifySupervisor', itemId: item.id, conversation: { ...conversation } },
        status => {
          const ok = status.paused
            && sameItem(status.items.find(current => current.id === item.id), item)
            && (!extraGuard || extraGuard(status));
          if (ok) expected = status;
          return ok;
        },
        result => {
          const direct = result.supervisorMove?.itemId === item.id ? result.supervisorMove.outcome : undefined;
          const row = result.items.find(current => current.id === item.id);
          const consistent = !!expected && result.revision !== expected.revision && result.paused
            && neighborsUnmodified(expected, result, item.id);
          if (consistent && direct === 'accepted' && !row) outcome = 'accepted';
          else outcome = 'unknown';
        },
      );
      if (outcome) return outcome;
      return view.notice === 'stale' ? 'stale' : view.notice === 'unknown' ? 'unknown' : changed ? 'unknown' : 'failed';
    },
    /** Explicit user inspection may unlock a lost local response, never a host receipt. */
    canAllowRetry,
    allowRetry() {
      if (!canAllowRetry()) return false;
      update({ ...view, delivery: undefined, deliveryItemId: undefined,
        ...(view.notice === 'unknown' ? { notice: undefined } : {}) });
      return true;
    },
    refresh,
  };
}
export type PromptQueueControl = ReturnType<typeof createPromptQueueControl>;
