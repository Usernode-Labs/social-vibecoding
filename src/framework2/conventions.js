'use strict';

// The conventions an agent building a new-framework app reads
// (conventions.md beside this file), loaded the way services/prompts.js
// loads app-conventions.md for every other app: the platform's origin
// filled in, the work order's excerpt between the same markers, and the
// `## ` headings as the section index. prompts.js hands an app whose
// apps.framework is 2 to this module and every other app to its own
// document, so nothing an older app's agent reads changes.
//
// The section index also carries the general document's sections that
// apply to every app (SHARED_SLUGS: the UI kit, the frame, content and
// data rules), read from that document, so a lookup by one of their slugs
// answers the same text for both kinds of app.

const fs = require('node:fs');
const path = require('node:path');

const PATH = path.join(__dirname, 'conventions.md');
const PLATFORM_ORIGIN_TOKEN = '{{PLATFORM_ORIGIN}}';
const WORK_ORDER_BEGIN = '<!-- work-order:begin -->';
const WORK_ORDER_END = '<!-- work-order:end -->';

// The general document's sections a new-framework app follows too, in the
// order the index lists them after this document's own.
const SHARED_SLUGS = Object.freeze([
  'native-feel-ui-kit-centrally-hosted-usernode-native',
  'the-platforms-light-dark-theme-inside-the-app-frame',
  'safe-area-insets-inside-the-app-frame',
  'browser-capabilities-in-the-app-frame',
  'user-language-preference',
  'bridge-centrally-hosted-not-vendored',
  'proposal-tests-ci-for-proposals',
  'content-rules-what-no-app-may-show',
  'data-rules-what-no-app-may-collect-or-load',
  'writing-user-facing-copy-no-em-dashes',
  'dont-git-push-yourself',
  'outside-dev-chat-check-that-your-checkout-is-current',
  'in-loop-browser-build-turns',
  'outputting-file-edits',
]);

const REACT_PATH = path.join(__dirname, 'react-conventions.md');
const cached = new Map();
const cachedSections = new Map();
const documentPath = app => app?.tables_starter === 'react-vite' ? REACT_PATH : PATH;
function docUrl(app) {
  if (Number(app?.framework) !== 2) return '/claude.md';
  return app.tables_starter === 'react-vite' ? '/claude.md?framework=2&starter=react-vite' : '/claude.md?framework=2';
}

/** conventions.md with the platform's origin filled in (`origin` '' leaves the paths relative). */
function getConventions(origin = null, app = null) {
  const file = documentPath(app);
  if (origin == null && cached.has(file)) return cached.get(file);
  const raw = fs.readFileSync(file, 'utf8');
  let o = origin;
  if (o == null) {
    try { o = require('../shared/platform-origin').platformOrigin() || ''; } catch { o = ''; }
  }
  const text = raw.split(PLATFORM_ORIGIN_TOKEN).join(o);
  if (origin == null) cached.set(file, text);
  return text;
}

/** The region between the work-order markers: what a work order carries. */
function getWorkOrderEssentials(app) {
  const doc = getConventions(null, app);
  const start = doc.indexOf(WORK_ORDER_BEGIN);
  const end = doc.indexOf(WORK_ORDER_END);
  if (start < 0 || end < start) return '';
  return doc.slice(start + WORK_ORDER_BEGIN.length, end).trim();
}

/**
 * The sections: this document's `## ` headings, then the general
 * document's shared ones. `general` is services/prompts.js's own section
 * lookup (injected, so the two modules do not require each other).
 */
function sections(general, slugify, app) {
  const file = documentPath(app);
  if (cachedSections.has(file)) return cachedSections.get(file);
  const doc = getConventions(null, app);
  const heads = [];
  const re = /^## (.+)$/gm;
  for (let m; (m = re.exec(doc)) !== null;) heads.push({ title: m[1].trim(), start: m.index });
  const out = [];
  const used = new Set();
  heads.forEach((head, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].start : doc.length;
    const content = doc.slice(head.start, end).trim();
    let slug = slugify(head.title) || `section-${i + 1}`;
    if (used.has(slug)) {
      let n = 2;
      while (used.has(`${slug}-${n}`)) n += 1;
      slug = `${slug}-${n}`;
    }
    used.add(slug);
    out.push({ slug, title: head.title, bytes: Buffer.byteLength(content, 'utf8'), content });
  });
  // The React starter has its own dev server, tests and data client.
  const shared = app?.tables_starter === 'react-vite'
    ? ['native-feel-ui-kit-centrally-hosted-usernode-native', 'the-platforms-light-dark-theme-inside-the-app-frame',
      'safe-area-insets-inside-the-app-frame', 'browser-capabilities-in-the-app-frame', 'user-language-preference',
      'games-draw-the-play-area-on-a-canvas',
      'content-rules-what-no-app-may-show', 'data-rules-what-no-app-may-collect-or-load', 'writing-user-facing-copy-no-em-dashes']
    : SHARED_SLUGS;
  for (const slug of shared) {
    if (used.has(slug)) continue;
    const s = general(slug);
    if (s) {
      used.add(slug);
      out.push(s);
    }
  }
  // The icon's rules and style sit inside the general document's dapp.json
  // section, whose secrets a tables project does not have.
  const icon = app?.tables_starter === 'react-vite'
    ? general('per-app-secrets-dapp-json')?.content.match(/^### Top-level `icon`[^\n]*\n[\s\S]*?(?=^### |^Per-field rules:)/m)?.[0].trim()
    : null;
  if (icon) {
    const title = 'The app icon and the icon style';
    out.push({ slug: slugify(title), title, bytes: Buffer.byteLength(icon, 'utf8'), content: icon });
  }
  cachedSections.set(file, out);
  return out;
}

module.exports = {
  PATH, docUrl, documentPath,
  SHARED_SLUGS,
  getConventions,
  getWorkOrderEssentials,
  sections,
};
