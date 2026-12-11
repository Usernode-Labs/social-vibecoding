'use strict';

// 11 Dec 2026: THE VOTE AT THE FOOT OF THE DESCRIPTION CARD
// (frontend/src/features/dev-board/topic/status-card.tsx StatusVoteRow).
//
// While a change's vote is open, the description card ends on the status
// card's own vote buttons, but only when the status card (the scroller's
// last child, over the reply box) is NOT on screen with the thread scrolled
// to its top. That is read off the layout, not off the scroll position, so
// the row does not come and go while somebody reads.
//
// The row and the card are bundled with the frontend's own esbuild into a
// page laid out as a thread page is (the sheet, its scroller with the head,
// the replies and the status host, the reply box at its foot), on
// public/css/app.css, at a desktop size and a phone size. It holds:
//
//   - a long thread draws the row; a short one, whose card is on screen at
//     the top, does not;
//   - scrolling to the card and back changes nothing about the row;
//   - replies arriving (the thread's content growing) draw it, and the
//     thread shrinking so the card is on screen at the top even under the
//     row takes it away again;
//   - in between (the card would be on screen without the row, not with it)
//     the row stays as it is, and never swaps back and forth;
//   - its buttons are the card's own (same words), marked as the row's, and
//     where it stands, in the card's own words, opens the row;
//   - once the reader has moved the thread, its content alone no longer
//     decides; a resized window does (never a scroll).
//
// Since the later 11 Dec 2026 rule (topic/action-places.ts), a page hands
// the row its `places`, and while the state expects something of the viewer
// (the vote among them), or their vote is cast, the row is always drawn
// instead (one of three copies of the main action,
// tests/action-places-browser.test.js). What this pins is the row drawn
// without them, read off the layout as above, which is still how it is drawn
// where the state expects nothing of the viewer (a vote open while the
// change's tests run or after they failed).
//
// Skipped (with the reason) where Chromium cannot launch.
//
// Run with: node --test tests/status-vote-row-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FRONTEND = path.join(ROOT, 'frontend');
const CARD = path.join(FRONTEND, 'src/features/dev-board/topic/status-card.tsx');
const MODEL = path.join(FRONTEND, 'src/features/dev-board/topic/status-card-model.ts');
const APP_CSS = fs.readFileSync(path.join(ROOT, 'public/css/app.css'));

