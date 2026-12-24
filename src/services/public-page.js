'use strict';

// A small page of the server's own, for somebody with no account: one card
// with an app's icon, its name, a line or two and at most one form or button.
// The public link (routes/community-apps.js) and an app's email pages
// (routes/app-mail.js) are drawn with it. It loads no shell, no script and
// nothing from anywhere else, and says so in its headers.

const crypto = require('crypto');
const emojiTile = require('./emoji-tile');

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const STYLE = [
  ':root{color-scheme:light dark;--bg:#f5f5f7;--card:#fff;--ink:#1c1c1e;--muted:#68686c;--line:#d1d1d6;--accent:#0a6ee0}',
  '@media (prefers-color-scheme:dark){:root{--bg:#000;--card:#1c1c1e;--ink:#f5f5f7;--muted:#98989f;--line:#48484a}}',
  '*{box-sizing:border-box}',
  'body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px;padding:24px 16px;background:var(--bg);color:var(--ink);font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
  'main{width:100%;max-width:400px;padding:28px 24px;border-radius:20px;background:var(--card);text-align:center}',
  '.icon{display:flex;align-items:center;justify-content:center;width:72px;height:72px;margin:0 auto 16px;border-radius:18px;background:var(--bg);overflow:hidden;font-size:32px;font-weight:700}',
  '.icon img{width:100%;height:100%;object-fit:cover}',
  'h1{margin:0 0 6px;font-size:22px;line-height:28px}',
  'p{margin:0 0 16px;color:var(--muted)}',
  'form{margin:0}',
  'label{display:block;margin:0 0 6px;text-align:left;font-size:14px;font-weight:600}',
  'input{width:100%;min-height:48px;margin:0 0 12px;padding:0 14px;border:1px solid var(--line);border-radius:12px;background:var(--card);color:inherit;font:inherit}',
  '.go{display:flex;align-items:center;justify-content:center;width:100%;min-height:48px;padding:0 20px;border:0;border-radius:999px;background:var(--accent);color:#fff;font:inherit;font-weight:650;text-decoration:none;cursor:pointer}',
  '.small{margin:14px 0 0;font-size:13px}',
  '.home{color:var(--muted);font-size:13px;text-decoration:none}',
].join('\n');
const STYLE_HASH = `'sha256-${crypto.createHash('sha256').update(STYLE).digest('base64')}'`;

/** An app's picture: its own image, its emoji's tile, or its first letter. */
function iconOf(app) {
  const src = app.icon_image_id ? `/app-icons/${app.icon_image_id}`
    : app.icon_emoji ? emojiTile.tilePath(app.icon_emoji, app.icon_color) : null;
  return { src, letter: [...String(app.name || '?').trim()][0]?.toUpperCase() || '?' };
}

/**
 * The document. `app` draws the picture; `heading`, `lines` and `action` are
 * plain text and are escaped here. `action`: { href, label } or
 * { post, label, email } for a form. `card` puts a link preview in the head;
 * `forward` sends the reader on at once.
 */
function page({ app = null, heading, lines = [], action = null, small = null, card = null, forward = null }) {
  const icon = app ? iconOf(app) : null;
  const picture = !icon ? '' : `<div class="icon">${icon.src ? `<img src="${escapeHtml(icon.src)}" alt="">` : escapeHtml(icon.letter)}</div>`;
  const go = !action ? '' : action.href
    ? `<a class="go" href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a>`
    : `<form method="post" action="${escapeHtml(action.post)}">${action.email
      ? `<label for="email">${escapeHtml(action.email)}</label><input id="email" name="email" type="email" autocomplete="email" required maxlength="254">` : ''}`
      + `<button class="go" type="submit">${escapeHtml(action.label)}</button></form>`;
  const meta = !card ? '' : [
    ['property', 'og:type', 'website'], ['property', 'og:site_name', 'Homeroom'],
    ['property', 'og:title', card.title], ['property', 'og:description', card.description],
    ...(card.origin && icon?.src ? [['property', 'og:image', card.origin + icon.src]] : []),
    ['name', 'twitter:card', 'summary'], ['name', 'twitter:title', card.title], ['name', 'twitter:description', card.description],
  ].map(([key, name, value]) => `<meta ${key}="${name}" content="${escapeHtml(value)}">`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(heading)}</title>
${meta}${forward ? `\n<meta http-equiv="refresh" content="0;url=${escapeHtml(forward)}">` : ''}
<style>${STYLE}</style></head><body>
<main>${picture}<h1>${escapeHtml(heading)}</h1>${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')}${go}${small ? `<p class="small">${escapeHtml(small)}</p>` : ''}</main>
<a class="home" href="/">Made on Homeroom</a>
</body></html>`;
}

function send(res, status, content) {
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex',
    'Content-Security-Policy': `default-src 'none'; img-src 'self'; style-src ${STYLE_HASH}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  });
  return res.status(status).type('html').send(page(content));
}

module.exports = { send, page, iconOf, escapeHtml };
