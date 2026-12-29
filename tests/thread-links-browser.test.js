'use strict';

// test:changed: when frontend/src/features/side-panel/controller.ts (which links the column catches)
// test:changed: when frontend/src/features/ai/index.tsx (All workshop threads' address on the way back)
// test:changed: when frontend/src/features/dev-board/workshop/workshop.tsx (an item its address opened claims no Back)
// test:changed: when public/js/app-view.js (the item's entry, Back and Forward onto it)

// A LINK TO A THREAD LANDS ON THE THREAD'S OWN ADDRESS (12 Dec 2026). A link
// to a request, a change or a decision, wherever it is followed (a
// conversation beside All workshop threads, the replies of a thread open in
// its column or in a project's Workshop), opens the thread's project's
// Workshop with the thread open and that project's list beside it where
// the window has room (over it on a phone): the default way to view a
// thread. Before, a link followed on All workshop threads opened in that
// page's column instead, and a link that did reach a Workshop left two
// history entries (the list, then the panel's own Back claim), so Back only
// closed the panel and Forward never came back to the thread.
//
// Each case follows a real link with a plain click, then Back and Forward,
// in the whole shell as built, on the recorded answers of
// tests/fixtures/thread-project-browser.json (tests/lib/fixture-shell.js,
// which serves project `beta` as a second project). Back is exactly where
// the person was, on top; Forward is the thread again; each link is one
// history entry.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has
// not been built (npm run ensure:shell; npm test builds it).
//
// Run with: node --test tests/thread-links-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { launch, server, shellBuilt } = require('./lib/fixture-shell');

const REQUEST = { route: 'app/alpha/dev/issues/900003', shows: 'Topic cards overflow' };
const OTHER = { slug: 'beta', href: '#app/beta/dev/proposals/9000043', shows: 'Imported-preview test' };
const SAME = { slug: 'alpha', href: '#app/alpha/dev/proposals/9000043', shows: 'Imported-preview test' };
const COLUMN_PAGE = '#platform-side-panel #dev-topic-thread';

// A conversation for the column to frame. The recorded answers hold none,
// and a conversation the server does not know is put back to the Messages
// list (`messages/0`), which is not one; these answers make 4242 a group the
// viewer is in, with nothing said in it yet.
const CONVERSATION = { id: 4242, kind: 'group', title: 'Launch crew', membershipStatus: 'member', memberCount: 3 };
const CONVERSATION_ANSWERS = {
  has: (asked) => asked === '/api/conversations' || asked.startsWith('/api/conversations/4242'),
  get: (asked) => {
    if (asked === '/api/conversations') return { conversations: [CONVERSATION] };
    if (asked === '/api/conversations/4242') return { conversation: CONVERSATION };
    if (asked.startsWith('/api/conversations/4242/messages')) return { messages: [] };
    return {};
  },
};

async function withShell(t, fn) {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const sockets = [];
  const { srv, wss } = server(CONVERSATION_ANSWERS, sockets, []);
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

async function open(browser, viewport) {
  const phone = viewport.width < 768;
  const ctx = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    serviceWorkers: 'block',
    ...(phone ? { isMobile: true, hasTouch: true } : {}),
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors };
}

/** Follow a plain link to `href` from inside `sel` (in `frame`, or the page). */
function follow(where, sel, href) {
  return where.evaluate(([s, h]) => {
    const host = document.querySelector(s);
    if (!host) throw new Error(`no ${s} to follow a link from`);
    const a = document.createElement('a');
    a.href = h;
    a.textContent = 'a thread';
    host.appendChild(a);
    a.click();
  }, [sel, href]);
}

/** How many history entries the tab has, and which one it is on. */
const entries = (page) => page.evaluate(() => ({ count: navigation.entries().length, at: navigation.currentEntry.index }));

/** Whether `sel` is on screen and on top at its own centre, or what covers it. */
const onTop = (page, sel) => page.evaluate((q) => {
  const el = [...document.querySelectorAll(q)].find((e) => e.getBoundingClientRect().width > 0);
  if (!el) return 'missing';
  const r = el.getBoundingClientRect();
  if (r.height < 1 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) return 'off screen';
  const at = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 120));
  if (at && (el === at || el.contains(at))) return 'on top';
  return `covered by ${at ? `${at.tagName.toLowerCase()}.${[...at.classList].join('.')}` : 'nothing'}`;
}, sel);

/**
 * Past the move between two pages. While its animation runs, a hit test
 * answers the page's root whatever is drawn, and a page can show its content
 * well before the animation is over: a fixed 300 ms ended inside it.
 */
const settled = async (page) => {
  await page.waitForTimeout(300);
  await page.waitForFunction(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2) !== document.documentElement, null, { timeout: 5_000 });
};

/**
 * The project's Workshop with `shows` open: its page on screen, at the
 * thread's own address, the thread drawn in the Workshop's panel and, where
 * `beside`, its list beside it; All workshop threads' column shut.
 */
