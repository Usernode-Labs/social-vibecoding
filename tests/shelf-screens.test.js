'use strict';

// The screens of a community with more than one app
// (docs/plans/community-apps.md, "The screens"; frontend/src/features/shelf/),
// drawn from a payload: the hub's shelf, the Workshop's chips and the other
// apps' rows, what a template goes well with, and the public link in Share.
//
// Run with: node --test tests/shelf-screens.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const FEATURES = 'frontend/src/features/shelf';
const app = (slug, name, more = {}) => ({
  slug, name, status: 'running', home: false, description: null, icon_url: null, icon_emoji: '🏃', opens: 'members', ...more,
});
const shelf = (more = {}) => ({
  home: 'runs', name: 'Runs', slots: { used: 2, max: 8 }, canAdd: true, full: false, asked: [],
  apps: [app('runs', 'Runs', { home: true }), app('site', 'Website', { opens: 'link' })], ...more,
});
const draw = (Component, props) => renderToHtml(createElement(Component, props));
const attrs = (html, name) => [...html.matchAll(new RegExp(`${name}="([^"]*)"`, 'g'))].map((m) => m[1]);

test('a community with one app draws no shelf, chips or chip counts', () => {
  const { HubShelf } = loadTsx(`${FEATURES}/hub-shelf.tsx`);
  const { AppChips } = loadTsx(`${FEATURES}/workshop-apps.tsx`);
  const one = shelf({ apps: [app('runs', 'Runs', { home: true })] });
  for (const s of [one, null, undefined]) {
    assert.equal(draw(HubShelf, { slug: 'runs', shelf: s }), '');
    assert.equal(draw(AppChips, { slug: 'runs', shelf: s }), '');
  }
  // On an added app's own page the shelf is not drawn either: it is the community's.
  assert.equal(draw(HubShelf, { slug: 'site', shelf: shelf() }), '');
});

test('the shelf: each app and who can open it, what is up for a vote, and Add an app for whoever may', () => {
  const { HubShelf } = loadTsx(`${FEATURES}/hub-shelf.tsx`);
  const html = draw(HubShelf, { slug: 'runs', shelf: shelf({ asked: [{ issueId: 7, name: 'Photo wall', icon: '📷', href: '#app/runs/dev/governance/7', askedBy: 'theo' }] }) });
  assert.deepEqual(attrs(html, 'data-shelf-app'), ['runs', 'site']);
  assert.match(html, /aria-label="Website, Members, and anyone with the public link"|aria-label="Website[^"]*public link[^"]*"/);
  assert.match(html, /data-shelf-asked="7" href="#app\/runs\/dev\/governance\/7"/);
  assert.match(html, /Up for a vote/);
  assert.match(html, /data-shelf-add=""/);
  assert.ok(!draw(HubShelf, { slug: 'runs', shelf: shelf({ canAdd: false }) }).includes('data-shelf-add'));
  // Pictures while there is room for them, icons after that.
  assert.match(html, /data-shelf-look="pictures"/);
  const many = shelf({ apps: ['runs', 'a', 'b', 'c'].map((s) => app(s, s, { home: s === 'runs' })) });
  assert.match(draw(HubShelf, { slug: 'runs', shelf: many }), /data-shelf-look="icons"/);
});

test('the Workshop\'s chips: All is the community\'s, another app\'s chip is chosen on its own page', () => {
  const { AppChips } = loadTsx(`${FEATURES}/workshop-apps.tsx`);
  const chosen = (html) => [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]).filter((b) => /aria-pressed="true"/.test(b)).flatMap((b) => attrs(b, 'data-ws-app'));
  const home = draw(AppChips, { slug: 'runs', shelf: shelf() });
  assert.deepEqual(attrs(home, 'data-ws-app'), ['', 'runs', 'site']);
  assert.deepEqual(chosen(home), ['']);
  assert.deepEqual(chosen(draw(AppChips, { slug: 'site', shelf: shelf() })), ['site']);
});

test('another app\'s row: a vote still owed is Needs you, one cast waits on others, a request waits on somebody', () => {
  const { openFacts, owesVote } = loadTsx(`${FEATURES}/workshop-apps.tsx`);
  const change = { kind: 'change', id: 12, number: 4, title: 'x', by: 'jo', at: null, stage: 'vote', href: '#' };
  assert.equal(owesVote(change, ['proposal:12@3']), true, 'whichever version of it is asked about');
  assert.equal(owesVote(change, ['proposal:123@1', 'governance:12']), false);
  assert.equal(owesVote({ kind: 'decision', id: 12 }, ['governance:12']), true);
  assert.equal(owesVote({ kind: 'request', id: 12 }, ['proposal:12']), false);
  assert.deepEqual(openFacts(change, ['proposal:12'], 'maya'), { stage: 'approval', asks: 'vote', yours: false });
  assert.deepEqual(openFacts(change, [], 'jo'), { stage: 'approval', asks: null, yours: true });
  assert.equal(openFacts({ ...change, stage: 'going' }, [], null).stage, 'almost');
  assert.equal(openFacts({ ...change, stage: 'making' }, [], null).stage, 'making');
  assert.equal(openFacts({ ...change, kind: 'request', stage: 'open' }, [], null).stage, 'notStarted');
});

