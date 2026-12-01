// The ONE preview affordance (app-view.js `_cardPreviewSpec`, rendered by
// frontend/src/features/dev-board/card/dev-card.tsx's `Preview`).
//
// "Preview" used to be built in four separate places with four different
// tooltips and four different gating rules — proposal cards (via
// voteButtonsHtml), the viewer's own session cards, other users' shared
// session cards, and the headless branch of an issue card. All four already
// funnelled into swapToStagingForSession(id, url), so the differences were
// wording and which of staging_url / can_preview / staging_building /
// staging_error each consulted. This file pins the single truth table, for
// the three left now that the headless run an issue card previewed is gone.
//
// The board renders it ICON-ONLY on purpose: a read-only viewer gets no vote
// buttons, so the icon is the only visible "you can go and look at this" on
// their card. Dropping it would leave them a card with no affordance at all.
//
// Run with: node --test tests/dev-preview-affordance.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const { message } = require('./lib/platform-i18n');
const {
  hasAction, mySessionCardHtml, previewHtml, proposalCardHtml, sharedSessionCardHtml,
} = require('./lib/dev-card-html');

const MERGE_STATUS_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'merge-status.js'), 'utf8');
const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app-view.js'), 'utf8');
const CARD_TSX = fs.readFileSync(path.join(
  __dirname, '..', 'frontend', 'src', 'features', 'dev-board', 'card', 'dev-card.tsx'), 'utf8');

const ME = 42;

