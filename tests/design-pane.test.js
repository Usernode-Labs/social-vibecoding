'use strict';

// #6071: a design thread's pane and the frame it draws a version in
// (frontend/src/features/messages/design-pane.tsx, frontend/src/features/
// artifact/frame.tsx), and the way in. 1 Nov 2026 (C1): the screen picker
// retired; the bot draws a screen from words in any private thread
// (tests/design-anywhere.test.js pins the drawing and the preview column).
//
// What this pins:
//   1. A version is drawn under a policy that loads nothing from anywhere but
//      this site and lets nothing out (no fetch, frame, form or <base>), in
//      a frame of its own origin that may run scripts and nothing else; the
//      pin helper goes first in its head, before any of the design's own.
//   2. A Homeroom page is drawn with today's stylesheets, not the build's it
//      was captured on.
//   3. The pane's first render reads nothing (the design loads in an
//      effect), and its words come from the catalog.
//   4. A design thread is a thread whose first message is the bot's
//      opened_design line, or (1 Nov 2026) one the bot said a version in.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// The frame a version is drawn in, its policy and its helper are the one
// frame's now (frontend/src/features/artifact/): tests/artifact-frame.test.js.

test('the pane reads nothing in its first render, and says it is opening, in words that fit a design or a page', () => {
  const calls = [];
  const api = new Proxy({}, { get: (_t, name) => (...args) => { calls.push(name); return new Promise(() => {}); } });
  const { DesignPane, isDesignRoot } = loadTsx('frontend/src/features/messages/design-pane.tsx', {
    stubs: {
      './api': api,
      './store': { loadReplyThread: () => Promise.resolve(), useMessagesSnapshot: () => ({ thread: null }) },
    },
  });
  const html = renderToHtml(createElement(DesignPane, { conversationId: 4, rootId: 9, view: 'preview', onView: () => {} }));
  assert.deepEqual(calls, [], 'no request in the first render');
  // Until the thread is read nobody knows whether it holds a design or a plain page, so it is named for neither.
  assert.match(html, new RegExp(`<section class="messages-design-pane" data-design-pane="9" data-design-view="preview" aria-label="${message('messages:design.pane.labelOpening')}">`));
  assert.match(html, new RegExp(message('messages:design.pane.opening').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ' '), /design/i, 'and a page is never called a design');
  assert.doesNotMatch(html, /<iframe/, 'the frame waits for the design');
  assert.equal(isDesignRoot({ sender: { bot: true }, metadata: { homeroomBot: { kind: 'opened_design' } } }), true);
  assert.equal(isDesignRoot({ sender: { bot: false }, metadata: { homeroomBot: { kind: 'opened_design' } } }), false);
  assert.equal(isDesignRoot({ sender: { bot: true }, metadata: { homeroomBot: { kind: 'opened_draft' } } }), false);
  const { isDesignThread } = loadTsx('frontend/src/features/messages/design-pane.tsx', {
    stubs: { './api': api, './store': { loadReplyThread: () => Promise.resolve(), useMessagesSnapshot: () => ({ thread: null }) } },
  });
  const plus = { sender: { bot: true }, metadata: { homeroomBot: { kind: 'opened_thread' } } };
  assert.equal(isDesignThread(plus, []), false, 'a "+" thread with no version said in it');
  assert.equal(isDesignThread(plus, [{ sender: { bot: true }, metadata: { homeroomBot: { kind: 'design_version', designVersion: 1 } } }]), true, 'any thread the bot said a version in');
  assert.equal(isDesignThread(plus, [{ sender: { bot: false }, metadata: { homeroomBot: { designVersion: 1 } } }]), false, 'only the bot says one');
});

// ── A page fills the pane; a design is still drawn at its captured size ──
//
// 7 Dec 2026: a page the bot wrote (a table, a write-up) is a document, so
// the pane draws its frame at the stage's whole size with no transform; a
// designed screen keeps the captured-size frame scaled to fit.

