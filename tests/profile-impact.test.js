// The "Your impact" card on the viewer's own profile (#7370): the pure view
// it is shaped from, and the markup it draws. The server's half is in
// tests/me-summary.test.js, and its SQL runs against PostgreSQL in
// tests/profile-activity-postgres.test.js.
//
// Run with: node --test tests/profile-impact.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { message } = require('./lib/platform-i18n');
const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');

const STORE = 'frontend/src/features/profile/profile-store.js';
const CARD = 'frontend/src/features/profile/profile-impact.tsx';
const VIEW = 'frontend/src/features/profile/profile-view.tsx';
const store = loadTsx(STORE);

// The twelve Mondays ending 2026-11-30, oldest first.
function mondays(endMonday) {
  const end = new Date(`${endMonday}T00:00:00Z`);
  return Array.from({ length: 12 }, (_, i) => {
    const day = new Date(end);
    day.setUTCDate(day.getUTCDate() - 7 * (11 - i));
    return day.toISOString().slice(0, 10);
  });
}
const STARTS = mondays('2026-11-30');

function summary({ live = 7, votes = 4, requests = 3, challenges = 2, weeks } = {}) {
  return {
    merged: live,
    challenges: { done: challenges },
    impact: {
      totals: { votes, requests },
      weeks: weeks || STARTS.map((start, i) => ({
        start,
        live: i === 11 ? 2 : 0,
        votes: i === 11 ? 5 : 0,
        requests: i === 11 ? 1 : 0,
      })),
    },
  };
}

test('no impact, no card: a failed read or an older summary leaves it out', () => {
  assert.equal(store.impactView(null), null);
  assert.equal(store.impactView({ merged: 3 }), null, 'a summary with no impact');
  assert.equal(store.impactView({ impact: { totals: { votes: 1 } } }), null, 'no weeks');
});

test('four figures, a zero hidden, and the empty state only when all four are zero', () => {
  const view = store.impactView(summary());
  assert.deepEqual(view.figures.map((figure) => [figure.key, figure.value, figure.zero]), [
    ['live', '7', false],
    ['votes', '4', false],
    ['requests', '3', false],
    ['challenges', '2', false],
  ]);
  assert.equal(view.figures[1].label, message('profile:impact.votes', { count: 4 }));
  assert.equal(view.empty, false);

  const none = store.impactView(summary({ live: 0, votes: 0, requests: 0, challenges: 0 }));
  assert.equal(none.empty, true);
  assert.ok(none.figures.every((figure) => figure.zero), 'a zero says nothing');
});

test('the bars are against the busiest week, a quiet week is zero, and the ends are labelled', () => {
  // Totals: 2, 0, 4, then zeros. The busiest is 4.
  const weeks = STARTS.map((start, i) => ({
    start,
    live: i === 10 ? 2 : i === 9 ? 4 : 0,
    votes: 0,
    requests: 0,
  }));
  const { weeks: bars } = store.impactView(summary({ live: 0, votes: 0, requests: 0, challenges: 0, weeks }));
  assert.equal(bars.length, 12);
  assert.deepEqual(bars.map((bar) => bar.zero),
    [true, true, true, true, true, true, true, true, true, false, false, true]);
  assert.equal(bars[9].heightPct, 100);
  assert.equal(bars[10].heightPct, 50);
  assert.equal(bars[0].zero, true);
  assert.equal(bars[0].label, new Date(`${STARTS[0]}T00:00:00Z`)
    .toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }));
  assert.equal(bars[11].label, message('profile:impact.thisWeek'));
  assert.equal(bars[11].thisWeek, true);
  assert.deepEqual(bars.slice(1, 11).map((bar) => bar.label), new Array(10).fill(''),
    'only the first and last weeks carry a label');
  assert.equal(bars[10].spoken, message('profile:impact.weekSpoken', {
    week: new Date(`${STARTS[10]}T00:00:00Z`)
      .toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }),
    live: 2, votes: 0, requests: 0,
  }));
});

test('milestones: reached, the next one with what is left, the rest quiet', () => {
  const at = (live) => store.impactView(summary({ live })).milestones;
  assert.deepEqual(at(7).map((m) => [m.key, m.reached, m.next, m.toGo]), [
    ['1', true, false, null],
    ['10', false, true, message('profile:impact.toGo', { count: 3, number: '3' })],
    ['50', false, false, null],
  ]);
  assert.deepEqual(at(0).map((m) => [m.reached, m.next, m.toGo]), [
    [false, true, message('profile:impact.toGo', { count: 1, number: '1' })],
    [false, false, null],
    [false, false, null],
  ], 'nothing done yet still shows the first one, one to go');
  assert.deepEqual(at(60).map((m) => [m.reached, m.next, m.toGo]), [
    [true, false, null], [true, false, null], [true, false, null],
  ], 'all reached is no next');
});

test('the card draws the figures, the chart and the milestones', () => {
  const view = store.impactView(summary());
  const { ImpactCard } = loadTsx(CARD);
  const html = renderToHtml(createElement(ImpactCard, { impact: view }));
  assert.match(html, /<section id="profile-impact"/);
  assert.match(html, new RegExp(`<h2>${message('profile:impact.title')}</h2>`));
  assert.equal((html.match(/data-impact-figure=/g) || []).length, 4);
  assert.equal((html.match(/data-impact-week=/g) || []).length, 12);
  assert.equal((html.match(/data-impact-milestone=/g) || []).length, 3);
  assert.ok(html.includes(message('profile:impact.weekSpoken', {
    week: new Date(`${STARTS[11]}T00:00:00Z`)
      .toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }),
    live: 2, votes: 5, requests: 1,
  })), 'each bar says its week and counts for a screen reader');
  assert.ok(html.includes(message('profile:impact.chartLabel')), 'the chart has an accessible name');
  assert.ok(html.includes(message('profile:impact.reached')), 'a reached milestone says so');
});

test('a zero figure is hidden, and the empty card still shows the milestones', () => {
  const view = store.impactView(summary({ live: 0, votes: 0, requests: 3, challenges: 0 }));
  const { ImpactCard } = loadTsx(CARD);
  const html = renderToHtml(createElement(ImpactCard, { impact: view }));
  assert.match(html, /data-impact-figure="live" class="hidden"/);
  assert.match(html, /data-impact-figure="challenges" class="hidden"/);
  assert.doesNotMatch(html, /data-impact-figure="requests" class="hidden"/);

  const empty = renderToHtml(createElement(ImpactCard, {
    impact: store.impactView(summary({ live: 0, votes: 0, requests: 0, challenges: 0 })),
  }));
  assert.ok(empty.includes(message('profile:impact.empty')));
  assert.doesNotMatch(empty, /profile-impact-figures/);
  assert.equal((empty.match(/data-impact-milestone=/g) || []).length, 3, 'the milestones still show');
});

test('nothing is drawn on somebody else\'s profile', () => {
  const view = store.buildProfileView({
    open: true,
    data: { publicProfile: { username: 'ada', links: {} } },
    user: { username: 'me', links: {} },
  });
  assert.equal(view.kind, 'public');
  assert.ok(!('impact' in view));

  const mod = loadTsx(VIEW, {
    stubs: { './profile-store.js': { ...store, profileStore: { get: () => ({
      open: true, data: { publicProfile: { username: 'ada', links: {} } }, user: { username: 'me', links: {} },
    }), subscribe: () => () => {} } } },
  });
  const html = renderToHtml(createElement(mod.ProfileRoot, {}));
  assert.ok(!html.includes('profile-impact'));
});
