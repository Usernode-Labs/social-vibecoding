'use strict';

// test:changed: when frontend/src/features/messages/messages-loading.tsx (what stands meanwhile)
// test:changed: when frontend/src/features/messages/loading-pictures.ts (the shapes)
// test:changed: when frontend/src/features/messages/private-thread-bar.tsx (noteRowTitle)
// test:changed: when frontend/src/features/messages/store.ts (loadingThread, thread)
// test:changed: when frontend/src/features/ai/index.tsx (the row that opens a private thread)
// test:changed: when public/css/app.css (where a message row's parts stand)
// test:changed: when frontend/src/lib/kept-copies.ts (the copies messages are drawn from first)
// test:changed: when public/js/group-chat.js (a channel's copy)
// test:changed: when frontend/src/features/dev-board/workshop/hub-copy.ts (a Hub's copy)
// test:changed: when frontend/src/features/dev-board/workshop/workshop.tsx (a Hub drawn from it)

// WHAT MESSAGES DRAWS WHILE IT READS (26 Dec 2026; the survey of loading
// placeholders, rows 9, 12 and 19), in Chromium.
//
// A conversation showed a spinner near the top of a white page, though it
// opens at its newest message, at the bottom. A link to a reply thread said
// "No replies yet" before anything had been read. A private thread with
// Homeroom bot was called "Thread" until it was read, though the row that
// opened it had just said its name.
//
// The shapes are one picture on one element, not rows: drawn as rows, their
// styles made the messages come later on a slow phone.
//
// Each case holds the answers back, checks what stands in their place, lets
// them go and checks that nothing moved. The conversations are made up here
// and answered by tests/lib/fixture-shell.js.
//
// AND WHAT IT DRAWS INSTEAD, OF MESSAGES READ BEFORE (29 Dec 2026): the copy
// this device kept of them, at once, the server asked in the same moment. The
// answer corrects it in place: what is being read, half-typed or about to be
// tapped does not move. The last cases hold the answers back over such a copy
// of a conversation and of a topic's channel, and say when there is none.
// So it is with the top of a project's Hub (dev-board/workshop/hub-copy.ts),
// where the buttons and what waits on the viewer are held for the answer.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell).
//
// Run with: node --test tests/messages-loading-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { FIXTURE, launch, server, shellBuilt } = require('./lib/fixture-shell');
const { message } = require('./lib/platform-i18n');

const SIZES = [{ width: 390, height: 844 }, { width: 1280, height: 800 }];
const LOADING = message('messages:replies.loading');
const NONE = message('messages:replies.none');
const THREE = message('messages:replies.count_other').replace('{{count}}', '3');

const me = { id: 7, username: 'tester' };
const ada = { id: 2, username: 'ada' };
const bot = { id: 99, username: 'homeroom-bot', bot: true };
const at = (minute) => new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();

const CHAT = 4242;
const ANSWERED = 50040;
const BARE = 50039;
const line = (id) => ({
  id, conversationId: CHAT, sender: id % 3 ? ada : me, content: `Line ${id - 50000}.`, createdAt: at(id - 50000), reactions: [],
  ...(id === ANSWERED ? { thread: { replyCount: 3, lastReplyAt: at(50) } } : {}),
});
const LAST = line(ANSWERED);
const GROUP = { id: CHAT, kind: 'group', title: 'Launch crew', membershipStatus: 'member', memberCount: 2, unreadCount: 0, latestMessage: LAST, lastReadMessageId: ANSWERED };
const EMPTY = { id: 4243, kind: 'group', title: 'Nothing said', membershipStatus: 'member', memberCount: 2, unreadCount: 0, latestMessage: null };

const BOT = { id: 777, kind: 'direct', homeroomBot: true, title: 'Homeroom bot', membershipStatus: 'member', memberCount: 2, peer: bot, latestMessage: null };
const VOTES = 70000;
const STYLES = 71000;
const LINKED = 72000;
const NAMES = { [VOTES]: 'Votes this week', [STYLES]: 'Style directions', [LINKED]: 'Opened by a link' };
const own = (id) => ({ id, conversationId: BOT.id, sender: me, content: `What ${id} asks`, createdAt: at(1), reactions: [] });
const answered = (root) => ({ id: root + 1, conversationId: BOT.id, threadRootId: root, sender: bot, content: 'Here it is.', createdAt: at(2), reactions: [] });
// A plan waits in each, so both are rows of Needs you, which stands open.
const work = (rootId) => ({ rootId, title: NAMES[rootId], kind: 'ask', app: null, plan: true, at: at(3), state: 'open', unread: 0 });

const ANSWERS = {
  has: (asked) => asked === '/api/ai/work' || asked === '/api/conversations' || /^\/api\/conversations\/(4242|4243|777|homeroom-bot)(\/|$|\?)/.test(asked),
  get: (asked) => {
    const { pathname } = new URL(asked, 'http://x');
    if (pathname === '/api/ai/work') return { ...FIXTURE['/api/ai/work'], private: [work(VOTES), work(STYLES)] };
    if (pathname === '/api/conversations') return { conversations: [GROUP, EMPTY, BOT] };
    const [, id, kind, sub] = /^\/api\/conversations\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?/.exec(pathname);
    if (id === 'homeroom-bot') return kind === 'threads' && sub ? { rootId: Number(sub), title: NAMES[sub], state: 'open' } : {};
    const chat = [GROUP, EMPTY, BOT].find((item) => item.id === Number(id));
    if (!kind) return { conversation: chat };
    if (kind === 'messages') return { messages: chat === GROUP ? Array.from({ length: 40 }, (_, i) => line(50001 + i)) : [], nextBefore: null };
    if (kind === 'threads') {
      const root = Number(sub);
      const replies = chat === BOT ? [answered(root)]
        : root === ANSWERED ? [1, 2, 3].map((n) => ({ ...line(root), id: 60000 + n, threadRootId: root, sender: ada, thread: undefined, content: `Reply ${n}.` })) : [];
      return { root: chat === BOT ? own(root) : line(root), messages: replies, nextBefore: null, read: { firstUnreadId: null } };
    }
    return {};
  },
};