// A React small enough to step through, so the pane's effects (which read
// the artifact) run. JSX stays real: only the hooks are here.
function steppingReact() {
  const slots = [];
  let cursor = 0;
  let renderFn = null;
  let unmounted = false;
  let scheduled = false;
  let passive = [];
  let last = null;
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
  const slot = (init) => { const i = cursor++; if (!(i in slots)) slots[i] = init(); return slots[i]; };
  const schedule = () => {
    if (scheduled || unmounted) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; if (!unmounted) render(); });
  };
  const React = {
    __esModule: true,
    useRef: (current) => slot(() => ({ current })),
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
    useMemo(factory, deps) {
      const s = slot(() => ({ fresh: true, deps: undefined, value: undefined }));
      if (s.fresh || changed(s.deps, deps)) { s.fresh = false; s.deps = deps; s.value = factory(); }
      return s.value;
    },
    useCallback: (fn, deps) => React.useMemo(() => fn, deps),
    useEffect(effect, deps) {
      const s = slot(() => ({ fresh: true, deps: undefined, cleanup: undefined }));
      if (!s.fresh && !changed(s.deps, deps)) return;
      s.fresh = false;
      s.deps = deps;
      passive.push(() => { if (typeof s.cleanup === 'function') s.cleanup(); s.cleanup = effect(); });
    },
    useSyncExternalStore: (_subscribe, get) => get(),
    memo: (fn) => fn,
    forwardRef: (fn) => fn,
  };
  function render() {
    cursor = 0;
    passive = [];
    last = renderFn();
    const queued = passive;
    passive = [];
    for (const run of queued) run();
    return last;
  }
  return {
    React,
    mount(fn) { renderFn = fn; last = render(); return last; },
    current() { return last; },
    unmount() { unmounted = true; for (const s of slots) if (s && typeof s.cleanup === 'function') s.cleanup(); },
  };
}

function walkTree(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  const children = node.props && node.props.children;
  for (const child of Array.isArray(children) ? children : children != null ? [children] : []) walkTree(child, visit);
}

