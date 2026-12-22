'use strict';

// #7838: the optional Create plan step on the make screen. Pinned here:
//   - the fixed translated fallback groups and roadmap work without a model,
//     in the fixed five-group / five-section order, with preview kinds and
//     limits shared with services/create-plan.js;
//   - CreatePlan renders five groups of preview cards, multi-selects them,
//     takes own words, writes a roadmap (server or fallback), lets every
//     section be edited, reveals Make it only after Confirm plan, unlocks it
//     again with Edit plan, and sends the confirmed plan text;
//   - Skip writes from the idea alone, late replies are ignored, and drafts
//     start over when the idea changes.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadTsx, renderToHtml } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const DIR = 'frontend/src/features/first-session';
const realReact = require(require.resolve('react', { paths: [path.join(ROOT, 'frontend')] }));

const ENGLISH_HOOK = { useMessages: () => message, RichMessage: () => null, Message: () => null };

function ButtonStub({ children, type = 'button', layout, variant, size, ink, ...rest }) {
  return realReact.createElement('button', { type, ...rest }, children);
}

// A React small enough to step hooks and effects by hand.
function createHarness() {
  const slots = [];
  let cursor = 0;
  let renderFn = null;
  let latest = null;
  let mounted = true;
  let pending = false;
  let currentEffects = null;
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
  const slot = (init) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = init();
    return slots[i];
  };
  const schedule = () => {
    if (pending || !mounted) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (mounted) render();
    });
  };
  const effectHook = (effect, deps) => {
    const s = slot(() => ({ fresh: true, deps: undefined, cleanup: undefined }));
    if (!s.fresh && !changed(s.deps, deps)) return;
    s.fresh = false;
    s.deps = deps;
    currentEffects.push(() => {
      if (typeof s.cleanup === 'function') s.cleanup();
      s.cleanup = effect();
    });
  };
  const React = {
    ...realReact,
    useState(initial) {
      const s = slot(() => {
        const state = { value: typeof initial === 'function' ? initial() : initial };
        state.set = (next) => {
          const value = typeof next === 'function' ? next(state.value) : next;
          if (Object.is(value, state.value)) return;
          state.value = value;
          schedule();
        };
        return state;
      });
      return [s.value, s.set];
    },
    useRef: (current) => slot(() => ({ current })),
    useCallback(fn, deps) {
      const s = slot(() => ({ fresh: true, deps: undefined, value: undefined }));
      if (s.fresh || changed(s.deps, deps)) {
        s.fresh = false;
        s.deps = deps;
        s.value = fn;
      }
      return s.value;
    },
    useMemo(factory, deps) {
      const s = slot(() => ({ fresh: true, deps: undefined, value: undefined }));
      if (s.fresh || changed(s.deps, deps)) {
        s.fresh = false;
        s.deps = deps;
        s.value = factory();
      }
      return s.value;
    },
    useEffect: effectHook,
    useLayoutEffect: effectHook,
    useSyncExternalStore: (_subscribe, get) => get(),
  };
  function render() {
    if (!mounted) return;
    cursor = 0;
    const runs = [];
    currentEffects = runs;
    latest = renderFn();
    currentEffects = null;
    for (const run of runs) run();
  }
  return {
    React,
    mount(fn) { mounted = true; renderFn = fn; render(); },
    rerender(nextFn) { if (nextFn) renderFn = nextFn; render(); },
    unmount() {
      mounted = false;
      for (const s of slots) if (s && typeof s.cleanup === 'function') s.cleanup();
    },
    get latest() { return latest; },
  };
}

// Expand function components (ButtonStub, PlanPreview) while keeping props.
function nodes(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) nodes(child, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (typeof node.type === 'function') return nodes(node.type(node.props), out);
  if (node.props) {
    out.push(node);
    nodes(node.props.children, out);
  }
  return out;
}
const find = (tree, pred) => nodes(tree).find(pred) || null;
// HTML-escaped text back to what a person reads (apostrophes and &).
const plain = (html) => html.replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"');
const byAttr = (tree, name) => find(tree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, name));