/** Every count line the open thread has drawn, and every name it had while it was read, in order, once each time one changes. */
function keepWords() {
  window.__loadingNames = [];
  window.__counts = [];
  const seen = (el) => !!el && el.getClientRects().length > 0;
  const note = (list, text) => { if (text != null && list.at(-1) !== text) list.push(text); };
  new MutationObserver(() => {
    const pane = [...document.querySelectorAll('.messages-reply-pane')].find(seen);
    if (!pane) return;
    const name = pane.querySelector('.messages-thread-name');
    if (name && pane.querySelector('[data-messages-loading]')) note(window.__loadingNames, name.querySelector('[data-line-loading]') ? '(a bar)' : name.textContent.trim());
    const count = [...pane.querySelectorAll('.messages-reply-count')].find(seen);
    if (count) note(window.__counts, count.textContent.trim());
  }).observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
}

/** Where the pane's parts stand, and what is in its scroller. */
function parts(page, reply = false) {
  return page.evaluate((inReply) => {
    const seen = (el) => !!el && el.getClientRects().length > 0;
    const pane = [...document.querySelectorAll(inReply ? '.messages-reply-pane' : '.messages-thread-pane')].find((el) => seen(el) && !!el.querySelector('.messages-thread-scroll'));
    if (!pane) return null;
    const box = (el) => { if (!seen(el)) return null; const r = el.getBoundingClientRect(); return { top: Math.round(r.top), height: Math.round(r.height) }; };
    const scroller = [...pane.querySelectorAll('.messages-thread-scroll')].find(seen);
    const last = [...scroller.querySelectorAll('[id^="messages-message-"]')].filter(seen).at(-1);
    const loading = [...scroller.querySelectorAll('[data-messages-loading]')].filter(seen);
    return {
      name: pane.querySelector('.messages-thread-name')?.textContent.replace(/\u200b/g, '').trim() ?? null,
      head: box(scroller).top,
      box: box(pane.querySelector('.messages-composer-card')),
      scrolls: scroller.scrollHeight > scroller.clientHeight + 1,
      lastEnds: last ? Math.round(last.getBoundingClientRect().bottom) : null,
      // One bubble to a message, in the picture the element is masked with.
      shapes: loading.reduce((n, el) => n + (decodeURIComponent(getComputedStyle(el).maskImage).match(/rx='16'/g) || []).length, 0),
      inside: loading.reduce((n, el) => n + el.childElementCount, 0),
      rows: scroller.querySelectorAll('[id^="messages-message-"]').length,
      spinner: !!scroller.querySelector('.messages-spinner'),
      text: scroller.innerText.replace(/[\s\u200b]+/g, ' ').trim(),
    };
  }, reply);
}

/** Where the shapes in the transcript end on the page, as painted. */
async function paintedEnd(page) {
  const clip = await page.evaluate(() => {
    const r = [...document.querySelectorAll('.messages-thread-pane [data-messages-loading]')].find((el) => el.getClientRects().length).getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  });
  const png = (await page.screenshot({ clip, animations: 'disabled' })).toString('base64');
  const row = await page.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const { data: px } = ctx.getImageData(0, 0, img.width, img.height);
    const grey = (x, y) => px[(y * img.width + x) * 4] < 245;
    for (let y = img.height - 1; y >= 0; y -= 1) {
      let n = 0;
      for (let x = 0; x < img.width; x += 1) n += grey(x, y) ? 1 : 0;
      if (n > 40) return y + 1;
    }
    return null;
  }, png);
  return row === null ? null : Math.round(clip.y + row);
}

const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a} then ${b}`);

/**
 * Run `each` at both sizes, each in a page of its own. `gate.holds` names
 * the reads (a pattern on the path) that wait until it is cleared;
 * `gate.fails` the ones answered 500.
 */
async function atBothSizes(t, each, { session = null, reads = /^\/api\/(apps\/alpha\/(messages|community)|auth\/me)$/ } = {}) {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(ANSWERS, sockets, []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}/?demo=1`;
  let over = false;
  try {
    await Promise.all(SIZES.map(async (viewport) => {
      const ctx = await browser.newContext({ viewport, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript(keepWords);
      const gate = { holds: null, fails: null, says: null, asked: [] };
      // Whose session this browser holds: what a copy is kept under (kept-copies.ts).
      const signIn = (scope) => ctx.addCookies([{ name: 'usernode_api_scope', value: scope.repeat(64), url: base }]);
      if (session) await signIn(session);
      const read = (url) => url.pathname.startsWith('/api/conversations') || !!session && reads.test(url.pathname);
      await page.route(read, async (route) => {
        const { pathname } = new URL(route.request().url());
        gate.asked.push(pathname);
        while (!over && gate.holds && gate.holds.test(pathname)) await new Promise((resolve) => setTimeout(resolve, 20));
        // Which chat is the bot's, which the server is asked with a POST.
        if (pathname === '/api/conversations/homeroom-bot') await route.fulfill({ contentType: 'application/json', body: `{"conversationId":${BOT.id}}` }).catch(() => {});
        else if (gate.fails && gate.fails.test(pathname)) await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Not now"}' }).catch(() => {});
        else if (gate.says && gate.says(route.request())) await route.fulfill(gate.says(route.request())).catch(() => {});
        else await route.continue().catch(() => {});
      });
      await each({ page, base, gate, signIn, phone: viewport.width < 768, where: `${viewport.width}px` });
      assert.deepEqual(errors, [], `${viewport.width}px: nothing throws`);
      await ctx.close();
    }));
  } finally {
    over = true;
    await browser.close();
    for (const s of sockets) s.ws.terminate();
    wss.close();
    await new Promise((resolve) => srv.close(resolve));
  }
}

const words = (page, list) => page.evaluate((key) => window[key], list);
const settled = (page) => page.waitForTimeout(300);
const rowsIn = (page, sel = '.messages-thread-pane') => page.waitForFunction((s) => [...document.querySelectorAll(`${s} [id^="messages-message-"]`)].some((el) => el.getClientRects().length), sel, { timeout: 30_000 });

test('a conversation opened by a link draws messages from the bottom up, and its head and its box do not move when they arrive', { timeout: 120_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, where }) => {
    gate.holds = /./;
    await page.goto(`${base}#messages/${CHAT}`);
    await page.waitForSelector('[data-messages-loading="conversation"]', { timeout: 30_000 });
    await settled(page);
    const before = await parts(page);
    assert.equal(before.spinner, false, `${where}: no spinner`);
    assert.ok(before.shapes >= 8, `${where}: a page of messages, ${before.shapes} shapes`);
    assert.equal(before.inside, 0, `${where}: as one element`);
    const painted = await paintedEnd(page);
    assert.ok(painted, `${where}: and they are painted`);
    assert.equal(before.scrolls, false, `${where}: nothing to scroll while it loads`);
    assert.ok(before.box, `${where}: the box has its room`);
    assert.equal(before.text, message('messages:thread.loading'), `${where}: said once, to a screen reader`);

    gate.holds = null;
    await rowsIn(page);
    await settled(page);
    const after = await parts(page);
    assert.equal(after.shapes, 0, `${where}: the shapes go`);
    assert.equal(after.name, 'Launch crew');
    near(before.head, after.head, 1, `${where}: the head's end`);
    near(before.box.top, after.box.top, 1, `${where}: the box's top`);
    near(before.box.height, after.box.height, 1, `${where}: the box's height`);
    // A row goes on 7px under its words.
    near(painted + 7, after.lastEnds, 4, `${where}: where the newest message ends`);
  });
});