function makeAppView(opts) {
  const o = opts || {};
  const sandbox = {
    console,
    relTime: () => 'just now',
    escapeHtml: (s) => String(s == null ? '' : s),
    escapeAttr: (s) => String(s == null ? '' : s),
    App: { user: { id: o.userId != null ? o.userId : ME, canAdminWrite: !!o.admin } },
    Kudos: { renderButton: () => '<button class="gc-vote-btn">kudos</button>',
      attach: () => {}, _ensureCache: () => ({ count: 0 }), give: () => {}, retract: () => {} },
    PlatformUI: { isTouch: () => !!o.touch, actionSheet: (spec) => { sandbox.__sheet = spec; },
      toast: () => {} },
    ConfirmModal: { show: async () => true },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => ({ forEach: () => {} }),
      addEventListener: () => {},
      createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
      body: { appendChild: () => {} },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  vm.createContext(sandbox);
  legacyScript(MERGE_STATUS_SRC, '\n', SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView._proposalsCtx = { majority: o.majority != null ? o.majority : 3 };
  AppView._mergedCtx = { majority: 3 };
  AppView._visualsOpen = new Set();
  AppView._govProposals = [];
  AppView._ghIssuesMeta = {};
  if (o.readOnly) AppView.appData = { slug: 'x', can_collaborate: false };
  AppView.__sandbox = sandbox;
  return AppView;
}

const PR = (over) => ({
  id: 7, pr_number: 700, pr_title: 'Tidy the header', username: 'someone',
  user_id: 999, status: 'promoted', created_at: '2026-06-01T00:00:00Z',
  yes_count: 0, no_count: 0, ...over,
});

function menuKeyOf(html) {
  const m = html.match(/data-card-menu="([^"]+)"/);
  return m ? m[1] : null;
}
function menuItems(AppView, html) {
  const k = menuKeyOf(html);
  return k ? (AppView._cardMenus[k] || []) : [];
}
function menuLabels(AppView, html) {
  return menuItems(AppView, html).map((it) => it.label);
}


// ── The three states ────────────────────────────────────────────────────

test('live: an interactive icon button wired to swapToStagingForSession (icon form)', () => {
  const AppView = makeAppView();
  const html = previewHtml(AppView, { id: 7, staging_url: 'https://stg.example' },
    { kind: 'proposal', sessionId: 7 });
  assert.match(html, /^<button/, 'interactive');
  assert.match(html, /gc-vote-btn-preview/);
  assert.match(html, /gc-vote-btn-icon/, 'icon-only on the board');
  assert.match(html, /aria-label="Open preview"/, 'a real accessible name, not just a glyph');
  const spec = AppView._cardPreviewSpec({ id: 7, staging_url: 'https://stg.example' },
    { kind: 'proposal', sessionId: 7 });
  assert.deepEqual([spec.state, spec.sessionId, spec.url], ['live', 7, 'https://stg.example'],
    'the click carries the session and its URL into swapToStagingForSession');
  assert.doesNotMatch(html, />Preview</, 'no text label in the icon variant');
});

// The ICON form only — the labelled one is a disabled pill since #2585, and
// is pinned below. The icon form is already a pill (.gc-vote-btn-icon) and
// carries its state as an image name, so it stayed a span.
test('building (icon form): a NON-interactive span, not a disabled button', () => {
  const AppView = makeAppView();
  const html = previewHtml(AppView, { id: 7, staging_building: true }, { sessionId: 7 });
  assert.match(html, /^<span/, 'a span — there is nothing to click through to yet');
  assert.doesNotMatch(html, /<button/);
  assert.match(html, /gc-vote-btn gc-vote-btn-icon/, 'and it already wears the pill box');
  assert.match(html, /dc-status-spinner-arc/);
  assert.match(html, /aria-label="Preview building"/);
  assert.match(html, /few minutes/, 'the tooltip says how long');
});

test('unavailable: a non-interactive span carrying the captured reason', () => {
  const AppView = makeAppView();
  const html = previewHtml(AppView, { id: 7, staging_error: 'docker build exploded' },
    { sessionId: 7 });
  assert.match(html, /^<span/);
  assert.match(html, /aria-label="Preview unavailable"/);
  assert.match(html, /docker build exploded/, 'the reason is in the tooltip');
  assert.match(html, /M4 20 20 4/, 'the eye-with-a-slash glyph (icons.tsx EyeOffIcon)');
});

test('neither flag: an empty slot (a GC\'d or not-yet-built native row)', () => {
  const AppView = makeAppView();
  assert.equal(previewHtml(AppView, { id: 7 }, { sessionId: 7 }), '');
  assert.equal(previewHtml(AppView, null, {}), '');
  assert.equal(previewHtml(AppView, {}, {}), '', 'no session id — nothing to open');
});

test('a long staging_error is clipped rather than pasted whole into an attribute', () => {
  const AppView = makeAppView();
  const html = previewHtml(AppView, { id: 7, staging_error: 'x'.repeat(900) }, { sessionId: 7 });
  assert.ok(html.length < 900, 'clipped');
});

// ── The rebuild path ────────────────────────────────────────────────────

test('the server counts a SHARED session as previewable (#2069)', () => {
  // The card half of the rebuild path already worked — the test below proves
  // it — and still offered a shared draft nothing, because `can_preview` was
  // false for it. The boolean was `pr_number IS NOT NULL`, then
  // `OR checks_commit_sha IS NOT NULL` after #689 hit the first half of this.
  // A `share: true` session has NEITHER: no pull request, and no checks gate
  // to write a commit sha. Both proxies asked what some OTHER subsystem left
  // behind, which is why each broke for the case that lacks that subsystem.
  //
  // `shared_at` is the session's own evidence: the share route verifies a
  // pushed branch and stamps it at creation.
  const sessionsSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'routes', 'sessions.js'), 'utf8');
  const derivations = [...sessionsSrc.matchAll(/\(\s*(?:cs\.)?pr_number IS NOT NULL[\s\S]{0,200}?AS can_preview/g)];
  assert.ok(derivations.length >= 2,
    'both the own-sessions list and the app-wide list derive it');
  for (const d of derivations) {
    assert.match(d[0], /shared_at IS NOT NULL/,
      'every can_preview derivation has to count a shared draft, or one list disagrees with the other');
  }
});

test('can_preview with no live URL is offered, and routes through ensure-staging', () => {
  const AppView = makeAppView();
  const item = { id: 71, can_preview: true, staging_url: null };
  const opts = { kind: 'shared-session', sessionId: 71 };
  const html = previewHtml(AppView, item, opts);
  // No last-known URL — the click routes through ensure-staging and the
  // server decides live-vs-rebuild.
  assert.equal(AppView._cardPreviewSpec(item, opts).url, '');
  assert.match(html, /rebuilds it if it went to sleep/);
  // The card's own affordance renders from the same spec.
  const spec = AppView._cardPreviewSpec(item, opts);
  assert.equal(spec.state, 'live');
  assert.equal(spec.url, '');
});

