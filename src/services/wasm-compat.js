'use strict';

// What the Wasm backend (runtime/wasm) does not give an app yet, as rules
// over the app's server source. Wasm in production (wasm-production.js)
// runs them on the commit it is about to switch to: a release whose server
// code meets one stays on Node, with the reason on its admin row, instead
// of going live on Wasm with a feature quietly off or failing per request.
//
// These are the runtime's gaps, kept here and only here: when the runtime
// closes one (an `Intl` in the engine, the module build taking the image
// build's files, a jobs component for timers), its rule is deleted, and
// nothing else changes. runtime/wasm/README.md ("What differs from the same
// code on Node, known") describes the gaps themselves.
//
// What fails loudly already has no rule: a package or Node module the
// runtime does not carry (child_process, net, ws, zlib, …) fails the
// module build by name, a cipher throws, and an app whose start fails
// fails its setup. State an app keeps in memory between requests is read
// apart, with a parser (wasm-state-guard.js), from the same files.
//
// The scan reads the files the module's bundle is made of: the server
// entry the runner picks (server.js, else package.json's main) and every
// project file it requires or imports, never the frontend in public/ (a
// browser has `Intl`, timers and the rest). Comments are skipped, and so is
// text inside quotes unless a rule reads strings, so a page's script
// written in a template literal is not read as server code.

const fs = require('fs');
const path = require('path');

// The settings a production pass carries, on top of what the runner sets
// itself: a twin's names (wasm-previews.js `twinEnv`) and the platform's
// settings a production container gets from its tokens (wasm-production.js
// `platformEnv`), which production's runners let the app call.
const PASS_ENV = Object.freeze([
  'USERNODE_APP_NAME', 'USERNODE_APP_SLUG', 'USERNODE_PLATFORM_ORIGIN',
  'USERNODE_ENV', 'USERNODE_APP_ID', 'USERNODE_JWT_PUBLIC_KEY', 'USERNODE_GUEST_JWT_PUBLIC_KEY',
  'USERNODE_LLM_PROXY_URL', 'USERNODE_LLM_PROXY_TOKEN',
  'USERNODE_PLATFORM_API_URL', 'USERNODE_PLATFORM_API_V1_URL',
  'USERNODE_STORAGE_URL', 'USERNODE_STORAGE_TOKEN',
  'USERNODE_GROUPS_URL', 'USERNODE_GROUPS_TOKEN',
]);

// The starter's live updates (app-templates' live-updates.js): its timer is
// the stream's heartbeat, which the runner keeps itself.
const TIMERS_ALLOWED_IN = Object.freeze(['live-updates.js']);
// A timer whose callback only aborts a call (`setTimeout(() => c.abort(), 5000)`,
// a time limit) or only exits (`setTimeout(() => process.exit(1), 1000)` after a
// failed start). The guest answers the call it guards before any timer fires,
// so the limit never aborts it (the runner's own limit bounds the call); and a
// failed start already fails the module's setup, loudly.
const HARMLESS_TIMER_RE = /^setTimeout\s*\(\s*(?:\(\s*\)|[\w$]+)\s*=>\s*\{?\s*(?:[\w$.]+\s*\.\s*abort|process\s*\.\s*exit)\s*\([^)]*\)\s*;?\s*\}?\s*,/;

