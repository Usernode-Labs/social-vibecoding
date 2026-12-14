'use strict';

// #6049 item 3: the signed-out report form (notice and action, DSA Art. 16).
//
//   GET  /report[?link=<url>]   the form: a link to what is reported, a
//        reason, an explanation, an optional email and a statement that the
//        notice is made in good faith.
//   POST /report                files it in the moderation queue
//        (services/moderation.js submitNotice) and answers with a page.
//
// A standalone page the server writes, like the unsubscribe page
// (routes/activity-mail.js): it loads no shell bundle and no script, so it
// works for anybody, signed in or not, and its words stay in code
// (frontend/locales/README.md). It is always a signed-out notice: a session
// is never read, so a page elsewhere that posts here files nothing in
// anybody's name. Mounted before authMiddleware. Limits: ten an hour per
// address (publicReportLimiter), then the service's (submitNotice), listed
// above NOTICE_LIMITS in services/moderation.js.

const express = require('express');
const { getPool } = require('../db/pool');
const svc = require('../services/moderation');
const log = require('../services/logger');
const { clientIp } = require('../services/client-ip');

const REASONS = [
  ['child_safety', 'Child safety'],
  ['unsafe_content', 'Illegal or unsafe content'],
  ['harassment', 'Harassment or bullying'],
  ['hate', 'Hate'],
  ['threats', 'Threats or violence'],
  ['sexual_content', 'Sexual content'],
  ['scam', 'Scam or fraud'],
  ['spam', 'Spam'],
  ['impersonation', 'Impersonation'],
  ['other', 'Something else, such as an intellectual property notice'],
];
const TERMS_URL = 'https://onhomeroom.com/legal/terms-of-service';

const PAGE_STYLE = 'font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;'
  + 'max-width:520px;margin:48px auto;padding:0 16px;color:#1c1c1e;line-height:1.5;background:#fff';
const LABEL = 'display:block;font-weight:600;margin:18px 0 6px';
const FIELD = 'box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid #c7c7cc;border-radius:10px;'
  + 'font:inherit;color:inherit;background:#fff';
const HINT = 'display:block;color:#5c5c63;font-size:14px;margin:4px 0 0';
const BUTTON = 'margin-top:22px;padding:11px 20px;border-radius:999px;border:0;background:#0a6ee0;color:#fff;'
  + 'font:inherit;font-weight:600;cursor:pointer';
const ERROR = 'padding:10px 12px;border-radius:10px;background:#fdecec;color:#8a1c1c;margin:16px 0';
const CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function page(title, body) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + `<title>${esc(title)} · Homeroom</title><meta name="robots" content="noindex"></head>`
    + `<body style="${PAGE_STYLE}"><main><h1 style="font-size:24px;margin:0 0 8px">${esc(title)}</h1>${body}</main></body></html>`;
}

function send(res, status, title, body) {
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': CSP,
  });
  res.status(status).type('html').send(page(title, body));
}

