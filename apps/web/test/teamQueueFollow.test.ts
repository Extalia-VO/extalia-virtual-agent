import type { ObservedCodexNativeQueueStatus, TeamPolicy, TeamQueuedGoal, TeamSourceLink } from '@extalia/platform';
import { expect, it } from 'vitest';
import { pairedQueueReview } from '../src/observe/TeamQueueOrderReview';
import { mirroredQueueLinks, teamQueueFollowPlan } from '../src/observe/teamQueueFollow';

const supervisor = { id: 'lead', model: 'lead-model' };
const worker = { id: 'worker', model: 'worker-model' };
const policy: TeamPolicy = { supervisor, workers: [worker] };
const workspaceId = 'workspace-one';
const routeKey = 'route-one';

function fixture(sourceId: TeamSourceLink['sourceId'] = 'codex') {
  const sessionId = 'observed-session';
  const threadId = 'observed-thread';
  const prompts = [
    { id: 'native-a', text: 'Review the release plan', nonTextItems: 0 },
    { id: 'native-b', text: 'Check the rollback steps', nonTextItems: 0 },
    { id: 'native-unrelated', text: 'Unlinked native work', nonTextItems: 0 },
  ];
  const link = (itemId: string): TeamSourceLink => ({ sourceId, sessionId, threadId, itemId });
  const row = (id: string, nativeId: string): TeamQueuedGoal => ({ id, goal: prompts.find(prompt => prompt.id === nativeId)!.text,
    source: link(nativeId), supervisor, workers: [worker] });
  const items = [row('team-b', 'native-b'), row('team-a', 'native-a')];
  const status: ObservedCodexNativeQueueStatus = { state: 'ready', sessionId, threadId, items: prompts };
  return { items, status, sourceId, sessionId, threadId };
}

it('protects the relative order of each mirrored group without locking independent work', () => {
  const { items, sourceId, sessionId, threadId } = fixture();
  const source = { sourceId, sessionId, threadId };
  const local = { id: 'local', goal: 'Local', ...policy, supervisor };
  const queue = [items[0]!, local, items[1]!];
  const plan = mirroredQueueLinks(queue, [{ source, mirror: true }]);
  expect(plan.active).toBe(true);
  expect(plan.has(source)).toBe(true);
  expect(plan.has({ ...source, sourceId: 'antigravity' })).toBe(false);
  expect(plan.permits(['local', 'team-b', 'team-a'])).toBe(true);
  expect(plan.permits(['team-a', 'local', 'team-b'])).toBe(false);
  expect(mirroredQueueLinks(queue, [{ source }]).permits(['team-a', 'local', 'team-b'])).toBe(true);
  expect(mirroredQueueLinks(queue, [{ source: { ...source, threadId: 'other' }, mirror: true }]).active).toBe(false);
});

const plan = (f: ReturnType<typeof fixture>, patch: {
  items?: readonly TeamQueuedGoal[]; policy?: TeamPolicy; sourceId?: TeamSourceLink['sourceId'];
  status?: ObservedCodexNativeQueueStatus; workspaceId?: string; routeKey?: string;
} = {}) => teamQueueFollowPlan(patch.items ?? f.items, patch.policy ?? policy, patch.sourceId ?? f.sourceId,
  patch.status ?? f.status, patch.workspaceId ?? workspaceId, patch.routeKey ?? routeKey);

it.each(['codex', 'claude-code', 'antigravity'] as const)('returns a Team-directed follow plan for two exact linked pending prompts from %s', sourceId => {
  const f = fixture(sourceId);
  const result = plan(f);
  expect(result).toMatchObject({ itemId: 'team-b', change: { action: 'syncQueuedOrder', direction: 'toTeam', itemId: 'team-b' } });
  expect(result?.change).not.toHaveProperty('sourceRevision');
  expect(result?.change?.sourceItemIds).toEqual(['native-a', 'native-b', 'native-unrelated']);
});