// The digests the runner computes for the guest's crypto (runtime/wasm/
// runner/src/calls.rs `digest_of`, `hmac_of`). Node takes the name in any case.
const DIGESTS = Object.freeze(['md5', 'sha1', 'sha256', 'sha384', 'sha512']);
const DIGEST_RE = /(?<![\w$])create(?:Hash|Hmac)\s*\(\s*(['"`])([^'"`\n$]+)\1/;

const FS_WRITES = 'writeFile|appendFile|createWriteStream|mkdir|mkdtemp|unlink|rmdir|rm|rename|copyFile|cp|symlink|link|chmod|chown|truncate|utimes';
const FS_WRITE_RE = new RegExp(`^(?:${FS_WRITES})(?:Sync)?$`);

const SOURCE_EXT = ['.js', '.cjs', '.mjs'];
const MAX_FILES = 400;
const MAX_FILE_BYTES = 2 << 20;
const PER_RULE_PLACES = 3;
const MAX_REASON = 590;

// ── Reading a source file ───────────────────────────────────────────────

// Words after which a `/` starts a regular expression, not a division.
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/**
 * A source split for the rules: `code` is the text with comments, and the
 * insides of strings, template literals and regular expressions, turned to
 * spaces (a template's `${…}` stays code); `bare` keeps the strings and
 * blanks only comments. Both keep every newline and offset, so a match's
 * index gives its line. `strings` lists each quoted string's value.
 */
function lex(src) {
  const code = src.split('');
  const bare = src.split('');
  const strings = [];
  const blank = (arr, from, to) => { for (let k = from; k < to; k++) if (arr[k] !== '\n') arr[k] = ' '; };
  let i = 0;
  let last = ''; // the last significant character outside literals ('' at start)
  let lastWord = '';
  const braces = []; // for each open `{`: true when it opened a template's `${`
  const n = src.length;
  const startsRegex = () => (last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last) || REGEX_AFTER_WORD.has(lastWord));
  const template = (from) => {
    // From after a backtick (or a `}` closing a `${`) to the closing backtick or the next `${`.
    let k = from;
    while (k < n) {
      if (src[k] === '\\') { k += 2; continue; }
      if (src[k] === '`') { blank(code, from, k); return { end: k + 1, open: false }; }
      if (src[k] === '$' && src[k + 1] === '{') { blank(code, from, k); return { end: k + 2, open: true }; }
      k++;
    }
    blank(code, from, n);
    return { end: n, open: false };
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      let k = i; while (k < n && src[k] !== '\n') k++;
      blank(code, i, k); blank(bare, i, k); i = k; continue;
    }
    if (c === '/' && d === '*') {
      let k = src.indexOf('*/', i + 2); k = k < 0 ? n : k + 2;
      blank(code, i, k); blank(bare, i, k); i = k; continue;
    }
    if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < n && src[k] !== c && src[k] !== '\n') k += src[k] === '\\' ? 2 : 1;
      strings.push({ value: src.slice(i + 1, k), index: i });
      blank(code, i + 1, k); i = k + 1; last = c; lastWord = ''; continue;
    }
    if (c === '`') {
      const t = template(i + 1);
      strings.push({ value: src.slice(i + 1, t.end - (t.open ? 2 : 1)), index: i });
      if (t.open) braces.push(true);
      i = t.end; last = '`'; lastWord = ''; continue;
    }
    if (c === '/' && startsRegex()) {
      let k = i + 1; let cls = false;
      while (k < n && src[k] !== '\n') {
        if (src[k] === '\\') { k += 2; continue; }
        if (src[k] === '[') cls = true; else if (src[k] === ']') cls = false;
        else if (src[k] === '/' && !cls) break;
        k++;
      }
      blank(code, i + 1, k); i = k + 1; last = '/'; lastWord = ''; continue;
    }
    if (c === '{') braces.push(false);
    if (c === '}' && braces.length) {
      if (braces.pop()) {
        const t = template(i + 1);
        if (t.open) braces.push(true);
        i = t.end; last = '`'; lastWord = ''; continue;
      }
    }
    if (/[A-Za-z_$]/.test(c)) {
      let k = i; while (k < n && /[\w$]/.test(src[k])) k++;
      lastWord = src.slice(i, k); last = 'a'; i = k; continue;
    }
    if (!/\s/.test(c)) { last = c; lastWord = ''; }
    i++;
  }
  return { code: code.join(''), bare: bare.join(''), strings };
}

function lineOf(src, index) {
  let line = 1;
  for (let k = 0; k < index && k < src.length; k++) if (src.charCodeAt(k) === 10) line++;
  return line;
}

// ── The bundle's files ──────────────────────────────────────────────────

const inside = (root, p) => { const r = path.relative(root, p); return r && !r.startsWith('..') && !path.isAbsolute(r); };

function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

function readPackage(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { return null; }
}