const SUGGESTIONS = [
  {
    key: 'purpose',
    options: [
      { label: 'Map the group\'s swimming spots', preview: 'map' },
      { label: 'Keep notes on each place', preview: 'notes' },
      { label: 'Share a short guide', preview: 'guide' },
    ],
  },
  {
    key: 'audience',
    options: [
      { label: 'Our friends and family', preview: 'people' },
      { label: 'Anyone who wants to share', preview: 'person' },
      { label: 'Our local club', preview: 'people' },
    ],
  },
  {
    key: 'features',
    options: [
      { label: 'Pin spots on a shared map', preview: 'pin' },
      { label: 'Let people add their own picks', preview: 'list' },
      { label: 'Search and filter', preview: 'notes' },
    ],
  },
  {
    key: 'look',
    options: [
      { label: 'Bright and friendly', preview: 'dots' },
      { label: 'Calm and simple', preview: 'lines' },
      { label: 'Dark and focused', preview: 'star' },
    ],
  },
  {
    key: 'ideas',
    options: [
      { label: 'Weather tips for each spot', preview: 'star' },
      { label: 'A short guide before you set off', preview: 'guide' },
      { label: 'A weekly summary of new spots', preview: 'list' },
    ],
  },
];

const SECTIONS = {
  scope: 'A shared map of favourite swimming spots for friends and family, with notes on each place.',
  features: 'Pin spots on a shared map, add notes and photos, let everyone add their own picks and weather tips.',
  look: 'Bright and friendly, with clear cards and a simple map view.',
  order: 'First the map and spots, then notes and the shared list, then weather tips and the short guide.',
  outcome: 'Everyone can find and share their favourite spots from one clear place.',
};

function response(data, ok = true, status = ok ? 200 : 500) {
  return { ok, status, json: async () => data };
}

function fakeFetch(handler) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    const call = { url, method: opts.method, credentials: opts.credentials, body };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return {
    calls,
    restore() { globalThis.fetch = prev; },
  };
}

async function settle() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function loadComponent() {
  const h = createHarness();
  return loadTsx(`${DIR}/create-plan.tsx`, {
    stubs: {
      react: h.React,
      'react-dom': { createPortal: (el) => el },
      '@/components/ui/button': { Button: ButtonStub },
      '../../lib/i18n/react': ENGLISH_HOOK,
    },
  });
}

// A CreatePlan driven by a plan value the test owns, like MakeScreen does.
function mountPlan(component, initial = {}) {
  let plan = { picks: [], own: '', sections: null, confirmed: false, ...initial };
  const calls = { changed: [], back: 0, made: [] };
  let brief = initial.brief || 'A map of our favourite swimming spots, with notes on the best time to go.';
  const h = createHarness();
  // Reload with the harness's React so hooks are stepped.
  const mod = loadTsx(`${DIR}/create-plan.tsx`, {
    stubs: {
      react: h.React,
      'react-dom': { createPortal: (el) => el },
      '@/components/ui/button': { Button: ButtonStub },
      '../../lib/i18n/react': ENGLISH_HOOK,
    },
  });
  const render = () => mod.CreatePlan({
    className: 'make-form',
    brief,
    plan,
    onPlanChange: (next) => { plan = next; calls.changed.push(next); },
    onBack: () => { calls.back += 1; },
    onMake: async (text) => { calls.made.push(text); },
    busy: false,
    error: null,
    blocked: false,
    allowance: null,
  });
  h.mount(render);
  return {
    h,
    mod,
    calls,
    get plan() { return plan; },
    setBrief(next) {
      brief = next;
      plan = { picks: [], own: '', sections: null, confirmed: false };
      h.rerender(render);
    },
    html() { return plain(renderToHtml(h.latest)); },
    rerender() { h.rerender(render); },
  };
}

