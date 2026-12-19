'use strict';

// An invite's Join with a phone number (#4069's APIs, connected): a private
// member signs up with a phone, which is one of the ways in on the Join
// sheet's first screen whenever phone sign-in is offered. Its step asks for
// the number alone, then the code; the name comes last, for every way in
// ("What should people call you?", no username: the handle is picked from
// the name). The code request carries the reCAPTCHA Firebase asks a web
// caller for, an account with no verified phone is not made a private member
// by any of the ways a link is followed, and the waiting room lets such an
// account add one. The joining itself is pinned against
// PostgreSQL in tests/private-member-postgres.test.js, and #4069's own fixes
// (signed-out access, Firebase's error detail, reCAPTCHA) in
// tests/phone-auth-fixes.test.js.
//
// Run with: node --test tests/phone-invite-join.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { message } = require('./lib/platform-i18n');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const phoneAuth = require('../src/services/firebase-phone-auth');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SHEET = 'frontend/src/features/auth/sign-in-sheet.tsx';

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('every way a link is followed asks for a phone or a confirmed email while phone sign-in is offered', () => {
  const offered = /requirePhone: phoneAuth\.offered\(config\)/;
  assert.match(read('src/routes/community-invites.js'), offered, 'Join pressed while signed in');
  assert.match(read('src/routes/community-invites.js'),
    /invites\.joinQueued\(pool, req\.user\.id, \{ requirePhone: phoneAuth\.offered\(config\) \}\)/,
    'the waiting room joining what it was queued on');
  assert.match(read('src/routes/auth.js'), offered, 'the email code');
  assert.match(read('src/routes/sign-in-providers.js'), offered, 'Apple and Google');
  assert.match(read('src/routes/phone-auth.js'), /redeemCarried\(pool, req, res, result\.userId, \{ requirePhone: true \}\)/);
  const svc = read('src/services/community-invites.js');
  assert.match(svc, /async function redeem\(pool, \{ token, user, browser = null, requirePhone = false \}\)/);
  assert.match(svc, /joinAsPrivateMember\(client, user\.id, redemptionId, \{ requirePhone \}\)/);
  assert.match(svc, /const result = await redeem\(pool, \{ token, user, browser, requirePhone \}\);/);
  // Checked before anything joins them, so a refusal leaves the row queued.
  const join = svc.slice(svc.indexOf('async function joinAsPrivateMember('));
  assert.ok(join.indexOf('user_phone_identities') < join.indexOf('apply_community_invite'));
  // A confirmed address is as good as a phone (Evan, 28 Oct 2026): an email
  // code, or Apple or Google vouching for it, sets it.
  assert.match(join, /\(u\.email_confirmed = TRUE AND u\.email IS NOT NULL\)\s+OR EXISTS \(SELECT 1 FROM user_phone_identities p WHERE p\.user_id = u\.id\)/);
  assert.ok(join.indexOf('email_confirmed') < join.indexOf('apply_community_invite'));
  assert.match(svc, /async function joinQueued\(pool, userId, \{ requirePhone = true \} = \{\}\)/);
  assert.match(svc, /const result = await redeem\(pool, \{ token, user, requirePhone \}\);/);
  assert.match(read('src/middleware/auth.js'), /'\/api\/auth\/oauth\/',[\s\S]{0,400}'\/api\/auth\/phone\/',/);
});

// A step drawn as the server would send it: the sheet opens on whatever its
// `route` names (./sign-in-routes.ts), which is how a step past the first is
// rendered here without a browser.
const at = (step) => ({ route: 'login', step, email: null, codeSent: false, token: null, code: null, resetSent: false, notice: null });

