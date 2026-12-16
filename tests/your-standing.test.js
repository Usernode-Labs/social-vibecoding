// The Challenges tab's "your standing" card: "#22 of 161 ranked". It is where
// the Me screen's rank and token allocation went when Me became the
// prototype's compact page. The Semi design (2026-10-16) took the season off
// it: no season name, no update note and no points by event. #5473 brought
// the update note back, shorter and with the right timing: a rank moves when
// others earn points, and the card now says so.
//
// Run with: node --test tests/your-standing.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { message } = require('./lib/platform-i18n');
const fs = require('node:fs');
const path = require('node:path');

const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');

const STANDING = 'frontend/src/features/leaderboard/my-standing.js';
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const RANKING = {
  scope: 'season', season_name: 'Season 3', rank: 3, total_points: 1750,
  total_participants: 12, terms_accepted: true, total_tokens: 0,
};

test('it says the rank among how many people, or nothing at all', () => {
  const { standingView } = loadTsx(STANDING);
  const view = standingView({ status: 'ready', ranking: RANKING, revealed: false });
  assert.equal(view.rank, 3);
  assert.equal(view.people, 12);
  assert.equal(view.pending, null);
  assert.equal(view.token.empty, true, 'no allocation: the token line is not drawn');
  for (const gone of ['season', 'sub', 'detail', 'note', 'breakdown']) {
    assert.equal(gone in view, false, `no ${gone}: the card names no season and keeps no breakdown`);
  }
  assert.equal(standingView({ status: 'ready', ranking: { ...RANKING, total_participants: null } }).people, 0,
    'an unknown count is 0, which the card leaves out');
  for (const state of [
    { status: 'idle', ranking: null },
    { status: 'none', ranking: null },
    { status: 'ready', ranking: { ...RANKING, rank: null, total_points: 0 } },
  ]) {
    assert.equal(standingView(state), null, `${state.status}: no card rather than "#–"`);
  }
});

test('the read is the ranking Me made, and the Reveal is remembered under the SAME key', () => {
  const src = read(STANDING);
  assert.match(src, /\/challenges-api\/me\/ranking\?season_id=active/);
  assert.doesNotMatch(src, /\/challenges-api\/me\/breakdown/, 'no breakdown read: nothing draws points by event');
  const { REVEAL_KEY } = loadTsx(STANDING);
  assert.equal(REVEAL_KEY, 'sv:profile_tokens_revealed',
    'someone who revealed the figure on Me is not asked again because it moved');
});

const renderCard = (state) => {
  const real = loadTsx(STANDING);
  const mod = loadTsx('frontend/src/features/leaderboard/your-standing.tsx', {
    stubs: { './my-standing.js': { ...real, myStandingStore: { get: () => state, subscribe: () => () => {} } } },
  });
  return renderToHtml(createElement(mod.YourStanding, {}));
};

