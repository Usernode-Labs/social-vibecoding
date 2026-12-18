'use strict';

// test:changed: when frontend/src/features/dev-board/list (the tray and the list it is drawn in)
// test:changed: when frontend/src/features/ai/lists.tsx (All workshop threads' list)
// test:changed: when frontend/src/lib/browser-scroll.ts (a phone's List is not paged)
// test:changed: when public/js/platform-ui.js (the page's pull leaves a List that holds still alone)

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
// D. THE OWNER'S iPHONE DUO, AFTER 7728 (12 Dec 2026). Three reports, from a
// project's Workshop folded and opened:
//
//   1. "You should only be able to scroll the thread list area ... it
//      shouldn't move the whole column, or the tray." The kit's
//      pull-to-refresh on a project's page slid everything under its band,
//      head, rows and tray, whenever the rows were at their top or had
//      nothing to scroll; a desktop wheel never pulls, so A to C could not
//      see it. Here the kit runs as it does on an iPhone (`?un-platform=ios`)
//      and a finger is drawn down and up (CDP touch events, from which
//      Chromium makes the pointer events) on the head, the shut bar and the
//      rows, short rows on the folded Duo, the owner's own case: the
//      document, the head and the bar do not move, during the drag or
//      after it. Before the fix a 65px drag down the folded Duo's rows
//      moved the head and the tray 65px. And "Why can't there be pull to
//      refresh also inside the thread list area? Just not for the full
//      column?": a finger pulled down the rows pulls them alone, their
//      content sliding down under the spinner, which is drawn under the
//      head and over the page; let go past the kit's threshold it refreshes
//      (the project's requests are read again) and the rows settle back. A
//      finger on the head or the shut bar pulls nothing.
//   2. "The tray still doesn't sit at the bottom" / "look how it sits on
//      desktop". At every size the shut bar is one 48px block whose bottom
//      edge is the panel's foot, its words in its middle, with nothing under
//      it: the tab bar's top on a phone, the screen's foot on the folded
//      Duo, the card's foot from 768px, all with the 34px home-indicator
//      strip painted. Before, the opened Duo kept about 35px of sheet under
//      the bar and the folded one 12px.
//   3. "I should be able to drag the top of the tray header when open up
//      more." On a phone, with a finger: the open bar dragged up takes the
//      sheet with it, no higher than just under the head; let go, the tray
//      stays open (a drag is not a press) at that height, and that height
//      is kept; a press without moving shuts it; opened again it is the
//      height kept; Arrow Up and Arrow Down step it; dragged down past the
//      bar it shuts, the kept height as it was. On the opened Duo, with a
//      mouse and with a finger: a drag resizes it the same way, and a
//      finger dragging the open bar down does not pull the page under it,
//      whose pull is still armed at that width.
//      And from the shut bar (12 Dec 2026, the owner's second ask): a drag
//      down does nothing, not even the press it began as; a drag up opens
//      the tray under the finger in the same gesture, its sections drawn
//      from the first frame the sheet is taller than the bar (no frame of
//      an empty sheet), `aria-expanded` true, and lets go like the open
//      bar's drag, its height kept; a press still opens it at the height
//      kept. By a finger on a phone, and by a finger and a mouse on the
//      opened Duo.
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
// whose document scrolls (lib/browser-scroll.ts). `ios`: the kit as it runs
// on an iPhone (`?un-platform=ios`), its pull-to-refresh armed (D.1).
// `short`: the list's sections folded, Needs you among them, the owner's
// own case, so its rows have nothing to scroll. `resize`: the open bar dragged by a finger (and
// `mouse`, by a mouse too).
const SHAPES = [
  { name: 'a phone in the app', viewport: { width: 390, height: 844 }, strip: false, app: true, ios: true, route: ALL, phone: true, openTray: true, resize: true },
  { name: 'a phone browser', viewport: { width: 390, height: 844 }, strip: false, app: false, route: PROJECT, phone: true },
  { name: 'the folded Duo', viewport: { width: 466, height: 678 }, strip: true, app: true, ios: true, short: true, route: PROJECT, phone: true },
  { name: 'the Duo held sideways', viewport: { width: 890, height: 630 }, strip: false, app: true, route: ALL, phone: false },
  { name: 'the opened Duo', viewport: { width: 1000, height: 700 }, strip: false, app: true, ios: true, route: PROJECT, phone: false, resize: true, mouse: true },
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
    words: box(tray.querySelector('[data-ai-tray-toggle] > .ai-tray-parts:not(.ai-tray-measure)')),
    room: parseFloat(tray.style.getPropertyValue('--ai-tray-room')) || null,
    kept: (() => { try { return Number(localStorage.getItem('workshopTrayShare')) || null; } catch { return null; } })(),
    pull: (document.getElementById('dev-forum-scroll') && document.getElementById('dev-forum-scroll').style.getPropertyValue('--dev-ptr-pull')) || '',
    dragging: tray.dataset.aiTrayDrag != null,
    expanded: tray.querySelector('[data-ai-tray-toggle]').getAttribute('aria-expanded'),
    drawn: !tray.querySelector('[data-ai-tray-body]').hidden,
    // Done unfolded in the tray (TWO STOPS): its summary row says so.
    full: tray.querySelector('.board-card-sum')?.getAttribute('aria-expanded') ?? null,
    // Frames in which the sheet was taller than the bar with nothing drawn in it (an empty sheet), counted by `watchEmpty`.
    empty: window.__trayEmptyFrames || 0,
    firstRow: box(rows.firstElementChild),
    // The project page's pull-to-refresh spinner (the kit's layer, beside #dev-forum-scroll), and whether it is drawn over the page.
    puck: (() => {
      const page = document.getElementById('dev-forum-scroll');
      const layer = page && page.parentNode.querySelector(':scope > .un-ptr-layer');
      const puck = layer && layer.querySelector('.un-ptr-puck');
      return puck ? { ...box(puck), opacity: Number(getComputedStyle(puck).opacity), over: Number(getComputedStyle(layer).zIndex) > 0 } : null;
    })(),
    hit: (() => {
      const b = tray.querySelector('[data-ai-tray-toggle]').getBoundingClientRect();
      const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return !!at && !!at.closest('[data-ai-tray-toggle]');
    })(),
    state: tray.dataset.aiTray,
    cardFoot: p.getBoundingClientRect().bottom - parseFloat(pcs.borderBottomWidth) - parseFloat(pcs.paddingBottom),
    screenFoot: barAtFoot ? tb.top : innerHeight,
    vh: innerHeight,
    rows: { top: rows.scrollTop, height: rows.scrollHeight, client: rows.clientHeight, box: box(rows) },
    doc: document.scrollingElement.scrollTop,
    paged: document.documentElement.dataset.browserScroller || null,
    scrolled,
  };
};

