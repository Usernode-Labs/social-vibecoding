'use strict';

// How an app's email looks: the community's own header, colours and type in
// place of Homeroom's logo and card (docs/app-mail.md, "A look of its own").
//
// The app names a few things and never writes markup. Everything it names is
// checked here and comes out as a layout the stored template goes into, so the
// words Homeroom adds (why it arrived, the unsubscribe link) are the ones the
// admins wrote, whatever the email looks like.
//
// Pictures are files the app keeps in Homeroom's storage and nothing else. A
// picture anywhere else could tell its server who opened the email.

const { USERNODE_DOMAIN } = require('../caddy');

const MAX_PICTURES = 12;
const COLOUR = /^#[0-9a-f]{6}$/i;
const FILE = new RegExp(`^https://${USERNODE_DOMAIN.replace(/\./g, '\\.')}/app-files/([a-f0-9]{32})$`);
// Type a mail program has: a web font would be a request from the reader.
const SANS = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const TYPES = Object.freeze({
  plain: { heading: SANS, body: SANS },
  serif: { heading: "Georgia,'Times New Roman',serif", body: SANS },
  rounded: { heading: "'Arial Rounded MT Bold','Trebuchet MS',Verdana,sans-serif", body: "'Trebuchet MS',Verdana,sans-serif" },
});
// The small print's ink in the stored template (email-template-seeds.js).
const SMALL_INK = '#68686c';
const READABLE = 4.5;

const NOT_OURS = 'A picture in an email must be one this app keeps in Homeroom\'s file storage, shared publicly.';
const refuse = (message) => ({ ok: false, status: 400, code: 'bad_look', message });
// The layout is a template, so a brace in a name must not begin a field.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;');

function brightness(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [light, dark] = [brightness(a), brightness(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** The look an app asked for, checked: `{ ok, look }`, with `look` null when it asked for none. */
function checkLook(input) {
  if (input === undefined || input === null) return { ok: true, look: null };
  if (typeof input !== 'object' || Array.isArray(input)) return refuse('look must be an object.');
  const name = typeof input.name === 'string' ? input.name.replace(/\s+/g, ' ').trim() : '';
  if (!name || name.length > 80) return refuse('look.name is required: who the email is from, at most 80 characters.');
  const colours = input.colors && typeof input.colors === 'object' ? input.colors : {};
  const colors = {};
  for (const key of ['page', 'header', 'ink', 'link']) {
    if (!COLOUR.test(colours[key])) return refuse(`look.colors.${key} is required, as #RRGGBB.`);
    colors[key] = colours[key].toLowerCase();
  }
  const pairs = [['ink', colors.ink, colors.page], ['link', colors.link, colors.page], ['ink', colors.ink, colors.header]];
  for (const [key, ink, on] of pairs) {
    if (contrast(ink, on) < READABLE) return refuse(`look.colors.${key} is too close to what is behind it to read.`);
  }
  if (contrast(SMALL_INK, colors.page) < READABLE) return refuse('look.colors.page must be a light colour.');
  const type = input.type === undefined ? 'plain' : input.type;
  if (!Object.hasOwn(TYPES, type)) return refuse(`look.type must be one of ${Object.keys(TYPES).join(', ')}.`);
  if (input.picture != null && !FILE.test(input.picture)) return refuse(NOT_OURS);
  return { ok: true, look: { name, colors, type, picture: input.picture || null } };
}

const fileId = (url) => FILE.exec(url)?.[1] || null;

/** Whether every picture is a public one of this app's own, not a preview's. */
async function checkPictures(db, appId, urls) {
  const ids = [...new Set(urls.map(fileId))];
  if (ids.includes(null)) return { ...refuse(NOT_OURS), code: 'bad_picture' };
  if (ids.length > MAX_PICTURES) return { ...refuse(`An email can have at most ${MAX_PICTURES} pictures.`), code: 'bad_picture' };
  if (!ids.length) return { ok: true };
  const { rows: [{ n }] } = await db.query(
    `SELECT COUNT(*)::int AS n FROM app_files
      WHERE app_id = $1 AND id = ANY($2::text[]) AND visibility = 'public' AND NOT staging AND content_type LIKE 'image/%'`, [appId, ids]);
  return n === ids.length ? { ok: true } : { ...refuse(NOT_OURS), code: 'bad_picture' };
}

// A colour part of the way from one to another, for the line above the footer.
const between = (from, to, part) => '#' + [1, 3, 5].map((i) => {
  const [a, b] = [from, to].map((c) => parseInt(c.slice(i, i + 2), 16));
  return Math.round(a + (b - a) * part).toString(16).padStart(2, '0');
}).join('');

/** The layout for a look: the document the stored template's words go into. */
function layoutOf({ name, colors, type, picture }) {
  const font = TYPES[type];
  const table = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:${colors.page};font-family:${font.body};font-size:16px;line-height:25px;color:${colors.ink}">`
    + '{{#if preheader}}<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:transparent">{{preheader}}</div>{{/if}}'
    + `<table ${table} bgcolor="${colors.page}" style="background:${colors.page}"><tr><td align="center">`
    + `<table ${table} style="max-width:600px">`
    + `<tr><td bgcolor="${colors.header}" style="background:${colors.header};padding:24px 24px ${picture ? '12px' : '24px'};text-align:left">`
    + `<p style="margin:0;font-family:${font.heading};font-size:28px;line-height:33px;font-weight:700;color:${colors.ink}">${esc(name)}</p></td></tr>`
    + (picture ? `<tr><td bgcolor="${colors.header}" style="background:${colors.header}"><img src="${esc(picture)}" width="600" alt="" style="display:block;width:100%;height:auto;border:0"></td></tr>` : '')
    + '<tr><td style="padding:24px;text-align:left">{{content}}'
    + `<div style="margin:16px 0 0;padding-top:16px;border-top:1px solid ${between(colors.page, colors.ink, 0.16)};font-size:12px;line-height:18px;color:${SMALL_INK}">{{why}}</div>`
    + '</td></tr></table></td></tr></table></body></html>';
  return { html, text: '{{content}}' };
}

/** What body.js needs to colour the words by. */
const inkOf = (look) => (look ? { ink: look.colors.ink, link: look.colors.link, heading: TYPES[look.type].heading } : null);

module.exports = { checkLook, checkPictures, layoutOf, inkOf, contrast, MAX_PICTURES, TYPES };
