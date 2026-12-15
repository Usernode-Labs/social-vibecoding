'use strict';

// 15 Dec 2026: a vote to close or reopen a request is named from its data
// (the request's number and title in its payload), not from the title stored
// when it was filed, so a vote filed as `Close issue #12: "…"` and one filed
// as `Close request #13: "…"` read alike wherever they are listed. The client
// draws it with the catalog (frontend/src/lib/vote-title.ts); a line the
// server writes itself uses the same words in English
// (src/services/vote-title.js). And a request's filed record reads
// "X filed request #N: …", which both of its readers take in either wording.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsx } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const titles = require('../src/services/vote-title');

const OLD = 'Close issue #12: "Dark mode resets"';
const PAYLOAD = { issueNumber: 12, issueTitle: 'Dark mode resets', reason: 'Fixed by #40' };

// ── The server's words ─────────────────────────────────────────────────

test('the facts are the request\'s number and title, for a vote to close or reopen one only', () => {
  assert.deepEqual(titles.voteTitleFacts('close_issue', PAYLOAD), { kind: 'close', number: 12, title: 'Dark mode resets' });
  assert.deepEqual(titles.voteTitleFacts('reopen_issue', { issueNumber: '7', issueTitle: '  Back  ' }), { kind: 'reopen', number: 7, title: 'Back' });
  assert.equal(titles.voteTitleFacts('rename', { issueNumber: 1, issueTitle: 'x' }), null);
  assert.equal(titles.voteTitleFacts('close_issue', { issueNumber: 12 }), null, 'no title: no facts');
  assert.equal(titles.voteTitleFacts('close_issue', { issueTitle: 'x' }), null, 'no number: no facts');
  assert.equal(titles.voteTitleFacts('close_issue', { issueNumber: 0, issueTitle: 'x' }), null);
  assert.equal(titles.voteTitleFacts('close_issue', null), null);
  assert.deepEqual(titles.voteTitleField('close_issue', PAYLOAD), { voteTitle: { kind: 'close', number: 12, title: 'Dark mode resets' } });
  assert.deepEqual(titles.voteTitleField('secret_change', { key: 'X' }), {});
});

test('old and new stored titles read alike in English; a vote without its facts keeps its own', () => {
  assert.equal(titles.voteTitleText('close_issue', PAYLOAD, OLD), 'Close request #12: "Dark mode resets"');
  assert.equal(titles.voteTitleText('close_issue', PAYLOAD, 'Close request #12: "Dark mode resets"'), 'Close request #12: "Dark mode resets"');
  assert.equal(titles.voteTitleText('reopen_issue', { issueNumber: 3, issueTitle: 'Back' }, 'Reopen issue #3: "Back"'), 'Reopen request #3: "Back"');
  assert.equal(titles.voteTitleText('close_issue', { issueNumber: 12 }, OLD), OLD);
  assert.equal(titles.voteTitleText('rename', { newName: 'X' }, 'Rename the app'), 'Rename the app');
  assert.equal(titles.voteTitleTextOf({ kind: 'reopen', number: 4, title: 'T' }, 'stored'), 'Reopen request #4: "T"');
  assert.equal(titles.voteTitleTextOf(null, null), null, 'a missing title stays missing');
  assert.equal(titles.voteTitleTextOf({ kind: 'close', number: -1, title: 'T' }, 'stored'), 'stored');
});

test('the server\'s English is the catalog\'s English, word for word', () => {
  const english = (id, values) => message(id).replace(/\{\{(\w+)\}\}/g, (_, k) => String(values[k]));
  assert.equal(titles.voteTitleText('close_issue', PAYLOAD, OLD),
    english('changes:governance.title.closeIssue', { number: 12, title: 'Dark mode resets' }));
  assert.equal(titles.voteTitleText('reopen_issue', PAYLOAD, OLD),
    english('changes:governance.title.reopenIssue', { number: 12, title: 'Dark mode resets' }));
});

test('a thread row takes the facts only when its thread\'s own title names it', () => {
  const vote = { kind: 'reopen', number: 5, title: 'Search' };
  assert.deepEqual(titles.threadVoteTitleField({ vote_title: vote }), { voteTitle: vote });
  assert.deepEqual(titles.threadVoteTitleField({ vote_title: vote, request_title: 'A request' }), {});
  assert.deepEqual(titles.threadVoteTitleField({ vote_title: vote, change_title: 'A change' }), {});
  assert.deepEqual(titles.threadVoteTitleField({ vote_title: null }), {});
  assert.deepEqual(titles.sqlVoteTitleField({ kind: 'close', number: '9', title: 'x' }), { voteTitle: { kind: 'close', number: 9, title: 'x' } });
  assert.deepEqual(titles.sqlVoteTitleField({ kind: 'rename', number: 9, title: 'x' }), {});
});

