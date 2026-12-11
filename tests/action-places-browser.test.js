'use strict';

// ONE YELLOW MAIN ACTION ON A THREAD PAGE, IN A REAL BROWSER (11 Dec 2026,
// frontend/src/features/dev-board/topic/action-places.ts).
//
// The page's head component asks `useActionPlaces` once and hands the answer
// to the head's copy of the main action, the description card's row and the
// status card. This bundles those three and the hook with the frontend's own
// esbuild into a page laid out as a thread page is (the head card laid over
// the top of the scroller, the description card, the replies, the status
// card as the scroller's last child, the reply box laid over its foot), on
// public/css/app.css, at a desktop size and a phone size, and holds:
//
//   - the very first commit already has exactly one yellow copy (read
//     synchronously after it, before the browser could paint);
//   - scrolled to each stop of a long thread, exactly one yellow Vote, and
//     the right one: the description card's at the top, the head's in the
//     middle of the discussion and while the description card's Vote is
//     under the head, the status card's at the end;
//   - a long description pushes the description card's Vote off screen at
//     the top of the page: the head's is yellow there;
//   - a Vote resting at the head's edge does not flicker, and the swap
//     points differ by direction (three quarters in, a quarter out);
//   - a resize moves the yellow Vote with the layout;
//   - the grey Votes do what the yellow one does;
//   - another main action, Build it on a plan, follows the same rule and
//     acts from all three places; a Build that needs the plan's choices
//     takes the viewer there from the head and the description card, and
//     builds from the status card;
//   - after voting no Vote is left anywhere: the head says "You voted yes"
//     and both cards offer Take back my vote and Try it, with the count.
//
// Skipped (with the reason) where Chromium cannot launch.
//
// Run with: node --test tests/action-places-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FRONTEND = path.join(ROOT, 'frontend');
const TOPIC = path.join(FRONTEND, 'src/features/dev-board/topic');
const CARD = path.join(TOPIC, 'status-card.tsx');
const MODEL = path.join(TOPIC, 'status-card-model.ts');
const PLACES = path.join(TOPIC, 'action-places.ts');
const APP_CSS = fs.readFileSync(path.join(ROOT, 'public/css/app.css'));

