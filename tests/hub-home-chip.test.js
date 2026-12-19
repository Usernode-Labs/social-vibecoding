// "‹ Home" over a project Hub's banner on a computer (task 3044).
//
// A phone's header has the back disc on a Hub ("Back to Home",
// nav-drawer/header-drawer.tsx). From 768px it is not drawn, so a project
// opened from Home had no way back on the page. The Hub draws the
// signed-out page's chip (guest/project-card.tsx BACK_CHIP) over its
// banner, shown from 768px by CSS alone, so the first render is the same
// at every width and matches the prerendered document (React #418).
//
// 18 Dec 2026: it names where the community was opened from, "‹ All
// communities" when that was All communities (dev-board/workshop/hub-back.ts;
// the rule itself is tests/hub-back.test.js).
//
// Run with: node --test tests/hub-home-chip.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const CHIP = 'frontend/src/features/dev-board/workshop/hub-home-chip.tsx';
const WORKSHOP = read('frontend/src/features/dev-board/workshop/workshop.tsx');
const CSS = read('public/css/app.css');

test('the chip is the signed-out page\'s back chip, reading Home with a chevron', () => {
  const { HubHomeChip } = loadTsx(CHIP);
  const { BACK_CHIP } = loadTsx('frontend/src/features/guest/project-card.tsx');
  const html = renderToHtml(createElement(HubHomeChip, { slug: 'notes' }));
  assert.match(html, /^<div class="hidden" data-ws-hub-home="">/, 'a wrapper the hub\'s grid places, hidden until app.css shows it');
  assert.match(html, /<button type="button"/);
  assert.ok(html.includes(`class="${BACK_CHIP}"`), 'the same chip as "‹ All communities"');
  assert.match(html, /<svg[^>]*aria-hidden="true"/, 'the chevron is decoration');
  const text = message('project:hub.homeChip.text');
  const label = message('project:hub.homeChip.label');
  assert.equal(text, 'Home');
  assert.ok(html.includes(`aria-label="${label}"`));
  assert.ok(html.includes(`>${text}</button>`));
  assert.doesNotMatch(html, /\bid="/, 'no new shell id');
});

test('the guest page still draws the shared chip', () => {
  const guest = read('frontend/src/features/guest/guest-project.tsx');
  assert.match(guest, /import \{ BACK_CHIP,[^}]*\} from '\.\/project-card'/);
  assert.match(guest, /data-guest-all-communities=""\s*\n\s*className=\{cn\(BACK_CHIP, 'mb-3\.5'\)\}/);
});

test('opened from All communities, it reads All communities, and its press is the phone disc\'s', () => {
  const pressed = [];
  const asked = [];
  const { HubHomeChip } = loadTsx(CHIP, {
    stubs: {
      './hub-back': {
        useHubOrigin: (slug) => { asked.push(slug); return 'communities'; },
        backFromHub: (slug) => pressed.push(slug),
      },
    },
  });
  const html = renderToHtml(createElement(HubHomeChip, { slug: 'notes' }));
  assert.deepEqual(asked, ['notes'], 'it asks for its own community\'s way back');
  const text = message('project:hub.communitiesChip.text');
  const label = message('project:hub.communitiesChip.label');
  assert.equal(text, 'All communities');
  assert.equal(label, 'Back to All communities');
  assert.ok(html.includes(`aria-label="${label}"`));
  assert.ok(html.includes(`>${text}</button>`));
  const chip = read(CHIP);
  assert.match(chip, /onClick=\{\(\) => backFromHub\(slug\)\}/, 'where it goes is hub-back.ts\'s, as the phone disc\'s is');
  assert.doesNotMatch(chip, /navigateHome|_stepBackTo/);
  assert.equal(pressed.length, 0);
});

test('the hub draws it right before its banner, on the Hub only', () => {
  const chip = WORKSHOP.indexOf("{slug && tab === 'status' ? <HubHomeChip slug={slug} /> : null}");
  const card = WORKSHOP.indexOf('<CommunityCard', chip);
  assert.ok(chip > 0, 'drawn on the status place, not Settings');
  assert.ok(card > chip && card - chip < 200, 'immediately before the banner');
});

test('CSS shows it only from 768px, first in the hub\'s grid', () => {
  const rule = /@media \(min-width: 768px\) \{\s*html:root #dev-workshop \.dev-ws\[data-ws-tab="status"\] > \.dev-ws-tabbody > \[data-ws-hub-home\] \{([^}]*)\}/.exec(CSS);
  assert.ok(rule, 'shown from 768px on the hub');
  assert.match(rule[1], /order: -1;/, 'above the banner (order 0)');
  assert.match(rule[1], /display: flex;/, 'over the wrapper\'s `hidden`: phones keep the header disc');
  // No width read in the component: the first render must match the prerender.
  assert.doesNotMatch(read(CHIP), /matchMedia|innerWidth/);
});
