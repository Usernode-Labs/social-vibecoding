'use strict';

// test:changed: when frontend/src/features/review-flow (draws the cards and the run)
// test:changed: when frontend/src/features/workshop/index.tsx (holds what was read)

// NEEDS YOU AS ONE RUN OF CARDS (26 Dec 2026), in Chromium.
//
// A plan, a request handed back, a change that needs a fix, a mention and a
// plan in a private thread are cards in the same run as the votes, each with
// one link where a vote has Yes and No. Pinned here, on the shell as built
// and the recorded answers of tests/lib/fixture-shell.js:
//
//   - the count takes in every card, and each card's link names what it does
//     and opens the page the thing waits on;
//   - the card keeps its height and its buttons their place whatever a card
//     holds, and what people wrote is drawn as text;
//   - coming back finds the run on the card that was opened, or on the next
//     one when that one was answered; a card that goes away while another is
//     read moves nothing;
//   - a mention can be dismissed from its details, and waits again when that
//     could not be sent;
//   - a read that fails on the way back keeps the cards, and never says that
//     nothing waits;
//   - a notice over a project's page takes its room from the card;
//   - what Homeroom bot asked in a private chat (28 Dec 2026) is answered on
//     its card with the answers the chat offers, at the chat's own addresses;
//     one that did not go waits again, and the next press posts nothing
//     twice; dismissed, it can be brought back, and a plan that stood behind
//     it has its card at once.
//
// Skipped (with the reason) where Chromium cannot launch or the shell has not
// been built (npm run ensure:shell).
//
// Run with: node --test tests/needs-you-cards-browser.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { launch, server, shellBuilt } = require('./lib/fixture-shell');
const { message } = require('./lib/platform-i18n');

const ALPHA = { slug: 'alpha', name: 'Homeroom', icon_url: null, icon_emoji: null };
const AT = '2026-12-20T10:00:00.000Z';
const work = (stage, over = {}) => ({ stage, why: null, reason: null, line: null, since: AT, words: require('../src/services/work-state').phrasesOf({ stage, ...over }), ...over });
const thread = (id, title, w, over = {}, box) => ({
  kind: 'thread', id, title, at: AT, app: ALPHA, href: `#app/alpha/dev/issues/${id}`, number: id, threadId: id,
  thread: { threadId: id, number: id, kind: 'work', title, app: ALPHA, change: null, href: `#app/alpha/dev/issues/${id}`, group: 'needs', work: w, at: AT, ...over },
  ...(box ? { box } : {}),
});
const LONG = 'A line somebody wrote that goes on for long enough to need every row the card can give it, and then goes on some more. ';
const PLAN = thread(701, 'Remind people when a tool is due back', work('waiting_for_you', { why: 'plan' }), {},
  { kind: 'plan', lines: Array.from({ length: 6 }, (_, i) => ({ n: i + 1, text: `${i + 1}. ${LONG}` })), more: 3 });
const BACK = thread(702, 'Take a deposit <img src=x onerror="window.ran=1">', work('waiting_for_you', { why: 'decide', cause: 'operator_work' }), {},
  { kind: 'said', text: 'It needs <b>an account</b> <img src=x onerror="window.ran=1">' });