/** The server entry the runner builds from (runner/src/bundle.rs `prepare`), relative, or null. */
function entryOf(root) {
  if (isFile(path.join(root, 'server.js'))) return 'server.js';
  const main = readPackage(root)?.main;
  if (typeof main !== 'string') return null;
  const m = main.replace(/^\.\//, '');
  return [m, `${m}.js`, `${m}/index.js`].find((c) => inside(root, path.join(root, c)) && isFile(path.join(root, c))) || null;
}

function resolveLocal(root, fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  if (!inside(root, base) || base.split(path.sep).includes('node_modules')) return null;
  const tries = [base, ...SOURCE_EXT.map((x) => base + x), ...SOURCE_EXT.map((x) => path.join(base, `index${x}`))];
  return tries.find((p) => SOURCE_EXT.includes(path.extname(p)) && isFile(p)) || null;
}

// require('./x'), import … from './x', import './x', export … from './x', import('./x').
const LOCAL_SPEC_RE = /(?:\brequire\s*\(\s*|\bimport\s*\(\s*|\bfrom\s+|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]*)\1/g;

/** Every project file the bundle is made of, from the entry: [{ rel, src, lexed }]. */
function serverFiles(root) {
  const entry = entryOf(root);
  if (!entry) return [];
  const out = [];
  const seen = new Set();
  const queue = [path.join(root, entry)];
  while (queue.length && out.length < MAX_FILES) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    let src;
    try {
      if (fs.statSync(file).size > MAX_FILE_BYTES) continue;
      src = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    const lexed = lex(src);
    out.push({ rel: path.relative(root, file).split(path.sep).join('/'), src, lexed });
    for (const m of lexed.bare.matchAll(LOCAL_SPEC_RE)) {
      const next = resolveLocal(root, file, m[2]);
      if (next && !seen.has(next)) queue.push(next);
    }
  }
  return out;
}

// ── The rules ───────────────────────────────────────────────────────────

/** Matches of `re` in `text`, as places: [{ index, what }]. */
function matches(text, re, what = (m) => m[0]) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  return [...text.matchAll(new RegExp(re.source, flags))].map((m) => ({ index: m.index, what: what(m) }));
}

// The names a file binds to Node's fs: whole-module names (`fs`, `fsp`) and
// functions taken from it (`const { writeFileSync } = require('fs')`).
const FS_SPEC = String.raw`['"](?:node:)?fs(?:\/promises)?['"]`;
const FS_REQUIRE = String.raw`require\s*\(\s*${FS_SPEC}\s*\)`;
const FS_WHOLE_RE = new RegExp(String.raw`\b(?:const|let|var)\s+([\w$]+)\s*=\s*${FS_REQUIRE}|\bimport\s+(?:\*\s+as\s+)?([\w$]+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*${FS_SPEC}`, 'g');
const FS_PICKED_RE = new RegExp(String.raw`\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*${FS_REQUIRE}(\s*\.\s*promises)?|\bimport\s*(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*${FS_SPEC}`, 'g');
// `require('fs').writeFileSync(…)`, with no name between.
const FS_INLINE_RE = new RegExp(String.raw`${FS_REQUIRE}\s*(?:\.\s*promises\s*)?\.\s*([A-Za-z]+)\s*\(`);

function fsBindings(bare) {
  const modules = new Set();
  const functions = new Map(); // local name -> fs function
  for (const m of bare.matchAll(FS_WHOLE_RE)) modules.add(m[1] || m[2]);
  for (const m of bare.matchAll(FS_PICKED_RE)) {
    for (const part of String(m[1] ?? m[3] ?? '').split(',')) {
      const [orig, local] = part.split(/\s*:\s*|\s+as\s+/).map((s) => s.trim());
      if (!/^[\w$]+$/.test(orig || '')) continue;
      const name = /^[\w$]+$/.test(local || '') ? local : orig;
      if (orig === 'promises') modules.add(name);
      else functions.set(name, orig);
    }
  }
  return { modules, functions };
}

// The image build's steps, `npm run` followed: true when every step is the
// Tailwind stylesheet the module build makes (runner/src/stylesheet.rs) or
// none at all. Anything else (a copy out of node_modules, a bundler) makes
// files the module does not hold.
function buildSteps(pkg) {
  const scripts = pkg?.scripts || {};
  const odd = [];
  const walk = (command, depth) => {
    for (const step of String(command).split(/&&|;|\|\|/).map((s) => s.trim()).filter(Boolean)) {
      const run = step.match(/^npm\s+run(?:-script)?\s+([\w:.-]+)$/);
      if (run && depth < 8) {
        if (typeof scripts[run[1]] === 'string') walk(scripts[run[1]], depth + 1);
        else odd.push(step);
      } else if (!/^(?:npx\s+)?tailwindcss\s/.test(step)) {
        odd.push(step);
      }
    }
  };
  if (typeof scripts.build === 'string') walk(scripts.build, 0);
  return odd;
}

// The `{…}` block opening at or after `from` in `code`: [start, end), or null.
function blockAt(code, from, limit = 400) {
  const open = code.indexOf('{', from);
  if (open < 0 || open - from > limit) return null;
  let depth = 0;
  for (let k = open; k < code.length; k++) {
    if (code[k] === '{') depth++;
    else if (code[k] === '}' && --depth === 0) return [open, k + 1];
  }
  return [open, code.length];
}

/**
 * Where a file's code runs only on a signal (`process.on('SIGTERM', …)`):
 * the handler, and the functions it names or calls by name. The runner
 * sends no signals, so a timer there (the starter's drain before exit)
 * never runs on Wasm, and runs only at shutdown on Node. [[start, end)].
 */
function signalRanges({ code, bare }) {
  const ranges = [];
  const names = new Set();
  const handler = /\bprocess\s*\.\s*(?:on|once|addListener)\s*\(\s*(['"])SIG[A-Z0-9]+\1\s*,\s*/g;
  for (const m of bare.matchAll(handler)) {
    const at = m.index + m[0].length;
    const named = code.slice(at).match(/^([\w$]+)\s*\)/);
    if (named) { names.add(named[1]); continue; }
    const head = code.slice(at).match(/^(?:async\s*)?(?:function\b[^{]*|\([^)]*\)\s*=>|[\w$]+\s*=>)\s*/);
    if (!head) continue;
    const body = at + head[0].length;
    let range;
    if (code[body] === '{') {
      range = blockAt(code, body, 0);
    } else {
      // An arrow's expression body: up to the `)` that closes process.on(.
      let depth = 0; let k = body;
      for (; k < code.length; k++) {
        if ('([{'.includes(code[k])) depth++;
        else if (')]}'.includes(code[k]) && --depth < 0) break;
      }
      range = [body, k];
    }
    if (!range) continue;
    ranges.push(range);
    for (const c of code.slice(range[0], range[1]).matchAll(/(?<![\w$.])([\w$]+)\s*\(/g)) names.add(c[1]);
  }
  for (const name of names) {
    const esc = name.replace(/\$/g, '\\$');
    const def = new RegExp(String.raw`\bfunction\s*\*?\s*${esc}\s*\(|\b(?:const|let|var)\s+${esc}\s*=\s*(?:async\s*)?(?:function\b|\(|[\w$]+\s*=>)`, 'g');
    for (const d of code.matchAll(def)) {
      const block = blockAt(code, d.index + d[0].length, 400);
      if (block) ranges.push(block);
    }
  }
  return ranges;
}

/**
 * Each rule: `id`, `says` (the admin row's words: what Wasm does not give),
 * `closedBy` (what in the runtime removes it), and `find(file)` answering
 * places in one bundled file. A rule with `findProject(root)` reads the
 * project instead.
 */
const RULES = Object.freeze([
  {
    id: 'intl',
    says: 'Intl or locale-aware text, which the engine does not have',
    closedBy: 'an engine with Intl (runtime/wasm/plugin)',
    find: ({ lexed }) => [
      ...matches(lexed.code, /\bIntl\s*\./, () => 'Intl'),
      ...matches(lexed.code, /\.\s*(localeCompare|toLocaleString|toLocaleDateString|toLocaleTimeString)\s*\(/, (m) => m[1]),
      // With no locale, the same as toUpperCase/toLowerCase on both engines.
      ...matches(lexed.code, /\.\s*(toLocaleUpperCase|toLocaleLowerCase)\s*\(\s*[^\s)]/, (m) => m[1]),
    ],
  },
  {
    id: 'node-modules-files',
    says: 'files from node_modules, which a module does not hold',
    closedBy: 'the module build taking the files of the image build',
    find: ({ lexed }) => lexed.strings
      .filter((s) => /(^|[\\/])node_modules([\\/]|$)/.test(s.value) || s.value === 'node_modules')
      .map((s) => ({ index: s.index, what: 'node_modules' })),
  },
  {
    id: 'image-build',
    says: 'files its image build makes besides the stylesheet, which a module does not hold',
    closedBy: 'the module build taking the files of the image build',
    findProject: (root) => {
      const odd = buildSteps(readPackage(root));
      return odd.length ? [{ file: 'package.json', line: null, what: odd[0].slice(0, 80) }] : [];
    },
  },
  {
    id: 'dynamic-import',
    says: 'import() of a computed path, which the module build cannot bundle',
    closedBy: 'the engine loading modules at run time',
    // A literal path is bundled like a require.
    find: ({ lexed }) => matches(lexed.code, /(?<![\w$.])import\s*\(\s*(?!['"`]\s*\))/, () => 'import()')
      .filter((m) => !/^import\s*\(\s*(['"])[^'"\n]*\1\s*\)/.test(lexed.bare.slice(m.index, m.index + 300))),
  },
  {
    id: 'disk-writes',
    says: 'writes to local disk, which is read-only on Wasm',
    closedBy: 'never: files go through the platform\'s file storage',
    find: ({ lexed }) => {
      const { modules, functions } = fsBindings(lexed.bare);
      const out = [];
      for (const name of modules) {
        const re = new RegExp(String.raw`(?<![\w$.])${name.replace(/\$/g, '\\$')}\s*(?:\.\s*promises)?\s*\.\s*([A-Za-z]+)\s*\(`);
        for (const m of matches(lexed.code, re, (x) => x[1])) if (FS_WRITE_RE.test(m.what)) out.push({ index: m.index, what: `${name}.${m.what}` });
      }
      for (const [local, orig] of functions) {
        if (!FS_WRITE_RE.test(orig)) continue;
        const re = new RegExp(String.raw`(?<![\w$.])${local.replace(/\$/g, '\\$')}\s*\(`);
        for (const m of matches(lexed.code, re)) out.push({ index: m.index, what: orig });
      }
      for (const m of matches(lexed.bare, FS_INLINE_RE, (x) => x[1])) if (FS_WRITE_RE.test(m.what)) out.push({ index: m.index, what: `fs.${m.what}` });
      return out;
    },
  },
  {
    id: 'timers',
    says: 'timers, which stop when a request is answered',
    closedBy: 'the platform\'s jobs (step 2 of the App Framework v2 plan)',
    find: ({ rel, lexed }) => {
      if (TIMERS_ALLOWED_IN.includes(path.posix.basename(rel))) return [];
      const onSignal = signalRanges(lexed);
      return [
        ...matches(lexed.code, /(?<![\w$.])(setTimeout|setInterval)\s*\(/, (m) => m[1]),
        ...matches(lexed.bare, /(['"])(?:node:)?timers\/promises\1/, () => 'timers/promises'),
      ].filter((m) => !onSignal.some(([a, b]) => m.index >= a && m.index < b))
        .filter((m) => !HARMLESS_TIMER_RE.test(lexed.code.slice(m.index, m.index + 200)));
    },
  },
  {
    id: 'digests',
    says: 'a digest the runtime does not compute',
    closedBy: 'the runner computing that digest (runtime/wasm/runner/src/calls.rs)',
    // A name the code computes is not read: it fails loudly per request.
    find: ({ lexed }) => matches(lexed.bare, DIGEST_RE, (m) => m[2])
      .filter((m) => !DIGESTS.includes(m.what.toLowerCase())),
  },
  {
    id: 'session-locks',
    says: 'advisory locks that outlive a transaction, which a request\'s connection does not keep',
    closedBy: 'never: pg_advisory_xact_lock inside a transaction works',
    find: ({ lexed }) => matches(lexed.bare, /\bpg_(?:try_)?advisory_lock(?:_shared)?\b/, (m) => m[0]),
  },
]);

/**
 * What the app's server code uses that Wasm does not give it, from the
 * source at `root`: [{ rule, says, places: [{ file, line, what }] }], empty
 * when nothing. `rules` lets a test try one.
 */
function scan(root, { rules = RULES } = {}) {
  const files = serverFiles(root);
  const found = [];
  for (const rule of rules) {
    const places = [];
    if (rule.findProject) places.push(...rule.findProject(root));
    if (rule.find) {
      for (const file of files) {
        for (const m of rule.find(file)) places.push({ file: file.rel, line: lineOf(file.src, m.index), what: m.what });
      }
    }
    if (places.length) found.push({ rule: rule.id, says: rule.says, places });
  }
  return found;
}

/** The admin row's words for what `scan` found, or null. */
function describe(found) {
  if (!found.length) return null;
  const parts = found.map((f) => {
    const whats = [...new Set(f.places.map((p) => p.what))].slice(0, PER_RULE_PLACES).join(', ');
    const where = f.places.slice(0, PER_RULE_PLACES).map((p) => (p.line ? `${p.file}:${p.line}` : p.file)).join(', ');
    const more = f.places.length > PER_RULE_PLACES ? ` and ${f.places.length - PER_RULE_PLACES} more` : '';
    return `${f.says}: ${whats} (${where}${more})`;
  });
  const text = `Its server code uses what Wasm does not give it yet. ${parts.join('; ')}.`;
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text;
}

/** null when nothing in the source at `root` keeps it off Wasm, else why. */
function verdict(root) {
  return describe(scan(root));
}

module.exports = {
  PASS_ENV, TIMERS_ALLOWED_IN, DIGESTS, RULES,
  lex, entryOf, serverFiles, buildSteps, scan, describe, verdict,
};
