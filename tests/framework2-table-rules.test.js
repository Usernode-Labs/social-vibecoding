'use strict';

// Who may see and change a change's new tables, and what its server
// functions may do, from its plan to its proposal: the rules in plain words,
// the plan's JSON block compared with what was built, and what the planner,
// the builder and the reviewer are told of them. No model anywhere.
// test:changed: when src/framework2/react-conventions.md (its example is built here)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.DATABASE_URL ||= 'postgres://usernode:test@db.example.test:5432/usernode';

const D = require('../src/framework2/declarations');
const rules = require('../src/framework2/table-rules');
const live = require('../src/services/homeroom-bot-live');
const review = require('../src/services/bot-review');
const { readDeclarations } = require('../src/framework2/server-functions');
const { getConventions } = require('../src/framework2/conventions');
const { SHAPES } = require('./lib/shared-shapes');

const REACT = { framework: 2, tablesStarter: 'react-vite' };
const text = { type: 'text' };
const club = { preset: 'shared', roles: ['member', 'leader'], join: 'member', grants: { leader: ['member'] }, access: { read: ['members'], edit: ['owner', 'leader'] } };
const messages = { preset: 'shared', through: 'club', access: { read: ['people'], add: ['people'], edit: { own: ['people'] }, remove: { own: ['people'], any: ['owner', 'leader'] } } };
const built = (over = {}) => ({ tables: {
  clubs: { ...club, columns: { name: text }, ...over.clubs },
  messages: { ...messages, columns: { club: { type: 'ref', to: 'clubs' }, body: text }, ...over.messages },
} });
const planned = (tables, functions) => `# Clubs\n\n## Technical implementation\n\n\`\`\`json\n${JSON.stringify({ tables, functions }, null, 2)}\n\`\`\`\n`;
// A server function's file, with what it declares.
const file = (name, declares = '') => `import { serverFunction } from 'homeroom/server';\nexport const ${name} = serverFunction({ ${declares} async run() { return 1; } });\n`;
const EVENTS = { preset: 'owner', columns: { places: { type: 'int' } } };
const OPEN_SEATS = { preset: 'owner', columns: { event: { type: 'ref', to: 'events' } } };
const SEATS = { ...OPEN_SEATS, viaFunctions: ['add', 'edit'] };

test('rules read as a person would say them', () => {
  const found = rules.report({ manifest: built() });
  assert.equal(found.shares, true);
  assert.deepEqual(found.tables, [
    { name: 'clubs', text: 'See: every project member. Add: every project member, who is then its owner. Change: owner, leader. Delete: owner. People: owner is always on it, and adds and removes member, leader; leader adds and removes member; any project member can join as member; anyone but the owner can take themselves off.' },
    { name: 'messages', text: 'In each row of `clubs`. See: everyone on it. Add: everyone on it. Change: everyone on it (only rows they added). Delete: owner, leader; member (only rows they added).' },
  ]);
  const plain = rules.report({ manifest: { tables: {
    a: { preset: 'members', columns: { t: text } }, b: { preset: 'owner', columns: { t: text } }, c: { preset: 'private', columns: { t: text } } } } });
  assert.equal(plain.shares, false);
  assert.deepEqual(plain.tables.map((x) => x.text), [
    'See, add, change and delete: every project member.',
    'See and add: every project member. Change: who added the row. Delete: who added the row, or a project admin.',
    'See, change and delete: who added the row. Add: every project member.',
  ]);
});

