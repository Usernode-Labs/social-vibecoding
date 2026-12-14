// #7758: an app's own server tells members of its project about something
// happening in it now (a game invite), on their bell and phone.
//
// Covers:
//   • POST /api/app-platform/v1/notify (src/routes/app-platform-api.js): no
//     credential is 401; a preview (user token alone) is answered
//     `staging: true` with nothing written; bad bodies are 400; Homeroom's
//     own project is refused.
//   • src/services/app-alerts.js: members only (named ids and "members",
//     `from` left out of "members"), a non-member `from` is 400, a muted
//     person is skipped, the 6th alert in an hour is rate_limited, the daily
//     cap refuses the whole call with nothing written, and each phone
//     delivery's expiry is clamped to the alert's own.
//
// Harness: the shape of tests/app-platform-members.test.js (stubbed logger,
// an in-memory pool installed before the route loads, real HTTP on
// loopback, real platform-minted identities). The bell's live push is
// stubbed: it is services/notifications.js's own, tested where it lives.
//
// Run with: node --test tests/app-platform-notify.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

function stub(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports, paths: [] };
}

const logged = [];
stub(require.resolve('../src/services/logger'), {
  info: (...args) => logged.push(['info', ...args]), warn: () => {}, error: () => {}, debug: () => {},
});
const pushed = [];
stub(require.resolve('../src/services/notifications'), {
  hydrateAndPush: (_pool, row) => { pushed.push(row); return Promise.resolve(); },
});

require('./platform-keys').setPlatformKeys();
const platformJwt = require('../src/services/platform-jwt');
const appAlerts = require('../src/services/app-alerts');

const APP_TOKEN = 'd'.repeat(64);
const PLATFORM_TOKEN = 'e'.repeat(64);
const APP_ID = 21;
const PLATFORM_APP_ID = 1;
const { PLATFORM_SLUG } = require('../src/services/platform-preview-data-policy');

const state = {};
function reset() {
  Object.assign(state, {
    users: [1, 2, 3, 4, 5].map((id) => ({ id, username: `player_${id}`, is_synthetic: false })),
    members: [1, 2, 3, 4],
    muted: [],
    hourly: {},
    today: 0,
    nextId: 100,
    notifications: [],
    alerts: [],
    clamped: null,
    sql: [],
  });
  pushed.length = 0;
  logged.length = 0;
}
reset();

const pool = {
  async query(sql, params = []) {
    const s = String(sql);
    state.sql.push(s);
    if (/FROM apps WHERE llm_proxy_token/.test(s)) {
      if (params[0] === APP_TOKEN) return { rows: [{ id: APP_ID, slug: 'fire-race', llm_proxy_token: APP_TOKEN }] };
      if (params[0] === PLATFORM_TOKEN) return { rows: [{ id: PLATFORM_APP_ID, slug: PLATFORM_SLUG, llm_proxy_token: PLATFORM_TOKEN }] };
      return { rows: [] };
    }
    if (/FROM apps WHERE id = \$1/.test(s)) {
      return { rows: params[0] === APP_ID ? [{ id: APP_ID, slug: 'fire-race' }] : [] };
    }
    if (/SELECT id FROM users WHERE id = \$1/.test(s)) {
      return { rows: state.users.some((u) => u.id === params[0]) ? [{ id: params[0] }] : [] };
    }
    if (/JOIN community_members m/.test(s) && /\$2::int\[\] IS NULL/.test(s)) {
      assert.match(s, /user_app_blocks/, 'a person who blocked the app is never a recipient');
      assert.match(s, /is_synthetic IS NOT TRUE/);
      const ids = params[1];
      const rows = state.members
        .filter((id) => params[0] === APP_ID && (!ids || ids.includes(id)))
        .map((id) => ({ id }));
      return { rows };
    }
    if (/FROM notification_preferences/.test(s)) {
      assert.equal(params[0], 'app_alerts_from_app');
      return { rows: state.muted.map((id) => ({ user_id: id, app_id: APP_ID, enabled: false })) };
    }
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s.trim()) || /pg_advisory_xact_lock/.test(s)) return { rows: [] };
    if (/FROM app_alerts/.test(s) && /INTERVAL '24 hours'/.test(s)) return { rows: [{ n: state.today }] };
    if (/FROM notifications/.test(s) && /INTERVAL '1 hour'/.test(s)) {
      return { rows: Object.entries(state.hourly).map(([id, n]) => ({ user_id: Number(id), n })) };
    }
    if (/INSERT INTO notifications/.test(s)) {
      const rows = params[0].map((userId) => ({ id: state.nextId++, user_id: userId }));
      state.notifications.push(...rows.map((r) => ({ ...r, app_id: params[1], source_user_id: params[2], kind: params[3] })));
      return { rows };
    }
    if (/INSERT INTO app_alerts/.test(s)) {
      for (const id of params[0]) {
        state.alerts.push({ notification_id: id, app_id: params[1], title: params[2], body: params[3], path: params[4], ttl: params[5] });
      }
      return { rows: [] };
    }
    if (/UPDATE mobile_push_deliveries/.test(s)) {
      assert.match(s, /LEAST\(d\.expires_at, aa\.expires_at\)/);
      state.clamped = params[0];
      return { rows: [] };
    }
    return { rows: [] };
  },
};

const poolMod = require('../src/db/pool');
poolMod.getPool = () => pool;

const appPlatformApiRoutes = require('../src/routes/app-platform-api');
const { trustedProxyClientIp } = require('../src/services/client-ip');
const express = require('express');

let server;
test.before(async () => {
  const app = express();
  app.set('trust proxy', false);
  app.use(trustedProxyClientIp({
    hostname: 'caddy.test',
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  }));
  app.use(appPlatformApiRoutes({}));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
});
test.after(() => server?.close());
test.beforeEach(reset);

