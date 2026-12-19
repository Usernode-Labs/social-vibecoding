'use strict';

// A TEMPLATE'S PAGE, SIGNED OUT (frontend/src/features/guest/
// guest-project.tsx). A template is an app that presents itself as something
// a group starts its own from (the overview's `template: true`). Its page is
// the project page with five things said its way:
//
//   - "Template" over the banner's picture, whose pill says "Open the demo";
//   - Use as template is the main button and Try it the one beside it, with
//     Join in the ⋯;
//   - the people line: "12 collaborators · 38 communities use it";
//   - "How this template works", three rows of its own;
//   - Communities and Opens across them where another page has hearts.
//
// A page that is not a template's is as it was (tests/guest-discover.test.js
// and tests/guest-project-h.test.js pin that page).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createElement, loadTsx, renderComponent, renderToHtml } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const DATA = 'frontend/src/features/guest/guest-data.ts';
const PROJECT = 'frontend/src/features/guest/guest-project.tsx';
const CARD = 'frontend/src/features/guest/project-card.tsx';
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const text = (html) => html.replace(/<[^>]+>/g, '\n').split('\n').map((t) => t.trim()).filter(Boolean)
  .map((t) => t.replace(/&#x27;/g, "'").replace(/&amp;/g, '&'));

const ORGANIZER = {
  slug: 'organizer', name: 'Community Organizer', description: 'A customizable organizer for groups.', category: 'tools',
  featured: true, featured_order: 1, active_users: 9, open_votes: 0, created_at: '2026-06-19T00:00:00.000Z',
  member_count: 12, merged_count: 40, contributors: [{}, {}, {}], guest_ready: true, requires_login: true,
  url: 'https://organizer.example', template: true, communities: 38, template_plays: 4212, plays: 100, hearts: 3,
};
const choices = (...labels) => labels.map((label, i) => ({ id: `c${i}`, label, default: true }));
const BLOCK = {
  enabled: true,
  options: [
    { id: 'look', label: 'Look', pick: 'one', choices: choices('Porch', 'Noticeboard') },
    { id: 'tools', label: 'Tools', pick: 'many', choices: choices('Get-togethers', 'Sign-ups', 'Polls', 'Find a time', 'People') },
  ],
  asks: { getIn: true, approval: true },
};
const overview = (over = {}, block = BLOCK) => ({
  app: { ...ORGANIZER, builders: 12, template_block: block, ...over }, votes: [], merged: [], activity: { active_week: 9 },
});
const page = (props = {}) => renderComponent(PROJECT, 'GuestProject', {
  app: ORGANIZER, primaryClass: 'pill', onIntent() {}, onOpenInside() {}, onShare() {}, initialOverview: overview(), others: [], ...props,
});

test('the banner: Template over the picture, which opens the demo', () => {
  const html = page();
  assert.match(html, /<section data-app-banner="guest" data-project-card="guest"[^>]*data-guest-project-template=""/);
  assert.match(html, /<span[^>]*data-project-preview-open-label=""[^>]*><svg[\s\S]*?<\/svg>Open the demo<\/span>/);
  assert.match(html, /<span class="pointer-events-none absolute start-3 top-3 z-\[1\] flex" data-project-preview-tag=""><span data-template-tag="" class="[^"]*">Template<\/span><\/span>/);
  assert.equal([...html.matchAll(/data-template-tag=""/g)].length, 1);
  // The banner takes both from whoever draws it, and says nothing of its own.
  const card = read(CARD);
  assert.match(card, /openLabel=\{openPictureLabel\} tag=\{pictureTag\}/);
  assert.match(read(PROJECT), /openPictureLabel=\{template \? t\('auth:guest\.project\.card\.openDemo'\) : undefined\}/);
  assert.match(read(PROJECT), /pictureTag=\{template \? <TemplateTag className="" \/> : null\}/);
});

test('its buttons: Use as template leads, Try it beside it, and the ⋯ holds Share and Join', () => {
  const html = page();
  assert.match(html, /<div data-project-card-actions="" class="apb-actions"><button type="button" data-guest-template-main="" class="apb-btn apb-btn-sun apb-btn-grow"><span class="truncate">Use as template<\/span><\/button><a href="[^"]*" data-guest-try="organizer"[^>]*class="apb-btn apb-btn-white apb-btn-grow"[^>]*><span class="truncate">Try it<\/span><\/a><div[^>]*data-banner-more=""/);
  assert.doesNotMatch(html, /data-guest-join-project=/, 'Join is a row of the ⋯ here');
  const src = read(PROJECT);
  const actions = src.slice(src.indexOf('const templateActions = ('), src.indexOf('const actions = template && !signedIn ? templateActions : ('));
  assert.match(actions, /data-guest-template-main="" className=\{CARD_MAIN_BTN\} onClick=\{useAsTemplate\}/);
  assert.match(actions, /\{ key: 'share',[^\n]*onSelect: \(\) => onShare\(app\) \},\n\s*\{ key: 'join',[^\n]*onSelect: \(\) => onIntent\(\{ kind: 'join', app \}\) \},/);
  assert.doesNotMatch(actions, /key: 'template'/, 'not a second Use as template under the first');
  // One act, whichever button: the page that draws this one decides what it does.
  assert.match(src, /const useAsTemplate = \(\) => onIntent\(\{ kind: 'template', app \}\);/);
  // A demo that needs an account: Sign up to open is the white pill instead of Try it.
  const locked = page({ app: { ...ORGANIZER, guest_ready: false }, initialOverview: overview({ guest_ready: false }) });
  assert.match(locked, /data-guest-template-main=""[^>]*><span class="truncate">Use as template<\/span><\/button><button type="button" data-guest-use="" class="apb-btn apb-btn-white apb-btn-grow"><span class="truncate">Sign up to open<\/span><\/button>/);
  assert.doesNotMatch(locked, /data-guest-try=/);
  // An account still waiting cannot make a project: it keeps the page's own buttons.
  const waiting = page({ signedIn: true });
  assert.doesNotMatch(waiting, /data-guest-template-main=/);
  assert.match(waiting, /data-guest-share=""/);
  for (const [id, words] of [['auth:guest.project.useAsTemplate', 'Use as template'], ['auth:guest.project.tryIt', 'Try it'], ['auth:guest.project.card.openDemo', 'Open the demo']]) {
    assert.equal(message(id), words);
  }
});

test('the people line: its collaborators, then how many communities use it', () => {
  const html = page();
  assert.match(html, /<span data-guest-people-collaborators=""><b>12<\/b> collaborators<\/span><span aria-hidden="true"> · <\/span><span data-guest-people-communities=""><b>38<\/b> communities use it<\/span>/);
  assert.doesNotMatch(html, /data-guest-people-active=/, 'in place of who was active this week');
  assert.match(page({ initialOverview: overview({ communities: 1 }) }), /<b>1<\/b> community uses it</);
  // No community has started from it yet: the line every page has.
  const none = page({ app: { ...ORGANIZER, communities: 0 }, initialOverview: overview({ communities: 0, template_plays: 0 }) });
  assert.doesNotMatch(none, /data-guest-people-communities=|communities use it/);
});

test('How this template works: three rows of its own, the first naming the template\'s own tools', () => {
  const html = page();
  const strip = html.slice(html.indexOf('<section data-guest-how=""'), html.indexOf('</section>', html.indexOf('<section data-guest-how=""')));
  assert.deepEqual(text(strip), [
    'How this template works', 'Your group gets its own',
    'Pick the tools your group needs', 'Get-togethers, Sign-ups, Polls and more',
    'Change it by asking', 'Describe it, Homeroom builds it',
    'Keep getting its updates', 'Your group votes on each one',
  ]);
  // The rows keep the strip's own hooks, so its grid and its tiles are the page's.
  assert.deepEqual([...strip.matchAll(/data-guest-how-point="([a-z]+)"/g)].map((m) => m[1]), ['run', 'change', 'votes']);
  // The names are the group a visitor picks many from, as the template wrote them.
  const { templatePickNames } = loadTsx(DATA);
  assert.deepEqual(templatePickNames(BLOCK), ['Get-togethers', 'Sign-ups', 'Polls', 'Find a time', 'People']);
  assert.deepEqual(templatePickNames({ options: [BLOCK.options[0]] }), ['Porch', 'Noticeboard'], 'no pick-many group: its first group');
  for (const none of [null, undefined, {}, { options: [] }, { options: [{ id: 'x', label: 'X', pick: 'many', choices: [] }] }, { options: 'tools' }]) {
    assert.deepEqual(templatePickNames(none), []);
  }
  // Three or fewer are all named, joined the language's way; none named, plain words.
  const few = page({ initialOverview: overview({}, { enabled: true, options: [{ id: 'tools', label: 'Tools', pick: 'many', choices: choices('Polls', 'Rides') }] }) });
  assert.match(few, /<b[^>]*>Pick the tools your group needs<\/b><span data-ghp-mut=""[^>]*>Polls, Rides<\/span>/);
  const bare = page({ initialOverview: overview({}, { enabled: true }) });
  assert.match(bare, /<b[^>]*>Pick the tools your group needs<\/b><span data-ghp-mut=""[^>]*>Start with the parts you want<\/span>/);
  assert.match(page({ initialOverview: overview({ template_block: undefined }) }), />Start with the parts you want</, 'an overview without the block');
});

test('two figures where another page has hearts: Communities, and Opens across them', () => {
  const html = page();
  assert.match(html, /<div data-guest-template-figures=""[^>]*><div[^>]*data-template-figures=""[^>]*><div[^>]*data-template-figure-communities="38"[^>]*><span[^>]*>Communities<\/span><span[^>]*>38<\/span><\/div><div[^>]*data-template-figure-plays="4212"[^>]*><span[^>]*>Opens across them<\/span><span[^>]*>4,212<\/span><\/div><\/div><\/div>/);
  assert.doesNotMatch(html, /data-guest-popularity=/);
  // A game is played.
  const { TemplateFigures } = loadTsx(PROJECT);
  assert.match(renderToHtml(createElement(TemplateFigures, { communities: 2, plays: 9, played: true })), />Plays across them</);
  // Before any community has started from it there is nothing to count.
  const none = page({ app: { ...ORGANIZER, communities: 0 }, initialOverview: overview({ communities: 0, template_plays: 0 }) });
  assert.doesNotMatch(none, /data-guest-template-figures=/);
  assert.match(read(PROJECT), /\{template && communities \? \(/);
});

test('Help build it says what a vote here decides, and the page offers no second way to start one', () => {
  const html = page();
  assert.match(html, /<h2[^>]*>Help build it<\/h2><p[^>]*>Suggest changes\. Vote on what every version is offered\.<\/p>/);
  assert.doesNotMatch(html, /data-guest-template=""/, 'the banner\'s main button is that act');
  assert.match(read(PROJECT), /\{signedIn \|\| template \? null : \(\s+<section data-guest-template=""/);
});

test('a page that is not a template\'s has none of it', () => {
  const plain = { ...ORGANIZER, template: false, communities: 0, template_plays: 0 };
  const html = renderComponent(PROJECT, 'GuestProject', {
    app: plain, primaryClass: 'pill', onIntent() {}, onOpenInside() {}, onShare() {}, others: [],
    initialOverview: { app: { ...plain, builders: 12 }, votes: [], merged: [], activity: { active_week: 9 } },
  });
  assert.doesNotMatch(html, /data-template-tag|data-guest-template-main|data-guest-project-template|data-guest-template-figures|data-guest-people-communities|How this template works|Open the demo/);
  assert.match(html, /data-guest-join-project=""/);
  assert.match(html, /data-guest-template=""/, 'Want one for your own group?');
  assert.match(html, /How this app works/);
  // The directory's row alone, before the overview has come, decides the same way.
  const early = renderComponent(PROJECT, 'GuestProject', { app: ORGANIZER, primaryClass: 'pill', onIntent() {}, onOpenInside() {}, onShare() {}, others: [] });
  assert.match(early, /data-guest-template-main=""/);
  assert.match(early, />Start with the parts you want</, 'its tools are named once the overview says them');
  assert.match(read(PROJECT), /const template = isTemplate\(overview\?\.app \?\? app\);/);
});

test('no word of the page says remix, copy or fork', () => {
  const catalog = JSON.parse(read('frontend/locales/en/auth.json'));
  for (const [id, entry] of Object.entries(catalog)) {
    if (!/templateHow|templateFigures|subTemplate|people\.communities|tryIt|openDemo|category\.templates/.test(id)) continue;
    assert.doesNotMatch(entry.text, /remix|\bcopy\b|\bcopies\b|\bfork|—/i, id);
    assert.ok(entry.description && entry.description.length > 20, `${id} says where it appears`);
  }
});
