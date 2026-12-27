/* global window, document */
/**
 * Run against a local development-mode Vite preview with the same Playwright
 * and Chrome environment variables as office-fps.mjs. Uses the mock host only.
 * node tooling/bench/office-recovery.mjs [port]
 */
import assert from 'node:assert/strict';
import { openMockOffice, officeBrowserArgs } from './office-browser.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const port = Number(process.argv[2] ?? 5399);
const executablePath = process.env.CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined);
const browser = await chromium.launch({ executablePath, args: officeBrowserArgs(process.platform) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}/?mock=ready&officeLoad=2&carSeed=20261030`);
  const ready = async () => {
    console.log('Waiting for a healthy Office canvas');
    await page.waitForFunction(() => {
      const renderer = window.__EXTALIA_BENCH__?.renderer;
      return renderer?.domElement.isConnected && !renderer.getContext().isContextLost()
        && document.querySelector('.office-stage[data-render-state="ready"]') && !document.querySelector('.office-loading');
    }, null, { timeout: 120_000 });
    const frames = await page.evaluate(async () => (await window.__EXTALIA_BENCH__.measure(600)).renderedFrames);
    assert.ok(frames > 0, 'The replacement scene must submit frames');
    return frames;
  };
  await openMockOffice(page);
  const initial = await ready();
  const prompt = page.locator('.office-prompt-dock textarea');
  await prompt.fill('Unsent recovery draft');
  await prompt.blur();
  const source = page.getByRole('combobox', { name: 'Agent source filter' });
  await source.click();
  await page.getByRole('option', { name: 'Extalia Native', exact: true }).click();
  const toolbar = page.locator('.office-toolbar button[aria-pressed]').filter({ hasText: /Switch to/ });
  const frames = [];
  for (const mobile of [false, true]) {
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    const canvas = await page.evaluateHandle(() => window.__EXTALIA_BENCH__.renderer.domElement);
    await canvas.evaluate(node => {
      const extension = node.getContext('webgl2')?.getExtension('WEBGL_lose_context');
      if (!extension) throw new Error('WEBGL_lose_context unavailable');
      extension.loseContext();
    });
    const escape = page.locator('.office-render-recovery').getByRole('button', { name: 'Switch to 2D view' });
    await escape.waitFor();
    console.log('WebGL loss detected', { mobile });
    await escape.focus();
    await page.keyboard.press('Enter');
    await page.locator('.office-fallback-2d').waitFor();
    await page.waitForFunction(() => document.activeElement?.matches('.office-toolbar button[aria-pressed="true"]'));
    assert.equal(await canvas.evaluate(node => node.isConnected), false);
    await canvas.dispose();
    assert.equal(await prompt.inputValue(), 'Unsent recovery draft');
    if (mobile) await toolbar.click();
    else await page.locator('.office-fallback-2d').getByRole('button', { name: 'Switch to 3D Office' }).click();
    await page.waitForFunction(() => document.activeElement?.matches('.office-toolbar button[aria-pressed="false"]'));
    frames.push(await ready());
    assert.equal(await prompt.inputValue(), 'Unsent recovery draft');
    assert.match(await source.innerText(), /Extalia Native/);
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ initial, recoveredFrames: frames, browser: browser.version() }));
} finally {
  await browser.close();
}
