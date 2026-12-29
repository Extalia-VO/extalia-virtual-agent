/** Convey the source independently of the editable title and conversation text. */
export function DiscordMark({ label }: { label?: string }) {
  return <svg role={label ? 'img' : undefined} aria-label={label} aria-hidden={!label} focusable="false"
    viewBox="0 0 24 24" width="1.15em" height="1.15em" style={{ verticalAlign: '-.18em', marginInlineEnd: '.35em' }} fill="currentColor">
    {label && <title>{label}</title>}
    <path fillRule="evenodd" d="M4.4 5a19 19 0 0 1 4.4-1.5l.6 1.2a17.5 17.5 0 0 1 5.2 0l.6-1.2A19 19 0 0 1 19.6 5c2.6 3.8 3.6 7.6 3.3 11.9a18.4 18.4 0 0 1-5.6 3l-1.2-1.8 1.8-.9-.5-.4a13.5 13.5 0 0 1-10.8 0l-.5.4 1.8.9-1.2 1.8a18.4 18.4 0 0 1-5.6-3C.8 12.6 1.8 8.8 4.4 5ZM6.5 12.4a2 2.35 0 1 0 4 0 2 2.35 0 1 0-4 0Zm7 0a2 2.35 0 1 0 4 0 2 2.35 0 1 0-4 0Z" />
  </svg>;
}