function findIn(tree, pred) {
  let found = null;
  walkTree(tree, (node) => { if (!found && node.props && pred(node)) found = node; });
  return found;
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function drawPane(kind) {
  const design = {
    artifactId: 3, artifacts: [{ artifactId: 3 }], kind, rootId: 9, conversationId: 4, state: 'open',
    number: null, app: null, title: 'Votes this week', surface: 'new', route: null,
    width: 1280, height: 800, latest: 1, versions: [{ version: 1, author: 'bot', note: null, messageId: null }],
  };
  const api = {
    getDesign: async () => design,
    getDesignVersion: async () => ({ version: 1, html: '<h2>Votes this week</h2>' }),
    sendMessage: async () => ({}),
  };
  const stepper = steppingReact();
  const { DesignPane } = loadTsx('frontend/src/features/messages/design-pane.tsx', {
    stubs: {
      react: stepper.React,
      './api': api,
      './store': { loadReplyThread: () => Promise.resolve(), useMessagesSnapshot: () => ({ thread: null }) },
      '../detail/detail-card': { DetailActions: () => null, useDetailCard: () => false, useDetailLabel: () => {}, versionWords: () => null },
      '../design/pictures': { inlinePictures: async (html) => html },
      '../../lib/i18n/react': { useMessages: () => (id) => id },
    },
  });
  stepper.mount(() => DesignPane({ conversationId: 4, rootId: 9, view: 'preview', onView: () => {} }));
  await settle();
  return stepper;
}

test('a page is drawn at the stage\'s full size, and a design at its captured size, scaled', async (t) => {
  const realWindow = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  t.after(() => { globalThis.window = realWindow; });
  // A page fills the stage: no inline wrapper size, and the frame itself is
  // 100% x 100% with no transform, so the page reflows and scrolls inside it.
  const page = (await drawPane('page')).current();
  const pageStage = findIn(page, (node) => node.type === 'div' && String(node.props.className).includes('messages-design-stage'));
  assert.ok(pageStage, 'the stage is drawn');
  assert.equal(pageStage.props['data-artifact-kind'], 'page');
  const pageFrame = findIn(page, (node) => typeof node.type === 'function' && node.type.name === 'ArtifactFrame');
  assert.ok(pageFrame, 'the frame is drawn');
  assert.deepEqual(pageFrame.props.style, { width: '100%', height: '100%', border: 0, background: '#fff', display: 'block' });
  const pageWrapper = findIn(page, (node) => node.type === 'div' && String(node.props.className).includes('rounded-xl') && String(node.props.className).includes('flex-1'));
  assert.ok(pageWrapper, 'the frame\'s box grows into the stage');
  assert.equal(pageWrapper.props.style, undefined, 'the box takes the stage\'s size, not a stored one');
  assert.match(String(pageWrapper.props.className), /rounded-xl/);
  assert.match(String(pageWrapper.props.className), /shadow-\[0_0_0_1px_var\(--app-sheet-line\)\]/);
  // A design keeps today's drawing: the captured size, scaled to fit.
  const design = (await drawPane('design')).current();
  const designStage = findIn(design, (node) => node.type === 'div' && String(node.props.className).includes('messages-design-stage'));
  assert.equal(designStage.props['data-artifact-kind'], 'design');
  const designFrame = findIn(design, (node) => typeof node.type === 'function' && node.type.name === 'ArtifactFrame');
  assert.equal(designFrame.props.style.width, 1280);
  assert.equal(designFrame.props.style.height, 800);
  assert.match(String(designFrame.props.style.transform), /^scale\(/);
  // And the stage stops scrolling for a page, so only the frame scrolls.
  const css = read('public/css/app.css');
  assert.match(css, /\.messages-design-stage\[data-artifact-kind="page"\] \{ display: flex; flex-direction: column; overflow: hidden; \}/);
});

// #6143 (2 Nov 2026): a phone-width drawing sat against the pane's left edge,
// and the version picker was cut at 16rem with the header's room to spare.
test('a drawing narrower than the pane is centred, and the version picker takes the header\'s width', () => {
  const pane = read('frontend/src/features/messages/design-pane.tsx');
  const classesOf = (re, what) => {
    const found = pane.match(re);
    assert.ok(found, what);
    return found[1].split(/\s+/);
  };
  const frameBox = classesOf(/style=\{\{ width: Math\.round\(design\.width \* scale\), height: Math\.round\(design\.height \* scale\) \}\} className="([^"]+)"/,
    'the frame\'s wrapper, sized to the scaled drawing');
  assert.ok(frameBox.includes('mx-auto'), 'centred in the stage; one scaled to fit fills it anyway');
  assert.ok(frameBox.includes('relative'));
  const picker = classesOf(/<select\s+className="([^"]+)"[\s\S]*?data-design-version=""/, 'the version picker');
  assert.ok(!picker.includes('max-w-[16rem]'), 'no fixed cap');
  assert.ok(picker.includes('max-w-full'), 'as wide as the header lets it be');
  assert.ok(picker.includes('min-w-0') && picker.includes('truncate'), 'and cut short only when the header runs out of room');
});

