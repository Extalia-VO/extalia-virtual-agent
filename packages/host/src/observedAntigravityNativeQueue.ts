import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { redact } from '@extalia/core';
import { antigravityPendingInputs, antigravityRemovalTargets, validAntigravityQueueId } from './antigravityPendingInput.js';
import { readPendingAgentMessages } from './antigravityQueueStream.js';
import { buildAntigravityModelCatalog } from './antigravityModels.js';
import { validTeamSourceLink, validTeamHandoffTarget, type TeamHandoffTarget, teamHandoffGrant, validTeamHandoffText, withdrawableTeamSource, type TeamSourceLink } from '@extalia/platform';
import type { AntigravityQueueReceipt, AntigravityQueueRemoval, AntigravityQueueSubmission, ObservedCodexNativeGoal, ObservedCodexNativeQueueItem, ObservedCodexNativeQueueStatus } from '@extalia/platform';

const MAX_ITEMS = 50;
const MAX_TEXT_CHARS = 16_000;
const MAX_TOTAL_BYTES = 256 * 1024;
const QUEUED_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_QUEUED',
  'CORTEX_STEP_STATUS_PENDING',
  'CORTEX_STEP_STATUS_WAITING',
]);
const NON_PENDING_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_RUNNING',
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_COMPLETED',
  'CORTEX_STEP_STATUS_FAILED',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_CLEARED',
  'CORTEX_STEP_STATUS_INTERRUPTED',
  'CORTEX_STEP_STATUS_INVALID',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_CANCELLED',
]);

export interface AntigravityDaemonRef {
  lsAddress: string;
  csrfToken: string;
}

function clipText(raw: string, remainingBytes: number): { text: string; truncated: boolean; bytes: number } {
  let text = redact(raw);
  let truncated = false;
  if (text.length > MAX_TEXT_CHARS) {
    text = text.slice(0, MAX_TEXT_CHARS);
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    truncated = true;
  }
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength > remainingBytes) {
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (encoder.encode(text.slice(0, mid)).byteLength <= remainingBytes) low = mid;
      else high = mid - 1;
    }
    text = text.slice(0, low);
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    truncated = true;
  }
  return { text, truncated, bytes: encoder.encode(text).byteLength };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function messageId(input: Record<string, unknown> | undefined): string | undefined {
  return [input?.clientMessageId, input?.messageId, input?.id]
    .find((value): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0'));
}

type EntryContent = Pick<ObservedCodexNativeQueueItem, 'text' | 'nonTextItems'>;
function queuedContent(value: unknown): EntryContent | undefined {
  if (typeof value === 'string') return value.trim() ? { text: value.trim(), nonTextItems: 0 } : undefined;
  const input = record(value);
  if (!input || input.text !== undefined && typeof input.text !== 'string'
    || input.userResponse !== undefined && typeof input.userResponse !== 'string') return;
  const text: string[] = [];
  let nonTextItems = 0;
  if (input.items !== undefined) {
    if (!Array.isArray(input.items)) return;
    for (const item of input.items) {
      const part = record(item);
      if (!part || !Object.keys(part).length || part.text !== undefined && typeof part.text !== 'string') return;
      if (typeof part.text === 'string') text.push(part.text);
      else nonTextItems++;
    }
  }
  // CortexStepUserInput can carry media and review comments outside items.
  // Count them without exposing their content or forwarding an incomplete text goal.
  for (const field of ['media', 'images', 'fileComments', 'fileDiffComments', 'artifactComments', 'sideChannels']) {
    const parts = input[field];
    if (parts === undefined) continue;
    if (!Array.isArray(parts) || parts.some(part => !record(part))) return;
    nonTextItems += parts.length;
  }
  const content = text.join('\n').trim() || (typeof input.userResponse === 'string' ? input.userResponse.trim() : '')
    || (typeof input.text === 'string' ? input.text.trim() : '');
  return content || nonTextItems ? { text: content, nonTextItems } : undefined;
}

function matchingTrajectory(payload: unknown, nativeSessionId: string) {
  const root = record(payload), trajectory = record(root?.trajectory);
  if (!trajectory || trajectory.cascadeId !== nativeSessionId
    || (root?.cascadeId !== undefined && root.cascadeId !== nativeSessionId)
    || (root?.trajectoryId !== undefined && root.trajectoryId !== trajectory.trajectoryId)) return;

  return trajectory;
}

function collectRawQueuedEntries(payload: Record<string, unknown>, nativeSessionId: string, verifiedEnvelopes = false) {
  const trajectory = matchingTrajectory(payload, nativeSessionId);
  if (!trajectory) return;
  const { steps, queuedMessages, queuedUserInputs } = trajectory;
  const hasQueueList = queuedMessages !== undefined || queuedUserInputs !== undefined;
  if (steps !== undefined && !Array.isArray(steps)) return;
  const inactiveIds = new Set<string>();
  const pendingSteps: ObservedCodexNativeQueueItem[] = [];
  for (const [index, value] of (steps ?? []).entries()) {
    const step = record(value);
    if (!step || typeof step.type !== 'string' || step.status !== undefined && typeof step.status !== 'string') return;
    if (step.type !== 'CORTEX_STEP_TYPE_USER_INPUT' || typeof step.status !== 'string') continue;
    const sourceId = messageId(record(step.userInput));
    if (sourceId && NON_PENDING_STEP_STATUSES.has(step.status)) inactiveIds.add(sourceId);
    if (!hasQueueList && QUEUED_STEP_STATUSES.has(step.status)) {
      const content = queuedContent(step.userInput);
      if (!content) return;
      pendingSteps.push({ id: sourceId ?? `step-${index}`, ...content });
    }
  }

  const entries = new Map<string, ObservedCodexNativeQueueItem>();
  const seen = new Set<string>();
  let promptQueueComplete = hasQueueList;
  for (const [field, list] of Object.entries({ queuedMessages, queuedUserInputs })) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) return;
    for (const [index, value] of list.entries()) {
      const input = record(value);
      const id = messageId(input) ?? `${field}-${index}`;
      if (input?.status !== undefined && typeof input.status !== 'string') return;
      // Only the decoded stream proves that the delivery envelope and the user input
      // are separate identities. Explicit provider lists must still agree on every alias.
      const row = verifiedEnvelopes && input ? { ...input, envelopeId: undefined } : input;
      if (seen.has(id) || !identifiableQueueRow(row, id, nativeSessionId) || inactiveIds.has(id)) promptQueueComplete = false;
      seen.add(id);
      if (typeof input?.status === 'string' && NON_PENDING_STEP_STATUSES.has(input.status)) {
        inactiveIds.add(id);
        continue;
      }
      const content = queuedContent(value);
      if (!content) return;
      if (!entries.has(id)) entries.set(id, { id, ...content });
    }
  }
  for (const step of pendingSteps) if (!entries.has(step.id)) entries.set(step.id, step);
  for (const id of inactiveIds) entries.delete(id);
  if (!hasQueueList && !entries.size) return;
  return { entries: [...entries.values()], complete: hasQueueList, promptQueueComplete };
}

