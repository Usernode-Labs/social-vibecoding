'use strict';

// #7421: a change's "Checks failing · N" tag opens the list of what failed.
//
// The tag on a change's row is a button now, and the list under it is read
// from the endpoint the change's Testing card already reads, shows each
// failure's name and one-line reason, marks an advisory check as not
// blocking, and links a route path to that page of the change's preview.
//
// This file runs the panel against a hand-stepped React (effects included,
// which renderToStaticMarkup never runs) and a stub fetch, and renders the
// Workshop row's tag through the row itself. It also reads app-view.js for
// the two places the classic script had to change: the tag's spec carries the
// session id, and a press inside the panel does not open the change.
//
// Run with: node --test tests/failed-checks-expander.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, createElement, renderToHtml } = require('./lib/render-tsx');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const PANEL = 'frontend/src/features/dev-board/card/failed-checks.tsx';
const ROW = 'frontend/src/features/dev-board/workshop/work-row.tsx';
const t = englishPlatformI18n().t;

// ── A React small enough to step through (after dialog-suspend-exit) ─────

function createFakeReact() {
  const slots = [];
  let cursor = 0;
  let renderFn = null;
  let scheduled = false;
  let passive = [];
  let unmounted = false;

  const changed = (prev, next) =>
    !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));
  const slot = (init) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = init();
    return slots[i];
  };

  const React = {
    useState(initial) {
      const s = slot(() => {
        const state = { value: initial };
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
    useEffect(effect, deps) {
      const s = slot(() => ({ fresh: true, deps: undefined, cleanup: undefined }));
      if (!s.fresh && !changed(s.deps, deps)) return;
      s.fresh = false;
      s.deps = deps;
      passive.push(() => {
        if (typeof s.cleanup === 'function') s.cleanup();
        s.cleanup = effect();
      });
    },
    useRef: (current) => slot(() => ({ current })),
  };

  function schedule() {
    if (scheduled || unmounted) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!unmounted) render();
    });
  }
  function render() {
    cursor = 0;
    passive = [];
    renderFn();
    for (const run of passive) run();
  }

  return {
    React,
    mount(fn, take) {
      renderFn = () => take(fn());
      render();
    },
    unmount() {
      unmounted = true;
      for (const s of slots) if (s && typeof s.cleanup === 'function') s.cleanup();
    },
  };
}

const jsx = (type, props, key) => ({ type, props: { ...(props || {}), ...(key != null ? { key } : {}) }, key });
const JSX_RUNTIME = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: Symbol.for('react.fragment') };

/** Every element in a fake render tree with a `type` tag and props. */
function elements(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) elements(child, out); return out; }
  if (node.props) { out.push(node); elements(node.props.children, out); }
  return out;
}
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return node.props ? textOf(node.props.children) : '';
}
const buttonByText = (tree, words) => elements(tree).find(
  (el) => el.type === 'button' && textOf(el).includes(words));
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const spy = () => {
  const f = (...args) => { f.mock.calls.push(args); };
  f.mock = { calls: [] };
  return f;
};

// ── The panel ────────────────────────────────────────────────────────────

function panelHarness(responder) {
  const calls = [];
  const fake = createFakeReact();
  const fetch = (url, init) => {
    calls.push({ url, init });
    return responder(url, calls.length);
  };
  const mod = loadTsx(PANEL, {
    stubs: {
      react: fake.React,
      'react/jsx-runtime': JSX_RUNTIME,
      'react/jsx-dev-runtime': JSX_RUNTIME,
      '@/components/ui/icons': { ChevronDownIcon: (p) => ({ type: 'chevron', props: p }) },
      '../../../lib/i18n/react': { useMessages: () => t },
    },
  });
  return { mod, fake, calls, fetch };
}

const json = (body) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });

