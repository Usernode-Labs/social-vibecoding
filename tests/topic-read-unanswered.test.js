'use strict';

// The native-offline third follow-up (19 Nov 2026 retest of #6862 on
// production, the iPhone app through a 600 ms / 500 kbps proxy): request
// 6809 opened on the slow link dropped the reader on the Workshop. Its read
// ran out read-timeout's 15 s, `_fetchIssueByNumber` answered null as it
// does for a 404, and the topic page's miss branch, which spared only an
// offline shell, fell back to the board. A read with no answer at all (it
// threw, timed out, or the server failed) is now told apart from "no such
// item", and the page waits and asks again instead.
//
// The full page's wait went with that page in stage 6 of one thread host
// (13 Dec 2026), with its words; the reads below still tell no answer apart
// from a miss, for a caller that asks. Since 14 Dec 2026 the panel's open
// asks, and its thread host says it could not open the thread and asks
// again by itself (tests/thread-open-failed.test.js).
//
// Same vm harness as closed-issue-topic.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');

const { message } = require('./lib/platform-i18n');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');

function makeAppView({ fetchImpl, offline = false } = {}) {
  const toasts = [];
  const timers = [];
  const sandbox = {
    console,
    URLSearchParams,
    location: { search: '' },
    App: { user: { id: 1, username: 'me' }, currentApp: 'demo', switchTab() {} },
    Kudos: { renderButton: () => '' },
    PlatformUI: { toast: (text) => toasts.push(text) },
    document: {
      getElementById: (id) => (id === 'dev-topic-thread' ? {} : null),
      querySelector: () => null,
      querySelectorAll: () => ({ forEach() {} }),
      addEventListener() {},
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
      body: { appendChild() {} },
    },
    fetch: fetchImpl,
    requestAnimationFrame: (fn) => fn(),
    alert() {},
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    setInterval, clearInterval,
    addEventListener() {},
    removeEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
  };
  if (offline) sandbox.Offline = { isOffline: () => true };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView.appData = { slug: 'demo' };
  AppView._ghIssues = [];
  AppView._govProposals = [];
  return { AppView, sandbox, toasts, timers };
}

const answer = (status, body = {}) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const fails = async () => { throw new TypeError('Load failed'); };

test('a request read with no answer says so; a 404 is a miss as before', async () => {
  for (const [label, impl, unanswered] of [
    ['404', answer(404, { error: 'Issue not found' }), undefined],
    ['503', answer(503), true],
    ['500', answer(500), true],
    ['a read that threw (offline, or read-timeout giving up)', fails, true],
  ]) {
    const { AppView } = makeAppView({ fetchImpl: impl });
    const outcome = {};
    assert.equal(await AppView._fetchIssueByNumber(6809, outcome), null, label);
    assert.equal(outcome.unanswered, unanswered, label);
  }
  // Callers that pass no outcome still get null, as they always did.
  const { AppView } = makeAppView({ fetchImpl: fails });
  assert.equal(await AppView._fetchIssueByNumber(6809), null);
});

test('both callers of one shared request read hear that it had no answer', async () => {
  let release;
  const { AppView } = makeAppView({ fetchImpl: () => new Promise((_, reject) => { release = reject; }) });
  const a = {};
  const b = {};
  const first = AppView._fetchIssueByNumber(6809, a);
  const second = AppView._fetchIssueByNumber(6809, b);
  release(new TypeError('Load failed'));
  assert.deepEqual(await Promise.all([first, second]), [null, null]);
  assert.equal(a.unanswered, true);
  assert.equal(b.unanswered, true, 'the caller that joined the running read is told too');
});

test('a change\'s and a group decision\'s reads tell no answer apart from a miss', async () => {
  for (const read of ['_fetchProposalById', '_fetchGovProposalById']) {
    for (const [label, impl, unanswered] of [
      ['404', answer(404), undefined],
      ['403', answer(403), undefined],
      ['502', answer(502), true],
      ['threw', fails, true],
    ]) {
      const { AppView } = makeAppView({ fetchImpl: impl });
      const outcome = {};
      assert.equal(await AppView[read](14047, outcome), null, `${read} ${label}`);
      assert.equal(outcome.unanswered, unanswered, `${read} ${label}`);
    }
  }
});

test('the full page\'s wait on an unanswered read is gone with it (stage 6)', () => {
  assert.doesNotMatch(SRC, /ITEM_UNANSWERED|_noAnswerNow|_fetchTopicItem/);
  assert.throws(() => message('changes:page.slowToAnswer'));
});