test('the SQL fragments are constants the SQL check can follow, each reading the vote as `i`', () => {
  for (const name of ['VOTE_TITLE_SQL', 'VOTE_TITLE_TEXT_SQL', 'THREAD_VOTE_TITLE_SQL']) {
    assert.equal(typeof titles[name], 'string', name);
    assert.match(read('src/services/vote-title.js'), new RegExp(`${name}: ${name},`), `${name} is spelled out in the exports`);
  }
  assert.match(titles.VOTE_TITLE_SQL, /'kind', CASE i\.kind WHEN 'close_issue' THEN 'close' ELSE 'reopen' END/);
  assert.match(titles.VOTE_TITLE_TEXT_SQL, /' request #'/);
  assert.match(titles.VOTE_TITLE_TEXT_SQL, /ELSE i\.title::text END/);
  assert.match(titles.THREAD_VOTE_TITLE_SQL, /WHERE t\.kind = 'decision' AND i\.thread_id = t\.id/);
});

test('the Needs you feed\'s vote rows carry the facts, a reopen\'s as well as a close\'s', () => {
  const { shapeNeedsFeed } = require('../src/routes/workshop-overview');
  const row = (kind, title, payload) => ({ kind: 'governance', id: 1, title, decision_kind: kind, decision_payload: payload, slug: 'a', name: 'A' });
  const [close, reopen, bare, rename] = shapeNeedsFeed([
    row('close_issue', OLD, PAYLOAD),
    row('reopen_issue', 'Reopen issue #3: "Back"', { issueNumber: 3, issueTitle: 'Back' }),
    row('close_issue', 'Close this request', { issueNumber: 9 }),
    row('rename', 'Rename the app', { newName: 'B' }),
  ]);
  assert.equal(close.title, OLD, 'the stored title travels as it was');
  assert.deepEqual(close.voteTitle, { kind: 'close', number: 12, title: 'Dark mode resets' });
  assert.equal(close.decision.kind, 'close_issue', 'its decision facts are unchanged');
  assert.deepEqual(reopen.voteTitle, { kind: 'reopen', number: 3, title: 'Back' });
  assert.ok(!('voteTitle' in bare));
  assert.ok(!('voteTitle' in rename));
});

// ── The client's words ─────────────────────────────────────────────────

test('the client draws a vote from its facts with the catalog, and leaves any other row as it came', () => {
  const lib = loadTsx('frontend/src/lib/vote-title.ts');
  const close = { kind: 'close', number: 12, title: 'Dark mode resets' };
  assert.equal(lib.voteTitle(close, OLD), 'Close request #12: "Dark mode resets"');
  assert.equal(lib.voteTitle({ kind: 'reopen', number: 3, title: 'Back' }, 'Reopen issue #3: "Back"'), 'Reopen request #3: "Back"');
  assert.equal(lib.voteTitle(null, OLD), OLD);
  assert.equal(lib.voteTitle({ kind: 'close', number: 12 }, OLD), OLD, 'no title: the stored one');
  const rows = [{ title: OLD, voteTitle: close }, { title: 'Close request #13: "Search"', voteTitle: { kind: 'close', number: 13, title: 'Search' } }, { title: 'Rename the app' }];
  const out = lib.withVoteTitles(rows);
  assert.deepEqual(out.map((r) => r.title), ['Close request #12: "Dark mode resets"', 'Close request #13: "Search"', 'Rename the app']);
  assert.equal(out[2], rows[2], 'a row without facts is the same row');
  const none = [{ title: 'A change' }];
  assert.equal(lib.withVoteTitles(none), none, 'a list with no vote is passed through');
});

// ── Every place that listed the stored title ───────────────────────────

