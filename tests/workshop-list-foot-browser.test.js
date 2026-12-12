'use strict';

// test:changed: when frontend/src/features/dev-board/list (the tray and the list it is drawn in)
// test:changed: when frontend/src/features/ai/lists.tsx (All workshop threads' list)
// test:changed: when frontend/src/lib/browser-scroll.ts (a phone's List is not paged)

// THE WORKSHOP'S LIST, AT ITS FOOT (11 Dec 2026; public/css/app.css THE
// TRAY, frontend/src/features/dev-board/list/list-tray.tsx,
// frontend/src/lib/browser-scroll.ts). The owner's two reports, both from a
// project's Workshop on the iPhone Duo:
//
//   A. Opened (about 1000px wide, the Workshop a card): the tray's bar sat
//      with about 35px of bare card under it. The card stands 12px off the
//      screen's foot, and its scroller still kept the whole home-indicator
//      strip clear under the tray. Now the tray's ground runs down to the
//      card's foot and only its bar keeps clear of the strip.
//   B. At phone width: the tray sat under the screen's foot and the whole
//      column scrolled. In the Homeroom app a project's page took its
//      list's height and never scrolled at all, its tray at the foot of
//      that; in a phone browser the document scrolled head, rows and tray
//      together. Now the list's panel is the room between the header and the
//      foot, held still; only the rows scroll, in their own box, and the
//      tray stands at the panel's foot outside it.
//
// The whole shell as built (public/index.html and every script it loads),
// served with the recorded API answers of tests/fixtures/
// thread-project-browser.json and long lists of fake rows, at the Duo's
// sizes and an ordinary phone's, the home-indicator strip painted the way
// `?safe-bottom=1` paints it (`--un-safe-inset-bottom`, which every inset
// reader takes before env()) and the Duo's column the way `?side-strip=`
// does (`--un-safe-inset-right`). One page at a time.
//
//   - Under 768px (a phone over its tab bar, in the app and in a browser;
//     the folded Duo, its tabs in its column): the sheet's foot is the
//     panel's (the tab bar's top, or the screen's foot), the tray whole on
//     screen; the rows scrolled to their end by the wheel move nothing else
//     (the head, the tray, the document and every other box stay where they
//     were: the rows' box is the only scrollTop that changes); on the Duo
//     the bar clears the strip. Opened, the tray rises no higher than the
//     head's foot and its bar is in sight.
//   - From 768px (the Duo held sideways, and opened): the sheet's foot is
//     the card's inner foot, and its bar clears the 34px strip.
//
// C. THE LINE BESIDE THE LIST IS A HANDLE IN A NARROWER CARD TOO (11 Dec
// 2026; features/dev-board/workshop/side-divider.tsx, features/messages/
// list-divider.tsx). On the opened Duo the list stands beside the column in
// a compact card, and no grip was drawn there at all (`display: none`), so
// on a touch screen there was nothing to take hold of. Here, with touch
// emulated (`pointer: coarse`, `hover: none`), at both Duo widths: the grip
// is drawn at rest, a fingertip's size, on the line between the list and
// the column, and is what a press at its middle reaches; a drag along it
// widens the list; and Messages' list, beside its chat at the same width,
// has its own.
//
// Before the change the phone's project tray stood 500px under the screen's
// foot in the app, the browser's document scrolled with the rows, and the
// opened Duo's tray ended 35px over the card's foot.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell; npm test builds it).
//
// Run with: node --test tests/workshop-list-foot-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/thread-project-browser.json'), 'utf8'));

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