async function onWorkshop(page, slug, shows, beside, at) {
  await page.waitForFunction(([s, text]) => {
    const vis = (e) => !!e && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
    if (!vis(document.getElementById('app-view'))) return false;
    if (!location.pathname.startsWith(`/app/${s}/dev/`)) return false;
    const side = [...document.querySelectorAll('.dev-ws-side')].find(vis);
    return !!side && (side.innerText || '').includes(text);
  }, [slug, shows], { timeout: 30_000 });
  const s = await page.evaluate(() => {
    const vis = (e) => !!e && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
    const side = [...document.querySelectorAll('.dev-ws-side')].find(vis);
    const list = document.getElementById('dev-board-list');
    return {
      column: !!window.UsernodeReact?.sidePanel?.isOpen?.(),
      listBeside: vis(list) && list.getBoundingClientRect().right <= side.getBoundingClientRect().left + 1,
    };
  });
  assert.equal(s.column, false, `${at}: All workshop threads' column has gone with its page`);
  if (beside) assert.equal(s.listBeside, true, `${at}: the project's list is beside the thread`);
  await settled(page);
  assert.equal(await onTop(page, '.dev-ws-side .dev-thread-card'), 'on top', `${at}: the thread is on screen`);
}

// The owner's case: a conversation open beside All workshop threads, a link
// in it to a request, Back, Forward.
test('a link to a thread in a conversation beside All workshop threads opens its project\'s Workshop, Back returns to the conversation and Forward to the thread', { timeout: 300_000 }, async (t) => {
  await withShell(t, async (browser, base) => {
    for (const viewport of [{ width: 1600, height: 900, beside: true }, { width: 1000, height: 760, beside: false }]) {
      const at = `${viewport.width}px`;
      const { ctx, page, errors } = await open(browser, viewport);
      await page.goto(`${base}/?demo=1#workshop`);
      await page.waitForFunction(() => window.UsernodeReact?.sidePanel?.canTake?.('messages/4242'), null, { timeout: 30_000 });
      assert.equal(await page.evaluate(() => window.UsernodeReact.sidePanel.take('messages/4242')), true, `${at}: the column takes a conversation`);
      const conversation = async () => {
        await page.waitForFunction(() => {
          const f = document.querySelector('#side-panel-frame.side-panel-frame-ready');
          try { return !!f && /[?&]panel=1/.test(f.getAttribute('src') || '') && /^#messages\b/.test(f.contentWindow.location.hash) && window.UsernodeReact.sidePanel.isOpen(); } catch { return false; }
        }, null, { timeout: 30_000 });
        return page.frames().find((f) => /[?&]panel=1/.test(f.url()));
      };
      const frame = await conversation();
      const left = await page.evaluate(() => ({ hash: location.hash, side: new URLSearchParams(location.search).get('side') }));
      assert.equal(left.hash, '#workshop', `${at}: on All workshop threads`);
      assert.equal(left.side, 'messages/4242', `${at}: the address names the conversation`);
      const before = await entries(page);

      // The link, followed with a plain click inside the conversation.
      await follow(frame, 'body', `#${REQUEST.route}`);
      await onWorkshop(page, 'alpha', REQUEST.shows, viewport.beside, `${at}, followed`);
      assert.equal(await page.evaluate(() => location.pathname), `/${REQUEST.route}`, `${at}: at the thread's own address`);
      assert.doesNotMatch(await page.evaluate(() => location.search), /[?&]side=/, `${at}: the column's page is not carried along`);
      assert.deepEqual(await entries(page), { count: before.at + 2, at: before.at + 1 }, `${at}: one history entry, the thread's`);

      // Back: All workshop threads, the same conversation open beside the list, on top.
      await page.goBack();
      await conversation();
      const back = await page.evaluate(() => ({ hash: location.hash, side: new URLSearchParams(location.search).get('side') }));
      assert.deepEqual(back, left, `${at}: Back is where the link was followed`);
      await settled(page);
      assert.equal(await onTop(page, '#side-panel-frame'), 'on top', `${at}: the conversation is on screen after Back`);
      assert.equal((await entries(page)).at, before.at, `${at}: one press back`);

      // Forward: the thread again.
      await page.goForward();
      await onWorkshop(page, 'alpha', REQUEST.shows, viewport.beside, `${at}, Forward`);
      assert.deepEqual(errors, [], `${at}: nothing throws`);
      await ctx.close();
    }
  });
});

// A link in the replies of a thread open in All workshop threads' column, to
// a thread of another project.
test('a link in a thread\'s replies to another project\'s thread opens that project\'s Workshop, and Back returns to the thread in the column', { timeout: 300_000 }, async (t) => {
  await withShell(t, async (browser, base) => {
    for (const viewport of [{ width: 1600, height: 900, beside: true }, { width: 390, height: 844, beside: false }]) {
      const at = `${viewport.width}px`;
      const { ctx, page, errors } = await open(browser, viewport);
      await page.goto(`${base}/?demo=1#workshop`);
      await page.waitForFunction((r) => window.UsernodeReact?.sidePanel?.canTake?.(r), REQUEST.route, { timeout: 30_000 });
      assert.equal(await page.evaluate((r) => window.UsernodeReact.sidePanel.take(r), REQUEST.route), true, `${at}: the column takes the request`);
      const inColumn = () => page.waitForFunction(([sel, text]) => (document.querySelector(sel)?.innerText || '').includes(text) && window.UsernodeReact.sidePanel.isOpen(), [COLUMN_PAGE, REQUEST.shows], { timeout: 30_000 });
      await inColumn();
      const left = await page.evaluate(() => location.search + location.hash);
      const before = await entries(page);

      await follow(page, `${COLUMN_PAGE} .dev-thread-card`, OTHER.href);
      await onWorkshop(page, OTHER.slug, OTHER.shows, viewport.beside, `${at}, followed`);
      assert.deepEqual(await entries(page), { count: before.at + 2, at: before.at + 1 }, `${at}: one history entry, the thread's`);

      await page.goBack();
      await inColumn();
      assert.equal(await page.evaluate(() => location.search + location.hash), left, `${at}: Back is where the link was followed`);
      await settled(page);
      assert.equal(await onTop(page, `${COLUMN_PAGE} .dev-thread-card`), 'on top', `${at}: the request is on screen after Back`);
      assert.equal(await page.evaluate(() => document.getElementById('app-view').getBoundingClientRect().width > 0 && !document.getElementById('app-view').classList.contains('hidden')), false, `${at}: the Workshop has gone`);

      await page.goForward();
      await onWorkshop(page, OTHER.slug, OTHER.shows, viewport.beside, `${at}, Forward`);

      // The same link written as this site's whole address (a bot's message
      // writes its links so): followed in this document, as one entry, not
      // a fresh load of the shell.
      await page.goBack();
      await inColumn();
      await page.evaluate(() => { window.__sameDocument = true; });
      await follow(page, `${COLUMN_PAGE} .dev-thread-card`, `${base}/${OTHER.href}`);
      await onWorkshop(page, OTHER.slug, OTHER.shows, viewport.beside, `${at}, its whole address`);
      assert.equal(await page.evaluate(() => window.__sameDocument === true), true, `${at}: the same document`);
      assert.deepEqual(await entries(page), { count: before.at + 2, at: before.at + 1 }, `${at}: one history entry, in Forward's place`);
      await page.goBack();
      await inColumn();
      assert.equal(await page.evaluate(() => location.search + location.hash), left, `${at}: Back is where it was followed`);

      // A reference chip in the replies (`.gc-ref`, as a note Homeroom bot
      // writes has), which group-chat.js follows itself: still one entry, and
      // Back to the request (the column followed it too, once, and Back
      // landed on a bare Workshop: the before & after shots of this change).
      await page.evaluate(([sel, href]) => {
        const host = document.querySelector(`${sel} #gc-thread-messages .gc-msg`) || document.querySelector(`${sel} #gc-thread-messages`);
        const a = document.createElement('a');
        a.className = 'gc-ref';
        a.href = href;
        a.dataset.refType = 'pr';
        a.dataset.refNumber = '900143';
        a.textContent = '#900143';
        host.appendChild(a);
        a.click();
      }, ['#platform-side-panel', OTHER.href]);
      await onWorkshop(page, OTHER.slug, OTHER.shows, viewport.beside, `${at}, a reference chip`);
      assert.deepEqual(await entries(page), { count: before.at + 2, at: before.at + 1 }, `${at}: a chip is one history entry`);
      await page.goBack();
      await inColumn();
      assert.equal(await page.evaluate(() => location.search + location.hash), left, `${at}: Back from a chip's thread is where it was followed`);
      assert.deepEqual(errors, [], `${at}: nothing throws`);
      await ctx.close();
    }
  });
});

// From a project's Workshop: a link in its thread's replies to another
// project's thread, and one to a thread of the same project, which opens in
// the same Workshop's panel without drawing its list again.
test('from a project\'s Workshop, Back after a link returns to the thread it was followed from, and a link in the same project keeps the list', { timeout: 300_000 }, async (t) => {
  await withShell(t, async (browser, base) => {
    const at = '1600px';
    const { ctx, page, errors } = await open(browser, { width: 1600, height: 900 });
    await page.goto(`${base}/?demo=1#${REQUEST.route}`);
    await onWorkshop(page, 'alpha', REQUEST.shows, true, `${at}, the request's address`);
    const first = await entries(page);
    const SIDE_CARD = '.dev-ws-side .dev-thread-card';

    // Another project's thread, and back.
    await follow(page, SIDE_CARD, OTHER.href);
    await onWorkshop(page, OTHER.slug, OTHER.shows, true, `${at}, another project`);
    assert.deepEqual(await entries(page), { count: first.at + 2, at: first.at + 1 }, `${at}: one history entry`);
    await page.goBack();
    await onWorkshop(page, 'alpha', REQUEST.shows, true, `${at}, Back`);
    assert.equal(await page.evaluate(() => location.pathname), `/${REQUEST.route}`, `${at}: Back is the request's own address`);
    await page.goForward();
    await onWorkshop(page, OTHER.slug, OTHER.shows, true, `${at}, Forward`);
    await page.goBack();
    await onWorkshop(page, 'alpha', REQUEST.shows, true, `${at}, Back again`);

    // The same project's thread: the same list, kept.
    await page.evaluate(() => { document.getElementById('dev-board-list').__kept = true; });
    await follow(page, SIDE_CARD, SAME.href);
    await onWorkshop(page, 'alpha', SAME.shows, true, `${at}, the same project`);
    assert.equal(await page.evaluate(() => document.getElementById('dev-board-list').__kept === true), true, `${at}: the list is the one that was there`);
    await page.goBack();
    await onWorkshop(page, 'alpha', REQUEST.shows, true, `${at}, Back from the same project's thread`);
    assert.equal(await page.evaluate(() => document.getElementById('dev-board-list').__kept === true), true, `${at}: still the same list`);
    assert.deepEqual(errors, [], `${at}: nothing throws`);
    await ctx.close();
  });
});

// ── An item's address, before its project's lists are read ────────────────
//
// 27 Dec 2026. The item was drawn only once the Workshop's nine reads were in
// and its list was drawn, a second later than its own answer on a fast phone.
// On a phone the item covers that list, so it is drawn first. Beside a list
// (wider) it waits: where the panel stands follows the list's layout, and
// opened before it the panel would move as the list comes.
for (const viewport of [{ width: 390, height: 844 }, { width: 1600, height: 900 }]) {
  const phone = viewport.width < 768;
  test(`${viewport.width}px: an item's address ${phone ? 'opens the item before the project\'s lists are read, and the list comes in under it' : 'opens the item with the list beside it, never before it'}`, { timeout: 120_000 }, async (t) => {
    await withShell(t, async (browser, base) => {
      for (const item of [REQUEST, { route: `app/alpha/${OTHER.href.split('beta/')[1]}`, shows: OTHER.shows }]) {
        const { ctx, page, errors } = await open(browser, viewport);
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        let held = 0;
        await page.route(/\/api\/apps\/alpha\/(promoted|merged|github-issues|board-order|topic-categories)(\?|$)/, async (route) => {
          held += 1;
          await gate;
          await route.continue().catch(() => {});
        });
        await page.goto(`${base}/?demo=1#${item.route}`);
        const card = '.dev-ws-side .dev-thread-card';
        if (phone) {
          await page.waitForFunction(([sel, text]) => (document.querySelector(sel)?.closest('.dev-ws-side')?.innerText || '').includes(text), [card, item.shows], { timeout: 20_000 });
          // Past the move between two pages: during it a hit test answers the root.
          await page.waitForFunction(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2) !== document.documentElement, null, { timeout: 5_000 });
          assert.equal(await onTop(page, card), 'on top', `${item.route}: the item is on screen`);
          assert.equal(await page.locator('#dev-board-list').count(), 0, `${item.route}: with the list still to come`);
          assert.equal(await page.locator('.dev-ws-side-divider').count(), 0, `${item.route}: and no divider yet, which takes its place from the list`);
          const box = () => page.evaluate((sel) => { const r = document.querySelector(sel).closest('.dev-ws-side').getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); }, card);
          const at = await box();
          await page.evaluate((sel) => { document.querySelector(sel).__kept = true; }, card);
          release();
          await page.waitForSelector('#dev-board-list', { state: 'attached', timeout: 20_000 });
          await page.waitForTimeout(400);
          assert.equal(await page.evaluate((sel) => document.querySelector(sel).__kept === true, card), true, `${item.route}: the page that was open is the one still open`);
          assert.deepEqual(await box(), at, `${item.route}: and it has not moved`);
          assert.equal(await onTop(page, card), 'on top', `${item.route}: over the list`);
        } else {
          await page.waitForFunction(() => document.getElementById('app-view')?.getBoundingClientRect().width > 0, null, { timeout: 20_000 });
          await page.waitForTimeout(1500);
          assert.equal(await page.locator('.dev-ws-side').count(), 0, `${item.route}: no panel without the list it stands beside`);
          release();
          await onWorkshop(page, 'alpha', item.shows, true, item.route);
        }
        assert.ok(held >= 4, `${item.route}: the lists were held`);
        assert.deepEqual(errors, [], `${item.route}: nothing throws`);
        await ctx.close();
      }
    });
  });
}

