// Wiring tests for the bulk container rollover surface — the admin route
// pair (src/routes/admin.js), the console section
// (frontend/src/features/admin/admin-rollover.tsx), the shell's WS routing (public/js/app.js)
// and the three small supporting additions it leans on (ws.js's
// admin-filtered broadcast, docker.js's imageExists, staging.js's exported
// per-slug lock).
//
// Text-pinning, in the style of tests/admin-console-page.test.js and
// tests/platform-env-admin.test.js: the route file and the SPA are too
// entangled with express and the DOM to instantiate here, but the
// properties that matter are all visible in the source and all cheap to
// break. The orchestrator's behaviour is covered separately in
// tests/app-rollover.test.js.
//
// What every fleet-job surface shares (the admin-gated routes, the write
// and drain gates, the 409, the preview refusal and demo job, the admin-only
// broadcast, the shell's WS routing, the console section and its forwarders)
// is pinned once for both this and the stale-preview sweep, in
// tests/admin-fleet-job-surface-contract.test.js.
//
// What is pinned here, the rollover's own:
//  - per-app progress rides the version-pill machinery;
//  - the start button confirms before recreating anything;
//  - the table has a chip for every outcome the service emits;
//  - the supporting helpers are actually exported (a private helper would
//    make the route file throw at require time);
//  - the respawn path never touches apps.status or main_sha.
//
// Run with: node --test tests/admin-rollover-surface.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// The section is a React module since #1120 slice 23.
const rolloverTsx = read('frontend/src/features/admin/admin-rollover.tsx');
const dockerJs = read('src/services/docker.js');
const stagingJs = read('src/services/staging.js');
const eventsJs = read('src/services/events.js');
const rolloverJs = read('src/services/app-rollover.js');
// The job's shape (a unit pending, running, then its outcome) is the fleet
// job's, which the rollover runs on.
const fleetJobJs = read('src/services/fleet-job.js');

test('per-app progress rides the existing version-pill machinery', () => {
  assert.match(rolloverJs, /appDeployStatus\.markStart/,
    'markStart/markEnd are the only emitters of app_redeploy_status');
  assert.match(rolloverJs, /appDeployStatus\.markEnd/);
  assert.match(rolloverJs, /finally \{\s*\n\s*appDeployStatus\.markEnd/,
    'markEnd is in a finally so a throw cannot leave a pill spinning forever');
});

test('the start button confirms before recreating anything', () => {
  const start = rolloverTsx.slice(
    rolloverTsx.indexOf('const start = useCallback'),
    rolloverTsx.indexOf('const running =')
  );
  assert.ok(start.length > 500, 'the handler has a body');
  assert.match(start, /console_\(\)\._confirm\(/, 'a fleet-wide recreate is not a one-tap action');
  assert.match(start, /\$\{eligible === 1 \? '' : 's'\}/, 'the dialog names the actual app count');
  assert.match(start, /res\.status === 409/, 'a competing sweep is a toast, not an error dialog');
  assert.match(start, /method: 'POST'/);
});

test('the table renders one row per app with its outcome chip', () => {
  assert.match(rolloverTsx, /const ROLLOVER_STATES: Record<string, \{ label: string; cls: string \}> = \{/);
  for (const state of [
    'pending', 'running', 'rolled', 'rebuild_requested',
    'skipped_deploying', 'skipped_missing_secrets', 'skipped_no_db_password',
    'skipped_deleted', 'failed',
  ]) {
    assert.match(rolloverTsx, new RegExp(`${state}:`),
      `the UI has a chip for the ${state} outcome the service can emit`);
    assert.match(rolloverJs + fleetJobJs, new RegExp(`'${state}'`),
      `the service actually emits ${state}`);
  }
  const row = rolloverTsx.slice(
    rolloverTsx.indexOf('function AppRow('),
    rolloverTsx.indexOf('function RolloverSection(')
  );
  assert.ok(row.length > 400, 'the row renderer has a body');
  assert.match(row, /data-rollover-slug=\{app\.slug\}/,
    'rows are addressable for a future browser check');
  assert.match(row, /data-rollover-state=\{app\.state\}/);
  // Stronger than the `esc(app.slug)` this replaced: React escapes text
  // children, so the property to hold is that NOTHING in the module opts
  // back out of that. Comment-stripped, because the header prose names the
  // innerHTML renderer this conversion replaced.
  const code = rolloverTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/dangerouslySetInnerHTML|innerHTML/.test(code),
    'the section renders no raw HTML — every value is a text child');
  assert.match(rolloverTsx, /disabled=\{running \|\| demo \|\| starting\}/,
    'a preview says so and disables the button — the POST is refused there');
  assert.match(rolloverTsx, /'Unavailable in previews'/);
});

test('the supporting helpers are exported', () => {
  assert.match(dockerJs, /async function imageExists\(tag\)/);
  assert.match(dockerJs, /module\.exports = \{[^}]*imageExists/s);
  assert.match(stagingJs, /module\.exports = \{[\s\S]*?serializeRebuild,/,
    'the rollover has to take the same per-slug lock as a rebuild');
  assert.match(eventsJs, /CONTAINERS_ROLLED_OVER: 'containers_rolled_over'/);
  assert.match(rolloverJs, /EVENT_TYPES\.CONTAINERS_ROLLED_OVER/,
    'the in-memory job has exactly one durable trace');
});

test('the rollover never touches apps.status or main_sha on the respawn path', () => {
  // The env-only property: reusing the existing image means a rollover
  // cannot ship code, and flipping apps.status would drop the app's URL
  // from the home tile (see app-deploy-status.js).
  const respawnUpdate = rolloverJs.slice(
    rolloverJs.indexOf("'UPDATE apps SET container_id = $1, last_deploy_at = NOW()")
  ).slice(0, 200);
  assert.ok(respawnUpdate.length > 50, 'the respawn path persists container_id + last_deploy_at');
  assert.ok(!/status\s*=\s*'running'/.test(respawnUpdate));
  assert.ok(!/main_sha/.test(respawnUpdate));
});
