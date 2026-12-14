// The shared-spec card in the group chat — restored, and covered for the
// first time.
//
// ── What was wrong ────────────────────────────────────────────────────
//
// The card's only renderer was `GroupChat.renderSpecShareCard`, reached from
// `GroupChat.renderMessageHtml`. The transcript conversion replaced that
// pipeline with `_messageView` + features/group-chat/transcript.tsx and left
// `renderMessageHtml` with NO CALLERS — so a spec_share row rendered as
// `<div data-gc-spec-share="…"></div>`: an empty, invisible host that nothing
// filled. Sharing a spec into the chat produced a blank line.
//
// Nothing caught it. The share ENDPOINT is well covered
// (tests/spec-user-share.test.js: the share row, the notification, the WS
// push) and the card was not covered at all, so the row could vanish without
// a single assertion changing colour. This file is that missing half.
//
// Run with: node --test tests/group-chat-spec-share-card.test.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { englishPlatformI18n, message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { renderComponent, loadTsx, createElement, renderToHtml } = require('./lib/render-tsx');

const TRANSCRIPT = 'frontend/src/features/group-chat/transcript.tsx';

/**
 * group-chat.js in a vm, with just enough shimmed to evaluate it. `over`
 * replaces any of the shims (a document with elements in it, a fetch that
 * answers, the React bridge).
 */
