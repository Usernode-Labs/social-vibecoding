// Frontend tests for issue #645: the Dev "+" menu absorbs the hamburger
// drawer's "Members & visibility" entry, and the intermediate "App
// settings" sub-page is dissolved into direct "App display name" /
// "App secrets" items.
//
// We load the real app-view.js / app.js into a vm context (so the tests
// can't drift from shipped code), render the dev card list against stub
// DOM elements, and assert on the produced header markup:
//   - data-plus="members" renders exactly when the old drawer-row gate
//     held (creator/admin, or collaborator of an invite-only app; never
//     for the self-app).
//   - data-plus="rename" / data-plus="secrets" render for every
//     non-read-only viewer; the App settings nesting is gone (#645), and
//     "Settings & rules" is one row that opens them on top (#4045).
//   - Read-only viewers still get only the fork row ("Make your own"), when
//     the server's can_copy says they may copy it (#7801).
//   - Old #app/<slug>/dev/settings deep links normalize to the card list.
//
// Run with: node --test tests/dev-plus-menu.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { message } = require('./lib/platform-i18n');

const VIEW_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app-view.js'),
  'utf8'
);
const APP_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app.js'),
  'utf8'
);
const HTML_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'index.html'),
  'utf8'
);

// Minimal DOM element stub — enough for renderDevView's card-list branch
// to set innerHTML and for the wiring helpers to no-op past it.
function makeEl() {
  return {
    dataset: {},
    style: {},
    textContent: '',
    className: '',
    innerHTML: '',
    classList: {
      add: () => {},
      remove: () => {},
      contains: () => false,
      toggle: () => false,
    },
    querySelector: () => null,
    querySelectorAll: () => ({ forEach: () => {} }),
    addEventListener: () => {},
    setAttribute: () => {},
    scrollTop: 0,
  };
}