test('a conversation with nothing in it: no shapes from the list, and a refresh keeps the line that says so', { timeout: 120_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, where }) => {
    await page.goto(`${base}#messages`);
    const row = page.locator(`a[href="#messages/${EMPTY.id}"]`).first();
    await row.waitFor({ timeout: 30_000 });
    gate.holds = /\/4243/;
    await row.click();
    await page.waitForFunction(() => [...document.querySelectorAll('.messages-thread-pane .messages-spinner')].some((el) => el.getClientRects().length), null, { timeout: 30_000 });
    const before = await parts(page);
    assert.equal(before.name, 'Nothing said', `${where}: the row's own name at once`);
    assert.equal(before.shapes, 0, `${where}: no messages promised where the list says there are none`);
    gate.holds = null;
    const said = message('messages:thread.emptyConversation');
    await page.waitForFunction((text) => [...document.querySelectorAll('.messages-thread-empty')].some((el) => el.getClientRects().length && el.innerText.includes(text)), said, { timeout: 30_000 });

    gate.holds = /\/4243/;
    await page.evaluate(() => { void window.UsernodeReact.messages.resync(); });
    await settled(page);
    const again = await parts(page);
    assert.ok(again.text.includes(said), `${where}: re-read, it still says so: ${again.text}`);
    assert.equal(again.shapes + Number(again.spinner), 0, `${where}: and nothing stands for messages`);
    gate.holds = null;
  });
});

test('a reply thread opened by a link says "No replies yet" only after a read that found none', { timeout: 120_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, where }) => {
    // Three replies: message shapes meanwhile, and the line never says none.
    gate.holds = /./;
    await page.goto(`${base}#messages/${CHAT}/thread/${ANSWERED}`);
    await page.waitForSelector('[data-messages-loading="replies"]', { timeout: 30_000 });
    await settled(page);
    const before = await parts(page, true);
    assert.equal(before.shapes, 4, `${where}: the message and three replies`);
    const heard = await page.evaluate(() => [...document.querySelectorAll('.messages-reply-pane .messages-reply-count')].filter((el) => !el.closest('[aria-hidden="true"]')).map((el) => el.textContent.trim()));
    assert.deepEqual(heard, [LOADING], `${where}: a screen reader hears that it is loading`);
    assert.ok(before.box, `${where}: and the box's room`);
    gate.holds = null;
    await page.waitForFunction((n) => [...document.querySelectorAll('.messages-reply-pane [id^="messages-message-"]')].length === n, 4, { timeout: 30_000 });
    await settled(page);
    const after = await parts(page, true);
    near(before.head, after.head, 1, `${where}: the head's end`);
    near(before.box.top, after.box.top, 1, `${where}: the box's top`);
    assert.deepEqual(await words(page, '__counts'), [LOADING, THREE], `${where}: what the line said`);

    // None: said once the thread itself has been read, not when the message has.
    gate.holds = /\/threads\//;
    await page.evaluate((hash) => { window.__counts.length = 0; location.hash = hash; }, `#messages/${CHAT}/thread/${BARE}`);
    await page.waitForFunction((id) => !!document.querySelector(`.messages-reply-pane #messages-message-${id}, .messages-reply-pane [id="messages-message-${id}"]`), BARE, { timeout: 30_000 });
    await settled(page);
    assert.equal((await words(page, '__counts')).includes(NONE), false, `${where}: not said before the read`);
    gate.holds = null;
    await page.waitForFunction((none) => window.__counts.at(-1) === none, NONE, { timeout: 30_000 });
  });
});

test('a reply thread whose conversation could not be read says so, not "No replies yet", and Try again opens it', { timeout: 120_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, phone, where }) => {
    gate.fails = /\/4242/;
    await page.goto(`${base}#messages/${CHAT}/thread/${ANSWERED}`);
    await page.waitForFunction(() => [...document.querySelectorAll('.messages-state button')].some((el) => el.getClientRects().length), null, { timeout: 30_000 });
    await settled(page);
    const pane = await parts(page, true);
    assert.equal(pane.shapes, 0, `${where}: nothing is on its way`);
    assert.equal((await words(page, '__counts')).includes(NONE), false, `${where}: nothing was found`);
    // On a phone the thread covers the conversation, so it says it itself.
    if (phone) assert.equal(pane.text, `Not now ${message('core:common.tryAgain')}`, where);
    gate.fails = null;
    await page.locator('.messages-state button:visible').first().click();
    await rowsIn(page, phone ? '.messages-reply-pane' : '.messages-thread-pane');
  });
});

test('a private thread is called what its row is called from the start, and never by another row\'s name', { timeout: 120_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, phone, where }) => {
    await page.goto(`${base}#workshop`);
    const row = (id) => page.locator('[data-ai-line]', { hasText: NAMES[id] }).first();
    await row(VOTES).waitFor({ timeout: 30_000 });
    // These answers come at once, so the rows can be drawn before the page
    // has finished starting: a person's tap comes after it.
    await page.waitForLoadState('networkidle');
    const open = async (id, how) => {
      gate.holds = new RegExp(`/threads/${id}$`);
      await page.evaluate(() => { window.__loadingNames.length = 0; });
      await how();
      await page.waitForSelector('[data-messages-loading="private"]', { timeout: 30_000 });
      await settled(page);
      const before = await parts(page, true);
      gate.holds = null;
      await page.waitForFunction((n) => !!document.getElementById(`messages-message-${n}`), id + 1, { timeout: 30_000 });
      await settled(page);
      return { before, after: await parts(page, true), names: await words(page, '__loadingNames') };
    };
    for (const id of [VOTES, STYLES]) {
      const { before, after, names } = await open(id, () => row(id).click());
      assert.deepEqual(names, [NAMES[id]], `${where}: its row's name, while it was read`);
      assert.equal(after.name, NAMES[id], `${where}: and after`);
      assert.equal(before.shapes, 4, `${where}: shaped as messages`);
      near(before.head, after.head, 1, `${where}: the head's end`);
      near(before.box.top, after.box.top, 1, `${where}: the box's top`);
      if (phone) { await page.goBack(); await row(STYLES).waitFor({ timeout: 30_000 }); }
    }
    // A thread no row opened has no name to use, and takes nobody else's.
    const { after, names } = await open(LINKED, () => page.evaluate((hash) => { location.hash = hash; }, `#workshop/thread/${LINKED}`));
    assert.deepEqual(names, ['(a bar)'], `${where}: a bar while it is read`);
    assert.equal(after.name, NAMES[LINKED], `${where}: then its own name`);
  });
});