// Long lists, so the rows run past the panel at every size: fourteen rows
// that need you, ten waiting, six done, and thirty open requests in the
// project.
const NOW = Date.now();
const ago = (minutes) => new Date(NOW - minutes * 60000).toISOString();
const sample = { slug: 'alpha', name: 'Alpha', icon_url: null, icon_emoji: '🌱' };
const row = (threadId, number, title, minutes, extra = {}) => ({
  threadId, number, kind: 'work', title, app: sample, change: null, href: `#app/alpha/dev/issues/${number}`,
  group: 'alpha', what: 'Pick one', at: ago(minutes), lastAt: ago(minutes), work: { stage: 'review', line: null }, ...extra,
});
const WORK = {
  private: [],
  needs: Array.from({ length: 14 }, (_, i) => row(9001 + i, 21 + i, `Sample request that needs you ${i + 1}`, 50 + i)),
  next: [],
  waiting: Array.from({ length: 10 }, (_, i) => row(9201 + i, 61 + i, `Sample waiting thing ${i + 1}`, 500 + i, { what: 'Waiting' })),
  live: Array.from({ length: 6 }, (_, i) => row(9100 + i, 200 + i, `Sample finished thing ${i + 1}`, 2000 + i * 60, { what: 'Live', change: { id: 9100 + i, number: 300 + i } })),
};
const ISSUE = FIXTURE['/api/apps/SLUG/github-issues/900003'].issue;
const ISSUES = Array.from({ length: 30 }, (_, i) => ({
  ...ISSUE, addressed_by: null, summary: null, number: 910000 + i, title: `[Mock] Sample request ${i + 1} about the watering rota`,
  in_progress: { claims: [], count: 0, mine: false, peopleTotal: 0, sessions: [], target: null, users: [] },
}));
const OVERRIDES = new Map([
  ['/api/ai/work', WORK],
  ['/api/apps/alpha/github-issues', { issues: ISSUES, limit: 50, myRemaining: 20, truncatedList: false }],
]);

/** The recorded answer for an API path, served as `slug`; the long lists win. */
function answer(url) {
  const u = new URL(url, 'http://x');
  u.searchParams.delete('demo');
  if (OVERRIDES.has(u.pathname)) return OVERRIDES.get(u.pathname);
  const m = /^\/api\/apps\/([a-z0-9-]+)(.*)$/.exec(u.pathname);
  const slug = m ? m[1] : null;
  const key = slug ? `/api/apps/SLUG${m[2]}${u.search || ''}` : u.pathname + (u.search || '');
  const body = FIXTURE[key] !== undefined ? FIXTURE[key]
    : FIXTURE[Object.keys(FIXTURE).find((k) => k.split('?')[0] === key.split('?')[0])];
  if (body === undefined) return null;
  return slug ? JSON.parse(JSON.stringify(body).replaceAll('SLUG', slug)) : body;
}

function server() {
  const { WebSocketServer } = require('ws');
  const wss = new WebSocketServer({ noServer: true });
  const srv = http.createServer((req, res) => {
    const url = req.url;
    if (url.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json');
      const body = req.method === 'GET' ? answer(url) : null;
      res.end(JSON.stringify(body === null ? {} : body));
      return;
    }
    let file = decodeURIComponent(url.split('?')[0]);
    if (file === '/' || !path.extname(file)) file = '/index.html';
    const full = path.join(PUBLIC, path.normalize(file));
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.statusCode = 404; res.end(''); return;
    }
    res.setHeader('Content-Type', TYPES[path.extname(full)] || 'application/octet-stream');
    fs.createReadStream(full).pipe(res);
  });
  srv.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => ws.on('message', () => {})));
  return { srv, wss };
}

async function launch() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { return { skip: 'Playwright is not installed' }; }
  try { return { browser: await chromium.launch({ headless: true, args: ['--no-sandbox'] }) }; } catch (err) {
    return { skip: `Chromium will not launch here: ${String(err.message || err).slice(0, 300)}` };
  }
}

const ALL = { name: 'All workshop threads', hash: '#workshop', list: '#ai-board-list', panel: '#ai-screen' };
const PROJECT = { name: "a project's Workshop", hash: '#app/alpha/workshop', list: '#dev-board-list', panel: '#dev-forum-scroll' };