const FIX = {
  ...thread(703, 'Show which tools are out', work('checking', { line: { code: 'checks_failing', failing: 1 } }), { fixYours: true, change: { id: 77, number: 704 } },
    { kind: 'checks', failing: [{ name: 'A tool that is out says so', why: 'Expected text "Out until" was not found' }], more: 0 }),
  fix: { checks: { failed: 1, total: 2 } },
};
const NAMED = {
  kind: 'mention', id: 705, title: 'What comes with each tool', at: AT, app: ALPHA, href: '#app/alpha/dev/issues/705', number: 705, threadId: 705,
  named: { threadId: 705, number: 705, title: 'What comes with each tool', app: ALPHA, href: '#app/alpha/dev/issues/705', messageId: 9, by: 'sample', at: AT },
  box: { kind: 'messages', messages: [{ id: 8, by: 'other', at: AT, text: 'The drill has parts.' }, { id: 9, by: 'sample', at: AT, text: '@you both batteries?' }] },
};
const PRIVATE = {
  kind: 'plan', id: 31, title: 'Servings on each recipe', at: AT, app: ALPHA, href: null, number: null, threadId: null,
  plan: { rootId: 41, messageId: 42 }, box: { kind: 'plan', lines: [{ n: 1, text: 'Show servings' }], more: 0 },
};
const VOTE = {
  kind: 'proposal', id: 5, title: 'Sort the tools by name', summary: 'The tools are in alphabetical order.',
  author: 'sample', number: 505, epoch: 1, at: AT, yes: 1, no: 0, app: ALPHA,
};
const RUN = [PLAN, BACK, FIX, NAMED, PRIVATE, VOTE];
const ask = (id, title, over, app = ALPHA) => ({
  kind: 'ask', id, title, at: AT, app, href: null, number: null, threadId: null,
  ask: { rootId: 41, messageId: id, conversationId: 6, words: 'Two things to settle first. <img src=x onerror="window.ran=1">', ...over },
});
const QUESTIONS = ask(901, 'Lend a tool for a weekend', {
  form: 'questions',
  card: {
    type: 'questions', v: 1, title: 'Before I write the plan', answered: null,
    questions: [
      { question: 'When does it start?', answers: ['Friday evening', 'Saturday morning'], guess: 0 },
      { question: 'What if it comes back late?', answers: ['A reminder', 'A reminder and a note to its owner', 'Nothing'] },
    ],
  },
});
const OFFER = ask(902, 'Which parts go missing', {
  form: 'offer', actionId: 77,
  actions: [{ id: 'yes', label: 'Post it', style: 'primary', type: 'server' }, { id: 'no', label: 'Keep it private', style: 'secondary', type: 'server' }],
});
const OPTIONS = ask(903, 'Ways to group them', {
  form: 'options', card: { type: 'options', v: 1, picked: null, options: [{ key: 'A', title: 'By day', detail: LONG.repeat(3) }, { key: 'B', title: 'By week', detail: LONG.repeat(3) }] },
}, null);
const IN_CHAT = ask(904, 'Several projects at once', { form: 'chat' }, null);

const position = (n, total) => message('communities:review.top.position').replace('{{n}}', n).replace('{{total}}', total);

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const SMALL = { viewport: { width: 390, height: 667 }, isMobile: true, hasTouch: true };
const COMPUTER = { viewport: { width: 1280, height: 800 } };

/** The card on screen, as a person has it. */
function card() {
  const page = document.querySelector('[data-rf-page]');
  if (!page) return { page: false, empty: !!document.querySelector('[data-needs-empty]'), error: !!document.querySelector('[data-needs-error]') };
  const box = (el) => {
    const r = el?.getBoundingClientRect();
    return r ? [r.x, r.y, r.width, r.height].map(Math.round).join(',') : null;
  };
  const act = page.querySelector('[data-rf-act]');
  const stage = document.querySelector('.rf-stage');
  return {
    page: true,
    title: page.querySelector('.rf-title')?.textContent,
    at: page.querySelector('.rf-top-pos')?.textContent.replace(/^\W+/, ''),
    act: act?.textContent || null,
    opens: act?.getAttribute('href') || null,
    votes: [...page.querySelectorAll('[data-rf-vote]')].map((b) => b.textContent),
    box: page.querySelector('[data-rf-box]')?.getAttribute('data-rf-box') || null,
    cardAt: box(page.closest('.rf-page') || page), rowAt: box(page.querySelector('[data-rf-vrow]')),
    scrolls: stage ? stage.scrollHeight - stage.clientHeight > 1 : null,
  };
}