// Load app-view.js in a vm sandbox and return its AppView (off window,
// same as the browser handlers see it).
function makeViewHarness(els = {}) {
  const sandbox = {
    console: { ...console, warn: () => {}, debug: () => {} },
    Date,
    relTime: () => 'just now',
    escapeHtml: (s) => String(s),
    escapeAttr: (s) => String(s),
    resolveDevHost: (u) => u,
    App: { user: { id: 1 }, currentApp: 'x', switchTab: () => {} },
    Kudos: { renderButton: () => '' },
    ConfirmModal: { show: async () => true },
    document: {
      getElementById: (id) => (id in els ? els[id] : null),
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: () => {},
      createElement: () => makeEl(),
      body: { appendChild: () => {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    alert: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(VIEW_SRC, sandbox);
  return sandbox.window.AppView;
}

// ── where the "+" menu's markup lives now (#1084 chunk G) ────────────────
//
// The card list's header bar — caption, view-mode toggle, "+" button and this
// whole dropdown — is a React component since chunk G, so there is no longer an
// innerHTML string on #app-content to capture. The gate the tests below care
// about did NOT move: AppView._plusMenuShowsMembers() is still the predicate,
// and renderDevView still evaluates it and passes the answer down as the
// `showsMembers` prop. So the coverage splits in two, the same way
// tests/standings-screen.test.js split when its tab strip converted:
//
//   * the PREDICATE keeps its vm-context test against the shipped module —
//     that is where the creator/admin/collaborator rule actually lives;
//   * the MARKUP is asserted against the component source, because these tests
//     run with no frontend/node_modules (the root install never touches that
//     workspace), so there is no React to render with.
//
// The seam between the two — that renderDevView computes the predicate and the
// component consumes it — is asserted once, explicitly, below.
const FRAME_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'frontend', 'src', 'features', 'dev-board', 'actions-row.tsx'),
  'utf8'
);

// The `showsMembers ? … : null` block, so a test can assert on the members row
// without matching text that happens to appear elsewhere in the file.
function membersBlock() {
  const start = FRAME_SRC.indexOf('{showsMembers ? (');
  assert.ok(start !== -1, 'the members row is still gated on the showsMembers prop');
  const end = FRAME_SRC.indexOf('data-plus="rename"', start);
  assert.ok(end !== -1, 'the rename row still follows the members row');
  return FRAME_SRC.slice(start, end);
}

// Which of the two label pairs a `selfHosted` branch renders.
function selfHostedBranch(block) {
  const start = block.indexOf('{selfHosted ? (');
  assert.ok(start !== -1, 'the members row still branches on selfHosted');
  const split = block.indexOf(') : (', start);
  return { whenSelfHosted: block.slice(start, split), otherwise: block.slice(split) };
}

const BASE_APP = {
  slug: 'x',
  name: 'X',
  status: 'running',
  self_hosted: false,
  collab_visibility: 'public',
  view_visibility: 'public',
  can_manage: false,
  can_collaborate: true,
};

// ── the members item obeys the old drawer-row gate ───────────────────────

test('the members item is gated on the predicate, and only on the predicate', () => {
  const block = membersBlock();
  assert.ok(block.includes('data-plus="members"'), 'members item lives inside the gate');
  // The gate is the prop, not a re-derivation of the rule inside the component.
  assert.ok(!block.includes('can_manage'), 'members row does not re-derive the manage rule');
  assert.ok(!FRAME_SRC.includes('collab_visibility'), 'component does not re-derive visibility');
  assert.ok(!FRAME_SRC.includes('approver_policy'), 'component does not re-derive the policy');
  // …and renderDevView is what evaluates it and hands the answer over.
  assert.match(
    VIEW_SRC,
    /showsMembers:\s*AppView\._plusMenuShowsMembers\(\)/,
    'renderDevView passes the predicate result as the showsMembers prop'
  );
});

test('the members item keeps both label pairs, branched on self_hosted', () => {
  const { whenSelfHosted, otherwise } = selfHostedBranch(membersBlock());
  // The labels are catalog entries: each branch wires its own pair of ids.
  assert.ok(whenSelfHosted.includes("title={t('project:menu.approvals.title')}"), 'self-app label is Proposal approvals');
  assert.equal(message('project:menu.approvals.title'), 'Proposal approvals');
  assert.ok(
    whenSelfHosted.includes("sub={t('project:menu.approvals.sub')}"),
    'self-app sublabel unchanged'
  );
  assert.equal(message('project:menu.approvals.sub'), 'Who approves proposals and how many approvals are needed');
  assert.ok(!whenSelfHosted.includes('project:menu.members.title'),
    'self-app does not use the Members label');
  assert.ok(otherwise.includes("title={t('project:menu.members.title')}"), 'other apps keep the Members label');
  assert.equal(message('project:menu.members.title'), 'Members & approvals');
  assert.ok(otherwise.includes("sub={t('project:menu.members.sub')}"),
    'other apps describe the remaining member and approval controls');
  assert.equal(message('project:menu.members.sub'), 'Manage members, admins and proposal approvals');
  // The prop feeding that branch is appData.self_hosted, read in the module.
  assert.match(
    VIEW_SRC,
    /selfHosted:\s*!!AppView\.appData\?\.self_hosted/,
    'renderDevView passes appData.self_hosted as the selfHosted prop'
  );
});

test('rename and secrets are ungated — they render for every writeable viewer', () => {
  // Both sit in the `readOnly ? null : (…)` block alongside members, and
  // neither is wrapped in a further condition. The rename row's only
  // conditional is its top border, which depends on whether members rendered
  // above it.
  const start = FRAME_SRC.indexOf('data-plus="rename"');
  const end = FRAME_SRC.indexOf('data-plus="fork"');
  assert.ok(start !== -1 && end !== -1 && start < end, 'rename precedes fork');
  const tail = FRAME_SRC.slice(start, end);
  assert.ok(tail.includes('data-plus="secrets"'), 'secrets renders between rename and fork');
  // Phone review S17: rename opens the Look group, under its own label, so
  // it draws no divider of its own whatever the members gate says.
  assert.doesNotMatch(tail.slice(0, 300), /dividerCls/, 'rename has no conditional at all');
  assert.ok(FRAME_SRC.lastIndexOf('data-plus-group="look"', start) > FRAME_SRC.lastIndexOf('data-plus="topics"', start),
    'the Look label heads it');
});

test('_plusMenuShowsMembers mirrors the old drawer-row predicate', () => {
  const AppView = makeViewHarness();
  const cases = [
    [{ ...BASE_APP, can_manage: true }, true],
    [{ ...BASE_APP, collab_visibility: 'private' }, true],
    [{ ...BASE_APP, approver_policy: 'invited' }, true],
    [{ ...BASE_APP, approver_policy: 'invited', can_collaborate: false }, false],
    [{ ...BASE_APP }, false],
    [{ ...BASE_APP, self_hosted: true, can_manage: true }, true],
    [{ ...BASE_APP, self_hosted: true }, false],
    [null, false],
  ];
  for (const [appData, expected] of cases) {
    AppView.appData = appData;
    assert.equal(AppView._plusMenuShowsMembers(), expected,
      `gate for ${JSON.stringify(appData && { m: appData.can_manage, v: appData.collab_visibility, p: appData.approver_policy, s: appData.self_hosted })}`);
  }
});

// ── the App settings nesting is gone; rename/secrets are direct items ────

test('"+" menu has rename and secrets items in its Settings & rules panel, no App settings entry', () => {
  // #645 took the App settings nesting out. #4045 (the owner, 7 Oct) folds
  // the settings behind ONE "Settings & rules" row that opens them on top of
  // the menu; the rows themselves are still the menu's own.
  assert.match(FRAME_SRC, /<PlusRow\s+data-plus="settings"\s+group="settings"[\s\S]{0,120}title=\{t\('project:menu\.settings\.title'\)\}/);
  assert.equal(message('project:menu.settings.title'), 'Settings & rules');
  assert.ok(FRAME_SRC.indexOf('id="dev-plus-settings"') < FRAME_SRC.indexOf('data-plus="rename"')
    && FRAME_SRC.indexOf('data-plus="secrets"') < FRAME_SRC.indexOf('data-plus="suggest-back"'),
    'rename and secrets are inside the settings panel, and Suggest to <original> and Make your own end it (the owner, 7 Oct)');
  assert.ok(FRAME_SRC.includes('data-plus="rename"'), 'rename item present');
  assert.match(FRAME_SRC, /data-plus="rename"[\s\S]{0,160}title=\{t\('project:menu\.rename\.title'\)\}/, 'rename label present');
  // Phone review S17: one name for the thing, the project.
  assert.equal(message('project:menu.rename.title'), 'Project name');
  assert.ok(FRAME_SRC.includes('data-plus="secrets"'), 'secrets item present');
  assert.ok(FRAME_SRC.includes('id="dc-secrets-state"'),
    'secrets item carries the missing-required state slot for refreshDevChatSecretsState');
  // Fork stays last in the menu.
  assert.ok(FRAME_SRC.indexOf('data-plus="secrets"') < FRAME_SRC.indexOf('data-plus="fork"'),
    'fork renders after secrets');
  // The slot is an EMPTY leaf: refreshDevChatSecretsState writes its
  // textContent, so React must not render a text child there or a re-render
  // would clobber it.
  assert.match(
    FRAME_SRC,
    /id="dc-secrets-state"[\s\S]{0,140}?><\/span>/,
    'the secrets-state slot renders empty for the module to fill'
  );
});

test('read-only viewers get only Fork in the "+" menu, when they may copy', () => {
  // Everything except Fork sits inside `readOnly ? null : (…)`, and Fork
  // itself renders only when the viewer may copy (#7801).
  const start = FRAME_SRC.indexOf('{readOnly ? null : (');
  const end = FRAME_SRC.indexOf('{canCopy ? (', start);
  assert.ok(start !== -1 && end !== -1 && start < end,
    'the writeable block is gated on readOnly and closes before the fork row'
  );
  const gated = FRAME_SRC.slice(start, end);
  for (const item of ['issue', 'import-pr', 'members', 'rename', 'secrets']) {
    assert.ok(gated.includes(`data-plus="${item}"`), `${item} item is inside the readOnly gate`);
  }
  assert.ok(!gated.includes('data-plus="fork"'), 'fork is NOT inside the readOnly gate');
  assert.ok(FRAME_SRC.slice(end).includes('data-plus="fork"'), 'fork item still present');
  // Read-only also swaps the "+" button's tooltip and, when the viewer may
  // not copy, hides the button outright.
  assert.ok(FRAME_SRC.includes("? t('project:menu.button.remix')"), 'read-only tooltip names the one row it opens');
  assert.equal(message('project:menu.button.remix'), 'Make your own version');
  // Tolerant of layout classes before the gate: #1440 added `ml-auto` here
  // and broke a version of this that pinned the exact string, and the "+"
  // moving to the end of the Workshop's tab strip swapped the Tailwind
  // `relative ml-auto` for `.dev-ws-plus` (app.css positions it). What this
  // test protects is the `readOnly && !canCopy` gate on the "+"'s wrapper,
  // not the classes beside it.
  assert.match(
    FRAME_SRC,
    /className=\{`dev-ws-plus[^`$]*\$\{readOnly && !canCopy \? 'hidden' : ''\}`\}/,
    'the "+" button is hidden for a read-only viewer who may not copy'
  );
  assert.match(
    VIEW_SRC,
    /readOnly:\s*!!AppView\.readOnly/,
    'renderDevView passes AppView.readOnly as the readOnly prop'
  );
});

// ── the settings sub-page and its routing are gone ───────────────────────

test('old dev/settings deep links normalize to the dev card list', () => {
  const sandbox = {
    console,
    URLSearchParams,
    location: { search: '', hash: '', pathname: '/' },
    document: { getElementById: () => null, addEventListener: () => {}, querySelectorAll: () => ({ forEach: () => {} }) },
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(APP_SRC, sandbox);
  const App = sandbox.window.App;
  // Field-by-field (the vm realm's Object.prototype differs, so
  // deepStrictEqual would reject an otherwise-identical object).
  const norm = App._normalizeTab('dev', null, 'settings');
  assert.equal(norm.tab, 'dev', 'stays on the dev tab');
  assert.equal(norm.subTab, 'forum', 'dev/settings falls through to the card list');
  assert.equal(norm.ref, null, 'no deep-link payload');
});

test('app.js no longer parses, writes, or screens the dev/settings hash', () => {
  assert.ok(!APP_SRC.includes("sec === 'settings'"), 'hash parse branch removed');
  assert.ok(!APP_SRC.includes('dev/settings`'), 'updateHash never emits dev/settings');
  const subScreens = APP_SRC.match(/const SUB_SCREENS = new Set\(\[([^\]]*)\]\)/);
  assert.ok(subScreens, 'SUB_SCREENS set still declared');
  assert.ok(!subScreens[1].includes("'settings'"), "SUB_SCREENS no longer lists 'settings'");
});

test('the settings sub-page renderer is gone from app-view.js', () => {
  assert.ok(!VIEW_SRC.includes('_renderSettingsView'), 'renderer removed');
  assert.ok(!VIEW_SRC.includes("subTab === 'settings'"), 'renderDevView settings branch removed');
});

// ── the hamburger drawer row is fully removed ────────────────────────────

test('index.html has no Members & visibility drawer row', () => {
  assert.ok(!HTML_SRC.includes('id="drawer-row-members"'), 'drawer row markup removed');
});

test('app.js no longer wires or gates the drawer members row', () => {
  assert.ok(!APP_SRC.includes("getElementById('drawer-row-members')"), 'all drawer-row-members lookups removed');
});

test('the ?shot=plus-menu hook waits for a button that now arrives late', () => {
  // It was one setTimeout(300) and a `?.click()`. That was sound while
  // #dev-plus-btn lived in the frame's chrome, which mounts with
  // #app-content — the button existed long before 300ms.
  //
  // The button moved into the Workshop's pane, and #dev-workshop is created
  // by _repaintDevBody AFTER _loadDevFeed's fetches. At 300ms it may not
  // exist, and optional chaining on a missing node does nothing SILENTLY: the
  // capture shot a board with no menu and the declared check read "text not
  // found". That is how this reached a gate rather than a test.
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');
  // #4045: `?shot=plus-menu-settings` shares the hook, and opens the settings too.
  const i = src.indexOf("if (shot === 'plus-menu' || plusMenuSettings)");
  assert.ok(i > 0, 'the hook exists');
  const block = src.slice(i, src.indexOf("if (shot === 'card-menu')", i));
  assert.match(block, /setInterval\(/, 'it retries rather than firing once');
  assert.ok(!/setTimeout\(/.test(block), 'and no single-shot timeout is left');
  // Bounded, so a capture that never gets a button stops trying.
  assert.match(block, /tries \+= 1\) > \d+/, 'the window is bounded');
  // Re-asserted across repaints: each dismisses an open menu by design, so
  // stopping at the first success would leave the shot empty.
  assert.match(block, /dev-plus-menu[\s\S]{0,200}classList\.contains\('hidden'\)/,
    'it re-opens a menu a repaint dismissed');
  // ...and a human's first real gesture ends it, so a person following one of
  // these links does not get a menu put back under them.
  assert.match(block, /e\.isTrusted\) done\(\)/);
});

// ── the one lit row (the owner, 8 Oct 2026) ───────────────────────────────

test('"+" menu: no row is drawn as the current choice (phone review #129), and Leave is the red one', () => {
  // The phone review of 23 Nov 2026: a tinted first row (Suggest an
  // improvement, lit since 8 Oct) read as the selected one. No row is lit
  // now; a row can still be (`lit`), and the sheet still carries it.
  assert.doesNotMatch(FRAME_SRC, /<PlusRow\s+data-plus="issue"\s+lit\s/);
  assert.equal((FRAME_SRC.match(/^\s+lit$/gm) || []).length, 0, 'no row is lit');
  // #115: Leave, last in Settings & rules, is destructive in both idioms.
  assert.match(FRAME_SRC, /data-plus="leave"[\s\S]{0,400}\n\s+destructive\n/);
  assert.match(FRAME_SRC, /data-plus-destructive=\{destructive \? '' : undefined\}/);
  assert.match(VIEW_SRC, /destructive: node\.hasAttribute\('data-plus-destructive'\),/);
  const panel = FRAME_SRC.slice(FRAME_SRC.indexOf('id="dev-plus-settings"'));
  const rows = [...panel.matchAll(/data-plus="([a-z-]+)"/g)].map((m) => m[1]);
  assert.equal(rows.filter((r) => r !== 'fork').at(-1), 'leave', 'Leave is the last row of the settings');
  assert.match(FRAME_SRC, /const PLUS_ROW_LIT_CLS =[\s\S]*?bg-violet-50 hover:bg-violet-100 dark:bg-violet-900\/30/);
  assert.match(FRAME_SRC, /const PLUS_TITLE_LIT_CLS = 'block text-sm font-bold /);
  assert.match(FRAME_SRC, /data-plus-lit=\{lit \? '' : undefined\}/);
  assert.match(FRAME_SRC, /className=\{\(lit \? PLUS_ROW_LIT_CLS : PLUS_ROW_CLS\) \+ dividerCls\}/);
  // Phone: the action sheet's row is lit by the kit's own `highlighted`.
  assert.match(VIEW_SRC, /highlighted: node\.hasAttribute\('data-plus-lit'\),/);
  const kit = fs.readFileSync(path.join(__dirname, '..', 'public', 'usernode-native', 'v1', 'native.js'), 'utf8');
  assert.match(kit, /\(action\.highlighted \? ' un-highlighted' : ''\)/);
  const kitCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'usernode-native', 'v1', 'native.css'), 'utf8');
  assert.match(kitCss, /\.un-action-btn\.un-highlighted \{\s*font-weight: 700;\s*background: color-mix\(in srgb, var\(--un-accent\) 12%, transparent\);/);
});

// ── #4417: Topics, in Settings & rules ────────────────────────────────

test('Settings & rules has a Topics row that opens the Topics dialog', () => {
  const settings = FRAME_SRC.indexOf('id="dev-plus-settings"');
  const at = FRAME_SRC.indexOf('data-plus="topics"');
  assert.ok(settings > -1 && at > settings, 'the row is inside the Settings & rules panel');
  // Phone review S17: in People and rules, after the members row, before the Look group.
  assert.ok(at > FRAME_SRC.indexOf('data-plus-group="people"') && at < FRAME_SRC.indexOf('data-plus-group="look"'),
    'in the People and rules group');
  const row = FRAME_SRC.slice(at, FRAME_SRC.indexOf('/>', FRAME_SRC.indexOf('onClick', at)));
  assert.match(row, /title=\{t\('project:menu\.topics\.title'\)\}/);
  assert.equal(message('project:menu.topics.title'), 'Topics');
  // Its own onClick, so it works however the menu was wired (a row the menu
  // wired before it rendered would otherwise be dead), and it closes the menu
  // before the dialog goes up.
  assert.match(row, /callAppView\('_closePlusMenu'\);\s*window\.UsernodeReact\?\.dialogs\?\.topics\?\.open\(\{ slug: window\.AppView\?\.appData\?\.slug \}\)/);
  const dialog = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'features', 'dialogs', 'topics.tsx'), 'utf8');
  assert.match(dialog, /useDialog<\{ slug\?: string \}>\('topics'/, 'the dialog answers to that name');
  assert.match(dialog, /fetch\(`\/api\/apps\/\$\{encodeURIComponent\(slug\)\}\/topics-pr`/, 'and each change it makes is a topics PR');
});