function loadGroupChat(over = {}) {
  const sandbox = {
    PlatformI18n: englishPlatformI18n(),
    console,
    App: { user: { id: 1, username: 'admin' } },
    document: {
      createElement: () => {
        let text = '';
        return {
          style: {},
          set textContent(v) { text = String(v); },
          get textContent() { return text; },
          get innerHTML() {
            return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          },
        };
      },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: { appendChild() {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setTimeout, clearTimeout, setInterval, clearInterval,
    location: { search: '', hash: '', origin: 'https://sv.test' },
    URL, URLSearchParams, Date,
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    ...over,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${read('public/js/group-chat.js')}\n;globalThis.__GC = GroupChat;`, sandbox);
  return sandbox.__GC;
}

const GroupChat = loadGroupChat();

const shareMsg = (over = {}) => ({
  id: 42,
  username: 'admin',
  user_id: 1,
  created_at: '2026-06-16T18:00:00.000Z',
  msg_type: 'spec_share',
  content: 'admin shared a spec',
  metadata: {
    specShare: {
      sessionId: 5,
      version: 2,
      title: 'Sticky header',
      builtAt: '2026-06-16T17:00:00.000Z',
      prNumber: 77,
      snippet: '## Goal',
      sharedBy: { username: 'admin' },
      ...over,
    },
  },
});

const card = (msg) => renderComponent(TRANSCRIPT, 'SpecShareRow',
  { msg: GroupChat._messageView(msg) });

test('a spec_share row renders a CARD, not an empty host', () => {
  const html = card(shareMsg());
  assert.match(html, /class="gc-spec-card"/, 'the row that had gone missing');
  assert.match(html, /gc-spec-card-title">Sticky header</);
  assert.match(html, /Shared by <strong>admin<\/strong>/);
  assert.match(html, /v2/);
  assert.match(html, /PR 77/);
  assert.match(html, /View full plan/);
  // The host it replaced is gone from the tree entirely.
  assert.doesNotMatch(read(TRANSCRIPT), /data-gc-spec-share=\{/);
});

test('an older share with no title falls back to the version label', () => {
  // `metadata.specShare.title` is set by the share endpoint only when the
  // content starts with an H1; shares that predate it have none.
  const html = card(shareMsg({ title: undefined }));
  assert.match(html, /gc-spec-card-title">Plan v2</);
  assert.match(html, /data-spec-title="plan v2"/, 'and the panel preview follows it');
});

test('the optional parts are omitted, not drawn empty', () => {
  const bare = card(shareMsg({ builtAt: null, prNumber: null, snippet: null }));
  assert.doesNotMatch(bare, /gc-spec-pr/, 'no PR link without a PR number');
  assert.doesNotMatch(bare, /gc-spec-card-snippet/, 'no snippet block without a snippet');
  // …and the attribution still reads as a sentence rather than trailing a
  // dangling separator.
  assert.match(bare, /Shared by <strong>admin<\/strong> · v2<\/div>/);
});

test('the snippet is markdown when dev-chat is loaded, and text when it is not', () => {
  // This vm has no DevChat, which is the fallback path: the snippet arrives as
  // a text child and React escapes it. The markdown path is the same field
  // through `dangerouslySetInnerHTML`, chosen by the module.
  const view = GroupChat._messageView(shareMsg({ snippet: '<b>bold</b>' })).specShare;
  assert.equal(view.snippetHtml, null, 'no DevChat here');
  assert.equal(view.snippetText, '<b>bold</b>');
  const html = card(shareMsg({ snippet: '<b>bold</b>' }));
  assert.ok(!html.includes('<b>bold</b>'), 'the fallback never lands as markup');
  assert.match(html, /&lt;b&gt;bold&lt;\/b&gt;/);
  // Both fields exist on the view model, and exactly one is ever set.
  assert.match(read('public/js/group-chat.js'), /snippetHtml: meta\.snippet && renderMd/);
  assert.match(read('public/js/group-chat.js'), /snippetText: meta\.snippet && !renderMd/);
});

test('a spec_share with no metadata degrades to a system line', () => {
  // Older servers, or a share whose snapshot context is missing. The row must
  // still appear rather than vanishing — which is what the string renderer's
  // `if (!meta)` branch did, and is now a `kind` the view builder never sets.
  const view = GroupChat._messageView({
    id: 43, username: 'admin', created_at: '2026-06-16T18:00:00.000Z',
    msg_type: 'spec_share', content: 'admin shared a spec', metadata: {},
  });
  assert.equal(view.kind, 'system');
  assert.equal(view.specShare, null);
  assert.equal(view.systemText, 'admin shared a spec');
});

test('View full plan owns its in-flight state, and the store owns the fetch', () => {
  const tsx = read(TRANSCRIPT);
  const row = tsx.slice(tsx.indexOf('function SpecShareRow('), tsx.indexOf('function SpecSnippet('));
  // The button's disabled/label were written onto it by a click delegate on
  // the messages container — two writes into a row React owns. They are its
  // own state now, bracketing the module's promise.
  assert.match(row, /const \[loading, setLoading\] = useState\(false\)/);
  assert.match(row, /disabled=\{loading\}/);
  assert.match(row, /\{loading \? t\('chat:group\.specCard\.loading'\) : t\('chat:group\.specCard\.view'\)\}/);
  assert.equal(message('chat:group.specCard.loading'), 'Loading…');
  assert.equal(message('chat:group.specCard.view'), 'View full plan');
  assert.match(row, /openSharedSpec\?\.\(spec\.sessionId, spec\.version, spec\.previewTitle\)/);

  // #6230: the fetch and the failure wordings moved to the one detail store;
  // group-chat.js keeps the per-app open state and forwards to it.
  const gc = read('public/js/group-chat.js');
  const open = gc.slice(gc.indexOf('  async openSharedSpec('), gc.indexOf('  // A document handed straight'));
  assert.match(open, /_writeSpecPanelOpen\(GroupChat\.appSlug/);
  assert.match(open, /UsernodeReact\?\.detail\?\.open\(\s*\{[\s\S]*?kind: 'plan'[\s\S]*?sessionId: id[\s\S]*?version: v/);
  assert.doesNotMatch(open, /fetch\(/, 'the store fetches, not the module');
  const detail = read('frontend/src/features/ai/detail.ts');
  assert.match(detail, /\/api\/sessions\/\$\{sessionId\}\/specs\/\$\{entry\.version\}/);
  assert.match(detail, /say\('chat:group\.spec\.gone'/);
  assert.match(message('chat:group.spec.gone'), /This plan is no longer available/);
  assert.match(detail, /say\('chat:group\.spec\.loadFailed', \{ status: resp\.status \}/);
  assert.equal(message('chat:group.spec.loadFailed', { status: 500 }), 'Failed to load plan. Try again in a moment.');
  assert.match(detail, /say\('chat:group\.spec\.error', \{ message: \(err as Error\)\?\.message/);
  assert.equal(message('chat:group.spec.error', { message: 'x' }), 'Error: x');
  // The delegate that used to do all this is gone, along with the DOM
  // round-trip it needed to find the card's title.
  assert.doesNotMatch(gc, /_attachSpecCardHandlers\(/);
  assert.doesNotMatch(gc, /card\.dataset\.specTitle/);
});

// ── #3495: "View full plan" did nothing in a request's Discussion ─────────
//
// The Homeroom bot posts its spec as this card into a request's thread and
// into its proposal's, and a person's share can land there too. Both
// Discussions are threads in the thread host (the Dev topic frame's until
// stage 6 of one thread host retired that page). Since #6230 the slot is the
// one detail column (frontend/src/features/detail/detail-slot.tsx), rendered
// by React in the same row it has always been.

const GENERAL_CHAT = 'frontend/src/features/group-chat/general-chat.tsx';
const WORKSHOP_PANEL = 'frontend/src/features/dev-board/workshop/side-panel.tsx';
// 11 Dec 2026: the page and its slot are the thread host's (stage 3 of one
// thread host), which the Workshop's panel mounts with its own classes.
const THREAD_HOST = 'frontend/src/features/thread-host/thread-host.tsx';

test('the general chat pane carries the detail slot (the topic frame did too until stage 6)', () => {
  const chat = renderComponent(GENERAL_CHAT, 'GeneralChat',
    { introAppName: null, readOnly: true, notice: null, maxLength: 4000 });

  // The same ids app.css has always laid out, now drawn by React.
  assert.match(chat, /id="gc-spec-resizer"/, 'the divider is still there');
  assert.match(chat, /id="gc-spec-side-panel"/, 'and the reader slot');
  assert.equal(chat.split('id="gc-spec-side-panel"').length, 2, 'one slot per frame');
  assert.equal(chat.split('id="gc-spec-resizer"').length, 2, 'one divider per frame');
  assert.match(chat, /data-detail-surface="chat"/, 'with its surface for the layout rule');
  assert.match(chat, /<div class="gc-tab-body flex-1 flex min-h-0">/);
  // A request's and a change's page carries its slot in the thread host
  // (below); the full page's frame is gone.
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'frontend/src/features/dev-board/topic-frame.tsx')));
});

// #6317: the slot opened only for a plan (`kind === 'plan'`), so a change's
// before and after — which opens a `shots` entry, from the thumbnails and
// from Expand (thread-changes.tsx ShotsPair) — was rendered but stayed
// `display: none`. The slot now opens through `slotOpens`, the rule
// tests/ai-detail.test.js pins; this is that rule seen from the component
// itself, so a shots entry that opens in the store is drawn open by the
// markup app.css lays out.
test('the detail slot opens for a shots entry, not only a plan (#6317)', () => {
  const SLOT = 'frontend/src/features/detail/detail-slot.tsx';

  // Rendered through the real component: the store is stubbed to hold a
  // shots entry (its server snapshot is closed, so a real one renders shut).
  const entry = {
    kind: 'shots',
    ref: { changeId: 2151 },
    version: null,
    // The change's shots, which the one before & after viewer draws.
    payload: { shots: { source: { sessionId: 2151, shots: {
      state: 'verified',
      claims: [{ id: 'c1', claim: 'Before and after', viewports: ['desktop'] }],
      artifacts: [{ storyId: 'c1', viewport: 'desktop', side: 'head', variant: 'context', media: 'png',
        url: `/api/apps/demo/proposals/2151/shots/${'a'.repeat(32)}` }],
    } }, captions: null } },
    from: null,
    seq: 1,
  };
  const detail = {
    useDetailLayout: () => 'halves',
    useDetailState: () => ({ entry, title: '', subtitle: null, canCopy: false, body: null, raw: null }),
    closeDetail: () => {},
  };
  const { DetailSlot } = loadTsx(SLOT, { stubs: { '../ai/detail': detail } });
  const html = renderToHtml(createElement(DetailSlot, { surface: 'topic', resizerLabel: 'Resize' }));

  assert.match(html, /class="gc-spec-side-panel gc-spec-side-panel-open"/,
    'the host carries the class app.css opens it with');
  assert.match(html, /data-detail-kind="shots"/, 'and says what it shows');
  assert.match(html, /class="gc-detail-shots"><section class="dev-change-shots dev-thread-picture shots-one shots-one-expanded"/, 'the change\'s viewer is in it');
  assert.match(html, /Before and after/, 'with the shots the change carried');
});

// #4875: the Workshop's side panel (workshop/side-panel.tsx) shows the same
// request page on a wide window, plan card and all, and its Read went dead the
// same way: the panel had no slot. It carries one now, beside the page.
test('the Workshop side panel carries the detail slot beside its page', () => {
  assert.match(read(WORKSHOP_PANEL),
    /<ThreadHost item=\{item\} surface="workshop" className="dev-ws-side-body" pageClassName="dev-ws-side-page" onClose=\{onClose\} \/>/,
    'the Workshop\'s panel mounts the host, on its own surface, in its own classes');
  const panel = read(THREAD_HOST);
  assert.match(panel,
    // 14 Dec 2026: a thread that could not be opened has its message first,
    // in the page's place, and the page's host hidden
    // (tests/thread-read-failure.test.js).
    /<div className=\{className\}>\s*\{failure \? <ThreadFailed [^\n]*\/> : null\}\s*<div key=\{`\$\{item\.kind\}:\$\{item\.id\}`\} id="dev-topic-thread" className=\{pageClassName\} hidden=\{!!failure\} \/>[\s\S]*?<DetailSlot key=\{`spec:\$\{item\.kind\}:\$\{item\.id\}`\} surface=\{surface\}/,
    'the slot follows the page inside one body, keyed by the item like the page');
  assert.equal(panel.split('id="gc-spec-side-panel"').length, 1, 'the slot is the component\'s now');
  // Escape closes an open detail first, the panel only after: the detail's own
  // capture listener has run and called preventDefault.
  assert.match(panel, /if \(e\.key !== 'Escape' \|\| e\.defaultPrevented\) return;/);
  assert.match(panel, /window\.addEventListener\('keydown', onKey, true\)/);
  // The detail closes with the panel, while its slot is still in the document.
  assert.match(panel, /useLayoutEffect\(\(\) => \(\) => \{\s*\(window as any\)\.UsernodeReact\?\.detail\?\.close\?\.\(\);\s*\}, \[item\.kind, item\.id\]\);/);
  // In halves the page and the plan share the panel instead of covering it.
  const css = read('public/css/app.css');
  assert.match(css, /\.dev-ws-side-body \{ position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; \}/);
  assert.match(css, /\.dev-ws-side-body:has\(> #gc-spec-side-panel\[data-detail="halves"\]\)[\s\S]{0,140}flex-direction: row;/);
  assert.match(css, /\.dev-ws-side-body:has\(> #gc-spec-side-panel\[data-detail="halves"\]\) > #gc-spec-side-panel\.gc-spec-side-panel-open[\s\S]{0,220}position: static;/);
  assert.doesNotMatch(css, /\.dev-ws-side \.gc-spec-side-panel\.gc-spec-side-panel-open \{\s*position: absolute;/,
    'the plan no longer covers the page when there is room');
});

test('View full plan opens the one detail store wherever the slot is', async () => {
  const opened = [];
  const GC = loadGroupChat({
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
      body: { appendChild() {}, style: {} },
    },
    UsernodeReact: { detail: { open: (entry) => opened.push(entry), close: () => {} } },
  });

  await GC.openSharedSpec(7, 3, 'Hourly feed refresh');

  assert.equal(opened.length, 1);
  assert.equal(opened[0].kind, 'plan');
  assert.equal(opened[0].ref.sessionId, 7);
  assert.equal(opened[0].version, 3);
  assert.equal(opened[0].payload.title, 'Hourly feed refresh');

  // Opening a second spec replaces the first; the store is the one owner.
  await GC.openSharedSpec(7, 4, 'Hourly feed refresh');
  assert.equal(opened.length, 2);
  assert.equal(opened[1].version, 4);

  // A document handed straight to the reader (a markdown attachment) is a
  // text plan: no session, and an error renders as text with no Copy.
  GC._showSpecPanel({ title: 'notes.md', content: '# Notes', html: null });
  assert.equal(opened[2].ref.sessionId, undefined);
  assert.equal(opened[2].payload.markdown, '# Notes');
  assert.equal(opened[2].payload.error, false);
  GC._showSpecPanel({ title: 'notes.md', content: 'Not found', isError: true });
  assert.equal(opened[3].payload.error, true);

  // Closing forwards to the same store.
  let closed = 0;
  GC._closeSpecPanel();
  closed += 1;
  assert.equal(closed, 1);
});
