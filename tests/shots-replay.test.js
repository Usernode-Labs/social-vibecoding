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
  // A label of the screen is still waited for as text.
  assert.deepEqual(parseStep('Wait for Results to load'), { action: 'wait', text: 'Results' });
  assert.deepEqual(parseStep('Scroll to "Plans, pricing and billing", about halfway'), { action: 'scroll', text: 'Plans, pricing and billing' });
  assert.deepEqual(parseStep('Scroll to Recently live'), { action: 'scroll', text: 'Recently live' });
  assert.deepEqual(parseStep('Look at the header'), { action: 'look', text: 'header' });
  // A place after a name the screen writes is dropped: only one visible
  // Save may answer, or the step fails and the model takes the change.
  assert.deepEqual(parseStep('Click Save in the dialog'), { action: 'click', name: 'Save' });
  // Words that place a thing described in lower case, or say more than a
  // name, are not read.
  for (const step of [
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
  // A run taken at device density is shot here too (shots-device.js).
  assert.equal(planStory(story({}), { deviceDensity: true }).ok, true);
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
  const launched = { contexts: 0, closed: false, options: [], shots: [], closeups: [] };
  const match = (matcher, value) => (matcher instanceof RegExp ? matcher.test(value || '') : String(value || '').toLowerCase().includes(String(matcher).toLowerCase()));
  function makeLocator(page, pick) {
    const all = () => pick(page.elements());
    const one = (element) => ({
      isVisible: async () => true,
      click: async () => { if (element.href) page.go(element.href); },
      fill: async () => {},
      scrollIntoViewIfNeeded: async () => {},
      screenshot: async (options) => { launched.shots.push({ kind: 'element', scale: options?.scale }); return Buffer.from(`element:${page.origin}:${element.name}`); },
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
      evaluate: async () => ({ x: 0, y: 0, k: 1 }),
      context: () => ({
        newCDPSession: async () => ({
          send: async (method, params) => { launched.closeups.push({ method, params, path: page.path, dark: !!page.dark }); return { data: Buffer.from(`closeup:${page.origin}`).toString('base64') }; },
          detach: async () => {},
        }),
      }),
      emulateMedia: async ({ colorScheme }) => { page.dark = colorScheme === 'dark'; },
      screenshot: async (options) => { launched.shots.push({ kind: 'screen', scale: options?.scale }); return Buffer.from(`screen:${page.origin}:${page.path}:${page.dark ? 'dark' : 'light'}:${context.width}`); },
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
          launched.options.push(options);
          const context = { width: options.viewport.width };
          return { addInitScript: async () => {}, newPage: async () => makePage(context), close: async () => {} };
        },
        close: async () => { launched.closed = true; },
      }),
    },
  };
}

function fakeControl(context, { answer = () => ({ saved: true }), closeups = [], refuse = null } = {}) {
  const saved = [];
  const kept = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/context')) return { ok: true, status: 200, json: async () => ({ ok: true, context }) };
    if (u.pathname.endsWith('/closeups')) return { ok: true, status: 200, json: async () => ({ ok: true, result: { closeups } }) };
    if (u.pathname.endsWith('/closeup')) {
      kept.push({ ...Object.fromEntries(u.searchParams), body: String(init.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { saved: true } }) };
    }
    if (refuse) {
      const code = refuse(Object.fromEntries(u.searchParams));
      if (code) return { ok: false, status: 400, json: async () => ({ ok: false, code, message: 'refused' }) };
    }
    const q = Object.fromEntries(u.searchParams);
    saved.push({ ...q, body: String(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: answer(q, String(init.body)) }) };
  };
  return { saved, kept, fetchImpl };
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

