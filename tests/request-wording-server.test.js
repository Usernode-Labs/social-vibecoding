'use strict';

// test:changed: when src/workflow/governance-proposal/machine.ts (the vote's lines)
// test:changed: when src/routes/issues.js (a close or reopen vote's title, its first line and its errors)
// test:changed: when src/services/homeroom-bot-move.js (the bot's close vote: its title and first line)
// test:changed: when src/services/story-history.js (reads the lines written before and after)

// THE SERVER'S LINES CALL A REQUEST A REQUEST (15 Dec 2026).
//
// The lines Homeroom writes for a person about closing or reopening a
// request said "issue" where every page says "request": the vote's lines
// ("Issue #7 closed by group vote", "close proposal for issue #7"), the title
// a new close or reopen vote is stored with ("Close issue #7: …"), its first
// line ("ada proposed closing issue #7: …"), and the errors the close and
// reopen routes answer with. They say "request" now.
//
// What is posted ON GitHub keeps its words: there the request is a GitHub
// issue. Lines and titles written before keep theirs (nothing rewrites a
// stored row), and what reads them matches both: the history of a request
// (services/story-history.js) knows the start and the end of a close vote in
// either wording.
//
// Run with: node --test tests/request-wording-server.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('the vote\'s own lines say "request", and the comment posted on GitHub keeps its words', () => {
  const machine = read('src/workflow/governance-proposal/machine.ts');
  assert.match(machine, /case 'close_issue': return `close proposal for request #\$\{p\.issueNumber \|\| '\?'\}`;/, 'a vote on closing it');
  assert.match(machine, /case 'reopen_issue': return `reopen proposal for request #\$\{p\.issueNumber \|\| '\?'\}`;/, 'a vote on reopening it');
  assert.match(machine, /case 'close_issue': return `Request #\$\{p\.issueNumber\} closed \$\{how\}`;/, 'the vote carried');
  assert.match(machine, /case 'reopen_issue': return `Request #\$\{p\.issueNumber\} reopened \$\{how\}`;/);
  assert.match(machine, /`Request #\$\{m\} closed with #\$\{n\} \$\{how\}`/, 'the other requests of its thread');
  assert.match(machine, /`Close proposal for request #\$\{n\} resolved automatically: PR #\$\{cause\.prNumber\} closed the request`/);
  assert.match(machine, /`Close proposal for request #\$\{n\} resolved automatically: the request was closed on GitHub`/);
  assert.match(machine, /\['missing_issue_number', 'it names no request to close\.'\]/);
  // Nothing written for a person about a close or reopen names an issue.
  for (const m of machine.matchAll(/`[^`]*\b[Ii]ssue #\$\{[^`]*`/g)) assert.fail(`still says issue: ${m[0]}`);
  // The comment on the GitHub issue is unchanged.
  assert.match(machine, /`Closed by group vote \(\$\{tally\.upCount\}\/\$\{tally\.required\}\) on Homeroom\.`/);
  assert.match(machine, /`Reopened by group vote \(\$\{tally\.upCount\}\/\$\{tally\.required\}\) on Homeroom\.`/);
});

test('a new close or reopen vote is titled and started with "request", by the route and by Homeroom bot alike', () => {
  const route = read('src/routes/issues.js');
  assert.match(route, /title = `Close request #\$\{issueNumber\}: "\$\{issueTitle\}"`\.slice\(0, 512\);/);
  assert.match(route, /title = `Reopen request #\$\{issueNumber\}: "\$\{issueTitle\}"`\.slice\(0, 512\);/);
  assert.match(route, /`\$\{req\.user\.username\} proposed closing request #\$\{payload\.issueNumber\}: "\$\{payload\.issueTitle\}"`/);
  assert.match(route, /`\$\{req\.user\.username\} proposed reopening request #\$\{payload\.issueNumber\}: "\$\{payload\.issueTitle\}"`/);
  assert.doesNotMatch(route, /`(?:Close|Reopen) issue #/, 'no vote titled "issue" any more');
  const bot = read('src/services/homeroom-bot-move.js');
  assert.match(bot, /`Close request #\$\{n\}: "\$\{title\}"`\.slice\(0, 512\)/);
  assert.match(bot, /`\$\{user\.username\} proposed closing request #\$\{n\}: "\$\{title\}"`/);
});

test('the close and reopen routes answer in the request\'s words', () => {
  const route = read('src/routes/issues.js');
  for (const said of [
    "Couldn't confirm this request is open right now. Try again in a moment.",
    "Couldn't confirm this request is closed right now. Try again in a moment.",
    '`Request #${issueNumber} isn\'t an open request in this project.`',
    '`Request #${issueNumber} isn\'t a request in this project.`',
    '`A vote to close request #${issueNumber} is already open`',
    '`A vote to reopen request #${issueNumber} is already open`',
    '`Request #${issueNumber} is already open`',
    "Only the request's author can edit its title",
    "Only the request's author can edit its body",
  ]) assert.ok(route.includes(said), said);
  assert.doesNotMatch(route, /isn't an (?:open )?issue on this repo|proposal for issue #|this issue is (?:open|closed) right now|the issue's author/);
});

test('a request\'s history reads a close vote\'s first line and its end in either wording', () => {
  const { stepOf } = require('../src/services/story-history');
  const at = '2026-12-15T10:00:00.000Z';
  const line = (content) => stepOf({ created_at: at, msg_type: 'system', content, metadata: {} });
  for (const content of [
    'ada proposed closing issue #7: "Dark mode"',
    'ada proposed closing request #7: "Dark mode"',
  ]) assert.deepEqual(line(content), { at, kind: 'close_proposed', actor: 'ada' }, content);
  for (const content of ['Issue #7 closed by group vote (2/2)', 'Request #7 closed by group vote (2/2)']) {
    assert.deepEqual(line(content), { at, kind: 'closed' }, content);
  }
});
