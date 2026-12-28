import { describe, expect, it } from 'vitest';
import {
  CONTROL_WORKER_IDS,
  managedDispatchJsonSchemaDefs,
  parseManagedDispatchIntent,
  protocolJsonSchemas,
  type ManagedDispatchIntent,
} from '../src/index.js';

const EXPECTED_KEYS = [
  'schemaVersion',
  'operation',
  'profileId',
  'workspaceId',
  'missionId',
  'taskId',
  'attemptId',
  'runtimeInstanceId',
  'sessionId',
  'turnId',
  'grantId',
  'idempotencyKey',
  'leaseGeneration',
  'workerId',
  'payloadDigest',
] as const;

const UUID_FIELDS = [
  'profileId',
  'workspaceId',
  'missionId',
  'taskId',
  'attemptId',
  'runtimeInstanceId',
  'sessionId',
  'turnId',
  'grantId',
  'idempotencyKey',
] as const;

function validIntent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    operation: 'sendPrompt',
    profileId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
    missionId: '00000000-0000-4000-8000-000000000003',
    taskId: '00000000-0000-4000-8000-000000000004',
    attemptId: '00000000-0000-4000-8000-000000000005',
    runtimeInstanceId: '00000000-0000-4000-8000-000000000006',
    sessionId: '00000000-0000-4000-8000-000000000007',
    turnId: '00000000-0000-4000-8000-000000000008',
    grantId: '00000000-0000-4000-8000-000000000009',
    idempotencyKey: '00000000-0000-4000-8000-00000000000a',
    leaseGeneration: 1,
    workerId: CONTROL_WORKER_IDS[0],
    payloadDigest: 'a'.repeat(64),
    ...overrides,
  };
}

describe('parseManagedDispatchIntent', () => {
  it('accepts a valid record and returns a frozen copy in fixed key order', () => {
    const input = validIntent({
      payloadDigest: '0123456789abcdef'.repeat(4),
      leaseGeneration: Number.MAX_SAFE_INTEGER,
    });
    const reversed = Object.fromEntries(Object.entries(input).reverse());
    const result = parseManagedDispatchIntent(reversed);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value).toEqual(input);
    expect(result.value).not.toBe(reversed);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.keys(result.value)).toEqual([...EXPECTED_KEYS]);
  });

  it('accepts every worker in CONTROL_WORKER_IDS and null-prototype objects', () => {
    for (const workerId of CONTROL_WORKER_IDS) {
      const obj = Object.assign(Object.create(null) as Record<string, unknown>, validIntent({ workerId }));
      const result = parseManagedDispatchIntent(obj);
      expect(result.ok, workerId).toBe(true);
      if (result.ok) expect((result.value as ManagedDispatchIntent).workerId).toBe(workerId);
    }
  });

  it('rejects non-plain values', () => {
    for (const raw of [undefined, null, 'text', 42, true, [], new Date(), new Map(), /re/]) {
      expect(parseManagedDispatchIntent(raw).ok, String(raw)).toBe(false);
    }
  });

  it('rejects inherited properties and non-plain prototypes', () => {
    const base = validIntent();
    const child = Object.create(base);
    expect(parseManagedDispatchIntent(child).ok).toBe(false);

    const partial = Object.create({ profileId: base.profileId });
    for (const [k, v] of Object.entries(base)) {
      if (k !== 'profileId') partial[k] = v;
    }
    expect(parseManagedDispatchIntent(partial).ok).toBe(false);
  });

  it('rejects extra, missing, hidden (non-enumerable), symbol, and accessor properties', () => {
    const extra = validIntent({ extra: true });
    expect(parseManagedDispatchIntent(extra)).toEqual({
      ok: false,
      errors: ['$.extra: unknown field.'],
    });

    for (const key of EXPECTED_KEYS) {
      const missing = validIntent();
      delete missing[key];
      const result = parseManagedDispatchIntent(missing);
      expect(result.ok, `missing ${key}`).toBe(false);
    }

    const hiddenExtra = validIntent();
    Object.defineProperty(hiddenExtra, 'hidden', { value: 1, enumerable: false });
    expect(parseManagedDispatchIntent(hiddenExtra).ok).toBe(false);

    const hiddenRequired = validIntent();
    Object.defineProperty(hiddenRequired, 'taskId', {
      value: hiddenRequired.taskId,
      enumerable: false,
      configurable: true,
    });
    expect(parseManagedDispatchIntent(hiddenRequired)).toEqual({
      ok: false,
      errors: ['$.taskId: non-enumerable property is not allowed.'],
    });

    const withSymbol = validIntent();
    Object.defineProperty(withSymbol, Symbol('s'), { value: 'x', enumerable: true });
    expect(parseManagedDispatchIntent(withSymbol).ok).toBe(false);

    let called = false;
    const withGetter = validIntent();
    Object.defineProperty(withGetter, 'taskId', {
      enumerable: true,
      configurable: true,
      get() {
        called = true;
        return '00000000-0000-4000-8000-000000000004';
      },
    });
    expect(parseManagedDispatchIntent(withGetter)).toEqual({
      ok: false,
      errors: ['$.taskId: accessor property is not allowed.'],
    });
    expect(called).toBe(false);

    const withExtraGetter = validIntent();
    Object.defineProperty(withExtraGetter, 'extra', {
      enumerable: true,
      get() {
        called = true;
        return 1;
      },
    });
    expect(parseManagedDispatchIntent(withExtraGetter).ok).toBe(false);
    expect(called).toBe(false);
  });

  it('rejects wrong schemaVersion, operation, workerId, and leaseGeneration', () => {
    for (const schemaVersion of [0, 2, '1', null]) {
      expect(parseManagedDispatchIntent(validIntent({ schemaVersion })).ok).toBe(false);
    }
    for (const operation of ['send_prompt', 'interrupt', '', null]) {
      expect(parseManagedDispatchIntent(validIntent({ operation })).ok).toBe(false);
    }
    for (const workerId of ['hermes', 'native', 'unknown', 'CODEX', '']) {
      expect(parseManagedDispatchIntent(validIntent({ workerId })).ok).toBe(false);
    }
    for (const leaseGeneration of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1']) {
      expect(parseManagedDispatchIntent(validIntent({ leaseGeneration })).ok).toBe(false);
    }
  });

  it('rejects invalid UUID fields and invalid payloadDigest', () => {
    for (const field of UUID_FIELDS) {
      for (const bad of ['00000000-0000-4000-8000-00000000000A', 'not-a-uuid', '', '00000000-0000-0000-8000-000000000001']) {
        expect(parseManagedDispatchIntent(validIntent({ [field]: bad })).ok, `${field}=${bad}`).toBe(false);
      }
    }
    for (const payloadDigest of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '']) {
      expect(parseManagedDispatchIntent(validIntent({ payloadDigest })).ok, payloadDigest).toBe(false);
    }
  });

  it('registers managed-dispatch-intent.schema.json with closed object definition', () => {
    const defs = managedDispatchJsonSchemaDefs();
    expect(defs.ManagedDispatchIntent).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: [...EXPECTED_KEYS],
    });
    const schemas = protocolJsonSchemas();
    expect(schemas['managed-dispatch-intent.schema.json']).toBeDefined();
    expect(schemas['managed-dispatch-intent.schema.json']!.$id).toBe('urn:extalia:protocol:managed-dispatch-intent:v1');
  });
});
