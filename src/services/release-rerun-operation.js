'use strict';

// `release.rerun`, a platform operation (services/platform-operations.js):
// a full admin's Re-run release on the Workshop's banner for a release of
// Homeroom itself that failed (routes/admin-workflow.js). It re-runs the
// recorded run's failed jobs on GitHub, which web may not write to, so a
// conductor makes the call (services/release-watch.js rerunNow).

const REFUSED = { status: 403, error: 'Full admin access required', code: 'not_authorized' };

async function authorize(_deps, _request, user) {
  return user.canAdminWrite ? null : REFUSED;
}

async function run({ pool }, _request, user) {
  return require('./release-watch').rerunNow(pool, { userId: user.id });
}

module.exports = { authorize, run };