test('an own session is previewable once a PR exists (pr_number)', () => {
  const AppView = makeAppView();
  assert.match(
    previewHtml(AppView, { id: 51, pr_number: 123 }, { kind: 'own-session', sessionId: 51 }),
    /gc-vote-btn-preview/);
  assert.equal(
    previewHtml(AppView, { id: 51, pr_number: null }, { kind: 'own-session', sessionId: 51 }),
    '');
});

test('an imported Underway preview carries its testing guidance into the overlay registry', () => {
  const AppView = makeAppView();
  AppView._sessionTesting = {};
  const item = {
    id: 88,
    source: 'imported',
    staging_url: 'https://stg.example',
    testing_md: '1. Open the imported proposal.\n2. Inspect every check.',
    testing_path: '/app/demo/dev',
  };
  sharedSessionCardHtml(AppView, item);
  assert.equal(AppView._sessionTesting[88].md, item.testing_md);
  assert.equal(AppView._sessionTesting[88].path, item.testing_path);

  AppView._cardPreviewSpec({ id: 88, staging_url: 'https://stg.example' },
    { kind: 'shared-session', sessionId: 88 });
  assert.equal(AppView._sessionTesting[88], undefined,
    'a later canonical row with no guidance clears stale instructions');
});

test('read-only viewers cannot trigger a rebuild, but a live URL still opens', () => {
  const AppView = makeAppView({ readOnly: true });
  assert.equal(
    previewHtml(AppView, { id: 71, can_preview: true, staging_url: null }, { sessionId: 71 }),
    '', 'the ensure-staging POST is collab-gated');
  assert.match(
    previewHtml(AppView, { id: 71, can_preview: true, staging_url: 'https://s' }, { sessionId: 71 }),
    /gc-vote-btn-preview/);
});

// ── The labelled variant, and all four call sites ───────────────────────

test('iconOnly:false gives the detail view a labelled affordance', () => {
  const AppView = makeAppView();
  const html = previewHtml(AppView, { id: 7, staging_url: 'https://s' },
    { sessionId: 7, iconOnly: false });
  assert.match(html, />Preview</, 'the detail view has room to say what it is');
  assert.doesNotMatch(html, /gc-vote-btn-icon/);
  const building = previewHtml(AppView, { id: 7, staging_building: true },
    { sessionId: 7, iconOnly: false });
  assert.match(building, /Preview building…/);
  const err = previewHtml(AppView, { id: 7, staging_error: 'boom' },
    { sessionId: 7, iconOnly: false });
  assert.match(err, /Preview unavailable/);
});

// #7176. EyeIcon carries no size of its own (icons.tsx says every call site
// passes one). The board and the change cards set 16px in app.css, but the
// request foot's action row (.dev-thread-foot-acts) sets none, so the eye in
// the labelled Preview pill stretched to fill the 40px button. The labelled
// form now carries its size itself; the eye-only form keeps the 14px rule.
test('#7176: the labelled live Preview sizes its eye at 16px; the eye-only form keeps its own size', () => {
  const branches = CARD_TSX.match(
    /spec\.iconOnly \? <EyeIcon ([^>]*?)\/> : <><EyeIcon ([^>]*?)\/>/);
  assert.ok(branches, 'the live branch still draws both forms of the eye');
  assert.match(branches[2], /className="h-4 w-4 shrink-0"/,
    'the labelled eye is 16px whatever container draws it');
  assert.doesNotMatch(branches[1], /className=/,
    'the eye-only form still takes its size from .gc-vote-btn-icon');
});