test('the fallback groups and roadmap are whole, translated and share the service limits', () => {
  const fallback = loadTsx(`${DIR}/plan-fallback.ts`, { stubs: { '../../lib/i18n/runtime': loadRuntimeStub() } });
  const service = require('../src/services/create-plan');

  assert.deepEqual([...fallback.PLAN_GROUP_ORDER], [...service.GROUP_ORDER]);
  assert.deepEqual([...fallback.PLAN_PREVIEW_KINDS], [...service.PREVIEW_KINDS]);
  assert.equal(fallback.PLAN_OPTION_MIN, service.MIN_OPTIONS);
  assert.equal(fallback.PLAN_OPTION_MAX, service.MAX_OPTIONS);
  assert.equal(fallback.PLAN_LABEL_MAX, service.LABEL_MAX);
  assert.equal(fallback.PLAN_PICKS_MAX, service.PICKS_MAX);
  assert.equal(fallback.PLAN_OWN_MAX, service.OWN_MAX);
  assert.equal(fallback.PLAN_SECTION_MAX, service.SECTION_MAX);
  assert.equal(fallback.PLAN_MAX, service.PLAN_MAX);
  assert.deepEqual([...fallback.PLAN_SECTION_KEYS], [...service.SECTION_KEYS]);

  const groups = fallback.planFallbackGroups();
  assert.deepEqual(groups.map((g) => g.key), ['purpose', 'audience', 'features', 'look', 'ideas']);
  assert.deepEqual(groups.map((g) => message(g.labelId)), [
    'What it\'s for', 'Who it\'s for', 'Core features', 'Look and feel', 'Ideas you may not have thought of',
  ]);
  for (const group of groups) {
    assert.ok(group.options.length >= fallback.PLAN_OPTION_MIN && group.options.length <= fallback.PLAN_OPTION_MAX);
    for (const option of group.options) {
      assert.ok(option.label && option.label !== option.key);
      assert.ok(fallback.PLAN_PREVIEW_KINDS.includes(option.preview));
      assert.ok(option.label.length <= fallback.PLAN_LABEL_MAX);
    }
  }
  // Every fallback option id exists in the English catalog.
  for (const group of fallback.PLAN_FALLBACK_GROUPS) {
    for (const option of group.options) assert.ok(message(option.labelId));
  }

  const sections = fallback.composeFallbackRoadmap({
    brief: 'A map of our favourite swimming spots.',
    picks: ['Pin spots on a shared map', 'Weather tips for each spot'],
    own: 'Add photos.',
  });
  assert.deepEqual(Object.keys(sections), ['scope', 'features', 'look', 'order', 'outcome']);
  assert.match(sections.scope, /A map of our favourite swimming spots\./);
  assert.match(sections.features, /Pin spots on a shared map/);
  assert.match(sections.features, /Weather tips for each spot/);
  assert.match(sections.features, /Add photos\./);
  for (const value of Object.values(sections)) {
    assert.ok(value.length > 0 && value.length <= fallback.PLAN_SECTION_MAX);
    assert.doesNotMatch(value, /\u2014/);
  }
  const bare = fallback.composeFallbackRoadmap({ brief: 'A map of our favourite swimming spots.', picks: [], own: '' });
  assert.match(bare.features, /main thing people do/i);
  assert.ok(!bare.features.includes('Pin spots'));
  const long = fallback.composeFallbackRoadmap({ brief: 'x'.repeat(1000), picks: [], own: 'y'.repeat(800) });
  for (const value of Object.values(long)) assert.ok(value.length <= fallback.PLAN_SECTION_MAX);

  const text = fallback.composePlanText(SECTIONS, {
    scope: 'Scope', features: 'Core features', look: 'Look and feel', order: 'Build order', outcome: 'Expected outcome',
  });
  assert.match(text, /^Scope: A shared map/);
  assert.match(text, /Expected outcome: Everyone/);
  assert.ok(text.length <= fallback.PLAN_MAX);
});

// The loadTsx bundle of plan-fallback imports the real runtime unless stubbed;
// this stub gives it the English message() the tests already read.
function loadRuntimeStub() {
  return { t: (id, values) => message(id, values) };
}

