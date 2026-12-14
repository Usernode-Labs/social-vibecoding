'use strict';

// The waiting screen says the waitlist in its own words (#4073, #4037):
// waitlist, your spot, a few at a time and access, never queue, batches or
// your turn. frontend/src/features/auth/waiting.tsx draws the onboarding
// canvas's screen: the wordmark, "You're on the waitlist", one line and the
// account it names (#5256), the invite box when a link queued a community,
// a box for a link sent later, one picture, and Sign out as a small link. The landing's
// way back to it, for a waiting account, says the same.
//
// Run with: node --test tests/waiting-screen-words.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const WAITING = 'frontend/src/features/auth/waiting.tsx';
const LANDING = 'frontend/src/features/auth/landing.tsx';

/** The source with its comments taken out, so prose about old words does not count. */
function code(src) {
  return src
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ');
}

/** The English of every auth catalog entry whose key starts with `prefix`. */
function catalogTexts(prefix) {
  const entries = JSON.parse(read('frontend/locales/en/auth.json'));
  return Object.keys(entries).filter((key) => key.startsWith(prefix)).map((key) => entries[key].text);
}

test('the waiting screen: the title, one line, the invite box, Sign out', () => {
  const src = code(read(WAITING));
  assert.match(src, />\s*\{t\('auth:waiting\.title'\)\}\s*</);
  assert.equal(message('auth:waiting.title'), "You're on the waitlist");
  // The email promise is back now every newcomer gets a spot and the mail
  // (#4083); it names the address once the room has read it (#5256).
  assert.match(src, /\) : t\('auth:waiting\.lead'\)\}\s*<\/p>/);
  assert.equal(message('auth:waiting.lead'), "We let people in a few at a time, and we'll email you when your spot is ready.");
  assert.match(src, /\{t\('auth:waiting\.youJoin', \{ communities: namesLine\(queued\.map\(\(q\) => q\.name\)\) \}\)\}/);
  assert.equal(message('auth:waiting.youJoin', { communities: 'A, B and C' }), 'When you get access, you join A, B and C.');
  assert.match(src, /data-waiting-queued=""/);
  assert.match(src, /<Wordmark className="mx-auto h-6 w-auto text-zinc-950 dark:text-white" \/>/);
  assert.match(src, /id="waiting-logout"[\s\S]{0,400}?>\s*\{t\('auth:waiting\.signOut'\)\}\s*<\/button>/);
  assert.equal(message('auth:waiting.signOut'), 'Sign out');
  // Sign out is a small text link, not a pill; the room draws one picture, the
  // story's own, in the space above it (C1b-waiting).
  const logout = src.match(/<button\s+id="waiting-logout"[\s\S]*?>/)[0];
  assert.match(logout, /text-\[15px\] font-medium text-violet-700/);
  assert.doesNotMatch(logout, /rounded-full|h-11|w-full|bg-white/);
  assert.equal((src.match(/<img\b/g) || []).length, 1);
  assert.match(src, /<img\s+src="\/brand\/people\.png"/);
  // What it said before, and the two lines that went with it.
  for (const gone of [/in the queue/i, /batches/i, /your turn/i, /platform access/i, /Last checked/, /Connection issue/, /When you're let in/, /id="waiting-who"/, /id="waiting-check-state"/]) {
    assert.doesNotMatch(src, gone);
    // The room's words are catalog entries now: the same goes for them.
    for (const text of catalogTexts('waiting.')) assert.doesNotMatch(text, gone);
  }
  // It still lets the account in the moment access is granted.
  assert.match(src, /const POLL_MS = 30000;/);
  assert.match(src, /if \(user\.hasPlatformAccess\) \{/);
});

