import type * as React from 'react';
import { isValidElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CampusTraffic, TRAFFIC_INSTANCES } from '../src/office/scene/CampusTraffic';
import type * as MobilityModels from '../src/office/scene/CampusMobilityModels';
import { createMobilityFallbackModels, disposeMobilityLibrary, type MobilityGeometry, type MobilityLibrary } from '../src/office/scene/CampusMobilityModels';
import { isMobilityVehicle, PARKED_VEHICLES, type MobilityModel } from '../src/office/scene/campusMobilityLayout';
import { getRenderBudget, setGraphicsPreference } from '../src/office/scene/environment/renderBudget';

const mocks = vi.hoisted(() => ({ models: null as MobilityLibrary | null, cleanups: [] as (() => void)[] }));

vi.mock('react', async original => ({
  ...await original<typeof React>(),
  useMemo: <T>(create: () => T): T => create(),
  useEffect: (effect: React.EffectCallback) => {
    const cleanup = effect();
    if (cleanup) mocks.cleanups.push(cleanup);
  },
  useSyncExternalStore: <T>(_subscribe: unknown, snapshot: () => T): T => snapshot(),
}));

vi.mock('../src/office/scene/CampusMobilityModels', async original => ({
  ...await original<typeof MobilityModels>(),
  useCampusMobilityModels: (enabled = true) => enabled ? mocks.models : null,
}));

afterEach(() => {
  mocks.cleanups.splice(0).forEach(cleanup => cleanup());
  if (mocks.models) disposeMobilityLibrary(mocks.models);
  mocks.models = null;
  setGraphicsPreference('auto');
});

function batchGeometries(): MobilityLibrary {
  const models = new Map<MobilityModel, MobilityGeometry>();
  for (const child of CampusTraffic().props.children.flat() as unknown[]) {
    if (!isValidElement<{ model?: MobilityModel; geometry?: MobilityGeometry }>(child)) continue;
    const { model, geometry } = child.props;
    if (model && geometry) models.set(model, geometry);
  }
  return models;
}

describe('Office vehicle assets', () => {
  it('uses the loaded model for parked and road traffic in Light and keeps a fallback for missing assets', () => {
    const parked = PARKED_VEHICLES[0]!.model;
    const road = [...TRAFFIC_INSTANCES.keys()].find(model => model !== parked && isMobilityVehicle(model))!;
    const modelNames = [parked, road];
    setGraphicsPreference('light');
    const initial = batchGeometries();
    for (const model of modelNames) expect(initial.get(model)?.wheels?.hubs).toHaveLength(4);
    mocks.models = createMobilityFallbackModels(modelNames);
    const light = batchGeometries();
    for (const model of modelNames) expect(light.get(model)).toBe(mocks.models.get(model));
    expect(getRenderBudget().trafficCars).toBe(4);
    setGraphicsPreference('normal');
    const normal = batchGeometries();
    for (const model of modelNames) expect(normal.get(model)).toBe(light.get(model));
  });
});
