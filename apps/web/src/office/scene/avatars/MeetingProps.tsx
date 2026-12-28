import { writingX, writingZ } from './meetingActivity';
import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  BoxGeometry,
  CanvasTexture,
  CylinderGeometry,
  MeshStandardMaterial,
  PlaneGeometry,
  SRGBColorSpace,
  type Group,
} from 'three';
import {
  LAPTOP_BASE_HEIGHT,
  LAPTOP_DEPTH,
  LAPTOP_LID_HEIGHT,
  LAPTOP_WIDTH,
  meetingPropPose,
  type MeetingPropRole,
} from './meetingPropPose';

export interface MeetingPropsProps {
  role: MeetingPropRole;
  progress: { current: number };
  edge: number;
  top: number;
  reducedMotion?: boolean;
}

const HINGE_INSET = 0.008;
const HINGE_Z = LAPTOP_DEPTH / 2 - HINGE_INSET;
const SCREEN_W = LAPTOP_WIDTH - 0.022;
const SCREEN_H = LAPTOP_DEPTH - 0.028;

// Shared laptop geometry & static materials.
const BASE_GEO = new BoxGeometry(LAPTOP_WIDTH, LAPTOP_BASE_HEIGHT, LAPTOP_DEPTH);
const KEYBOARD_GEO = new BoxGeometry(LAPTOP_WIDTH - 0.036, 0.002, LAPTOP_DEPTH * 0.48);
const TRACKPAD_GEO = new BoxGeometry(0.095, 0.0015, 0.062);
const HINGE_GEO = new CylinderGeometry(0.0045, 0.0045, LAPTOP_WIDTH * 0.72, 8);
const LID_GEO = new BoxGeometry(LAPTOP_WIDTH, LAPTOP_LID_HEIGHT, LAPTOP_DEPTH);
const SCREEN_GEO = new PlaneGeometry(SCREEN_W, SCREEN_H);

const CHASSIS_MAT = new MeshStandardMaterial({ color: '#c4cad0', roughness: 0.34, metalness: 0.72 });
const DARK_KEY_MAT = new MeshStandardMaterial({ color: '#262b31', roughness: 0.62, metalness: 0.15 });
const TRACKPAD_MAT = new MeshStandardMaterial({ color: '#aeb5bc', roughness: 0.38, metalness: 0.55 });
const HINGE_MAT = new MeshStandardMaterial({ color: '#394048', roughness: 0.45, metalness: 0.65 });

// Shared notebook & pen geometry & materials.
const NOTEBOOK_HEIGHT = 0.012;
const NOTEBOOK_Y_OFFSET = -LAPTOP_BASE_HEIGHT / 2 + NOTEBOOK_HEIGHT / 2;
const PEN_RADIUS = 0.0042;
const PEN_Y_OFFSET = -LAPTOP_BASE_HEIGHT / 2 + PEN_RADIUS;

const NOTEBOOK_COVER_GEO = new BoxGeometry(0.185, NOTEBOOK_HEIGHT, 0.245);
const NOTEBOOK_PAGES_GEO = new BoxGeometry(0.172, 0.009, 0.232);
const NOTEBOOK_PAGE_TOP_GEO = new PlaneGeometry(0.168, 0.228);
const NOTEBOOK_SPINE_GEO = new BoxGeometry(0.014, 0.0135, 0.246);
const NOTEBOOK_BAND_GEO = new BoxGeometry(0.006, 0.0138, 0.248);
const PEN_BODY_GEO = new CylinderGeometry(PEN_RADIUS, PEN_RADIUS, 0.142, 8);
const PEN_TIP_GEO = new CylinderGeometry(PEN_RADIUS, 0.0008, 0.016, 8);
const PEN_CLIP_GEO = new BoxGeometry(0.002, 0.002, 0.034);

