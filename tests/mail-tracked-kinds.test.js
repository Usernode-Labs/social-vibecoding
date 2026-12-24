'use strict';

// Every kind of mail says whether the engagement report measures it
// (actions.js `tracked`), and the rest of the mailer reads that one answer.
// A list kept by hand in events.js missed all eleven drip emails and two
// activity mails, so their sends never reached Admin > Email delivery's
// engagement report (Dec 2026). This walks the registry, so a new kind is
// covered the day it is added.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.PLATFORM_MAIL_TRACKING_SECRET = process.env.PLATFORM_MAIL_TRACKING_SECRET || 'only-for-tests';

const { ACTIONS } = require('../src/services/mail/actions');
const events = require('../src/services/mail/events');
const { buildMessage } = require('../src/services/mail/templates');
const dripMail = require('../src/services/drip-mail');
const { englishTemplate, SEEDS } = require('../src/db/email-template-seeds');

const requires = (action, name) => [...(action.required?.html || []), ...(action.required?.text || [])].includes(name);
const carriesSecret = (action) => Object.values(action.placeholders || {}).some((p) => p && p.secret);

test('every mail kind declares whether it is tracked', () => {
  for (const [kind, action] of Object.entries(ACTIONS)) {
    assert.equal(typeof action.tracked, 'boolean', `${kind} must say tracked: true or false in actions.js`);
  }
});

test('events.js reads the registry: no kind is tracked or untracked by a list of its own', () => {
  for (const [kind, action] of Object.entries(ACTIONS)) assert.equal(events.isTracked(kind), action.tracked, kind);
  assert.equal(events.isTracked('future_kind'), false);
  assert.deepEqual(new Set(events.trackedKinds()), new Set(Object.keys(ACTIONS).filter((k) => ACTIONS[k].tracked)));
  const source = fs.readFileSync(path.join(__dirname, '../src/services/mail/events.js'), 'utf8');
  assert.doesNotMatch(source, /new Set\(\['/, 'events.js keeps no hand-written list of kinds');
});

test('a mail with an unsubscribe link is tracked; one with a code is not', () => {
  for (const [kind, action] of Object.entries(ACTIONS)) {
    // What an app sends its readers is the one exception: nobody is told
    // whether they opened it.
    if (requires(action, 'unsubscribeUrl')) assert.equal(action.tracked, kind !== 'app_mail_issue', `${kind} carries an unsubscribe link`);
    if (carriesSecret(action)) assert.equal(action.tracked, false, `${kind} carries a one-time code`);
  }
});

test('every email the drip sends is tracked, the monthly note among them', () => {
  for (const kind of dripMail.KINDS) assert.equal(events.isTracked(kind), true, kind);
  assert.ok(events.isTracked('drip_monthly'));
});

test('a tracked kind renders with the open pixel and redirected links', () => {
  for (const [kind, action] of Object.entries(ACTIONS)) {
    if (!action.tracked) continue;
    // Its seeded template, live or still a draft (the drip's are seeded as drafts).
    const template = englishTemplate(kind);
    const resolved = { template, layout: SEEDS.layouts.find((l) => l.name === template.layout) };
    const message = buildMessage(kind, { ...action.sample, resolved, messageId: 'a'.repeat(48), trackingEnabled: true });
    assert.equal(message.plainBecause, undefined, `${kind} renders from its template`);
    assert.match(message.html, /\/mail\/o\/a{48}\.gif\?s=/, `${kind} carries the open pixel`);
    // Every followable link goes through the click redirect, except the ones
    // tracking.js leaves alone on purpose (a stop link, a sign-in credential).
    for (const [, href] of message.html.matchAll(/<a\b[^>]*\bhref="(https?:[^"]*)"/g)) {
      const url = new URL(href.replace(/&amp;/g, '&'));
      const leftAlone = ['/mail/unsubscribe', '/mail/reminders/stop'].includes(url.pathname) || url.searchParams.has('key');
      assert.ok(leftAlone || url.pathname.startsWith('/mail/c/'), `${kind}: ${url.origin}${url.pathname} is not redirected`);
    }
  }
});
