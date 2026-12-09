// One contract for the two admin fleet-job surfaces: the bulk container
// rollover and the stale-staging-preview sweep. Both are the same shape —
// an admin route pair in src/routes/admin.js, an orchestrator service that
// runs on the fleet job, an admin-only WS frame the shell routes from
// public/js/app.js into the console, and a React console section mounted
// through frontend/src/features/admin/admin-console.js — and the two
// surface suites used to carry the same tests, copied and renamed. Each
// test below now runs once per target, so a third fleet job is one more
// entry in TARGETS.
//
// Sources read, by path (scripts/test-changed.js maps them to this suite):
//   src/routes/admin.js, src/services/ws.js, public/js/app.js,
//   frontend/src/features/admin/admin-console.js,
//   frontend/src/features/admin/sections.ts,
//   src/services/app-rollover.js, frontend/src/features/admin/admin-rollover.tsx,
//   src/services/staging-reap.js, frontend/src/features/admin/admin-staging-reap.tsx
//
// What is pinned, for every target:
//  - the routes live on the admin-gated router and delegate to the service;
//  - starting needs a FULL admin and refuses while draining; watching only
//    needs admin (the view-only split, issue #311);
//  - a second start is a 409 carrying the in-flight job, a real start a 202;
//  - the start is refused outright in a staging preview, and the demo job
//    that makes the screen reviewable there is gated on IS_STAGING && ?demo=1
//    (request-time, never persisted);
//  - progress goes out on an ADMIN-only broadcast — the payload is an
//    inventory of every app or preview on the box;
//  - the shell routes the aggregate frame into the console and resyncs;
//  - the console section exists, is visible to view-only admins, and only
//    its button is write-gated;
//  - the console keeps the WS forwarders app.js calls;
//  - a nudge (a job too big for one bus frame) reads the job again.
//
// What only one of them does stays in its own suite:
// tests/admin-rollover-surface.test.js and
// tests/admin-staging-reap-surface.test.js.
//
// Run with: node --test tests/admin-fleet-job-surface-contract.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const adminRoutes = read('src/routes/admin.js');
const consoleJs = read('frontend/src/features/admin/admin-console.js');
const sectionsTs = read('frontend/src/features/admin/sections.ts');
const appJs = read('public/js/app.js');
const wsJs = read('src/services/ws.js');

