'use strict';
// #6049 item 1: a moderation notice says what was done and why, that a
// person decided, and how to contest it (the support address, 30 days).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const moderation = require('../src/services/moderation');

const config = { mailReplyTo: 'help@example.test' };
const SRC = fs.readFileSync(path.join(__dirname, '../src/services/moderation.js'), 'utf8');

test('the person acted on reads what was done, why, who decided and how to appeal', () => {
  assert.equal(
    moderation.actionNotice('hide_message', 'Insults aimed at another member.', { grounds: ['harassment'], config }),
    'Your message was hidden. Reason: Insults aimed at another member. It was reported for harassment. A person on the Homeroom team made this decision, not an automated system. To appeal, write to help@example.test within 30 days.');
  for (const action of ['hide_message', 'suspend_app', 'suspend_user', 'hide_profile', 'restrict_user']) {
    const text = moderation.actionNotice(action, 'Broke the rules', { config });
    assert.match(text, /Reason: Broke the rules\. A person on the Homeroom team made this decision/, action);
    assert.match(text, /To appeal, write to help@example\.test within 30 days\.$/, action);
  }
});

test('the grounds are the reports\' own, named once and never as "other"', () => {
  const text = moderation.actionNotice('suspend_user', 'Repeated', { grounds: ['spam', 'other', 'threats', 'spam'], config });
  assert.match(text, /It was reported for spam and threats\./);
  assert.doesNotMatch(moderation.actionNotice('suspend_user', 'Repeated', { grounds: ['other'], config }), /reported for/);
  assert.doesNotMatch(text, /reporter/, 'who reported is never said');
});

test('a restoring notice says who decided and offers no appeal', () => {
  for (const action of ['restore_message', 'restore_app', 'restore_profile', 'restore_user']) {
    const text = moderation.actionNotice(action, 'Hidden by mistake', { grounds: ['spam'], config });
    assert.match(text, /restored\. Reason: Hidden by mistake\. A person on the Homeroom team made this decision, not an automated system\.$/, action);
    assert.doesNotMatch(text, /appeal|reported for/, action);
  }
});

test('a reporter reads the outcome, the reason and how to ask for a second look', () => {
  assert.equal(
    moderation.reportNotice('resolve', 'The message was hidden', { config }),
    'Your report has been reviewed. We took action on what you reported. Reason: The message was hidden. A person on the Homeroom team made this decision, not an automated system. To ask for a second look, write to help@example.test within 30 days.');
  assert.match(moderation.reportNotice('dismiss', 'Within the rules.', { config }),
    /^Your report has been reviewed\. We took no action on what you reported\. Reason: Within the rules\. A person .* To ask for a second look, write to help@example\.test within 30 days\.$/);
});

test('the address is the deployment\'s support address, with the platform default', () => {
  const { replyToOf } = require('../src/services/waitlist-reminders');
  assert.match(moderation.reportNotice('dismiss', 'x'), new RegExp(`write to ${replyToOf(null).replace(/\./g, '\\.')} within`));
  assert.equal(moderation.actionNotice('hide_profile', 'x', { config: { mailReplyTo: ' ' } }).includes(replyToOf(null)), true);
});

test('a long reason is cut, never the way to appeal', () => {
  const text = moderation.actionNotice('suspend_user', 'x'.repeat(1000), { grounds: ['spam', 'scam', 'hate'], config: { mailReplyTo: `${'a'.repeat(60)}@example.test` } });
  assert.ok(text.length <= 1200, String(text.length));
  assert.match(text, /…\. It was reported for /);
  assert.match(text, /within 30 days\.$/);
});

test('only an administrator\'s own action reaches a notice, so "a person decided" is true', () => {
  assert.match(SRC, /async function moderate\(pool, actor, caseId, input, \{ config = null \} = \{\}\) \{\n  if \(!actor\?\.canAdminWrite\) fail\(403/);
  const callers = fs.readdirSync(path.join(__dirname, '../src'), { recursive: true })
    .filter(f => f.endsWith('.js') && /\.moderate\(/.test(fs.readFileSync(path.join(__dirname, '../src', f), 'utf8')));
  assert.deepEqual(callers.map(f => f.split(path.sep).join('/')), ['routes/moderation.js'], 'no service or job calls moderate()');
});
