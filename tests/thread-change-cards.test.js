'use strict';

// 8 Dec 2026 (request #7529): the building card at the foot of a private
// thread with Homeroom bot (frontend/src/features/messages/thread-change-cards.tsx).
// 11 Dec 2026 (request #7677): a change's progress moved to its row in the
// task lists, so the change cards and the bar held under the thread's head
// are gone; only the building card stays, without its bar.
//
// Without a browser: what the building card says, and that the thread page
// mounts it and nothing else of the old cards. The server's side (startId,
// startedAt, typicalMinutes) is pinned by tests/private-thread-changes.test.js.
//
// Run with: node --test tests/thread-change-cards.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const DIR = 'frontend/src/features/messages';
const CARDS = `${DIR}/thread-change-cards.tsx`;
const CHANGES = `${DIR}/thread-changes.tsx`;

const APP = { slug: 'sample-garden', name: 'Sample Garden' };
const change = (over) => ({ key: 'request:12', kind: 'request', title: 'Night theme', app: APP, step: 'build', turn: 'building', busy: true, ...over });

test('a line carries where its part begins and its build clock; what is not a time or a count is dropped', () => {
  const { threadChangesOf } = loadTsx(CHANGES);
  const [line] = threadChangesOf([change({ startId: 120, startedAt: '2026-12-08T10:02:00Z', checking: true, typicalMinutes: 12 })]);
  assert.equal(line.startId, 120);
  assert.equal(line.startedAt, '2026-12-08T10:02:00.000Z');
  assert.equal(line.checking, true);
  assert.equal(line.typicalMinutes, 12);
  const [bad] = threadChangesOf([change({ startId: -3, startedAt: 'soon', checking: 'yes', typicalMinutes: 9999 })]);
  for (const field of ['startId', 'startedAt', 'checking', 'typicalMinutes']) assert.equal(field in bad, false, field);
});

test('the building card: one change is "building it" with the time left; several have a row each, and no bar', () => {
  const { buildRows, buildingWords, rowStatus, ThreadBuildingCard } = loadTsx(CARDS);
  const now = Date.parse('2026-12-08T10:10:00Z');
  const b = change({ key: 'b', title: 'Bigger buttons', startedAt: '2026-12-08T10:06:00Z', typicalMinutes: 8 });
  const late = change({ key: 'l', title: 'Late', startedAt: '2026-12-08T09:00:00Z', typicalMinutes: 8 });
  const clockless = change({ key: 'n', title: 'No clock' });
  const checks = change({ key: 'c', title: 'Checked', checking: true, startedAt: '2026-12-08T10:00:00Z', typicalMinutes: 20 });
  const line = change({ key: 's', title: 'Snooze for a day', step: 'plan', turn: 'line', busy: false });
  const vote = change({ key: 'v', step: 'vote', turn: 'you', busy: false });

  assert.deepEqual(buildRows([vote], now), [], 'nothing building or in line: no card');
  assert.equal(buildingWords([]), null);
  const [row] = buildRows([b], now);
  assert.equal(row.left, 4);
  assert.equal('done' in row, false, 'the building card draws no bar');
  assert.deepEqual(buildingWords([row]), {
    title: { id: 'messages:threadChanges.building.title' },
    sub: { id: 'messages:threadChanges.building.leftSub', values: { count: 4 } },
  });
  const [over] = buildRows([late], now);
  assert.equal(over.left, 0, 'past the usual time');
  assert.equal(buildingWords([over]).sub.id, 'messages:threadChanges.building.longerSub');
  const [none] = buildRows([clockless], now);
  assert.equal(none.left, null);
  assert.equal(buildingWords([none]).sub.id, 'messages:threadChanges.building.sub');
  assert.equal(buildingWords(buildRows([checks], now)).title.id, 'messages:threadChanges.building.checkingTitle');
  assert.equal(buildingWords(buildRows([line], now)).title.id, 'messages:threadChanges.building.lineTitle');

  // Building first, then what waits its turn, each in the thread's order.
  const rows = buildRows([line, b, vote, checks], now);
  assert.deepEqual(rows.map((r) => [r.change.key, r.state]), [['b', 'building'], ['c', 'checking'], ['s', 'line']]);
  assert.deepEqual(buildingWords(rows).title, { id: 'messages:threadChanges.building.many', values: { count: 2 } });
  assert.deepEqual(rowStatus(rows[0]), { id: 'messages:threadChanges.building.rowLeft', values: { count: 4 } });
  assert.deepEqual(rowStatus(rows[2]), { id: 'messages:threadChanges.turn.line' });
  assert.deepEqual(buildingWords(buildRows([line, line], now)).title, { id: 'messages:threadChanges.building.manyLine', values: { count: 2 } });

  assert.equal(renderToHtml(createElement(ThreadBuildingCard, { changes: [vote] })), '');
  const single = renderToHtml(createElement(ThreadBuildingCard, { changes: [line] }));
  assert.match(single, /^<div class="thread-building" data-thread-building="" data-thread-building-count="1" role="status">/);
  assert.ok(single.includes(message('messages:threadChanges.building.lineTitle')));
  assert.ok(single.includes('Snooze for a day') && single.includes('Sample Garden'), 'one change: its name and project over the title');
  assert.doesNotMatch(single, /data-thread-building-row/, 'one change: the title and sub carry it');
  assert.doesNotMatch(single, /thread-building-bar/, 'no bar: the request row carries it');
  const several = renderToHtml(createElement(ThreadBuildingCard, { changes: [b, line] }));
  assert.equal(several.split('data-thread-building-row=').length - 1, 2);
  assert.ok(several.includes('Bigger buttons') && several.includes('Snooze for a day'));
  assert.doesNotMatch(several, /data-thread-building-eyebrow/, 'several: each row names its change');
  assert.doesNotMatch(several, /thread-building-bar/, 'no bar on a row either');
});

