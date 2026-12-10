'use strict';

// FIVE THINGS THE SCREEN REVIEW OF 9 DEC 2026 FOUND, pinned in a real
// browser against the shipped stylesheets (native.css, then app.css), on the
// smallest DOM that reproduces each:
//
// 1. Version H's desktop bar points `--one-ink` at the bar's white ink, and
//    the desktop back button drew its disc in `--one-surface` (white in the
//    light) with its chevron in `--one-ink`: a white circle with no arrow.
// 2. On a phone, Homeroom bot's New chat borrows the drawer's back disc
//    (features/ai/new-chat-bar.ts) while the bot tab's own header arrow
//    (App._BACK_SLOT 'ai-screen') stays: two backs side by side.
// 3. On a phone, the charter's and the plan's own disc in their head went
//    to the Hub, as the header's drawer disc beside it did: two backs.
// 4. In the dark a kit modal and a grouped card in it were the same
//    #1c1c1e, so the edit-profile popup's fields lost their card.
// 5. In the dark a disabled primary button was the sun at 45%, which on
//    the dark card reads as a solid gold button, not a pale one.
//
// Skipped (with the reason) where Playwright or Chromium is unavailable.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const NATIVE = fs.readFileSync(path.join(ROOT, 'public/usernode-native/v1/native.css'), 'utf8');
const APP = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');

async function launch() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch {
    try { ({ chromium } = require('playwright-core')); } catch { return { skip: 'Playwright is not installed' }; }
  }
  try { return { browser: await chromium.launch({ headless: true, args: ['--no-sandbox'] }) }; } catch (err) {
    return { skip: `Chromium will not launch here: ${String(err.message || err).slice(0, 300)}` };
  }
}

/** A page at `width` with the two stylesheets and `body` under `<html class=htmlClass>`. */
async function render(browser, { width, htmlClass = '', body }) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.setContent(`<!DOCTYPE html><html class="${htmlClass}"><head></head><body>${body}</body></html>`);
  await page.addStyleTag({ content: NATIVE });
  await page.addStyleTag({ content: APP });
  return page;
}

