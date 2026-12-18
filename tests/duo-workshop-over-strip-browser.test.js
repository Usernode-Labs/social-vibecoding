'use strict';

// AN OPEN WORKSHOP PAGE STOPS AT THE DUO'S COLUMN (GitHub #7916; iPhone Duo
// folded, 18 Dec 2026; public/css/app.css).
//
// On the folded Duo the side column's tab capsule and back disc stand in the
// 84px strip at z-index 30. The Workshop's column (an item's page, the chat,
// the empty place) is fixed at z-index 40 and placed over the whole screen
// under 768px, and the Homeroom bot tab's page over its list is the shell's
// `.side-panel`. Both ran under the strip, hiding the capsule and the back
// button. This lays the pages' markup out on public/css/app.css alone, at
// the folded Duo's 466x678, and checks the layer ends beside the column and
// each tab and the back button can be tapped (`elementFromPoint`). A control
// at 390x844 with no strip keeps the layer full width for a phone.
//
// Skipped (with the reason) where Chromium cannot launch.
//
// Run with: node --test tests/duo-workshop-over-strip-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const APP_CSS = fs.readFileSync(path.join(ROOT, 'public/css/app.css'));

// `item`: an item's page over the Workshop; `chat`: the chat over the
// Workshop; `bot`: a page over the list on the Homeroom bot tab.
function pageHtml(strip, variant) {
  const attrs = strip
    ? ` data-side-strip="${strip}" style="--platform-strip-w: 84px"`
    : '';
  const over = variant === 'bot' ? '' : ' data-ws-chat-over=""';
  const layer = variant === 'bot'
    ? `<div id="ai-screen"><div class="dev-ws" data-ws-tab="all" data-ws-view="list"></div></div>
  <aside id="platform-side-panel" class="side-panel"><div class="side-panel-head">Homeroom</div></aside>`
    : variant === 'chat'
      ? `<aside id="dev-ws-chat" class="dev-ws-side dev-ws-side-chat" data-ws-side-chat=""><div class="ai-main-pane"><p>Watering rota</p></div></aside>`
      : `<aside class="dev-ws-side" data-ws-side="change:7915"><div class="dev-ws-side-page"><article><h1>A request link shows its own preview card, with its title</h1><p>Reply…</p></article></div></aside>`;
  return `<!doctype html>
<html lang="en" dir="ltr"${attrs}${over}>
<head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head>
<body>
  <header id="platform-header"><span>Homeroom</span></header>
  <nav id="platform-tabs" class="platform-tabs">
    <a class="platform-tab" id="platform-tab-home" href="#home" aria-current="page"><span class="platform-tab-mark"><span class="platform-tab-glyph"></span></span><span class="platform-tab-label">Home</span></a>
    <a class="platform-tab" id="platform-tab-workshop" href="#workshop"><span class="platform-tab-mark"><span class="platform-tab-glyph"></span></span><span class="platform-tab-label">Workshop</span></a>
    <a class="platform-tab" id="platform-tab-messages" href="#messages"><span class="platform-tab-mark"><span class="platform-tab-glyph"></span></span><span class="platform-tab-label">Messages</span></a>
    <a class="platform-tab" id="platform-tab-me" href="#me"><span class="platform-tab-mark"><span class="platform-tab-glyph"></span></span><span class="platform-tab-label">You</span></a>
  </nav>
  ${layer}
  <div id="platform-side-strip-top" class="platform-side-strip-top"><button id="platform-side-strip-back" class="platform-side-strip-back" data-back="back" aria-label="Back">‹</button></div>
</body>
</html>`;
}

async function launch() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { return { skip: 'Playwright is not installed' }; }
  try { return { browser: await chromium.launch({ headless: true, args: ['--no-sandbox'] }) }; } catch (err) {
    return { skip: `Chromium will not launch here: ${String(err.message || err).slice(0, 300)}` };
  }
}

test('on the folded Duo a Workshop page over the list ends beside the column, with its tabs and back tappable', async (t) => {
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.end(pageHtml(url.searchParams.get('strip') || null, url.searchParams.get('variant') || 'item'));
      return;
    }
    if (url.pathname === '/app.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(APP_CSS);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const measure = async (viewport, strip, variant) => {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const query = `?variant=${variant}${strip ? `&strip=${strip}` : ''}`;
    await page.goto(`${base}/${query}`);
    const m = await page.evaluate((v) => {
      const layer = v === 'bot'
        ? document.getElementById('platform-side-panel')
        : document.querySelector('body > .dev-ws-side');
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const tappable = (el, r) => {
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit === el || el.contains(hit);
      };
      return {
        window: { width: window.innerWidth, height: window.innerHeight },
        layer: box(layer),
        tabs: [...document.querySelectorAll('#platform-tabs .platform-tab')].map((el) => {
          const r = box(el);
          return { id: el.id, ...r, hit: r.width > 0 && r.height > 0 && tappable(el, r) };
        }),
        back: (() => {
          const el = document.getElementById('platform-side-strip-back');
          const r = box(el);
          return { ...r, hit: r.width > 0 && r.height > 0 && tappable(el, r) };
        })(),
      };
    }, variant);
    await context.close();
    return m;
  };
  try {
    for (const variant of ['item', 'chat', 'bot']) {
      for (const strip of ['right', 'left']) {
        const m = await measure({ width: 466, height: 678 }, strip, variant);
        if (strip === 'right') {
          assert.ok(m.layer.right <= 382 + 0.5, `${variant} (right): the layer ends at the column's edge (${m.layer.right}px)`);
          assert.ok(m.layer.left <= 0.5, `${variant} (right): the layer starts at the screen's edge (${m.layer.left}px)`);
        } else {
          assert.ok(m.layer.left >= 84 - 0.5, `${variant} (left): the layer ends at the column's edge (${m.layer.left}px)`);
          assert.ok(m.layer.right >= 466 - 0.5, `${variant} (left): the layer reaches the other edge (${m.layer.right}px)`);
        }
        assert.equal(m.tabs.length, 4, `${variant} (${strip}): the four tabs are drawn`);
        for (const tab of m.tabs) {
          assert.ok(tab.width > 0 && tab.height > 0, `${variant} (${strip}): ${tab.id} is laid out`);
          assert.ok(tab.hit, `${variant} (${strip}): ${tab.id} is tappable over the open page`);
        }
        assert.ok(m.back.width > 0 && m.back.height > 0, `${variant} (${strip}): the back button is laid out`);
        assert.ok(m.back.hit, `${variant} (${strip}): the back button is tappable over the open page`);
      }
    }
    // A phone with no strip keeps the page full width.
    const plain = await measure({ width: 390, height: 844 }, null, 'item');
    assert.ok(plain.layer.left <= 0.5 && plain.layer.right >= 390 - 0.5 && plain.layer.right <= 390 + 0.5,
      `a plain phone keeps the page from edge to edge (${plain.layer.left}..${plain.layer.right}px)`);
  } finally {
    server.close();
    await browser.close();
  }
});
