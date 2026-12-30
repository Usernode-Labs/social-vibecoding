'use strict';

// A room's declaration, from its .room.ts file: what Homeroom reads of it
// without running it, what it refuses, who may take part when the file does
// not say, how two versions compare, and what people are told of it.
// test:changed: when src/framework2/declarations.js (a room's rules are read there)

const test = require('node:test');
const assert = require('node:assert/strict');

const { compareDeclarations, declarationsHash, checkDeclarations } = require('../src/framework2/declarations');
const { readDeclarations, codeHashes, stub, filesOf } = require('../src/framework2/server-functions');
const { accessChanges } = require('../src/framework2/access-changes');
const rules = require('../src/framework2/table-rules');

const text = { type: 'text' };
const TABLES = {
  matches: { preset: 'owner', columns: { name: text } },
  results: { preset: 'owner', viaFunctions: ['add'], columns: { match: { type: 'ref', to: 'matches', required: true } } },
  boards: { preset: 'shared', columns: { name: text } },
  lines: { preset: 'shared', through: 'board', columns: { board: { type: 'ref', to: 'boards', required: true }, d: text } },
};
const file = (name, body) => `import { room } from 'homeroom/server';\nexport const ${name} = room({ ${body} });\n`;
const FINISH = "actions: { finish: { input: { points: { type: 'int', min: 0 } }, allow: { results: ['add'] }, async run(state, { db }) { state.over = true; } } }";
const read = (sources, tables = TABLES) => readDeclarations({ tables }, Object.keys(sources), (p) => sources[p]);
const roomOf = (body, tables) => { const got = read({ 'src/a.room.ts': file('match', body) }, tables); assert.ok(got.ok, JSON.stringify(got.problems)); return got; };
const problem = (body, name = 'match') => { const got = read({ 'src/a.room.ts': file(name, body) }); assert.equal(got.ok, false, body); return got.problems.join('\n'); };

test('a room is read from its file, code left out, and written in full', () => {
  const { declarations, files } = roomOf(`on: 'matches', ticksPerSecond: 20, live: { left: { type: 'bool' } }, start: () => ({}), tick(s) { s.n = 1; }, view: (s) => s, ${FINISH}`);
  assert.deepEqual(files, { match: 'src/a.room.ts' });
  const { actions, live, ...rest } = declarations.rooms.match;
  assert.deepEqual(rest, { act: ['members'], on: 'matches', ticksPerSecond: 20, upgrade: false, version: 1, view: true });
  assert.deepEqual(Object.keys(live), ['left']);
  assert.deepEqual(actions.finish.allow, { results: ['add'] });
  assert.equal(roomOf("on: 'matches'").declarations.rooms.match.ticksPerSecond, 0, 'no clock');
});

test('an app without a room has the declarations it had', () => {
  const { declarations } = checkDeclarations({ tables: TABLES });
  assert.equal(Object.hasOwn(declarations, 'rooms'), false);
  assert.equal(declarationsHash(read({}).declarations), declarationsHash(declarations));
});

test('who takes part, when the file does not say, is who adds to what follows the row', () => {
  const act = (on, tables = TABLES, more = '') => roomOf(`on: '${on}'${more}`, tables).declarations.rooms.match.act;
  assert.deepEqual(act('matches'), ['members']);
  assert.deepEqual(act('boards'), ['owner', 'editor'], 'who may add lines');
  assert.deepEqual(act('boards', { boards: TABLES.boards }), ['owner', 'editor'], 'nothing follows it');
  assert.deepEqual(act('boards', TABLES, ", act: ['people']"), ['owner', 'viewer', 'editor']);
  assert.deepEqual(act('matches', TABLES, ", act: ['owner']"), ['owner']);
});

test('what cannot be a room is refused, with its file', () => {
  for (const [body, said] of [
    ["on: 'nothing'", /not a declared table/],
    ["on: 'boards_people'", /not a declared table/],
    ["on: 'matches', ticksPerSecond: 30, tick() {}", /1 to 20/],
    ["on: 'matches', tick() {}", /both tick and ticksPerSecond/],
    ["on: 'matches', version: 2", /needs upgrade/],
    ["on: 'matches', act: ['editor']", /"?editor"? is not one of/],
    ["on: 'matches', actions: { go: {} }", /has no run/],
    ["on: 'matches', actions: { go: { allow: { nothing: ['add'] }, run() {} } }", /nothing/],
    ["on: TABLE", /plain values/],
    ["on: 'matches', hidden: true", /is not a key of a room/],
  ]) {
    const got = problem(body);
    assert.match(got, said, body);
    assert.match(got, /^src\/a\.room\.ts/, body);
  }
  assert.match(read({ 'src/a.server.ts': file('match', "on: 'matches'") }).problems.join(), /\.room\.ts file/);
  assert.match(readDeclarations({ tables: TABLES, rooms: {} }, [], () => '').problems.join(), /in a \.room\.ts file/);
  const twice = read({ 'src/a.room.ts': file('match', "on: 'matches'"), 'src/b.server.ts': "import { serverFunction } from 'homeroom/server';\nexport const match = serverFunction({ run() {} });" });
  assert.match(twice.problems.join(), /has a room named match too/);
});

