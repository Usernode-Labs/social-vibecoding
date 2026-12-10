'use strict';

// #7645: the platform's own project shows its mark as a square tile.
//
// On Homeroom's own Workshop the top bar and the page's head showed the
// project's icon as a round badge: the stored picture was drawn with a 12px
// corner on a 28px box and, on the desktop bar, on a small white face, so a
// 30px image inside it was nearly a circle sitting on a white square. The
// sidebar's icons are rounded squares, and the reporter asked for the same
// here. Both tiles draw the brand mark edge to edge instead and carry
// `data-platform-mark`, which app.css uses to drop the face, the hairline and
// any shadow and to clip the picture to the tile's own corner.
//
// Only the platform's own project changes (`selfHosted` / `actions.selfHosted`),
// never a project that happens to be called Homeroom, and the sidebar, pins,
// launcher and Discover are untouched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const CSS = read('public/css/app.css');
const WORKSHOP = read('frontend/src/features/dev-board/workshop/workshop.tsx');
const MARK = '/brand/homeroom-mark.png';

let api = null;
const fixture = () => (api = api || loadTsx('tests/fixtures/platform-mark-tile-api.ts'));

// Both tiles read the same stores; set the open project and the route, render,
// and put the stores back so the next test starts from INITIAL.
function withProject(project, fn) {
  const ui = fixture();
  const beforeImprove = { ...ui.improveStore.get() };
  const beforeNav = { ...ui.navStore.get() };
  ui.improveStore.set({ ...beforeImprove, ...project });
  ui.navStore.set({ ...beforeNav, screen: 'app-view' });
  try {
    return fn(ui);
  } finally {
    ui.improveStore.set(beforeImprove);
    ui.navStore.set(beforeNav);
  }
}

const header = (ui) => renderToHtml(createElement(ui.HeaderTitle, { titleRef: { current: null } }));

test('the top bar draws the platform mark, clipped, with no face', () => {
  const html = withProject({
    slug: 'homeroom', name: 'Homeroom', selfHosted: true,
    iconUrl: '/app-icons/abc123', iconEmoji: null,
  }, header);
  assert.match(html, /id="header-app-tile"/, 'the platform\'s tile is drawn');
  assert.match(html, /id="header-app-tile"[^>]*data-platform-mark=""/,
    'the tile carries the hook app.css drops the face by');
  assert.match(html, new RegExp(`<img[^>]*src="${MARK}"`),
    'the stored icon is replaced by the brand mark');
  assert.match(html, /id="header-app-tile"[^>]*data-icon="image"/,
    'still an image tile, so app.css draws it as one');
});

test('every other project keeps its own stored icon and its face', () => {
  const html = withProject({
    slug: 'recipe-box', name: 'Recipe Box', selfHosted: false,
    iconUrl: '/app-icons/abc123', iconEmoji: null,
  }, header);
  assert.match(html, /id="header-app-tile"/);
  assert.doesNotMatch(html, /data-platform-mark/, 'no square-mark treatment');
  assert.match(html, /src="\/app-icons\/abc123"/, 'its own artwork is untouched');
});

test('a project merely named Homeroom is not the platform', () => {
  const html = withProject({
    slug: 'homeroom-clone', name: 'Homeroom', selfHosted: false,
    iconUrl: '/app-icons/def456', iconEmoji: null,
  }, header);
  assert.doesNotMatch(html, /data-platform-mark/, 'keyed on selfHosted, not the name');
  assert.match(html, /src="\/app-icons\/def456"/);
});

test('the Workshop head draws the same square mark for the platform', () => {
  const ui = fixture();
  const platform = renderToHtml(createElement(ui.WorkshopHeadHero, {
    slug: 'homeroom', name: 'Homeroom', iconUrl: '/app-icons/abc123', iconEmoji: null, platform: true,
  }));
  assert.match(platform, /class="app-icon-tile dev-ws-headhero-tile"[^>]*data-platform-mark=""/,
    'the head tile carries the hook');
  assert.match(platform, new RegExp(`<img[^>]*src="${MARK}"`), 'and the mark');
  const other = renderToHtml(createElement(ui.WorkshopHeadHero, {
    slug: 'recipe-box', name: 'Recipe Box', iconUrl: '/app-icons/abc123', iconEmoji: null,
  }));
  assert.doesNotMatch(other, /data-platform-mark/, 'another project\'s head is untouched');
  assert.match(other, /src="\/app-icons\/abc123"/);
});

test('the Workshop tells its head that the project is the platform\'s own', () => {
  assert.match(WORKSHOP, /<WorkshopHeadHero[\s\S]*?platform=\{!!actions\.selfHosted\}[\s\S]*?\/>/,
    'read from the open project, never from its name');
});

test('app.css drops the face and clips the mark to the tile\'s own corner', () => {
  const block = CSS.slice(CSS.indexOf('.app-icon-tile[data-platform-mark]'));
  const rule = (selector) => {
    const at = block.indexOf(selector);
    assert.notEqual(at, -1, `${selector} is declared`);
    return block.slice(at, block.indexOf('}', at));
  };
  const tile = rule('.app-icon-tile[data-platform-mark] {');
  assert.match(tile, /background-color:\s*transparent/);
  assert.match(tile, /box-shadow:\s*none/);
  assert.match(tile, /border-width:\s*0/, 'no hairline, so the mark reaches the tile edge');
  const img = rule('.app-icon-tile[data-platform-mark] > img');
  assert.match(img, /border-radius:\s*inherit/, 'the picture takes the tile\'s corner');
  // The desktop bar's white face rule is more specific than the base one, so
  // the bar's tile has its own rule that clears the face too.
  const bar = rule('html:root #platform-header #header-app-tile[data-platform-mark]');
  assert.match(bar, /background-color:\s*transparent/);
  assert.match(bar, /box-shadow:\s*none/);
  // The dark-mode ring is what keeps the black mark visible on dark grounds.
  assert.match(CSS, /\.dark :is\(\.app-icon-tile, img\[src\$="\/brand\/homeroom-mark\.png"\]/);
});

test('AppIconLink puts the hook on each of its three renders', () => {
  const VIEW = read('frontend/src/features/apps/app-card-view.tsx');
  assert.match(VIEW, /const platform = platformMark \? \{ 'data-platform-mark': '' \} : null;/);
  assert.equal((VIEW.match(/\{\.\.\.platform\}/g) || []).length, 3,
    'the plain box, the nested span and the anchor all carry it');
});
