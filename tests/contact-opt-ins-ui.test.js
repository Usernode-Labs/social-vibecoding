'use strict';

// The screens of #6044: the sign-up form's opt-in boxes, and the switch the
// Join sheet's last step asks the same thing with
// (frontend/src/features/auth/signup-opt-in.tsx), and Settings › Privacy ›
// Email & texts (frontend/src/features/settings/sections/contact-preferences.tsx).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');
const { message } = require('./lib/platform-i18n');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('a sign-up box starts unticked, with its label and the line saying it is optional', () => {
  const { SignupOptIn } = loadTsx('frontend/src/features/auth/signup-opt-in.tsx');
  for (const [kind, label, note] of [
    ['email', 'auth:signupOptIn.email', 'auth:signupOptIn.emailNote'],
    ['sms', 'auth:signupOptIn.sms', 'auth:signupOptIn.smsNote'],
  ]) {
    const html = renderToHtml(createElement(SignupOptIn, { id: `box-${kind}`, kind, checked: false, onChange() {} }));
    // The box sits in its own "Keep in touch" card (#6050), labelled by it.
    assert.ok(html.includes(message('auth:signupOptIn.title')), `${kind} card heading`);
    assert.match(html, new RegExp(`<p id="box-${kind}-title"[^>]*>${message('auth:signupOptIn.title').replace(/&/g, '&amp;')}</p>`));
    assert.match(html, new RegExp(`<div data-signup-opt-in="${kind}" role="group" aria-labelledby="box-${kind}-title"`));
    assert.match(html, /rounded-2xl bg-white px-4 py-3 shadow-\[inset_0_0_0_1px_var\(--app-sheet-line\)\]/, `${kind} card surface`);
    assert.match(html, new RegExp(`<input id="box-${kind}" type="checkbox"`));
    assert.doesNotMatch(html, /checked=""/, `${kind} arrives unticked`);
    assert.ok(html.includes(message(label)), `${kind} label`);
    assert.ok(html.includes(message(note).replace(/&/g, '&amp;')), `${kind} note`);
  }
  assert.match(message('auth:signupOptIn.smsNote'), /Reply STOP/);
  assert.match(message('auth:signupOptIn.emailNote'), /Not required/);
});

test('the boxes are on the account-creating steps, never on a plain sign-in', () => {
  const sheet = read('frontend/src/features/auth/sign-in-sheet.tsx');
  // The email account step shows it only for an account still being made.
  assert.match(sheet, /\{needsUsername \? \([\s\S]*?<SignupOptIn id="sign-in-sheet-news-email"[\s\S]*?\) : null\}/);
  // The username step a phone, Apple or Google sign-up ends on: by text for
  // a phone, by email for the rest.
  assert.match(sheet, /\{usernameVia === 'phone' \? \(\s*<SignupOptIn id="sign-in-sheet-news-text" kind="sms" checked=\{newsByText\} onChange=\{setNewsByText\} \/>\s*\) : \(\s*<SignupOptIn id="sign-in-sheet-news-email" kind="email" checked=\{newsByEmail\} onChange=\{setNewsByEmail\} \/>\s*\)\}/);
  // The Join's name step asks the same thing as a switch (below), and the
  // phone step, which only asks for a number now, asks nothing.
  const phoneStep = sheet.slice(sheet.indexOf("{step === 'phone' ? ("), sheet.indexOf("{step === 'phone-code' ? ("));
  assert.ok(phoneStep.length > 0);
  assert.doesNotMatch(phoneStep, /SignupOptIn/);
  // Every use is inside a step that finishes a NEW account: the name, the
  // username and the account steps. Five in all, and no sixth anywhere.
  assert.equal((sheet.match(/<SignupOptIn(Switch)? /g) || []).length, 5);
  for (const [from, to, n] of [["{step === 'name' ? (", "{step === 'username' ? (", 2], ["{step === 'username' ? (", "{step === 'two-factor' ? (", 2]]) {
    const part = sheet.slice(sheet.indexOf(from), sheet.indexOf(to));
    assert.equal((part.match(/<SignupOptIn(Switch)? /g) || []).length, n, from);
  }
  // Both start off each time: nothing carries a yes into a step.
  assert.match(sheet, /const \[newsByEmail, setNewsByEmail\] = useState\(false\);/);
  assert.match(sheet, /const \[newsByText, setNewsByText\] = useState\(false\);/);
  // Only ticked boxes are sent.
  assert.match(sheet, /optIns\.marketingEmail \? \{ marketingEmail: true \} : \{\}/);
  const welcome = read('frontend/src/features/auth/welcome-page.tsx');
  assert.match(welcome, /saveAccount\(handle, \{ marketingEmail: account\.needsUsername && newsByEmail \}\)/);
});