test('the screen gets the names and none of the code', () => {
  const js = stub('src/a.room.ts', file('match', `on: 'matches', start: () => ({ secret: 1 }), ${FINISH}`));
  assert.equal(js, 'export const match = {"room":"match","actions":["finish"]};\n');
  assert.deepEqual(filesOf(['src/a.room.ts', 'src/a.ts', 'src/b.server.ts', 'a.room.ts']), ['src/a.room.ts', 'src/b.server.ts']);
});

test('two versions: a removed room or action breaks open pages, and a saved state is never left behind', () => {
  const of = (body) => (body ? roomOf(body) : read({})).declarations;
  const compare = (a, b) => compareDeclarations(of(a), of(b));
  const has = `on: 'matches', ${FINISH}`;
  assert.deepEqual(compare(has, has), compare(null, null), 'the same');
  assert.equal(compare(has, null).breaking.length > 0, true);
  assert.equal(compare(has, "on: 'matches'").breaking.length > 0, true);
  assert.equal(compare("on: 'matches'", has).breaking.length, 0, 'a new action');
  assert.equal(compare("on: 'matches'", "on: 'boards'").refusals.length > 0, true);
  assert.equal(compare("on: 'matches', version: 2, upgrade: (s) => s", "on: 'matches'").refusals.length > 0, true);
});

const version = (sources, tables = TABLES) => { const got = read(sources, tables); assert.ok(got.ok, JSON.stringify(got.problems)); return { d: got.declarations, code: codeHashes(got.files, (p) => sources[p] ?? null) }; };
const changes = (a, b) => accessChanges(a && a.d, b.d, { codeOf: (n) => (a.code[n] === b.code[n] ? null : 'changed') }).filter((i) => i.kind === 'room');

test('the people who vote are told who takes part and what its actions may do', () => {
  const none = version({});
  const plain = version({ 'src/a.room.ts': file('match', "on: 'matches'") });
  const owner = version({ 'src/a.room.ts': file('match', "on: 'matches', act: ['owner']") });
  const lends = version({ 'src/a.room.ts': file('match', `on: 'matches', ${FINISH}`) });
  const row = (before, after) => ({ use: true, before: before && { to: before, via: [] }, after: { to: after, via: [] } });
  assert.deepEqual(changes(none, plain), [{ kind: 'room', name: 'match', title: 'Match', on: 'Matches', effect: 'new', rows: [row(null, ['members'])] }]);
  assert.deepEqual(changes(plain, plain), []);
  assert.deepEqual(changes(owner, plain).map((i) => [i.effect, i.rows]), [['wider', [row(['author'], ['members'])]]]);
  assert.deepEqual(changes(plain, owner).map((i) => i.effect), ['narrower']);
  assert.deepEqual(changes(plain, lends).map((i) => [i.effect, i.rows]), [['wider', [{ table: 'Results', before: [], after: ['add'] }]]]);
  assert.deepEqual(changes(lends, none).map((i) => i.effect), ['gone']);
  const other = version({ 'src/a.room.ts': file('match', `on: 'matches', ${FINISH.replace('true', 'false')}`) });
  assert.deepEqual(changes(lends, other).map((i) => [i.effect, i.code]), [['code', 'changed']]);
  assert.deepEqual(changes(none, version({ 'src/a.room.ts': file('board', "on: 'boards', act: ['people']") }))[0].rows, [row(null, ['people'])]);
});

test('a room in words, for the review, and where it left the plan', () => {
  const sources = new Map([['src/a.room.ts', file('match', `on: 'matches', ${FINISH}`)]]);
  const report = (plan, now = sources) => rules.report({ manifest: { tables: TABLES }, base: { tables: TABLES }, plan, sources: now });
  const found = report(null);
  assert.deepEqual(found.rooms.map((r) => r.text), ['One for each row of `matches`, live. Watch: whoever sees the row. Take part: every project member. '
    + 'Beyond what they may do themselves, its action `finish` can add rows to `results`. Everybody who watches gets its whole state.']);
  assert.equal(found.lends, true, 'its code is reviewed whatever its size');
  assert.match(rules.lines(found), /^- Room `match`: One for each row/m);
  assert.match(rules.linesWithCode(found), /==== src\/a\.room\.ts ====/);
  const plan = (rooms) => `\`\`\`json\n${JSON.stringify({ rooms })}\n\`\`\``;
  assert.deepEqual(report(plan({ match: { on: 'matches', actions: { finish: { allow: { results: ['add'] }, does: 'x' } } } })).differences, []);
  assert.match(report(plan({ match: { on: 'matches', act: ['owner'], actions: { finish: { allow: { results: ['add'] } } } } })).differences.join(), /other rules than the plan.*Take part: who added the row/);
  assert.match(report(plan({ other: { on: 'matches' } })).differences.join(), /has a room other, and the change does not add it.*says nothing of the room match/s);
});
