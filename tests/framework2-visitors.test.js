'use strict';

// A table open to people outside the project: `"visitors": "read"`
// (src/framework2/declarations.js). What it means, who may open one and when,
// and what everybody is told. What a visitor is answered is the table
// service's (runtime/wasm/tables/src/visitors.rs and its Postgres test), and
// framework2-people.test.js has the names.
// That opening one needs a second Yes is in explicit-approval-detect.test.js.
// test:changed: when src/framework2/react-conventions.md (its example is read here)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const D = require('../src/framework2/declarations');
const T = require('../src/framework2/tables-only');
const rules = require('../src/framework2/table-rules');
const agreed = require('../src/framework2/agreed-rules');
const review = require('../src/services/bot-review');
const live = require('../src/services/homeroom-bot-live');
const { stampApiVersion } = require('../src/framework2/frontend-build');
const { accessLines } = require('../src/framework2/access-lines');
const { openTables } = require('../src/framework2/sharing');

const COLUMNS = { round: { type: 'text', required: true, maxLength: 80 }, winner: { type: 'user' } };
const source = (more = {}, tables = {}) => ({ tables: { results: { preset: 'owner', ...more, columns: COLUMNS }, ...tables } });
const OPEN = { visitors: 'read' };
const read = (manifest) => D.normalizeDeclarations(manifest);
const problems = (declarations, options = {}) => T.sourceProblems([], declarations, { read: () => '', ...options });

test('it opens reading alone, on a table every member reads', () => {
  for (const [preset, write] of [['members', 'members'], ['owner', 'owner']]) {
    const { results } = read(source({ preset, ...OPEN })).tables;
    assert.deepEqual([results.read, results.write], ['anyone', write]);
  }
  assert.deepEqual(openTables(read(source(OPEN))), ['results']);
  assert.deepEqual(openTables(read(source())), []);
  const refused = (more) => D.checkDeclarations(source(more)).errors?.map((e) => `${e.path} ${e.message}`).join('; ') || '';
  for (const preset of ['private', 'hidden', 'shared']) {
    assert.match(refused({ preset, ...OPEN }), /only for a table every member reads: the members or owner preset/, preset);
  }
  for (const visitors of ['write', true, ['read'], '']) assert.match(refused({ visitors }), /visitors/, JSON.stringify(visitors));
});

test('a table that says nothing is written as it always was', () => {
  assert.equal(JSON.stringify(read(source())).includes('visitors'), false);
});

test('a live table is opened and closed again, and nothing else about it moves', () => {
  const [closed, open] = [read(source()), read(source(OPEN))];
  assert.deepEqual(problems(open), []);
  assert.deepEqual([T.changeProblems(closed, open), T.changeProblems(open, closed)], [[], []]);
  assert.deepEqual(T.changeProblems(closed, read(source({ preset: 'members', ...OPEN }))), ['Keep the existing rules for results.']);
  assert.deepEqual(T.changeProblems(open, read(source({ preset: 'private' }))), ['Keep the existing rules for results.']);
  assert.deepEqual(D.compareDeclarations(open, closed).refusals, []);
});

test('a first version opens none, whatever its creator agreed about members', () => {
  const said = /^Take "visitors" off results: a first version is for the project's members\./;
  const shared = problems(read(source({ preset: 'members', ...OPEN })), { firstVersion: true });
  assert.equal(shared.length, 1);
  assert.match(shared[0], said);
  const list = [{ table: 'results', what: 'results', who: 'author_changes' }];
  assert.deepEqual(agreed.problems(list, read(source())), []);
  const [first, ...rest] = agreed.problems(list, read(source(OPEN)));
  assert.match(first, said);
  assert.deepEqual(rest, [], 'the rest is judged as members see it');
});

test('a row that points at a closed table is pointed out', () => {
  const sets = { sets: { preset: 'members', ...OPEN, columns: { result: { type: 'ref', to: 'results' } } } };
  const [notice, ...rest] = T.notices(read(source({}, sets)));
  assert.match(notice, /^Visitors can read sets but not results, which sets\.result points at/);
  assert.deepEqual(rest, []);
  assert.deepEqual(T.notices(read(source(OPEN, sets))), []);
});

