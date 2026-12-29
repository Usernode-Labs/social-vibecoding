'use strict';

// What a change does to who can see and change an app's data, from two
// versions' declared rules to the block people read before they vote: what
// counts as opening something, what is said of server functions and their
// code, and that nothing is said when nothing changes. No model anywhere.
// test:changed: when src/framework2-platform/change-access.js (its rows are shaped here)

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DATABASE_URL ||= 'postgres://usernode:test@db.example.test:5432/usernode';

const { EFFECTS, accessChanges, titleOf } = require('../src/framework2/access-changes');
const { shape } = require('../src/framework2-platform/change-access');
const { readDeclarations, codeHashes } = require('../src/framework2/server-functions');
const { SHAPES } = require('./lib/shared-shapes');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const text = { type: 'text' };
const list = (preset, more = {}) => ({ preset, columns: { t: text }, ...more });
const fn = (name, declares = '', body = 'return 1;') => `import { serverFunction } from 'homeroom/server';\nexport const ${name} = serverFunction({ ${declares} async run() { ${body} } });\n`;

/** A version of an app, as its release records it. */
function version(tables, sources = {}) {
  const read = (p) => sources[p] ?? null;
  const got = readDeclarations({ tables }, Object.keys(sources), read);
  assert.ok(got.ok, JSON.stringify(got.problems));
  return { declarations: got.declarations, code: codeHashes(got.files, read) };
}
const changes = (a, b) => accessChanges(a && a.declarations, b.declarations, { codeOf: (n) => (a.code[n] === b.code[n] ? null : 'changed') });
const who = (h) => (h ? [...h.to, ...h.via].join('+') : null);
/** Each item in one line per fact. */
const told = (items) => items.map((i) => [i.effect, i.title, ...i.rows.map((r) => (r.table
  ? `${r.table}: ${r.before} > ${r.after}` : `${r.use ? 'use' : r.rights}: ${who(r.before)} > ${who(r.after)}`)), ...(i.code ? [i.code] : [])]);

const SEATS = { seats: list('owner') };
const CLOSED = { seats: list('owner', { viaFunctions: ['add', 'edit'] }) };
const signUp = (declares = "allow: { seats: ['add'] },", body) => ({ 'src/seats.server.ts': fn('signUp', declares, body) });

test('a first version says who may do what in each of its lists', () => {
  const first = (preset) => told(changes(null, version({ a: list(preset) })))[0].slice(2);
  assert.deepEqual(first('members'), ['read: null > anyone', 'add,edit,remove: null > members']);
  assert.deepEqual(first('owner'), ['read: null > anyone', 'add: null > members', 'edit: null > author', 'remove: null > admins+author']);
  assert.deepEqual(first('private'), ['read,edit,remove: null > author', 'add: null > members']);
  assert.deepEqual(first('hidden'), ['read,add,edit,remove: null > nobody']);
  const club = changes(null, version(SHAPES['club chat']));
  assert.deepEqual(club.map((i) => [i.title, i.of]), [['Clubs', undefined], ['Messages', 'Clubs']], 'a list that goes with another comes after it');
  assert.deepEqual(told(club)[0].slice(2), ['read: null > anyone', 'add: null > members', 'edit: null > author+role:Leader',
    'remove,give:Leader: null > author', 'give:Member: null > author+role:Leader+self']);
  assert.deepEqual(told(club)[1].slice(2), ['read,add: null > people', 'edit: null > own:people', 'remove: null > owner+role:Leader+own:people']);
  for (const tables of Object.values(SHAPES)) {
    const items = changes(null, version(tables));
    assert.equal(items.length, Object.keys(tables).length);
    assert.ok(items.every((i) => i.effect === 'new' && i.rows.length));
    assert.deepEqual(changes(version(tables), version(tables)), [], 'the same rules change nothing');
  }
});

test('opening is told from closing, and comes first', () => {
  const from = (a, b) => told(changes(version({ a: list(a) }), version({ a: list(b) })));
  assert.deepEqual(from('private', 'members'), [['wider', 'A', 'read: author > anyone', 'edit,remove: author > members']]);
  assert.deepEqual(from('members', 'private'), [['narrower', 'A', 'read: anyone > author', 'edit,remove: members > author']]);
  assert.deepEqual(from('private', 'owner'), [['wider', 'A', 'read: author > anyone', 'remove: author > admins+author']]);
  const mixed = changes(version({ a: list('private'), gone: list('members'), z: list('members') }),
    version({ a: list('private'), b: list('members'), z: list('private') }, { 'src/a.server.ts': fn('tidy', "allow: { a: ['read'] },") }));
  assert.deepEqual(mixed.map((i) => [i.effect, i.title]), [['wider', 'Tidy'], ['gone', 'Gone'], ['narrower', 'Z'], ['new', 'B']]);
  assert.deepEqual(EFFECTS, ['wider', 'changed', 'gone', 'code', 'narrower', 'new']);
});

