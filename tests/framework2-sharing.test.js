'use strict';

// The "shared" preset as an author writes it (src/framework2/sharing.js): what
// it becomes, and what is refused with what words. Who may do what in a
// real database is tests/framework2-sharing-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/framework2/declarations');
const S = require('../src/framework2/schema');
const { sourceProblems, changeProblems, restrictedTables } = require('../src/framework2/tables-only');
const { SHAPES } = require('./lib/shared-shapes');

const normal = (tables) => D.normalizeDeclarations({ tables }).tables;
const problems = (tables) => {
  const got = D.checkDeclarations({ tables });
  return got.ok ? [] : got.errors.map((e) => e.message);
};
const refused = (tables, ...patterns) => {
  const list = problems(tables);
  for (const p of patterns) assert.ok(list.some((m) => p.test(m)), `${p} is not in:\n${list.join('\n')}`);
  assert.equal(list.length, patterns.length, list.join('\n'));
};
const text = { type: 'text' };
const to = (table, more) => ({ type: 'ref', to: table, ...more });
const clubs = (more = {}) => ({ preset: 'shared', columns: { name: text }, ...more });
const messages = (more = {}) => ({ preset: 'shared', through: 'club', columns: { club: to('clubs') }, ...more });
const ALL = { read: ['people'], add: ['people'], edit: ['people'], remove: ['people'] };

test('the short form: a shared table and one that follows it, everything else filled in', () => {
  const got = normal({ lists: { preset: 'shared', columns: {} }, items: { preset: 'shared', through: 'list', columns: { list: to('lists') } } });
  assert.deepEqual(Object.keys(got), ['items', 'lists', 'lists_people']);
  assert.deepEqual(got.lists.shared, { table: 'lists', through: null, roles: ['viewer', 'editor'], grants: {} });
  const all = ['owner', 'viewer', 'editor'];
  assert.deepEqual(got.lists.access, { read: { any: all, own: [] }, add: { any: ['members'], own: [] }, edit: { any: ['owner'], own: [] }, remove: { any: ['owner'], own: [] } });
  const write = { any: ['owner', 'editor'], own: [] };
  assert.deepEqual(got.items.access, { read: { any: all, own: [] }, add: write, edit: write, remove: write });
  // Always one row's, and gone with it, without the author saying so.
  assert.deepEqual(got.items.columns.list, { onDelete: 'cascade', required: true, to: 'lists', type: 'ref' });
  assert.ok(got.items.private && got.lists.private && got.lists_people.private);
  assert.deepEqual(Object.keys(got.lists_people.columns), ['person', 'role', 'row']);
  // The owner is on the row's people too, in a role only Homeroom writes.
  assert.deepEqual(got.lists_people.columns.role.oneOf, ['owner', 'viewer', 'editor']);
  assert.equal(got.lists_people.onOwnerDeleted, 'keep');
});

test('one meaning has one form: people is written out, members stands alone, own drops who any holds', () => {
  const got = normal({
    clubs: clubs({ roles: ['member', 'leader'], access: { read: ['members', 'people'] } }),
    messages: messages({ access: { read: ['leader', 'owner', 'member'], add: ['people'], edit: { own: ['people'], any: ['owner'] }, remove: [] } }),
  });
  assert.deepEqual(got.clubs.access.read, { any: ['members'], own: [] });
  assert.equal(got.clubs.private, false, 'every member reads it');
  assert.deepEqual(got.messages.access.read, got.messages.access.add);
  assert.deepEqual(got.messages.access.edit, { any: ['owner'], own: ['member', 'leader'] });
  assert.deepEqual(got.messages.access.remove, { any: [], own: [] });
});

test('no roles, no table of people', () => {
  assert.deepEqual(Object.keys(normal({ potlucks: clubs({ roles: [] }) })), ['potlucks']);
});

