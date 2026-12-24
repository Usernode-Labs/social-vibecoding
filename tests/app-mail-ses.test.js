'use strict';

// The edges of the email an app sends that need no database: what is asked
// of Amazon SES and how it is signed, whose report is believed
// (src/services/app-mail/ses.js), and what an app's text becomes (body.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const ses = require('../src/services/app-mail/ses');
const { toHtml, toText } = require('../src/services/app-mail/body');

const TOPIC = 'arn:aws:sns:eu-west-1:000000000000:app-mail';
const ENV = {
  APP_MAIL_SES_ACCESS_KEY_ID: 'test-key', APP_MAIL_SES_SECRET_ACCESS_KEY: 'test-only',
  APP_MAIL_FROM: 'Homeroom <letters@example.test>',
  APP_MAIL_SES_IDENTITY_ARN: 'arn:aws:ses:eu-west-1:000000000000:identity/example.test',
  APP_MAIL_SES_CONFIGURATION_SET: 'apps', APP_MAIL_SNS_TOPIC_ARN: TOPIC,
};
const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

test('off until every key is set, and always off in a staging copy', () => {
  assert.equal(ses.settings({}), null);
  for (const key of Object.values(ses.KEYS)) {
    assert.equal(ses.settings({ ...ENV, [key]: '' }), null, key);
    assert.deepEqual(ses.missing({ ...ENV, [key]: ' ' }), [key]);
  }
  assert.equal(ses.settings({ ...ENV, USERNODE_ENV: 'staging' }), null);
  assert.equal(ses.settings(ENV).region, 'eu-west-1');
});