// 28 Dec 2026. A topic's channel draws nothing of the list either, and waited
// for it at every width, with its messages not even asked for.
test('a topic\'s channel opens before its project\'s lists are read, and stays as they come in', { timeout: 240_000 }, async (t) => {
  await withShell(t, async (browser, base) => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1600, height: 900 }]) {
      const at = `${viewport.width}px`;
      const { ctx, page, errors } = await open(browser, viewport);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const held = [];
      const asked = [];
      // The last message's read too: its answer draws the page again.
      await page.route(/\/api\/apps\/alpha\/(promoted|merged|github-issues|board-order|topic-categories|messages\?limit=1)(\?|&|$)/, async (route) => {
        held.push(route.request().url());
        await gate;
        await route.continue().catch(() => {});
      });
      await page.route(/\/api\/apps\/alpha\/community(\?|$)/, (route) => route.fulfill({ json: {
        slug: 'alpha', name: 'Alpha', member_count: 2, is_member: true, channel: { unread: 0 },
        places: { owed: 0, channels: [
          { id: null, kind: 'general', key: null, handle: 'general', aliases: [], name: 'general', about: '', icon: '', state: 'live', merged_into: null, merged_at: null, requests: null, unread: 0 },
          { id: 7, kind: 'topic', key: 'infra', handle: 'infra', aliases: [], name: 'Infra', about: 'Servers and builds', icon: '', state: 'live', merged_into: null, merged_at: null, requests: 0, unread: 0 },
        ] },
      } }));
      await page.route(/\/api\/apps\/alpha\/messages\?thread_type=category/, (route) => {
        asked.push(held.length);
        return route.fulfill({ json: { messages: [{ id: 41, user_id: 9, username: 'ada', content: 'The new server is up', msg_type: 'message', thread_type: 'category', thread_ref: 7, created_at: '2026-12-27T10:00:00Z' }] } });
      });
      await page.goto(`${base}/?demo=1#app/alpha/dev/c/infra`);
      await page.waitForFunction(() => (document.getElementById('gc-messages')?.innerText || '').includes('The new server is up'), null, { timeout: 20_000 });
      assert.ok(held.length >= 4, `${at}: with the lists still held`);
      assert.ok(asked.length >= 1, `${at}: its messages were asked for`);
      const box = () => page.evaluate(() => { const r = document.getElementById('gc-messages').getBoundingClientRect(); return [r.left, r.width, r.bottom].map(Math.round); });
      await page.waitForTimeout(400);
      assert.equal(await onTop(page, '#gc-messages'), 'on top', `${at}: the channel is on screen`);
      const before = await box();
      await page.evaluate(() => { document.getElementById('gc-messages').__kept = true; });
      release();
      await page.waitForFunction(() => window.AppView?._devDataReady === true, null, { timeout: 20_000 });
      await page.waitForTimeout(400);
      assert.equal(await page.evaluate(() => document.getElementById('gc-messages')?.__kept === true), true, `${at}: the channel that was open is the one still open`);
      assert.deepEqual(await box(), before, `${at}: and it has not moved`);
      assert.deepEqual(errors, [], `${at}: nothing throws`);
      await ctx.close();
    }
  });
});