test('the card reads "#3 of 12 ranked", inside the grid (polish N11: ranked, beside the event bar\'s "taking part")', () => {
  const html = renderCard({ status: 'ready', ranking: { ...RANKING, total_tokens: 4200 }, revealed: false });
  assert.match(html, /<section id="lb-your-standing" aria-label="Your standing"/);
  assert.match(html, /<span class="[^"]*text-2xl[^"]*">#3<\/span> of 12 ranked<\/p>/,
    'the rank drawn large, among how many people, in one message');
  assert.equal(message('leaderboard:standing.rankOf', { rank: 3, count: 12, number: '12' }), '<0>#3</0> of 12 ranked');
  // #3226: one line on what points are for, under the rank, before the tokens.
  const pointsNote = message('leaderboard:standing.pointsNote');
  assert.equal(pointsNote, 'Your place comes from the points you earn in challenges.');
  assert.ok(html.indexOf(pointsNote) > html.indexOf('of 12 ranked'), 'after the rank');
  assert.ok(html.indexOf(pointsNote) < html.indexOf('Token allocation'), 'before the token block');
  // #5473: under the points note, why the place can move with no activity,
  // and how soon the standings catch up.
  const updateNote = message('leaderboard:standing.updateNote');
  assert.equal(updateNote,
    'Your place updates live as new points are counted, so it can move even when you did nothing.');
  assert.ok(html.indexOf(updateNote) > html.indexOf(pointsNote), 'after the points note');
  assert.ok(html.indexOf(updateNote) < html.indexOf('Token allocation'), 'before the token block');
  assert.doesNotMatch(html, /Season 3|taking part|pts · you|Standings update|Points by event|<details/,
    'no season, no update note, no points by event');
  assert.match(html, /Token allocation/);
  assert.match(html, /blur-md select-none/, 'blurred until the one-time Reveal');
  assert.match(renderCard({ status: 'ready', ranking: { ...RANKING, total_participants: 0 } }),
    /<span class="[^"]*text-2xl[^"]*">#3<\/span><\/p>/, 'no count known: the rank alone');
  const pane = read('frontend/src/features/leaderboard/challenges-pane.tsx');
  const grid = pane.slice(pane.indexOf('<div id="tc-se-grid"'), pane.indexOf('<Grid view={state.grid} />'));
  assert.match(grid, /<YourStanding \/>/, 'first in #tc-se-grid, so it steps aside with a challenge page');
});

test('it says how many points behind the next place you are, and nothing when first (#6964)', () => {
  const { standingView } = loadTsx(STANDING);
  const view = (extra) => standingView({ status: 'ready', ranking: { ...RANKING, ...extra } });
  assert.equal(view({ next_rank: 2, points_to_next: 12 }).behind, '12 points behind #2');
  assert.equal(view({ next_rank: 2, points_to_next: 1 }).behind, '1 point behind #2');
  assert.equal(view({ next_rank: 1, points_to_next: 1500 }).behind, '1,500 points behind #1');
  assert.equal(message('leaderboard:standing.behind', { count: 12, points: '12', rank: 41 }), '12 points behind #41');
  for (const [why, extra] of [
    ['first place: the read carries neither number', { rank: 1 }],
    ['no gap known', { next_rank: 2 }],
    ['a zero says nothing', { next_rank: 2, points_to_next: 0 }],
    ['a place that is not ahead', { next_rank: 3, points_to_next: 12 }],
    ['no place of your own yet', { rank: null, total_points: 0, next_rank: 2, points_to_next: 12 }],
  ]) {
    const v = standingView({ status: 'ready', ranking: { ...RANKING, ...extra }, pending: 50 });
    assert.equal(v.behind, null, why);
  }

  const html = renderCard({ status: 'ready', ranking: { ...RANKING, next_rank: 2, points_to_next: 12 } });
  assert.match(html, /<p id="lb-your-standing-behind"[^>]*>12 points behind #2<\/p>/);
  assert.ok(html.indexOf('12 points behind #2') > html.indexOf('of 12 ranked'), 'under the place');
  assert.ok(html.indexOf('12 points behind #2') < html.indexOf(message('leaderboard:standing.pointsNote')),
    'before the notes');
  assert.doesNotMatch(renderCard({ status: 'ready', ranking: { ...RANKING, rank: 1 } }), /lb-your-standing-behind|behind #/,
    'first: no line and no empty element');
});

test('it says how many places you moved beside the place, and nothing when you did not (#6964)', () => {
  const { standingView } = loadTsx(STANDING);
  const view = (extra) => standingView({ status: 'ready', ranking: { ...RANKING, ...extra }, pending: 50 });
  assert.deepEqual(view({ rank_change: 3 }).moved, {
    up: true, text: 'Up 3 places', spoken: 'Up 3 places since the standings were last recorded',
  });
  assert.deepEqual(view({ rank_change: -2 }).moved, {
    up: false, text: 'Down 2 places', spoken: 'Down 2 places since the standings were last recorded',
  });
  assert.equal(view({ rank_change: 1 }).moved.text, 'Up 1 place');
  assert.equal(view({ rank_change: -1 }).moved.text, 'Down 1 place');
  for (const [why, extra] of [
    ['no earlier point: the read leaves the number out', {}],
    ['where you were: a zero says nothing', { rank_change: 0 }],
    ['not a whole number of places', { rank_change: 'x' }],
    ['no place of your own yet', { rank: null, total_points: 0, rank_change: 3 }],
  ]) assert.equal(view(extra).moved, null, why);

  const up = renderCard({ status: 'ready', ranking: { ...RANKING, rank_change: 3 } });
  assert.match(up, /of 12 ranked<span id="lb-your-standing-moved"[^>]*><span aria-hidden="true">\u2191 Up 3 places<\/span><span class="sr-only">Up 3 places since the standings were last recorded<\/span><\/span><\/p>/,
    'beside the place: an arrow and the words for the eye, one phrase for a screen reader');
  assert.match(renderCard({ status: 'ready', ranking: { ...RANKING, rank_change: -2 } }),
    /<span aria-hidden="true">\u2193 Down 2 places<\/span>/);
  assert.doesNotMatch(renderCard({ status: 'ready', ranking: { ...RANKING, rank_change: 0 } }),
    /lb-your-standing-moved|\u2191|\u2193/, 'unchanged: no element at all');
});

test('challenge points the standings have not caught up with keep the card (#3187)', () => {
  const { standingView } = loadTsx(STANDING);
  const empty = { ...RANKING, rank: null, total_points: 0 };
  const view = standingView({ status: 'ready', ranking: empty, pending: 1500, revealed: false });
  assert.ok(view, 'someone with 1,500 challenge points still sees the card');
  assert.equal(view.rank, null);
  assert.equal(view.pending, '1,500 pts earned, not in the standings yet');
  // #6735: the same line shows for a RANKED viewer whose new points the
  // standings have not counted yet — not only when the standing is empty.
  assert.equal(standingView({ status: 'ready', ranking: RANKING, pending: 1500 }).pending,
    '1,500 pts earned, not in the standings yet');
  assert.equal(standingView({ status: 'ready', ranking: RANKING, pending: 0 }).pending, null,
    'up to date: no line');

  const html = renderCard({ status: 'ready', ranking: empty, pending: 1500, revealed: false });
  assert.match(html, />Your standing<\/span>/, 'no rank yet: the card names itself');
  assert.match(html, /1,500 pts earned, not in the standings yet/);
  assert.match(html, /Your place comes from the points you earn in challenges\./,
    'the points note is there in the pending state too');
  assert.ok(html.indexOf(message('leaderboard:standing.updateNote')) > -1,
    'the update note (#5473) is there in the pending state too, under the points note');
  assert.doesNotMatch(html, /Standings update/, 'the old "every few hours" wording stays gone');
});

test('the ledger is read for every viewer with a season, and the gap to the ranking is what is pending', async () => {
  const { MyStanding, myStandingStore, ledgerPoints } = loadTsx(STANDING);
  assert.equal(ledgerPoints([{ activities_total: 500 }, { activities_total: 1000 }, { activities_total: 0 }, {}]), 1500);
  assert.equal(ledgerPoints(null), 0);

  const realFetch = globalThis.fetch;
  const run = async (ranking) => {
    const seen = [];
    globalThis.fetch = async (url) => {
      seen.push(url);
      let data = null;
      if (url.includes('/me/ranking')) data = ranking;
      else if (url.includes('/challenges-api/challenges?')) data = [{ activities_total: 500 }, { activities_total: 1000 }];
      return { ok: true, status: 200, json: async () => ({ success: true, data }) };
    };
    await MyStanding.load();
    return seen;
  };
  try {
    const seen = await run({ ...RANKING, season_id: 4, rank: null, total_points: 0 });
    assert.ok(seen.includes('/challenges-api/challenges?season_id=4'), 'the season the ranking resolved');
    assert.equal(myStandingStore.get().pending, 1500);
    // #6735: a RANKED viewer asks the ledger too — their points may be ahead
    // of the ranking even with a rank already stored.
    const ranked = await run({ ...RANKING, season_id: 4, total_points: 500 });
    assert.ok(ranked.includes('/challenges-api/challenges?season_id=4'), 'the ledger is always read');
    assert.equal(myStandingStore.get().pending, 1000, 'ledger 1,500 against a ranking of 500');
    await run({ ...RANKING, season_id: 4, total_points: 2000 });
    assert.equal(myStandingStore.get().pending, 0, 'the standings ahead of the ledger: nothing pending');
    const noSeason = await run({ ...RANKING, season_id: null });
    assert.deepEqual(noSeason, ['/challenges-api/me/ranking?season_id=active'],
      'no season to scope a ledger read to');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a fresh silent refresh bypasses the worker cache and keeps the card on transient failure', async () => {
  const realFetch = globalThis.fetch;
  try {
    const { MyStanding, myStandingStore } = loadTsx(STANDING);
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      let data = null;
      if (String(url).includes('/me/ranking')) data = { ...RANKING, season_id: 4, rank: 2, total_points: 2000 };
      else if (String(url).includes('/challenges-api/challenges?')) data = [{ activities_total: 2100 }];
      return { ok: true, status: 200, json: async () => ({ success: true, data }) };
    };
    await MyStanding.load({ fresh: true, silent: true });
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.init && call.init.cache, 'no-cache', `${call.url} asks for a fresh answer`);
      assert.equal(call.init.credentials, 'same-origin');
    }
    assert.equal(myStandingStore.get().status, 'ready');
    assert.equal(myStandingStore.get().ranking.rank, 2);
    assert.equal(myStandingStore.get().pending, 100);

    // A transient fault during a silent refresh keeps the rendered card.
    globalThis.fetch = async () => { throw new Error('offline'); };
    await MyStanding.load({ fresh: true, silent: true });
    assert.equal(myStandingStore.get().status, 'ready', 'the card stays on a transient failure');
    assert.equal(myStandingStore.get().ranking.rank, 2);

    // A secondary ledger failure keeps the previous pending count.
    globalThis.fetch = async (url) => {
      if (String(url).includes('/me/ranking')) {
        return { ok: true, status: 200, json: async () => ({ success: true, data: { ...RANKING, season_id: 4, rank: 1, total_points: 2500 } }) };
      }
      return { ok: false, status: 503, json: async () => ({ success: false }) };
    };
    await MyStanding.load({ fresh: true, silent: true });
    assert.equal(myStandingStore.get().ranking.rank, 1);
    assert.equal(myStandingStore.get().pending, 100, 'pending is retained when the ledger read fails');

    // Signed out / forbidden clears it, even silently.
    for (const status of [401, 403]) {
      globalThis.fetch = async () => ({ ok: false, status, json: async () => ({ success: false }) });
      await MyStanding.load({ fresh: true, silent: true });
      assert.equal(myStandingStore.get().status, 'none', `${status} clears the standing`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
