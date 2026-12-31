import { useSyncExternalStore } from 'react';
import { MESSAGES, officeInteriorText, type Language } from '../../../i18n';
import { getOfficeFps, subscribeOfficeFps } from './renderStats';
import { getGraphicsPreference, getGraphicsProfile, setGraphicsPreference, subscribeRenderBudget, type GraphicsPreference } from './renderBudget';
import './officeRenderStats.css';

/** Native-resolution, readout and graphics selector; only this small overlay subscribes to FPS changes. */
export function OfficeRenderStats({ language }: { language: Language }) {
  const fps = useSyncExternalStore(subscribeOfficeFps, getOfficeFps, getOfficeFps);
  const preference = useSyncExternalStore(subscribeRenderBudget, getGraphicsPreference, getGraphicsPreference);
  const profile = useSyncExternalStore(subscribeRenderBudget, getGraphicsProfile, getGraphicsProfile);
  const text = MESSAGES[language].office;
  const label = fps === null ? text.renderFpsWaiting : text.renderFpsLabel(fps);
  const graphics = text.graphics;
  return <div className="office-render-stats">
    <span role="status" aria-live="off" aria-label={label} title={label}>
      {text.renderFps} {fps ?? '—'}
    </span>
    <select aria-label={graphics.label} title={graphics.label} value={preference}
      onChange={event => setGraphicsPreference(event.currentTarget.value as GraphicsPreference)}>
      <option value="auto">{graphics.auto} · {graphics[profile]}</option>
      <option value="normal">{graphics.normal}</option>
      <option value="light">{graphics.light}</option>
    </select>
  </div>;
}

const floorNames = {
  1: 'Workforce & Shared Facilities',
  2: 'Leadership, Collaboration & Knowledge',
  3: 'Intelligence & Multi-Engine',
} as const;

export function OfficeFloorLabel({ language, floor }: { language: Language; floor: keyof typeof floorNames }) {
  const name = officeInteriorText(language, floorNames[floor]);
  return <div className="floor-label"><strong>F{floor}</strong><span>{name}</span></div>;
}