function bundle() {
  const esbuild = require(require.resolve('esbuild', { paths: [FRONTEND] }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'action-places-'));
  const entry = path.join(dir, 'entry.tsx');
  fs.writeFileSync(entry, `
    import { createPortal, flushSync } from 'react-dom';
    import { createRoot } from 'react-dom/client';
    import { StatusCard, StatusHead, StatusVoteRow } from ${JSON.stringify(CARD)};
    import { statusView } from ${JSON.stringify(MODEL)};
    import { useActionPlaces } from ${JSON.stringify(PLACES)};
    const root = createRoot(document.getElementById('gc-thread-head')!);
    const pressed: string[] = [];
    (window as any).pressed = pressed;
    function Thread({ voted, words, mode }: { voted: boolean; words: number; mode: 'vote' | 'build' | 'choose' }) {
      const view = mode === 'vote' ? statusView({
        kind: 'change', row: null, phase: 'vote', tally: { yes: voted ? 1 : 0, needed: 2 }, waiting: voted ? 1 : 2,
        myVote: voted ? 'yes' : null,
        viewer: { signedIn: true, member: true },
        can: { approve: true, askChanges: true, takeBack: voted, tryIt: true },
      }) : statusView({
        kind: 'request', row: { stage: 'waiting_for_you', why: 'plan' } as any,
        viewer: { signedIn: true, member: true },
        can: { build: true, readPlan: true, changePlan: true },
      });
      const press = (id: string, label: string) => ({ label, run: () => { pressed.push(id); } });
      const buttons = {
        // Drawn by its owner, as the vote picker's own button is: a box-less wrapper round it.
        approve: { label: 'Vote', short: 'Vote', render: (cls: string, w?: string) => (
          <button type="button" className={cls} data-vote-face="yes" onClick={() => { pressed.push('vote'); }}>{w || 'Vote'}</button>
        ) },
        askChanges: press('askChanges', 'Ask for changes'),
        takeBack: press('takeBack', 'Take back my vote'),
        tryIt: press('tryIt', 'Try it'),
        build: mode === 'choose'
          ? { label: 'Build with these', run: () => { pressed.push('build'); }, choose: () => { pressed.push('choose'); } }
          : press('build', 'Build it'),
        readPlan: press('readPlan', 'Read plan'),
        changePlan: press('changePlan', 'Give input on the plan'),
      };
      const places = useActionPlaces(view);
      return (
        <>
          {createPortal(
            <header className="messages-thread-header">
              <div className="min-w-0 flex-1 dev-thread-bar-text"><div className="messages-thread-name">Sample: bed labels on the garden map</div></div>
              <StatusHead buttons={buttons} places={places} />
              <button type="button" className="messages-thread-action" data-card-menu="sample">⋯</button>
            </header>,
            document.getElementById('gc-thread-bar')!,
          )}
          <article className="messages-message dev-request-root dev-thread-card" data-thread-card="change" style={{ display: 'block', padding: '16px' }}>
            <h1 style={{ margin: 0, height: 40 }}>Sample: bed labels on the garden map</h1>
            <p style={{ margin: 0, height: words }}>Each bed on the map shows what is planted in it.</p>
            <StatusVoteRow view={view} buttons={buttons} places={places} />
          </article>
          {createPortal(<StatusCard view={view} buttons={buttons} places={places} />, document.getElementById('gc-thread-status')!)}
        </>
      );
    }
    // Which copies of the main action are drawn, and which is yellow, read off the page.
    (window as any).copies = (id: string) => {
      const q = (sel: string) => document.querySelector(sel);
      const desc = q('[data-status-vote-act="' + id + '"]');
      const card = q('#gc-thread-status [data-status-act="' + id + '"]');
      const head = q('[data-head-act="' + id + '"]');
      const yellow = [
        head && head.hasAttribute('data-head-act-primary') ? 'head' : null,
        desc && desc.hasAttribute('data-status-vote-primary') ? 'description' : null,
        card && card.hasAttribute('data-status-primary') ? 'card' : null,
      ].filter(Boolean);
      // The yellow itself, on any button of the page.
      const filled = [...document.querySelectorAll('button, a')].filter((b) => b.classList.contains('dev-request-primary') || (b.classList.contains('dev-status-head-act') && !b.classList.contains('dev-status-head-act-quiet'))).length;
      return { drawn: [head, desc, card].filter(Boolean).length, yellow, filled, status: !!document.querySelector('#gc-thread-head [data-status-vote-status]') };
    };
    (window as any).votes = () => (window as any).copies('approve');
    (window as any).renderThread = ({ replies, voted = false, words = 120, mode = 'vote', fresh = false }: { replies: number; voted?: boolean; words?: number; mode?: 'vote' | 'build' | 'choose'; fresh?: boolean }) => {
      // A fresh page: what opening another thread does.
      if (fresh) flushSync(() => { root.render(<></>); });
      const messages = document.getElementById('gc-thread-messages')!;
      messages.innerHTML = Array.from({ length: replies }, (_, i) => '<div style="height:90px;margin:0">Sample reply ' + (i + 1) + '</div>').join('');
      flushSync(() => { root.render(<Thread voted={voted} words={words} mode={mode} />); });
      // Read in the same task as the commit: what the first frame paints.
      return (window as any).copies(mode === 'vote' ? 'approve' : 'build');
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

// The head card is laid over the scroller's top and the reply box over its
// foot, so a Vote can be in the scroller and still hidden under either.
const PAGE = (code) => `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/app.css"></head>
  <body style="margin:0">
    <div id="dev-topic-thread">
      <div class="dev-request dev-change" data-thread-page="change" style="height:100vh">
        <section class="dev-request-sheet" style="height:100%">
          <div id="gc-thread-bar" class="dev-request-bar"></div>
          <div id="gc-thread-scroll" class="dev-request-scroll" style="height:100%;overflow-y:auto;box-sizing:border-box;padding-top:96px !important;padding-bottom:140px !important;overflow-anchor:none">
            <div id="gc-thread-head"></div>
            <div id="gc-thread-messages"></div>
            <div id="gc-thread-status" class="dev-thread-status"></div>
          </div>
          <div class="messages-composer" style="position:absolute;left:0;right:0;bottom:0;height:72px !important;box-sizing:border-box;padding:0 !important;z-index:6;background:#eee">Reply box</div>
        </section>
      </div>
    </div>
    <script>${code}</script>
  </body></html>`;

test('one yellow Vote on a thread page: the description card\'s, else the status card\'s, else the head\'s, as the reader scrolls', async (t) => {
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const code = bundle();
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(PAGE(code)); return; }
    if (url === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(APP_CSS); return; }
    if (url === '/favicon.ico') { res.statusCode = 204; res.end(); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await browser.close(); await new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const at = `${viewport.width}x${viewport.height}`;
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/^Failed to load resource/.test(m.text())) errors.push(m.text()); });
    await page.goto(base);
    const frames = (n = 3) => page.evaluate((count) => new Promise((resolve) => {
      let left = count;
      const next = () => { left -= 1; if (left <= 0) resolve(); else requestAnimationFrame(next); };
      requestAnimationFrame(next);
    }), n);
    const votes = () => page.evaluate(() => window.votes());
    // How much of each card's Vote shows below the head and above the reply box.
    const shown = () => page.evaluate(() => {
      const head = document.querySelector('#gc-thread-bar .messages-thread-header').getBoundingClientRect();
      const foot = document.querySelector('.messages-composer').getBoundingClientRect();
      const ratio = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const s = Math.min(r.bottom, foot.top) - Math.max(r.top, head.bottom);
        return Math.max(0, Math.min(1, s / r.height));
      };
      return {
        description: ratio(document.querySelector('[data-status-vote-act="approve"] > button')),
        card: ratio(document.querySelector('#gc-thread-status [data-status-act="approve"] > button')),
      };
    });
    // Scroll the thread so `selector`'s top sits `offset` px below the head's foot.
    const scrollTo = async (top) => { await page.evaluate((y) => { document.getElementById('gc-thread-scroll').scrollTop = y; }, top); await frames(); };
    const place = (selector, offset) => page.evaluate(({ sel, off }) => {
      const s = document.getElementById('gc-thread-scroll');
      const head = document.querySelector('#gc-thread-bar .messages-thread-header').getBoundingClientRect();
      const el = document.querySelector(sel).getBoundingClientRect();
      s.scrollTop += el.top - (head.bottom + off);
      return s.scrollTop;
    }, { sel: selector, off: offset });
    const one = (v, where) => {
      assert.equal(v.drawn, 3, `${at} ${where}: Vote is in all three places`);
      assert.equal(v.yellow.length, 1, `${at} ${where}: exactly one yellow Vote (${v.yellow.join(', ') || 'none'})`);
      assert.equal(v.filled, 1, `${at} ${where}: exactly one Vote wears the yellow`);
    };

    // The first commit: one yellow Vote before anything could be painted.
    const first = await page.evaluate(() => window.renderThread({ replies: 14, voted: false }));
    one(first, 'first commit');
    assert.deepEqual(first.yellow, ['description'], `${at}: at the top of the thread the description card's Vote is on screen`);
    // 11 Dec 2026, later: the status card is not on screen with the
    // description card, so where it stands is in the description card from
    // the first paint, and a scroll does not change it.
    assert.equal(first.status, true, `${at}: a long thread: where it stands, in the description card, from the first commit`);
    await frames();
    const statusFlips = await page.evaluate(async () => {
      const s0 = document.getElementById('gc-thread-scroll');
      let changed = 0;
      const watch = new MutationObserver((list) => { for (const m of list) if ([...m.addedNodes, ...m.removedNodes].some((n) => n.nodeType === 1 && (n.matches('[data-status-vote-status]') || n.querySelector?.('[data-status-vote-status]')))) changed += 1; });
      watch.observe(document.getElementById('gc-thread-head'), { childList: true, subtree: true });
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      for (const top of [300, s0.scrollHeight, 0]) { s0.scrollTop = top; await frame(); await frame(); }
      watch.disconnect();
      return changed;
    });
    assert.equal(statusFlips, 0, `${at}: a scroll never draws or takes away where it stands`);
    const short = await page.evaluate(() => window.renderThread({ replies: 0, words: 20, fresh: true }));
    assert.equal(short.status, false, `${at}: a short thread, both cards on screen: no second status, from the first commit`);
    one(await page.evaluate(() => window.renderThread({ replies: 14, voted: false, fresh: true })), 'back to the long thread');
    await frames();

    // The top: the description card's Vote shows whole.
    await scrollTo(0);
    let s = await shown();
    assert.equal(s.description, 1, `${at}: the description card's Vote shows at the top`);
    let v = await votes();
    one(v, 'top');
    assert.deepEqual(v.yellow, ['description']);

    // Its Vote under the head card (still in the scroller): not on screen.
    await place('[data-status-vote-act="approve"] > button', -60);
    await frames();
    s = await shown();
    assert.equal(s.description, 0, `${at}: the description card's Vote is under the head`);
    v = await votes();
    one(v, 'under the head');
    assert.deepEqual(v.yellow, s.card === 1 ? ['card'] : ['head'], `${at}: covered by the head counts as off screen`);

    // The middle of the discussion: neither card's Vote, so the head's.
    await page.evaluate(() => {
      const s0 = document.getElementById('gc-thread-scroll');
      const reply = [...document.querySelectorAll('#gc-thread-messages > div')][6];
      s0.scrollTop += reply.getBoundingClientRect().top - s0.getBoundingClientRect().top - 120;
    });
    await frames();
    s = await shown();
    assert.deepEqual(s, { description: 0, card: 0 }, `${at}: the middle shows neither card's Vote`);
    v = await votes();
    one(v, 'middle');
    assert.deepEqual(v.yellow, ['head']);

    // The end: the status card's Vote, clear of the reply box over the foot.
    await scrollTo(1e6);
    s = await shown();
    assert.equal(s.card, 1, `${at}: the status card's Vote shows at the end`);
    v = await votes();
    one(v, 'end');
    assert.deepEqual(v.yellow, ['card']);

    // Its Vote behind the reply box laid over the scroller's foot: not on screen.
    await page.evaluate(() => {
      const s0 = document.getElementById('gc-thread-scroll');
      const foot = document.querySelector('.messages-composer').getBoundingClientRect();
      const el = document.querySelector('#gc-thread-status [data-status-act="approve"] > button').getBoundingClientRect();
      s0.scrollTop -= foot.bottom - el.top - 4;
    });
    await frames();
    s = await shown();
    assert.equal(s.card, 0, `${at}: the status card's Vote is behind the reply box`);
    v = await votes();
    one(v, 'behind the reply box');
    assert.deepEqual(v.yellow, ['head']);

    // The grey ones do what the yellow one does: each opens the vote.
    await scrollTo(0);
    await page.evaluate(() => { window.pressed.length = 0; });
    await page.click('[data-head-act="approve"] > button');
    await page.click('[data-status-vote-act="approve"] > button');
    await scrollTo(1e6);
    await page.click('#gc-thread-status [data-status-act="approve"] > button');
    assert.deepEqual(await page.evaluate(() => window.pressed.slice()), ['vote', 'vote', 'vote'], `${at}: all three open the same vote`);
    assert.equal(await page.textContent('[data-head-act="approve"] > button'), 'Vote', `${at}: the head's words`);

    // At an edge: no flicker, and the swap points differ by direction.
    await scrollTo(0);
    const swaps = () => page.evaluate(() => window.swaps || 0);
    await page.evaluate(() => {
      window.swaps = 0;
      const watch = new MutationObserver((list) => { for (const m of list) if (/primary|class/.test(m.attributeName || '')) window.swaps += 1; });
      watch.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class', 'data-head-act-primary', 'data-status-vote-primary', 'data-status-primary'] });
      window.unwatch = () => watch.disconnect();
    });
    const desc = '[data-status-vote-act="approve"] > button';
    const height = await page.evaluate((sel) => document.querySelector(sel).getBoundingClientRect().height, desc);
    await place(desc, -height / 2); // half under the head, coming from on screen
    await frames(8);
    assert.deepEqual((await votes()).yellow, ['description'], `${at}: half under the head, it stays yellow coming from on screen`);
    assert.equal(await swaps(), 0, `${at}: resting at the edge, nothing changes frame after frame`);
    await place(desc, -height * 0.9); // under a quarter shows
    await frames();
    assert.notDeepEqual((await votes()).yellow, ['description'], `${at}: under a quarter showing, it is off screen`);
    const swapped = await swaps();
    await place(desc, -height / 2); // back to half: still off screen
    await frames(8);
    assert.notDeepEqual((await votes()).yellow, ['description'], `${at}: back at half, coming from off screen, it stays off`);
    assert.equal(await swaps(), swapped, `${at}: and nothing flickers there`);
    await place(desc, 0); // whole again
    await frames();
    assert.deepEqual((await votes()).yellow, ['description'], `${at}: whole again, yellow again`);
    await page.evaluate(() => window.unwatch());

    // A long description: at the top of the page its Vote is below the fold, so the head's is yellow.
    const tall = await page.evaluate((h) => window.renderThread({ replies: 14, voted: false, words: h }), viewport.height * 1.5);
    one(tall, 'first commit with a long description');
    await scrollTo(0);
    s = await shown();
    assert.deepEqual(s, { description: 0, card: 0 }, `${at}: a long description hides both cards' Votes at the top`);
    v = await votes();
    one(v, 'top of a long page');
    assert.deepEqual(v.yellow, ['head']);
    assert.deepEqual(tall.yellow, ['head'], `${at}: and so did the first commit`);

    // A resize moves the yellow Vote with the layout: a taller window shows the description card's Vote.
    await page.setViewportSize({ width: viewport.width, height: Math.round(viewport.height * 3) });
    await frames();
    s = await shown();
    v = await votes();
    one(v, 'after a resize');
    assert.equal(s.description, 1, `${at}: the taller window shows the description card's Vote`);
    assert.deepEqual(v.yellow, ['description']);
    await page.setViewportSize(viewport);
    await frames();
    one(await votes(), 'resized back');

    // Another main action: Build it on a plan waiting for the viewer's OK.
    const shownOf = (id) => page.evaluate((key) => {
      const head = document.querySelector('#gc-thread-bar .messages-thread-header').getBoundingClientRect();
      const foot = document.querySelector('.messages-composer').getBoundingClientRect();
      const copy = (sel) => { const el = document.querySelector(sel); return el && el.classList.contains('contents') ? el.querySelector('button') : el; };
      const ratio = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return Math.max(0, Math.min(1, (Math.min(r.bottom, foot.top) - Math.max(r.top, head.bottom)) / r.height));
      };
      return { description: ratio(copy('[data-status-vote-act="' + key + '"]')), card: ratio(copy('#gc-thread-status [data-status-act="' + key + '"]')) };
    }, id);
    const build = await page.evaluate(() => window.renderThread({ replies: 14, mode: 'build' }));
    one(build, 'first commit, Build it');
    assert.deepEqual(build.yellow, ['description'], `${at}: Build it at the top: the description card's`);
    await scrollTo(0);
    assert.equal((await shownOf('build')).description, 1);
    assert.deepEqual((await page.evaluate(() => window.copies('build'))).yellow, ['description']);
    await page.evaluate(() => {
      const s0 = document.getElementById('gc-thread-scroll');
      const reply = [...document.querySelectorAll('#gc-thread-messages > div')][6];
      s0.scrollTop += reply.getBoundingClientRect().top - s0.getBoundingClientRect().top - 120;
    });
    await frames();
    assert.deepEqual(await shownOf('build'), { description: 0, card: 0 });
    v = await page.evaluate(() => window.copies('build'));
    one(v, 'Build it, middle');
    assert.deepEqual(v.yellow, ['head'], `${at}: Build it in the middle: the head's`);
    assert.equal(await page.textContent('[data-head-act="build"]'), 'Build it');
    await scrollTo(1e6);
    v = await page.evaluate(() => window.copies('build'));
    one(v, 'Build it, end');
    assert.deepEqual(v.yellow, ['card'], `${at}: Build it at the end: the status card's`);
    const row = await page.evaluate(() => [...document.querySelectorAll('[data-status-vote-act]')].map((b) => b.getAttribute('data-status-vote-act')));
    assert.deepEqual(row, ['build', 'readPlan', 'changePlan'], `${at}: Build it with what belongs beside it`);
    await page.evaluate(() => { window.pressed.length = 0; });
    await page.click('#gc-thread-status [data-status-act="build"]');
    await scrollTo(0);
    await page.click('[data-head-act="build"]');
    await page.click('[data-status-vote-act="build"]');
    assert.deepEqual(await page.evaluate(() => window.pressed.slice()), ['build', 'build', 'build'], `${at}: all three build`);
    // Build with the plan's choices: away from the card the copies take the viewer there.
    one(await page.evaluate(() => window.renderThread({ replies: 14, mode: 'choose' })), 'first commit, a choice first');
    await page.evaluate(() => { window.pressed.length = 0; });
    await scrollTo(0);
    assert.equal(await page.getAttribute('[data-head-act="build"]', 'aria-label'), 'Go to Build with these below');
    assert.equal(await page.locator('[data-head-act="build"][data-status-choose] svg').count(), 1, `${at}: with the down arrow`);
    await page.click('[data-head-act="build"]');
    await page.click('[data-status-vote-act="build"]');
    await scrollTo(1e6);
    await page.click('#gc-thread-status [data-status-act="build"]');
    assert.deepEqual(await page.evaluate(() => window.pressed.slice()), ['choose', 'choose', 'build'], `${at}: the head and the description card take the viewer to choose; the card builds`);
    await page.evaluate(() => window.renderThread({ replies: 14, voted: false }));
    await frames();

    // After voting: no Vote anywhere; the head says how they voted; both
    // cards offer Take back my vote and Try it, with the count.
    const after = await page.evaluate(() => window.renderThread({ replies: 14, voted: true }));
    assert.deepEqual(after, { drawn: 0, yellow: [], filled: 0, status: true }, `${at}: no Vote anywhere once voted`);
    const voted = await page.evaluate(() => ({
      head: document.querySelector('[data-head-voted]')?.textContent || '',
      check: !!document.querySelector('[data-head-voted] svg'),
      row: [...document.querySelectorAll('[data-status-vote-act]')].map((b) => b.getAttribute('data-status-vote-act')),
      card: [...document.querySelectorAll('#gc-thread-status [data-status-act]')].map((b) => b.getAttribute('data-status-act')),
      line: document.querySelector('[data-status-vote-line]')?.textContent || '',
      yellow: document.querySelectorAll('.dev-request-primary, .dev-status-head-act').length,
    }));
    assert.equal(voted.head, 'You voted yes');
    assert.ok(voted.check, `${at}: with a check`);
    assert.deepEqual(voted.row, ['takeBack', 'tryIt']);
    assert.deepEqual(voted.card, ['takeBack', 'tryIt']);
    assert.match(voted.line, /^1 of 2 yes · 1 waiting · You voted yes$/);
    assert.equal(voted.yellow, 0, `${at}: nothing yellow`);
    for (const top of [0, 600, 1e6]) {
      await scrollTo(top);
      assert.deepEqual(await votes(), { drawn: 0, yellow: [], filled: 0, status: true }, `${at}: no Vote at ${top}`);
    }

    assert.deepEqual(errors, [], `${at}: no errors`);
    await context.close();
  }
});
