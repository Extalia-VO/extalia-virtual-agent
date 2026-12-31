import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OfficeFloorLabel } from '../src/office/scene/environment/OfficeRenderStats';
import { describe, expect, it, vi } from 'vitest';
import { OfficeLabelRegistry } from '../src/office/scene/OfficeLabel';

describe('Office DOM labels', () => {
  it('publishes one stable set for a Strict Mode remount and releases it on floor change', async () => {
    const labels = new OfficeLabelRegistry(), notify = vi.fn();
    const unsubscribe = labels.subscribe(notify);
    const initial = labels.read();
    const cleanup = [];
    for (let i = 0; i < 30; i++) {
      const key = String(i);
      labels.register(key, createElement('span', { key }, 'First mount'))();
      cleanup.push(labels.register(key, createElement('span', { key }, 'Remounted')));
    }
    expect(labels.read()).toBe(initial);
    await Promise.resolve();
    expect(notify).toHaveBeenCalledTimes(1);
    const placed = labels.read();
    expect(placed.map(row => row.key)).toEqual(cleanup.map((_, i) => String(i)));
    expect(labels.read()).toBe(placed);
    for (const remove of cleanup) remove();
    await Promise.resolve();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(labels.read()).toEqual([]);
    expect(placed).toHaveLength(30);
    unsubscribe();
  });

  it('isolates canvases, ignores a stale cleanup and does not notify an unmounted view', async () => {
    const labels = new OfficeLabelRegistry(), other = new OfficeLabelRegistry();
    const notify = vi.fn(), stop = labels.subscribe(notify);
    const removeOld = labels.register('tag', createElement('span', null, 'Old label'));
    const current = createElement('span', null, 'Updated label');
    const remove = labels.register('tag', current);
    removeOld();
    stop();
    await Promise.resolve();
    expect(labels.read()).toEqual([current]);
    expect(other.read()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    remove();
    await Promise.resolve();
    expect(labels.read()).toEqual([]);
  });
});

it('keeps the active floor code and localized name together outside the projected room labels', () => {
  const label = (floor: 1 | 2 | 3, language: 'id' | 'en') =>
    renderToStaticMarkup(createElement(OfficeFloorLabel, { floor, language }));
  expect(label(1, 'id')).toContain('<strong>F1</strong><span>Area Kerja &amp; Fasilitas Bersama</span>');
  expect(label(2, 'id')).toContain('<strong>F2</strong><span>Kepemimpinan, Kolaborasi &amp; Pengetahuan</span>');
  expect(label(3, 'en')).toContain('<strong>F3</strong><span>Intelligence &amp; Multi-Engine</span>');
});
