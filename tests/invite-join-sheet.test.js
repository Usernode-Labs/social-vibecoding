'use strict';

// An invite's Join sheet, by the step it opens on: the first screen of
// buttons on EVERY device (Apple and Google when they are set up, Continue
// with email, Continue with phone), then the terms and "Already on
// Homeroom? Sign in". It used to open on the phone step on a touch screen
// (Nov 2026, the bring-a-friend proposal), decided as the sheet opened; now
// no screen is asked at all, so the prerendered document and the opened
// sheet are the same step everywhere. The phone and name steps themselves
// are pinned in tests/phone-invite-join.test.js, and the other sheets in
// tests/sign-in-sheet-flow.test.js.
//
// Run with: node --test tests/invite-join-sheet.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { message } = require('./lib/platform-i18n');
const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SHEET = 'frontend/src/features/auth/sign-in-sheet.tsx';

const sheet = () => loadTsx(SHEET);

function renderJoin(props = {}) {
  const { SignInSheet } = sheet();
  return renderToHtml(createElement(SignInSheet, {
    open: true, title: 'Join Best brunch spots', from: 'invite', followInvite: true,
    phone: true, providers: ['apple', 'google'], onClose() {}, primaryClass: 'pill', ...props,
  }));
}

test('the step an invite\'s Join opens on: the ways in, on every device', () => {
  const { hasChooseStep } = sheet();
  // No screen decides it any more: the helper that asked is gone.
  assert.equal(sheet().opensOn, undefined);
  // Phone sign-in offered, Apple or Google set up, or both: the first screen.
  assert.equal(hasChooseStep({ providers: 2, phone: true }), true);
  assert.equal(hasChooseStep({ providers: 0, phone: true }), true);
  assert.equal(hasChooseStep({ providers: 1, phone: false }), true);
  // The email alone: its own step, with nothing to choose between.
  assert.equal(hasChooseStep({ providers: 0, phone: false }), false);
  const src = read(SHEET);
  assert.match(src, /const phoneOffered = phone \|\| phoneLink;/);
  assert.match(src, /const firstStep: OpeningStep = hasChooseStep\(\{ providers: providers\.length, phone: phoneOffered \}\) \? 'choose' : 'email';/);
  assert.match(src, /export type OpeningStep = 'choose' \| 'email';/, 'never the phone step');
  // Drawn: every Join with more than one way in opens on the buttons.
  for (const props of [{}, { providers: [] }, { phone: false }, { providers: ['google'] }]) {
    assert.match(renderJoin(props), /data-sign-in-sheet="choose"/, JSON.stringify(props));
  }
  assert.match(renderJoin({ phone: false, providers: [] }), /data-sign-in-sheet="email"/);
});