const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 1, `${what}: ${Math.round(a)} against ${Math.round(b)}`);

// D.2: the shut bar, one 48px block on the panel's foot, its words in its middle.
function flush(read, foot, at) {
  near(read.sheet.bottom - read.sheet.top, 48, `${at}: the shut bar is one 48px block`);
  near(read.sheet.bottom, foot, `${at}: its bottom edge is the panel's foot, nothing under it`);
  near(read.bar.bottom, read.sheet.bottom, `${at}: the button runs to the sheet's foot`);
  const words = (read.words.top + read.words.bottom) / 2;
  assert.ok(Math.abs(words - (read.sheet.top + read.sheet.bottom) / 2) <= 2, `${at}: its words are in its middle (${Math.round(read.sheet.bottom - words)}px over its foot)`);
}

// A finger on the screen (CDP touch events: Chromium makes the pointer
// events from them, as a phone's browser does), drawn `dy` from (x, y) in
// steps, held still a moment before it lifts (a drag, not a flick), and
// read by `during` before it lifts.
async function finger(page, cdp, x, y, dy, during = null) {
  const at = (type, to) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: to, id: 1 }] });
  await at('touchStart', y);
  for (let i = 1; i <= 12; i += 1) {
    await at('touchMove', y + (dy * i) / 12);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(120);
  await at('touchMove', y + dy);
  const seen = during ? await during() : null;
  await at('touchEnd', y + dy);
  return seen;
}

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