// The insets: the 34px home-indicator strip `?safe-bottom=1` paints, and the
// folded Duo's 84px column. `app`: the Homeroom app's web view
// (`?un-native-webview=1`); without it a phone width is a phone browser,
// whose document scrolls (lib/browser-scroll.ts).
const SHAPES = [
  { name: 'a phone in the app', viewport: { width: 390, height: 844 }, strip: false, app: true, route: ALL, phone: true, openTray: true },
  { name: 'a phone browser', viewport: { width: 390, height: 844 }, strip: false, app: false, route: PROJECT, phone: true },
  { name: 'the folded Duo', viewport: { width: 466, height: 678 }, strip: true, app: true, route: PROJECT, phone: true },
  { name: 'the Duo held sideways', viewport: { width: 890, height: 630 }, strip: false, app: true, route: ALL, phone: false },
  { name: 'the opened Duo', viewport: { width: 1000, height: 700 }, strip: false, app: true, route: PROJECT, phone: false },
];

// Read in the page: the list's head, the tray's sheet and bar, the panel's
// foot (from 768px the card's inner foot; under it the tab bar's top, or
// the screen's foot where the tabs stand in the Duo's column), the rows' box,
// and every box that is scrolled at all.
const READ = ({ list, panel }) => {
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  };
  const l = document.querySelector(list);
  const tray = l.querySelector('.ai-tray');
  const sheet = tray.querySelector('.ai-tray-sheet');
  const rows = l.querySelector(':scope > .ai-lists');
  const p = document.querySelector(panel);
  const pcs = getComputedStyle(p);
  const tabs = document.getElementById('platform-tabs');
  const tb = tabs && getComputedStyle(tabs).display !== 'none' ? tabs.getBoundingClientRect() : null;
  const barAtFoot = !!tb && tb.width > innerWidth / 2 && tb.bottom >= innerHeight - 1;
  const scrolled = [];
  for (const el of document.querySelectorAll('*')) {
    if (el.scrollTop > 0) scrolled.push(`${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${String(el.className).split(' ')[0]}`);
  }
  return {
    head: box(l.closest('.dev-ws-pane').querySelector('.dev-ws-pane-head')),
    sheet: box(sheet),
    bar: box(tray.querySelector('[data-ai-tray-toggle]')),
    hit: (() => {
      const b = tray.querySelector('[data-ai-tray-toggle]').getBoundingClientRect();
      const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return !!at && !!at.closest('[data-ai-tray-toggle]');
    })(),
    state: tray.dataset.aiTray,
    cardFoot: p.getBoundingClientRect().bottom - parseFloat(pcs.borderBottomWidth),
    screenFoot: barAtFoot ? tb.top : innerHeight,
    vh: innerHeight,
    rows: { top: rows.scrollTop, height: rows.scrollHeight, client: rows.clientHeight, box: box(rows) },
    doc: document.scrollingElement.scrollTop,
    paged: document.documentElement.dataset.browserScroller || null,
    scrolled,
  };
};

const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 1, `${what}: ${Math.round(a)} against ${Math.round(b)}`);

