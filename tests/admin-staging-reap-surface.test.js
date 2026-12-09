// Wiring tests for the stale-staging-preview sweep surface — the admin route
// pair (src/routes/admin.js), the admin-console section
// (frontend/src/features/admin/admin-console.js), the shell's WS routing (public/js/app.js) and
// the analytics event type it records.
//
// Text-pinning, in the style of tests/admin-rollover-surface.test.js (whose
// section this one deliberately mirrors): the route file and the SPA are too
// entangled with express and the DOM to instantiate here, but the properties
// that matter are all visible in the source and all cheap to break. The
// orchestrator's behaviour is covered separately in
// tests/staging-reap.test.js.
//
// What every fleet-job surface shares (the admin-gated routes, the write
// and drain gates, the 409, the preview refusal and demo job, the admin-only
// broadcast, the shell's WS routing, the console section and its forwarders)
// is pinned once for both this and the container rollover, in
// tests/admin-fleet-job-surface-contract.test.js.
//
// What is pinned here, the sweep's own:
//  - the button is disabled in a preview, with or without ?demo=1;
//  - the confirmation states the two real consequences;
//  - the sweep TEARS DOWN and never rebuilds inline — the rebuild belongs to
//    the existing on-demand ensure-staging path, which is the whole reason
//    tearing down is safe;
//  - the enumeration starts from docker (or the preview Deployments), not
//    from chat_sessions.staging_container_id, which finds only part of the
//    fleet;
//  - the automatic pass (#851) and what the console shows about it.
//
// Run with: node --test tests/admin-staging-reap-surface.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const adminRoutes = read('src/routes/admin.js');
// The section is a React module since #1120 slice 23.
const reapTsx = read('frontend/src/features/admin/admin-staging-reap.tsx');
const eventsJs = read('src/services/events.js');
const reapJs = read('src/services/staging-reap.js');

// The POST handler's source, from its router line to the GET that follows.
function postHandler() {
  const start = adminRoutes.indexOf("router.post('/api/admin/staging-reap'");
  assert.ok(start > 0, 'POST /api/admin/staging-reap exists');
  const end = adminRoutes.indexOf("router.get('/api/admin/staging-reap'", start);
  assert.ok(end > start, 'GET /api/admin/staging-reap follows it');
  return adminRoutes.slice(start, end);
}

function getHandler() {
  const start = adminRoutes.indexOf("router.get('/api/admin/staging-reap'");
  assert.ok(start > 0, 'GET /api/admin/staging-reap exists');
  return adminRoutes.slice(start, start + 1400);
}

// That ?demo=1 reaches the status read is the contract's (one test per
// fleet job); what the sweep does with the answer is its own.
test('the console disables the button on fixtures', () => {
  assert.match(reapTsx, /setDemo\(!!data\.demo\)/);
  assert.match(reapTsx, /'Unavailable in previews'/,
    'pressing the button in a preview would only earn a 400 — say so instead');
});

// The POST is refused in a preview with OR without ?demo=1, so the button
// must be gated on staging-ness rather than on the demo fixtures. Without
// this, a reviewer who opened the console WITHOUT ?demo=1 got a live-looking
// button that could only ever earn a 400.
test('the preview refusal is gated on staging, not just on ?demo=1', () => {
  const get = getHandler();
  assert.match(get, /staging = stagingReap\.isStagingEnv\(\)/,
    'the GET reports staging-ness independently of the demo branch');
  assert.match(get, /staging,/, 'and returns it on the non-demo path too');
  assert.match(reapTsx, /setStaging\(!!data\.staging\)/);
  assert.match(reapTsx, /const preview = staging \|\| demo;/,
    'either flag disables the button');
  assert.match(reapTsx, /disabled=\{running \|\| preview \|\| runtimeUnavailable \|\| starting\}/,
    'and that is the whole disabled expression — no fifth, softer path to the POST');
});