const SAMPLE = {
  session: {
    test_results: [
      { name: 'Home shows the welcome card', path: '/', status: 'fail', failureReason: 'Expected text "Selamat datang" was not on the page.' },
      {
        name: 'Repo unit suite (npm test) passes', path: 'package.json', status: 'fail', index: -3,
        failureReason: '1 test failed | # tests 26 | # pass 25 | # fail 1',
        failureDetails: [{ test: 'language.test.js > saves', file: 'tests/language.test.js', excerpt: 'error: "expected Simpan but got Save"' }],
      },
      { name: 'Content rules', path: 'README.md', status: 'fail', advisory: true, failureReason: 'No reason was recorded.' },
    ],
  },
};

test('failureRows puts blocking before advisory, links only a page path, and cuts the reason to a line', () => {
  const { mod } = panelHarness(() => json(SAMPLE));
  const rows = mod.failureRows(SAMPLE.session.test_results);
  assert.deepEqual(rows.map((r) => r.name), [
    'Home shows the welcome card',
    'Repo unit suite (npm test) passes',
    'Content rules',
  ]);
  assert.equal(rows[0].path, '/');
  assert.equal(rows[1].path, null, 'a file path is not a page of the app');
  assert.equal(rows[1].reason, 'language.test.js > saves: expected Simpan but got Save');
  assert.equal(rows[2].advisory, true);
  // The grouped tally is dropped: the reason is the first ` | ` part.
  const long = mod.failureRows([{ name: 'x', status: 'fail', failureReason: `${'a'.repeat(300)} | # tests 1` }]);
  assert.equal(long[0].reason.length, 160);
  assert.ok(long[0].reason.endsWith('…'));
});

test('the panel reads the failing checks and lists them with links', async () => {
  const window = { AppView: { ensureStaging: spy(), openTopic: spy() } };
  global.window = window;
  const { mod, fake, calls, fetch } = panelHarness(() => json(SAMPLE));
  global.fetch = fetch;
  let tree = null;
  fake.mount(() => mod.FailedChecks({ sessionId: 40 }), (next) => { tree = next; });

  assert.equal(calls[0].url, '/api/sessions/40/checks?results=failing');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.ok(textOf(tree).includes(message('changes:failedChecks.loading')));

  await tick();
  await tick();
  const text = textOf(tree);
  assert.match(text, /Home shows the welcome card/);
  assert.match(text, /Expected text "Selamat datang" was not on the page\./);
  assert.match(text, /language\.test\.js > saves: expected Simpan but got Save/);
  assert.ok(text.includes(message('changes:failedChecks.advisory')));
  assert.doesNotMatch(text, /shown\./, 'nothing is cut, so there is no count note');

  // The route path is the only link, and it opens the preview at that page.
  const link = elements(tree).find((el) => el.type === 'button' && textOf(el).includes(message('changes:failedChecks.openPage', { path: '/' })));
  assert.ok(link, 'the route row has its preview link');
  assert.equal(elements(tree).filter((el) => el.type === 'button'
    && /Open .* in the preview/.test(textOf(el))).length, 1, 'a file path gets no link');
  link.props.onClick();
  assert.deepEqual(window.AppView.ensureStaging.mock.calls[0], [40, '', { md: null, path: '/' }, {}]);

  buttonByText(tree, message('changes:failedChecks.seeAll')).props.onClick();
  assert.deepEqual(window.AppView.openTopic.mock.calls[0], ['proposal', 40]);
  fake.unmount();
  delete global.window;
  delete global.fetch;
});

test('the panel shows the first 12 of the read and counts the rest', async () => {
  const rows = Array.from({ length: 24 }, (_, i) => ({ name: `Check ${i + 1}`, path: '/p', status: 'fail', failureReason: 'failed' }));
  const window = { AppView: { ensureStaging: spy(), openTopic: spy() } };
  global.window = window;
  const { mod, fake, fetch } = panelHarness(() => json({ session: { test_results: rows } }));
  global.fetch = fetch;
  let tree = null;
  fake.mount(() => mod.FailedChecks({ sessionId: 40 }), (next) => { tree = next; });
  await tick();
  await tick();
  const text = textOf(tree);
  assert.match(text, /Check 12/);
  assert.doesNotMatch(text, /Check 13/);
  assert.ok(text.includes(message('changes:failedChecks.shown', { shown: 12, count: 24 })));
  assert.ok(text.includes(message('changes:failedChecks.seeAll')));
  fake.unmount();
  delete global.window;
  delete global.fetch;
});

