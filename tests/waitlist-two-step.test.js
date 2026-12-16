// The check-my-status errand is two steps, not one form (#1876).
//
// `#waitlist?confirm=1` asked for the address and the six-digit code in one
// breath, and the control that actually SENT the code was a tertiary "Didn't
// get it, or has it expired?" link underneath the field somebody was being
// told to fill in. So the hint claimed there was a code in your email before
// any mail had been sent, and the one action that would have made the claim
// true read as a footnote.
//
// Split: an address step that sends, then a code step that carries a way
// back. The post-join path is deliberately untouched, because there the join
// WAS step 1 and the mail is already out, which is why the assertions below
// all read the `codeOnly` arm.
//
// Three of them are about things that are easy to "improve" back into bugs,
// so they are pinned rather than described:
//
//   - A request the server accepted ALWAYS advances. The resend endpoint
//     answers with one frozen body for everybody, and a step that advanced
//     only for addresses we hold would answer the membership question that
//     body exists to refuse. That is about THIS errand's own send, and #2201
//     does not touch it: the endpoint behind `onRequestCode` still answers
//     one body. The JOIN form is the one that learned to branch, and its
//     confirmed arm is the one case in the screen where an accepted request
//     does not advance — there is no code to enter, so a code step would be
//     a dead end with a cooldown on it. Pinned below.
//   - "I already have a code" sends NOTHING. issueVerificationCode deletes
//     every unconsumed code for an address before minting the next one, so a
//     send here would invalidate the code in the inbox of the very person who
//     followed the status mail's own button to this screen.
//   - The step lives in the fragment and is derived from it on every show, so
//     the browser's Back walks the flow backwards and a reload lands where it
//     left. Setting state without assigning the hash breaks the first; reading
//     the hash in only one direction breaks the second.
//
// Run with: node --test tests/waitlist-two-step.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { message } = require('./lib/platform-i18n');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const WAITLIST = read('frontend/src/features/auth/waitlist.tsx');
const APP = read('public/js/app.js');
const DAPP = JSON.parse(read('dapp.json'));

/** The body of a `const <name> = useCallback(` through its dependency list. */
function callback(src, name) {
  const from = src.indexOf(`const ${name} = useCallback(`);
  assert.ok(from > 0, `${name} should exist`);
  const body = src.slice(from, src.indexOf('\n  }, [', from));
  assert.ok(body.length > 0, `${name} should end in a dependency list`);
  return body;
}

test('the two halves are wrapped, and exactly one of them is up', () => {
  // Wrappers rather than per-element class expressions: the whole half comes
  // and goes together, and the conditions are each other's negation. The
  // screen is only this errand since #5261 retired the join form.
  assert.match(WAITLIST,
    /id="waitlist-confirm-address"\s*\n\s*className=\{flowStep === 'address' \? '' : 'hidden'\}/);
  assert.match(WAITLIST,
    /id="waitlist-confirm-code"\s*\n\s*className=\{flowStep === 'address' \? 'hidden' : ''\}/);
});

test('the address step owns the send, and the code step owns the code', () => {
  const address = WAITLIST.slice(
    WAITLIST.indexOf('id="waitlist-confirm-address"'),
    WAITLIST.indexOf('id="waitlist-confirm-code"'));
  const code = WAITLIST.slice(WAITLIST.indexOf('id="waitlist-confirm-code"'));
  assert.match(address, /id="waitlist-confirm-email"/, 'the address field is on step 1');
  assert.match(address, /id="waitlist-request-code"/, 'and so is the send');
  assert.doesNotMatch(address, /id="waitlist-code"/, 'the six digits are not');
  assert.match(code, /id="waitlist-code"/);
  assert.match(code, /id="waitlist-change-email"/, 'step 2 carries the way back');
  assert.match(code, /id="waitlist-resend"/, 'and the fresh-code offer');
});

