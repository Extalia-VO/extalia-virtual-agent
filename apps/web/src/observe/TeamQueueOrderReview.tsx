import { linkedTeamQueueOrder, linkedTeamReorder, type ObservedCodexNativeQueueStatus, type ObserveTeamRequest, type TeamQueuedGoal } from '@extalia/platform';
import { useId } from 'react';
import type { Messages } from '../i18n';

type OrderSyncChange = Omit<Extract<ObserveTeamRequest, { action: 'syncQueuedOrder' }>, 'workspaceId' | 'revision'>;
export type TeamQueueOrderDirection = 'toTeam' | 'toCodex';

interface OrderedPrompt { id: string; text: string; position: number; previous?: number }

export function buildTeamQueueOrderReview(items: readonly TeamQueuedGoal[], revision: number, snapshot?: ObservedCodexNativeQueueStatus,
  codexOrderSync = false) {
  const proposal = linkedTeamQueueOrder(items, snapshot);
  if (!proposal) return;

  const nativeIds = new Set(proposal.sourceItemIds);
  const team = items.flatMap(({ source, goal }, index) => {
    if (!source?.itemId || !nativeIds.has(source.itemId) || source.sourceId !== proposal.source.sourceId
      || source.sessionId !== proposal.source.sessionId || source.threadId !== proposal.source.threadId) return [];
    return [{ id: source.itemId, text: goal, position: index + 1 }];
  });
  const prompts = new Map(team.map(prompt => [prompt.id, prompt.text]));
  const native = proposal.sourceItemIds.flatMap((id, index) => {
    const text = prompts.get(id);
    return text === undefined ? [] : [{ id, text, position: index + 1 }];
  });
  const sourceRevision = codexOrderSync && proposal.source.sourceId === 'codex' && proposal.codexItemIds
    ? proposal.sourceRevision : undefined;
  const approved = items.map(({ id, goal, source, supervisor, workers }) => [id, goal, source && [
    source.sourceId, source.sessionId, source.threadId, source.itemId, source.goalId, source.codexCreatedAt,
  ], [supervisor.id, supervisor.model], workers.map(worker => [worker.id, worker.model])]);
  const evidence = JSON.stringify([revision, approved, proposal, sourceRevision]);
  return { team, native, evidence, revision, sourceRevision, itemId: proposal.itemId, source: proposal.source, sourceItemIds: proposal.sourceItemIds };
}

export type TeamQueueOrderReviewState = NonNullable<ReturnType<typeof buildTeamQueueOrderReview>>;

export function teamQueueOrderChange(review: TeamQueueOrderReviewState, direction: TeamQueueOrderDirection): OrderSyncChange | undefined {
  const { itemId, sourceItemIds, sourceRevision } = review;
  if (direction === 'toCodex' && !sourceRevision) return;
  return { action: 'syncQueuedOrder', itemId, direction, sourceItemIds,
    ...(direction === 'toCodex' && { sourceRevision }) };
}

function focusReviewHeading(heading: HTMLElement | null) {
  heading?.focus();
}

function PromptOrder({ label, prompts }: { label: string; prompts: readonly OrderedPrompt[] }) {
  return <div>
    <strong>{label}</strong>
    <ol aria-label={label} style={prompts[0]?.previous === undefined ? { marginBlock: 4, paddingInlineStart: '1.25rem' }
      : { marginBlock: 4, paddingInlineStart: 0, listStyle: 'none' }}>
      {prompts.map(prompt => <li key={prompt.id} value={prompt.position}>
        <details className="observe-team-queued-goal">
          <summary title={prompt.text}>
            {prompt.previous !== undefined && <b>{prompt.previous === prompt.position ? prompt.position : `${prompt.previous} → ${prompt.position}`} · </b>}
            {prompt.text}
          </summary>
          <p>{prompt.text}</p>
        </details>
      </li>)}
    </ol>
  </div>;
}

