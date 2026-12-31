import { useState, type ComponentProps, type ReactNode } from 'react';
import { delegationCalls } from './delegationCalls';
import type { TranscriptItem } from '../chat/transcript';
import { Icon } from '../ui/Icon';
import { DelegationTree } from './DelegationTree';

/** A local view preference. Switching views cannot change the selected worker or prompt recipient. */
export function DelegationViews({ children, items, ...props }: Omit<ComponentProps<typeof DelegationTree>, 'calls'> & { children: ReactNode; items: readonly TranscriptItem[] }) {
  const [byStatus, setByStatus] = useState(false);
  const { t, rows } = props;
  const calls = delegationCalls(items);
  if (!rows.length && !calls.length) return null;
  if (!rows.length) return <DelegationTree {...props} calls={calls} />;
  return <div className="delegation-views">
    <div className="delegation-switch" role="group" aria-label={t.observer.subagents}>
      <button type="button" aria-pressed={!byStatus} onClick={() => setByStatus(false)}><Icon name="mission" />{t.observer.delegationTree}</button>
      <button type="button" aria-pressed={byStatus} onClick={() => setByStatus(true)}><Icon name="diagnostics" />{t.observer.byStatus}</button>
    </div>
    {byStatus ? children : <DelegationTree {...props} calls={calls} />}
  </div>;
}
