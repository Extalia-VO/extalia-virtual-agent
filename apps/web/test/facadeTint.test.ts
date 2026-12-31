import { describe, expect, it } from 'vitest';
import { MeshPhysicalMaterial } from 'three';
import { nextFacadeTint, tintFacadePane } from '../src/office/scene/environment/facadeTint';

describe('distant Building glazing', () => {
  it('darkens only the live pane, retains lighting and restores the exact source values without drift', () => {
    const pane = new MeshPhysicalMaterial({ color: '#7297af', opacity: 0.42, transparent: true, emissiveIntensity: 0.16 });
    const original = pane.color.clone();
    tintFacadePane(pane, original, 0.42, 1, 0);
    expect(pane.color.r).toBeLessThan(original.r);
    expect(pane.opacity).toBeCloseTo(0.86);
    tintFacadePane(pane, original, 0.42, 1, 1);
    expect(pane.opacity).toBeCloseTo(0.72);
    expect(pane.emissiveIntensity).toBe(0.16);
    for (let i = 0; i < 50; i++) tintFacadePane(pane, original, 0.42, 0.5, 1);
    expect(pane.opacity).toBeCloseTo(0.57);
    tintFacadePane(pane, original, 0.42, 0, 0);
    expect(pane.color.getHex()).toBe(0x7297af);
    expect(pane.opacity).toBe(0.42);
    tintFacadePane(pane, original, 0, 1, 0);
    expect(pane.opacity).toBe(0);
    pane.dispose();
  });

  it('masks the simplified rooms immediately and clears once the real rooms return', () => {
    let tint = nextFacadeTint(0, true, true, 0);
    expect(tint).toBe(1);
    expect(nextFacadeTint(tint, false, true, 1)).toBe(0);
    tint = nextFacadeTint(tint, false, true, 0.04);
    expect(tint).toBeGreaterThan(0);
    expect(tint).toBeLessThan(1);
    expect(nextFacadeTint(tint, false, false, 0)).toBe(0);
    for (let i = 0; i < 15; i++) tint = nextFacadeTint(tint, false, true, 1 / 60);
    expect(tint).toBe(0);
  });
});
