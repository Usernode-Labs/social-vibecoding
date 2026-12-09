'use strict';

// The shots' deterministic first pass (worker/shots-replay.js): which steps
// it reads, which changes it takes, and a whole pass over fake copies, so a
// change is shot only when every step and expected word holds, and is left
// to the model otherwise. Plus its wiring: the switch, the runner, the
// bridge's brief and the run's trace.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const replayer = require('../worker/shots-replay');
const orchestrator = require('../src/services/shots-orchestrator');
const shotsReplay = require('../src/services/shots-replay');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('reads only the plain step shapes', () => {
  const { parseStep } = replayer;
  assert.deepEqual(parseStep('Open Members'), { action: 'click', name: 'Members' });
  assert.deepEqual(parseStep('Click the "Save changes" button.'), { action: 'click', name: 'Save changes', role: 'button' });
  assert.deepEqual(parseStep('Tap the Settings tab'), { action: 'click', name: 'Settings', role: 'tab' });
  assert.deepEqual(parseStep('Open the Members link'), { action: 'click', name: 'Members', role: 'link' });
  assert.deepEqual(parseStep('Go to /app/demo/workshop'), { action: 'goto', path: '/app/demo/workshop' });
  assert.deepEqual(parseStep('Type "hello" into the Message field'), { action: 'fill', value: 'hello', field: 'Message' });
  assert.deepEqual(parseStep('Type ma'), { action: 'type', value: 'ma' });
  assert.deepEqual(parseStep('Press Enter'), { action: 'key', key: 'Enter' });
  assert.deepEqual(parseStep('Press Esc'), { action: 'key', key: 'Escape' });
  assert.deepEqual(parseStep('Wait for "Saved" to appear'), { action: 'wait', text: 'Saved' });
  assert.deepEqual(parseStep('Scroll to Recently live'), { action: 'scroll', text: 'Recently live' });
  assert.deepEqual(parseStep('Look at the header'), { action: 'look', text: 'header' });
  // Words that place a thing, or say more than a name, are not read.
  for (const step of [
    'Click Save in the dialog',
    'Open the ⋯ menu on the first row',
    'Click Approve, then Confirm',
    'Sign in as the admin',
    'Drag the card to Done',
    'Check the Remember me box',
    'Hover the avatar',
    'Look at the status on the first row',
    '',
  ]) assert.equal(parseStep(step), null, step);
  // A quoted name is taken whole, whatever its words.
  assert.deepEqual(parseStep('Click "Add to home screen"'), { action: 'click', name: 'Add to home screen' });
});

test('takes a change only when it can tell it arrived', () => {
  const story = (intent, extra = {}) => ({ id: 'c', persona: 'member', viewports: [], ...extra,
    intent: { startPath: '/x', steps: ['Open Members'], hints: { expectText: ['Members'] }, ...intent } });
  const { planStory } = replayer;
  assert.equal(planStory(story({})).ok, true);
  assert.deepEqual(planStory(story({ hints: {} })), { ok: false, reason: 'no_expect_text' });
  assert.deepEqual(planStory(story({ animation: 'motion' })), { ok: false, reason: 'motion' });
  assert.deepEqual(planStory(story({ controlledFailurePath: '/api/x' })), { ok: false, reason: 'controlled' });
  assert.deepEqual(planStory(story({ controlledReply: { path: '/api/x' } })), { ok: false, reason: 'controlled' });
  assert.deepEqual(planStory(story({ hints: { setup: 'make one', expectText: ['x'] } })), { ok: false, reason: 'setup' });
  assert.deepEqual(planStory(story({ baseState: 'not_present' })), { ok: false, reason: 'not_present' });
  assert.deepEqual(planStory(story({ steps: ['Drag the card to Done'] })), { ok: false, reason: 'step_unread' });
  assert.deepEqual(planStory(story({}), { deviceDensity: true }), { ok: false, reason: 'density' });
  assert.deepEqual(planStory(story({}), { statePersonas: ['guest'] }), { ok: false, reason: 'persona' });
});

test('adds a query parameter before the hash', () => {
  assert.equal(replayer.withQuery('/a#b', 'theme', 'dark'), '/a?theme=dark#b');
  assert.equal(replayer.withQuery('/a?x=1', 'un-now', '2026-10-08T18:00:00.000Z'), '/a?x=1&un-now=2026-10-08T18%3A00%3A00.000Z');
  assert.equal(replayer.proxyFor('member', 'http://127.0.0.1:17891', { member: 17892 }), 'http://127.0.0.1:17892');
  assert.equal(replayer.proxyFor('invited_member', 'http://127.0.0.1:17891', { member: 17892 }), 'http://127.0.0.1:17891');
});