export function pairedQueueReview(items: readonly TeamQueuedGoal[], status: ObservedCodexNativeQueueStatus | undefined,
  itemId: string, toItemId: string) {
  const order = linkedTeamReorder(items, status, itemId, toItemId);
  if (!order?.sourceRevision || !order.codexItemIds) return;
  const team: OrderedPrompt[] = [], native: OrderedPrompt[] = [];
  for (const [index, row] of items.entries()) {
    const link = row.source;
    if (!link?.itemId || link.sessionId !== order.source.sessionId) continue;
    const prompt = { text: row.goal, id: row.id };
    team.push({ ...prompt, previous: index + 1, position: order.teamItemIds.indexOf(row.id) + 1 });
    native.push({ ...prompt, previous: order.sourceItemIds.indexOf(link.itemId) + 1, position: order.codexItemIds.indexOf(link.itemId) + 1 });
  }
  const byPosition = (a: OrderedPrompt, b: OrderedPrompt) => a.position - b.position;
  return { team: team.sort(byPosition), native: native.sort(byPosition), expected: order.codexItemIds,
    change: { action: 'reorderLinkedCodex' as const, itemId, toItemId, sourceRevision: order.sourceRevision } };
}

export function PairedQueueReview({ t, review, disabled, onCancel, onConfirm }: {
  t: Messages; review: NonNullable<ReturnType<typeof pairedQueueReview>>; disabled: boolean;
  onCancel: () => void; onConfirm: () => void;
}) {
  const copy = t.observeTeam, id = useId();
  return <section className="observe-team-import observe-team-queue-order-review" aria-labelledby={id}>
    <strong id={id} ref={focusReviewHeading} tabIndex={-1}>{copy.queuePairTitle}</strong>
    <div className="observe-team-source-comparison">
      <PromptOrder label={copy.queuePairTeam} prompts={review.team} />
      <PromptOrder label={copy.queuePairCodex} prompts={review.native} />
    </div>
    <p className="observe-team-muted">{copy.queuePairScope}</p>
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={onCancel}>{copy.cancelGoalEdit}</button>
      <button type="button" className="observe-team-btn primary" disabled={disabled} onClick={onConfirm}>{copy.queuePairApply}</button>
    </div>
  </section>;
}

export function TeamQueueOrderReview({ t, review, provider, disabled, onCancel, onConfirm, onFollow }: {
  t: Messages; review: TeamQueueOrderReviewState; provider: string; disabled: boolean;
  onCancel: () => void; onConfirm: (direction: TeamQueueOrderDirection) => void; onFollow?: () => void;
}) {
  const copy = t.observeTeam, id = useId();
  return <section className="observe-team-import observe-team-queue-order-review" aria-labelledby={id}>
    <strong id={id} ref={focusReviewHeading} tabIndex={-1}>{copy.queueOrderReview}</strong>
    <div className="observe-team-source-comparison">
      <PromptOrder label={copy.queueOrderTeam} prompts={review.team} />
      <PromptOrder label={copy.queueOrderNative(provider)} prompts={review.native} />
    </div>
    <p className="observe-team-muted">{copy.queueOrderScope}</p>
    {onFollow && <div className="observe-team-follow">
      <button type="button" className="observe-team-btn" disabled={disabled} onClick={onFollow} aria-describedby={id + '-follow'}>
        {copy.queueFollowLabel(provider, review.team.length)}
      </button>
      <span className="observe-team-muted" id={id + '-follow'}>{copy.queueFollowHint}</span>
    </div>}
    <div className="observe-team-actions">
      <button type="button" className="observe-team-btn" onClick={onCancel}>{copy.cancelGoalEdit}</button>
      <button type="button" className="observe-team-btn primary" disabled={disabled}
        onClick={() => onConfirm('toTeam')}>{copy.queueOrderToTeam(provider)}</button>
      {review.sourceRevision && <button type="button" className="observe-team-btn" disabled={disabled}
        onClick={() => onConfirm('toCodex')}>{copy.queueOrderToCodex}</button>}
    </div>
  </section>;
}
