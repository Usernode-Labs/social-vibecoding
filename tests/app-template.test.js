'use strict';

// Templates (docs/plans/versions.md, "Templates"): an app that offers itself
// as something a group starts its own from says so in its dapp.json.
//
//   src/services/app-template.js   the block as the platform keeps it, a
//                                  maker's picks held to it, the fork
//                                  route's `template` object, and the rule
//                                  and words a new version starts with
//   src/services/app-manifest.js   readTemplate, read()'s `template`, and
//                                  the deploy's reconcileAppTemplate
//   src/services/upstream-lineage.js, app-forker.js
//                                  the block never travels
//
// Run with: node --test tests/app-template.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appTemplate = require('../src/services/app-template');
const appManifest = require('../src/services/app-manifest');
const governanceRules = require('../src/services/governance-rules');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// The first template's block, as its dapp.json writes it.
const ORGANIZER = {
  enabled: true,
  options: [
    { id: 'tools', label: 'Tools', pick: 'many',
      choices: [
        { id: 'gettogethers', label: 'Get-togethers', note: 'Recurring meetups with RSVPs', default: true },
        { id: 'signups', label: 'Sign-ups', note: 'Slots people claim', default: true },
        { id: 'polls', label: 'Polls', note: 'Quick votes', default: true },
        { id: 'rides', label: 'Rides', note: 'Who is driving, who needs a lift' },
      ] },
    { id: 'look', label: 'Look', pick: 'one',
      choices: [
        { id: 'porch', label: 'Porch', default: true },
        { id: 'noticeboard', label: 'Noticeboard' },
        { id: 'fieldday', label: 'Field day' },
      ] },
  ],
  asks: { getIn: true, approval: true },
  organizers: 'Organizers',
};
const BLOCK = appTemplate.normalize(ORGANIZER);

// ── The block ─────────────────────────────────────────────────────────

test('an app is a template when its block is an object that is not switched off', () => {
  assert.deepEqual(appTemplate.normalize({ enabled: true }), {
    enabled: true, options: [], asks: { getIn: false, approval: false }, organizers: 'Organizers',
  }, 'enabled alone is a template with nothing to pick');
  assert.equal(appTemplate.normalize({}).enabled, true, 'a block with no enabled line is on');
  for (const not of [undefined, null, true, 'yes', 3, [], [{ enabled: true }], { enabled: false },
    { enabled: false, options: ORGANIZER.options }]) {
    assert.equal(appTemplate.normalize(not), null, JSON.stringify(not));
  }
});

test('the normalized block fills defaults and drops what it does not know', () => {
  assert.deepEqual(BLOCK, {
    enabled: true,
    options: [
      { id: 'tools', label: 'Tools', pick: 'many',
        choices: [
          { id: 'gettogethers', label: 'Get-togethers', note: 'Recurring meetups with RSVPs', default: true },
          { id: 'signups', label: 'Sign-ups', note: 'Slots people claim', default: true },
          { id: 'polls', label: 'Polls', note: 'Quick votes', default: true },
          { id: 'rides', label: 'Rides', note: 'Who is driving, who needs a lift', default: false },
        ] },
      { id: 'look', label: 'Look', pick: 'one',
        choices: [
          { id: 'porch', label: 'Porch', default: true },
          { id: 'noticeboard', label: 'Noticeboard', default: false },
          { id: 'fieldday', label: 'Field day', default: false },
        ] },
    ],
    asks: { getIn: true, approval: true },
    organizers: 'Organizers',
  });
  const extra = appTemplate.normalize({
    enabled: 'yes', surprise: 1,
    options: [{ id: 'look', label: '  Look \n', pick: 'one', colour: 'red',
      choices: [{ id: 'porch', label: 'Porch', icon: 'x', default: 'true' }] }],
    asks: { getIn: 'yes', approval: 1, other: true },
  });
  assert.deepEqual(extra, {
    enabled: true,
    options: [{ id: 'look', label: 'Look', pick: 'one', choices: [{ id: 'porch', label: 'Porch', default: true }] }],
    asks: { getIn: false, approval: false },
    organizers: 'Organizers',
  }, 'unknown keys go; only a real true asks or marks a default; a one group still has its default');
  assert.deepEqual(appTemplate.normalize(BLOCK), BLOCK, 'normalizing what was kept changes nothing');
});