// #6350: the Request card's box starts with what the bot said about the
// version being filed, so filing never begins blank; the capture's own note
// marks the starting screen, so it is not a description of a change.
test('the Request card starts its notes from the version being filed, never the capture', () => {
  const api = new Proxy({}, { get: (_t, name) => () => { throw new Error(`the first render reads nothing (${String(name)})`); } });
  const { ProposeCard } = loadTsx('frontend/src/features/messages/design-pane.tsx', {
    stubs: {
      './api': api,
      './store': { loadReplyThread: () => Promise.resolve(), useMessagesSnapshot: () => ({ thread: null }) },
    },
  });
  const design = {
    rootId: 9,
    title: 'Plots',
    latest: 3,
    versions: [
      { version: 1, author: 'capture', note: 'As it is now' },
      { version: 2, author: 'bot', note: 'Both lists drawn in full' },
      { version: 3, author: 'bot', note: null },
    ],
  };
  const notesOf = (version) => {
    const html = renderToHtml(createElement(ProposeCard, { design, version, onClose: () => {}, onDone: () => {} }));
    const box = html.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/);
    assert.ok(box, 'the What changes, and why box is drawn');
    return box[1];
  };
  assert.equal(notesOf(2), 'Both lists drawn in full', 'the version filed has a note');
  assert.equal(notesOf(3), 'Both lists drawn in full', 'a version with no note falls back to the newest earlier one');
  assert.equal(notesOf(1), '', 'the capture is skipped: it is the screen as it is now, not a change');
});

test('Messages draws the pane for a design thread, and the bot\'s new thread opens one', () => {
  const index = read('frontend/src/features/messages/index.tsx');
  assert.match(index, /const designOpen = !!designRootId && isDesignRoot\(designRoot\);/);
  assert.match(index, /<DesignPane conversationId=\{snap\.route\.conversationId\} rootId=\{designRootId\} view=\{designView\} onView=\{setDesignView\} \/>/);
  const css = read('public/css/app.css');
  assert.match(css, /\.messages-layout\.messages-has-design > \.messages-thread-pane \{ display: none; \}/);
  // Not the mark's menu any more, and (1 Nov 2026) no screen picker either:
  // the bot draws a screen from words, so nothing goes to a screen to pick.
  const sheet = read('frontend/src/features/app-context/app-context-sheet.tsx');
  assert.doesNotMatch(sheet, /improve-row-design|designThisScreen|agent:menu\.designScreen/);
  assert.doesNotMatch(read('frontend/src/features/improve/actions.tsx'), /improve-row-design/);
  assert.throws(() => message('agent:menu.designScreen'));
  for (const gone of ['frontend/src/features/design/pick.tsx', 'frontend/src/features/design/start.ts']) {
    assert.equal(fs.existsSync(path.join(ROOT, gone)), false, `${gone} retired`);
  }
  assert.throws(() => message('messages:design.pick.use'));
  assert.doesNotMatch(read('frontend/src/features/messages/new-thread.tsx'), /startScreenPick|data-bot-new-thread-pick/);
  assert.doesNotMatch(read('frontend/src/features/messages/bot-question.tsx'), /action\.type === 'design'|startScreenPick/);
  // No 'design': an old Pick the screen button is no longer drawn ('make' is
  // Make the project's sheet, bot-make.tsx; 'nudge' the vote card's Nudge,
  // bot-nudge.tsx).
  assert.match(read('frontend/src/features/messages/api.ts'), /const BOT_ACTION_TYPES = new Set\(\['server', 'open', 'prompt', 'preview', 'vote', 'reply', 'invite', 'make', 'nudge'\]\);/,
    'an old Pick the screen button is no longer drawn');
});

test('the bridge answers a capture only to Homeroom, and its mirror is the same file', () => {
  const bridge = read('public/usernode-bridge/v1/bridge.js');
  const block = bridge.slice(bridge.indexOf('/* __USERNODE_CAPTURE_BEGIN__ */'), bridge.indexOf('/* __USERNODE_CAPTURE_END__ */'));
  assert.ok(block.length > 0);
  assert.match(block, /if \(e\.source !== window\.parent\) return;/);
  assert.match(block, /if \(!allowed \|\| from !== allowed\) return;/);
  assert.match(block, /window\.parent\.postMessage\(fields, allowed\)/, 'the reply goes to the platform origin alone');
  assert.match(block, /type === "password"/, 'a password never leaves');
  assert.match(block, /location\.pathname/, 'the address without its query');
  assert.doesNotMatch(block, /location\.search|location\.href/);
  assert.equal(read('public/usernode-bridge.js'), bridge);
});