// ── A whole pass over fake copies ──────────────────────────────────────

// A page that knows a few elements per side and path. An element is
// { role, name, text, href? } and is visible when listed for the page's
// current path; clicking one with `href` moves the page there.
function fakePlaywright(sites) {
  const launched = { contexts: 0, closed: false };
  const match = (matcher, value) => (matcher instanceof RegExp ? matcher.test(value || '') : String(value || '').toLowerCase().includes(String(matcher).toLowerCase()));
  function makeLocator(page, pick) {
    const all = () => pick(page.elements());
    const one = (element) => ({
      isVisible: async () => true,
      click: async () => { if (element.href) page.go(element.href); },
      fill: async () => {},
      scrollIntoViewIfNeeded: async () => {},
      screenshot: async () => Buffer.from(`element:${page.origin}:${element.name}`),
      evaluate: async () => ({ view: [0, 0, 100, 40], page: [0, 0, 100, 40] }),
    });
    return {
      count: async () => all().length,
      nth: (i) => one(all()[i]),
      or: (other) => makeLocator(page, (els) => [...new Set([...pick(els), ...other._pick(els)])]),
      _pick: pick,
    };
  }
  function makePage(context) {
    const page = {
      origin: null, path: null,
      elements: () => (sites[page.origin]?.[page.path] || []),
      go(href) { const u = new URL(href, page.origin || 'http://x'); page.origin = u.origin; page.path = u.pathname; },
      goto: async (href) => { page.go(href); return { status: () => (sites[page.origin]?.[page.path] ? 200 : 404) }; },
      url: () => `${page.origin}${page.path}`,
      waitForLoadState: async () => {},
      evaluate: async () => true,
      emulateMedia: async ({ colorScheme }) => { page.dark = colorScheme === 'dark'; },
      screenshot: async () => Buffer.from(`screen:${page.origin}:${page.path}:${page.dark ? 'dark' : 'light'}:${context.width}`),
      keyboard: { press: async () => {}, type: async () => {} },
      getByRole: (role, { name } = {}) => makeLocator(page, (els) => els.filter((e) => e.role === role && match(name, e.name))),
      getByLabel: (name) => makeLocator(page, (els) => els.filter((e) => e.label && match(name, e.label))),
      getByPlaceholder: (name) => makeLocator(page, (els) => els.filter((e) => e.placeholder && match(name, e.placeholder))),
      getByText: (text) => makeLocator(page, (els) => els.filter((e) => match(text, e.text || e.name))),
      getByTestId: (id) => makeLocator(page, (els) => els.filter((e) => e.testId === id)),
      locator: () => makeLocator(page, () => []),
    };
    return page;
  }
  return {
    launched,
    devices: { 'iPhone 15': { isMobile: true, deviceScaleFactor: 3 } },
    chromium: {
      launch: async () => ({
        newContext: async (options) => {
          launched.contexts += 1;
          const context = { width: options.viewport.width };
          return { addInitScript: async () => {}, newPage: async () => makePage(context), close: async () => {} };
        },
        close: async () => { launched.closed = true; },
      }),
    },
  };
}

function fakeControl(context, { answer = () => ({ saved: true }) } = {}) {
  const saved = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/context')) return { ok: true, status: 200, json: async () => ({ ok: true, context }) };
    const q = Object.fromEntries(u.searchParams);
    saved.push({ ...q, body: String(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: answer(q, String(init.body)) }) };
  };
  return { saved, fetchImpl };
}

function envFor(stateDir, personas = ['member']) {
  for (const persona of personas) fs.writeFileSync(path.join(stateDir, `${persona}.json`), '{}');
  return {
    PLATFORM_URL: 'http://platform.test',
    SHOTS_RUN_ID: 'a'.repeat(32),
    SHOTS_JWT: 'token',
    SHOTS_BROWSER_STATE_DIR: stateDir,
    SHOTS_PROXY_SERVER: 'http://127.0.0.1:17891',
    SHOTS_PROXY_PERSONA_PORTS: '{"member":17892}',
    SHOTS_REPLAY_STEP_WAIT_MS: '300',
  };
}

const BEFORE = 'http://before.test';
const AFTER = 'http://after.test';

function brief(stories, extra = {}) {
  return {
    declaredChanges: stories,
    origins: { base: BEFORE, head: AFTER },
    screenBrowsers: Object.fromEntries(stories.map((s) => [s.id, Object.fromEntries(s.viewports.map((v) => [v.name, 'browser_member']))])),
    darkMode: { param: 'theme', value: 'dark' },
    ...extra,
  };
}

