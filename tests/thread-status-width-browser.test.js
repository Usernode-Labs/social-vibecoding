'use strict';

// THE STATUS CARD'S STRIP IS THE REPLY BOX'S WIDTH (10 Dec 2026;
// public/css/app.css, THE STATUS CARD OVER THE REPLY BOX).
//
// A request's page and a change's own page end in one card: the replies,
// then the status card (`#gc-thread-status`) and, on a request, Homeroom
// bot's plan while it waits (`#gc-thread-next`), then the reply box as its
// foot. Both hosts kept the old topic page's 900px cap and centring, which
// the replies card and the reply box do not have. On a desktop window of
// about 1530px or more the replies column is wider than 900px, so the strip
// the status card stands on was 900px in the middle of it, the page's own
// ground showing on either side, and the one card read as cut in two
// between the replies and the box (an owner's screenshot at about 2000px:
// a change up for a vote with no replies).
//
// The page is laid out here as the shell draws it (the ids, classes and
// attributes group-chat/thread-shell.tsx and the topic heads render), on
// public/css/app.css alone, at desktop widths from 1280px to 2560px, on a
// phone, in the Workshop's column, and in the dark. At each, the status
// strip and the plan's post take the reply box's inline edges, carry the
// reply box's fill with no gap under the replies card, and the card inside
// keeps its own 16px, corners and hairline. Before the fix the strip was
// 900px wide in a 1388px column at 1760px (and wider), so the edges fail.
//
// Skipped (with the reason) where Chromium cannot launch.
//
// Run with: node --test tests/thread-status-width-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const APP_CSS = fs.readFileSync(path.join(ROOT, 'public/css/app.css'));

const said = (n) => Array.from({ length: n }, (_, i) => `
  <article id="messages-message-${100 + i}" data-message-id="${100 + i}" class="messages-message group">
    <div class="min-w-0 flex-1"><p>Sample reply ${i + 1} about the watering rota.</p></div>
  </article>`).join('');