test('an unreadable checks read says so, and Try again reads it once more', async () => {
  const window = { AppView: { ensureStaging: spy(), openTopic: spy() } };
  global.window = window;
  const { mod, fake, calls, fetch } = panelHarness((url, n) => (n === 1
    ? Promise.resolve({ ok: false, json: () => Promise.resolve({}) })
    : json(SAMPLE)));
  global.fetch = fetch;
  let tree = null;
  fake.mount(() => mod.FailedChecks({ sessionId: 40 }), (next) => { tree = next; });
  await tick();
  await tick();
  assert.ok(textOf(tree).includes(message('changes:failedChecks.error')));
  buttonByText(tree, message('changes:failedChecks.retry')).props.onClick();
  await tick();
  await tick();
  assert.equal(calls.length, 2);
  assert.match(textOf(tree), /Home shows the welcome card/);
  fake.unmount();
  delete global.window;
  delete global.fetch;
});

// ── The tag on the row ───────────────────────────────────────────────────

test('the Checks failing tag on a Workshop row is a button with an arrow', () => {
  const card = {
    key: 'session:40', cls: '', attrs: { 'data-proposal-row': '40' }, icon: null,
    title: { text: 'Terjemahkan seluruh UI ke Bahasa Indonesia', title: 'Terjemahkan seluruh UI ke Bahasa Indonesia' },
    meta: [], pill: null, linked: [], badges: [], chatCount: null, actions: [],
    rail: { chevron: false }, extra: [], dense: false, uncapped: true,
  };
  const brief = {
    kind: 'change', noun: 'change', n: 9172, by: 'tabascorudi4_72815', mine: true, requested: false,
    category: '', replies: 0, linked: [], closed: [], stage: 'vote', at: 0,
    tags: [{ label: 'Checks failing · 24', tone: 'bad', failed: { sessionId: 40, count: 24 } }],
    vote: null, ago: '2d ago',
  };
  const html = renderToHtml(createElement(
    loadTsx(ROW).WorkRow, { row: { t: 'card', key: 'session:40', card, brief }, slug: 'colmek-555311', variant: 'board' }));
  assert.match(html, /<button[^>]*data-failed-toggle=""/, 'the tag is a button');
  assert.match(html, /<button[^>]*aria-expanded="false"/, 'and it says the list is closed');
  assert.match(html, /aria-label="Checks failing · 24, Show which checks failed"/);
  assert.match(html, /Checks failing · 24/);
  assert.doesNotMatch(html, /rotate-180/, 'the arrow turns only while the list is open');
  assert.match(html, /data-state-tag="plain"/, 'the tag keeps its one look');

  // The list opens under the row when the tag is pressed (work-row.tsx).
  const src = fs.readFileSync(path.join(ROOT, ROW), 'utf8');
  assert.match(src, /const \[failedOpen, setFailedOpen\] = useState\(false\)/);
  assert.match(src, /failedOpen && failedTag && failedTag\.failed/);
  assert.match(src, /<FailedChecks sessionId=\{failedTag\.failed\.sessionId\} \/>/);
});

test('app-view.js gives the failing tag its session id, and a press in the list does not open the change', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/app-view.js'), 'utf8');
  const start = src.indexOf('  statusTagSpecs(item, opts) {');
  const spec = src.slice(start, src.indexOf('\n  },\n', start));
  assert.match(spec, /r\.key === 'checks_failing' && r\.count && p\.id != null/);
  assert.match(spec, /failed: \{ sessionId: Number\(p\.id\), count: r\.count \}/);
  assert.match(src, /const withFailed = s\.failed \? \{ \.\.\.tag, failed: s\.failed \} : tag;/);
  assert.match(src, /closest\('a, button, input, form, \[data-failed-checks\]'\)/);
});