test('Back while an item\'s page is still being drawn stays where it leads', { timeout: 120_000 }, async (t) => {
  await withShell(t, async (browser, base) => {
    const { ctx, page, errors } = await open(browser, { width: 390, height: 844 });
    await page.route(/\/api\/apps\/alpha\/(promoted|merged|github-issues|board-order)(\?|$)/, async (route) => {
      await new Promise((resolve) => { setTimeout(resolve, 600); });
      await route.continue().catch(() => {});
    });
    await page.goto(`${base}/?demo=1#communities`);
    await page.waitForFunction(() => document.getElementById('communities-screen')?.getBoundingClientRect().height > 0, null, { timeout: 20_000 });
    for (const wait of [0, 60, 400]) {
      await page.evaluate((hash) => { location.hash = hash; }, `#${REQUEST.route}`);
      await page.waitForFunction(() => location.pathname.startsWith('/app/alpha'));
      await page.waitForTimeout(wait);
      await page.goBack();
      await page.waitForTimeout(1500);
      assert.equal(await page.evaluate(() => location.hash), '#communities', `Back ${wait} ms after the address changed`);
      assert.equal(await page.evaluate(() => document.getElementById('communities-screen').getBoundingClientRect().height > 0), true, 'and Communities is on screen');
    }
    assert.deepEqual(errors, [], 'nothing throws');
    await ctx.close();
  });
});

