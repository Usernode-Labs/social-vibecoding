'use strict';
// test:changed: when public/js/app-view.js (the client's "waits on your vote" predicate, loaded through lib/app-view-vm.js)

// A project's "Needs you" figure is the Needs you page's list (#7595).
//
// The page (GET /api/workshop/needs-feed) applies the ballot rule (#6019): a
// close vote a promoted change would carry out is not owed on its own, and
// competing changes for one request are ONE vote, carried by the oldest, owed
// by nobody who voted on any of them. The figure beside Needs you is worked
// out on the client from /promoted and /issues, which used to check only
// "not voted on" — so it said 1 while the page said "You're all caught up".
//
// What this pins:
//   1. THE ROWS. /promoted marks each row with OWED_PROPOSALS_WHERE and
//      /issues with OWED_GOVERNANCE_WHERE, both from routes/workshop-overview.
//   2. THE PREDICATE. A row marked owed: false is not owed; a row without the
//      mark (an older saved copy, a demo row, a guest) is owed as before.
//   3. THE COUNTS. The queue, the figure and the ring leave the carried rows
//      out; without the mark they count them as before.
//
// tests/needs-count-ballot-postgres.test.js runs the rows, the predicate and
// the feed together against a real database.
//
// Run with: node --test tests/needs-count-ballot.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadAppView, plain } = require('./lib/app-view-vm');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const at = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString();

const VOTES_JS = read('src/routes/votes.js');
const ISSUES_JS = read('src/routes/issues.js');

// ── 1. The rows ─────────────────────────────────────────────────────────

test('/promoted and /issues mark their rows with the Needs you feed\'s own rules', () => {
  const overview = require('../src/routes/workshop-overview');
  assert.ok(overview.OWED_GOVERNANCE_WHERE, 'the decision rule is exported for /issues');
  assert.match(overview.OWED_GOVERNANCE_WHERE, /NOT \(i\.kind = 'close_issue'[\s\S]*linked_issues/,
    'a close vote a promoted change would carry out is not owed on its own');

  const promoted = VOTES_JS.slice(
    VOTES_JS.indexOf("router.get('/api/apps/:slug/promoted'"),
    VOTES_JS.indexOf("router.get('/api/apps/:slug/merged'"));
  assert.match(promoted,
    /SELECT cs\.id FROM chat_sessions cs WHERE cs\.id = ANY\(\$2::int\[\]\) AND \$\{OWED_PROPOSALS_WHERE\}/,
    '/promoted asks the feed\'s change rule');
  assert.match(promoted, /for \(const row of rows\) row\.owed = owedSet\.has\(Number\(row\.id\)\);/,
    'and marks every row it returned, before the demo rows are appended');

  const issues = ISSUES_JS.slice(
    ISSUES_JS.indexOf("router.get('/api/apps/:slug/issues'"),
    ISSUES_JS.indexOf("router.get('/api/apps/:slug/issues/:number'"));
  assert.match(issues,
    /SELECT i\.id FROM issues i WHERE i\.id = ANY\(\$2::int\[\]\) AND \$\{OWED_GOVERNANCE_WHERE\}/,
    '/issues asks the feed\'s decision rule');
  assert.match(issues, /if \(isGovernanceKind\(row\.kind\)\) row\.owed = owedSet\.has\(Number\(row\.id\)\);/,
    'on the governance rows, before the demo rows are appended');
});

// ── 2. The predicate and the counts ─────────────────────────────────────

const change = (over = {}) => ({
  id: 34, pr_number: 41, pr_title: 'Persist the theme', status: 'promoted', username: 'carol',
  created_at: at(3), promoted_at: at(3), last_message_at: at(3), linked_issues: [7], my_vote: null,
  votes_for: 0, votes_against: 0, yes_count: 0, no_count: 0, vote_open: true, ...over,
});

const closeVote = (over = {}) => ({
  id: 90, kind: 'close_issue', title: 'Close #7', status: 'open', created_by: 2,
  created_by_username: 'dan', set_at: at(2), created_at: at(2), last_message_at: at(2),
  payload: { issueNumber: 7 }, my_vote: null, ...over,
});

function seed(AppView, proposals, gov) {
  AppView._ghIssues = [];
  AppView._proposals = proposals;
  AppView._govProposals = gov;
  AppView._merged = [];
  AppView._mergedCtx = { majority: 1, activeUsers: 1 };
  AppView._mergedTotal = 0;
  AppView._mergedHasMore = false;
  AppView._mySessions = [];
  AppView._sharedSessions = [];
  AppView._devDataReady = true;
}

test('a carried close vote and the other rival are not owed; the figure and the ring say so', () => {
  const AppView = loadAppView();
  // Two rival changes for request #7 and a close vote for it: one ballot,
  // and this viewer has voted on B, so none of it is hers to answer.
  const a = change({ id: 34, pr_number: 41, owed: false });
  const b = change({ id: 35, pr_number: 42, pr_title: 'Schedule it', username: 'dave', my_vote: 'yes', owed: false });
  const close = closeVote({ owed: false });
  seed(AppView, [a, b], [close]);

  assert.equal(AppView._devCardMatches('proposal', a, { needsVote: true }), false,
    'the ballot\'s oldest change is carried by her vote on B');
  assert.equal(AppView._devCardMatches('proposal', b, { needsVote: true }), false, 'B was voted on');
  assert.equal(AppView._devCardMatches('gov', close, { needsVote: true }), false,
    'the close vote is one of the ballot\'s choices, not owed on its own');

  const view = plain(AppView._workshopView());
  assert.equal(view.votes.count, 0, 'the figure is gone, as the page says');
  assert.deepEqual(view.queue.filter((r) => r.kind === 'vote'), [], 'and the queue is empty');
  assert.equal(view.votes.total, 1, 'the ring counts the ballot once: B, the vote she cast; A and the close are neither');
});

test('a row without the mark is owed as before, so a vote is never hidden for want of it', () => {
  const AppView = loadAppView();
  const a = change({ id: 34, pr_number: 41 });
  const b = change({ id: 35, pr_number: 42, pr_title: 'Schedule it', username: 'dave', my_vote: 'yes' });
  const close = closeVote();
  seed(AppView, [a, b], [close]);

  assert.equal(AppView._devCardMatches('proposal', a, { needsVote: true }), true);
  assert.equal(AppView._devCardMatches('gov', close, { needsVote: true }), true,
    'an older saved copy carries no ballot mark; it is counted as it was');

  const view = plain(AppView._workshopView());
  assert.equal(view.votes.count, 2, 'A and the close vote, as the old count had it');
  assert.deepEqual(view.queue.filter((r) => r.kind === 'vote').map((r) => r.card.key).sort(),
    ['gov:90', 'proposal:34']);
  assert.equal(view.votes.total, 3, 'the ring keeps the old denominator too');
});

test('the board still lists every change and decision', () => {
  const AppView = loadAppView();
  const a = change({ id: 34, owed: true });
  const b = change({ id: 35, owed: false });
  const close = closeVote({ owed: false });
  seed(AppView, [a, b], [close]);
  const buckets = plain(AppView._bucketDevItems({
    issues: [], proposals: AppView._proposals, gov: AppView._govProposals,
    merged: [], mySessions: [], sharedSessions: [],
  }));
  assert.deepEqual(buckets.inReview.map((x) => x.kind).sort(), ['gov', 'proposal', 'proposal'],
    'what people can vote on does not change');
});