// #2585. The building state used to render as a bare `.gc-checks-running-badge`
// span with nothing around it, so it floated in the action band where the
// Preview pill had been — and the card reflowed the moment the build finished.
// It is the same pill now, in gray, and genuinely disabled.
test('building (labelled): the Preview pill in its gray disabled form', () => {
  const AppView = makeAppView();
  const html = previewHtml(AppView, { id: 7, staging_building: true },
    { sessionId: 7, iconOnly: false });
  assert.match(html, /^<button/, 'a pill, not a floating badge');
  assert.match(html, /\bdisabled\b/, 'the pointer and assistive tech both get "unavailable"');
  assert.match(html, /class="gc-vote-btn gc-vote-btn-building gc-checks-running-badge"/,
    'the Preview pill\'s own frame, the gray tone, and the class the other surfaces select on');
  assert.match(html, /dc-status-spinner-arc/, 'the spinner stays, inside the pill');
  assert.match(html, /Preview building…/);
  assert.match(html, /few minutes/, 'the tooltip still says how long');
  assert.doesNotMatch(html, /onclick|gc-vote-btn-preview/,
    'nothing to click through to, and it is not wearing the live pill\'s accent');

  // The frame it has to keep: the live state is the same slot, same box.
  const live = previewHtml(AppView, { id: 7, staging_url: 'https://s' },
    { sessionId: 7, iconOnly: false });
  assert.match(live, /^<button [^>]*class="gc-vote-btn gc-vote-btn-preview"/,
    'both states are a .gc-vote-btn, so the band does not shift when it flips');
});

test('each kind gets its own wording, and all three call sites use this helper', () => {
  const AppView = makeAppView();
  assert.deepEqual(Object.keys(AppView.PREVIEW_TITLE_IDS).sort(), ['own-session', 'proposal', 'shared-session']);
  for (const kind of ['proposal', 'own-session', 'shared-session']) {
    const html = previewHtml(AppView, { id: 1, staging_url: 'https://s' }, { kind, sessionId: 1 });
    assert.match(html, /title="[^"]+"/, `${kind} carries a tooltip`);
    const ids = AppView.PREVIEW_TITLE_IDS[kind];
    assert.ok(ids && message(ids.live) && message(ids.rebuild), `${kind} has declared wording`);
  }

  // 1. proposal card — the board draws the LABELLED pill (round three)
  assert.match(proposalCardHtml(AppView, PR({ staging_url: 'https://s' })),
    /class="gc-vote-btn gc-vote-btn-preview"[^>]*>[\s\S]*?Preview</);
  // 2. own session card
  AppView._sharedById = {};
  assert.match(mySessionCardHtml(AppView, { id: 51, session_title: 'M', pr_number: 9 }),
    /gc-vote-btn-preview/);
  // 3. shared session card
  assert.match(sharedSessionCardHtml(AppView, { id: 71, session_title: 'T', username: 'them', staging_url: 'https://s' }),
    /gc-vote-btn-preview/);
});

// ── A session shared with no pull request ─────────────────────────────
//
// `submit_work({ share: true })` lands a branch in the app's in-progress area
// with a staging preview and NO pull request. Its card is a shared-session
// card like any other, but `pr_number` is null — and `can_preview` used to be
// derived from exactly that, so the moment the idle staging GC nulled
// staging_url the card rendered NOTHING: no eye, no rebuild, no explanation,
// for the author as much as for anyone else.
//
// The server had authorized this case all along — ensure-staging lets any app
// member rebuild an explicitly-shared session — so the affordance was the only
// thing missing. can_preview now also reads checks_commit_sha, which is set
// once a real commit on the branch has been built and, unlike staging_url,
// survives teardown.

test('a shared session with a slept preview and no PR still offers the eye', () => {
  const AppView = makeAppView();
  const slept = {
    id: 72, session_title: 'Shared, no PR', username: 'them',
    staging_url: null, can_preview: true,
  };
  assert.match(sharedSessionCardHtml(AppView, slept), /gc-vote-btn-preview/,
    'a collaborator can wake it, so the eye is live');
  // …and it says so: the title is the wake wording, not the plain one.
  assert.match(sharedSessionCardHtml(AppView, slept), /rebuilds it if it went to sleep/);
});