function form(values = {}, error = '') {
  const v = (key) => (typeof values[key] === 'string' ? values[key] : '');
  const options = ['<option value="">Choose a reason</option>']
    .concat(REASONS.map(([key, label]) => `<option value="${key}"${v('reason') === key ? ' selected' : ''}>${esc(label)}</option>`))
    .join('');
  return '<p>Tell us about something on Homeroom that you believe is illegal or breaks our '
    + `<a href="${TERMS_URL}" target="_blank" rel="noopener noreferrer">Terms of Service</a>. `
    + 'You do not need an account. A person on the Homeroom team reviews every report.</p>'
    + (error ? `<p role="alert" id="report-error" style="${ERROR}">${esc(error)}</p>` : '')
    + '<form method="post" action="/report" id="public-report-form">'
    + `<label for="report-link" style="${LABEL}">Link to what you are reporting</label>`
    + `<input id="report-link" name="link" type="text" inputmode="url" required maxlength="2000" autocomplete="off" value="${esc(v('link'))}" style="${FIELD}" aria-describedby="report-link-hint">`
    + `<span id="report-link-hint" style="${HINT}">A project, a profile, a request or a change. Copy it from your browser's address bar.</span>`
    + `<label for="report-reason" style="${LABEL}">Reason</label>`
    + `<select id="report-reason" name="reason" required style="${FIELD}">${options}</select>`
    + `<label for="report-detail" style="${LABEL}">Why should it be removed?</label>`
    + `<textarea id="report-detail" name="detail" required maxlength="1000" rows="5" style="${FIELD}" aria-describedby="report-detail-hint">${esc(v('detail'))}</textarea>`
    + `<span id="report-detail-hint" style="${HINT}">Say what is wrong and, if you can, which law or rule it breaks. At most 1,000 characters.</span>`
    + `<label for="report-email" style="${LABEL}">Your email (optional)</label>`
    + `<input id="report-email" name="email" type="email" maxlength="254" autocomplete="email" value="${esc(v('email'))}" style="${FIELD}" aria-describedby="report-email-hint">`
    + `<span id="report-email-hint" style="${HINT}">Only if you would like us to be able to reply. We use it for this report alone.</span>`
    // A field people never see: a form-filling script fills it in.
    + '<div aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden">'
    + '<label for="report-website">Leave this empty</label><input id="report-website" name="website" type="text" tabindex="-1" autocomplete="off"></div>'
    + `<label style="display:flex;gap:10px;align-items:flex-start;margin-top:18px"><input type="checkbox" name="confirm" value="yes" required style="margin-top:4px"${v('confirm') === 'yes' ? ' checked' : ''}>`
    + '<span>I believe the information in this report is accurate and complete.</span></label>'
    + `<button type="submit" style="${BUTTON}">Send report</button>`
    + '</form>';
}

function sendRefusal(res, text) {
  const status = res.statusCode >= 400 ? res.statusCode : 429;
  send(res, status, 'Report something', `<p role="alert" style="${ERROR}">${esc(text)}</p>`
    + '<p><a href="/report">Back to the form</a></p>');
}

function publicReportRoutes(config, { pool = getPool(config), limiter = null } = {}) {
  const router = express.Router();
  const gate = limiter || require('../middleware/rate-limits').publicReportLimiter;
  const body = express.urlencoded({ extended: false, limit: '16kb', parameterLimit: 20 });

  router.get('/report', (req, res) => {
    const link = typeof req.query.link === 'string' ? req.query.link.slice(0, 2000) : '';
    send(res, 200, 'Report something', form({ link }));
  });

  router.post('/report', body, gate, async (req, res) => {
    const values = req.body && typeof req.body === 'object' ? req.body : {};
    const field = (key) => (typeof values[key] === 'string' ? values[key] : '');
    const retry = (status, error) => send(res, status, 'Report something', form({
      link: field('link'), reason: field('reason'), detail: field('detail'), email: field('email'), confirm: field('confirm'),
    }, error));
    // A filled hidden field is a script: it is answered as if received, and
    // nothing is filed.
    if (field('website')) return send(res, 202, 'Report received', '<p>Thank you. A person on the Homeroom team will review it.</p>');
    if (field('confirm') !== 'yes') return retry(400, 'Please confirm that the report is accurate and complete.');
    try {
      const receipt = await svc.submitNotice(pool, {
        link: field('link'), reason: field('reason'), detail: field('detail'), email: field('email'), ip: clientIp(req),
      }, { config });
      return send(res, 202, 'Report received',
        `<p id="report-received">Thank you. Your report is number <strong>${esc(receipt.id)}</strong>. `
        + 'A person on the Homeroom team will review it.</p>'
        + (field('email').trim() ? '<p>If we need more from you, or to tell you what we decided, we will write to the address you gave.</p>' : '')
        + '<p><a href="/report">Report something else</a></p>');
    } catch (err) {
      if (err instanceof svc.ModerationError) {
        if (err.status === 429) return sendRefusal(res.status(429), err.message);
        const text = err.status === 404
          ? 'We could not find anything that can be reported at that link. Check that it opens for somebody who is not signed in.'
          : err.message;
        return retry(err.status || 400, text);
      }
      log.error('moderation', 'Signed-out report failed', { message: err.message });
      return retry(500, 'Something went wrong. Please try again in a minute.');
    }
  });

  return router;
}

module.exports = { publicReportRoutes, sendRefusal, REASONS };
