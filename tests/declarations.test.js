// A new-framework app's declarations (src/framework2/declarations.js; app
// framework v2 step 2, STEP2-BACKEND-DESIGN.md B3, B6, B8, B10, B11 and
// STEP2-BUILD-CONTRACT.md section 3): what dapp.json's tables, functions and
// drop are read into, what is refused and how it is said, the canonical JSON
// and its hash, and the comparison of two releases: renames, drops, breaking
// changes, and the reasons a change needs a second person's Yes, a rule
// opened wider judged for every audience and action.
//
// Run with: node --test tests/declarations.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const d = require('../src/framework2/declarations');
const SOURCE = require('./fixtures/declarations/grocery-dapp.json');
const NORMALIZED = require('./fixtures/declarations/normalized-grocery.json');

const norm = (manifest) => d.normalizeDeclarations(manifest);
const clone = (v) => JSON.parse(JSON.stringify(v));
const messages = (manifest) => {
  const got = d.checkDeclarations(manifest);
  assert.equal(got.ok, false, 'refused');
  return got.errors.map((e) => e.message);
};
// One refusal whose message matches `re`, and names its place.
function refused(manifest, re, path) {
  const got = d.checkDeclarations(manifest);
  assert.equal(got.ok, false, `refused: ${re}`);
  const hit = got.errors.find((e) => re.test(e.message));
  assert.ok(hit, `a refusal matching ${re} among ${JSON.stringify(got.errors.map((e) => e.message))}`);
  if (path) assert.equal(hit.path, path);
  assert.ok(hit.message.startsWith(`${hit.path}: `), 'each message names its place first');
  return hit;
}
const table = (extra = {}) => ({ preset: 'members', columns: { title: { type: 'text' } }, ...extra });

// ── The normalized shape ─────────────────────────────────────────────────

test('the grocery list reads into the fixture the schema generator works from', () => {
  assert.deepEqual(norm(SOURCE), NORMALIZED);
  // Keys sorted at every level, so the fixture is the module's own output.
  assert.equal(JSON.stringify(norm(SOURCE), null, 2), JSON.stringify(NORMALIZED, null, 2));
  // Reading the normalized form again changes nothing.
  assert.deepEqual(norm(NORMALIZED), NORMALIZED);
});

test('the canonical JSON is sorted and spaceless, and its hash does not move with key order or spacing', () => {
  const canon = d.canonicalJson(NORMALIZED);
  assert.equal(canon, d.canonicalJson(JSON.parse(JSON.stringify(NORMALIZED, null, 4))));
  assert.doesNotMatch(canon, /\s/);
  assert.ok(canon.startsWith('{"drop":{"columns":{},"tables":[]},"functions":{"clearDone":'));
  assert.equal(d.canonicalJson({ b: [2, { z: 1, a: null }], a: 'é' }), '{"a":"é","b":[2,{"a":null,"z":1}]}');
  // Pinned: a change to the normalized shape or its canonical form changes
  // every release's hash, so it is a decision, not a side effect.
  const hash = d.declarationsHash(NORMALIZED);
  assert.equal(hash, '7d749d36c4fdbe1d9c04f7acc6ff626efdcb1b52b2ab6d2c233962c8bd0e164c');
  assert.equal(hash, crypto.createHash('sha256').update(Buffer.from(canon, 'utf8')).digest('hex'));
  // The same app written another way: keys in another order, shorthands, defaults spelled out.
  const reordered = {
    functions: { clearDone: { input: { listId: { required: true, type: 'int' } }, call: 'members' } },
    tables: {
      items: {
        index: [['list', 'created_at']], write: 'members', read: 'members', onOwnerDeleted: 'delete',
        columns: {
          title: { required: true, type: 'text', maxLength: 10000, sort: 'standard' },
          done: { default: false, type: 'bool' },
          list: { onDelete: 'cascade', to: 'lists', type: 'ref', required: true },
        },
      },
      lists: { columns: { name: { sort: 'natural', maxLength: 80, required: true, type: 'text' } }, onOwnerDeleted: 'keep', preset: 'members' },
    },
  };
  assert.equal(d.declarationsHash(norm(reordered)), hash);
  assert.ok(d.isDeclarationsHash(hash));
  assert.equal(d.isDeclarationsHash('A'.repeat(64)), false);
});

test('an app with no backend has the empty declarations; the rest of dapp.json is not looked at', () => {
  assert.deepEqual(norm({ name: 'x', admins: ['jo'], tests: [] }), d.emptyDeclarations());
  assert.equal(d.hasDeclarations({ name: 'x' }), false);
  assert.equal(d.hasDeclarations({ tables: {} }), true);
  assert.equal(d.hasDeclarations({ drop: {} }), true);
});

test('every shorthand expands to its pair (B3)', () => {
  const pairs = {
    public: ['anyone', 'members'], members: ['members', 'members'], owner: ['members', 'owner'],
    private: ['owner', 'owner'], admin: ['members', 'admin'], hidden: ['none', 'none'],
  };
  for (const [preset, [read, write]] of Object.entries(pairs)) {
    const t = norm({ tables: { t: { preset } } }).tables.t;
    assert.deepEqual([t.read, t.write], [read, write], preset);
    assert.equal(t.private, ['owner', 'admin', 'none'].includes(read), `${preset}: private by default when not every member reads`);
  }
});

