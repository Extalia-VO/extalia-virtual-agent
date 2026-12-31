import { sourceLabel } from '@extalia/core';
import type { ApprovalDecisionInput } from '@extalia/platform';
import type { ActivityKind } from '@extalia/protocol';
import { useId, useRef, useState } from 'react';
import type { Messages } from '../i18n';
import { CopyButton } from '../ui/CopyButton';
import { Icon, type IconName } from '../ui/Icon';
import type { AttachmentPreviewLoader } from './attachments';
import { Markdown } from './Markdown';
import { UserMessage } from './UserMessage';
import { MessageAttachments } from './MessageAttachments';
import { SkillLoadCard } from './SkillLoadCard';
import { HistoricalMessageFileScope } from './MessageFilePreview';
import type { ApprovalItem, ToolItem, TranscriptItem, UsageItem, WorkerItem } from './transcript';
import './workerPreview.css';

const KIND_ICON: Record<ActivityKind, IconName> = {
  edit: 'edit', command: 'terminal', test: 'beaker', search: 'search', read: 'file', web: 'globe', delegate: 'users', knowledge: 'book', think: 'spark', tool: 'tool',
};

function itemOpenKey(item: Pick<ToolItem, 'id' | 'callId'>): string {
  return item.callId || item.id;
}

export function resolveToolGroupOpen(
  items: readonly Pick<ToolItem, 'id' | 'callId'>[],
  openStates: ReadonlyMap<string, boolean>,
  fallback: boolean,
): boolean {
  for (const item of items) {
    const saved = openStates.get(itemOpenKey(item));
    if (saved !== undefined) return saved;
  }
  return fallback;
}

type SetToolOpenKeys = (keys: readonly string[], open: boolean) => void;

/** One tool call as a row of a run: icon, label, status; its output and changed files open below it. */
function ToolRow({ t, item, previewAttachment, openStates, onSetOpenKeys }: {
  t: Messages;
  item: ToolItem;
  previewAttachment?: AttachmentPreviewLoader;
  openStates?: ReadonlyMap<string, boolean>;
  onSetOpenKeys?: SetToolOpenKeys;
}) {
  const rowKey = `row:${itemOpenKey(item)}`;
  const [expanded, setExpanded] = useState<boolean>(() => openStates?.get(rowKey) ?? false);
  const open = openStates?.get(rowKey) ?? expanded;
  const commandText = item.command?.output.map(chunk => chunk.text).join('') ?? '';
  const hasOutput = Boolean(item.command || item.output?.trim());
  const outputId = `output-${item.id}`;
  const showTarget = item.target && !item.label.includes(item.target);
  const label = <>
    <span className="tool-icon" aria-hidden="true"><Icon name={KIND_ICON[item.activity] ?? 'tool'} /></span>
    <span className="tool-label">
      <span className="tool-label-text" title={item.label}>{item.label}</span>
      {showTarget && <code className="tool-target" title={item.target}>{item.target}</code>}
      {hasOutput && <Icon name="chevron" className="tool-row-chevron" />}
    </span>
  </>;
  return (
    <li className={`tool-row status-${item.status}`}>
      <div className="tool-head">
        {hasOutput
          ? <button type="button" className="tool-row-toggle" aria-expanded={open} aria-controls={outputId}
              title={open ? t.tool.hideOutput : t.tool.showOutput} onClick={() => {
                const next = !open;
                onSetOpenKeys?.([rowKey], next);
                setExpanded(next);
              }}>{label}</button>
          : <span className="tool-row-toggle static">{label}</span>}
        {item.command?.exitCode !== undefined && (
          <span className="tool-meta">
            {t.tool.exit(item.command.exitCode)}
            {item.command.durationMs !== undefined && ` · ${t.tool.seconds((item.command.durationMs / 1000).toFixed(1))}`}
          </span>
        )}
        {/* A finished call needs no label; running, failed and stopped ones do. */}
        <span className={`tool-status ${item.status}`} title={t.tool.status[item.status]}>
          {item.status === 'running' ? <span className="pulse" aria-hidden="true" /> : <Icon name={item.status === 'ok' ? 'check' : item.status === 'failed' ? 'alert' : 'stop'} />}
          <span className={item.status === 'ok' ? 'visually-hidden' : undefined}>{t.tool.status[item.status]}</span>
        </span>
      </div>
      <MessageAttachments t={t} files={item.attachments ?? []} load={previewAttachment} label={t.tool.resultAttachments} className="tool-attachments" />
      {item.files.length > 0 && <FileList t={t} files={item.files} />}
      {hasOutput && open && (
        <pre className="tool-output" id={outputId} tabIndex={0}>
          {item.command && <span className="command-prompt">$ {item.command.command}{'\n'}</span>}
          {item.command
            ? item.command.output.map((chunk, index) => <span key={index} className={chunk.stream === 'stderr' ? 'stderr' : undefined}>{chunk.text}</span>)
            : item.output}
          {item.command && !commandText && item.status === 'running' && '…'}
        </pre>
      )}
    </li>
  );
}

