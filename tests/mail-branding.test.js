// One branded frame around every platform email (#1555).
//
// The report was that the mails do not look like one another, and they did
// not: the shell was a bare `<body>` with a font stack, five templates wrapped
// themselves in it, `waitlist_joined` was wrapped by `buildMessage` instead,
// and no send carried the sender's identity anywhere except inside its own
// sentences.
//
// Two things are pinned here, and the second is the one that keeps this true
// next year:
//
//   1. Every kind is framed — logo, card, footer.
//   2. The frame is applied in ONE place: the stored layout every template
//      wears. Templates hold fragments and the layout holds the document, so
//      a seventh template cannot ship unbranded by copying the wrong
//      neighbour, and no mail can be wrapped twice.
//
// Run with: node --test tests/mail-branding.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const templates = require(path.join(ROOT, 'src/services/mail/templates.js'));
const SRC = fs.readFileSync(path.join(ROOT, 'src/services/mail/templates.js'), 'utf8');

/** A payload rich enough that every kind renders its fullest branch. */
const PAYLOAD = {
  code: '123456',
  url: 'https://x.invalid/?signup=1',
  confirmUrl: 'https://x.invalid/confirm/abc',
  statusUrl: 'https://x.invalid/status',
  hasAccount: false,
  provider: 'gmail',
  from: 'Homeroom <no-reply@x.invalid>',
  sentAt: '2026-09-07T00:00:00Z',
  reference: 'ref-1',
};

test('every kind is framed, and framed exactly once', () => {
  assert.ok(templates.KINDS.length >= 6, 'the kind list is intact');
  for (const kind of templates.KINDS) {
    const { html } = templates.buildMessage(kind, PAYLOAD);
    assert.equal((html.match(/<!doctype html>/gi) || []).length, 1, `${kind}: one document`);
    assert.match(html, /<img\s+src="[^"]*\/brand\/homeroom-logotype-black\.png"[^>]*alt="Homeroom"/,
      `${kind}: carries the logo`);
    assert.match(html, /Homeroom<br>You are receiving this because/, `${kind}: carries the footer`);
    // A project invite goes to an address somebody else typed, so it says
    // that instead of claiming the recipient asked for it.
    // WP-E: activity mail (build_ready, invite_activity, and since the
    // notification ask project_opened) stands in for a push, so it says that,
    // and how to turn it off.
    const activity = ['build_ready', 'invite_activity', 'project_opened'].includes(kind);
    // The waitlist reminders say why, and that they stop.
    const reminder = ['waitlist_reminder', 'waitlist_reminder_last'].includes(kind);
    assert.match(html, kind === 'project_invite'
      ? /someone on Homeroom invited this address to a project\. You will not hear from us again unless you join, or somebody invites you again\./
      : reminder
        ? /you were let in from the waitlist and haven't signed in yet\. (We send one more reminder, then stop\.|This is the last reminder\.)/
        : activity
        ? /there was news on Homeroom for you and no phone to send it to\. Turn these emails off with the link above\./
        : kind === 'app_slots_granted'
          // #7043: a grant is about the person's own allowance, so its why
          // line names that rather than a phone that could not take a push.
          ? /an admin changed your app slots on Homeroom\. Turn these emails off with the link above\./
        : kind === 'content_report'
          ? /this address is Homeroom's compliance inbox for content reports\./
          : kind === 'release_hold'
          ? /you are an administrator of Homeroom, and a change is waiting for an administrator's approval\./
          : kind === 'release_notice_digest'
          ? /you are an administrator of Homeroom, and changes were flagged for you\./
          : kind === 'app_mail_confirm'
          // What an app sends says which app, and what doing nothing does.
          ? /somebody asked for .* with this address\. If that was not you, do nothing and no more is sent\./
          : kind === 'app_mail_issue'
          ? /you asked for .*, an app made on Homeroom\./
          : /activity on your account or your place on the waitlist/,
    `${kind}: says why it arrived`);
    if (kind === 'project_invite') assert.doesNotMatch(html, /mail you asked for/, 'an invite was not asked for');
  }
});

test('the frame is applied in one place, not by the templates', () => {
  // The arrangement this replaced is the bug: six wrappers plus one in the
  // switch is how a seventh template ships unbranded. The frame is now the
  // stored layout, and every first template wears the one seeded layout,
  // which holds the document; a template holds only its own fragment.
  // The one exception is Evan's typed note, a second frame worn only by the
  // drip emails he signs, which nothing sends yet.
  const { SEEDS, STANDARD_LAYOUT, PLAIN_LAYOUT } = require(path.join(ROOT, 'src/db/email-template-seeds.js'));
  const { isDrip } = require(path.join(ROOT, 'src/services/mail/actions.js'));
  assert.deepEqual(SEEDS.layouts.map((l) => l.name), [STANDARD_LAYOUT, PLAIN_LAYOUT]);
  for (const layout of SEEDS.layouts) assert.match(layout.html, /^<!doctype html>/);
  for (const [kind, seed] of Object.entries(SEEDS.templates)) {
    if (seed.layout === PLAIN_LAYOUT) assert.ok(isDrip(kind), kind);
    else assert.equal(seed.layout, STANDARD_LAYOUT, kind);
    assert.doesNotMatch(seed.html, /<!doctype|<html|<body/i, kind);
  }
  // And no frame or markup is written in the code that renders.
  assert.doesNotMatch(SRC, /<!doctype|HTML_SHELL/i);
});

