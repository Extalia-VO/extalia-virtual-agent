import { useRef } from 'react';
import type { PromptAttachment } from '@extalia/platform';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import type { AttachmentPreviewLoader } from './attachments';
import { MessageAttachments } from './MessageAttachments';
import type { PromptQueueControl, PromptQueueView } from './promptQueueModel';

type Props = { t: Messages; files: readonly PromptAttachment[]; load: AttachmentPreviewLoader };

/** All previews use the same bounded thumbnail cache and keyboard viewer as the transcript. */
export function QueueAttachments({ t, files, load, limit, onExpand }: Props & { limit?: number; onExpand?: () => void }) {
  if (!files.length) return null;
  const visible = files.slice(0, limit), more = files.length - visible.length;
  return <div className={limit ? 'queue-media mini' : 'queue-media'}>
    <MessageAttachments t={t} label={t.composer.sentAttachments} load={load}
      files={visible.map(file => ({ name: file.name, kind: file.kind, size: file.size, ref: file.id }))} />
    {more > 0 && <button type="button" className="queue-more" aria-label={t.promptQueue.moreFiles(more)} onClick={onExpand}>+{more}</button>}
  </div>;
}

export function QueueEditFiles({ t, edit, control, load, disabled }: Omit<Props, 'files'> & {
  edit: NonNullable<PromptQueueView['edit']>; control: PromptQueueControl; disabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  if (!edit.attachments) return null;
  const locked = disabled || edit.uploading;
  return <>
    <div className="queue-edit-files">
      {edit.attachments.map(file => <div className="queue-edit-file" key={file.id}>
        <QueueAttachments t={t} files={[file]} load={load} limit={1} />
        <span className="queue-filename" title={file.name}>{file.name}</span>
        <button type="button" disabled={locked} aria-label={`${t.composer.removeFile} ${file.name}`}
          onClick={() => control.removeEditAttachment(file.id)}><Icon name="close" /></button>
      </div>)}
      <input type="file" multiple hidden ref={input} disabled={locked} onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        if (files.length) void control.addEditFiles(files);
      }} />
      <button type="button" className="queue-add-file" disabled={locked} title={t.composer.attach} aria-label={t.composer.attach}
        onClick={() => input.current?.click()}><Icon name="paperclip" /></button>
    </div>
    {edit.uploading && <span role="status">{t.composer.uploading}</span>}
    {edit.attachmentError && <span role="alert">{edit.attachmentError === 'tooMany' ? t.composer.tooMany
      : edit.attachmentError === 'tooLarge' ? t.promptQueue.fileTooLarge : t.composer.uploadFailed}</span>}
  </>;
}
