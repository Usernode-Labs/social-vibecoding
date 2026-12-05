'use strict';

/**
 * #6041: what a link to another website is, read once by this server and
 * kept, so a message can draw a small preview card under itself.
 *
 * ── Never the reader's browser ─────────────────────────────────────────
 *
 * The browser asks POST /api/link-previews with the addresses a message
 * holds. Nothing about the other site is fetched by the reader: this server
 * reads the page once, stores the title, description, site name and one
 * small picture, and serves the picture from this app's own address. The
 * other site therefore learns who runs Homeroom, never who is reading.
 *
 * ── Reading someone else's page safely ─────────────────────────────────
 *
 * A URL is only read over http(s), on ports 80/443, without credentials, and
 * never one of Homeroom's own hosts. Its host is resolved once, every answer
 * is checked (loopback, private, link-local, CGNAT, ULA, multicast,
 * unspecified, and IPv4-mapped forms of those), and the connection is pinned
 * to the checked address so a second DNS answer cannot swap it. Redirects
 * are followed by hand, at most three, each hop checked again. Five seconds,
 * 512 KB of HTML, `text/html` only, a fixed User-Agent, no cookies.
 *
 * A picture is only taken when the page names one, is checked the same way,
 * must be PNG, JPEG, GIF or WebP by its magic bytes (never SVG), and is
 * capped at 1 MB.
 *
 * ── One answer for a day ───────────────────────────────────────────────
 *
 * A page that read well is kept for a day; one that could not be read (or
 * had no title) is kept as "no card" for an hour. A message may name at most
 * three uncached pages per request; the client asks again later for the
 * rest.
 */

const crypto = require('crypto');
const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const net = require('net');

const MAX_URL = 2048;
const MAX_HTML = 512 * 1024;
const MAX_IMAGE = 1024 * 1024;
const TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;
const MAX_FETCH_PER_REQUEST = 3;
const USER_AGENT = 'HomeroomLinkPreview/1.0';
const OK_TTL_HOURS = 24;
const FAIL_TTL_HOURS = 1;

const HOMEROOM_HOSTS = new Set(['onhomeroom.com', 'www.onhomeroom.com', 'app.onhomeroom.com', 'my.onhomeroom.com']);

/** The normalised address a preview is keyed by: no fragment, no whitespace. */
function normalizeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > MAX_URL) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '80' && url.port !== '443') return null;
  const host = url.hostname.toLowerCase();
  if (!host || HOMEROOM_HOSTS.has(host)) return null;
  url.hash = '';
  return url.toString();
}

function hashOf(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function ipv4Private(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 224) || a >= 240;
}

function ipv6Private(address) {
  const lower = address.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('ff')) return true;
  // IPv4-mapped (::ffff:1.2.3.4) and -compatible forms of a private v4.
  const mapped = lower.match(/:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return ipv4Private(mapped[1]);
  return false;
}

function addressPrivate(address) {
  const family = net.isIP(address);
  if (family === 4) return ipv4Private(address);
  if (family === 6) return ipv6Private(address);
  return true;
}

/** Resolve a host once and refuse it unless every answer is public. */
async function publicAddresses(url) {
  const host = url.hostname;
  let answers;
  try { answers = await dns.lookup(host, { all: true, verbatim: true }); } catch { return null; }
  if (!answers.length) return null;
  if (answers.some((answer) => addressPrivate(answer.address))) return null;
  return answers;
}

function requestOnce(url, answers, maxBytes) {
  return new Promise((resolve, reject) => {
    const pinned = answers[0];
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method: 'GET',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,image/*;q=0.8,*/*;q=0.1' },
      // The checked address is the only one the socket may use. Node asks
      // for the whole list (`all: true`) when it races addresses; either
      // shape is answered from the answers already checked.
      lookup: (_hostname, options, callback) => {
        if (options && options.all) {
          return callback(null, answers.map((answer) => ({ address: answer.address, family: answer.family })));
        }
        return callback(null, pinned.address, pinned.family);
      },
      timeout: TIMEOUT_MS,
    }, (res) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks), truncated: size >= maxBytes, url });
      };
      res.on('data', (chunk) => {
        if (done) return;
        size += chunk.length;
        if (size > maxBytes) { chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes))); res.destroy(); finish(); return; }
        chunks.push(chunk);
      });
      res.on('end', finish);
      res.on('error', (err) => { if (!done) { done = true; reject(err); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => reject(err));
    req.end();
  });
}

/** GET a URL through the guard, following redirects by hand. */
async function fetchGuarded(rawUrl, maxBytes) {
  let url = new URL(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!normalizeUrl(url.toString())) throw new Error('refused address');
    const answers = await publicAddresses(url);
    if (!answers) throw new Error('refused address');
    const res = await requestOnce(url, answers, maxBytes);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop === MAX_REDIRECTS) throw new Error('too many redirects');
      url = new URL(res.headers.location, url);
      continue;
    }
    return { ...res, finalUrl: url };
  }
  throw new Error('too many redirects');
}

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCodePoint(parseInt(code, 16)));
}