// ── Messages read before: this device's copy first ──────────────────────

const CARD = { type: 'proposal', id: 900, available: true, title: 'Topic cards overflow', subtitle: 'Alpha', state: 'In voting', author: 'ada', href: '#app/alpha/dev/changes/900' };
const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
/** The conversation's reads, answered from `room`: { list, messages, status }. */
const saysRoom = (room) => (request) => {
  const { pathname } = new URL(request.url());
  if (request.method() !== 'GET') return null;
  if (pathname === '/api/conversations') return json({ conversations: room.list });
  if (room.status && pathname.startsWith(`/api/conversations/${CHAT}`)) return json({ error: 'Not found' }, room.status);
  if (pathname === `/api/conversations/${CHAT}`) return json({ conversation: room.list[0] || GROUP });
  if (pathname === `/api/conversations/${CHAT}/messages`) return json({ messages: room.messages, nextBefore: null });
  return null;
};
const said = () => Array.from({ length: 40 }, (_, i) => ({ ...line(50001 + i), ...(i === 36 ? { objects: [CARD] } : {}) }));
const room = () => ({ list: [GROUP], messages: said() });
const row = (id) => `.messages-thread-pane [id="messages-message-${id}"]`;
const onScreen = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].some((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.bottom > 0 && r.top < innerHeight; }), sel);
/** Where the rows on screen stand, by id; marks each node, so that a row drawn anew is told apart. */
const place = (page, sel) => page.evaluate((s) => Object.fromEntries([...document.querySelectorAll(s)].filter((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.bottom > 0 && r.top < innerHeight; })
  .map((el) => { el.__kept = el.__kept || true; const r = el.getBoundingClientRect(); return [el.dataset.msgId || el.id, Math.round(r.bottom)]; })), sel);
const sameNodes = (page, sel, ids) => page.evaluate(([s, want]) => want.every((id) => [...document.querySelectorAll(s)].some((el) => (el.dataset.msgId || el.id) === id && el.__kept)), [sel, ids]);
/** Every address an answer is still owed on the copy: how the page says it is one. */
const COPY = '.messages-thread-pane[data-from-copy]';
/** Open the conversation, wait for its answer and for the copy to be on the device. */
async function readOnce(page, base) {
  await page.goto(`${base}#messages/${CHAT}`);
  await page.waitForSelector(row(ANSWERED), { timeout: 30_000 });
  await page.waitForFunction((s) => !document.querySelector(s), COPY);
  await settled(page);
}
const allRows = '.messages-thread-pane [id^="messages-message-"]';

test('a conversation read before is drawn from this device\'s copy while the server is asked, and an answer that says the same draws and moves nothing', { timeout: 120_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, where }) => {
    gate.says = saysRoom(room());
    await readOnce(page, base);
    gate.holds = /^\/api\/conversations/;
    gate.asked.length = 0;
    await page.reload();
    await page.waitForSelector(row(ANSWERED), { timeout: 30_000 });
    assert.ok(gate.asked.includes(`/api/conversations/${CHAT}`), `${where}: the server is asked meanwhile`);
    assert.equal(await onScreen(page, row(ANSWERED)), true, `${where}: at its newest message`);
    assert.equal(await page.locator('[data-messages-loading]:visible').count(), 0, `${where}: with nothing standing for messages`);
    // The card's place is there, and what it says is not: it must be current.
    const card = `${row(50037)} .messages-object-card`;
    const box = await page.locator(card).boundingBox();
    assert.ok(box && box.height > 30, `${where}: the card has its room`);
    assert.equal(await page.locator(`${card} >> text=${CARD.title}`).isVisible(), false, `${where}: and says nothing yet`);
    // Half a message, and a reader at the end.
    const input = page.locator('.messages-thread-pane textarea').first();
    await input.click();
    await input.pressSequentially('half a thou');
    await settled(page);
    const before = await place(page, allRows);

    gate.holds = null;
    await page.waitForFunction((s) => !document.querySelector(s), COPY, { timeout: 30_000 });
    await settled(page);
    assert.deepEqual(await place(page, allRows), before, `${where}: nothing moves`);
    assert.equal(await sameNodes(page, allRows, Object.keys(before)), true, `${where}: and no row is drawn anew`);
    assert.equal(await page.locator(`${card} >> text=${CARD.title}`).isVisible(), true, `${where}: the card says what the server says`);
    assert.equal(await input.inputValue(), 'half a thou', `${where}: the half-typed message stays`);
    assert.equal(await input.evaluate((el) => document.activeElement === el), true, `${where}: with the caret in it`);
    assert.equal(await page.locator(allRows).count(), 40, `${where}: with the older messages above`);
  }, { session: 'a' });
});

