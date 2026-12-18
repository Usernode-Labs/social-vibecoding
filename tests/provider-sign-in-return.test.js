'use strict';

// #7882: a link opened signed out lands on the same place after Apple's or
// Google's sign-in as it does after an email code.
//
// The provider's trip reloads the page, so the place crosses it in the
// server's own single-use state (oauth_sign_in_states.return_to), never in
// the provider's return address: the sheet sends it
// (frontend/src/features/auth/deep-link-sign-in.tsx deepLinkReturnTo), the
// start route checks and stores it, and the callback checks it again and
// redirects there (src/services/sign-in-providers.js safeReturnTo). The path
// and the fragment already crossed; the query did not, so
// `/app/<slug>/full?path=/x` came back as the app's first page and
// `/?report=app#app/<slug>` without its report. Three parts of a query cross
// now, and nothing else: `report=app`, `do=suggest`, and `path` beside
// `do=suggest` or on the /full route.
//
// Each trip below is run through the real pieces in order: the router's
// remembered target (App._deepLinkTarget), the sheet's return address and
// start URL, the start route's read of `?return=`, the state row, the
// callback's read of it and the redirect.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { loadTsx } = require('./lib/render-tsx');
const providers = require('../src/services/sign-in-providers');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const APP = read('public/js/app.js');
const AUTH = read('public/js/auth-screens.js');
const ORIGIN = 'https://app.example';
const CONFIG = Object.freeze({ cliAuthOrigin: ORIGIN, dataEncryptionKey: 'sign-in-return-test-key' });

const lib = () => loadTsx('frontend/src/features/auth/deep-link-sign-in.tsx');
const sheet = () => loadTsx('frontend/src/features/auth/sign-in-sheet.tsx');

/** One of app.js's own methods, read out of the source. */
function appMethod(name) {
  const start = APP.indexOf(`\n  ${name}(`);
  assert.ok(start > 0, `app.js still defines ${name}`);
  const end = APP.indexOf('\n  },\n', start);
  return APP.slice(start + 1, end + 4);
}

/** The router's own readers, with `address` as the page's location. */
function shellAt(address) {
  const url = new URL(address, ORIGIN);
  const sandbox = {
    URL, URLSearchParams,
    location: { pathname: url.pathname, search: url.search, hash: url.hash, origin: url.origin },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `var App = { ${['_appRouteFromPath', '_routeSearch', '_rootUrl', '_deepLinkTarget', '_validateInnerPath'].map(appMethod).join(', ')} };`,
    sandbox,
  );
  return { App: sandbox.App, sandbox, url };
}

/** Just the statements the round trip sends: the providers, and the state's insert and single-use delete. */
class TripDb {
  constructor() {
    this.providers = new Map();
    this.states = new Map();
  }

  async query(sql, params = []) {
    if (/FROM sign_in_providers s/.test(sql)) {
      return { rows: [...this.providers.values()].map((r) => ({ ...r, updated_by: null })) };
    }
    if (/^\s*INSERT INTO sign_in_providers/.test(sql)) {
      const [provider, enabled, clientId, teamId, keyId, appClientIds, secretEnc] = params;
      this.providers.set(provider, {
        provider, enabled, client_id: clientId, team_id: teamId, key_id: keyId, app_client_ids: appClientIds,
        secret_enc: secretEnc, updated_at: new Date(),
      });
      return { rows: [] };
    }
    if (/^\s*INSERT INTO oauth_sign_in_states/.test(sql)) {
      const [stateHash, provider, binderHash, nonce, verifier, follow, from, returnTo, expiresAt] = params;
      this.states.set(stateHash, {
        provider, binder_hash: binderHash, nonce, code_verifier: verifier, follow_invite: follow,
        started_from: from, return_to: returnTo, expires_at: expiresAt, native: false,
      });
      return { rows: [] };
    }
    if (/DELETE FROM oauth_sign_in_states\s+WHERE state_hash/.test(sql)) {
      const row = this.states.get(params[0]);
      if (!row || row.provider !== params[1] || row.native !== params[2]) return { rows: [] };
      this.states.delete(params[0]);
      return { rows: [row] };
    }
    if (/DELETE FROM \w+ WHERE expires_at/.test(sql)) return { rows: [] };
    throw new Error(`TripDb: unexpected SQL ${sql.slice(0, 80)}`);
  }
}