test('every list that showed a vote\'s stored title reads its facts', () => {
  const uses = {
    // The Needs you feed (a project's Workshop, All workshop threads, the
    // Homeroom bot tab, the review flow, Your work, the side panel's head).
    'src/routes/workshop-overview.js': /\.\.\.voteTitleField\(row\.decision_kind, row\.decision_payload\)/,
    'frontend/src/features/ai/desk.ts': /withVoteTitles\(feed\.data\.items\)/,
    'frontend/src/features/workshop/index.tsx': /stripAnswered\(withVoteTitles\(data\.items as NeedsFeedItem\[\]\)\)/,
    'frontend/src/features/ai/index.tsx': /setNeeds\(withVoteTitles\(items\)\)/,
    'frontend/src/features/review-flow/review-flow.tsx': /withVoteTitles\(data\.items as NeedsFeedItem\[\]\)/,
    // A thread's items: a request's, a change's and a decision's pages, the
    // close vote's card, the split-out picker.
    'src/services/threads.js': /\$\{voteTitles\.VOTE_TITLE_SQL\} AS vote_title/,
    'frontend/src/features/dev-board/topic/thread-items.tsx': /setData\(titledPayload\(json\)\)/,
    // A vote to reopen's own thread, by its copied title.
    'src/services/ai-work.js': /\$\{voteTitles\.THREAD_VOTE_TITLE_SQL\} AS vote_title/,
    'src/services/thread-mentions.js': /\$\{voteTitles\.THREAD_VOTE_TITLE_SQL\} AS vote_title/,
    'src/services/ai-history.js': /\$\{voteTitles\.THREAD_VOTE_TITLE_SQL\} AS vote_title/,
    'src/services/recent-threads.js': /\$\{voteTitles\.THREAD_VOTE_TITLE_SQL\} AS vote_title/,
    'frontend/src/features/notifications/notifications-sheet.tsx': /withVoteTitles\(data\.threads as RecentThread\[\]\)/,
    'frontend/src/features/ai/history.ts': /withVoteTitles\(body\.rows\)/,
    // Search hits in a vote's thread.
    'src/services/ai-search.js': /\$\{voteTitles\.VOTE_TITLE_SQL\} FROM issues i WHERE i\.id = m\.thread_ref/,
    'frontend/src/features/dev-board/list/project-search.ts': /voteTitle\(row\.voteTitle, row\.threadTitle\)/,
    // Shared cards in Messages.
    'src/services/shared-objects.js': /\.\.\.sqlVoteTitleField\(row\.vote_title\)/,
    'frontend/src/features/messages/format.tsx': /voteTitle\(object\.voteTitle, object\.title\)/,
    // Your votes (the profile, and the parked kudos history).
    'src/routes/kudos.js': /\$\{voteTitles\.VOTE_TITLE_SQL\} AS vote_title FROM issues i WHERE i\.id = ANY/,
    'frontend/src/features/profile/profile-store.js': /namedVote\(issue\.voteTitle, String\(issue\.title\)\)/,
    'frontend/src/features/leaderboard/leaderboard.js': /Leaderboard\._voteTitle\(it\.issue\)/,
    // Written by the server, in English: the weekly "what shipped" line,
    // and what Homeroom bot and the helpers read.
    'src/services/workshop-themes.js': /\$\{voteTitles\.VOTE_TITLE_TEXT_SQL\} AS title/,
    'src/services/report-ai.js': /voteTitleText\(r\.kind, r\.payload, r\.title\)/,
    'src/services/workshop-ask.js': /voteTitleText\(r\.kind, r\.payload, r\.title\)/,
    'src/services/mcp-tools.js': /voteTitleTextOf\(card\.voteTitle, card\.title\)/,
  };
  for (const [file, re] of Object.entries(uses)) assert.match(read(file), re, file);
  const bot = read('src/services/ai-work.js');
  assert.match(bot, /voteTitleTextOf\(item\.voteTitle, item\.title\)/, 'Homeroom bot reads the feed\'s vote by its data');
  assert.match(bot, /\.\.\.threadVoteTitleField\(row\),/);
});

test('the shared card and the parked kudos history draw the catalog\'s words', () => {
  const leaderboard = read('frontend/src/features/leaderboard/leaderboard.js');
  assert.match(leaderboard, /PlatformI18n\.t\('changes:governance\.title\.closeIssue', \{ number, title \}\)/);
  assert.match(leaderboard, /PlatformI18n\.t\('changes:governance\.title\.reopenIssue', \{ number, title \}\)/);
  assert.doesNotMatch(leaderboard, /^import /m, 'the leaderboard still takes no import');
  assert.match(read('frontend/src/features/messages/format.tsx'), /dotText\(\[kind, voteTitle\(card\.voteTitle, card\.title\), project, state\]\)/);
});