test('a read-only viewer needs a LIVE url — they cannot POST ensure-staging', () => {
  const AppView = makeAppView({ readOnly: true });
  assert.doesNotMatch(sharedSessionCardHtml(AppView, {
    id: 73, session_title: 'Shared, no PR', username: 'them',
    staging_url: null, can_preview: true,
  }), /gc-vote-btn-preview/, 'no live url and no rebuild right → no eye');
  // A live preview is a link, and needs no permission at all.
  assert.match(sharedSessionCardHtml(AppView, {
    id: 74, session_title: 'Shared, no PR', username: 'them',
    staging_url: 'https://s', can_preview: true,
  }), /gc-vote-btn-preview/, 'a live url is openable by anyone who can see the card');
});

test('the owner of a share-only session gets the same affordance', () => {
  // The owner's card is built from /api/me/active-sessions, which is a
  // different query — it carries the same derived can_preview now, so the two
  // cards cannot disagree about whether a slept preview can be woken.
  const AppView = makeAppView();
  AppView._sharedById = {};
  assert.match(mySessionCardHtml(AppView, {
    id: 52, session_title: 'Mine, no PR', pr_number: null, staging_url: null,
    can_preview: true,
  }), /gc-vote-btn-preview/);
});

test('on a board card the preview is a labelled pill at the ACTION BAND\u2019s right end, just before the hamburger', () => {
  // Round three moved the preview out of the rail's corner and made it a pill
  // with the eye AND the word: the 24px corner eye was the hardest thing on
  // the card to hit. #1787 round four moved that pill onto the facts line;
  // this round seats it with the card's other controls instead — the right
  // end of the action band, just before the hamburger, a fixed child the
  // pills fold around. An auto margin on the first of the pair pushes both
  // to the band's right edge, so a column of cards shows every preview on
  // one vertical line, and there is no rail at all any more.
  const AppView = makeAppView();
  const cards = {
    proposal: proposalCardHtml(AppView, PR({ staging_url: 'https://s' })),
    ownSession: mySessionCardHtml(AppView, { id: 51, session_title: 'M', pr_number: 9 }),
    sharedSession: sharedSessionCardHtml(AppView, {
      id: 71, session_title: 'T', username: 'them', staging_url: 'https://s',
    }),
  };
  for (const [kind, html] of Object.entries(cards)) {
    const band = html.match(/<div class="gc-card-actions">([\s\S]*?)<\/div>/);
    assert.ok(band, `${kind}: the action band is emitted`);
    assert.doesNotMatch(band[1], /gc-vote-btn-preview[^>]*gc-vote-btn-icon/,
      `${kind}: never the icon variant`);
    if (/data-card-menu/.test(band[1])) {
      assert.match(band[1], /gc-vote-btn-preview"[^>]*>[\s\S]*?Preview<\/button><button [^>]*data-card-menu=[^>]*>[\s\S]*?<\/button>$/,
        `${kind}: the labelled preview, then the hamburger closing the band`);
    } else {
      assert.match(band[1], /gc-vote-btn-preview"[^>]*>[\s\S]*?Preview<\/button>$/,
        `${kind}: with no menu, the labelled preview closes the band`);
    }
    assert.doesNotMatch(html, /dev-card-status-end/, `${kind}: nothing on the facts line`);
    assert.doesNotMatch(html, /dev-card-rail/, `${kind}: and no rail`);
  }
});

test('a card with nothing to preview ends its band with the hamburger, and the chevron is still its last child', () => {
  const AppView = makeAppView();
  const html = proposalCardHtml(AppView, PR({ staging_url: null }));
  const band = html.match(/<div class="gc-card-actions">([\s\S]*?)<\/div>/);
  assert.ok(band, 'the action band is emitted');
  assert.doesNotMatch(band[1], /gc-vote-btn-preview|gc-checks-running-badge|gc-conflict-badge/);
  assert.match(band[1], /dev-card-menu-btn"[^>]*>[\s\S]*?<\/button>$/, 'the hamburger closes the band');
  assert.match(html.slice(html.lastIndexOf('<svg')), /w-4 h-4/, 'the chevron is the card\'s last child');
});
