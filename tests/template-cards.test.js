'use strict';

// A TEMPLATE ON A CARD, AND THE TEMPLATES CHIP. A template is an app that
// presents itself as something to start from: the public directory marks its
// row `template: true` and says how many communities run a version of it
// (`communities`) and how much they are all used (`template_plays`).
//
//   - its card wears "Template" over the picture, in the place of Joined and
//     of New (a card wears one tag), and says "38 communities" where another card says its
//     members; nothing about communities at zero;
//   - the kind chips gain Templates, first, only when a row is a template,
//     and it filters on the row's own word, in the browser.
//
// A row that does not say `template` is not a template, so a server that
// has not shipped the fields changes nothing here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createElement, loadTsx, renderComponent, renderToHtml } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const DATA = 'frontend/src/features/guest/guest-data.ts';
const CARD = 'frontend/src/features/communities/card.tsx';
const DISCOVER = 'frontend/src/features/guest/guest-discover.tsx';
const SHARED = 'frontend/src/features/guest/shared-apps.tsx';
const OPEN = 'frontend/src/features/home/open-apps.tsx';
const HOME = 'frontend/src/features/guest/guest-home.tsx';
const UI = 'frontend/src/features/templates/template-ui.tsx';
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const DAY = 24 * 60 * 60 * 1000;
const app = (slug, over = {}) => ({
  slug, name: slug.replace(/^./, (c) => c.toUpperCase()), member_count: 12, active_users: 3, merged_week: 0,
  created_at: new Date(Date.now() - 200 * DAY).toISOString(), contributors: [{}, {}], category: 'tools',
  url: `https://${slug}.example`, requires_login: true, guest_ready: true, ...over,
});
const ORGANIZER = app('organizer', { name: 'Community Organizer', template: true, communities: 38, template_plays: 4212, plays: 100 });
const TAG = /<span data-template-tag="" class="[^"]*">Template<\/span>/;

test('the directory row: a template only when it says so, and its counts are whole numbers or nothing', () => {
  const { isTemplate, templateCommunities, templatePlays } = loadTsx(DATA);
  assert.equal(isTemplate(ORGANIZER), true);
  for (const row of [app('plain'), app('zero', { template: false }), app('word', { template: 'true' }), app('one', { template: 1 }), null, undefined]) {
    assert.equal(isTemplate(row), false);
  }
  assert.equal(templateCommunities(ORGANIZER), 38);
  assert.equal(templatePlays(ORGANIZER), 4212);
  // Communities and opens across them are a template's: any other row has none.
  assert.equal(templateCommunities(app('plain', { communities: 5 })), 0);
  assert.equal(templatePlays(app('plain', { template_plays: 5 })), 0);
  for (const bad of [undefined, null, -3, 'many', NaN]) {
    assert.equal(templateCommunities({ ...ORGANIZER, communities: bad }), 0, String(bad));
    assert.equal(templatePlays({ ...ORGANIZER, template_plays: bad }), 0, String(bad));
  }
});