test('one message: whose it is, to one address, signed', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => { calls.push({ url, ...options }); return answer(200, { MessageId: 'm-1' }); };
  const id = await ses.send(ses.settings(ENV), {
    tenant: 'community-7', to: 'ada@example.test', fromName: 'Runs "fast" via Homeroom', subject: 'June', html: '<p>Hi</p>', text: 'Hi',
    headers: { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  }, { fetchImpl, now: new Date('2026-12-24T10:00:00Z') });
  assert.equal(id, 'm-1');
  const [call] = calls;
  assert.equal(call.url, 'https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails');
  assert.equal(call.redirect, 'error');
  assert.match(call.headers.authorization, /^AWS4-HMAC-SHA256 Credential=test-key\/20261224\/eu-west-1\/ses\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, ?Signature=[0-9a-f]{64}$/);
  assert.equal(call.headers['x-amz-date'], '20261224T100000Z');
  assert.ok(!JSON.stringify(call).includes('test-only'), 'the secret signs and never travels');
  const body = JSON.parse(call.body);
  assert.equal(body.TenantName, 'community-7');
  assert.deepEqual(body.Destination, { ToAddresses: ['ada@example.test'] });
  assert.equal(body.FromEmailAddress, '"Runs \\"fast\\" via Homeroom" <letters@example.test>');
  assert.deepEqual(body.Content.Simple.Headers, [{ Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' }]);
});

test('a community\'s name cannot add a header line, whatever it is', () => {
  const s = ses.settings(ENV);
  assert.equal(ses.fromHeader(s, 'Runs\r\nBcc: x@example.test'), '"Runs Bcc: x@example.test" <letters@example.test>');
  assert.match(ses.fromHeader(s, 'Läufer'), /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <letters@example\.test>$/);
});

test('what may be sent again later, and what may not', async () => {
  const s = ses.settings(ENV);
  const failing = (status, type, message) => ses.send(s, { tenant: 't', to: 'a@example.test', subject: 's', html: 'h', text: 't' },
    { fetchImpl: async () => answer(status, { message }, { 'x-amzn-errortype': `${type}:http://x` }) }).then(() => null, (err) => err);
  assert.equal((await failing(429, 'TooManyRequestsException', 'slow')).later, true);
  assert.equal((await failing(503, 'ServiceUnavailable', 'down')).later, true);
  assert.equal((await failing(400, 'SendingPausedException', 'Sending is paused')).later, true);
  const bad = await failing(400, 'BadRequestException', 'no such address');
  assert.equal(bad.later, false);
  assert.equal(bad.code, 'BadRequestException');
});

test('a community\'s tenant is made once: one that is there already is fine', async () => {
  const asked = [];
  await ses.makeTenant(ses.settings(ENV), 'community-7', { fetchImpl: async (url, { body }) => {
    asked.push([new URL(url).pathname, JSON.parse(body)]);
    return answer(400, {}, { 'x-amzn-errortype': 'AlreadyExistsException' });
  } });
  assert.deepEqual(asked.map(([path]) => path), ['/v2/email/tenants', '/v2/email/tenants/resources', '/v2/email/tenants/resources']);
  assert.equal(asked[2][1].ResourceArn, 'arn:aws:ses:eu-west-1:000000000000:configuration-set/apps');
});

test('a report counts only with Amazon\'s signature, from our topic, by a certificate at Amazon', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const fetched = [];
  const fetchImpl = async (url) => { fetched.push(url); return new Response(pem); };
  const signed = (message) => {
    const text = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
      .filter((f) => message[f] != null).map((f) => `${f}\n${message[f]}\n`).join('');
    return { ...message, SignatureVersion: '2', Signature: crypto.createSign('RSA-SHA256').update(text, 'utf8').sign(privateKey, 'base64') };
  };
  const base = { Type: 'Notification', MessageId: '1', Message: '{"eventType":"Complaint"}', Timestamp: '2026-12-24T10:00:00Z', TopicArn: TOPIC,
    SigningCertURL: 'https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-test.pem' };
  const ours = (message) => ses.isFromAmazon(message, { env: ENV, fetchImpl });
  assert.equal(await ours(signed(base)), true);
  assert.equal(await ours({ ...signed(base), Message: '{"eventType":"Bounce"}' }), false, 'changed after it was signed');
  assert.equal(await ours(signed({ ...base, TopicArn: `${TOPIC}-other` })), false, 'another topic, signed well');
  assert.equal(await ours({ ...signed(base), Type: 'constructor' }), false);
  const before = fetched.length;
  for (const SigningCertURL of ['https://sns.eu-west-1.amazonaws.com.example.test/x.pem', 'http://sns.eu-west-1.amazonaws.com/x.pem', 'https://example.test/x.pem', undefined]) {
    assert.equal(await ours({ ...signed(base), SigningCertURL }), false, String(SigningCertURL));
  }
  assert.equal(fetched.length, before, 'no certificate is fetched from anywhere else');
  assert.equal(await ses.isFromAmazon(signed(base), { env: {}, fetchImpl }), false, 'no topic set, nothing believed');
  assert.equal(await ses.confirmTopic({ SubscribeURL: 'https://example.test/?Action=ConfirmSubscription' }, { fetchImpl }), false);
});

test('an app writes text with light marks, never HTML', () => {
  const body = '# June\n\nHello **all**,\nsee [the plan](https://example.test/plan?a=1&b=2) <script>x</script>\n\n- one\n- two https://example.test/2.\n\n[no](javascript:alert(1))';
  const html = toHtml(body);
  assert.match(html, /<h2 [^>]*>June<\/h2>/);
  assert.match(html, /<strong>all<\/strong>,<br>see <a href="https:\/\/example\.test\/plan\?a=1&amp;b=2" [^>]*>the plan<\/a> &lt;script&gt;x&lt;\/script&gt;/);
  assert.match(html, /<li [^>]*>one<\/li>.*<a href="https:\/\/example\.test\/2" [^>]*>https:\/\/example\.test\/2<\/a>\.<\/li>/);
  assert.ok(!html.includes('href="javascript'));
  assert.equal(toText(body).split('\n\n')[1], 'Hello all,\nsee the plan (https://example.test/plan?a=1&b=2) <script>x</script>');
});
