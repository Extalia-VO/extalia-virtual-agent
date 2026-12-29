export function TelegramMark({ label }: { label?: string }) {
  return <svg role={label ? 'img' : undefined} aria-label={label} aria-hidden={!label} focusable="false"
    viewBox="0 0 24 24" width="1.15em" height="1.15em" style={{ verticalAlign: '-.18em', marginInlineEnd: '.35em' }} fill="currentColor">
    {label && <title>{label}</title>}
    <path fillRule="evenodd" d="M12 1a11 11 0 1 0 0 22 11 11 0 0 0 0-22ZM5 11.6l12.7-5.1q1-.4.85.72l-2 10.1q-.25 1.2-1.3.6l-5.1-3.7 5.1-5-6.6 4.1-3.5-.85q-1-.3-.15-.87Z" />
  </svg>;
}
