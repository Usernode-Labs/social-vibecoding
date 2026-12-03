// The Dev board's "merged but not released" banner (services/release-watch.js).
//
// The platform's own merges deploy outside the platform: an Actions workflow
// builds the image and publishes a Helm release, Argo CD syncs it, the
// Deployment rolls. When a link in that chain fails the proposal reads
// "merged" on its card while production serves the previous commit — #2589
// did, for half an hour, because one registry connection dropped. The banner
// is one sentence above the cards saying so, with the workflow run to click
// through to when there is one.
//
// Pinned here: the sentence (one spelling per kind), the render (absent while
// nothing is stalled, amber with the commit and the running build named while
// something is, the run link only for a github.com URL), and the writer
// (`AppView._renderReleaseStallNotice` publishes from the promoted list's
// `releaseStall` block beside the two notices already there).
//
// Run with: node --test tests/release-stall-banner.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const APP_VIEW_SRC = read('public', 'js', 'app-view.js');
const MOUNT_SRC = read('frontend', 'src', 'features', 'dev-board', 'mount.ts');
const VOTES_SRC = read('src', 'routes', 'votes.js');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
let api = null;
const mod = () => (api || (api = loadTsx('tests/fixtures/release-stall-api.ts')));

const FRAME_PROPS = {
  selfHosted: true, readOnly: false, canCollaborate: true, showsMembers: false,
  cardCls: 'card', cardHoverCls: 'card-hover',
};

const QUIET = { stalled: false, kind: null, sha: null, prNumber: null, running: null, runUrl: null };
const FAILED = {
  stalled: true, kind: 'workflow_failed', sha: '7817d05', prNumber: 2589, running: '741b8f7',
  runUrl: 'https://github.com/Usernode-Labs/social-vibecoding/actions/runs/35461203746',
};

function bannerHtml(state) {
  const m = mod();
  m.releaseStallStore.set({ ...state });
  const html = renderToHtml(createElement(m.DevBoardFrame, FRAME_PROPS));
  const at = html.indexOf('<div id="dev-release-stall-notice"');
  assert.ok(at >= 0, 'the frame has the banner slot');
  const end = html.indexOf('<div id="dev-body"', at);
  assert.ok(end > at, 'the banner sits above the board body');
  return html.slice(at, end);
}

test('the admin banner\'s title keeps the longer account: the merge, what stopped it, what is running', () => {
  const { releaseStallText } = mod();
  assert.equal(releaseStallText(FAILED),
    'PR 2589 (7817d05) merged but was not released: its release workflow did not complete. '
    + 'The platform is still running 741b8f7. Run it on main to release the latest commit; a later merge would also carry this change.');
  assert.equal(releaseStallText({ ...FAILED, kind: 'rollout_missing' }),
    'PR 2589 (7817d05) merged and its release workflow succeeded, but the platform has not rolled onto it. '
    + 'The platform is still running 741b8f7.');
  assert.equal(releaseStallText({ kind: 'workflow_failed', sha: '7817d05', prNumber: null, running: null }),
    'Commit 7817d05 landed on main but was not released: its release workflow did not complete. '
    + 'Run it on main to release the latest commit; a later merge would also carry this change.');
});

const NOW = Date.parse('2026-12-01T19:00:00Z');
const at = (min) => new Date(NOW - min * 60000).toISOString();
const ADMIN = { ...FAILED, viewer: 'admin', canRerun: true, since: at(14), slug: 'usernode-2d5619' };
const MEMBER = { ...FAILED, viewer: 'member', canRerun: false, since: at(14), slug: 'usernode-2d5619' };

test('members: nothing while it retries, is slow or carries nothing visible; one plain line once Homeroom bot is on it', () => {
  const { releaseStallView } = mod();
  for (const phase of ['retrying', 'slow', 'invisible']) {
    assert.equal(releaseStallView({ ...MEMBER, phase }, NOW), null, phase);
  }
  for (const phase of ['failed_twice', 'failed', 'stuck', 'unknown']) {
    const v = releaseStallView({ ...MEMBER, phase, requestNumber: 7401 }, NOW);
    assert.equal(v.text, "Homeroom's latest update isn't live yet. Homeroom bot is looking into it.", phase);
    assert.equal(v.tone, 'notice');
    assert.equal(v.followHref, '#app/usernode-2d5619/dev/issues/7401', 'Follow it opens the request');
    assert.equal(v.detail, null, 'no commit hashes for members');
    assert.equal(v.runUrl, null, 'and no workflow run');
    assert.equal(v.rerun, null);
  }
  assert.equal(releaseStallView({ ...MEMBER, phase: 'stuck', requestNumber: null }, NOW).followHref, null, 'no request, no link');
});

