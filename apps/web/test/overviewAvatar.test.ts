import { describe, expect, it, vi } from 'vitest';
import { Color, Group, InstancedMesh, Matrix4, Vector3 } from 'three';
import { createOverviewAvatar, overviewAvatarVisible, updateDetailedAvatar } from '../src/office/scene/avatars/OverviewAvatar';
import { createCharacterMotion } from '../src/office/scene/movement/walkCycle';

describe('tiny Office figures', () => {
  it('uses hysteresis, and always reveals a selected mover or a close-up', () => {
    expect(overviewAvatarVisible(18, false, false)).toBe(true);
    expect(overviewAvatarVisible(29, true, false)).toBe(true);
    expect(overviewAvatarVisible(29, false, false)).toBe(false);
    expect(overviewAvatarVisible(32, true, false)).toBe(false);
    expect(overviewAvatarVisible(18, true, true)).toBe(false);
    expect(overviewAvatarVisible(0, false, false)).toBe(false);
  });

  it('skips hidden rig transforms and applies the latest mover position on reveal', () => {
    const mover = new Group(), detail = new Group(), bone = new Group();
    mover.add(detail); detail.add(bone);
    detail.updateMatrixWorld = updateDetailedAvatar;
    const visit = vi.spyOn(bone, 'updateMatrixWorld');
    detail.visible = false;
    mover.position.set(3, 4, 5); bone.position.y = 1;
    mover.updateMatrixWorld(true);
    expect(visit).not.toHaveBeenCalled();
    detail.visible = true;
    mover.updateMatrixWorld(true);
    expect(visit).toHaveBeenCalledOnce();
    expect(new Vector3().setFromMatrixPosition(bone.matrixWorld).toArray()).toEqual([3, 5, 5]);
  });

  it.each([1.45, 1.7, 1.95])('keeps a %s m mover seated and walking with a single instanced mesh', heightMeters => {
    const figure = createOverviewAvatar({ identityId: 'fixture', presentation: 'feminine', hairColor: '#302b2c',
      skinTone: '#a9765e', heightMeters, clothing: { bottom: '#abc123', bottomCut: 'skirt' } });
    expect(figure.colors).toContainEqual(new Color('#302b2c'));
    expect(figure.colors).toContainEqual(new Color('#a9765e'));
    expect(figure.colors).toContainEqual(new Color('#abc123'));
    const mesh = new InstancedMesh(undefined, undefined, figure.colors.length);
    const motion = createCharacterMotion(false);
    const read = (index: number) => {
      const matrix = new Matrix4();
      mesh.getMatrixAt(index, matrix);
      return new Vector3().setFromMatrixPosition(matrix);
    };
    const render = (reduced = false) => figure.pose(mesh, motion, .46, .22, 1, reduced);
    render();
    render(); // Unchanged standing pose needs no second GPU upload.
    expect(mesh.instanceMatrix.version).toBe(1);
    const head = read(2);
    expect(head.y).toBeCloseTo(heightMeters - .1, 1);
    motion.walk = 1; motion.phase = Math.PI / 2;
    render();
    expect(read(6).z).toBeGreaterThan(read(12).z);
    render(true);
    expect(read(6).z).toBeCloseTo(read(12).z);
    motion.walk = 0; motion.sit = 1; motion.clip = 'typing';
    render();
    expect(read(2).y).toBeLessThan(head.y);
    expect(read(5).z).toBeGreaterThan(.25);
    expect(mesh.instanceMatrix.array.every(Number.isFinite)).toBe(true);
    expect(mesh.instanceMatrix.version).toBe(4);
  });
});