// The box is drawn from `queued`, which /api/invite-links/queued fills from
// the invite links this account followed (queuedFor reads redemptions only):
// someone who came another way has none, and sees no box.
test('the invite box shows only for someone who came from an invite link', () => {
  const src = code(read(WAITING));
  assert.match(src, /\{queued\.length \? \(\s+<p data-waiting-queued=""/);
  assert.match(read('src/services/community-invites.js'), /async function queuedFor[\s\S]*?FROM community_invite_redemptions x/);
  // The shot's plain room draws none.
  assert.match(src, /setQueued\(shot === 'invite' \? \[\{ name: 'Sunday Run Club', inviter: null \}\] : \[\]\)/);
});

test('the invite box names every community a link queued, in one sentence', () => {
  const { namesLine } = loadTsx(WAITING);
  assert.equal(namesLine([]), '');
  assert.equal(namesLine(['Sunday Run Club']), 'Sunday Run Club');
  assert.equal(namesLine(['Sunday Run Club', 'Friday Film Crew']), 'Sunday Run Club and Friday Film Crew');
  assert.equal(namesLine(['A', 'B', 'C']), 'A, B and C');
});

test('the landing\'s way back to it says the waitlist too', () => {
  const src = code(read(LANDING));
  assert.match(src, /id="landing-back-to-waiting"[\s\S]{0,200}?>\s*\{t\('auth:landing\.backToWaiting'\)\}\s*<\/a>/);
  assert.equal(message('auth:landing.backToWaiting'), 'Your spot on the waitlist');
  assert.doesNotMatch(src, /queue status/i);
  for (const text of catalogTexts('landing.')) assert.doesNotMatch(text, /queue status/i);
});

// The before/after shots cannot reach the waiting room: every shot persona
// either has access or has no session. `?shot=waiting` and
// `?shot=waiting-invite` boot the anonymous shell and show the room over it,
// and the room then neither checks for access nor follows a link.
test('?shot=waiting shows the room for the shots, without the poll', () => {
  const { waitingShot } = loadTsx(WAITING);
  assert.equal(waitingShot('?shot=waiting'), 'plain');
  assert.equal(waitingShot('?shot=waiting-invite'), 'invite');
  assert.equal(waitingShot('?shot=anon'), null);
  assert.equal(waitingShot(''), null);
  const src = code(read(WAITING));
  assert.match(src, /const shot = waitingShot\(location\.search\);\s+if \(shot\) \{\s+setQueued\(shot === 'invite' \? \[\{ name: 'Sunday Run Club', inviter: null \}\] : \[\]\);\s+setAccount\(SHOT_ACCOUNT\);\s+return;\s+\}\s+startWaitingPoll\(\);/,
    'a shot returns before the poll and the invite follow');
  const app = read('public/js/app.js');
  assert.match(app, /_waitingShot\(\) \{\s+let shot = null;\s+try \{ shot = new URLSearchParams\(location\.search\)\.get\('shot'\); \} catch \(err\) \{ \/\* ignore \*\/ \}\s+return shot === 'waiting' \|\| shot === 'waiting-invite';\s+\},/);
  assert.match(app, /if \(App\._waitingShot\(\)\) \{\s+await App\.enterAnonymous\(\);\s+if \(window\.AuthScreens\) AuthScreens\.show\('waiting'\);\s+return;\s+\}/);
  // Before the real session is read, so a shot persona's own session cannot
  // take the page into the shell.
  assert.ok(app.indexOf('if (App._waitingShot()) {') < app.indexOf("await fetch('/api/auth/me'"), 'decided before /api/auth/me');
});

// A private member's waitlist card on Home says the same words, and keeps
// the email promise in the waitlist pitch's own words. "Group" is not a word
// for the people of an app; their apps are in their communities.
test('the Home waitlist card: a few at a time, your spot, no batches or group', () => {
  const src = code(read('frontend/src/features/home/waitlist-card.tsx'));
  // The card's words are catalog messages: the card names each id, and the
  // catalog (every `waitlist.*` entry of the Home namespace) holds what it says.
  for (const [id, said] of [
    ['home:waitlist.join.note', "We're letting people in a few at a time."],
    ['home:waitlist.listed.byEmail', 'We’ll email you when your spot is ready.'],
    ['home:waitlist.listed.byText', 'We’ll text you when your spot is ready.'],
  ]) {
    assert.ok(src.includes(`t('${id}')`), `the card reads ${id}`);
    assert.equal(message(id), said);
  }
  const catalog = JSON.parse(read('frontend/locales/en/home.json'));
  const words = Object.entries(catalog).filter(([key]) => key.startsWith('waitlist.')).map(([, entry]) => entry.text).join('\n');
  assert.ok(words.length > 400, 'located the card\'s catalog entries');
  for (const gone of [/batches/i, /your turn/i, /group&rsquo;s apps/, /group’s apps/, /The group doesn/]) {
    assert.doesNotMatch(src, gone);
    assert.doesNotMatch(words, gone);
  }
});

test('the waitlist pitch and form keep the email promise, without batches or groups', () => {
  // While new accounts wait (Admin › Waitlist on); with it off the pitch
  // says they are let in at once instead.
  assert.match(code(read(LANDING)), /\{accountsWait \? t\('auth:landing\.pitch\.body'\) : t\('auth:landing\.pitch\.bodyOpen'\)\}/);
  assert.doesNotMatch(message('auth:landing.pitch.bodyOpen'), /waitlist|few at a time/i);
  assert.match(message('auth:landing.pitch.body'), /We're letting people in a few at a time, and we'll email you when your spot is ready\./);
  const form = code(read('frontend/src/features/auth/waitlist.tsx'));
  // The answer to check-your-status uses the waiting room's own lead (#5262).
  assert.match(form, /t\('auth:waiting\.lead'\)/);
  assert.match(message('auth:waiting.lead'), /We let people in a few at a time, and we'll email you when your spot is ready\./);
  assert.doesNotMatch(form, /small groups|next group/);
  for (const text of catalogTexts('waitlist.')) assert.doesNotMatch(text, /small groups|next group/);
});

// Admin › Waitlist off (#6633): every signed-out offer to join the waitlist
// follows the public options' `waitlist_enabled`, read through guest-data's
// newAccountsWait, and says sign up instead. The status page and "Already
// joined?" stay, for whoever was already waiting.
test('with the waitlist off, the signed-out pages offer sign-up, not the waitlist', () => {
  const landing = code(read(LANDING));
  assert.match(landing, /accountsWait \? t\('auth:landing\.offline\.body'\) : t\('auth:landing\.offline\.bodyOpen'\)/);
  assert.match(landing, /accountsWait \? t\('auth:landing\.pitch\.eyebrow'\) : t\('auth:landing\.pitch\.eyebrowOpen'\)/);
  // The marketing waitlist pill hides, and an in-app Sign up takes its place.
  assert.match(landing, /className=\{hiddenLast\(!waitlistUrl \|\| !accountsWait, PRIMARY_PILL\)\}/);
  const pill = landing.slice(landing.indexOf('data-landing-pitch-sign-up=""'));
  assert.match(pill.slice(0, 400), /className=\{hiddenLast\(accountsWait, PRIMARY_PILL\)\}/);
  assert.match(pill.slice(0, 400), /setSheet\('start'\)/);
  assert.match(pill.slice(0, 500), /t\('auth:landing\.signUp'\)/);
  // The status link stays whatever the switch says.
  assert.doesNotMatch(landing.slice(landing.indexOf('id="landing-status-link"') - 400, landing.indexOf('id="landing-status-link"')), /accountsWait/);

  const form = code(read('frontend/src/features/auth/waitlist.tsx'));
  assert.match(form, /newAccountsWait\(useWaitlistOptions\(mounted\)\)/);
  assert.match(form, /accountsWait \? t\('auth:waitlist\.request\.joinInstead'\) : t\('auth:waitlist\.request\.signUpInstead'\)/);
  const more = code(read('frontend/src/features/auth/more.tsx'));
  assert.match(more, /newAccountsWait\(useWaitlistOptions\(mounted\)\)/);
  assert.match(more, /id="auth:more\.invalidOpen"/);

  for (const id of ['landing.offline.bodyOpen', 'landing.pitch.eyebrowOpen', 'landing.pitch.bodyOpen',
    'landing.signUp', 'waitlist.request.signUpInstead']) {
    assert.doesNotMatch(message('auth:' + id), /waitlist/i, id);
  }
  assert.match(message('auth:more.invalidOpen'), /<0>sign up<\/0>/);
});

// #5256: the room names the account it made and where the mail goes, and
// takes an invite link sent later. GET /api/auth/waiting is under
// /api/auth/, which a waiting account may call; /api/me/email is not.
test('the room names the account: @username, and the email the mail goes to', () => {
  const src = code(read(WAITING));
  assert.match(src, /fetch\('\/api\/auth\/waiting', \{ credentials: 'same-origin' \}\)/);
  assert.match(src, /account\?\.email \? \(\s+<RichMessage\s+id="auth:waiting\.leadEmail"/);
  assert.equal(
    message('auth:waiting.leadEmail', { email: 'ada@example.com' }).replace(/<\/?0>/g, ''),
    "We let people in a few at a time, and we'll email ada@example.com when your spot is ready.",
  );
  assert.match(src, /data-waiting-account=""[\s\S]{0,200}?\{t\('auth:waiting\.account', \{ username: account\.username \}\)\}/);
  assert.equal(message('auth:waiting.account', { username: 'ada' }), 'Signed in as @ada');
  // The shots' room shows a made-up account and asks the server nothing.
  assert.match(src, /const SHOT_ACCOUNT: WaitingAccount = \{ username: 'ada', email: 'ada@example\.com' \};/);
  assert.match(src, /setAccount\(SHOT_ACCOUNT\);\s+return;/);

  const routes = read('src/routes/auth.js');
  const route = routes.match(/router\.get\('\/api\/auth\/waiting'[\s\S]*?\n  \}\);/)[0];
  assert.match(route, /if \(!req\.user\) return res\.status\(401\)/);
  assert.match(route, /SELECT email FROM users WHERE id = \$1', \[req\.user\.id\]/);
  assert.match(route, /res\.json\(\{ username: req\.user\.username \|\| null, email: rows\[0\]\?\.email \|\| null \}\)/);
  const gate = read('src/middleware/auth.js');
  assert.match(gate, /const GATE_OPEN_PATHS = \[[\s\S]*?'\/api\/auth\/',/);
  assert.doesNotMatch(gate.match(/const GATE_OPEN_PATHS = \[[\s\S]*?\];/)[0], /'\/api\/me\/email/);
});

test('the invite box follows a pasted link, and says why one did not work', () => {
  const { inviteTokenFromText } = loadTsx(WAITING);
  const token = 'AbCdEfGhIjKlMnOpQrStUv';
  assert.equal(inviteTokenFromText(`https://app.onhomeroom.com/invite/${token}`), token);
  assert.equal(inviteTokenFromText(`  https://app.onhomeroom.com/invite/${token}/?ref=x#y  `), token);
  assert.equal(inviteTokenFromText(`/invite/${token}`), token);
  assert.equal(inviteTokenFromText(token), token);
  assert.equal(inviteTokenFromText('https://app.onhomeroom.com/app/foo'), null);
  assert.equal(inviteTokenFromText('hello'), null);
  assert.equal(inviteTokenFromText(''), null);

  const src = code(read(WAITING));
  assert.match(src, /<form\s+data-waiting-invite=""/);
  assert.match(src, /fetch\(`\/api\/invite-links\/by-token\/\$\{encodeURIComponent\(token\)\}\/redeem`, \{\s+method: 'POST',/);
  // Followed: a link that joined its community lands in its app; otherwise
  // the list above shows its community, and a link that let the account in
  // boots the shell at once.
  assert.match(src, /if \(res\.ok\) \{\s+setLink\(''\);\s+const body = await res\.json\(\)\.catch\(\(\) => null\);\s+if \(body\?\.status === 'joined' && typeof body\.slug === 'string'\) \{\s+onJoined\(\[[^\n]+\]\);\s+return;\s+\}\s+await listQueued\(\);\s+await check\(\);/);
  assert.match(src, /res\.status === 404 \|\| res\.status === 410\) \{\s+setLinkError\(t\('auth:waiting\.invite\.dead'\)\)/);
  for (const [id, said] of [
    ['auth:waiting.invite.title', 'Have an invite link?'],
    ['auth:waiting.invite.join', 'Join'],
    ['auth:waiting.invite.notLink', "That isn't an invite link. Paste the whole link you were sent."],
    ['auth:waiting.invite.dead', "That invite link isn't working any more. Ask for a new one."],
  ]) {
    assert.ok(src.includes(`t('${id}')`), `the box reads ${id}`);
    assert.equal(message(id), said);
  }
});