// `kind`: 'change' or 'request'. `replies`: how many replies. `plan`: a
// request's plan waiting for its OK, in `#gc-thread-next`. `where`: 'page'
// (the page's own layout) or 'side' (the Workshop's column beside its List).
function pageHtml({ kind, replies, plan, where, dark }) {
  const request = kind === 'request';
  const thread = `
      <div class="dev-request${request ? '' : ' dev-change'} platform-kb-column" data-thread-page="${kind}">
        <section class="dev-request-sheet dc-lift dc-lift-session" aria-label="Thread">
          <div id="gc-thread-bar" class="dev-request-bar">
            <header class="messages-thread-header"><div class="min-w-0 flex-1 dev-thread-bar-text"><div class="messages-thread-name">Bed labels on the garden map</div></div></header>
          </div>
          <div id="gc-thread-scroll" class="messages-thread-scroll dev-request-scroll overscroll-contain chat-transcript">
            <div id="gc-thread-head">
              <article class="messages-message dev-request-root dev-thread-card" data-thread-card="${kind}"><p>Each bed on the map shows what is planted in it.</p></article>
            </div>
            <div id="gc-thread-rail" class="dev-request-rail"><section class="dev-rail" aria-label="How it got here"><p>Asked</p><p>Built</p></section></div>
            <div id="gc-thread-messages" data-language="${kind}" data-loaded="1">
              <div class="messages-reply-count">${replies ? `${replies} replies` : 'No replies yet'}</div>
              ${said(replies)}
            </div>
            ${request ? `<div id="gc-thread-next" class="dev-request-next">${plan ? '<article class="messages-message dev-request-plan-post" data-request-plan-post=""><p>Plan: a reminder at eight to whoever is on duty.</p></article>' : ''}</div>` : ''}
            <div id="gc-thread-status" class="dev-thread-status">
              <section class="dev-status-card" data-status-card="vote" data-status-icon="asks" aria-label="Where it stands" tabindex="-1">
                <div class="dev-status-top"><div class="dev-status-words" role="status"><p class="dev-status-title"><b class="dev-status-state">Up for a vote</b><span class="dev-status-fact">0 of 1 yes</span></p><p class="dev-status-sentence">Members are voting on it.</p></div></div>
                <div class="dev-status-acts" role="group" aria-label="What you can do"><button type="button" class="dev-request-primary" data-status-act="vote" data-status-primary="">Approve</button><button type="button" class="gc-vote-btn" data-status-act="tryIt">Try it</button></div>
              </section>
            </div>
          </div>
          <div class="relative z-10 h-0 shrink-0" data-transcript-overlay="foot"></div>
          <div id="gc-thread-typing" class="chat-status" aria-live="polite"></div>
          <div class="messages-composer messages-composer-thread chat-composer-bar platform-safe-bar">
            <div class="messages-composer-card" id="gc-thread-form"><textarea rows="1" aria-label="Reply" style="display: block; width: 100%; height: 40px"></textarea></div>
          </div>
        </section>
      </div>`;
  const body = where === 'side'
    ? `
  <div id="dev-workshop"><div class="dev-ws" data-ws-tab="all" data-ws-view="list"><div id="dev-board-list"></div></div></div>
  <aside class="dev-ws-side" data-ws-side="issue:21">
    <div class="dev-ws-side-bar"></div>
    <div class="dev-ws-side-body"><div id="dev-topic-thread" class="dev-ws-side-page">${thread}</div></div>
  </aside>`
    : `
  <div id="app-view" class="flex flex-col" data-app-surface="platform">
    <div id="app-content" class="flex-1">
      <div class="flex flex-col h-full min-h-0 dc-lift dc-lift-strip">
        <div class="gc-tab-body flex-1 flex min-h-0">
          <div id="dev-topic-thread" class="flex-1 min-w-0 min-h-0">${thread}</div>
        </div>
      </div>
    </div>
  </div>`;
  return `<!doctype html>
<html lang="en" dir="ltr" class="un-desktop${dark ? ' dark' : ''}">
<head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head>
<body>${body}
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

test('the status card\'s strip and the plan\'s post take the reply box\'s edges and its fill, at every width', async (t) => {
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') {
      const q = url.searchParams;
      res.setHeader('Content-Type', 'text/html');
      res.end(pageHtml({
        kind: q.get('kind'), replies: Number(q.get('replies')) || 0, plan: q.get('plan') === '1',
        where: q.get('where') || 'page', dark: q.get('dark') === '1',
      }));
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
  try {
    const measure = async (viewport, opts) => {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      const q = new URLSearchParams({ kind: opts.kind, replies: String(opts.replies || 0), plan: opts.plan ? '1' : '0', where: opts.where || 'page', dark: opts.dark ? '1' : '0' });
      await page.goto(`${base}/?${q}`);
      const m = await page.evaluate(() => {
        const thread = document.querySelector('#dev-topic-thread .dev-request');
        const r = (el) => (el ? el.getBoundingClientRect() : null);
        const status = document.getElementById('gc-thread-status');
        const next = document.getElementById('gc-thread-next');
        const foot = thread.querySelector('.dev-request-sheet > .messages-composer');
        const replies = document.getElementById('gc-thread-messages');
        const card = status.querySelector('.dev-status-card');
        // What the reply box's fill (--foot-fill) resolves to, painted on a probe.
        const probe = document.createElement('i');
        probe.style.cssText = 'position: absolute; width: 1px; height: 1px; background-color: var(--foot-fill)';
        thread.appendChild(probe);
        const fill = getComputedStyle(probe).backgroundColor;
        probe.remove();
        const box = (el) => { const b = r(el); return b && { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width }; };
        return {
          status: box(status), next: next && next.firstElementChild ? box(next) : null, foot: box(foot), replies: box(replies), card: box(card),
          statusFill: getComputedStyle(status).backgroundColor,
          nextFill: next && next.firstElementChild ? getComputedStyle(next).backgroundColor : null,
          repliesFill: getComputedStyle(replies).backgroundColor,
          fill,
          cardRadius: getComputedStyle(card).borderTopLeftRadius,
          cardEdge: getComputedStyle(card).boxShadow,
        };
      });
      await context.close();
      return m;
    };
    const near = (a, b) => Math.abs(a - b) <= 0.5;
    const check = (m, label) => {
      assert.ok(m.status.width > 0 && m.foot.width > 0, `${label}: the status card and the reply box are laid out`);
      assert.ok(near(m.status.left, m.foot.left) && near(m.status.right, m.foot.right),
        `${label}: the status card's strip takes the reply box's edges (strip ${Math.round(m.status.left)}-${Math.round(m.status.right)}, box ${Math.round(m.foot.left)}-${Math.round(m.foot.right)})`);
      assert.ok(near(m.status.left, m.replies.left) && near(m.status.right, m.replies.right), `${label}: and the replies card's`);
      assert.notEqual(m.fill, 'rgba(0, 0, 0, 0)', `${label}: the reply box has a fill`);
      assert.equal(m.statusFill, m.fill, `${label}: the strip is painted with the reply box's fill, so no page shows beside the card`);
      assert.equal(m.repliesFill, m.fill, `${label}: the fill the replies card has`);
      const above = m.next || m.replies;
      assert.ok(near(m.status.top, above.bottom), `${label}: the strip starts where the part above it ends (${Math.round(above.bottom)} → ${Math.round(m.status.top)})`);
      if (m.next) {
        assert.ok(near(m.next.left, m.foot.left) && near(m.next.right, m.foot.right),
          `${label}: the plan's post takes the reply box's edges (${Math.round(m.next.left)}-${Math.round(m.next.right)})`);
        assert.equal(m.nextFill, m.fill, `${label}: and its fill`);
        assert.ok(near(m.next.top, m.replies.bottom), `${label}: under the replies with no gap`);
      }
      // The card inside is still a small card on that fill: its 16px, its corners, its hairline.
      assert.ok(near(m.card.left, m.status.left + 16) && near(m.card.right, m.status.right - 16), `${label}: the card keeps its 16px inside the strip`);
      assert.equal(m.cardRadius, '20px', `${label}: the card keeps its corners`);
      assert.match(m.cardEdge, /0px 0px 0px 1px inset/, `${label}: and its hairline`);
    };

    // The page's own layout: from a laptop to a wide display, a change up
    // for a vote with no replies (the report) and a request with replies
    // and Homeroom bot's plan waiting under them.
    for (const width of [1280, 1440, 1760, 2000, 2560]) {
      const viewport = { width, height: 900 };
      check(await measure(viewport, { kind: 'change', replies: 0 }), `${width}px, a change with no replies`);
      check(await measure(viewport, { kind: 'request', replies: 3, plan: true }), `${width}px, a request with its plan waiting`);
    }
    // The wide case the report was: the strip is the column's whole width, not 900px.
    const wide = await measure({ width: 2000, height: 900 }, { kind: 'change', replies: 0 });
    assert.ok(wide.status.width > 900, `at 2000px the strip is the replies column's width (${Math.round(wide.status.width)}px), not a 900px band in its middle`);
    // In the dark the strip is the reply box's dark fill.
    check(await measure({ width: 2000, height: 900 }, { kind: 'change', replies: 0, dark: true }), '2000px in the dark');
    // A phone, a tablet and an opened Duo sideways: cards from edge to edge, as the box is.
    check(await measure({ width: 390, height: 844 }, { kind: 'change', replies: 0 }), '390px phone');
    check(await measure({ width: 514, height: 690 }, { kind: 'request', replies: 2, plan: true }), '514px opened Duo');
    check(await measure({ width: 768, height: 1024 }, { kind: 'change', replies: 0 }), '768px tablet');
    // The Workshop's column beside its List.
    check(await measure({ width: 2000, height: 900 }, { kind: 'change', replies: 0, where: 'side' }), '2000px in the Workshop\'s column');
    check(await measure({ width: 1440, height: 900 }, { kind: 'request', replies: 3, plan: true, where: 'side' }), '1440px in the Workshop\'s column');
  } finally {
    server.close();
    await browser.close();
  }
});