type RunKind = keyof Messages['tool']['run'] & ('command' | 'read' | 'edit' | 'search' | 'web' | 'tool');
const RUN_KIND: Record<ActivityKind, RunKind> = {
  command: 'command', test: 'command', read: 'read', edit: 'edit', search: 'search', knowledge: 'search', web: 'web',
  delegate: 'tool', think: 'tool', tool: 'tool',
};

/** "Ran 4 commands and read 2 files": what a run of tool calls did, most common kinds first. */
export function toolRunSummary(t: Messages, items: readonly ToolItem[]): string {
  // Most frequent kinds first; equal counts keep the order they first happened in.
  const counts = new Map<RunKind, number>();
  for (const item of items) { const kind = RUN_KIND[item.activity] ?? 'tool'; counts.set(kind, (counts.get(kind) ?? 0) + 1); }
  const parts = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!)
    .map(kind => t.tool.run[kind](counts.get(kind)!));
  const text = parts.length > 2 ? `${parts.slice(0, -1).join(', ')} ${t.tool.run.and} ${parts.at(-1)}` : parts.join(` ${t.tool.run.and} `);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

type ToolRunProps = {
  t: Messages;
  items: ToolItem[];
  previewAttachment?: AttachmentPreviewLoader;
  openStates: ReadonlyMap<string, boolean>;
  onSetOpenKeys: SetToolOpenKeys;
};

function isView(item: ToolItem) {
  return /^(?:functions\.)?view_image$/.test(item.tool);
}

function previewable(item: ToolItem) {
  return item.status === 'ok' && item.attachments?.some(file => file.kind === 'image' && file.ref);
}

/** Keep each tool's output, file changes and unavailable attachments with its
 * own call. Only a host-backed image can move into the shared preview strip. */
function ToolGallery({ t, items, previewAttachment, openStates, onSetOpenKeys }: ToolRunProps) {
  const listId = useId();
  const detailsId = useId();
  const viewed = isView(items[0]!);
  const files = items.flatMap(item => item.attachments?.filter(file => file.kind === 'image' && file.ref) ?? []);
  const keys = items.map(item => `gallery:${itemOpenKey(item)}`);
  // A newly hydrated earlier call can join a gallery the user already folded.
  const savedKey = keys.find(key => openStates.has(key));
  const open = savedKey ? openStates.get(savedKey)! : resolveToolGroupOpen(items, openStates, true);
  const detailsKey = `gallery-details:${itemOpenKey(items[0]!)}`;
  const details = openStates.get(detailsKey) ?? false;
  const rows = <ul className="tool-run-list" id={detailsId}>
    {items.map(item => <ToolRow key={item.id} t={t}
      item={{ ...item, attachments: item.attachments?.filter(file => file.kind !== 'image' || !file.ref) ?? [] }}
      previewAttachment={previewAttachment} openStates={openStates} onSetOpenKeys={onSetOpenKeys} />)}
  </ul>;
  return <div className="tool-run tool-gallery">
    {!viewed && rows}
    <div className="tool-gallery-head">
      <button type="button" className="tool-run-head" aria-expanded={open} aria-controls={listId}
        onClick={() => onSetOpenKeys(keys, !open)}>
        <Icon name="images" />
        <span>{viewed ? t.tool.viewedImages(files.length) : t.tool.images(files.length)}</span>
        <Icon name="chevron" className="tool-run-chevron" />
      </button>
      {viewed && <button type="button" className="tool-gallery-details" aria-label={t.tool.imageActivity}
        title={t.tool.imageActivity} aria-expanded={details} aria-controls={detailsId}
        onClick={() => onSetOpenKeys([detailsKey], !details)}><Icon name="info" /></button>}
    </div>
    <div id={listId} hidden={!open}>
      {open && <MessageAttachments t={t} files={files} load={previewAttachment}
        label={t.tool.resultAttachments} className="tool-attachments tool-gallery-strip" />}
    </div>
    {viewed && details && rows}
  </div>;
}

