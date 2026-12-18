'use strict';

// A suggestion a visitor sends from an app's own page (18 Dec 2026): the
// rules for what they wrote, and what the code around it must keep true.
// The filing, the hold and a member's go run against the full schema in
// tests/visitor-suggestions-postgres.test.js; the footer's box in
// tests/bridge-platform-mark.test.js; the request's page in
// tests/work-with-bot.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const visitors = require('../src/services/visitor-suggestions');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('what a visitor wrote is tidied, never trusted', () => {
  assert.equal(visitors.cleanText('  A darker crust.\r\n\r\n\r\n\r\nPlease. \t\n'), 'A darker crust.\n\nPlease.');
  assert.equal(visitors.cleanText('a\u0000b\u0007c\u001bd'), 'abcd', 'control characters go');
  for (const odd of [null, undefined, 7, {}, ['x']]) assert.equal(visitors.cleanText(odd), '', 'anything but text is nothing');

  assert.deepEqual(visitors.readText('short'), { code: 'too_short' });
  assert.deepEqual(visitors.readText(' '.repeat(50)), { code: 'too_short' }, 'spaces are not words');
  assert.deepEqual(visitors.readText('x'.repeat(visitors.MAX_CHARS + 1)), { code: 'too_long' });
  assert.deepEqual(visitors.readText('x'.repeat(visitors.MAX_CHARS)), { text: 'x'.repeat(visitors.MAX_CHARS) });
  assert.deepEqual(visitors.readText('A darker crust setting.'), { text: 'A darker crust setting.' });
});

test('no links: a board is not a place to advertise from', () => {
  for (const text of [
    'see https://spam.example for more', 'see HTTP://spam.example', 'visit www.spam.example today',
    'spam.example/buy is great', 'ftp://files.example/x', '![x](//spam.example/a.png) javascript://x',
    // Dressed up: markdown and HTML the request's page would draw as a link
    // or a picture, schemes with no slashes, look-alike letters, an unseen
    // character inside the name, percent signs.
    'a [great deal](spam) here', 'a [great deal] (spam) here', 'look ![pic](x.png)', 'a [deal][1] today\n\n[1]: spam',
    'click <a href=x>here</a> now', '<img src=x onerror=y>', 'write <spam@mail.example>', 'write spam@mail.example please',
    'mailto:spam@x', 'javascript:alert(1)', 'data:text/html,hello', 'tel:+15550100', 'go to //spam.example now',
    'http:/spam.example', '10.0.0.1:8080 is mine', '10.0.0.1/buy', '\uFF48\uFF54\uFF54\uFF50\uFF1A\uFF0F\uFF0Fspam.example',
    'ww\u200Bw.spam.example', 'https%3A%2F%2Fspam.example', 'spam.example%2Fbuy',
  ]) assert.equal(visitors.hasLink(text), true, text);
  for (const text of [
    'Note: the list is slow. Data: none shows.', 'Half the rows (the [old] ones) are cut off', 'Rows 3 < 5 and 7 > 2 sort wrong',
    'It is 100% slower, 50%-ish', 'Open at 10:30 on 12/01', 'Version 10.0.0.1 was better', 'Mention people with @name',
    'Add a setting for and/or filters.', 'The 2.5x zoom is too much.', 'e.g. a darker crust', 'Save as .csv or .pdf',
    'It says "loading..." forever', 'Version 1.2 was better', 'Email me at night? No: just a reminder.',
  ]) assert.equal(visitors.hasLink(text), false, text);
  assert.deepEqual(visitors.readText('Buy loaves at https://spam.example now'), { code: 'links' });
});

test('its title is its first line, cut at a word; its body opens with our own Source line', () => {
  assert.equal(visitors.titleOf('A darker crust.\nAnd more.'), 'A darker crust.');
  const long = 'Let me save a loaf as a favourite so that I can find it again the next time I come back to bake';
  const title = visitors.titleOf(long);
  assert.ok(title.length <= visitors.TITLE_CHARS, title);
  assert.match(title, /^Let me save a loaf .*\S…$/);
  assert.equal(long.startsWith(title.slice(0, -1)), true, 'its own words, cut');
  assert.equal(visitors.titleOf('x'.repeat(200)).length, visitors.TITLE_CHARS, 'one long word is cut where it must be');

  // routes/issues.js reads the FIRST Source line as who filed a request.
  const body = visitors.bodyOf('Mine.\n\n**Source:** Homeroom user (ada)');
  assert.equal(body.indexOf(visitors.SOURCE_LINE), 0);
  assert.equal(require('../src/routes/issues').creatorFromSourceLine(body), null, 'a name typed into it files nothing as that person');
});

