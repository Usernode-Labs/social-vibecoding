// A THREAD THAT COULD NOT BE OPENED, ON THE HOST'S SIDE (14 Dec 2026, after
// stage 7 of one thread host).
//
// AppView tells the thread host when the open of its row failed
// (tests/thread-open-failed.test.js), and the host draws "Couldn't open this
// thread" in the page's place, in a Workshop's panel and in All workshop
// threads' column alike (frontend/src/features/thread-host/). This pins:
//
//   - the store: keyed by the host's row, and a host reads only what was
//     said after it opened that row, so a row opened again does not start
//     from its old block (read-failure.ts);
//   - asking again: after 3 s, then every 20 s, at once on coming back
//     online, never while offline or hidden, and not after it stops
//     (askAgainLoop);
//   - the block's words: gone; no answer while online; offline keeps its
//     own (thread-failed.tsx);
//   - the host: the block in the page's place, the page's host hidden, the
//     column's way back and none of its own in the Workshop (thread-host.tsx);
//   - a change known by its number whose read had no answer is not "no such
//     change", and is read again next time (thread-items.tsx).
//
// In Chromium, a read with no answer opening by itself:
// tests/thread-open-retry-browser.test.js.
//
// Run with: node --test tests/thread-read-failure.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const html = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
const FAILURE = 'frontend/src/features/thread-host/read-failure.ts';
const BLOCK = 'frontend/src/features/thread-host/thread-failed.tsx';

test('the store is keyed by the host\'s row, and a host reads only what was said after it opened', () => {
  const m = loadTsx(FAILURE);
  assert.equal(m.threadReadFailure('gov', 14), null);
  m.publishThreadRead('gov', 14, 'offline');
  assert.equal(m.threadReadFailure('gov', 14), 'offline');
  assert.equal(m.threadReadFailure('gov', '14'), 'offline', 'an id as text is the same row');
  assert.equal(m.threadReadFailure('issue', 14), null, 'another kind\'s 14 is another row');
  const opened = m.threadReadStore.get().seq;
  assert.equal(m.threadReadFailure('gov', 14, opened), null, 'opened after it was said: not this open\'s');
  m.publishThreadRead('gov', 14, 'gone');
  assert.equal(m.threadReadFailure('gov', 14, opened), 'gone', 'said after it opened');
  m.publishThreadRead('gov', 14, null);
  assert.equal(m.threadReadFailure('gov', 14), null, 'it opened: no block');
  m.publishThreadRead('gov', 14, 'nonsense');
  assert.equal(m.threadReadFailure('gov', 14), null, 'only gone or offline is a failure');
});

