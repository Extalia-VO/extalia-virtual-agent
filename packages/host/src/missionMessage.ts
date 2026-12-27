/** Host-only bounded addressed Mission message validation and route authority checks. */
import { parseManagedDispatchIntent, type ManagedDispatchIntent } from '@extalia/protocol';
import type { ManagedDispatchReceipt } from './managedDispatchLedger.js';

export const MISSION_MESSAGE_KINDS = ['assignment', 'question', 'answer', 'review'] as const;
export type MissionMessageKind = (typeof MISSION_MESSAGE_KINDS)[number];
export type MissionParseResult<T> = { ok: true; value: T } | { ok: false; error: string };
export interface MissionMessage {
  readonly messageId: string; readonly projectId: string; readonly missionGeneration: number;
  readonly kind: MissionMessageKind; readonly senderSessionId: string; readonly recipientSessionId: string;
  readonly deadlineAtMs: number; readonly parentMessageId?: string;
}
export interface MissionPeerRoute { readonly senderSessionId: string; readonly recipientSessionId: string; }
export interface MissionBudgetReservation {
  readonly messageId: string; readonly state: 'reserved';
  readonly remainingTurns: number; readonly remainingTimeMs: number; readonly remainingCostMicrousd: number;
}
export interface MissionLoopGuard { readonly unresolvedQuestionCount: number; readonly maxUnresolvedQuestions: number; readonly paused?: boolean; }
export interface MissionParentQuestion { readonly intent: ManagedDispatchIntent; readonly message: MissionMessage; readonly open: boolean; }
export interface MissionRouteAuthority {
  readonly grantId: string; readonly profileId: string; readonly workspaceId: string;
  readonly projectId: string; readonly missionId: string; readonly currentMissionGeneration: number;
  readonly supervisorSessionId: string; readonly memberSessionIds: readonly string[];
  readonly approvedPeerRoutes?: readonly MissionPeerRoute[]; readonly budget: MissionBudgetReservation;
  readonly sourceAccessGranted: boolean; readonly loopGuard: MissionLoopGuard; readonly parent?: MissionParentQuestion;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_ROUTES = 1_024;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);
const fail = (error: string): MissionParseResult<never> => ({ ok: false, error });

/** Copy own enumerable data properties for a closed key set without invoking getters. */
export function readOwnRecord(raw: unknown, allowed: readonly string[]): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) return undefined;
  const set = new Set(allowed), out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(raw)) {
    const desc = typeof key === 'string' && set.has(key) ? Object.getOwnPropertyDescriptor(raw, key) : undefined;
    if (!desc?.enumerable || !('value' in desc)) return undefined;
    out[key as string] = desc.value;
  }
  return out;
}
function readOwnArray(raw: unknown): unknown[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_ROUTES || Reflect.ownKeys(raw).length !== raw.length + 1) return undefined;
  const out: unknown[] = [];
  for (let i = 0; i < raw.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(raw, i);
    if (!desc?.enumerable || !('value' in desc)) return undefined;
    out.push(desc.value);
  }
  return out;
}

export function parseMissionMessage(raw: unknown): MissionParseResult<MissionMessage> {
  const d = readOwnRecord(raw, ['messageId', 'projectId', 'missionGeneration', 'kind', 'senderSessionId', 'recipientSessionId', 'deadlineAtMs', 'parentMessageId']);
  if (!d) return fail('Expected a plain closed mission message object.');
  const kind = d.kind, parent = d.parentMessageId;
  if (!isUuid(d.messageId) || !isUuid(d.projectId) || !isPosInt(d.missionGeneration)
    || typeof kind !== 'string' || !(MISSION_MESSAGE_KINDS as readonly string[]).includes(kind)
    || !isUuid(d.senderSessionId) || !isUuid(d.recipientSessionId) || d.senderSessionId === d.recipientSessionId
    || !isPosInt(d.deadlineAtMs)) return fail('Invalid mission message fields.');
  if (kind === 'answer') {
    if (!isUuid(parent) || parent === d.messageId) return fail('Answer requires valid parentMessageId.');
  } else if (parent !== undefined) return fail('parentMessageId is only allowed for answers.');
  return { ok: true, value: Object.freeze({
    messageId: d.messageId, projectId: d.projectId, missionGeneration: d.missionGeneration,
    kind: kind as MissionMessageKind, senderSessionId: d.senderSessionId, recipientSessionId: d.recipientSessionId,
    deadlineAtMs: d.deadlineAtMs, ...(parent !== undefined ? { parentMessageId: parent } : {}),
  }) };
}
export const sameMissionMessage = (a: MissionMessage, b: MissionMessage): boolean =>
  a.messageId === b.messageId && a.projectId === b.projectId && a.missionGeneration === b.missionGeneration
  && a.kind === b.kind && a.senderSessionId === b.senderSessionId && a.recipientSessionId === b.recipientSessionId
  && a.deadlineAtMs === b.deadlineAtMs && a.parentMessageId === b.parentMessageId;

