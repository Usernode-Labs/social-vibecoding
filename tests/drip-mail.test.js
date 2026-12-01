'use strict';

// The drip's welcome (src/services/drip-mail.js) without a database: its
// timing written the same in the constants and the SQL, the switch and the
// guard that lets only an email whose sending is built go live, its own mail
// budget, the clock that runs it, and the Reply-To its email carries.
// tests/drip-mail-postgres.test.js runs the rules on the real schema.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const drip = require('../src/services/drip-mail');
const { ACTIONS, isDrip, isUnsent } = require('../src/services/mail/actions');
const rateLimit = require('../src/services/mail/rate-limit');
const { renderMessage } = require('../src/services/mail/render');
const { englishTemplate, SEEDS } = require('../src/db/email-template-seeds');

test('the welcome\'s timing is the same in its constants and its SQL', () => {
  assert.equal(drip.WELCOME_AFTER_HOURS, 1);
  assert.equal(drip.WELCOME_WITHIN_HOURS, 48);
  assert.match(drip.WELCOME_DUE_SQL, new RegExp(`NOW\\(\\) - INTERVAL '${drip.WELCOME_AFTER_HOURS} hour'`));
  assert.match(drip.WELCOME_DUE_SQL, new RegExp(`NOW\\(\\) - INTERVAL '${drip.WELCOME_WITHIN_HOURS} hours'`));
});

test('only the welcome has its sending: every other drip email stays a draft', () => {
  assert.equal(isDrip('drip_welcome'), true);
  assert.equal(isUnsent('drip_welcome'), false);
  for (const kind of Object.keys(ACTIONS).filter(isDrip)) {
    if (kind === 'drip_welcome') continue;
    assert.equal(isUnsent(kind), true, kind);
  }
  assert.equal(isUnsent('otp'), false, 'an email outside the drip is not held back');
  const store = fs.readFileSync(path.join(ROOT, 'src/services/mail/template-store.js'), 'utf8');
  assert.equal((store.match(/if \(isUnsent\((action|peek\.action)\)\) throw fail\('not_sending', NOT_SENDING\);/g) || []).length, 2,
    'saving live and putting a version live both refuse an email nothing sends');
});

test('the drip sends only what it knows: the welcome, and only while its template is live', () => {
  assert.deepEqual(drip.KINDS, ['drip_welcome']);
  assert.match(drip.LIVE_SQL, /status = 'live' AND deleted_at IS NULL/);
  assert.match(drip.REACHABLE_SQL, /u\.email_confirmed IS TRUE/);
  assert.match(drip.REACHABLE_SQL, /u\.activity_email IS NOT FALSE/);
  assert.match(drip.REACHABLE_SQL, /mail_suppressions/);
});

test('a throttled send is owed again only when the hourly budget refused it', () => {
  assert.equal(drip.notSent({ status: 'no_transport' }), true);
  assert.equal(drip.notSent({ status: 'no_template' }), true);
  assert.equal(drip.notSent({ status: 'suppressed_rate_limit', error: 'global cap of 100 mails/hour reached' }), true);
  assert.equal(drip.notSent({ status: 'suppressed_rate_limit', error: '1 drip_welcome mails already sent to this address in the window' }), false);
  assert.equal(drip.notSent({ status: 'sent' }), false);
  assert.equal(drip.notSent(null), false);
});

test('the drip spends a mail budget of its own, which its clock stays under', () => {
  const budget = rateLimit.budgetOf('drip_welcome');
  assert.deepEqual(budget, { kinds: ['drip_welcome'], maxPerHour: rateLimit.DRIP_MAX_PER_HOUR });
  assert.ok(rateLimit.OWN_BUDGET_KINDS.includes('drip_welcome'));
  const runsAnHour = (60 * 60 * 1000) / drip.EVERY_MS;
  assert.ok(runsAnHour * drip.PER_RUN < rateLimit.DRIP_MAX_PER_HOUR);
});

test('the drip-mail clock runs the service, a target a person', () => {
  const clock = fs.readFileSync(path.join(ROOT, 'src/workflow/clock/services.ts'), 'utf8');
  assert.match(clock, /name: 'drip-mail', everyMs: 10 \* MIN,/);
  assert.match(clock, /legacy\('services\/drip-mail'\)\.owedTargets\(config, pool\)/);
  assert.match(clock, /legacy\('services\/drip-mail'\)\.sendItem\(config, pool, \{/);
  assert.equal(drip.EVERY_MS, 10 * 60 * 1000);
});

test('the welcome carries Evan\'s Reply-To and the one-click unsubscribe headers', () => {
  const seed = englishTemplate('drip_welcome');
  const layout = SEEDS.layouts.find((l) => l.name === seed.layout);
  const message = renderMessage('drip_welcome', { template: seed, layout }, {
    firstName: 'Maya', url: 'https://app.onhomeroom.com/',
    unsubscribeUrl: 'https://app.onhomeroom.com/mail/unsubscribe?u=1&t=x', replyTo: 'evan@onhomeroom.com',
  });
  assert.equal(message.replyTo, 'evan@onhomeroom.com');
  assert.equal(message.headers['List-Unsubscribe'], '<https://app.onhomeroom.com/mail/unsubscribe?u=1&t=x>');
  assert.match(message.html, /Hi Maya!/);
});

test('a first sign-in is recorded by a trigger on sessions, and accounts from before count as signed in before', () => {
  const sql = fs.readFileSync(path.join(ROOT, 'src/db/migrations/drip-welcome-send.sql'), 'utf8');
  assert.match(sql, /AFTER INSERT ON sessions/);
  assert.match(sql, /INSERT INTO account_first_sign_ins \(user_id, signed_in_at\)\nSELECT u\.id/);
  assert.match(sql, /COMMENT ON TABLE account_first_sign_ins IS 'staging:private';/);
  assert.match(sql, /COMMENT ON TABLE drip_mail_sends IS 'staging:private';/);
});
