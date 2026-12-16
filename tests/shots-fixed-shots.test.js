'use strict';

// #7795: before/after shots from fixed addresses. A declared change's
// intent.shot (a path, at most five structured actions, one target) is
// validated at submit and shot by the first pass with no sentence read; the
// model's path to a change is remembered for the next run of the same
// proposal; and a run of read-only fixed shots may leave out the fixtures it
// cannot use. Stories without intent.shot are read as before
// (tests/shots-replay.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const visibleChanges = require('../src/services/visible-changes');
const replayer = require('../worker/shots-replay');
const observer = require('../worker/shots-browser-observer');
const learnedPlans = require('../src/services/shots-learned-plans');
const fixedCopies = require('../src/services/shots-fixed-copies');
const orchestrator = require('../src/services/shots-orchestrator');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const story = (intent = {}, extra = {}) => ({
  id: 'invite',
  claim: 'The invite sheet suggests members',
  persona: 'member',
  viewports: [{ name: 'desktop', width: 1280, height: 800 }],
  ...extra,
  intent: { startPath: '/lists/demo', steps: ['Open Members'], checkpoint: 'x', focus: 'x', ...intent },
});
const declaration = (stories) => ({ version: 1, impact: 'ui', rationale: 'Suggestions', stories });

// ── Validation ──────────────────────────────────────────────────────────

test('a shot block is validated for shape and same origin', () => {
  const good = visibleChanges.safeParseIntent(declaration([story({
    shot: {
      path: '/lists/demo#members',
      target: '[data-invite-suggestions]',
      actions: [
        { click: { role: 'button', name: 'Invite' } }, { click: { selector: '#more' } },
        { fill: { selector: '#invite-q', text: 'ma' } }, { press: 'Enter' }, { scroll: { selector: '#foot' } },
      ],
    },
  })]));
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  assert.equal(good.value.stories[0].intent.shot.actions.length, 5);
  const errors = (shot) => {
    const parsed = visibleChanges.safeParseIntent(declaration([story({ shot })]));
    assert.equal(parsed.ok, false, JSON.stringify(shot));
    return parsed.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join('\n');
  };
  assert.match(errors({ path: 'https://elsewhere.test/x', target: '#t' }), /shot\.path/);
  assert.match(errors({ path: '//elsewhere.test/x', target: '#t' }), /shot\.path/);
  assert.match(errors({ path: '/x', target: 'body' }), /Unbounded root/);
  assert.match(errors({ path: '/x' }), /shot\.target/);
  assert.match(errors({ path: '/x', target: '#t', extra: 1 }), /Unexpected field/);
  assert.match(errors({ path: '/x', target: '#t', actions: [{ hover: { selector: '#a' } }] }), /exactly one of: click, fill, press, scroll/);
  assert.match(errors({ path: '/x', target: '#t', actions: [{ click: { role: 'button' } }] }), /click takes/);
  assert.match(errors({ path: '/x', target: '#t', actions: [{ press: 'Enter; rm' }] }), /press names one key/);
  assert.match(errors({ path: '/x', target: '#t', actions: [{ fill: { selector: '#a', text: 'sk-abcdefghijklmnopqrst' } }] }), /credentials/);
  assert.match(errors({ path: '/x', target: '#t', actions: Array(6).fill({ press: 'Tab' }) }), /at most 5/);
  // Everything else in v1 is as it was: a change without one still parses.
  assert.equal(visibleChanges.safeParseIntent(declaration([story()])).ok, true);
});

test('a read-only fixed shot has no fill, setup, controlled request or motion', () => {
  const shot = { path: '/x', target: '#t' };
  assert.equal(visibleChanges.readOnlyShot(story({ shot })), true);
  assert.equal(visibleChanges.readOnlyShot(story({ shot: { ...shot, actions: [{ click: { selector: '#a' } }] } })), true);
  assert.equal(visibleChanges.readOnlyShot(story({ shot: { ...shot, actions: [{ fill: { selector: '#a', text: 'x' } }] } })), false);
  assert.equal(visibleChanges.readOnlyShot(story({ shot, hints: { setup: 'Create a list' } })), false);
  assert.equal(visibleChanges.readOnlyShot(story({ shot, controlledFailurePath: '/api/x' })), false);
  assert.equal(visibleChanges.readOnlyShot(story({ shot, animation: 'motion' })), false);
  assert.equal(visibleChanges.readOnlyShot(story()), false);
});