// C: the grip `handle` on the line at the inline end of `list` (LTR here):
// drawn at rest, at least 24px across and 44px tall, standing on the line,
// the thing a press at its middle reaches, and a drag of 60px along it
// widens the list by that much.
async function grip(page, at, handle, list) {
  const g = await page.evaluate(({ handle, list }) => {
    const el = document.querySelector(handle);
    const b = el.getBoundingClientRect();
    const before = getComputedStyle(el, '::before');
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return {
      display: getComputedStyle(el).display, opacity: Number(before.opacity), barH: parseFloat(before.height),
      box: { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height },
      line: document.querySelector(list).getBoundingClientRect().right,
      hit: !!hit && (hit === el || el.contains(hit)),
    };
  }, { handle, list });
  assert.notEqual(g.display, 'none', `${at}: the grip is drawn`);
  assert.ok(g.opacity > 0 && g.barH > 0, `${at}: and seen at rest on a touch screen (opacity ${g.opacity})`);
  assert.ok(g.box.width >= 24 && g.box.height >= 44, `${at}: a fingertip can take it (${Math.round(g.box.width)} x ${Math.round(g.box.height)})`);
  assert.ok(g.box.left <= g.line && g.line <= g.box.right, `${at}: it stands on the line (${Math.round(g.box.left)} to ${Math.round(g.box.right)}, the line at ${Math.round(g.line)})`);
  assert.ok(g.hit, `${at}: a press at its middle reaches it`);
  const x = (g.box.left + g.box.right) / 2;
  const y = (g.box.top + g.box.bottom) / 2;
  const width = () => page.evaluate((list) => document.querySelector(list).getBoundingClientRect().width, list);
  const was = await width();
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 6; i += 1) await page.mouse.move(x + i * 10, y);
  await page.mouse.up();
  await page.waitForTimeout(300);
  const now = await width();
  assert.ok(Math.abs(now - was - 60) <= 2, `${at}: a drag along it widens the list (${Math.round(was)} to ${Math.round(now)})`);
}

