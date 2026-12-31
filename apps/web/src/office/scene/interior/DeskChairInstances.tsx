 
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useFrame } from '@react-three/fiber';
import type { BufferGeometry, Group, InstancedMesh } from 'three';
import { Frustum, Matrix4, MeshStandardMaterial, Sphere, type OrthographicCamera } from 'three';
import { ProceduralOfficeChairMeshes, EXECUTIVE_CHAIR_COLOR, TASK_CHAIR_COLOR } from './prefabs/furniture/OfficeChair';
import { CHAIR_SLIDE, CHAIR_TURN, chairOffset, deskChairMotion, deskChairRegistry, type DeskChairMotion, type DeskChairVariant, type RegisteredDeskChair } from './deskChairs';
import { mergeChair } from './chairGeometry';
import { distantChair, distantChairShape } from './chairLod';
import { overviewFlags, pixelsPerMetre } from '../environment/overviewLod';
import { useOfficeChairModel } from './chairModels';

const scratch = { offset: new Matrix4(), turn: new Matrix4(), out: new Matrix4() };

function writeChair(target: InstancedMesh, index: number, chair: RegisteredDeskChair, pull: number, side: 1 | -1) {
  const { back, turn } = chairOffset(pull, chair.resourceId, side);
  scratch.offset.makeTranslation(0, 0, -back);
  scratch.turn.makeRotationY(turn);
  scratch.out.multiplyMatrices(chair.matrix, scratch.offset).multiply(scratch.turn);
  target.setMatrixAt(index, scratch.out);
}

/** Every movable chair of one variant on one floor, as a single instanced draw. */
function ChairVariant({ floor, variant, motion }: { floor: 1 | 2 | 3; variant: DeskChairVariant; motion: DeskChairMotion }) {
  const template = useRef<Group>(null);
  const [backup, setGeometry] = useState<BufferGeometry | null>(null);
  const authored = useOfficeChairModel(variant);
  const geometry = authored ?? backup;
  const material = useMemo(() => new MeshStandardMaterial({ vertexColors: true, roughness: 0.74, metalness: 0.14 }), []);
  useLayoutEffect(() => {
    if (!template.current) return;
    const merged = mergeChair(template.current);
    setGeometry(merged);
    return () => merged?.dispose();
  }, []);
  useEffect(() => () => material.dispose(), [material]);
  const version = useSyncExternalStore(deskChairRegistry.subscribe, deskChairRegistry.version);
  const chairs = useMemo(() => { void version; return deskChairRegistry.onFloor(floor, variant); }, [floor, variant, version]);
  const mesh = useRef<InstancedMesh>(null);
  const frame = useRef({
    view: new Matrix4(), world: new Matrix4(), projected: new Matrix4(), frustum: new Frustum(), sphere: new Sphere(),
    distant: false, version: -1, includeAll: false, colourCount: 0, total: 0, shadows: [] as RegisteredDeskChair[],
  });
  useLayoutEffect(() => {
    const target = mesh.current;
    if (!target) return;
    chairs.forEach((chair, index) => writeChair(target, index, chair, motion.pull(chair.resourceId), motion.side(chair.resourceId)));
    target.count = chairs.length;
    target.instanceMatrix.needsUpdate = true;
    frame.current.version = -1;
    frame.current.total = frame.current.colourCount = chairs.length;
    target.onBeforeRender = () => { target.count = frame.current.colourCount; };
  }, [chairs, geometry, motion]);
  useFrame(({ camera, gl, size }) => {
    const target = mesh.current;
    if (!target || !geometry) return;
    for (let node = target.parent; node; node = node.parent) if (!node.visible) return;
    const state = frame.current;
    const ortho = camera as OrthographicCamera;
    const enabled = overviewFlags.detailCull && ortho.isOrthographicCamera;
    const distant = enabled && distantChairShape(pixelsPerMetre(ortho, size.height, 1), state.distant);
    target.geometry = distant ? distantChair(geometry) : geometry;
    state.projected.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const moved = !state.view.equals(state.projected) || !state.world.equals(target.matrixWorld);
    // Include all casters while moving or refreshing the directional shadow map.
    const shadow = gl.shadowMap;
    const includeAll = !enabled || (shadow.enabled && (moved || shadow.autoUpdate || shadow.needsUpdate));
    target.count = state.total;
    if (!moved && state.version === motion.version() && state.includeAll === includeAll && state.distant === distant) return;
    state.distant = distant;
    state.view.copy(state.projected);
    state.world.copy(target.matrixWorld);
    state.version = motion.version();
    state.includeAll = includeAll;
    if (enabled) state.frustum.setFromProjectionMatrix(state.projected.multiply(target.matrixWorld));
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    let active = 0;
    for (const chair of chairs) {
      if (enabled && geometry.boundingSphere) {
        // Even a fully pulled-out, rotated chair must fit inside this seat envelope.
        state.sphere.copy(geometry.boundingSphere).applyMatrix4(chair.matrix);
        state.sphere.radius += CHAIR_SLIDE + geometry.boundingSphere.center.length() * CHAIR_TURN + .04;
        if (!state.frustum.intersectsSphere(state.sphere)) {
          if (includeAll) state.shadows.push(chair);
          continue;
        }
      }
      writeChair(target, active++, chair, motion.pull(chair.resourceId), motion.side(chair.resourceId));
    }
    state.colourCount = active;
    for (const chair of state.shadows) {
      writeChair(target, active++, chair, motion.pull(chair.resourceId), motion.side(chair.resourceId));
    }
    state.shadows.length = 0;
    target.count = state.total = active;
    target.boundingSphere = null;
    target.instanceMatrix.needsUpdate = true;
  });
  return <>
    <group ref={template} visible={false}><ProceduralOfficeChairMeshes highBack={variant === 'executive'} color={variant === 'executive' ? EXECUTIVE_CHAIR_COLOR : TASK_CHAIR_COLOR} /></group>
    {/* Geometry/material are supplied by reference; Fiber can still dispose each mesh's instance buffers. */}
    {geometry && chairs.length > 0 && <instancedMesh name={`${authored ? 'blender' : 'procedural'}-chairs-${variant}-floor-${floor}`} key={chairs.length} ref={mesh} args={[geometry, material, chairs.length]} castShadow receiveShadow frustumCulled={false} />}
  </>;
}

/** The desk chairs of one furnished floor; mounted inside that floor's group so they share its visibility. */
export function DeskChairInstances({ floor, motion = deskChairMotion }: { floor: 1 | 2 | 3; motion?: DeskChairMotion }) {
  return <>
    <ChairVariant floor={floor} variant="task" motion={motion} />
    <ChairVariant floor={floor} variant="executive" motion={motion} />
  </>;
}