test('the step is the same as the sheet opens: nothing asks the screen it is on', () => {
  const src = read(SHEET);
  const opened = src.slice(src.indexOf('// A fresh start each time it opens'), src.indexOf('// The step\'s first field'));
  // A sign-in address (`route`, ./sign-in-routes.ts) opens at its own step instead.
  assert.match(opened, /useEffect\(\(\) => \{\s+if \(!open\) return;\s+const opening = firstStepRef\.current\.firstStep;/);
  // …or at the way this device remembers, on the sheets that sign somebody
  // in (an invite's Join makes an account, and remembers nothing). Back
  // from Apple or Google, a new account's last step: the name on a private
  // community's Join, the username anywhere else.
  assert.match(opened, /const afterProvider: Step = firstStepRef\.current\.askName \? 'name' : 'username';\s+const remembered = rememberRef\.current\.reads\s+\? rememberedStep\(readSignInMethod\(\), \{ phone: rememberRef\.current\.phone \}\)\s+: null;\s+setOpenedOn\(opening\);\s+openedPlain\.current = resume == null && !route && remembered == null;\s+setSignIn\(false\);\s+setWhyHere\(null\);[\s\S]*?setStep\(resume === 'username' \? afterProvider\s+: resume === 'error-password_required' \? 'password'\s+: route \? route\.step : remembered \?\? opening\);/);
  assert.match(src, /const firstStepRef = useRef\(\{ firstStep, askName \}\);\s+firstStepRef\.current = \{ firstStep, askName \};/);
  assert.match(src, /rememberRef\.current = \{ reads: firstStepLine\(from\) === 'password', phone: phoneOffered \};/);
  // The first render is that same step.
  assert.match(src, /const \[step, setStep\] = useState<Step>\(route \? route\.step : firstStep\);/);
  assert.match(src, /const \[openedOn, setOpenedOn\] = useState<OpeningStep \| null>\(null\);/);
  // touchScreen() is read by mayFocusByCodeNow alone, never by the sheet.
  const body = src.slice(src.indexOf('export function SignInSheet('));
  const reads = body.split('touchScreen()').length - 1;
  assert.equal(reads, 0, 'the sheet asks the screen nothing');
  assert.doesNotMatch(body, /matchMedia\('\(pointer: coarse\)'\)/);
  // The landing still opens the Join only from a tap or a provider's way back.
  const landing = read('frontend/src/features/auth/landing.tsx');
  assert.match(landing, /useState<null \| 'join' \| 'start' \| 'signin'>\(null\)/);
  assert.match(landing, /<SignInSheet\s+open=\{sheet === 'join'\}/);
});

test('no hydration change: the first render is the same on a touch screen and a computer', (t) => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const before = globalThis.window;
  t.after(() => { if (had) globalThis.window = before; else delete globalThis.window; });
  const screen = (coarse) => {
    globalThis.window = { matchMedia: (q) => ({ matches: q === '(pointer: coarse)' ? coarse : false }) };
  };
  screen(true);
  const touch = renderJoin();
  screen(false);
  const desktop = renderJoin();
  assert.equal(touch, desktop, 'nothing in the first render asks the screen');
  assert.match(desktop, /data-sign-in-sheet="choose"/, 'the step the opened sheet is on as well');
  // Closed, as the landing renders it until Join is pressed: nothing at all.
  const { SignInSheet } = sheet();
  assert.equal(renderToHtml(createElement(SignInSheet, {
    open: false, title: 'Join Best brunch spots', from: 'invite', phone: true, providers: ['google'], onClose() {}, primaryClass: 'pill',
  })), '');
});

test('the links under each step of the Join, and where each goes', () => {
  const { inviteWays, inviteWayTarget } = sheet();
  // While making an account, the first screen and the email step offer the
  // way in for an account made before. Every way of making one is a button
  // on the first screen, the phone and the email among them.
  assert.deepEqual(inviteWays('choose', false), ['sign-in']);
  assert.deepEqual(inviteWays('email', false), ['sign-in']);
  // Signing in: back to making one.
  assert.deepEqual(inviteWays('choose', true), ['sign-up']);
  assert.deepEqual(inviteWays('email', true), ['sign-up']);
  // No other step has a link: the phone step is one tap back from the first screen.
  for (const step of ['phone', 'code', 'phone-code', 'password', 'forgot', 'account', 'username', 'name', 'link']) {
    for (const signIn of [false, true]) assert.deepEqual(inviteWays(step, signIn), [], step);
  }
  for (const opened of ['choose', 'email']) {
    // "Already on Homeroom? Sign in": the email step, signing an account in.
    assert.deepEqual(inviteWayTarget('sign-in', opened), { step: 'email', signIn: true });
    // "New to Homeroom? Sign up": the step it opened on.
    assert.deepEqual(inviteWayTarget('sign-up', opened), { step: opened, signIn: false });
  }
  // The sheet follows the table: every link sets signing in, then the step.
  const src = read(SHEET);
  assert.match(src, /export type InviteWay = 'sign-in' \| 'sign-up';/, '"Sign up with email instead" is the first screen\'s Continue with email');
  assert.match(src, /const takeWay = \(way: InviteWay\) => \{\s+const to = inviteWayTarget\(way, startStep\);\s+setSignIn\(to\.signIn\);\s+toStep\(to\.step\);\s+\};/);
  assert.match(src, /const ways = phone \? inviteWays\(step, signIn\) : \[\];/);
  assert.equal((src.match(/\{ways\.map\(wayLine\)\}/g) || []).length, 2, 'the choose and email steps');
});

test('signing in is the email or username step with Use a password instead; making an account says the terms', () => {
  const { firstStepLine } = sheet();
  // Making an account from the Join: the terms under the email, an email field, no password.
  assert.equal(firstStepLine('invite', false), 'terms');
  // "Already on Homeroom? Sign in": a username is welcome, and a password a link away.
  assert.equal(firstStepLine('invite', true), 'password');
  for (const from of ['story', 'signin']) assert.equal(firstStepLine(from), 'password');
  const src = read(SHEET);
  assert.match(src, /const signsIn = firstStepLine\(from, signIn\) === 'password';/);
  assert.match(src, /const emailFoot = firstStepLine\(from, signIn\) === 'terms' \? <TermsNotice \/> : null;/);
  // Drawn: the Join making an account asks for an email; signing in, an email or a username.
  const making = renderJoin({ phone: false, providers: [] });
  assert.match(making, /data-sign-in-sheet="email"/);
  assert.match(making, /<label for="sign-in-sheet-email"[^>]*>Email<\/label><input id="sign-in-sheet-email" type="email"/);
  assert.doesNotMatch(making, /data-sign-in-sheet-use-password|Use a password instead/);
  assert.match(making, /By continuing, you agree to Homeroom&#x27;s terms/);
  // The choose step says it is for an account made before only when signing in.
  assert.match(src, /: step === 'choose'\s+\? \(signIn \? t\('auth:signInSheet\.choose\.lead'\) : ''\)/);
});

test('the links as they are drawn: words, ids and order', () => {
  const { InviteWayLink } = sheet();
  const draw = (way) => renderToHtml(createElement(InviteWayLink, { way, onTake() {} }));
  assert.match(draw('sign-in'), /^<p class="text-center text-\[13px\] text-zinc-500 dark:text-zinc-400">Already on Homeroom\? <a href="#login" data-sign-in-sheet-to-email=""[^>]*>Sign in<\/a><\/p>$/);
  assert.match(draw('sign-up'), /^<p class="text-center text-\[13px\] text-zinc-500 dark:text-zinc-400">New to Homeroom\? <button type="button" data-sign-in-sheet-to-signup=""[^>]*>Sign up<\/button><\/p>$/);
  // On the first screen, on every device: under the four buttons and the terms, last.
  const first = renderJoin();
  const at = (needle) => { const i = first.indexOf(needle); assert.ok(i >= 0, needle); return i; };
  assert.ok(at('>Continue with Google<') < at('>Continue with email<'));
  assert.ok(at('>Continue with email<') < at('>Continue with phone<'));
  assert.ok(at('>Continue with phone<') < at('By continuing, you agree'));
  assert.ok(at('By continuing, you agree') < at('Already on Homeroom? <a'));
  assert.match(first, /Already on Homeroom\? <a href="#login" data-sign-in-sheet-to-email=""[^>]*>Sign in<\/a><\/p><\/div><\/div><\/div>$/);
  assert.equal((first.match(/Already on Homeroom/g) || []).length, 1);
  // The email is a button there now, not a link under the phone.
  assert.doesNotMatch(first, /Sign up with email instead|data-sign-in-sheet-to-email-signup|data-sign-in-sheet-ways|data-sign-in-sheet-or=/);
  assert.doesNotMatch(read(SHEET), /data-sign-in-sheet-to-email-signup|invite\.signUpWithEmail/);
  // The catalog's words, and no dash in any of them.
  assert.throws(() => message('auth:signInSheet.invite.signUpWithEmail'), undefined, 'retired with the link');
  assert.equal(message('auth:signInSheet.invite.haveAccount'), 'Already on Homeroom? <0>Sign in</0>');
  assert.equal(message('auth:signInSheet.invite.newHere'), 'New to Homeroom? <0>Sign up</0>');
  for (const html of [first, draw('sign-up')]) assert.doesNotMatch(html, /—/);
});

test('the landing\'s sheets: the phone is the first screen\'s Continue with phone, with a way back', () => {
  const { SignInSheet, backStep } = sheet();
  const landing = (props) => renderToHtml(createElement(SignInSheet, {
    open: true, title: 'Continue to Homeroom', from: 'story', phoneLink: true, askName: false,
    providers: ['google'], onClose() {}, primaryClass: 'pill', ...props,
  }));
  const html = landing();
  assert.match(html, /data-sign-in-sheet="choose"/);
  assert.match(html, /data-sign-in-provider="phone" data-sign-in-sheet-to-phone=""[^>]*>.*?Continue with phone<\/button>/);
  assert.doesNotMatch(html, /Use a phone number instead|Sign up with email instead|Already on Homeroom\? <a|New to Homeroom\?/);
  assert.doesNotMatch(html, /data-sign-in-sheet-or=|role="radiogroup"/, 'no "or" and no tabs');
  // The phone step goes back to the first screen, an invite's Join included
  // now, and its code step back to the number.
  assert.equal(backStep('phone', 'choose'), 'choose');
  assert.equal(backStep('phone-code', 'choose'), 'phone');
  assert.match(renderJoin({ route: { route: 'login', step: 'phone', email: null, codeSent: false, token: null, code: null, resetSent: false, notice: null } }),
    /<button type="button" data-sign-in-sheet-back="choose" aria-label="Back"/);
  // The landing's phone step keeps "Already on Homeroom? Sign in with email";
  // an invite's has it on the first screen instead.
  const src = read(SHEET);
  assert.match(src, /\{step === 'phone' && !phone \? \(\s+<p className="mt-4 text-center text-\[13px\] text-zinc-500 dark:text-zinc-400">\s+<RichMessage id="auth:signInSheet\.phone\.haveAccount"/);
  assert.equal(message('auth:signInSheet.phone.haveAccount'), 'Already on Homeroom? <0>Sign in with email</0>');
  // No "or" with Apple and Google under any phone step: no sheet opens on it.
  assert.doesNotMatch(src, /startStep === 'phone'/);
  // The one "or" left is the password step's, under the wallet's way in.
  assert.equal((src.match(/data-sign-in-sheet-or=""/g) || []).length, 1);
  assert.match(src, /\{walletFast \? \(\s+<>\s+<Button type="button" data-sign-in-sheet-wallet=""[\s\S]{0,400}?<div data-sign-in-sheet-or=""/);
  // An invite with no phone sign-in is the email sheet it was.
  const bare = renderJoin({ phone: false, providers: [] });
  assert.match(bare, /data-sign-in-sheet="email"/);
  assert.doesNotMatch(bare, /Already on Homeroom|Use a phone number|Sign up with email|data-sign-in-sheet-back/);
});
