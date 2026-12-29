'use strict';

// The frontend build for apps made on the new framework (framework v2, step
// 2: app-reviews/STEP2-FRONTEND-DESIGN.md A5; build step 2). It turns a
// commit's tree into the files the shared frontend server serves, and stores
// them through framework2/frontend-store.js. Nothing an existing app does
// calls it: an existing app's frontend is still served by its own server,
// from its own image.
//
// What it does, in order:
//   1. Takes the frontend: every file under public/, served at the address
//      "/" + its path below public/ (as a starter's express.static does).
//      Each path must pass frontend-store's rule, so `..`, NUL and a file
//      under /usernode-bridge/, /usernode-native/, /usernode-tailwind/ or
//      /_homeroom/ refuse the build.
//   2. Fills the project's name and words.json into public/index.html with
//      template.js fillPage, as a starter's server.js does on every request.
//   3. Compiles public/tailwind.css when the project has
//      styles/tailwind-input.css, with the same Tailwind (3.4.17) and the
//      same command line as a starter's image build (`npm run build:css`:
//      tailwindcss -c tailwind.config.js -i styles/tailwind-input.css
//      -o public/tailwind.css --minify). It runs in the platform, so it runs
//      no code of the project's: the config is the starter's own, written by
//      template.js, and a project whose tailwind.config.js differs from it
//      is refused rather than run (an image build or the Wasm runner's
//      stylesheet guest runs a project's config only inside a sandbox). The
//      input stylesheet may not name another file (@import, @config,
//      @plugin).
//   4. Gives every file but a page a second name carrying its content hash
//      (app.js and app.<hash>.js, the same bytes), marked immutable, and
//      points each page's <script src> and <link href> at those names; the
//      first names stay, so a script that imports a file by its own name
//      still finds it.
//   5. Stamps each page with <meta name="usernode-api-version"> (part A4).
//   6. Stores the files and their list (storeBuild).
//
// buildFrontend is pure apart from the stylesheet's child process; the
// tests compare what it makes with its input byte for byte.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const store = require('./frontend-store');

const FRONTEND_DIR = 'public/';
const STYLESHEET_INPUT = 'styles/tailwind-input.css';
const STYLESHEET_CONFIG = 'tailwind.config.js';
const STYLESHEET_PATH = 'tailwind.css';
const WORDS_PATH = 'words.json';
const API_VERSION_META = 'usernode-api-version';
const VISITORS_META = 'usernode-visitors';
// Files a frontend may have; each but a page is stored under two names.
const MAX_FILES = 1000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const STYLESHEET_TIMEOUT_MS = 60 * 1000;
// Hex digits of the content hash in a file's second name.
const NAME_HASH_LEN = 12;

const TYPES = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
}));

function refuse(code, message) {
  return Object.assign(new Error(message), { code });
}

function typeOf(filePath) {
  return TYPES.get(path.posix.extname(filePath).toLowerCase()) || 'application/octet-stream';
}