const membersStory = {
  id: 'members',
  claim: 'Members shows a count',
  persona: 'member',
  viewports: [{ name: 'desktop', width: 1280, height: 800 }],
  intent: {
    startPath: '/home', steps: ['Open Members'], checkpoint: 'x', focus: 'x',
    hints: { expectText: ['3 members'], focusTarget: { by: 'testId', value: 'count' } },
  },
};

const sites = {
  [BEFORE]: {
    '/home': [{ role: 'button', name: 'Members', href: '/members' }],
    '/members': [{ role: 'heading', name: 'Members' }, { testId: 'count', name: 'count', text: 'Members' }],
  },
  [AFTER]: {
    '/home': [{ role: 'button', name: 'Members', href: '/members' }],
    '/members': [{ role: 'heading', name: 'Members' }, { testId: 'count', name: 'count', text: '3 members' }],
  },
};

test('a pass shoots a change whose steps and words hold, before first', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pw = fakePlaywright(sites);
  const control = fakeControl(brief([membersStory]));
  const out = await replayer.replay({ env: envFor(dir), playwright: pw, fetchImpl: control.fetchImpl });
  assert.deepEqual(out.done, ['members']);
  assert.deepEqual(out.reasons, {});
  assert.equal(pw.launched.closed, true);
  const order = control.saved.map((s) => `${s.side}:${s.kind}:${s.theme || 'light'}`);
  assert.deepEqual(order, [
    'before:screen:light', 'after:screen:light', 'before:element:light', 'after:element:light',
    'before:screen:dark', 'after:screen:dark',
  ]);
  assert.ok(control.saved.every((s) => s.change === 'members' && s.screen === 'desktop' && s.showsPrivate === '1'));
  assert.equal(control.saved[2].focus, '0,0,100,40');
  assert.match(control.saved[0].body, /^screen:http:\/\/before\.test:\/members:light/);
  assert.match(control.saved[1].body, /^screen:http:\/\/after\.test:\/members:light/);
});

test('a pass leaves to the model a change it cannot be sure of', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = envFor(dir);
  const run = async (story, opts = {}) => {
    const control = fakeControl(brief([story]), opts);
    const out = await replayer.replay({ env, playwright: fakePlaywright(opts.sites || sites), fetchImpl: control.fetchImpl });
    return { out, control };
  };
  // The expected words are not on the after side.
  let { out } = await run({ ...membersStory, intent: { ...membersStory.intent, hints: { expectText: ['5 members'] } } });
  assert.deepEqual(out.done, []);
  assert.deepEqual(out.reasons, { expect_missing: 1 });
  // A step names nothing on screen.
  ({ out } = await run({ ...membersStory, intent: { ...membersStory.intent, steps: ['Open Invites'] } }));
  assert.deepEqual(out.reasons, { step_failed: 1 });
  // Two controls answer to the name.
  const twice = JSON.parse(JSON.stringify(sites));
  twice[AFTER]['/home'].push({ role: 'link', name: 'Members', href: '/members' });
  twice[BEFORE]['/home'].push({ role: 'link', name: 'Members', href: '/members' });
  ({ out } = await run(membersStory, { sites: twice }));
  assert.deepEqual(out.reasons, { step_failed: 1 });
  // The two sides end on different pages.
  const elsewhere = JSON.parse(JSON.stringify(sites));
  elsewhere[BEFORE]['/home'][0].href = '/sign-in';
  elsewhere[BEFORE]['/sign-in'] = [];
  ({ out } = await run(membersStory, { sites: elsewhere }));
  assert.deepEqual(out.reasons, { path_differs: 1 });
  // Homeroom says the two sides are the same image.
  ({ out } = await run(membersStory, { answer: (q) => (q.side === 'after' ? { saved: true, sameAsOtherSide: true } : { saved: true }) }));
  assert.deepEqual(out.reasons, { same_both_sides: 1 });
  // A step it does not read: nothing is opened at all.
  const pw = fakePlaywright(sites);
  const control = fakeControl(brief([{ ...membersStory, intent: { ...membersStory.intent, steps: ['Drag the card to Done'] } }]));
  out = await replayer.replay({ env, playwright: pw, fetchImpl: control.fetchImpl });
  assert.deepEqual(out.reasons, { step_unread: 1 });
  assert.equal(pw.launched.contexts, 0);
  assert.equal(control.saved.length, 0);
});

