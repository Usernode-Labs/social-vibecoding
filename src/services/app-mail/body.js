'use strict';

// What an app writes in an issue, as an email's html and text. The app hands
// over plain text with a few marks, never HTML: every character of it is
// escaped here and the only addresses it can link are http(s).
//
//   # Heading    - a list line    **bold**    [words](https://…)    https://…

const P = 'margin:0 0 16px;font-size:16px;line-height:25px;color:#1c1c1e';
const H = 'margin:24px 0 8px;font-size:19px;line-height:26px;font-weight:700;color:#1c1c1e';
const A = 'color:#0a6ee0';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s()<>"]{1,1000})\)|(https?:\/\/[^\s<>"]{1,1000}[^\s<>".,;:!?)])/g;

// Links are found between the bold marks, so neither lands inside the other.
const inline = (line) => line.split(/(\*\*[^*\n]{1,500}\*\*)/)
  .map((part, i) => (i % 2 ? `<strong>${links(part.slice(2, -2))}</strong>` : links(part))).join('');

function links(line) {
  let out = '';
  let from = 0;
  for (const m of line.matchAll(LINK)) {
    out += esc(line.slice(from, m.index));
    const url = m[2] || m[3];
    out += `<a href="${esc(url)}" style="${A}">${esc(m[1] || url)}</a>`;
    from = m.index + m[0].length;
  }
  return out + esc(line.slice(from));
}

const blocksOf = (body) => String(body || '').replace(/\r\n?/g, '\n').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);

function blockHtml(block) {
  const heading = block.match(/^#{1,3} +(.+)$/);
  if (heading) return `<h2 style="${H}">${inline(heading[1])}</h2>`;
  const lines = block.split('\n');
  if (lines.every((l) => /^[-*] +\S/.test(l))) {
    return `<ul style="margin:0 0 16px;padding-left:22px">${lines.map((l) => `<li style="${P};margin-bottom:6px">${inline(l.replace(/^[-*] +/, ''))}</li>`).join('')}</ul>`;
  }
  return `<p style="${P}">${lines.map(inline).join('<br>')}</p>`;
}

const toHtml = (body) => blocksOf(body).map(blockHtml).join('');

const toText = (body) => blocksOf(body).map((b) => b
  .replace(/^#{1,3} +/, '')
  .replace(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s()<>"]{1,1000})\)/g, '$1 ($2)')
  .replace(/\*\*([^*\n]{1,500})\*\*/g, '$1')).join('\n\n');

module.exports = { toHtml, toText };
