'use strict';
// #3648: every points activity says when it happened. The standings
// drill-down's activity list showed only the reason and the points; it draws
// ./activity-row.tsx, which adds the day and time from the `activity_at` the
// API already returns. (The Challenges tab's profile overlay drew it too,
// until the overlay retired with the Semi design, 2026-10-16.)
//
// The expectations are built with the same Intl options in the test's own
// timezone, so the suite holds wherever it runs; the date-only case is read
// in UTC by design and is asserted literally.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROW = 'frontend/src/features/leaderboard/activity-row.tsx';
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const mod = loadTsx(ROW);
const NOW = new Date('2026-10-08T09:00:00Z');

test('a timed activity shows weekday, date and time, in local time', () => {
  const iso = '2026-10-02T16:32:00.000Z';
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(d);
  const when = mod.activityWhen(iso, { now: NOW });
  assert.ok(when);
  assert.equal(when.text, `${day} · ${time}`);
  assert.doesNotMatch(when.text, /2026/, 'the current year is dropped');
  assert.match(when.title, /2026/, 'the title keeps it');
  assert.ok(when.title.endsWith(time), 'and the time');
  assert.equal(when.iso, iso);
});

test('an earlier year keeps its year', () => {
  const when = mod.activityWhen('2025-10-02T16:32:00.000Z', { now: NOW });
  assert.match(when.text, /2025/);
});

test('explicit occurrence precision shows genuine noon and midnight times in the viewer timezone', () => {
  for (const iso of ['2026-10-02T12:00:00.000Z', '2026-10-02T00:00:00.000Z']) {
    const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
    const when = mod.activityWhen(iso, { now: NOW, precision: 'instant' });
    assert.ok(when.text.endsWith(` · ${time}`));
    const html = renderToHtml(createElement(mod.ActivityRow, {
      text: 'Tried Chess', points: '+10', at: iso, precision: 'instant',
    }));
    assert.match(html, / · /);
  }
});

test('explicit old day precision is honored without guessing from the timestamp hour', () => {
  const when = mod.activityWhen('2026-10-02T00:00:00.000Z', { now: NOW, precision: 'day' });
  assert.doesNotMatch(when.text, / · /);
});

test('a date-only credit (pinned to noon UTC by the scorer) shows no time', () => {
  const d = new Date('2026-10-02T12:00:00.000Z');
  const day = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(d);
  const noon = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(d);
  const when = mod.activityWhen('2026-10-02T12:00:00.000Z', { now: NOW });
  assert.equal(when.text, day, 'the calendar day alone, read in UTC');
  assert.ok(!when.title.includes(noon), 'and no invented time in the title either');
  // One millisecond off noon is a real time.
  assert.match(mod.activityWhen('2026-10-02T12:00:00.001Z', { now: NOW }).text, / · /);
});

// #7782: an older server sends no precision. A row saved at exactly midnight
// UTC only knows its day, so it must not print an invented "12:00 AM".
test('#7782: with no precision, midnight UTC draws the date alone', () => {
  const iso = '2026-10-02T00:00:00.000Z';
  const day = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
    .format(new Date(iso));
  const when = mod.activityWhen(iso, { now: NOW });
  assert.equal(when.text, day, 'the calendar day alone, read in UTC');
  assert.doesNotMatch(when.text, / · /, 'no time and no separator');
  const html = renderToHtml(createElement(mod.ActivityRow, { text: 'Joined a community', points: '+100', at: iso }));
  const drawn = html.match(/data-activity-when=""[^>]*>([^<]+)</)[1];
  assert.equal(drawn, day);
});

test('a missing or bad timestamp draws no date line', () => {
  for (const v of [null, undefined, '', 'not a date']) {
    assert.equal(mod.activityWhen(v), null);
  }
  const html = renderToHtml(createElement(mod.ActivityRow, { text: 'Tried Chess', points: '+10', at: null }));
  assert.doesNotMatch(html, /<time/);
  assert.match(html, /Tried Chess/);
  assert.match(html, /\+10/);
});

test('the row renders the reason, the date and the points', () => {
  const html = renderToHtml(createElement(mod.ActivityRow, {
    text: 'Sent feedback on RecipeBot', points: '+250', at: '2026-10-02T16:32:00.000Z',
  }));
  assert.match(html, /Sent feedback on RecipeBot/);
  assert.match(html, /<time[^>]*dateTime="2026-10-02T16:32:00.000Z"|<time[^>]*datetime="2026-10-02T16:32:00.000Z"/);
  assert.match(html, /data-activity-when/);
  assert.match(html, /\+250/);
});