/** A clock and a connection the loop runs on. */
function fakeEnv() {
  const env = {
    t: 0, timers: [], offlineNow: false, hiddenNow: false, listeners: new Set(),
    setTimeout(fn, ms) { const h = { at: env.t + ms, fn, live: true }; env.timers.push(h); return h; },
    clearTimeout(h) { if (h) h.live = false; },
    offline: () => env.offlineNow,
    hidden: () => env.hiddenNow,
    onOfflineChange(fn) { env.listeners.add(fn); return () => env.listeners.delete(fn); },
    advance(ms) {
      const end = env.t + ms;
      for (;;) {
        const due = env.timers.filter((h) => h.live && h.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.live = false;
        env.t = due.at;
        due.fn();
      }
      env.t = end;
    },
    say(offline) { env.offlineNow = offline; for (const fn of [...env.listeners]) fn(offline); },
  };
  return env;
}

test('asking again: after 3 s, then every 20 s; not while offline or hidden; at once back online; never after it stops', () => {
  const m = loadTsx(FAILURE);
  assert.equal(m.FIRST_RETRY_MS, 3000);
  assert.equal(m.RETRY_EVERY_MS, 20000);
  const env = fakeEnv();
  const asked = [];
  const heard = [];
  const stop = m.askAgainLoop(() => asked.push(env.t), env, (off) => heard.push(off));
  env.advance(2999);
  assert.deepEqual(asked, [], 'not before 3 s');
  env.advance(1);
  assert.deepEqual(asked, [3000]);
  env.advance(20000);
  assert.deepEqual(asked, [3000, 23000], 'then every 20 s');
  // Offline: the ticks pass without asking; coming back asks at once.
  env.say(true);
  env.advance(40000);
  assert.deepEqual(asked, [3000, 23000], 'nothing asked while offline');
  env.t += 1234;
  env.say(false);
  assert.deepEqual(asked, [3000, 23000, 64234], 'back online: asked at once');
  assert.deepEqual(heard, [true, false], 'the block hears each change, for its words');
  // Hidden: nobody is looking.
  env.hiddenNow = true;
  env.advance(20000);
  assert.equal(asked.length, 3, 'nothing asked while the tab is hidden');
  env.hiddenNow = false;
  env.advance(20000);
  assert.equal(asked.length, 4, 'asked again once it is seen');
  stop();
  env.advance(100000);
  env.say(false);
  assert.equal(asked.length, 4, 'stopped: the thread opened, was closed, or another took its place');
  assert.equal(env.listeners.size, 0, 'and it stopped listening');
});

test('the block says what happened: gone, no answer while online, and offline in its own words', () => {
  const back = { label: message('agent:sidePanel.thread.failed.back'), onBack() {} };
  const title = html(message('agent:sidePanel.thread.failed.title'));
  const gone = renderComponent(BLOCK, 'ThreadFailed', { failure: 'gone', onRetry() {}, back, className: 'thread-host-failed' });
  assert.match(gone, /class="thread-host-failed" data-thread-failed="gone"/);
  assert.ok(gone.includes(title));
  assert.ok(gone.includes(html(message('agent:sidePanel.thread.failed.gone'))));
  assert.match(gone, /data-thread-failed-back=""/, 'gone: the way back');
  assert.doesNotMatch(gone, /data-thread-failed-retry/, 'nothing to try again when it is not there');
  const goneHere = renderComponent(BLOCK, 'ThreadFailed', { failure: 'gone', onRetry() {}, className: 'thread-host-failed' });
  assert.doesNotMatch(goneHere, /<button/, 'a view with its own way back (the Workshop\'s ✕, its list) draws no button');

  const noAnswer = renderComponent(BLOCK, 'ThreadFailed', { failure: 'offline', onRetry() {}, back, className: 'thread-host-failed' });
  assert.ok(noAnswer.includes(html(message('agent:sidePanel.thread.failed.noAnswer'))), 'online: Homeroom did not answer, and it opens when it does');
  assert.match(noAnswer, /data-thread-failed-retry=""/, 'Try again');
  assert.ok(noAnswer.indexOf('data-thread-failed-retry') < noAnswer.indexOf('data-thread-failed-back'), 'Try again first, the way back under it');
  const workshop = renderComponent(BLOCK, 'ThreadFailed', { failure: 'offline', onRetry() {}, className: 'thread-host-failed' });
  assert.match(workshop, /data-thread-failed-retry=""/);
  assert.doesNotMatch(workshop, /data-thread-failed-back/);

  globalThis.window = { Offline: { isOffline: () => true } };
  try {
    const offline = renderComponent(BLOCK, 'ThreadFailed', { failure: 'offline', onRetry() {}, className: 'thread-host-failed' });
    assert.ok(offline.includes(html(message('agent:sidePanel.thread.failed.offline'))), 'offline keeps its own words');
    assert.ok(!offline.includes(html(message('agent:sidePanel.thread.failed.noAnswer'))));
  } finally {
    delete globalThis.window;
  }
  assert.equal(message('agent:sidePanel.thread.failed.noAnswer'), 'Homeroom didn\'t answer in time. It will open here when it does.');
});

test('the host draws the block in the page\'s place, the page\'s host hidden, and asks again through the same open', () => {
  const host = read('frontend/src/features/thread-host/thread-host.tsx');
  assert.match(host, /const failure = useThreadReadFailure\(item\.kind, item\.id\);/);
  assert.match(host, /\{failure \? <ThreadFailed className="thread-host-failed" failure=\{failure\} onRetry=\{askAgain\} back=\{back\} \/> : null\}/);
  assert.match(host, /id="dev-topic-thread" className=\{pageClassName\} hidden=\{!!failure\}/, 'the page\'s host stays, hidden, for the open that answers');
  assert.match(host, /const askAgain = \(\) => \{ void callAppView\('openTopicInPanel', item\.kind, item\.id, projectRef\.current \|\| null\); \};/);
  // The column gives its way back; the Workshop's panel has its own.
  assert.match(read('frontend/src/features/side-panel/column-thread.tsx'), /onClose=\{close\}\s*back=\{\{ label: t\('agent:sidePanel\.thread\.failed\.back'\), onBack: close \}\}/);
  assert.doesNotMatch(read('frontend/src/features/dev-board/workshop/side-panel.tsx'), /back=/);
  // AppView reaches the store through the devBoard bridge, which flushes it
  // so the host is shown before the page is mounted into it.
  const mount = read('frontend/src/features/dev-board/mount.ts');
  assert.match(mount, /threadReadStore\.setFlush\(flushSync\);/);
  assert.match(mount, /\n {2}publishThreadRead,\n/);
  const css = read('public/css/app.css');
  assert.match(css, /\.dev-ws-side-body > \.thread-host-failed \{[^}]*justify-content: center;/);
  assert.match(css, /\.dev-ws-side-body > #dev-topic-thread\[hidden\] \{ display: none; \}/);
});

test('a change known by its number whose read had no answer is not "no such change", and is read again', async () => {
  const previousWindow = global.window;
  const previousFetch = global.fetch;
  const calls = [];
  let answer = () => Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
  global.window = { addEventListener() {}, removeEventListener() {}, AppView: { _demoQS: () => '' } };
  global.fetch = (url) => { calls.push(String(url)); return answer(); };
  try {
    const { prefetchChangePage, changePageUnanswered } = loadTsx('frontend/src/features/dev-board/topic/thread-items.tsx');
    assert.equal(await prefetchChangePage('demo', 42), null);
    assert.equal(changePageUnanswered('demo', 42), true, 'a server error is no answer');
    assert.equal(await prefetchChangePage('demo', 42), null);
    assert.equal(calls.length, 2, 'not kept: asked again at once');
    answer = () => Promise.reject(new TypeError('Load failed'));
    await prefetchChangePage('demo', 42);
    assert.equal(changePageUnanswered('demo', 42), true, 'a read that threw is no answer');
    answer = () => Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    assert.equal(await prefetchChangePage('demo', 42), null);
    assert.equal(changePageUnanswered('demo', 42), false, 'a 404 answered: no change has that number');
    assert.equal(changePageUnanswered('demo', 43), false);
  } finally {
    global.fetch = previousFetch;
    if (previousWindow === undefined) delete global.window;
    else global.window = previousWindow;
  }
});