test('a list left to an action, and what the action may do', () => {
  const open = version(SEATS);
  const closed = version(CLOSED, signUp());
  assert.deepEqual(told(changes(open, closed)), [
    ['narrower', 'Seats', 'add: members > functions+Sign up', 'edit: author > nobody'],
    ['new', 'Sign up', 'use: null > members', 'Seats: null > add'],
  ]);
  const both = signUp("allow: { seats: ['add', 'edit'] },");
  assert.deepEqual(changes(open, version(CLOSED, both)).map((i) => i.effect), ['narrower', 'new'], 'an action that takes over what the change closes');
  assert.deepEqual(changes(open, version(SEATS, both)).map((i) => i.effect), ['wider'], 'while it stays open, reaching every row is more');
  const read = signUp("allow: { seats: ['add', 'edit'], notes: ['read'] },");
  assert.deepEqual(changes(version({ ...SEATS, notes: list('private') }), version({ ...CLOSED, notes: list('private') }, read)).map((i) => i.effect),
    ['wider', 'narrower'], 'and reading what each kept to themselves always is');
  assert.deepEqual(told(changes(closed, version(CLOSED, signUp("allow: { seats: ['add', 'edit'] },")))),
    [['wider', 'Sign up', 'Seats: add > add,edit']], 'more rights are told as rights, not as other code');
  assert.deepEqual(told(changes(version(CLOSED, signUp("call: 'admin', allow: { seats: ['add'] },")), closed)),
    [['wider', 'Sign up', 'use: admins > members']]);
  assert.deepEqual(told(changes(closed, version(CLOSED))), [['gone', 'Sign up']]);
  assert.deepEqual(changes(open, version(SEATS, { 'src/c.server.ts': fn('count') })), [], 'one that does only what its caller may');
});

test('other code with the same rights is told; comments, layout and other functions are not', () => {
  const was = version(CLOSED, signUp());
  assert.deepEqual(told(changes(was, version(CLOSED, signUp(undefined, 'return 2;')))), [['code', 'Sign up', 'changed']]);
  assert.deepEqual(told(changes(was, version(CLOSED, signUp("allow: {}, call: 'admin',", 'return 2;')))),
    [['narrower', 'Sign up', 'use: members > admins', 'Seats: add > ', 'changed']], 'told beside what else changed');
  const [path, source] = Object.entries(signUp())[0];
  assert.deepEqual(changes(was, version(CLOSED, { [path]: `// why\n${source.replace(/ async/, '\n\n  async')}` })), []);
  assert.deepEqual(changes(was, version(CLOSED, { [path]: `${source}export const count = serverFunction({ async run() { return 3; } });\n` })), []);
  // What it imports is its code too, and what they import.
  const helper = (n) => version(CLOSED, { [path]: `import { limit } from './limit';\n${source.replace('return 1;', 'return limit;')}`,
    'src/limit.ts': "export { limit } from './n.ts';\n", 'src/n.ts': `export const limit: number = ${n};\n` });
  assert.deepEqual(told(changes(helper(3), helper(300))), [['code', 'Sign up', 'changed']]);
  assert.deepEqual(changes(helper(3), helper(3)), []);
});

test('what is not a change of access says nothing', () => {
  assert.deepEqual(changes(version({ a: list('members') }), version({ a: list('members', { columns: { t: text, more: text } }) })), []);
  assert.deepEqual(changes(version({ a: list('private') }), version({ b: list('private', { was: 'a' }) })), [], 'a new name for a list');
  assert.deepEqual([titleOf('sign_ups'), titleOf('signUp')], ['Sign ups', 'Sign up']);
});