// #3200: a graded activity also says why it earned its points — the grader's
// own short reason, under the label and above the date, in the same small
// muted text as the date so it reads as part of the entry.
test('a graded activity shows the grader\'s reason between the label and the date (#3200)', () => {
  const reason = 'Says what broke, where, and what was expected.';
  const html = renderToHtml(createElement(mod.ActivityRow, {
    text: 'Reported a reproducible bug.', points: '+250', at: '2026-10-02T16:32:00.000Z', reason,
  }));
  const line = message('leaderboard:activity.gradeReason', { reason });
  assert.equal(line, 'Why: Says what broke, where, and what was expected.');
  assert.ok(html.includes(`>${line}</span>`), 'the catalog text is drawn');
  const reasonAt = html.indexOf('data-activity-reason');
  const labelAt = html.indexOf('Reported a reproducible bug.');
  const timeAt = html.indexOf('<time');
  assert.ok(reasonAt > -1, 'the line carries the data-activity-reason hook');
  assert.ok(labelAt < reasonAt && reasonAt < timeAt, 'and sits between the label and the date');
});

test('no reason, or a blank one, draws nothing and the markup is what it always was', () => {
  for (const reason of [undefined, null, '', '   ']) {
    const html = renderToHtml(createElement(mod.ActivityRow, {
      text: 'Sent a testnet transaction.', points: '+100', at: '2026-10-02T10:00:00.000Z', reason,
    }));
    assert.ok(!html.includes('data-activity-reason'), `no reason line for ${JSON.stringify(reason)}`);
    assert.match(html, /<time/, 'the date line is unaffected');
  }
});

test('the standings drill-down draws the shared row and passes activity_at through', () => {
  const src = read('frontend/src/features/leaderboard/topochain-standings.tsx');
  assert.match(src, /import \{ ActivityRow \} from '\.\/activity-row';/, 'the drill-down imports the row');
  assert.match(src, /<ActivityRow [^>]*at=\{a\.at\}/, 'and hands it the timestamp');
  assert.match(read('frontend/src/features/leaderboard/topochain-leaderboard.js'), /at: a\.activity_at \|\| null,/,
    'its view module passes activity_at through');
  // The Challenges tab's profile overlay, the other list, retired with the
  // participants it was opened from. A challenge's page draws the row for its
  // own credits, from its own module (#3247).
  assert.doesNotMatch(read('frontend/src/features/leaderboard/challenges-pane.tsx'), /ActivityRow/);
  assert.match(read('frontend/src/features/leaderboard/challenge-credits.tsx'), /<ActivityRow\s[^>]*at=\{credit\.at\}/);
  assert.doesNotMatch(read('frontend/src/features/leaderboard/topochain-challenges.js'), /profileView/);
});

test('#3247: with an href the words are a link in the accent; without one the row is unchanged', () => {
  const props = { text: 'Add a dark mode', points: '+500', at: '2026-10-02T16:32:00.000Z', precision: 'instant' };
  const plain = renderToHtml(createElement(mod.ActivityRow, props));
  assert.doesNotMatch(plain, /<a /);
  assert.match(plain, /<span class="block text-zinc-600 dark:text-zinc-300">Add a dark mode<\/span>/);
  const linked = renderToHtml(createElement(mod.ActivityRow, { ...props, href: '#app/one/dev/changes/7' }));
  assert.match(linked, /<a href="#app\/one\/dev\/changes\/7" class="[^"]*text-violet-700[^"]*">Add a dark mode<\/a>/);
  assert.match(linked, /\+500/);
  assert.match(linked, /data-activity-when/);
});

test('#6479: with a zone picked, a timed activity reads in that zone and a date-only credit keeps its UTC day', () => {
  const zone = loadTsx('frontend/src/lib/time-zone.ts', { cache: false });
  const row = loadTsx(ROW, { cache: false, stubs: { '../../lib/time-zone': zone } });
  const iso = '2026-10-02T16:32:00.000Z';
  const d = new Date(iso);
  try {
    zone.setTimeZone('Asia/Tokyo');
    // 16:32 UTC is 01:32 on Saturday the 3rd in Tokyo.
    const day = new Intl.DateTimeFormat(undefined, { timeZone: 'Asia/Tokyo', weekday: 'short', month: 'short', day: 'numeric' }).format(d);
    const time = new Intl.DateTimeFormat(undefined, { timeZone: 'Asia/Tokyo', hour: 'numeric', minute: '2-digit' }).format(d);
    assert.equal(row.activityWhen(iso, { now: NOW }).text, `${day} · ${time}`);
    assert.match(day, /3/, `the calendar day is Tokyo's, got ${day}`);

    zone.setTimeZone('America/Los_Angeles');
    const la = new Intl.DateTimeFormat(undefined, { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }).format(d);
    assert.ok(row.activityWhen(iso, { now: NOW }).text.endsWith(` · ${la}`), 'and moves when the zone does');

    const credit = row.activityWhen('2026-10-02T12:00:00.000Z', { now: NOW, precision: 'day' });
    const utcDay = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date('2026-10-02T12:00:00.000Z'));
    assert.equal(credit.text, utcDay, 'a credit for a whole day keeps its day');
  } finally {
    zone.setTimeZone(null);
  }
});

