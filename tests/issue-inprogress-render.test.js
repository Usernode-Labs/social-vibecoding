// Rendering tests for the issue work-state feature (app-view.js):
//
//   1. issueChipsHtml — the reverse "#N" chip helper (sanitize / dedupe /
//      sort, in-app navigation, no pr_url requirement).
//   2. _issueWorkState / _inProgressChipHtml / _issueInProgress — the five
//      states (#1112, #17), their precedence, tones and "+N" headcount, plus
//      the chip's clickable-vs-informational variants.
//   3. _renderIssueRow — chip placement, the claim/release button, the
//      topic-head work note (#1112) and the topic-view admin claim list.
//   4. Session cards + proposal cards — reverse chips (live proposals and
//      merged kanban cards go in-app; the merged detail head stays external).
//   5. _bucketDevItems — kanban routing of in-progress issues.
//
// Same harness as tests/archive-proposal-card.test.js: app-view.js is a
// plain browser script, loaded into a vm sandbox with its external
// globals stubbed; assertions run on the returned HTML strings / pure
// bucketing output.
//
// Run with: node --test tests/issue-inprogress-render.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { legacyScript } = require('./lib/legacy-script');
const {
  cardHtml, hasAction, issueCardHtml, mySessionCardHtml, proposalCardHtml, sharedSessionCardHtml,
} = require('./lib/dev-card-html');
const { api } = require('./lib/dev-card-html');
const { renderToHtml, createElement, loadTsx } = require('./lib/render-tsx');

// ── Rendering one chip ──────────────────────────────────────────────────
//
// `issueChipsHtml` and `_inProgressChipHtml` built strings; #1367's card
// chunk split each into a SPEC (still here, still what this file is about)
// and card/dev-card.tsx's `Badge`, which draws it.
function badgeHtml(b) {
  return b ? renderToHtml(createElement(api().Badge, { b })) : '';
}
function workChipHtml(AppView, issue) {
  return badgeHtml(AppView._inProgressChipSpec(issue));
}


const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app-view.js'),
  'utf8'
);

