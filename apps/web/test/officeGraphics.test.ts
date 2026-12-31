import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOverviewInterior } from '../src/office/scene/interior/overviewInterior';
import { FLOOR_HEIGHT } from '../src/office/scene/layout';
import { overviewPlants } from '../src/office/scene/overviewPlanting';

describe('Office graphics preferences', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  it('selects a light initial workload for an integrated GPU, including ultrawide and portrait displays', async () => {
    const graphics = await import('../src/office/scene/environment/renderBudget');
    graphics.initializeGraphics(() => ({ renderer: 'Intel Iris Xe' }));
    expect(graphics.getGraphicsPreference()).toBe('auto');
    expect(graphics.getGraphicsProfile()).toBe('light');
    const budget = graphics.getRenderBudget();
    expect(graphics.getEffectiveRenderBudgetLevel()).toBe(graphics.LIGHTWEIGHT_RENDER_BUDGET_LEVEL);
    expect(budget.liveBeams).toBe(0);
    expect(budget.trafficCars).toBeLessThan(graphics.RENDER_BUDGET_LEVELS[2]!.trafficCars);
    for (const [width, height] of [[3440, 1440], [1080, 1920], [1280, 720], [390, 844]] as const) {
      const ratio = graphics.budgetPixelRatio(budget, 2, width, height);
      expect(ratio).toBeLessThanOrEqual(1);
      expect(width * height * ratio ** 2).toBeLessThanOrEqual(1280 * 720 + 1e-6);
    }
  });

  it('honours a saved override and falls back only after sustained slow Auto windows', async () => {
    const storage = { getItem: () => 'normal', setItem: vi.fn() };
    vi.stubGlobal('localStorage', storage);
    const g = await import('../src/office/scene/environment/renderBudget');
    g.initializeGraphics(() => ({ renderer: 'Apple M3 Max' }));
    expect(g.observeGraphicsSpeed(2, 8)).toBe(0);
    expect(g.getGraphicsProfile()).toBe('normal');
    g.setGraphicsPreference('auto');
    const listener = vi.fn(), unsubscribe = g.subscribeRenderBudget(listener);
    let slow = 0;
    for (const fps of [8, 15, 30, 17, NaN, 20, 25]) slow = g.observeGraphicsSpeed(slow, fps);
    expect(slow).toBe(2);
    expect(g.getGraphicsProfile()).toBe('normal');
    expect(g.observeGraphicsSpeed(slow, 29.9)).toBe(0);
    expect(listener).toHaveBeenCalledOnce();
    expect(g.getGraphicsProfile()).toBe('light');
    unsubscribe();
    g.setGraphicsPreference('normal');
    expect(storage.setItem).toHaveBeenLastCalledWith(g.GRAPHICS_KEY, 'normal');
    expect(g.getRenderBudget().liveBeams).toBe(6);
    g.setGraphicsPreference('auto');
    expect(g.getGraphicsProfile()).toBe('light');
    expect(listener).toHaveBeenCalledOnce();
  });

  it('works without local storage and does not reclassify on every canvas mount', async () => {
    const denied = () => { throw Error('denied'); };
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
    const g = await import('../src/office/scene/environment/renderBudget');
    g.initializeGraphics(() => ({ renderer: 'Intel UHD Graphics' }));
    g.initializeGraphics(denied);
    expect(g.getGraphicsProfile()).toBe('light');
    g.setGraphicsPreference('normal');
    expect(g.getGraphicsProfile()).toBe('normal');
  });

  it('trials a lower resolution at 80 FPS only when targeting high refresh', async () => {
    const g = await import('../src/office/scene/environment/renderBudget');
    const normal = g.createBudgetController(), fast = g.createBudgetController();
    for (let i = 0; i < g.SLOW_WINDOWS; i++) {
      g.updateBudget(normal, { fps: 80 });
      g.updateBudget(fast, { fps: 80 }, undefined, g.HIGH_REFRESH_TARGET_FPS);
    }
    expect(normal.probe).toBeUndefined();
    expect(fast.probe?.direction).toBe('down');
    for (let i = 0; i < g.PROBE_SAMPLE_WINDOWS; i++) g.updateBudget(fast, { fps: 80 }, undefined, g.HIGH_REFRESH_TARGET_FPS);
    expect(fast.level).toBe(normal.level);
  });
});

describe('Building overview geometry', () => {
  it('covers all furnished floors with two bounded, vertex-coloured meshes', () => {
    const { solid, light } = createOverviewInterior();
    try {
      for (const part of [solid, light]) {
        part.computeBoundingBox();
        expect(part.boundingBox!.min.y).toBeLessThan(FLOOR_HEIGHT);
        expect(part.boundingBox!.max.y).toBeGreaterThan(2 * FLOOR_HEIGHT);
        expect(part.getAttribute('color').count).toBe(part.getAttribute('position').count);
        expect(part.getAttribute('position').array.every(Number.isFinite)).toBe(true);
      }
      expect((solid.index!.count + light.index!.count) / 3).toBeLessThan(15000);
    } finally { solid.dispose(); light.dispose(); }
  });

  it('keeps a raised tree and shrub at stable coordinates and skips missing models', () => {
    const catalog = new Map([
      ['oak', { id: 'oak', kind: 'tree' as const, width: 3, height: 5, triangles: 5000 }],
      ['bush', { id: 'bush', kind: 'garden' as const, width: 2, height: 1, triangles: 3000 }],
    ]);
    const placements = ['oak', 'bush', 'missing'].map(id => ({ id, x: 7, y: 4, z: -8, height: 2 }));
    const plants = overviewPlants(placements, catalog);
    expect(plants).toEqual(overviewPlants(placements, catalog));
    expect(plants.trunks).toHaveLength(1);
    expect(plants.foliage).toHaveLength(6);
    expect(plants.foliage[5]!.matrix.elements.slice(12, 15)).toEqual([7, 5, -8]);
    const stem = plants.trunks[0]!.matrix.elements;
    expect(stem[13] - stem[5] / 2).toBeCloseTo(4);
  });
});
