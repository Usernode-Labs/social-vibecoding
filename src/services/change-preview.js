'use strict';

// A shared change's link preview (request 7407): what a chat app (Slack,
// iMessage, WhatsApp, X) draws when somebody pastes a change's address,
// `/app/<slug>/dev/changes/<N>` or `/app/<slug>/dev/proposals/<id>`. Every
// such link used to preview as the front page's card (the bare promise and a
// cropped sky), so "please vote on this" and "this shipped" looked the same
// and said nothing about which change it was.
//
//   changeStatus(row)          what a change's card says it is: Up for a vote,
//                              Going live, Live, Closed or In progress, with
//                              the brand colour its pill is drawn in.
//   changeSummary(text)        the change's user-facing summary as one
//                              description line: its first sentences, cut at
//                              a sentence end (or a word, never mid-word)
//                              within DESCRIPTION_MAX characters.
//   changeTags(change, app, { origin, canonical })
//                              the head tags for a change's page: its title,
//                              summary, one address (by pull request number
//                              when it has one) and its picture.
//   changePicturePath(slug, change)
//                              where its picture is served, with the status
//                              in the address so a card made while it was up
//                              for a vote is fetched again once it is live.
//   changePng(change, app)     the picture, 1200 x 630 PNG: the brand's cream,
//                              the status pill, the title in Source Serif and
//                              the project's name beside the Homeroom
//                              wordmark.
//   brandPng()                 the same frame with the brand line: the front
//                              page's picture (LANDING_PICTURE in
//                              project-preview.js), drawn once and kept.
//
// Only a change on a project the public directory lists, and only one the
// project's board already shows anybody (up for a vote, going live, live,
// closed after it was proposed, or shared to the board), gets any of this;
// routes/project-preview.js decides that, and every other address is the
// shell as `app.get('*')` serves it, so a link to anything private
// discloses nothing.
//
// The words are drawn as outlines from the fonts in src/assets/link-preview
// (static instances of the shell's own Source Serif 4 and Geist, cut to the
// Latin letters and punctuation titles use), never as
// text elements left to the renderer: the server's image has no system
// fonts, so such text would come out blank or in whatever font was there.

const fs = require('fs');
const path = require('path');
const opentype = require('opentype.js');
const sharp = require('sharp');

const WIDTH = 1200;
const HEIGHT = 630;
const PAD = 80;
const DESCRIPTION_MAX = 155;
const TITLE_MAX = 200;

// The brand's palette (the Homeroom brand kit).
const CREAM = '#FFFEEA';
const INK = '#000000';
const YELLOW = '#FFEE6F';
const GREEN = '#A9CF97';
const PALE_YELLOW = '#FCFAB3';
const GREY = '#B9B9B9';

const BRAND_LINE = 'AI made everyone a builder. Homeroom makes building multiplayer.';

const ASSETS = path.join(__dirname, '..', 'assets', 'link-preview');
const LOGOTYPE_PATH = path.join(__dirname, '..', '..', 'public', 'brand', 'homeroom-logotype-black.png');

let fonts = null;
function loadFonts() {
  if (!fonts) {
    const parse = (file) => {
      const buf = fs.readFileSync(path.join(ASSETS, file));
      return opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    };
    fonts = { serif: parse('source-serif-4-460.ttf'), sans: parse('geist-500.ttf') };
  }
  return fonts;
}

// A change's status as its card says it. `promoted` is up for a vote; a
// change closed without a vote still reads Closed.
const STATUS = Object.freeze({
  promoted: { key: 'vote', label: 'Up for a vote', color: YELLOW },
  merging: { key: 'merging', label: 'Going live', color: YELLOW },
  merged: { key: 'live', label: 'Live', color: GREEN },
  archived: { key: 'closed', label: 'Closed', color: GREY },
  closed: { key: 'closed', label: 'Closed', color: GREY },
  active: { key: 'progress', label: 'In progress', color: PALE_YELLOW },
  paused: { key: 'progress', label: 'In progress', color: PALE_YELLOW },
});

function changeStatus(row) {
  const status = row && typeof row.status === 'string' ? row.status : '';
  return Object.prototype.hasOwnProperty.call(STATUS, status) ? STATUS[status] : STATUS.active;
}

function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/** The change's title, as every other screen names it. */
function changeTitle(row) {
  const own = oneLine(row && (row.pr_title || row.proposed_pr_title || row.session_title));
  const title = own || (row && row.pr_number ? `Change #${row.pr_number}` : 'A change');
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1).trimEnd()}…` : title;
}

// Markdown down to the words a reader sees: no links' addresses, no
// emphasis marks, no headings' hashes, no code fences.
function plainText(markdown) {
  return oneLine(String(markdown || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_`~]/g, ''));
}