// ── From one project's Workshop straight to another's ────────────────────
//
// Row 27 of the loading survey. The next project's answers are held, so what
// is on screen is what a person sees while it loads: nothing of the last
// project may be there under the next one's address, and there is no box to
// start a chat about the last one in.
const NEXT = '/app/beta/workshop';

/** What stands on the page, taken in the first frame `path` is the address and again whenever asked. */
const standing = (page, path) => page.waitForFunction((want) => {
  if (location.pathname !== want) return false;
  const vis = (e) => !!e && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
  return {
    rows: [...document.querySelectorAll('#app-view [data-ai-line]')].filter(vis).length,
    heading: vis(document.querySelector('#app-view [data-place-title]')),
    beside: [...document.querySelectorAll('.dev-ws-side, #dev-ws-chat')].filter(vis).length,
    boxes: [...document.querySelectorAll('textarea, #dev-kanban-search')].filter(vis).length,
    placeholder: vis(document.querySelector('#dev-workshop .loading-shape')),
    lit: document.querySelector('#platform-tabs [data-rail-open]')?.dataset.railCommunity || null,
  };
}, path, { polling: 'raf', timeout: 10_000 }).then((h) => h.jsonValue());

for (const viewport of [{ width: 1600, height: 900 }, { width: 390, height: 844 }]) {
  const phone = viewport.width < 768;
  test(`${viewport.width}px: another project's Workshop is its own from the first frame, by a link, by the sidebar's press and by Back`, { timeout: 120_000 }, async (t) => {
    await withShell(t, async (browser, base) => {
      const { ctx, page, errors } = await open(browser, viewport);
      // The viewer's chat with Homeroom bot, which the new chat beside the list is in.
      await page.route(/\/api\/conversations\/homeroom-bot(\?|$)/, (route) => (route.request().method() === 'POST'
        ? route.fulfill({ json: { conversationId: CONVERSATION.id } })
        : route.continue()));
      let release = null;
      let held = null;
      await page.route(/\/api\/apps\/(alpha|beta)[/?]/, async (route) => {
        if (held && route.request().url().includes(`/api/apps/${held.slug}`)) await held.gate;
        await route.continue().catch(() => {});
      });
      const hold = (slug) => { held = { slug, gate: new Promise((resolve) => { release = resolve; }) }; };
      const loaded = (slug) => page.waitForFunction((want) => {
        const vis = (e) => !!e && e.getBoundingClientRect().width > 0;
        return document.querySelector(`#dev-workshop .dev-ws[data-ws-slug="${want}"]`)
          && [...document.querySelectorAll('#app-view [data-ai-line]')].some(vis);
      }, slug, { timeout: 30_000 });
      const own = async (path, at) => {
        const empty = { rows: 0, heading: false, beside: 0, boxes: 0, placeholder: true };
        const { lit, ...first } = await standing(page, path);
        assert.deepEqual(first, empty, `${at}: the first frame at its address`);
        if (!phone && lit) assert.equal(path, `/app/${lit}/workshop`, `${at}: the sidebar's lit project`);
        await page.waitForTimeout(400);
        const { lit: _lit, ...later } = await standing(page, path);
        assert.deepEqual(later, empty, `${at}: and while it is read`);
      };

      // Alpha's Workshop, with a thread open: beside its list, or over it.
      await page.goto(`${base}/?demo=1#${REQUEST.route}`);
      await onWorkshop(page, 'alpha', REQUEST.shows, !phone, 'the request');

      hold('beta');
      await follow(page, '.dev-ws-side .dev-thread-card', '#app/beta/board');
      await own(NEXT, 'a link from a thread');
      release();
      await loaded('beta');
      if (!phone) {
        await page.waitForSelector('#dev-ws-chat h2');
        assert.match(await page.locator('#dev-ws-chat h2').innerText(), /Beta/, 'the new chat beside it is about Beta');
      }

      hold('alpha');
      await page.goBack();
      await own('/app/alpha/workshop', 'Back');
      release();
      await onWorkshop(page, 'alpha', REQUEST.shows, !phone, 'Back, once it is read');

      // The sidebar's press, or the phone's picker: App.navigateToApp marked as a tab's.
      hold('beta');
      await page.evaluate(() => {
        window.AppView._landOnTab('beta', 'all');
        window.App._tabPress = true;
        try { window.App.navigateToApp('beta', 'dev'); } finally { window.App._tabPress = false; }
      });
      await own(NEXT, 'the sidebar');
      release();
      await loaded('beta');

      // Left for Home while the next project is read, and back to the first:
      // the chat beside its list is there, about that project.
      if (!phone) {
        hold('alpha');
        await page.evaluate(() => { window.AppView._landOnTab('alpha', 'all'); window.App.navigateToApp('alpha', 'dev'); });
        await own('/app/alpha/workshop', 'the first project again');
        await page.evaluate(() => { window.App.navigateHome(); });
        await page.waitForTimeout(600);
        release();
        await page.evaluate(() => { window.AppView._landOnTab('beta', 'all'); window.App.navigateToApp('beta', 'dev'); });
        await loaded('beta');
        await page.waitForSelector('#dev-ws-chat h2', { timeout: 10_000 });
        assert.match(await page.locator('#dev-ws-chat h2').innerText(), /Beta/, 'never an empty column');
      }
      assert.deepEqual(errors, [], 'nothing throws');
      await ctx.close();
    });
  });
}