test('a change\'s own version is compared with the one it was made from', () => {
  const row = (over) => {
    const [a, b] = [version(SEATS), version(CLOSED, signUp())];
    return { seq: 5, base_seq: 4, current_release: 9, from_seq: 4, module: 'm', from_module: null,
      from_declarations: a.declarations, from_function_code: a.code, declarations: b.declarations, function_code: b.code, ...over };
  };
  const state = (r, open = true) => { const s = shape(r, open); return s && [s.state, s.first, s.items.length]; };
  assert.deepEqual(state(row()), ['changes', false, 2]);
  assert.deepEqual(state(row(), false), ['changes', false, 2], 'and after it merged');
  assert.deepEqual(state(row({ base_seq: 0, from_seq: null })), ['changes', true, 2], 'the first version');
  assert.deepEqual(state({ current_release: 4 }), ['unknown', false, 0], 'its version is not built yet');
  assert.equal(shape({ current_release: 4 }, false), null, 'a decided change whose version is gone');
  assert.equal(shape(row({ base_seq: null }), false), null, 'one made before this was recorded, decided since');
  assert.deepEqual(state(row({ base_seq: null, from_seq: 9 })), ['changes', false, 2], 'an open one goes by the version serving now');
  const closed = row();
  const same = { ...closed, from_declarations: closed.declarations, from_function_code: null };
  assert.equal(shape(same, true).items[0].code, 'maybe', 'code nobody recorded may differ');
  assert.deepEqual(state({ ...same, from_module: 'm' }), ['same', false, 0], 'unless it was built into the same module');
});

test('people read it the same way on the card and the page, and what opens is never folded away', () => {
  const { AccessChanges, atRest } = loadTsx('frontend/src/features/dev-board/card/access-changes.tsx');
  const draw = (value, props = {}) => renderToHtml(createElement(AccessChanges, { value, ...props }));
  const words = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const of = (a, b, first = false) => ({ state: 'changes', first, items: changes(a, b) });
  const wider = draw(of(version({ notes: list('private') }), version({ notes: list('members') })));
  assert.match(words(wider), /Notes More access This includes what was added before\. See Before: whoever added it Now: everyone who can open the app Change and delete Before: whoever added it Now: all members/);
  const says = (a, b) => words(draw(of(version({ notes: a }), version({ notes: b })))).includes(message('changes:access.note.earlier'));
  assert.equal(says(list('members'), list('private')), false);
  assert.equal(says(list('members', { viaFunctions: ['add'] }), list('members')), false, 'only new entries');
  assert.equal(says(list('members', { viaFunctions: ['edit'] }), list('members')), true);
  const kept = (from, to) => words(draw(of(version({ notes: list('members', from) }), version({ notes: list('members', to) }))));
  assert.match(kept({}, { private: true }), /Notes Less access See Before: everyone who can open the app Now: all members $/);
  assert.match(kept({ private: true }, {}), /Notes More access This includes what was added before\. See Before: all members Now: everyone who can open the app $/);
  const lent = words(draw(of(version(SEATS), version(CLOSED, signUp()))));
  assert.ok(lent.indexOf('Seats Less access') < lent.indexOf('Sign up New'));
  assert.match(lent, /Sign up New An action\. It can do this to any entry, whoever uses it\. Use it all members In Seats Add/);
  assert.match(lent, /Seats Less access Add Before: all members Now: only through Sign up Change Before: whoever added it Now: nobody/);
  const first = words(draw(of(null, version(SHAPES['club chat']), true)));
  assert.doesNotMatch(first, / New /, 'everything in a first version is new');
  assert.match(first, /Choose who is Member whoever added it, Leader, members, for themselves/);
  assert.match(first, /Messages Goes with each entry of Clubs\./);
  assert.ok(draw({ state: 'same', first: false, items: [] }).includes(message('changes:access.same')));
  assert.ok(draw({ state: 'unknown', first: false, items: [] }).includes(message('changes:access.unknown')));
  for (const nothing of [null, undefined, {}, { state: 'other' }]) assert.equal(draw(nothing), '');
  const items = (...effects) => effects.map((effect, i) => ({ kind: 'list', name: `l${i}`, title: `L${i}`, effect, rows: [] }));
  const rest = (...effects) => atRest(items(...effects)).length;
  assert.equal(rest('wider', 'wider', 'changed', 'gone', 'code', 'narrower', 'new'), 5);
  assert.equal(rest('new', 'new', 'new', 'new'), 2);
  assert.equal(rest('new', 'new', 'new'), 3, 'one left over is drawn, not folded');
  const many = { state: 'changes', first: false, items: items('new', 'new', 'new', 'new') };
  assert.match(draw(many, { short: true }), /data-access-more=""[^>]*>Show 2 more</);
  assert.doesNotMatch(draw(many), /data-access-more/);
});
