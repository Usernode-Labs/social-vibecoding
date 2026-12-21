'use strict';

// Who may see and change a change's new tables, from its plan to its
// proposal: the rules in plain words, the plan's JSON block compared with
// what was built, and what the planner, the builder and the reviewer are
// told of them. No model anywhere.
// test:changed: when src/framework2/react-conventions.md (its example is built here)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.DATABASE_URL ||= 'postgres://usernode:test@db.example.test:5432/usernode';

const D = require('../src/framework2/declarations');
const rules = require('../src/framework2/table-rules');
const { changeProblems } = require('../src/framework2/tables-only');
const live = require('../src/services/homeroom-bot-live');
const review = require('../src/services/bot-review');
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
const planned = (tables) => `# Clubs\n\n## Technical implementation\n\n\`\`\`json\n${JSON.stringify({ tables }, null, 2)}\n\`\`\`\n`;

test('rules read as a person would say them', () => {
  const found = rules.report({ manifest: built() });
  assert.equal(found.shares, true);
  assert.deepEqual(found.tables, [
    { name: 'clubs', text: 'See: every project member. Add: every project member, who is then its owner. Change: owner, leader. Delete: owner. People: owner is always on it, and adds and removes member, leader; leader adds and removes member; any project member can join as member.' },
    { name: 'messages', text: 'In each row of `clubs`. See: everyone on it. Add: everyone on it. Change: everyone on it (only rows they added). Delete: owner, leader; member (only rows they added).' },
  ]);
  const plain = rules.report({ manifest: { tables: {
    a: { preset: 'members', columns: { t: text } }, b: { preset: 'owner', columns: { t: text } }, c: { preset: 'private', columns: { t: text } } } } });
  assert.equal(plain.shares, false);
  assert.deepEqual(plain.tables.map((x) => x.text), [
    'See, add, change and delete: every project member.',
    'See and add: every project member. Change: who added the row. Delete: who added the row, or a project admin.',
    'Add: every project member. See, change and delete: who added the row.',
  ]);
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
  assert.deepEqual(rules.fromPlan(md.markdown ?? md).get('clubs'), club);
});

test('the guide\'s example is valid and says what its text says', () => {
  const guide = getConventions(null, { tables_starter: 'react-vite' });
  const tables = Object.fromEntries(rules.fromPlan(guide));
  assert.deepEqual(Object.keys(tables), ['clubs', 'picks']);
  const got = D.checkDeclarations({ tables });
  assert.equal(got.ok, true, JSON.stringify(got.errors));
  assert.ok(got.declarations.tables.clubs_people);
  assert.match(rules.describe('picks', got.declarations), /Change: everyone on it \(only rows they added\)\. Delete: owner, host; reader \(only rows they added\)/);
  const order = ['members', 'owner', 'private', 'shared'].map((preset) => guide.indexOf(`| \`${preset}\` |`));
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'the simple presets come first');
});

test('every shape can be told', () => {
  for (const tables of Object.values(SHAPES)) {
    const found = rules.report({ manifest: { tables } });
    assert.ok(found.shares && found.tables.every((x) => !/undefined|people\b.*written/.test(x.text)));
  }
});

test('the planner writes the rules down and the builder copies them, in later changes only', () => {
  const seed = 'Add clubs people can join.';
  for (const html of [false, true]) {
    assert.match(live.specPrompt({ ...REACT, seed, buildNote: '- clubs', html }), /in one JSON code block/);
    assert.doesNotMatch(live.specPrompt({ ...REACT, seed, buildNote: '- clubs', html, firstVersion: true }), /in one JSON code block/);
    assert.doesNotMatch(live.specPrompt({ framework: 1, seed, buildNote: '- clubs', html }), /in one JSON code block/);
  }
  const copy = /Copy the table rules in the SPEC/;
  assert.match(live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', spec: planned({ clubs: club }) }), copy);
  assert.doesNotMatch(live.buildPrompt({ ...REACT, seed, buildNote: '- clubs', spec: '# Clubs' }), copy);
});

test('the reviewer checks the rules against the request, when there are any', () => {
  const tableRules = rules.report({ manifest: built() });
  assert.match(review.reviewerSystemPrompt(null, false, false, true), /Start from the REQUEST, not from the SPEC/);
  assert.match(review.reviewerSystemPrompt(null, false, false, true), /never ask for sample, demo or made-up data/);
  assert.doesNotMatch(review.reviewerSystemPrompt(), /TABLE RULES/);
  const said = (more) => review.reviewerContent({ brief: 'x', spec: 'y', ...more })[0].text;
  assert.match(said({ tableRules }), /==== TABLE RULES ====\n[\s\S]*`messages`: In each row of `clubs`/);
  assert.doesNotMatch(said({}), /TABLE RULES/);
  const fix = (screen) => review.fixPrompt({ ...REACT, issues: [{ severity: 'blocker', screen, problem: 'p', fix: 'f' }] });
  assert.match(fix('rules'), /change that table's rules in dapp\.json/);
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
  const github = { getFileContent: async (o, r, file, ref) => (ref === 'main' ? '{"tables":{}}' : JSON.stringify(built())) };
  const repo = { owner: 'o', repo: 'r' };
  const found = await live.branchTableRules({ github, repo, branchName: 'work', plan: planned({ clubs: club, messages }) });
  assert.equal(found.shares, true);
  assert.deepEqual(found.differences, []);
  assert.equal(await live.branchTableRules({ github: { getFileContent: async () => { throw new Error('down'); } }, repo, branchName: 'work' }), null);

  const rows = [];
  const pool = { query: async (sql, params) => { if (/INSERT INTO chat_session_messages/.test(sql)) rows.push(JSON.parse(params[2])); return { rows: [] }; } };
  const { description } = await live.prepareProposal({ pool, bot: { id: 1 }, sessionId: 5, spec: '# Clubs', tableRules: found,
    buildText: 'Done.\n\n==== DESCRIPTION ====\nAdds clubs.\n==== END DESCRIPTION ====' });
  assert.match(description, /^Adds clubs\.\n\n\*\*Who can see and change the new data\*\*/);
  assert.equal(rows[0].proposalDescription, description);
});

test('a preview lets a new table\'s rules be corrected, never a published one\'s', async (t) => {
  const next = D.normalizeDeclarations(built({ messages: { access: { ...messages.access, remove: ['owner'] } } }));
  const last = D.normalizeDeclarations(built());
  assert.deepEqual(changeProblems(last, next), ['Keep the existing rules for messages.']);
  assert.deepEqual(changeProblems(last, next, { published: D.emptyDeclarations() }), []);
  assert.deepEqual(changeProblems(last, next, { published: last }), ['Keep the existing rules for messages.']);

  const { publishedDeclarations } = await import('../src/framework2/dev-host/project.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { stdio: 'ignore' });
  assert.equal(publishedDeclarations(dir), null, 'no repository to ask');
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'dapp.json'), JSON.stringify({ tables: { notes: { preset: 'members', columns: { t: text } } } }));
  git('add', '.'); git('commit', '-qm', 'one'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  fs.writeFileSync(path.join(dir, 'dapp.json'), JSON.stringify(built()));
  git('commit', '-qam', 'two');
  assert.deepEqual(Object.keys(publishedDeclarations(dir).tables), ['notes']);
});