function rgb(str) {
  const m = String(str).match(/[\d.]+/g).map(Number);
  return { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 };
}
function luminance({ r, g, b }) {
  const lin = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(x, y) {
  const [a, b] = [luminance(x), luminance(y)].sort((p, q) => q - p);
  return (a + 0.05) / (b + 0.05);
}

// The header as the shell renders it with the menu (#platform-tabs) beside it.
const BAR = (left) => `
  <nav id="platform-tabs"></nav>
  <header id="platform-header"><div class="h-7 shrink-0 flex items-center gap-1.5 min-w-0 platform-header-left">${left}</div></header>`;
const HEADER_BACK = '<a id="back-btn" class="inline-flex items-center justify-center w-7 h-7 rounded-full" href="#communities"><svg id="back-icon-arrow" class="w-5 h-5"></svg></a>';
const DRAWER_BACK = '<button type="button" data-nav-drawer-back="" aria-label="Back"><svg class="w-5 h-5"></svg></button>';

test('review fixes, in a real browser', async (t) => {
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  t.after(() => browser.close());

  await t.test('the desktop back disc shows its chevron on the blue bar, light and dark', async () => {
    for (const htmlClass of ['', 'dark']) {
      const page = await render(browser, { width: 1440, htmlClass, body: BAR(HEADER_BACK) });
      const { color, bg } = await page.$eval('#back-btn', (el) => {
        const s = getComputedStyle(el);
        return { color: s.color, bg: s.backgroundColor };
      });
      const ratio = contrast(rgb(color), rgb(bg));
      assert.ok(ratio >= 3, `${htmlClass || 'light'}: chevron ${color} on disc ${bg} is ${ratio.toFixed(2)}:1, under 3:1`);
      await page.close();
    }
  });

  await t.test('a phone draws one back where the drawer lends its disc', async () => {
    const page = await render(browser, { width: 390, body: BAR(HEADER_BACK + DRAWER_BACK) });
    assert.equal(await page.$eval('#back-btn', (el) => getComputedStyle(el).display), 'none');
    assert.notEqual(await page.$eval('[data-nav-drawer-back]', (el) => getComputedStyle(el).display), 'none');
    await page.close();
  });

  await t.test('the header keeps its own back where no drawer disc is drawn', async () => {
    const page = await render(browser, { width: 390, body: BAR(HEADER_BACK) });
    assert.notEqual(await page.$eval('#back-btn', (el) => getComputedStyle(el).display), 'none');
    await page.close();
  });

  await t.test("the charter's and the plan's own disc yields to the drawer's on a phone", async () => {
    const pageBack = '<button type="button" class="dev-ws-page-back" data-ws-page-back=""></button>';
    const body = BAR(DRAWER_BACK) + `
      <div id="dev-workshop">
        <section class="dev-ws-plan" data-ws-charter-page=""><div class="dev-ws-planhead" id="charter-head">${pageBack}</div></section>
        <section class="dev-ws-plan" data-ws-plan-page=""><div class="dev-ws-planhead" id="plan-head">${pageBack}<img class="dev-ws-plan-bot" alt=""></div></section>
      </div>`;
    const page = await render(browser, { width: 390, body });
    const shown = await page.$$eval('[data-ws-page-back]', (els) => els.map((el) => getComputedStyle(el).display));
    assert.deepEqual(shown, ['none', 'none']);
    // The charter's head held the disc alone: no empty 44px row is left.
    assert.equal(await page.$eval('#charter-head', (el) => getComputedStyle(el).display), 'none');
    // The plan's head keeps the bot's badge.
    assert.notEqual(await page.$eval('#plan-head', (el) => getComputedStyle(el).display), 'none');
    await page.close();

    // Without the drawer's disc (a desktop), the page's own stays.
    const desk = await render(browser, { width: 1440, body: body.replace(DRAWER_BACK, '') });
    const kept = await desk.$$eval('[data-ws-page-back]', (els) => els.map((el) => getComputedStyle(el).display));
    assert.ok(kept.every((d) => d !== 'none'), `page backs hidden on desktop: ${kept}`);
    await desk.close();
  });

  const SHEET = `
    <div class="un-modal un-in"><div class="flex flex-col px-4 pb-5 platform-modal-card" id="profile-edit-sheet">
      <section class="mb-4"><div class="un-group"><div class="un-group-row px-4 py-2"><input id="name" class="w-full bg-transparent border-0"></div></div></section>
      <button id="save" class="w-full px-4 min-h-[44px] rounded-lg bg-violet-600 text-white" disabled>Save</button>
      <button id="go" class="w-full px-4 min-h-[44px] rounded-lg bg-violet-600 text-white">Go</button>
    </div></div>`;

  await t.test("a grouped card stands off a kit modal's own fill in the dark", async () => {
    const page = await render(browser, { width: 1440, htmlClass: 'dark', body: SHEET });
    const { group, modal } = await page.evaluate(() => ({
      group: getComputedStyle(document.querySelector('.un-group')).backgroundColor,
      modal: getComputedStyle(document.querySelector('.un-modal')).backgroundColor,
    }));
    assert.notEqual(group, modal, `group ${group} is the modal's own ${modal}`);
    await page.close();
  });

  await t.test('a disabled primary button is not the sun in the dark; an enabled one still is', async () => {
    const page = await render(browser, { width: 1440, htmlClass: 'dark', body: SHEET });
    const look = (sel) => page.$eval(sel, (el) => {
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, opacity: Number(s.opacity) };
    });
    const off = await look('#save');
    const on = await look('#go');
    const sun = rgb(on.bg);
    assert.ok(sun.r > 200 && sun.g > 180 && sun.b < 120, `the enabled primary is no longer the sun: ${on.bg}`);
    const o = rgb(off.bg);
    // Not a yellow: its channels sit close together (a neutral), whatever its opacity.
    const spread = Math.max(o.r, o.g, o.b) - Math.min(o.r, o.g, o.b);
    assert.ok(spread < 40, `the disabled primary is still a colour: ${off.bg}`);
    await page.close();
  });
});
