'use strict';

// The Meta ad pixel (#7872): frontend/src/lib/meta-ad-pixel.ts.
//
// The Data rules forbid pixels, the shell included, with one exception for
// Homeroom's own Meta ads (src/prompts/app-conventions.md). These tests hold
// the exception to its limits: only a visit tagged utm_source=meta…, only on
// app.onhomeroom.com, only a landing PageView and one CompleteRegistration,
// only the utm tags and Meta's click id, as image requests, and nothing at
// all under Global Privacy Control or Do Not Track.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');

const MODULE = 'frontend/src/lib/meta-ad-pixel.ts';
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const pixel = loadTsx(MODULE);

const NOW = Date.parse('2026-12-18T15:00:00Z');
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const AD = 'https://app.onhomeroom.com/communities?utm_source=meta-clubs&utm_medium=paid_social&utm_campaign=r1-yellow&fbclid=IwAR0abc_DEF-1';

// A page as the module reads it: its address, its privacy signals, its
// localStorage, and an Image that records each request instead of sending it.
function page(href, { gpc, dnt, store = new Map(), brokenStorage = false } = {}) {
  const sent = [];
  class Img {
    constructor(width, height) { this.width = width; this.height = height; this.referrerPolicy = ''; }
    set src(value) { sent.push({ url: new URL(value), referrerPolicy: this.referrerPolicy, width: this.width }); }
  }
  const storage = brokenStorage
    ? { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } }
    : {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: (key) => { store.delete(key); },
    };
  const win = {
    location: { href, hostname: new URL(href).hostname },
    navigator: { globalPrivacyControl: gpc, doNotTrack: dnt },
    localStorage: storage,
    Image: Img,
  };
  return { win, sent, store };
}

const params = (entry) => Object.fromEntries(entry.url.searchParams);
const visitIn = (store) => JSON.parse(store.get(pixel.VISIT_KEY));

test('a Meta ad landing sends one PageView, with only the tags and the click id, and keeps the visit', () => {
  const { win, sent, store } = page(`${AD}&email=someone%40example.com&token=abc&ref=friend`);
  assert.equal(pixel.noteMetaAdLanding(win, NOW), true);
  assert.equal(sent.length, 1);
  const [view] = sent;
  assert.equal(`${view.url.origin}${view.url.pathname}`, 'https://www.facebook.com/tr');
  assert.deepEqual(params(view), {
    id: '1871008037427016',
    ev: 'PageView',
    dl: 'https://app.onhomeroom.com/communities?utm_source=meta-clubs&utm_medium=paid_social&utm_campaign=r1-yellow&fbclid=IwAR0abc_DEF-1',
    fbc: `fb.1.${NOW}.IwAR0abc_DEF-1`,
  });
  assert.doesNotMatch(view.url.href, /email|someone|token|ref=friend/, 'nothing but the tags leaves the page');
  assert.equal(view.referrerPolicy, 'no-referrer');
  assert.equal(view.width, 1);
  assert.deepEqual(visitIn(store), { at: NOW, fbc: `fb.1.${NOW}.IwAR0abc_DEF-1`, done: false });
});

test('an ad landing with no click id sends no fbc, and an app page keeps its path', () => {
  const { win, sent } = page('https://app.onhomeroom.com/app/community-tier-lists?utm_source=meta-games&utm_medium=paid_social');
  assert.equal(pixel.noteMetaAdLanding(win, NOW), true);
  assert.deepEqual(params(sent[0]), {
    id: '1871008037427016',
    ev: 'PageView',
    dl: 'https://app.onhomeroom.com/app/community-tier-lists?utm_source=meta-games&utm_medium=paid_social',
  });
});

test('nothing is sent or kept for any other visit, page or host', () => {
  const others = [
    'https://app.onhomeroom.com/',
    'https://app.onhomeroom.com/communities',
    'https://app.onhomeroom.com/?utm_source=google&utm_medium=cpc',
    'https://app.onhomeroom.com/?utm_source=metaverse-weekly',
    // A link shared on Facebook carries fbclid, but it is not one of our ads.
    'https://app.onhomeroom.com/?fbclid=IwAR0abc',
    // A staging copy, a preview, a self-hosted server, a checkout.
    'https://usernode-2d5619-staging.onhomeroom.com/communities?utm_source=meta-clubs',
    'https://onhomeroom.app/communities?utm_source=meta-clubs',
    'http://localhost:3000/communities?utm_source=meta-clubs',
  ];
  for (const href of others) {
    const { win, sent, store } = page(href);
    assert.equal(pixel.noteMetaAdLanding(win, NOW), false, href);
    assert.equal(sent.length, 0, href);
    assert.equal(store.size, 0, href);
  }
  assert.equal(pixel.metaAdArrival('not a url'), null);
});