test('the thread page mounts the building card and none of the old pinned cards', () => {
  const index = read(`${DIR}/index.tsx`);
  assert.doesNotMatch(index, /ThreadChangeCard\b/, 'no change card above a part of the thread');
  assert.doesNotMatch(index, /ThreadChangePins\b|createPinStore\b|cardPlaces\b/, 'nothing is held under the head');
  assert.doesNotMatch(index, /changePins|changeCards\b/, 'no store or places computed for them');
  // The gate keeps its #7529 name: tests/homeroom-bot-working.test.js pins
  // the page's structure by it, and #7677 only removes the cards it opened.
  assert.match(index, /const changeCardsOn = sheet && privateMine && hasThreadChanges\(privateWhere\);/);
  assert.match(index, /\{changeCardsOn \? <ThreadBuildingCard changes=\{privateWhere\?\.changes\} \/> : null\}\n\s*\{privateRoot && privateMine && root \? \(/,
    'the building card is the discussion card\'s last block, before the doors');
  assert.match(index, /<JumpToLatest scroller=\{scroller\} \/>\n\s*<ChatStatusLine className="messages-typing">/,
    'nothing is held between Jump to latest and the composer');
  assert.match(index, /const threadCards = threadCardsOf\(privateMine, privateMine\);/);
  // On the thread's own page the opening card says where the request went
  // again, since the bar that said it is gone.
  assert.match(index, /const changesSayIt = !sheet && showChanges && !privateWhere\?\.made/);

  const css = read('public/css/app.css');
  assert.doesNotMatch(css, /thread-change-card|thread-change-face|thread-change-pin|thread-building-bar/,
    'the removed markup has no rules left');
  assert.match(css, /\.thread-building-row-head \{ display: flex;/, 'the building card keeps its rows');
  // The five steps are still drawn on a request's, change's and status card.
  assert.match(css, /\.thread-change-steps \{/);
});

test('every word of the building card is in the catalog', () => {
  const catalog = JSON.parse(read('frontend/locales/en/messages.json'));
  const source = read(CARDS);
  const ids = [...source.matchAll(/'messages:(threadChanges\.(?:card|building)\.[A-Za-z.]+)'/g)].map((m) => m[1]);
  assert.ok(ids.length >= 10, `${ids.length} ids`);
  for (const id of ids) {
    const entry = catalog[id] || (catalog[`${id}_one`] && catalog[`${id}_other`]);
    assert.ok(entry, `${id} is in the catalog`);
  }
  for (const pair of ['threadChanges.building.leftSub', 'threadChanges.building.many', 'threadChanges.building.manyLine', 'threadChanges.building.rowLeft']) {
    assert.ok(catalog[`${pair}_one`] && catalog[`${pair}_other`], `${pair} counts`);
  }
  assert.deepEqual(Object.keys(catalog).filter((key) => key.startsWith('threadChanges.card.at.')), []);
});
