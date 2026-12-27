'use strict';

// Which piece of Homeroom's own code a script error came from.
//
// A page reports an error as a kind and a place (`/shell/assets/shell.js:1:
// 2345`), never as its message (services/ui-telemetry.js). The whole shell is
// one file, so the file alone puts unlike faults together, and the line and
// column move with every release, so with them one fault is a new one each
// time. The code around the place does neither: this reads it out of the
// copy this process serves.
//
//   print   the words around the place, every short one alike because the
//           build picks those names anew. Measured over 60 merges (19 to 27
//           Dec 2026): 96% of the places in shell.js kept their print, and
//           99% have one no other place in the file has.
//   near    the code itself, for the request that is filed. It comes from
//           the script anybody can load, so nothing of a visitor's is in it.
//
// Only the build this process serves can be read. An open page from an older
// one, and a checkout, which has no build id, get null.

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { shellBuildId } = require('./static-cache');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const FRAME_RE = /^(\/(?:js|shell\/assets)\/[A-Za-z0-9_.\/-]{1,160}\.js):(\d{1,7}):(\d{1,7})$/;
const WORDS_BEFORE = 24;
const WORDS_AFTER = 48;
// A file is read once and kept this long, so a burst of reports reads it once.
const KEEP_MS = 60 * 1000;

const files = new Map();

function fileText(file) {
  if (!files.has(file)) {
    files.set(file, fs.readFile(file, 'utf8').catch(() => null));
    setTimeout(() => files.delete(file), KEEP_MS).unref();
  }
  return files.get(file);
}

/** Pure: where line `line`, column `col` (both from 1) is in `text`, or -1. */
function offsetOf(text, line, col) {
  let start = 0;
  for (let n = 1; n < line; n += 1) {
    start = text.indexOf('\n', start) + 1;
    if (!start) return -1;
  }
  const at = start + Math.max(0, col - 1);
  return at < text.length ? at : -1;
}

/** Pure: { print, near } of one place in a script's text. */
function describeAt(text, at) {
  const words = (part) => (part.match(/[\w$]+|[^\s\w$]/g) || []).map((w) => (/^[\w$]{1,3}$/.test(w) ? '_' : w));
  // The first word may be cut by the slice, so it is left out.
  const before = words(text.slice(Math.max(0, at - 900), at)).slice(1).slice(-WORDS_BEFORE);
  const after = words(text.slice(at, at + 1500)).slice(0, WORDS_AFTER);
  return {
    print: crypto.createHash('sha256').update(`${before.join(' ')}|${after.join(' ')}`).digest('hex').slice(0, 16),
    // Postgres takes neither half a character nor a NUL.
    near: text.slice(Math.max(0, at - 40), at + 120).toWellFormed().replace(/[\s\u0000-\u001f]+/g, ' ').trim(),
  };
}

/** { print, near } of a reported frame, or null when it cannot be read. Never throws. */
async function scriptPlace(frame, build, { publicDir = PUBLIC_DIR, env = process.env } = {}) {
  const m = FRAME_RE.exec(String(frame || ''));
  const current = shellBuildId(env);
  if (!m || m[1].includes('..') || !current || !build) return null;
  if (!current.startsWith(build) && !build.startsWith(current)) return null;
  const text = await fileText(path.join(publicDir, m[1]));
  const at = text == null ? -1 : offsetOf(text, Number(m[2]), Number(m[3]));
  return at < 0 ? null : describeAt(text, at);
}

module.exports = { scriptPlace, describeAt, offsetOf };