test('an answer that differs corrects a conversation in place: new messages go below what is being read, a deleted one goes', { timeout: 120_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, where }) => {
    const now = room();
    gate.says = saysRoom(now);
    await readOnce(page, base);
    gate.holds = /^\/api\/conversations/;
    await page.reload();
    await page.waitForSelector(row(ANSWERED), { timeout: 30_000 });
    await settled(page);
    const before = await place(page, allRows);
    now.messages = said().map((m) => (m.id === 50039 ? { ...m, content: 'Line 39, put right.', editedAt: at(55) }
      : m.id === 50012 ? { ...m, deleted: true, content: '' } : m));
    now.messages.push({ ...line(50041), sender: ada }, { ...line(50042), sender: ada });
    now.list = [{ ...GROUP, unreadCount: 2, latestMessage: now.messages.at(-1) }];
    gate.holds = null;
    await page.waitForFunction((s) => !document.querySelector(s), COPY, { timeout: 30_000 });
    await settled(page);
    const after = await place(page, allRows);
    // The edited message is a line taller; the one under it, at the end, is where it was.
    for (const id of [50039, 50040].map((n) => `messages-message-${n}`)) near(before[id], after[id], 1, `${where}: ${id} stays where it was`);
    assert.match(await page.locator(row(50039)).innerText(), /put right/, `${where}: the edit is in`);
    assert.doesNotMatch(await page.locator(row(50012)).innerText(), /Line 12/, `${where}: the deleted words are gone`);
    assert.equal(await page.locator(`.messages-thread-pane [data-unread-line]`).count(), 1, `${where}: what is new has its line`);
    // Below the fold, and said to be there.
    const jump = page.locator('.messages-thread-pane [data-jump-latest]').first();
    if (!(await onScreen(page, row(50042)))) {
      await jump.click();
      await page.waitForTimeout(700);
    }
    assert.equal(await onScreen(page, row(50042)), true, `${where}: and is a tap away`);
  }, { session: 'a' });
});

test('no copy is drawn of a conversation known to be behind, nor one older than a day, nor somebody else\'s, and a refusal takes it away', { timeout: 180_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, signIn, where }) => {
    const now = room();
    gate.says = saysRoom(now);
    await readOnce(page, base);
    const waits = async (why) => {
      await page.waitForSelector('[data-messages-loading="conversation"]', { timeout: 30_000 });
      await settled(page);
      assert.equal(await page.locator(allRows).count(), 0, `${where}: ${why}: the shapes, as before`);
    };
    // The list names a newer message than the copy holds.
    now.list = [{ ...GROUP, unreadCount: 1, latestMessage: { ...line(50041), sender: ada } }];
    await page.goto(`${base}#messages`);
    await page.reload();
    const inbox = page.locator(`a[href="#messages/${CHAT}"]`).first();
    await inbox.waitFor({ timeout: 30_000 });
    await settled(page);
    gate.holds = /\/4242/;
    await inbox.click();
    await waits('something new');
    gate.holds = null;
    await page.waitForSelector(row(ANSWERED), { timeout: 30_000 });
    now.list = [GROUP];
    await readOnce(page, base);

    // More than a day old.
    await page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('usernode-kept');
      open.onerror = reject;
      open.onsuccess = () => {
        const store = open.result.transaction('copies', 'readwrite').objectStore('copies');
        const all = store.getAllKeys();
        all.onsuccess = () => {
          for (const key of all.result.filter((k) => /conversation:\d+:/.test(k))) {
            const got = store.get(key);
            got.onsuccess = () => { const entry = JSON.parse(got.result); entry.at -= 25 * 60 * 60 * 1000; store.put(JSON.stringify(entry), key); };
          }
          store.transaction.oncomplete = resolve;
        };
      };
    }));
    gate.holds = /\/4242/;
    await page.reload();
    await waits('a day old');
    gate.holds = null;
    await page.waitForSelector(row(ANSWERED), { timeout: 30_000 });
    await settled(page);

    // Left or removed on another device: the server's word takes it off the screen, and the copy with it.
    gate.holds = /\/4242/;
    await page.reload();
    await page.waitForSelector(row(ANSWERED), { timeout: 30_000 });
    now.status = 404;
    gate.holds = null;
    await page.waitForFunction((s) => !document.querySelector(s), allRows, { timeout: 30_000 });
    gate.holds = /\/4242/;
    await page.reload();
    await waits('no longer theirs');
    now.status = null;
    gate.holds = null;
    await page.waitForSelector(row(ANSWERED), { timeout: 30_000 });
    await settled(page);

    // Another account signs in on this device.
    await signIn('b');
    gate.holds = /\/4242/;
    await page.reload();
    await waits('another account');
    const left = await page.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('usernode-kept');
      open.onsuccess = () => { const all = open.result.transaction('copies').objectStore('copies').getAll(); all.onsuccess = () => resolve(all.result.filter((entry) => entry.includes('a'.repeat(64)))); };
    }));
    assert.deepEqual(left, [], `${where}: and nothing kept for the first one is left on it`);
    gate.holds = null;
  }, { session: 'a' });
});

test('a session that ended elsewhere, or an account that is gone, draws nothing from its copy, not even until the server says so', { timeout: 120_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, where }) => {
    const now = room();
    let ended = false;
    gate.says = (request) => (ended && new URL(request.url()).pathname === '/api/auth/me' ? json({ error: 'Not signed in' }, 401) : saysRoom(now)(request));
    await page.addInitScript(() => {
      new MutationObserver(() => { if (document.querySelector('[id^="messages-message-"]')) sessionStorage.setItem('drew', '1'); })
        .observe(document, { childList: true, subtree: true });
    });
    await readOnce(page, base);
    // The next load starts from what the device remembers of the session, before the server has answered.
    await page.evaluate(() => sessionStorage.removeItem('drew'));
    ended = true;
    gate.holds = /\/(4242|auth\/me)/;
    await page.reload();
    await page.waitForSelector('[data-messages-loading="conversation"]', { timeout: 30_000 });
    await settled(page);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('drew')), null, `${where}: nothing before the server has said whose session it is`);
    gate.holds = /\/4242/;
    await page.waitForFunction(() => !!document.querySelector('#auth-screen:not(.hidden), #landing-screen:not(.hidden), [data-landing]') || !window.App?.user, null, { timeout: 30_000 });
    await settled(page);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('drew')), null, `${where}: nor after`);
    const left = await page.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('usernode-kept');
      open.onsuccess = () => { const all = open.result.transaction('copies').objectStore('copies').getAllKeys(); all.onsuccess = () => resolve(all.result.filter((key) => /conversation/.test(key))); };
    }));
    assert.deepEqual(left, [], `${where}: and the copies are gone from the device`);
  }, { session: 'a' });
});

