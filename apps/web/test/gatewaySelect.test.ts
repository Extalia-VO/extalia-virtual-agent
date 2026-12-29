import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n';
import { GatewaySelect, gatewayMatches } from '../src/pages/settings/GatewaySelect';

describe('Gateway destination picker', () => {
  it('matches all search words across names, ids and descriptions without losing duplicate names or the empty choice', () => {
    const options = [
      { value: '', label: 'No project' },
      { value: 'alpha', label: 'Café', description: 'site/one' },
      { value: 'beta', label: 'Café', description: 'site/two' },
    ];
    expect(gatewayMatches(options, '   ')).toEqual(options);
    expect(gatewayMatches(options, 'cafe\u0301')).toEqual(options.slice(1));
    expect(gatewayMatches(options, 'Two   CAFÉ')).toEqual([options[2]]);
    expect(gatewayMatches(options, 'alpha one')).toEqual([options[1]]);
    expect(gatewayMatches(options, 'nonexistent')).toEqual([]);
    expect(gatewayMatches(options, 'project')).toEqual([options[0]]);
  });

  it('keeps the last destination searchable in a large catalog', () => {
    const rows = Array.from({ length: 540 }, (_, n) => ({ value: String(n), label: 'team ' + n }));
    expect(gatewayMatches(rows, '539')).toEqual([rows.at(-1)]);
  });

  it('renders a named combobox with explicit chat and stale choices in both languages', () => {
    for (const t of [MESSAGES.en, MESSAGES.id]) {
      const d = t.gatewaySettings.discord;
      const onChange = vi.fn();
      const render = (value: string, disabled = false) => renderToStaticMarkup(createElement(GatewaySelect, {
        t, id: 'destination', label: d.workspace, value, disabled, placeholder: d.missing, onChange,
        options: [{ value: '', label: d.noProject }, { value: 'demo', label: 'Demo' }],
      }));
      expect(render('')).toContain('role="combobox"');
      expect(render('')).toContain('for="destination"');
      expect(render('')).toContain('value="' + d.noProject + '"');
      expect(render('demo')).toContain('value="Demo"');
      expect(render('stale')).toContain('placeholder="' + d.missing + '"');
      expect(render('stale')).toContain('value=""');
      expect(render('demo', true)).toContain('disabled');
      expect(onChange).not.toHaveBeenCalled();
    }
  });
});