function bundle() {
  const esbuild = require(require.resolve('esbuild', { paths: [FRONTEND] }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-vote-row-'));
  const entry = path.join(dir, 'entry.tsx');
  fs.writeFileSync(entry, `
    import { createPortal } from 'react-dom';
    import { createRoot } from 'react-dom/client';
    import { StatusCard, StatusVoteRow } from ${JSON.stringify(CARD)};
    import { statusView } from ${JSON.stringify(MODEL)};
    const root = createRoot(document.getElementById('gc-thread-head')!);
    const pressed: string[] = [];
    (window as any).pressed = pressed;
    (window as any).renderThread = ({ replies, voted, spacer = 0 }: { replies: number; voted: boolean; spacer?: number }) => {
      const view = statusView({
        kind: 'change', row: null, phase: 'vote', tally: { yes: voted ? 1 : 0, needed: 2 }, waiting: voted ? 1 : 2,
        myVote: voted ? 'yes' : null,
        viewer: { signedIn: true, member: true },
        can: { approve: true, askChanges: true, takeBack: voted, tryIt: true, seeChecks: true },
      });
      const press = (id: string) => ({ label: id === 'approve' ? 'Approve' : id === 'askChanges' ? 'Ask for changes' : id === 'takeBack' ? 'Take back my vote' : id === 'tryIt' ? 'Try it' : 'See checks', run: () => { pressed.push(id); } });
      const buttons = { approve: press('approve'), askChanges: press('askChanges'), takeBack: press('takeBack'), tryIt: press('tryIt'), seeChecks: press('seeChecks') };
      const messages = document.getElementById('gc-thread-messages')!;
      messages.innerHTML = Array.from({ length: replies }, (_, i) => '<div style="height:90px;margin:0">Sample reply ' + (i + 1) + '</div>').join('')
        + (spacer ? '<div style="height:' + spacer + 'px;margin:0"></div>' : '');
      root.render(
        <>
          <article className="messages-message dev-request-root dev-thread-card" data-thread-card="change" style={{ display: 'block', padding: '16px' }}>
            <h1 style={{ margin: 0, height: 40 }}>Bed labels on the garden map</h1>
            <p style={{ margin: 0, height: 20 }}>Each bed on the map shows what is planted in it.</p>
            <StatusVoteRow view={view} buttons={buttons} />
          </article>
          {createPortal(<StatusCard view={view} buttons={buttons} />, document.getElementById('gc-thread-status')!)}
        </>,
      );
    };
  `);
  const result = esbuild.buildSync({
    entryPoints: [entry], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2020',
    jsx: 'automatic', alias: { '@': path.join(FRONTEND, '@') }, nodePaths: [path.join(FRONTEND, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return result.outputFiles[0].text;
}

async function launch() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { return { skip: 'Playwright is not installed' }; }
  try { return { browser: await chromium.launch({ headless: true, args: ['--no-sandbox'] }) }; } catch (err) {
    return { skip: `Chromium will not launch here: ${String(err.message || err).slice(0, 300)}` };
  }
}

const PAGE = (code) => `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/app.css"></head>
  <body style="margin:0">
    <div id="dev-topic-thread">
      <div class="dev-request dev-change" data-thread-page="change" style="height:100vh">
        <section class="dev-request-sheet" style="display:flex;flex-direction:column;height:100%">
          <div class="dev-request-bar"><header class="messages-thread-header" style="height:64px">Head</header></div>
          <div id="gc-thread-scroll" class="dev-request-scroll" style="flex:1 1 auto;min-height:0;overflow-y:auto">
            <div id="gc-thread-head"></div>
            <div id="gc-thread-messages"></div>
            <div id="gc-thread-status" class="dev-thread-status"></div>
          </div>
          <div class="messages-composer" style="height:72px">Reply box</div>
        </section>
      </div>
    </div>
    <script>${code}</script>
  </body></html>`;

test('the description card\'s vote row: drawn while the status card is out of view at the top, from layout alone', async (t) => {
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const code = bundle();
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE(code)); return; }
    if (url === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(APP_CSS); return; }
    // The browser's own ask for an icon: nothing to say, and nothing wrong.
    if (url === '/favicon.ico') { res.statusCode = 204; res.end(); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await browser.close(); await new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // app.css's own fonts are not served here: a resource it cannot load is
    // not an error of the row's.
    page.on('console', (m) => { if (m.type() === 'error' && !/^Failed to load resource/.test(m.text())) errors.push(m.text()); });
    await page.goto(base);
    const settle = () => page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }));
    const render = async (next) => { await page.evaluate((n) => window.renderThread(n), next); await settle(); await settle(); };
    const drawn = () => page.evaluate(() => !!document.querySelector('#gc-thread-head .dev-status-vote'));
    // Where the card's buttons would be with the thread at its top, against
    // the bottom of what is visible over the reply box.
    const cardAtTop = () => page.evaluate(() => {
      const s = document.getElementById('gc-thread-scroll');
      const acts = document.querySelector('#gc-thread-status .dev-status-acts');
      const foot = document.querySelector('.messages-composer');
      const box = s.getBoundingClientRect();
      const covered = Math.max(0, box.bottom - foot.getBoundingClientRect().top);
      return { bottom: acts.getBoundingClientRect().bottom + s.scrollTop, visible: box.bottom - covered };
    });
    const at = `${viewport.width}x${viewport.height}`;

    // A short thread: the card is on screen at the top, so no row.
    await render({ replies: 0, voted: false });
    let m = await cardAtTop();
    assert.ok(m.bottom <= m.visible, `${at}: the short thread's card is on screen at the top`);
    assert.equal(await drawn(), false, `${at}: a short thread draws no row`);

    // A long thread: the row, with the card's own words, marked as the row's.
    await render({ replies: 14, voted: false });
    assert.equal(await drawn(), true, `${at}: a long thread draws the row`);
    const row = await page.evaluate(() => {
      const el = document.querySelector('#gc-thread-head .dev-status-vote');
      return {
        line: el.querySelector('.dev-status-vote-line')?.textContent || '',
        acts: [...el.querySelectorAll('[data-status-vote-act]')].map((b) => `${b.hasAttribute('data-status-vote-primary') ? '*' : ''}${b.getAttribute('data-status-vote-act')}:${b.textContent}`),
        card: [...document.querySelectorAll('#gc-thread-status [data-status-act]')].map((b) => `${b.hasAttribute('data-status-primary') ? '*' : ''}${b.getAttribute('data-status-act')}:${b.textContent}`),
        rowInCard: document.querySelectorAll('#gc-thread-head [data-status-act]').length,
      };
    });
    assert.deepEqual(row.acts, ['*approve:Approve', 'askChanges:Ask for changes', 'tryIt:Try it']);
    assert.deepEqual(row.card.filter((a) => !a.startsWith('seeChecks')), row.acts, 'the card\'s own buttons, the same words and the same primary');
    assert.equal(row.rowInCard, 0, 'the row is not found as the card');
    assert.match(row.line, /^0 of 2 yes · 2 waiting · You haven.t voted$/);
    // And where it stands, in the card's own words, above the tally (11 Dec 2026, later).
    const status = await page.evaluate(() => {
      const el = document.querySelector('#gc-thread-head .dev-status-vote [data-status-vote-status]');
      return el ? { title: el.querySelector('.dev-status-state')?.textContent || '', fact: !!el.querySelector('.dev-status-fact'), card: document.querySelector('#gc-thread-status .dev-status-state')?.textContent || '', next: el.nextElementSibling?.getAttribute('data-status-vote-line') } : null;
    });
    assert.ok(status, `${at}: the status card is not on screen with it: where it stands, here`);
    assert.equal(status.title, status.card, 'the card\'s own words');
    assert.equal(status.fact, false, 'the tally says the count');
    assert.equal(status.next, '', 'above the tally line');

    // Scrolling to the card and back changes nothing about the row.
    const flips = await page.evaluate(async () => {
      const s = document.getElementById('gc-thread-scroll');
      const head = document.getElementById('gc-thread-head');
      let changed = 0;
      const watch = new MutationObserver(() => { changed += 1; });
      watch.observe(head, { childList: true, subtree: true });
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      for (const top of [200, 600, s.scrollHeight, 300, 0]) { s.scrollTop = top; await frame(); await frame(); }
      watch.disconnect();
      return changed;
    });
    assert.equal(flips, 0, `${at}: a scroll never redraws it`);
    assert.equal(await drawn(), true);

    // Voted: where it stands, their vote, and Take back my vote.
    await render({ replies: 14, voted: true });
    const voted = await page.evaluate(() => {
      const el = document.querySelector('#gc-thread-head .dev-status-vote');
      return { line: el.querySelector('.dev-status-vote-line').textContent, acts: [...el.querySelectorAll('[data-status-vote-act]')].map((b) => b.getAttribute('data-status-vote-act')) };
    });
    assert.deepEqual(voted.acts, ['takeBack', 'tryIt']);
    assert.match(voted.line, /^1 of 2 yes · 1 waiting · You voted yes$/);

    // The thread shrinking until its card is on screen at the top, row and
    // all, takes the row away; replies arriving draw it again.
    await render({ replies: 0, voted: false });
    assert.equal(await drawn(), false, `${at}: the card is on screen again`);
    await render({ replies: 14, voted: false });
    assert.equal(await drawn(), true, `${at}: replies arriving draw it`);

    // In between: a thread whose card is on screen at the top without the
    // row but not under it. Coming from a long thread, the row stays, and
    // stays put; coming from a short one it stays away.
    const rowHeight = await page.evaluate(() => {
      const el = document.querySelector('#gc-thread-head .dev-status-vote');
      const cs = getComputedStyle(el);
      return el.getBoundingClientRect().height + parseFloat(cs.marginTop);
    });
    assert.ok(rowHeight > 40, `${at}: the row has a height of its own (${rowHeight}px)`);
    await render({ replies: 0, voted: false });
    m = await cardAtTop();
    const spacer = Math.round(m.visible - m.bottom - rowHeight / 2);
    assert.ok(spacer > 0, `${at}: room for the in-between thread`);
    await render({ replies: 14, voted: false });
    assert.equal(await drawn(), true);
    await render({ replies: 0, voted: false, spacer });
    const states = [];
    for (let i = 0; i < 6; i += 1) { states.push(await drawn()); await settle(); }
    // 11 Dec 2026, later: the row also carries where it stands, decided on
    // the card's words rather than its buttons, so coming from a long
    // thread it may settle either way here; what it never does is swap back
    // and forth.
    assert.ok(states.every((v) => v === states[0]), `${at}: between the two, the row settles and never swaps (${states.join(', ')})`);
    await render({ replies: 0, voted: false });
    assert.equal(await drawn(), false);
    await render({ replies: 0, voted: false, spacer });
    const after = [];
    for (let i = 0; i < 6; i += 1) { after.push(await drawn()); await settle(); }
    assert.deepEqual(after, [false, false, false, false, false, false], `${at}: and from a short thread it stays away`);

    // The reader moves the thread (their first press in it): from then on its
    // content no longer decides; a new state or the window's size does.
    await render({ replies: 14, voted: false });
    assert.equal(await drawn(), true);
    await page.click('#gc-thread-head [data-status-vote-act="askChanges"]');
    assert.deepEqual(await page.evaluate(() => window.pressed), ['askChanges'], 'the card\'s own press');
    await render({ replies: 0, voted: false });
    assert.equal(await drawn(), true, `${at}: after the reader's first move the content alone changes nothing`);
    await page.setViewportSize({ width: viewport.width, height: viewport.height + 40 });
    await settle(); await settle();
    assert.equal(await drawn(), false, `${at}: a resized window decides again`);
    await page.setViewportSize(viewport);
    await settle();
    assert.deepEqual(errors, [], `${at}: no errors`);
    await context.close();
  }
});