test('what is left to server functions, and what they may do, reads the same way', () => {
  const manifest = { tables: { events: EVENTS, seats: SEATS, secrets: { preset: 'hidden', columns: { t: text } },
    clubs: { ...built().tables.clubs, viaFunctions: ['add', 'remove'] } } };
  const sources = new Map([
    ['src/seats.server.ts', file('take', "allow: { seats: ['add'], secrets: ['read', 'edit'] },")],
    ['src/count.server.ts', file('count', "call: 'admin',")],
  ]);
  const found = rules.report({ manifest, sources });
  assert.deepEqual([found.shares, found.lends], [true, true]);
  const told = Object.fromEntries([...found.tables, ...found.functions].map((x) => [x.name, x.text]));
  assert.equal(told.seats, 'See: every project member. Add and change: only through a server function. Delete: who added the row, or a project admin. Whoever sees a row sees whose call added it.');
  const sums = (more) => rules.report({ manifest: { tables: { sums: { preset: 'members', viaFunctions: ['add', 'edit', 'remove'], columns: { t: text }, ...more } } } }).tables[0].text;
  assert.match(sums({ anonymous: true }), /function\. Nobody is recorded as who added a row\.$/);
  assert.match(sums({}), /Whoever sees a row sees whose call added it\.$/);
  assert.equal(told.secrets, 'See, add, change and delete: only through a server function.');
  assert.match(told.clubs, /Add: only through a server function\. Who calls it is then its owner\. Change: owner, leader\. Delete: only through a server function\./);
  assert.equal(told.take, 'Called by: every project member. Beyond what they may do themselves, it can add rows to `seats`, see every row of `secrets` and change any row of `secrets`.');
  assert.equal(told.count, 'Called by: project admins only. It can do only what they may do themselves.');
  assert.match(rules.lines(found), /\n- Server function `take`: Called by/);
  assert.doesNotMatch(rules.lines(found), /serverFunction\(/, 'people read the rights');
  assert.match(rules.linesWithCode(found), /==== src\/seats\.server\.ts ====\nimport \{ serverFunction \}/, 'the reviewer reads the code too');
  assert.equal(rules.report({ manifest: { tables: { events: EVENTS } }, sources: new Map([['src/a.server.ts', 'export const x = 1;']]) }), null,
    'a refused file is its preview\'s to explain');
});

test('a change to who may do what in an existing project is told, and nothing else is', () => {
  const open = { tables: { events: EVENTS, seats: OPEN_SEATS } };
  const closed = { tables: { events: EVENTS, seats: SEATS } };
  const was = new Map([['src/a.server.ts', file('take', "allow: { seats: ['add'] },")], ['src/b.server.ts', file('count')]]);
  const named = (found) => found && [found.tables.map((x) => x.name), found.functions.map((x) => x.name), found.lends];
  const tell = (manifest, sources, base = closed, baseSources = was) => named(rules.report({ manifest, base, sources, baseSources }));
  assert.equal(tell(closed, was), null);
  assert.deepEqual(tell(closed, was, open), [['seats'], [], true], 'a table closed later');
  const edit = (path, source) => new Map([...was, [path, source]]);
  assert.deepEqual(tell(closed, edit('src/a.server.ts', file('take', "allow: { seats: ['add', 'edit'] },"))), [[], ['take'], true], 'more rights');
  assert.deepEqual(tell(closed, edit('src/a.server.ts', `${was.get('src/a.server.ts')}// other checks\n`)), [[], ['take'], true], 'other code with the same rights');
  assert.equal(tell(closed, edit('src/b.server.ts', `${was.get('src/b.server.ts')}// other code\n`)), null, 'code that can do only what its caller can');
  assert.deepEqual(tell(closed, edit('src/c.server.ts', file('extra'))), [[], ['extra'], false], 'a function with no rights of its own needs no review');
});

test('server functions are compared with the plan', () => {
  const manifest = { tables: { events: EVENTS, seats: SEATS } };
  const sources = new Map([['src/a.server.ts', file('take', "input: { event: { type: 'ref', to: 'events' } }, allow: { seats: ['add'] },")]]);
  const base = { tables: { events: EVENTS, seats: OPEN_SEATS } };
  const differ = (tables, functions) => rules.report({ manifest, base, sources, plan: planned(tables, functions) }).differences;
  const take = { why: 'a limit', allow: { seats: ['add'] }, does: 'counts, then adds' };
  const seats = { viaFunctions: ['edit', 'add'] };
  assert.deepEqual(differ({ seats }, { take }), [], 'an existing table is planned by its viaFunctions alone');
  assert.deepEqual(differ({ seats: { preset: 'owner', ...seats } }, { take }), []);
  assert.deepEqual(differ(undefined, { take }), [], 'a plan with functions only');
  assert.match(differ({ seats: { viaFunctions: ['add'] } }, { take })[0], /^seats was built with other rules than the plan\. .*Add: only through a server function\. Change: who added/);
  assert.deepEqual(differ({ seats }, { take: { ...take, allow: {} } }),
    ['The server function take was built with other rights than the plan. The plan says: Called by: every project member. It can do only what they may do themselves.']);
  assert.match(differ({ seats }, { take: { ...take, call: 'admin' } })[0], /The plan says: Called by: project admins only/);
  assert.match(differ({ seats }, { take, leave: take })[0], /The plan has a server function leave, and the change does not add it/);
  assert.deepEqual(differ({ seats }), ['The plan says nothing of the server function take and its rights.']);
  assert.match(differ({ seats }, { take: { allow: { nowhere: ['add'] } } })[0], /cannot be used as written/);
  assert.deepEqual(rules.report({ manifest, base, sources }).differences, [], 'no plan to compare with');
});

test('only the tables a change adds are told', () => {
  const base = { tables: { notes: { preset: 'members', columns: { t: text } } } };
  assert.equal(rules.report({ manifest: base, base }), null);
  const both = { tables: { ...base.tables, ...built().tables } };
  assert.deepEqual(rules.report({ manifest: both, base }).tables.map((x) => x.name), ['clubs', 'messages']);
  assert.equal(rules.report({ manifest: { tables: { x: { preset: 'nope' } } } }), null, 'a refused dapp.json is its preview\'s to explain');
});

test('what was built is compared with the plan by meaning', () => {
  const differ = (plan, manifest = built()) => rules.differences(rules.fromPlan(plan), manifest);
  assert.deepEqual(differ(planned({ clubs: club, messages })), []);
  assert.deepEqual(differ('no block at all'), []);
  // Defaults written out, words in another order: the same rules.
  const written = { ...club, roles: ['member', 'leader'], access: { read: ['members'], edit: ['leader', 'owner'], remove: ['owner'] } };
  assert.deepEqual(differ(planned({ clubs: written, messages })), []);
  const [one, ...more] = differ(planned({ clubs: club, messages: { ...messages, access: { ...messages.access, remove: ['owner'] } } }));
  assert.deepEqual(more, []);
  assert.match(one, /^messages was built with other rules than the plan\. The plan says: .*Delete: owner\.$/);
  assert.match(differ(planned({ clubs: club, photos: messages }))[0], /The plan has a table photos/);
  assert.match(differ(planned({ clubs: { preset: 'private' } }))[0], /cannot be used as written/);
  assert.match(differ(planned({ clubs: club, messages: { preset: 'owner' } }))[0], /See and add: every project member/);
  assert.match(rules.lines(rules.report({ manifest: built(), plan: planned({ clubs: { ...club, grants: {} } }) })), /- Not as planned: clubs was built/);
});

test('an HTML plan carries its rules through to the build', () => {
  const { specHtmlToMarkdown } = require('../src/services/spec-html');
  const html = `<article data-spec><h1>Clubs</h1><section data-spec-tab="user"><p>x</p></section><section data-spec-tab="tech"><pre><code>${
    JSON.stringify({ tables: { clubs: club } }, null, 2).replace(/"/g, '&quot;')}</code></pre></section></article>`;
  const md = specHtmlToMarkdown(html);
  assert.deepEqual(rules.fromPlan(md.markdown ?? md).tables.get('clubs'), club);
});

test('the guide\'s example is valid and says what its text says', () => {
  const guide = getConventions(null, { tables_starter: 'react-vite' });
  const { tools, loans, matches, results, ...tables } = Object.fromEntries(rules.fromPlan(guide).tables);
  assert.deepEqual(Object.keys(tables), ['clubs', 'picks']);
  const got = D.checkDeclarations({ tables });
  assert.equal(got.ok, true, JSON.stringify(got.errors));
  assert.ok(got.declarations.tables.clubs_people);
  assert.match(rules.describe('picks', got.declarations), /Change: everyone on it \(only rows they added\)\. Delete: owner, host; reader \(only rows they added\)/);
  const [, code] = /```ts\n(\/\/ src\/loans\.server\.ts\n[\s\S]*?)```/.exec(guide);
  const lent = readDeclarations({ tables: { tools, loans } }, ['src/loans.server.ts'], () => code);
  assert.equal(lent.ok, true, JSON.stringify(lent.problems));
  assert.deepEqual(lent.declarations.functions.borrow.allow, { loans: ['add'] });
  const [, game] = /```ts\n(\/\/ src\/match\.room\.ts\n[\s\S]*?)```/.exec(guide);
  const live = readDeclarations({ tables: { matches, results } }, ['src/match.room.ts'], () => game);
  assert.equal(live.ok, true, JSON.stringify(live.problems));
  assert.deepEqual([live.declarations.rooms.match.on, live.declarations.rooms.match.actions.keepPoints.allow], ['matches', { results: ['add'] }]);
  assert.equal(D.checkDeclarations({ tables: { polls: EVENTS, votes: { preset: 'owner', unique: [['poll', 'owner_id']], columns: { poll: { type: 'ref', to: 'polls' } } } } }).ok, true);
  const order = ['members', 'owner', 'private', 'shared', 'hidden'].map((preset) => guide.indexOf(`| \`${preset}\` |`));
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'the simple presets come first');
});