// A topic's channel of the recorded project, with the project's record and its messages answered here.
const TOPIC = { id: 7, kind: 'topic', key: 'infra', handle: 'infra', aliases: [], name: 'Infra', about: 'Servers and builds', icon: '', state: 'live', merged_into: null, merged_at: null, requests: 0, unread: 0 };
const post = (id) => ({ id, user_id: id % 3 ? 2 : 7, username: id % 3 ? 'ada' : 'tester', content: `Post ${id}.`, msg_type: 'message', thread_type: 'category', thread_ref: 7, created_at: at(id) });
const saysChannel = (chan) => (request) => {
  const url = new URL(request.url());
  if (request.method() !== 'GET') return null;
  if (url.pathname === '/api/apps/alpha/community') {
    return json({ slug: 'alpha', name: 'Alpha', member_count: 2, is_member: true, channel: { unread: 0 },
      places: { owed: 0, channels: [{ id: null, kind: 'general', key: null, handle: 'general', aliases: [], name: 'general', about: '', icon: '', state: 'live', merged_into: null, merged_at: null, requests: null, unread: 0 }, { ...TOPIC, unread: chan.unread || 0 }] } });
  }
  if (url.pathname === '/api/apps/alpha/messages' && url.searchParams.get('thread_type') === 'category') {
    return chan.status ? json({ error: 'Not found' }, chan.status) : json({ messages: chan.messages, has_more_before: false });
  }
  return null;
};
const OFFER = 38;
const posts = () => Array.from({ length: 40 }, (_, i) => post(i + 1)).map((m) => (m.id === OFFER
  ? { ...m, user_id: 99, username: 'homeroom_bot', metadata: { homeroomBotSuggest: { status: 'open', audience: 'all', actions: [{ id: 'a', label: 'Yes please' }] } } } : m));
const chat = (id) => `#gc-messages [data-msg-id="${id}"]`;
const chatRows = '#gc-messages [data-msg-id]';

test('a topic\'s channel read before is drawn from this device\'s copy, corrected in place, and holds what the socket said last', { timeout: 180_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, signIn, where }) => {
    const chan = { messages: posts() };
    gate.says = saysChannel(chan);
    const open = async () => {
      await page.waitForSelector(chat(40), { timeout: 30_000 });
      assert.equal(await onScreen(page, chat(40)), true, `${where}: at its newest message`);
    };
    const link = `${base}#app/alpha/dev/c/infra`;
    await page.goto(link);
    await open();
    await page.waitForTimeout(1200);

    // Asked at once, before a socket is up, and drawn before the answer.
    gate.holds = /\/alpha\/messages$/;
    gate.asked.length = 0;
    await page.goto('about:blank');
    await page.goto(link);
    await open();
    assert.ok(gate.asked.includes('/api/apps/alpha/messages'), `${where}: the server is asked meanwhile`);
    assert.equal(await page.locator('.gc-channel-from-copy').count(), 1, `${where}: it is the copy`);
    await settled(page);
    const before = await place(page, chatRows);
    chan.messages = [...posts().filter((m) => m.id !== 11).map((m) => (m.id === 39 ? { ...m, content: 'Post 39, put right.', edited_at: at(55) } : m)), { ...post(41), user_id: 2, username: 'ada' }];
    gate.holds = null;
    await page.waitForFunction(() => !document.querySelector('.gc-channel-from-copy'), null, { timeout: 30_000 });
    await settled(page);
    const after = await place(page, chatRows);
    for (const id of [39, 40]) near(before[id], after[id], 1, `${where}: post ${id} stays where it was`);
    assert.match(await page.locator(chat(39)).innerText(), /put right/, `${where}: the edit is in`);
    assert.equal(await page.locator(chat(11)).count(), 0, `${where}: a post the server no longer gives is gone`);
    assert.equal(await page.locator(chat(41)).count(), 1, `${where}: and the new one is there`);

    // What the socket says while it is open is in the copy: a deleted post does not come back from it.
    // Handed to this page as its socket hands it on: the socket's own server is shared with the other size.
    await page.evaluate(() => { GroupChat.handleIncoming({ type: 'chat_delete', id: 40 }); }); // eslint-disable-line no-undef
    await page.waitForFunction((s) => !document.querySelector(s)?.innerText.includes('Post 40.'), chat(40), { timeout: 10_000 });
    await page.waitForTimeout(1200);
    gate.holds = /\/alpha\/messages$/;
    await page.goto('about:blank');
    await page.goto(link);
    await open();
    assert.doesNotMatch(await page.locator(chat(40)).innerText(), /Post 40\./, `${where}: deleted while it was open, deleted in the copy`);
    gate.holds = null;
    await page.waitForFunction(() => !document.querySelector('.gc-channel-from-copy'), null, { timeout: 30_000 });
    await page.waitForTimeout(1200);

    // Something unread, by the project's own record: as before.
    chan.unread = 2;
    gate.holds = /\/alpha\/messages$/;
    await page.goto('about:blank');
    await page.goto(link);
    await page.waitForSelector('.gc-channel-waiting', { timeout: 30_000 });
    await settled(page);
    assert.equal(await page.locator(chatRows).count(), 0, `${where}: something unread waits for the server`);
    gate.holds = null;
    await page.waitForSelector(chat(41), { timeout: 30_000 });
    await page.waitForTimeout(1200);

    // Another account signs in from another tab while a write of this one's messages waits: they are not kept as the other's.
    await page.evaluate(() => { GroupChat.handleIncoming({ type: 'chat_edit', id: 39, content: 'Only for the first', editedAt: null }); }); // eslint-disable-line no-undef
    await signIn('b');
    await page.waitForTimeout(1200);
    const names = await page.evaluate(() => { const kept = window.UsernodeReact.keptCopies; kept.keep('probe', 1); return [kept.read('probe'), kept.read('channel:alpha~7:page')]; });
    assert.deepEqual(names, [1, null], `${where}: nothing of the first account's is kept for the second`);
    await signIn('a');
    await page.goto('about:blank');
    await page.goto(link);
    await page.waitForSelector(chat(41), { timeout: 30_000 });
    await page.waitForTimeout(1200);

    // Refused: gone from the screen, and from the device.
    chan.unread = 0;
    gate.holds = /\/alpha\/messages$/;
    await page.goto('about:blank');
    await page.goto(link);
    await open();
    chan.status = 403;
    gate.holds = null;
    await page.waitForFunction((s) => !document.querySelector(s), chatRows, { timeout: 30_000 });
  }, { session: 'a' });
});

// ── The top of a Hub opened before ──────────────────────────────────────