// A run taken at device density (services/shots-density.js): each screen is
// shot in the browser the agent's would be (shots-device.js), its stills at
// device scale and saved with their density, the screen-size guard's
// refusal named, and the close-ups Homeroom asks for taken on the after page
// before its dark shot.
test('a run at device density is shot as the agent\'s browsers shoot it, close-ups and all', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...envFor(dir), SHOTS_DEVICE_DENSITY: '1' };
  const story = {
    ...membersStory,
    viewports: [{ name: 'desktop', width: 1280, height: 800 }, { name: 'phone', width: 390, height: 844 }],
  };
  const pw = fakePlaywright(sites);
  const closeups = [
    { change: 'members', screen: 'desktop', part: 1, rect: { x: 10, y: 20, w: 100, h: 40 }, scale: 6, saved: false },
    { change: 'members', screen: 'desktop', part: 2, rect: { x: 10, y: 20, w: 100, h: 40 }, scale: 6, saved: true },
    { change: 'other', screen: 'desktop', part: 1, rect: { x: 0, y: 0, w: 10, h: 10 }, scale: 6, saved: false },
  ];
  const control = fakeControl(brief([story], { screenBrowsers: { members: { desktop: 'browser_member', phone: 'browser_member_phone' } } }),
    { closeups });
  const out = await replayer.replay({ env, playwright: pw, fetchImpl: control.fetchImpl });
  assert.deepEqual(out.done, ['members']);
  assert.deepEqual(out.reasons, {});
  // The desktop browser draws at the desktop density, the phone's is the
  // device descriptor's, each at the declared size.
  const device = require('../worker/shots-device');
  const desktop = pw.launched.options.filter((o) => o.viewport.width === 1280);
  const phone = pw.launched.options.filter((o) => o.viewport.width === 390);
  assert.equal(desktop.length, 2);
  assert.equal(phone.length, 2);
  for (const o of desktop) assert.deepEqual([o.deviceScaleFactor, o.isMobile, o.viewport], [device.DESKTOP_DENSITY, undefined, { width: 1280, height: 800 }]);
  for (const o of phone) assert.deepEqual([o.deviceScaleFactor, o.isMobile, o.viewport], [3, true, { width: 390, height: 844 }]);
  assert.ok(pw.launched.shots.length > 0 && pw.launched.shots.every((shot) => shot.scale === 'device'));
  // Every still says its density, as the agent's bridge does.
  assert.ok(control.saved.length > 0 && control.saved.every((s) => s.density === '3'));
  // The one close-up wanted and not saved, of this change and screen, taken
  // on the after page in light, before the dark shot.
  assert.deepEqual(control.kept.map((k) => [k.change, k.screen, k.part]), [['members', 'desktop', '1']]);
  assert.equal(control.kept[0].body, 'closeup:http://after.test');
  assert.equal(pw.launched.closeups.length, 1);
  assert.deepEqual(pw.launched.closeups[0].params.clip, { x: 10, y: 20, width: 100, height: 40, scale: 6 });
  assert.equal(pw.launched.closeups[0].dark, false);

  // Off, the stills are 1x and no close-up is asked for.
  const flat = fakePlaywright(sites);
  const off = fakeControl(brief([membersStory]), { closeups });
  await replayer.replay({ env: envFor(dir), playwright: flat, fetchImpl: off.fetchImpl });
  assert.ok(flat.launched.shots.every((shot) => shot.scale === 'css'));
  assert.ok(off.saved.every((s) => s.density === undefined));
  assert.equal(off.kept.length, 0);
  assert.equal(flat.launched.options[0].deviceScaleFactor, undefined);

  // A screen shot the screen-size guard refuses is left to the model, named.
  const sized = fakeControl(brief([membersStory]), { refuse: (q) => (q.kind === 'screen' ? 'screen_size_mismatch' : null) });
  const refused = await replayer.replay({ env, playwright: fakePlaywright(sites), fetchImpl: sized.fetchImpl });
  assert.deepEqual(refused.reasons, { screen_size: 1 });
});