test('admins: every phase in its own words, quiet while handled, amber once Homeroom bot is asked', () => {
  const { releaseStallView } = mod();
  const v = (phase, extra = {}) => releaseStallView({ ...ADMIN, phase, requestNumber: 7401, ...extra }, NOW);
  const retrying = v('retrying');
  assert.equal(retrying.text, 'The release of PR 2589 failed. Retrying it once automatically.');
  assert.deepEqual([retrying.tone, retrying.tag, retrying.rerun, retrying.followHref],
    ['quiet', { text: 'Retrying the release', work: true }, null, null]);
  assert.equal(retrying.runUrl, FAILED.runUrl);
  const slow = v('slow', { kind: 'workflow_running' });
  assert.equal(slow.text, 'The release of PR 2589 is taking longer than usual.');
  assert.deepEqual([slow.tone, slow.tag], ['quiet', { text: 'Releasing · 14 min', work: true }]);
  const twice = v('failed_twice');
  assert.equal(twice.text, 'The release of PR 2589 failed twice. Homeroom bot is looking into it.');
  assert.deepEqual([twice.tone, twice.rerun, twice.followHref, twice.tag], ['notice', 'button', '#app/usernode-2d5619/dev/issues/7401', null]);
  assert.match(twice.detail, /PR 2589 \(7817d05\) merged but was not released/, 'the longer account rides its title');
  const failed = v('failed');
  assert.equal(failed.text, 'The release of PR 2589 failed, and it could not be retried. Homeroom bot is looking into it.');
  assert.equal(failed.rerun, 'button');
  const stuck = v('stuck', { kind: 'rollout_missing' });
  assert.equal(stuck.text, "PR 2589 built, but the site hasn't switched to it. Homeroom bot is looking into it.");
  assert.deepEqual([stuck.tone, stuck.rerun, !!stuck.followHref, !!stuck.runUrl], ['notice', null, true, true], 'no re-run: the run succeeded');
  const unknown = v('unknown', { kind: 'unknown' });
  assert.equal(unknown.text, 'PR 2589 merged, but no release run could be found for it. Homeroom bot is looking into it.');
  assert.deepEqual([unknown.rerun, unknown.runUrl], [null, null]);
  const invisible = v('invisible');
  assert.equal(invisible.text, 'PR 2589 only changed tests, so nothing visible is waiting. It goes out with the next release.');
  assert.deepEqual([invisible.tone, invisible.rerun, invisible.followHref], ['quiet', 'quiet', null]);
  // A view-only admin sees the words, never the button.
  assert.equal(v('failed_twice', { canRerun: false }).rerun, null);
  // A direct push is named by its commit.
  assert.equal(v('failed_twice', { prNumber: null }).text, 'The release of commit 7817d05 failed twice. Homeroom bot is looking into it.');
  // An older server with no phase reads its kind.
  assert.equal(releaseStallView({ ...ADMIN, phase: undefined, kind: 'workflow_running' }, NOW).phase, 'slow');
});

test('the initial render is the hidden, empty slot', () => {
  const { releaseStallStore } = mod();
  assert.deepEqual({ ...releaseStallStore.get() }, QUIET);
  const html = bannerHtml(QUIET);
  assert.match(html, /^<div id="dev-release-stall-notice" class="px-3 pt-2 hidden"><\/div>/,
    'absent — not hidden inside — while nothing is stalled, so a board that is fine carries no extra node');
  assert.match(bannerHtml({ ...MEMBER, phase: 'retrying' }), /^<div id="dev-release-stall-notice" class="px-3 pt-2 hidden"><\/div>/,
    'a member sees no slot while the release retries');
});