function cleanText(value, max) {
  const text = decodeEntities(String(value || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

function metaTags(html) {
  const out = [];
  const re = /<meta\b[^>]*>/gi;
  let match;
  while ((match = re.exec(html))) {
    const attrs = {};
    const attrRe = /([a-z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    let attr;
    while ((attr = attrRe.exec(match[0]))) attrs[attr[1].toLowerCase()] = attr[2] ?? attr[3] ?? attr[4] ?? '';
    out.push(attrs);
  }
  return out;
}

function metaOf(tags, key) {
  for (const attrs of tags) {
    if ((attrs.property || '').toLowerCase() === key || (attrs.name || '').toLowerCase() === key) return attrs.content || '';
  }
  return '';
}

/** The page's title, description, site name and picture, in the spec's order. */
function parsePage(html, finalUrl) {
  const tags = metaTags(html);
  const titleTag = cleanText((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1], 200);
  const title = cleanText(metaOf(tags, 'og:title'), 200) || cleanText(metaOf(tags, 'twitter:title'), 200) || titleTag;
  const description = cleanText(metaOf(tags, 'og:description'), 300)
    || cleanText(metaOf(tags, 'twitter:description'), 300)
    || cleanText(metaOf(tags, 'description'), 300);
  const siteName = cleanText(metaOf(tags, 'og:site_name'), 100) || cleanText(metaOf(tags, 'twitter:site'), 100);
  const imageRaw = metaOf(tags, 'og:image') || metaOf(tags, 'twitter:image');
  let imageUrl = null;
  if (imageRaw) {
    try { imageUrl = new URL(imageRaw, finalUrl.toString()).toString(); } catch { imageUrl = null; }
  }
  return { title, description, siteName, imageUrl };
}

function imageTypeOf(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

async function readPage(rawUrl) {
  const res = await fetchGuarded(rawUrl, MAX_HTML);
  if (res.status !== 200) throw new Error(`status ${res.status}`);
  const type = String(res.headers['content-type'] || '').toLowerCase();
  if (!type.startsWith('text/html') && !type.startsWith('application/xhtml+xml')) throw new Error('not html');
  const page = parsePage(res.body.toString('utf8'), res.finalUrl);
  if (!page.title) throw new Error('no title');
  let image = null;
  if (page.imageUrl) {
    try {
      const picture = await fetchGuarded(page.imageUrl, MAX_IMAGE);
      if (picture.status === 200) {
        const imageType = imageTypeOf(picture.body);
        if (imageType && picture.body.length && picture.body.length <= MAX_IMAGE) image = { type: imageType, bytes: picture.body };
      }
    } catch { image = null; }
  }
  return { ...page, image };
}

const inflight = new Map();

function readOnce(url) {
  if (inflight.has(url)) return inflight.get(url);
  const promise = readPage(url).finally(() => inflight.delete(url));
  inflight.set(url, promise);
  return promise;
}

async function cached(pool, hash) {
  const { rows } = await pool.query(
    'SELECT * FROM link_previews WHERE url_digest = $1 AND expires_at > NOW() LIMIT 1',
    [hash],
  );
  return rows[0] || null;
}

function shape(row) {
  return {
    url: row.url,
    available: !!row.ok,
    title: row.title || null,
    description: row.description || null,
    siteName: row.site_name || null,
    host: (() => { try { return new URL(row.url).hostname.toLowerCase(); } catch { return null; } })(),
    imageUrl: row.ok && row.image_bytes ? `/api/link-previews/image/${row.url_digest}` : null,
  };
}

async function store(pool, url, hash, result) {
  const ok = !!result;
  const hours = ok ? OK_TTL_HOURS : FAIL_TTL_HOURS;
  await pool.query('DELETE FROM link_previews WHERE expires_at <= NOW()');
  await pool.query(
    `INSERT INTO link_previews
       (url_digest, url, ok, title, description, site_name, image_type, image_bytes, fetched_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW() + ($9 || ' hours')::interval)
     ON CONFLICT (url_digest) DO UPDATE SET
       url = EXCLUDED.url, ok = EXCLUDED.ok, title = EXCLUDED.title,
       description = EXCLUDED.description, site_name = EXCLUDED.site_name,
       image_type = EXCLUDED.image_type, image_bytes = EXCLUDED.image_bytes,
       fetched_at = EXCLUDED.fetched_at, expires_at = EXCLUDED.expires_at`,
    [hash, url, ok, result?.title || null, result?.description || null, result?.siteName || null,
      result?.image?.type || null, result?.image?.bytes || null, String(hours)],
  );
}

/** The preview of each URL, in order: cache first, at most three new reads. */
async function resolve(pool, urls) {
  const out = [];
  let fetched = 0;
  for (const raw of urls) {
    const url = normalizeUrl(raw);
    if (!url) { out.push({ url: typeof raw === 'string' ? raw.slice(0, MAX_URL) : '', available: false }); continue; }
    const hash = hashOf(url);
    let row = await cached(pool, hash);
    if (!row && fetched < MAX_FETCH_PER_REQUEST) {
      fetched += 1;
      try {
        const result = await readOnce(url);
        await store(pool, url, hash, result);
      } catch {
        await store(pool, url, hash, null);
      }
      row = await cached(pool, hash);
    }
    out.push(row ? shape(row) : { url, available: false, host: new URL(url).hostname.toLowerCase(), imageUrl: null });
  }
  return out;
}

/** The stored picture for a preview, or null. */
async function image(pool, hash) {
  if (!/^[a-f0-9]{64}$/.test(String(hash || ''))) return null;
  const { rows } = await pool.query(
    'SELECT image_type, image_bytes FROM link_previews WHERE url_digest = $1 AND ok = TRUE AND image_bytes IS NOT NULL LIMIT 1',
    [hash],
  );
  return rows[0] || null;
}

module.exports = {
  MAX_URL,
  MAX_FETCH_PER_REQUEST,
  normalizeUrl,
  addressPrivate,
  parsePage,
  imageTypeOf,
  resolve,
  image,
};
