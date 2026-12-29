'use strict';

// What a tables project may declare (src/framework2/tables-only.js), as the
// release build and the local dev host both ask it.
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/framework2/declarations');
const { sourceProblems, changeProblems, restrictedTables, notices, MEMBER_NOTICE } = require('../src/framework2/tables-only');
const { POLICY } = require('../src/framework2-creation/access');

const COLUMNS = { title: { type: 'text' } };
const declare = tables => D.normalizeDeclarations({ tables });
const problems = (declarations, { files = {}, ...options } = {}) =>
  sourceProblems(Object.keys(files), declarations, { read: p => files[p], ...options });

test('a new table may be shared, owner-edited, private or hidden, and nothing else', () => {
  const offered = declare({
    lists: { preset: 'members', columns: COLUMNS },
    posts: { preset: 'owner', columns: COLUMNS },
    notes: { preset: 'private', columns: COLUMNS },
    ballots: { preset: 'hidden', columns: COLUMNS },
  });
  assert.deepEqual(problems(offered), []);
  assert.deepEqual(restrictedTables(offered).sort(), ['ballots', 'notes', 'posts']);
  for (const rule of [{ preset: 'admin' }, { read: 'anyone', write: 'owner' }]) {
    assert.deepEqual(problems(declare({ x: { ...rule, columns: COLUMNS } })),
      ['Use the members, owner, private, shared or hidden preset for x.'], JSON.stringify(rule));
  }
});

test('the first version its creator agreed is shared stays shared', () => {
  const declarations = declare({ lists: { preset: 'members', columns: COLUMNS }, notes: { preset: 'private', columns: COLUMNS } });
  const [problem, ...rest] = problems(declarations, { firstVersion: true });
  assert.match(problem, /members preset for notes\. The creator agreed to shared data/);
  assert.deepEqual(rest, []);
  assert.deepEqual(problems(declare({ lists: { preset: 'members', columns: COLUMNS } }), { firstVersion: true }), []);
});

test('the notice that everything is shared cannot outlive a restricted table', () => {
  assert.equal(MEMBER_NOTICE, POLICY, 'the notice the starter writes is the one looked for');
  const files = { 'src/routes/__root.tsx': `<footer>${MEMBER_NOTICE}</footer>`, 'README.md': MEMBER_NOTICE };
  const shared = declare({ lists: { preset: 'members', columns: COLUMNS } });
  const restricted = declare({ lists: { preset: 'members', columns: COLUMNS }, notes: { preset: 'private', columns: COLUMNS } });
  assert.deepEqual(problems(shared, { files }), []);
  const found = problems(restricted, { files });
  assert.equal(found.length, 1);
  assert.match(found[0], /^src\/routes\/__root\.tsx still says .* not true of notes\./);
  assert.deepEqual(problems(restricted, { files: { 'src/routes/__root.tsx': '<footer>Notes are private.</footer>' } }), []);
});

test('an existing table may be given other rules, and keeps its columns', () => {
  const rules = [{ preset: 'members' }, { preset: 'owner' }, { preset: 'private' }, { preset: 'hidden' }, { preset: 'shared' }, { preset: 'members', viaFunctions: ['add'], anonymous: true }];
  for (const from of rules) for (const to of rules) {
    const [before, after] = [from, to].map((rule) => declare({ lists: { ...rule, columns: COLUMNS } }));
    assert.deepEqual(changeProblems(before, after), [], JSON.stringify([from, to]));
    assert.deepEqual([D.compareDeclarations(before, after).refusals, D.compareDeclarations(before, after).breaking], [[], []], JSON.stringify([from, to]));
  }
  const members = (columns) => declare({ lists: { preset: 'members', columns } });
  assert.deepEqual(changeProblems(members(COLUMNS), members({ name: { type: 'text' } })), ['Keep the existing column lists.title.']);
  assert.deepEqual(changeProblems(members(COLUMNS), declare({})), ['Keep the existing table lists.']);
  const pointing = (onDelete) => declare({ lists: { preset: 'members', columns: COLUMNS },
    items: { preset: 'members', columns: { list: { type: 'ref', to: 'lists', ...(onDelete ? { onDelete } : {}) } } } });
  assert.deepEqual(changeProblems(pointing('restrict'), pointing('setNull')), [], 'what a private table may have to change');
});