test('the Workshop\'s list: the tray runs to the panel\'s foot, and under 768px only the rows scroll', { timeout: 240_000 }, async (t) => {
  if (!fs.existsSync(path.join(PUBLIC, 'index.html'))) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const { srv, wss } = server();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const shape of SHAPES) {
      const { route } = shape;
      const at = `${shape.name}, ${route.name}`;
      const ctx = await browser.newContext({ viewport: shape.viewport, serviceWorkers: 'block', hasTouch: true });
      try {
        await ctx.addInitScript((strip) => {
          const paint = () => {
            const s = document.documentElement.style;
            s.setProperty('--un-safe-inset-bottom', '34px');
            if (strip) s.setProperty('--un-safe-inset-right', '84px');
          };
          if (document.documentElement) paint();
          else new MutationObserver((_, seen) => { if (document.documentElement) { paint(); seen.disconnect(); } }).observe(document, { childList: true });
          try { localStorage.setItem('devBoardView', 'list'); } catch { /* the List is the default too */ }
        }, shape.strip);
        const page = await ctx.newPage();
        await page.goto(`${base}/?demo=1${shape.app ? '&un-native-webview=1' : ''}${route.hash}`);
        await page.waitForSelector(`${route.panel}:not(.hidden) ${route.list} .ai-tray`, { state: 'attached', timeout: 30_000 });
        // Every band's rows unfolded, so the list runs well past the panel.
        await page.evaluate((list) => {
          for (const more of document.querySelectorAll(`${list} [data-ai-group-more][aria-expanded="false"]`)) more.click();
        }, route.list);
        await page.waitForTimeout(800);
        if (shape.strip) assert.equal(await page.evaluate(() => document.documentElement.dataset.sideStrip), 'right', `${at}: the Duo's column is read`);
        const rest = await page.evaluate(READ, route);
        assert.equal(rest.state, 'shut', `${at}: the tray starts shut`);
        assert.ok(rest.hit, `${at}: the bar is what a press at its middle reaches`);

        if (!shape.phone) {
          // A: the sheet runs down to the card's inner foot, its bar clear of the strip.
          near(rest.sheet.bottom, rest.cardFoot, `${at}: the tray's foot is the card's (no bare band under it)`);
          assert.ok(rest.bar.bottom <= rest.vh - 34 + 1, `${at}: the bar clears the 34px strip (${Math.round(rest.vh - rest.bar.bottom)}px over the screen's foot)`);
          // C: the grip on the line beside the list, on a touch screen.
          assert.ok(await page.evaluate(() => matchMedia('(pointer: coarse)').matches && matchMedia('(hover: none)').matches), `${at}: touch is emulated`);
          assert.ok(await page.evaluate((list) => !!document.querySelector(list).closest('.dev-ws[data-ws-list-compact]'), route.list), `${at}: the list stands beside the column in a compact card`);
          await grip(page, at, '.dev-ws-side-divider', route.panel);
          // Messages, at the same width: its list beside its chat, and its own grip.
          await page.evaluate(() => { location.hash = '#messages'; });
          await page.waitForSelector('#messages-screen:not(.hidden) .messages-layout[data-messages-card][data-messages-room="compact"] .messages-list-divider', { state: 'attached', timeout: 20_000 });
          await page.waitForTimeout(600);
          await grip(page, `${shape.name}, Messages`, '#messages-screen .messages-list-divider', '#messages-screen .messages-list-pane');
          continue;
        }

        // B: the panel is the room down to the foot, the tray whole at its foot.
        assert.equal(rest.paged, null, `${at}: the document is not paged`);
        near(rest.sheet.bottom, rest.screenFoot, `${at}: the tray's foot is the panel's (${shape.strip ? "the screen's foot" : "the tab bar's top"})`);
        assert.ok(rest.sheet.top >= rest.head.bottom && rest.sheet.bottom <= rest.vh, `${at}: the tray is whole on screen, under the head`);
        if (shape.strip) assert.ok(rest.bar.bottom <= rest.vh - 12 + 1, `${at}: on the Duo the bar clears the strip under it (${Math.round(rest.vh - rest.bar.bottom)}px)`);
        assert.ok(rest.rows.height > rest.rows.client + 200, `${at}: the rows run past their box (${rest.rows.height} in ${rest.rows.client})`);
        assert.ok(rest.rows.box.top >= rest.head.bottom - 1 && rest.rows.box.bottom <= rest.screenFoot + 1, `${at}: the rows' box is between the head and the foot`);
        assert.deepEqual(rest.scrolled, [], `${at}: nothing is scrolled at rest`);

        // The rows, scrolled to their end by the wheel over them, and on past it.
        await page.mouse.move((rest.rows.box.left + rest.rows.box.right) / 2, (rest.rows.box.top + rest.sheet.top) / 2);
        for (let i = 0; i < 12; i += 1) {
          await page.mouse.wheel(0, 600);
          await page.waitForTimeout(60);
        }
        await page.waitForTimeout(400);
        const end = await page.evaluate(READ, route);
        assert.ok(end.rows.top + end.rows.client >= end.rows.height - 1, `${at}: the rows reach their end (${end.rows.top} of ${end.rows.height - end.rows.client})`);
        assert.deepEqual(end.scrolled, ['div.ai-lists'], `${at}: the rows' box is the only thing scrolled`);
        assert.equal(end.doc, 0, `${at}: the document did not move`);
        for (const edge of ['top', 'bottom']) {
          near(end.head[edge], rest.head[edge], `${at}: the head's ${edge} holds`);
          near(end.sheet[edge], rest.sheet[edge], `${at}: the tray's ${edge} holds`);
        }

        if (shape.openTray) {
          // Opened, it rises over the rows to the head's foot at most, its bar in sight and pressable.
          await page.click(`${route.list} [data-ai-tray-toggle]`);
          await page.waitForTimeout(700);
          const open = await page.evaluate(READ, route);
          assert.equal(open.state, 'open', `${at}: the bar opens it`);
          near(open.sheet.bottom, rest.sheet.bottom, `${at}: open, it still stands on the panel's foot`);
          assert.ok(open.sheet.top >= open.head.bottom, `${at}: open, it stays under the head (${Math.round(open.sheet.top)} under ${Math.round(open.head.bottom)})`);
          assert.ok(open.sheet.top < rest.sheet.top - 100, `${at}: and it did rise`);
          assert.ok(open.bar.top >= open.head.bottom && open.bar.bottom <= open.vh, `${at}: its bar is in sight`);
          assert.ok(open.hit, `${at}: and pressable`);
        }
      } finally {
        await ctx.close();
      }
    }
  } finally {
    for (const ws of wss.clients) ws.terminate();
    srv.close();
    await browser.close();
  }
});