async function tripDb() {
  const db = new TripDb();
  await providers.saveProvider(db, CONFIG, 'google', {
    clientId: '123-abc.apps.googleusercontent.com', secret: 'GOCSPX-test_secret-1', enabled: true,
  }, 1);
  return db;
}

/** The sheet's side: the address the page leaves for, from the address it is on. */
function startFrom(address) {
  const { App, url } = shellAt(address);
  const target = App._deepLinkTarget();
  const returnTo = lib().deepLinkReturnTo(target, url.search);
  return new URL(sheet().providerStartUrl('google', { from: 'signin', followInvite: false, returnTo }), ORIGIN);
}

/** The start route's side: `?return=` checked and kept in the state. */
async function begin(db, start) {
  const returnTo = providers.safeReturnTo(start.searchParams.get('return'));
  const { url, binder } = await providers.beginSignIn(db, CONFIG, 'google', { from: 'signin', returnTo });
  return { state: new URL(url).searchParams.get('state'), binder, providerUrl: url };
}

/** The callback's side: the state spent, and where goBack redirects. */
async function comeBack(db, { state, binder }) {
  const spent = await providers.consumeState(db, 'google', state, binder);
  return providers.safeReturnTo(spent ? spent.return_to : '/');
}

/** The whole trip: the address the signed-in shell loads on. */
async function trip(address, db) {
  const store = db || await tripDb();
  return comeBack(store, await begin(store, startFrom(address)));
}

/** What the signed-in shell reads off the address it loads on. */
function landedOn(address) {
  const { App, url } = shellAt(address);
  const query = new URLSearchParams(url.search);
  return {
    route: url.hash ? url.hash.slice(1) : App._appRouteFromPath(url.pathname),
    inner: App._validateInnerPath(query.get('path') || ''),
    report: query.get('report'),
    do: query.get('do'),
  };
}

test('a clean project address comes back as itself', async () => {
  for (const address of ['/app/demo-app/workshop', '/app/demo-app/dev/chat', '/app/demo-app/dev/hub', '/app/demo-app']) {
    assert.equal(await trip(address), address, address);
  }
  assert.equal(await trip('/#app/demo-app/full?path=/t/1'), '/#app/demo-app/full?path=/t/1', 'a fragment route keeps its own query');
});

test('the full-screen app comes back at the page inside it', async () => {
  const back = await trip('/app/demo-app/full?path=%2Ft%2F1%3Fx%3D1%26y%3D2');
  assert.equal(back, '/app/demo-app/full?path=%2Ft%2F1%3Fx%3D1%26y%3D2');
  assert.deepEqual(landedOn(back), { route: 'app/demo-app/full', inner: '/t/1?x=1&y=2', report: null, do: null });
  // A hand-typed address, not encoded: the same page, in the one spelling the server takes.
  assert.equal(await trip('/app/demo-app/full?path=/x'), '/app/demo-app/full?path=%2Fx');
});

test('a Report link comes back with its report', async () => {
  const back = await trip('/?report=app#app/demo-app');
  assert.equal(back, '/?report=app#app/demo-app');
  assert.deepEqual(landedOn(back), { route: 'app/demo-app', inner: null, report: 'app', do: null });
  assert.equal(await trip('/app/demo-app?report=app'), '/app/demo-app?report=app', 'on a clean address too');
});