export function parseMissionRouteAuthority(raw: unknown): MissionParseResult<MissionRouteAuthority> {
  const d = readOwnRecord(raw, ['grantId', 'profileId', 'workspaceId', 'projectId', 'missionId', 'currentMissionGeneration',
    'supervisorSessionId', 'memberSessionIds', 'approvedPeerRoutes', 'budget', 'sourceAccessGranted', 'loopGuard', 'parent']);
  if (!d || !isUuid(d.grantId) || !isUuid(d.profileId) || !isUuid(d.workspaceId) || !isUuid(d.projectId)
    || !isUuid(d.missionId) || !isPosInt(d.currentMissionGeneration) || !isUuid(d.supervisorSessionId)
    || typeof d.sourceAccessGranted !== 'boolean') return fail('Invalid mission route authority.');
  const rawMembers = readOwnArray(d.memberSessionIds);
  if (!rawMembers || !rawMembers.every(isUuid)) return fail('Invalid memberSessionIds.');
  const rawRoutes = d.approvedPeerRoutes === undefined ? [] : readOwnArray(d.approvedPeerRoutes);
  if (!rawRoutes) return fail('Invalid approvedPeerRoutes.');
  const routes: MissionPeerRoute[] = [];
  for (const item of rawRoutes) {
    const r = readOwnRecord(item, ['senderSessionId', 'recipientSessionId']);
    if (!r || !isUuid(r.senderSessionId) || !isUuid(r.recipientSessionId) || r.senderSessionId === r.recipientSessionId) return fail('Invalid peer route.');
    routes.push(Object.freeze({ senderSessionId: r.senderSessionId, recipientSessionId: r.recipientSessionId }));
  }
  const b = readOwnRecord(d.budget, ['messageId', 'state', 'remainingTurns', 'remainingTimeMs', 'remainingCostMicrousd']);
  if (!b || !isUuid(b.messageId) || b.state !== 'reserved' || !isPosInt(b.remainingTurns)
    || !isPosInt(b.remainingTimeMs) || !isPosInt(b.remainingCostMicrousd)) return fail('Invalid budget reservation.');
  const l = readOwnRecord(d.loopGuard, ['unresolvedQuestionCount', 'maxUnresolvedQuestions', 'paused']);
  if (!l || !isNonNegInt(l.unresolvedQuestionCount) || !isPosInt(l.maxUnresolvedQuestions)
    || (l.paused !== undefined && typeof l.paused !== 'boolean')) return fail('Invalid loop guard.');
  let parent: MissionParentQuestion | undefined;
  if (d.parent !== undefined) {
    const p = readOwnRecord(d.parent, ['intent', 'message', 'open']);
    const pi = p ? parseManagedDispatchIntent(p.intent) : undefined, pm = p ? parseMissionMessage(p.message) : undefined;
    if (!p || typeof p.open !== 'boolean' || !pi?.ok || !pm?.ok) return fail('Invalid parent question record.');
    parent = Object.freeze({ intent: pi.value, message: pm.value, open: p.open });
  }
  return { ok: true, value: Object.freeze({
    grantId: d.grantId, profileId: d.profileId, workspaceId: d.workspaceId, projectId: d.projectId,
    missionId: d.missionId, currentMissionGeneration: d.currentMissionGeneration,
    supervisorSessionId: d.supervisorSessionId, memberSessionIds: Object.freeze([...rawMembers]),
    approvedPeerRoutes: Object.freeze(routes), sourceAccessGranted: d.sourceAccessGranted,
    budget: Object.freeze({ messageId: b.messageId, state: 'reserved', remainingTurns: b.remainingTurns,
      remainingTimeMs: b.remainingTimeMs, remainingCostMicrousd: b.remainingCostMicrousd }),
    loopGuard: Object.freeze({ unresolvedQuestionCount: l.unresolvedQuestionCount,
      maxUnresolvedQuestions: l.maxUnresolvedQuestions, ...(l.paused !== undefined ? { paused: l.paused } : {}) }),
    ...(parent !== undefined ? { parent } : {}),
  }) };
}