// #6967: the challenge History tab's two extra lines. A credit that did not
// count says why, under the label; every credit says when the points were
// written, under the day it happened. Both are optional, and a row without
// them is exactly the row Standings and "What counted" draw.
test('#6967: a note says why an action did not count, between the label and the date', () => {
  const note = message('leaderboard:history.reason.earlierWeek');
  const html = renderToHtml(createElement(mod.ActivityRow, {
    text: 'Reported a broken map tile', points: '+250', at: '2026-10-02T16:32:00.000Z',
    credited: '2026-10-02T12:00:00.000Z', note,
  }));
  const labelAt = html.indexOf('Reported a broken map tile');
  const noteAt = html.indexOf('data-activity-note');
  const timeAt = html.indexOf('<time');
  assert.ok(noteAt > -1, 'the line carries the data-activity-note hook');
  assert.ok(html.includes('From an earlier week.'), 'the catalog text is drawn');
  assert.ok(labelAt < noteAt && noteAt < timeAt, 'and sits under the label, above the date');
});

test('#6967: credited says when the points were written, after the day it happened', () => {
  const d = new Date('2026-10-02T12:00:00.000Z');
  const day = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(d);
  const html = renderToHtml(createElement(mod.ActivityRow, {
    text: 'Sent feedback on RecipeBot', points: '+250', at: '2026-09-30T10:00:00.000Z',
    precision: 'instant', credited: '2026-10-02T18:00:00.000Z',
  }));
  const line = message('leaderboard:history.credited', { day });
  const whenAt = html.indexOf('data-activity-when');
  const creditedAt = html.indexOf('data-activity-credited');
  assert.ok(creditedAt > whenAt, 'the Credited line comes after the date');
  assert.ok(html.includes(`>${line}</time>`), 'the catalog text is drawn');
  assert.match(html, /data-activity-credited=""/);
});

test('#6967: without note or credited the row\'s markup is what it always was', () => {
  const html = renderToHtml(createElement(mod.ActivityRow, {
    text: 'Joined Game Corner', points: '+500', at: '2026-10-02T10:00:00.000Z',
  }));
  assert.ok(!html.includes('data-activity-note'));
  assert.ok(!html.includes('data-activity-credited'));
  assert.doesNotMatch(html, /Credited/);
  assert.equal((html.match(/<time/g) || []).length, 1, 'one date line only');
});

// #7486: the points history stamped a whole scorer run's minute on every
// credit, so actions hours apart read as one moment. Each line now carries
// the action's own time, and a credit whose time was never recorded shows its
// date alone.
test('#7486: two credits hours apart on one day draw two different times', () => {
  const morning = '2026-10-02T09:41:00.000Z';
  const afternoon = '2026-10-02T13:05:00.000Z';
  const first = mod.activityWhen(morning, { now: NOW, precision: 'instant' });
  const second = mod.activityWhen(afternoon, { now: NOW, precision: 'instant' });
  assert.notEqual(first.text, second.text, 'two actions hours apart no longer share a minute');
  const html = renderToHtml(createElement('ul', null,
    createElement(mod.ActivityRow, { text: 'Joined a community', points: '+100', at: morning, precision: 'instant' }),
    createElement(mod.ActivityRow, { text: 'Created an app', points: '+100', at: afternoon, precision: 'instant' }),
  ));
  const whens = [...html.matchAll(/data-activity-when=""[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.equal(whens.length, 2);
  assert.notEqual(whens[0], whens[1], 'the two rows show different times');
  assert.match(whens[0], / · /);
  assert.match(whens[1], / · /);
});

test('#7486: a day-only credit at the noon anchor shows its date alone, with no separator', () => {
  const iso = '2026-10-02T12:00:00.000Z';
  const day = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(iso));
  const when = mod.activityWhen(iso, { now: NOW, precision: 'day' });
  assert.equal(when.text, day);
  assert.doesNotMatch(when.text, / · /, 'no time and no separator');
  const html = renderToHtml(createElement(mod.ActivityRow, {
    text: 'Block production is on', points: '+100', at: iso, precision: 'day',
  }));
  assert.match(html, /data-activity-when=""[^>]*>([^<]+)</);
  const drawn = html.match(/data-activity-when=""[^>]*>([^<]+)</)[1];
  assert.equal(drawn, day);
});