test('a suggest link comes back with what it asked for', async () => {
  const back = await trip('/?do=suggest&path=%2Fx#app/demo-app');
  assert.equal(back, '/?do=suggest&path=%2Fx#app/demo-app');
  assert.deepEqual(landedOn(back), { route: 'app/demo-app', inner: '/x', report: null, do: 'suggest' });
  assert.equal(await trip('/?do=suggest#app/demo-app'), '/?do=suggest#app/demo-app', 'with no page named');
});

test('nothing else in the query crosses the trip', async () => {
  const cases = [
    ['/?report=app&utm_source=mail&demo=1&next=https%3A%2F%2Fevil.example#app/demo-app', '/?report=app#app/demo-app'],
    ['/?demo=1#app/demo-app/board', '/#app/demo-app/board'],
    ['/?report=everything#app/demo-app', '/#app/demo-app'],
    ['/?do=delete&path=%2Fx#app/demo-app', '/#app/demo-app'],
    ['/?path=%2Fx#app/demo-app', '/#app/demo-app'],
    ['/app/demo-app/board?path=%2Fx', '/app/demo-app/board'],
    ['/app/demo-app/dev/full?path=%2Fx', '/app/demo-app/dev/full'],
    ['/app/demo-app/full?path=%2Fx&return_to=%2F%2Fevil.example', '/app/demo-app/full?path=%2Fx'],
  ];
  for (const [address, expected] of cases) assert.equal(await trip(address), expected, address);
});

test('a page inside the app that the router would refuse is left behind; the place is kept', async () => {
  const long = `/${'a'.repeat(512)}`;
  for (const inner of ['//evil.example', 'https://evil.example/', 'javascript:alert(1)', '/a b', '/<x>', '/a"b', "/a'b", '/a\\b', '/a\nb', long]) {
    const value = encodeURIComponent(inner);
    assert.equal(await trip(`/app/demo-app/full?path=${value}`), '/app/demo-app/full', inner.slice(0, 40));
    assert.equal(await trip(`/?do=suggest&path=${value}#app/demo-app`), '/?do=suggest#app/demo-app', inner.slice(0, 40));
  }
  // A page the router takes whose address is too long to carry: 1024 characters of query, and no more.
  const fits = encodeURIComponent(`/${'\u4e2d'.repeat(112)}`);
  const tooLong = encodeURIComponent(`/${'\u4e2d'.repeat(113)}`);
  assert.equal(`path=${fits}`.length, 1016);
  assert.equal(`path=${tooLong}`.length, 1025);
  assert.equal(await trip(`/app/demo-app/full?path=${fits}`), `/app/demo-app/full?path=${fits}`);
  assert.equal(await trip(`/app/demo-app/full?path=${tooLong}`), '/app/demo-app/full');
  assert.equal(providers.safeReturnTo(`/app/demo-app/full?path=${tooLong}`), '/', 'nor does the server take one');
});