/**
 * The summary as one description line: whole sentences while they fit in
 * DESCRIPTION_MAX characters; when even the first does not, cut at the last
 * whole word before the limit, with an ellipsis (#6115: a preview cut a
 * summary mid-sentence, and mid-word reads worse).
 */
function changeSummary(markdown, max = DESCRIPTION_MAX) {
  const text = plainText(markdown);
  if (!text) return '';
  if (text.length <= max) return text;
  const sentences = text.match(/[^.!?…]+[.!?…]+(?=\s|$)/g) || [];
  let out = '';
  for (const s of sentences) {
    const next = `${out}${out ? ' ' : ''}${s.trim()}`;
    if (next.length > max) break;
    out = next;
  }
  if (out) return out;
  const cut = text.slice(0, max - 1);
  const at = cut.lastIndexOf(' ');
  return `${(at > max / 2 ? cut.slice(0, at) : cut).replace(/[\s,;:–—-]+$/, '')}…`;
}

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/;

/** A change's page by the address it is listed under: its pull request number when it has one. */
function changePagePath(slug, row) {
  const base = `/app/${encodeURIComponent(slug)}/dev`;
  return row.pr_number ? `${base}/changes/${row.pr_number}` : `${base}/proposals/${row.id}`;
}

/**
 * Where the picture is served. `v` is the status and the moment the change
 * last moved on (`moved_at`: merged, closed or put up for a vote), so a
 * chat app that cached the card while it was up for a vote fetches a new one
 * once it is live or closed.
 */
function changePicturePath(slug, row) {
  const moved = row.moved_at instanceof Date ? row.moved_at.getTime() : Date.parse(row.moved_at || '');
  const stamp = Number.isFinite(moved) ? Math.floor(moved / 1000).toString(36) : '0';
  return `/api/public/apps/${encodeURIComponent(slug)}/changes/${row.id}/picture.png?v=${changeStatus(row).key}-${stamp}`;
}

/** The project's name, as its card says it. */
function projectName(app) {
  return oneLine(app && (app.name || app.slug)) || 'a project';
}

/**
 * The head tags for a change's page. `canonical` is the origin the page is
 * listed under (routes/project-preview.js listedOrigin); `origin` is where the
 * picture is fetched from.
 */
function changeTags(row, app, { origin, canonical = null } = {}) {
  const home = ORIGIN_RE.test(String(canonical || '')) ? canonical : origin;
  const title = changeTitle(row);
  const status = changeStatus(row);
  const project = projectName(app);
  const summary = changeSummary(row.pr_summary_md);
  const description = summary || `${status.label}: a change to ${project}, made together on Homeroom.`;
  const address = `${home}${changePagePath(app.slug, row)}`;
  const image = `${origin}${changePicturePath(app.slug, row)}`;
  const alt = `${title}. ${status.label}, a change to ${project} on Homeroom.`;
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
    '<meta property="og:image:type" content="image/png">',
    `<meta property="og:image:width" content="${WIDTH}">`,
    `<meta property="og:image:height" content="${HEIGHT}">`,
    `<meta property="og:image:alt" content="${escapeAttr(alt)}">`,
  ].join('\n');
}

/** The page's <title>: the change, then its project. */
function changeDocumentTitle(row, app) {
  return `${changeTitle(row)} · ${projectName(app)} · Homeroom`;
}

// ── Drawing ──────────────────────────────────────────────────────────────

// One run of text as an outline: each glyph placed by its advance, kerning
// and the given tracking (em fraction, negative tightens).
function runPath(font, text, x, y, size, tracking = 0) {
  const scale = size / font.unitsPerEm;
  const glyphs = font.stringToGlyphs(text);
  let pen = x;
  const parts = [];
  for (let i = 0; i < glyphs.length; i += 1) {
    const glyph = glyphs[i];
    // Anything `drawable` let through that still has no glyph is skipped
    // rather than drawn as a box.
    if (glyph.index === 0) continue;
    parts.push(glyph.getPath(pen, y, size).toPathData(2));
    pen += (glyph.advanceWidth || 0) * scale + tracking * size;
    if (i + 1 < glyphs.length) pen += font.getKerningValue(glyph, glyphs[i + 1]) * scale;
  }
  return { d: parts.join(''), width: pen - x - (glyphs.length ? tracking * size : 0) };
}

// The text without the characters the font does not carry (an emoji, a
// script the fonts leave out), and the spaces they leave closed up, so a
// title is never drawn with boxes or holes in it.
function drawable(font, text) {
  return oneLine(Array.from(String(text || '')).filter((ch) => /\s/.test(ch) || font.charToGlyphIndex(ch) > 0).join(''));
}

function runWidth(font, text, size, tracking = 0) {
  return runPath(font, text, 0, 0, size, tracking).width;
}