test('a request the server accepted advances, whatever the address was', () => {
  const body = callback(WAITLIST, 'onRequestCode');
  const ok = body.slice(body.indexOf('if (res.ok) {'), body.indexOf('setRequestNote({\n        text: (data'));
  assert.ok(ok.includes('goToCodeStep();'),
    'the ok arm advances unconditionally');
  // Nothing in that arm may consult the response for a membership answer:
  // the body is a constant, and branching on it would invent a signal.
  assert.doesNotMatch(ok, /data\.(found|exists|on_list|member)/);
  assert.doesNotMatch(ok, /if \(data\b/);
});

test('and one it refused stays put, with its own line', () => {
  const body = callback(WAITLIST, 'onRequestCode');
  assert.match(body, /setRequestNote\(\{ text: translate\('auth:waitlist\.request\.emailMissing'\), tone: 'error' \}\)/);
  assert.equal(message('auth:waitlist.request.emailMissing'), 'Enter your email address first.');
  assert.match(body, /setRequestNote\(\{\s*text: \(data && data\.error\) \|\| translate\('auth:waitlist\.request\.failed'\)/);
  assert.equal(message('auth:waitlist.request.failed'), 'Something went wrong. Try again.');
  assert.match(body, /setRequestNote\(\{ text: translate\('auth:waitlist\.request\.network'\), tone: 'error' \}\)/);
  assert.equal(message('auth:waitlist.request.network'), 'Connection issue. Try again.');
  // The failure paths do not advance: goToCodeStep is called once, in the ok
  // arm asserted above.
  assert.equal((body.match(/goToCodeStep\(\)/g) || []).length, 1);
});

test('"I already have a code" sends nothing', () => {
  const body = callback(WAITLIST, 'onHaveCode');
  assert.doesNotMatch(body, /fetch\(/,
    'issuing a code deletes the unconsumed one, which is the code they came to type');
  assert.doesNotMatch(body, /setSentTo/,
    'and nothing was sent, so the next step must not say an address was mailed');
  assert.match(body, /goToCodeStep\(\)/);
});

test('the step is in the fragment, and read back from it on every show', () => {
  // Forwards: both moves assign the hash, which is what makes the browser's
  // own Back a working undo.
  assert.match(callback(WAITLIST, 'goToCodeStep'),
    /location\.hash = '#waitlist\?confirm=1&step=code'/);
  assert.match(callback(WAITLIST, 'backToAddress'),
    /location\.hash = '#waitlist\?confirm=1'/);
  // Backwards: `waitlistOnShow` runs on every show, including a hashchange,
  // and derives BOTH values rather than only the forward one.
  assert.match(WAITLIST,
    /setFlowStep\(hashQuery\.get\('step'\) === 'code' \? 'code' : 'address'\)/);
});

test('a code step reached with no address goes back instead of posting', () => {
  // An address never travels in a URL, so a deep link to step 2 has none
  // behind it. The server can only refuse that in the one shape that
  // deliberately says nothing, which is not an answer worth showing.
  const body = callback(WAITLIST, 'onConfirmCode');
  const guard = body.slice(0, body.indexOf('/^[0-9]{6}$/'));
  assert.match(guard, /if \(!confirmAddress\(\)\) \{/);
  assert.match(guard, /backToAddress\(\)/);
  assert.ok(!guard.includes('fetch('), 'and it does so before any POST');
});

test('no step bar: the code step carries its own label and way back (#5262)', () => {
  assert.doesNotMatch(WAITLIST, /id="waitlist-step"/);
  assert.doesNotMatch(WAITLIST, /auth:waitlist\.step\./);
  assert.ok(!DAPP.tests.some((t) => /#waitlist-step\b/.test(t.expectSelector || '')),
    'a declared check still selects the retired step bar');
});

test('the daily code cap is said only when a request is refused for it (#5262)', () => {
  // Not up front: no line under the send, no sentence after the resend.
  const render = WAITLIST.slice(WAITLIST.indexOf('return (\n    <main'));
  assert.doesNotMatch(render, /auth:waitlist\.code\.limited/);
  for (const id of ['auth:waitlist.resend.ready', 'auth:waitlist.resend.sending']) {
    assert.doesNotMatch(message(id), /a day/, `${id} still states the cap up front`);
  }
  assert.doesNotMatch(message('auth:waitlist.resend.cooldown', { count: 9 }), /a day/);
  // On a 429, both sends say it, in the one message.
  for (const [name, setter] of [['onRequestCode', 'setRequestNote'], ['onResend', 'setResendNote']]) {
    const body = callback(WAITLIST, name);
    assert.match(body,
      new RegExp(`res\\.status === 429\\)\\s*\\{[\\s\\S]{0,160}?${setter}\\(\\{ text: translate\\('auth:waitlist\\.code\\.limited'\\), tone: 'error' \\}\\)`),
      `${name} does not name the cap on a 429`);
  }
  assert.match(message('auth:waitlist.code.limited'), /up to 10 a day/);
});

test('a signed-in waiting account is sent to the waiting room, never asked for a code (#5262)', () => {
  // App.restoreFromHash's gated branch: #waitlist (with or without
  // confirm=1) falls through to showWaiting, the room that shows their spot.
  const gated = APP.slice(APP.indexOf('if (App.user.hasPlatformAccess === false) {'));
  const branch = gated.slice(0, gated.indexOf('AuthScreens.showWaiting();') + 30);
  assert.ok(branch.length > 100, 'located the gated branch');
  assert.match(branch, /if \(authRoute === 'waitlist'\) AuthScreens\.keepWaitlistRef\(fragQuery\);/);
  assert.doesNotMatch(branch, /AuthScreens\.show\('waitlist'/, 'a waiting session is shown the code check');
});

test('the answer speaks as the waiting room does (#5262)', () => {
  // Heading and lead are the room's own catalog entries, not a second set.
  assert.match(WAITLIST, /: admitted\s*\n\s*\? t\('auth:waitlist\.status\.titleAdmitted'\)\s*\n\s*: t\('auth:waiting\.title'\)/);
  assert.match(WAITLIST, /: t\('auth:waiting\.lead'\)\}/);
  assert.doesNotMatch(WAITLIST, /emerald/, 'the answer is drawn in the room\'s card, not a green box');
  assert.ok(DAPP.tests.some((t) => t.path === '/?shot=waitlist-status'
    && /#waitlist-joined > h1/.test(t.expectSelector) && t.expectText === "You're on the waitlist"));
  assert.equal(message('auth:waiting.title'), "You're on the waitlist");
});

test('the lede stops instructing the reader to use a field they cannot see', () => {
  // Step 2 hides the address input, so the screen's opening sentence keeps the
  // claim and drops the instruction. It must also stay silent about a mail
  // having been sent, because "I already have a code" reaches step 2 with no
  // send behind it.
  // Read the branch itself rather than a slice around it: the change's own doc
  // comment quotes the sentence that moved, and the step-1 branch beside it
  // still says "email you a code" on purpose.
  // One thing branches on the step now: the step bar went with #5262.
  const lede = Array.from(
    WAITLIST.matchAll(/[?:{]\s*flowStep === 'code'\s*\n\s*\? t\('([^']*)'\)/g), (m) => message(m[1]));
  assert.equal(lede.length, 1, 'exactly one step-2 sentence, not a label');
  assert.equal(lede[0],
    'This shows where you stand, and confirms your address if it still needs it.');
  assert.ok(!/sent|email/.test(lede[0]),
    'the step-2 lede claims no send: "I already have a code" gets here without one');
  assert.match(WAITLIST, /: t\('auth:waitlist\.joined\.leadStatusAddress'\)/);
  assert.match(message('auth:waitlist.joined.leadStatusAddress'), /Enter the address you joined with and we\u2019ll email you a code\./,
    'and step 1 says exactly what it always said');
});

test('both steps are photographable, and declared', () => {
  // A capture can only navigate, so the second step needs a shot of its own.
  assert.match(APP, /shot !== 'waitlist-code-step'/, 'the anonymous-boot gate');
  assert.match(APP, /shot === 'waitlist-code-step'/, 'and the fragment normaliser');
  assert.match(WAITLIST, /if \(shot === 'waitlist-code-step'\) \{/);

  const at = (p) => DAPP.tests.filter((t) => t.path === p);
  const step1 = at('/?shot=waitlist-code-entry');
  const step2 = at('/?shot=waitlist-code-step');
  assert.ok(step1.some((t) => /#waitlist-confirm-address:not\(\.hidden\)/.test(t.expectSelector)));
  assert.ok(step1.some((t) => t.expectSelector === '#waitlist-confirm-code.hidden'));
  assert.ok(step2.some((t) => /#waitlist-confirm-code:not\(\.hidden\) #waitlist-code$/.test(t.expectSelector)));
  assert.ok(step2.some((t) => t.expectSelector === '#waitlist-confirm-address.hidden'));
  assert.ok(step2.some((t) => /#waitlist-change-email/.test(t.expectSelector)));
});

// ─── The address step branches three ways (#2201) ─────────────────────
//
// Step 1 used to have one outcome: post to /resend, and because that
// endpoint answers with one frozen body for everybody, advance. Which is
// right for the two addresses that ARE on the list, and a dead end for the
// third case — a typo. The screen said a six-digit code was on its way, put
// up a code field and a cooldown, and left somebody waiting on a mail that
// was never sent, with the wrong address still in the box and nothing on
// screen suggesting it.
//
// So the step reads WHERE THE ADDRESS STANDS first, and then does one of
// three things. Note what does not change: /resend keeps its frozen body and
// its unconditional advance (the test above still holds), because the new
// answer comes from a route that is allowed to give one, not from softening
// the one that refuses to.
//
//   1. Not on the list  → say so, offer to join with it, send NOTHING.
//   2. On it, unconfirmed → exactly today's behaviour, send and advance.
//   3. On it, confirmed → read the state back, send NOTHING. There is
//      nothing six digits would prove, and mailing them would invalidate
//      any code already in that inbox.
//
// The one thing more important than any of the three: a lookup that does
// not answer must not stop the errand. A 500, a shape we did not expect, a
// dropped connection — all of them fall through to the send, which is the
// behaviour that shipped before this change and works for everybody on the
// list. A failed read must never be reported as "not on the list".

test('the step reads where the address stands before it sends', () => {
  const body = callback(WAITLIST, 'onRequestCode');
  const check = body.slice(0, body.indexOf("'/api/public/waitlist/resend'"));
  assert.match(check, /fetch\('\/api\/public\/waitlist\/status'/,
    'the status read comes first, or there is nothing to branch on');
  assert.match(check, /method: 'POST'/,
    'POST, not GET: an address in a URL lands in logs, Referer and caches');
  // The order matters and is asserted rather than assumed: a read issued
  // after the send would already have mailed the code it exists to avoid.
  assert.ok(body.indexOf("'/api/public/waitlist/status'")
    < body.indexOf("'/api/public/waitlist/resend'"),
    'the read must precede the send');
});

test('a lookup that does not answer falls through to the send', () => {
  const body = callback(WAITLIST, 'onRequestCode');
  // `null` is the third value, and both branches below are gated on a
  // non-null `known`. Treating an unusable answer as "not on the list"
  // would tell a member their own address is a typo.
  assert.match(body, /let known: \{ onList: boolean; status: WaitlistStatus \| null \} \| null = null;/);
  assert.match(body, /if \(res\.ok && data && typeof data\.on_list === 'boolean'\)/,
    'a non-200 or an unexpected shape leaves known null');
  assert.match(body, /if \(known && !known\.onList\)/);
  assert.match(body, /if \(known && known\.status\?\.confirmed\)/);
  // A transport failure is caught around the read alone, so it lands on the
  // send rather than on the error line.
  const guard = body.slice(body.indexOf('let known'), body.indexOf('if (known &&'));
  assert.match(guard, /\} catch \{/, 'the read is wrapped');
  assert.ok(!/setRequestNote/.test(guard),
    'and a failed read shows no error: the send below is still worth making');
});

test('not on the list: say so, offer to join, send nothing', () => {
  const body = callback(WAITLIST, 'onRequestCode');
  const arm = body.slice(body.indexOf('if (known && !known.onList)'),
    body.indexOf('if (known && known.status?.confirmed)'));
  // The sentence names the two ways out, because both are on screen: fix
  // the spelling in the field that is still there, or take the address as
  // typed and join with it.
  // With the waitlist switched off (Admin › Waitlist) the second way out is
  // Sign up, and the sentence says so.
  assert.match(arm, /text: accountsWaitRef\.current \? translate\('auth:waitlist\.request\.notFound'\) : translate\('auth:waitlist\.request\.notFoundOpen'\)/);
  assert.match(message('auth:waitlist.request.notFoundOpen'), /or sign up with it\./);
  assert.match(message('auth:waitlist.request.notFound'), /We can\u2019t find that address on the waitlist\. Check the spelling, or join with it\./);
  assert.match(arm, /tone: 'error'/);
  assert.match(arm, /setNotFound\(true\)/, 'which is what raises the join control');
  assert.ok(!arm.includes('fetch('), 'no send: there is nothing to send about');
  assert.ok(!arm.includes('goToCodeStep'),
    'and no code step: a code field for a code nobody was sent is the dead end');
  assert.ok(!arm.includes('startCooldown'),
    'nor a cooldown, which would make the dead end a timed one');
});

test('already confirmed: read the state back, send nothing', () => {
  const body = callback(WAITLIST, 'onRequestCode');
  const arm = body.slice(body.indexOf('if (known && known.status?.confirmed)'),
    body.indexOf('try {', body.indexOf('if (known && known.status?.confirmed)')));
  assert.match(arm, /setStatus\(known\.status\)/);
  assert.match(arm, /setConfirmed\(true\)/, 'lands on the confirmed panel directly');
  assert.ok(!arm.includes('fetch('),
    'issuing a code deletes the unconsumed one already in that inbox');
  assert.ok(!arm.includes('goToCodeStep'), 'and asks for no digits');
  // The stage-2 offer needs a more_token and the status read deliberately
  // never returns one, so the button is suppressed rather than pointed
  // nowhere. The mailed-code path still raises it; /confirm carries a token.
  assert.match(arm, /setOffer\(false\)/);
});

test('pending is untouched: the send and the advance are still there', () => {
  const body = callback(WAITLIST, 'onRequestCode');
  // Reached only by falling past both branches above, so the arm the older
  // test pins is the pending one, and there is still exactly one advance.
  assert.equal((body.match(/goToCodeStep\(\)/g) || []).length, 1);
  assert.equal((body.match(/startCooldown\(\)/g) || []).length, 1);
  assert.match(body, /fetch\('\/api\/public\/waitlist\/resend'/);
});

test('the join-instead control opens Continue (#5261)', () => {
  const address = WAITLIST.slice(
    WAITLIST.indexOf('id="waitlist-confirm-address"'),
    WAITLIST.indexOf('id="waitlist-confirm-code"'));
  // On step 1, beside the send, and up only on the not-found branch.
  assert.match(address, /id="waitlist-join-instead"/);
  assert.match(address, /className=\{hiddenLast\(!notFound, 'mt-3'\)\}/);
  assert.match(address, /onClick=\{onJoinInstead\}/);

  const body = callback(WAITLIST, 'onJoinInstead');
  // Joining is Continue now: the landing, with its sheet asked for.
  assert.match(body, /host\._startSheet = true;/);
  assert.match(body, /location\.hash = '#landing'/);
  assert.match(body, /setNotFound\(false\)/, 'and the note comes down with it');
  assert.ok(!body.includes('fetch('), 'it navigates; Continue does the rest');
});

test('the not-found state is photographable, and declared', () => {
  // A capture can only navigate, and this state is three interactions deep
  // (open the check, type an address, submit), so it needs a URL of its own.
  assert.match(APP, /shot !== 'waitlist-not-found'/, 'the anonymous-boot gate');
  assert.match(APP, /shot === 'waitlist-not-found'/, 'and the fragment normaliser');
  assert.match(WAITLIST, /if \(shot === 'waitlist-not-found'\) \{/);

  // Two checks when it shipped, not three. The manifest keeps 20 slots clear of
  // MAX_DECLARED_TESTS and sits on that floor, so the third property this
  // state has — the code half still down, which IS the dead end being
  // removed — is carried by the step-1 selector prefix on the first check,
  // by `/?shot=waitlist-code-entry`'s own `#waitlist-confirm-code.hidden`
  // check from #1876, and by the `goToCodeStep` assertion in the not-found
  // arm above. Spending a browser check to say it a fourth time would push
  // the reader into silently dropping somebody else's.
  const declared = DAPP.tests.filter((t) => t.path === '/?shot=waitlist-not-found');
  // A third since #5261: the code half stays down (one of the join form's
  // retired checks, rewritten in place).
  assert.equal(declared.length, 3, 'the three things the screen must show');
  assert.ok(declared.some((t) => t.expectSelector === '#waitlist-confirm-code.hidden'));
  assert.ok(declared.some((t) => /#waitlist-confirm-address:not\(\.hidden\) #waitlist-request-note:not\(\.hidden\)/
    .test(t.expectSelector)
    && /find that address on the waitlist/.test(t.expectText || '')),
    'the note that says so, on a step 1 that is up');
  assert.ok(declared.some((t) => /#waitlist-join-instead:not\(\.hidden\)/.test(t.expectSelector)),
    'and the way out');
  // Every check on this screen opts out of the console-error baseline the
  // way its neighbours do: the shot paints anonymous state, so the shell's
  // own boot logs on an unauthenticated route are expected here.
  assert.ok(declared.every((t) => t.allowConsoleErrors === true));
});
