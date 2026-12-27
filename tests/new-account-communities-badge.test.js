'use strict';

// The Communities tab's badge on a brand-new account (5 Oct 2026).
//
// Two new accounts on production opened their first session under an accent
// "5" and an "8" on the Communities tab. They had joined nothing and been
// asked nothing: every account with platform access is put in Homeroom, the
// platform's own community, and every change proposed to the platform was a
// vote they owed, so the tab asked for them about a community they never
// chose, on the screen that asks "What do you want to make?".
//
// The rule: a community you are in only as every account is ('auto') and
// have not taken part in yet is UNCHOSEN, and its votes do not put a number
// on the tab. They are still counted everywhere you go to look. The
// server's half (which communities are unchosen) runs against Postgres in
// tests/new-account-communities-badge-postgres.test.js; this file EXECUTES
// the client's half (tests/lib/render-tsx.js `loadTsx`): the scope store
// that reads the flag, the number the tab draws from it, and the tab itself.
//
// Run with: node --test tests/new-account-communities-badge.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createElement, loadTsx, renderToHtml } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const SCOPE_SRC = 'frontend/src/features/workshop/community-scope.ts';

/** A browser's worth of window: an account, a storage, and two endpoints. */
function fakeBrowser(userId, answers) {
  const store = new Map();
  globalThis.window = {
    App: { user: { id: userId } },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
    location: { search: '' },
    setTimeout, clearTimeout,
  };
  globalThis.fetch = async (url) => {
    const key = String(url).replace(/\?.*$/, '');
    const body = answers[key];
    return body ? { ok: true, json: async () => body } : { ok: false, json: async () => ({}) };
  };
}

test.afterEach(() => {
  delete globalThis.window;
  delete globalThis.fetch;
});

/** The scope store, on its own. */
function loadScope() {
  return { scope: loadTsx(SCOPE_SRC) };
}

const HOMEROOM = { slug: 'homeroom', name: 'Homeroom', self_hosted: true, audience: 'open', is_member: true };
const FLAT = { slug: 'flat-4b', name: 'Flat 4B Chores', audience: 'invited', is_member: true };
const HOMEROOM_OWED = ['proposal:11@0', 'proposal:12@0', 'proposal:13@1', 'proposal:14@0', 'governance:5'];

test('a brand-new account: Homeroom\'s five votes are counted, and the tab says nothing', async () => {
  fakeBrowser(41, {
    '/api/apps': { apps: [HOMEROOM] },
    '/api/workshop/counts': { counts: { homeroom: { working: 0, needs: 5, owed: HOMEROOM_OWED, unchosen: true } } },
  });
  const { scope } = loadScope();
  await scope.loadCommunities(true);
  const st = scope.communityScopeStore.get();
  assert.equal(st.info.homeroom.unchosen, true, 'the counts said so, and the scope keeps it beside the number');
  assert.equal(st.info.homeroom.needs, 5, 'the votes are still owed: the switcher still says "5 to vote"');
  assert.equal(st.totalNeeds, 5, 'and its All communities line counts them');
  assert.equal(st.badgeNeeds, 0, 'but none of them asks for a newcomer');
  // Nor does its own tile on the Communities page.
  assert.equal(scope.votesWaiting(st.info.homeroom), 0);
});

test('a member of a group with a change waiting for them: that one asks', async () => {
  fakeBrowser(42, {
    '/api/apps': { apps: [HOMEROOM, FLAT] },
    '/api/workshop/counts': {
      counts: {
        homeroom: { working: 0, needs: 5, owed: HOMEROOM_OWED, unchosen: true },
        'flat-4b': { working: 0, needs: 1, owed: ['proposal:90@0'] },
      },
    },
  });
  const { scope } = loadScope();
  await scope.loadCommunities(true);
  const st = () => scope.communityScopeStore.get();
  assert.equal(st().info['flat-4b'].unchosen, false, 'a community they are in by choice is never unchosen');
  assert.equal(st().totalNeeds, 6);
  assert.equal(st().badgeNeeds, 1, 'the group\'s one change, and not Homeroom\'s five');
  assert.equal(scope.votesWaiting(st().info['flat-4b']), 1, 'the number the group\'s own tile says');
  // A project page describing itself keeps what the counts said about it.
  scope.describe('homeroom', { owedCount: 6, owed: [...HOMEROOM_OWED, 'proposal:15@0'] });
  assert.equal(st().info.homeroom.unchosen, true, 'a page\'s own count does not undo it');
  assert.equal(st().badgeNeeds, 1);
  assert.equal(st().totalNeeds, 7);
});

