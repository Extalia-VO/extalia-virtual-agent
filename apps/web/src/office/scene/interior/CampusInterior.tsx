import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useFrame } from '@react-three/fiber';
import type { Group } from 'three';
import { useSolarEnvironment } from '../Environment';
import { showOverviewModels } from '../environment/overviewLod';
import { createOverviewInterior } from './overviewInterior';

/** Switch only the rendering parent. The collision registry reads the original named floor roots. */
export function CampusInterior({ campus, children }: { campus: boolean; children: ReactNode }) {
  const full = useRef<Group>(null), distant = useRef<Group>(null);
  const geometry = useMemo(() => createOverviewInterior(), []);
  const { state } = useSolarEnvironment();
  useEffect(() => () => { geometry.solid.dispose(); geometry.light.dispose(); }, [geometry]);
  useFrame(({ gl }) => {
    if (!full.current || !distant.current) return;
    const simplified = campus && showOverviewModels();
    if (distant.current.visible !== simplified) gl.shadowMap.needsUpdate = true;
    full.current.visible = !simplified;
    distant.current.visible = simplified;
  });
  return <>
    <group ref={full} name="office-detailed-interiors" userData={{ officeSkipHiddenRenderTransforms: true, officeDetailedInteriors: true }}>
      {children}
    </group>
    <group ref={distant} name="office-overview-interior" visible={false} userData={{ officeCollision: false }}>
      <mesh geometry={geometry.solid} receiveShadow castShadow>
        <meshStandardMaterial vertexColors roughness={0.84} />
      </mesh>
      <mesh geometry={geometry.light}>
        <meshBasicMaterial vertexColors toneMapped={false} color={state.factors.interiorLightFactor > 0 ? '#fff3df' : '#888c8e'} />
      </mesh>
    </group>
  </>;
}