test('the server takes only the sheet\'s own spellings, each a path on this origin', () => {
  const taken = [
    '/?report=app#app/demo-app', '/app/demo-app?report=app', '/?do=suggest#app/demo-app',
    '/?do=suggest&path=%2Fx#app/demo-app', '/?report=app&do=suggest&path=%2Fx#app/demo-app',
    '/app/demo-app/full?path=%2Ft%2F1%3Fx%3D1', '/app/demo-app/full?report=app&path=%2Fx',
  ];
  for (const value of taken) {
    assert.equal(providers.safeReturnTo(value), value, value);
    const url = new URL(value, ORIGIN);
    assert.equal(url.origin, ORIGIN, value);
    assert.equal(url.pathname + url.search + url.hash, value, 'read back as written');
  }
  const refused = [
    // Another origin, however it is spelled.
    '//evil.example?report=app', '//evil.example/?report=app#app/demo-app', 'https://evil.example/?report=app',
    '/\\evil.example?report=app', 'javascript:alert(1)?report=app', '?report=app', ' /?report=app',
    // A key or a value that is not on the list.
    '/?demo=1#app/demo-app', '/?report=app&demo=1#app/demo-app', '/?report=all#app/demo-app',
    '/?do=delete#app/demo-app', '/?return_to=%2Fconnect%2Fauthorize', '/?report=app&report=app#app/demo-app',
    // `path` only beside do=suggest or on /full, and only a page the router takes.
    '/?path=%2Fx#app/demo-app', '/app/demo-app/board?path=%2Fx', '/app/demo-app/dev/full?path=%2Fx',
    '/app/demo-app/full?path=%2F%2Fevil.example', '/app/demo-app/full?path=https%3A%2F%2Fevil.example%2F',
    '/app/demo-app/full?path=javascript%3Aalert(1)', '/app/demo-app/full?path=%2Fa%20b',
    '/app/demo-app/full?path=%2F%3Cx%3E', '/?do=suggest&path=%2F%2Fevil.example#app/demo-app',
    // One spelling of each: encoded, in the sheet's order, nothing empty.
    '/app/demo-app/full?path=/x', '/?path=%2Fx&do=suggest#app/demo-app', '/?do=suggest&report=app#app/demo-app',
    '/?#app/demo-app', '/?report=app&#app/demo-app', '/app/demo-app/full?path=', '/app/demo-app/full?path=%2fx',
    `/app/demo-app/full?path=%2F${'a'.repeat(1100)}`,
    // No query on an invite link or a path that is not a place.
    '/invite/AAAAAAAAAAAAAAAAAAAAAA?report=app', '/x?report=app', '/app/Demo?report=app',
  ];
  for (const value of refused) assert.equal(providers.safeReturnTo(value), '/', value);
  // What it took before, it takes still.
  for (const value of ['/', '/#apps', '/#app/demo-app/board', '/app/demo-app/board', '/invite/AAAAAAAAAAAAAAAAAAAAAA']) {
    assert.equal(providers.safeReturnTo(value), value, value);
  }
});

test('whatever the start address is given, it stores a path on this origin', async () => {
  const db = await tripDb();
  for (const given of ['https://evil.example/?report=app', '//evil.example/app/demo-app/full?path=%2Fx',
    '/app/demo-app/full?path=%2F%2Fevil.example', '/?report=app&next=%2F%2Fevil.example#app/demo-app']) {
    const start = new URL(`/api/auth/oauth/google/start?from=signin&return=${encodeURIComponent(given)}`, ORIGIN);
    assert.equal(await comeBack(db, await begin(db, start)), '/', given);
  }
});

test('the place is used once, by the browser that started the trip, and not after it expired', async () => {
  const db = await tripDb();
  const address = '/?report=app#app/demo-app';
  const first = await begin(db, startFrom(address));
  // The provider is sent the state alone: the place is not in its address, so nothing it sends back names one.
  assert.doesNotMatch(first.providerUrl, /report|demo-app/);
  assert.equal(await comeBack(db, first), address);
  assert.equal(await comeBack(db, first), '/', 'a second return with the same state goes Home');
  assert.equal(db.states.size, 0, 'nothing is left for a later sign-in');

  // A later sign-in from a page with no link comes back to Home.
  assert.equal(await trip('/', db), '/');

  const stale = await begin(db, startFrom(address));
  for (const row of db.states.values()) row.expires_at = new Date(Date.now() - 1000);
  assert.equal(await comeBack(db, stale), '/', 'expired');

  const elsewhere = await begin(db, startFrom(address));
  const spent = await providers.consumeState(db, 'google', elsewhere.state, 'another-browsers-binder');
  assert.deepEqual(spent, { mismatch: true, return_to: address }, 'the sheet reopens there, signed out, with what went wrong');
  assert.equal(await comeBack(db, elsewhere), '/', 'and that state is spent too');

  const routes = read('src/routes/sign-in-providers.js');
  assert.match(routes, /if \(!state\) return goBack\(res, '\/', 'error-expired'\);/);
  assert.match(routes, /return res\.redirect\(303, providers\.safeReturnTo\(returnTo\)\);/);
  assert.match(routes, /const returnTo = providers\.safeReturnTo\(typeof req\.query\.return === 'string' \? req\.query\.return : '\/'\);/);
  assert.doesNotMatch(routes.slice(routes.indexOf('async function callback(')), /req\.query\.return\b/,
    'the callback reads the place from the state row, never from its own address');
});

