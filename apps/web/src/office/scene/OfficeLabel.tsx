import { createContext, useContext, useId, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { useFrame } from '@react-three/fiber';
import type { Group } from 'three';
import type { Point3 } from './layout';
import { createOfficeLabelProjection } from './officeLabelProjection';

/** One DOM commit for a scene update, including Strict Mode's cleanup and remount. */
export class OfficeLabelRegistry {
  private entries = new Map<string, ReactElement>();
  private snapshot: readonly ReactElement[] = [];
  private listeners = new Set<() => void>();
  private scheduled = false;

  read = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  register(id: string, content: ReactElement) {
    this.entries.set(id, content);
    this.publish();
    return () => {
      if (this.entries.get(id) !== content) return;
      this.entries.delete(id);
      this.publish();
    };
  }

  private publish() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.snapshot = Array.from(this.entries.values());
      for (const listener of this.listeners) listener();
    });
  }
}

const Labels = createContext<OfficeLabelRegistry | null>(null);

function LabelContents({ registry }: { registry: OfficeLabelRegistry }) {
  return useSyncExternalStore(registry.subscribe, registry.read, registry.read);
}

/** Canvas bridges this context into the scene. The surrounding DOM owns the
 * labels, so removing a floor never has to unmount nested React roots. */
export function OfficeLabelLayer({ children }: { children: ReactNode }) {
  const [registry] = useState(() => new OfficeLabelRegistry());
  return <Labels.Provider value={registry}>
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      {children}
      <LabelContents registry={registry} />
    </div>
  </Labels.Provider>;
}

export function OfficeLabel({ children, position, center, style, zIndexRange }: {
  children: ReactNode; position: Point3; center: boolean; style?: CSSProperties; zIndexRange: [number, number];
}) {
  const registry = useContext(Labels);
  const id = useId();
  const element = useRef<HTMLDivElement>(null);
  const anchor = useRef<Group>(null);
  const [project] = useState(createOfficeLabelProjection);
  useLayoutEffect(() => registry?.register(id,
    <div key={id} ref={element} className="office-label-anchor">
      <div style={{ position: 'absolute', transform: center ? 'translate3d(-50%,-50%,0)' : 'none', ...style }}>
        {children}
      </div>
    </div>), [registry, id, center, style, children]);
  useFrame(({ camera, size }) => {
    if (anchor.current && element.current) project(anchor.current, camera, size, zIndexRange, element.current);
  });
  return <group ref={anchor} position={position} />;
}