/** Preserve transcript order. Consecutive image views share a gallery.
 * A browser or other tool returning images keeps its own action label. */
function ToolRun(props: ToolRunProps) {
  const groups: { type: 'views' | 'result' | 'normal'; items: ToolItem[] }[] = [];
  for (const item of props.items) {
    const type = props.previewAttachment && previewable(item) ? (isView(item) ? 'views' : 'result') : 'normal';
    const previous = groups.at(-1);
    if (previous?.type === type && type !== 'result') previous.items.push(item);
    else groups.push({ type, items: [item] });
  }
  return <>{groups.map(({ type, items }) => type === 'normal'
    ? <ToolActivity key={items[0]!.id} {...props} items={items} />
    : <ToolGallery key={items[0]!.id} {...props} items={items} />)}</>;
}

function ToolActivity({ t, items, previewAttachment, openStates, onSetOpenKeys }: ToolRunProps) {
  const running = items.some(item => item.status === 'running');
  const failed = items.filter(item => item.status === 'failed').length;
  const images = items.reduce((sum, item) => sum + (item.attachments?.filter(file => file.kind === 'image').length ?? 0), 0);
  const open = items.length === 1 || resolveToolGroupOpen(items, openStates, false);
  const listId = `run-${items[0]!.id}`;
  return (
    <div className={`tool-run ${failed ? 'has-failed' : ''}`}>
      {items.length > 1 && (
        <button type="button" className="tool-run-head" aria-expanded={open} aria-controls={listId} onClick={() => {
          const next = !open;
          onSetOpenKeys(items.map(itemOpenKey), next);
        }}>
          <span>{toolRunSummary(t, items)}</span>
          {images > 0 && <span className="tool-media-badge"><Icon name="files" />{t.tool.images(images)}</span>}
          {running && <span className="pulse" aria-hidden="true" />}
          {failed > 0 && <span className="tool-run-failed"><Icon name="alert" />{t.tool.run.failed(failed)}</span>}
          <Icon name="chevron" className="tool-run-chevron" />
        </button>
      )}
      {open && <ul className="tool-run-list" id={listId}>{items.map(item => <ToolRow key={item.id} t={t} item={item} previewAttachment={previewAttachment} openStates={openStates} onSetOpenKeys={onSetOpenKeys} />)}</ul>}
    </div>
  );
}

/** Fold a delegation run without letting streamed status changes reopen its details. */
function WorkerRun({ t, items, language, previewAttachment, openStates, onSetOpenKeys, onOpenWorker, selectedWorkerId }: {
  t: Messages; items: Extract<TranscriptItem, { kind: 'worker' }>[]; language: string; previewAttachment?: AttachmentPreviewLoader;
  openStates: ReadonlyMap<string, boolean>; onSetOpenKeys: SetToolOpenKeys;
  onOpenWorker?: (worker: WorkerItem) => void; selectedWorkerId?: string;
}) {
  const listId = useId();
  const keys = items.map(item => ({ id: `worker-group:${item.id}` }));
  const open = resolveToolGroupOpen(keys, openStates, false);
  const statuses = (['running', 'failed', 'stopped', 'ok'] as const)
    .map(status => ({ status, count: items.filter(item => item.status === status).length }))
    .filter(({ count }) => count > 0);
  return <div className="tool-run worker-group">
    <button type="button" className="tool-run-head worker-group-head" aria-expanded={open} aria-controls={listId}
      onClick={() => onSetOpenKeys(keys.map(key => key.id), !open)}>
      <Icon name="users" />
      <span className="worker-group-title">{t.tool.workerGroup(items.length)}</span>
      <span className="worker-group-statuses">{statuses.map(({ status, count }) => <span key={status} className={`tool-status ${status}`}>
        {status === 'running' && <span className="pulse" aria-hidden="true" />}
        <span>{count} {t.tool.status[status]}</span>
      </span>)}</span>
      <Icon name="chevron" className="tool-run-chevron" />
    </button>
    {open && <ul id={listId} className="tool-run-list worker-run">{items.map(item => <li key={item.id} data-transcript-id={item.id} className="tool-row"><HistoricalMessageFileScope scope={item.fileScope}><WorkerCard t={t} item={item} language={language} previewAttachment={previewAttachment} openStates={openStates} onSetOpenKeys={onSetOpenKeys} onOpenWorker={onOpenWorker} selectedWorkerId={selectedWorkerId} /></HistoricalMessageFileScope></li>)}</ul>}
  </div>;
}