test('with no link there is no place to carry', async () => {
  const { deepLinkReturnTo, signInReturnTo } = lib();
  assert.equal(deepLinkReturnTo('', '?report=app'), '/');
  assert.equal(deepLinkReturnTo('#', '?do=suggest&path=%2Fx'), '/');
  assert.equal(deepLinkReturnTo('/invite/abcdefghijklmnopqrstuv', '?report=app'), '/');
  assert.equal(await trip('/?report=app'), '/', 'a query with no place is Home');
  assert.equal(signInReturnTo('', '/#app/demo-app/dev/hub'), '/#app/demo-app/dev/hub', 'the sheet\'s own place');
});

// The landing's sheets call these with the remembered address alone
// (tests/deep-link-sign-in.test.js pins the calls): the query is the page's.
test('the sheet reads the query off the address it is on', () => {
  const { deepLinkReturnTo, signInReturnTo } = lib();
  const before = Object.getOwnPropertyDescriptor(globalThis, 'location');
  try {
    Object.defineProperty(globalThis, 'location', { value: { search: '?report=app&demo=1' }, configurable: true });
    assert.equal(deepLinkReturnTo('#app/demo-app'), '/?report=app#app/demo-app');
    assert.equal(signInReturnTo('#app/demo-app', '/'), '/?report=app#app/demo-app');
    // A clean address was remembered with its own query, which is the one that counts.
    assert.equal(deepLinkReturnTo('/app/demo-app/full?path=%2Fx'), '/app/demo-app/full?path=%2Fx');
    assert.equal(deepLinkReturnTo('/app/demo-app/board'), '/app/demo-app/board');
  } finally {
    if (before) Object.defineProperty(globalThis, 'location', before);
    else delete globalThis.location;
  }
  assert.equal(deepLinkReturnTo('#app/demo-app'), '/#app/demo-app', 'no page, no query');
});

// A sign-in by code never leaves the page: finishLogin writes the remembered
// address back with the shell's own serializer, as before this change.
test('a sign-in by code lands where it did', () => {
  function authAt(address) {
    const { sandbox } = shellAt(address);
    const element = { classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, style: {} };
    Object.assign(sandbox, {
      console, setTimeout() { return 0; }, clearTimeout() {}, history: { replaceState() {} },
      document: {
        addEventListener() {}, getElementById: () => element, querySelector: () => element,
        querySelectorAll: () => [], body: element, documentElement: element,
      },
      addEventListener() {}, localStorage: { getItem() { return null; } },
    });
    sandbox.window = sandbox;
    vm.runInContext(AUTH, sandbox);
    const auth = sandbox.AuthScreens;
    auth.rememberDeepLink(sandbox.App._deepLinkTarget());
    return auth.deepLinkUrl(auth._pendingHash);
  }
  assert.equal(authAt('/app/demo-app/workshop'), '/app/demo-app/workshop');
  assert.equal(authAt('/app/demo-app/full?path=%2Fx'), '/app/demo-app/full?path=%2Fx');
  assert.equal(authAt('/?report=app#app/demo-app'), '/?report=app#app/demo-app');
  assert.equal(authAt('/?demo=1&col=done#app/demo-app/board'), '/?demo=1&col=done#app/demo-app/board');
  assert.equal(authAt('/'), '/');
  const screens = read('public/js/auth-screens.js');
  assert.ok(screens.includes("const target = AuthScreens._pendingHash || '';\n        history.replaceState(null, '', AuthScreens.deepLinkUrl(target));"));
});