// D.3: the open bar is a handle, and the tray has TWO STOPS (list-tray.tsx).
// The bar opens In progress, Done folded under it as one summary row, the
// tray as tall as that up to the room (the first stop), nothing kept.
// Dragged by a finger (and by a mouse with `mouse`), Done unfolds as the drag
// starts and the sheet follows it, down and up, and no higher than just under
// the head (8px of air, list-tray.tsx TRAY_AIR); let go, the tray is still
// open at that height, kept as a share of the room, unless it is within
// TRAY_STOP_SLACK of the first stop, where it lands, Done folded and nothing
// kept. A press without moving shuts it, which forgets the height, so it
// opens to the first stop again; Arrow Down and Arrow Up step it by 48px,
// and Arrow Up at the first stop unfolds Done; dragged down past the bar it
// shuts. While it is dragged the head and the document hold and the page is
// not pulled (the opened Duo's pull is armed: its card is at its top).
async function resize(page, cdp, read, route, at, mouse = false, open = false) {
  const bar = `${route.list} [data-ai-tray-toggle]`;
  if (!open) {
    await page.click(bar);
    await page.waitForTimeout(700);
  }
  const o = await read();
  assert.equal(o.state, 'open', `${at}: the bar opens the tray`);
  assert.equal(o.full, 'false', `${at}: to In progress, Done folded under it as one row`);
  assert.equal(o.kept, null, `${at}: nothing is kept by opening it`);
  const room = Math.floor(o.sheet.bottom - o.head.bottom - 8);
  const height = (r) => r.sheet.bottom - r.sheet.top;
  const stop = height(o);
  assert.ok(stop <= room + 1, `${at}: the first stop is no taller than the room (${Math.round(stop)} of ${room})`);
  // Let go within TRAY_STOP_SLACK (40px) of the first stop, it lands there.
  const nearStop = (h) => Math.abs(h - stop) < 40;
  const centre = (r) => [(r.bar.left + r.bar.right) / 2, (r.bar.top + r.bar.bottom) / 2];
  const mouseDrag = async (x, y, dy) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let i = 1; i <= 12; i += 1) await page.mouse.move(x, y + (dy * i) / 12);
    await page.waitForTimeout(60);
    const seen = await read();
    await page.mouse.up();
    return seen;
  };
  // Down to 140px, up by 60px, then up past the head: the sheet follows, held under the head.
  const steps = [['down', () => 140], ['up', (r) => height(r) + 60], ['up past the head', () => room]];
  const landed = { stop: 0, kept: 0 };
  for (const way of mouse ? ['finger', 'mouse'] : ['finger']) {
    for (const [name, toOf] of steps) {
      const before = await read();
      const [x, y] = centre(before);
      const to = Math.round(toOf(before));
      const dy = name === 'up past the head' ? -(y - 4) : height(before) - to;
      const what = `${at}: the open bar dragged ${name} by a ${way}`;
      const during = way === 'mouse' ? await mouseDrag(x, y, dy) : await finger(page, cdp, x, y, dy, read);
      assert.ok(during.dragging, `${what}: is dragged`);
      assert.equal(during.full, 'true', `${what}: Done is unfolded while it is`);
      near(height(during), to, `${what}: the sheet follows it`);
      assert.ok(during.sheet.top >= during.head.bottom + 8 - 1, `${what}: no higher than just under the head`);
      near(during.sheet.bottom, o.sheet.bottom, `${what}: its foot stays the panel's`);
      near(during.head.top, o.head.top, `${what}: the head holds`);
      assert.equal(during.doc, 0, `${what}: the document holds`);
      assert.equal(during.pull, '', `${what}: the page is not pulled`);
      await page.waitForTimeout(600);
      const after = await read();
      assert.equal(after.state, 'open', `${what}: let go, it is still open (a drag is not a press)`);
      assert.ok(!after.dragging, `${what}: and no longer dragged`);
      if (nearStop(to)) {
        landed.stop += 1;
        near(height(after), stop, `${what}: let go near the first stop (${to}), it lands there`);
        assert.equal(after.full, 'false', `${what}: Done folded again`);
        assert.equal(after.kept, null, `${what}: and nothing kept`);
        continue;
      }
      landed.kept += 1;
      near(after.room, to, `${what}: the height let go at is the open tray's`);
      assert.ok(height(after) <= after.room + 1, `${what}: and the sheet is no taller`);
      assert.equal(after.full, 'true', `${what}: Done stays unfolded`);
      assert.ok(Math.abs(after.kept - to / room) <= 0.01, `${what}: kept as a share of the room (${after.kept})`);
    }
  }
  assert.ok(landed.kept > 0, `${at}: some drag was kept at its height`);
  // A press without moving shuts it, and forgets the height: opened again it is the first stop.
  const [x, y] = centre(await read());
  if (mouse) await page.mouse.click(x, y);
  else await page.touchscreen.tap(x, y);
  await page.waitForTimeout(700);
  const pressedShut = await read();
  assert.equal(pressedShut.state, 'shut', `${at}: a press on the open bar shuts it`);
  assert.equal(pressedShut.kept, null, `${at}: and the height is forgotten`);
  await page.click(bar);
  await page.waitForTimeout(700);
  const again = await read();
  assert.equal(again.state, 'open', `${at}: opened again`);
  near(height(again), stop, `${at}: at the first stop`);
  assert.equal(again.full, 'false', `${at}: Done folded`);
  // With the bar focused: Arrow Up at the first stop unfolds Done; then Arrow
  // Down and Arrow Up step it by 48px, kept, or land on the first stop near it.
  await page.focus(bar);
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(700);
  const unfolded = await read();
  assert.equal(unfolded.full, 'true', `${at}: Arrow Up at the first stop unfolds Done`);
  assert.ok(height(unfolded) >= stop - 1, `${at}: and the tray is no shorter for it (${Math.round(stop)} to ${Math.round(height(unfolded))})`);
  assert.equal(unfolded.kept, null, `${at}: nothing kept`);
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(700);
  const lower = await read();
  const want = height(unfolded) - 48;
  if (nearStop(want)) {
    near(height(lower), stop, `${at}: Arrow Down near the first stop lands on it`);
    assert.equal(lower.full, 'false', `${at}: Done folded`);
  } else {
    near(height(lower), want, `${at}: Arrow Down makes it 48px shorter`);
    assert.ok(Math.abs(lower.kept - want / room) <= 0.01, `${at}: kept (${lower.kept})`);
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(700);
    near(height(await read()), height(unfolded), `${at}: Arrow Up 48px taller`);
  }
  const keyed = await read();
  assert.equal(keyed.state, 'open', `${at}: and no key shuts it`);
  // Dragged down past the bar: shut, nothing kept.
  const [sx, sy] = centre(keyed);
  const low = await finger(page, cdp, sx, sy, height(keyed) - 60, read);
  near(height(low), 60, `${at}: dragged down to the bar, the sheet follows`);
  await page.waitForTimeout(700);
  const shut = await read();
  assert.equal(shut.state, 'shut', `${at}: let go under the bar and a little, it shuts`);
  assert.equal(shut.kept, null, `${at}: and nothing is kept`);
  near(height(shut), 48, `${at}: down to the one bar`);

  // From the shut bar: a drag down does nothing; a drag up opens it under the pointer.
  await page.evaluate((list) => {
    const tray = document.querySelector(`${list} .ai-tray`);
    const sheet = tray.querySelector('.ai-tray-sheet');
    const body = tray.querySelector('[data-ai-tray-body]');
    window.__trayEmptyFrames = 0;
    new ResizeObserver(() => {
      if (sheet.getBoundingClientRect().height > 50 && body.hidden && !tray.querySelector('[data-ai-tray-peek]')) window.__trayEmptyFrames += 1;
    }).observe(sheet);
  }, route.list);
  const [bx, by] = centre(shut);
  const down = await finger(page, cdp, bx, by, 80, read);
  await page.waitForTimeout(600);
  for (const [when, seen] of [['during it', down], ['after it', await read()]]) {
    assert.equal(seen.state, 'shut', `${at}: a finger drawn down the shut bar does nothing ${when}`);
    near(height(seen), 48, `${at}: the shut bar stays one bar ${when}`);
    assert.equal(seen.pull, '', `${at}: and the page is not pulled ${when}`);
    near(seen.head.top, o.head.top, `${at}: the head holds ${when}`);
  }
  for (const way of mouse ? ['finger', 'mouse'] : ['finger']) {
    const what = `${at}: a ${way} drawn up from the shut bar`;
    const from = await read();
    assert.equal(from.state, 'shut', `${what}: starts shut`);
    const [ux, uy] = centre(from);
    const up = way === 'mouse' ? await mouseDrag(ux, uy, -200) : await finger(page, cdp, ux, uy, -200, read);
    assert.equal(up.state, 'open', `${what}: opens it in the same gesture`);
    assert.equal(up.expanded, 'true', `${what}: and says so`);
    assert.ok(up.drawn, `${what}: its sections are drawn`);
    assert.equal(up.full, 'true', `${what}: Done unfolded with them`);
    assert.ok(up.dragging, `${what}: and it is still being dragged`);
    near(height(up), 48 + 200, `${what}: the sheet's top follows the pointer from the bar`);
    near(up.sheet.bottom, o.sheet.bottom, `${what}: its foot stays the panel's`);
    near(up.head.top, o.head.top, `${what}: the head holds`);
    assert.equal(up.pull, '', `${what}: the page is not pulled`);
    await page.waitForTimeout(600);
    const after = await read();
    assert.equal(after.state, 'open', `${what}: let go, it stays open`);
    assert.ok(!nearStop(248), `${what}: let go well away from the first stop (${Math.round(stop)})`);
    near(after.room, 248, `${what}: at the height let go at`);
    assert.ok(Math.abs(after.kept - 248 / room) <= 0.01, `${what}: kept (${after.kept})`);
    assert.equal(after.empty, 0, `${what}: no frame showed an empty sheet`);
    // Back to shut for the next, by a press.
    const [cx, cy] = centre(after);
    if (way === 'mouse') await page.mouse.click(cx, cy);
    else await page.touchscreen.tap(cx, cy);
    await page.waitForTimeout(700);
    assert.equal((await read()).state, 'shut', `${what}: a press shuts it again`);
  }
  // A press on the shut bar still opens it, to the first stop.
  await page.click(bar);
  await page.waitForTimeout(700);
  const pressed = await read();
  assert.equal(pressed.state, 'open', `${at}: a press on the shut bar opens it`);
  near(height(pressed), stop, `${at}: at the first stop, the dragged height forgotten`);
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
        await page.goto(`${base}/?demo=1${shape.app ? '&un-native-webview=1' : ''}${shape.ios ? '&un-platform=ios' : ''}${route.hash}`);
        await page.waitForSelector(`${route.panel}:not(.hidden) ${route.list} .ai-tray`, { state: 'attached', timeout: 30_000 });
        // Every band's rows unfolded, so the list runs well past the panel;
        // or, `short`, every section of the list folded, so it runs short of it.
        await page.evaluate(({ list, short }) => {
          const fold = `${list} > .ai-lists > .board-card [data-board-card-toggle][aria-expanded="true"]`;
          const unfold = `${list} [data-ai-group-more][aria-expanded="false"]`;
          for (const el of document.querySelectorAll(short ? fold : unfold)) el.click();
        }, { list: route.list, short: !!shape.short });
        await page.waitForTimeout(800);
        if (shape.strip) assert.equal(await page.evaluate(() => document.documentElement.dataset.sideStrip), 'right', `${at}: the Duo's column is read`);
        if (shape.ios) assert.ok(await page.evaluate(() => document.documentElement.classList.contains('un-ios')), `${at}: the kit runs as on an iPhone`);
        const rest = await page.evaluate(READ, route);
        assert.equal(rest.state, 'shut', `${at}: the tray starts shut`);
        assert.ok(rest.hit, `${at}: the bar is what a press at its middle reaches`);
        const read = () => page.evaluate(READ, route);
        const cdp = shape.ios || shape.resize ? await ctx.newCDPSession(page) : null;

        if (!shape.phone) {
          // A, D.2: the sheet runs down to the card's inner foot, one bar with nothing under it.
          flush(rest, rest.cardFoot, at);
          if (shape.resize) await resize(page, cdp, read, route, at, shape.mouse);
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
        // D.2: one bar on the panel's foot (the tab bar's top, or the folded Duo's screen's foot), nothing under it.
        flush(rest, rest.screenFoot, `${at} (${shape.strip ? "the screen's foot" : "the tab bar's top"})`);
        assert.ok(rest.sheet.top >= rest.head.bottom && rest.sheet.bottom <= rest.vh, `${at}: the tray is whole on screen, under the head`);
        assert.ok(rest.rows.box.top >= rest.head.bottom - 1 && rest.rows.box.bottom <= rest.screenFoot + 1, `${at}: the rows' box is between the head and the foot`);
        assert.deepEqual(rest.scrolled, [], `${at}: nothing is scrolled at rest`);

        if (shape.short) {
          // D.1, the owner's case: rows with nothing to scroll. A finger drawn
          // down and up on the head and the rows, and down the shut bar (up
          // it opens the tray, D.3), moves nothing:
          // not the document, not the head, not the bar, and the page's pull
          // does not start, during the drag or after it.
          assert.ok(rest.rows.height <= rest.rows.client + 1, `${at}: the rows have nothing to scroll (${rest.rows.height} in ${rest.rows.client})`);
          const mid = (box) => [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
          const onRows = [(rest.rows.box.left + rest.rows.box.right) / 2, rest.rows.box.top + 30];
          const places = [['the head', mid(rest.head)], ['the shut bar', mid(rest.bar)], ['the rows', onRows]];
          for (const [where, [x, y]] of places) {
            // Up from the shut bar opens the tray (D.3), and down the rows pulls them (below).
            for (const dy of where === 'the shut bar' ? [90] : where === 'the rows' ? [-90] : [90, -90]) {
              const what = `${at}: a finger drawn ${dy > 0 ? 'down' : 'up'} ${where}`;
              const during = await finger(page, cdp, x, y, dy, read);
              await page.waitForTimeout(500);
              const after = await read();
              for (const [when, seen] of [['during the drag', during], ['after it', after]]) {
                assert.equal(seen.doc, 0, `${what}: the document does not move ${when}`);
                assert.equal(seen.pull, '', `${what}: nothing is pulled ${when}`);
                near(seen.head.top, rest.head.top, `${what}: the head holds ${when}`);
                near(seen.bar.top, rest.bar.top, `${what}: the bar's top holds ${when}`);
                near(seen.bar.bottom, rest.bar.bottom, `${what}: the bar's foot holds ${when}`);
              }
              assert.equal(after.state, 'shut', `${what}: is not a press`);
            }
          }
          // The rows pulled down: they alone slide, under the spinner, and refresh.
          let reads = 0;
          page.on('request', (req) => { if (/\/api\/apps\/alpha\/github-issues(\?|$)/.test(req.url())) reads += 1; });
          const pulled = await finger(page, cdp, onRows[0], onRows[1], 160, read);
          const what = `${at}: the rows pulled down`;
          assert.ok(parseFloat(pulled.pull) > 60, `${what}: are pulled past the kit's threshold (${pulled.pull})`);
          assert.ok(pulled.firstRow.top >= rest.firstRow.top + 50, `${what}: their content slides down (${Math.round(rest.firstRow.top)} to ${Math.round(pulled.firstRow.top)})`);
          near(pulled.head.top, rest.head.top, `${what}: the head holds`);
          near(pulled.head.bottom, rest.head.bottom, `${what}: and its foot`);
          near(pulled.bar.top, rest.bar.top, `${what}: the tray's bar holds`);
          near(pulled.sheet.bottom, rest.sheet.bottom, `${what}: and the tray's foot`);
          near(pulled.rows.box.top, rest.rows.box.top, `${what}: the rows' box itself stays`);
          assert.equal(pulled.doc, 0, `${what}: the document does not move`);
          assert.ok(pulled.puck && pulled.puck.opacity > 0.5 && pulled.puck.over, `${what}: the spinner is drawn, over the page`);
          assert.ok(pulled.puck.top >= rest.head.bottom - 1 && pulled.puck.bottom <= pulled.firstRow.top + 1, `${what}: under the head, in the gap over the rows (${Math.round(pulled.puck.top)} to ${Math.round(pulled.puck.bottom)})`);
          await page.waitForTimeout(2500);
          const settled = await read();
          assert.ok(reads >= 1, `${what}: let go, the project's requests are read again`);
          assert.equal(settled.pull, '', `${what}: and the pull settles`);
          near(settled.firstRow.top, rest.firstRow.top, `${what}: the rows back where they were`);
          near(settled.head.top, rest.head.top, `${what}: the head never moved`);
          continue;
        }
        assert.ok(rest.rows.height > rest.rows.client + 200, `${at}: the rows run past their box (${rest.rows.height} in ${rest.rows.client})`);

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
          if (shape.resize) await resize(page, cdp, read, route, at, false, true);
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