const HUB = '#app/alpha/dev/hub';
const HUB_READS = /^\/api\/(apps\/alpha(\/.*)?|me\/(active-sessions|notification-asks)|workshop\/counts|auth\/me)$/;
const alpha = { ...FIXTURE['/api/apps/SLUG?manifest=summary'].app, slug: 'alpha', name: 'Alpha', community_name: null, self_hosted: false, icon_url: null, icon_emoji: '🧪', codeChangesPaused: false };
/** What the community's record says; `is` changes it. */
const community = (is = {}) => ({
  ...FIXTURE['/api/apps/SLUG/community'], slug: 'alpha', name: 'Alpha', description: 'Cards for a table of four.',
  is_member: true, is_creator: true, audience: 'open', audience_label: 'Public community', member_count: 12,
  popularity: { plays: 41, hearts: 9, hearted: false, played: false }, first_version: null, shelf: null, cover: null,
  places: { owed: 3, channels: [{ ...TOPIC, unread: 6 }] }, ...is,
});
/** A project's own reads, answered from `it`: { app, community, status, empty }. */
const saysHub = (it) => (request) => {
  const { pathname } = new URL(request.url());
  if (request.method() !== 'GET') return null;
  if (it.status && /^\/api\/apps\/alpha(\/community)?$/.test(pathname)) return json({ error: 'App not found' }, it.status);
  if (pathname === '/api/apps/alpha') return json({ app: it.app || alpha });
  if (pathname === '/api/apps/alpha/community') return json(it.community);
  // Something on its board: an empty one says so between the banner and the doors (`empty`).
  if (!it.empty && pathname === '/api/apps/alpha/github-issues') return json({ ...FIXTURE['/api/apps/SLUG/github-issues'], issues: [FIXTURE['/api/apps/SLUG/github-issues/900003'].issue] });
  return null;
};
const HERO = '#dev-workshop .dev-ws-hero-summary';
const HELD = '#dev-workshop [data-ws-hub-held]:visible';
const DOORS = ['.dev-ws-hero-name', '[data-ws-members-cell="active"]', '[data-ws-workshop-row]', '[data-ws-hub-charter-open]'];
/** Where the banner's words and the doors stand; marks each node, so that one drawn anew is told apart. */
const stands = (page) => page.evaluate((sels) => sels.map((sel) => {
  const el = [...document.querySelectorAll(`#dev-workshop ${sel}`)].find((e) => e.getClientRects().length);
  if (!el) return null;
  const drawn = el.__kept ? 'the same' : 'new';
  el.__kept = true;
  return [sel, Math.round(el.getBoundingClientRect().top), drawn];
}), DOORS);
/** Open the Hub, wait until all of it is in and its copy is on the device. */
async function hubOnce(page, base) {
  await page.goto(`${base}${HUB}`);
  await page.waitForSelector(`${HERO} [data-ws-community-open-app]`, { timeout: 30_000 });
  await page.waitForFunction(() => window.UsernodeReact.keptCopies.read('hub:alpha:page'), null, { timeout: 30_000 });
  await settled(page);
}

test('a Hub opened before is drawn from this device\'s copy while the server is asked, and an answer that says the same moves nothing', { timeout: 180_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, where }) => {
    gate.says = saysHub({ community: community() });
    await hubOnce(page, base);
    // Nothing of what has to be current is in the copy at all.
    const kept = await page.evaluate(() => JSON.stringify(window.UsernodeReact.keptCopies.read('hub:alpha:page').community));
    assert.doesNotMatch(kept, /popularity|contributors|"unread":[1-9]|"owed":[0-9]|can_manage|audience_change/, `${where}: no count, no vote, no permission`);

    gate.holds = /^\/api\/(apps\/alpha|me\/active-sessions|workshop\/counts)/;
    gate.asked.length = 0;
    await page.reload();
    await page.waitForSelector(`${HERO} .dev-ws-hero-name`, { timeout: 30_000 });
    await settled(page);
    for (const path of ['/api/apps/alpha', '/api/apps/alpha/community', '/api/apps/alpha/promoted']) assert.ok(gate.asked.includes(path), `${where}: ${path} is asked meanwhile`);
    const hero = await page.locator(HERO).innerText();
    for (const words of [/Alpha/, /12/, /Cards for a table of four\./, /16 active/]) assert.match(hero, words, `${where}: the banner says ${words}`);
    assert.equal(await page.locator(`${HERO} button:visible, ${HERO} a:visible`).evaluateAll((els) => els.filter((el) => !el.disabled && !el.closest('[data-app-banner-pic]')).length), 0, `${where}: and offers nothing yet`);
    assert.deepEqual((await page.locator(HELD).evaluateAll((els) => els.map((el) => el.dataset.wsHubHeld))).sort(), ['actions', 'discussion', 'hearts', 'needs'], `${where}: whose places are held`);
    assert.equal(await page.locator('#page-placeholder').isVisible(), false, `${where}: with no outline over it`);
    assert.equal(await page.locator('#platform-header').innerText().then((s) => /Alpha/.test(s)), true, `${where}: under its own name`);
    const before = await stands(page);
    assert.ok(before.every(Boolean), `${where}: the banner and the doors are there`);

    gate.holds = null;
    await page.waitForFunction((s) => ![...document.querySelectorAll(s)].some((el) => el.getClientRects().length), '#dev-workshop [data-ws-hub-held]', { timeout: 30_000 });
    await page.waitForSelector(`${HERO} [data-ws-community-open-app]`, { timeout: 30_000 });
    await settled(page);
    assert.deepEqual(await stands(page), before.map(([sel, top]) => [sel, top, 'the same']), `${where}: nothing moves, and none of it is drawn anew`);
    assert.equal(await page.locator('#dev-workshop [data-hearts-plays-hearts]').getAttribute('data-hearts-plays-hearts'), '9', `${where}: the hearts are the server's`);
  }, { session: 'a', reads: HUB_READS });
});