test('a part that cannot be read is dropped, never the whole block', () => {
  const choice = (id, extra = {}) => ({ id, label: id, ...extra });
  const group = (id, extra = {}) => ({ id, label: id, pick: 'many', choices: [choice('a')], ...extra });
  const ids = (raw) => appTemplate.normalize({ options: raw }).options.map((g) => g.id);

  // Groups: at most four, each with a readable id, label, pick and choice.
  assert.deepEqual(ids([group('a'), group('b'), group('c'), group('d'), group('e')]), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ids([group('a'), group('a'), group('b')]), ['a', 'b'], 'an id is used once');
  assert.deepEqual(ids([
    group('Tools'), group('has space'), group(''), group('x'.repeat(33)), { ...group('n'), id: 7 },
    group('nolabel', { label: '' }), group('longlabel', { label: 'x'.repeat(41) }),
    group('pick', { pick: 'some' }), group('nochoices', { choices: [] }), group('badchoices', { choices: 'a' }),
    group('allbad', { choices: [{ id: 'A', label: 'a' }] }), 'tools', null,
    group('ok-1'), group('x'.repeat(32), { label: 'y'.repeat(40) }),
  ]), ['ok-1', 'x'.repeat(32)]);
  assert.deepEqual(appTemplate.normalize({ options: 'tools' }).options, []);

  // Choices: one to twelve, each with a readable id and label; a note that
  // is too long goes without taking its choice with it.
  const choices = (raw) => appTemplate.normalize({ options: [group('g', { choices: raw })] }).options[0].choices;
  assert.equal(choices(Array.from({ length: 15 }, (_, i) => choice(`c${i}`))).length, 12);
  assert.deepEqual(choices([choice('a'), choice('a'), choice('B'), choice('b', { label: 'x'.repeat(41) }), null, choice('c')])
    .map((c) => c.id), ['a', 'c']);
  assert.deepEqual(choices([choice('a', { note: 'n'.repeat(80) }), choice('b', { note: 'n'.repeat(81) }), choice('c', { note: 9 })]), [
    { id: 'a', label: 'a', note: 'n'.repeat(80), default: false },
    { id: 'b', label: 'b', default: false },
    { id: 'c', label: 'c', default: false },
  ]);

  // A swatch is one or two #RRGGBB colours, kept in capitals. Anything else
  // drops the swatch and keeps the choice.
  assert.deepEqual(choices([
    choice('two', { note: 'Warm', swatch: ['#f7c89c', '#9FB88E'], default: true }),
    choice('one', { swatch: ['#ff6b5e'] }),
  ]), [
    { id: 'two', label: 'two', note: 'Warm', swatch: ['#F7C89C', '#9FB88E'], default: true },
    { id: 'one', label: 'one', swatch: ['#FF6B5E'], default: false },
  ]);
  for (const bad of [
    [], ['#F7C89C', '#9FB88E', '#FFE873'], ['#FFF'], ['F7C89C'], ['#F7C89G'], ['#F7C89C0'], ['red'],
    ['#F7C89C', 'red'], ['#F7C89C', null], [7], '#F7C89C', { 0: '#F7C89C' }, null, true,
    ['#F7C89C\n'], [' #F7C89C'], ['url(#F7C89C)'],
  ]) {
    assert.deepEqual(choices([choice('a', { swatch: bad })]), [{ id: 'a', label: 'a', default: false }], JSON.stringify(bad));
  }
  // A block read back from the row normalizes to itself.
  const kept = appTemplate.normalize({ options: [group('g', { choices: [choice('a', { swatch: ['#f7c89c', '#9fb88e'] })] })] });
  assert.deepEqual(appTemplate.blockOf({ template_block: JSON.stringify(kept) }), kept);

  // A one group has exactly one default: the first marked, else its first.
  const one = (raw) => appTemplate.normalize({ options: [group('g', { pick: 'one', choices: raw })] })
    .options[0].choices.filter((c) => c.default).map((c) => c.id);
  assert.deepEqual(one([choice('a'), choice('b')]), ['a']);
  assert.deepEqual(one([choice('a'), choice('b', { default: true }), choice('c', { default: true })]), ['b']);

  // The organizers' name: one to forty characters, else the default.
  assert.equal(appTemplate.normalize({ organizers: '  Block  captains ' }).organizers, 'Block captains');
  assert.equal(appTemplate.normalize({ organizers: 'x'.repeat(40) }).organizers, 'x'.repeat(40));
  for (const bad of ['', '   ', 'x'.repeat(41), 7, ['Organizers']]) {
    assert.equal(appTemplate.normalize({ organizers: bad }).organizers, 'Organizers', JSON.stringify(bad));
  }
  assert.deepEqual(appTemplate.normalize({ asks: 'both' }).asks, { getIn: false, approval: false });
});

