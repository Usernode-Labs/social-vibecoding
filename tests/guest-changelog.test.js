'use strict';
// The public changelog at `/changelog` (frontend/src/features/guest/
// changelog.tsx): the page in the signed-out website's look, its address,
// and the front page's link to it. Source checks, as the page reads its days
// from the server in an effect; the server's own reads are held by
// tests/changelog.test.js and tests/changelog-postgres.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { renderComponent } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const PAGE = 'frontend/src/features/guest/changelog.tsx';
const LANDING = 'frontend/src/features/auth/landing.tsx';
const STORY = 'frontend/src/features/auth/story.tsx';
const catalog = JSON.parse(read('frontend/locales/en/auth.json'));

const text = (html) => html.replace(/<[^>]+>/g, '\n').split('\n').map((t) => t.trim()).filter(Boolean);
// The file without its comments: a request number and prose are not a colour
// or a class.
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('the page, before any day has arrived: its label, headline and that it is loading', () => {
  const html = renderComponent(PAGE, 'GuestChangelog', {}, { cache: false });
  assert.equal(text(html)[0], catalog['guest.changelog.label'].text);
  assert.equal(text(html)[1], catalog['guest.changelog.title'].text);
  assert.ok(text(html).includes(catalog['guest.changelog.loading'].text));
  assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, 'one heading at the top');
});

test('the data is read in an effect, never in the first render', () => {
  const src = read(PAGE);
  assert.match(src, /const \[page, setPage\] = useState<Page>\(EMPTY_PAGE\)/);
  assert.match(src, /useEffect\(\(\) => \{ void first\(\); \}, \[first\]\);/);
  // The one read is the callbacks' web request, outside the render.
  const body = src.slice(src.indexOf('export function GuestChangelog'));
  assert.doesNotMatch(body.slice(body.indexOf('return (')), /readPage\(|fetch\(/);
  assert.match(src, /IntersectionObserver/);
  assert.match(src, /data-changelog-day=\{day\.day\}/);
});

test('the four lists are the catalog\'s, and each starts closed', () => {
  const src = read(PAGE);
  for (const key of ['fixes', 'improvements', 'api', 'mcp']) {
    assert.ok(src.includes(`label: 'auth:guest.changelog.list.${key}'`));
    assert.ok(typeof catalog[`guest.changelog.list.${key}`].text === 'string');
  }
  assert.match(src, /aria-expanded=\{isOpen\}/);
  assert.match(src, /useState<Set<string>>\(\(\) => new Set\(\)\)/, 'every list starts closed');
  // The dates list is the wide screen's; a phone shows each day's own date.
  assert.match(src, /data-changelog-dates=""[^>]*hidden[^>]*lg:block/);
});

test('the page wears the website\'s look: its variables and no colour or dark class of its own', () => {
  const src = code(read(PAGE));
  assert.doesNotMatch(src, /dark:/, 'the website look\'s variables move for the dark shell');
  assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b/, 'no literal colour');
  assert.doesNotMatch(src, /\b(?:text|bg|border)-(?:zinc|violet|white|black|slate|gray|indigo)-\d{2,3}\b/);
  assert.match(src, /var\(--site-sky\)/);
  assert.match(src, /var\(--site-ground\)|var\(--site-panel\)/);
});

test('the landing draws it at its own address, and the front page links to it', () => {
  const changelogPage = require('../src/services/changelog-page');
  assert.ok(read(STORY).includes(`export const CHANGELOG_PATH = '${changelogPage.CHANGELOG_PATH}';`));
  const landing = read(LANDING);
  assert.match(landing, /const \[onChangelogPath[^=]*= useState\(/);
  assert.match(landing, /location\.pathname === CHANGELOG_PATH/);
  assert.match(landing, /\{changelogPage \? \(\s*<GuestChangelog \/>/);
  assert.match(landing, /import \{ GuestChangelog \} from '\.\.\/guest\/changelog';/);
  // In the small print at the foot of the signed-out Home, before the legal
  // links (version H, 8 Dec 2026): a link, not a pill.
  const discover = read('frontend/src/features/guest/guest-discover.tsx');
  assert.match(discover, /small=\{<a href=\{CHANGELOG_PATH\} data-landing-story-changelog="">\{t\('auth:guest\.h\.changelog'\)\}<\/a>\}/);
  assert.equal(message('auth:guest.h.changelog'), 'Changelog');
  // The gate lets a visitor with no account open it.
  assert.match(read('src/middleware/auth.js'), /\|\| pathname === '\/changelog'/);
});

test('the page\'s words are the catalog\'s', () => {
  assert.equal(message('auth:guest.changelog.title'), 'Changelog');
  assert.equal(message('auth:guest.changelog.dates'), 'Dates');
  assert.equal(message('auth:guest.changelog.empty'), 'Nothing has gone live yet.');
  assert.equal(message('auth:guest.changelog.error'), 'The changelog could not be loaded.');
  assert.equal(message('auth:guest.changelog.retry'), 'Try again');
  assert.equal(message('auth:guest.changelog.number', { number: '7404' }), '#7404');
  for (const entry of Object.keys(catalog).filter((key) => key.startsWith('guest.changelog.'))) {
    assert.ok(catalog[entry].description && catalog[entry].description.length > 20, `${entry} says where it appears`);
  }
});
