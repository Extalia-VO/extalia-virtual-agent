import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import {
  ATTACHMENT_ID_PATTERN, IMAGE_MIME_TYPES, MAX_PROMPT_ATTACHMENTS, attachmentLimit, eligibleSupervisorPrompt,
  isCredentialFileName, normalizeMimeType, normalizePromptAttachmentIds, sanitizeAttachmentName,
  validPromptSupervisorRoute, validTeamFeedSource, validTeamHandoffText,
  type ImageMimeType, type PromptAttachment, type PromptQueueChange, type PromptQueueItem, type PromptQueueStatus,
  type PromptSupervisorOutcome, type PromptSupervisorRoute, type TeamFeedSource,
} from '@extalia/platform';
import { isNotFound, writeJsonAtomic } from './jsonStore.js';

type HandoffOutcome = 'sent' | 'unknown' | 'unavailable';
type QueuedFiles = readonly PromptAttachment[] | undefined;

export interface PromptQueueTarget {
  identity: string; available: boolean; ready: boolean; maxTextLength: number; persist: boolean;
  supportsAttachments?: boolean;
  /** Exact prior identities verified by the host as the same source and grants. At most four. */
  compatibleIdentities?: readonly string[];
  /** Captured from an actual live invocation, never a lookup of a later run at send time. */
  steering?: { identity: string; send(text: string, attachments?: QueuedFiles): Promise<HandoffOutcome> };
}
interface Options {
  dataDirectory: string;
  target(id: string): Promise<PromptQueueTarget | undefined>;
  dispatch(id: string, text: string, attachments?: QueuedFiles): Promise<HandoffOutcome>;
  resolveAttachments?(id: string, ids: readonly string[], text: string): Promise<PromptAttachment[]>;
  restoreAttachments?(id: string, attachments: readonly PromptAttachment[]): void;
  discardAttachments?(id: string, ids: readonly string[], keepStaged: boolean): Promise<void>;
  /** Synchronously checks supervisor policy and returns a one-shot commit/receipt closure; undefined refuses before reserving. */
  prepareSupervisorTransfer?(
    sessionId: string,
    route: PromptSupervisorRoute,
    conversation: TeamFeedSource,
    item: { id: string; text: string },
    verify: boolean,
  ): (() => Promise<PromptSupervisorOutcome>) | undefined;
  /** A reserved dispatch settled; the caller can recheck its other host lifetimes. */
  onIdle?(): void;
  persist?<T>(write: () => Promise<T>): Promise<T>;
  drainTimeoutMs?: number;
  /** Zero disables periodic readiness checks, useful when the caller supplies every wake. */
  pollIntervalMs?: number;
}
interface Queue { sessionId: string; identity: string; revision: string; paused: boolean; persist: boolean; items: PromptQueueItem[]; missingAttachmentItemId?: string }
interface SelectedPrompt { text: string; identity: string; attachments?: QueuedFiles; steering?: NonNullable<PromptQueueTarget['steering']> }
interface Operation { done: Promise<void>; generation: number; retired: boolean; handed: boolean; itemId?: string }
const MAX_QUEUES = 128, MAX_PENDING = 50, MAX_RECEIPTS = 20, MAX_TEXT = 100_000, MAX_COMPATIBLE_IDENTITIES = 4;
// JSON escaping can require six bytes for one text code unit.
const MAX_CHARACTERS = 8_000_000, MAX_FILE_BYTES = 64 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ATTACHMENT_TAG = /\[\s*attached\s+file\s*:/iu;
const string = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
const receipt = (item: PromptQueueItem) => item.state === 'sent' || item.state === 'unknown';
const sameSupervisorRoute = (left?: PromptSupervisorRoute, right?: PromptSupervisorRoute) =>
  left !== undefined && right !== undefined && left.workspaceId === right.workspaceId && left.routeKey === right.routeKey;
const emptyRevision = (id: string, identity: string) => createHash('sha256').update(JSON.stringify([id, identity])).digest('hex');
function trimReceipts(queue: Queue) {
  while (queue.items.filter(receipt).length > MAX_RECEIPTS) {
    const index = queue.items.findIndex(item => item.state === 'sent');
    if (index < 0) break;
    queue.items.splice(index, 1);
  }
}

function storedAttachment(value: unknown): value is PromptAttachment {
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'id,kind,mimeType,name,size') return false;
  const { id, kind, mimeType, name, size } = value as PromptAttachment;
  return typeof id === 'string' && ATTACHMENT_ID_PATTERN.test(id) && typeof name === 'string' && name === sanitizeAttachmentName(name)
    && !isCredentialFileName(name) && (kind === 'image' || kind === 'text' || kind === 'file')
    && typeof mimeType === 'string' && Boolean(mimeType) && mimeType === normalizeMimeType(mimeType)
    && (kind !== 'image' || IMAGE_MIME_TYPES.includes(mimeType as ImageMimeType)) && Number.isSafeInteger(size) && size >= 0 && size <= attachmentLimit(kind);
}

function validText(value: unknown, max: number, attachmentCount = 0): value is string {
  return typeof value === 'string' && value.length <= max && !value.includes('\0') && (Boolean(value.trim()) || attachmentCount > 0);
}

