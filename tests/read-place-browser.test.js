'use strict';

// test:changed: when frontend/src/features/side-panel/controller.ts (a fresh open forgets, Back keeps)
// test:changed: when frontend/src/features/messages/store.ts (a return reads around its message)

// BACK TO A CONVERSATION RETURNS TO WHERE IT WAS BEING READ (14 Dec 2026),
// in Chromium.
//
// A conversation left by a link out of it opened at its end on Back: in
// the column beside All workshop threads the framed conversation was built
// again, and the Messages page routed it afresh. The place it was read at
// is kept in the top window's history entry now (the message at the top of
// the view and its offset, frontend/src/features/messages/read-place.ts;
// a thread's replies the same way, thread-return.ts), and Back or Forward
// to that entry opens there. A fresh open (a new entry) still opens at the
// end, and so does a return for a reader who was at the end.
//
// Each case scrolls a long conversation (recorded answers made here, in the
// shell as built on tests/lib/fixture-shell.js) to a known message, follows
// a link to a request out of it with a plain click, presses Back, and reads
// which message is at the top of the view, and where.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell).
//
// Run with: node --test tests/read-place-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { launch, server, shellBuilt } = require('./lib/fixture-shell');

const LINK = '#app/alpha/dev/issues/900003';
const WORDS = 'A longer sentence, so each message wraps onto two lines in the column. ';
const me = { id: 1, username: 'me' };
const ada = { id: 2, username: 'ada' };
const bot = { id: 99, username: 'homeroom-bot', bot: true };

// A group conversation of 60 messages, read 50 at a time.
const GROUP = { id: 4242, kind: 'group', title: 'Launch crew', membershipStatus: 'member', memberCount: 3 };
const G_FIRST = 50001;
const G_LAST = 50060;
const groupMsg = (id) => ({
  id, conversationId: GROUP.id, sender: ada, content: `Line ${id - G_FIRST + 1}. ${WORDS.repeat(2)}`,
  createdAt: new Date(Date.UTC(2026, 11, 1, 10, id - G_FIRST)).toISOString(), reactions: [],
});
// A thread with Homeroom bot of 70 replies, read 50 at a time.
const BOT = { id: 777, kind: 'direct', homeroomBot: true, title: 'Homeroom bot', membershipStatus: 'member', memberCount: 2, peer: bot };
const ROOT = 70000;
const T_FIRST = 70001;
const T_LAST = 70070;
const reply = (id) => ({
  id, conversationId: BOT.id, threadRootId: ROOT, sender: id % 2 ? bot : me, content: `Reply ${id - T_FIRST + 1}. ${WORDS.repeat(2)}`,
  createdAt: new Date(Date.UTC(2026, 11, 1, 10, id - T_FIRST)).toISOString(), reactions: [],
});
const rootMsg = { id: ROOT, conversationId: BOT.id, sender: me, content: 'A long talk about the recipe box', createdAt: '2026-12-01T09:00:00.000Z', reactions: [], thread: { replyCount: T_LAST - T_FIRST + 1 } };
const span = (make, a, b) => { const out = []; for (let i = a; i <= b; i += 1) out.push(make(i)); return out; };

const ANSWERS = {
  has: (asked) => asked === '/api/conversations' || /^\/api\/conversations\/(4242|777)(\/|$|\?)/.test(asked),
  get: (asked) => {
    const url = new URL(asked, 'http://x');
    const q = url.searchParams;
    if (url.pathname === '/api/conversations') return { conversations: [GROUP, BOT] };
    if (url.pathname === '/api/conversations/4242') return { conversation: GROUP };
    if (url.pathname === '/api/conversations/777') return { conversation: BOT };
    if (url.pathname === '/api/conversations/4242/messages') {
      if (q.get('around')) {
        const at = Number(q.get('around'));
        const a = Math.max(G_FIRST, at - 25);
        const b = Math.min(G_LAST, at + 24);
        return { messages: span(groupMsg, a, b), nextBefore: a > G_FIRST ? a : null, nextAfter: b < G_LAST ? b : null, focus: { messageId: at } };
      }
      if (q.get('after')) {
        const a = Number(q.get('after')) + 1;
        const b = Math.min(G_LAST, a + 49);
        return { messages: span(groupMsg, a, b), nextAfter: b < G_LAST ? b : null };
      }
      const b = (Number(q.get('before')) || G_LAST + 1) - 1;
      const a = Math.max(G_FIRST, b - 49);
      return { messages: span(groupMsg, a, b), nextBefore: a > G_FIRST ? a : null };
    }
    if (url.pathname === `/api/conversations/777/threads/${ROOT}`) {
      const b = (Number(q.get('before')) || T_LAST + 1) - 1;
      const a = Math.max(T_FIRST, b - 49);
      return { root: rootMsg, messages: span(reply, a, b), nextBefore: a > T_FIRST ? a : null, read: { firstUnreadId: null } };
    }
    if (url.pathname === '/api/conversations/777/messages') return { messages: [rootMsg], nextBefore: null };
    return {};
  },
};

