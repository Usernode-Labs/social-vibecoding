'use strict';

// Visitors: people who open a shared app without being in its project. They
// see what every member sees, less a table marked "private" (sharing.js,
// openToVisitors). Here: which tables those are, whose pass says so, and what
// everybody is told. What the database answers is
// framework2-sharing-postgres.test.js, what a visitor is sent is the table
// service's (runtime/wasm/tables/src/visitors.rs), and
// framework2-people.test.js has the names.

const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/framework2/declarations');
const rules = require('../src/framework2/table-rules');
const { accessLines } = require('../src/framework2/access-lines');
const { openToVisitors } = require('../src/framework2/sharing');
const { accessChanges } = require('../src/framework2/access-changes');
const { passClaims } = require('../src/shared/pass-claims');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const columns = { note: { type: 'text' } };
const read = (tables) => D.normalizeDeclarations({ tables });
const one = (table) => read({ results: { ...table, columns } });

test('what every member sees is open, unless it is marked private', () => {
  const open = (table) => openToVisitors(one(table).tables.results);
  for (const preset of ['members', 'owner']) {
    assert.equal(open({ preset }), true, preset);
    assert.equal(open({ preset, private: true }), false, `${preset}, private`);
  }
  assert.equal(open({ preset: 'shared', access: { read: ['members'] } }), true);
  for (const table of [{ preset: 'private' }, { preset: 'hidden' }, { preset: 'shared' }]) assert.equal(open(table), false, table.preset);
});

test('only a table pass of somebody outside the project says visitor', () => {
  const claims = (over) => passClaims({ appId: 1, ses: 0, db: 'app_x', scope: 'tables', declHash: 'a'.repeat(64), userId: 7, role: 'signed_in', visitor: true, ...over });
  assert.equal(claims().visitor, true);
  assert.equal(claims({ userId: null, role: 'guest' }).visitor, true);
  assert.equal('visitor' in claims({ visitor: false }), false, 'every other pass is written as before');
  for (const over of [{ role: 'member' }, { role: 'admin' }, { scope: 'watch', declHash: null }, { scope: 'fn', moduleHash: 'b'.repeat(64) }]) {
    assert.throws(() => claims(over), /visitor/, JSON.stringify(over));
  }
});

test('the foot of the app says so, where there is something to see', () => {
  const said = 'If the app is shared outside the project, visitors can see what every member can see, but not who added it.';
  assert.equal(accessLines(one({ preset: 'members' }), []).at(-1), said);
  assert.equal(accessLines(one({ preset: 'owner' }), []).at(-1), said);
  const kept = accessLines(one({ preset: 'owner', private: true }), []);
  assert.ok(kept.some((l) => l.startsWith('Results: ') && l.endsWith('Visitors never see them.')));
  assert.equal(kept.includes(said), false);
  assert.equal(accessLines(one({ preset: 'private' }), []).join(' ').toLowerCase().includes('visitors'), false);
});

test('a change\'s page says what visitors would see, and marking a list private is less access', () => {
  const manifest = (more) => ({ tables: { results: { preset: 'owner', ...more, columns } } });
  const said = (now, base, plan) => rules.lines(rules.report({ manifest: now, base, plan }));
  const none = { tables: {} };
  assert.match(said(manifest(), none), /- Visitors: if the app is shared outside the project, they see `results`, but not who added the rows\./);
  assert.doesNotMatch(said(manifest({ private: true }), none), /- Visitors:/);
  assert.match(said(manifest({ private: true }), manifest()), /Visitors never see it\. This is a change, also for the rows already there\./);
  const plan = (table) => `\`\`\`json\n${JSON.stringify({ tables: { results: table } })}\n\`\`\``;
  assert.doesNotMatch(said(manifest({ private: true }), manifest(), plan({ private: true })), /Not as planned/);
  assert.match(said(manifest(), manifest({ private: true }), plan({ private: true })), /Not as planned: results/);

  const version = (more) => read(manifest(more).tables);
  const change = (before, after) => accessChanges(version(before), version(after), { codeOf: () => null });
  const [closed] = change({}, { private: true });
  const see = { rights: ['read'], before: { to: ['anyone'], via: [] }, after: { to: ['members'], via: [] }, more: false };
  assert.deepEqual([closed.effect, closed.rows], ['narrower', [see]]);
  const [opened] = change({ private: true }, {});
  assert.deepEqual([opened.effect, opened.rows], ['wider', [{ ...see, before: see.after, after: see.before, more: true }]]);
});

test('a new project\'s plan says so, unless all its data is somebody\'s own or kept by the app', () => {
  const { PlanChoices } = loadTsx('frontend/src/features/messages/bot-plan-view.tsx');
  const says = (question) => renderToHtml(createElement(PlanChoices, { picked: [null], onPick: () => {}, idBase: 'p',
    questions: [{ accessId: 'a1', question: 'Who can see and change it?', options: ['Agree'], ...question }] })).includes('data-bot-plan-visitors');
  const agreed = (...who) => says({ preset: 'rules', data: who.map((w, i) => ({ what: `Data ${i}`, who: w })) });
  for (const who of ['everyone', 'author_changes', 'other', 'app_changes']) assert.equal(agreed('author_only', who), true, who);
  for (const who of ['author_only', 'group_only', 'app_shows', 'app_rules']) assert.equal(agreed(who), false, who);
  assert.equal(says({ preset: 'members' }), true);
});
