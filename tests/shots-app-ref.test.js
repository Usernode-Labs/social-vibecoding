'use strict';

// A running app on Homeroom's before/after copies, by name (#7525): PR #7525
// declared a real project's /app/<slug>, which no copy runs, and lost its
// shots. `/app/@shots-app` names the run's own app instead, resolved before
// the agent starts; a named app is warned about while the author can still
// declare again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ref = require('../src/services/shots-app-ref');
const hostedApp = require('../worker/shots-hosted-app-contract');
const hostedOrigins = require('../worker/shots-hosted-origins');
const previewStart = require('../src/services/preview-start');
const copyLimits = require('../src/services/shots-copy-limits');

const RUN_ID = '0123456789abcdef0123456789abcdef';
const FIXTURE = {
  id: hostedApp.HOSTED_APP_PROFILE,
  persona: 'member',
  startPath: '/#apps',
  path: `/app/${hostedApp.hostedAppSlug(RUN_ID)}`,
  appSlug: hostedApp.hostedAppSlug(RUN_ID),
};
const ADMIN_FIXTURE = { id: 'platform-full-admin-v1', persona: 'full_admin', path: '/#admin' };
const SELF = { selfApp: true, selfAppSlug: 'usernode-2d5619' };

function story(id, startPath, persona = 'member') {
  return {
    id, claim: 'The bar keeps the project colour', persona,
    viewports: [{ name: 'desktop', width: 1440, height: 900 }],
    intent: { startPath, steps: ['Wait for the app to load'], checkpoint: 'Loaded', focus: 'The bar', baseState: 'present', animation: 'none' },
  };
}
const intentOf = (...stories) => ({ version: 1, impact: 'ui', rationale: 'x', stories });

test('the reserved path is recognised alone or with a query, and nothing else', () => {
  for (const p of ['/app/@shots-app', '/app/@shots-app?theme=dark', '/app/@shots-app/full',
    '/app/@shots-app/full/inner', '/app/@shots-app/full/inner?theme=dark']) {
    assert.equal(ref.isShotsAppRef(p), true, p);
  }
  // A deeper path can normalise to another app, and a hash wins over the
  // path in Homeroom's router: neither opens the run's app.
  for (const p of ['/app/@shots-app#settings', '/app/@shots-app/../other', '/app/@shots-app/inner',
    '/app/@shots-app/workshop', '/app/@shots-app/full/', '/app/@shots-app/full/../other',
    '/app/@shots-app/full/./x', '/app/@shots-app/full//x', '/app/@shots-app/full/x#settings',
    '/app/@shots-app/full/%2e%2e', '/app/@shots-app/full/x?path=/y',
    '/app/@shots-apps', '/app/shots-app', '/', null, '/app/the-best-color-f989c5']) {
    assert.equal(ref.isShotsAppRef(p), false, String(p));
  }
});

test('a change on /app/@shots-app opens this run\'s own app, and says so; others are untouched', () => {
  const plain = story('elsewhere', '/#communities');
  const intent = intentOf(story('bar', '/app/@shots-app?theme=dark'), plain);
  const out = ref.resolveIntent(intent, [ADMIN_FIXTURE, FIXTURE], RUN_ID);
  assert.equal(out.stories[0].intent.startPath, `${FIXTURE.path}?theme=dark`);
  assert.deepEqual(out.stories[0].shotsApp, {
    declaredStartPath: '/app/@shots-app?theme=dark', name: 'Homeroom shots app', path: `${FIXTURE.path}?theme=dark`,
  });
  assert.equal(out.stories[1], plain, 'a change that does not name it is returned as it was');
  assert.equal(intent.stories[0].intent.startPath, '/app/@shots-app?theme=dark', 'the declaration itself is not changed');
});

test('a change on an inner page opens this run\'s app full screen on that page', () => {
  const plain = story('elsewhere', '/#communities');
  const intent = intentOf(story('menu', '/app/@shots-app/full/inner?theme=dark'), plain);
  const out = ref.resolveIntent(intent, [ADMIN_FIXTURE, FIXTURE], RUN_ID);
  assert.equal(out.stories[0].intent.startPath, `${FIXTURE.path}/full?theme=dark&path=%2Finner`);
  assert.deepEqual(out.stories[0].shotsApp, {
    declaredStartPath: '/app/@shots-app/full/inner?theme=dark',
    name: 'Homeroom shots app',
    path: `${FIXTURE.path}/full?theme=dark&path=%2Finner`,
  });
  assert.equal(out.stories[1], plain);
  assert.equal(intent.stories[0].intent.startPath, '/app/@shots-app/full/inner?theme=dark');

  const bareFull = ref.resolveIntent(intentOf(story('full', '/app/@shots-app/full')), [FIXTURE], RUN_ID);
  assert.equal(bareFull.stories[0].intent.startPath, `${FIXTURE.path}/full`);
  const page = ref.resolveIntent(intentOf(story('inner', '/app/@shots-app/full/inner')), [FIXTURE], RUN_ID);
  assert.equal(page.stories[0].intent.startPath, `${FIXTURE.path}/full?path=%2Finner`);
});