test('the agent\'s browsers, its bridge and the first pass share one device', () => {
  for (const file of ['worker/write-shots-mcp-config.js', 'worker/shots-mcp.js', 'worker/shots-replay.js']) {
    assert.match(read(file), /require\('\.\/shots-device'\)/, file);
  }
  assert.match(read('worker/Dockerfile'), /COPY worker\/shots-device\.js \/usr\/local\/bin\/shots-device\.js/);
  assert.doesNotMatch(read('worker/shots-replay.js'), /'iPhone 15'|deviceScaleFactor/);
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
  // Only the dark shots are taken again: the light stills (and any
  // close-ups of them) stay the ones first saved.
  assert.equal(control.saved.filter((s) => s.kind === 'screen' && s.theme !== 'dark').length, 2);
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
  assert.match(dockerfile, /COPY worker\/shots-replay\.js \/usr\/local\/bin\/shots-replay\.js/);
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

// ── The steps authors actually declared (Dec 2026) ─────────────────────
//
// The first twelve live runs of the pass (9 Dec 2026) all went to the model:
// six for the screen size the pass then could not take, and the rest on
// steps it misread or could not read ("Open the title screen" read as a click
// on a button of that name, "Scroll down to the Discover more apps heading
// near the foot of the page" not read at all) and on setup hints that said
// nothing needed making. Their declared changes, as written (one other app's
// slug and name replaced), are read here as the pass reads them now.

const declaredRuns = JSON.parse(read('tests/fixtures/shots-replay-declared-2026-12-09.json'));

test('the first live runs\' declared steps are read, and what still is not is named', () => {
  const plans = declaredRuns.map((run) => run.stories.map((story) => {
    const plan = replayer.planStory(story);
    return plan.ok ? 'ok' : plan.reason;
  }));
  assert.deepEqual(plans, [
    ['ok', 'ok'],
    ['no_expect_text'],
    ['ok'],
    ['motion'],
    ['ok', 'ok'],
    // "Scroll to the end of the Kendaraan list": which end of which list.
    ['step_unread', 'ok', 'ok'],
    ['ok'],
    ['ok', 'ok'],
    ['ok', 'ok'],
    ['ok'],
    // "If a section of the list is open, press its head to shut it".
    ['step_unread'],
    ['not_present', 'ok'],
  ]);
  const flat = plans.flat();
  assert.equal(flat.length, 19);
  assert.equal(flat.filter((p) => p === 'ok').length, 14);
  // Runs whose every change is read, so the model's turn can be skipped.
  assert.equal(plans.filter((run) => run.every((p) => p === 'ok')).length, 7);
});

test('a first step that restates the start address is passed over, and only that', () => {
  const { restatesStart } = replayer;
  const member = (startPath) => ({ startPath, persona: 'member' });
  const guest = (startPath) => ({ startPath, persona: 'guest' });
  assert.equal(restatesStart('Open the title screen', member('/')), true);
  assert.equal(restatesStart('Open Home.', member('/#home')), true);
  assert.equal(restatesStart('Open Home.', member('/')), true);
  assert.equal(restatesStart('Open the app with ?demo=1', member('/?demo=1')), true);
  assert.equal(restatesStart('Open the signed-out Home.', guest('/?shot=anon#apps')), true);
  assert.equal(restatesStart('Open the landing page signed out.', guest('/')), true);
  assert.equal(restatesStart('Open the page while signed out.', guest('/#app/some-game-0a1b2c/dev/hub')), true);
  assert.equal(restatesStart('Open the address signed out: it is the signed-out Home, with the hero at its top.', guest('/')), true);
  assert.equal(restatesStart(
    "Open the Homeroom project's Workshop on a desktop-width window; it opens on its List.",
    member('/app/usernode-2d5619/workshop'),
  ), true);
  // Anything else is a step to take.
  assert.equal(restatesStart('Open Home.', member('/#profile')), false);
  assert.equal(restatesStart('Open Members', member('/home')), false);
  assert.equal(restatesStart('Open the project page', member('/')), false);
  assert.equal(restatesStart('Open the app with ?demo=1', member('/')), false);
  // A query is compared key by value, not word by word.
  assert.equal(restatesStart('Open the app with ?demo=1', member('/?demo=0&other=1')), false);
  assert.equal(restatesStart('Open the app with ?demo=1', member('/?lang=en&demo=1')), true);
  assert.equal(restatesStart('Open the page while signed out.', member('/')), false);
  assert.equal(restatesStart('Open the page signed in.', guest('/')), false);
  assert.equal(restatesStart('Go to /app/x', member('/app/x')), false);
  assert.equal(restatesStart('Press Edit profile.', member('/#profile')), false);
  // Only the first step: later, the page has moved.
  const plan = replayer.planStory({ id: 'c', persona: 'member', intent: {
    startPath: '/', steps: ['Press Gas', 'Open the title screen'], hints: { expectText: ['x'] },
  } });
  assert.deepEqual(plan.steps, [{ action: 'click', name: 'Gas' }, { action: 'click', name: 'title screen' }]);
});

test('the declared phrasings of scrolling, waiting and watching are read', () => {
  const { parseStep } = replayer;
  const heading = { action: 'scroll', text: 'Discover more apps', heading: true };
  assert.deepEqual(parseStep('Scroll down to the Discover more apps heading near the foot of the page.'), heading);
  assert.deepEqual(parseStep('Scroll down to the section headed Discover more apps so its Featured cards are in view.'), heading);
  assert.deepEqual(parseStep('Scroll down past the hero to the Discover more apps heading, about one screen down.'), heading);
  assert.deepEqual(parseStep('Scroll down past the hero to the Featured apps so the cards are in view.'), { action: 'scroll', text: 'Featured apps' });
  assert.deepEqual(parseStep('Scroll to the bottom of the page'), { action: 'scroll', bottom: true });
  assert.deepEqual(parseStep('Scroll all the way down'), { action: 'scroll', bottom: true });
  assert.deepEqual(parseStep('Wait for the garage to load'), { action: 'settle' });
  assert.deepEqual(parseStep('Wait for the project card and its sections to load.'), { action: 'settle' });
  assert.deepEqual(parseStep('Wait for "Saved" to appear'), { action: 'wait', text: 'Saved' });
  // A label of the screen is still waited for as text.
  assert.deepEqual(parseStep('Wait for Results to load'), { action: 'wait', text: 'Results' });
  assert.deepEqual(parseStep('Scroll to "Plans, pricing and billing", about halfway'), { action: 'scroll', text: 'Plans, pricing and billing' });
  assert.deepEqual(parseStep('Wait 2 seconds'), { action: 'pause', ms: 2000 });
  assert.deepEqual(parseStep('Stop with the heading at the top of the screen, so the Featured cards under it are in view.'), { action: 'frame' });
  assert.deepEqual(parseStep('Watch the grid during the countdown'), { action: 'frame' });
  assert.deepEqual(parseStep('Press Gas to start the race'), { action: 'click', name: 'Gas' });
  // Still not read: a place within a list, a name that is not plain, a long wait.
  for (const step of [
    'Scroll to the end of the Kendaraan list',
    'If a section of the list is open, press its head to shut it.',
    'Press the In progress head again to shut it',
    'Press Add to cart',
    'Wait 30 seconds',
    'Scroll down to the Save button in the dialog',
  ]) assert.equal(parseStep(step), null, step);
});

test('a setup hint lets the pass take a change only when it asks for nothing', () => {
  const { setupAsksNothing, planStory } = replayer;
  assert.equal(setupAsksNothing('Nothing to create or sign in to: the section is on the first page a signed-out visitor gets. It needs no click, only a scroll.'), true);
  assert.equal(setupAsksNothing('Any public project in the directory works; if Some Game is missing on the copy, open Home signed out and click the first app card to reach a project\'s page.'), true);
  // Hints are never executed: one that asks for a click or data is the model's.
  assert.equal(setupAsksNothing('Open Settings, then press Notifications.'), false);
  assert.equal(setupAsksNothing('Create a request with a long title and two replies.'), false);
  assert.equal(setupAsksNothing('Nothing to create. Pin the app first.'), false);
  assert.deepEqual(planStory({ id: 'c', persona: 'member', intent: {
    startPath: '/', steps: ['Open Home'], hints: { setup: 'Press Pin', expectText: ['x'] },
  } }), { ok: false, reason: 'setup' });
  const plan = planStory({ id: 'c', persona: 'member', intent: {
    startPath: '/', steps: ['Open Home', 'Press Pin'], hints: { setup: 'Nothing to create.', expectText: ['x'] },
  } });
  assert.deepEqual(plan.steps, [{ action: 'click', name: 'Pin' }]);
});

test('a pass follows the new step shapes, and a side that fails stops the other at once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const page = (text) => [
    { role: 'heading', name: 'Discover more apps' },
    { testId: 'featured', name: 'featured', text },
  ];
  const homeSites = { [BEFORE]: { '/': page('Popular') }, [AFTER]: { '/': page('Featured') } };
  const story = {
    id: 'featured', claim: 'Featured row', persona: 'member', viewports: [{ name: 'desktop', width: 1280, height: 800 }],
    intent: {
      startPath: '/', checkpoint: 'x', focus: 'x',
      steps: ['Open Home.', 'Wait for the page to load', 'Scroll down to the Discover more apps heading near the foot of the page.',
        'Stop with the heading at the top of the screen, so the Featured cards under it are in view.'],
      hints: { setup: 'Nothing to create.', expectText: ['Featured'], focusTarget: { by: 'testId', value: 'featured' } },
    },
  };
  let control = fakeControl(brief([story]));
  let out = await replayer.replay({ env: envFor(dir), playwright: fakePlaywright(homeSites), fetchImpl: control.fetchImpl });
  assert.deepEqual(out.reasons, {});
  assert.deepEqual(out.done, ['featured']);

  // The before side cannot open the start (it answers 404) while the after
  // side is in a two-second step: the after side stops with it at once
  // rather than spending its time on a change that is the model's anyway.
  const split = { [BEFORE]: {}, [AFTER]: homeSites[AFTER] };
  const pausing = { ...story, intent: { ...story.intent, steps: ['Wait 2 seconds', 'Press Create an avatar.'] } };
  control = fakeControl(brief([pausing]));
  const started = Date.now();
  out = await replayer.replay({ env: envFor(dir), playwright: fakePlaywright(split), fetchImpl: control.fetchImpl });
  assert.deepEqual(out.reasons, { navigation: 1 });
  assert.ok(Date.now() - started < 1_500, `took ${Date.now() - started} ms`);
  assert.equal(control.saved.length, 0);
});