test('defaults are written out; rules without a default appear only when declared', () => {
  const got = norm({
    tables: {
      notes: {
        preset: 'private',
        columns: {
          body: { type: 'text' },
          n: { type: 'int', min: 0, max: 10, default: 1 },
          at: { type: 'timestamp', default: 'now' },
          day: { type: 'date', default: '2026-12-09' },
          tz: { type: 'zone', default: 'Europe/Paris' },
          meta: { type: 'json', default: { b: 1, a: [true] } },
          who: { type: 'user' },
          kind: { type: 'text', oneOf: ['a', 'b'], default: 'b' },
          parent: { type: 'ref', to: 'notes' },
        },
        unique: [['owner_id', 'body'], ['n', 'owner_id']],
        onOwnerDeleted: 'delete',
      },
      tags: { preset: 'public', columns: { note: { type: 'ref', to: 'lists' } }, private: true },
      lists: { preset: 'members', onOwnerDeleted: 'keep' },
    },
  });
  const n = got.tables.notes;
  assert.deepEqual(n.columns.body, { maxLength: 10000, required: false, sort: 'standard', type: 'text' });
  assert.deepEqual(n.columns.n, { default: 1, max: 10, min: 0, required: false, type: 'int' });
  assert.deepEqual(n.columns.who, { required: false, type: 'user' });
  // A ref from a table not every member reads cascades by default; from any other, restricts.
  assert.equal(n.columns.parent.onDelete, 'cascade');
  assert.equal(got.tables.tags.columns.note.onDelete, 'restrict');
  assert.deepEqual(n.unique, [['n', 'owner_id'], ['owner_id', 'body']], 'the lists sorted, each in its own order');
  assert.equal(n.private, true);
  assert.equal(got.tables.tags.private, true, 'declared');
  assert.equal(got.tables.lists.private, false);
  assert.equal(got.tables.lists.onOwnerDeleted, 'keep');
  assert.equal(got.tables.tags.onOwnerDeleted, 'delete');
  for (const t of Object.values(got.tables)) assert.deepEqual(Object.keys(t), Object.keys(t).sort());
});

test("a function's input: B6's short forms and the object form", () => {
  const got = norm({
    functions: {
      claimSpot: { input: { shiftId: 'int', 'note?': 'text', size: { type: 'number', min: 0 }, list: { type: 'ref', to: 'lists', required: true } } },
      reset: { call: 'admin' },
    },
    tables: { lists: { preset: 'members' } },
  });
  assert.deepEqual(got.functions.claimSpot, {
    call: 'members',
    input: {
      list: { required: true, to: 'lists', type: 'ref' },
      note: { maxLength: 10000, required: false, type: 'text' },
      shiftId: { required: true, type: 'int' },
      size: { min: 0, required: false, type: 'number' },
    },
  });
  assert.deepEqual(got.functions.reset, { call: 'admin', input: {} });
});

// ── What is refused, and how it says so ──────────────────────────────────

test('unknown keys are refused by name, not ignored', () => {
  refused({ tables: { t: table({ reed: 'members' }) } }, /"reed" is not a key a table may have/, 'tables.t.reed');
  refused({ tables: { t: table({ columns: { a: { type: 'text', requird: true } } }) } }, /"requird" is not a key a column may have/);
  refused({ tables: { t: table({ columns: { a: { type: 'int', maxLength: 3 } } }) } }, /"maxLength" does not apply to a int column \(only to text\)/);
  refused({ functions: { f: { call: 'members', args: {} } } }, /"args" is not a key a function may have/);
  refused({ drop: { table: ['x'] } }, /"table" is not a key "drop" may have/);
  refused({ functions: { f: { input: { a: { type: 'int', default: 1 } } } } }, /"default" is not a key a int parameter may have/);
});

test('who reads and writes: a preset or an allowed pair, never both, never half', () => {
  refused({ tables: { t: { preset: 'everyone' } } }, /"everyone" is not one of "public", "members", "owner", "private", "admin", "hidden"/);
  refused({ tables: { t: { preset: 'members', read: 'anyone' } } }, /either "preset" or "read" and "write", not both/);
  refused({ tables: { t: { read: 'members' } } }, /says who reads and who writes it/);
  refused({ tables: { t: { read: 'owner', write: 'members' } } }, /read "owner" with write "members" is not an allowed pair: whoever may change a row must also be able to read it/);
  refused({ tables: { t: { read: 'none', write: 'admin' } } }, /not an allowed pair/);
  refused({ tables: { t: { read: 'admin', write: 'owner' } } }, /not an allowed pair/);
  refused({ tables: { t: { read: 'all', write: 'members' } } }, /tables\.t\.read: "all" is not one of "anyone", "members", "owner", "admin", "none"/);
});

test('names: lowercase, never a system column, never one Postgres keeps', () => {
  refused({ tables: { Items: table() } }, /"Items" is not a table name/);
  refused({ tables: { _ops: table() } }, /"_ops" is not a table name/);
  refused({ tables: { t: table({ columns: { owner_id: { type: 'user' } } }) } }, /"owner_id" is a column every table already has/);
  refused({ tables: { t: table({ columns: { xmin: { type: 'int' } } }) } }, /"xmin" is a name Postgres keeps for itself/);
  refused({ tables: { t: table({ columns: { 'my-col': { type: 'int' } } }) } }, /"my-col" is not a column name/);
  refused({ tables: { [`t${'x'.repeat(63)}`]: table() } }, /is not a table name/);
  refused({ functions: { ClaimSpot: {} } }, /"ClaimSpot" is not a function name/);
  refused({ functions: { claim_spot: {} } }, /"claim_spot" is not a function name/);
});

