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

test('the drip emails with their sending built may go live; every other stays a draft', () => {
  const SENT = ['drip_welcome', 'drip_no_project', 'drip_suggest_change', 'drip_alone', 'drip_invite_waiting',
    'drip_change_vote', 'drip_change_failed', 'drip_change_live', 'drip_missed', 'drip_honest_question', 'drip_monthly'];
  assert.deepEqual([...drip.KINDS], SENT);
  for (const kind of Object.keys(ACTIONS).filter(isDrip)) {
    assert.equal(isUnsent(kind), !SENT.includes(kind), kind);
  }
  assert.equal(isUnsent('otp'), false, 'an email outside the drip is not held back');
  const store = fs.readFileSync(path.join(ROOT, 'src/services/mail/template-store.js'), 'utf8');
  assert.equal((store.match(/if \(isUnsent\((action|peek\.action)\)\) throw fail\('not_sending', NOT_SENDING\);/g) || []).length, 2,
    'saving live and putting a version live both refuse an email nothing sends');
});

test('the drip sends only what it knows, and only while its template is live', () => {
  assert.match(drip.LIVE_SQL, /status = 'live' AND deleted_at IS NULL/);
  assert.match(drip.REACHABLE_SQL, /u\.email_confirmed IS TRUE/);
  assert.match(drip.REACHABLE_SQL, /u\.activity_email IS NOT FALSE/);
  assert.match(drip.REACHABLE_SQL, /mail_suppressions/);
  assert.match(drip.REACHABLE_SQL, /u\.invalid_at IS NULL/, 'an account marked invalid is never picked (10 Dec 2026)');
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
  assert.deepEqual(budget, { kinds: [...drip.KINDS], maxPerHour: rateLimit.DRIP_MAX_PER_HOUR });
  for (const kind of drip.KINDS) {
    assert.ok(rateLimit.OWN_BUDGET_KINDS.includes(kind), kind);
    assert.deepEqual(rateLimit.budgetOf(kind), budget, kind);
  }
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

test('the welcome comes from Evan, carries his Reply-To and the one-click unsubscribe headers', () => {
  const seed = englishTemplate('drip_welcome');
  const layout = SEEDS.layouts.find((l) => l.name === seed.layout);
  const message = renderMessage('drip_welcome', { template: seed, layout }, {
    firstName: 'Maya', url: 'https://app.onhomeroom.com/',
    unsubscribeUrl: 'https://app.onhomeroom.com/mail/unsubscribe?u=1&t=x', replyTo: 'evan@onhomeroom.com',
    from: 'Evan from Homeroom <evan@onhomeroom.com>',
  });
  assert.equal(message.replyTo, 'evan@onhomeroom.com');
  assert.equal(message.from, 'Evan from Homeroom <evan@onhomeroom.com>');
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

test('the nudges: which they are, their limits and their hour, the same in the constants, the actions and the SQL', () => {
  assert.deepEqual([...drip.NUDGES], drip.KINDS.filter((kind) => ACTIONS[kind].drip.nudge));
  const listed = `n.kind IN (${drip.NUDGES.map((k) => `'${k}'`).join(', ')})`;
  assert.equal(drip.NUDGE_ROOM_SQL.split(listed).length - 1, 2, 'both limits count the same kinds');
  assert.match(drip.NUDGE_ROOM_SQL, new RegExp(`INTERVAL '1 day'\\)\\n`));
  assert.match(drip.NUDGE_ROOM_SQL, new RegExp(`INTERVAL '7 days'\\) < ${drip.NUDGES_A_WEEK}$`));
  assert.equal(drip.NUDGES_A_DAY, 1, 'one a day is NOT EXISTS in the last day');
  assert.match(drip.AT_SEND_HOUR_SQL, new RegExp(`\\) = ${drip.SEND_HOUR}$`));
  for (const sql of [drip.ELIGIBLE_CHANGE_VOTE_SQL, drip.ELIGIBLE_CHANGE_FAILED_SQL, drip.ELIGIBLE_CHANGE_LIVE_SQL,
    drip.ELIGIBLE_NO_PROJECT_SQL, drip.ELIGIBLE_SUGGEST_CHANGE_SQL, drip.ELIGIBLE_ALONE_SQL, drip.ELIGIBLE_INVITE_WAITING_SQL]) {
    assert.ok(sql.includes(drip.NUDGE_ROOM_SQL));
    assert.ok(!/\bAND false\b/.test(sql), 'every rule is SQL, not a JavaScript value');
  }
  for (const sql of [drip.ELIGIBLE_NO_PROJECT_SQL, drip.ELIGIBLE_SUGGEST_CHANGE_SQL, drip.ELIGIBLE_ALONE_SQL, drip.ELIGIBLE_INVITE_WAITING_SQL]) {
    assert.ok(sql.includes(drip.AT_SEND_HOUR_SQL), 'the project emails go at 11 AM their time');
  }
  for (const sql of [drip.ELIGIBLE_SUGGEST_CHANGE_SQL, drip.ELIGIBLE_ALONE_SQL, drip.ELIGIBLE_INVITE_WAITING_SQL]) {
    assert.ok(sql.includes(drip.LIVE_APP_SQL), 'never Homeroom itself or a project that is not running');
  }
  assert.ok(drip.ELIGIBLE_CHANGE_VOTE_SQL.includes(drip.AT_SEND_HOUR_SQL));
  assert.ok(drip.ELIGIBLE_CHANGE_FAILED_SQL.includes(drip.AT_SEND_HOUR_SQL));
  assert.ok(!drip.ELIGIBLE_CHANGE_LIVE_SQL.includes(drip.AT_SEND_HOUR_SQL), 'live goes right away');
  assert.match(drip.ELIGIBLE_CHANGE_FAILED_SQL, /cs\.close_reason = 'auto-rejected'/);
});

test('each change email goes where its button says', () => {
  const config = { sessionSecret: 'k', mailEvanReplyTo: 'evan@onhomeroom.com', mailEvanFrom: 'Evan <evan@onhomeroom.com>' };
  const claimed = { user_id: 3, session_id: 40, pr_number: 12, app_slug: 'run-club', app_name: 'Run Club', display_name: ' Maya ' };
  const vote = drip.payloadOf(config, 'drip_change_vote', claimed);
  assert.equal(vote.url, 'https://app.onhomeroom.com/app/run-club/dev/changes/12');
  assert.equal(vote.firstName, 'Maya');
  assert.equal(vote.appName, 'Run Club');
  assert.equal(vote.replyTo, undefined, 'the team\'s, not Evan\'s');
  assert.equal(vote.from, undefined, 'the team\'s go from the deploy\'s sender');
  assert.equal(drip.payloadOf(config, 'drip_change_failed', claimed).url, 'https://app.onhomeroom.com/app/run-club/workshop');
  const live = drip.payloadOf(config, 'drip_change_live', claimed);
  assert.equal(live.url, vote.url);
  assert.equal(live.replyTo, 'evan@onhomeroom.com');
  assert.equal(live.from, 'Evan <evan@onhomeroom.com>');
  assert.match(live.unsubscribeUrl, /\/mail\/unsubscribe\?u=3&t=/);
});

test('the project emails go to the page their button names', () => {
  const config = { sessionSecret: 'k' };
  const claimed = { user_id: 3, app_slug: 'run-club', app_name: 'Run Club', display_name: 'Maya' };
  assert.equal(drip.payloadOf(config, 'drip_no_project', { ...claimed, app_slug: null }).url, 'https://app.onhomeroom.com/#communities');
  assert.equal(drip.payloadOf(config, 'drip_suggest_change', claimed).url, 'https://app.onhomeroom.com/app/run-club/workshop');
  assert.equal(drip.payloadOf(config, 'drip_alone', claimed).url, 'https://app.onhomeroom.com/app/run-club');
  assert.equal(drip.payloadOf(config, 'drip_invite_waiting', claimed).url, 'https://app.onhomeroom.com/app/run-club');
  assert.equal(drip.payloadOf(config, 'drip_alone', claimed).appName, 'Run Club');
});

test('Evan\'s emails come from his address by default, and only his', () => {
  const claimed = { user_id: 3, session_id: 40, pr_number: 12, app_slug: 'run-club', app_name: 'Run Club', display_name: 'Maya' };
  const welcome = drip.payloadOf({ sessionSecret: 'k' }, 'drip_welcome', claimed);
  assert.equal(welcome.from, 'Evan from Homeroom <evan@onhomeroom.com>');
  assert.equal(welcome.replyTo, 'evan@onhomeroom.com');
  for (const kind of ['drip_welcome', 'drip_change_live', 'drip_honest_question', 'drip_monthly']) {
    assert.equal(typeof ACTIONS[kind].from, 'function', `${kind} names its sender`);
    assert.match(ACTIONS[kind].drip.from, /evan@onhomeroom\.com/);
  }
  for (const kind of ['drip_no_project', 'drip_suggest_change', 'drip_change_vote', 'drip_change_failed', 'drip_alone', 'drip_invite_waiting', 'drip_missed']) {
    assert.equal(ACTIONS[kind].from, undefined, `${kind} goes from the deploy's sender`);
  }
});

test('a sender of its own is one address or a plain name and address, nothing a header could be split with', () => {
  const { senderAddress } = require('../src/services/mail/actions');
  assert.equal(senderAddress('evan@onhomeroom.com'), 'evan@onhomeroom.com');
  assert.equal(senderAddress(' Evan from Homeroom <evan@onhomeroom.com> '), 'Evan from Homeroom <evan@onhomeroom.com>');
  assert.equal(senderAddress('<evan@onhomeroom.com>'), 'evan@onhomeroom.com');
  for (const bad of ['', null, 'evan', 'Evan <evan>', 'Evan\r\nBcc: x@y.z <evan@onhomeroom.com>', 'a@b.c, d@e.f', '"Evan" <evan@onhomeroom.com>', `${'x'.repeat(320)} <a@b.c>`]) {
    assert.equal(senderAddress(bad), null, String(bad));
  }
});

test('every transport sends a kind\'s own sender over the deploy\'s, and the deploy\'s otherwise', async () => {
  const seed = englishTemplate('drip_welcome');
  const layout = SEEDS.layouts.find((l) => l.name === seed.layout);
  const resolved = { template: seed, layout };
  const base = { firstName: 'Maya', url: 'https://app.onhomeroom.com/', unsubscribeUrl: 'https://app.onhomeroom.com/mail/unsubscribe?u=1&t=x', resolved };
  const evan = { ...base, from: 'Evan from Homeroom <evan@onhomeroom.com>', replyTo: 'evan@onhomeroom.com' };
  const realFetch = global.fetch;
  const bodies = [];
  global.fetch = async (url, init) => {
    bodies.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => '{}' };
  };
  try {
    const brevo = require('../src/services/mail/transports/brevo').create({ BREVO_API_KEY: 'k' }, { sender: 'Homeroom <no-reply@onhomeroom.com>' });
    await brevo.send({ to: 'maya@example.com', kind: 'drip_welcome', ...evan });
    await brevo.send({ to: 'maya@example.com', kind: 'drip_welcome', ...base });
    assert.deepEqual(bodies[0].body.sender, { name: 'Evan from Homeroom', email: 'evan@onhomeroom.com' });
    assert.deepEqual(bodies[0].body.replyTo, { email: 'evan@onhomeroom.com' });
    assert.deepEqual(bodies[1].body.sender, { name: 'Homeroom', email: 'no-reply@onhomeroom.com' });

    const http = require('../src/services/mail/transports/http-api').create({
      TOPOCHAIN_MAIL_API_URL: 'https://mail.example.com/send', TOPOCHAIN_MAIL_API_KEY: 'k', TOPOCHAIN_MAIL_FROM: 'Homeroom <no-reply@onhomeroom.com>',
    });
    await http.send({ to: 'maya@example.com', kind: 'drip_welcome', ...evan });
    await http.send({ to: 'maya@example.com', kind: 'drip_welcome', ...base });
    assert.equal(bodies[2].body.from, 'Evan from Homeroom <evan@onhomeroom.com>');
    assert.equal(bodies[3].body.from, 'Homeroom <no-reply@onhomeroom.com>');
  } finally {
    global.fetch = realFetch;
  }
});
