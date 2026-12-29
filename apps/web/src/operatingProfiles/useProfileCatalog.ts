import type { OperatingProfile } from '@extalia/core';
import type { AgentHostApi } from '@extalia/platform';
import { useEffect, useState } from 'react';

/** The profile library is optional on older hosts. Do not carry a result across hosts. */
export function useProfileCatalog(agents: AgentHostApi, scope: string, enabled = true) {
  const [catalog, setCatalog] = useState<{ agents: AgentHostApi; scope: string; profiles: OperatingProfile[] }>();
  useEffect(() => {
    if (!enabled || !agents.listOperatingProfiles) return;
    let live = true;
    void agents.listOperatingProfiles().then(
      profiles => { if (live) setCatalog({ agents, scope, profiles }); },
      () => { if (live) setCatalog(undefined); },
    );
    return () => { live = false; };
  }, [agents, scope, enabled]);
  return catalog?.agents === agents && catalog.scope === scope ? catalog.profiles : undefined;
}
