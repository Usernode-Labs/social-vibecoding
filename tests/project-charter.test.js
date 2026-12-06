'use strict';

// A PROJECT'S CHARTER (request 7430): a statement of what the project is
// trying to do, stored as dapp.json's optional top-level `charter` line and
// changed by a vote like any other line of the manifest.
//
//   - app-manifest.js tidies it, keeps its paragraphs and caps it at 600;
//   - app-forker.js drops it, so a version starts without its original's;
//   - it is a manifest proposal (services/manifest-proposal-operation.js),
//     owned by whoever can build here and decided by the project's own rule;
//   - POST /api/apps/:slug/charter-pr refuses what a rename refuses, with
//     its own words;
//   - the client draws it as a page under the Hub, which stays lit.
//
// The database half of the community route is pinned by the suite that
// already drives that route; this file reads the source for its new column
// and payload key, as the hub's own tests do.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** A throwaway clone root holding `dapp.json` with `obj`. */
function manifestDir(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charter-'));
  if (obj != null) fs.writeFileSync(path.join(dir, 'dapp.json'), JSON.stringify(obj));
  return dir;
}

test('the manifest reader tidies a charter, keeps its paragraphs and caps it', () => {
  const { readCharter, MAX_CHARTER_LENGTH } = require('../src/services/app-manifest');
  assert.equal(MAX_CHARTER_LENGTH, 600);
  assert.equal(
    readCharter({ charter: '  We build\n together.  \r\n\r\n\r\n And stay calm. ' }),
    'We build\ntogether.\n\nAnd stay calm.',
    'line endings normalised, each line trimmed, blank runs collapsed to one'
  );
  assert.equal(readCharter({ charter: 'a\t\t b' }), 'a b', 'runs of spaces and tabs collapse');
  assert.equal(readCharter({ charter: 'one\n\ntwo' }), 'one\n\ntwo', 'a paragraph break is kept');
  assert.equal(readCharter({ charter: '   \n  ' }), null);
  assert.equal(readCharter({ charter: 42 }), null);
  assert.equal(readCharter({}), null);
  assert.equal(readCharter({ charter: 'x'.repeat(900) }).length, MAX_CHARTER_LENGTH);
});

test('read() carries the charter, and a missing or broken manifest has none', () => {
  const appManifest = require('../src/services/app-manifest');
  const dir = manifestDir({ name: 'Garden', charter: 'Grow food together.' });
  assert.equal(appManifest.read(dir).charter, 'Grow food together.');
  assert.equal(appManifest.read(path.join(dir, 'no-such-dir')).charter, null);
  const broken = manifestDir(null);
  fs.writeFileSync(path.join(broken, 'dapp.json'), '{ not json');
  assert.equal(appManifest.read(broken).charter, null);
});

test('a version starts without its original\'s charter', () => {
  const forker = require('../src/services/app-forker');
  assert.ok(forker.FORK_STRIPPED_MANIFEST_KEYS.includes('charter'));
  const dir = manifestDir({ name: 'Original', charter: 'The original intent.' });
  forker.rewriteDappName(dir, 'Version');
  const next = JSON.parse(fs.readFileSync(path.join(dir, 'dapp.json'), 'utf8'));
  assert.equal(next.charter, undefined);
  assert.equal(next.name, 'Version');
});

test('a charter is a manifest proposal like a rename: members who build, one at a time', () => {
  const { FLAVORS } = require('../src/services/manifest-proposal-operation');
  const flavor = FLAVORS.get('charter');
  assert.ok(flavor, 'the charter flavor exists');
  assert.equal(flavor.access, 'collab');
  assert.equal(flavor.member, true);
  assert.equal(flavor.selfHosted, true);
  assert.match(flavor.existingError(), /already waiting for a vote/);
  const renamePr = require('../src/services/rename-pr');
  assert.equal(typeof renamePr.createCharterPR, 'function');
  assert.equal(typeof renamePr.findCharterPr, 'function');
});

test('the charter route answers its own refusals', () => {
  const src = read('src/routes/apps.js');
  assert.match(src, /router\.post\('\/api\/apps\/:slug\/charter-pr', drainGuard, issueCreateLimiter, communities\.requireAppMembership\(pool\)/);
  assert.match(src, /error: 'text is required'/);
  assert.match(src, /Charter must be .* characters or fewer/);
  assert.match(src, /error: 'The charter already says that'/);
  assert.match(src, /proposeManifest\(res, app, req\.user, 'charter', \{ text \}\)/);
  assert.match(src, /LEFT\(manifest_snapshot->>'charter', 600\) AS charter/);
  assert.match(src, /can_propose:/);
});

test('the charter page is a page under the Hub, and the Hub stays lit', () => {
  const places = loadTsx('frontend/src/features/dev-board/workshop/places.ts');
  assert.equal(places.isPlaceKey('charter'), true);
  assert.equal(places.litPlace('charter'), 'status');
  assert.equal(places.placeName('charter'), message('project:places.bar.hub'));
  const { pageTitle, pageParent } = loadTsx('frontend/src/features/dev-board/workshop/workshop.tsx');
  assert.equal(pageTitle('charter'), message('project:page.title.charter'));
  assert.equal(pageParent('charter'), 'status');
  assert.match(read('public/js/app-view.js'), /WORKSHOP_TABS: \[[^\]]*'charter'/,
    '?ws=charter opens on a cold load');
});

test('the page\'s words are in the English catalog, and Homeroom has a first charter', () => {
  for (const id of [
    'hub.charter.title', 'hub.charter.row', 'hub.charter.none', 'page.title.charter',
    'charter.intent', 'charter.rules', 'charter.rulesNote', 'charter.propose', 'charter.submit',
    'charter.cancel', 'charter.count', 'charter.waiting', 'charter.seeVote', 'charter.backHub',
    'charter.editLabel',
  ]) {
    assert.ok(message(`project:${id}`));
  }
  const dapp = JSON.parse(read('dapp.json'));
  assert.equal(typeof dapp.charter, 'string');
  assert.ok(dapp.charter.trim().length > 0, 'the project in the screenshot shows one on merge');
  assert.ok(dapp.charter.length <= 600);
});