interface QueueRead {
  workspaceUri?: string;
  sessionId: string;
  nativeSessionId: string;
  canRead(): boolean;
  daemons: readonly AntigravityDaemonRef[];
  fetchFn: typeof fetch;
}

export function antigravityOrigin(daemon: AntigravityDaemonRef) {
  try {
    const endpoint = new URL(`http://${daemon.lsAddress}`);
    if (['localhost', '127.0.0.1'].includes(endpoint.hostname) && !endpoint.username && !endpoint.password
      && endpoint.pathname === '/' && !endpoint.search && !endpoint.hash) return endpoint.origin;
  } catch { /* Invalid local endpoint. */ }
  return undefined;
}

const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const antigravityDaemonKey = (daemon: AntigravityDaemonRef) => digest([daemon.lsAddress, daemon.csrfToken]);
const service = '/exa.language_server_pb.LanguageServerService/';
function post(options: QueueRead, daemon: AntigravityDaemonRef, method: string, body: unknown) {
  return options.fetchFn(antigravityOrigin(daemon)! + service + method, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': daemon.csrfToken },
    body: JSON.stringify(body), signal: AbortSignal.timeout(method === 'GetCascadeTrajectory' ? 1500 : 5000),
  });
}

async function readTrajectory(options: QueueRead, daemon: AntigravityDaemonRef) {
  if (!options.canRead() || !antigravityOrigin(daemon)) return;
  try {
    const response = await post(options, daemon, 'GetCascadeTrajectory', { cascadeId: options.nativeSessionId });
    if (!response.ok || response.redirected || !options.canRead()) return;
    const payload = record(await response.json());
    if (options.canRead() && matchingTrajectory(payload, options.nativeSessionId)) return payload;
  } catch { /* No verified trajectory. */ }
  return undefined;
}

/** With Desktop and IDE running, use the model catalog from the matching conversation. */
export async function antigravityQueueOwner(options: QueueRead) {
  for (const daemon of options.daemons) {
    if (!options.canRead()) return;
    if (await readTrajectory(options, daemon)) return daemon;
  }
  return undefined;
}

// Streaming daemons publish pending input separately from the historical steps.
// Only a complete snapshot for this exact conversation and trajectory grants writes.
async function withPendingInputs(
  options: QueueRead, daemon: AntigravityDaemonRef, payload: Record<string, unknown>, readGoal = false, attestQueue: boolean | 'receipt' = false,
): Promise<{ payload: Record<string, unknown>; goal?: ObservedCodexNativeGoal; attestedMessages?: Record<string, unknown>[]; streamQueueAttested?: boolean }> {
  const trajectory = matchingTrajectory(payload, options.nativeSessionId);
  const origin = antigravityOrigin(daemon);
  if (!origin || !trajectory || typeof trajectory.trajectoryId !== 'string' || !trajectory.trajectoryId.trim()) return { payload };
  const metadata = record(trajectory.metadata);
  const uris = metadata?.workspaceUris;
  // A matching conversation cannot override contradictory workspace evidence.
  if (trajectory.metadata !== undefined && !metadata || options.workspaceUri && uris !== undefined
    && (!Array.isArray(uris) || uris.length !== 1 || uris[0] !== options.workspaceUri)) readGoal = false;
  const explicit = trajectory.queuedMessages !== undefined || trajectory.queuedUserInputs !== undefined;
  if (explicit && !readGoal && !attestQueue) return { payload };
  const update = await readPendingAgentMessages({
    origin, conversationId: options.nativeSessionId, trajectoryId: trajectory.trajectoryId, goalOnly: explicit && !attestQueue,
    waitForGoal: readGoal, attestQueue: attestQueue || (!explicit && readGoal),
    csrfToken: daemon.csrfToken, fetchFn: options.fetchFn, canRead: options.canRead,
  });
  if (!update || !options.canRead()) return { payload };
  const inputs = !explicit && update.messages ? antigravityPendingInputs(update.messages) : undefined;
  // A stream transition to idle invalidates a previous running grant.
  const status = payload.status === RUNNING ? update.status ?? payload.status : payload.status;
  return {
    payload: { ...payload, status, ...(inputs ? { trajectory: { ...trajectory, queuedMessages: inputs } } : {}) },
    goal: readGoal ? update.goal : undefined,
    attestedMessages: update.attestedMessages,
    ...(inputs ? { streamQueueAttested: !!update.attestedMessages && inputs.length === update.attestedMessages.length
      && inputs.length === antigravityRemovalTargets(update.attestedMessages, options.nativeSessionId).length
      && historyExcludes(payload, inputs.flatMap(input => [input.id, String(input.envelopeId)])) } : {}),
  };
}