// 26 Dec 2026: what waits is not votes alone, and not only in communities they
// are in (a plan in a private thread about a project they left).
test('the tab says things once something that is not a vote waits, and counts what waits elsewhere', async () => {
  fakeBrowser(45, {
    '/api/apps': { apps: [FLAT] },
    '/api/workshop/counts': {
      counts: {
        'flat-4b': { working: 0, needs: 3, votes: 1, owed: ['proposal:90@0', 'thread:4', 'mention:6'] },
        left: { working: 0, needs: 1, votes: 0, owed: ['plan:2'] },
      },
    },
  });
  const { scope } = loadScope();
  await scope.loadCommunities(true);
  const st = scope.communityScopeStore.get();
  assert.deepEqual([st.totalNeeds, st.totalVotes, st.badgeNeeds, st.badgeOther], [4, 1, 4, 3]);
  assert.equal(scope.votesWaiting(st.info['flat-4b']), 1, 'a tile that says votes counts votes');
  const said = workshopTab({ slug: null, info: st.info, list: ['flat-4b'], totalNeeds: 4, badgeNeeds: 4, badgeOther: 3 });
  assert.match(said, /<span class="platform-tab-votes" aria-label="4 things waiting on you">4<\/span>/);
  assert.match(said, /aria-label="Communities, 4 things waiting on you"/);
  assert.match(said, /title="4 things waiting on you"/);
});

test('once they have voted in Homeroom, its votes count on the tab', async () => {
  // The server stops marking it unchosen; the next read takes the flag off.
  fakeBrowser(43, {
    '/api/apps': { apps: [HOMEROOM] },
    '/api/workshop/counts': { counts: { homeroom: { working: 0, needs: 5, owed: HOMEROOM_OWED, unchosen: true } } },
  });
  const { scope } = loadScope();
  await scope.loadCommunities(true);
  assert.equal(scope.communityScopeStore.get().badgeNeeds, 0);
  fakeBrowser(43, {
    '/api/apps': { apps: [HOMEROOM] },
    '/api/workshop/counts': { counts: { homeroom: { working: 0, needs: 4, owed: HOMEROOM_OWED.slice(1) } } },
  });
  await scope.loadCommunities(true);
  const st = scope.communityScopeStore.get();
  assert.equal(st.info.homeroom.unchosen, false, 'read fresh on every load');
  assert.equal(st.badgeNeeds, 4);
});

test('#5296: All communities hands its counts to the tab, so a vote that lands moves both at once', async () => {
  fakeBrowser(44, {
    '/api/apps': { apps: [HOMEROOM, FLAT] },
    '/api/workshop/counts': {
      counts: {
        homeroom: { working: 0, needs: 5, owed: HOMEROOM_OWED, unchosen: true },
        'flat-4b': { working: 0, needs: 1, owed: ['proposal:90@0'] },
      },
    },
  });
  const { scope } = loadScope();
  await scope.loadCommunities(true);
  assert.equal(scope.communityScopeStore.get().badgeNeeds, 1);
  scope.takeCounts({
    homeroom: { working: 0, needs: 5, owed: HOMEROOM_OWED, unchosen: true },
    'flat-4b': { working: 0, needs: 2, owed: ['proposal:90@0', 'proposal:91@0'] },
  });
  const st = scope.communityScopeStore.get();
  assert.equal(st.badgeNeeds, 2, 'the page\'s read, on the tab without a read of its own');
  assert.equal(st.totalNeeds, 7);
  assert.equal(scope.votesWaiting(st.info.homeroom), 0, 'one definition: an unchosen community waits on nobody');
  assert.equal(scope.votesWaiting(st.info['flat-4b']), 2);
  scope.takeCounts({});
  assert.equal(scope.communityScopeStore.get().badgeNeeds, 0, 'a community the counts left out owes nothing');
});

// ── The tab itself ─────────────────────────────────────────────────────

const ui = loadTsx('tests/fixtures/tab-bar-api.ts');