test('a closed table about an open one is pointed out: to visitors it looks empty', () => {
  const about = (preset) => T.notices(read(source(OPEN, { faults: { preset, columns: { result: { type: 'ref', to: 'results', onDelete: 'setNull' } } } })));
  const [notice, ...rest] = about('owner');
  assert.match(notice, /^Visitors can read results but not faults, whose rows point at it\. To them faults looks empty/);
  assert.deepEqual([rest, about('private')], [[], []], 'what people keep to themselves is empty for other members too');
});

test('the foot of the app says so', () => {
  assert.ok(accessLines(read(source(OPEN)), []).some((l) => l.startsWith('Results: ') && l.endsWith('Visitors can see them, but not who added them.')));
  assert.equal(accessLines(read(source()), []).join(' ').includes('Visitors'), false);
});

const report = (manifest, base, plan) => rules.report({ manifest, base, plan });

test('the change\'s page tells what is opened, closed or newly shown', () => {
  const text = (manifest, base) => report(manifest, base)?.tables.map((t) => t.text).join('\n') ?? null;
  assert.match(text(source(OPEN), source()), /can now see the rows, including the ones added before, but not who added them\.$/);
  assert.match(text(source(OPEN), { tables: {} }), /Visitors, who can open the app without being in the project, can see the rows too, but not who added them\.$/);
  assert.match(text(source(), source(OPEN)), /Visitors can no longer see the rows\.$/);
  const wider = source(OPEN);
  wider.tables.results.columns = { ...COLUMNS, note: { type: 'text' } };
  assert.match(text(wider, source(OPEN)), /New for visitors to see: `note`\.$/);
  assert.equal(text(source(OPEN), source(OPEN)), null, 'nothing about it changed');
});

test('the plan says which tables open, and the build is held to it', () => {
  const plan = (tables) => `\`\`\`json\n${JSON.stringify({ tables })}\n\`\`\``;
  const differences = (planned, manifest = source(OPEN), base = source()) => report(manifest, base, plan(planned)).differences;
  assert.deepEqual(differences({ results: OPEN }), [], 'an existing table is planned by this alone');
  assert.match(differences({})[0], /^The plan says nothing of visitors seeing results\.$/);
  const other = { other: { preset: 'members', columns: { a: { type: 'text' } } } };
  assert.match(differences({ results: OPEN, other: { preset: 'members' } }, source({}, other))[0], /^results was built with other rules than the plan\. .*Visitors/);
  assert.match(live.buildPrompt({ framework: 2, tablesStarter: 'react-vite', seed: { title: 'Show the results', body: '' }, buildNote: '- results', spec: plan({ results: OPEN }) }), /only `viaFunctions` or `visitors` exists already/);
});

test('the reviewer is told what to look for, and which columns show, only then', () => {
  const found = report(source(OPEN), source());
  assert.equal(found.visitors, true);
  assert.match(rules.linesWithCode(found), /Visitors can see these columns of `results`: round \(text\), winner \(a person, kept from visitors\)\./);
  assert.doesNotMatch(rules.lines(found), /these columns/, 'people read the rules');
  assert.match(review.rulesReviewerSystemPrompt(null, true), /Visitors are people outside the project/);
  assert.doesNotMatch(review.rulesReviewerSystemPrompt(null, false), /Visitors/);
});

test('the build tells the bar that something is open', () => {
  const page = '<!doctype html><head></head>';
  assert.match(stampApiVersion(page, 1, 'index.html', true), /<meta name="usernode-visitors" content="read">/);
  assert.doesNotMatch(stampApiVersion(page, 1, 'index.html'), /usernode-visitors/);
  assert.throws(() => stampApiVersion('<head><meta name="usernode-visitors"></head>', 1, 'index.html'), /the build stamps it/);
});

test('the guide\'s example is valid and offered', () => {
  const guide = fs.readFileSync(path.join(__dirname, '../src/framework2/react-conventions.md'), 'utf8');
  const [, example] = guide.split('## People outside the project')[1].match(/```json\n([\s\S]*?)```/);
  const declarations = read({ tables: JSON.parse(`{${example}}`) });
  assert.deepEqual([problems(declarations), openTables(declarations)], [[], ['results']]);
});