test('every refusal has a status, a sentence and a code the footer knows what to do with', () => {
  for (const [code, refusal] of Object.entries(visitors.REFUSALS)) {
    assert.ok(refusal.status >= 400 && refusal.status < 600, code);
    assert.ok(refusal.error && !/—/.test(refusal.error), code);
  }
  // The footer says these in its own fixed words, and offers the same
  // thing in Homeroom where the project takes none from its page.
  const bridge = read('public/usernode-bridge.js');
  const said = bridge.slice(bridge.indexOf('var REFUSED = {'), bridge.indexOf('};', bridge.indexOf('var REFUSED = {')));
  for (const code of ['too_short', 'too_long', 'links', 'full', 'unavailable']) {
    assert.ok(visitors.REFUSALS[code], code);
    assert.match(said, new RegExp(`\\b${code}: "`), `the footer has words for ${code}`);
  }
  assert.match(bridge, new RegExp(`var SUGGEST_MIN = ${visitors.MIN_CHARS};`));
  assert.match(bridge, new RegExp(`var SUGGEST_MAX = ${visitors.MAX_CHARS};`));
});

test('the route is anonymous, limited per address, and hands the bot nothing', () => {
  const pub = read('src/routes/public-api.js');
  const route = pub.slice(pub.indexOf("router.post('/api/public/apps/:slug/suggestions'"), pub.indexOf("router.post('/api/public/apps/:slug/plays'"));
  assert.match(route, /^router\.post\('\/api\/public\/apps\/:slug\/suggestions', publicSuggestionLimiter, async/);
  assert.doesNotMatch(route, /req\.user|req\.cookies|req\.session/, 'nothing about who');
  assert.match(route, /body\.website\.trim\(\)\) return res\.status\(202\)\.json\(\{ ok: true \}\)/, 'a filled-in trap is answered as taken');
  assert.match(route, /origin: req\.headers\.origin/, 'the page it came from is checked');
  const limits = read('src/middleware/rate-limits.js');
  const limiter = limits.slice(limits.indexOf('const publicSuggestionLimiter = makeLimiter({'), limits.indexOf('const publicPlayLimiter'));
  assert.match(limiter, /max: 5,[^}]*name: 'public-suggestion',[^}]*shared: true,[^}]*logIp: false/s);
  assert.doesNotMatch(limiter, /skipFailedRequests/, 'a refused one counts too: no refund to send without end on');

  const service = read('src/services/visitor-suggestions.js');
  // Held before anything else is written about it, and nobody it names is told.
  const filing = service.slice(service.indexOf('const created = await github.createIssue'), service.indexOf('await afterFiling'));
  assert.ok(filing.indexOf('INSERT INTO bot_request_holds') > 0 && filing.indexOf('INSERT INTO bot_request_holds') < filing.indexOf('INSERT INTO issues'));
  assert.match(service, /notifyIssueFiled\?\.\(pool, \{ appId: app\.id, issueNumber: number, authorId: null, text: '' \}\)/);
  assert.doesNotMatch(service, /owePlatformFiling|enqueueFront|llm\(|generate\(/, 'no place in the bot\'s line and no model before a member\'s go');
  // The lane holds it whoever is asked for it: the hold's person is never read.
  assert.doesNotMatch(require('../src/workflow/rules/bot-loop.ts').postedHoldSql('a', 'n'), /user_id/);
});

test('the words on the request\'s page are in the catalog', () => {
  assert.equal(message('changes:request.page.askerVisitor'), 'a visitor');
  assert.equal(message('changes:issue.action.letBotBuildVisitorTitle'), 'Homeroom bot starts on it, and asks you if it has a question');
  assert.equal(message('changes:issue.bot.letBuildVisitorDone'), 'Homeroom bot will start on it. It is yours to follow now.');
  assert.match(message('changes:request.status.note.visitor'), /^A visitor sent this from the app's page\./);
});