function workshopTab(state) {
  const before = ui.communityScopeStore.get();
  ui.communityScopeStore.set(state);
  try {
    const html = renderToHtml(createElement(ui.PlatformTabs, {}));
    const at = html.indexOf('id="platform-tab-workshop"');
    assert.ok(at > 0, '#platform-tab-workshop renders');
    return html.slice(html.lastIndexOf('<a', at), html.indexOf('</a>', at) + 4);
  } finally {
    ui.communityScopeStore.set(before);
  }
}

test('the tab draws no accent number for an unchosen community, and draws one for a group\'s vote', () => {
  const homeroom = { slug: 'homeroom', name: 'Homeroom', iconUrl: null, iconEmoji: null, iconColor: null, needs: 8, unchosen: true };
  const flat = { slug: 'flat-4b', name: 'Flat 4B Chores', iconUrl: null, iconEmoji: '🧹', iconColor: null, needs: 1 };
  const list = ['homeroom', 'flat-4b'];

  const newcomer = workshopTab({ slug: null, info: { homeroom }, list: ['homeroom'], totalNeeds: 8, badgeNeeds: 0 });
  assert.doesNotMatch(newcomer, /platform-tab-votes/, 'a brand-new account: no badge');
  const onHomeroom = workshopTab({ slug: 'homeroom', info: { homeroom }, list: ['homeroom'], totalNeeds: 8, badgeNeeds: 0 });
  assert.doesNotMatch(onHomeroom, /platform-tab-votes/, 'nor with the tab on Homeroom');

  const member = workshopTab({ slug: null, info: { homeroom, flat }, list, totalNeeds: 9, badgeNeeds: 1 });
  assert.match(member, /<span class="platform-tab-votes" aria-label="1 vote waiting on you">1<\/span>/,
    'the group\'s one vote, in words for a screen reader, and only that one');
  const taking = workshopTab({ slug: 'homeroom', info: { homeroom: { ...homeroom, unchosen: false } }, list: ['homeroom'], totalNeeds: 8, badgeNeeds: 8 });
  assert.match(taking, /<span class="platform-tab-votes" aria-label="8 votes waiting on you">8<\/span>/,
    'someone who takes part in Homeroom still sees its votes');
});

test('the tab reads its number from badgeNeeds, and the counts route carries the flag', () => {
  // The tab is a door to all your communities, so its number is
  // `badgeNeeds`, the sum that leaves an unchosen community's votes out. It
  // no longer follows the community the tab was on, and the helper that
  // chose between the two (`tabVotes`) went with that.
  const bar = read('frontend/src/features/nav/tab-bar.tsx');
  assert.match(bar, /const votes = Number\(scope\.badgeNeeds\) \|\| 0;/);
  assert.doesNotMatch(bar, /scope\.totalNeeds/, 'the badge is not every vote owed, an unchosen community\'s among them');
  const route = read('src/routes/workshop-overview.js');
  assert.match(route, /communities\.unchosenCommunities\(pool, user\.id\)/);
  assert.match(route, /\.\.\.\(unchosen\.has\(slug\) \? \{ unchosen: true \} : \{\}\) \}\);/);
  // The switcher and the app menu still count what waits in every one of
  // them. The rule is kept in one place (asksForYou), which the tab's sum,
  // the tiles and the sidebar's row ask.
  // The Communities page's Needs you tile that said it too was drawn only
  // by the looks removed on 26 Nov 2026.
  const scope = read('frontend/src/features/workshop/community-scope.ts');
  assert.equal((scope.match(/!entry\.unchosen/g) || []).length, 1);
  assert.match(scope, /if \(!asksForYou\(info\[s\]\)\) continue;/);
  assert.match(read('frontend/src/features/nav/rail-communities.tsx'), /const needs = asksForYou\(c\) \?/);
  assert.match(read('frontend/src/features/home/home-pins-store.ts'), /owed\[slug\] = votesWaiting\(c\);/);
  for (const file of [
    'frontend/src/features/workshop/community-switcher.tsx',
    'frontend/src/features/app-context/app-context-sheet.tsx',
  ]) {
    assert.ok(!/\.unchosen\b|\bunchosen:/.test(read(file)), `${file} still counts every vote owed`);
  }
});