function makeAppView(opts) {
  const sandbox = {
    console,
    relTime: () => 'just now',
    App: {
      user: { id: 42, username: 'me', canAdminWrite: !!(opts && opts.admin) },
      switchTab: () => {},
    },
    Kudos: { renderButton: () => '', attach: () => {} },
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
    alert: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.PlatformI18n = require('./lib/platform-i18n').englishPlatformI18n();
  // A test that presses a row which copies a link supplies its own clipboard
  // stub and the origin the link is built from.
  if (opts && opts.platformUI) {
    sandbox.location = { origin: opts.origin || 'https://homeroom.test' };
    sandbox.PlatformUI = opts.platformUI;
  }
  // The ⋯ rows and meta links to GitHub decide by the address
  // (frontend/src/lib/repo-link.js, published as window.RepoLink).
  require('./lib/repo-link').installRepoLink(sandbox);
  vm.createContext(sandbox);
  legacyScript(SRC, '\n;globalThis.__AppView = AppView;').runInContext(sandbox);
  const AppView = sandbox.__AppView;
  AppView._proposalsCtx = { majority: 1 };
  AppView._visualsOpen = new Set();
  AppView._ghIssuesMeta = { myRemaining: 5 };
  AppView._govProposals = [];
  // AppView.readOnly is a getter over appData.can_collaborate (#621).
  AppView.appData = { slug: 'demo', can_collaborate: !(opts && opts.readOnly) };
  return AppView;
}

const baseIssue = (over) => ({
  number: 3, title: 'Fix the thing', body: '', htmlUrl: 'https://github.com/o/r/issues/3',
  bounty_count: 0, my_bounty: false, created_by_username: 'someone',
  in_progress: null, myPrSessionId: null,
  chatCount: 0, lastMessageAt: null, title_fallback: false,
  priority: null, assignee: null, category: null,
  ...over,
});

// ── 1. issueChipsHtml ────────────────────────────────────────────────────

test('issueChipSpecs sanitizes, dedupes, sorts, and navigates in-app', () => {
  const AppView = makeAppView();
  const specs = AppView.issueChipSpecs([9, '2', 9, -1, 'junk', 2.5, 4]);
  // Sorted ascending, deduped, junk dropped.
  // JSON round-trip: the specs come from a vm sandbox, so a bare deepEqual
  // compares across realms and fails on the array's constructor.
  assert.deepEqual(JSON.parse(JSON.stringify(specs.map((c) => c.n))), [2, 4, 9]);
  // Chips are in-app buttons (openTopic), never external links.
  const html = specs.map((b) => badgeHtml(b)).join('');
  assert.match(html, /data-issue-chip="2"/);
  assert.ok(!html.includes('<a '), 'no external anchors');
  // Empty / invalid input renders nothing.
  assert.equal(AppView.issueChipSpecs([]).length, 0);
  assert.equal(AppView.issueChipSpecs(null).length, 0);
  assert.equal(AppView.issueChipSpecs(['x', -3]).length, 0);
  // What the change does to the request (the proposal card's "Closes #N"),
  // named by key: the chip's words are one catalog message.
  assert.match(badgeHtml(AppView.issueChipSpecs([5], { says: 'closes' })[0]), /Closes #5/);
  assert.match(badgeHtml(AppView.issueChipSpecs([5], { says: 'closed' })[0]), /Closed #5/);
});

// ── 2. the work-state chip ───────────────────────────────────────────────
//
// #1112: one chip, mutually exclusive states, first match wins in the order
// in_review > working > bot > paused > claimed (the bot's is #17's, section
// 6 below). The old chip said "In progress" for all of them.

// A session as composeInProgress now reports it (`sessions[]`, #1112).
const sess = (over) => ({
  sessionId: 100, username: 'maya', mine: false, status: 'active',
  busy: false, lastActivityAt: '2026-08-12T00:00:00Z',
  ...over,
});

test('_issueInProgress reads the sessions and claims', () => {
  const AppView = makeAppView();
  assert.equal(AppView._issueInProgress(baseIssue()), false);
  assert.equal(AppView._issueInProgress(baseIssue({
    in_progress: { count: 1, users: ['maya'], mine: false, claims: [], target: null },
  })), true);
});

test('_issueWorkState names each of a person\'s states with its own tone', () => {
  const AppView = makeAppView();
  const st = (over) => AppView._issueWorkState(baseIssue(over));
  const ip = (over) => ({ count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [], sessions: [], target: null, ...over });

  const inReview = st({ in_progress: ip({ sessions: [sess({ status: 'promoted' })] }) });
  assert.equal(inReview.key, 'in_review');
  assert.equal(inReview.label, 'Waiting for approval · maya');
  assert.equal(inReview.tone, 'violet');
  assert.equal(inReview.spinner, false);

  const working = st({ in_progress: ip({ sessions: [sess()] }) });
  assert.equal(working.key, 'working');
  assert.equal(working.label, 'Being worked on · maya');
  assert.equal(working.tone, 'sky');
  assert.equal(working.spinner, false);

  // A turn actually running goes emerald WITH the spinner — the same `busy`
  // the session card paints, so the two surfaces cannot disagree.
  const busy = st({ in_progress: ip({ sessions: [sess({ busy: true })] }) });
  assert.equal(busy.key, 'working');
  assert.equal(busy.tone, 'emerald');
  assert.equal(busy.spinner, true);

  const paused = st({ in_progress: ip({ sessions: [sess({ status: 'paused' })] }) });
  assert.equal(paused.key, 'paused');
  assert.equal(paused.label, 'Started · maya', 'the word "paused" is never shown');
  assert.equal(paused.tone, 'zinc');

  const claimed = st({
    in_progress: ip({
      count: 0, users: [], sessions: [],
      claims: [{ username: 'maya', userId: 8, mine: false, claimedAt: '2026-08-10T00:00:00Z' }],
    }),
  });
  assert.equal(claimed.key, 'claimed');
  assert.equal(claimed.label, 'Picked up · maya');
  assert.equal(claimed.tone, 'sky');

  // No live signal at all → no state, no chip.
  assert.equal(st({}), null);
});

test('_issueWorkState precedence: first match wins, in the documented order', () => {
  const AppView = makeAppView();
  const st = (over) => AppView._issueWorkState(baseIssue(over)).key;
  const withSess = (sessions, claims) => ({
    in_progress: {
      count: sessions.length, users: sessions.map((s) => s.username), peopleTotal: 1,
      mine: false, claims: claims || [], sessions, target: null,
    },
  });

  // in_review beats everything else that could be true at once.
  assert.equal(st(withSess(
    [sess({ status: 'promoted' }), sess({ sessionId: 2, status: 'active', busy: true })],
    [{ username: 'bob', mine: false }]
  )), 'in_review');
  // working beats a paused session and a claim.
  assert.equal(st(withSess([sess(), sess({ sessionId: 2, status: 'paused' })], [{ username: 'bob', mine: false }])), 'working');
  // paused beats a claim.
  assert.equal(st(withSess([sess({ status: 'paused' })], [{ username: 'bob', mine: false }])), 'paused');
  assert.equal(st(withSess([], [{ username: 'bob', mine: false }])), 'claimed');
});

test('chip names the viewer as "you" and suffixes the TRUE extra headcount', () => {
  const AppView = makeAppView();
  const chip = (ip) => workChipHtml(AppView, baseIssue({ in_progress: ip }));

  assert.match(chip({
    count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [],
    sessions: [sess()], target: null,
  }), /Being worked on · maya/);
  assert.match(chip({
    count: 1, users: ['me'], peopleTotal: 1, mine: true, claims: [],
    sessions: [sess({ username: 'me', mine: true })], target: null,
  }), /Being worked on · you/);
  // Distinct people across sessions AND claims are counted, deduped, and the
  // extra ones ride as "+N" rather than replacing the name.
  assert.match(chip({
    count: 1, users: ['maya'], peopleTotal: 2, mine: false,
    claims: [{ username: 'bob', mine: false }], sessions: [sess()], target: null,
  }), /Being worked on · maya \+1/);
  assert.match(chip({
    count: 1, users: ['maya'], peopleTotal: 1, mine: false,
    claims: [{ username: 'maya', mine: false }], sessions: [sess()], target: null,
  }), /Being worked on · maya</, 'same person claiming AND working counts once');
  // #1112: peopleTotal is the TRUE headcount even when `users` is capped for
  // display, so a five-person issue no longer under-reports as "+2".
  assert.match(chip({
    count: 5, users: ['maya', 'bob', 'cara', 'dan', 'eve'], peopleTotal: 6, mine: false,
    claims: [], sessions: [sess()], target: null,
  }), /Being worked on · maya \+5/);
});

test('the chip is exactly ONE badge carrying its state key', () => {
  const AppView = makeAppView();
  const html = workChipHtml(AppView, baseIssue({
    in_progress: {
      count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [],
      sessions: [sess({ status: 'paused' })], target: null,
    },
  }));
  assert.equal((html.match(/dev-badge/g) || []).length, 1, 'one badge, whatever the state');
  assert.match(html, /data-work-state="paused"/);
});

test('a payload with no sessions[] still renders a state', () => {
  // An older cached /github-issues response (or a fixture written before
  // #1112) carries count/users but no per-session detail.
  const AppView = makeAppView();
  const st = AppView._issueWorkState(baseIssue({
    in_progress: { count: 1, users: ['maya'], mine: false, claims: [], target: null },
  }));
  assert.equal(st.key, 'working');
  assert.equal(st.label, 'Being worked on · maya');
});

test('chip is a button when a target exists, a plain span otherwise', () => {
  const AppView = makeAppView();
  const linked = workChipHtml(AppView, baseIssue({
    in_progress: {
      count: 1, users: ['maya'], mine: false, claims: [],
      target: { kind: 'proposal', sessionId: 88 },
    },
  }));
  assert.match(linked, /<button/);
  assert.deepEqual(
    JSON.parse(JSON.stringify(AppView._inProgressChipSpec(baseIssue({
      in_progress: {
        count: 1, users: ['maya'], mine: false, claims: [],
        target: { kind: 'proposal', sessionId: 88 },
      },
    })).act)),
    { fn: 'openInProgressTarget', args: ['proposal', 88] });

  const plain = workChipHtml(AppView, baseIssue({
    in_progress: { count: 1, users: ['maya'], mine: false, claims: [], target: null },
  }));
  assert.match(plain, /<span/);
  assert.ok(!plain.includes('openInProgressTarget'));
});

test('openInProgressTarget always opens the lifecycle-aware change page', () => {
  const AppView = makeAppView();
  const calls = [];
  AppView.openTopic = (kind, id) => calls.push(['topic', kind, id]);
  AppView.openInProgressTarget('proposal', 5);
  AppView.openInProgressTarget('session-shared', 6);
  AppView.openInProgressTarget('session-own', 7);
  assert.deepEqual(calls, [
    ['topic', 'proposal', 5],
    ['topic', 'proposal', 6],
    ['topic', 'proposal', 7],
  ]);
  // Bad input is a no-op.
  AppView.openInProgressTarget('proposal', 'junk');
  assert.equal(calls.length, 3);
});

// ── 3. the issue row: chip + claim button + admin list ──────────────────

// The claim toggle spent one release as a ⋯ descriptor and is back on the card
// FACE, as a pill in the reserved action band: the four-band card gives every
// row an action band, and claiming is what a reader does with an issue before
// any code exists. The CHIP is unaffected — it stays one of the four badge
// slots, an at-a-glance state rather than an action.
//
// So the label is read off the action band, and the ⋯ must NOT also carry it.
function claimLabels(AppView, html) {
  const row = html.match(/<div class="gc-card-actions">([\s\S]*?)<\/div>/);
  const labels = row
    ? (row[1].match(/>(?:Claim it|Stop working on this)</g) || []).map((s) => s.slice(1, -1).replace('&#x27;', "'"))
    : [];
  const m = html.match(/data-card-menu="([^"]+)"/);
  const inMenu = m
    ? (AppView._cardMenus[m[1]] || []).map((it) => it.label)
      .filter((l) => /claim/i.test(l))
    : [];
  // join(), not deepEqual: _cardMenus is built inside the vm realm, so a
  // cross-realm array fails deepStrictEqual on its prototype alone.
  assert.equal(inMenu.join('|'), '', 'the promoted toggle is not duplicated in ⋯');
  return labels;
}

test('issue row renders the chip and offers "Claim it" when the viewer holds no claim', () => {
  const AppView = makeAppView();
  const model = AppView._issueCardModel(baseIssue({
    in_progress: { count: 1, users: ['maya'], mine: false, claims: [], sessions: [sess()], target: null },
  }));
  const html = cardHtml(model);
  assert.match(html, /Being worked on · maya/);
  assert.equal(claimLabels(AppView, html).join('|'), 'Claim it');
  // #1112: the label no longer promises progress, and no longer repeats the
  // phrase the chip uses for six other states.
  assert.ok(!html.includes('Mark in progress'));
});

test('issue row swaps to "Stop working on this" when the viewer holds a claim', () => {
  const AppView = makeAppView();
  const model = AppView._issueCardModel(baseIssue({
    in_progress: {
      count: 0, users: [], mine: true, sessions: [],
      claims: [{ username: 'me', userId: 42, mine: true }], target: null,
    },
  }));
  const html = cardHtml(model);
  assert.equal(claimLabels(AppView, html).join('|'), 'Stop working on this',
    'the viewer can only clear their OWN claim from here');
});

test('other users\' claims never block the viewer\'s own claim button', () => {
  const AppView = makeAppView();
  const model = AppView._issueCardModel(baseIssue({
    in_progress: {
      count: 0, users: [], mine: false, sessions: [],
      claims: [{ username: 'maya', userId: 8, mine: false }], target: null,
    },
  }));
  const html = cardHtml(model);
  // Claims are per-user and never exclusive.
  assert.equal(claimLabels(AppView, html).join('|'), 'Claim it');
});

test('read-only viewers see the chip but no action buttons', () => {
  const AppView = makeAppView({ readOnly: true });
  const model = AppView._issueCardModel(baseIssue({
    in_progress: { count: 1, users: ['maya'], mine: false, claims: [], sessions: [sess()], target: null },
  }));
  const html = cardHtml(model);
  assert.match(html, /Being worked on · maya/);
  assert.ok(!html.includes('Claim it'));
});

test('admin claim list renders in the topic view (noNav) only, for write-admins only', () => {
  const withClaims = {
    in_progress: {
      count: 0, users: [], mine: false, sessions: [],
      claims: [{ username: 'maya', userId: 8, mine: false }], target: null,
    },
  };
  const admin = makeAppView({ admin: true });
  const topicModel = admin._issueCardModel(baseIssue(withClaims), { noNav: true });
  const topicHtml = cardHtml(topicModel);
  assert.match(topicHtml, /Claims:/);
  assert.ok(!topicHtml.includes('In-progress claims:'), '#1112 dropped the redundant prefix');
  assert.ok(hasAction(topicModel, 'clearIssueClaim', 3, 8), 'each claim clears itself');
  // Feed variant: no admin list even for admins.
  const feedHtml = issueCardHtml(admin, baseIssue(withClaims));
  assert.ok(!feedHtml.includes('Claims:'));
  // Non-admin topic view: no list.
  const user = makeAppView();
  const userTopic = issueCardHtml(user, baseIssue(withClaims), { noNav: true });
  assert.ok(!userTopic.includes('Claims:'));
});

// #1112: the chip names the state; the topic head explains it in a sentence,
// including the date the mark clears itself — the question the old chip left
// a reader with ("is anyone actually on this?").
test('the topic head prints a plain dated work note; the feed card does not', () => {
  const AppView = makeAppView();
  const fiveDaysAgo = new Date(Date.now() - 5 * 86400000).toISOString();
  const issue = baseIssue({
    in_progress: {
      count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [],
      sessions: [sess({ status: 'paused', lastActivityAt: fiveDaysAgo })],
      target: null,
    },
  });
  const topicModel = AppView._issueCardModel(issue, { noNav: true });
  const topic = cardHtml(topicModel);
  const note = topic.match(/data-work-note="paused"[^>]*>([^<]*)</);
  assert.ok(note, 'the head carries a [data-work-note]');
  assert.match(note[1], /maya started work on this and last worked on it 5 days ago/);
  assert.match(note[1], /clears itself on/);
  // The self-clear date is the paused window past the last activity, not today.
  // #6103: it is a short month word in the date locale, never digits only.
  const clearAt = new Date(Date.now() + 2 * 86400000);
  const { dateLocale } = loadTsx('frontend/src/lib/i18n/locale.ts');
  const device = typeof navigator === 'undefined' ? []
    : (navigator.languages?.length ? navigator.languages : [navigator.language].filter(Boolean));
  const clears = clearAt.toLocaleDateString(dateLocale('en', device),
    clearAt.getFullYear() === new Date().getFullYear()
      ? { month: 'short', day: 'numeric' }
      : { year: 'numeric', month: 'short', day: 'numeric' });
  assert.ok(note[1].includes(clears), `note names ${clears}: ${note[1]}`);
  assert.doesNotMatch(note[1], /\d{1,2}\/\d{1,2}\/\d{4}/, 'a date can never be misread as day-month or month-day');
  // Dense feed cards have no room; the chip's tooltip carries the same text.
  const feedModel = AppView._issueCardModel(issue);
  const feed = cardHtml(feedModel);
  assert.ok(!feed.includes('data-work-note'));
  assert.match(feed, /title="[^"]*last worked on it 5 days ago/);
});

test('the work note adds an "Also:" clause when more than one thing applies', () => {
  const AppView = makeAppView();
  const model = AppView._issueCardModel(baseIssue({
    in_progress: {
      count: 1, users: ['maya'], peopleTotal: 2, mine: false,
      claims: [{ username: 'bob', userId: 8, mine: false }],
      sessions: [sess({ status: 'paused' })], target: null,
    },
  }), { noNav: true });
  const html = cardHtml(model);
  const note = html.match(/data-work-note="paused"[^>]*>([^<]*)</);
  assert.match(note[1], /Also: picked up by bob\./);
});

test('no live signal → no chip and no work note', () => {
  const AppView = makeAppView();
  const model = AppView._issueCardModel(baseIssue(), { noNav: true });
  const html = cardHtml(model);
  assert.ok(!html.includes('data-work-note'));
  assert.ok(!html.includes('data-work-state'));
});

// ── 4. reverse chips on session + proposal cards ─────────────────────────

const baseSession = (over) => ({
  id: 12, session_title: 'My session', pr_title: null, branch_name: 'dev/x',
  status: 'active', pr_number: null, staging_url: null, shared_at: null,
  linked_issues: [], busy: false, chat_count: 0,
  ...over,
});

test('own session card renders "#N" chips from linked_issues', () => {
  const AppView = makeAppView();
  AppView._sharedById = {};
  const model = AppView._mySessionCardModel(baseSession({ linked_issues: [7, 4] }));
  const html = cardHtml(model);
  const order = [...html.matchAll(/data-issue-chip="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(order, [4, 7]);
  // No chips when the session links nothing.
  const emptyModel = AppView._mySessionCardModel(baseSession());
  const empty = cardHtml(emptyModel);
  assert.ok(!empty.includes('data-issue-chip'));
});

test('shared session card renders "#N" chips from linked_issues', () => {
  const AppView = makeAppView();
  const model = AppView._sharedSessionCardModel(baseSession({
    username: 'maya', linked_issues: [11], can_preview: false,
  }));
  const html = cardHtml(model);
  assert.match(html, /data-issue-chip="11"/);
});

const baseProposal = (over) => ({
  id: 9, pr_number: 900, pr_title: 'A change', username: 'maya', user_id: 8,
  status: 'promoted', pr_url: 'https://github.com/o/r/pull/900',
  linked_issues: [6], chat_count: 0, created_at: '2026-06-12T00:00:00Z',
  visuals: null, my_vote: null,
  ...over,
});

test('LIVE proposal card links "Closes #N" to the in-app issue topic', () => {
  const AppView = makeAppView();
  const model = AppView._proposalCardModel(baseProposal());
  const html = cardHtml(model);
  assert.match(html, /data-issue-chip="6"/);
  assert.match(html, /Closes #6/);
  assert.ok(hasAction(model, 'openTopic', 'issue', 6), 'and opens the topic in-app');
  assert.ok(!html.includes('github.com/o/r/issues/6'), 'no external issue link on live cards');
});

// The merged DETAIL head's "Closed #N" are links, not chips. They opened the
// issue on GitHub; a request is Homeroom's own row now, for every project
// (the platform's own included, whose pull requests are still on GitHub), so
// each opens the request's page in place.
test('MERGED proposal detail head links "Closed #N" to the request\'s page in Homeroom', () => {
  const AppView = makeAppView();
  const model = AppView._proposalCardModel(baseProposal({ status: 'merged' }));
  const html = cardHtml(model);
  assert.ok(!html.includes('data-issue-chip'), 'merged cards do not use in-app chips');
  assert.ok(!html.includes('github.com/o/r/issues/6'), 'no GitHub issue address is derived from the PR any more');
  const link = html.match(/<a [^>]*>Closed #6<\/a>/);
  assert.ok(link, html);
  assert.match(link[0], /href="#app\/demo\/dev\/issues\/6"/);
  assert.doesNotMatch(link[0], /target=/, 'opens in place');
  assert.match(link[0], /title="Open request #6, which this change closed"/);
});

test('MERGED kanban card opens "Closed #N" in the Homeroom issue topic', () => {
  const AppView = makeAppView();
  const model = AppView._mergedCardModel(baseProposal({ status: 'merged' }), 1);
  const html = cardHtml(model);
  assert.match(html, /data-issue-chip="6"/);
  assert.match(html, /Closed #6/);
  assert.match(html, /bg-emerald-500\/10/, 'keeps the completed-card tone');
  assert.ok(hasAction(model, 'openTopic', 'issue', 6), 'opens the issue topic in-app');
  assert.ok(!html.includes('github.com/o/r/issues/6'), 'no external issue link on the kanban card');
});

// ── 5. kanban routing ────────────────────────────────────────────────────

test('_bucketDevItems routes in-progress issues (sessions, claims) to the In-progress column', () => {
  const AppView = makeAppView();
  const plain = baseIssue({ number: 1 });
  const viaSessions = baseIssue({
    number: 2,
    in_progress: { count: 1, users: ['maya'], mine: false, claims: [], target: null },
  });
  const viaClaim = baseIssue({
    number: 3,
    in_progress: { count: 0, users: [], mine: false, claims: [{ username: 'bob', userId: 5, mine: false }], target: null },
  });
  const behindProposal = baseIssue({
    number: 5,
    in_progress: { count: 1, users: ['maya'], mine: false, claims: [], target: { kind: 'proposal', sessionId: 77 } },
  });

  const buckets = AppView._bucketDevItems({
    issues: [plain, viaSessions, viaClaim, behindProposal],
    proposals: [{ id: 77, status: 'promoted', linked_issues: [5] }],
    gov: [], merged: [], mySessions: [], sharedSessions: [],
  });

  // Array.from re-realms the vm-created arrays — deepEqual under
  // assert/strict compares prototypes, and cross-realm Array fails it.
  assert.deepEqual(Array.from(buckets.issues, (i) => i.number), [1], 'only the plain issue stays');
  const inProgressNums = Array.from(buckets.inProgress)
    .filter((x) => x.kind === 'issue')
    .map((x) => x.item.number)
    .sort((a, b) => a - b);
  // #1251: the issue an open promoted proposal addresses is In progress
  // too — it used to be dropped from both issue columns, which left it
  // visible in the list feed but findable nowhere on the board.
  assert.deepEqual(inProgressNums, [2, 3, 5]);
});

// ── 6. #17: the Homeroom bot on the request ──────────────────────────────
//
// `issue.bot` ({ what: 'reading' | 'building', since }) is the bot's work on
// the request, from /github-issues. The bot is never `in_progress` (its
// sessions are synthetic, left out on purpose), so before this state a
// request it was building read as nobody's: "Unassigned", Start work, and a
// Claim that told the bot to step back mid-build.
//
// #4190 reverses the Claim half: a claim made once the bot is on the request
// means "I'm working on this too" and does not stop the bot (the server half
// is homeroom-bot.js issueHolders), so Claim is offered beside it.

const building = (over) => ({ what: 'building', since: new Date(Date.now() - 20 * 60000).toISOString(), ...over });

test('#17: a request the bot is on is in progress, in its own state, naming nobody', () => {
  const AppView = makeAppView();
  assert.equal(AppView._issueInProgress(baseIssue({ bot: building() })), true, 'underway, not offered to whoever passes');

  const st = AppView._issueWorkState(baseIssue({ bot: building() }));
  assert.equal(st.key, 'bot');
  assert.equal(st.label, 'Homeroom bot is building this');
  assert.equal(st.spinner, true, 'it is working this minute');
  assert.equal(st.tone, 'bot', '#7182: the bot\'s own periwinkle, not the shared running tone');
  assert.equal(st.who, null, 'there is no person to name');
  assert.equal(st.note, 'The Homeroom bot started building this request 20 minutes ago. Anyone can still pick it up and work on it alongside the bot.');
  assert.ok(!/nobody needs to claim/.test(st.note), '#4190: it no longer tells people not to claim');
  // Once somebody has, the note names them instead of inviting more.
  const claimed = AppView._issueWorkState(baseIssue({
    bot: building(),
    in_progress: { count: 0, users: [], mine: false, sessions: [], claims: [{ username: 'bob', userId: 8, mine: false }], target: null },
  }));
  assert.equal(claimed.note, 'The Homeroom bot started building this request 20 minutes ago. Also: picked up by bob.');

  const reading = AppView._issueWorkState(baseIssue({ bot: building({ what: 'reading' }) }));
  assert.equal(reading.label, 'Homeroom bot is reading this');
  assert.match(reading.note, /^The Homeroom bot started reading this request/);

  const chip = workChipHtml(AppView, baseIssue({ bot: building() }));
  assert.match(chip, /<span[^>]*data-work-state="bot"/, 'an informational chip');
  assert.match(chip, /Homeroom bot is building this/);
  assert.ok(!chip.includes(' · '), 'no name on a bot state');
  // #7182: the chip wears the bot's own periwinkle, and the Workshop's row
  // tag says the same tone (spinning), so both surfaces read alike.
  assert.match(chip, /text-\[color:var\(--bot-ink\)\]/, chip);
  assert.match(chip, /bg-\[color:var\(--bot-tint\)\]/, chip);
  const brief = AppView._workshopBrief('issue', baseIssue({ bot: building() }), null);
  const tag = brief.tags.find((t) => t.label === 'Homeroom bot is building this');
  assert.ok(tag, JSON.stringify(brief.tags));
  assert.equal(tag.tone, 'bot');
  // Other running work keeps the shared tone.
  const running = AppView._workshopBrief('issue', baseIssue({
    in_progress: { count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [], target: null,
      sessions: [{ sessionId: 1, username: 'maya', mine: false, status: 'active', busy: true, lastActivityAt: null }] },
  }), null);
  assert.ok(running.tags.every((t) => t.tone !== 'bot'), JSON.stringify(running.tags));
});

test('#17: precedence: a person in review or at work outranks the bot; the bot outranks the rest', () => {
  const AppView = makeAppView();
  const st = (over) => AppView._issueWorkState(baseIssue({ bot: building(), ...over }));
  const ip = (over) => ({ count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [], sessions: [], target: null, ...over });
  assert.equal(st({ in_progress: ip({ sessions: [sess({ status: 'promoted' })] }) }).key, 'in_review');
  const working = st({ in_progress: ip({ sessions: [sess()] }) });
  assert.equal(working.key, 'working');
  assert.match(working.note, /Also: the Homeroom bot is building it\./, 'the note still says the bot is on it');
  assert.equal(st({ in_progress: ip({ sessions: [sess({ status: 'paused' })] }) }).key, 'bot');
  assert.equal(st({
    in_progress: ip({ count: 0, users: [], claims: [{ username: 'bob', userId: 8, mine: false }] }),
  }).key, 'bot');
});

test('#4190: the card: a disabled "Homeroom bot is building…" beside a Claim, on the face or in ⋯', () => {
  const AppView = makeAppView();
  const model = AppView._issueCardModel(baseIssue({ bot: building() }));
  const html = cardHtml(model);
  assert.match(html, /disabled[^>]*>Homeroom bot is building…</, 'the primary waits, like a run in flight');
  assert.ok(!hasAction(model, 'chooseIssueWork'), 'no Start work: a second session would build it twice');
  assert.equal(claimLabels(AppView, html).join('|'), 'Claim it', 'a person can work on it alongside the bot');
  assert.ok(hasAction(model, 'markIssueInProgress'));
  assert.equal(model.actions.length, 2, 'the disabled primary and the claim');
  assert.match(cardHtml(AppView._issueCardModel(baseIssue({ bot: building({ what: 'reading' }) }))),
    /disabled[^>]*>Homeroom bot is reading…</);

  // A claim the viewer already holds can still be let go.
  const mine = AppView._issueCardModel(baseIssue({
    bot: building(),
    in_progress: { count: 0, users: [], mine: true, sessions: [], claims: [{ username: 'me', userId: 42, mine: true }], target: null },
  }));
  assert.equal(claimLabels(AppView, cardHtml(mine)).join('|'), 'Stop working on this');

  // Where the face does not carry the toggle, the ⋯ row follows the same rule.
  const rows = (issue) => Array.from(AppView._issueMenuItems(issue, { progressOnFace: false }), (it) => it.label);
  assert.ok(rows(baseIssue({ bot: building() })).includes('Claim it'));
  assert.ok(rows(baseIssue({ bot: building({ what: 'reading' }) })).includes('Claim it'), 'while it reads, too');
  assert.ok(rows(baseIssue({ bot: building({ what: 'queued' }) })).includes('Claim it'), 'and while it waits for a builder');
  assert.ok(rows(baseIssue()).includes('Claim it'), 'as on any request');
  // Still never Build it now / Start work beside the bot.
  assert.ok(!rows(baseIssue({ bot: building() })).includes('Build it now'));
});

test('#7000: a request\'s ⋯ menu copies the request\'s address, never its title', async () => {
  const AppView = makeAppView();
  const labels = (av, issue) => Array.from(av._issueMenuItems(issue, { progressOnFace: false }), (it) => it.label);
  // A member gets it directly above Share to…, on an open request and a closed
  // one (sharing a closed request changes nothing).
  for (const issue of [baseIssue(), baseIssue({ state: 'closed' })]) {
    const rows = labels(AppView, issue);
    assert.equal(rows[rows.indexOf('Share to…') - 1], 'Copy link', 'just above Share to…');
  }
  // A read-only viewer's ⋯ is the two rows it has always had, and this change
  // does not add a third (`tests/card-action-layout.test.js` pins that list);
  // the side panel's own Copy link covers that page.
  const readOnlyRows = labels(makeAppView({ readOnly: true }), baseIssue());
  assert.equal(readOnlyRows.join('|'), 'Share to…|Open on GitHub',
    'a read-only viewer keeps the menu it had');
  // The request page's ⋯ is the same list, so it says it once.
  assert.equal(
    AppView._requestMenuItems(baseIssue()).filter((it) => it.label === 'Copy link').length, 1
  );

  // Pressing it puts the request's own address on the clipboard and says so.
  const copied = [];
  const toasts = [];
  const pressing = makeAppView({
    platformUI: {
      copyText: async (text) => { copied.push(text); return true; },
      toast: (text) => { toasts.push(text); },
    },
  });
  const row = pressing._issueMenuItems(baseIssue(), { progressOnFace: false }).find((it) => it.copyLink);
  assert.ok(row, 'the row is marked so the side panel can drop its duplicate');
  await row.act();
  // The row's copy runs in a `.then`, as a change's does; let it land.
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Its clean path, which a link previewer can read (the request's own card).
  assert.deepEqual(copied, ['https://homeroom.test/app/demo/dev/issues/3']);
  assert.ok(!copied[0].includes('Fix the thing'), 'the title is never what is copied');
  assert.deepEqual(toasts, ['Link copied']);

  // A refused clipboard (copyText resolves falsy) shows no notice, as on a
  // change's page.
  const refused = makeAppView({ platformUI: { copyText: async () => false, toast: (t) => toasts.push(t) } });
  await refused._issueMenuItems(baseIssue(), { progressOnFace: false }).find((it) => it.copyLink).act();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(toasts, ['Link copied'], 'nothing new said');
});

test('#4190: the request page says so in a sentence and offers Claim in its actions', () => {
  const AppView = makeAppView();
  const issue = baseIssue({ bot: building() });
  const head = cardHtml(AppView._issueCardModel(issue, { noNav: true }));
  const note = head.match(/data-work-note="bot"[^>]*>([^<]*)</);
  assert.ok(note, 'the head carries the bot work note');
  assert.match(note[1], /The Homeroom bot started building this request/);
  assert.match(head, /disabled[^>]*>Homeroom bot is building…</);

  const keys = (item) => Array.from(AppView._detailActionsView('issue', item).pills, (p) => p.key);
  const claim = AppView._detailActionsView('issue', issue).pills.find((p) => p.key === 'claim');
  assert.equal(claim && claim.label, 'Claim it', 'Claim, in the words it reads everywhere else');
  assert.equal(claim.act.fn, 'markIssueInProgress');
  assert.ok(!/nobody needs to claim/.test(note[1]));
  assert.ok(keys(issue).includes('bounty') && keys(issue).includes('close'), 'the rest of the list stays');
  assert.ok(keys(baseIssue()).includes('claim'), 'an ordinary request still offers it');
  const held = baseIssue({
    bot: building(),
    in_progress: { count: 0, users: [], mine: true, sessions: [], claims: [{ username: 'me', userId: 42, mine: true }], target: null },
  });
  const release = AppView._detailActionsView('issue', held).pills.find((p) => p.key === 'claim');
  assert.equal(release && release.label, 'Stop working on this');
});

test('#17: the bot\'s request sits in In progress on the board', () => {
  const AppView = makeAppView();
  const buckets = AppView._bucketDevItems({
    issues: [baseIssue({ number: 1 }), baseIssue({ number: 2, bot: building() })],
    proposals: [], gov: [], merged: [], mySessions: [], sharedSessions: [],
  });
  assert.deepEqual(Array.from(buckets.issues, (i) => i.number), [1]);
  assert.deepEqual(Array.from(buckets.inProgress, (x) => x.item.number), [2]);
});

// B10c: a claim reads in the words of the button that made it.
test('B10c: a picked-up request says who said they would work on it, and when it opens up again', () => {
  const AppView = makeAppView();
  const at = Date.now() - 2 * 3600 * 1000;
  const clearAt = at + 7 * 24 * 3600 * 1000;
  const mine = AppView._workStateNote({ key: 'claimed', who: 'you', at, clearAt });
  assert.match(mine, /^You said you'd work on this.* but haven't started building it yet\. It opens up for others again on .+ if nothing happens\.$/);
  const theirs = AppView._workStateNote({ key: 'claimed', who: 'maya', at, clearAt });
  assert.match(theirs, /^maya said they'd work on this.* but hasn't started building it yet\./);
  assert.doesNotMatch(mine + theirs, /claim|dev session/i);
});

// ── A change already waiting for approval ───────────────────────────────
//
// Nothing that starts the work is offered while a change for the request is
// up for approval (the work state is in_review, or addressed_by is in
// review): not Work on this with Homeroom bot, and not the bot's own ask
// where its door is on. Every other action stays.

test('a request with a change waiting for approval offers nothing to start, on the card or its page', () => {
  const AppView = makeAppView();
  const ip = (over) => ({ count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [], sessions: [], target: null, ...over });
  const inReview = baseIssue({ in_progress: ip({ sessions: [sess({ status: 'promoted' })] }) });
  const mineInReview = baseIssue({ in_progress: ip({ users: ['me'], mine: true, sessions: [sess({ status: 'promoted', mine: true, username: 'me' })] }) });
  const addressed = baseIssue({ addressed_by: { sessionId: 7, state: 'review', prNumber: 12 } });

  // The control: an ordinary request's face is Work on this with Homeroom
  // bot (1 Nov 2026).
  assert.equal(AppView._issuePrimaryActionSpec(baseIssue()).label, 'Work on this with Homeroom bot');
  assert.ok(hasAction(AppView._issueCardModel(baseIssue()), 'workOnIssueWithBot'));

  for (const issue of [inReview, mineInReview, addressed]) {
    assert.equal(AppView._issueAwaitingApproval(issue), true);
    assert.equal(AppView._issuePrimaryActionSpec(issue), null);
    for (const model of [AppView._issueCardModel(issue), AppView._issueCardModel(issue, { noNav: true })]) {
      assert.ok(!hasAction(model, 'chooseIssueWork'), 'no Build it now');
      assert.ok(!hasAction(model, 'workOnIssueWithBot'));
      assert.ok(!cardHtml(model).includes('Build it now'));
    }
    // The other actions stay: Claim on the face, the rest in the detail list.
    assert.ok(hasAction(AppView._issueCardModel(issue), 'markIssueInProgress')
      || hasAction(AppView._issueCardModel(issue), 'clearIssueClaim'));
    const keys = Array.from(AppView._detailActionsView('issue', issue).pills, (p) => p.key);
    assert.ok(keys.includes('claim') && keys.includes('bounty') && keys.includes('close'));
  }

  // A change merged, or still being worked on, does not hide it.
  assert.equal(AppView._issueAwaitingApproval(baseIssue({ addressed_by: { sessionId: 7, state: 'merged' } })), false);
  assert.equal(AppView._issuePrimaryActionSpec(baseIssue({ in_progress: ip({ sessions: [sess()] }) })).label, 'Work on this with Homeroom bot');

  // Where the bot's door is on, its ask is the face's act: hidden too.
  AppView._ghIssuesMeta = { myRemaining: 5, homeroomBot: { typicalMinutes: 8 } };
  assert.ok(hasAction(AppView._issueCardModel(baseIssue()), 'askBotToBuild'));
  for (const issue of [inReview, addressed]) {
    assert.equal(AppView._issuePrimaryActionSpec(issue), null);
    assert.ok(!hasAction(AppView._issueCardModel(issue), 'askBotToBuild'));
  }
});

test('"Waiting for approval" is a quiet grey tint, never a filled chip', () => {
  const AppView = makeAppView();
  const ip = (over) => ({ count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [], sessions: [], target: null, ...over });
  const review = AppView._inProgressChipSpec(baseIssue({ in_progress: ip({ sessions: [sess({ status: 'promoted' })] }) }));
  assert.match(review.cls, /\bbg-zinc-500\/10 text-zinc-500 dark:text-zinc-400\b/);
  assert.ok(!/text-white|bg-violet-600|bg-violet-500\b/.test(review.cls), 'no solid fill');
  const mine = AppView._inProgressChipSpec(baseIssue({ in_progress: ip({ sessions: [sess({ status: 'promoted', mine: true })] }) }));
  assert.equal(mine.label, 'Waiting for approval · you');
  assert.match(mine.cls, /\bbg-zinc-500\/10\b/, 'the "· you" variant too');
  assert.ok(!/text-white/.test(mine.cls));
  const working = AppView._inProgressChipSpec(baseIssue({ in_progress: ip({ sessions: [sess()] }) }));
  assert.match(working.cls, /bg-sky-500\/10/);
});

// ── T2.5 (19 Nov 2026): a change in review says its stored row's words ──
//
// Any promoted or merging change of a person's read "Waiting for approval"
// (and "Waiting for votes" on the Workshop's row) while its own stored row
// said it was taking its screenshots, syncing with main or failing its
// tests. The list carries the change's row with its session (routes/
// issues.js reviewWorkBySession), and the chip and the row say that.
test('T2.5: a change in review wears its stored row\'s words, not "Waiting for approval"', () => {
  const AppView = makeAppView();
  const ip = (over) => ({ count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [], sessions: [], target: null, ...over });
  const shots = {
    stage: 'checking', line: { code: 'shots' }, voteOpen: false,
    words: { stage: { id: 'core:work.stage.shots' }, stageOthers: { id: 'core:work.stage.shots' }, line: { id: 'core:work.line.shots' } },
  };
  const st = AppView._issueWorkState(baseIssue({ in_progress: ip({ sessions: [sess({ status: 'promoted', work: shots })] }) }));
  assert.equal(st.key, 'in_review', 'it is still the change in review');
  assert.equal(st.label, 'Taking screenshots · maya');
  assert.equal(st.spinner, true);
  // Up for a vote: the vote's own words.
  const open = { ...shots, stage: 'up_for_vote', line: null, voteOpen: true, words: { stage: { id: 'core:work.stage.upForVote' }, line: null } };
  assert.equal(AppView._issueWorkState(baseIssue({ in_progress: ip({ sessions: [sess({ status: 'promoted', work: open })] }) })).label,
    'Waiting for approval · maya');
  // No row of the change's own: the request's standing, when that change is its lead.
  const lead = AppView._issueWorkState(baseIssue({
    in_progress: ip({ sessions: [sess({ sessionId: 100, status: 'promoted' })] }),
    standing: { ...shots, change: { id: 100, voteOpen: false } },
  }));
  assert.equal(lead.label, 'Taking screenshots · maya');
  // The Workshop's row says it too.
  const brief = AppView._workshopBrief('issue', baseIssue({ in_progress: ip({ sessions: [sess({ status: 'promoted', work: shots })] }) }), null);
  assert.ok(brief.tags.some((t) => t.label === 'Taking screenshots · maya'), JSON.stringify(brief.tags));
  assert.ok(!brief.tags.some((t) => /Waiting for votes/.test(t.label)));
});

// ── The one rule (frontend/src/lib/work-state.ts) ───────────────────────
//
// The chip preferred any member's active session over the request's stored
// row: a request Homeroom bot was building, or one waiting on its requester,
// read "Being worked on · maya" from a session that said nothing about where
// it stood. The row leads unless it says the same as the person's work, or
// that nobody has started. Each request here carries the row the server
// sends (tests/lib/stored-row.js).
test('the request chip never prefers a member\'s session over the stored row', () => {
  const { storedRow, storedChange } = require('./lib/stored-row');
  const { message } = require('./lib/platform-i18n');
  const AppView = makeAppView();
  const ip = (over) => ({ count: 1, users: ['maya'], peopleTotal: 1, mine: false, claims: [], sessions: [sess()], target: null, ...over });
  const chip = (standing, over) => AppView._issueWorkState(baseIssue({ in_progress: ip(over), standing }));

  // Homeroom bot is building it: its own state, as on a request nobody else touched.
  const bot = chip(storedRow({ stage: 'building', whoseMove: 'bot' }, { mine: false }));
  assert.equal(bot.key, 'bot');
  assert.equal(bot.label, 'Homeroom bot is building this');
  assert.equal(bot.who, null);

  // Waiting on its requester for an answer: the row's words, naming nobody.
  const asked = storedRow({ stage: 'waiting_for_you', why: 'question', whoseMove: 'requester' }, { mine: false });
  const waiting = chip(asked);
  assert.equal(waiting.label, message('core:work.whyOthers.question'), 'as somebody who did not ask reads it');
  assert.equal(waiting.rowLeads, true);
  assert.equal(waiting.spinner, false, 'nothing is running');
  assert.equal(waiting.tone, 'zinc');
  assert.equal(waiting.key, 'working', 'the person\'s state still orders it');
  assert.match(waiting.note, /maya/, 'and who started what stays, as the detail');
  const html = workChipHtml(AppView, baseIssue({ in_progress: ip(), standing: asked }));
  assert.ok(html.includes(message('core:work.whyOthers.question')), html);
  assert.ok(!html.includes('Being worked on'), 'never the session\'s word over the row\'s');
  assert.ok(!html.includes(' · maya'), 'the row\'s words are not about maya');
  // Its requester reads their own wording.
  assert.equal(chip(storedRow({ stage: 'waiting_for_you', why: 'question', whoseMove: 'requester' })).label, message('core:work.why.question'));

  // Its change's tests are running: the row says so, and it is busy.
  const checking = chip(storedRow({ stage: 'checking', change: storedChange() }, { mine: false }), { sessions: [sess({ status: 'paused' })] });
  assert.equal(checking.label, 'Checking');
  assert.equal(checking.spinner, true);
  assert.equal(checking.key, 'paused');
  // A bare claim, while the row says it stopped.
  const stopped = chip(storedRow({ stage: 'stopped', reason: 'build_failed' }, { mine: false }),
    { count: 0, users: [], sessions: [], claims: [{ username: 'bob', userId: 8, mine: false, claimedAt: '2026-08-12T00:00:00Z' }] });
  assert.equal(stopped.label, message('core:work.reason.buildFailed'));
  assert.equal(stopped.key, 'claimed');
  // The claim's lapse is detail the row does not carry: the note still says
  // the day it opens up for others again, as it does with no row at all.
  const lapse = Date.parse('2026-08-19T00:00:00Z');
  const claimed = chip(storedRow({ stage: 'stopped', reason: 'build_failed' }, { mine: false }),
    { count: 0, users: [], sessions: [], claims: [{ username: 'bob', userId: 8, mine: false, claimedAt: '2026-08-12T00:00:00Z', expiresAt: '2026-08-19T00:00:00Z' }] });
  assert.equal(claimed.clearAt, lapse);
  assert.equal(claimed.clearAt, chip(null, { count: 0, users: [], sessions: [], claims: [{ username: 'bob', userId: 8, mine: false, claimedAt: '2026-08-12T00:00:00Z', expiresAt: '2026-08-19T00:00:00Z' }] }).clearAt);
  assert.match(claimed.note, /opens up for others again on/, claimed.note);
  // So does a paused session's.
  const idle = chip(storedRow({ stage: 'waiting_for_you', why: 'question', whoseMove: 'requester' }, { mine: false }),
    { sessions: [sess({ status: 'paused', lastActivityAt: '2026-08-12T00:00:00Z' })] });
  assert.equal(idle.key, 'paused');
  assert.ok(idle.clearAt > 0);
  assert.match(idle.note, /clears itself on/, idle.note);

  // The row says a person is building it: their session words the chip.
  const theirs = chip(storedRow({ stage: 'building', line: { code: 'claimed', by: 'maya' }, whoseMove: 'builder' }, { mine: false }));
  assert.equal(theirs.label, 'Being worked on · maya');
  assert.equal(theirs.rowLeads, undefined);
  // Nobody has started on it, by the row: the session is the truest thing to say.
  assert.equal(chip(storedRow({ stage: 'reading', line: { code: 'waiting' } }, { mine: false })).label, 'Being worked on · maya');
  // No stored row (an older payload): the order it always had.
  assert.equal(chip(null).label, 'Being worked on · maya');

  // The Workshop's row says the row's words too, and names nobody.
  const brief = AppView._workshopBrief('issue', baseIssue({ in_progress: ip(), standing: asked }), null);
  assert.ok(brief.tags.some((t) => t.label === message('core:work.whyOthers.question')), JSON.stringify(brief.tags));
  assert.ok(!brief.tags.some((t) => /maya|Being worked on/.test(t.label)), JSON.stringify(brief.tags));
});

// Review B5 (19 Nov 2026): the chip of a request Homeroom bot is on named
// the bot's work from its own reading (_botOn), whatever the row said. A
// request whose plan waits for its OK read "Homeroom bot will build this",
// spinning, while its row, its foot and the bot tab said "Waiting for the
// plan to be OK'd". The chip names the bot only in the stage the row says;
// any other stage is the row's own word. Fed the row the server stores and
// sends (tests/lib/stored-row.js), as each viewer reads it.
test('a request waiting for its plan\'s OK: the chip says the row\'s word, not that the bot will build it', () => {
  const { storedRow } = require('./lib/stored-row');
  const { message } = require('./lib/platform-i18n');
  const AppView = makeAppView();
  const plan = { question: null, plan: { version: 2, sessionId: 9, at: '2026-11-19T10:00:00Z', waitingGo: true }, closeVote: null, draft: null, offers: [], reports: 0 };
  const row = (viewer) => storedRow({ stage: 'waiting_for_you', why: 'plan', whoseMove: 'requester', asks: plan }, viewer);

  // Anybody but its requester.
  const theirs = baseIssue({ standing: row({ mine: false }) });
  const st = AppView._issueWorkState(theirs);
  assert.equal(st.key, 'bot', 'still the bot\'s: nothing to start beside it');
  assert.equal(st.label, message('core:work.whyOthers.plan'));
  assert.notEqual(st.label, message('changes:chips.work.botQueued'));
  assert.equal(st.spinner, false, 'nothing runs while it waits for an OK');
  // #7236: this one wait needs a person to act, so its chip is amber (the
  // tint the app already gives a wait on somebody) rather than the grey
  // every other row word wears.
  assert.equal(st.tone, 'amber');
  assert.equal(st.who, null, 'and it names nobody');
  assert.match(st.note, /It starts once the plan is OK'd\./, st.note);
  assert.doesNotMatch(st.note, /as soon as a builder is free/);
  const chip = workChipHtml(AppView, theirs);
  // (The markup escapes its apostrophe.)
  assert.ok(chip.includes(message('core:work.whyOthers.plan').replace(/'/g, '&#x27;')), chip);
  assert.match(chip, /data-work-state="bot"/);
  assert.doesNotMatch(chip, /will build this/);
  // The Workshop's row says it too.
  const brief = AppView._workshopBrief('issue', theirs, null);
  assert.ok(brief.tags.some((t) => t.label === message('core:work.whyOthers.plan')), JSON.stringify(brief.tags));

  // Its requester reads their own wording.
  assert.equal(AppView._issueWorkState(baseIssue({ standing: row() })).label, message('core:work.why.plan'));

  // Every other stage the bot is on: the bot, named in the row's own stage.
  const named = (state) => AppView._issueWorkState(baseIssue({ standing: storedRow(state, { mine: false }) }));
  const cases = [
    [{ stage: 'reading', whoseMove: 'bot' }, 'changes:chips.work.botReading'],
    [{ stage: 'reading', line: { code: 'queued', asked: true }, whoseMove: 'bot' }, 'changes:chips.work.botQueued'],
    [{ stage: 'planning', whoseMove: 'bot' }, 'changes:chips.work.botPlanning'],
    [{ stage: 'building', whoseMove: 'bot' }, 'changes:chips.work.botBuilding'],
    [{ stage: 'building', line: { code: 'held_builds' }, whoseMove: 'bot' }, 'changes:chips.work.botQueued'],
    // T2.2: waiting for building credit is Ready to build, never building.
    [{ stage: 'building', line: { code: 'credit_wait' }, whoseMove: 'bot' }, 'changes:chips.work.botQueued'],
  ];
  for (const [state, id] of cases) {
    const got = named(state);
    assert.equal(got.key, 'bot', JSON.stringify(state));
    assert.equal(got.label, message(id), JSON.stringify(state));
    assert.equal(got.tone, 'bot', `#7182: ${JSON.stringify(state)} wears the bot tone`);
    assert.equal(got.rowWords, undefined, JSON.stringify(state));
  }
  // A credit wait is in the bot's queue, as the server reads it.
  const credit = baseIssue({ standing: storedRow({ stage: 'building', line: { code: 'credit_wait' }, whoseMove: 'bot' }, { mine: false }) });
  assert.equal(AppView._botOn(credit).what, 'queued');
  assert.match(AppView._issueWorkState(credit).note, /as soon as a builder is free/);
});