const isPage = (filePath) => /\.html?$/i.test(filePath);
const bytesOf = (content) => (Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'));

// The starter's own Tailwind config, as template.js writes it: the one config
// the build compiles with.
const { tailwindConfig, fillPage } = require('../shared/starter-page');
function starterTailwindConfig() { return tailwindConfig; }

// CSS with its comments taken out, for the at-rule check.
function withoutCssComments(css) {
  return css.replace(/\/\*[\s\S]*?(\*\/|$)/g, ' ');
}

/** Why an input stylesheet cannot be compiled here, or null. */
function stylesheetProblem(css) {
  const found = /@(import|config|plugin)\b/i.exec(withoutCssComments(css));
  return found ? `the input stylesheet may not use @${found[1].toLowerCase()}` : null;
}

/**
 * public/tailwind.css for a project, compiled as its image build would:
 * the Tailwind CLI the platform ships (the same 3.4.17 the starter pins),
 * the starter's config, the project's input stylesheet, and its pages and
 * scripts as the content Tailwind reads. In a temporary directory of its
 * own, in a child process, with nothing of the platform's environment.
 */
async function compileStylesheet({ input, content }, { timeoutMs = STYLESHEET_TIMEOUT_MS } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-css-'));
  try {
    const write = (rel, bytes) => {
      const at = path.join(dir, rel);
      if (!at.startsWith(dir + path.sep)) throw refuse('frontend_path', `Not a project path: ${rel}`);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, bytes, { flag: 'wx' });
    };
    write(STYLESHEET_CONFIG, tailwindConfig);
    write(STYLESHEET_INPUT, input);
    // The config's content globs: ./public/**/*.html and ./public/**/*.js.
    for (const f of content) write(`${FRONTEND_DIR}${f.path}`, f.bytes);
    const cli = require.resolve('tailwindcss/lib/cli.js');
    const started = Date.now();
    await new Promise((resolve, reject) => {
      execFile(process.execPath, [cli, '-c', STYLESHEET_CONFIG, '-i', STYLESHEET_INPUT, '-o', `${FRONTEND_DIR}${STYLESHEET_PATH}`, '--minify'], {
        cwd: dir, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true,
        env: { PATH: process.env.PATH || '', HOME: dir, NODE_ENV: 'production', BROWSERSLIST_IGNORE_OLD_DATA: '1' },
      }, (err, _stdout, stderr) => {
        if (err) reject(refuse('frontend_stylesheet', `The stylesheet did not compile: ${String(stderr || err.message).trim().slice(0, 400)}`));
        else resolve();
      });
    });
    return { bytes: fs.readFileSync(path.join(dir, FRONTEND_DIR, STYLESHEET_PATH)), ms: Date.now() - started };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** `name.ext` as `name.<hash>.ext` (a dotfile or a name with no extension gets the hash last). */
function hashedName(filePath, sha256) {
  const dir = path.posix.dirname(filePath);
  const base = path.posix.basename(filePath);
  const ext = path.posix.extname(base);
  const stem = ext && ext !== base ? base.slice(0, -ext.length) : base;
  const named = `${stem}.${sha256.slice(0, NAME_HASH_LEN)}${ext && ext !== base ? ext : ''}`;
  return dir === '.' ? named : `${dir}/${named}`;
}

// A page's text, split into what may be rewritten and its comments, which
// are kept exactly as they are.
function outsideComments(html, fn) {
  return html.split(/(<!--[\s\S]*?-->)/g).map((part, i) => (i % 2 ? part : fn(part))).join('');
}

/**
 * A page with its <script src> and <link href> pointed at the files' hashed
 * names. Only a reference to one of this frontend's own files changes, by
 * root path ("/app.js") or relative to the page ("app.js", "./app.js"); one
 * with a query or a fragment, another origin or a data: address is left.
 */
function pointAtHashedNames(html, pagePath, aliases) {
  const pageDir = path.posix.dirname(pagePath);
  const target = (ref) => {
    if (!ref || /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//') || /[?#]/.test(ref)) return null;
    let resolved;
    if (ref.startsWith('/')) resolved = ref.slice(1);
    else resolved = path.posix.normalize(pageDir === '.' ? ref : `${pageDir}/${ref}`);
    return aliases.get(resolved) || null;
  };
  return outsideComments(html, (part) => part.replace(/<(script|link)\b[^>]*>/gi, (tag, name) => {
    const attr = name.toLowerCase() === 'script' ? 'src' : 'href';
    return tag.replace(new RegExp(`(\\s${attr}\\s*=\\s*)("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'), (whole, lead, _v, dq, sq, bare) => {
      const ref = dq ?? sq ?? bare;
      const hashed = target(ref);
      if (!hashed) return whole;
      const quote = dq != null ? '"' : sq != null ? "'" : '"';
      return `${lead}${quote}/${hashed}${quote}`;
    });
  }));
}

/**
 * A page with the API version stamped right after its <head> tag, and, when
 * `visitors`, that a table is open to people outside the project: the bar the
 * bridge shows them (usernode-bridge.js, `membersOnly`) says otherwise.
 */
function stampApiVersion(html, apiVersion, pagePath, visitors = false) {
  for (const meta of [API_VERSION_META, VISITORS_META]) {
    if (new RegExp(`name\\s*=\\s*["']?${meta}`, 'i').test(html)) {
      throw refuse('frontend_api_version', `${pagePath} already names ${meta}: the build stamps it`);
    }
  }
  let stamped = false;
  const out = outsideComments(html, (part) => (stamped ? part : part.replace(/<head\b[^>]*>/i, (tag) => {
    stamped = true;
    return `${tag}\n<meta name="${API_VERSION_META}" content="${apiVersion}">${visitors ? `\n<meta name="${VISITORS_META}" content="read">` : ''}`;
  })));
  if (!stamped) throw refuse('frontend_api_version', `${pagePath} has no <head> to stamp the API version in`);
  return out;
}

// Refuses a frontend over the limits on files and bytes.
function withinLimits(files) {
  if (files.length > MAX_FILES) throw refuse('frontend_too_large', `The frontend has more than ${MAX_FILES} files`);
  let total = 0;
  for (const f of files) {
    if (f.bytes.length > MAX_FILE_BYTES) throw refuse('frontend_too_large', `${f.path} is larger than ${MAX_FILE_BYTES} bytes`);
    total += f.bytes.length;
  }
  if (total > MAX_TOTAL_BYTES) throw refuse('frontend_too_large', `The frontend is larger than ${MAX_TOTAL_BYTES} bytes`);
}

/**
 * The served files of a commit's tree. `tree` is [{ path, content }] with
 * repository paths ("public/index.html", "words.json"); `content` a Buffer or
 * a string. Answers { files: [{ path, bytes, type, immutable }], stylesheet:
 * { made, ms } }, or throws an Error with a `code` saying why the build is
 * refused.
 */
async function buildFrontend(tree, { appName, apiVersion, visitors = false, compile = compileStylesheet } = {}) {
  if (typeof appName !== 'string' || !appName.trim()) throw new Error('buildFrontend needs the project\'s name');
  if (!Number.isInteger(apiVersion) || apiVersion < 1 || apiVersion > 2147483647) throw new Error('buildFrontend needs the API version, an integer from 1');
  const byPath = new Map();
  for (const f of tree) {
    if (typeof f.path !== 'string' || f.path.includes('\0') || f.path.split('/').includes('..')) {
      throw refuse('frontend_path', `Not a project path: ${JSON.stringify(String(f.path).slice(0, 80))}`);
    }
    byPath.set(f.path, f.content);
  }

  // 1. The frontend, under public/.
  const source = [];
  for (const [repoPath, content] of byPath) {
    if (!repoPath.startsWith(FRONTEND_DIR)) continue;
    const served = repoPath.slice(FRONTEND_DIR.length);
    // A stylesheet left in the tree is the build's to make (the starters'
    // .gitignore leaves it out): the one compiled below replaces it.
    if (served === STYLESHEET_PATH && byPath.has(STYLESHEET_INPUT)) continue;
    store.checkPath(served);
    source.push({ path: served, bytes: bytesOf(content) });
  }
  if (!source.some((f) => f.path === 'index.html')) throw refuse('frontend_no_page', 'The frontend has no public/index.html');

  // 2. The project's name and words, as a starter's server.js fills them.
  const filled = fillPage([
    { path: 'public/index.html', content: source.find((f) => f.path === 'index.html').bytes.toString('utf8') },
    ...(byPath.has(WORDS_PATH) ? [{ path: WORDS_PATH, content: bytesOf(byPath.get(WORDS_PATH)).toString('utf8') }] : []),
  ], { appName }).find((f) => f.path === 'public/index.html').content;
  const files = source.map((f) => (f.path === 'index.html' ? { ...f, bytes: Buffer.from(filled, 'utf8') } : f));

  // Limits before any compiling, then again with the stylesheet.
  withinLimits(files);

  // 3. The stylesheet.
  let stylesheet = { made: false, ms: null };
  if (byPath.has(STYLESHEET_INPUT)) {
    const own = byPath.get(STYLESHEET_CONFIG);
    if (own != null && bytesOf(own).toString('utf8') !== tailwindConfig) {
      throw refuse('frontend_tailwind_config', 'tailwind.config.js differs from the starter\'s: the frontend build compiles with the starter\'s config only');
    }
    const input = bytesOf(byPath.get(STYLESHEET_INPUT)).toString('utf8');
    const problem = stylesheetProblem(input);
    if (problem) throw refuse('frontend_stylesheet', `styles/tailwind-input.css: ${problem}`);
    // What the image build reads: the pages as committed, before the fill.
    const content = source.filter((f) => /\.(html|js)$/.test(f.path));
    const made = await compile({ input, content });
    files.push({ path: STYLESHEET_PATH, bytes: made.bytes });
    stylesheet = { made: true, ms: made.ms };
  }

  // Limits, on what will be stored (the stylesheet included).
  withinLimits(files);

  // 4. Hashed names for every file but a page.
  const paths = new Set(files.map((f) => f.path));
  const aliases = new Map();
  const out = [];
  for (const f of files) {
    if (isPage(f.path)) continue;
    const named = hashedName(f.path, store.sha256(f.bytes));
    if (paths.has(named)) throw refuse('frontend_path', `${named} is both a file and ${f.path}'s hashed name`);
    store.checkPath(named);
    aliases.set(f.path, named);
    out.push({ path: named, bytes: f.bytes, type: typeOf(f.path), immutable: true });
  }

  // 4 and 5 for the pages, then every file under its own name.
  for (const f of files) {
    if (!isPage(f.path)) {
      out.push({ path: f.path, bytes: f.bytes, type: typeOf(f.path), immutable: false });
      continue;
    }
    const html = stampApiVersion(pointAtHashedNames(f.bytes.toString('utf8'), f.path, aliases), apiVersion, f.path, visitors);
    out.push({ path: f.path, bytes: Buffer.from(html, 'utf8'), type: typeOf(f.path), immutable: false });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: out, stylesheet };
}

/** Stores a build for an app: { sha256, list }, the hash a release names. */
async function storeBuild(pool, appId, build) {
  return store.storeFrontend(pool, appId, build.files);
}

module.exports = {
  FRONTEND_DIR, STYLESHEET_INPUT, STYLESHEET_CONFIG, STYLESHEET_PATH, API_VERSION_META, VISITORS_META,
  MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, NAME_HASH_LEN,
  typeOf, hashedName, stylesheetProblem, starterTailwindConfig, pointAtHashedNames, stampApiVersion,
  compileStylesheet, buildFrontend, storeBuild,
};