test('Global Privacy Control or Do Not Track: nothing sent, and a kept visit is forgotten', () => {
  for (const signal of [{ gpc: true }, { dnt: '1' }]) {
    const store = new Map([[pixel.VISIT_KEY, JSON.stringify({ at: NOW - MIN, fbc: null, done: false })]]);
    const { win, sent } = page(AD, { ...signal, store });
    assert.equal(pixel.noteMetaAdLanding(win, NOW), false);
    assert.equal(sent.length, 0);
    assert.equal(store.has(pixel.VISIT_KEY), false);
  }
  const { win, sent } = page(AD);
  win.doNotTrack = '1';
  assert.equal(pixel.noteMetaAdLanding(win, NOW), false);
  assert.equal(sent.length, 0);
});

test('an account made after the ad visit sends CompleteRegistration once, and a reload does not count it again', () => {
  const { win, sent, store } = page(AD);
  pixel.noteMetaAdLanding(win, NOW);
  const user = { id: 987123, username: 'newcomer', createdAt: new Date(NOW + 10 * MIN).toISOString() };
  assert.equal(pixel.noteMetaAdJoin(user, win, NOW + 11 * MIN), true);
  assert.equal(sent.length, 2);
  assert.deepEqual(params(sent[1]), {
    id: '1871008037427016',
    ev: 'CompleteRegistration',
    dl: 'https://app.onhomeroom.com/',
    fbc: `fb.1.${NOW}.IwAR0abc_DEF-1`,
  });
  assert.doesNotMatch(sent[1].url.href, /987123|newcomer/, 'no account detail is sent');

  assert.equal(pixel.noteMetaAdJoin(user, win, NOW + 12 * MIN), false, 'once');
  // The tagged address can still be in the bar after signing up: its reload
  // is a page view, never a second join.
  assert.equal(pixel.noteMetaAdLanding(win, NOW + 20 * MIN), true);
  assert.equal(visitIn(store).at, NOW, 'the first arrival dates the visit');
  assert.equal(pixel.noteMetaAdJoin(user, win, NOW + 21 * MIN), false);
  assert.equal(sent.filter((entry) => params(entry).ev === 'CompleteRegistration').length, 1);
});

test('an account made before the visit is a sign-in, not a join, within the clock allowance', () => {
  const late = page(AD);
  pixel.noteMetaAdLanding(late.win, NOW);
  // The browser's clock and the server's may disagree by a little.
  assert.equal(pixel.noteMetaAdJoin({ createdAt: new Date(NOW - 30 * MIN).toISOString() }, late.win, NOW), true);

  const member = page(AD);
  pixel.noteMetaAdLanding(member.win, NOW);
  assert.equal(pixel.noteMetaAdJoin({ createdAt: new Date(NOW - 2 * DAY).toISOString() }, member.win, NOW), false);
  assert.equal(visitIn(member.store).done, true, 'settled');
  assert.equal(pixel.noteMetaAdJoin({ createdAt: new Date(NOW + MIN).toISOString() }, member.win, NOW + 2 * MIN), false);
  assert.equal(member.sent.length, 1, 'the landing view only');
});

test('a session without createdAt waits for the server\'s answer rather than settling the visit', () => {
  const { win, sent } = page(AD);
  pixel.noteMetaAdLanding(win, NOW);
  assert.equal(pixel.noteMetaAdJoin({ id: 1 }, win, NOW + MIN), false);
  assert.equal(pixel.noteMetaAdJoin(null, win, NOW + MIN), false);
  assert.equal(pixel.noteMetaAdJoin({ createdAt: new Date(NOW + MIN).toISOString() }, win, NOW + 2 * MIN), true);
  assert.equal(sent.length, 2);
});

test('no join for somebody who objected, a privacy signal turned on since, an expired visit, or another host', () => {
  const created = { createdAt: new Date(NOW + MIN).toISOString() };

  const objected = page(AD);
  pixel.noteMetaAdLanding(objected.win, NOW);
  assert.equal(pixel.noteMetaAdJoin({ ...created, uiTelemetryEligible: false }, objected.win, NOW + MIN), false);
  assert.equal(objected.sent.length, 1);

  const signal = page(AD);
  pixel.noteMetaAdLanding(signal.win, NOW);
  signal.win.navigator.globalPrivacyControl = true;
  assert.equal(pixel.noteMetaAdJoin(created, signal.win, NOW + MIN), false);
  assert.equal(signal.sent.length, 1);

  const old = page(AD);
  pixel.noteMetaAdLanding(old.win, NOW);
  const later = { createdAt: new Date(NOW + 8 * DAY).toISOString() };
  assert.equal(pixel.noteMetaAdJoin(later, old.win, NOW + 8 * DAY), false);
  assert.equal(old.store.has(pixel.VISIT_KEY), false, 'an expired visit is removed');

  const none = page('https://app.onhomeroom.com/');
  assert.equal(pixel.noteMetaAdJoin(created, none.win, NOW), false, 'no visit, no join');

  const staging = page('https://usernode-2d5619-staging.onhomeroom.com/');
  staging.store.set(pixel.VISIT_KEY, JSON.stringify({ at: NOW, fbc: null, done: false }));
  assert.equal(pixel.noteMetaAdJoin(created, staging.win, NOW + MIN), false);
  assert.equal(staging.sent.length, 0);
});