test('the big card: Template over the picture, "38 communities" where members go, and its opens across every version', () => {
  const card = loadTsx(CARD);
  const community = card.communityFromDirectory(ORGANIZER);
  assert.equal(community.template, true);
  assert.equal(community.communities, 38);
  assert.equal(community.plays, 4212, 'the opens of the original and every version, not the original alone');
  const html = renderToHtml(createElement(card.CommunityCardContent, { community }));
  assert.match(html, /<span class="cm-card-name">Community Organizer<\/span><span class="cm-card-members" data-cm-members="" data-cm-communities="38">38 communities<\/span>/);
  assert.match(html, /<span data-cm-plays="4212">4,212 opens<\/span>/);
  assert.doesNotMatch(html, /12 members/, 'one line under the name');
  assert.equal(message('home:communities.templateCommunities', { count: 1, formatted: '1' }), '1 community');
  // No community runs a version yet: the card reads as any other, members and its own opens.
  const none = card.communityFromDirectory({ ...ORGANIZER, communities: 0, template_plays: 0 });
  assert.equal(none.plays, 100);
  const bare = renderToHtml(createElement(card.CommunityCardContent, { community: none }));
  assert.match(bare, /<span class="cm-card-members" data-cm-members="">12 members<\/span>/);
  assert.doesNotMatch(bare, /data-cm-communities|communities</);
  // A row that is not a template never says communities, whatever it carries.
  const plain = card.communityFromDirectory(app('plain', { communities: 9, template_plays: 900, plays: 7 }));
  assert.equal(plain.template, false);
  assert.equal(plain.plays, 7);
  assert.doesNotMatch(renderToHtml(createElement(card.CommunityCardContent, { community: plain })), /data-cm-communities/);

  // Home's and the Communities page's lists draw Discover's card, so they say
  // the same (home/more-list.tsx, home/featured-rows.tsx).
  assert.match(read('frontend/src/features/home/more-list.tsx'), /import \{ Card \} from '\.\.\/guest\/guest-discover';/);
  assert.match(read('frontend/src/features/home/more-list.tsx'), /<Card app=\{app\} eager=\{i < 4\} joined=\{joined\?\.has\(app\.slug\)\} \/>/);
  assert.match(read('frontend/src/features/home/featured-rows.tsx'), /<Card app=\{app\} eager=\{eager\} featured lead=\{lead\} joined=\{joined\?\.has\(app\.slug\)\} \/>/);
  // Discover's card draws that card under its picture, and the tag over it.
  const discover = renderComponent(DISCOVER, 'Card', { app: ORGANIZER, onOpen() {} });
  assert.match(discover, TAG);
  assert.match(discover, /data-cm-communities="38">38 communities<\/span>/);
});

test('a card wears one tag: Template takes the place of Joined and of New', () => {
  const fresh = { created_at: new Date(Date.now() - 2 * DAY).toISOString() };
  const src = read(DISCOVER);
  // On the signed-in Home a template you joined keeps Template, and Joined takes New's place (home-discover-joined.test.js).
  assert.match(src, /\{isTemplate\(app\) \? <TemplateTag \/> : joined \? <JoinedTag \/> : isNew\(app\) \? <NewTag \/> : null\}/);
  const mine = renderComponent(DISCOVER, 'Card', { app: { ...ORGANIZER, ...fresh }, joined: true });
  assert.match(mine, TAG);
  assert.doesNotMatch(mine, /data-guest-card-joined|>New</);
  const shared = read(SHARED);
  assert.match(shared, /\{isTemplate\(app\) \? <TemplateTag \/> : isNew\(app\) \? <NewTag \/> : null\}/);
  for (const [file, name, props] of [[DISCOVER, 'Card', { onOpen() {} }], [SHARED, 'SharedCard', { phone: false }]]) {
    const both = renderComponent(file, name, { ...props, app: { ...ORGANIZER, ...fresh } });
    assert.equal([...both.matchAll(/data-template-tag=""/g)].length, 1, `${name}: the tag, once`);
    assert.doesNotMatch(both, />New</, `${name}: not New as well`);
    const newOnly = renderComponent(file, name, { ...props, app: app('fresh', fresh) });
    assert.match(newOnly, />New</, `${name}: a new app that is not a template still says New`);
    assert.doesNotMatch(newOnly, /data-template-tag/);
    assert.doesNotMatch(renderComponent(file, name, { ...props, app: app('plain') }), /data-template-tag|>New</);
  }
  // The tag: the brand's sun on its ink, drawn with whole class names.
  const ui = read(UI);
  assert.match(ui, /const TAG = 'rounded-full bg-\[#ffee6f\] px-2\.5 py-0\.5 text-xs font-bold leading-\[18px\] text-\[#15140f\] shadow-\[inset_0_0_0_1px_#15140f\] dark:bg-\[color:var\(--dark-sun\)\]';/);
  assert.equal(message('home:template.tag'), 'Template');
});