const ignorePreviewDecision = async () => undefined;

function WorkerCard({ t, item, language, previewAttachment, openStates, onSetOpenKeys, onOpenWorker, selectedWorkerId }: {
  t: Messages; item: WorkerItem; language: string; previewAttachment?: AttachmentPreviewLoader;
  openStates: ReadonlyMap<string, boolean>; onSetOpenKeys: SetToolOpenKeys;
  onOpenWorker?: (worker: WorkerItem) => void; selectedWorkerId?: string;
}) {
  const previewId = useId();
  const openKey = `worker:${item.id}`;
  const open = !onOpenWorker && (openStates.get(openKey) ?? false);
  const tier = item.tier && item.tier in t.connection.tiers ? t.connection.tiers[item.tier as keyof Messages['connection']['tiers']] : item.tier;
  const detail = item.status === 'running' ? item.activity ?? item.summary : item.summary ?? item.activity;
  const label = item.label ?? t.tool.worker;
  return (
    <div className={`worker status-${item.status}${open ? ' worker-expanded' : ''}`}>
      <button type="button" className="worker-preview-toggle" aria-expanded={onOpenWorker ? undefined : open} aria-controls={onOpenWorker ? undefined : previewId} aria-pressed={onOpenWorker ? selectedWorkerId === item.id : undefined}
        title={open ? t.tool.hideWorkerPreview : t.tool.showWorkerPreview} onClick={() => onOpenWorker ? onOpenWorker(item) : onSetOpenKeys([openKey], !open)}>
        <span className="tool-icon" aria-hidden="true"><Icon name="users" /></span>
        <span className="tool-label worker-label">
          {tier && <span className="tier-badge">{tier}</span>}
          <span className="worker-name">{label}</span>
        </span>
        {item.toolCalls > 0 && <span className="tool-meta">{t.tool.workerCalls(item.toolCalls)}</span>}
        <span className={`tool-status ${item.status}`}>
          {item.status === 'running' ? <span className="pulse" aria-hidden="true" /> : <Icon name={item.status === 'ok' ? 'check' : item.status === 'failed' ? 'alert' : 'stop'} />}
          {t.tool.status[item.status]}
        </span>
        <Icon name="chevron" className="worker-preview-chevron" />
        <span className="visually-hidden">{open ? t.tool.hideWorkerPreview : t.tool.showWorkerPreview}</span>
      </button>
      {item.task && <p className="worker-task" title={item.task}><span>{t.tool.workerAssignment} </span>{item.task}</p>}
      {detail && detail !== item.task && <p className="worker-detail">{detail}</p>}
      {!onOpenWorker && <MessageAttachments t={t} files={item.attachments ?? []} load={previewAttachment} label={t.tool.resultAttachments} className="tool-attachments" />}
      {open && <section className="worker-preview" id={previewId} aria-label={t.tool.workerPreview(label)}>
        <p className="worker-preview-caption">{t.tool.workerReadOnly}</p>
        <div className="worker-preview-scroll" role="region" aria-label={t.tool.workerPreview(label)} tabIndex={0}>
          {item.preview?.length
            ? <TranscriptView t={t} items={item.preview} language={language} onDecide={ignorePreviewDecision} approvalsEnabled={false} previewAttachment={previewAttachment} />
            : <p className="worker-preview-empty">{t.tool.workerPreviewEmpty}</p>}
        </div>
      </section>}
    </div>
  );
}

function FileList({ t, files }: { t: Messages; files: ToolItem['files'] }) {
  return (
    <ul className="file-list" aria-label={t.tool.changed}>
      {files.map(file => (
        <li key={file.path}><Icon name="file" /><code>{file.path}</code><span className={`file-change ${file.change}`}>{t.tool.change[file.change]}</span></li>
      ))}
    </ul>
  );
}