test('types and values', () => {
  refused({ tables: { t: table({ columns: { a: {} } }) } }, /a type is required/);
  refused({ tables: { t: table({ columns: { a: { type: 'string' } } }) } }, /"string" is not one of "text", "int"/);
  refused({ tables: { t: table({ columns: { a: { type: 'int', default: 1.5 } } }) } }, /1\.5 is not a whole number/);
  refused({ tables: { t: table({ columns: { a: { type: 'int', default: 2 ** 53 } } }) } }, /is not a whole number/);
  refused({ tables: { t: table({ columns: { a: { type: 'text', maxLength: 3, default: 'four' } } }) } }, /"four" is longer than maxLength \(3\)/);
  refused({ tables: { t: table({ columns: { a: { type: 'text', oneOf: ['a'], default: 'b' } } }) } }, /"b" is not one of oneOf/);
  refused({ tables: { t: table({ columns: { a: { type: 'int', min: 5, max: 1 } } }) } }, /min \(5\) is above max \(1\)/);
  refused({ tables: { t: table({ columns: { a: { type: 'int', max: 3, default: 4 } } }) } }, /4 is above max \(3\)/);
  refused({ tables: { t: table({ columns: { a: { type: 'text', oneOf: ['a', 'a'] } } }) } }, /"a" is listed twice/);
  refused({ tables: { t: table({ columns: { a: { type: 'date', default: '2026-02-30' } } }) } }, /is not a date written YYYY-MM-DD/);
  refused({ tables: { t: table({ columns: { a: { type: 'timestamp', default: '2026-12-09 10:00' } } }) } }, /is not "now" or an ISO 8601 time/);
  refused({ tables: { t: table({ columns: { a: { type: 'text', default: null } } }) } }, /leave "default" out for no default/);
  refused({ tables: { t: table({ columns: { a: { type: 'text', default: 'a\u0000b' } } }) } }, /U\+0000/);
  refused({ tables: { t: table({ columns: { a: { type: 'text', sort: 'numeric' } } }) } }, /"numeric" is not one of "standard", "natural"/);
  refused({ tables: { t: table({ columns: { a: { type: 'user', default: 1 } } }) } }, /"default" does not apply to a user column/);
  refused({ tables: { t: table({ columns: { a: { type: 'text', maxLength: 0 } } }) } }, /is not a whole number from 1 to/);
});

test('references: a declared table; restrict and setNull where they would leak or never work; private follows the ref', () => {
  refused({ tables: { t: table({ columns: { a: { type: 'ref' } } }) } }, /a ref names the table it points at/);
  refused({ tables: { t: table({ columns: { a: { type: 'ref', to: 'nope' } } }) } }, /"nope" is not a declared table/, 'tables.t.columns.a.to');
  refused({ tables: { p: { preset: 'members', onOwnerDeleted: 'keep' }, t: table({ columns: { a: { type: 'ref', to: 'p', required: true, onDelete: 'setNull' } } }) } },
    /"setNull" needs an optional ref/);
  refused({ tables: { p: { preset: 'members' }, t: { preset: 'private', columns: { a: { type: 'ref', to: 'p', onDelete: 'restrict' } } } } },
    /a ref from a table not every member reads \(read "owner"\) takes "cascade" or "setNull", never "restrict"/);
  refused({ tables: { p: { preset: 'private', onOwnerDeleted: 'keep' }, t: table({ columns: { a: { type: 'ref', to: 'p', onDelete: 'setNull' } } }) } },
    /"t" refers to the private table "p" .* so it must be private too/, 'tables.t.private');
  // Declared private, it may.
  norm({ tables: { p: { preset: 'private', onOwnerDeleted: 'keep' }, t: table({ private: true, columns: { a: { type: 'ref', to: 'p', onDelete: 'setNull' } } }) } });
  refused({ tables: { t: { preset: 'private', private: false } } }, /a table read by "owner" is always private/);
  refused({ functions: { f: { input: { l: { type: 'ref', to: 'gone' } } } } }, /functions\.f\.input\.l\.to: "gone" is not a declared table/);
});

test("a cascade reference's parent says what erasing a person does (B10); a private table's unique keys include owner_id (B3)", () => {
  const hit = refused({ tables: { lists: { preset: 'members' }, items: table({ columns: { list: { type: 'ref', to: 'lists', onDelete: 'cascade' } } }) } },
    /must say what erasing a person does to their rows: "onOwnerDeleted": "keep"/, 'tables.lists.onOwnerDeleted');
  assert.match(hit.message, /tables\.items\.columns\.list deletes its rows/);
  // A private table's refs cascade by default, so the parent must say it too.
  refused({ tables: { lists: { preset: 'members' }, notes: { preset: 'private', columns: { list: { type: 'ref', to: 'lists' } } } } }, /onOwnerDeleted/);
  norm({ tables: { lists: { preset: 'members', onOwnerDeleted: 'delete' }, items: table({ columns: { list: { type: 'ref', to: 'lists', onDelete: 'cascade' } } }) } });
  refused({ tables: { t: { preset: 'private', columns: { code: { type: 'text' } }, unique: [['code']] } } }, /\["code"\] must include "owner_id"/);
  norm({ tables: { t: { preset: 'members', columns: { code: { type: 'text' } }, unique: [['code']] } } });
  refused({ tables: { t: table({ index: [['nope']] }) } }, /"nope" is not a declared column or one of id, owner_id, created_at, updated_at/);
  refused({ tables: { t: table({ index: [['title', 'title']] }) } }, /"title" is listed twice/);
  refused({ tables: { t: table({ unique: [['title'], ['title']] }) } }, /\["title"\] is listed twice/);
});