const NOTEBOOK_COVER_MAT = new MeshStandardMaterial({ color: '#2f4552', roughness: 0.78 });
const NOTEBOOK_PAGES_MAT = new MeshStandardMaterial({ color: '#f2ece1', roughness: 0.88 });
const NOTEBOOK_SPINE_MAT = new MeshStandardMaterial({ color: '#22333d', roughness: 0.7 });
const NOTEBOOK_BAND_MAT = new MeshStandardMaterial({ color: '#a86443', roughness: 0.62 });
const PEN_BODY_MAT = new MeshStandardMaterial({ color: '#2b3036', roughness: 0.35, metalness: 0.55 });
const PEN_TRIM_MAT = new MeshStandardMaterial({ color: '#c9a66b', roughness: 0.28, metalness: 0.78 });

/** Draws subtle presentation slide lines into a single emissive texture (1 draw call). */
function createScreenTexture(): CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 176;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#071219';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Subtle header accent bar.
  ctx.fillStyle = '#73d4de';
  ctx.fillRect(22, 24, 118, 9);

  // Presentation text lines.
  ctx.fillStyle = '#d9f4f7';
  const widths = [132, 108, 120, 82];
  widths.forEach((w, i) => ctx.fillRect(22, 52 + i * 22, w, 5));

  // Minimal 3-bar chart on the right.
  ctx.fillStyle = '#6ec6d1';
  [30, 50, 72].forEach((h, i) => ctx.fillRect(178 + i * 20, 140 - h, 13, h));

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/** Draws ruled lines onto a single cream page texture (replaces 6 line meshes). */
function createNotebookPageTexture(): CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 176;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#f2ece1';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#c4cfd4';
  for (let y = 26; y <= 152; y += 18) {
    ctx.fillRect(16, y, 96, 1.5);
  }

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

let sharedPageMat: MeshStandardMaterial | null = null;
function getNotebookPageMaterial(): MeshStandardMaterial {
  if (!sharedPageMat) {
    const map = createNotebookPageTexture();
    sharedPageMat = new MeshStandardMaterial({
      color: map ? '#ffffff' : '#f2ece1',
      map: map ?? undefined,
      roughness: 0.88,
    });
  }
  return sharedPageMat;
}

function LaptopProp({ progress, edge, top }: Omit<MeetingPropsProps, 'role'>) {
  const root = useRef<Group>(null);
  const hinge = useRef<Group>(null);
  const screenTex = useMemo(() => createScreenTexture(), []);
  // Pure dark surface until `lit > 0`; emissiveMap reveals the slide cleanly.
  const screenMat = useRef<MeshStandardMaterial>(null);
  useEffect(() => () => screenTex?.dispose(), [screenTex]);

  useFrame(() => {
    const group = root.current;
    if (!group) return;
    const p = progress.current;
    if (!Number.isFinite(p) || p <= 0.001) {
      group.visible = false;
      return;
    }
    const pose = meetingPropPose(p, edge, top);
    group.visible = true;
    group.position.set(0, pose.y, pose.z);
    if (hinge.current) {
      hinge.current.rotation.x = pose.angle;
    }
    if (screenMat.current) screenMat.current.emissiveIntensity = pose.lit * .85;
  });

  // In hinge-local coords the lid extends toward -Z; rotating +angle around +X
  // swings the lid up so the inner screen (-Y when closed) faces the user (-Z).
  const lidCenterZ = -(LAPTOP_DEPTH / 2 - HINGE_INSET);

  return (
    <group ref={root} name="meeting-prop-laptop" visible={false}>
      <mesh geometry={BASE_GEO} material={CHASSIS_MAT} castShadow receiveShadow />
      <mesh
        geometry={KEYBOARD_GEO}
        material={DARK_KEY_MAT}
        position={[0, LAPTOP_BASE_HEIGHT / 2 + 0.0006, 0.026]}
      />
      <mesh
        geometry={TRACKPAD_GEO}
        material={TRACKPAD_MAT}
        position={[0, LAPTOP_BASE_HEIGHT / 2 + 0.0005, -0.058]}
      />
      <mesh
        geometry={HINGE_GEO}
        material={HINGE_MAT}
        position={[0, LAPTOP_BASE_HEIGHT / 2 + 0.001, HINGE_Z]}
        rotation={[0, 0, Math.PI / 2]}
      />
      <group ref={hinge} position={[0, LAPTOP_BASE_HEIGHT / 2, HINGE_Z]}>
        <mesh
          geometry={LID_GEO}
          material={CHASSIS_MAT}
          position={[0, LAPTOP_LID_HEIGHT / 2, lidCenterZ]}
          castShadow
        />
        <mesh
          geometry={SCREEN_GEO}
          position={[0, -0.0005, lidCenterZ]}
          rotation={[Math.PI / 2, 0, 0]}
        >
          <meshStandardMaterial ref={screenMat} color="#0b1116" emissive="#ffffff" emissiveMap={screenTex}
            emissiveIntensity={0} roughness={.24} metalness={.08} />
        </mesh>
      </group>
    </group>
  );
}