// ── From All workshop threads to an app ──────────────────────────────────
//
// 27 Dec 2026. A project's Workshop left for another screen stays mounted,
// hidden, and was taken down before the next page showed only where that was
// a Workshop too. Opening an app showed it again, under the app's name, until
// the app's record was read. On a computer it also brought its chat column up
// beside All workshop threads', which did not know its chat yet: each opened
// its own new chat over the other's until React stopped them, and All workshop
// threads was an empty page from then on. Both answers are held here, so the
// page stands where a slow connection leaves it.
for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  const phone = viewport.width < 768;
  test(`${viewport.width}px: an app opened from All workshop threads shows nothing of the last project, and All workshop threads is there afterwards`, { timeout: 120_000 }, async (t) => {
    await withShell(t, async (browser, base) => {
      const { ctx, page, errors } = await open(browser, viewport);
      const said = [];
      page.on('console', (m) => { if (m.type() === 'error' && /#185|Maximum update depth/.test(m.text())) said.push(m.text().slice(0, 200)); });
      // Which chat is the viewer's with Homeroom bot, and the app's own reads: answered, or held.
      const gates = { chat: null, app: null };
      const hold = (what) => { let release; gates[what] = new Promise((resolve) => { release = resolve; }); return () => { gates[what] = null; release(); }; };
      await page.route(/\/api\/conversations\/homeroom-bot(\?|$)/, async (route) => {
        if (route.request().method() !== 'POST') { await route.continue(); return; }
        if (gates.chat) await gates.chat;
        await route.fulfill({ json: { conversationId: CONVERSATION.id } }).catch(() => {});
      });
      await page.route(/\/api\/apps\/beta[/?]/, async (route) => { if (gates.app) await gates.app; await route.continue().catch(() => {}); });
      const go = (hash) => page.evaluate((h) => { location.hash = h; }, hash);
      const screen = (id) => page.waitForFunction((want) => {
        const el = document.getElementById(want);
        return !!el && !el.classList.contains('hidden') && el.getBoundingClientRect().height > 0;
      }, id, { timeout: 15_000 });
      const crashed = () => page.evaluate(() => (window.UsernodeReact?.islandErrors || []).map((e) => `${e.island}: ${e.message}`));
      const workshop = async (slug) => {
        await page.waitForFunction((want) => {
          const el = document.querySelector(`#dev-workshop .dev-ws[data-ws-slug="${want}"]`);
          return !!el && el.getBoundingClientRect().height > 0;
        }, slug, { timeout: 30_000 });
        if (phone) return;
        await page.waitForSelector(`#dev-ws-chat [data-bot-new-thread-project="${slug}"]`, { timeout: 15_000 });
      };
      // All workshop threads as it stands: the page itself, New chat in it, and on a computer the one column.
      const allThreads = async (at) => {
        await screen('ai-screen');
        assert.equal(await page.locator('#ai-screen [data-ai-new-chat]').first().isVisible(), true, `${at}: New chat is on the page`);
        if (!phone) {
          await page.waitForSelector('#dev-ws-chat [data-bot-new-thread-pane]', { timeout: 10_000 });
          assert.equal(await page.locator('#dev-ws-chat').count(), 1, `${at}: one chat column`);
        }
        assert.deepEqual(await crashed(), [], `${at}: no part of the page has failed`);
      };

      // Alpha's Workshop, whose chat is known; All workshop threads, whose is not yet; then an app.
      await page.goto(`${base}/?demo=1#app/alpha/board`);
      await workshop('alpha');
      let answerChat = hold('chat');
      let readApp = hold('app');
      await go('#workshop');
      await allThreads('All workshop threads, its chat not known yet');
      await go('#app/beta');
      const first = await standing(page, '/app/beta');
      const bare = { rows: 0, heading: false, beside: 0, boxes: 0 };
      const facts = ({ rows, heading, beside, boxes }) => ({ rows, heading, beside, boxes });
      await screen('app-view');
      assert.equal(first.rows, 0, 'no row of the last project in the first frame at the app\'s address');
      for (const ms of [100, 400, 800]) {
        await page.waitForTimeout(ms);
        assert.deepEqual(facts(await standing(page, '/app/beta')), bare, `${ms} ms on, the app still being read: nothing of the last project`);
      }
      assert.deepEqual(await crashed(), [], 'opening the app fails no part of the page');
      readApp();
      await page.waitForTimeout(600);
      await go('#workshop');
      await allThreads('All workshop threads after the app');
      answerChat();
      if (!phone) await page.waitForFunction(() => !document.querySelector('#dev-ws-chat [data-bot-new-thread-waiting]'), null, { timeout: 10_000 });
      await allThreads('once its chat is known');

      // The other way round, cold: All workshop threads first, its chat not
      // known, then a project's Workshop, whose new chat is that project's own.
      const other = await open(browser, viewport);
      await other.page.route(/\/api\/conversations\/homeroom-bot(\?|$)/, async (route) => {
        if (route.request().method() !== 'POST') { await route.continue(); return; }
        if (gates.chat) await gates.chat;
        await route.fulfill({ json: { conversationId: CONVERSATION.id } }).catch(() => {});
      });
      answerChat = hold('chat');
      await other.page.goto(`${base}/?demo=1#workshop`);
      if (!phone) await other.page.waitForSelector('#dev-ws-chat [data-bot-new-thread-waiting]', { timeout: 30_000 });
      await other.page.evaluate(() => { location.hash = '#app/beta/board'; });
      if (!phone) {
        const own = other.page.locator('#dev-ws-chat [data-bot-new-thread-project="beta"]');
        await own.waitFor({ timeout: 30_000 });
        answerChat();
        await other.page.waitForFunction(() => !document.querySelector('#dev-ws-chat [data-bot-new-thread-waiting]'), null, { timeout: 10_000 });
        assert.equal(await own.count(), 1, 'the new chat is still about the Workshop\'s project once the chat is known');
      } else answerChat();
      assert.deepEqual(await other.page.evaluate(() => (window.UsernodeReact?.islandErrors || []).length), 0, 'nor this way round');

      assert.deepEqual(said, [], 'React stops no loop');
      assert.deepEqual([...errors, ...other.errors], [], 'nothing throws');
      await ctx.close();
      await other.ctx.close();
    });
  });
}

// ── The address of a project's page names the place on screen ────────────
//
// 27 Dec 2026. Every page kept the query of the page before it, so a project
// opened from another one's Settings (`?ws=settings`) stood on its Hub at an
// address that said Settings: a reload, or the address in a new tab, opened
// its Settings. A Hub stood at `/workshop`, which opens the Workshop.
const JOINED = { apps: ['alpha', 'beta'].map((slug, i) => ({ id: i + 1, slug, name: slug[0].toUpperCase() + slug.slice(1), status: 'running', is_member: true, member_count: 2 })) };

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  const phone = viewport.width < 768;
  test(`${viewport.width}px: a project opened from another one's Settings is named by its own place in the address, on reload, in a new tab, on Back and Forward`, { timeout: 120_000 }, async (t) => {
    await withShell(t, async (browser, base) => {
      const { ctx, page, errors } = await open(browser, viewport);
      await ctx.route(/\/api\/apps\?scope=joined/, (route) => route.fulfill({ json: JOINED }));
      const on = async (tab, slug, place, address, what) => {
        const there = await tab.waitForFunction(([s, k]) => {
          const el = document.querySelector('#app-view:not(.hidden) #dev-workshop .dev-ws');
          return !!el && el.getBoundingClientRect().width > 0 && el.dataset.wsSlug === s && el.dataset.wsPlace === k;
        }, [slug, place], { timeout: 15_000 }).then(() => true, () => false);
        const at = await tab.evaluate(() => ({ address: `${location.pathname}${location.search}${location.hash}`, place: document.querySelector('#dev-workshop .dev-ws')?.dataset.wsPlace }));
        assert.ok(there, `${what}: ${slug}'s ${place} is on screen, not ${at.place} at ${at.address}`);
        assert.equal(at.address, `/app/${slug}/${address}`, what);
      };
      const press = (sel) => page.locator(sel).filter({ visible: true }).first().click();

      // The link is Alpha's Settings, and keeps what it asked for.
      await page.goto(`${base}/app/alpha/workshop?ws=settings`);
      await on(page, 'alpha', 'settings', 'workshop?ws=settings', 'a link to Settings');
      // Left before its first load is over, a page writes Home's address late
      // (App.switchTab), which is not what this is about.
      await page.waitForLoadState('networkidle');

      // Beta, by the sidebar's row or, on a phone, its card in All communities.
      if (phone) await page.evaluate(() => { location.hash = '#communities'; });
      await press(phone ? 'a.cm-card[href*="/app/beta/"]' : '[data-rail-community="beta"]');
      await on(page, 'beta', 'status', 'dev/hub', 'the other project');
      const copy = await ctx.newPage();
      await copy.goto(page.url());
      await on(copy, 'beta', 'status', 'dev/hub', 'its address in a new tab');
      await copy.close();

      await page.goBack();
      if (phone) {
        await page.waitForSelector('#communities-screen:not(.hidden)');
        assert.equal(new URL(page.url()).search, '', 'All communities is no project\'s page');
        await page.goBack();
      }
      await on(page, 'alpha', 'settings', 'workshop?ws=settings', 'Back');
      if (phone) await page.goForward();
      await page.goForward();
      await on(page, 'beta', 'status', 'dev/hub', 'Forward');
      await page.reload();
      await on(page, 'beta', 'status', 'dev/hub', 'a reload');

      // A press inside the project is named too, and Back undoes it. Needs
      // you's added no step, so Back left the project.
      const { count } = await entries(page);
      await page.evaluate(() => { window.UsernodeReact.places.openPlace('beta', 'needs'); });
      await on(page, 'beta', 'needs', 'workshop?ws=needs', 'Needs you');
      assert.equal((await entries(page)).count, count + 1, 'a press is one step');
      await page.goBack();
      await on(page, 'beta', 'status', 'dev/hub', 'Back from Needs you');
      await page.goForward();
      await on(page, 'beta', 'needs', 'workshop?ws=needs', 'Forward to it');

      // All communities is itself, not the Needs you its `?ws=needs` once asked for.
      await page.evaluate(() => { location.hash = '#communities'; });
      await page.waitForSelector('#communities-screen:not(.hidden)');
      assert.equal(new URL(page.url()).search, '');

      // A link to a Workshop from another project's Needs you is the Workshop, which needs no name.
      await page.goBack();
      await on(page, 'beta', 'needs', 'workshop?ws=needs', 'Back to Needs you');
      await follow(page, 'body', '#app/alpha/workshop');
      await on(page, 'alpha', 'all', 'workshop', 'a link to the Workshop');
      assert.deepEqual(errors, [], 'nothing throws');
      await ctx.close();
    });
  });
}
