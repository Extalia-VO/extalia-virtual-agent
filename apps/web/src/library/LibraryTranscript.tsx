import type { PortableMessage } from '@extalia/core';
import { useState } from 'react';
import { stripAnsi } from '../chat/ansi';
import { Markdown } from '../chat/Markdown';
import type { Messages } from '../i18n';
import { Icon } from '../ui/Icon';
import { UserMessage } from '../chat/UserMessage';

const LIMIT = 200;

function Collapsed({ t, message }: { t: Messages; message: PortableMessage }) {
  const [open, setOpen] = useState(false);
  const role = t.history.roles[message.role];
  const id = `library-message-${message.index}`;
  return (
    <div className="tool-card">
      <button type="button" className="disclosure flush" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <Icon name="chevron" />{open ? t.history.hideMessage : t.history.showMessage(role)}
      </button>
      {open && <pre className="tool-output" id={id} tabIndex={0}>{stripAnsi(message.content)}</pre>}
    </div>
  );
}

/** Read-only transcript of an imported conversation; tool and system messages start collapsed. */
export function LibraryTranscript({ t, messages, latest = false }: { t: Messages; messages: readonly PortableMessage[]; latest?: boolean }) {
  const [all, setAll] = useState(false);
  const shown = all ? messages : latest ? messages.slice(-LIMIT) : messages.slice(0, LIMIT);
  return (
    <>
      <ol className="transcript library-transcript">
        {shown.map(message => {
          switch (message.role) {
            case 'user':
              return <UserMessage key={message.index} t={t} item={{ kind: 'user', id: `library-${message.index}`, text: message.content, at: message.createdAt }} />;
            case 'assistant':
              return <li key={message.index} data-transcript-id={`library-${message.index}`} className="msg assistant"><span className="visually-hidden">{t.history.roles.assistant}: </span><Markdown text={message.content} /></li>;
            default:
              return <li key={message.index} data-transcript-id={`library-${message.index}`} className="msg"><Collapsed t={t} message={message} /></li>;
          }
        })}
      </ol>
      {!all && messages.length > LIMIT && <button type="button" className="button small" onClick={() => setAll(true)}>{t.history.showAll(messages.length)}</button>}
    </>
  );
}