test('the small shared card says its communities where another says its opens, hidden at zero', () => {
  const html = renderComponent(SHARED, 'SharedCard', { app: ORGANIZER, phone: false });
  assert.match(html, TAG);
  assert.match(html, /<span class="cm-card-members gh-shared-facts" data-cm-members=""><span data-cm-communities="38">38 communities<\/span><span>12 members<\/span><\/span>/);
  assert.doesNotMatch(html, /data-cm-plays/, 'one use line');
  const none = renderComponent(SHARED, 'SharedCard', { app: { ...ORGANIZER, communities: 0 }, phone: false });
  assert.match(none, TAG, 'still a template');
  assert.match(none, /<span data-cm-plays="100">100 opens<\/span><span>12 members<\/span>/);
  assert.doesNotMatch(none, /data-cm-communities/);
});

test('the Templates chip: first among the kinds, only when a row is a template, and a filter on the row\'s own word', () => {
  const { TEMPLATES_KIND, presentKinds, presentCategories, ofKind, filterApps } = loadTsx(DATA);
  assert.equal(TEMPLATES_KIND, 'templates');
  const apps = [app('checkers', { category: 'games' }), ORGANIZER, app('ledger', { category: 'tools' })];
  assert.deepEqual(presentKinds(apps), ['templates', ...presentCategories(apps)]);
  const none = apps.filter((a) => a.slug !== 'organizer');
  assert.deepEqual(presentKinds(none), presentCategories(none), 'no template, no chip');
  assert.deepEqual(presentKinds([]), []);
  // The chip filters on `template === true`; a kind still filters on the category.
  assert.equal(ofKind(ORGANIZER, 'templates'), true);
  assert.equal(ofKind(apps[2], 'templates'), false);
  assert.equal(ofKind(ORGANIZER, 'tools'), true, 'a template keeps its own kind too');
  assert.equal(ofKind(apps[0], 'tools'), false);
  assert.equal(ofKind(apps[0], null), true);
  assert.deepEqual(filterApps(apps, '', 'templates').map((a) => a.slug), ['organizer']);
  assert.deepEqual(filterApps(apps, '', 'tools').map((a) => a.slug).sort(), ['ledger', 'organizer']);
  assert.deepEqual(filterApps(apps, 'ledg', 'templates'), []);
  assert.equal(message('auth:guest.category.templates'), 'Templates');
});

test('every list of kinds draws the chip from the same rule', () => {
  // The signed-out Home's Browse menu and both Homes' lists.
  assert.match(read(HOME), /presentKinds\(/);
  assert.match(read(HOME), /templates: AppWindowIcon,/);
  const open = read(OPEN);
  assert.match(open, /presentKinds\(/);
  assert.match(open, /ofKind\(/);
  assert.doesNotMatch(open, /presentCategories\(/, 'one list of kinds, not two');
  // The chip is drawn by the lists' own bar, with their own hook and its label.
  const apps = [ORGANIZER, ...Array.from({ length: 3 }, (_, i) => app(`app${i}`))];
  const { presentKinds } = loadTsx(DATA);
  const html = renderComponent(SHARED, 'SharedApps', {
    apps, query: '', search: '', onSearch() {}, narrowed: false, kinds: presentKinds(apps), kind: null, onKind() {},
    cols: 4, phone: false, onBuild() {},
  });
  assert.match(html, /data-home-join-kind="templates"[^>]*>Templates<\/button>/);
  assert.ok(html.indexOf('data-home-join-kind="templates"') < html.indexOf('data-home-join-kind="tools"'), 'Templates leads the kinds');
  assert.ok(html.indexOf('data-home-join-kind="all"') < html.indexOf('data-home-join-kind="templates"'), 'after All');
});
