'use strict';

// #7758: an app's own alert ('app_alert', src/services/app-alerts.js), as
// the bell and the phone show it. The endpoint and its rules are in
// tests/app-platform-notify.test.js.
//
// Pinned here, without a database:
//   * the push: the app's title, " · ", the project's name, over the app's
//     line, as written; no title is the generic copy; the App alerts phone
//     category carries the kind;
//   * the wire row: the app's words, the path and the project's icon, only
//     on this kind;
//   * the bell row: the app's title over its line, the project's tile, who
//     sent it;
//   * where a tap opens: the app full screen at the app's path, or the app
//     itself without one or with one the shell would not open.
//
// Run with: node --test tests/app-alert-bell-and-push.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { englishPlatformI18n } = require('./lib/platform-i18n');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const pushPrefs = require('../src/services/mobile-push-preferences');
const { buildNotificationCopy } = require('../src/services/mobile-push-policy');
const notifications = require('../src/services/notifications');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('the push: the app\'s own words, the project after the title', () => {
  const copy = buildNotificationCopy('app_alert', {
    appName: 'Fire Race', alertTitle: '🔥 pete invites you to a race', alertBody: 'Tap to join (60s)',
  });
  assert.deepEqual(copy, { title: '🔥 pete invites you to a race · Fire Race', body: 'Tap to join (60s)' });
  const noBody = buildNotificationCopy('app_alert', { appName: 'Fire Race', alertTitle: 'Your turn' });
  assert.deepEqual(noBody, { title: 'Your turn · Fire Race' });
  const generic = buildNotificationCopy('app_alert', { appName: 'Fire Race' });
  assert.deepEqual(generic, buildNotificationCopy('no_such_kind', {}), 'no title is the generic copy');
  assert.equal(pushPrefs.KIND_TO_CATEGORY.get('app_alert'), 'app_alerts');
  assert.match(read('src/db/migrations/app-alerts.sql'), /\('app_alert', 'app_alerts', TRUE\)/,
    'the seed row matches the policy');
});

test('the push worker reads the alert\'s words beside the row', () => {
  const worker = read('src/services/mobile-push-worker.js');
  assert.match(worker, /LEFT JOIN app_alerts alert ON alert\.notification_id = n\.id/);
  assert.match(worker, /alertTitle: row\.alert_title,/);
  assert.match(worker, /alertBody: row\.alert_body,/);
});

test('the wire row carries the app\'s words, path and icon, only on this kind', () => {
  const base = {
    id: 5, kind: 'app_alert', read_at: null, created_at: new Date().toISOString(),
    app_id: 21, app_slug: 'fire-race', app_name: 'Fire Race', app_icon_image_id: null, app_icon_emoji: '🔥',
    source_username: 'pete', alert_title: 'pete invites you', alert_body: 'Tap to join', alert_path: '/?invite=1',
  };
  const row = notifications.serialize(base);
  assert.equal(row.alertTitle, 'pete invites you');
  assert.equal(row.alertBody, 'Tap to join');
  assert.equal(row.alertPath, '/?invite=1');
  assert.equal(row.appIconEmoji, '🔥');
  const other = notifications.serialize({ ...base, kind: 'app_health' });
  assert.equal('alertTitle' in other, false);
  // Every read of the bell carries them.
  const src = read('src/services/notifications.js');
  assert.equal(src.split('${APP_ALERT_COLUMNS_SQL}').length - 1, 3);
  assert.equal(src.split('${APP_ALERT_JOIN_SQL}').length - 1, 3);
});

const { agoStamp } = require('./lib/render-tsx').loadTsx('frontend/src/lib/timestamp.ts');
const CLIENT = read('frontend/src/features/notifications/notifications.js')
  .replace(/^import \{ agoStamp \}.*$/m, '');

function loadClient() {
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Promise, setTimeout, clearTimeout, URLSearchParams, location: { search: '', hash: '' },
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      title: '',
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => ({ forEach: () => {} }),
      body: { appendChild: () => {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    PlatformUI: { isTouch: () => false, toast() {} },
    App: { user: { id: 1 }, _isScreenVisible: () => false },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  sandbox.agoStamp = agoStamp;
  sandbox.PlatformI18n = englishPlatformI18n();
  vm.runInContext(CLIENT, sandbox);
  const N = sandbox.Notifications;
  N._renderBadge = () => {};
  N._renderList = () => {};
  N.refresh = async () => true;
  N._markOneRead = () => {};
  N._dismissSheetForNav = () => {};
  return { N, sandbox };
}

const ROW = {
  id: 77, kind: 'app_alert', readAt: null, createdAt: new Date().toISOString(),
  appId: 21, appSlug: 'fire-race', appName: 'Fire Race', appIconEmoji: '🔥', appIconUrl: null,
  sourceUsername: 'pete', alertTitle: '🔥 pete invites you to a race', alertBody: 'Tap to join (60s)',
  alertPath: '/?invite=123',
};
const plain = (v) => JSON.parse(JSON.stringify(v));

test('the bell row: the app\'s title over its line, its tile, who sent it', () => {
  const { N } = loadClient();
  const view = plain(N._rowView(ROW));
  assert.equal(view.label, '🔥 pete invites you to a race');
  assert.deepEqual(view.segments, [{ t: 'strong', v: 'Tap to join (60s)' }]);
  assert.equal(view.appTile, true);
  assert.equal(view.appIconEmoji, '🔥');
  assert.equal(view.appLine, 'Fire Race');
  assert.equal(view.by, 'pete');
  const titleOnly = plain(N._rowView({ ...ROW, alertBody: null }));
  assert.deepEqual(titleOnly.segments, [{ t: 'strong', v: '🔥 pete invites you to a race' }]);
});

test('a tap opens the app full screen at its path, or the app itself', () => {
  const { N, sandbox } = loadClient();
  N.items = [{ ...ROW }];
  N._onItemClick(77);
  assert.equal(sandbox.location.hash, '#app/fire-race/full?path=/?invite=123');
  for (const [alertPath, hash] of [[null, '#app/fire-race'], ['//evil.example', '#app/fire-race'], ['/a b', '#app/fire-race']]) {
    const loaded = loadClient();
    loaded.N.items = [{ ...ROW, alertPath }];
    loaded.N._onItemClick(77);
    assert.equal(loaded.sandbox.location.hash, hash, String(alertPath));
  }
});

test('the bell sheet draws the project\'s tile for it', () => {
  const sheet = read('frontend/src/features/notifications/notifications-sheet.tsx');
  assert.match(sheet, /if \(view\.appTile\) \{/);
});