test('the reader never throws, and says what it left out', () => {
  const hostile = [null, 7, 'x', [], { options: [null, 7, { id: {}, choices: {} }], asks: [], organizers: {} },
    { options: { length: 3 } }, { options: [{ id: 'a', label: 'a', pick: 'one', choices: [null, [], { id: [] }] }] }];
  for (const raw of hostile) {
    assert.doesNotThrow(() => appTemplate.normalize(raw));
    assert.doesNotThrow(() => appTemplate.problems(raw));
    assert.doesNotThrow(() => appManifest.readTemplate({ template: raw }));
  }
  assert.deepEqual(appTemplate.problems(ORGANIZER), []);
  assert.deepEqual(appTemplate.problems({ enabled: false, options: 'x' }), [], 'a block that is off is not read');
  const said = appTemplate.problems({
    options: [{ id: 'Bad' }, { id: 'g', label: 'g', pick: 'many', choices: [{ id: 'a', label: 'a' }, { id: 'B' }] },
      {}, {}, {}],
    asks: [], organizers: '',
  });
  assert.equal(said.length, 8);
  assert.match(said.join('\n'), /at most 4 groups/);
  assert.match(said.join('\n'), /template\.options\[1\] lost 1 of its choices/);
});

// ── dapp.json, read and reconciled ────────────────────────────────────