/** Pending prompts stay host-owned. A handoff receipt never cancels or edits a source turn. */
export class PromptQueues {
  private readonly queues = new Map<string, Queue>();
  private readonly generations = new Map<string, number>();
  private readonly blocked = new Set<string>();
  private readonly work = new Map<string, Operation>();
  private mutations: Promise<void> = Promise.resolve();
  private closing = false;
  private sealed = false;
  private failed = false;
  private closingPromise?: Promise<void>;
  private poll?: ReturnType<typeof setInterval>;
  private readonly file: string;
  private readonly drainMs: number;

  private constructor(private readonly options: Options) {
    this.file = path.join(options.dataDirectory, 'state', 'prompt-queues.json');
    this.drainMs = Math.max(1, Math.min(options.drainTimeoutMs ?? 5_000, 5_000));
  }

  static async create(options: Options): Promise<PromptQueues> {
    const queues = new PromptQueues(options);
    try {
      const info = await lstat(queues.file);
      const uid = process.platform === 'win32' ? undefined : process.getuid?.();
      if (!info.isFile() || info.size > MAX_FILE_BYTES || uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) throw new Error();
      const handle = await open(queues.file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
      let bytes: Buffer;
      try {
        const current = await handle.stat();
        if (current.dev !== info.dev || current.ino !== info.ino || !current.isFile() || current.size > MAX_FILE_BYTES
          || uid !== undefined && (current.uid !== uid || (current.mode & 0o077) !== 0)) throw new Error();
        const chunks: Buffer[] = []; let size = 0;
        for (;;) {
          const chunk = Buffer.alloc(64 * 1024), read = await handle.read(chunk);
          if (!read.bytesRead) break;
          size += read.bytesRead; if (size > MAX_FILE_BYTES) throw new Error();
          chunks.push(chunk.subarray(0, read.bytesRead));
        }
        bytes = Buffer.concat(chunks, size);
      } finally { await handle.close(); }
      const raw = JSON.parse(bytes.toString('utf8')) as { version?: unknown; queues?: unknown };
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 2 || raw.version !== 1 || !Array.isArray(raw.queues) || raw.queues.length > MAX_QUEUES) throw new Error();
      let characters = 0;
      for (const rawQueue of raw.queues) {
        if (!rawQueue || typeof rawQueue !== 'object' || Array.isArray(rawQueue)) throw new Error();
        const queue = rawQueue as Queue;
        if (Object.keys(queue).sort().join(',') !== 'identity,items,paused,revision,sessionId' || !string(queue.sessionId, 200) || !string(queue.identity, 4096)
          || !UUID.test(queue.revision) || typeof queue.paused !== 'boolean' || !Array.isArray(queue.items) || queue.items.length > MAX_PENDING + MAX_RECEIPTS + 1 || queues.queues.has(queue.sessionId)) throw new Error();
        const ids = new Set<string>(), attachmentIds = new Set<string>();
        for (const item of queue.items) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error();
          const hasTransfer = item.supervisorTransfer !== undefined;
          const expectedKeys = hasTransfer
            ? 'attachments,createdAt,id,state,supervisorTransfer,text'
            : item.attachments === undefined ? 'createdAt,id,state,text' : 'attachments,createdAt,id,state,text';
          if (Object.keys(item).sort().join(',') !== expectedKeys
            || !UUID.test(item.id) || ids.has(item.id) || !['pending', 'sending', 'sent', 'unknown'].includes(item.state)
            || !string(item.createdAt, 40) || !Number.isFinite(Date.parse(item.createdAt))) throw new Error();
          if (item.attachments !== undefined) {
            if (!Array.isArray(item.attachments) || item.attachments.length > MAX_PROMPT_ATTACHMENTS) throw new Error();
            for (const attachment of item.attachments) {
              if (!storedAttachment(attachment) || attachmentIds.has(attachment.id)) throw new Error();
              attachmentIds.add(attachment.id);
            }
          }
          if (hasTransfer && (item.state !== 'unknown' || !validPromptSupervisorRoute(item.supervisorTransfer)
            || !Array.isArray(item.attachments) || item.attachments.length > 0 || !validTeamHandoffText(item.text))) {
            throw new Error();
          }
          if (!validText(item.text, MAX_TEXT, item.attachments?.length) || item.attachments !== undefined && ATTACHMENT_TAG.test(item.text)) throw new Error();
          ids.add(item.id); characters += item.text.length;
        }
        if (queue.items.filter(item => item.state === 'pending').length > MAX_PENDING || queue.items.filter(item => item.state === 'sending').length > 1
          || queue.items.filter(receipt).length > MAX_RECEIPTS || queue.items.some(item => item.state === 'sending') && queue.items.some(item => item.state === 'unknown')
          || characters > MAX_CHARACTERS) throw new Error();
        for (const item of queue.items) if (item.state === 'sending') item.state = 'unknown';
        queue.paused = true; queue.persist = true; queue.revision = randomUUID(); trimReceipts(queue);
        queues.queues.set(queue.sessionId, queue);
      }
      await queues.save();
      for (const [id, queue] of queues.queues) {
        const pendingFiles = queue.items.flatMap(item => item.state !== 'sent' ? item.attachments ?? [] : []);
        if (pendingFiles.length) options.restoreAttachments?.(id, pendingFiles);
      }
    } catch (error) { if (!isNotFound(error)) { queues.failed = true; queues.queues.clear(); } }
    const interval = options.pollIntervalMs ?? 500;
    if (interval > 0) { queues.poll = setInterval(() => queues.wake(), Math.max(10, interval)); queues.poll.unref(); }
    return queues;
  }

  private serial<T>(action: () => Promise<T>, internal = false): Promise<T> {
    const result = this.mutations.then(() => {
      if (!internal && (this.closing || this.failed)) throw new Error('Prompt queue is unavailable or the host is closing.');
      return action();
    });
    this.mutations = result.then(() => undefined, () => undefined);
    return result;
  }
  private generation(id: string) { return this.generations.get(id) ?? 0; }
  private revoke(id: string) { this.generations.set(id, this.generation(id) + 1); }
  private touch(queue: Queue) { queue.revision = randomUUID(); }
  private async target(id: string): Promise<PromptQueueTarget | undefined> {
    if (!string(id, 200) || this.blocked.has(id)) return undefined;
    try {
      const target = await this.options.target(id);
      return target && string(target.identity, 4096) && typeof target.available === 'boolean' && typeof target.ready === 'boolean'
        && (target.compatibleIdentities === undefined || Array.isArray(target.compatibleIdentities)
          && target.compatibleIdentities.length <= MAX_COMPATIBLE_IDENTITIES && target.compatibleIdentities.every(identity => string(identity, 4096)))
        && typeof target.persist === 'boolean' && Number.isInteger(target.maxTextLength) && target.maxTextLength > 0 && target.maxTextLength <= MAX_TEXT ? target : undefined;
    } catch { return undefined; }
  }
  private async save() {
    if (this.failed || this.sealed) throw new Error('Prompt queue persistence is unavailable.');
    const value = { version: 1, queues: [...this.queues.values()].filter(queue => queue.persist && queue.items.length)
      .map(({ persist: _persist, missingAttachmentItemId: _missing, ...queue }) => structuredClone(queue)) };
    try { await (this.options.persist ? this.options.persist(() => writeJsonAtomic(this.file, value, { mode: 0o600 })) : writeJsonAtomic(this.file, value, { mode: 0o600 })); }
    catch { this.failed = true; for (const queue of this.queues.values()) queue.paused = true; throw new Error('Could not save the prompt queue. Automatic dispatch is disabled.'); }
  }
  private async inspect(id: string, create = false) {
    const target = await this.target(id);
    let queue = this.queues.get(id);
    if (queue && !queue.items.length && target && queue.identity !== target.identity) { this.queues.delete(id); this.revoke(id); queue = undefined; }
    if (!queue && create && target) {
      queue = { sessionId: id, identity: target.identity, revision: emptyRevision(id, target.identity), paused: true, persist: target.persist, items: [] };
    }
    let changed = false;
    if (queue && target?.available && queue.identity !== target.identity && target.compatibleIdentities?.includes(queue.identity)
      && !queue.items.some(item => item.state === 'sending' || item.state === 'unknown')) {
      queue.identity = target.identity; this.revoke(id); changed = true;
    }
    const matched = !!queue && !!target && queue.identity === target.identity;
    if (queue && (!matched || !target?.available) && !queue.paused) { queue.paused = true; this.revoke(id); changed = true; }
    if (queue?.persist && matched && !target!.persist) { queue.persist = false; changed = true; }
    if (queue && changed) { this.touch(queue); await this.save(); }
    return { queue, target, matched };
  }
  private view(
    id: string,
    queue?: Queue,
    target?: PromptQueueTarget,
    matched = false,
    supervisorMove?: PromptQueueStatus['supervisorMove'],
  ): PromptQueueStatus {
    const supported = !this.closing && !this.failed && !!target?.available && matched;
    const canMoveToSupervisor = supported && !!this.options.prepareSupervisorTransfer && !!target?.persist && !!queue?.persist
      && !queue.items.some(item => item.state === 'sending' || item.state === 'unknown')
      && queue.items.filter(receipt).length < MAX_RECEIPTS
      && this.work.get(id)?.itemId === undefined;
    return { sessionId: id, revision: queue?.revision ?? '', supported, paused: queue?.paused ?? true,
      canSteer: supported && !!target?.steering && !queue?.items.some(item => item.state === 'sending' || item.state === 'unknown'),
      ...(canMoveToSupervisor ? { canMoveToSupervisor: true as const } : {}),
      ...(supervisorMove ? { supervisorMove } : {}),
      ...(target?.supportsAttachments ? { supportsAttachments: supported } : {}),
      ...(queue?.missingAttachmentItemId ? { missingAttachmentItemId: queue.missingAttachmentItemId } : {}),
      maxTextLength: target?.maxTextLength ?? MAX_TEXT, items: queue ? structuredClone(queue.items) : [],
      ...(!supported ? { problem: this.failed ? 'Saved prompt queue is unavailable. Inspect its metadata before continuing.' : 'The original session or source is unavailable. Pending prompts have not been retargeted.' } : {}) };
  }
  status(id: string): Promise<PromptQueueStatus> {
    return this.serial(async () => { const { queue, target, matched } = await this.inspect(id, true); return this.view(id, queue, target, matched); });
  }

  change(id: string, input: PromptQueueChange): Promise<PromptQueueStatus> {
    if (input?.action === 'steer') return this.steer(id, input);
    if (input?.action === 'moveToSupervisor' || input?.action === 'verifySupervisor') return this.supervisorTransfer(id, input);
    const generation = this.generation(id);
    return this.serial(async () => {
      const { queue, target, matched } = await this.inspect(id, true);
      const localRemoval = input?.action === 'delete' || input?.action === 'acknowledge';
      if (!queue || !localRemoval && (!target?.available || !matched)) throw new Error('The original queue source is unavailable.');
      if (!input || input.revision !== queue.revision) throw new Error('The prompt queue changed. Refresh before editing it.');
      const pending = queue.items.filter(item => item.state === 'pending');
      let discardedIds: string[] | undefined;
      let keepStaged = false;
      if (input.action === 'add' || input.action === 'edit') {
        if (input.action === 'add' && input.start !== undefined && typeof input.start !== 'boolean') throw new Error('Choose whether to start the queue.');
        if (input.action === 'add' && input.start) {
          if (generation !== this.generation(id)) throw new Error('The queue was suspended. Refresh before starting it.');
          if (queue.items.some(item => item.state === 'unknown' || item.state === 'sending')) throw new Error('Inspect and acknowledge the unknown receipt, or wait for sending, before starting.');
        }
        const item = input.action === 'edit' ? queue.items.find(item => item.id === input.itemId && item.state === 'pending') : undefined;
        if (input.action === 'edit' && !item) throw new Error('Only pending prompts can be edited.');
        if (input.action === 'add' && pending.length >= MAX_PENDING) throw new Error('This queue already has 50 pending prompts.');
        if (input.action === 'add' && !queue.items.length && [...this.queues.values()].filter(queue => queue.items.length).length >= MAX_QUEUES) throw new Error('The prompt queue limit has been reached.');
        const { text } = input;
        let ids: string[] | undefined;
        if (input.attachmentIds !== undefined) {
          if (!target!.supportsAttachments || !this.options.resolveAttachments) throw new Error('This source cannot queue file attachments.');
          if (!Array.isArray(input.attachmentIds)) throw new Error('The attachments must be a list.');
          ids = normalizePromptAttachmentIds(input);
          if (ids.some(attachmentId => this.ownsAttachment(id, attachmentId, item?.id))) throw new Error('An attached file already belongs to another queued prompt.');
          if (ids.length && queue.items.some(queued => queued.state === 'sending' && queued.attachments === undefined && ATTACHMENT_TAG.test(queued.text))) {
            throw new Error('Wait for the current attachment dispatch to finish before queuing files.');
          }
        }
        if (!validText(text, target!.maxTextLength, ids?.length ?? item?.attachments?.length)) throw new Error(`Write 1–${target!.maxTextLength} characters without null bytes, or attach a file.`);
        if ((ids !== undefined || item?.attachments !== undefined) && ATTACHMENT_TAG.test(text)) {
          throw new Error('Remove attachment tags from the prompt text and attach the files directly.');
        }
        const characters = [...this.queues.values()].reduce((total, queue) => total + queue.items.reduce((total, item) => total + item.text.length, 0), 0);
        if (characters - (item?.text.length ?? 0) + text.length > MAX_CHARACTERS) throw new Error('The total pending prompt storage limit has been reached.');
        let attachments = item?.attachments;
        if (ids !== undefined) {
          attachments = await this.options.resolveAttachments!(id, ids, text);
          const retainedIds = new Set(ids);
          discardedIds = item?.attachments?.filter(file => !retainedIds.has(file.id)).map(file => file.id);
          if (this.closing || this.blocked.has(id) || input.revision !== queue.revision || input.action === 'add' && input.start && generation !== this.generation(id)) {
            throw new Error('The prompt queue changed. Refresh before editing it.');
          }
        }
        if (item) {
          item.text = text;
          if (attachments !== undefined) item.attachments = attachments;
          if (input.attachmentIds !== undefined && queue.missingAttachmentItemId === item.id) delete queue.missingAttachmentItemId;
        } else queue.items.push({ id: randomUUID(), text, state: 'pending', createdAt: new Date().toISOString(), ...(attachments !== undefined ? { attachments } : {}) });
        if (input.action === 'add' && input.start) { queue.paused = false; this.revoke(id); }
      } else if (input.action === 'delete' || input.action === 'acknowledge') {
        const index = queue.items.findIndex(item => item.id === input.itemId && (input.action === 'delete' ? item.state === 'pending' : receipt(item)));
        if (index < 0) throw new Error(input.action === 'delete' ? 'Only pending prompts can be deleted.' : 'Only sent or unknown local receipts can be acknowledged.');
        const item = queue.items[index]!;
        if (input.action === 'acknowledge' && this.work.get(id)?.itemId === item.id) {
          throw new Error('Wait for the current supervisor transfer check to finish before acknowledging.');
        }
        if (item.state !== 'sent') discardedIds = item.attachments?.map(file => file.id);
        keepStaged = item.state === 'unknown'; // The source may already have received these paths.
        if (queue.missingAttachmentItemId === item.id) delete queue.missingAttachmentItemId;
        queue.items.splice(index, 1);
      } else if (input.action === 'reorder') {
        if (!Array.isArray(input.itemIds) || input.itemIds.length !== pending.length || new Set(input.itemIds).size !== pending.length || input.itemIds.some(itemId => !pending.some(item => item.id === itemId))) throw new Error('Reordering requires every current pending prompt exactly once.');
        const ordered = input.itemIds.map(itemId => pending.find(item => item.id === itemId)!);
        let index = 0; queue.items = queue.items.map(item => item.state === 'pending' ? ordered[index++]! : item);
      } else if (input.action === 'pause') {
        if (typeof input.paused !== 'boolean') throw new Error('Choose whether the queue is paused.');
        if (!input.paused && generation !== this.generation(id)) throw new Error('The queue was suspended. Refresh before starting it.');
        if (!input.paused && queue.items.some(item => item.state === 'unknown' || item.state === 'sending')) throw new Error('Inspect and acknowledge the unknown receipt, or wait for sending, before starting.');
        queue.paused = input.paused; this.revoke(id);
      } else throw new Error('Unknown prompt queue action.');
      this.touch(queue);
      if (queue.items.length || !queue.paused) this.queues.set(id, queue); else this.queues.delete(id);
      await this.save();
      if (discardedIds?.length) await this.options.discardAttachments?.(id, discardedIds, keepStaged);
      const current = this.queues.get(id);
      const empty = !current && target ? { ...queue, identity: target.identity, paused: true, revision: emptyRevision(id, target.identity), persist: target.persist } : undefined;
      return this.view(id, current ?? empty, target, !!target && (!current || current.identity === target.identity));
    }).then(status => { this.wake(id); return status; });
  }

  ownsAttachment(id: string, attachmentId: string, exceptItemId?: string): boolean {
    return this.queues.get(id)?.items.some(item => item.id !== exceptItemId && item.attachments?.some(file => file.id === attachmentId)) ?? false;
  }
  hasPendingImage(id: string, attachmentId: string): boolean {
    return !this.closing && !this.failed && !this.blocked.has(id) && (this.queues.get(id)?.items.some(item =>
      item.state === 'pending' && item.attachments?.some(file => file.id === attachmentId && file.kind === 'image')) ?? false);
  }
  withUnboundAttachment(id: string, attachmentId: string, remove: () => Promise<void>): Promise<void> {
    return this.serial(async () => this.ownsAttachment(id, attachmentId) ? undefined : remove());
  }

  wake(id?: string): void {
    if (this.closing || this.failed) return;
    for (const sessionId of id === undefined ? this.queues.keys() : [id]) {
      if (this.work.has(sessionId) || this.blocked.has(sessionId)) continue;
      const operation: Operation = { done: Promise.resolve(), generation: this.generation(sessionId), retired: false, handed: false };
      this.work.set(sessionId, operation);
      operation.done = this.dispatchOne(sessionId, operation).catch(() => undefined).finally(() => {
        if (this.work.get(sessionId) === operation) this.work.delete(sessionId);
        if (operation.itemId !== undefined && !operation.retired && !this.closing && !this.isBusy) {
          try { this.options.onIdle?.(); } catch { /* Detached host observer. */ }
        }
      });
    }
  }
  get isBusy(): boolean { return [...this.work.values()].some(operation => !operation.retired && operation.itemId !== undefined); }
  /** Local admission guard for optional post-task work; never discovers or dispatches a source. */
  hasUnfinished(id: string): boolean { return this.queues.get(id)?.items.some(item => item.state !== 'sent') ?? false; }
  /** Pending, paused and uncertain delivery still belong to foreground work. */
  get hasUnfinishedWork(): boolean { return [...this.queues.values()].some(queue => queue.items.some(item => item.state !== 'sent')); }
  /** Read-only scoped ownership check; exposes session IDs only and never inspects or dispatches a source. */
  hasUnfinishedWorkMatching(predicate: (sessionId: string) => boolean): boolean {
    for (const [id, queue] of this.queues) if (queue.items.some(item => item.state !== 'sent') && predicate(id)) return true;
    for (const [id, operation] of this.work) if (!operation.retired && operation.itemId !== undefined && predicate(id)) return true;
    return false;
  }
  /** Serialize a reviewed session move against enqueue/dispatch; only completed receipts can follow it. */
  withIdleSession<T>(id: string, action: () => Promise<T>): Promise<T> {
    return this.serial(async () => {
      const queue = this.queues.get(id);
      if (queue?.items.some(item => item.state !== 'sent') || this.work.get(id)?.itemId !== undefined) {
        throw new Error('Finish or remove pending prompts and inspect uncertain deliveries before moving this session.');
      }
      const result = await action();
      if (queue) {
        const target = await this.target(id);
        if (target) { queue.identity = target.identity; queue.paused = true; this.revoke(id); this.touch(queue); await this.save(); }
      }
      return result;
    });
  }
  private async steer(id: string, input: Extract<PromptQueueChange, { action: 'steer' }>): Promise<PromptQueueStatus> {
    const generation = this.generation(id);
    let settle!: () => void;
    const operation: Operation = { done: new Promise<void>(resolve => { settle = resolve; }), generation, retired: false, handed: false };
    try {
      const selected = await this.serial(async () => {
        const { queue, target, matched } = await this.inspect(id, true);
        if (!queue || !matched || !target?.available || !target.steering) throw new Error('This source cannot steer its current turn.');
        if (input.revision !== queue.revision) throw new Error('The prompt queue changed. Refresh before editing it.');
        if (generation !== this.generation(id)) throw new Error('The queue was suspended. Refresh before steering it.');
        if (queue.items.some(item => item.state === 'sending' || item.state === 'unknown')) throw new Error('Inspect and acknowledge the unknown receipt, or wait for sending, before steering.');
        const item = queue.items.find(item => item.id === input.itemId && item.state === 'pending');
        if (!item || item.text.length > target.maxTextLength) throw new Error('Only a bounded pending prompt can steer a turn.');
        const selected = { text: item.text, identity: queue.identity, attachments: item.attachments, steering: { ...target.steering } };
        item.state = 'sending'; operation.itemId = item.id; this.work.set(id, operation);
        this.touch(queue); await this.save();
        return selected;
      });
      await this.handoff(id, operation, selected);
      return await this.status(id);
    } finally {
      if (this.work.get(id) === operation) this.work.delete(id);
      settle();
      if (operation.itemId !== undefined && !operation.retired && !this.closing && !this.isBusy) {
        try { this.options.onIdle?.(); } catch { /* Detached host observer. */ }
      }
      this.wake(id);
    }
  }
  private async supervisorTransfer(
    id: string,
    input: Extract<PromptQueueChange, { action: 'moveToSupervisor' | 'verifySupervisor' }>,
  ): Promise<PromptQueueStatus> {
    const verify = input.action === 'verifySupervisor';
    const expectedKeys = verify ? 'action,conversation,itemId,revision' : 'action,conversation,itemId,revision,route';
    if (!this.options.prepareSupervisorTransfer) throw new Error('Supervisor transfer is unavailable.');
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== expectedKeys
      || typeof input.revision !== 'string' || typeof input.itemId !== 'string' || !UUID.test(input.itemId)
      || !validTeamFeedSource(input.conversation) || input.conversation.sessionId !== id
      || (!verify && !validPromptSupervisorRoute(input.route))) {
      throw new Error('Invalid supervisor transfer request.');
    }
    const conversation: TeamFeedSource = {
      sourceId: input.conversation.sourceId,
      sessionId: input.conversation.sessionId,
      threadId: input.conversation.threadId,
    };
    const requestedRoute: PromptSupervisorRoute | undefined = verify
      ? undefined
      : { workspaceId: input.route.workspaceId, routeKey: input.route.routeKey };
    const generation = this.generation(id);
    let settle!: () => void;
    const operation: Operation = { done: new Promise<void>(resolve => { settle = resolve; }), generation, retired: false, handed: false };
    try {
      const prepared = await this.serial(async () => {
        if (!this.options.prepareSupervisorTransfer) throw new Error('Supervisor transfer is unavailable.');
        const { queue, target, matched } = await this.inspect(id, true);
        if (!queue || !matched || !target?.available || !target.persist || !queue.persist) {
          throw new Error('The original persistent queue source is unavailable.');
        }
        if (!queue.paused) throw new Error('Pause this queue before moving a prompt to the supervisor.');
        if (input.revision !== queue.revision) throw new Error('The prompt queue changed. Refresh before editing it.');
        if (generation !== this.generation(id)) throw new Error('The queue was suspended. Refresh before continuing.');
        if (this.work.get(id)?.itemId !== undefined) throw new Error('Wait for the current prompt queue operation to finish.');
        if (verify) {
          if (queue.items.some(entry => entry.state === 'sending' || (entry.state === 'unknown' && entry.id !== input.itemId))) {
            throw new Error('Inspect and acknowledge other uncertain receipts, or wait for sending, before verifying.');
          }
        } else if (queue.items.some(entry => entry.state === 'sending' || entry.state === 'unknown')) {
          throw new Error('Inspect and acknowledge the unknown receipt, or wait for sending, before moving.');
        }
        const item = queue.items.find(entry => entry.id === input.itemId);
        let route: PromptSupervisorRoute;
        if (verify) {
          if (!item || item.state !== 'unknown' || !item.supervisorTransfer || !validPromptSupervisorRoute(item.supervisorTransfer)
            || !Array.isArray(item.attachments) || item.attachments.length > 0 || !validTeamHandoffText(item.text)) {
            throw new Error('Only an uncertain supervisor transfer can be verified.');
          }
          route = { workspaceId: item.supervisorTransfer.workspaceId, routeKey: item.supervisorTransfer.routeKey };
        } else {
          if (queue.items.filter(receipt).length >= MAX_RECEIPTS) {
            throw new Error('Acknowledge an older receipt before moving a prompt to the supervisor.');
          }
          if (!item || !eligibleSupervisorPrompt(item) || item.text.length > target.maxTextLength) {
            throw new Error('Only a pending plain-text prompt can move to the supervisor.');
          }
          route = requestedRoute!;
        }
        const transfer = this.options.prepareSupervisorTransfer(id, { ...route }, { ...conversation }, { id: item.id, text: item.text }, verify);
        if (typeof transfer !== 'function') throw new Error('The supervisor declined this prompt transfer.');
        if (!verify) {
          item.state = 'unknown';
          item.supervisorTransfer = { ...route };
          this.touch(queue);
          operation.itemId = item.id;
          this.work.set(id, operation);
          await this.save();
        } else {
          operation.itemId = item.id;
          this.work.set(id, operation);
        }
        return { identity: queue.identity, route, itemId: item.id, transfer };
      });
      if (!verify) {
        const preflight = await this.serial(async () => {
          if (operation.retired || this.sealed) throw new Error('Prompt queue is unavailable or the host is closing.');
          const { queue, target, matched } = this.closing
            ? { queue: this.queues.get(id), target: undefined, matched: false }
            : await this.inspect(id);
          const item = queue?.items.find(entry => entry.id === prepared.itemId && entry.state === 'unknown'
            && sameSupervisorRoute(entry.supervisorTransfer, prepared.route));
          if (!queue || !item) {
            if (this.work.get(id) === operation) this.work.delete(id);
            return { ready: false as const, view: this.view(id, queue, target, matched, { itemId: prepared.itemId, outcome: 'rejected' }) };
          }
          if (this.closing || this.blocked.has(id) || !queue.paused || !target?.available
            || !target.persist || !queue.persist || !matched || queue.identity !== prepared.identity
            || operation.generation !== this.generation(id)) {
            item.state = 'pending';
            delete item.supervisorTransfer;
            this.touch(queue);
            await this.save();
            if (this.work.get(id) === operation) this.work.delete(id);
            return { ready: false as const, view: this.view(id, queue, target, matched, { itemId: prepared.itemId, outcome: 'rejected' }) };
          }
          operation.handed = true;
          return { ready: true as const };
        }, true);
        if (!preflight.ready) return preflight.view;
        // A queued suspend/close may run between preflight completion and this continuation.
        // Keep this last generation/state check and the actual callback invocation synchronous.
        const current = this.queues.get(id);
        if (operation.retired || this.closing || this.blocked.has(id) || !current || !current.paused
          || !current.persist || current.identity !== prepared.identity || operation.generation !== this.generation(id)) {
          operation.handed = false;
          return await this.serial(async () => {
            if (operation.retired || this.sealed) throw new Error('Prompt queue is unavailable or the host is closing.');
            const queue = this.queues.get(id);
            const item = queue?.items.find(entry => entry.id === prepared.itemId && entry.state === 'unknown'
              && sameSupervisorRoute(entry.supervisorTransfer, prepared.route));
            if (queue && item) {
              item.state = 'pending';
              delete item.supervisorTransfer;
              this.touch(queue);
              await this.save();
            }
            if (this.work.get(id) === operation) this.work.delete(id);
            const { queue: latest, target, matched } = this.closing
              ? { queue: this.queues.get(id), target: undefined, matched: false }
              : await this.inspect(id, true);
            return this.view(id, latest, target, matched, { itemId: prepared.itemId, outcome: 'rejected' });
          }, true);
        }
      } else {
        const current = this.queues.get(id);
        if (operation.retired || this.closing || this.blocked.has(id) || !current || !current.paused
          || !current.persist || current.identity !== prepared.identity || operation.generation !== this.generation(id)) {
          return await this.serial(async () => {
            if (operation.retired || this.sealed) throw new Error('Prompt queue is unavailable or the host is closing.');
            if (this.work.get(id) === operation) this.work.delete(id);
            const { queue: latest, target, matched } = this.closing
              ? { queue: this.queues.get(id), target: undefined, matched: false }
              : await this.inspect(id, true);
            return this.view(id, latest, target, matched, { itemId: prepared.itemId, outcome: 'unknown' });
          }, true);
        }
        operation.handed = true;
      }
      let outcome: PromptSupervisorOutcome;
      try {
        const result = await prepared.transfer();
        outcome = result === 'accepted' || result === 'rejected' || result === 'unknown' ? result : 'unknown';
      } catch {
        outcome = 'unknown';
      }
      if (operation.retired || this.sealed) {
        throw new Error('Prompt queue is unavailable or the host is closing.');
      }
      return await this.serial(async () => {
        if (operation.retired || this.sealed) {
          throw new Error('Prompt queue is unavailable or the host is closing.');
        }
        const queue = this.queues.get(id);
        const index = queue?.items.findIndex(entry => entry.id === prepared.itemId && entry.state === 'unknown'
          && sameSupervisorRoute(entry.supervisorTransfer, prepared.route)) ?? -1;
        if (queue && index >= 0) {
          const item = queue.items[index]!;
          if (outcome === 'accepted') {
            if (queue.missingAttachmentItemId === item.id) delete queue.missingAttachmentItemId;
            queue.items.splice(index, 1);
            queue.paused = true;
            this.touch(queue);
            if (queue.items.length) this.queues.set(id, queue);
            else this.queues.delete(id);
            await this.save();
          } else if (!verify && outcome === 'rejected') {
            item.state = 'pending';
            delete item.supervisorTransfer;
            queue.paused = true;
            this.touch(queue);
            await this.save();
          }
        }
        if (this.work.get(id) === operation) this.work.delete(id);
        const { queue: latest, target, matched } = this.closing
          ? { queue: this.queues.get(id), target: undefined, matched: false }
          : await this.inspect(id, true);
        return this.view(id, latest, target, matched, { itemId: prepared.itemId, outcome });
      }, true);
    } finally {
      if (this.work.get(id) === operation) this.work.delete(id);
      settle();
      if (operation.itemId !== undefined && !operation.retired && !this.closing && !this.isBusy) {
        try { this.options.onIdle?.(); } catch { /* Detached host observer. */ }
      }
    }
  }
  private async dispatchOne(id: string, operation: Operation) {
    const selected = await this.serial(async () => {
      const { queue, target, matched } = await this.inspect(id);
      if (operation.retired || !queue || !target?.available || !target.ready || !matched || queue.paused || this.blocked.has(id)
        || operation.generation !== this.generation(id) || queue.items.some(item => item.state === 'sending' || item.state === 'unknown')) return undefined;
      const item = queue.items.find(item => item.state === 'pending');
      if (!item || item.text.length > target.maxTextLength) return undefined;
      item.state = 'sending'; operation.itemId = item.id; this.touch(queue); await this.save();
      return { text: item.text, identity: queue.identity, attachments: item.attachments };
    });
    if (!selected) return;
    await this.handoff(id, operation, selected);
  }
  private async handoff(id: string, operation: Operation, selected: SelectedPrompt) {
    const ready = (target?: PromptQueueTarget) => selected.steering ? !!target?.steering && target.steering.identity === selected.steering.identity : !!target?.ready;
    const handed = await this.serial(async () => {
      const { queue, target, matched } = await this.inspect(id);
      const item = queue?.items.find(item => item.id === operation.itemId && item.state === 'sending');
      if (!item || !queue) return false;
      if (operation.retired || this.closing || (!selected.steering && queue.paused) || !target?.available || !ready(target) || !matched || queue.identity !== selected.identity
        || operation.generation !== this.generation(id)) { item.state = 'pending'; this.touch(queue); await this.save(); return false; }
      operation.handed = true;
      return true;
    }, true);
    if (!handed) return;
    // A queued pause/suspend may run between preflight completion and this continuation.
    // Keep this last generation check and the actual callback invocation synchronous.
    const current = this.queues.get(id);
    if (operation.retired || this.closing || this.blocked.has(id) || !current || (!selected.steering && current.paused) || operation.generation !== this.generation(id)) {
      operation.handed = false;
      await this.serial(async () => {
        const queue = this.queues.get(id), item = queue?.items.find(item => item.id === operation.itemId && item.state === 'sending');
        if (queue && item) { item.state = 'pending'; this.touch(queue); await this.save(); }
      }, true);
      return;
    }
    let outcome: HandoffOutcome;
    try { outcome = await (selected.steering ? selected.steering.send(selected.text, selected.attachments) : this.options.dispatch(id, selected.text, selected.attachments)); } catch { outcome = 'unknown'; }
    if (operation.retired || this.sealed) return;
    await this.serial(async () => {
      if (operation.retired || this.sealed) return;
      const queue = this.queues.get(id), item = queue?.items.find(item => item.id === operation.itemId && item.state === 'sending');
      if (!queue || !item) return;
      item.state = outcome === 'unavailable' ? 'pending' : outcome;
      if (outcome === 'unavailable') queue.missingAttachmentItemId = item.id;
      else if (queue.missingAttachmentItemId === item.id) delete queue.missingAttachmentItemId;
      if (outcome !== 'sent') { queue.paused = true; this.revoke(id); }
      trimReceipts(queue); this.touch(queue); await this.save();
    }, true);
  }

  /** Revokes pre-handoff work immediately while preserving drafts and handed-off receipts. */
  suspend(id: string): Promise<void> {
    this.revoke(id);
    const queue = this.queues.get(id); if (queue) { queue.paused = true; this.touch(queue); }
    return this.serial(async () => { if (this.queues.has(id)) await this.save(); }, true);
  }
  private async drain(operations: Operation[]) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([Promise.allSettled(operations.map(operation => operation.done)), new Promise<void>(resolve => { timer = setTimeout(resolve, this.drainMs); })]); }
    finally { if (timer) clearTimeout(timer); }
  }
  async drop(id: string): Promise<void> {
    this.blocked.add(id); this.revoke(id);
    const queue = this.queues.get(id); if (queue) queue.paused = true;
    const operation = this.work.get(id);
    if (operation) { await this.drain([operation]); operation.retired = true; }
    await this.serial(async () => { if (this.queues.delete(id)) await this.save(); }, true);
  }
  close(): Promise<void> {
    return this.closingPromise ??= (async () => {
      this.closing = true; if (this.poll) clearInterval(this.poll);
      for (const [id, queue] of this.queues) { this.revoke(id); queue.paused = true; }
      const operations = [...this.work.values()]; await this.drain(operations);
      for (const operation of operations) operation.retired = true;
      await this.serial(async () => {
        for (const queue of this.queues.values()) {
          queue.paused = true;
          for (const item of queue.items) if (item.state === 'sending') item.state = 'unknown';
          trimReceipts(queue); this.touch(queue);
        }
        if (!this.failed && [...this.queues.values()].some(queue => queue.persist)) await this.save();
      }, true);
      this.sealed = true; await this.mutations;
    })();
  }
}