test('a Hub drawn from its copy goes by the answer: what changed is put right, a door works before it, and a refusal takes the copy away', { timeout: 240_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, where }) => {
    const now = { community: community() };
    gate.says = saysHub(now);
    await hubOnce(page, base);
    // Renamed since, and the viewer is not in it any more: Join, never Open.
    now.app = { ...alpha, name: 'Alpha Two' };
    now.community = community({ name: 'Alpha Two', member_count: 11, is_member: false, is_creator: false });
    gate.holds = /^\/api\/apps\/alpha/;
    await page.reload();
    await page.waitForSelector(`${HERO} .dev-ws-hero-name`, { timeout: 30_000 });
    assert.equal(await page.locator(`${HERO} [data-ws-community-open-app]`).count(), 0, `${where}: no button of the copy's`);
    gate.holds = null;
    await page.waitForSelector(`${HERO} [data-ws-community-join]`, { timeout: 30_000 });
    await page.waitForFunction((s) => /Alpha Two/.test(document.querySelector(s).innerText), HERO, { timeout: 30_000 });
    assert.match(await page.locator(HERO).innerText(), /11/, `${where}: in the same banner`);
    assert.equal(await page.locator(`${HERO} [data-ws-member-chip]`).count(), 0, `${where}: which says no more that they are in it`);

    // A door pressed while the server is asked opens its place.
    now.app = null; now.community = community();
    await hubOnce(page, base);
    gate.holds = /^\/api\/apps\/alpha/;
    await page.reload();
    await page.locator('#dev-workshop [data-ws-hub-charter-open]').click({ timeout: 30_000 });
    await page.waitForFunction(() => document.querySelector('#dev-workshop .dev-ws')?.dataset.wsPlace === 'charter' || /ws=charter/.test(location.href), null, { timeout: 30_000 });
    gate.holds = null;
    await page.waitForSelector('#dev-workshop .dev-ws[data-ws-place="charter"]', { timeout: 30_000 });

    // Taken down, or made private: not a word of it once the server has said so, and none kept.
    await hubOnce(page, base);
    now.status = 404;
    await page.reload();
    await page.waitForFunction(() => window.UsernodeReact?.keptCopies && !window.UsernodeReact.keptCopies.read('hub:alpha:page') && !document.querySelector('#dev-workshop .dev-ws-hero-name:not(:empty)')?.textContent.trim(), null, { timeout: 30_000 });
    await page.reload();
    await page.waitForTimeout(1500);
    assert.doesNotMatch(await page.locator('#app-view').innerText(), /Cards for a table/, `${where}: nor the next time`);
  }, { session: 'a', reads: HUB_READS });
});

test('what comes and goes under a Hub\'s banner has its room in the copy, and a record that does not come leaves the copy\'s words', { timeout: 240_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, where }) => {
    const now = {};
    gate.says = saysHub(now);
    const between = () => page.evaluate((hero) => {
      let cards = 0;
      for (let el = document.querySelector(hero)?.nextElementSibling; el && !el.matches('.dev-ws-hub-cols'); el = el.nextElementSibling) cards += el.getClientRects().length ? 1 : 0;
      return cards;
    }, HERO);
    const line = (at) => ({ step: 5, of: 7, line: at, ready: false, mine: false, creator: 'ada', waits_on: null, conversation_id: null, session_id: null, plan: null });
    const states = {
      'a first version being built, and a vote on who it is for': { community: community({ first_version: line('building'), audience_change: { session_id: 7, pr_number: 9, title: 'Make it private' } }), cards: true, held: ['audience'] },
      'a first version that went live': { community: community({ first_version: line('live') }), held: [] },
      'an empty board': { community: community(), empty: true, cards: true, held: [] },
    };
    for (const [state, { cards = false, held, ...is }] of Object.entries(states)) {
      Object.assign(now, { empty: false }, is);
      await page.goto(`${base}${HUB}`);
      await page.waitForSelector('#dev-workshop [data-ws-hub-kept="alpha"]', { timeout: 30_000 });
      assert.equal(await between() > 0, cards, `${where}: ${state}: a card stands there`);
      gate.holds = /^\/api\/(apps\/alpha|me\/active-sessions|workshop\/counts)/;
      await page.reload();
      await page.waitForSelector(`${HERO} .dev-ws-hero-name`, { timeout: 30_000 });
      await settled(page);
      assert.equal(await between(), 0, `${where}: ${state}: nothing of it is drawn from the copy`);
      assert.deepEqual(await page.locator(HELD).evaluateAll((els) => els.map((el) => el.dataset.wsHubHeld).filter((part) => part === 'audience')), held, `${where}: ${state}: but its place is held`);
      const before = await stands(page);
      assert.ok(before.every(Boolean), `${where}: ${state}: under the banner and over the doors`);
      gate.holds = null;
      await page.waitForFunction((s) => ![...document.querySelectorAll(s)].some((el) => el.getClientRects().length), '#dev-workshop [data-ws-hub-held]', { timeout: 30_000 });
      await settled(page);
      assert.equal(await between() > 0, cards, `${where}: ${state}: it comes with the answers`);
      assert.deepEqual(await stands(page), before.map(([sel, top]) => [sel, top, 'the same']), `${where}: ${state}: and moves nothing`);
    }

    // No answer about the community, and none that refuses it: the copy's words stay, with nothing held that is not on its way.
    now.community = community();
    now.empty = false;
    await hubOnce(page, base);
    gate.fails = /^\/api\/apps\/alpha\/community$/;
    await page.reload();
    await page.waitForFunction((s) => document.querySelector(s) && !document.querySelector('#dev-workshop [data-ws-hub-held]'), HERO, { timeout: 30_000 });
    await settled(page);
    assert.match(await page.locator(HERO).innerText(), /Cards for a table of four\./, `${where}: the banner stays`);
    assert.equal(await page.locator(`${HERO} [data-ws-community-open-app], ${HERO} [data-ws-community-join]`).count(), 0, `${where}: with no button that goes by an answer`);
    gate.fails = null;
  }, { session: 'a', reads: HUB_READS });
});

test('no copy is drawn of a Hub for another session, one older than a day, or a session the server has not confirmed', { timeout: 240_000 }, async (t) => {
  await atBothSizes(t, async ({ page, base, gate, signIn, where }) => {
    const now = { community: community() };
    gate.says = saysHub(now);
    await hubOnce(page, base);
    const waits = async (why) => {
      await page.waitForFunction(() => window.App?.currentApp === 'alpha', null, { timeout: 30_000 });
      await page.waitForTimeout(1200);
      assert.doesNotMatch(await page.evaluate(() => document.querySelector('#dev-workshop')?.innerText || ''), /Cards for a table|12 members/, `${where}: ${why}: the outline, as before`);
    };
    gate.holds = /^\/api\//;
    await page.reload();
    await waits('not confirmed');
    gate.holds = /^\/api\/apps\/alpha/;
    await page.clock.install({ time: Date.now() + 25 * 60 * 60 * 1000 });
    await page.reload();
    await waits('a day old');
    await signIn('b');
    await page.reload();
    await waits('another session');
  }, { session: 'a', reads: HUB_READS });
});