function NotesProp({ progress, edge, top, reducedMotion }: Omit<MeetingPropsProps, 'role'>) {
  const root = useRef<Group>(null);
  const pen = useRef<Group>(null);
  const pageMat = useMemo(() => getNotebookPageMaterial(), []);

  useFrame(({ clock }) => {
    const group = root.current;
    if (!group) return;
    const p = progress.current;
    if (!Number.isFinite(p) || p <= 0.001) {
      group.visible = false;
      return;
    }
    const pose = meetingPropPose(p, edge, top);
    group.visible = true;
    group.position.set(0, pose.y, pose.z);
    if (pen.current) {
      const t = reducedMotion ? 0 : clock.elapsedTime;
      const grip = Math.min(1, Math.max(0, (p - .62) / .15));
      const tilt = grip * 1.02;
      pen.current.rotation.set(tilt, .38 * grip, 0, 'YXZ');
      pen.current.position.set(
        .118 * (1 - grip) + (writingX(t) - .017) * grip,
        PEN_Y_OFFSET + grip * .006 + .087 * Math.sin(tilt),
        (writingZ(t) - .042) * grip);
    }
  });

  // Notebook and pen bottoms sit flush at -LAPTOP_BASE_HEIGHT / 2 (y = top when seated).
  return (
    <group ref={root} name="meeting-prop-notes" visible={false}>
      <group position={[0, NOTEBOOK_Y_OFFSET, 0]}>
        <mesh geometry={NOTEBOOK_COVER_GEO} material={NOTEBOOK_COVER_MAT} castShadow receiveShadow />
        <mesh
          geometry={NOTEBOOK_PAGES_GEO}
          material={NOTEBOOK_PAGES_MAT}
          position={[0.006, 0.0022, 0]}
        />
        <mesh
          geometry={NOTEBOOK_PAGE_TOP_GEO}
          material={pageMat}
          position={[0.006, 0.0068, 0]}
          rotation={[-Math.PI / 2, 0, 0]}
        />
        <mesh
          geometry={NOTEBOOK_SPINE_GEO}
          material={NOTEBOOK_SPINE_MAT}
          position={[-0.089, 0, 0]}
        />
        <mesh
          geometry={NOTEBOOK_BAND_GEO}
          material={NOTEBOOK_BAND_MAT}
          position={[0.068, 0, 0]}
        />
      </group>
      <group ref={pen}>
        <mesh geometry={PEN_BODY_GEO} material={PEN_BODY_MAT} rotation={[Math.PI / 2, 0, 0]} castShadow />
        <mesh
          geometry={PEN_TIP_GEO}
          material={PEN_TRIM_MAT}
          position={[0, 0, 0.079]}
          rotation={[-Math.PI / 2, 0, 0]}
        />
        <mesh
          geometry={PEN_CLIP_GEO}
          material={PEN_TRIM_MAT}
          position={[0.0046, 0.001, -0.044]}
        />
      </group>
    </group>
  );
}

/** Seated meeting props anchored at floor (local +Z toward table). */
export function MeetingProps({ role, progress, edge, top, reducedMotion }: MeetingPropsProps) {
  if (role === 'laptop') {
    return <LaptopProp progress={progress} edge={edge} top={top} />;
  }
  if (role === 'notes') {
    return <NotesProp reducedMotion={reducedMotion ?? false} progress={progress} edge={edge} top={top} />;
  }
  return null;
}
