'use strict';

// What a tables project may declare (src/framework2/tables-only.js), as the
// release build and the local dev host both ask it.
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/framework2/declarations');
const { sourceProblems, changeProblems, restrictedTables, MEMBER_NOTICE } = require('../src/framework2/tables-only');
const { POLICY } = require('../src/framework2-creation/access');

const COLUMNS = { title: { type: 'text' } };
const declare = tables => D.normalizeDeclarations({ tables });
const problems = (declarations, { files = {}, ...options } = {}) =>
  sourceProblems(Object.keys(files), declarations, { read: p => files[p], ...options });

test('a new table may be shared, owner-edited or private, and nothing else', () => {
  const offered = declare({
    lists: { preset: 'members', columns: COLUMNS },
    posts: { preset: 'owner', columns: COLUMNS },
    notes: { preset: 'private', columns: COLUMNS },
  });
  assert.deepEqual(problems(offered), []);
  assert.deepEqual(restrictedTables(offered).sort(), ['notes', 'posts']);
  for (const rule of [{ preset: 'admin' }, { preset: 'hidden' }, { read: 'anyone', write: 'owner' }]) {
    assert.deepEqual(problems(declare({ x: { ...rule, columns: COLUMNS } })),
      ['Use the members, owner, private or shared preset for x.'], JSON.stringify(rule));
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

test('an existing table keeps its rule', () => {
  const before = declare({ lists: { preset: 'members', columns: COLUMNS } });
  const after = declare({ lists: { preset: 'private', columns: COLUMNS }, notes: { preset: 'private', columns: COLUMNS } });
  assert.deepEqual(changeProblems(before, after), ['Keep the existing rules for lists.']);
});

test('leaving a right to functions waits for functions, and is never taken back on a live table', () => {
  const lists = (viaFunctions) => declare({ lists: { preset: 'members', viaFunctions, columns: COLUMNS } });
  assert.deepEqual(problems(lists(['add'])), ['Leave viaFunctions out of lists. Custom functions are unsupported.']);
  assert.deepEqual(problems(lists([])), []);
  assert.deepEqual(changeProblems(lists([]), lists(['add'])), []);
  assert.deepEqual(changeProblems(lists(['add']), lists(['add', 'edit'])), []);
  assert.deepEqual(changeProblems(lists(['add']), lists(['edit'])), ['Keep the existing rules for lists.']);
});

test('the starter\'s own notice is found, and its instructions say when to reword it', () => {
  const files = require('../src/services/app-creator').starterFiles({ id: 1, slug: 'tasks', name: 'Tasks', framework: 2, tables_starter: 'react-vite' });
  require('../src/framework2-creation/starter').addRecovery(files);
  const text = new Map(files.map(f => [f.path, String(f.content)]));
  const declarations = declare({ notes: { preset: 'private', columns: COLUMNS } });
  const found = sourceProblems([...text.keys()], declarations, { read: p => text.get(p) });
  assert.deepEqual(found.map(p => p.split(' ')[0]), ['src/routes/__root.tsx']);
  assert.match(text.get('CLAUDE.md'), /adds an owner or private table rewords it/);
});
