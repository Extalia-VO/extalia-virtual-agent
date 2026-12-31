import { stableRunningFirst } from '@extalia/platform';
import { useMemo, useState } from 'react';

/** Remember only the order of active siblings in this mounted tree. */
export function useStableRunningFirst<T>(
  newest: readonly T[], id: (item: T) => string, running: (item: T) => boolean,
): readonly T[] {
  const [previous, setPrevious] = useState<string[]>([]);
  const { ordered, current } = useMemo(() => {
    const ordered = stableRunningFirst(previous, newest, id, running);
    return { ordered, current: ordered.filter(running).map(id) };
  }, [previous, newest, id, running]);
  if (previous.length !== current.length || current.some((key, index) => previous[index] !== key)) {
    setPrevious(current);
  }
  return ordered;
}