test('renames and drops read as one intent each', () => {
  refused({ tables: { a: table(), b: table({ was: 'a' }) } }, /"a" is still declared; a renamed table is declared once/);
  refused({ tables: { b: table({ was: 'a' }), c: table({ was: 'a' }) } }, /"a" is also the "was" of "b"/);
  refused({ tables: { b: table({ was: 'b' }) } }, /names the table itself/);
  refused({ tables: { t: table({ columns: { a: { type: 'text' }, b: { type: 'text', was: 'a' } } }) } }, /"a" is still declared; a renamed column is declared once/);
  refused({ tables: { t: table() }, drop: { tables: ['t'] } }, /"t" is still declared; a dropped table is gone/);
  refused({ tables: { b: table({ was: 'a' }) }, drop: { tables: ['a'] } }, /"a" is the "was" of "b": it is renamed, not dropped/);
  refused({ tables: { t: table() }, drop: { columns: { t: ['title'] } } }, /"title" is still declared in "t"/);
  refused({ tables: { t: table() }, drop: { columns: { old: ['x'] } } }, /"old" is not a declared table \(name the table as it is declared now/);
  refused({ tables: { t: table() }, drop: { columns: { t: ['id'] } } }, /"id" is a column every table has/);
  assert.deepEqual(norm({ tables: { t: table() }, drop: { tables: ['z', 'a'], columns: { t: ['y', 'b'] } } }).drop,
    { columns: { t: ['b', 'y'] }, tables: ['a', 'z'] });
});

test('every problem is listed at once, and normalizeDeclarations throws them as one error', () => {
  const manifest = { tables: { t: { preset: 'nope', columns: { A: { type: 'int' }, b: { type: 'nope' } } } }, functions: { F: {} } };
  assert.ok(messages(manifest).length >= 4);
  assert.throws(() => norm(manifest), (err) => {
    assert.equal(err.name, 'DeclarationError');
    assert.equal(err.code, 'declarations_refused');
    assert.ok(err.errors.length >= 4);
    assert.match(err.message, /^dapp\.json's declarations are refused \(\d+ problems\): /);
    return true;
  });
  assert.equal(d.checkDeclarations([]).ok, false);
  refused({ tables: [] }, /tables: is an object of tables by name/);
  refused({ functions: { f: { input: { 'x?': { type: 'int' } } } } }, /the "\?" ending is for the short form/);
});

// ── Comparing two releases ───────────────────────────────────────────────

const base = () => clone(SOURCE);
const compare = (from, to, opts) => d.compareDeclarations(norm(from), norm(to), opts);

test('the same declarations compare as nothing', () => {
  const got = compare(base(), base());
  assert.deepEqual(got, {
    ok: true, refusals: [], renames: { tables: [], columns: [] }, drops: { tables: [], columns: [] },
    breaking: [], secondYes: [], reasons: [],
  });
});

test('additions break nothing and need nothing', () => {
  const next = base();
  next.tables.tags = { preset: 'public', columns: { label: { type: 'text', required: true } } };
  next.tables.items.columns.qty = { type: 'int', default: 1, required: true };
  next.tables.items.columns.note = { type: 'text' };
  next.functions.addAll = { input: { listId: 'int' } };
  next.functions.clearDone.input['force?'] = 'bool';
  const got = compare(base(), next);
  assert.deepEqual([got.ok, got.breaking, got.reasons], [true, [], []]);
});

test('a rename through "was": the table and the column renamed, breaking, nothing refused', () => {
  const next = base();
  next.tables.groceries = { ...next.tables.lists, was: 'lists' };
  delete next.tables.lists;
  next.tables.items.columns.list.to = 'groceries';
  next.tables.items.columns.label = { ...next.tables.items.columns.title, was: 'title' };
  delete next.tables.items.columns.title;
  const got = compare(base(), next);
  assert.equal(got.ok, true, JSON.stringify(got.refusals));
  assert.deepEqual(got.renames, { tables: [{ from: 'lists', to: 'groceries' }], columns: [{ table: 'items', from: 'title', to: 'label' }] });
  assert.deepEqual(got.breaking.map((b) => b.kind).sort(), ['column_renamed', 'table_renamed']);
  assert.deepEqual(got.reasons, [], 'a rename alone opens nothing');
  // The release after it still says "was": a leftover, which means nothing.
  const again = compare(next, next);
  assert.deepEqual([again.ok, again.breaking, again.renames.tables], [true, [], []]);
});

test('a "was" that names nothing in the release before is refused', () => {
  const next = base();
  next.tables.groceries = { preset: 'members', was: 'shopping' };
  next.tables.items.columns.label = { type: 'text', was: 'caption' };
  const got = compare(base(), next);
  assert.equal(got.ok, false);
  assert.ok(got.refusals.some((r) => /tables\.groceries\.was: the release before has no table "shopping" to rename/.test(r.message)));
  assert.ok(got.refusals.some((r) => /tables\.items\.columns\.label\.was: the table "items" had no column "caption"/.test(r.message)));
  // Both names still in the release before: which one it means cannot be told.
  const both = base();
  both.tables.old = { preset: 'members' };
  const next2 = clone(both);
  next2.tables.lists.was = 'old';
  delete next2.tables.old;
  next2.drop = { tables: ['old'] };
  assert.equal(d.compareDeclarations(norm(both), norm({ ...next2, drop: undefined })).ok, false);
});

test('a table or column gone without "drop" is refused; with it, dropped, breaking, and a second Yes', () => {
  const next = base();
  delete next.tables.items.columns.done;
  const gone = compare(base(), next);
  assert.equal(gone.ok, false);
  assert.match(gone.refusals[0].message, /tables\.items\.columns\.done: the column "done" of "items" is gone from the declarations: list it under "drop": \{ "columns": \{ "items": \["done"\] \} \}/);
  next.drop = { columns: { items: ['done'] } };
  const dropped = compare(base(), next);
  assert.equal(dropped.ok, true);
  assert.deepEqual(dropped.drops, { tables: [], columns: [{ table: 'items', column: 'done' }] });
  assert.deepEqual(dropped.breaking.map((b) => b.kind), ['column_removed']);
  assert.deepEqual(dropped.reasons, ['data_drop']);

  const noItems = base();
  delete noItems.tables.items;
  assert.match(compare(base(), noItems).refusals[0].message, /tables\.items: the table "items" is gone from the declarations: list it under "drop": \{ "tables": \["items"\] \}/);
  noItems.drop = { tables: ['items'] };
  const tableDropped = compare(base(), noItems);
  assert.deepEqual([tableDropped.ok, tableDropped.drops.tables, tableDropped.reasons], [true, ['items'], ['data_drop']]);
  assert.deepEqual(tableDropped.breaking.map((b) => b.kind), ['table_removed']);

  // A drop left in dapp.json after its release names nothing: no drop, no Yes.
  const leftover = compare(noItems, noItems);
  assert.deepEqual([leftover.ok, leftover.drops.tables, leftover.reasons], [true, [], []]);
});

test('a type changes only from int to number (breaking); anything else is refused; a ref keeps its table through a rename', () => {
  const from = base();
  from.tables.items.columns.qty = { type: 'int' };
  const widen = clone(from);
  widen.tables.items.columns.qty = { type: 'number' };
  const got = compare(from, widen);
  assert.deepEqual([got.ok, got.breaking.map((b) => b.kind)], [true, ['column_type_changed']]);
  const narrow = clone(from);
  narrow.tables.items.columns.done = { type: 'text' };
  assert.match(compare(from, narrow).refusals[0].message, /changes from bool to text: a type changes only from int to number; add a new column, a data migration and a drop instead/);
  const back = compare(widen, from);
  assert.equal(back.ok, false, 'number to int is refused');
  // A longer or shorter maxLength, a rule made stricter: neither breaking nor refused.
  const longer = clone(from);
  longer.tables.lists.columns.name.maxLength = 200;
  longer.tables.items.columns.title.maxLength = 50;
  longer.tables.items.columns.done.required = true;
  assert.deepEqual([compare(from, longer).ok, compare(from, longer).breaking], [true, []]);
  // A ref pointed elsewhere is refused.
  const elsewhere = clone(from);
  elsewhere.tables.other = { preset: 'members', onOwnerDeleted: 'keep' };
  elsewhere.tables.items.columns.list.to = 'other';
  assert.match(compare(from, elsewhere).refusals[0].message, /the ref pointed at "lists" and now points at "other"/);
});

test('a new required column with no default in an existing table is breaking; in a new table it is not', () => {
  const next = base();
  next.tables.items.columns.aisle = { type: 'text', required: true };
  next.tables.stores = { preset: 'members', columns: { name: { type: 'text', required: true } } };
  const got = compare(base(), next);
  assert.deepEqual(got.breaking.map((b) => [b.kind, b.path]), [['column_required_added', 'tables.items.columns.aisle']]);
});

test("functions: removed, a parameter removed, added as required, made required or retyped are breaking", () => {
  const from = { tables: { lists: { preset: 'members' } }, functions: {
    a: { input: { x: 'int', 'y?': 'text', z: 'int', r: { type: 'ref', to: 'lists' } } }, gone: {},
  } };
  const to = { tables: { lists: { preset: 'members' } }, functions: {
    a: { input: { x: 'number', y: 'text', w: 'int', 'v?': 'int', r: { type: 'ref', to: 'lists' } } },
  } };
  const got = compare(from, to);
  assert.deepEqual(got.breaking.map((b) => [b.kind, b.path]), [
    ['param_made_required', 'functions.a.input.y'],
    ['param_removed', 'functions.a.input.z'],
    ['param_required_added', 'functions.a.input.w'],
    ['function_removed', 'functions.gone'],
  ], 'int to number takes every int an older frontend sends; an optional new one breaks nothing');
  const retyped = compare(to, from);
  assert.ok(retyped.breaking.some((b) => b.kind === 'param_type_changed' && b.path === 'functions.a.input.x'));
});

// Who may do what to one row, for each allowed pair, in B3's words: g a
// guest, s signed in and not joined, m a member who does not own the row, o
// its owner, a an admin who does not own it. Written out here, not read from
// the module, so the module's rule is checked against the design's.
const CAN = {
  'anyone/members': { read: 'gsmoa', create: 'moa', update: 'moa', delete: 'moa' },
  'anyone/owner': { read: 'gsmoa', create: 'moa', update: 'o', delete: 'oa' },
  'anyone/admin': { read: 'gsmoa', create: 'a', update: 'a', delete: 'a' },
  'anyone/none': { read: 'gsmoa', create: '', update: '', delete: '' },
  'members/members': { read: 'moa', create: 'moa', update: 'moa', delete: 'moa' },
  'members/owner': { read: 'moa', create: 'moa', update: 'o', delete: 'oa' },
  'members/admin': { read: 'moa', create: 'a', update: 'a', delete: 'a' },
  'members/none': { read: 'moa', create: '', update: '', delete: '' },
  'owner/owner': { read: 'o', create: 'moa', update: 'o', delete: 'o' },
  'owner/none': { read: 'o', create: '', update: '', delete: '' },
  'admin/admin': { read: 'a', create: 'a', update: 'a', delete: 'a' },
  'admin/none': { read: 'a', create: '', update: '', delete: '' },
  'none/none': { read: '', create: '', update: '', delete: '' },
};
const LETTER = { g: 'guest', s: 'signed_in', m: 'member', o: 'owner', a: 'admin' };

test('the access each allowed pair gives is B3\'s, audience by audience', () => {
  const allowed = [];
  for (const [read, writes] of d.ALLOWED_PAIRS) for (const write of writes) allowed.push(`${read}/${write}`);
  assert.deepEqual(allowed.sort(), Object.keys(CAN).sort(), 'the thirteen allowed pairs');
  for (const [pair, can] of Object.entries(CAN)) {
    const [read, write] = pair.split('/');
    const got = d.tableAccess(read, write);
    for (const action of d.TABLE_ACTIONS) {
      assert.deepEqual([...got.get(action)].sort(), [...can[action]].map((l) => LETTER[l]).sort(), `${pair} ${action}`);
    }
  }
});

test('every change of a table\'s rule: flagged exactly when some audience gains some action', () => {
  const one = (read, write) => ({ tables: { t: { read, write, private: true } } });
  let wider = 0;
  let narrower = 0;
  let neither = 0;
  for (const [fromPair, fromCan] of Object.entries(CAN)) {
    for (const [toPair, toCan] of Object.entries(CAN)) {
      if (fromPair === toPair) continue;
      const gains = d.TABLE_ACTIONS.filter((a) => [...toCan[a]].some((l) => !fromCan[a].includes(l)));
      const losses = d.TABLE_ACTIONS.filter((a) => [...fromCan[a]].some((l) => !toCan[a].includes(l)));
      const got = d.compareDeclarations(norm(one(...fromPair.split('/'))), norm(one(...toPair.split('/'))));
      assert.equal(got.ok, true);
      assert.equal(got.reasons.includes('data_access'), gains.length > 0, `${fromPair} → ${toPair}`);
      assert.deepEqual(got.breaking, [], 'a rule is never breaking');
      if (gains.length && losses.length) neither += 1;
      else if (gains.length) wider += 1;
      else narrower += 1;
    }
  }
  // 13 × 12 changes; each wider one is the reverse of a narrower one.
  assert.deepEqual([wider, narrower, neither], [57, 57, 42], 'every kind of change was tried');
});

test('named cases from the design: narrower flags nothing; wider and incomparable flag', () => {
  const rule = (preset) => ({ tables: { t: { preset, private: true } } });
  const pair = (read, write) => ({ tables: { t: { read, write, private: true } } });
  const flags = (a, b) => d.compareDeclarations(norm(a), norm(b)).reasons.includes('data_access');
  assert.equal(flags(rule('public'), rule('members')), false, 'anyone reads → members read');
  assert.equal(flags(rule('members'), rule('public')), true);
  assert.equal(flags(rule('members'), rule('owner')), false);
  assert.equal(flags(rule('owner'), rule('private')), false, 'private drops the admin delete too');
  assert.equal(flags(rule('private'), rule('owner')), true);
  assert.equal(flags(rule('admin'), rule('members')), true);
  assert.equal(flags(rule('members'), rule('hidden')), false);
  assert.equal(flags(pair('admin', 'none'), pair('owner', 'none')), true, 'read admin → owner: the owner gains');
  assert.equal(flags(pair('members', 'owner'), pair('members', 'admin')), true, 'write owner → admin: admins gain update');
  const msg = d.compareDeclarations(norm(rule('private')), norm(rule('public'))).secondYes[0].message;
  assert.match(msg, /^tables\.t: read "owner" \/ write "owner" becomes read "anyone" \/ write "members": now guests may read, /);
});

test("a function's call opened wider flags; narrower does not", () => {
  const fn = (call) => ({ functions: { f: { call } } });
  assert.deepEqual(compare(fn('admin'), fn('members')).reasons, ['data_access']);
  assert.match(compare(fn('admin'), fn('members')).secondYes[0].message, /functions\.f\.call: call "admin" becomes "members": now members may call it/);
  assert.deepEqual(compare(fn('members'), fn('admin')).reasons, []);
});

test('renaming a private table and opening it in one change still flags, through "was"', () => {
  const from = { tables: { notes: { preset: 'private', columns: { body: { type: 'text' } } } } };
  const to = { tables: { posts: { preset: 'public', was: 'notes', columns: { body: { type: 'text' } } } } };
  const got = compare(from, to);
  assert.equal(got.ok, true);
  assert.deepEqual(got.renames.tables, [{ from: 'notes', to: 'posts' }]);
  assert.deepEqual(got.reasons, ['data_access', 'data_previews']);
  assert.ok(got.secondYes.every((s) => /\(was "notes"\)/.test(s.message)));
  // Without "was", the old table is gone and refused unless dropped: never a silent new table.
  const noWas = compare(from, { tables: { posts: { preset: 'public', columns: { body: { type: 'text' } } } } });
  assert.equal(noWas.ok, false);
});

test('"private" removed flags; added does not', () => {
  const t = (p) => ({ tables: { t: { preset: 'members', private: p } } });
  const got = compare(t(true), t(false));
  assert.deepEqual(got.reasons, ['data_previews']);
  assert.match(got.secondYes[0].message, /tables\.t\.private: the table is no longer private: production's rows would reach previews/);
  assert.deepEqual(compare(t(false), t(true)).reasons, []);
});

test('a new data migration flags; the reasons come in the explicit-approval order', () => {
  const from = { tables: { t: { preset: 'private' }, gone: { preset: 'members' } } };
  const to = { tables: { t: { preset: 'owner' } }, drop: { tables: ['gone'] } };
  const got = compare(from, to, { addedMigrations: ['migrations/002-backfill.sql', 'migrations/001-a.sql'] });
  assert.deepEqual(got.reasons, ['data_access', 'data_previews', 'data_drop', 'data_migration']);
  assert.deepEqual(got.secondYes.filter((s) => s.reason === 'data_migration').map((s) => s.path), ['migrations/001-a.sql', 'migrations/002-backfill.sql']);
  assert.deepEqual(compare(from, from, { addedMigrations: ['migrations/x.sql'] }).reasons, ['data_migration']);
});

test("an app's first release compares with nothing: no refusals, no reasons but its migrations", () => {
  const got = d.compareDeclarations(null, norm(SOURCE), { addedMigrations: ['migrations/seed.sql'] });
  assert.deepEqual([got.ok, got.breaking, got.reasons], [true, [], ['data_migration']]);
});

// ── What functions are lent, and what tables leave to them ──────────────

const shifts = (over = {}, functions = { claimPlace: { allow: { claims: ['read', 'add'] } } }) => norm({
  tables: {
    shifts: { read: 'members', write: 'admin', columns: { places: { type: 'int' } } },
    claims: { preset: 'members', columns: { note: { type: 'text' } }, ...over },
    codes: { preset: 'hidden', columns: { code: { type: 'text' } } },
  },
  functions,
});

test('viaFunctions and allow: in their own order, and absent when they say nothing', () => {
  const got = shifts({ viaFunctions: ['remove', 'add'] }, { b: { allow: { shifts: ['edit', 'read'], claims: [] } }, a: { allow: {} } });
  assert.deepEqual(got.tables.claims.viaFunctions, ['add', 'remove']);
  assert.deepEqual(got.functions.b.allow, { shifts: ['read', 'edit'] });
  assert.ok(!('allow' in got.functions.a) && !('viaFunctions' in got.tables.shifts));
  assert.equal(d.canonicalJson(shifts({ viaFunctions: [] })), d.canonicalJson(shifts()), 'an empty list says nothing');
  const hidden = norm({ tables: { codes: { preset: 'hidden', viaFunctions: ['add'], columns: {} } } });
  assert.ok(!('viaFunctions' in hidden.tables.codes), 'nobody adds to it directly as it is');
});

test('viaFunctions and allow: what is refused, and why', () => {
  const refuses = (manifest, re) => assert.throws(() => norm(manifest), (err) => { assert.match(err.message, re); return true; });
  const t = (over) => ({ tables: { claims: { preset: 'members', columns: {}, ...over } } });
  refuses(t({ viaFunctions: ['read'] }), /viaFunctions\[0\].*"read" is not one of/);
  refuses(t({ viaFunctions: ['add', 'add'] }), /listed twice/);
  refuses(t({ viaFunctions: 'add' }), /viaFunctions.*is a list of/);
  refuses({ ...t(), functions: { f: { allow: { nope: ['read'] } } } }, /functions\.f\.allow\.nope.*"nope" is not a declared table/);
  refuses({ ...t(), functions: { f: { allow: { claims: ['write'] } } } }, /"write" is not one of/);
  refuses({ ...t(), functions: { f: { allow: ['claims'] } } }, /functions\.f\.allow.*is an object of tables/);
  // A change of rows its caller cannot see would find none, so it says "read" too.
  const on = (access, rights, call = 'members') => ({ tables: { x: { ...access, columns: {} } }, functions: { f: { call, allow: { x: rights } } } });
  refuses(on({ preset: 'hidden' }, ['add']), /needs "read" too, to add rows of "x".*\["read","add"\]/);
  refuses(on({ read: 'owner', write: 'owner' }, ['edit', 'remove']), /needs "read" too, to edit and remove/);
  refuses(on({ read: 'admin', write: 'admin' }, ['edit']), /needs "read" too/);
  const club = (read, on_) => ({ tables: { clubs: { preset: 'shared', roles: ['member'], access: { read }, columns: {} } }, functions: { f: { allow: { [on_]: ['remove'] } } } });
  refuses(club(['people'], 'clubs'), /needs "read" too, to remove rows of "clubs"/);
  refuses(club(['members'], 'clubs_people'), /needs "read" too, to remove rows of "clubs_people"/);
  norm(club(['members'], 'clubs'));
  for (const ok of [on({ preset: 'hidden' }, ['read', 'add']), on({ read: 'owner', write: 'owner' }, ['add']), on({ preset: 'members' }, ['remove']), on({ read: 'admin', write: 'admin' }, ['edit'], 'admin')]) {
    norm(ok);
  }
});

test('viaFunctions and allow: opening needs a second Yes, closing does not', () => {
  const kinds = (a, b) => d.compareDeclarations(a, b).secondYes.map((s) => `${s.reason} ${s.path}`);
  const closed = shifts({ viaFunctions: ['add'] });
  assert.deepEqual(kinds(shifts(), closed), [], 'leaving a right to functions takes one away');
  assert.deepEqual(kinds(closed, shifts()), ['data_access tables.claims.viaFunctions']);
  assert.deepEqual(kinds(closed, closed), []);
  const none = shifts({}, {});
  assert.deepEqual(kinds(none, shifts()), ['data_access functions.claimPlace.allow.claims'], 'a new function on rows people have');
  assert.deepEqual(kinds(shifts(), none), []);
  assert.deepEqual(kinds(shifts(), shifts({}, { claimPlace: { allow: { claims: ['read', 'add', 'remove'] } } })), ['data_access functions.claimPlace.allow.claims']);
  assert.deepEqual(kinds(null, shifts()), [], 'a first release opens nothing people have');
  // Through a rename: the same right on the same rows.
  const renamed = norm({
    tables: {
      shifts: { read: 'members', write: 'admin', columns: { places: { type: 'int' } } },
      places: { was: 'claims', preset: 'members', columns: { note: { type: 'text' } } },
      codes: { preset: 'hidden', columns: { code: { type: 'text' } } },
    },
    functions: { claimPlace: { allow: { places: ['read', 'add'] } } },
  });
  assert.deepEqual(kinds(shifts(), renamed), []);
});

test('migration files: new, changed and removed, only under migrations/', () => {
  assert.deepEqual(d.migrationChanges(
    { 'migrations/a.sql': '1', 'migrations/b.sql': '2', 'migrations/c.sql': '3', 'src/x.sql': '9' },
    { 'migrations/a.sql': '1', 'migrations/b.sql': '22', 'migrations/d.sql': '4', 'migrations/sub/e.sql': '5', 'functions/f.js': '6' },
  ), { added: ['migrations/d.sql'], changed: ['migrations/b.sql'], removed: ['migrations/c.sql'] });
  assert.equal(d.isMigrationPath('migrations/001.sql'), true);
  assert.equal(d.isMigrationPath('migrations/a/b.sql'), false);
  assert.equal(d.isMigrationPath('app/migrations/a.sql'), false);
});

test("names that are Object's own (constructor, toString) are ordinary names, never inherited lookups", () => {
  refused({ tables: { t: table({ columns: { a: { type: 'ref', to: 'constructor' } } }) } }, /"constructor" is not a declared table/);
  const from = { tables: { constructor: { preset: 'members' } }, functions: { toString: { call: 'admin', input: { valueOf: 'int' } } } };
  const to = { tables: { constructor: { preset: 'members' } }, functions: { valueOf: {} } };
  const got = compare(from, to);
  assert.equal(got.ok, true);
  assert.deepEqual(got.breaking.map((b) => b.kind), ['function_removed']);
  assert.deepEqual(compare({ functions: { f: { input: { x: 'int' } } } }, { functions: { f: { input: { toString: 'int' } } } }).breaking.map((b) => b.kind),
    ['param_removed', 'param_required_added']);
});

test('anonymous: only for rows a function adds to a table members share', () => {
  const read = (more) => d.checkDeclarations({ tables: { sums: { preset: 'members', viaFunctions: ['add'], columns: { n: { type: 'int' } }, ...more } } });
  assert.equal(read({ anonymous: true }).declarations.tables.sums.anonymous, true);
  assert.equal('anonymous' in read({ anonymous: false }).declarations.tables.sums, false);
  const refused = (more, why) => { const got = read({ anonymous: true, ...more }); assert.equal(got.ok, false); assert.match(got.errors[0].message, why); };
  refused({ viaFunctions: ['edit'] }, /put "add" in its "viaFunctions"/);
  for (const preset of ['owner', 'private', 'hidden']) refused({ preset }, /only for a table with the members preset/);
  refused({ anonymous: 'yes' }, /true or false/);
  refused({ unique: [['n', 'owner_id']] }, /have no "owner_id"/);
});