test('the people of a table that is no longer shared go with its rule, and nobody takes their name', () => {
  const shared = declare({ lists: { preset: 'shared', columns: COLUMNS } });
  assert.deepEqual(D.compareDeclarations(shared, declare({ lists: { preset: 'private', columns: COLUMNS } })).drops.tables, ['lists_people']);
  const taken = declare({ lists: { preset: 'private', columns: COLUMNS }, lists_people: { preset: 'members', columns: COLUMNS } });
  assert.match(D.compareDeclarations(shared, taken).refusals[0].message, /held the people of "lists": give this table another name/);
});

test('leaving a right to functions is offered to changes, and may be taken back', () => {
  const lists = (viaFunctions) => declare({ lists: { preset: 'members', viaFunctions, columns: COLUMNS } });
  assert.deepEqual(problems(lists(['add'])), []);
  assert.deepEqual(problems(lists([])), []);
  assert.deepEqual(restrictedTables(lists(['add'])), ['lists'], 'not every member may change every row any more');
  assert.deepEqual(changeProblems(lists([]), lists(['add'])), []);
  assert.deepEqual(changeProblems(lists(['add']), lists(['add', 'edit'])), []);
  assert.deepEqual(changeProblems(lists(['add']), lists(['edit'])), []);
});

test('a first version its creator agreed is shared may leave a right to functions', () => {
  const declarations = D.normalizeDeclarations({
    tables: { lists: { preset: 'members', viaFunctions: ['add'], columns: COLUMNS } }, functions: { addList: { allow: { lists: ['add'] } } },
  });
  assert.deepEqual(problems(declarations, { firstVersion: true }), []);
  assert.deepEqual(problems(declarations), []);
  // A table nobody could add to is refused while nobody has any rows in it.
  const alone = declare({ lists: { preset: 'members', viaFunctions: ['add'], columns: COLUMNS } });
  const [problem, ...rest] = problems(alone, { firstVersion: true });
  assert.match(problem, /^Nobody can add to lists: .*"allow": \{ "lists": \["add"\] \}/);
  assert.deepEqual(rest, []);
  assert.deepEqual(problems(alone), []);
  assert.deepEqual(problems(declare({ lists: { preset: 'members', viaFunctions: ['edit', 'remove'], columns: COLUMNS } }), { firstVersion: true }), [],
    'rows nobody may change are a rule');
});

test('there is one place for backend code', () => {
  for (const file of ['server.js', 'functions/add.js']) {
    const [problem] = problems(declare({ lists: { preset: 'members', columns: COLUMNS } }), { files: { [file]: '' } });
    assert.match(problem, /in a \.server\.ts file under src\.$/);
  }
});

test('a table that only functions add to, and people still edit, is pointed out', () => {
  const lists = (viaFunctions) => declare({ lists: { preset: 'owner', viaFunctions, columns: COLUMNS } });
  assert.match(notices(lists(['add']))[0], /^lists is added to only through a function, but people may still edit its rows directly\./);
  for (const closed of [[], ['edit'], ['add', 'edit'], ['remove']]) assert.deepEqual(notices(lists(closed)), []);
});

test('an older project\'s own notice is found, and a new one shows the lines Homeroom writes', () => {
  const files = require('../src/services/app-creator').starterFiles({ id: 1, slug: 'tasks', name: 'Tasks', framework: 2, tables_starter: 'react-vite' });
  require('../src/framework2-creation/starter').addRecovery(files);
  const text = new Map(files.map(f => [f.path, String(f.content)]));
  const declarations = declare({ notes: { preset: 'private', columns: COLUMNS } });
  const found = () => sourceProblems([...text.keys()], declarations, { read: p => text.get(p) });
  const root = text.get('src/routes/__root.tsx');
  assert.match(root, /import \{ accessLines \} from '\.\.\/\.\.\/\.homeroom\/access'/);
  assert.deepEqual(found(), []);
  assert.match(text.get('CLAUDE.md'), /in lines Homeroom writes from dapp\.json on every build/);
  text.set('src/routes/__root.tsx', root + `<p>${MEMBER_NOTICE}</p>`);
  assert.deepEqual(found().map(p => p.split(' ')[0]), ['src/routes/__root.tsx']);
});