async function inspect(options: QueueRead, readGoal = true, attestQueue = false) {
  for (const daemon of options.daemons) {
    if (!options.canRead()) break;
    const initial = await readTrajectory(options, daemon);
    if (!initial) continue;
    const { payload, goal, attestedMessages, streamQueueAttested } = await withPendingInputs(options, daemon, initial, readGoal, attestQueue);
    if (!options.canRead()) return;
    const projection = collectRawQueuedEntries(payload, options.nativeSessionId, streamQueueAttested);
    if (projection || goal) return {
      daemon, payload, goal, attestedMessages, streamQueueAttested, entries: projection?.entries ?? [], complete: projection?.complete ?? false,
      promptQueueComplete: projection?.promptQueueComplete === true && streamQueueAttested !== false
        && (!attestedMessages || streamQueueAttested !== undefined || agreesWithStream(payload, options.nativeSessionId, attestedMessages))
        && !conflictingQueueWorkspace(payload, options.workspaceUri),
      queueUnavailable: !projection,
    };
  }
  return undefined;
}
type Projection = NonNullable<Awaited<ReturnType<typeof inspect>>>;

export async function readAntigravityNativeQueue(options: QueueRead): Promise<ObservedCodexNativeQueueStatus> {
  return project(options, await inspect(options));
}