test('Create plan shows five groups of preview cards, falls back without AI, and writes a plan', async () => {
  const f = fakeFetch((call) => {
    if (call.body.stage === 'suggestions') return response({ suggestions: null });
    if (call.body.stage === 'roadmap') return response({ sections: SECTIONS });
    throw new Error('unexpected');
  });
  const p = mountPlan(null);
  try {
    await settle();
    const html = p.html();
    assert.match(html, /Create plan/);
    assert.match(html, /Pick what fits your idea\. Choose as many as you like\./);
    for (const label of [
      'What it\'s for', 'Who it\'s for', 'Core features', 'Look and feel', 'Ideas you may not have thought of',
      'Anything else you want in it?', 'Write my plan', 'Skip', 'Back',
    ]) assert.ok(html.includes(label), label);
    // The fixed fallback list appears, each option with an inline drawn preview.
    assert.equal(f.callCount || f.calls.length, 1);
    assert.equal(f.calls[0].url, '/api/apps/plan');
    assert.equal(f.calls[0].credentials, 'same-origin');
    assert.deepEqual(f.calls[0].body, { stage: 'suggestions', brief: 'A map of our favourite swimming spots, with notes on the best time to go.' });
    const options = nodes(p.h.latest).filter((n) => n.props && n.props['data-plan-option'] !== undefined);
    assert.equal(options.length, 20, 'five groups of four fallback options');
    assert.ok(options.every((n) => n.props['aria-pressed'] === false));
    assert.equal((html.match(/<svg\b/g) || []).length, 20, 'every option has an inline preview');
    assert.match(html, /<svg viewBox="0 0 64 44"/);
    assert.doesNotMatch(html, /data-plan-make|>Make it<\/button>/);

    // Pick two options: both are pressed, with the accent ring.
    const labelOf = (n) => n.props['data-plan-option'].split(':').slice(1).join(':');
    const spot = () => byAttr(p.h.latest, 'data-plan-option');
    let optionsNow = nodes(p.h.latest).filter((n) => n.props && n.props['data-plan-option'] !== undefined);
    assert.equal(optionsNow[0].props['data-plan-option'], 'purpose:Map and share places with your group');
    optionsNow[0].props.onClick();
    p.rerender();
    optionsNow = nodes(p.h.latest).filter((n) => n.props && n.props['data-plan-option'] !== undefined);
    optionsNow[1].props.onClick();
    p.rerender();
    assert.deepEqual(p.plan.picks, ['Map and share places with your group', 'Track and organise everyday things']);
    const pressed = nodes(p.h.latest).filter((n) => n.props && n.props['data-plan-option'] !== undefined && n.props['aria-pressed'] === true);
    assert.equal(pressed.length, 2);
    assert.ok(pressed.every((n) => /\bshadow-\[inset_0_0_0_2px_var\(--accent\)\]/.test(n.props.className)));
    assert.ok(spot(), 'an option exists');
    // Toggling one off leaves only the other.
    pressed[0].props.onClick();
    p.rerender();
    assert.deepEqual(p.plan.picks, ['Track and organise everyday things']);

    // Own words box.
    const own = nodes(p.h.latest).find((n) => n.props && n.props.id === 'first-session-plan-own');
    assert.ok(own, 'the own words box is drawn');
    assert.equal(own.props.maxLength, 500);
    assert.equal(own.props.placeholder, 'Add your own ideas here.');
    own.props.onChange({ target: { value: 'Add photos of each spot.' } });
    p.rerender();
    assert.equal(p.plan.own, 'Add photos of each spot.');

    // Write my plan asks for the roadmap with the picks and own words.
    byAttr(p.h.latest, 'data-plan-write').props.onClick();
    await settle();
    const roadCall = f.calls.find((c) => c.body.stage === 'roadmap');
    assert.ok(roadCall, 'the roadmap stage was requested');
    assert.equal(roadCall.credentials, 'same-origin');
    assert.deepEqual(roadCall.body, {
      stage: 'roadmap',
      brief: 'A map of our favourite swimming spots, with notes on the best time to go.',
      picks: ['Track and organise everyday things'],
      own: 'Add photos of each spot.',
    });
    const reviewHtml = p.html();
    assert.match(reviewHtml, /Review your plan/);
    assert.match(reviewHtml, /Edit anything before you confirm it\./);
    for (const label of ['Scope', 'Core features', 'Look and feel', 'Build order', 'Expected outcome']) {
      assert.ok(reviewHtml.includes(label), label);
    }
    const areas = nodes(p.h.latest).filter((n) => n.props && /^first-session-plan-(scope|features|look|order|outcome)$/.test(n.props.id || ''));
    assert.equal(areas.length, 5);
    assert.ok(areas.every((n) => n.props.maxLength === 320));
    assert.equal(areas.find((n) => n.props.id === 'first-session-plan-scope').props.value, SECTIONS.scope);
    assert.ok(reviewHtml.includes('Confirm plan'));
    assert.doesNotMatch(reviewHtml, /data-plan-make|>Make it<\/button>/, 'Make it is not offered before confirmation');

    // Edit a section, then confirm.
    areas[0].props.onChange({ target: { value: 'A map of our favourite swimming spots for our club.' } });
    p.rerender();
    assert.equal(p.plan.sections.scope, 'A map of our favourite swimming spots for our club.');
    byAttr(p.h.latest, 'data-plan-confirm').props.onClick();
    p.rerender();
    assert.equal(p.plan.confirmed, true);
    const confirmedHtml = p.html();
    assert.match(confirmedHtml, /Your plan is confirmed\. Make it now, or edit the plan first\./);
    assert.doesNotMatch(confirmedHtml, /<textarea/, 'confirmed sections are read-only');
    assert.match(confirmedHtml, /A map of our favourite swimming spots for our club\./);
    assert.ok(byAttr(p.h.latest, 'data-plan-edit'), 'Edit plan is offered');
    const make = byAttr(p.h.latest, 'data-plan-make');
    assert.ok(make, 'Make it appears after Confirm plan');
    assert.notEqual(make.props.disabled, true);

    // Make it sends the confirmed plan text.
    make.props.onClick();
    await settle();
    assert.equal(p.calls.made.length, 1);
    const sent = p.calls.made[0];
    assert.match(sent, /^Scope: A map of our favourite swimming spots for our club\./);
    assert.match(sent, /Core features: Pin spots on a shared map/);
    assert.match(sent, /Expected outcome: Everyone/);
    assert.ok(sent.length <= 2000);

    // Edit plan unlocks the sections and hides Make it again.
    byAttr(p.h.latest, 'data-plan-edit').props.onClick();
    p.rerender();
    assert.equal(p.plan.confirmed, false);
    assert.doesNotMatch(p.html(), /data-plan-make|>Make it<\/button>/);
    assert.equal(nodes(p.h.latest).filter((n) => n.props && /^first-session-plan-(scope|features|look|order|outcome)$/.test(n.props.id || '')).length, 5);
  } finally {
    f.restore();
  }
});