test('what a template goes well with: nothing is ticked for anybody, and a tick is kept until it is made', () => {
  const kept = new Map();
  globalThis.sessionStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
  try {
    const { GoesWellPick, AlsoAdds, setPicked } = loadTsx(`${FEATURES}/goes-well.tsx`);
    const suggested = [{ slug: 'site', name: 'Website', why: 'A front page', icon_url: null, icon_emoji: '🌐' }, { slug: 'news', name: 'Newsletter', why: null, icon_url: null, icon_emoji: '📰' }];
    const page = () => draw(GoesWellPick, { template: 'club', name: 'Club', suggested, className: 'card' });
    assert.deepEqual(attrs(page(), 'data-shelf-also'), ['site', 'news']);
    assert.ok(!/checked=""/.test(page()));
    assert.match(draw(AlsoAdds, { template: 'club', suggested }), /Also adds: .*nothing else/);
    setPicked('club', ['news', 'something-else']);
    assert.equal((page().match(/checked=""/g) || []).length, 1);
    const line = draw(AlsoAdds, { template: 'club', suggested });
    assert.match(line, /Also adds: <b[^>]*>Newsletter<\/b>/, 'and only what it still suggests');
    assert.equal(kept.get('hr:template-also:club'), '["news","something-else"]');
    setPicked('club', []);
    assert.equal(kept.size, 0);
    assert.equal(draw(GoesWellPick, { template: 'club', name: 'Club', suggested: [], className: 'card' }), '');
  } finally { delete globalThis.sessionStorage; }
});

test('the community\'s name in Settings: its own or its first app\'s, a box to change it, or the vote it waits on', () => {
  const { CommunityNameRow } = loadTsx(`${FEATURES}/settings-cards.tsx`);
  const row = (more) => draw(CommunityNameRow, { slug: 'runs', shelf: shelf(more), alone: false, onNamed: () => {} });
  const first = row({ canName: true, ownName: null });
  assert.match(first, /<button[^>]*data-ws-setting="community-name"/);
  assert.match(first, /Runs, after its first app/);
  const own = row({ canName: true, ownName: 'Riverside Runners', name: 'Riverside Runners' });
  assert.match(own, /Riverside Runners/);
  assert.ok(!own.includes('after its first app'));
  const waiting = { issueId: 9, name: 'Riverside Runners', href: '#app/runs/dev/governance/9', askedBy: 'theo' };
  assert.match(row({ canName: true, naming: waiting }), /<a[^>]*href="#app\/runs\/dev\/governance\/9"[\s\S]*“Riverside Runners” is up for a vote/);
  assert.match(row({ canName: true, naming: { ...waiting, name: null }, name: 'Riverside Runners' }), /“Runs” is up for a vote/, 'back to its first app\'s');
  assert.equal(row({ canName: false }), '', 'somebody who may not ask');
});

test('the public link in Share: off with a switch for a member, on with a new code and a look, and the vote it waits on', () => {
  const { PublicLinkRows } = loadTsx(`${FEATURES}/public-link.tsx`);
  const nothing = { reload: async () => {}, onMake: () => {}, onLeave: () => {} };
  const rows = (links) => draw(PublicLinkRows, { slug: 'site', name: 'Website', links: { needed: true, canAsk: true, address: 'https://site.example.test', links: [], asked: [], ...links }, ...nothing });
  const off = rows({});
  assert.match(off, /data-share-link="off"/);
  assert.match(off, /type="checkbox"/);
  assert.ok(!off.includes('data-share-look'));
  assert.ok(!rows({ canAsk: false }).includes('type="checkbox"'), 'somebody who may not ask is only told');
  const on = rows({ links: [{ kind: 'code', url: 'https://example.test/s/abc', since: '2026-12-24T10:00:00Z', askedBy: 'theo', yes: 3 }] });
  assert.match(on, /data-share-link="code"/);
  assert.match(on, /data-share-link-replace=""/);
  assert.match(on, /data-share-look=""/);
  const address = rows({ links: [{ kind: 'address', url: 'https://site.example.test', since: '2026-12-24T10:00:00Z', askedBy: 'theo', yes: 1 }] });
  assert.ok(!address.includes('data-share-link-replace'), 'an address has no code to replace');
  assert.match(rows({ asked: [{ kind: 'code', issueId: 9, href: '#app/site/dev/governance/9', askedBy: 'theo' }] }), /data-share-link-asked="code"/);
});

test('turning the public link on: which lists a visitor gets, where Homeroom decides that', () => {
  const { MakeLink } = loadTsx(`${FEATURES}/public-link.tsx`);
  const says = (lists) => {
    const html = draw(MakeLink, { slug: 'cup', name: 'Cup', address: 'https://cup.example.org', lists, onAsked: () => {} });
    return ['see', 'shut'].map((part) => html.match(new RegExp(`data-share-${part}="">([^<]*)<`))[1]);
  };
  const rest = 'he discussion, the votes, the code and the community’s other apps.';
  const own = ['To answer or post, they need to be a member.', `T${rest}`];
  assert.deepEqual(says(null), own, 'an app with its own server');
  assert.deepEqual(says({ open: [], closed: [] }), own, 'an app that keeps no lists');
  assert.deepEqual(says({ open: ['Race results', 'Teams'], closed: [] }),
    ['They see everything in these lists, but not who added it: Race results, Teams. To add anything, they need to be a member.', `T${rest}`]);
  assert.deepEqual(says({ open: [], closed: ['Diaries'] }),
    ['This app keeps all its lists to members, so they will see it empty.', `These lists: Diaries. Also t${rest}`]);
});
