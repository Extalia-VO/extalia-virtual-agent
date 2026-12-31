import { useEffect, useState, type ReactNode } from 'react';

// Keep adjacent zones hot through quick floor changes. Expire only visual resources,
// never the collision graph, desk registry, agent destinations or traffic simulation.
export const ZONE_GRACE_MS = 8000;

export function useResidentZone(active: boolean) {
  const [resident, setResident] = useState(active);
  // Re-enter synchronously: a previously evicted floor must be batched before paint.
  if (active && !resident) setResident(true);
  useEffect(() => {
    if (active || !resident) return;
    const timer = setTimeout(() => setResident(false), ZONE_GRACE_MS);
    return () => clearTimeout(timer);
  }, [active, resident]);
  return active || resident;
}

/** The parent still controls visibility while this render-only subtree is warm. */
export function WorldZone({ active, children }: { active: boolean; children: ReactNode }) {
  return useResidentZone(active) ? children : null;
}