test('the Join sheet\'s last step asks the same thing as a switch that starts off', () => {
  const { SignupOptInSwitch } = loadTsx('frontend/src/features/auth/signup-opt-in.tsx');
  for (const [kind, label, note] of [
    ['email', 'auth:signupOptIn.email', 'auth:signupOptIn.emailNote'],
    ['sms', 'auth:signupOptIn.sms', 'auth:signupOptIn.smsNote'],
  ]) {
    const esc = (text) => text.replace(/&/g, '&amp;').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const html = renderToHtml(createElement(SignupOptInSwitch, { id: `switch-${kind}`, kind, checked: false, onChange() {} }));
    // One row in the shell's card: the sentence the wording version records
    // as the switch's label, in the heading weight, its note under it, and
    // the platform's switch at the end.
    assert.match(html, new RegExp(`^<div data-signup-opt-in="${kind}" class="rounded-2xl bg-white px-4 py-3 shadow-\\[inset_0_0_0_1px_var\\(--app-sheet-line\\)\\] dark:bg-zinc-900 flex items-start gap-3">`
      + `<label for="switch-${kind}" class="min-w-0 flex-1 cursor-pointer"><span class="block text-\\[15px\\] font-\\[650\\] leading-snug text-zinc-900 dark:text-zinc-100">${esc(message(label))}</span>`
      + `<span id="switch-${kind}-note" class="mt-0.5 block text-\\[13px\\] leading-snug text-zinc-500 dark:text-zinc-400">${esc(message(note))}</span></label>`
      + `<input id="switch-${kind}" aria-describedby="switch-${kind}-note" type="checkbox" class="un-switch"/></div>$`));
    assert.doesNotMatch(html, /checked=""/, `${kind} arrives off`);
    assert.doesNotMatch(html, /Keep in touch|role="group"/, 'no boxed card heading: the sentence is the row');
    const on = renderToHtml(createElement(SignupOptInSwitch, { id: `switch-${kind}`, kind, checked: true, onChange() {} }));
    assert.match(on, /<input id="switch-[a-z]+"[^>]*checked=""/, 'on only when the person turned it on');
  }
  // The existing primitive, not a second switch.
  const src = read('frontend/src/features/auth/signup-opt-in.tsx');
  assert.match(src, /import \{ Switch \} from '@\/components\/ui\/switch';/);
  assert.match(src, /<Switch\s+id=\{id\}\s+checked=\{checked\}\s+onChange=\{\(e\) => onChange\(e\.currentTarget\.checked\)\}\s+aria-describedby=\{`\$\{id\}-note`\}\s+\/>/);
  // The sentences are the ones the server's wording version records, unchanged.
  assert.equal(message('auth:signupOptIn.email'), 'Send me Homeroom news by email');
  assert.equal(message('auth:signupOptIn.sms'), 'Text me Homeroom news');
  // The name step sends a yes only, by text for a phone and by email for the rest.
  const sheet = read('frontend/src/features/auth/sign-in-sheet.tsx');
  const finishName = sheet.slice(sheet.indexOf('const finishName = useCallback'), sheet.indexOf('if (!open) return null;'));
  assert.match(finishName, /\.\.\.\(nameVia === 'phone' && newsByText \? \{ marketingSms: true \} : \{\}\),\s+\.\.\.\(nameVia !== 'phone' && newsByEmail \? \{ marketingEmail: true \} : \{\}\),/);
  assert.doesNotMatch(finishName, /marketing(Sms|Email): (?!true)/);
});

test('the admin alerts switch is drawn only for a full admin, from the catalog', () => {
  const src = read('frontend/src/features/settings/sections/contact-preferences.tsx');
  assert.match(src, /prefs\.adminAlertEmail !== null \? \(/);
  assert.match(src, /id="settings-contact-admin-alert-email"/);
  assert.match(src, /settings:privacy\.contact\.adminAlertEmail\.label/);
  assert.match(src, /settings:privacy\.contact\.adminAlertEmail\.help/);
});

test('Settings › Privacy shows Email & texts before usage analytics, switches off until read', () => {
  const { ContactPreferencesSection } = loadTsx('frontend/src/features/settings/sections/contact-preferences.tsx');
  const html = renderToHtml(createElement(ContactPreferencesSection, {}));
  assert.ok(html.includes(message('settings:privacy.contact.title').replace(/&/g, '&amp;')));
  for (const id of ['settings-contact-marketing-email', 'settings-contact-activity-email']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*disabled`), `${id} is disabled until the choices are read`);
  }
  // No number yet, so no text switch in the first render.
  assert.doesNotMatch(html, /settings-contact-marketing-sms"/);
  const privacy = read('frontend/src/features/settings/sections/privacy.tsx');
  assert.ok(privacy.indexOf('<ContactPreferencesSection />') < privacy.indexOf('<UsageAnalyticsSection />'));
});
