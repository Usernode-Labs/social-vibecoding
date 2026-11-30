'use strict';

// #7284: one error block everywhere a page cannot load.
//
// Home's Communities to join and Profile (the viewer's own and someone
// else's page) draw the shared AppsLoadError: the warning mark, a title
// saying what could not load, one line saying trying again is safe, and
// Try again, which reloads only the part that failed. Home's app list
// already draws the same block (tests/apps-load-error.test.js).
//
// Run with: node --test tests/load-error-screens.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('Home: the failed communities section draws the shared block in its own card', () => {
  const { CommunitiesToJoin } = loadTsx('frontend/src/features/home/communities-to-join.tsx');
  const html = renderToHtml(createElement(CommunitiesToJoin, {
    apps: null, failed: true, exclude: new Set(), signedIn: true, query: '', onRetry: () => {},
  }));

  // The hooks the declared checks and the retry use stay where they were.
  assert.match(html, /data-home-join-failed=""/);
  assert.match(html, /data-home-join-retry=""/);
  // The one shared block, inside Home's own card surface.
  assert.match(html, /data-apps-load-error=""/);
  assert.match(html, /class="wip-card[^"]*"/);
  assert.match(html, /<svg/, 'with the warning glyph');
  // What failed, that trying again is safe, then the button.
  assert.match(html, /Couldn(&#x27;|')t load communities\./);
  assert.equal(message('home:join.failedDetail'),
    'Something went wrong reaching the list of communities. Check your connection and try again: nothing is lost by trying.');
  assert.match(html, /Something went wrong reaching the list of communities\. Check your connection and try again: nothing is lost by trying\./);
  assert.match(html, /<button[^>]*data-home-join-retry=""[^>]*>\s*Try again\s*<\/button>/);
});

test('Home: a caller without a retry draws no dead Try again button', () => {
  const { CommunitiesToJoin } = loadTsx('frontend/src/features/home/communities-to-join.tsx');
  const html = renderToHtml(createElement(CommunitiesToJoin, {
    apps: null, failed: true, exclude: new Set(), signedIn: true, query: '',
  }));
  assert.match(html, /data-home-join-failed=""/);
  assert.doesNotMatch(html, /data-home-join-retry/);
  assert.doesNotMatch(html, /<button/);
});

test('Profile: a failed load draws the shared block with its own title and retry', () => {
  const view = read('frontend/src/features/profile/profile-view.tsx');
  assert.match(view, /import \{ AppsLoadError \} from '\.\.\/apps\/load-error';/);
  const branch = view.slice(view.indexOf("view.kind === 'error'"), view.indexOf("view.kind === 'publicNotFound'"));
  assert.match(branch, /<AppsLoadError/, 'the error branch draws the shared block');
  assert.match(branch, /title=\{t\('profile:screen\.loadFailedTitle'\)\}/);
  assert.match(branch, /detail=\{t\('profile:screen\.loadFailedDetail'\)\}/);
  assert.match(branch, /onRetry=\{\(\) => Profile\.retry\(\)\}/);
  assert.equal(message('profile:screen.loadFailedTitle'), "Couldn't load your profile");
  assert.equal(message('profile:screen.loadFailedDetail'),
    'Something went wrong reaching your profile. Check your connection and try again: nothing is lost by trying.');
});

test('Profile: Try again goes back to loading and runs the same read again', () => {
  const src = read('frontend/src/features/profile/profile.js');
  const start = src.indexOf('  retry() {');
  assert.ok(start > 0, 'Profile.retry is defined');
  const end = src.indexOf('  async _fetchJson(');
  assert.ok(end > start, 'the retry body ends at the next method');
  const retry = src.slice(start, end);
  assert.match(retry, /Profile\._data = null/, 'the failed view becomes the loading one');
  assert.match(retry, /Profile\._render\(\)/);
  assert.match(retry, /Profile\._load\(\)/, 'and the same load runs again');
});

test('Profile: the own-profile summary failing is a failed load, not a screen of dashes', () => {
  // A controlled failure blocks one GET under /api/, and the profile's own
  // read is /api/me/summary. Swallowing that read left the error branch
  // unreachable, so the block the spec adds could never appear.
  const src = read('frontend/src/features/profile/profile.js');
  const own = src.slice(src.indexOf('const demo = Profile._demoQuery();'), src.indexOf('const data = {'));
  // The read may carry a fetch init after the path (it asks the network
  // directly, so a cached copy cannot stand in for a read that failed).
  const summaryRead = own.match(/Profile\._fetchJson\(`\/api\/me\/summary\$\{demo\}`[^\n)]*\)([^\n]*)/);
  assert.ok(summaryRead, 'the summary is read');
  assert.match(summaryRead[0], /cache: 'no-store'/, 'it bypasses the cached copy');
  assert.doesNotMatch(summaryRead[1], /catch/, 'a failed summary reaches the load\'s error branch');
});