test('every client read of the Needs you feed or the thread lists draws a vote from its facts', () => {
  // Each place that fetches GET /api/workshop/needs-feed or /api/ai/work and
  // keeps its rows; the ones left out only build the address or count rows.
  const readers = {
    'frontend/src/features/ai/desk.ts': [/withVoteTitles\(feed\.data\.items\)/, /work: titledWork\(work\.data\)/],
    'frontend/src/features/ai/index.tsx': [
      /setWork\(titledWork\(read\.data\)\)/, /if \(kept\) setWork\(titledWork\(kept\)\)/, /setWork\(titledWork\(keptWork\)\)/,
      /setNeeds\(withVoteTitles\(items\)\)/, /setNeeds\(withVoteTitles\(kept\)\)/, /setNeeds\(withVoteTitles\(keptNeeds\)\)/,
    ],
    'frontend/src/features/workshop/index.tsx': [/withVoteTitles\(data\.items/],
    'frontend/src/features/review-flow/review-flow.tsx': [/withVoteTitles\(data\.items/],
  };
  const countsOnly = new Set([
    'frontend/src/features/ai/tally.ts', // the addresses, and how many rows each list has
    'frontend/src/features/ai/live.ts', // which reads a push makes stale
    'frontend/src/features/communities/all-cards.tsx', // the two cards' counts
  ]);
  const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (
    e.isDirectory() ? walk(`${dir}/${e.name}`) : /\.(ts|tsx|js)$/.test(e.name) && !/\.test\./.test(e.name) ? [`${dir}/${e.name}`] : []));
  const found = walk('frontend/src').filter((f) => /`\/api\/workshop\/needs-feed|`\/api\/ai\/work\b|threadListPaths\(/.test(read(f)));
  assert.ok(found.length >= 6, 'the readers are found');
  for (const file of found) {
    if (countsOnly.has(file)) continue;
    assert.ok(readers[file], `${file} reads the feed or the thread lists: it draws a vote from its facts (lib/vote-title.ts)`);
  }
  for (const [file, res] of Object.entries(readers)) for (const re of res) assert.match(read(file), re, file);
});

// ── "X filed request #N: …" ────────────────────────────────────────────

test('every writer of a request\'s filed record says "filed request #N"', () => {
  const writers = {
    'src/routes/issues.js': /`\$\{req\.user\.username\} filed request #\$\{githubIssueNumber\}: "\$\{title\}"`/,
    'src/services/homeroom-bot-dm.js': /`\$\{username\} filed request #\$\{issueNumber\}: "\$\{title\}"`/,
    'src/services/homeroom-bot-mayor.js': /`\$\{user\.username\} filed request #\$\{issueNumber\}: "\$\{title\}"`/,
    'src/services/upstream-offers.js': /`\$\{user\.username\} filed request #\$\{number\}: "\$\{title\}"`/,
    'src/services/homeroom-bot-flaky-checks.js': /filed request #\$\{number\}: "\$\{title\}"`/,
  };
  for (const [file, re] of Object.entries(writers)) {
    const src = read(file);
    assert.match(src, re, file);
    assert.doesNotMatch(src, /`[^`\n]*created issue:/, `${file} writes no "created issue" line`);
  }
});

test('the history reads a filed record in either wording', () => {
  const { stepOf } = require('../src/services/story-history');
  const at = new Date('2026-12-15T10:00:00Z');
  for (const content of ['ada filed request #12: "Dark mode"', 'ada created issue: "Dark mode" (#12)', 'ada filed a request: "Dark mode"']) {
    const step = stepOf({ msg_type: 'system', user_id: null, content, created_at: at, metadata: {} });
    assert.equal(step && step.kind, 'asked', content);
    assert.equal(step.actor, 'ada', content);
  }
  const note = stepOf({ msg_type: 'system', user_id: null, content: 'ada filed requests in bulk', created_at: at, metadata: {} });
  assert.notEqual(note && note.kind, 'asked', 'a word that only starts the same is not the record');
});

test('the request page leaves out the filed record in either wording, and only that', () => {
  const model = loadTsx('frontend/src/features/dev-board/topic/request-model.ts');
  const row = (systemText) => ({ kind: 'system', systemText });
  assert.equal(model.isFiledLine(row('ada filed request #4: "Dark mode"')), true);
  assert.equal(model.isFiledLine(row('ada created issue: "Dark mode" (#4)')), true);
  assert.equal(model.isFiledLine(row('ada filed request #4: "Two\nlines"')), true);
  assert.equal(model.isFiledLine(row('ada proposed closing request #4: "Dark mode"')), false);
  assert.equal(model.isFiledLine(row('ada filed request: "no number"')), false);
  assert.equal(model.isFiledLine({ kind: 'message', systemText: 'ada filed request #4: "Dark mode"' }), false);
});
