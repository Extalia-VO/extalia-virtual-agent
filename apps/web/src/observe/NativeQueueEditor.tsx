import { useId, useRef, useState } from 'react';
import type { ObservedCodexNativeQueueMutation, ObservedCodexNativeQueueStatus as Snapshot } from '@extalia/platform';
import type { Messages } from '../i18n';
import { useUnsavedDraft } from '../restart/unsavedDrafts';
import { Icon } from '../ui/Icon';
import type { CodexNativeQueueControl } from './observedCodexNativeQueueModel';

export type NativeEditor = Extract<ObservedCodexNativeQueueMutation, { action: 'add' | 'update' | 'delete' | 'saveGoal' | 'completeGoal' }>
  | { action: 'clearGoal'; objective: string; revision: string }
  | { action: 'resumeGoal'; revision: string };

function focusGoalReview(node: HTMLDivElement | null) {
  if (!node) return;
  node.focus({ preventScroll: true });
  node.closest('form')?.scrollIntoView({ block: 'start' });
}

export function NativeQueueEditor({ t, editor, control, revision, busy, close }: {
  t: Messages; editor: NativeEditor; control: CodexNativeQueueControl; revision?: string; busy: boolean; close(): void;
}) {
  const c = t.observedCodexNativeQueue, id = useId();
  const submitted = useRef(false);
  const initial = editor.action === 'clearGoal' || editor.action === 'completeGoal' ? undefined : 'text' in editor ? editor.text : 'objective' in editor ? editor.objective : undefined;
  const [draft, setDraft] = useState(initial ?? '');
  const stale = revision !== editor.revision;
  const max = editor.action === 'saveGoal' ? 4000 : 16000;
  const label = editor.action === 'resumeGoal' ? c.resumeGoal : editor.action === 'saveGoal' ? c.saveGoal
    : editor.action === 'completeGoal' ? c.completeGoalConfirm
    : editor.action === 'clearGoal' ? c.clearGoalConfirm
    : editor.action === 'add' ? c.addNative : editor.action === 'update' ? t.promptQueue.save : t.promptQueue.remove;
  useUnsavedDraft(id, draft !== initial && initial !== undefined);
  return <form className="native-sync-editor" onSubmit={event => {
    event.preventDefault();
    if (busy || stale || initial !== undefined && (!draft.trim() || draft.length > max)) return;
    if (editor.action === 'completeGoal') {
      if (submitted.current || document.hidden) return;
      submitted.current = true;
      // A lost receipt can follow a durable change. Never reuse this confirmation.
      void control.mutate(editor).then(close, close);
      return;
    }
    const edit = editor.action === 'clearGoal' ? { action: 'clearGoal' as const, revision: editor.revision }
      : editor.action === 'saveGoal' ? { ...editor, objective: draft }
      : 'text' in editor ? { ...editor, text: draft } : editor;
    void control.mutate(edit).then(ok => { if (ok) close(); });
  }}>
    {(editor.action === 'clearGoal' || editor.action === 'completeGoal') && <div className="native-goal-clear-confirmation"
      ref={focusGoalReview} tabIndex={-1} role="group" aria-label={label}>
      <p>{editor.action === 'completeGoal' ? c.completeGoalWarning : c.clearGoalWarning}</p>
      <blockquote>{editor.objective}</blockquote>
    </div>}
    {initial !== undefined && <textarea aria-label={label} value={draft} rows={3} maxLength={max} autoFocus
      disabled={busy} onChange={event => setDraft(event.target.value)} />}
    {editor.action === 'add' && <p>{c.addHint}</p>}
    {editor.action === 'resumeGoal' && <p>{c.resumeHint}</p>}
    {editor.action === 'delete' && <p>{t.promptQueue.confirmRemove}</p>}
    {stale && <p role="alert">{c.syncNotice.changed}</p>}
    <div className="native-sync-actions">
      <button type="submit" disabled={busy || stale || initial !== undefined && (!draft.trim() || draft.length > max)}>{label}</button>
      <button type="button" disabled={busy} onClick={close}>{t.promptQueue.cancel}</button>
    </div>
  </form>;
}

export function useNativeReorder(status: Snapshot | undefined, control: CodexNativeQueueControl, enabled: boolean) {
  const dragging = useRef<{ id: string; revision: string } | undefined>(undefined);
  const move = (id: string, target: string, revision: string) => {
    if (!enabled || !status?.reorderEnabled || status.revision !== revision || id === target) return;
    const itemIds = status.items.map(item => item.id);
    const from = itemIds.indexOf(id), to = itemIds.indexOf(target);
    if (from < 0 || to < 0) return;
    itemIds.splice(from, 1); itemIds.splice(to, 0, id);
    void control.mutate({ action: 'reorder', revision, itemIds });
  };
  return {
    drop(id: string) {
      const source = dragging.current;
      dragging.current = undefined;
      if (source) move(source.id, id, source.revision);
    },
    handle(id: string, t: Messages) {
      if (!enabled || !status?.revision || !status.reorderEnabled || status.items.length < 2) return null;
      const revision = status.revision;
      return <button type="button" className="native-grip" draggable aria-label={t.promptQueue.dragHandle} title={t.promptQueue.reorderHint}
        onDragStart={event => {
          dragging.current = { id, revision };
          event.dataTransfer.setData('application/x-extalia-native-queue', 'reorder');
          event.dataTransfer.effectAllowed = 'move';
        }} onDragEnd={() => { dragging.current = undefined; }}
        onKeyDown={event => {
          const i = status.items.findIndex(item => item.id === id);
          const to = event.key === 'Home' ? 0 : event.key === 'End' ? status.items.length - 1
            : event.key === 'ArrowUp' ? i - 1 : event.key === 'ArrowDown' ? i + 1 : undefined;
          if (to === undefined) return;
          event.preventDefault();
          if (status.items[to]) move(id, status.items[to].id, revision);
        }}><Icon name="grip" /></button>;
    },
  };
}