const TARGETS = [
  {
    name: 'container rollover',
    route: '/api/admin/rollover',
    serviceRequire: /require\('\.\.\/services\/app-rollover'\)/,
    service: read('src/services/app-rollover.js'),
    tsx: read('frontend/src/features/admin/admin-rollover.tsx'),
    tsxFile: 'admin-rollover.tsx',
    frame: 'admin_rollover_status',
    consoleKey: 'rollover',
    consoleLabel: 'Container rollover',
    dispatch: /rollover: 'AdminRollover',/,
    global: 'AdminRollover',
    jobType: 'RolloverJob',
    handleMethod: 'handleRolloverStatus',
    loadMethod: 'loadRollover',
    viewOnlyLine: /View-only admin: you can watch a rollover, but not start one\./,
    listId: /id="admin-rollover-list"/,
    // What each target's own copy asserted beyond the shared shape.
    conflictExtras: [
      /FLEET_JOB_REFUSED\.get\(reason\)/,
    ],
    routeExtras: [
      /\['running', 'Rollover already in progress'\]/,
      /\['rollout', 'A platform release is rolling out\. Try again in a few minutes\.'\]/,
    ],
    demoGate: /isStagingEnv\(\)\s*&&\s*req\.query\.demo === '1'/,
    demoGetExtras: [],
    noWrites: /INSERT/i,
    serviceDemoExtras: [/staging-demo-app-one/],
  },
  {
    name: 'stale-preview sweep',
    route: '/api/admin/staging-reap',
    serviceRequire: /require\('\.\.\/services\/staging-reap'\)/,
    service: read('src/services/staging-reap.js'),
    tsx: read('frontend/src/features/admin/admin-staging-reap.tsx'),
    tsxFile: 'admin-staging-reap.tsx',
    frame: 'admin_staging_reap_status',
    consoleKey: 'staging-reap',
    consoleLabel: 'Stale previews',
    dispatch: /'staging-reap': 'AdminStagingReap',/,
    global: 'AdminStagingReap',
    jobType: 'ReapJob',
    handleMethod: 'handleStagingReapStatus',
    loadMethod: 'loadStagingReap',
    viewOnlyLine: /View-only admin: you can watch a sweep, but not start one\./,
    listId: /id="admin-reap-list"/,
    conflictExtras: [/Sweep already in progress/],
    routeExtras: [],
    demoGate: /staging && req\.query\.demo === '1'/,
    demoGetExtras: [/demo: true/],
    noWrites: /INSERT|UPDATE/i,
    serviceDemoExtras: [],
  },
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// The POST handler's source, from its router line to the GET that follows.
function postHandler(t) {
  const start = adminRoutes.indexOf(`router.post('${t.route}'`);
  assert.ok(start > 0, `POST ${t.route} exists`);
  const end = adminRoutes.indexOf(`router.get('${t.route}'`, start);
  assert.ok(end > start, `GET ${t.route} follows it`);
  return adminRoutes.slice(start, end);
}

function getHandler(t) {
  const start = adminRoutes.indexOf(`router.get('${t.route}'`);
  assert.ok(start > 0, `GET ${t.route} exists`);
  return adminRoutes.slice(start, start + 1400);
}

for (const t of TARGETS) {
  test(`${t.name}: the routes live on the admin router`, () => {
    assert.match(adminRoutes, /router\.use\('\/api\/admin', adminMiddleware\)/,
      'the whole /api/admin prefix is admin-gated, so both routes inherit it');
    assert.match(adminRoutes, t.serviceRequire,
      'the route delegates to the orchestrator service rather than inlining it');
  });

  test(`${t.name}: starting needs a full admin and refuses while draining`, () => {
    const post = postHandler(t);
    assert.match(post, /requireAdminWrite/,
      'a view-only admin cannot start a fleet-wide job');
    assert.match(post, /drainGuard/,
      'no kicking off docker work while the process is shutting down');
    assert.match(adminRoutes, /const \{ drainGuard \} = require\('\.\.\/services\/lifecycle'\)/);
  });

  test(`${t.name}: watching does NOT require write access`, () => {
    const get = getHandler(t);
    assert.ok(!/requireAdminWrite/.test(get),
      'view-only admins can watch — reads stay on the plain admin gate');
    assert.ok(!/drainGuard/.test(get), 'a status read is safe mid-drain');
  });

  test(`${t.name}: a second start is a 409 carrying the in-flight job`, () => {
    const post = postHandler(t);
    assert.match(post, /if \(!started\)/, 'the service reports whether it actually started');
    assert.match(post, /status\(409\)/);
    for (const re of t.conflictExtras) assert.match(post, re, 'a refusal says why');
    for (const re of t.routeExtras) assert.match(adminRoutes, re);
    assert.match(post, /status\(202\)/, 'a real start is fire-and-forget: 202 + the job record');
  });

  test(`${t.name}: the start is refused in a staging preview`, () => {
    const post = postHandler(t);
    assert.match(post, /isStagingEnv\(\)/,
      'a preview has no production containers and no docker socket');
    assert.match(post, /status\(400\)/);
  });

  test(`${t.name}: the demo job is gated on IS_STAGING && ?demo=1 and never persisted`, () => {
    const get = getHandler(t);
    assert.match(get, t.demoGate,
      'request-time demo injection per the Staging mock data convention');
    assert.match(get, /demoJob\(\)/);
    for (const re of t.demoGetExtras) assert.match(get, re, 'the client needs to know it is looking at fixtures');
    assert.match(t.tsx,
      /const DEMO = typeof window !== 'undefined'\s*\n?\s*&& new URLSearchParams\(location\.search\)\.get\('demo'\) === '1'/,
      "the page's ?demo=1 is read once, guarded — the SSG prerender evaluates this in Node");
    assert.match(t.tsx, new RegExp(`${escape(t.route)}\\$\\{DEMO \\? '\\?demo=1' : ''\\}`),
      'and the flag has to actually reach the URL, or the preview renders empty');
    // The demo job is a pure literal in the service — no write anywhere.
    assert.ok(!t.noWrites.test(t.service),
      'the service never writes rows of its own; the demo job is read-only');
    for (const re of t.serviceDemoExtras) {
      assert.match(t.service, re, 'seeded rows carry the obviously-fake staging-demo prefix');
    }
  });

  test(`${t.name}: progress goes out on an admin-only broadcast`, () => {
    assert.match(wsJs, /function broadcastToAdmins\(payload\)/);
    // The local half requires a current admin decision from the shared
    // delivery gate, including on the process relaying a bus event. The
    // real-socket PostgreSQL suite proves an existing socket loses this
    // audience on demotion without an invalidation message.
    const local = wsJs.slice(wsJs.indexOf('function deliverToAdmins'));
    assert.match(local.slice(0, 500), /sendToEventsClient\(client, json, \{ admin: true \}\)/,
      'the required admin scope reaches the fresh database check');
    const fn = wsJs.slice(wsJs.indexOf('function broadcastToAdmins'));
    assert.match(fn.slice(0, 400), /deliverToAdmins\(payload\)/,
      'the wrapper delegates rather than re-implementing the filter');
    // AND it must publish as 'admins'. Publishing under 'global' would hand
    // the inventory to every connected client on every OTHER instance.
    assert.match(fn.slice(0, 400), /wsBus\.publish\('admins'/,
      'fanned out to the admin audience, never the global one');
    const busRoute = wsJs.slice(wsJs.indexOf('function _onBusMessage'));
    assert.match(busRoute.slice(0, 1600), /case 'admins':\s*\n\s*deliverToAdmins\(payload\);/,
      'and a remote admins event lands back in the filtered delivery');
    assert.match(wsJs, /module\.exports = \{[^}]*broadcastToAdmins/s,
      'exported, or the service cannot reach it');

    assert.match(t.service, /broadcastToAdmins/);
    assert.ok(!/broadcastGlobal\b/.test(t.service),
      'the payload is an inventory of the fleet — it must not reach every client');
    assert.match(t.service, new RegExp(`fleetJob\\.frame\\('${t.frame}', job\\)`));
  });

  test(`${t.name}: the shell routes the aggregate event into the console`, () => {
    assert.match(appJs, new RegExp(`case '${t.frame}':`),
      'the shell already holds the /ws/events socket the console needs');
    assert.match(appJs, new RegExp(`AdminConsole\\.${t.handleMethod}\\(data\\)`));
    assert.match(appJs, new RegExp(`AdminConsole\\?\\.isOpen\\?\\.\\(\\) *\\) *AdminConsole\\.${t.loadMethod}`),
      'a dropped socket means missed transitions — resync refetches the job');
  });

  test(`${t.name}: the console section exists, is admin-visible, and its button is write-gated`, () => {
    assert.match(consoleJs,
      new RegExp(`\\{ key: '${escape(t.consoleKey)}', label: '${escape(t.consoleLabel)}', group: '[^']+' \\}`),
      'a real section in the admin console nav');
    // Dispatched as a delegated module (#1120 slice 23): the key resolves to
    // a module the island imports; losing either shows "module failed to load".
    assert.match(consoleJs, t.dispatch, 'wired into the section dispatch');
    assert.ok(!new RegExp(`case '${escape(t.consoleKey)}'`).test(consoleJs),
      'and not ALSO on the retired switch, which would be two dispatch paths');
    assert.match(sectionsTs, new RegExp(`import '\\./${escape(t.tsxFile)}';`),
      'the console island imports the module');
    assert.match(t.tsx,
      new RegExp(`if \\(typeof window !== 'undefined'\\) \\(window as any\\)\\.${t.global} = ${t.global};`),
      'and the module publishes the global the dispatcher looks up');

    assert.match(t.tsx, /const canWrite = !!console_\(\)\?\.canWrite\(\)/,
      'canWrite is derived from canAdminWrite — the view-only-admin split');
    assert.match(t.tsx, /\{canWrite \? \(/,
      'the start button is conditional on write access, the section itself is not');
    assert.match(t.tsx, t.viewOnlyLine, 'and a view-only admin is told why the button is missing');
    assert.match(t.tsx, t.listId, 'a host for the live table');
  });

  // public/js/app.js still calls AdminConsole methods for the section, and
  // that surface is the SHELL's. Losing a forwarder is silent: the socket
  // frame arrives, nothing repaints, and the screen sits on a stale job.
  test(`${t.name}: the console keeps the WS surface app.js calls, forwarding to the module`, () => {
    for (const [fwd, target] of [
      [`${t.handleMethod}(data)`, `window.${t.global}?.handleStatus?.(data);`],
      [`${t.loadMethod}()`, `window.${t.global}?.reload?.();`],
    ]) {
      assert.ok(consoleJs.includes(fwd), `AdminConsole.${fwd} is where app.js looks for it`);
      assert.ok(consoleJs.includes(target), `${fwd} forwards to the module`);
    }
    assert.match(t.tsx,
      new RegExp(`handleStatus\\(data: \\{ job\\?: ${t.jobType} \\| null; changed\\?: boolean \\} \\| null\\) \\{`));
    assert.match(t.tsx, /\n  reload\(\) \{ live\?\.reload\(\); \},/);
    // A frame that lands while the admin is on another section is dropped —
    // `live` is null exactly then.
    assert.match(t.tsx, /if \(!data \|\| !live\) return;/,
      'an unmounted section drops the frame; the next mount reads the GET');
    assert.match(t.tsx, /live = \{ paint:[\s\S]*?return \(\) => \{ live = null; \};/,
      'and the handle is set and cleared by an effect, so it tracks mounting');
  });

  test(`${t.name}: a nudge (a job too big for one bus frame) reads the job again`, () => {
    const handler = t.tsx.slice(t.tsx.indexOf('handleStatus(data'), t.tsx.indexOf('handleStatus(data') + 300);
    assert.match(handler, /if \(data\.changed && data\.job === undefined\) \{ live\.reload\(\); return; \}/);
  });
}
