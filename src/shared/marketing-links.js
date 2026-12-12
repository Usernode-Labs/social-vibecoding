'use strict';

const DEFAULT_MARKETING_BASE_URL = 'https://onhomeroom.com';

// Homeroom's own privacy notice, on the marketing site beside the rest of
// its legal pages. The sign-in screens name it next to the terms, and
// Settings › About links to it (#5094, #5106); both read it from
// GET /api/public/waitlist/options, so the address is decided here once.
const PRIVACY_NOTICE_PATH = '/legal/privacy-notice';

// Trim a configured origin down to something safe to concatenate a path
// onto: no surrounding whitespace, no trailing slash. A value that is empty
// or not a string falls back rather than producing `undefined/waitlist`.
function normalizeBaseUrl(value, fallback = DEFAULT_MARKETING_BASE_URL) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const base = trimmed || fallback;
  return String(base).replace(/\/+$/, '');
}

// The marketing site's FRONT DOOR, with no path at all.
//
// The logged-out landing says what this place is in one sentence, which is
// the right length for a first screen and far too short for somebody weighing
// up whether to join. `siteUrl` is where that person goes to read the long
// version — the same site the invite link lands on, minus the form.
//
// Never null: normalizeBaseUrl always falls back.
// It returns the origin with no trailing slash, so a caller that wants a path
// concatenates one and a caller that wants the home page uses it as is.
function siteUrl(config) {
  return normalizeBaseUrl(config && config.marketingBaseUrl);
}

// The privacy notice's address. Never null: with
// MARKETING_BASE_URL unset it is https://onhomeroom.com/legal/privacy-notice.
function privacyNoticeUrl(config) {
  return `${siteUrl(config)}${PRIVACY_NOTICE_PATH}`;
}

module.exports = { DEFAULT_MARKETING_BASE_URL, PRIVACY_NOTICE_PATH, normalizeBaseUrl, siteUrl, privacyNoticeUrl };