test('Needs you as one run of cards', { timeout: 170000 }, async (t) => {
  if (!shellBuilt()) { t.skip('the shell is not built (npm run ensure:shell)'); return; }
  const { browser, skip } = await launch();
  if (skip) { t.skip(skip); return; }
  const { srv, wss } = server(new Map(), [], []);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  t.after(async () => { await browser.close(); wss.close(); srv.close(); });

  async function open(context, { items = RUN, address = '/#needs' } = {}) {
    const ctx = await browser.newContext({ ...context, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block', reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    const state = { items, dismiss: 200, sent: [], asked: [] };
    await page.route('**/api/workshop/needs-feed**', (route) => {
      state.asked.push(route.request().url());
      return route.fulfill(state.items === null
        ? { status: 500, contentType: 'application/json', body: '{"error":"no"}' }
        : { contentType: 'application/json', body: JSON.stringify({ items: state.items, capped: false, max: 60 }) });
    });
    await page.route('**/mentions/dismiss**', (route) => {
      state.sent.push(route.request().postDataJSON());
      return route.fulfill({ status: state.dismiss, contentType: 'application/json', body: '{"ok":true}' });
    });
    await page.goto(`${base}${address}`);
    await page.waitForSelector('[data-rf-page]', { timeout: 15000 });
    const read = () => page.evaluate(card);
    const until = async (title) => {
      await page.waitForFunction((words) => document.querySelector('[data-rf-page] .rf-title')?.textContent === words, title, { timeout: 10000 });
      return read();
    };
    // Skip on from the card on show to `item`, which is after it.
    const to = async (item) => {
      const shown = (await read()).title;
      for (const next of state.items.slice(state.items.findIndex((it) => it.title === shown))) {
        const now = await until(next.title);
        if (next === item) return now;
        await page.locator('[data-rf-page] [data-rf-skip]').click();
      }
      return null;
    };
    const follow = async (link, address) => {
      await page.locator(link).click();
      await page.waitForFunction((words) => window.location.href.includes(words), address);
    };
    return { page, state, read, until, to, follow, close: () => ctx.close() };
  }

  for (const [name, context] of [['a phone', PHONE], ['a short phone', SMALL], ['a computer', COMPUTER]]) {
    await t.test(`${name}: every card is in the count, says what it does, and nothing on it moves`, async () => {
      const p = await open(context);
      try {
        assert.match(p.state.asked[0], /[?&]cards=2/);
        const seen = [];
        for (const item of RUN) seen.push(await p.to(item));
        assert.deepEqual(seen.map((c) => c.at), RUN.map((_, i) => position(i + 1, RUN.length)));
        assert.deepEqual(seen.map((c) => c.act), [
          message('messages:ai.pill.buildIt'), message('messages:ai.pill.needsYou'), message('messages:ai.pill.fixIt'),
          message('messages:ai.pill.reply'), message('messages:ai.pill.buildIt'), null,
        ]);
        assert.deepEqual(seen.map((c) => c.box), ['plan', 'said', 'checks', 'messages', 'plan', null]);
        assert.deepEqual(seen.at(-1).votes, [message('communities:reel.yes'), message('communities:reel.no')], 'a vote is still a vote');
        assert.ok(seen.slice(0, 4).every((c) => /^#app\/alpha\/dev\//.test(c.opens)), seen.map((c) => c.opens).join(' '));
        for (const c of seen) {
          assert.equal(c.cardAt, seen[0].cardAt, `${c.title}: the card`);
          assert.equal(c.rowAt, seen[0].rowAt, `${c.title}: its buttons`);
          assert.equal(c.scrolls, false, `${c.title}: nothing scrolls`);
        }
        assert.equal(seen[1].title, BACK.title, 'what people wrote is drawn as text');
        assert.equal(await p.page.evaluate(() => window.ran), undefined);
      } finally { await p.close(); }
    });
  }

  await t.test('coming back finds the run where it was, and past a card that was answered', async () => {
    const p = await open(PHONE);
    try {
      const opened = await p.to(BACK);
      await p.follow('[data-rf-act]', '/issues/702');
      await p.page.goBack();
      const again = await p.until(BACK.title);
      assert.equal(again.at, opened.at);
      assert.equal(again.rowAt, opened.rowAt);

      // Answered on its page: the run is on the next one, in its place, as
      // after a vote, and the arrow back passes the answered one over.
      await p.follow('[data-rf-act]', '/issues/702');
      p.state.items = RUN.filter((item) => item !== BACK);
      await p.page.goBack();
      assert.equal((await p.until(FIX.title)).at, position(3, RUN.length));
      await p.page.locator('[data-rf-prev]').click();
      await p.until(PLAN.title);
      await p.page.locator('[data-rf-skip]').click();
      await p.until(FIX.title);

      // One that goes away while another is read moves nothing.
      p.state.items = [FIX, NAMED, PRIVATE, VOTE];
      const reads = p.state.asked.length;
      const still = await p.read();
      await p.page.evaluate(() => window.UsernodeReact.workshop.refreshNeeds());
      await p.page.waitForFunction(() => document.querySelectorAll('[data-rf-page]').length > 0);
      assert.ok(p.state.asked.length > reads);
      const after = await p.read();
      assert.deepEqual([after.title, after.cardAt, after.rowAt], [still.title, still.cardAt, still.rowAt]);
    } finally { await p.close(); }
  });

  await t.test('a mention is dismissed from its details, and waits again when that was not sent', async () => {
    const p = await open(PHONE, { items: [NAMED, VOTE] });
    try {
      await p.until(NAMED.title);
      p.state.dismiss = 500;
      const dismiss = async () => {
        await p.page.locator('[data-rf-page] [data-rf-desc-toggle]').click();
        await p.page.getByRole('button', { name: message('messages:ai.named.dismiss') }).click();
      };
      await dismiss();
      await p.page.getByText(message('messages:ai.named.dismissFailed')).first().waitFor();
      await p.until(VOTE.title);
      await p.page.locator('[data-rf-prev]').click();
      await p.until(NAMED.title);

      p.state.dismiss = 200;
      p.state.items = [VOTE];
      await dismiss();
      await p.until(VOTE.title);
      assert.equal(await p.page.locator('[data-rf-prev]').isDisabled(), true, 'nothing to go back to');
      assert.equal(p.state.sent.length, 2);
    } finally { await p.close(); }
  });

  await t.test('a read that fails on the way back keeps the cards, and says nothing about being caught up', async () => {
    const p = await open(PHONE);
    try {
      await p.to(BACK);
      p.state.items = null;
      await p.page.evaluate(() => window.UsernodeReact.workshop.refreshNeeds());
      await p.page.evaluate(() => { window.UsernodeReact.workshop.close(); return window.UsernodeReact.workshop.open(); });
      await p.page.waitForTimeout(300);
      const now = await p.read();
      assert.equal(now.page, true, JSON.stringify(now));
      assert.equal(await p.page.locator('[data-needs-empty]').count(), 0);
    } finally { await p.close(); }
  });

  // ── What Homeroom bot asked in a private chat ──────────────────────────
  // The chat's own addresses, as this page posts to them.
  async function chat(p) {
    const posted = [];
    const refuse = new Set();
    await p.page.route(/\/api\/conversations\/(homeroom-bot|6)\//, (route) => {
      const request = route.request();
      if (request.method() !== 'POST') return route.fallback();
      const path = new URL(request.url()).pathname.replace('/api/conversations/', '');
      posted.push([path, request.postDataJSON()]);
      if (refuse.has(path)) return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"no"}' });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(path === '6/messages' ? { message: { id: 990, sender: { id: 1, username: 'you' }, content: 'x', createdAt: AT } } : { ok: true }) });
    });
    const press = (name) => p.page.locator('[data-rf-page] [data-rf-vrow]').getByRole('button', { name, exact: true }).click();
    return { posted, refuse, press };
  }
  const answersOn = (p) => p.page.locator('[data-rf-answer]').allTextContents();

  for (const [name, context] of [['a phone', PHONE], ['a short phone', SMALL], ['a computer', COMPUTER]]) {
    await t.test(`${name}: a question in a private chat has the chat's answers on its card, every one in reach`, async () => {
      const items = [QUESTIONS, OFFER, OPTIONS, IN_CHAT, VOTE];
      const p = await open(context, { items });
      try {
        const seen = [];
        for (const item of items) {
          seen.push({ ...await p.to(item), answers: await answersOn(p) });
          // The last answer can be brought on screen, inside the card.
          const last = p.page.locator('[data-rf-page] [data-rf-box="ask"] [role="radio"]').last();
          if (await last.count()) {
            await last.click();
            assert.equal(await last.getAttribute('aria-checked'), 'true', item.title);
          }
        }
        assert.deepEqual(seen.map((c) => c.at), items.map((_, i) => position(i + 1, items.length)));
        assert.deepEqual(seen.map((c) => c.answers), [
          [message('messages:botCards.questions.send'), message('messages:botCards.questions.youDecide')],
          ['Post it', 'Keep it private'], [message('messages:botCards.options.pick')], [], [],
        ]);
        assert.deepEqual(seen.map((c) => c.box), ['ask', 'said', 'ask', 'said', null]);
        assert.match(seen[3].opens, /\/thread\/41\/m\/904$/, 'anything else is answered in the chat, at the message');
        for (const c of seen) assert.deepEqual([c.cardAt, c.rowAt, c.scrolls], [seen[0].cardAt, seen[0].rowAt, false], c.title);
        assert.equal(await p.page.evaluate(() => window.ran), undefined, 'the bot\'s words are text');
      } finally { await p.close(); }
    });
  }

  await t.test('answers go the chat\'s own way, and one that did not go waits again and is never posted twice', async () => {
    const p = await open(PHONE, { items: [QUESTIONS, OFFER, OPTIONS, VOTE] });
    try {
      const { posted, refuse, press } = await chat(p);
      await p.until(QUESTIONS.title);
      const send = message('messages:botCards.questions.send');
      const sendButton = p.page.getByRole('button', { name: send });
      assert.equal(await sendButton.isDisabled(), true, 'one question has no guess, and no answer yet');
      await p.page.getByRole('radio', { name: 'Nothing' }).click();
      // Decided, but the words did not go: the card is back, and says so.
      refuse.add('6/messages');
      await press(send);
      await p.page.getByText(message('messages:botCards.failed')).first().waitFor();
      await p.until(OFFER.title);
      await p.page.locator('[data-rf-prev]').click();
      await p.until(QUESTIONS.title);
      assert.equal(await p.page.getByRole('radio', { name: 'Nothing' }).getAttribute('aria-checked'), 'true', 'its answers are still picked');
      refuse.clear();
      await press(send);
      await p.until(OFFER.title);
      await p.page.getByText(message('communities:review.task.sent')).first().waitFor();
      assert.deepEqual(posted.map(([path]) => path), ['homeroom-bot/cards/901', '6/messages', '6/messages'], 'decided once');
      assert.deepEqual(posted[0][1], { action: 'answer', value: ['Friday evening', 'Nothing'] });
      assert.deepEqual([posted[2][1].content, posted[2][1].thread_root_id], ['1. Friday evening\n2. Nothing', 41]);
      assert.equal(posted[1][1].idempotency_key, posted[2][1].idempotency_key, 'the same message, so it is posted once');

      posted.length = 0;
      await press('Keep it private');
      await p.until(OPTIONS.title);
      assert.deepEqual(posted, [['homeroom-bot/actions/77', { choice: 'no' }]]);

      posted.length = 0;
      await p.page.getByRole('radio', { name: /By week/ }).click();
      await press(message('messages:botCards.options.pick'));
      await p.until(VOTE.title);
      assert.deepEqual(posted.map(([path, body]) => [path, body.value || body.content]), [['homeroom-bot/cards/903', 'B'], ['6/messages', 'B: By week']]);
      assert.equal(await p.page.locator('[data-rf-prev]').isDisabled(), true, 'nothing answered is gone back to');
    } finally { await p.close(); }
  });

  await t.test('a dismissed question can be brought back, and the plan behind it has its card at once', async () => {
    const waits = { ...QUESTIONS, ask: { ...QUESTIONS.ask, plan: true } };
    const p = await open(PHONE, { items: [waits, VOTE] });
    try {
      const { posted, press } = await chat(p);
      await p.until(QUESTIONS.title);
      assert.equal(await p.page.locator('[data-rf-also]').textContent(), message('communities:review.task.planToo'));
      const dismiss = async () => {
        await p.page.locator('[data-rf-page] [data-rf-desc-toggle]').click();
        await p.page.getByRole('button', { name: message('messages:ai.named.dismiss') }).click();
      };
      p.state.items = [PRIVATE, VOTE];
      await dismiss();
      assert.equal((await p.until(VOTE.title)).votes.length, 2);
      // The notice is over the card's buttons, not on them.
      const undo = p.page.getByRole('button', { name: message('communities:review.said.undo') });
      const [notice, row] = [await undo.boundingBox(), await p.page.locator('[data-rf-vrow]').boundingBox()];
      assert.ok(notice.y + notice.height <= row.y, `${JSON.stringify(notice)} ${JSON.stringify(row)}`);
      await p.page.waitForFunction((words) => document.querySelector('.rf-top-pos')?.textContent.includes(words), position(2, 3));
      p.state.items = [waits, VOTE];
      await undo.click();
      const back = await p.until(QUESTIONS.title);
      assert.equal(back.at, position(1, 3));
      assert.deepEqual(posted, [['homeroom-bot/asks/901/dismiss', {}], ['homeroom-bot/asks/901/dismiss', { undo: true }]]);
      p.state.items = [PRIVATE, VOTE];
      posted.length = 0;
      await press(message('messages:botCards.questions.youDecide'));
      await p.until(VOTE.title);
      assert.deepEqual(posted.map(([path, body]) => [path, body.action || body.content]),
        [['homeroom-bot/cards/901', 'skip'], ['6/messages', message('messages:botCards.questions.youDecideSay')]]);
      await p.page.locator('[data-rf-page] [data-rf-skip]').click();
      assert.equal((await p.until(PRIVATE.title)).act, message('messages:ai.pill.buildIt'));
    } finally { await p.close(); }
  });

  // A notice over a project's page (a release that has not gone live) takes its
  // room from the card, on a page loaded under it and on one it appears over.
  // On a phone the page used to end behind the tab bar by the notice's height,
  // and on a computer one that came later left the card as tall as it was.
  for (const [name, context] of [['a phone', PHONE], ['a short phone', SMALL], ['a computer', COMPUTER]]) {
    await t.test(`${name}: a notice over a project's page takes its room from the card, which ends where it did`, async () => {
      const p = await open(context, { items: [PLAN, VOTE], address: '/app/alpha/workshop?ws=needs' });
      const put = (heights) => p.page.evaluate((all) => {
        document.querySelectorAll('.a-notice').forEach((el) => el.remove());
        for (const height of all) {
          const el = document.createElement('div');
          el.className = 'a-notice';
          el.style.cssText = `flex: none; height: ${height}px`;
          document.querySelector('#dev-forum-scroll').prepend(el);
        }
      }, heights);
      const look = async () => {
        // The card is measured again as its room changes, so ask until two frames agree.
        await p.page.waitForFunction(() => {
          const el = document.querySelector('.rf-page').getBoundingClientRect();
          const now = `${el.top},${el.bottom}`;
          const same = window.stood === now;
          window.stood = now;
          return same;
        }, null, { polling: 100 });
        return p.page.evaluate(() => {
          const el = document.querySelector('.rf-page').getBoundingClientRect();
          const root = document.scrollingElement;
          return { top: Math.round(el.top), foot: Math.round(el.bottom), scrolls: root.scrollHeight - root.clientHeight };
        });
      };
      try {
        const bare = await look();
        for (const notices of [[79], [79, 60], []]) {
          await put(notices);
          await p.page.waitForFunction((top) => Math.round(document.querySelector('.rf-page').getBoundingClientRect().top) === top,
            bare.top + notices.reduce((sum, h) => sum + h, 0));
          const now = await look();
          assert.equal(now.foot, bare.foot, `under ${notices.length}: the card ends where it did`);
          assert.equal(now.scrolls, bare.scrolls, `under ${notices.length}: the page is no taller`);
        }
        // After the last card the page may be taller than the screen: its foot
        // is the last way on, clear of the tab bar.
        await p.to(VOTE);
        await p.page.locator('[data-rf-page] [data-rf-skip]').click();
        await p.page.waitForSelector('.rf-end');
        await p.page.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
        const { last, bar } = await p.page.evaluate(() => {
          const tabs = document.getElementById('platform-tabs').getBoundingClientRect();
          return {
            last: [...document.querySelectorAll('.wip-caught-doors > *')].at(-1).getBoundingClientRect().bottom,
            bar: tabs.top > 100 ? tabs.top : window.innerHeight,
          };
        });
        assert.ok(last <= bar, `the last way on ends at ${last}, the tab bar starts at ${bar}`);
      } finally { await p.close(); }
    });
  }

  await t.test('a project\'s own page: Back from a card\'s page is its Needs you again, and with nothing left it says so', async () => {
    const p = await open(PHONE, { items: [PLAN, BACK], address: '/app/alpha/workshop?ws=needs' });
    try {
      const opened = await p.to(BACK);
      assert.equal(opened.at, position(2, 2));
      await p.follow('[data-rf-act]', '/issues/702');
      await p.page.goBack();
      assert.equal((await p.until(BACK.title)).at, opened.at, 'on the card that was opened');

      await p.follow('[data-rf-act]', '/issues/702');
      p.state.items = [];
      await p.page.goBack();
      await p.page.waitForSelector('[data-needs-empty]', { timeout: 10000 });
      const words = await p.page.locator('#dev-workshop [data-rf-project]').innerText();
      assert.ok(words.includes(message('communities:reel.caughtUp.title')), words);
      assert.ok(words.includes(message('communities:reel.emptyProject').replace('{{project}}', ALPHA.name)), words);
    } finally { await p.close(); }
  });
});
