/**
 * Wire contract for a managed dispatch intent. Parsing validates shape only and
 * never grants execution authority, lease ownership or dispatch permission.
 */
import { CONTROL_WORKER_IDS, type ControlWorkerAdapterId } from './control.js';
import type { JsonSchema } from './jsonSchema.js';
import { digest, enumeration, fail, isPlainObject, literal, object, positive, uuid } from './rules.js';

export const MANAGED_DISPATCH_SCHEMA_VERSION = 1 as const;
export const MANAGED_DISPATCH_OPERATION = 'sendPrompt' as const;

export interface ManagedDispatchIntent {
  readonly schemaVersion: typeof MANAGED_DISPATCH_SCHEMA_VERSION;
  readonly operation: typeof MANAGED_DISPATCH_OPERATION;
  readonly profileId: string;
  readonly workspaceId: string;
  readonly missionId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly runtimeInstanceId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly grantId: string;
  readonly idempotencyKey: string;
  readonly leaseGeneration: number;
  readonly workerId: ControlWorkerAdapterId;
  readonly payloadDigest: string;
}

export type ManagedDispatchIntentParseResult =
  | { ok: true; value: ManagedDispatchIntent }
  | { ok: false; errors: string[] };

const FIELDS = {
  schemaVersion: literal(MANAGED_DISPATCH_SCHEMA_VERSION),
  operation: literal(MANAGED_DISPATCH_OPERATION),
  profileId: uuid,
  workspaceId: uuid,
  missionId: uuid,
  taskId: uuid,
  attemptId: uuid,
  runtimeInstanceId: uuid,
  sessionId: uuid,
  turnId: uuid,
  grantId: uuid,
  idempotencyKey: uuid,
  leaseGeneration: positive,
  workerId: enumeration(CONTROL_WORKER_IDS),
  payloadDigest: digest,
} as const;

const managedDispatchIntentRule = object(FIELDS);

/**
 * Strictly parse a flat closed ManagedDispatchIntent record.
 * Accepts only plain objects with own enumerable data properties, never invokes
 * getters, rejects symbols/non-enumerable/extra/inherited fields, and returns a
 * frozen copy with keys in fixed order. Grants no authority.
 */
export function parseManagedDispatchIntent(raw: unknown): ManagedDispatchIntentParseResult {
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['$: expected a plain object.'] };
  }
  const errors: string[] = [];
  const data: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || !Object.hasOwn(FIELDS, key)) {
      fail(`$.${String(key)}`, 'unknown field', errors);
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor?.enumerable) fail(`$.${key}`, 'non-enumerable property is not allowed', errors);
    else if (!('value' in descriptor)) fail(`$.${key}`, 'accessor property is not allowed', errors);
    else data[key] = descriptor.value;
  }
  if (errors.length) return { ok: false, errors };
  managedDispatchIntentRule.check(data, '$', errors);
  if (errors.length) return { ok: false, errors };
  const ordered = Object.keys(FIELDS).map(key => [key, data[key]]);
  const value = Object.freeze(Object.fromEntries(ordered)) as ManagedDispatchIntent;
  return { ok: true, value };
}

export function managedDispatchJsonSchemaDefs(): Record<string, JsonSchema> {
  return { ManagedDispatchIntent: managedDispatchIntentRule.schema };
}
