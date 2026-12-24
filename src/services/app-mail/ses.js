'use strict';

// Amazon SES, for the email apps send (./index.js). Three calls of its v2
// API, signed here with the signer minio already ships, so no AWS SDK:
//
//   POST /v2/email/outbound-emails     one message to one address
//   POST /v2/email/tenants             a community's own sending reputation
//   POST /v2/email/tenants/resources   lets that tenant use our address
//
// Every community is a tenant: SES watches each one's bounces and complaints
// apart and holds one without holding the others. Off until all six keys are
// set (docs/app-mail.md says where each comes from).

const crypto = require('crypto');
const { signV4 } = require('minio/dist/main/signing.js');
const { parseSender } = require('../mail/transports/brevo');

const TIMEOUT_MS = 8000;
const KEYS = Object.freeze({
  accessKey: 'APP_MAIL_SES_ACCESS_KEY_ID',
  secretKey: 'APP_MAIL_SES_SECRET_ACCESS_KEY',
  from: 'APP_MAIL_FROM',
  identityArn: 'APP_MAIL_SES_IDENTITY_ARN',
  configurationSet: 'APP_MAIL_SES_CONFIGURATION_SET',
  topicArn: 'APP_MAIL_SNS_TOPIC_ARN',
});

const ARN = /^arn:aws[a-z-]*:ses:([a-z0-9-]+):\d{12}:identity\/\S+$/;

/** The settings, or null while any is missing or this is a staging copy. */
function settings(env = process.env) {
  if (env.USERNODE_ENV === 'staging') return null;
  const s = Object.fromEntries(Object.entries(KEYS).map(([name, key]) => [name, String(env[key] || '').trim()]));
  const region = s.identityArn.match(ARN)?.[1];
  if (Object.values(s).some((v) => !v) || !region || !parseSender(s.from)) return null;
  return { ...s, region };
}

const missing = (env = process.env) => Object.values(KEYS).filter((key) => !String(env[key] || '').trim());

class SesError extends Error {
  constructor(status, name, message) {
    super(`${name || `HTTP ${status}`}: ${String(message || '').slice(0, 200)}`);
    this.status = status;
    this.code = name;
    // Not taken, and worth sending again later: too fast, their side is down,
    // or sending is held (the account's or this community's).
    this.later = status === 429 || status >= 500 || /paused|suspended/i.test(`${name} ${message}`);
  }
}

async function call(s, path, payload, { fetchImpl = globalThis.fetch, now = new Date() } = {}) {
  const host = `email.${s.region}.amazonaws.com`;
  const body = JSON.stringify(payload);
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const headers = {
    host,
    'x-amz-content-sha256': hash,
    'x-amz-date': now.toISOString().replace(/[-:]|\.\d{3}/g, ''),
  };
  const authorization = signV4({ method: 'POST', path, headers }, s.accessKey, s.secretKey, s.region, now, hash, 'ses');
  const { host: _host, ...sent } = headers;
  const response = await fetchImpl(`https://${host}${path}`, {
    method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { ...sent, authorization, 'content-type': 'application/json' },
  });
  const text = await response.text().catch(() => '');
  let answer = null;
  try { answer = JSON.parse(text); } catch { /* not JSON */ }
  if (!response.ok) {
    const name = String(response.headers.get('x-amzn-errortype') || answer?.__type || '').split(':')[0].split('#').pop();
    throw new SesError(response.status, name, answer?.message || answer?.Message || text);
  }
  return answer || {};
}

// "Riverside Run Club via Homeroom" <letters@…>: a display name is quoted, or
// an encoded word when it has a character outside ASCII.
function fromHeader(s, name) {
  const { email } = parseSender(s.from);
  // eslint-disable-next-line no-control-regex
  const clean = String(name || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80);
  if (!clean) return email;
  // eslint-disable-next-line no-control-regex
  const word = /^[\x20-\x7e]*$/.test(clean)
    ? `"${clean.replace(/["\\]/g, '\\$&')}"`
    : `=?UTF-8?B?${Buffer.from(clean).toString('base64')}?=`;
  return `${word} <${email}>`;
}

/** Send one message. Resolves its id; throws SesError, or a network error (which may have sent it). */
async function send(s, { tenant, to, fromName, subject, html, text, headers }, deps) {
  const data = (Data) => ({ Data, Charset: 'UTF-8' });
  const answer = await call(s, '/v2/email/outbound-emails', {
    FromEmailAddress: fromHeader(s, fromName),
    Destination: { ToAddresses: [to] },
    Content: { Simple: {
      Subject: data(subject),
      Body: { Text: data(text), Html: data(html) },
      ...(headers ? { Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })) } : {}),
    } },
    ConfigurationSetName: s.configurationSet,
    TenantName: tenant,
  }, deps);
  return answer.MessageId || null;
}

/** Make a community's tenant and let it use our address. Safe to run again. */
async function makeTenant(s, tenant, deps) {
  const once = (path, payload) => call(s, path, payload, deps).catch((err) => {
    if (err.code !== 'AlreadyExistsException') throw err;
  });
  await once('/v2/email/tenants', {
    TenantName: tenant,
    SuppressionAttributes: { SuppressedReasons: ['BOUNCE', 'COMPLAINT'], SuppressionScope: 'TENANT' },
  });
  const configurationSetArn = s.identityArn.replace(/:identity\/.*$/, `:configuration-set/${s.configurationSet}`);
  for (const ResourceArn of [s.identityArn, configurationSetArn]) {
    await once('/v2/email/tenants/resources', { TenantName: tenant, ResourceArn });
  }
}

// ── Reports ────────────────────────────────────────────────────────────
//
// SES tells us of a bounce or a complaint through an SNS topic, which posts
// to routes/app-mail.js. What makes a post Amazon's is its signature, checked
// with the certificate it names, and only at an SNS address.

const CERT_URL = /^https:\/\/sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?\/[A-Za-z0-9._/-]+\.pem$/;
const SIGNED = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
};
const certificates = new Map();

async function certificateOf(url, fetchImpl) {
  if (!certificates.has(url)) {
    const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`certificate HTTP ${response.status}`);
    if (certificates.size > 8) certificates.clear();
    certificates.set(url, await response.text());
  }
  return certificates.get(url);
}

/** Whether a post is a message of our own topic, signed by Amazon. */
async function isFromAmazon(message, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const fields = Object.hasOwn(SIGNED, message?.Type) ? SIGNED[message.Type] : null;
  const topic = String(env[KEYS.topicArn] || '').trim();
  if (!fields || !topic || message.TopicArn !== topic || !CERT_URL.test(message.SigningCertURL)) return false;
  const signed = fields.filter((f) => message[f] != null).map((f) => `${f}\n${message[f]}\n`).join('');
  const algorithm = message.SignatureVersion === '2' ? 'RSA-SHA256' : 'RSA-SHA1';
  try {
    const cert = await certificateOf(message.SigningCertURL, fetchImpl);
    return crypto.createVerify(algorithm).update(signed, 'utf8').verify(cert, String(message.Signature || ''), 'base64');
  } catch {
    return false;
  }
}

/** Say yes to the topic's one question, so its reports start. */
async function confirmTopic(message, { fetchImpl = globalThis.fetch } = {}) {
  const url = new URL(message.SubscribeURL);
  if (url.protocol !== 'https:' || !/^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(url.hostname)) return false;
  const response = await fetchImpl(url.href, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  await response.body?.cancel?.();
  return response.ok;
}

module.exports = { KEYS, settings, missing, send, makeTenant, fromHeader, isFromAmazon, confirmTopic, SesError };