function withManifest(obj, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'template-manifest-'));
  try {
    if (obj !== undefined) fs.writeFileSync(path.join(dir, 'dapp.json'), typeof obj === 'string' ? obj : JSON.stringify(obj));
    return fn(appManifest.read(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('read() carries the template block, null on everything that is not one', () => {
  assert.deepEqual(appManifest.readTemplate({ template: ORGANIZER }), BLOCK);
  assert.equal(appManifest.readTemplate({}), null);
  assert.equal(appManifest.readTemplate(null), null);
  withManifest({ name: 'Community Organizer', template: ORGANIZER }, (m) => assert.deepEqual(m.template, BLOCK));
  withManifest({ name: 'Tier list' }, (m) => assert.equal(m.template, null));
  withManifest({ name: 'Was one', template: { ...ORGANIZER, enabled: false } }, (m) => assert.equal(m.template, null));
  // The three answers of a file that is missing or cannot be read.
  withManifest(undefined, (m) => assert.equal(m.template, null));
  withManifest('{ not json', (m) => assert.equal(m.template, null));
});

test('the deploy reconciles the block into apps.template_block, and clears it', async () => {
  const calls = [];
  let answer = [{ offered: true }];
  const pool = { async query(sql, params) { calls.push({ sql: String(sql), params }); return { rows: answer }; } };

  assert.equal(await appManifest.reconcileAppTemplate(pool, { id: 3, slug: 'organizer' }, { template: BLOCK }), true);
  assert.match(calls[0].sql, /UPDATE apps\s+SET template_block = CASE WHEN upstream IS NULL THEN \$2::jsonb END/,
    'a version is never itself a template, whatever its dapp.json says');
  assert.match(calls[0].sql, /template_block IS DISTINCT FROM \(CASE WHEN upstream IS NULL THEN \$2::jsonb END\)/,
    'nothing is written when nothing changed');
  assert.deepEqual(calls[0].params, [3, JSON.stringify(BLOCK)]);

  // No block (or one switched off, which read() gives as null) clears it:
  // absent is how a template stops being one.
  answer = [{ offered: false }];
  assert.equal(await appManifest.reconcileAppTemplate(pool, { id: 3 }, { template: null }), true);
  assert.deepEqual(calls[1].params, [3, null]);
  assert.equal(await appManifest.reconcileAppTemplate(pool, { id: 3 }, {}), true);
  assert.deepEqual(calls[2].params, [3, null]);

  answer = [];
  assert.equal(await appManifest.reconcileAppTemplate(pool, { id: 3 }, { template: BLOCK }), false, 'unchanged');
  assert.equal(await appManifest.reconcileAppTemplate(pool, { id: 3 }, null), false);
  assert.equal(calls.length, 4, 'no manifest read, nothing asked');

  assert.match(read('src/services/staging.js'),
    /await appManifest\.reconcileAppFollow\(prodPool, app, manifest\)\s+\.catch\([^\n]+\n[\s\S]{0,400}await appManifest\.reconcileAppTemplate\(prodPool, app, manifest\)\s+\.catch\(/,
    'run on every production rebuild, beside the following reconcile, best-effort');
});

test('the two columns are added by a recorded migration, beside the starter column they are not', () => {
  const sql = read('src/db/migrations/app-template-block.sql');
  assert.match(sql, /ALTER TABLE apps ADD COLUMN IF NOT EXISTS template_block JSONB;/);
  assert.match(sql, /ALTER TABLE apps ADD COLUMN IF NOT EXISTS template_setup JSONB;/);
  const manifest = JSON.parse(read('src/db/migrations/manifest.json'));
  assert.ok(manifest.migrations.some((m) => m.id === 'app-template-block'));
  assert.deepEqual(appTemplate.blockOf({ template_block: BLOCK }), BLOCK);
  assert.deepEqual(appTemplate.blockOf({ template_block: JSON.stringify(BLOCK) }), BLOCK, 'JSONB, or its text');
  // apps.template is the starter a project was scaffolded from: a string,
  // never read as a block.
  for (const row of [null, {}, { template: 'tier-list' }, { template_block: null }, { template_block: '{' },
    { template_block: { enabled: false } }]) {
    assert.equal(appTemplate.blockOf(row), null, JSON.stringify(row));
  }
});

// ── The block never travels ───────────────────────────────────────────

test('the block stays with the original: left out of updates and suggestions, stripped from a new version', () => {
  const lineage = require('../src/services/upstream-lineage');
  const forker = require('../src/services/app-forker');
  assert.ok(lineage.EXCLUDED_MANIFEST_KEYS.includes('template'));
  assert.ok(forker.FORK_STRIPPED_MANIFEST_KEYS.includes('template'));

  // An original that becomes a template (or changes what its make screen
  // asks) offers its versions nothing by that.
  const base = JSON.stringify({ name: 'Organizer' });
  const head = JSON.stringify({ name: 'Organizer', template: ORGANIZER });
  assert.deepEqual(lineage.mergeManifest(base, head, JSON.stringify({ name: 'Maple Street' })), { changed: false });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'template-strip-'));
  try {
    fs.writeFileSync(path.join(dir, 'dapp.json'), JSON.stringify({ name: 'Organizer', template: ORGANIZER, tests: [] }));
    forker.rewriteDappName(dir, 'Maple Street');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'dapp.json'), 'utf8')),
      { name: 'Maple Street', tests: [], followOriginal: true }, 'a version is never itself a template');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Picks ─────────────────────────────────────────────────────────────

test('picks are held to the block: unknown groups and choices dropped, a missing group gets its defaults', () => {
  const defaults = { tools: ['gettogethers', 'signups', 'polls'], look: 'porch' };
  for (const nothing of [undefined, null, {}, 'tools', 7, []]) {
    assert.deepEqual(appTemplate.validPicks(BLOCK, nothing), defaults, JSON.stringify(nothing));
  }
  assert.deepEqual(appTemplate.validPicks(BLOCK, { tools: ['rides', 'polls', 'nope', 'polls', 7], look: 'fieldday', theme: 'dark' }),
    { tools: ['polls', 'rides'], look: 'fieldday' }, 'in the block\'s order, each once');
  assert.deepEqual(appTemplate.validPicks(BLOCK, { tools: [] }), { tools: [], look: 'porch' }, 'a many group may be empty');
  assert.deepEqual(appTemplate.validPicks(BLOCK, { tools: ['nope'] }).tools, [], 'nothing known is still an answer');
  // The wrong kind of value is no answer: the group's defaults.
  assert.deepEqual(appTemplate.validPicks(BLOCK, { tools: 'polls', look: ['noticeboard'] }), defaults);
  assert.deepEqual(appTemplate.validPicks(BLOCK, { look: 'nope' }).look, 'porch');
  assert.deepEqual(appTemplate.validPicks(BLOCK, { tools: null, look: null }), defaults);
  // A one group whose block marks no default uses its first choice.
  const plain = appTemplate.normalize({ options: [{ id: 'look', label: 'Look', pick: 'one',
    choices: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] });
  assert.deepEqual(appTemplate.validPicks(plain, {}), { look: 'a' });
  // A template with nothing to pick, and no block at all.
  assert.deepEqual(appTemplate.validPicks(appTemplate.normalize({ enabled: true }), { tools: ['polls'] }), {});
  assert.deepEqual(appTemplate.validPicks(null, { tools: ['polls'] }), {});
  // An inherited name is not a pick.
  assert.deepEqual(appTemplate.validPicks(BLOCK, Object.create({ look: 'fieldday' })), defaults);
});

// ── The fork route's `template` object ────────────────────────────────

test('the setup is the picks, how people get in and who approves, strictly', () => {
  assert.deepEqual(appTemplate.parseSetup(BLOCK, {}), {
    setup: { picks: { tools: ['gettogethers', 'signups', 'polls'], look: 'porch' }, getIn: 'link', approval: 'organizers', organizers: 'Organizers' },
  });
  assert.deepEqual(appTemplate.parseSetup(BLOCK, { picks: { tools: ['polls'], look: 'noticeboard' }, getIn: 'listed', approval: 'group' }), {
    setup: { picks: { tools: ['polls'], look: 'noticeboard' }, getIn: 'listed', approval: 'group', organizers: 'Organizers' },
  });
  for (const getIn of appTemplate.GET_IN) assert.equal(appTemplate.parseSetup(BLOCK, { getIn }).setup.getIn, getIn);
  assert.deepEqual([...appTemplate.GET_IN], ['link', 'ask', 'listed']);
  assert.deepEqual([...appTemplate.APPROVALS], ['organizers', 'group']);

  const refused = (raw, field) => {
    const out = appTemplate.parseSetup(BLOCK, raw);
    assert.equal(out.code, 'invalid_template_setup', JSON.stringify(raw));
    assert.equal(out.field, field);
    assert.ok(out.error && !/—/.test(out.error));
    assert.equal(out.setup, undefined);
  };
  refused({ getIn: 'open' }, 'getIn');
  refused({ getIn: true }, 'getIn');
  refused({ approval: 'me' }, 'approval');
  refused({ approval: ['group'] }, 'approval');
  for (const notAnObject of ['x', 7, true, [], [{}]]) refused(notAnObject, 'template');
});

test('a choice the template does not ask is stored as its default, whatever was sent', () => {
  const quiet = appTemplate.normalize({ ...ORGANIZER, asks: {} });
  assert.deepEqual(appTemplate.parseSetup(quiet, { getIn: 'listed', approval: 'group' }).setup,
    { picks: { tools: ['gettogethers', 'signups', 'polls'], look: 'porch' }, getIn: 'link', approval: 'organizers', organizers: 'Organizers' });
  assert.equal(appTemplate.parseSetup(quiet, { getIn: 'nonsense', approval: 9 }).error, undefined, 'not read, so not refused');
  const half = appTemplate.normalize({ ...ORGANIZER, asks: { approval: true } });
  assert.deepEqual([appTemplate.parseSetup(half, { getIn: 'listed', approval: 'group' }).setup.getIn,
    appTemplate.parseSetup(half, { getIn: 'listed', approval: 'group' }).setup.approval], ['link', 'group']);
});

test('a stored setup reads back as the copy needs it, from JSONB or its text', () => {
  const setup = appTemplate.parseSetup(BLOCK, { picks: { look: 'fieldday' }, getIn: 'ask', approval: 'group' }).setup;
  assert.deepEqual(appTemplate.readSetup({ template_setup: setup }), setup);
  assert.deepEqual(appTemplate.readSetup({ template_setup: JSON.stringify(setup) }), setup);
  for (const row of [null, {}, { template_setup: null }, { template_setup: '{' }, { template_setup: [] }]) {
    assert.equal(appTemplate.readSetup(row), null, 'an ordinary version has none');
  }
  assert.deepEqual(appTemplate.readSetup({ template_setup: { getIn: 'x', approval: 'y', organizers: '' } }),
    { picks: {}, getIn: 'link', approval: 'organizers', organizers: 'Organizers' });
});

// ── What a new version starts with ────────────────────────────────────

test('organizers: the maker\'s yes, or one from the group the app keeps', () => {
  assert.deepEqual(appTemplate.governanceBlockFor(BLOCK, 'organizers'), {
    groups: [{ name: 'Organizers', keptByApp: true }],
    rules: [{ group: 'creator', atLeast: 1 }, { group: 'Organizers', atLeast: 1 }],
  });
  const captains = appTemplate.normalize({ organizers: 'Block captains' });
  assert.deepEqual(appTemplate.governanceBlockFor(captains, 'organizers'), {
    groups: [{ name: 'Block captains', keptByApp: true }],
    rules: [{ group: 'creator', atLeast: 1 }, { group: 'Block captains', atLeast: 1 }],
  });
  assert.equal(appTemplate.parseSetup(captains, {}).setup.organizers, 'Block captains');
  // A name the approval rules cannot hold as a group falls back to the default.
  for (const name of ['Members', 'admins', 'creator', 'x'.repeat(governanceRules.GROUP_NAME_MAX + 1)]) {
    const block = appTemplate.normalize({ organizers: name });
    assert.equal(appTemplate.governanceBlockFor(block, 'organizers').groups[0].name, 'Organizers', name);
    assert.equal(appTemplate.parseSetup(block, {}).setup.organizers, 'Organizers', name);
  }
  assert.deepEqual(appTemplate.governanceBlockFor(BLOCK, 'group'), { preset: 'group_vote' });
  assert.deepEqual(appTemplate.governanceBlockFor(null, undefined).groups, [{ name: 'Organizers', keptByApp: true }]);
});

test('the rule on the row is the rule its dapp.json will say, so the first deploy changes nothing', () => {
  for (const [block, approval] of [[BLOCK, 'organizers'], [BLOCK, 'group'], [appTemplate.normalize({ organizers: 'Block captains' }), 'organizers']]) {
    const written = appTemplate.governanceBlockFor(block, approval);
    const stored = appTemplate.storedGovernanceFor(block, approval);
    // dapp.json's reader takes the block as it is written...
    const readBack = appManifest.readGovernance({ governance: written });
    assert.ok(readBack && readBack.rules, 'the deploy reads it as rules');
    // ...and stores it as the row already holds it.
    assert.deepEqual(governanceRules.storedForm(readBack.rules), stored);
    // Written back out, it is the same block again.
    assert.deepEqual(governanceRules.blockFor(readBack.rules), written);
  }
  assert.deepEqual(appTemplate.storedGovernanceFor(BLOCK, 'organizers'), {
    preset: null,
    groups: [{ name: 'Organizers', people: [], keptByApp: true, ids: [] }],
    rules: [{ group: 'creator', kind: 'atLeast', n: 1 }, { group: 'organizers', kind: 'atLeast', n: 1 }],
  });
  assert.equal(appTemplate.storedGovernanceFor(BLOCK, 'group').preset, 'group_vote');
});

test('words.json gets what was picked, how people get in, the name, and the organizers only when they approve', () => {
  const group = appTemplate.parseSetup(BLOCK, { picks: { tools: ['polls'], look: 'porch' }, getIn: 'ask', approval: 'group' }).setup;
  assert.deepEqual(appTemplate.wordsEntry(group, 'Maple Street Neighbors'),
    { picks: { tools: ['polls'], look: 'porch' }, getIn: 'ask', name: 'Maple Street Neighbors' },
    'the group votes: no organizers key');
  const organizers = appTemplate.parseSetup(BLOCK, { picks: { tools: ['polls'], look: 'porch' }, getIn: 'ask', approval: 'organizers' }).setup;
  const entry = appTemplate.wordsEntry(organizers, ' Maple Street Neighbors ');
  assert.deepEqual(Object.keys(entry), ['picks', 'getIn', 'name', 'organizers']);
  assert.equal(entry.name, 'Maple Street Neighbors');
  // The same name the approval rule's group carries, whatever the block said.
  assert.equal(entry.organizers, appTemplate.governanceBlockFor(organizers, 'organizers').groups[0].name);
  for (const name of ['Block captains', 'members', 'x'.repeat(40), '']) {
    const setup = { ...organizers, organizers: name };
    assert.equal(appTemplate.wordsEntry(setup, 'A').organizers,
      appTemplate.governanceBlockFor(setup, 'organizers').groups[0].name, name);
  }
  assert.equal(appTemplate.wordsEntry({ ...organizers, organizers: 'members' }, 'A').organizers, 'Organizers');
  // No name to give: the key is left out rather than written empty.
  assert.deepEqual(appTemplate.wordsEntry(group, ''), { picks: { tools: ['polls'], look: 'porch' }, getIn: 'ask' });
  assert.deepEqual(appTemplate.wordsEntry(null), { picks: {}, getIn: 'link' });
});

// ── What the payloads say ─────────────────────────────────────────────
//
// Against a real PostgreSQL in tests/app-template-postgres.test.js; here,
// the shape, and that the directory stays one query.

function directoryPool(rows) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      const text = String(sql);
      queries.push({ sql: text, params });
      return /FROM apps a\s+LEFT JOIN \(\s+SELECT aa\.app_id/.test(text) ? { rows } : { rows: [] };
    },
  };
}
const directoryRow = (overrides = {}) => ({
  id: 3, name: 'Community Organizer', slug: 'organizer', status: 'running',
  collab_visibility: 'public', view_visibility: 'public', approver_policy: 'anyone', approvals_required: null,
  governance_rules: null, has_creator: true, anon_shell: 'public', plays: '12', hearts: '2',
  template: true, template_block: BLOCK, communities: '4', template_plays: '57',
  ...overrides,
});

test('the public directory tags a template and counts what was made from it, in its one query', async () => {
  const { listPublicApps } = require('../src/services/public-app-directory');
  const pool = directoryPool([
    directoryRow(),
    directoryRow({ id: 4, slug: 'tier-list', template: false, template_block: null, communities: '0', template_plays: '9', plays: '9' }),
  ]);
  const [organizer, plain] = await listPublicApps(pool, { includeWallets: false });
  assert.deepEqual([organizer.template, organizer.communities, organizer.template_plays, organizer.plays], [true, 4, 57, 12]);
  assert.deepEqual([plain.template, plain.communities, plain.template_plays], [false, 0, 9]);
  assert.equal('template_block' in organizer, false, 'the list never carries the block');

  const directory = pool.queries.filter((q) => /FROM apps a\s+LEFT JOIN/.test(q.sql));
  assert.equal(directory.length, 1, 'one query for the whole list, whatever it holds');
  const { sql } = directory[0];
  assert.match(sql, /\(a\.template_block IS NOT NULL\) AS template, a\.template_block,/);
  // Versions are counted by the expression the schema indexes, grouped once.
  assert.match(sql, /SELECT \(v\.upstream->>'appId'\)::int AS app_id, COUNT\(\*\) AS cnt\s+FROM apps v\s+WHERE v\.upstream IS NOT NULL\s+GROUP BY \(v\.upstream->>'appId'\)::int\s+\) vc ON vc\.app_id = a\.id/);
  // Their plays are summed only for a row that is a template, and counted
  // as a play is everywhere: people, not synthetic accounts, plus visitors.
  assert.match(sql, /LEFT JOIN LATERAL \([\s\S]+?WHERE a\.template_block IS NOT NULL\s+AND v\.upstream IS NOT NULL AND \(v\.upstream->>'appId'\)::int = a\.id\s+\) version_plays ON TRUE/);
  assert.match(sql, /WHERE va\.app_id = v\.id AND vu\.is_synthetic IS NOT TRUE/);
  assert.match(sql, /FROM app_visitor_plays vp WHERE vp\.app_id = v\.id/);
  assert.match(sql, /\+ COALESCE\(version_plays\.cnt, 0\)\) AS template_plays/);
});