function project(options: QueueRead, source?: Projection): ObservedCodexNativeQueueStatus {
  if (!source || !options.canRead()) return { sessionId: options.sessionId, state: 'unavailable', items: [] };
  const rawEntries = source.entries;

  let remainingBytes = MAX_TOTAL_BYTES;
  let truncated = false;
  const items: ObservedCodexNativeQueueItem[] = [];
  for (const entry of rawEntries.slice(0, MAX_ITEMS)) {
    if (remainingBytes <= 0) {
      truncated = true;
      break;
    }
    const clipped = clipText(entry.text, remainingBytes);
    remainingBytes -= clipped.bytes;
    if (clipped.truncated) truncated = true;
    items.push({
      id: entry.id,
      text: clipped.text,
      nonTextItems: entry.nonTextItems,
      ...(clipped.truncated ? { truncated: true } : {}),
    });
  }
  if (rawEntries.length > items.length) truncated = true;

  return {
    sessionId: options.sessionId,
    threadId: options.nativeSessionId,
    state: 'ready',
    items,
    observedAt: new Date().toISOString(),
    ...(source.goal ? { goal: source.goal } : {}),
    ...(source.queueUnavailable ? { queueUnavailable: true } : {}),
    ...(source.promptQueueComplete && !truncated ? { antigravityQueueComplete: true } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

interface DeliveryScope extends QueueRead {
  boundary: string;
  model?: { modelId: string; planModel?: string; revision: number; daemonKey: string };
  canSend(): boolean;
  /** Set only by a prepared Team append request. */
  promptSyncContinuity?: string;
}

function sourceBinding(payload: Record<string, unknown>, scope: DeliveryScope) {
  const trajectory = matchingTrajectory(payload, scope.nativeSessionId);
  if (!trajectory) return;
  const metadata = record(trajectory.metadata), uris = metadata?.workspaceUris;
  if (trajectory.metadata !== undefined && !metadata || trajectory.trajectoryId !== undefined
    && (typeof trajectory.trajectoryId !== 'string' || !trajectory.trajectoryId)
    || scope.workspaceUri !== undefined && uris === undefined
    || uris !== undefined && (!Array.isArray(uris) || uris.length > 1 || uris[0] !== scope.workspaceUri)) return;
  return digest([trajectory.trajectoryId, uris]);
}

function promptSyncContinuity(scope: DeliveryScope, daemon: AntigravityDaemonRef, payload: Record<string, unknown>) {
  const binding = sourceBinding(payload, scope);
  const trajectory = matchingTrajectory(payload, scope.nativeSessionId);
  if (!binding || !scope.workspaceUri || !scope.boundary || !scope.model?.planModel
    || typeof trajectory?.trajectoryId !== 'string' || !trajectory.trajectoryId.trim()) return;
  return digest([scope.sessionId, scope.nativeSessionId, scope.boundary, scope.workspaceUri, antigravityDaemonKey(daemon), binding, scope.model]);
}

/** A second, explicit provider list must agree with the stream before a destructive action or its confirmation. */
function agreesWithStream(payload: Record<string, unknown>, session: string, messages: Record<string, unknown>[]) {
  const trajectory = matchingTrajectory(payload, session);
  if (!trajectory) return false;
  if (trajectory.queuedMessages === undefined && trajectory.queuedUserInputs === undefined) return true;
  const inputs = antigravityPendingInputs(messages);
  if (!inputs) return false;
  const entries = collectRawQueuedEntries(payload, session);
  const stream = collectRawQueuedEntries({ ...payload, trajectory: { ...trajectory, queuedUserInputs: undefined, queuedMessages: inputs } }, session);
  return !!entries && !!stream && digest(entries.entries) === digest(stream.entries);
}

function historyExcludes(payload: Record<string, unknown>, ids: readonly string[]) {
  const steps = record(payload.trajectory)?.steps;
  return steps === undefined || Array.isArray(steps) && steps.every(value => {
    const step = record(value);
    if (!step || typeof step.type !== 'string') return false;
    return [step, record(step.userInput), record(step.metadata)].every(part =>
      ['id', 'messageId', 'clientMessageId', 'envelopeId'].every(key => ids.every(id => part?.[key] !== id)));
  });
}

type RemovalReview = { fingerprint: string; nonce: string };

function receiptEvidence(payload: Record<string, unknown>, operationId: string, text: string) {
  const trajectory = record(payload.trajectory);
  const result: boolean[] = [];
  const check = (input: unknown, status?: unknown) => {
    const value = record(input);
    if (!value || value.clientMessageId !== operationId) return;
    const content = queuedContent(value);
    result.push(content?.text === text.trim() && !content.nonTextItems
      && [status, value.status].every(state => state === undefined || typeof state === 'string'
        && (QUEUED_STEP_STATUSES.has(state) || ['CORTEX_STEP_STATUS_RUNNING', 'CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_COMPLETED'].includes(state))));
  };
  for (const field of [trajectory?.queuedMessages, trajectory?.queuedUserInputs]) {
    if (Array.isArray(field)) for (const entry of field) check(entry);
  }
  if (Array.isArray(trajectory?.steps)) for (const step of trajectory.steps) {
    const value = record(step);
    if (value?.type === 'CORTEX_STEP_TYPE_USER_INPUT') check(value.userInput, value.status);
  }
  return result.length ? result.every(Boolean) : undefined;
}

const RECEIPT_ROW_FIELDS = new Set(['id', 'messageId', 'clientMessageId', 'envelopeId', 'status', 'recipient',
  'deliveryStrategy', 'hideFromUser', 'truncated', 'text', 'userResponse', 'items', 'media', 'images', 'fileComments',
  'fileDiffComments', 'artifactComments', 'sideChannels']);

function queuedRows(trajectory: Record<string, unknown> | undefined) {
  return [trajectory?.queuedMessages, trajectory?.queuedUserInputs]
    .flatMap(list => Array.isArray(list) ? list : []).map(record);
}

function queueAliases(row?: Record<string, unknown>) {
  return [row?.id, row?.messageId, row?.clientMessageId, row?.envelopeId].filter(id => id !== undefined);
}

function identifiableQueueRow(row: Record<string, unknown> | undefined, id: string, session: string) {
  if (!row || !validAntigravityQueueId(id) || /^(?:queuedMessages|queuedUserInputs|step)-\d+$/.test(id)
    || !queueAliases(row).length || queueAliases(row).some(alias => alias !== id)
    || Object.keys(row).some(key => !RECEIPT_ROW_FIELDS.has(key))
    || (row.status !== undefined && !QUEUED_STEP_STATUSES.has(String(row.status)) && !NON_PENDING_STEP_STATUSES.has(String(row.status)))
    || (row.recipient !== undefined && row.recipient !== session)
    || (row.deliveryStrategy !== undefined && row.deliveryStrategy !== 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE')
    || (row.hideFromUser !== undefined && row.hideFromUser !== false)
    || (row.truncated !== undefined && row.truncated !== false)) return false;
  const content = queuedContent(row);
  const alternatives = [row.text, row.userResponse];
  return !!content && alternatives.every(text => text === undefined || text === '' || (
    typeof text === 'string' && text.trim() === content.text));
}

function conflictingQueueWorkspace(payload: Record<string, unknown>, workspaceUri?: string) {
  const trajectory = record(payload.trajectory), metadata = record(trajectory?.metadata);
  const uris = metadata?.workspaceUris;
  return (trajectory?.metadata !== undefined && !metadata) || (uris !== undefined && (
    !Array.isArray(uris) || uris.length > 1 || (workspaceUri !== undefined && uris[0] !== workspaceUri)));
}

/** Delivery may be confirmed by history, but only an identified pending row can be linked. */
function pendingReceiptRow(payload: Record<string, unknown>, nativeSessionId: string, operationId: string, text: string,
  fromStream: boolean) {
  if (payload.status !== RUNNING) return;
  const rows = queuedRows(record(payload.trajectory));
  const tagged = rows.filter(row => row?.clientMessageId === operationId);
  const [row] = tagged;
  if (!row || tagged.length !== 1 || Object.keys(row).some(key => !RECEIPT_ROW_FIELDS.has(key))
    || !fromStream && row.envelopeId !== undefined
    || row.status !== undefined && (typeof row.status !== 'string' || !QUEUED_STEP_STATUSES.has(row.status))
    || row.recipient !== undefined && row.recipient !== nativeSessionId
    || row.deliveryStrategy !== undefined && row.deliveryStrategy !== 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE'
    || row.hideFromUser !== undefined && row.hideFromUser !== false
    || row.truncated !== undefined && row.truncated !== false
    || row.id !== undefined && row.messageId !== undefined && row.id !== row.messageId) return;
  const content = queuedContent(row);
  if (!content || content.text !== text || content.nonTextItems) return;
  const parts = Array.isArray(row.items) ? row.items.map(record) : [];
  if (parts.some(part => !part || Object.keys(part).length !== 1 || typeof part.text !== 'string')
    || [parts.map(part => part?.text).join('\n'), row.text, row.userResponse]
      .some(value => value !== undefined && value !== '' && value !== text)) return;

  const itemId = messageId(row);
  const ids = queueAliases(row);
  if (!itemId || !ids.every(validAntigravityQueueId)) return;
  const hasAlias = (other?: Record<string, unknown>) => queueAliases(other).some(id => ids.some(alias => alias === id));
  if (rows.some(other => other !== row && hasAlias(other)) || !historyExcludes(payload, ids)) return;
  return { itemId, envelopeId: row.envelopeId, ids };
}

function pendingReceiptItem(scope: DeliveryScope, before: Projection, payload: Record<string, unknown>,
  operationId: string, text: string, stream?: Awaited<ReturnType<typeof withPendingInputs>>) {
  const { nativeSessionId } = scope;
  if (stream && !stream.attestedMessages) return;
  const pending = pendingReceiptRow(payload, nativeSessionId, operationId, text, !!stream);
  if (!pending) return;
  const { itemId, envelopeId, ids } = pending;
  if (before.entries.some(item => ids.includes(item.id))
    || queuedRows(record(before.payload.trajectory)).some(row => queueAliases(row).some(id => ids.some(alias => alias === id)))
    || !historyExcludes(before.payload, ids)) return;
  if (stream?.attestedMessages && !antigravityRemovalTargets(stream.attestedMessages, nativeSessionId).some(target =>
    target.itemId === itemId && target.messageId === envelopeId && target.text === text)) return;

  const projected = collectRawQueuedEntries(payload, nativeSessionId);
  if (!projected?.complete) return;
  const snapshot = project(scope, { ...before, ...projected, payload });
  if (!snapshot.truncated && snapshot.items.some(item => item.id === itemId && item.text === text && !item.nonTextItems)) return itemId;
}

/** Explicit native sends never fall through to the cooperative mailbox or the editable Extalia outbox. */
export class AntigravityNativeQueue {
  private readonly epoch = randomUUID();
  private readonly used = new Set<string>();
  private readonly sending = new Set<string>();
  private readonly generations = new Map<string, number>();
  private readonly removalReviews = new Map<string, RemovalReview>();

  get isBusy() { return this.sending.size > 0; }
  busy(id: string) { return this.sending.has(id); }

  private grant(scope: DeliveryScope, source: Projection, snapshot: ObservedCodexNativeQueueStatus) {
    const { model, sessionId } = scope;
    const trajectory = record(source.payload.trajectory);
    const binding = sourceBinding(source.payload, scope);
    if (!binding || !model?.planModel || model.daemonKey !== antigravityDaemonKey(source.daemon)
      || source.payload.status !== RUNNING
      || !source.complete
      || snapshot.state !== 'ready' || snapshot.truncated || snapshot.items.length >= MAX_ITEMS
      || !scope.canRead() || !scope.canSend()) return;
    if (scope.promptSyncContinuity !== undefined && (!snapshot.antigravityQueueComplete
      || promptSyncContinuity(scope, source.daemon, source.payload) !== scope.promptSyncContinuity)) return;
    const revision = digest([this.epoch, this.generations.get(sessionId), sessionId, scope.nativeSessionId, scope.boundary,
      binding, model, trajectory?.queuedMessages, trajectory?.queuedUserInputs, source.entries]);
    return { revision, model: model.modelId };
  }

  private removalEvidence(scope: DeliveryScope, source: Projection, snapshot: ObservedCodexNativeQueueStatus) {
    const { sessionId, nativeSessionId, workspaceUri, boundary } = scope;
    const { daemon, payload, attestedMessages } = source;
    const binding = sourceBinding(payload, scope);
    if (!workspaceUri || !boundary || !binding || !attestedMessages || payload.status !== RUNNING
      || !source.complete || snapshot.state !== 'ready' || snapshot.truncated || !scope.canRead() || !scope.canSend()) return;
    if (!agreesWithStream(payload, nativeSessionId, attestedMessages)) return;
    const targets = antigravityRemovalTargets(attestedMessages, nativeSessionId).filter(target =>
      snapshot.items.some(item => item.id === target.itemId && item.text === target.text && !item.nonTextItems && !item.truncated)
      && historyExcludes(payload, [target.itemId, target.messageId]));
    if (!targets.length) return;
    const fingerprint = digest([this.epoch, this.generations.get(sessionId), sessionId, nativeSessionId, boundary,
      antigravityDaemonKey(daemon), binding, source.entries, attestedMessages]);
    return { fingerprint, targets, attestedMessages };
  }

  private spend(scope: DeliveryScope, operationId: string) {
    const { sessionId } = scope;
    if (this.used.size >= 4096) this.used.delete(this.used.values().next().value!);
    this.used.add(operationId);
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1);
    this.removalReviews.delete(sessionId);
  }

  async status(scope: DeliveryScope) {
    return (await this.inspectStatus(scope)).snapshot;
  }

  private async inspectStatus(scope: DeliveryScope) {
    const { sessionId } = scope;
    const generation = this.generations.get(sessionId);
    const source = await inspect(scope, true, !this.busy(sessionId) && scope.canRead() && scope.canSend());
    const snapshot = project(scope, source);
    if (this.busy(sessionId) || this.generations.get(sessionId) !== generation) {
      delete snapshot.antigravityQueueComplete;
      return { snapshot };
    }
    const grant = source && this.grant(scope, source, snapshot);
    if (grant) snapshot.antigravityEnqueue = grant;
    const continuity = source && grant && snapshot.antigravityQueueComplete && promptSyncContinuity(scope, source.daemon, source.payload);
    const evidence = source && this.removalEvidence(scope, source, snapshot);
    if (!evidence) {
      this.removalReviews.delete(sessionId);
      return { snapshot, continuity };
    }
    let review = this.removalReviews.get(sessionId);
    if (review?.fingerprint !== evidence.fingerprint) {
      review = { fingerprint: evidence.fingerprint, nonce: randomUUID() };
      this.removalReviews.set(sessionId, review);
    }
    for (const item of snapshot.items) {
      if (evidence.targets.some(target => target.itemId === item.id)) {
        item.antigravityRemoval = { revision: digest([review.nonce, item.id]) };
      }
    }
    return { snapshot, continuity };
  }

  /** Keep the initial workspace, trajectory, daemon and selected model across successive grants. */
  async prepareTeamPromptSync(scope: DeliveryScope, target: TeamHandoffTarget, revision: string, requestCurrent: () => boolean) {
    const { sessionId, nativeSessionId, model } = scope;
    if (!validTeamHandoffTarget(target) || target.sourceId !== 'antigravity' || target.sessionId !== sessionId
      || target.threadId !== nativeSessionId || target.model !== model?.modelId) return;
    let revoked = false;
    const current = () => {
      revoked ||= !requestCurrent() || !scope.canRead() || !scope.canSend() || model !== scope.model;
      return !revoked;
    };
    if (!current()) return;
    const { snapshot, continuity } = await this.inspectStatus({ ...scope, canRead: current, canSend: current });
    if (!current() || !continuity || snapshot.antigravityEnqueue?.revision !== revision) return;
    const destination = { ...target };
    let first = true, sending = false;
    return async (goal: string, nextRevision: string, rowCurrent: () => boolean, operationId: string) => {
      if (!current() || !rowCurrent() || sending || typeof operationId !== 'string' || !OPERATION_ID.test(operationId)
        || first && nextRevision !== revision) return 'changed' as const;
      first = false;
      sending = true;
      let nativeItemId: string | undefined;
      const active = () => {
        revoked ||= !rowCurrent();
        return current();
      };
      const checked = { ...scope, promptSyncContinuity: continuity };
      try {
        const result = await this.handoff(checked, destination, goal, nextRevision, active, id => { nativeItemId = id; }, operationId);
        if (result === 'confirmed' && nativeItemId && active()) return { outcome: 'confirmed', nativeItemId } as const;
        revoked = true;
        return result === 'changed' ? result : 'unknown' as const;
      } catch {
        revoked = true;
        return 'unknown' as const;
      } finally { sending = false; }
    };
  }

  async handoff(scope: DeliveryScope, target: TeamHandoffTarget, goal: string, revision: string,
    current: () => boolean, onPending?: (itemId: string) => void,
    operationId: string = randomUUID()): Promise<'confirmed' | 'changed' | 'unknown'> {
    if (!validTeamHandoffTarget(target) || target.sourceId !== 'antigravity' || typeof operationId !== 'string'
      || !OPERATION_ID.test(operationId) || !current()
      || target.sessionId !== scope.sessionId || target.threadId !== scope.nativeSessionId) return 'changed';
    const checked = { ...scope, canRead: () => current() && scope.canRead(), canSend: () => current() && scope.canSend() };
    if (!checked.canSend()) return 'changed';
    const grant = teamHandoffGrant(goal, 'antigravity', await this.status(checked));
    if (!current() || !grant || grant.revision !== revision || grant.target.model !== target.model
      || grant.target.sessionId !== target.sessionId || grant.target.threadId !== target.threadId) return 'changed';
    let pendingItem: string | undefined;
    const receipt = await this.enqueue(checked, { operationId, revision, text: goal },
      onPending && (itemId => { pendingItem = itemId; }));
    if (!current() || receipt.sessionId !== target.sessionId || receipt.threadId !== target.threadId
      || receipt.operationId !== operationId) return 'unknown';
    if (receipt.outcome === 'confirmed' && pendingItem && checked.canRead() && checked.canSend()) {
      try { onPending?.(pendingItem); } catch { /* The receipt still confirms delivery. */ }
    }
    return receipt.outcome;
  }

  /** Confirm a previously sent Team prompt against its exact native pending identity. */
  async pendingTeamHandoff(scope: DeliveryScope, target: TeamHandoffTarget, goal: string, operationId: string,
    current: () => boolean): Promise<string | undefined> {
    const { sessionId, nativeSessionId, model } = scope;
    if (!validTeamHandoffTarget(target) || target.sourceId !== 'antigravity' || target.sessionId !== sessionId
      || target.threadId !== nativeSessionId || !model?.planModel || target.model !== model.modelId
      || typeof operationId !== 'string' || !OPERATION_ID.test(operationId) || !validTeamHandoffText(goal)
      || !scope.boundary) return;
    const generation = this.generations.get(sessionId);
    let authorized = true;
    const readable = () => {
      authorized &&= current() && scope.canRead() && scope.canSend() && !this.busy(sessionId)
        && this.generations.get(sessionId) === generation;
      return authorized;
    };
    if (!readable()) return;
    const checked = { ...scope, canRead: readable };
    const source = await inspect(checked, false, true);
    if (!source?.complete || source.streamQueueAttested === false || !readable()
      || model.daemonKey !== antigravityDaemonKey(source.daemon) || !sourceBinding(source.payload, checked)) return;
    const { payload, attestedMessages } = source;
    const trajectoryId = record(payload.trajectory)?.trajectoryId;
    if (typeof trajectoryId !== 'string' || !trajectoryId.trim()) return;
    const pending = pendingReceiptRow(payload, nativeSessionId, operationId, goal, source.streamQueueAttested === true);
    if (!pending) return;
    if (attestedMessages) {
      const envelope = antigravityRemovalTargets(attestedMessages, nativeSessionId)
        .find(row => row.itemId === pending.itemId && row.text === goal);
      if (!envelope || pending.ids.some(id => id !== pending.itemId && id !== envelope.messageId)
        || !historyExcludes(payload, [envelope.messageId]) || !agreesWithStream(payload, nativeSessionId, attestedMessages)) return;
    }
    const { items, truncated } = project(checked, source);
    if (!truncated && items.some(item => item.id === pending.itemId && item.text === goal && item.nonTextItems === 0)
      && readable()) return pending.itemId;
  }

  async withdrawLinked(scope: DeliveryScope, source: TeamSourceLink, original: string, revision: string,
    current: () => boolean): Promise<'confirmed' | 'changed' | 'unknown'> {
    if (!validTeamSourceLink(source) || source.sourceId !== 'antigravity' || !source.itemId
      || source.sessionId !== scope.sessionId || source.threadId !== scope.nativeSessionId || !current()) return 'changed';
    const checked = { ...scope, canRead: () => current() && scope.canRead(), canSend: () => current() && scope.canSend() };
    if (!checked.canSend()) return 'changed';
    const before = await this.status(checked);
    const grant = withdrawableTeamSource({ source, goal: original }, before);
    if (!current() || !grant || grant.revision !== revision) return 'changed';
    // remove() rechecks the original envelope and verifies both native
    // queue projections and consumption history before acknowledging it.
    const operationId = randomUUID();
    const receipt = await this.remove(checked, { operationId, itemId: source.itemId, revision });
    return current() && receipt.sessionId === source.sessionId && receipt.threadId === source.threadId
      && receipt.operationId === operationId ? receipt.outcome : 'unknown';
  }

  async remove(scope: DeliveryScope, input: AntigravityQueueRemoval): Promise<AntigravityQueueReceipt> {
    const { sessionId, nativeSessionId: threadId } = scope;
    const operationId = input?.operationId;
    const reply = (outcome: AntigravityQueueReceipt['outcome']) => ({ sessionId, threadId, operationId, outcome });
    if (!input || typeof operationId !== 'string' || !OPERATION_ID.test(operationId)
      || Object.keys(input).sort().join(',') !== 'itemId,operationId,revision'
      || typeof input.revision !== 'string' || !validAntigravityQueueId(input.itemId)) return reply('changed');
    if (this.used.has(operationId) || this.busy(sessionId)) return reply('unknown');
    const review = this.removalReviews.get(sessionId);
    const { itemId, revision } = input;
    if (!review || digest([review.nonce, itemId]) !== revision) return reply('changed');
    this.removalReviews.delete(sessionId);
    let revoked = false;
    const current = () => {
      revoked ||= !scope.canRead() || !scope.canSend();
      return !revoked;
    };
    if (!current()) return reply('changed');

    this.sending.add(sessionId);
    const checked = { ...scope, canRead: current, canSend: current };
    try {
      const source = await inspect(checked, false, true);
      const evidence = source && this.removalEvidence(checked, source, project(checked, source));
      const target = evidence?.targets.find(item => item.itemId === itemId);
      if (!source || !evidence || evidence.fingerprint !== review.fingerprint || !target || !current()) return reply('changed');
      if (this.used.has(operationId)) return reply('unknown');

      this.spend(scope, operationId);
      const { daemon, payload } = source;
      const { messageId, recipient, index } = target;
      try {
        const response = await post(checked, daemon, 'DeleteAgentMessage', { messageId, recipient });
        if (!response.ok || response.redirected) {
          void response.body?.cancel().catch(() => {});
          return reply('unknown');
        }
        const body = (await response.text()).trim();
        if (body && !/^\{\s*\}$/.test(body)) return reply('unknown');
        if (!current()) return reply('unknown');

        const binding = sourceBinding(payload, checked);
        const sameCascade = (value: Record<string, unknown>) =>
          value.status === RUNNING && sourceBinding(value, checked) === binding && historyExcludes(value, [itemId, messageId]);
        const beforeStream = await readTrajectory(checked, daemon);
        if (!beforeStream || !sameCascade(beforeStream) || !current()) return reply('unknown');
        const after = await withPendingInputs(checked, daemon, beforeStream, false, true);
        const expected = evidence.attestedMessages.filter((_, position) => position !== index);
        if (!after.attestedMessages || !sameCascade(after.payload) || !agreesWithStream(beforeStream, threadId, expected)
          || digest(after.attestedMessages) !== digest(expected) || !current()) return reply('unknown');
        // A queue item can be consumed between the trajectory read and the stream snapshot.
        const afterStream = await readTrajectory(checked, daemon);
        return reply(afterStream && sameCascade(afterStream) && agreesWithStream(afterStream, threadId, expected) && current() ? 'confirmed' : 'unknown');
      } catch {
        return reply('unknown');
      }
    } finally { this.sending.delete(sessionId); }
  }

  private async modelAvailable(scope: DeliveryScope) {
    const model = scope.model;
    const daemon = scope.daemons.find(item => antigravityDaemonKey(item) === model?.daemonKey);
    if (!model || !daemon || !antigravityOrigin(daemon)) return false;
    try {
      const response = await post(scope, daemon, 'GetCascadeModelConfigData', {});
      if (!response.ok || response.redirected) return false;
      const configs = record(await response.json())?.clientModelConfigs;
      if (!Array.isArray(configs)) return false;
      const catalog = buildAntigravityModelCatalog({ clientModelConfigs: configs });
      return catalog.variants.some(item => item.modelId === model.modelId && item.planModel === model.planModel);
    } catch { return false; }
  }

  async enqueue(scope: DeliveryScope, input: AntigravityQueueSubmission, onPending?: (itemId: string) => void): Promise<AntigravityQueueReceipt> {
    const { sessionId, nativeSessionId: threadId } = scope;
    const operationId = input?.operationId;
    const reply = (outcome: AntigravityQueueReceipt['outcome']) => ({ sessionId, threadId, operationId, outcome });
    if (!input || typeof operationId !== 'string' || !OPERATION_ID.test(operationId)
      || Object.keys(input).sort().join(',') !== 'operationId,revision,text'
      || typeof input.text !== 'string' || !input.text.trim() || input.text.length > MAX_TEXT_CHARS || Buffer.byteLength(input.text) > 16 * 1024
      || /\0|^\s*[/!]|\[\s*attached\s+file\s*:/iu.test(input.text)) return reply('changed');
    const { text, revision } = input;
    if (this.used.has(operationId) || this.busy(sessionId)) return reply('unknown');
    if (!scope.canRead() || !scope.canSend() || !scope.model?.planModel || typeof revision !== 'string') return reply('changed');
    this.sending.add(sessionId);
    try {
      if (!await this.modelAvailable(scope) || !scope.canSend()) return reply('changed');
      const source = await inspect(scope, false, scope.promptSyncContinuity !== undefined);
      if (!source || this.grant(scope, source, project(scope, source))?.revision !== revision) return reply('changed');
      if (this.used.has(operationId) || receiptEvidence(source.payload, operationId, text) !== undefined) return reply('unknown');
      // Old grants are one-shot even after their operation IDs leave this bounded cache.
      this.spend(scope, operationId);
      try {
        const response = await post(scope, source.daemon, 'SendUserCascadeMessage', {
          cascadeId: threadId, clientMessageId: operationId, items: [{ text }],
          cascadeConfig: { plannerConfig: { planModel: scope.model.planModel } },
          deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
          messageOrigin: 'AGENT_MESSAGE_ORIGIN_SDK_EXECUTABLE', metadata: {},
        });
        await response.body?.cancel().catch(() => undefined);
      } catch { /* A lost response still requires readback. Never resubmit. */ }
      if (scope.promptSyncContinuity !== undefined && (!scope.canRead() || !scope.canSend() || !await this.modelAvailable(scope))) return reply('unknown');
      for (const wait of [0, 175, 425]) {
        if (wait) await delay(wait);
        if (!scope.canRead() || !scope.canSend()) break;
        const after = await readTrajectory(scope, source.daemon);
        if (!after || !scope.canRead() || !scope.canSend()) break;
        if (sourceBinding(after, scope) !== sourceBinding(source.payload, scope)) break;
        if (scope.promptSyncContinuity !== undefined && promptSyncContinuity(scope, source.daemon, after) !== scope.promptSyncContinuity) break;
        let matches = receiptEvidence(after, operationId, text);
        let stream: Awaited<ReturnType<typeof withPendingInputs>> | undefined;
        if (matches === undefined) {
          const trajectory = record(after.trajectory);
          const attest = !!onPending && trajectory?.queuedMessages === undefined && trajectory?.queuedUserInputs === undefined;
          stream = await withPendingInputs(scope, source.daemon, after, false, attest ? 'receipt' : false);
          matches = receiptEvidence(stream.payload, operationId, text);
        }
        if (!scope.canRead() || !scope.canSend()) break;
        if (matches !== undefined) {
          if (matches && onPending) {
            const itemId = pendingReceiptItem(scope, source, stream?.payload ?? after, operationId, text, stream);
            if (itemId && scope.canRead() && scope.canSend()) onPending(itemId);
          }
          return reply(matches ? 'confirmed' : 'unknown');
        }
      }
      return reply('unknown');
    } finally { this.sending.delete(sessionId); }
  }
}