export function verifyMissionAuthority(input: {
  intent: ManagedDispatchIntent; message: MissionMessage; authority: MissionRouteAuthority; now: number;
  lookupParent: (intent: ManagedDispatchIntent, message: MissionMessage) => ManagedDispatchReceipt | undefined;
  pin?: { supervisorSessionId?: string; parent?: MissionParentQuestion };
}): boolean {
  const { intent, message, authority, now, lookupParent, pin } = input;
  if (!isPosInt(now) || now >= message.deadlineAtMs || authority.grantId !== intent.grantId
    || authority.profileId !== intent.profileId || authority.workspaceId !== intent.workspaceId
    || authority.projectId !== message.projectId || authority.missionId !== intent.missionId
    || authority.currentMissionGeneration !== message.missionGeneration
    || authority.budget.messageId !== message.messageId || authority.sourceAccessGranted !== true
    || authority.loopGuard.paused === true
    || (pin?.supervisorSessionId && pin.supervisorSessionId !== authority.supervisorSessionId)
    || (message.kind === 'question' && authority.loopGuard.unresolvedQuestionCount >= authority.loopGuard.maxUnresolvedQuestions)) return false;
  const members = new Set(authority.memberSessionIds);
  if (!members.has(authority.supervisorSessionId) || !members.has(message.senderSessionId)
    || !members.has(message.recipientSessionId)) return false;
  if (message.kind === 'assignment') { if (message.senderSessionId !== authority.supervisorSessionId) return false; }
  else if (message.senderSessionId !== authority.supervisorSessionId && message.recipientSessionId !== authority.supervisorSessionId
    && !authority.approvedPeerRoutes?.some(r => r.senderSessionId === message.senderSessionId && r.recipientSessionId === message.recipientSessionId)) return false;
  if (message.kind !== 'answer') return authority.parent === undefined;
  const parent = authority.parent;
  if (!parent || parent.open !== true || parent.message.kind !== 'question'
    || parent.message.messageId !== message.parentMessageId || parent.message.messageId !== parent.intent.idempotencyKey
    || parent.message.recipientSessionId !== parent.intent.sessionId || now >= parent.message.deadlineAtMs
    || message.senderSessionId !== parent.message.recipientSessionId || message.recipientSessionId !== parent.message.senderSessionId
    || parent.intent.profileId !== intent.profileId || parent.intent.workspaceId !== intent.workspaceId
    || parent.intent.missionId !== intent.missionId || parent.intent.taskId !== intent.taskId
    || parent.message.projectId !== message.projectId || parent.message.missionGeneration !== message.missionGeneration
    || parent.intent.attemptId === intent.attemptId || parent.intent.turnId === intent.turnId
    || parent.intent.grantId === intent.grantId || parent.intent.leaseGeneration >= intent.leaseGeneration) return false;
  if (pin?.parent && (JSON.stringify(pin.parent.intent) !== JSON.stringify(parent.intent)
    || !sameMissionMessage(pin.parent.message, parent.message))) return false;
  try { return lookupParent(parent.intent, parent.message) === 'accepted'; } catch { return false; }
}