test('a page that ignores the system mode gets its dark shot by the parameter', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let darkTries = 0;
  const control = fakeControl(brief([membersStory]), {
    answer: (q) => {
      if (q.theme !== 'dark') return { saved: true };
      darkTries += 1;
      // Both in-place dark shots come out the same as light.
      return darkTries <= 2 ? { saved: false, sameAsLight: true } : { saved: true };
    },
  });
  const out = await replayer.replay({ env: envFor(dir), playwright: fakePlaywright(sites), fetchImpl: control.fetchImpl });
  assert.deepEqual(out.done, ['members']);
  // The two in-place ones, then both sides again by the parameter.
  assert.equal(control.saved.filter((s) => s.theme === 'dark').length, 4);
});

test('a proposal that adds a dark mode keeps its after side\'s dark shot', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const control = fakeControl(brief([membersStory]), {
    answer: (q) => (q.theme === 'dark' && q.side === 'before' ? { saved: false, sameAsLight: true } : { saved: true }),
  });
  const out = await replayer.replay({ env: envFor(dir), playwright: fakePlaywright(sites), fetchImpl: control.fetchImpl });
  assert.deepEqual(out.done, ['members']);
  assert.deepEqual(control.saved.filter((s) => s.theme === 'dark').map((s) => s.side), ['before', 'after']);
});

test('the runner, the image, the bridge and the agent are wired to it', () => {
  const runner = read('worker/run-cc.sh');
  assert.match(runner, /SHOTS_REPLAY:-0}" = "1" \] && \[ -f \/usr\/local\/bin\/shots-replay\.js \]/);
  assert.match(runner, /export SHOTS_REPLAY_DONE_FILE=/);
  assert.match(runner, /if \[ "\$MODE" = "shots" \] && \[ -n "\$SHOTS_REPLAY_ALL_DONE" \]; then[\s\S]*?CC_EXIT=0\nelif/);
  // The pass runs after the browsers' sign-in wrote the storage states.
  assert.ok(runner.indexOf('shots-browser-bootstrap.js') < runner.indexOf('shots-replay.js'));
  const dockerfile = read('worker/Dockerfile');
  assert.match(dockerfile, /COPY shots-replay\.js \/usr\/local\/bin\/shots-replay\.js/);
  const bridge = read('worker/shots-mcp.js');
  assert.match(bridge, /withoutReplayed\(withTwins\(context\)\)/);
  assert.match(bridge, /alreadyShot/);
  const agent = read('src/services/shots-agent.js');
  assert.match(agent, /When the brief has alreadyShot/);
  assert.match(agent, /shotsReplay: options\.replay === true/);
  const worker = read('src/services/worker.js');
  assert.match(worker, /SHOTS_REPLAY: shotsReplay === true \? '1' : '0'/);
  assert.equal(shotsReplay.KEY, 'shots_replay');
});

test('the setting is off unless its row says on, and off when it cannot be read', async () => {
  shotsReplay.invalidate();
  assert.equal(await shotsReplay.enabledOrOff({ query: async () => ({ rows: [] }) }), false);
  shotsReplay.invalidate();
  assert.equal(await shotsReplay.enabledOrOff({ query: async () => ({ rows: [{ value: 'on' }] }) }), true);
  shotsReplay.invalidate();
  assert.equal(await shotsReplay.enabledOrOff({ query: async () => { throw new Error('down'); } }), false);
  shotsReplay.invalidate();
});

test('the run trace records the way the shots were taken and the pass\'s time', () => {
  const metrics = orchestrator.newRunMetrics();
  orchestrator.recordAgentDiagnostic(metrics, {
    kind: 'shots_replay', outcome: 'partial', storyCount: 3, count: 2, durationMs: 21_500,
    reasons: { step_unread: 1, 'not a reason': 4, huge: 1e9 },
  });
  const trace = orchestrator.traceSummary(metrics);
  assert.deepEqual(trace.replay, {
    path: 'mixed', outcome: 'partial', declared: 3, shot: 2, reasons: { step_unread: 1 }, durationMs: 21_500,
  });
  assert.equal(trace.timingsMs.replay, 21_500);
  const all = orchestrator.newRunMetrics();
  orchestrator.recordAgentDiagnostic(all, { kind: 'shots_replay', outcome: 'ok', storyCount: 2, count: 2, durationMs: 9000 });
  assert.equal(orchestrator.traceSummary(all).replay.path, 'replay');
  const failed = orchestrator.newRunMetrics();
  orchestrator.recordAgentDiagnostic(failed, { kind: 'shots_replay', outcome: 'error', durationMs: 50 });
  assert.equal(orchestrator.traceSummary(failed).replay.path, 'model');
  // A run without the pass says nothing of it.
  assert.equal(orchestrator.traceSummary(orchestrator.newRunMetrics()).replay, undefined);
});