test('admin, failed twice: amber, Follow it, Re-run release and the run', () => {
  const html = bannerHtml({ ...ADMIN, phase: 'failed_twice', requestNumber: 7401 });
  assert.match(html, /<div id="dev-release-stall-notice" class="px-3 pt-2">/, 'the slot shows');
  assert.match(html, /data-release-stall="failed_twice"/);
  assert.match(html, /border-amber-500\/40 bg-amber-500\/10/, 'Homeroom bot is asked: amber');
  assert.match(html, /The release of PR 2589 failed twice\. Homeroom bot is looking into it\./);
  assert.match(html, /<a href="#app\/usernode-2d5619\/dev\/issues\/7401" data-release-stall-follow=""[^>]*>Follow it<\/a>/);
  assert.match(html, /<button[^>]*data-release-stall-rerun="button"[^>]*>Re-run release<\/button>/);
  assert.match(html,
    /<a href="https:\/\/github\.com\/Usernode-Labs\/social-vibecoding\/actions\/runs\/35461203746" target="_blank" rel="noopener noreferrer"[^>]*>Open the workflow run<\/a>/);
  assert.doesNotMatch(html, /\b(bg|text|border)-(gray|indigo)-/);
});

test('admin, retrying: a quiet line with the working tag, no button', () => {
  const html = bannerHtml({ ...ADMIN, phase: 'retrying' });
  assert.match(html, /data-release-stall="retrying"/);
  assert.doesNotMatch(html, /amber/, 'quiet, not amber');
  assert.match(html, /Retrying it once automatically\./);
  assert.match(html, /data-release-stall-tag=""[^>]*>.*Retrying the release/);
  assert.doesNotMatch(html, /<button/);
});

test('member, failed: one line and Follow it, nothing else', () => {
  const html = bannerHtml({ ...MEMBER, phase: 'failed_twice', requestNumber: 7401 });
  assert.match(html, /Homeroom(&#x27;|')s latest update isn(&#x27;|')t live yet\. Homeroom bot is looking into it\./);
  assert.match(html, />Follow it<\/a>/);
  assert.doesNotMatch(html, /7817d05|741b8f7|Open the workflow run|<button/, 'no hashes, no run, no button');
});

test('the store is published from the promoted list beside the other two notices', () => {
  assert.match(MOUNT_SRC, /publishReleaseStall\(state\) \{\s*releaseStallStore\.set\(state\);/);
  assert.match(APP_VIEW_SRC,
    /AppView\._renderMainPauseNotice\(\);\s*AppView\._renderReleaseStallNotice\(\);/,
    'published where the pause notice is, on every promoted-list load');
  const fn = APP_VIEW_SRC.slice(APP_VIEW_SRC.indexOf('_renderReleaseStallNotice() {'));
  const body = fn.slice(0, fn.indexOf('\n  },'));
  assert.match(body, /publishReleaseStall\?\.\(\{/);
  assert.match(body, /\/\^https:\\\/\\\/github\\\.com\\\/\/\.test\(rs\.runUrl\)/,
    'the run link is offered only for a github.com URL');
  assert.match(body, /sha: stalled && rs\.sha \? String\(rs\.sha\)\.slice\(0, 7\) : null/, 'abbreviated once, here');
  assert.match(body, /running: stalled && rs\.running \? String\(rs\.running\)\.slice\(0, 7\) : null/);
  // The block is stored off the promoted payload, which the route serializes
  // beside mainCheck.
  assert.match(APP_VIEW_SRC, /releaseStall: promotedData\.releaseStall && typeof promotedData\.releaseStall === 'object'/);
  assert.match(VOTES_SRC,
    /let releaseStall = appRows\[0\]\.self_hosted\s*\?\s*await releaseWatch\.readStall\(pool, appRows\[0\]\.id\)\s*:\s*releaseWatch\.describe\(null\)/,
    'read for the platform\'s own row only; a child app\'s panel gets the quiet block without a query');
  // 1 Dec 2026: the demo stall is ?demo=1 on staging only, on Homeroom's own
  // project, and only while nothing real is stalled; nothing is stored.
  assert.match(VOTES_SRC,
    /if \(IS_STAGING && req\.query\.demo === '1' && appRows\[0\]\.self_hosted && !releaseStall\.stalled\) \{\s*releaseStall = releaseWatch\.describe\(\{ release_stall: DEMO_RELEASE_STALL\(\) \}, null\);/);
  assert.doesNotMatch(read('src', 'db', 'migrate.js'), /release_stall = /, 'no seed writes a stall every staging copy would show');
  assert.match(VOTES_SRC, /mainCheck,\s*(?:\/\/[^\n]*\n\s*)*releaseStall,/, 'serialized beside mainCheck');
});