// Words into lines no wider than `width`; a word wider than a line alone is
// cut by characters.
function wrap(font, text, size, width, tracking) {
  const lines = [];
  let line = '';
  for (const word of oneLine(text).split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (runWidth(font, next, size, tracking) <= width) { line = next; continue; }
    if (line) lines.push(line);
    line = word;
    while (runWidth(font, line, size, tracking) > width && line.length > 1) {
      let cut = line.length - 1;
      while (cut > 1 && runWidth(font, line.slice(0, cut), size, tracking) > width) cut -= 1;
      lines.push(line.slice(0, cut));
      line = line.slice(cut);
    }
  }
  if (line) lines.push(line);
  return lines;
}

// The title at the largest size that fits in `maxLines`, else the smallest
// size with its last line ending in an ellipsis.
function fitTitle(font, text, width, maxLines) {
  const tracking = -0.035;
  for (const size of [84, 76, 68, 60, 54]) {
    const lines = wrap(font, text, size, width, tracking);
    if (lines.length <= maxLines) return { size, lines, tracking };
  }
  const size = 54;
  const lines = wrap(font, text, size, width, tracking).slice(0, maxLines);
  let last = lines[maxLines - 1];
  while (last.length > 1 && runWidth(font, `${last}…`, size, tracking) > width) last = last.slice(0, -1).trimEnd();
  lines[maxLines - 1] = `${last.replace(/[\s,;:.–—-]+$/, '')}…`;
  return { size, lines, tracking };
}

function pillSvg(font, label, color, x, y) {
  const size = 28;
  const padX = 24;
  const height = 52;
  const text = runPath(font, label, x + padX, y + height / 2 + size * 0.36, size);
  const width = text.width + padX * 2;
  return {
    svg: `<rect x="${x}" y="${y}" width="${width.toFixed(1)}" height="${height}" rx="${height / 2}" fill="${color}"/>`
      + `<path d="${text.d}" fill="${INK}"/>`,
    width,
    height,
  };
}

// The frame every picture shares: cream, a big serif text block, and a footer
// line in Geist on the left. The wordmark is composited on the right after.
function frameSvg({ pill, heading, fallback = 'Homeroom', footer, maxLines }) {
  const { serif, sans } = loadFonts();
  const parts = [`<rect width="${WIDTH}" height="${HEIGHT}" fill="${CREAM}"/>`];
  let top = PAD;
  if (pill) {
    const drawn = pillSvg(sans, pill.label, pill.color, PAD, top);
    parts.push(drawn.svg);
    top += drawn.height + 36;
  }
  const textWidth = WIDTH - PAD * 2;
  const { size, lines, tracking } = fitTitle(serif, drawable(serif, heading) || fallback, textWidth, maxLines);
  const lineHeight = size * 1.06;
  let baseline = top + size * 0.82;
  for (const line of lines) {
    parts.push(`<path d="${runPath(serif, line, PAD, baseline, size, tracking).d}" fill="${INK}"/>`);
    baseline += lineHeight;
  }
  if (footer) {
    const footSize = 30;
    let foot = drawable(sans, footer);
    const whole = foot;
    const footMax = WIDTH - PAD * 2 - 280;
    while (foot.length > 1 && runWidth(sans, foot, footSize) > footMax) foot = foot.slice(0, -1);
    if (foot !== whole) foot = `${foot.trimEnd()}…`;
    parts.push(`<path d="${runPath(sans, foot, PAD, HEIGHT - PAD, footSize).d}" fill="${INK}"/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">${parts.join('')}</svg>`;
}

async function render(svg) {
  const logoWidth = 230;
  const logo = await sharp(LOGOTYPE_PATH).resize({ width: logoWidth }).png().toBuffer();
  const { height: logoHeight } = await sharp(logo).metadata();
  return sharp(Buffer.from(svg))
    .composite([{ input: logo, left: WIDTH - PAD - logoWidth, top: HEIGHT - PAD - logoHeight + 8 }])
    .png({ compressionLevel: 9, palette: true })
    .toBuffer();
}

/** The change's picture, 1200 x 630 PNG bytes. */
function changePng(row, app) {
  const status = changeStatus(row);
  return render(frameSvg({
    pill: status,
    heading: changeTitle(row),
    // A title wholly in a script the fonts leave out still names the change.
    fallback: row.pr_number ? `Change #${row.pr_number}` : 'A change',
    footer: `A change to ${projectName(app)}`,
    maxLines: 3,
  }));
}

/** The brand's own picture, for a page with none of its own. */
function brandPng() {
  return render(frameSvg({ heading: BRAND_LINE, footer: 'www.homeroom.app', maxLines: 4 }));
}

module.exports = {
  changeStatus,
  changeTitle,
  changeSummary,
  changeTags,
  changeDocumentTitle,
  changePagePath,
  changePicturePath,
  changePng,
  brandPng,
  BRAND_LINE,
  DESCRIPTION_MAX,
  WIDTH,
  HEIGHT,
};