it('previews the final absolute positions in each queue without moving an independent message', () => {
  const f = fixture();
  const [a, b, other] = f.status.items;
  const items = [f.items[1]!, { id: 'local', goal: 'Separate work', supervisor, workers: [worker] }, f.items[0]!];
  const status = { ...f.status, writeEnabled: true, reorderEnabled: true, revision: 'd'.repeat(64),
    items: [other!, a!, b!].map(row => ({ ...row, editable: true })) };
  expect(plan(f, { status })?.paired).toBeUndefined();
  expect(plan(f, { items })?.paired).toBeUndefined();
  expect(plan(f, { items, status })?.paired?.linkedIds).toEqual(['team-a', 'team-b']);
  expect(pairedQueueReview(items, status, 'team-a', 'local')).toBeUndefined();
  const review = pairedQueueReview(items, status, 'team-b', 'team-a')!;
  expect(review.team.map(row => [row.id, row.previous, row.position])).toEqual([['team-b', 3, 1], ['team-a', 1, 3]]);
  expect(review.native.map(row => [row.id, row.previous, row.position])).toEqual([['team-b', 3, 2], ['team-a', 2, 3]]);
  expect(review.expected).toEqual(['native-unrelated', 'native-b', 'native-a']);
  expect(review.change).toEqual({ action: 'reorderLinkedCodex', itemId: 'team-b', toItemId: 'team-a', sourceRevision: status.revision });
  expect(items.map(row => row.id)).toEqual(['team-a', 'local', 'team-b']);
  expect(status.items.map(row => row.id)).toEqual(['native-unrelated', 'native-a', 'native-b']);
});

it('is unavailable unless the complete snapshot contains at least two eligible exact links', () => {
  const f = fixture();
  expect(plan(f, { items: [f.items[0]!] })).toBeUndefined();
  expect(plan(f, { status: { ...f.status, state: 'unavailable' } })).toBeUndefined();
  expect(plan(f, { status: { ...f.status, truncated: true } })).toBeUndefined();
  expect(plan(f, { status: { ...f.status, queueUnavailable: true } })).toBeUndefined();
  expect(plan(f, { status: { ...f.status, items: f.status.items.filter(row => row.id !== 'native-b') } })).toBeUndefined();
  expect(plan(f, { items: [f.items[0]!, { ...f.items[1]!, goal: 'Different prompt text' }] })).toBeUndefined();
  expect(plan(f, { items: [f.items[0]!, { ...f.items[1]!, source: { ...f.items[1]!.source!, sessionId: 'other-session' } }] })).toBeUndefined();
  expect(plan(f, { sourceId: 'claude-code' })).toBeUndefined();
  expect(plan(f, { workspaceId: '' })).toBeUndefined();
  expect(plan(f, { routeKey: '' })).toBeUndefined();
});

it('keeps scope stable across native reordering and unrelated source rows, and emits no change when aligned', () => {
  const f = fixture();
  const initial = plan(f);
  expect(initial).toBeDefined();
  const projected = plan(f, { status: { ...f.status, items: [f.status.items[2]!, f.status.items[1]!, f.status.items[0]!] } });
  expect(projected?.scope).toBe(initial?.scope);
  const newNativeRow = { id: 'native-new', text: 'New unrelated native prompt', nonTextItems: 0 };
  const withUnrelatedSource = plan(f, { status: { ...f.status, items: [newNativeRow, ...f.status.items] } });
  expect(withUnrelatedSource?.scope).toBe(initial?.scope);
  const aligned = plan(f, { items: [...f.items].reverse() });
  expect(aligned?.scope).toBe(initial?.scope);
  expect(aligned?.itemId).toBe('team-a');
  expect(aligned?.change).toBeUndefined();
});

it('invalidates the follow scope when membership, prompt text, identity, recipients, workspace, route or linked slots change', () => {
  const f = fixture();
  const initial = plan(f);
  expect(initial).toBeDefined();
  const independent = { id: 'independent', goal: 'Separate work', supervisor, workers: [worker] };
  const slots = plan(f, { items: [independent, ...f.items] });
  expect(slots).toBeDefined();
  expect(slots?.scope).not.toBe(plan(f, { items: [...f.items, independent] })?.scope);
  const variants: Array<Parameters<typeof plan>[1]> = [
    { items: [f.items[0]!, { ...f.items[1]!, id: 'team-b-replaced' }] },
    { items: [f.items[0]!, { ...f.items[1]!, goal: 'Changed source prompt' }] },
    { items: [f.items[0]!, { ...f.items[1]!, source: { ...f.items[1]!.source!, threadId: 'new-thread' } }] },
    { items: [f.items[0]!, { ...f.items[1]!, workers: [{ id: 'different-worker', model: worker.model }] }] },
    { workspaceId: 'workspace-two' },
    { routeKey: 'route-two' },
    { items: [f.items[1]!, { id: 'unlinked-middle', goal: 'Interposed row', supervisor, workers: [worker] }, f.items[0]!] },
  ];
  for (const variant of variants) expect(plan(f, variant)?.scope).not.toBe(initial?.scope);
});