test('the authors are told to declare it', () => {
  for (const file of ['AGENTS.md', 'src/prompts/app-conventions.md', 'docs/proposal-visuals/before-after-shots.md']) {
    assert.match(read(file), /`shot`|intent\.shot/, file);
  }
  assert.match(read('src/services/mcp-tools.js'), /optional shot \{path, target, actions\}/);
  assert.match(read('worker/visible-changes-mcp.js'), /shot: z\.object\(\{/);
  assert.match(read('src/cli/main.js'), /shot: z\.object\(\{/);
});

// ── Planning ────────────────────────────────────────────────────────────

test('a fixed shot is planned from its block alone, and falls back with a reason', () => {
  const shot = { path: '/lists/demo', target: '#sheet', actions: [{ click: { role: 'button', name: 'Invite' } }] };
  // Sentence steps the pass cannot read do not matter, nor missing expectText.
  const plan = replayer.planStory(story({ steps: ['Drag the card to Done'], shot }));
  assert.equal(plan.ok, true);
  assert.equal(plan.way, 'fixed');
  assert.deepEqual(plan.actions, [{ action: 'press_on', role: 'button', name: 'Invite' }]);
  assert.equal(replayer.planStory(story({ shot, baseState: 'not_present' })).notPresent, true);
  assert.deepEqual(replayer.planStory(story({ shot, animation: 'motion' })), { ok: false, reason: 'motion' });
  assert.deepEqual(replayer.planStory(story({ shot, controlledFailurePath: '/api/x' })), { ok: false, reason: 'controlled' });
  assert.deepEqual(replayer.planStory(story({ shot, hints: { setup: 'Create a list first' } })), { ok: false, reason: 'setup' });
  assert.deepEqual(replayer.planStory(story({ shot: { ...shot, path: '/app/@shots-app?x=1' } })), { ok: false, reason: 'shots_app' });
  assert.deepEqual(replayer.planStory(story({ shot: { ...shot, actions: [{ hover: {} }] } })), { ok: false, reason: 'shot_invalid' });
  assert.deepEqual(replayer.planStory(story({ shot }), { statePersonas: ['guest'] }), { ok: false, reason: 'persona' });
  // Without a block, the reasons are today's.
  assert.deepEqual(replayer.planStory(story({ baseState: 'not_present' })), { ok: false, reason: 'not_present' });
});

test('a learned plan is taken only when it covers every declared screen', () => {
  const screens = { desktop: { path: '/lists/demo', actions: [{ click: { role: 'tab', name: 'Members' } }, { fill: { role: 'textbox', name: 'Search', text: 'ma' } }] } };
  const plan = replayer.planStory(story({ steps: ['Drag x'] }), { learned: { screens } });
  assert.equal(plan.way, 'learned');
  assert.equal(plan.screens.desktop.actions[1].action, 'fill_in');
  const two = story({}, { viewports: [{ name: 'desktop', width: 1280, height: 800 }, { name: 'phone', width: 390, height: 844 }] });
  assert.deepEqual(replayer.planStory({ ...two, intent: { ...two.intent, steps: ['Drag x'] } }, { learned: { screens } }),
    { ok: false, reason: 'no_expect_text' });
  // A fill by role is the model's own shape, never an author's.
  assert.equal(replayer.readActions([{ fill: { role: 'textbox', name: 'Q', text: 'x' } }]), null);
});

// ── A whole pass over fake copies ──────────────────────────────────────

// A page whose elements are { role, name, sel: [selectors], href? } per
// origin and path; locator(selector) finds those listing that selector.
function fakePlaywright(sites) {
  const launched = { contexts: 0, maxOpen: 0, open: 0, closed: false };
  function makeLocator(page, pick) {
    const all = () => pick(page.elements());
    const one = (element) => ({
      isVisible: async () => true,
      click: async () => { if (element.href) page.go(element.href); },
      fill: async (value) => { page.filled = value; },
      scrollIntoViewIfNeeded: async () => {},
      screenshot: async () => Buffer.from(`element:${page.origin}:${element.name}`),
      evaluate: async () => ({ view: [0, 0, 100, 40], page: [0, 0, 100, 40] }),
    });
    return { count: async () => all().length, nth: (i) => one(all()[i]), or: () => makeLocator(page, pick) };
  }
  function makePage() {
    const page = {
      origin: null, path: null,
      elements: () => (sites[page.origin]?.[page.path] || []),
      go(href) { const u = new URL(href, page.origin || 'http://x'); page.origin = u.origin; page.path = u.pathname; },
      goto: async (href) => { page.go(href); return { status: () => (sites[page.origin]?.[page.path] ? 200 : 404) }; },
      url: () => `${page.origin}${page.path}`,
      waitForLoadState: async () => {},
      evaluate: async () => true,
      emulateMedia: async ({ colorScheme }) => { page.dark = colorScheme === 'dark'; },
      screenshot: async () => Buffer.from(`screen:${page.origin}:${page.path}:${page.dark ? 'dark' : 'light'}`),
      keyboard: { press: async () => {}, type: async () => {} },
      getByRole: (role, { name } = {}) => makeLocator(page, (els) => els.filter((e) => e.role === role && e.name === name)),
      getByText: () => makeLocator(page, () => []),
      getByTestId: () => makeLocator(page, () => []),
      locator: (selector) => makeLocator(page, (els) => els.filter((e) => (e.sel || []).includes(selector))),
    };
    return page;
  }
  return {
    launched,
    devices: {},
    chromium: {
      launch: async () => ({
        newContext: async () => {
          launched.contexts += 1;
          launched.open += 1;
          launched.maxOpen = Math.max(launched.maxOpen, launched.open);
          return { addInitScript: async () => {}, newPage: async () => makePage(), close: async () => { launched.open -= 1; } };
        },
        close: async () => { launched.closed = true; },
      }),
    },
  };
}

function fakeControl(context) {
  const saved = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/context')) return { ok: true, status: 200, json: async () => ({ ok: true, context }) };
    if (u.pathname.endsWith('/closeups')) return { ok: true, status: 200, json: async () => ({ ok: true, result: { closeups: [] } }) };
    saved.push({ ...Object.fromEntries(u.searchParams), body: String(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { saved: true } }) };
  };
  return { saved, fetchImpl };
}

const BEFORE = 'http://before.test';
const AFTER = 'http://after.test';

function envFor(dir) {
  fs.writeFileSync(path.join(dir, 'member.json'), '{}');
  return {
    PLATFORM_URL: 'http://platform.test', SHOTS_RUN_ID: 'b'.repeat(32), SHOTS_JWT: 'token',
    SHOTS_BROWSER_STATE_DIR: dir, SHOTS_PROXY_SERVER: 'http://127.0.0.1:17891', SHOTS_REPLAY_STEP_WAIT_MS: '200',
  };
}

function brief(stories, extra = {}) {
  return {
    declaredChanges: stories,
    origins: { base: BEFORE, head: AFTER },
    screenBrowsers: Object.fromEntries(stories.map((s) => [s.id, Object.fromEntries(s.viewports.map((v) => [v.name, 'browser_member']))])),
    ...extra,
  };
}

const sites = {
  [BEFORE]: {
    '/lists/demo': [{ role: 'button', name: 'Invite', href: '/lists/demo/invite' }],
    '/lists/demo/invite': [{ name: 'old sheet', sel: ['#sheet'] }],
  },
  [AFTER]: {
    '/lists/demo': [{ role: 'button', name: 'Invite', href: '/lists/demo/invite' }],
    '/lists/demo/invite': [{ name: 'new sheet', sel: ['#sheet'] }, { name: 'suggestions', sel: ['[data-suggest]'] }],
  },
};

async function pass(t, stories, siteMap = sites, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-fixed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pw = fakePlaywright(siteMap);
  const control = fakeControl(brief(stories, extra));
  const out = await replayer.replay({ env: envFor(dir), playwright: pw, fetchImpl: control.fetchImpl });
  return { out, pw, control };
}

const fixedStory = (shot, intent = {}, extra = {}) => story({ steps: ['Drag the card to Done'], shot, ...intent }, {
  viewports: [{ name: 'desktop', width: 1280, height: 800 }, { name: 'phone', width: 390, height: 844 }], ...extra,
});

test('a fixed shot is shot on both sides of every screen, its screens at once', async (t) => {
  const { out, pw, control } = await pass(t, [fixedStory({
    path: '/lists/demo', target: '#sheet', actions: [{ click: { role: 'button', name: 'Invite' } }],
  })]);
  assert.deepEqual(out.done, ['invite']);
  assert.deepEqual(out.reasons, {});
  assert.equal(out.stories[0].way, 'fixed');
  assert.equal(out.stories[0].shot, true);
  assert.equal(typeof out.stories[0].ms, 'number');
  // Two screens, two sides each, all open together.
  assert.equal(pw.launched.contexts, 4);
  assert.equal(pw.launched.maxOpen, 4);
  assert.equal(pw.launched.open, 0);
  const light = control.saved.filter((s) => s.kind === 'screen' && !s.theme);
  assert.deepEqual(light.map((s) => `${s.screen}:${s.side}`), ['desktop:before', 'desktop:after', 'phone:before', 'phone:after']);
  const elements = control.saved.filter((s) => s.kind === 'element');
  assert.deepEqual(elements.map((s) => s.body), [
    `element:${BEFORE}:old sheet`, `element:${AFTER}:new sheet`, `element:${BEFORE}:old sheet`, `element:${AFTER}:new sheet`,
  ]);
});

test('a new thing is shot where the before side stands, and a missing target fails only the after side', async (t) => {
  // not_present: the before side has no target and no such control.
  const absent = JSON.parse(JSON.stringify(sites));
  absent[BEFORE]['/lists/demo'] = [];
  let { out, control } = await pass(t, [fixedStory({
    path: '/lists/demo', target: '[data-suggest]', actions: [{ click: { role: 'button', name: 'Invite' } }],
  }, { baseState: 'not_present' })], absent);
  assert.deepEqual(out.done, ['invite']);
  const before = control.saved.filter((s) => s.side === 'before' && !s.theme);
  assert.ok(before.every((s) => s.kind === 'screen' && s.body.startsWith(`screen:${BEFORE}:/lists/demo:`)));
  // present: a target missing on the after side goes to the model.
  ({ out } = await pass(t, [fixedStory({ path: '/lists/demo', target: '#nothing' })]));
  assert.deepEqual(out.done, []);
  assert.deepEqual(out.reasons, { target_missing: 1 });
  assert.equal(out.stories[0].reason, 'target_missing');
  // Two elements answer to the target: not exactly one.
  const twice = JSON.parse(JSON.stringify(sites));
  twice[AFTER]['/lists/demo/invite'].push({ name: 'again', sel: ['#sheet'] });
  ({ out } = await pass(t, [fixedStory({ path: '/lists/demo', target: '#sheet', actions: [{ click: { role: 'button', name: 'Invite' } }] })], twice));
  assert.deepEqual(out.reasons, { target_missing: 1 });
});

test('the model\'s remembered path is replayed with no model', async (t) => {
  const s = story({ steps: ['Drag the card to Done'], hints: { focusTarget: { by: 'css', value: '#sheet' } } });
  const { out, control } = await pass(t, [s], sites, {
    learnedPlans: { invite: { screens: { desktop: { path: '/lists/demo', actions: [{ click: { role: 'button', name: 'Invite' } }] } } } },
  });
  assert.deepEqual(out.done, ['invite']);
  assert.equal(out.stories[0].way, 'learned');
  assert.ok(control.saved.some((s2) => s2.side === 'after' && s2.body.startsWith(`screen:${AFTER}:/lists/demo/invite`)));
  // Without it, the same change is the model's, as today.
  const without = await pass(t, [s]);
  assert.deepEqual(without.out.reasons, { no_expect_text: 1 });
});

// ── Remembering the model's path ────────────────────────────────────────

test('the observer records the path to each screen shot, by role and name', () => {
  const recorder = observer.createPathRecorder({ originList: [BEFORE, AFTER] });
  const step = (tool, args, ok = true) => recorder.apply(recorder.planned(tool, args), ok);
  step('browser_navigate', { url: `${AFTER}/lists/demo?x=1#m` });
  recorder.noteAnswer('- generic [ref=e1]:\n  - button "Invite" [ref=e2] [cursor=pointer]\n  - textbox "Search people" [ref=e3]');
  step('browser_click', { element: 'Invite', ref: 'e2' });
  step('browser_snapshot', {});
  step('browser_type', { element: 'Search', ref: 'e3', text: 'ma', submit: true });
  assert.deepEqual(recorder.now(), {
    side: 'head', path: '/lists/demo?x=1#m',
    actions: [
      { click: { role: 'button', name: 'Invite' } },
      { fill: { role: 'textbox', name: 'Search people', text: 'ma' } },
      { press: 'Enter' },
    ],
  });
  // A hover, a failed click, an unnamed element or another site cannot be replayed.
  step('browser_hover', { ref: 'e2' });
  assert.equal(recorder.now(), null);
  step('browser_navigate', { url: `${AFTER}/x` });
  step('browser_click', { ref: 'e1' });
  assert.equal(recorder.now(), null);
  step('browser_navigate', { url: `${AFTER}/x` });
  step('browser_click', { ref: 'e2' }, false);
  assert.equal(recorder.now(), null);
  step('browser_navigate', { url: 'http://elsewhere.test/' });
  assert.equal(recorder.now(), null);
  // The bridge sends the after side's path once Homeroom keeps the shot.
  const bridge = read('worker/shots-mcp.js');
  assert.match(bridge, /rememberPath\(entry, shot, upload\)/);
  assert.match(bridge, /request\('\/plan'/);
  assert.match(bridge, /learnedPlans: _learned/);
  assert.match(read('src/routes/internal.js'), /\/api\/internal\/shots\/:runId\/plan'/);
});

test('a plan is kept under the change\'s declaration and read back for the same one only', async () => {
  const s = story();
  const key = learnedPlans.storyKey(s);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notEqual(learnedPlans.storyKey(story({ steps: ['Open Invites'] })), key);
  assert.equal(learnedPlans.normalizePlan({ path: 'https://x.test/', actions: [] }), null);
  assert.equal(learnedPlans.normalizePlan({ path: '/x', actions: [{ hover: { role: 'button', name: 'x' } }] }), null);
  assert.equal(learnedPlans.normalizePlan({ path: '/x', actions: Array(21).fill({ press: 'Tab' }) }), null);
  const plan = { path: '/lists/demo', actions: [{ click: { role: 'button', name: 'Invite' } }] };
  assert.deepEqual(learnedPlans.normalizePlan(plan), plan);
  // Recorded with one statement on the run's row, for a declared screen only.
  const queries = [];
  const db = { query: async (sql, params) => { queries.push({ sql, params }); return { rowCount: 1 }; } };
  assert.equal(await learnedPlans.record(db, { runId: 'r', sessionId: 7, story: s, screen: 'desktop', plan }), true);
  assert.equal(await learnedPlans.record(db, { runId: 'r', sessionId: 7, story: s, screen: 'phone', plan }), false);
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /UPDATE shot_runs\s+SET replay_plan/);
  assert.deepEqual(queries[0].params.slice(0, 4), ['r', 'invite', key, 'desktop']);
  // Read back: the newest with the same key, not one for an older declaration.
  const rows = [
    { replay_plan: { version: 1, stories: { invite: { key: 'f'.repeat(64), screens: { desktop: plan } } } } },
    { replay_plan: { version: 1, stories: { invite: { key, screens: { desktop: plan } } } } },
  ];
  assert.deepEqual(learnedPlans.plansFor({ stories: [s] }, rows), { invite: { key, screens: { desktop: plan } } });
  assert.deepEqual(learnedPlans.plansFor({ stories: [story({ steps: ['Other'] })] }, rows), {});
  // forRun carries them onto the new run, and never fails it.
  const writes = [];
  const pool = {
    query: async (sql, params) => {
      if (/^SELECT/.test(sql.trim())) return { rows };
      writes.push(params);
      return { rowCount: 1 };
    },
  };
  assert.deepEqual(await learnedPlans.forRun(pool, { runId: 'n', sessionId: 7, intent: { stories: [s] } }),
    { invite: { screens: { desktop: plan } } });
  assert.equal(writes[0][0], 'n');
  assert.deepEqual(await learnedPlans.forRun({ query: async () => { throw new Error('down'); } }, { runId: 'n', sessionId: 7, intent: { stories: [s] } }), {});
});

// ── Copies and the trace ────────────────────────────────────────────────

test('leaner copies only for read-only fixed shots, behind a switch that is off by default', async () => {
  const shot = { path: '/x', target: '#t' };
  assert.deepEqual(fixedCopies.leanFor({ stories: [story({ shot })] }), { lean: true });
  assert.deepEqual(fixedCopies.leanFor({ stories: [story({ shot }), story()] }), { lean: false, reason: 'not_read_only_shot' });
  assert.deepEqual(fixedCopies.leanFor({ stories: [story({ shot: { ...shot, actions: [{ fill: { selector: '#q', text: 'x' } }] } })] }),
    { lean: false, reason: 'not_read_only_shot' });
  assert.deepEqual(fixedCopies.leanFor({ stories: [story({ shot }, { persona: 'newcomer' })] }), { lean: false, reason: 'persona' });
  assert.deepEqual(fixedCopies.leanFor({ stories: [story({ shot: { ...shot, path: '/app/@shots-app' } })] }), { lean: false, reason: 'shots_app' });
  fixedCopies.invalidate();
  assert.equal(await fixedCopies.enabled({ query: async () => ({ rows: [] }) }), false);
  fixedCopies.invalidate();
  assert.equal(await fixedCopies.enabledOrOff({ query: async () => { throw new Error('down'); } }), false);
  fixedCopies.invalidate();
  assert.equal(await fixedCopies.enabled({ query: async () => ({ rows: [{ value: 'on' }] }) }), true);
  fixedCopies.invalidate();
  // The pair leaves the unused fixtures out only when told to; the fresh pair stays.
  const env = read('src/services/shots-environment.js');
  assert.match(env, /if \(!pair\.lean\) \{\n\s+await ensureHostedFixtureRuntime/);
  const orch = read('src/services/shots-orchestrator.js');
  assert.match(orch, /lean: fixedCopies\.lean === true/);
  assert.match(orch, /shotsLearnedPlans\.forRun\(pool/);
  assert.match(read('src/routes/admin.js'), /\/api\/admin\/shots\/fixed-copies/);
});

test('the trace says each change\'s way and time', () => {
  const metrics = orchestrator.newRunMetrics();
  orchestrator.recordAgentDiagnostic(metrics, {
    kind: 'shots_replay', outcome: 'partial', storyCount: 3, count: 2, durationMs: 9_000,
    reasons: { target_missing: 1 },
    stories: [
      { id: 'invite', way: 'fixed', ms: 4_000, shot: true },
      { id: 'menu', way: 'learned', ms: 3_000, shot: true },
      { id: 'BAD id', way: 'nope', ms: 1, shot: false },
    ],
  });
  const trace = orchestrator.traceSummary(metrics);
  assert.deepEqual(trace.replay.ways, { fixed: 1, learned: 1 });
  assert.deepEqual(trace.replay.stories, [
    { id: 'invite', way: 'fixed', shot: true, ms: 4_000 },
    { id: 'menu', way: 'learned', shot: true, ms: 3_000 },
  ]);
  assert.deepEqual(trace.replay.reasons, { target_missing: 1 });
});