/** The scroller `row` is read in: its nearest scrolling ancestor. In the page. */
const SCROLLER = `(row) => { let el = row && row.parentElement; while (el && !(el.scrollHeight > el.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement; return el; }`;

/** The message at the top of the view in `where` (a page or a frame), its offset, and whether the view is at its end. */
function topOf(where) {
  return where.evaluate((src) => {
    const scrollerOf = eval(src); // eslint-disable-line no-eval
    const any = [...document.querySelectorAll('[id^="messages-message-"]')].find((r) => r.getBoundingClientRect().width > 0);
    const el = scrollerOf(any);
    if (!el) return null;
    const top = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll('[id^="messages-message-"]')].find((r) => r.getBoundingClientRect().bottom > top + 1);
    return row ? { id: Number(row.id.replace('messages-message-', '')), offset: Math.round(row.getBoundingClientRect().top - top), atEnd: el.scrollHeight - el.scrollTop - el.clientHeight < 4 } : null;
  }, SCROLLER);
}

/** Scroll `where` so message `id` sits `offset` px below the top of its view; then wait for it to be kept. */
async function scrollTo(where, id, offset = -12) {
  await where.evaluate(([src, n, off]) => {
    const scrollerOf = eval(src); // eslint-disable-line no-eval
    const row = document.getElementById(`messages-message-${n}`);
    const el = scrollerOf(row);
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - off;
  }, [SCROLLER, id, offset]);
  await new Promise((resolve) => setTimeout(resolve, 600));
}

/** Follow a plain link to the request out of `where`, from inside message `id`. */
async function follow(page, where, id) {
  await where.evaluate(([n, href]) => {
    const a = document.createElement('a');
    a.href = href;
    a.textContent = 'the request';
    (document.getElementById(`messages-message-${n}`) || document.body).appendChild(a);
    a.click();
  }, [id, LINK]);
  await page.waitForFunction(() => location.pathname.startsWith('/app/alpha/dev/'), null, { timeout: 30_000 });
  await page.waitForTimeout(800);
}