test('every shape can be told', () => {
  for (const tables of Object.values(SHAPES)) {
    const found = rules.report({ manifest: { tables } });
    assert.ok(found.shares && found.tables.every((x) => !/undefined|people\b.*written/.test(x.text)));
  }
});

test('the planner writes the rules down and the builder copies them', () => {
  const seed = 'Add clubs people can join.';
  for (const html of [false, true]) {
    assert.match(live.specPrompt({ ...REACT, seed, buildNote: '- clubs', html }), /in one JSON code block/);
    const first = live.specPrompt({ ...REACT, seed, buildNote: '- clubs', html, firstVersion: true });
    assert.match(first, /Without a server function unless the request needs one/);
    assert.doesNotMatch(first, /Clear about who may see/, 'its creator agreed to that before');
    assert.doesNotMatch(live.specPrompt({ framework: 1, seed, buildNote: '- clubs', html }), /in one JSON code block/);
  }
  const copy = /Copy the table rules in the SPEC/;
  assert.match(live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', spec: planned({ clubs: club }) }), copy);
  assert.doesNotMatch(live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', spec: '# Clubs' }), copy);
  // Rooms, for a later change only: a first version has none.
  assert.match(live.specPrompt({ ...REACT, seed, buildNote: '- clubs' }), /Clear about whether it needs a room/);
  const first = live.specPrompt({ ...REACT, seed, buildNote: '- clubs', firstVersion: true });
  assert.doesNotMatch(first, /Clear about whether it needs a room/);
  assert.match(first, /a first version has none/);
  const rooms = /Write each of the block's `rooms` as a room in a `\.room\.ts` file/;
  const plan = `# Clubs\n\n\`\`\`json\n${JSON.stringify({ rooms: { table: { on: 'clubs', actions: { join: { does: 'joins' } } } } })}\n\`\`\``;
  assert.match(live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', spec: plan }), rooms);
  assert.doesNotMatch(live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', spec: planned({ clubs: club }) }), rooms);
  // The same for server functions, in a first version too.
  const write = /Write each of the block's `functions` as a server function/;
  const fns = { take: { why: 'a limit', allow: { seats: ['add'] }, does: 'counts' } };
  assert.match(live.specPrompt({ ...REACT, seed, buildNote: '- clubs' }), /What needs a function: a rule that depends on other rows/);
  assert.match(live.specPrompt({ ...REACT, seed, buildNote: '- clubs', firstVersion: true }), /What needs a function: a rule that depends on other rows/);
  assert.match(live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', firstVersion: true, spec: planned({ seats: { viaFunctions: ['add'] } }, fns) }), write);
  const both = live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', spec: planned({ seats: { viaFunctions: ['add'] } }, fns) });
  assert.match(both, write);
  assert.match(both, /A table there with no `preset` exists already: add what it gives and keep its other rules\./);
  assert.match(live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', spec: planned(undefined, fns) }), write);
  assert.doesNotMatch(live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', spec: planned({ clubs: club }) }), write);
});

test('the reviewer checks the rules against the request, when there are any', () => {
  const tableRules = rules.report({ manifest: built() });
  assert.match(review.reviewerSystemPrompt(null, false, false, true), /Start from the REQUEST, not from the SPEC/);
  assert.match(review.reviewerSystemPrompt(null, false, false, true), /never ask for sample, demo or made-up data/);
  assert.doesNotMatch(review.reviewerSystemPrompt(null, false, true, true), /never ask for sample, demo or made-up data/);
  assert.doesNotMatch(review.reviewerSystemPrompt(), /TABLE RULES/);
  const said = (more) => review.reviewerContent({ brief: 'x', spec: 'y', ...more })[0].text;
  assert.match(said({ tableRules }), /==== TABLE RULES ====\n[\s\S]*`messages`: In each row of `clubs`/);
  assert.doesNotMatch(said({}), /TABLE RULES/);
  const fix = (screen) => review.fixPrompt({ ...REACT, issues: [{ severity: 'blocker', screen, problem: 'p', fix: 'f' }] });
  assert.match(fix('rules'), /change that table's rules in dapp\.json/);
  assert.match(fix('rules'), /fixed in its \.server\.ts file/);
  assert.doesNotMatch(fix('home'), /change that table's rules/);
});

test('a review of the rules alone says nothing of screens, to the reviewer or to the fix', () => {
  const system = review.rulesReviewerSystemPrompt();
  assert.match(system, /leave the rule as it is, above all one the SPEC lists as an assumption/);
  assert.match(system, /Never raise looks, wording, features, tests or sample data/);
  const [only, ...more] = review.reviewerContent({ brief: 'x', spec: 'y', tableRules: rules.report({ manifest: built() }), rulesOnly: true });
  assert.deepEqual(more, []);
  assert.match(only.text, /==== TABLE RULES ====/);
  for (const text of [system, only.text]) assert.doesNotMatch(text, /screenshot|SIGNALS|FIRST VERSION/i);
  const fix = review.fixPrompt({ ...REACT, spec: '# Clubs', appChecks: true, rulesOnly: true,
    issues: [{ severity: 'blocker', screen: 'rules', problem: 'anyone reads messages', fix: 'only its people' }] });
  assert.match(fix, /anyone reads messages/);
  assert.match(fix, /change that table's rules in dapp\.json/);
  assert.match(fix, /THE APP'S OWN CHECKS/);
  assert.doesNotMatch(fix, /FIRST VERSION|first version|screenshots|design reviewer|demo=1/);
});

test('rules that cannot be read are a failed review, never a passed one', async () => {
  const out = await review.reviewRules({ tableRules: null, deps: { callReviewer: async () => assert.fail('asked') } });
  assert.equal(out.ok, false);
  assert.match(review.unreviewedLine({ rulesOnly: true, stop: 'reviewer_error', rounds: [] }), /read those rules before you vote/);
});

test('a branch\'s rules are read off its dapp.json, and a failed read stops nothing', async () => {
  const github = {
    getFileContent: async (o, r, path, ref) => (path !== 'dapp.json' ? file('rename', "allow: { clubs: ['read', 'edit'] },") : ref === 'main' ? '{"tables":{}}' : JSON.stringify(built())),
    listRepoFiles: async (o, r, ref) => ({ files: [{ path: 'dapp.json' }, ...(ref === 'main' ? [] : [{ path: 'src/clubs.server.ts' }])], truncated: false }),
  };
  const repo = { owner: 'o', repo: 'r' };
  const found = await live.branchTableRules({ github, repo, branchName: 'work', plan: planned({ clubs: club, messages }, { rename: { allow: { clubs: ['read', 'edit'] } } }) });
  assert.equal(found.shares, true);
  assert.deepEqual(found.functions.map((f) => [f.name, f.path]), [['rename', 'src/clubs.server.ts']]);
  assert.deepEqual(found.differences, []);
  assert.equal(await live.branchTableRules({ github: { ...github, getFileContent: async () => { throw new Error('down'); } }, repo, branchName: 'work' }), null);
  await assert.rejects(live.branchTableRules({ github: { ...github, getFileContent: async () => { throw new Error('down'); } }, repo, branchName: 'work', strict: true }), /down/);

  assert.equal(await live.branchTableRules({ github: { ...github, listRepoFiles: async () => ({ files: [], truncated: true }) }, repo, branchName: 'work' }), null,
    'a cut list could hide a function');

  const rows = [];
  const pool = { query: async (sql, params) => { if (/INSERT INTO chat_session_messages/.test(sql)) rows.push(JSON.parse(params[2])); return { rows: [] }; } };
  const { description } = await live.prepareProposal({ pool, bot: { id: 1 }, sessionId: 5, spec: '# Clubs', tableRules: found,
    buildText: 'Done.\n\n==== DESCRIPTION ====\nAdds clubs.\n==== END DESCRIPTION ====' });
  assert.match(description, /^Adds clubs\.\n\n\*\*Who can see and change the data\*\*/);
  assert.equal(rows[0].proposalDescription, description);
});

test('other rules for a table that is already there are told, with those it had, and are the plan\'s to make', () => {
  const next = built({ messages: { access: { ...messages.access, remove: ['owner'] } } });
  const found = (plan) => rules.report({ manifest: next, base: built(), plan });
  const { tables, differences } = found('# Plan');
  assert.deepEqual(tables.map((x) => x.name), ['messages']);
  assert.match(tables[0].text, /This is a change, also for the rows already there\. Until now: In each row of `clubs`\./);
  assert.deepEqual(differences, ['The plan says nothing of other rules for the existing table messages.']);
  assert.deepEqual(found(planned({ messages: { ...messages, access: { ...messages.access, remove: ['owner'] } } }, {})).differences, []);
  assert.deepEqual(found(null).differences, [], 'nobody planned it');
  assert.equal(rules.report({ manifest: built(), base: built(), plan: '# Plan' }), null);
});

test('the reviewer reads which rows cannot be deleted, and people do not', () => {
  const tables = {
    items: { preset: 'owner', columns: { title: { type: 'text' } } },
    bids: { preset: 'members', columns: { item: { type: 'ref', to: 'items', required: true } } },
    notes: { preset: 'private', columns: { bid: { type: 'ref', to: 'bids', onDelete: 'setNull' } } },
  };
  const found = rules.report({ manifest: { tables } });
  const said = 'A row of `items` cannot be deleted while a row of `bids` points at it.';
  assert.deepEqual(found.held, [said]);
  assert.ok(rules.linesWithCode(found).includes(`- ${said}`));
  assert.ok(!rules.lines(found).includes(said));
  assert.equal(rules.linesWithCode(null), '');
});