function ApprovalCard({ t, item, onDecide, actionable }: { t: Messages; item: ApprovalItem; onDecide: (approvalId: string, decision: ApprovalDecisionInput) => Promise<void | boolean>; actionable: boolean }) {
  const [selected, setSelected] = useState<ApprovalDecisionInput>();
  const [error, setError] = useState(false);
  const locked = useRef(false);
  const decide = async (decision: ApprovalDecisionInput) => {
    if (locked.current || item.status !== 'pending' || !actionable) return;
    locked.current = true;
    setSelected(decision);
    setError(false);
    try {
      if (await onDecide(item.approvalId, decision) === false) throw new Error('Approval was not sent.');
      // Keep controls locked until the host's resolved event arrives; a successful RPC is not a grant.
    } catch {
      locked.current = false;
      setSelected(undefined);
      setError(true);
    }
  };
  const pending = item.status === 'pending';
  const choices = [
    { value: 'once', label: t.approval.allowOnce },
    { value: 'session', label: t.approval.allowSession },
    { value: 'reject', label: t.approval.deny },
  ] as const;
  const answer = item.by === 'policy' && item.status === 'granted' ? t.approval.byPolicy
    : choices.find(choice => choice.value === item.choice)?.label ?? t.approval.status[item.status as Exclude<ApprovalItem['status'], 'pending'>];
  return (
    <div className={`approval-card ${item.status}`} role={pending ? 'group' : undefined} aria-label={pending ? t.approval.title : undefined}>
      <div className="approval-head">
        <Icon name="shield" />
        <strong>{t.approval.title}</strong>
        {item.risk && <span className={`risk ${item.risk}`}>{t.approval.risk[item.risk]}</span>}
        {!pending && (
          <span className={`approval-status ${item.status}`}>
            {item.status === 'granted' && item.by === 'policy' ? t.approval.byPolicy : t.approval.status[item.status as Exclude<ApprovalItem['status'], 'pending'>]}
          </span>
        )}
      </div>
      <div className="approval-action"><Markdown text={item.action} /></div>
      {item.detail && <pre className="approval-detail">{item.detail}</pre>}
      {pending && actionable && (
        <div className="approval-options" aria-busy={Boolean(selected)}>
          {choices.map((choice, index) => <button key={choice.value} type="button" className={`approval-option${selected === choice.value ? ' selected' : ''}`} disabled={Boolean(selected)} onClick={() => void decide(choice.value)}>
            <span className="choice-number" aria-hidden="true">{index + 1}</span><span>{choice.label}</span>
            {selected === choice.value && <Icon name="check" />}
          </button>)}
        </div>
      )}
      {pending && selected && <p className="approval-feedback" role="status">{t.approval.submitting}</p>}
      {pending && !actionable && <p className="approval-feedback">{t.approval.inSource}</p>}
      {error && pending && <p className="form-error" role="alert">{t.approval.sendFailed}</p>}
      {!pending && <p className="approval-answer"><Icon name={item.status === 'granted' ? 'check' : item.status === 'rejected' ? 'close' : 'stop'} /><span>{answer}</span></p>}
    </div>
  );
}

function UsageLine({ t, item, language }: { t: Messages; item: UsageItem; language: string }) {
  const format = new Intl.NumberFormat(language);
  const parts: string[] = [];
  const usage = item.usage;
  if (usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined || usage.cachedInputTokens !== undefined)) {
    parts.push(t.chat.usage(
      usage.inputTokens === undefined ? undefined : format.format(usage.inputTokens),
      usage.outputTokens === undefined ? undefined : format.format(usage.outputTokens),
    ));
    // Historical providers may count cache separately from input. Preserve reported
    // fields without deriving a total, a hit rate, or treating missing usage as zero.
    if (usage.cachedInputTokens !== undefined) parts.push(t.chat.cachedInput(format.format(usage.cachedInputTokens)));
  }
  if (item.costUsd !== undefined) parts.push(t.chat.cost(item.costUsd.toFixed(item.costUsd < 0.1 ? 4 : 2)));
  if (item.model) parts.push(item.model);
  return <p className="usage-line">{parts.join(' · ')}</p>;
}

type Run = ToolItem[] | WorkerItem[];
/**
 * Consecutive tool calls as one run (it grows while the agent keeps calling tools and ends at its next
 * message), consecutive workers as another; every other item stays as it is.
 */
export function groupToolRuns(items: readonly TranscriptItem[]): (Exclude<TranscriptItem, ToolItem | WorkerItem> | Run)[] {
  const out: (Exclude<TranscriptItem, ToolItem | WorkerItem> | Run)[] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (item.kind === 'tool' || item.kind === 'worker') {
      if (Array.isArray(last) && last[0]!.kind === item.kind) (last as (ToolItem | WorkerItem)[]).push(item);
      else out.push([item] as Run);
    } else out.push(item);
  }
  return out;
}