test('it never throws: storage refused, no Image, no window', () => {
  const refused = page(AD, { brokenStorage: true });
  assert.equal(pixel.noteMetaAdLanding(refused.win, NOW), true, 'the landing view still goes');
  assert.equal(pixel.noteMetaAdJoin({ createdAt: new Date(NOW).toISOString() }, refused.win, NOW), false);

  const noImage = page(AD);
  delete noImage.win.Image;
  assert.doesNotThrow(() => pixel.noteMetaAdLanding(noImage.win, NOW));

  assert.equal(pixel.noteMetaAdLanding(null, NOW), false);
  assert.equal(pixel.noteMetaAdJoin({ createdAt: 'x' }, null, NOW), false);
});

test('installMetaAdPixel sends the landing at boot and the join on a verified sv:session', () => {
  const { win, sent } = page(AD);
  const listeners = {};
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = win;
  globalThis.document = { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); } };
  try {
    pixel.installMetaAdPixel();
    assert.equal(sent.length, 1);
    assert.equal(params(sent[0]).ev, 'PageView');
    assert.equal(listeners['sv:session'].length, 1);
    const user = { createdAt: new Date(Date.now() + MIN).toISOString() };
    // A session painted from the offline snapshot is not the server's answer.
    listeners['sv:session'][0]({ detail: { user, verifiedSession: false } });
    assert.equal(sent.length, 1);
    listeners['sv:session'][0]({ detail: { user, verifiedSession: true } });
    assert.equal(sent.length, 2);
    assert.equal(params(sent[1]).ev, 'CompleteRegistration');
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

test('the shell wires it first, /api/auth/me says when the account was made, and no Meta script ships', () => {
  const main = read('frontend/src/main.tsx');
  assert.match(main, /import \{ installMetaAdPixel \} from '\.\/lib\/meta-ad-pixel';/);
  const install = main.indexOf("bootStep('installMetaAdPixel', () => installMetaAdPixel());");
  assert.ok(install > 0, 'wrapped in a boot step');
  assert.ok(install < main.indexOf("bootStep('registerServiceWorker'"), 'before anything else reads or rewrites the address');

  const auth = read('src/routes/auth.js');
  assert.match(auth, /`SELECT u\.usernode_pubkey,\n {16}u\.created_at,\n/);
  assert.match(auth, /createdAt = rows\[0\]\?\.created_at \? new Date\(rows\[0\]\.created_at\)\.toISOString\(\) : null;/);
  assert.match(auth, /\n {8}createdAt,\n/);

  // Image requests only: Meta's script (fbevents.js) is loaded by nothing.
  const shellSources = ['frontend/src', 'public/js'].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true })
    .filter((file) => /\.(?:[cm]?js|tsx?|html)$/.test(file))
    .map((file) => path.join(dir, file)));
  for (const file of shellSources) {
    const text = read(file);
    assert.doesNotMatch(text, /connect\.facebook\.net|fbevents|fbq\(/, `${file} loads no Meta script`);
    if (file !== path.normalize(MODULE)) {
      assert.doesNotMatch(text, /facebook\.com\/tr\b/, `${file}: the pixel is sent from ${MODULE} alone`);
    }
  }
});

test('the Data rules name the exception and its limits, and the Privacy Notice draft discloses it', () => {
  const rules = read('src/prompts/app-conventions.md');
  const section = rules.slice(rules.indexOf('## Data rules: what no app may collect or load'));
  assert.match(section, /\*\*One exception, for the platform shell alone: Homeroom's own Meta ads\s+\(#7872\)\.\*\*/);
  assert.match(section, /`frontend\/src\/lib\/meta-ad-pixel\.ts`/);
  assert.match(section, /Global Privacy Control or Do Not Track/);
  assert.match(section, /no app built on Homeroom\s+may add a pixel/);

  const notice = read('docs/legal/privacy-notice-v1.1.md');
  assert.match(notice, /- \*\*Meta Pixel\*\* \*\*\(Meta ads\)\*\*: /);
  assert.match(notice, /Global Privacy Control or Do Not Track signal/);
  assert.match(notice, /We send no name, email address, username or other details of your account\./);
});