test('an unknown kind still throws rather than sending a blank frame', () => {
  // index.js swallows this and logs it; a mail with a wordmark and no words
  // would be worse than none.
  assert.throws(() => templates.buildMessage('no-such-kind', {}), /unknown mail kind/);
  // And the lookup cannot be fooled by inherited properties.
  assert.throws(() => templates.buildMessage('constructor', {}), /unknown mail kind/);
  assert.throws(() => templates.buildMessage('toString', {}), /unknown mail kind/);
});

test('KINDS is derived from the actions, so the two cannot drift', () => {
  assert.match(SRC, /const KINDS = Object\.keys\(ACTIONS\)\.filter\(\(kind\) => !isDrip\(kind\)\);/);
  for (const kind of templates.KINDS) {
    assert.doesNotThrow(() => templates.buildMessage(kind, PAYLOAD), `${kind} renders`);
  }
});

test('the logo is same-origin, not a third party, and there is still no <style>/class (#2673)', () => {
  // #2673 asks for an actual logo image, reversing #1555's "type only"
  // stance. What #1555 still gets right: the risk of a REMOTE image was
  // that it names a third party for a mail client's warning to be right
  // about. Hosting the asset on the platform's own origin (the same
  // unauthenticated /brand/ tier /icons/ and /illustrations/ already use)
  // removes that risk without going back to a text-only wordmark.
  // <style> and classes are still stripped by Gmail's clipper and Outlook,
  // so those stay banned.
  for (const kind of templates.KINDS) {
    const { html } = templates.buildMessage(kind, PAYLOAD);
    const imgTags = html.match(/<img\b[^>]*>/gi) || [];
    // #4570: the release welcome also draws the landing page's people
    // illustration, hosted on the same /brand/ tier. Every other kind still
    // carries exactly the logo.
    const expected = kind === 'waitlist_released' ? 2 : 1;
    assert.equal(imgTags.length, expected, `${kind}: exactly ${expected} image(s) from /brand/`);
    assert.match(imgTags[0], /src="https:\/\/[^"/]+\/brand\/homeroom-logotype-black\.png"/,
      `${kind}: the logo is same-origin, absolute, and never a third-party host`);
    for (const tag of imgTags) {
      assert.doesNotMatch(tag, /src="(?!https:\/\/[^"/]+\/brand\/)/,
        `${kind}: no other image host sneaks in`);
    }
    assert.doesNotMatch(html, /<style\b/i, `${kind}: no style block`);
    assert.doesNotMatch(html, /\sclass=/i, `${kind}: no classes`);
  }
});

test('the text part is untouched by the frame', () => {
  // text is the authoritative copy (the module header says so) and the frame
  // is a rendering concern. A wordmark in the plaintext would be noise.
  for (const kind of templates.KINDS) {
    const { text } = templates.buildMessage(kind, PAYLOAD);
    assert.doesNotMatch(text, /You are receiving this because/, `${kind}: no footer in the text part`);
    assert.ok(text.trim().length > 0, `${kind}: still has copy`);
  }
});

test('the footer promises nothing the platform does not do', () => {
  // No preference centre and no unsubscribe route exists for transactional
  // mail, so the footer must not offer one.
  const { html } = templates.buildMessage('otp', PAYLOAD);
  assert.doesNotMatch(html, /unsubscribe/i);
  assert.doesNotMatch(html, /preferences/i);
});

test('the activity, invite and test mails wear the welcome hero (#5068)', () => {
  // The same treatment #4570 gave the release mail, from the same helpers:
  // a centred cell, an uppercase eyebrow over a big headline, and the
  // full-round pill where there is an action.
  for (const kind of ['build_ready', 'invite_activity', 'project_invite', 'admin_test']) {
    const { html } = templates.buildMessage(kind, PAYLOAD);
    assert.match(html, /text-align:center/, `${kind}: the hero is centred`);
    assert.match(html, /font-weight:800/, `${kind}: a large headline`);
    // build_ready's payload names no project, so its eyebrow is the "Your
    // project" fallback; invite_activity names none here at all, and its
    // eyebrow is tested below with one supplied.
    if (kind !== 'invite_activity') {
      assert.match(html, /letter-spacing:0\.8px/, `${kind}: an uppercase eyebrow`);
    }
    if (kind === 'admin_test') {
      assert.doesNotMatch(html, /<a /, 'the test mail still carries no link');
    } else {
      assert.match(html, /border-radius:999px/, `${kind}: the round pill`);
    }
  }
  // The rest of the family keeps the small square button and no pill.
  for (const kind of ['otp', 'account_email', 'waitlist_joined', 'waitlist_code']) {
    const { html } = templates.buildMessage(kind, PAYLOAD);
    assert.doesNotMatch(html, /border-radius:999px/, `${kind}: no pill here`);
  }
  const { html: reset } = templates.buildMessage('password_reset', PAYLOAD);
  assert.doesNotMatch(reset, /border-radius:999px/, 'password_reset: no pill here');
});
