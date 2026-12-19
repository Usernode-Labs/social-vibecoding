'use strict';

// A request's link preview: what a chat app (Slack, iMessage, WhatsApp, X,
// Discord) draws when somebody pastes a request's address,
// `/app/<slug>/dev/issues/<N>`. A chat app fetches a link signed out, and
// signed out a request page opens the front page (on Homeroom's own project)
// or the project's page (on a public one), so every request link used to
// preview as that page's card and said nothing about which request it was.
//
//   requestTitle(row)          the request's title, as its page names it.
//   requestTags(row, app, { origin, canonical })
//                              the head tags for a request's page: its title,
//                              where it was asked, its own address and its
//                              picture.
//   requestDocumentTitle(row, app)
//                              the page's <title>.
//   requestPagePath(slug, row) its page's address.
//   requestPicturePath(slug, row)
//                              where its picture is served.
//   requestJpeg(row, app, { icon, address })
//                              the picture, 1200 x 630 JPEG (link-picture.js
//                              requestJpeg): the sky, the wordmark and
//                              address along the top, its title, and the
//                              project's icon and "A request on <project>" at
//                              the foot.
//
// The card shows the title and nothing else of the request: its text, who
// asked and its thread stay behind sign-in, where anybody who can open the
// project reads them. The text can name the person who asked. Neither the
// card nor its picture says whether the request is open or closed: a pasted
// card is kept, and a status in it goes stale. The description only stops
// offering a vote on a request that is already closed.
//
// Only a request on a project the public directory lists, or on Homeroom's
// own, gets any of this; routes/project-preview.js decides that, and every
// other address is the shell as `app.get('*')` serves it, so a link to a
// private project discloses nothing. A private request (private_requests,
// full admins only) is not in the requests table and never has a card.

const crypto = require('crypto');
const linkPicture = require('./link-picture');
const { projectName, escapeAttr, ORIGIN_RE } = require('./change-preview');

const WIDTH = linkPicture.WIDTH;
const HEIGHT = linkPicture.HEIGHT;
const TITLE_MAX = 200;

function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/** The request's title, as its page names it. */
function requestTitle(row) {
  const own = oneLine(row && row.title);
  const title = own || (row && row.number ? `Request #${row.number}` : 'A request');
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1).trimEnd()}…` : title;
}

/** A request's page. */
function requestPagePath(slug, row) {
  return `/app/${encodeURIComponent(slug)}/dev/issues/${Number(row.number)}`;
}

/**
 * Where the picture is served. `v` follows the title, so a chat app that
 * cached the card before somebody renamed the request fetches a new one.
 */
function requestPicturePath(slug, row) {
  const v = crypto.createHash('sha256').update(requestTitle(row)).digest('hex').slice(0, 8);
  return `/api/public/apps/${encodeURIComponent(slug)}/requests/${Number(row.number)}/picture.jpg?v=${v}`;
}

/** The line under the title: where it was asked, and what signing in opens. */
function requestDescription(row, app) {
  const project = projectName(app);
  const open = !row || row.state !== 'closed';
  return `A request on ${project}. ${open ? 'Sign in to read it and vote on it.' : 'Sign in to read it.'}`;
}

/**
 * The head tags for a request's page. `canonical` is the origin the page is
 * listed under (routes/project-preview.js listedOrigin); `origin` is where
 * the picture is fetched from.
 */
function requestTags(row, app, { origin, canonical = null } = {}) {
  const home = ORIGIN_RE.test(String(canonical || '')) ? canonical : origin;
  const title = requestTitle(row);
  const project = projectName(app);
  const description = requestDescription(row, app);
  const address = `${home}${requestPagePath(app.slug, row)}`;
  const image = `${origin}${requestPicturePath(app.slug, row)}`;
  const alt = project === 'Homeroom' ? `${title}, a request on Homeroom.` : `${title}, a request on ${project} on Homeroom.`;
  return [
    '<meta property="og:type" content="article">',
    '<meta property="og:site_name" content="Homeroom">',
    `<meta property="og:title" content="${escapeAttr(title)}">`,
    `<meta property="og:description" content="${escapeAttr(description)}">`,
    `<meta property="og:url" content="${escapeAttr(address)}">`,
    `<link rel="canonical" href="${escapeAttr(address)}">`,
    `<meta name="description" content="${escapeAttr(description)}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${escapeAttr(title)}">`,
    `<meta name="twitter:description" content="${escapeAttr(description)}">`,
    `<meta name="twitter:image" content="${escapeAttr(image)}">`,
    `<meta name="twitter:image:alt" content="${escapeAttr(alt)}">`,
    `<meta property="og:image" content="${escapeAttr(image)}">`,
    '<meta property="og:image:type" content="image/jpeg">',
    `<meta property="og:image:width" content="${WIDTH}">`,
    `<meta property="og:image:height" content="${HEIGHT}">`,
    `<meta property="og:image:alt" content="${escapeAttr(alt)}">`,
  ].join('\n');
}

/** The page's <title>: the request, then its project (once, for Homeroom's own). */
function requestDocumentTitle(row, app) {
  const project = projectName(app);
  return project === 'Homeroom' ? `${requestTitle(row)} · Homeroom` : `${requestTitle(row)} · ${project} · Homeroom`;
}

/**
 * The request's picture, 1200 x 630 JPEG bytes. `icon` is the project's icon
 * as image bytes, or null; `address` the host the card names.
 */
function requestJpeg(row, app, { icon = null, address = '' } = {}) {
  return linkPicture.requestJpeg({
    title: requestTitle(row),
    // A title wholly in a script the fonts leave out still names the request.
    fallback: row && row.number ? `Request #${row.number}` : 'A request',
    project: projectName(app),
    icon,
    address,
  });
}

module.exports = {
  requestTitle,
  requestDescription,
  requestTags,
  requestDocumentTitle,
  requestPagePath,
  requestPicturePath,
  requestJpeg,
};