test('an intent that does not name it is returned unchanged', () => {
  const intent = intentOf(story('a', '/app/the-best-color-f989c5'));
  assert.equal(ref.resolveIntent(intent, [FIXTURE], RUN_ID), intent);
});

test('without the fixture, or for another persona, the change says why and keeps its path', () => {
  const none = ref.resolveIntent(intentOf(story('bar', '/app/@shots-app')), [ADMIN_FIXTURE], RUN_ID);
  assert.equal(none.stories[0].intent.startPath, '/app/@shots-app');
  assert.match(none.stories[0].shotsApp.unavailable, /Only Homeroom's own before\/after copies run the shots app/);
  assert.equal(none.stories[0].shotsApp.path, null);

  const guest = ref.resolveIntent(intentOf(story('bar', '/app/@shots-app', 'guest')), [FIXTURE], RUN_ID);
  assert.match(guest.stories[0].shotsApp.unavailable, /member only, not for guest/);
});

test('only this run\'s fixture is used: another path, or another run\'s shots app, is not', () => {
  const otherRun = 'fedcba9876543210fedcba9876543210';
  for (const forged of [{ ...FIXTURE, path: '/app/the-best-color-f989c5' },
    { ...FIXTURE, path: `/app/${hostedApp.hostedAppSlug(otherRun)}` }]) {
    const out = ref.resolveIntent(intentOf(story('bar', '/app/@shots-app')), [forged], RUN_ID);
    assert.ok(out.stories[0].shotsApp.unavailable, forged.path);
    assert.equal(out.stories[0].intent.startPath, '/app/@shots-app');
  }
});

test('a reserved path with a hash or a deeper path is skipped with why, never resolved', () => {
  for (const p of ['/app/@shots-app#settings', '/app/@shots-app/../other']) {
    const out = ref.resolveIntent(intentOf(story('bar', p)), [FIXTURE], RUN_ID);
    assert.match(out.stories[0].shotsApp.unavailable, /Only "\/app\/@shots-app", or "\/app\/@shots-app\/full\/<page>" for one of its pages, with a query at most/, p);
    assert.equal(out.stories[0].intent.startPath, p);
  }
});

test('the worker marks the run\'s app unavailable unless both sides\' catalogs hold it', () => {
  const resolved = ref.resolveIntent(intentOf(story('bar', '/app/@shots-app'), story('b', '/')), [FIXTURE], RUN_ID).stories;
  const kept = hostedOrigins.withShotsAppReachability(resolved, [FIXTURE.appSlug, 'other-app']);
  assert.equal(kept[0], resolved[0], 'in both catalogs: unchanged');
  const missing = hostedOrigins.withShotsAppReachability(resolved, ['other-app']);
  assert.match(missing[0].shotsApp.unavailable, /not in both copies' app lists/);
  assert.equal(missing[1], resolved[1], 'a change without shotsApp is untouched');
  const mcp = fs.readFileSync(path.join(__dirname, '../worker/shots-mcp.js'), 'utf8');
  assert.match(mcp, /declaredChanges: withShotsAppReachability\(brief\.declaredChanges, eligibleHostedAppSlugs\)/);
});

test('a Homeroom change that opens another project\'s app is warned about, naming the way out', () => {
  const intent = intentOf(story('app-keeps-project-colour', '/app/the-best-color-f989c5'));
  const [warning, ...rest] = ref.namedAppWarnings(intent, SELF);
  assert.equal(rest.length, 0);
  assert.match(warning, /"app-keeps-project-colour" opens \/app\/the-best-color-f989c5, another project's app/);
  assert.match(warning, /"App not available"/);
  assert.match(warning, /startPath "\/app\/@shots-app"/);
  assert.match(warning, /Homeroom shots app/);
});

test('every address the router launches an app at is warned about, as the router reads it', () => {
  for (const p of ['/#app/the-best-color-f989c5', '/app/the-best-color-f989c5/full', '/app/the-best-color-f989c5/app',
    '/app/the-best-color-f989c5?theme=dark', '/?theme=dark#app/the-best-color-f989c5/full',
    '/app/the-best-color-f989c5/%66ull']) {
    assert.equal(ref.namedAppWarnings(intentOf(story('a', p)), SELF).length, 1, `${p} opens the app`);
  }
});

test('no warning for project places, Homeroom\'s own page, the reserved path, child apps or impact none', () => {
  for (const p of ['/app/the-best-color-f989c5/workshop', '/app/the-best-color-f989c5/workshop?ws=status',
    '/app/usernode-2d5619', '/app/@shots-app', '/#communities', '/', '/app/%66oo']) {
    assert.deepEqual(ref.namedAppWarnings(intentOf(story('a', p)), SELF), [], p);
  }
  assert.deepEqual(ref.namedAppWarnings(intentOf(story('a', '/app/the-best-color-f989c5')), { selfApp: false }), []);
  assert.deepEqual(ref.namedAppWarnings({ version: 1, impact: 'none', rationale: 'x' }, SELF), []);
});

test('a Homeroom change on the reserved path is told when it will be skipped: wrong persona or form', () => {
  assert.deepEqual(ref.namedAppWarnings(intentOf(story('bar', '/app/@shots-app')), SELF), []);
  assert.match(ref.namedAppWarnings(intentOf(story('bar', '/app/@shots-app', 'full_admin')), SELF)[0],
    /set up for the member only, so it will be skipped\. Declare persona "member"/);
  assert.match(ref.namedAppWarnings(intentOf(story('bar', '/app/@shots-app#x')), SELF)[0],
    /Only "\/app\/@shots-app", or "\/app\/@shots-app\/full\/<page>" for one of its pages, with a query at most/);
});

test('an app built on Homeroom cannot use the reserved path, and is told why', () => {
  const intent = intentOf(story('bar', '/app/@shots-app'));
  assert.match(ref.refMisuse(intent, { selfApp: false }), /only Homeroom's own proposals can use/);
  assert.equal(ref.refMisuse(intent, { selfApp: true }), null);
  assert.equal(ref.refMisuse(intentOf(story('a', '/')), { selfApp: false }), null);
});

test('Try it never opens the reserved path: the next declared page wins', () => {
  const session = { shots_detail: { intent: intentOf(story('bar', '/app/@shots-app'), story('b', '/settings')) } };
  assert.equal(previewStart.startPathFor(session), '/settings');
});

test('the run resolves the path before the brief and the agent\'s navigation hints', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/shots-orchestrator.js'), 'utf8');
  assert.match(src, /const briefIntent = shotsAppRef\.resolveIntent\(intent, exploration\.availableFixtures, run\.id\)/);
  assert.match(src, /deployment: exploration, intent: briefIntent,/);
  assert.match(src, /intentPaths: briefIntent\.stories\.map/);
});

test('the agent opens shotsApp as declared, skips an unavailable one, and never substitutes an app', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/shots-agent.js'), 'utf8').replace(/\s+/g, ' ');
  assert.match(src, /A declared change with shotsApp was declared on this run's own running app/);
  assert.match(src, /When shotsApp\.unavailable is set instead, call skip_change for that change at once with that reason/);
  assert.match(src, /Never open a different app in its place unless the change itself names shotsApp/);
});

test('authors are told before they declare, wherever the copy limits are said', () => {
  assert.match(copyLimits.copyLimitsText({ rule: false }), /no other project's app runs, so a change seen around a running app starts at "\/app\/@shots-app"/);
  const agents = fs.readFileSync(path.join(__dirname, '../AGENTS.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(agents, /declares `startPath: "\/app\/@shots-app"` with persona `member`/);
});

test('the declare route and submit_work both add the warnings', () => {
  const internal = fs.readFileSync(path.join(__dirname, '../src/routes/internal.js'), 'utf8');
  assert.match(internal, /shotsAppRef\.namedAppWarnings\(result\.intent, \{ selfApp, selfAppSlug: _config\.selfAppSlug \}\)/);
  assert.match(internal, /shotsAppRef\.refMisuse\(result\.intent, \{ selfApp \}\)/);
  const tools = fs.readFileSync(path.join(__dirname, '../src/services/mcp-tools.js'), 'utf8');
  assert.match(tools, /shotsAppRef\.namedAppWarnings\(acceptedVisibleChanges, \{/);
  assert.match(tools, /shotsAppRef\.refMisuse\(acceptedVisibleChanges, \{ selfApp \}\)/);
});
