'use strict';

// The shots browsers' sign-in (worker/shots-browser-bootstrap.js): each
// persona signs in in its own context, so the personas go side by side
// instead of one after another, while each persona's two sides keep their
// order in one context.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bootstrap = require('../worker/shots-browser-bootstrap.js');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('eachLimited runs at most `limit` tasks at once and keeps every item', async () => {
  let running = 0;
  let peak = 0;
  const done = [];
  await bootstrap.eachLimited([1, 2, 3, 4, 5], 3, async (item) => {
    running += 1;
    peak = Math.max(peak, running);
    await delay(10);
    running -= 1;
    done.push(item);
  });
  assert.equal(peak, 3);
  assert.deepEqual(done.sort(), [1, 2, 3, 4, 5]);
});

test('eachLimited rejects with the first error only once every started task settled, and starts no more', async () => {
  const started = [];
  let settled = 0;
  const failure = new Error('first');
  await assert.rejects(bootstrap.eachLimited(['a', 'b', 'c', 'd'], 2, async (item) => {
    started.push(item);
    if (item === 'a') { await delay(5); settled += 1; throw failure; }
    await delay(20);
    settled += 1;
    if (item === 'b') throw new Error('second');
  }), (error) => error === failure);
  assert.deepEqual(started, ['a', 'b']);
  assert.equal(settled, 2);
});

test('the personas sign in three at once by default, and the setting is bounded', () => {
  assert.equal(bootstrap.personaConcurrency({}), 3);
  assert.equal(bootstrap.personaConcurrency({ SHOTS_BOOTSTRAP_CONCURRENCY: '1' }), 1);
  assert.equal(bootstrap.personaConcurrency({ SHOTS_BOOTSTRAP_CONCURRENCY: '8' }), 8);
  assert.equal(bootstrap.personaConcurrency({ SHOTS_BOOTSTRAP_CONCURRENCY: '0' }), 3);
  assert.equal(bootstrap.personaConcurrency({ SHOTS_BOOTSTRAP_CONCURRENCY: '99' }), 3);
  assert.equal(bootstrap.personaConcurrency({ SHOTS_BOOTSTRAP_CONCURRENCY: 'x' }), 3);
});

// A context that answers like Playwright's for an app that issues no session
// cookie (a child app): the token-bearing navigation signs it in.
function fakeBrowser(log, { navigateMs = 30 } = {}) {
  return {
    async newContext() {
      return {
        request: { async fetch() { return { status: () => 200, dispose: async () => {} }; },
          async get() { return { status: () => 200, headersArray: () => [], dispose: async () => {} }; } },
        async cookies() { return []; },
        async newPage() {
          let at = null;
          return {
            async goto(url) { at = url; log.push(['start', new URL(url).origin]); await delay(navigateMs); log.push(['end', new URL(url).origin]); },
            url: () => at,
            async evaluate() {},
            async close() {},
          };
        },
        async storageState({ path: target }) { fs.writeFileSync(target, '{}'); },
        async close() {},
      };
    },
  };
}

test('one persona signs in on the before side, then the after side, in one context', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-bootstrap-'));
  try {
    const log = [];
    const origins = ['http://base.test', 'http://head.test'];
    await bootstrap.bootstrapPersona({
      browser: fakeBrowser(log), persona: 'read_only_admin', token: 't', origins, outputDir: dir,
      listedHomeKey: '', warmDemo: false, memberCatalogs: [], progress: {},
    });
    assert.deepEqual(log.map(([kind, origin]) => `${kind} ${origin}`), [
      'start http://base.test', 'end http://base.test', 'start http://head.test', 'end http://head.test',
    ]);
    assert.ok(fs.existsSync(path.join(dir, 'read_only_admin.json')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('three personas sign in side by side, each persona\'s two sides one after the other', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-bootstrap-'));
  try {
    // Every navigation waits until three are open at once: run one after
    // another, the first would never finish (the test's own timeout).
    let open = 0;
    let peak = 0;
    let release;
    const allOpen = new Promise((resolve) => { release = resolve; });
    const perContext = [];
    const browser = {
      async newContext() {
        const context = await fakeBrowser([]).newContext();
        const sides = [];
        perContext.push(sides);
        return { ...context, async newPage() {
          let at = null;
          return {
            async goto(url) {
              at = url;
              sides.push(new URL(url).origin);
              open += 1;
              peak = Math.max(peak, open);
              if (open >= 3) release();
              await allOpen;
              open -= 1;
            },
            url: () => at, async evaluate() {}, async close() {},
          };
        } };
      },
    };
    const origins = ['http://base.test', 'http://head.test'];
    await bootstrap.eachLimited([['read_only_admin', 'a'], ['full_admin', 'b'], ['caught_up_member', 'c']], 3,
      ([persona, token]) => bootstrap.bootstrapPersona({
        browser, persona, token, origins, outputDir: dir, listedHomeKey: '', warmDemo: false, memberCatalogs: [], progress: {},
      }));
    assert.equal(peak, 3, 'the three personas were signing in at the same time');
    for (const sides of perContext) assert.deepEqual(sides, origins, 'before side first, then after, in one context');
    for (const persona of ['read_only_admin', 'full_admin', 'caught_up_member']) {
      assert.ok(fs.existsSync(path.join(dir, `${persona}.json`)));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing persona names itself and the side it failed on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-bootstrap-'));
  try {
    const browser = {
      async newContext() {
        const context = await fakeBrowser([]).newContext();
        return { ...context, async newPage() { return { async goto() { throw new Error('net::ERR_CONNECTION_REFUSED'); }, url: () => '', async close() {} }; } };
      },
    };
    const progress = {};
    await assert.rejects(bootstrap.bootstrapPersona({
      browser, persona: 'full_admin', token: 't', origins: ['http://base.test', 'http://head.test'], outputDir: dir,
      listedHomeKey: '', warmDemo: false, memberCatalogs: [], progress,
    }));
    const event = bootstrap.failureEvent(new Error('net::ERR_CONNECTION_REFUSED'), { ...progress, persona: 'full_admin' });
    assert.equal(event.side, 'base');
    assert.equal(event.failureStage, 'navigate');
    assert.equal(event.errorClass, 'network');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