async function notify(body, { appToken = APP_TOKEN, userToken = null } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (appToken) headers['x-usernode-app-token'] = appToken;
  if (userToken) headers['x-usernode-user-token'] = userToken;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/app-platform/v1/notify`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const INVITE = { to: [2, 3], from: 1, title: '🔥 pete invites you to a race', body: 'Tap to join (60s)', path: '/?invite=123', ttl: 60 };

test('an app sends an alert to named members: the bell rows, the words, the live push, the clamp', async () => {
  const { status, body } = await notify(INVITE);
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, sent: 2, skipped: { not_member: 0, muted: 0, rate_limited: 0 } });
  assert.deepEqual(state.notifications.map((n) => [n.user_id, n.kind, n.source_user_id, n.app_id]),
    [[2, 'app_alert', 1, APP_ID], [3, 'app_alert', 1, APP_ID]]);
  assert.deepEqual(state.alerts.map((a) => [a.title, a.body, a.path, a.ttl]),
    [[INVITE.title, INVITE.body, INVITE.path, 60], [INVITE.title, INVITE.body, INVITE.path, 60]]);
  assert.deepEqual(state.clamped, state.notifications.map((n) => n.id), 'each phone delivery lives as long as the alert');
  assert.equal(pushed.length, 2, 'the bell hears about each, live');
});

test('"members" is everyone in the group but the sender; a non-member is skipped', async () => {
  const all = await notify({ to: 'members', from: 1, title: 'Race starting' });
  assert.equal(all.body.sent, 3);
  assert.deepEqual(state.notifications.map((n) => n.user_id), [2, 3, 4]);
  reset();
  const named = await notify({ to: [2, 5, 5], title: 'Race starting' });
  assert.equal(named.body.sent, 1);
  assert.equal(named.body.skipped.not_member, 1, 'a duplicated id counts once');
});

test('a sender who is not a member is a bad request, and nothing is written', async () => {
  const { status, body } = await notify({ ...INVITE, from: 5 });
  assert.equal(status, 400);
  assert.equal(body.code, 'bad_request');
  assert.equal(state.notifications.length, 0);
});

test('a person who turned the app\'s alerts off is skipped as muted', async () => {
  state.muted = [3];
  const { body } = await notify(INVITE);
  assert.equal(body.sent, 1);
  assert.equal(body.skipped.muted, 1);
  assert.deepEqual(state.notifications.map((n) => n.user_id), [2]);
});

test('the sixth alert to one person in an hour is skipped as rate_limited', async () => {
  state.hourly = { 2: appAlerts.PER_RECIPIENT_HOURLY };
  const { body } = await notify(INVITE);
  assert.equal(body.sent, 1);
  assert.equal(body.skipped.rate_limited, 1);
});

test('past the daily cap the whole call is refused, nothing written', async () => {
  state.today = appAlerts.PER_APP_DAILY - 1;
  const { status, body } = await notify(INVITE);
  assert.equal(status, 429);
  assert.equal(body.code, 'app_daily_limit');
  assert.equal(state.notifications.length, 0);
  assert.ok(state.sql.some((s) => s.trim() === 'ROLLBACK'));
});

test('a preview (its reviewer\'s token, no app token) is answered staging: true and sends nothing', async () => {
  const token = platformJwt.signAppIdentityToken({ appId: APP_ID, user: { id: 1, username: 'player_1' } });
  const { status, body } = await notify(INVITE, { appToken: null, userToken: token });
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, staging: true, sent: 0 });
  assert.equal(state.notifications.length, 0);
  assert.ok(!state.sql.some((s) => /community_members/.test(s)), 'a preview learns nothing about who is a member');
  assert.ok(logged.some((l) => l[2] === 'Alert not sent from a preview'));
});

test('no credential is 401; Homeroom itself is refused', async () => {
  assert.equal((await notify(INVITE, { appToken: null })).status, 401);
  const own = await notify(INVITE, { appToken: PLATFORM_TOKEN });
  assert.equal(own.status, 403);
});

test('bad bodies are 400 with a sentence for the developer', async () => {
  for (const bad of [
    { ...INVITE, to: [] },
    { ...INVITE, to: 'everyone' },
    { ...INVITE, to: [1.5] },
    { ...INVITE, title: '' },
    { ...INVITE, title: 'x'.repeat(81) },
    { ...INVITE, body: 'y'.repeat(141) },
    { ...INVITE, title: 'line\nbreak' },
    { ...INVITE, path: 'https://elsewhere.example/' },
    { ...INVITE, path: '//elsewhere.example' },
    { ...INVITE, path: '/a b' },
    { ...INVITE, path: '/"x' },
    { ...INVITE, ttl: 5 },
    { ...INVITE, ttl: 86401 },
    { ...INVITE, ttl: 6.5 },
    { ...INVITE, from: 'pete' },
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const { status, body } = await notify(bad);
    assert.equal(status, 400, JSON.stringify(bad));
    assert.equal(body.code, 'bad_request');
    assert.equal(typeof body.message, 'string');
  }
  assert.equal(state.notifications.length, 0);
});

test('validateAlert: defaults and the shell\'s own path rule', () => {
  const { alert } = appAlerts.validateAlert({ to: 'members', title: '  Hi  ' });
  assert.deepEqual(alert, { to: 'members', from: null, title: 'Hi', body: null, path: null, ttl: 600 });
  assert.equal(appAlerts.validatePath('/t/123?x=1&y=2'), '/t/123?x=1&y=2');
  assert.equal(appAlerts.validatePath('/<script>'), null);
  assert.equal(appAlerts.validatePath('/' + 'a'.repeat(512)), null);
});
