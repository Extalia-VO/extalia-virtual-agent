/* global document */
/**
 * Exercise recipient isolation against a local Vite mock host. No real agent
 * access. Use the Playwright and Chrome variables documented in office-fps.mjs.
 * node tooling/bench/observe-prompt-pin.mjs [port]
 */
import assert from 'node:assert/strict';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const port = Number(process.argv[2] ?? 5398);
const executablePath = process.env.CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined);
const browser = await chromium.launch({ executablePath });
try {
  for (const language of ['en', 'id']) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(15000);
    await page.goto(`http://127.0.0.1:${port}/?mock=ready&observed`);
    if (language === 'id') {
      await page.locator('nav').getByText('Settings', { exact: true }).first().click();
      await page.getByRole('combobox', { name: 'Language' }).click();
      await page.getByRole('option', { name: /Indonesia/ }).click();
    }
    await page.locator('nav').getByText(language === 'en' ? 'Observe' : 'Pantau', { exact: true }).first().click();
    const heading = page.locator('.observe-session-heading h2');
    const footer = page.locator('.observe-composer-region');
    const pin = footer.locator('.observe-prompt-pin');
    const draft = footer.locator('.observed-codex-prompt textarea');
    const source = 'Refactor the router';
    const worker = 'Polish the conversation view';
    const text = 'Review routing using the pinned recipient';
    const choose = async title => {
      const toggle = page.locator('.observe-mobile-list-toggle');
      if (await toggle.isVisible()) await toggle.click();
      const nav = page.locator('.observe-session-nav');
      await nav.locator('input[type=search]').fill(title);
      const result = nav.getByText(title, { exact: true });
      for (let depth = 0; depth < 3 && !await result.isVisible(); depth++) {
        await nav.locator('article button[aria-expanded="false"]').first().click();
      }
      await nav.getByText(title, { exact: true }).click();
      await heading.getByText(title, { exact: true }).waitFor();
    };
    await draft.fill(text);
    await footer.locator('input[type=file]').setInputFiles({
      name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic draft attachment'),
    });
    await footer.locator('.composer-chip').waitFor();
    assert.equal(await heading.innerText(), source);
    await pin.getByRole('button').click();
    await pin.getByText(new RegExp(source)).waitFor();
    if (language === 'id') await page.setViewportSize({ width: 390, height: 844 });
    await choose(worker);
    if (language === 'en') {
      await page.addLocatorHandler(page.locator('.approval-inbox button[data-autofocus]'), async button => button.click());
      const verifyComposer = async region => {
        await region.locator('.composer-chip').waitFor();
        assert.equal(await region.locator('.observed-codex-prompt textarea').inputValue(), text);
        assert.ok((await region.locator('.observe-prompt-pin').innerText()).includes(source));
        assert.equal(await region.locator('.composer-chip').count(), 1);
      };
      await page.locator('button[data-page=office]').first().click();
      const row = page.locator('.office-agent-row').filter({ has: page.locator('button.office-agent[title*="Polish the conversation view"]') }).first();
      await row.waitFor();
      await page.locator('.office-loading').waitFor({ state: 'detached', timeout: 120000 });
      await row.locator('.office-agent-toggle').click();
      await row.locator('button[data-focus-key^="rowopen:"]').click();
      await verifyComposer(page.locator('.session-dialog'));
      await page.locator('.session-dialog-close').click();
      await page.locator('button[data-page=chat]').first().click();
      await verifyComposer(page.locator('.chat'));
      await page.locator('button[data-page=observe]').first().click();
      await choose(worker);
    }
    assert.equal(await draft.inputValue(), text);
    assert.ok((await pin.innerText()).includes(source));
    assert.ok(await footer.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.equal(await footer.locator('.composer-chip').count(), 1);
    await footer.locator('.composer-chip-remove').click();
    await footer.locator('button.send-button').click();
    await page.waitForFunction(() => document.querySelector('.observed-codex-prompt textarea')?.value === '');
    const transcript = page.locator('.observe-transcript-region');
    assert.equal(await transcript.getByText(text, { exact: true }).count(), 0);
    await pin.getByRole('button', { name: language === 'en' ? 'Open pinned session' : 'Buka sesi tersemat' }).click();
    assert.equal(await heading.innerText(), source);
    await transcript.getByText(text, { exact: true }).first().waitFor();
    await draft.fill('Only for the original session');
    await choose(worker);
    await pin.getByRole('button', { name: language === 'en' ? 'Unpin' : 'Lepas sematan' }).click();
    assert.equal(await draft.inputValue(), '');
    await choose(source);
    assert.equal(await draft.inputValue(), 'Only for the original session');
    assert.deepEqual(errors, []);
    console.log(language, page.viewportSize(), 'recipient, transcript and draft verified');
    await page.close();
  }
} finally { await browser.close(); }