// #6261, a design frame drawing its own picture: the one frame's helper,
// tests/artifact-frame.test.js.

test('the design routes are the owner\'s taps: same-origin and limited, and a pin rides only when it checks out', () => {
  const routes = read('src/routes/conversations.js');
  assert.match(routes, /router\.post\('\/api\/conversations\/homeroom-bot\/designs', conversationActionLimiter, sameOriginBrowserOnly,/);
  assert.match(routes, /router\.post\('\/api\/conversations\/homeroom-bot\/designs\/:rootId\/propose', conversationActionLimiter, sameOriginBrowserOnly,/);
  assert.match(routes, /if \(!pin\) return res\.status\(400\)/);
  assert.match(routes, /delete input\.design_pin;/, 'nothing else of the pin reaches the message');
  assert.match(read('server.js'), /req\.path === '\/api\/conversations\/homeroom-bot\/designs'\) \{\n\s+return express\.json\(\{ limit: '1mb' \}\)/);
});

test('phone review #132: on a phone the artifact is edge to edge, the head is one row, and a version is never bare', () => {
  const css = read('public/css/app.css');
  assert.match(css, /html #ai-screen\[data-ai-preview="full"\] \.ai-preview-pane \.detail-card-body\[data-detail-body="design"\] \{\s+margin-inline: -12px; margin-bottom: -8px; border-radius: 0; background: none; box-shadow: none;\s+\}/);
  assert.match(css, /html #ai-screen\[data-ai-preview="full"\] \.detail-card-body\[data-detail-body="design"\] \.messages-design-stage \{ padding: 0; \}/);
  assert.match(css, /#ai-screen\[data-ai-preview="full"\] \.detail-card-head \{ flex-wrap: nowrap; \}/);
  assert.match(css, /#ai-screen\[data-ai-preview="full"\] \.detail-card-disc\[data-detail-close="back"\] \{ background: var\(--dc-raised\);/);
  assert.match(css, /\.detail-card-scrim \{ display: block; position: fixed; inset: 0; z-index: 59;/);
  // Comment keeps its word beside a thread and is a glyph with that word as its name on a phone.
  const pane = read('frontend/src/features/messages/design-pane.tsx');
  assert.match(pane, /<ChatIcon className="detail-card-glyph h-\[18px\] w-\[18px\] shrink-0" aria-hidden="true" \/>\s+<span className="detail-card-word">\{commentWord\}<\/span>/);
  // A version with no note says when it was made, in both pickers.
  const { versionWords } = loadTsx('frontend/src/features/detail/detail-card.tsx');
  assert.equal(versionWords({ note: 'A darker title', at: '2026-11-20T10:00:00Z' }), 'A darker title');
  assert.ok(versionWords({ note: null, at: '2026-11-20T10:00:00Z' }), 'a date in place of a note');
  assert.equal(versionWords({ note: null, at: null }), null);
  assert.match(pane, /versionWords\(v\) \? t\('messages:design\.pane\.versionNote', \{ version: v\.version, note: versionWords\(v\) \}\)/);
  assert.match(read('frontend/src/features/detail/detail-card.tsx'), /note: versionWords\(v\),/);
  assert.match(read('frontend/src/features/messages/api.ts'), /at: text\(pick\(row, 'at'\)\) \|\| null,/);
});

test('phone review #92 and S6: a ring on every app icon in dark, and a private thread keeps its way back while typing', () => {
  const css = read('public/css/app.css');
  assert.match(css, /\.dark :is\(\.app-icon-tile, img\[src\$="\/brand\/homeroom-mark\.png"\]:not\(\.platform-mark-tile\)\) \{\s+outline: 1px solid rgba\(255, 255, 255, 0\.14\);\s+outline-offset: -1px;\s+\}/);
  assert.match(css, /html\.platform-kb-short:root #ai-screen \.dev-request:has\(\.dev-thread-card\) > \.dev-request-back:not\(:empty\) \{\s+display: flex;\s+\}/);
});