test('server suggestions with previews and Skip writing from the idea alone', async () => {
  const f = fakeFetch((call) => {
    if (call.body.stage === 'suggestions') return response({ suggestions: SUGGESTIONS });
    if (call.body.stage === 'roadmap') return response({ sections: null });
    throw new Error('unexpected');
  });
  const p = mountPlan(null);
  try {
    await settle();
    let options = nodes(p.h.latest).filter((n) => n.props && n.props['data-plan-option'] !== undefined);
    assert.equal(options.length, 15);
    assert.ok(options.some((n) => n.props['data-plan-option'] === 'purpose:Map the group\'s swimming spots'));
    options[0].props.onClick();
    p.rerender();
    assert.deepEqual(p.plan.picks, ['Map the group\'s swimming spots']);
    // Skip: writes a plan from the idea alone, sending no picks or own words.
    byAttr(p.h.latest, 'data-plan-skip').props.onClick();
    await settle();
    const roadCall = f.calls.find((c) => c.body.stage === 'roadmap');
    assert.deepEqual(roadCall.body, {
      stage: 'roadmap',
      brief: 'A map of our favourite swimming spots, with notes on the best time to go.',
      picks: [],
      own: '',
    });
    // The roadmap reply was null, so the fallback roadmap is shown, from the idea alone.
    assert.equal(p.plan.picks.length, 0);
    const html = p.html();
    assert.match(html, /Review your plan/);
    assert.match(html, /A map of our favourite swimming spots, with notes on the best time to go\./);
    assert.doesNotMatch(html, /Map the group's swimming spots/);
  } finally {
    f.restore();
  }
});

test('when the roadmap request fails, the fallback roadmap still includes brief, picks and own words', async () => {
  const f = fakeFetch((call) => {
    if (call.body.stage === 'suggestions') return response({ suggestions: SUGGESTIONS });
    if (call.body.stage === 'roadmap') return response({ error: 'down' }, false, 500);
    throw new Error('unexpected');
  });
  const p = mountPlan(null);
  try {
    await settle();
    const options = nodes(p.h.latest).filter((n) => n.props && n.props['data-plan-option'] !== undefined);
    options[0].props.onClick();
    p.rerender();
    const own = nodes(p.h.latest).find((n) => n.props && n.props.id === 'first-session-plan-own');
    own.props.onChange({ target: { value: 'Add photos of each spot.' } });
    p.rerender();
    byAttr(p.h.latest, 'data-plan-write').props.onClick();
    await settle();
    const html = p.html();
    assert.match(html, /A map of our favourite swimming spots, with notes on the best time to go\./);
    assert.match(html, /Map the group's swimming spots/);
    assert.match(html, /Add photos of each spot\./);
  } finally {
    f.restore();
  }
});

test('a late suggestions reply for an old idea, and a late roadmap reply, are ignored', async () => {
  let releaseFirst;
  let firstResolved = false;
  const oldSuggestions = [{ key: 'purpose', options: [
    { label: 'Old idea option one', preview: 'map' },
    { label: 'Old idea option two', preview: 'notes' },
    { label: 'Old idea option three', preview: 'list' },
  ] }, ...SUGGESTIONS.slice(1)];
  const newSuggestions = [{ key: 'purpose', options: [
    { label: 'New idea option one', preview: 'map' },
    { label: 'New idea option two', preview: 'notes' },
    { label: 'New idea option three', preview: 'list' },
  ] }, ...SUGGESTIONS.slice(1)];
  let releaseRoadmap;
  const f = fakeFetch((call, index) => {
    if (call.body.stage === 'suggestions') {
      if (index === 0) {
        return new Promise((resolve) => {
          releaseFirst = () => { firstResolved = true; resolve(response({ suggestions: oldSuggestions })); };
        });
      }
      return response({ suggestions: newSuggestions });
    }
    if (call.body.stage === 'roadmap') {
      return new Promise((resolve) => { releaseRoadmap = () => resolve(response({ sections: SECTIONS })); });
    }
    throw new Error('unexpected');
  });
  const p = mountPlan(null);
  try {
    await settle();
    // Change the idea before the first suggestions reply lands.
    p.setBrief('A new idea about a shared book club reading list.');
    await settle();
    assert.equal(firstResolved, false);
    releaseFirst();
    await settle();
    const html = p.html();
    assert.ok(html.includes('New idea option one'), 'the new suggestions are shown');
    assert.ok(!html.includes('Old idea option one'), 'the late old suggestions are dropped');

    // Start writing a plan for the new idea, then change the idea again
    // before the roadmap reply: the late roadmap is dropped too.
    const options = nodes(p.h.latest).filter((n) => n.props && n.props['data-plan-option'] !== undefined);
    options[0].props.onClick();
    p.rerender();
    const before = p.calls.changed.length;
    byAttr(p.h.latest, 'data-plan-write').props.onClick();
    await settle();
    assert.ok(releaseRoadmap, 'the roadmap request started');
    p.setBrief('A third idea about a recipe box for our family.');
    await settle();
    releaseRoadmap();
    await settle();
    assert.equal(p.plan.sections, null, 'the late roadmap did not land');
    assert.equal(p.calls.changed.length, before, 'no plan change from the dropped roadmap');
    assert.match(p.html(), /Create plan/, 'still on the suggestions step of the new idea');
    assert.ok(p.html().includes('New idea option one') || p.html().includes('Map and share places with your group'));
  } finally {
    f.restore();
  }
});

test('Create plan is inside the make screen as a third mode, and its text lives in the onboarding catalog', () => {
  const make = require('node:fs').readFileSync(path.join(ROOT, `${DIR}/make.tsx`), 'utf8');
  const plan = require('node:fs').readFileSync(path.join(ROOT, `${DIR}/create-plan.tsx`), 'utf8');
  assert.match(make, /useState<'make' \| 'import' \| 'plan'>/);
  assert.match(make, /import \{ CreatePlan \} from '\.\/create-plan';/);
  assert.match(make, /mode === 'plan' \? \(\s*<CreatePlan/);
  for (const id of [
    'onboarding:firstSession.plan.title',
    'onboarding:firstSession.plan.group.purpose',
    'onboarding:firstSession.plan.group.audience',
    'onboarding:firstSession.plan.group.features',
    'onboarding:firstSession.plan.group.look',
    'onboarding:firstSession.plan.group.ideas',
    'onboarding:firstSession.plan.ownLabel',
    'onboarding:firstSession.plan.write',
    'onboarding:firstSession.plan.skip',
    'onboarding:firstSession.plan.back',
    'onboarding:firstSession.plan.review.title',
    'onboarding:firstSession.plan.confirm',
    'onboarding:firstSession.plan.edit',
  ]) {
    assert.ok(plan.includes(id) || require('node:fs').readFileSync(path.join(ROOT, `${DIR}/plan-fallback.ts`), 'utf8').includes(id) || make.includes(id),
      id);
    assert.ok(message(id), id);
  }
  assert.equal(message('onboarding:firstSession.make.planLink'), 'Create plan (advanced)');
  assert.equal(message('onboarding:firstSession.plan.title'), 'Create plan');
  assert.equal(message('onboarding:firstSession.plan.group.purpose'), 'What it\'s for');
  assert.equal(message('onboarding:firstSession.plan.group.audience'), 'Who it\'s for');
  assert.equal(message('onboarding:firstSession.plan.group.features'), 'Core features');
  assert.equal(message('onboarding:firstSession.plan.group.look'), 'Look and feel');
  assert.equal(message('onboarding:firstSession.plan.group.ideas'), 'Ideas you may not have thought of');
  assert.equal(message('onboarding:firstSession.plan.ownLabel'), 'Anything else you want in it?');
  assert.equal(message('onboarding:firstSession.plan.write'), 'Write my plan');
  assert.equal(message('onboarding:firstSession.plan.skip'), 'Skip');
  assert.equal(message('onboarding:firstSession.plan.back'), 'Back');
  assert.equal(message('onboarding:firstSession.plan.review.title'), 'Review your plan');
  assert.equal(message('onboarding:firstSession.plan.section.scope'), 'Scope');
  assert.equal(message('onboarding:firstSession.plan.section.order'), 'Build order');
  assert.equal(message('onboarding:firstSession.plan.section.outcome'), 'Expected outcome');
  assert.equal(message('onboarding:firstSession.plan.confirm'), 'Confirm plan');
  assert.equal(message('onboarding:firstSession.plan.edit'), 'Edit plan');
  // No em dashes in any added message.
  for (const id of [
    'onboarding:firstSession.make.planLink',
    'onboarding:firstSession.plan.title',
    'onboarding:firstSession.plan.review.intro',
    'onboarding:firstSession.plan.confirmed.intro',
    'onboarding:firstSession.plan.fallback.scope',
    'onboarding:firstSession.plan.fallback.features',
  ]) assert.doesNotMatch(message(id), /\u2014/);
});