// The confirmation text is load-bearing: teardown discards each preview's
// throwaway data and the rebuild re-runs that proposal's checks, so an admin
// must be told both before pressing.
test('the confirmation dialog states the two real consequences', () => {
  const start = reapTsx.indexOf('const start = useCallback');
  assert.ok(start > 0, 'the start handler is defined');
  const body = reapTsx.slice(start, reapTsx.indexOf('const running =', start));
  assert.ok(body.length > 500, 'the handler has a body');
  assert.match(body, /_confirm\(/, 'destructive sweeps are confirmed, not one-click');
  assert.match(body, /rebuilt automatically/, 'nothing is permanently lost — say so');
  assert.match(body, /test data is discarded/i);
  assert.match(body, /automated checks/i);
});

test('the sweep tears down and leaves rebuilding to the on-demand path', () => {
  assert.match(reapJs, /staging\.teardownStaging\(/,
    'the shared chokepoint that also drops the DB and un-vouches the hostname');
  // Strip comments before checking for a rebuild CALL — the header
  // deliberately names rebuildSessionStaging in prose as the path that does
  // the rebuilding, which is exactly why tearing down is safe.
  const code = reapJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const fn of ['rebuildSessionStaging', 'buildAndDeployStaging', 'rebuildProduction']) {
    assert.ok(!new RegExp(`${fn}\\s*\\(`).test(code),
      `no inline ${fn} — 101 of 104 previews back merged or abandoned proposals`);
  }
  assert.match(reapJs, /ensure-staging/,
    'the header must name the path that rebuilds a preview someone wants');
});

// The bug that makes DB-first enumeration wrong: 15 of production's 109
// containers had no row naming them.
test('enumeration starts from docker, not from the sessions table', () => {
  assert.match(reapJs, /'ps', '-a'/, 'the container list is the only complete inventory');
  assert.match(reapJs, /name=\^\/usernode-staging-/);
  const listStart = reapJs.indexOf('async function listStagingContainers');
  const listEnd = reapJs.indexOf('async function classify');
  assert.ok(listStart > 0 && listEnd > listStart);
  assert.ok(!/staging_container_id/.test(reapJs.slice(listStart, listEnd)),
    'the inventory must not be filtered by a column that misses leaked containers');
});

// On Kubernetes the same holds with Deployments for containers: a row nulled
// by a busy teardown, or a session gone with its app, is visible only from
// the runtime's side.
test('on Kubernetes, enumeration starts from the preview Deployments', () => {
  assert.match(reapJs, /kubernetes\.listPreviews\(/);
  const listStart = reapJs.indexOf('async function listKubernetesPreviews');
  const listEnd = reapJs.indexOf('async function listPreviews');
  assert.ok(listStart > 0 && listEnd > listStart);
  assert.ok(!/staging_runtime_name|staging_container_id/.test(reapJs.slice(listStart, listEnd)),
    'the inventory must not be filtered by a column that misses leaked previews');
  assert.match(reapJs, /session\.staging_runtime_name === item\.name/,
    'a Kubernetes row names its preview by runtime name, not by container id');
});

test('the analytics event type is declared with the rollover-style comment', () => {
  assert.match(eventsJs, /STALE_PREVIEWS_REAPED: 'stale_previews_reaped'/);
  assert.match(reapJs, /EVENT_TYPES\.STALE_PREVIEWS_REAPED/,
    'the service records its own tally — the job record is in-memory only');
});

// ── #851: the automatic pass and what the console shows about it ─────────
//
// The manual button is no longer the only remedy for a stale preview, so the
// surface has to answer two new questions an admin will actually ask: how many
// previews are out of date right now, and did the automatic sweep already
// handle it? Without the second, an admin has no way to tell a working
// background pass from a broken one and presses the fleet-wide button anyway.

// The whole GET handler body, from its router line to the section that
// follows. The 1400-char window the older helper uses is too small now.
function getHandlerFull() {
  const start = adminRoutes.indexOf("router.get('/api/admin/staging-reap'");
  assert.ok(start > 0);
  const end = adminRoutes.indexOf('── Users ──', start);
  assert.ok(end > start, 'the Users section follows the reap routes');
  return adminRoutes.slice(start, end);
}

test('the status read reports open vs out-of-date counts separately', () => {
  const get = getHandlerFull();
  // `open` is every preview; `stale` + `abandoned` is what the button (and
  // the automatic pass) shuts down. Conflating them would overstate the
  // button's blast radius.
  assert.match(get, /open: counts\.open/);
  assert.match(get, /stale: counts\.stale/);
  assert.match(get, /abandoned: counts\.abandoned/);
  assert.match(get, /previewCounts\(/,
    'both counts come from one docker call, not two');
});

test('the status read exposes the expected fingerprint and the automatic history', () => {
  const get = getHandlerFull();
  assert.match(get, /expectedFingerprint: stagingEnv\.expectedStagingFingerprint\(/,
    'an admin diagnosing "why is everything stale" needs the digest being compared');
  // The automatic pass is the preview-gc clock: its last run is read from
  // the clock's instance, the same from any process, and survives a restart.
  assert.match(get, /automatic: await automaticReap\(pool\)/);
  const start = adminRoutes.indexOf('async function automaticReap(pool)');
  assert.ok(start > 0, 'automaticReap exists');
  const fn = adminRoutes.slice(start, adminRoutes.indexOf('\n}\n', start));
  assert.match(fn, /await clocks\.status\(pool, 'preview-gc'\)\.catch\(\(\) => null\)/,
    'a clock that cannot be read is no history, never a failed route');
  assert.match(fn, /const intervalMs = stagingReap\.staleSweepIntervalMs\(\);/,
    'the interval is reported so the console can say "every N minutes", or that it is off');
  assert.match(fn, /lastRunAt: s\?\.lastSweepAt \|\| null/);
  assert.ok(!/leaderStatus|leader-status/.test(adminRoutes), 'nothing of it is kept in a leader\'s memory');
  // So the automatic line's "not yet" is not about this process any more
  // (the button's own job record still is).
  const line = reapTsx.slice(reapTsx.indexOf('function automaticLine('));
  const lineBody = line.slice(0, line.indexOf('\n}\n'));
  assert.match(lineBody, /It hasn't run yet\./);
  assert.ok(!/since this platform process started/.test(lineBody));
});

test('the demo payload covers the new tile and the automatic line', () => {
  const get = getHandlerFull();
  assert.match(get, /demoCounts\(\)/,
    'a preview has no docker socket, so the new fields need fixtures too');
  // And the fixture itself is obviously fake + complete, per the Staging mock
  // data convention. Read from source rather than requiring the service: this
  // suite is deliberately dependency-free (the service pulls in pg).
  const start = reapJs.indexOf('function demoCounts()');
  assert.ok(start > 0, 'demoCounts exists');
  const demo = reapJs.slice(start, reapJs.indexOf('\n}', start));
  assert.match(demo, /open: \d+/);
  assert.match(demo, /stale: \d+/);
  assert.match(demo, /abandoned: \d+/);
  assert.match(demo, /expectedFingerprint: 'stagingdemo/,
    'obviously fake, per the seed rules');
  assert.match(demo, /lastRunAt: '20\d\d-/,
    'the "last ran" line has nothing to render without a timestamp');
  assert.match(demo, /intervalMs: \d+/);
  assert.match(demo, /tornDown: \d+/);
  // The demo values must be self-consistent or the screenshot is misleading.
  const open = Number(demo.match(/open: (\d+)/)[1]);
  const stale = Number(demo.match(/stale: (\d+)/)[1]);
  assert.ok(stale <= open, 'the stale subset cannot exceed the whole');
});

test('the automatic pass never writes session rows itself', () => {
  // Same invariant the admin sweep has: teardownStaging owns the DB side, so
  // the sweeper cannot null a column behind the chokepoint's back — which is
  // the whole cause of the leak this release fixes.
  assert.ok(!/INSERT|UPDATE/i.test(reapJs));
  assert.match(reapJs, /async function leftovers\(config, \{ after = null, limit = Infinity \} = \{\}\)/);
  assert.match(reapJs, /async function reapLeftover\(item, config = \{\}\)/);
  assert.match(reapJs, /async function staleEnvTargets\(config\)/);
});

test('the selection is selective', () => {
  // A sweep taking everything it enumerates would kill previews backing live
  // votes.
  assert.match(reapJs, /VOTE_BACKED_STATUSES/);
  assert.match(reapJs, /function selectStale/);
  const selStart = reapJs.indexOf('function selectStale');
  const selEnd = reapJs.indexOf('async function staleCount');
  assert.ok(selStart > 0 && selEnd > selStart);
  const sel = reapJs.slice(selStart, selEnd);
  assert.match(sel, /fingerprint === expectedFp/, 'selection is by fingerprint');
  assert.match(sel, /isInFlight/, 'a session mid-turn is left alone');
});

test('the automatic pass is the preview-gc clock, each leftover a target of its own', () => {
  // A clock of the workflow (src/workflow/clock/services.ts): one run at a
  // time wherever the workflow runs, its interval the stale-sweep one (0
  // switches it off), and each leftover reaped as an item that fails alone.
  const clocks = read('src/workflow/clock/services.ts');
  const start = clocks.indexOf("name: 'preview-gc',");
  assert.ok(start > 0, 'the preview-gc clock exists');
  const job = clocks.slice(start, clocks.indexOf('\n  },\n', start));
  assert.match(job, /get everyMs\(\) \{ return legacy\('services\/staging-reap'\)\.staleSweepIntervalMs\(\) \|\| 24 \* HOUR; \}/);
  assert.match(job, /return reap\.staleSweepIntervalMs\(\) \? reap\.leftovers\(config, page\(ctx\)\) : \{ off: true \};/);
  assert.match(job, /concurrency: 3,[\s\S]*?const r = await legacy\('services\/staging-reap'\)\.reapLeftover\(ctx\.input\.input, config\);/);
  // A teardown that left the preview running fails its item, which is tried
  // again and keeps the error, rather than counting as done.
  assert.match(job, /if \(r\?\.outcome === 'failed'\) throw new Error\(/);
  // The leader runs none of it, at boot or on a timer, and keeps no cadence.
  const serverJs = read('server.js');
  for (const gone of ['stagingReap.sweepStale(', 'stagingReap.staleSweepDue(', 'Boot stale-preview sweep failed']) {
    assert.ok(!serverJs.includes(gone), `server.js no longer has ${gone}`);
  }
});

test('the newest build hands the previews another env built to the preview machine', () => {
  // A clock (preview-env, every 15 minutes) that acts only in the newest
  // build: an older Pod still running during a rollout would judge the new
  // build's previews by its own environment. Each is told (EnvStale, keyed
  // per attempt and environment), and the machine rebuilds one under review
  // and gives back the rest.
  const clocks = read('src/workflow/clock/services.ts');
  const start = clocks.indexOf("name: 'preview-env',");
  assert.ok(start > 0, 'the preview-env clock exists');
  const job = clocks.slice(start, clocks.indexOf('\n  },\n', start));
  assert.match(job, /everyMs: 15 \* MIN/);
  // newestOnly: the clock's rule for a job only the newest build runs.
  assert.match(job, /newestOnly: true/);
  // The newest build: that of the live workflow process that started
  // serving last (a rollback, or the same build with another environment,
  // is the newest once it serves).
  assert.match(clocks, /FROM platform_processes\s+WHERE state = 'serving' AND role <> 'web' AND heartbeat_at > now\(\) - make_interval\(secs => \$1\)\s+ORDER BY started_at DESC LIMIT 1/);
  assert.match(clocks, /if \(!await newestBuild\(deps\.pool\)\) return \{ skipped: 'older_build' \};/);
  assert.match(job, /legacy\('services\/staging-reap'\)\.tellStaleEnv\(config\)/);
  const reap = read('src/services/staging-reap.js');
  const fn = reap.slice(reap.indexOf('async function tellStaleEnv('));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /platform\.previewEnvStale\(t\.sessionId, t\.appId, serving\.n, fingerprint\)/);
  assert.match(body, /reason: 'stale-env', terminal: false/);
  const platform = read('src/workflow/platform.ts');
  assert.match(platform, /requestKey: `env:\$\{fingerprint\}:\$\{attempt\}`/);
  assert.ok(!platform.includes("['envStale',"), 'no release step judges the environment');
});

test('the console renders the to-shut-down tile and the automatic-sweep line', () => {
  // The tile is one of the shared kit's figures now, and its number keeps
  // the id (request 7224).
  assert.match(reapTsx, /\{ key: 'due', label: 'To shut down', tone: 'yellow', value: figureValue\('admin-reap-due', due == null \? '\u2014' : String\(due\)\) \}/);
  assert.match(reapTsx, /function figureValue\(id: string, value: string\) \{\s*return <span id=\{id\}>\{value\}<\/span>;/);
  assert.match(reapTsx, /<Figures items=\{figures\} \/>/);
  assert.match(reapTsx, /id="admin-reap-automatic"/);
  assert.match(reapTsx, /Automatic sweep last ran/);
  // The switched-off case must say so rather than render an empty line.
  assert.match(reapTsx, /automatic background sweep is switched off/);
  // …but before the first response there is nothing to say, and the
  // innerHTML version shipped that paragraph empty.
  assert.match(reapTsx, /if \(!loaded\) return '';/,
    'the line stays empty until the GET answers, as the static markup did');
});

test('the console counts the button\'s real blast radius, not every open preview', () => {
  // The confirmation says "this shuts down N previews". N is what the button
  // takes: out of date plus abandoned. Counting every open preview would
  // overstate it, since vote-backed and current live previews stay up.
  const start = reapTsx.indexOf('const start = useCallback');
  assert.ok(start > 0, 'the handler definition, not the onClick reference');
  const body = reapTsx.slice(start, reapTsx.indexOf('const ok = await', start));
  assert.match(body, /typeof due === 'number'/);
  assert.ok(!/typeof open === 'number'/.test(body),
    'every open preview is not what the button shuts down');
  assert.match(reapTsx, /data\.stale \+ \(typeof data\.abandoned === 'number'/,
    'due is the out-of-date count plus the abandoned one');
});

// The admin sweep used to take every preview it enumerated (#850's one-off
// cleanup after the RSA cutover). It now takes one selection, which never
// holds a preview backing a live vote: the preview machine rebuilds those in
// place. The automatic passes take its two halves apart: the leftovers
// (selectAbandoned, whatever the env) on the preview-gc clock, and the
// out-of-date rest from each release, for the machine to decide.
test('the button takes the selection, and the automatic passes its two halves', () => {
  const runStart = reapJs.indexOf('async function runJob(');
  const runBody = reapJs.slice(runStart, reapJs.indexOf('\n}\n', runStart));
  assert.match(runBody, /selectReapable\(/);
  // What works on a session, on any process: read when the sweep lists its
  // previews, and again when a preview's turn comes.
  assert.match(runBody, /busySessionsAnywhere\(/);
  assert.match(runBody, /isSessionBusyAnywhere\(/);
  const leftStart = reapJs.indexOf('async function leftovers(');
  assert.match(reapJs.slice(leftStart, reapJs.indexOf('\n}\n', leftStart)), /selectAbandoned\(items\)/);
  const envStart = reapJs.indexOf('async function staleEnvTargets(');
  assert.match(reapJs.slice(envStart, reapJs.indexOf('\n}\n', envStart)),
    /i\.fingerprint !== expected && i\.session && namesPreview\(i, i\.session\)/);
  assert.match(postHandler(), /await stagingReap\.start\(pool, req\.user\)/,
    'the route asks the preview-reap clock for the sweep');
  assert.match(reapTsx, /Previews backing a live vote are left/,
    'the confirmation says what it leaves alone');
});

test('a leaking retirement is not done, and no leak event is recorded instead', () => {
  assert.doesNotMatch(eventsJs, /STAGING_TEARDOWN_LEAKED/);
  // The teardown chokepoint hands every preview to the preview machine, so
  // the place that knows about a leak is the machine's retirement: it
  // looks again after the deletes and fails (to be retried) while anything
  // is still there, instead of recording a leak and moving on.
  const services = read('src/workflow/preview/services.ts');
  const retire = services.slice(services.indexOf('[WORK.retire]: {'));
  assert.match(retire.slice(0, retire.indexOf('\n    },\n')),
    /if \(left\.length\) throw new Error\(`Still present after retirement/);
});
