'use strict';

// Demo accounts without a database (services/demo-accounts/README.md):
// every scenario is one a copy can be made from, a door's name can never be
// an account's, and the guard keeps a presenter inside its own copy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const scenarios = require('../src/services/demo-accounts/scenarios');
const doors = require('../src/services/demo-accounts/doors');
const appTemplates = require('../src/services/app-templates');
const governanceRules = require('../src/services/governance-rules');
const visibleChanges = require('../src/services/visible-changes');
const { demoGuard } = require('../src/middleware/demo-guard');
const { nextLocal } = require('../src/services/demo-accounts/scenarios/volunteer-sheet/app-data');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

for (const scenario of scenarios.SCENARIOS) {
  test(`scenario ${scenario.id}: every reference resolves`, () => {
    const presets = Object.keys(governanceRules.PRESETS || {});
    assert.deepEqual(scenarios.problemsOf(scenario, {
      templateIds: appTemplates.TEMPLATE_IDS, presets: presets.length ? presets : null,
    }), []);
    assert.ok(Number.isInteger(scenario.version) && scenario.version >= 1);
    assert.equal(scenarios.scenarioOf(scenario.id), scenario);
  });

  if (scenario.openChange) {
    test(`scenario ${scenario.id}: its change declares what it shows, as any change must`, () => {
      const intent = visibleChanges.parseIntent(scenario.openChange.visibleChanges);
      assert.notEqual(intent.impact, 'none');
      assert.ok(intent.stories.length >= 1);
    });

    test(`scenario ${scenario.id}: its patch applies to its starter's files`, () => {
      const entry = appTemplates.TEMPLATES.find((t) => t.id === scenario.app.template);
      const files = appTemplates.starterFiles(entry.id, entry.fill);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-patch-'));
      try {
        for (const f of files) {
          fs.mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
          fs.writeFileSync(path.join(dir, f.path), f.content);
        }
        execFileSync('git', ['init', '-q'], { cwd: dir });
        const patch = path.join(dir, '..', `${path.basename(dir)}.patch`);
        fs.writeFileSync(patch, scenarios.patchOf(scenario));
        try {
          execFileSync('git', ['apply', '--check', patch], { cwd: dir, stdio: 'pipe' });
        } finally { fs.rmSync(patch, { force: true }); }
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }
}

test('a scenario with a dangling reference is refused', () => {
  const broken = { ...scenarios.SCENARIOS[0], chat: [{ by: 'nobody', ago: 1, text: 'hi' }] };
  assert.ok(scenarios.problemsOf(broken).some((p) => p.includes('"nobody"')));
});

test('the sheet\'s shifts are the coming week\'s, at local hours', () => {
  // Friday 4 Dec 2026, 10:00 in New York.
  const now = new Date('2026-12-04T15:00:00Z');
  assert.equal(nextLocal(now, 'America/New_York', 6, 9), '2026-12-05 09:00');
  assert.equal(nextLocal(now, 'America/New_York', 5, 9), '2026-12-11 09:00', 'never today: a week ahead');
  assert.equal(nextLocal(now, 'America/New_York', 2, 17), '2026-12-08 17:00');
});

test('the sheet\'s own statements come from its .sql file, never the platform\'s code', async () => {
  // scripts/check-sql.js checks every query in src/ against the platform's
  // schema, which has none of the app's tables: they live in app-data.sql.
  const appData = require('../src/services/demo-accounts/scenarios/volunteer-sheet/app-data');
  assert.deepEqual(Object.keys(appData.SQL).sort(), ['count', 'entry', 'event', 'slot', 'tables']);
  assert.doesNotMatch(read('src/services/demo-accounts/scenarios/volunteer-sheet/app-data.js'), /INSERT INTO|FROM signup_/);
  const scenario = scenarios.scenarioOf('volunteer-sheet');
  const people = { presenter: { id: 1, username: 'sam_1' } };
  scenario.cast.forEach((c, i) => { people[c.key] = { id: i + 2, username: `${c.handle}_1` }; });
  const ran = [];
  let ready = false;
  const db = {
    async query(sql, params) {
      ran.push(Object.keys(appData.SQL).find((k) => appData.SQL[k] === sql) || sql);
      if (sql === appData.SQL.tables) return { rows: [{ t: ready ? 'signup_entries' : null }] };
      if (sql === appData.SQL.count) return { rows: [{ n: 0 }] };
      if (sql === appData.SQL.entry) assert.equal(params.length, 5);
      return { rows: [{ id: ran.length }] };
    },
  };
  assert.equal(await appData.seedApp(db, { scenario, people }), 'not_ready', 'waits for the app to make its tables');
  ready = true;
  ran.length = 0;
  assert.equal(await appData.seedApp(db, { scenario, people }), 'seeded');
  const signUps = scenario.appData.events.flatMap((e) => e.slots).reduce((n, s) => n + s.on.length, 0);
  assert.equal(ran.filter((k) => k === 'entry').length, signUps);
  assert.deepEqual([ran[0], ran[1], ran[2], ran.at(-1)], ['tables', 'count', 'BEGIN', 'COMMIT']);
});

test('a door is looked up only for a reserved name', () => {
  assert.equal(doors.couldBeDoor('homeroom_demo'), true);
  assert.equal(doors.couldBeDoor(' Homeroom_Demo '), true);
  assert.equal(doors.couldBeDoor('demo'), false);
  assert.equal(doors.couldBeDoor('sam'), false);
  assert.equal(doors.couldBeDoor('person@example.test'), false);
});

function guardRun(user, method, url, body) {
  const pool = {
    query: async () => ({ rows: [{ slug: 'volunteer-sign-up-sheet-abc123' }] }),
  };
  const guard = demoGuard({}, { pool });
  return new Promise((resolve, reject) => {
    const req = { user, method, path: url, body };
    const res = {
      status(code) { this.code = code; return this; },
      json(payload) { resolve({ status: this.code, payload }); },
    };
    guard(req, res, (err) => (err ? reject(err) : resolve({ next: true }))).catch(reject);
  });
}

test('the guard keeps a presenter inside its own copy', async () => {
  const presenter = { id: 9, demoCopyId: 4 };
  const own = '/api/apps/volunteer-sign-up-sheet-abc123';
  const refused = async (method, url, code, body) => {
    const out = await guardRun(presenter, method, url, body);
    assert.equal(out.status, 403, `${method} ${url}`);
    assert.equal(out.payload.code, code, `${method} ${url}`);
  };
  const allowed = async (method, url, body) => {
    assert.deepEqual(await guardRun(presenter, method, url, body), { next: true }, `${method} ${url}`);
  };
  // Who it is, its keys, making things, inviting, admin, new conversations.
  await refused('POST', '/api/me/password', 'demo_account');
  await refused('PATCH', '/api/me/profile', 'demo_account');
  await refused('POST', '/api/me/username/choose', 'demo_account');
  await refused('DELETE', '/api/auth/account', 'demo_account');
  await refused('POST', '/api/apps', 'demo_account');
  await refused('POST', '/api/conversations', 'demo_account');
  await refused('POST', '/api/connect/oauth/authorize', 'demo_account');
  await refused('POST', '/api/admin/featured', 'demo_account');
  await refused('POST', '/api/cli/device/approve', 'demo_account');
  // Anybody else's project, joining one included.
  await refused('POST', '/api/apps/someone-elses-app/membership', 'demo_confined');
  await refused('POST', '/api/apps/someone-elses-app/messages', 'demo_confined');
  // Its own project's doors outward.
  await refused('POST', `${own}/fork`, 'demo_account');
  await refused('POST', `${own}/invite-links`, 'demo_account');
  await refused('POST', `${own}/invite-links/clear-ended`, 'demo_account');
  await refused('POST', `${own}/visibility-pr`, 'demo_account');
  await refused('DELETE', own, 'demo_account');
  // Suggestions to its own project only.
  await refused('POST', '/api/feedback', 'demo_confined', { appSlug: 'homeroom', description: 'x' });
  await allowed('POST', '/api/feedback', { appSlug: 'volunteer-sign-up-sheet-abc123', description: 'x' });
  // What the story shows, and every read.
  await allowed('POST', `${own}/messages`);
  await allowed('POST', '/api/sessions/12/vote');
  await allowed('GET', '/api/apps/someone-elses-app');
  await allowed('GET', '/api/me/password');
  await allowed('POST', '/api/conversations/77/messages');
});

test('the guard leaves everybody else alone', async () => {
  assert.deepEqual(await guardRun({ id: 1, demoCopyId: null }, 'POST', '/api/me/password'), { next: true });
  assert.deepEqual(await guardRun(null, 'POST', '/api/apps'), { next: true });
});

test('the door, the guard, the clock and the operation are wired in', () => {
  const server = read('server.js');
  assert.ok(server.indexOf("demo-guard').demoGuard(config)") > server.indexOf("moderation').moderationGuard(config)"),
    'the guard runs after the auth middleware, beside moderation');
  assert.match(server, /routes\/demo-accounts'\)\.demoAccountRoutes\(config\)/);
  assert.match(read('src/routes/auth.js'), /demoDoors\.couldBeDoor\(identifier\)[\s\S]{0,200}demoDoorSignIn\(/);
  assert.match(read('src/middleware/auth.js'), /u\.demo_copy_id[\s\S]*demoCopyId: rows\[0\]\.demo_copy_id/);
  assert.match(read('src/workflow/clock/services.ts'),
    /name: 'demo-copies', everyMs: MIN, newestOnly: true,[\s\S]{0,200}demo-accounts\/copies'\)\.sweep\(pool\)/);
  assert.ok(require('../src/services/platform-operations').OPERATIONS.has('demoCopy.propose'));
  assert.match(read('src/workflow/platform-operation/machine.ts'), /'demoCopy\.propose',/);
});