export function TranscriptView({ t, items, language, onDecide, previewAttachment, approvalsEnabled = false, onOpenWorker, selectedWorkerId }: {
  t: Messages;
  items: TranscriptItem[];
  language: string;
  onDecide: (approvalId: string, decision: ApprovalDecisionInput) => Promise<void | boolean>;
  /** An observing view can open a worker in its own read-only inspector instead of inline. */
  onOpenWorker?: (worker: WorkerItem) => void;
  selectedWorkerId?: string;
  /** Explicitly enabled only for a managed session that can actually accept decisions. */
  approvalsEnabled?: boolean;
  /** Loads images the host kept a copy of (observed transcripts); without it every file is listed. */
  previewAttachment?: AttachmentPreviewLoader | undefined;
}) {
  const [openStates, setOpenStates] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const setToolOpenKeys: SetToolOpenKeys = (keys, open) => {
    setOpenStates(prev => {
      const next = new Map(prev);
      for (const key of keys) next.set(key, open);
      return next;
    });
  };
  return (
    <ol className="transcript">
      {groupToolRuns(items).map(item => {
        if (Array.isArray(item)) {
          const run = item as Run;
          return run[0]!.kind === 'tool'
            ? <li key={run[0]!.id} data-transcript-id={run[0]!.id} className="msg"><ToolRun t={t} items={run as ToolItem[]} previewAttachment={previewAttachment} openStates={openStates} onSetOpenKeys={setToolOpenKeys} /></li>
            : <li key={run[0]!.id} data-transcript-id={run[0]!.id} className="msg worker-row"><WorkerRun t={t} items={run as Extract<TranscriptItem, { kind: 'worker' }>[]} language={language} previewAttachment={previewAttachment} openStates={openStates} onSetOpenKeys={setToolOpenKeys} onOpenWorker={onOpenWorker} selectedWorkerId={selectedWorkerId} /></li>;
        }
        switch (item.kind) {
          case 'user':
            return <HistoricalMessageFileScope key={item.id} scope={item.fileScope}><UserMessage t={t} item={item} previewAttachment={previewAttachment} language={language} /></HistoricalMessageFileScope>;
          case 'assistant':
            return (
              <li key={item.id} data-transcript-id={item.id} className={`msg assistant ${item.streaming ? 'streaming' : ''}`} aria-busy={item.streaming || undefined}>
                <span className="visually-hidden">{t.chat.agent}: </span>
                <HistoricalMessageFileScope scope={item.fileScope}><Markdown text={item.text} /></HistoricalMessageFileScope>
                {!item.streaming && item.text.trim() && <div className="message-actions"><CopyButton text={item.text} label={t.chat.copyMessage} /></div>}
              </li>
            );
          case 'approval': return <li key={item.id} data-transcript-id={item.id} className="msg"><HistoricalMessageFileScope scope={item.fileScope}><ApprovalCard t={t} item={item} onDecide={onDecide} actionable={approvalsEnabled} /></HistoricalMessageFileScope></li>;
          case 'files': return <li key={item.id} data-transcript-id={item.id} className="msg"><div className="tool-card status-ok"><FileList t={t} files={item.files} /></div></li>;
          case 'notice':
            return (
              <li key={item.id} data-transcript-id={item.id} className={`msg notice ${item.reason === 'cancelled' ? 'info' : 'error'}`}>
                <Icon name={item.reason === 'cancelled' ? 'stop' : 'alert'} />
                <span>{item.reason === 'cancelled' ? t.chat.stopped : `${item.reason === 'failed' ? t.chat.failed : t.chat.agentError} ${item.text === 'native_context_limit' ? t.context.requestHeld : item.text ?? ''}`}</span>
              </li>
            );
          case 'usage': return <li key={item.id} data-transcript-id={item.id} className="msg"><UsageLine t={t} item={item} language={language} /></li>;
          case 'skills': return <li key={item.id} data-transcript-id={item.id} className="msg"><SkillLoadCard t={t} item={item} language={language} /></li>;
          case 'handoff':
            return (
              <li key={item.id} data-transcript-id={item.id} className={`msg handoff ${item.edge}`}>
                <span>{item.edge === 'start' ? t.handoff.carried(sourceLabel(item.runtime)) : t.handoff.here}</span>
              </li>
            );
        }
      })}
    </ol>
  );
}
