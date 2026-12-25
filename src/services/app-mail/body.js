'use strict';

// What an app writes in an issue, as an email's html and text. The app hands
// over plain text with a few marks, never HTML: every character of it is
// escaped here and the only addresses it can link are http(s).
//
//   # Heading    - a list line    **bold**    [words](https://…)    https://…
//   ![what it shows](https://…/app-files/…)   a picture, on a line of its own
//
// `look` (./look.js inkOf) gives the colours and type, or null for Homeroom's.

const PLAIN = { ink: '#1c1c1e', link: '#0a6ee0', heading: null };
const styles = ({ ink, link, heading }) => ({
  p: `margin:0 0 16px;font-size:16px;line-height:25px;color:${ink}`,
  h: `margin:24px 0 8px;${heading ? `font-family:${heading};` : ''}font-size:${heading ? '22px;line-height:28px' : '19px;line-height:26px'};font-weight:700;color:${ink}`,
  a: `color:${link}`,
  img: 'display:block;width:100%;max-width:552px;height:auto;border:0;border-radius:10px',
});

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s()<>"]{1,1000})\)|(https?:\/\/[^\s<>"]{1,1000}[^\s<>".,;:!?)])/g;

const PICTURE = /^!\[([^\]\n]{0,200})\]\((https:\/\/[^\s()<>"]{1,1000})\)$/;

// Links are found between the bold marks, so neither lands inside the other.
const inline = (line, s) => line.split(/(\*\*[^*\n]{1,500}\*\*)/)
  .map((part, i) => (i % 2 ? `<strong>${links(part.slice(2, -2), s)}</strong>` : links(part, s))).join('');

function links(line, s) {
  let out = '';
  let from = 0;
  for (const m of line.matchAll(LINK)) {
    out += esc(line.slice(from, m.index));
    const url = m[2] || m[3];
    out += `<a href="${esc(url)}" style="${s.a}">${esc(m[1] || url)}</a>`;
    from = m.index + m[0].length;
  }
  return out + esc(line.slice(from));
}

const blocksOf = (body) => String(body || '').replace(/\r\n?/g, '\n').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);

function blockHtml(block, s) {
  const picture = block.match(PICTURE);
  if (picture) return `<p style="margin:0 0 16px"><img src="${esc(picture[2])}" width="552" alt="${esc(picture[1])}" style="${s.img}"></p>`;
  const heading = block.match(/^#{1,3} +(.+)$/);
  if (heading) return `<h2 style="${s.h}">${inline(heading[1], s)}</h2>`;
  const lines = block.split('\n');
  if (lines.every((l) => /^[-*] +\S/.test(l))) {
    return `<ul style="margin:0 0 16px;padding-left:22px">${lines.map((l) => `<li style="${s.p};margin-bottom:6px">${inline(l.replace(/^[-*] +/, ''), s)}</li>`).join('')}</ul>`;
  }
  return `<p style="${s.p}">${lines.map((l) => inline(l, s)).join('<br>')}</p>`;
}

const toHtml = (body, look = null) => {
  const s = styles(look || PLAIN);
  return blocksOf(body).map((b) => blockHtml(b, s)).join('');
};

/** The addresses of the pictures in it. */
const picturesIn = (body) => blocksOf(body).map((b) => b.match(PICTURE)?.[2]).filter(Boolean);

const toText = (body) => blocksOf(body).map((b) => b
  .replace(PICTURE, '$1')
  .replace(/^#{1,3} +/, '')
  .replace(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s()<>"]{1,1000})\)/g, '$1 ($2)')
  .replace(/\*\*([^*\n]{1,500})\*\*/g, '$1')).filter(Boolean).join('\n\n');

module.exports = { toHtml, toText, picturesIn };