test('the invite\'s Join sheet opens on the ways in, and its phone step asks for the number alone', () => {
  const { SignInSheet, phoneE164 } = loadTsx(SHEET);
  const render = (props) => renderToHtml(createElement(SignInSheet, {
    open: true, title: 'Join Best brunch spots', intro: '',
    from: 'invite', followInvite: true, onClose() {}, primaryClass: 'pill', ...props,
  }));
  // The first screen, on every device: Apple, Google, email, phone, the
  // terms, and the way in for an account made before. Nothing to type.
  const first = render({ phone: true, providers: ['apple', 'google'] });
  assert.match(first, /data-sign-in-sheet="choose"/);
  const firstAt = (needle) => { const i = first.indexOf(needle); assert.ok(i >= 0, needle); return i; };
  const firstOrder = ['>Continue with Apple<', '>Continue with Google<', '>Continue with email<', '>Continue with phone<', 'By continuing, you agree', '>Sign in</a>'];
  for (let i = 1; i < firstOrder.length; i += 1) assert.ok(firstAt(firstOrder[i - 1]) < firstAt(firstOrder[i]), `${firstOrder[i - 1]} before ${firstOrder[i]}`);
  assert.match(first, /<button type="button" data-sign-in-provider="apple"[^>]*class="[^"]*rounded-full bg-black[^"]*text-white[^"]*"><svg[\s\S]*?<\/svg>Continue with Apple<\/button>/);
  assert.match(first, /<button type="button" data-sign-in-provider="google"[^>]*class="[^"]*rounded-full bg-white[^"]*shadow-\[inset_0_0_0_1px_rgba\(0,0,0,0\.15\)\][^"]*"><svg[\s\S]*?<\/svg>Continue with Google<\/button>/);
  assert.match(first, /<button type="button" data-sign-in-provider="phone" data-sign-in-sheet-to-phone=""[^>]*><svg[\s\S]*?<\/svg>Continue with phone<\/button>/);
  assert.match(first, /<p[^>]*>Already on Homeroom\? <a href="#login" data-sign-in-sheet-to-email=""[^>]*>Sign in<\/a><\/p><\/div><\/div><\/div>$/, 'the last thing on the sheet');
  assert.doesNotMatch(first, /<input|<form|data-sign-in-sheet-or=|data-sign-in-sheet-back|Your name|Phone number|Sign up with email instead|reCAPTCHA/);
  assert.doesNotMatch(first, /<p class="mt-1 text-\[15px\]/, 'no line under the title');
  // Inside the app the list is the app's own, and only Google may be on.
  const googleOnly = render({ phone: true, providers: ['google'] });
  assert.match(googleOnly, /data-sign-in-sheet="choose"/);
  assert.match(googleOnly, />Continue with Google</);
  assert.doesNotMatch(googleOnly, /Continue with Apple/);
  // With none set up (production today, previews): email and phone, still the first screen.
  const bare = render({ phone: true, providers: [] });
  assert.match(bare, /data-sign-in-sheet="choose"/);
  assert.deepEqual((bare.match(/data-sign-in-provider="[a-z]+"/g) || []), ['data-sign-in-provider="email"', 'data-sign-in-provider="phone"']);
  assert.match(bare, /Already on Homeroom\? <a href="#login" data-sign-in-sheet-to-email=""[^>]*>Sign in<\/a>/);

  // The phone step: the number, and nothing else. No name (it comes last),
  // no news box (it is the last step's switch), no other ways under it (one
  // tap back, on the first screen).
  const phone = render({ phone: true, providers: ['apple', 'google'], route: at('phone') });
  assert.match(phone, /data-sign-in-sheet="phone"/);
  assert.match(phone, /<button type="button" data-sign-in-sheet-back="choose" aria-label="Back"[^>]*>.*?<\/button><h2 id="sign-in-sheet-title"[^>]*>Join Best brunch spots<\/h2>/);
  // What happens next, under the title, as the email step of a Join says it.
  assert.match(phone, /<\/div><p class="mt-1 text-\[15px\] leading-snug text-zinc-500 dark:text-zinc-400">We&#x27;ll text you a 6-digit code\.<\/p><form/);
  assert.equal(message('auth:signInSheet.phone.lead'), "We'll text you a 6-digit code.");
  assert.match(phone, /<label for="sign-in-sheet-phone"[^>]*>Phone number<\/label>/);
  assert.match(phone, /id="sign-in-sheet-phone"[^>]*type="tel"[^>]*autoComplete="tel"|id="sign-in-sheet-phone"[^>]*type="tel"/);
  assert.equal((phone.match(/<input/g) || []).length, 1, 'one field: the number');
  assert.doesNotMatch(phone, /sign-in-sheet-name|Your name|data-sign-in-sheet-name-note|data-signup-opt-in|sign-in-sheet-news/);
  assert.doesNotMatch(phone, /sign-in-sheet-provider-username|>Username</, 'no username is asked for');
  // No line about who sees the number, no separate reCAPTCHA line (#4207).
  assert.doesNotMatch(phone, /No app, no password|sees your|never your number|This is protected by reCAPTCHA|data-sign-in-sheet-recaptcha/);
  assert.doesNotMatch(phone, /data-sign-in-sheet-or=|data-sign-in-sheet-ways|data-sign-in-provider=|Continue with|Sign up with email instead|Already on Homeroom|Sign in with email|Sign in another way/);
  // The form is the field and its button; the fine print follows it.
  assert.match(phone, /<button type="submit"[^>]*>Text me a code<\/button><\/form><p data-terms-notice="recaptcha"/);
  // Google's notice, for the badge the sheet hides, is its own quieter line
  // under the terms (#4379).
  assert.match(phone, /data-terms-notice="recaptcha"[^>]*>By continuing, you agree to Homeroom&#x27;s (<!-- -->)?terms(<!-- -->)? and acknowledge the (<!-- -->)?privacy notice(<!-- -->)?\.<\/p><p data-recaptcha-line=""[^>]*class="[^"]*text-\[12px\][^"]*text-zinc-400[^"]*">Protected by reCAPTCHA · Google (<!-- -->)?<a href="https:\/\/policies\.google\.com\/privacy"[^>]*>Privacy<\/a>(<!-- -->)? · (<!-- -->)?<a href="https:\/\/policies\.google\.com\/terms"[^>]*>Terms<\/a><\/p>/);
  assert.doesNotMatch(phone, /Privacy Policy|Terms of Service|\(reCAPTCHA\)/);
  assert.doesNotMatch(phone, /Use a password|This makes your account/, 'the password is a step on from the email way');
  assert.doesNotMatch(phone, /—/);
  // The same step from the landing's "Continue with phone" signs somebody
  // in as well, so it says nothing under its title.
  const landingPhone = renderToHtml(createElement(SignInSheet, {
    open: true, title: 'Sign in', from: 'signin', phoneLink: true, providers: ['google'], route: at('phone'), onClose() {}, primaryClass: 'pill',
  }));
  assert.match(landingPhone, /<h2 id="sign-in-sheet-title"[^>]*>Sign in<\/h2><button type="button" aria-label="Close"[^>]*>.*?<\/button><\/div><form/);
  assert.doesNotMatch(landingPhone, /text you a 6-digit code|sign-in-sheet-name/);
  // Without the offer it is the sheet it was.
  const before = render({ phone: false, providers: [], intro: 'Sign in or make an account with your email. It takes a minute.' });
  assert.match(before, /data-sign-in-sheet="email"/);
  assert.doesNotMatch(before, /Phone number|Your name|reCAPTCHA|Join with your phone/);
  // What the old phone step asked is gone from the source and the catalog.
  const src = read(SHEET);
  assert.doesNotMatch(src, /phoneName|phoneStepFields|signInSheet\.phone\.name|data-sign-in-sheet-ways|data-sign-in-sheet-to-email-signup|opensOn/);
  for (const id of ['auth:signInSheet.phone.nameLabel', 'auth:signInSheet.phone.namePrivate', 'auth:signInSheet.phone.nameMissing', 'auth:signInSheet.invite.signUpWithEmail']) {
    assert.throws(() => message(id), undefined, `${id} is retired`);
  }

  // The number goes as the server takes it; no country code is guessed.
  assert.equal(phoneE164('+1 (415) 555-0123'), '+14155550123');
  assert.equal(phoneE164('+44 20 7946 0958'), '+442079460958');
  assert.equal(phoneE164('+1.415.555.0123'), '+14155550123');
  assert.equal(phoneE164('4155550123'), null);
  assert.equal(phoneE164('+0 415'), null);
  assert.equal(phoneE164(''), null);
});

test('the sheet\'s phone steps: the number, the code, then the name or the username on the phone\'s own route', () => {
  const src = read(SHEET);
  assert.match(src, /const firstStep: OpeningStep = hasChooseStep\(\{ providers: providers\.length, phone: phoneOffered \}\) \? 'choose' : 'email';/);
  // "Already on Homeroom? Sign in": the email way, which leads on to the
  // password, whatever is set up (tests/invite-join-sheet.test.js).
  assert.match(src, /data-sign-in-sheet-to-email=""\s+onClick=\{\(e\) => \{ e\.preventDefault\(\); onTake\('sign-in'\); \}\}/,
    'the email way, which leads on to the password, whatever is set up');
  // The number alone is read and sent.
  assert.match(src, /const submitPhoneStep = useCallback\(async \(\) => \{\s+setError\(null\);\s+const read = await readPhone\(phoneField\.current\);\s+if \(!read\.ok\) \{ setError\(read\.error\); return; \}\s+void requestPhoneCode\(read\.e164\);\s+\}, \[requestPhoneCode\]\);/);
  assert.match(src, /const \{ res, data \} = await postPhoneCodeRequest\('\/api\/auth\/phone\/request', value\);/);
  // The token and the body are the shared helper's (./recaptcha.ts), which
  // also earns the Firebase backup's check when the server asks for one.
  const helper = read('frontend/src/features/auth/recaptcha.ts');
  assert.match(helper, /const first = await send\(await phoneRecaptchaToken\(\)\);/);
  assert.match(helper, /body: JSON\.stringify\(\{ phoneNumber, backup: true, \.\.\.\(recaptchaToken \? \{ recaptchaToken \} : \{\}\) \}\)/);
  const verify = src.slice(src.indexOf('const verifyPhone = useCallback'), src.indexOf('const finishAccount = useCallback'));
  assert.match(verify, /fetchSessionMint\('\/api\/auth\/phone\/verify'/);
  // The code goes alone: no name with it, and no news choice. Both are the last step's.
  assert.match(verify, /body: JSON\.stringify\(\{\s+sessionInfo: phoneSession\.current,\s+code,\s+\.\.\.\(followInvite \? \{ followInvite: true \} : \{\}\),\s+\}\),/);
  assert.doesNotMatch(verify, /\bname\b(?!:)[^\n]*phoneName|marketingSms|marketingEmail/);
  assert.match(verify, /if \(data\.next === 'signed-in'\) \{\s+await finish\(data\.created === true \? 'new' : 'existing'\);/);
  // A new account: the name step when this is a private community's Join
  // AND the server says it will take a name; the username step otherwise.
  assert.match(verify, /setUsernameVia\('phone'\);[\s\S]*?if \(askName && data\.askName === true\) \{\s+setNameVia\('phone'\);\s+setSuggestedName\(''\);\s+setNameFrom\(null\);\s+setStep\('name'\);\s+return;\s+\}\s+setStep\('username'\);/);
  assert.match(src, /fetchSessionMint\(usernameVia === 'phone' \? '\/api\/auth\/phone\/finish' : '\/api\/auth\/oauth\/finish'/);
  // The code step: what it is, where the code went, and one way to get another.
  assert.match(src, /t\('auth:signInSheet\.phoneCode\.title'\)/);
  assert.equal(message('auth:signInSheet.phoneCode.title'), 'Enter the code we texted');
  assert.match(src, /<RichMessage id="auth:signInSheet\.phoneCode\.sentTo" values=\{\{ phone: phoneShown \|\| phoneNumber \}\}/);
  assert.equal(message('auth:signInSheet.phoneCode.sentTo', { phone: '(415) 555-0182' }), 'We sent a 6-digit code to <0>(415) 555-0182</0>.');
  assert.throws(() => message('auth:signInSheet.phoneCode.lead'), undefined, 'the last-four-digits line is retired');
  // The number is written as its country writes it, from the rules the
  // phone field loaded; until they answer, as it was sent.
  assert.match(src, /setPhoneShown\(phoneNumber\);\s+if \(!phoneNumber\) return undefined;\s+let live = true;\s+void import\('\.\/phone-numbers'\)\.then\(\(n\) => \{ if \(live\) setPhoneShown\(n\.nationalFormat\(phoneNumber\)\); \}\)\.catch\(\(\) => \{\}\);/);
  const numbers = loadTsx('frontend/src/features/auth/phone-numbers.ts');
  assert.equal(numbers.nationalFormat('+14155550182'), '(415) 555-0182');
  assert.equal(numbers.nationalFormat('+442079460958'), '020 7946 0958');
  assert.equal(numbers.nationalFormat('not a number'), 'not a number');
  const { SignInSheet } = loadTsx(SHEET);
  const code = renderToHtml(createElement(SignInSheet, {
    open: true, title: 'Join Best brunch spots', from: 'invite', followInvite: true, phone: true,
    providers: ['apple', 'google'], route: at('phone-code'), onClose() {}, primaryClass: 'pill',
  }));
  assert.match(code, /<button type="button" data-sign-in-sheet-back="phone" aria-label="Back"[^>]*>.*?<\/button><h2 id="sign-in-sheet-title"[^>]*>Enter the code we texted<\/h2>/, 'back to the number, to fix it');
  assert.match(code, /<form class="mt-1 flex flex-col gap-3"><p data-sign-in-sheet-phone-sent-to="" class="text-\[15px\] leading-snug text-zinc-500 dark:text-zinc-400">We sent a 6-digit code to (<!-- -->)?<strong class="whitespace-nowrap font-semibold text-zinc-900 dark:text-zinc-100"><\/strong>(<!-- -->)?\.<\/p>/);
  assert.match(code, /<label for="sign-in-sheet-phone-code" class="sr-only">Code<\/label>/);
  assert.equal((code.match(/<span class="flex h-14 items-center justify-center rounded-xl/g) || []).length, 6, 'six boxes');
  assert.match(code, /<button type="submit"[^>]*>Continue<\/button><div class="flex justify-center"><button type="button" data-sign-in-sheet-phone-resend=""[^>]*>Send it again<\/button><\/div><\/form>/);
  assert.equal(message('auth:signInSheet.phoneCode.resend'), 'Send it again');
  assert.equal(message('auth:signInSheet.phoneCode.resendIn', { count: 59 }), 'Send it again in 59s');
  assert.equal(message('auth:signInSheet.phoneCode.resendIn', { count: 1 }), 'Send it again in 1s');
  assert.match(src, /\{waitLeft > 0 \? t\('auth:signInSheet\.phoneCode\.resendIn', \{ count: waitLeft \}\) : t\('auth:signInSheet\.phoneCode\.resend'\)\}/);
  // "Use another number" is the back disc now.
  assert.doesNotMatch(code, /Use another number|data-sign-in-sheet-phone-change/);
  assert.throws(() => message('auth:signInSheet.phoneCode.changeNumber'), undefined);
  // No line under the code about phones filling it in (Evan, 20 Oct 2026):
  // it does, or it does not.
  assert.doesNotMatch(src, /phoneCode\.autofill/);
  // The landing hands the offer to the invite's sheet only.
  const landing = read('frontend/src/features/auth/landing.tsx');
  assert.match(landing, /const phoneSignIn = waitlistPayload\?\.phone_sign_in === true;/);
  assert.equal((landing.match(/phone=\{phoneSignIn\}/g) || []).length, 1);
  assert.ok(landing.indexOf('phone={phoneSignIn}') < landing.indexOf('{storyOn ? (\n        <SignInSheet'));
  assert.match(read('frontend/src/features/auth/waitlist-shared.tsx'), /phone_sign_in\?: boolean;/);
});

test('the name comes last: "What should people call you?", with Homeroom news as a switch that starts off', () => {
  const { SignInSheet, stepSaysTerms, backStep } = loadTsx(SHEET);
  const render = (props) => renderToHtml(createElement(SignInSheet, {
    open: true, title: 'Join Riverside Run Club', from: 'invite', followInvite: true, phone: true,
    providers: ['apple', 'google'], community: 'Riverside Run Club', route: at('name'), onClose() {}, primaryClass: 'pill', ...props,
  }));
  const html = render({});
  assert.match(html, /data-sign-in-sheet="name"/);
  // Its own title, no way back (the account is made), and the close.
  assert.match(html, /<div class="mt-3 flex items-center gap-3"><h2 id="sign-in-sheet-title"[^>]*>What should people call you\?<\/h2><button type="button" aria-label="Close"/);
  assert.equal(backStep('name', 'choose'), null);
  // Who sees the name, by the community's own name.
  assert.match(html, /<p class="mt-1 text-\[15px\] leading-snug text-zinc-500 dark:text-zinc-400">Only people in Riverside Run Club see your name\.<\/p><form class="mt-5 flex flex-col gap-3">/);
  assert.match(render({ community: '' }), /<p class="mt-1 text-\[15px\][^>]*>Only people in the community you are joining see your name\.<\/p>/);
  // One field, empty until the person or the provider fills it.
  assert.match(html, /<label for="sign-in-sheet-name"[^>]*>Your name<\/label><input id="sign-in-sheet-name" type="text" autoComplete="name" enterKeyHint="go" maxLength="40"[^>]*value=""\/>/);
  // Homeroom news: the sentence the wording version records, its note, and
  // the platform's switch at the end of the row, OFF.
  assert.match(html, /<div data-signup-opt-in="sms" class="rounded-2xl bg-white px-4 py-3 shadow-\[inset_0_0_0_1px_var\(--app-sheet-line\)\] dark:bg-zinc-900 flex items-start gap-3"><label for="sign-in-sheet-news-text" class="min-w-0 flex-1 cursor-pointer"><span class="block text-\[15px\] font-\[650\] leading-snug text-zinc-900 dark:text-zinc-100">Text me Homeroom news<\/span><span id="sign-in-sheet-news-text-note"[^>]*>Message frequency varies\. Message and data rates may apply\. Reply STOP to unsubscribe, HELP for help\. Not required to use Homeroom\.<\/span><\/label><input id="sign-in-sheet-news-text" aria-describedby="sign-in-sheet-news-text-note" type="checkbox" class="un-switch"\/><\/div>/);
  assert.doesNotMatch(html, /checked=""/, 'consent is given, never pre-set');
  assert.doesNotMatch(html, /Keep in touch/, 'a switch row, not the boxed card');
  // One button finishes, and says what it does: the sheet's own title.
  assert.match(html, /<button type="submit" class="pill disabled:opacity-60">Join Riverside Run Club<\/button><p data-sign-in-sheet-name-settings="" class="text-center text-\[13px\] text-zinc-500 dark:text-zinc-400">You can change both later in Settings\.<\/p><\/form><\/div><\/div>$/);
  // The terms were agreed to on the way in; this step makes no account.
  assert.equal(stepSaysTerms('name'), false);
  assert.doesNotMatch(html, /By continuing|reCAPTCHA|data-sign-in-sheet-back|sign-in-sheet-provider-username|Pick a username|<input[^>]*type="password"/);
  assert.equal((html.match(/<input/g) || []).length, 2, 'the name and the switch');
  // The old line over the name ("…You will be asked to make a username
  // before using public apps.") went with the phone step's name field.
  assert.doesNotMatch(read(SHEET), /data-sign-in-sheet-name-note/);
  assert.doesNotMatch(html, /—/);

  const src = read(SHEET);
  // By email, Apple or Google the news is by email, the same row.
  const form = src.slice(src.indexOf("{step === 'name' ? ("), src.indexOf("{step === 'username' ? ("));
  assert.match(form, /\{nameVia === 'phone' \? \(\s+<SignupOptInSwitch id="sign-in-sheet-news-text" kind="sms" checked=\{newsByText\} onChange=\{setNewsByText\} \/>\s+\) : \(\s+<SignupOptInSwitch id="sign-in-sheet-news-email" kind="email" checked=\{newsByEmail\} onChange=\{setNewsByEmail\} \/>\s+\)\}/);
  // After Apple or Google the field starts from the provider's name, and says so.
  assert.match(form, /\{nameFrom \? t\('auth:signInSheet\.name\.labelFrom', \{ provider: PROVIDER_LABEL\[nameFrom\] \}\) : t\('auth:signInSheet\.name\.label'\)\}/);
  assert.match(form, /<input ref=\{nameField\} id="sign-in-sheet-name" type="text" autoComplete="name" enterKeyHint="go" maxLength=\{PHONE_NAME_MAX\} defaultValue=\{suggestedName\} className=\{INPUT\} \/>/);
  assert.equal(message('auth:signInSheet.name.labelFrom', { provider: 'Google' }), 'Your name · from your Google account');
  assert.equal(message('auth:signInSheet.name.title'), 'What should people call you?');
  assert.equal(message('auth:signInSheet.name.settingsNote'), 'You can change both later in Settings.');
  assert.match(form, /\{busy \? <><FinishingSpinner \/>\{t\('auth:signInSheet\.name\.finishing'\)\}<\/> : title\}/);

  // The finish: the name, to the route of the way the account was made,
  // with the news choice only when the switch is on, and only ever `true`.
  const finishName = src.slice(src.indexOf('const finishName = useCallback'), src.indexOf('if (!open) return null;'));
  assert.match(finishName, /const name = \(nameField\.current\?\.value \|\| ''\)\.replace\(\/\\s\+\/g, ' '\)\.trim\(\);\s+if \(!name\) \{ setError\(translate\('auth:signInSheet\.name\.missing'\)\);/);
  assert.equal(message('auth:signInSheet.name.missing'), 'Enter your name.');
  assert.match(finishName, /if \(name\.length > PHONE_NAME_MAX\) \{ setError\(translate\('auth:signInSheet\.name\.tooLong', \{ count: PHONE_NAME_MAX \}\)\); return; \}/);
  assert.match(finishName, /const url = nameVia === 'phone' \? '\/api\/auth\/phone\/finish'\s+: nameVia === 'email' \? '\/api\/auth\/otp\/set-password' : '\/api\/auth\/oauth\/finish';\s+const res = await fetchSessionMint\(url, \{/);
  assert.match(finishName, /body: JSON\.stringify\(\{\s+name,\s+\.\.\.\(nameVia === 'phone' && newsByText \? \{ marketingSms: true \} : \{\}\),\s+\.\.\.\(nameVia !== 'phone' && newsByEmail \? \{ marketingEmail: true \} : \{\}\),\s+\}\),/);
  assert.doesNotMatch(finishName, /username:|marketing(Sms|Email): (false|news)/);
  // Refused as a username (the server would not take a name after all): the
  // step that chooses one, with the server's sentence.
  assert.match(finishName, /if \(data\.field === 'username'\) \{\s+setError\(errorText\(data\) \|\| translate\('auth:signInSheet\.username\.refused'\)\);\s+if \(nameVia === 'email'\) \{ setNeedsUsername\(true\); setStep\('account'\); return; \}\s+setUsernameVia\(nameVia === 'phone' \? 'phone' : 'oauth'\);\s+setStep\('username'\);\s+return;\s+\}/);
  assert.match(finishName, /await finish\('new'\);/);

  // Each way in reaches it the same way: this sheet is a private
  // community's Join (`askName`) and the server says a name will do.
  assert.match(src, /if \(askName && data\.askName === true && data\.needsUsername === true\) \{/, 'the email code');
  assert.match(src, /if \(askName && outcome\.askName\) \{\s+setNameVia\('oauth'\);\s+setSuggestedName\(outcome\.suggestedName\);\s+setNameFrom\(outcome\.suggestedName \? provider : null\);\s+setStep\('name'\);/, 'Apple and Google inside the app');
  // Back from Apple's or Google's page: the name step at once, then what
  // the server says of this account, read by its HttpOnly continuation.
  assert.match(src, /const afterProvider: Step = firstStepRef\.current\.askName \? 'name' : 'username';/);
  assert.match(src, /setStep\(resume === 'username' \? afterProvider\s+: resume === 'error-password_required' \? 'password'/);
  assert.match(src, /if \(!open \|\| resume !== 'username' \|\| !firstStepRef\.current\.askName\) return undefined;\s+let live = true;\s+void pendingLastStep\(\)\.then\(\(last\) => \{\s+if \(!live \|\| !last\) return;\s+if \(!last\.askName\) \{ setStep\(\(current\) => \(current === 'name' \? 'username' : current\)\); return; \}\s+setSuggestedName\(last\.suggestedName\);\s+setNameFrom\(last\.suggestedName \? last\.provider : null\);/);
  assert.match(src, /const res = await fetch\('\/api\/auth\/oauth\/pending', \{ credentials: 'same-origin' \}\);/);
  // The landing names the community for the step's line.
  const landing = read('frontend/src/features/auth/landing.tsx');
  assert.match(landing, /askName=\{!invite!\.project!\.public\}\s+community=\{invite!\.project!\.name\}/);
});

test('one tap on a step\'s main button submits with the keyboard up (#4214)', () => {
  // iPhone Safari: the press blurred the field, the sheet rode down with the
  // keys before the click, and the click landed on nothing. The main buttons
  // keep the field focused through the press, as the composers' Send does.
  const { HOLD_FIELD_FOCUS, SignInSheet } = loadTsx(SHEET);
  let prevented = 0;
  HOLD_FIELD_FOCUS.onMouseDown({ preventDefault() { prevented += 1; } });
  assert.equal(prevented, 1, 'the press moves no focus');
  assert.deepEqual(Object.keys(HOLD_FIELD_FOCUS), ['onMouseDown'], 'only the mousedown: a pointerdown or touch default still taps');
  const src = read(SHEET);
  const submits = src.match(/<button type="submit"[^>]*>/g) || [];
  assert.ok(submits.length >= 8, 'every step has its main button, the name step included');
  for (const tag of submits) assert.match(tag, /\{\.\.\.HOLD_FIELD_FOCUS\}/, tag);
  const html = renderToHtml(createElement(SignInSheet, {
    open: true, title: 'Join Best brunch spots', intro: '', from: 'invite', followInvite: true,
    phone: true, route: at('phone'), onClose() {}, primaryClass: 'pill',
  }));
  assert.match(html, /<button type="submit"[^>]*>Text me a code<\/button>/);
  // Google's notice is in the fine print on both steps that run reCAPTCHA
  // (the code step's "Send it again" asks again), and on no other.
  assert.match(src, /<TermsNotice className="mt-3" recaptcha=\{recaptchaInUse \? RECAPTCHA_LINE : null\} \/>/);
  assert.match(src, /const recaptchaInUse = useRecaptchaLine\(step === 'phone' \|\| step === 'phone-code'\);/);
  const email = renderToHtml(createElement(SignInSheet, {
    open: true, title: 'Join Best brunch spots', intro: 'x', from: 'invite', onClose() {}, primaryClass: 'pill',
  }));
  // An invite's email step only makes an account, so it says the terms (#5257).
  assert.match(email, /By continuing, you agree to Homeroom/);
  assert.doesNotMatch(email, /reCAPTCHA|policies\.google\.com/);
});

test('Google\'s script loads only for a phone code, never with the shell', () => {
  const src = read('frontend/src/features/auth/recaptcha.ts');
  assert.match(src, /const SCRIPT_SRC = 'https:\/\/www\.google\.com\/recaptcha\/api\.js\?render=explicit';/);
  assert.match(src, /fetch\('\/api\/auth\/phone\/recaptcha'/);
  assert.match(src, /size: 'invisible',\s+badge: 'inline',/);
  // The site key is read first: no key (Brevo sends the texts, #5840) means
  // no token and no Google script fetched at all.
  assert.match(src, /const siteKey = key \|\| await readSiteKey\(\);\s+if \(!siteKey\) return null;\s+const g = await loadScript\(\);/);
  assert.match(src, /export function phoneRecaptchaInUse\(\): Promise<boolean> \{/);
  assert.doesNotMatch(src, /Both start at once/);
  assert.doesNotMatch(read('frontend/src/head.html'), /recaptcha/i);
  // Only the phone screens reach for it: the sheet and the waiting room's card.
  const users = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (/\.(tsx?|jsx?)$/.test(entry.name) && /from '\.\/recaptcha'|features\/auth\/recaptcha/.test(read(rel))) users.push(rel);
    }
  };
  walk('frontend/src');
  assert.deepEqual(users.sort(), [
    path.join('frontend/src/features/auth/add-phone.tsx'),
    path.join('frontend/src/features/auth/sign-in-sheet.tsx'),
  ]);
});

test('a new phone account gives a name: verify finishes it, with a provisional handle picked from the name', () => {
  const { handlesFromName } = require('../src/services/usernames');
  assert.deepEqual(handlesFromName('Lina Park', 1), ['lina_park']);
  assert.deepEqual(handlesFromName('José Álvarez', 1), ['jose_alvarez']);
  assert.match(handlesFromName('Lina', 2)[1], /^lina_[0-9]{3,4}$/, 'then digits, for when it is taken');
  assert.deepEqual(handlesFromName('Al', 1), ['al_member'], 'too short alone');
  assert.deepEqual(handlesFromName('李小龙', 1), ['member'], 'nothing foldable');
  assert.match(handlesFromName('Homeroom Fan', 1)[0], /^member_[0-9]{3,4}$/, 'never a reserved prefix');
  for (const h of handlesFromName('O\'Brien-Smith the Third of Many Names', 4)) assert.match(h, /^[a-z0-9_]{3,32}$/);
  assert.equal(phoneAuth.cleanName('  Lina   Park '), 'Lina Park');
  assert.equal(phoneAuth.cleanName(''), null);
  assert.equal(phoneAuth.cleanName('x'.repeat(41)), null, 'the profile\'s 40');
  assert.equal(phoneAuth.cleanName('a\u0007b'), null);
  const routes = read('src/routes/phone-auth.js');
  const verify = routes.slice(routes.indexOf("router.post('/api/auth/phone/verify'"), routes.indexOf("router.post('/api/auth/phone/finish'"));
  assert.match(verify, /const name = result\.next === 'username' && !invite\?\.public\s+\? phoneAuth\.cleanName\(req\.body\?\.name\) : null;/);
  assert.match(verify, /phoneAuth\.finishWithName\(pool, \{ signupToken: result\.signupToken, name, createSession: mintSession \}\)/);
  assert.ok(verify.indexOf('finishWithName') > verify.indexOf('redeemCarried'), 'the link is followed by the account first');
  assert.ok(verify.indexOf('finishWithName') < verify.indexOf("privateCookie(res, 'hr_phone_signup'"), 'before any username step');
});

test('the name asked last: each finish route takes it through one function, and only for a private invite\'s account', () => {
  const usernames = require('../src/services/usernames');
  // One cleaner and one length, wherever the name arrives.
  assert.equal(phoneAuth.cleanName, usernames.cleanName);
  assert.equal(phoneAuth.MAX_NAME, usernames.MAX_NAME);
  assert.equal(usernames.MAX_NAME, 40);
  assert.equal(loadTsx(SHEET).PHONE_NAME_MAX, usernames.MAX_NAME, 'the field stops where the server does');
  assert.equal(usernames.cleanName(42), null);
  assert.equal(usernames.cleanName(undefined), null);

  // The shared part: try each handle made from the name, skip a taken one,
  // then mark the handle provisional and keep the name. Written once.
  const svc = read('src/services/usernames.js');
  const shared = svc.slice(svc.indexOf('async function finishWithName('), svc.indexOf('async function finishInvitedWithName('));
  assert.match(shared, /for \(const handle of handlesFromName\(name\)\) \{\s+let done;\s+try \{\s+done = await complete\(handle\);\s+\} catch \(error\) \{\s+if \(taken\(error\)\) continue;\s+throw error;\s+\}/);
  assert.match(shared, /SET display_name = CASE WHEN display_name IS NULL OR display_name = '' THEN \$2 ELSE display_name END,\s+username_provisional_since = NOW\(\),\s+updated_at = NOW\(\)\s+WHERE id = \$1/);
  const writers = ['src/services/usernames.js', 'src/services/firebase-phone-auth.js', 'src/services/sign-in-providers.js', 'src/services/email-signup.js',
    'src/routes/phone-auth.js', 'src/routes/sign-in-providers.js', 'src/routes/auth.js']
    .filter((file) => /username_provisional_since = NOW\(\)/.test(read(file)));
  assert.deepEqual(writers, ['src/services/usernames.js'], 'no second copy of the write');
  // The mark: the link's own redemption, to a community that is not public.
  // Read on the server for the continuation's account, never sent by a client.
  const mark = svc.slice(svc.indexOf('async function invitedPrivately('), svc.indexOf('async function finishWithName('));
  assert.match(mark, /FROM community_invite_redemptions x\s+JOIN community_invites i ON i\.id = x\.invite_id\s+JOIN apps a ON a\.id = i\.app_id\s+WHERE x\.user_id = \$1\s+AND x\.status IN \('joined', 'queued'\)\s+AND a\.view_visibility <> 'public'/);
  assert.match(svc, /async function finishInvitedWithName\(pool, \{ userId, name, complete, taken \}\) \{\s+if \(!name \|\| !await invitedPrivately\(pool, userId\)\) return null;\s+return finishWithName\(pool, \{ name, complete, taken \}\);\s+\}/);

  // The phone's legacy path (a name sent WITH the code) is the same function.
  const phone = read('src/services/firebase-phone-auth.js');
  assert.match(phone, /async function finishWithName\(pool, \{ signupToken, name, createSession \}\) \{[\s\S]*?return usernames\.finishWithName\(pool, \{\s+name,\s+complete: \(handle\) => providers\.completeUsername\(pool, \{ signupToken, username: handle, createSession \}\),\s+taken: providers\.handleRefused,\s+\}\);\s+\}/);
  // Phone, and Apple and Google: the continuation names the account, the
  // account must still owe its handle, and the mark decides.
  const providers = read('src/services/sign-in-providers.js');
  assert.match(providers, /WHERE s\.token_hash = \$1 AND s\.expires_at > NOW\(\) AND u\.needs_username_choice = TRUE/);
  assert.match(providers, /async function completeName\(pool, \{ signupToken, name, createSession \}\) \{\s+const pending = name \? await pendingSignup\(pool, signupToken\) : null;\s+if \(!pending\) return null;\s+return usernames\.finishInvitedWithName\(pool, \{\s+userId: pending\.userId,\s+name,\s+complete: \(handle\) => completeUsername\(pool, \{ signupToken, username: handle, createSession \}\),\s+taken: handleRefused,/);
  // The email code's.
  const email = read('src/services/email-signup.js');
  assert.match(email, /async function completeName\(pool, \{ signupToken, name, password = null, createSession \}\) \{\s+const userId = name \? await pendingUsernameChoice\(pool, signupToken\) : null;\s+if \(!userId\) return null;\s+return usernames\.finishInvitedWithName\(pool, \{\s+userId,\s+name,\s+complete: \(handle\) => completePassword\(pool, \{ signupToken, password, username: handle, createSession \}\),/);

  // The three routes: a username wins; else the name, cleaned; else, and for
  // a name that is not taken, the username path with nothing in it, whose
  // refusal is the one a missing username always got.
  const NAMED = (svcName, extra) => new RegExp(
    `const named = username \\? null : await ${svcName}\\.completeName\\(pool, \\{\\s+signupToken, name: usernames\\.cleanName\\(req\\.body\\?\\.name\\), ${extra}\\s+\\}\\);\\s+const (done|completed) = named \\|\\| await ${svcName}\\.(completeUsername|completePassword)\\(pool, \\{`);
  const phoneRoutes = read('src/routes/phone-auth.js');
  assert.match(phoneRoutes.slice(phoneRoutes.indexOf("router.post('/api/auth/phone/finish'")), NAMED('providers', 'createSession: mintSession,'));
  const oauthRoutes = read('src/routes/sign-in-providers.js');
  assert.match(oauthRoutes.slice(oauthRoutes.indexOf("router.post('/api/auth/oauth/finish'")), NAMED('providers', 'createSession: mintSession,'));
  const authRoutes = read('src/routes/auth.js');
  assert.match(authRoutes.slice(authRoutes.indexOf("router.post('/api/auth/otp/set-password'")), NAMED('emailSignup', 'password, createSession,'));
  // The news choice is recorded by the same line as before, for the account just finished.
  for (const [routes, who] of [[phoneRoutes, 'done'], [oauthRoutes, 'done'], [authRoutes, 'completed']]) {
    assert.match(routes, new RegExp(`await contactPreferences\\.recordSignupChoices\\(pool, ${who}\\.user\\.id,\\s+contactPreferences\\.signupChoicesFrom\\(req\\.body\\), log\\);`));
  }
  // What each verify answer says, so the sheet asks the step the server will take.
  assert.match(phoneRoutes, /next: 'username',\s+created: !!result\.created,\s+askName: await usernames\.invitedPrivately\(pool, result\.userId\),/);
  assert.match(oauthRoutes, /async function lastStep\(userId, providerName\) \{\s+const askName = await usernames\.invitedPrivately\(pool, userId\);\s+return \{ askName, suggestedName: askName \? usernames\.cleanName\(providerName\) : null \};\s+\}/);
  assert.match(oauthRoutes, /return res\.json\(\{ next: 'username', created: result\.created, \.\.\.\(await lastStep\(result\.userId, claims\.name\)\) \}\);/);
  // The provider's name rides an HttpOnly cookie beside the continuation,
  // never the URL, and goes when the continuation does.
  assert.match(oauthRoutes, /const providerName = usernames\.cleanName\(claims\.name\);\s+if \(providerName\) privateCookie\(res, NAME_COOKIE, providerName, providers\.SIGNUP_TTL_MS\);\s+else clearPrivateCookie\(res, NAME_COOKIE\);/);
  assert.match(oauthRoutes, /router\.get\('\/api\/auth\/oauth\/pending', otpVerifyLimiter, async \(req, res\) => \{\s+res\.set\('Cache-Control', 'no-store'\);/);
  assert.match(oauthRoutes, /if \(!pending\) return res\.status\(401\)\.json\(\{ error: 'Your sign-in expired\. Start again\.', code: 'invalid_signup_session' \}\);/);
});

test('a signed-in account adds a phone through routes the waiting room can reach', async () => {
  const routes = read('src/routes/phone-auth.js');
  // Limiters first, then the same-origin check (tests/same-site-browser.test.js).
  // A test number skips the text buckets (tests/phone-test-numbers.test.js).
  assert.match(routes, /router\.post\(\s+'\/api\/auth\/phone-link\/request',\s+requireOffered,\s+unlessTestNumber\(phoneOtpRequestLimiter\),\s+unlessTestNumber\(phoneOtpRequestPhoneLimiter\),\s+sameOriginBrowserOnly,\s+signedIn,/);
  assert.match(routes, /router\.post\(\s+'\/api\/auth\/phone-link\/verify',\s+requireOffered,\s+phoneVerifyLimiter,\s+sameOriginBrowserOnly,\s+signedIn,/);
  assert.match(routes, /const linked = await phoneAuth\.linkPhone\(pool, claims, req\.user\.id\);\s+const joined = await communityInvites\.joinQueued\(pool, req\.user\.id\);/);
  // Under /api/auth/, which the platform-access gate leaves open to a waiting
  // account, and outside the pre-login /api/auth/phone/, so the session is read.
  const auth = read('src/middleware/auth.js');
  assert.match(auth, /const GATE_OPEN_PATHS = \[[\s\S]*?'\/api\/auth\/',/);
  assert.equal('/api/auth/phone-link/verify'.startsWith('/api/auth/phone/'), false);
  // Signed out, with the offer off, it answers its own gate.
  const { authMiddleware } = require('../src/middleware/auth');
  const { phoneAuthRoutes } = require('../src/routes/phone-auth');
  const app = express();
  app.use(express.json());
  app.use(authMiddleware({ databaseUrl: 'postgres://nobody@127.0.0.1:1/none' }));
  app.use(phoneAuthRoutes({ firebasePhoneAuthEnabled: false }));
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/api/auth/phone-link/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401, 'no session: the session middleware answers, not the phone route');
  });
});

test('the waiting room: a queued group can be joined now by adding a phone, and lands in its app', () => {
  const { AddPhoneCard } = loadTsx('frontend/src/features/auth/add-phone.tsx');
  const card = renderToHtml(createElement(AddPhoneCard, { groups: ['Best brunch spots'], onJoined() {} }));
  assert.match(card, /data-add-phone="phone"/);
  assert.match(card, />Join Best brunch spots now</);
  assert.match(card, /Add your phone number and you’re in, no waiting\. The group sees your name, never your number\./);
  assert.match(card, /<label for="add-phone-number"[^>]*>Phone number<\/label>/);
  assert.match(card, />Text me a code</);
  assert.match(card, /data-sign-in-sheet-recaptcha=""[^>]*>Protected by reCAPTCHA · Google (<!-- -->)?<a href="https:\/\/policies\.google\.com\/privacy"[^>]*>Privacy<\/a>(<!-- -->)? · (<!-- -->)?<a href="https:\/\/policies\.google\.com\/terms"[^>]*>Terms<\/a><\/p>/);
  assert.doesNotMatch(card, /This is protected by reCAPTCHA|Privacy Policy|Terms of Service/);
  assert.doesNotMatch(card, /—/);
  const two = renderToHtml(createElement(AddPhoneCard, { groups: ['A', 'B'], onJoined() {} }));
  assert.match(two, />Join them now</);
  const src = read('frontend/src/features/auth/add-phone.tsx');
  // The phone and code forms share a slot: each is keyed, or React reuses the
  // number's <input> as the Code field and the number shows up in it (#4143).
  assert.match(src, /<form key="phone" /);
  assert.match(src, /<form key="code" /);
  assert.match(src, /postPhoneCodeRequest\('\/api\/auth\/phone-link\/request', value\)/);
  assert.match(src, /fetch\('\/api\/auth\/phone-link\/verify'/);
  const waiting = read('frontend/src/features/auth/waiting.tsx');
  assert.match(waiting, /setPhoneOffered\(options\?\.phone_sign_in === true\);/);
  assert.match(waiting, /\{phoneOffered && queued\.length \? \(\s+<AddPhoneCard groups=\{queued\.map\(\(q\) => q\.name\)\} onJoined=\{onJoined\} \/>/);
  assert.match(waiting, /if \(host && joined\[0\]\?\.slug\) host\._pendingHash = `\/app\/\$\{joined\[0\]\.slug\}`;\s+void check\(\);/);
  // deepLinkUrl takes that app path as it is.
  assert.match(read('public/js/auth-screens.js'), /if \(value\.startsWith\('\/app\/'\)\) return value;/);
});

test('the waiting room joins what it was queued on when the account may now, and lands in the first app', () => {
  // 28 Oct 2026: somebody who signed up by email from an invite waited here
  // with "Join Ear Trainer now" while a phone was the only way in. A
  // confirmed address lets them in now, without a reload of anything else.
  const waiting = read('frontend/src/features/auth/waiting.tsx');
  assert.match(waiting, /fetch\('\/api\/invite-links\/queued\/join', \{ method: 'POST', credentials: 'same-origin' \}\)/);
  // On show: follow the page's own link, then join, and only list what is
  // left when nothing joined (no flash of the card before the app opens).
  const follow = waiting.slice(waiting.indexOf('const followAndList = useCallback('));
  assert.match(follow, /const joined = await joinQueued\(\);\s+if \(joined\.length\) \{\s+onJoined\(joined\);\s+return;\s+\}\s+await listQueued\(\);/);
  // A pasted link that joins lands in its app too.
  const paste = waiting.slice(waiting.indexOf('const joinWithLink = useCallback('));
  assert.match(paste, /if \(body\?\.status === 'joined' && typeof body\.slug === 'string'\) \{\s+onJoined\(\[\{ slug: body\.slug, name: [^\n]+ \}\]\);\s+return;\s+\}/);
  // Under a path the platform-access gate leaves open to a waiting account,
  // and held to the page itself like every other invite write.
  assert.ok('/api/invite-links/queued/join'.startsWith('/api/invite-links/queued'));
  assert.match(read('src/middleware/auth.js'), /const GATE_OPEN_PATHS = \[[\s\S]*?'\/api\/invite-links\/queued',/);
  assert.match(read('src/routes/community-invites.js'),
    /router\.post\('\/api\/invite-links\/queued\/join', drainGuard, inviteRedeemLimiter, sameOriginBrowserOnly, async \(req, res\) => \{\s+if \(!req\.user\) return res\.status\(401\)/);
});

test('a provisional handle: private groups see it, public places ask for a username first', () => {
  // A public community's invite asks no name: it opens on the same ways in,
  // its phone step is the same number, and the username step follows the code.
  const { SignInSheet } = loadTsx(SHEET);
  const publicJoin = (props) => renderToHtml(createElement(SignInSheet, {
    open: true, title: 'Join Open garden', intro: '',
    from: 'invite', followInvite: true, phone: true, askName: false, onClose() {}, primaryClass: 'pill', ...props,
  }));
  assert.match(publicJoin({}), /data-sign-in-sheet="choose"/);
  const pub = publicJoin({ route: at('phone') });
  assert.match(pub, /<label for="sign-in-sheet-phone"/);
  assert.doesNotMatch(pub, /sign-in-sheet-name|Your name/);
  assert.doesNotMatch(pub, /Nobody sees your number/);
  // Its last step is "Pick a username", with the news as the boxed choice it was.
  const pickHandle = publicJoin({ route: at('username') });
  assert.match(pickHandle, /<h2 id="sign-in-sheet-title"[^>]*>Pick a username<\/h2>/);
  assert.match(pickHandle, /<label for="sign-in-sheet-provider-username"/);
  assert.match(pickHandle, /data-signup-opt-in="[a-z]+" role="group"/);
  assert.doesNotMatch(pickHandle, /What should people call you|sign-in-sheet-name|un-switch/);
  // The sheet never asks a name unless BOTH hold: the landing says the
  // invite is to a private community, and the server says it will take one.
  const sheetSrc = read(SHEET);
  const asks = sheetSrc.match(/setStep\('name'\)/g) || [];
  assert.equal(asks.length, 3, 'the phone code, the email code, Apple or Google in the app');
  for (const guard of [/if \(askName && data\.askName === true\) \{/, /if \(askName && data\.askName === true && data\.needsUsername === true\) \{/, /if \(askName && outcome\.askName\) \{/]) {
    assert.match(sheetSrc, guard);
  }
  const landing = read('frontend/src/features/auth/landing.tsx');
  assert.match(landing, /askName=\{!invite!\.project!\.public\}/);
  assert.doesNotMatch(landing, /\bintro=/, 'no line under the title, the phone join included');
  assert.doesNotMatch(landing, /No app, no password/);
  assert.match(read('src/routes/phone-auth.js'), /const name = result\.next === 'username' && !invite\?\.public\s+\? phoneAuth\.cleanName\(req\.body\?\.name\) : null;/);
  assert.match(read('src/services/usernames.js'), /username_provisional_since = NOW\(\),/);

  // Every place a handle would go public refuses a provisional one.
  const server = read('server.js');
  assert.match(server, /if \(provisionalHandle && appRow\.view_visibility === 'public'\) \{\s+return res\.status\(409\)\.json\(usernames\.USERNAME_REQUIRED\);/);
  assert.match(read('src/services/edge-gate.js'), /if \(publicApp && user\.provisional === true\) return null;/);
  assert.match(read('src/services/edge-gate.js'), /mintIdentity\(pool, vis\.appId, identityFor, \{ publicApp: !vis\.viewPrivate, platformPreview: !isProduction/);
  assert.match(read('src/routes/apps.js'), /if \(app\.view_visibility === 'public' && await usernames\.isProvisional\(pool, req\.user\.id\)\) \{\s+return res\.status\(409\)\.json\(usernames\.USERNAME_REQUIRED\);/);
  const svc = read('src/services/community-invites.js');
  assert.match(svc, /if \(invite\.view_visibility === 'public'\s+&& await require\('\.\/usernames'\)\.isProvisional\(client, user\.id\)\) \{\s+await client\.query\('ROLLBACK'\);\s+return \{ ok: false, status: 409, reason: 'username_required' \};/);
  assert.match(read('src/routes/community-invites.js'), /if \(result\.reason === 'username_required'\) \{\s+return res\.status\(409\)\.json\(\{ \.\.\.require\('\.\.\/services\/usernames'\)\.USERNAME_REQUIRED, reason: result\.reason \}\);/);
  const { USERNAME_REQUIRED } = require('../src/services/usernames');
  assert.equal(USERNAME_REQUIRED.code, 'username_required');
  assert.match(USERNAME_REQUIRED.error, /Public places show your username, not your name\./);
  // The choice replaces it once, without a ledger row or a cooldown.
  const profile = read('src/routes/profile.js');
  assert.match(profile, /const result = provisional\s+\? await usernames\.replaceProvisionalUsername\(pool, req\.user\.id, next\)\s+: await usernames\.chooseFirstUsername\(pool, req\.user\.id, next\);/);
  assert.match(read('src/routes/auth.js'), /\(u\.username_provisional_since IS NOT NULL\) AS username_provisional,/);

  // The shell asks before a public app, and on a refused public join.
  const app = read('public/js/app.js');
  // The navigation's own options ride through the ask (#7881: a Suggest
  // link's page and menu, tests/app-launch.test.js).
  assert.match(app, /if \(App\.user\?\.usernameProvisional && !opts\?\.usernameChecked\) \{\s+return App\._navigateAfterUsername\(slug, tab, ref, subTab, opts\);/);
  assert.match(app, /if \(!\(await App\._usernameBeforePublic\(slug\)\)\) \{[\s\S]{0,200}return App\.navigateToApp\(slug, tab, ref, subTab, \{ \.\.\.\(opts \|\| \{\}\), usernameChecked: true \}\);/);
  assert.match(app, /if \(audience !== 'open'\) return true;\s+return !!\(await window\.UsernameFirstRun\?\.askForPublic\?\.\(\)\);/);
  assert.match(app, /await window\.UsernameFirstRun\.publicRetry\(redeem\)/);
  assert.match(read('frontend/src/features/home/home.js'), /const res = desired && retry \? await retry\(write\) : await write\(\);/);
  assert.match(read('frontend/src/features/dev-board/workshop/invite-offer.ts'), /if \(result\.reason === 'username_required'\) \{/);
  const gate = read('frontend/src/features/auth/username-first-run.js');
  const { message } = require('./lib/platform-i18n');
  assert.match(gate, /forPublic \? PlatformI18n\.t\('onboarding:username\.titleForPublic'\) : PlatformI18n\.t\('onboarding:username\.title'\)/);
  assert.deepEqual([message('onboarding:username.titleForPublic'), message('onboarding:username.title')], ['Pick a username', 'Choose your username']);
  assert.match(gate, /\? PlatformI18n\.t\('onboarding:username\.introForPublic'\)/);
  assert.equal(message('onboarding:username.introForPublic'), 'Public apps show this, not your name. Letters, numbers and underscores, 3 to 32 characters.');
  assert.match(gate, /PlatformI18n\.t\('onboarding:username\.notNow'\)\);/);
  assert.equal(message('onboarding:username.notNow'), 'Not now');
  assert.match(gate, /sheet = PlatformUI\.modal\(\{ contentEl: panel, dismissible: forPublic, onDismiss \}\);/);
  assert.match(gate, /if \(body\.code !== 'username_required'\) return res;/);
});