test('refused: words and roles that mean nothing', () => {
  refused({ clubs: clubs({ roles: ['owner', 'Boss', 'a', 'a'] }) }, /"owner" is Homeroom's own word.*its owner already/, /"Boss" is not a role name/, /"a" is listed twice/);
  refused({ clubs: clubs({ access: { edit: ['leader'], fly: [] } }) }, /"leader" is not one of "owner", "people", "members", "viewer", "editor"/, /"fly" is not one of "read", "add", "edit", "remove"/);
  refused({ clubs: clubs({ join: 'fan', grants: { editor: ['viewer', 'fan'], owner: [] } }) }, /join: "fan" is not one of its roles/, /grants\.editor: is a list of this table's roles/, /leave "owner" out/);
  refused({ clubs: clubs({ access: { edit: 'owner' } }) }, /is a list of who, or \{ "own"/);
  refused({ lists: { preset: 'members', roles: ['a'], columns: {} } }, /"roles" is only for a table with "preset": "shared"/);
  refused({ lists: { read: 'shared', write: 'shared', columns: {} } }, /read: "shared" is not one of/, /write: "shared" is not one of/);
});

test('refused: rights that cannot work', () => {
  const named = clubs({ roles: ['fan'] });
  refused({ clubs: named, messages: messages() }, /says who may read, add, edit, remove, because "clubs" names its own roles \("fan"\)/);
  refused({ clubs: named, messages: messages({ access: { read: ['fan'], add: ['fan'], edit: [] } }) }, /says who may remove,/);
  refused({ clubs: named, messages: messages({ access: { ...ALL, read: ['owner'], add: ['owner'], edit: { own: ['fan'] }, remove: [] } }) }, /"fan" may edit rows it cannot read/);
  refused({ clubs: named, messages: messages({ access: { ...ALL, read: { own: ['fan'], any: ['owner'] } } }) },
    /access\.edit: "fan" may edit rows it cannot read: add it to "read" for any row, not only their own/, /access\.remove: "fan" may remove rows/);
  refused({ clubs: clubs({ join: 'viewer' }) }, /people can only join what they can see/);
  refused({ clubs: clubs({ access: { add: ['owner'] } }) }, /leave "add" out/);
  refused({ clubs: clubs({ access: { read: ['owner'] } }) }, /everyone on a shared row can see it/);
  refused({ clubs: clubs(), messages: messages({ access: { read: ['members'] } }) }, /cannot see the row of "clubs" it belongs to/);
});

test('refused: a table tied to nothing it can follow', () => {
  refused({ clubs: clubs(), messages: messages({ through: 'clubs' }) }, /"clubs" is not a ref column of "messages" \(it has "club"\)/);
  refused({ clubs: { preset: 'members', columns: {} }, messages: messages() }, /points at "clubs", which is not a shared table/);
  refused({ clubs: clubs(), messages: messages(), likes: { preset: 'shared', through: 'message', columns: { message: to('messages') } } },
    /"messages" follows a shared table itself: give "likes" its own ref to that shared table/);
  refused({ clubs: clubs(), messages: messages({ roles: ['a'] }) }, /belongs on the shared table/);
  refused({ clubs: clubs(), messages: messages({ columns: { club: to('clubs', { required: false }) } }) }, /every row of "messages" belongs to a row of "clubs"/);
  refused({ clubs: clubs(), messages: messages({ columns: { club: to('clubs', { onDelete: 'setNull' }) } }) }, /go with the row of "clubs"/, /"setNull" needs an optional ref/);
});

test('refused: the table Homeroom makes, and a duplicate that would tell', () => {
  refused({ clubs: clubs(), clubs_people: { preset: 'members', columns: {} } }, /leave this table out: Homeroom makes "clubs_people" \(row, person, role\)/);
  refused({ ['c'.repeat(57)]: clubs() }, /at most 56 characters/);
  refused({ clubs: clubs({ unique: [['name']] }) }, /must include "owner_id": a duplicate's refusal/);
  assert.deepEqual(problems({ clubs: clubs({ access: { read: ['members'] }, unique: [['name']] }) }), []);
  assert.deepEqual(problems({ clubs: clubs(), messages: messages({ unique: [['club', 'created_at']] }) }), []);
  const till = { read: { own: ['editor'], any: ['owner'] }, add: ['owner', 'editor'], edit: [], remove: [] };
  refused({ clubs: clubs(), messages: messages({ access: till, unique: [['club', 'created_at']] }) }, /or "club" where everyone who may add or edit reads every row/);
});

test('a tables project may use it for new tables and for those it has', () => {
  const shared = D.normalizeDeclarations({ tables: { clubs: clubs(), messages: messages() } });
  const none = { read: () => '' };
  assert.deepEqual(sourceProblems([], shared, none), []);
  assert.deepEqual(restrictedTables(shared), ['clubs', 'messages'], 'the table Homeroom makes is not the author\'s to explain');
  assert.equal(sourceProblems([], shared, { ...none, firstVersion: true }).length, 2);
  assert.deepEqual(changeProblems(null, shared), []);
  const members = D.normalizeDeclarations({ tables: { clubs: { preset: 'members', columns: { name: text } } } });
  assert.deepEqual(changeProblems(members, shared), []);
  assert.deepEqual(changeProblems(shared, members), ['Keep the existing table messages.']);
  const wider = D.normalizeDeclarations({ tables: { clubs: clubs({ join: 'viewer', access: { read: ['members'] } }), messages: messages() } });
  assert.deepEqual(changeProblems(shared, wider), []);
  assert.deepEqual(D.compareDeclarations(shared, wider).reasons, ['data_access', 'data_previews'], 'any change of who asks for the second Yes');
  assert.deepEqual(D.compareDeclarations(shared, shared).secondYes, []);
});

test('the generator refuses a shared table whose rules are not whole', () => {
  const whole = () => structuredClone(D.normalizeDeclarations({ tables: SHAPES['club chat'] }));
  const broken = (change) => { const d = whole(); change(d.tables); return () => S.model.build(d); };
  assert.doesNotThrow(() => S.model.build(whole()));
  for (const change of [
    (t) => { delete t.clubs_people; }, (t) => { delete t.messages.access; }, (t) => { t.messages.shared.table = 'messages'; },
    (t) => { t.messages.access.read.any.push('boss'); }, (t) => { t.messages.columns.club.required = false; }, (t) => { t.clubs.write = 'members'; },
  ]) assert.throws(broken(change), { code: 'bad_declarations' });
});