test('the project page\'s read carries the block too, null for an app that is not a template', async () => {
  const { listPublicApps } = require('../src/services/public-app-directory');
  const { loadProjectOverview } = require('../src/services/public-project');
  const [one] = await listPublicApps(directoryPool([directoryRow()]), { includeWallets: false, slug: 'organizer', templateBlock: true });
  assert.deepEqual(one.template_block, BLOCK);

  const gh = { isEnabled: () => false };
  const overview = await loadProjectOverview(directoryPool([directoryRow()]), 'organizer', { gh });
  assert.deepEqual(overview.template_block, BLOCK);
  assert.deepEqual([overview.app.template, overview.app.communities, overview.app.template_plays], [true, 4, 57]);
  assert.deepEqual(overview.app.template_block, BLOCK, 'beside the tag it explains, for a reader of either');

  const plain = await loadProjectOverview(
    directoryPool([directoryRow({ template: false, template_block: null, communities: '0', template_plays: '12' })]), 'organizer', { gh });
  assert.equal(plain.template_block, null);
  assert.equal(plain.app.template_block, null);
  assert.equal(plain.app.template, false);
  // A block the column holds but that no longer reads as one is no block.
  const off = await loadProjectOverview(
    directoryPool([directoryRow({ template_block: { enabled: false } })]), 'organizer', { gh });
  assert.equal(off.template_block, null);
});
