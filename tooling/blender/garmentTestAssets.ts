import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import type { fitCollarEdge } from '../../apps/web/src/office/scene/avatars/sourceGarmentFit';

const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
export const THREE = await import(webRequire.resolve('three').replace(/three\.cjs$/, 'three.module.js'));
const { GLTFLoader } = await import(webRequire.resolve('three/examples/jsm/loaders/GLTFLoader.js'));
export type SkinnedMesh = Parameters<typeof fitCollarEdge>[0];
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AVATAR_ROOT = path.resolve(TEST_DIR, '../../apps/web/public-assets/avatars');

// Exercise the production loader, including sparse morphs. Keep material names
// but skip image decoding in Node. The source files are never rewritten.
export async function loadMeshes(relPath: string) {
  const bytes = fs.readFileSync(path.join(AVATAR_ROOT, relPath));
  const size = bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.subarray(20, 20 + size).toString('utf8'));
  json.materials = json.materials.map(({ name }: { name: string }) => ({ name }));
  delete json.textures;
  delete json.images;
  const header = Buffer.from(JSON.stringify(json));
  if (header.length > size) throw new Error('Material stub exceeds GLB chunk');
  bytes.fill(32, 20, 20 + size);
  header.copy(bytes, 20);
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, '');
  const meshes: SkinnedMesh[] = [];
  scene.traverse((child: SkinnedMesh) => { if (child.isSkinnedMesh) meshes.push(child); });
  return meshes;
}

export function landmark(mesh: SkinnedMesh, name: string) {
  const idx = mesh.skeleton.bones.findIndex(b => b.name === name);
  return mesh.position.clone().setFromMatrixPosition(mesh.skeleton.boneInverses[idx]!.clone().invert());
}
