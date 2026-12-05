'use strict';

// The public changelog, `/changelog` (frontend/src/features/guest/
// changelog.tsx), as a search engine reads it: the shell document with the
// page's own title, description and one address in its head, put there the
// way the page about private communities gets its own (services/
// communities-page.js, services/project-preview.js withPreview).

const { withPreview } = require('./project-preview');

const CHANGELOG_PATH = '/changelog';

// The page's own words: its headline and one sentence saying what it is
// (frontend/locales/en/auth.json `guest.changelog.title` and
// `guest.changelog.description`). A test keeps them equal to those entries.
const TITLE = 'Changelog';
const DESCRIPTION = 'What went live on Homeroom, day by day.';

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A plain origin (`https://host` or `https://host:port`), or null. */
function plainOrigin(origin) {
  return /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(String(origin || '')) ? String(origin) : null;
}

/** The page's one address, or null without a configured origin. */
function changelogUrl(origin) {
  const base = plainOrigin(origin);
  return base ? `${base}${CHANGELOG_PATH}` : null;
}

/**
 * The head tags of the changelog. `origin` is the platform's CONFIGURED
 * address on production, and null on a staging copy or with none
 * configured: nothing here reads the request's Host.
 */
function changelogTags(origin) {
  const url = changelogUrl(origin);
  const tags = [
    `<meta name="description" content="${escapeAttr(DESCRIPTION)}">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="Homeroom">',
    `<meta property="og:title" content="${escapeAttr(TITLE)}">`,
    `<meta property="og:description" content="${escapeAttr(DESCRIPTION)}">`,
  ];
  if (url) {
    tags.push(
      `<meta property="og:url" content="${escapeAttr(url)}">`,
      `<link rel="canonical" href="${escapeAttr(url)}">`,
    );
  }
  return tags.join('\n');
}

/** The shell document as the changelog. */
function withChangelogHead(html, origin) {
  return withPreview(html, changelogTags(origin), TITLE);
}

module.exports = {
  CHANGELOG_PATH,
  TITLE,
  DESCRIPTION,
  changelogUrl,
  changelogTags,
  withChangelogHead,
};