/** The column's framed conversation, once drawn. */
async function columnFrame(page) {
  await page.waitForFunction(() => {
    const f = document.querySelector('#side-panel-frame.side-panel-frame-ready');
    try { return !!f && /^#messages\/4242\b/.test(f.contentWindow.location.hash); } catch { return false; }
  }, null, { timeout: 30_000 });
  const frame = page.frames().find((f) => /[?&]panel=1/.test(f.url()));
  await frame.waitForSelector('[id^="messages-message-"]', { timeout: 30_000 });
  await page.waitForTimeout(800);
  return frame;
}

async function withShell(t, fn) {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(ANSWERS, sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await fn(browser, base);
  } finally {
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
}

async function newPage(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors };
}

test('a conversation in the column beside All workshop threads: Back opens where it was read; a fresh open, and a reader at the end, open at the end', { timeout: 300_000 }, async (t) => {
  await withShell(t, async (browser, base) => {
    const { ctx, page, errors } = await newPage(browser);
    await page.goto(`${base}/?demo=1#workshop`);
    await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('messages/4242'), null, { timeout: 30_000 });
    assert.equal(await page.evaluate(() => window.UsernodeReact.sidePanel.take('messages/4242')), true);
    let frame = await columnFrame(page);
    assert.equal((await topOf(frame)).atEnd, true, 'it opens at the end');

    // Read up to Line 40, out by a link, Back.
    await scrollTo(frame, 50040);
    const left = await topOf(frame);
    assert.equal(left.atEnd, false);
    await follow(page, frame, left.id);
    await page.goBack();
    frame = await columnFrame(page);
    assert.deepEqual(await topOf(frame), left, 'the same message at the top, where it was');

    // A fresh open: All workshop threads afresh, a new entry, and the conversation from it.
    await page.evaluate(() => { location.hash = '#app/alpha/dev'; });
    await page.waitForTimeout(1200);
    await page.evaluate(() => { location.hash = '#workshop'; });
    await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('messages/4242') && !window.UsernodeReact.sidePanel.isOpen(), null, { timeout: 30_000 });
    await page.evaluate(() => window.UsernodeReact.sidePanel.take('messages/4242'));
    frame = await columnFrame(page);
    assert.equal((await topOf(frame)).atEnd, true, 'a fresh open is at the end');

    // At the end, out and Back: the end.
    await frame.evaluate((src) => { const el = eval(src)(document.getElementById('messages-message-50060')); el.scrollTop = el.scrollHeight; }, SCROLLER); // eslint-disable-line no-eval
    await page.waitForTimeout(600);
    await follow(page, frame, G_LAST);
    await page.goBack();
    frame = await columnFrame(page);
    assert.equal((await topOf(frame)).atEnd, true, 'a reader who was at the end is at the end');
    assert.deepEqual(errors, [], 'nothing throws');
    await ctx.close();
  });
});

test('a conversation on the Messages page: Back opens where it was read', { timeout: 300_000 }, async (t) => {
  await withShell(t, async (browser, base) => {
    const { ctx, page, errors } = await newPage(browser);
    await page.goto(`${base}/?demo=1#messages/4242`);
    await page.waitForSelector(`#messages-message-${G_LAST}`, { timeout: 30_000 });
    await page.waitForTimeout(800);
    assert.equal((await topOf(page)).atEnd, true, 'it opens at the end');
    await scrollTo(page, 50040);
    const left = await topOf(page);
    await follow(page, page, left.id);
    await page.goBack();
    await page.waitForSelector(`#messages-message-${left.id}`, { timeout: 30_000 });
    await page.waitForTimeout(1200);
    assert.equal(await page.evaluate(() => location.hash), '#messages/4242');
    assert.deepEqual(await topOf(page), left, 'the same message at the top, where it was');
    assert.deepEqual(errors, [], 'nothing throws');
    await ctx.close();
  });
});

test('a thread with Homeroom bot in the column: Back opens at the reply that was at the top, one on an earlier page included', { timeout: 300_000 }, async (t) => {
  await withShell(t, async (browser, base) => {
    const { ctx, page, errors } = await newPage(browser);
    await page.goto(`${base}/?demo=1#workshop/thread/${ROOT}`);
    await page.waitForSelector(`#messages-message-${T_LAST}`, { timeout: 30_000 });
    await page.waitForTimeout(1200);
    assert.equal((await topOf(page)).atEnd, true, 'it opens at the newest reply');

    // A reply on the first page read.
    await scrollTo(page, 70040);
    let left = await topOf(page);
    await follow(page, page, left.id);
    await page.goBack();
    await page.waitForSelector(`#messages-message-${left.id}`, { timeout: 30_000 });
    await page.waitForTimeout(1200);
    assert.deepEqual(await topOf(page), left, 'the same reply at the top, where it was');

    // One on the earlier page, read in by scrolling up: Back reads it in again.
    await page.evaluate((src) => { const el = eval(src)(document.getElementById('messages-message-70040')); el.scrollTop = 0; }, SCROLLER); // eslint-disable-line no-eval
    await page.waitForSelector('#messages-message-70005', { timeout: 30_000 });
    await scrollTo(page, 70008);
    left = await topOf(page);
    assert.ok(left.id < 70021, `a reply from the earlier page (${left.id})`);
    await follow(page, page, left.id);
    await page.goBack();
    await page.waitForSelector(`#messages-message-${left.id}`, { timeout: 30_000 });
    await page.waitForTimeout(1500);
    assert.deepEqual(await topOf(page), left, 'the earlier page read in, the same reply at the top');
    assert.deepEqual(errors, [], 'nothing throws');
    await ctx.close();
  });
});