test('a name with its place, a condition before it, or a second action after it is read', () => {
  const { parseStep, restatesStart, splitThen, planStory } = replayer;
  // Read off the steps declared on 9 Dec 2026, after the first widening.
  assert.deepEqual(parseStep('Click the Eraser button in the drawing bar'), { action: 'click', name: 'Eraser', role: 'button' });
  assert.deepEqual(parseStep('Tap the Sudah tidak ada chip at the start of the filter row'), { action: 'click', name: 'Sudah tidak ada' });
  assert.deepEqual(parseStep('Tap Replace on the Your photo card'), { action: 'click', name: 'Replace' });
  assert.deepEqual(parseStep('Open Stylist with the sample wardrobe'), { action: 'click', name: 'Stylist' });
  assert.deepEqual(parseStep('Pick 1.25× from the list'), { action: 'click', name: '1.25×' });
  assert.deepEqual(parseStep('Look at the Search button on the right of the place search box.'), { action: 'look', text: 'Search' });
  assert.deepEqual(parseStep('With the demo player bar showing, tap the Speed button'), { action: 'click', name: 'Speed', role: 'button' });
  // A place is kept, and the step left to the model, when what it places
  // is described rather than named.
  for (const step of [
    'Tap the green line running across the lower part of the demo drawing',
    'Look at an idea card with wardrobe items.',
    'Open the ⋯ menu on the first row',
    'Look at the status on the first row',
    'Use the dark theme',
  ]) assert.equal(parseStep(step), null, step);
  // Two actions in one step are two steps; the second borrows the verb.
  assert.deepEqual(splitThen('Tap Timed Challenge, then Start the clock').map(parseStep), [
    { action: 'click', name: 'Timed Challenge' }, { action: 'click', name: 'Start the clock' },
  ]);
  assert.deepEqual(splitThen('Click Approve, then Confirm').map(parseStep), [
    { action: 'click', name: 'Approve' }, { action: 'click', name: 'Confirm' },
  ]);
  assert.deepEqual(splitThen('Click "Save, then close"'), ['Click "Save, then close"']);
  const plan = planStory({ id: 'c', persona: 'member', intent: {
    startPath: '/', steps: ['Tap Timed Challenge, then Start the clock'], hints: { expectText: ['Time up'] },
  } });
  assert.deepEqual(plan.steps, [{ action: 'click', name: 'Timed Challenge' }, { action: 'click', name: 'Start the clock' }]);
  // How the start was reached, or what its copy holds, still restates it.
  const member = (startPath) => ({ startPath, persona: 'member' });
  assert.equal(restatesStart('Open the Journal from the side menu.', member('/?demo=1#journal')), true);
  assert.equal(restatesStart('Open the Dashboard with the staging demo data.', member('/?demo=1#dashboard')), true);
  assert.equal(restatesStart('Open the event page from the events list.', member('/event/900001')), true);
  assert.equal(restatesStart('Open Stylist with the sample data.', member('/?demo=1')), false);
  assert.equal(restatesStart('Open Members from the side menu', member('/home')), false);
});
