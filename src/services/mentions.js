'use strict';

const { matchHandles } = require('./usernames');

// What `@name` in written text names: the ONE definition the server reads a
// mention by. The browser's twin is frontend/src/lib/mentions.ts, and
// tests/mention-grammar.test.js holds the two to the same table of cases.
//
// THE GRAMMAR. An `@` that no letter, digit or underscore (in any script)
// comes straight before, so `ada@example.com` and `josé@host` name nobody,
// then a name: letters, digits and underscores, with hyphens and dots
// allowed INSIDE it. A name starts and ends with a letter, digit or
// underscore, so punctuation after it is not part of it: "@usernode-capture."
// "@usernode-capture," and "@usernode-capture-" at a line end all name
// usernode-capture.
//
// Why hyphens and dots. A name chosen today is [A-Za-z0-9_] only
// (usernames.js USERNAME_RE), but the names people already hold are not:
// the platform's own accounts (usernode-capture, usernode-platform,
// staging-demo-*), the names a merge or a deletion leaves (merged-<id>,
// deleted-user-<id>), names registered before the rule, and dotted ones
// (ada.lovelace). Until this module the server stopped at the first hyphen,
// so "@usernode-capture" notified a user named `usernode` and never
// usernode-capture. Nothing else is accepted: the legacy handles that hold
// an `@`, a `+`, a space or a `!` (email-shaped names from before #2563,
// pre-validation registrations) cannot be told apart from the text around
// them, so no grammar can read them. Messages, which knows who is in a
// conversation, still matches those whole (`mentionsExactly` below).
//
// WHICH PERSON. A name with a hyphen or a dot in it may be a longer name or
// a shorter one with words after it: "@usernode-capture" is usernode-capture,
// "@evan-thanks" is evan when nobody holds evan-thanks. So a name stands for
// itself and every shorter name it can be cut to at a hyphen or a dot
// (`nameCandidates`), and it names the LONGEST of those somebody holds, live
// or retired (usernames.js matchHandles): the user table decides, never a
// guess. Where no user table is at hand (the browser drawing a message), the
// whole name is what is linked.
//
// "@Homeroom bot", the bot's display name as the composer writes it, is one
// mention whose name holds a space; it is nobody's username, so it resolves
// to nobody here (homeroom-bot-holds.js mentionPattern is how the bot hears
// it).

/** The characters a name starts and ends with. */
const WORD_CHARS = 'A-Za-z0-9_';
/** The characters a name may also hold inside it, where it may also be cut. */
const JOINER_CHARS = '.-';
/** users.username is VARCHAR(255). */
const MAX_NAME_LEN = 255;
const BOT_DISPLAY_NAME = 'homeroom bot';

// A name is WORD (JOINER* WORD)*, at most MAX_NAME_LEN long; one that runs on
// past that is no name (the lookahead), rather than its first 255 characters.
const NAME_SOURCE = `[${WORD_CHARS}](?:[${WORD_CHARS}${JOINER_CHARS}]{0,${MAX_NAME_LEN - 2}}[${WORD_CHARS}])?(?![${WORD_CHARS}])`;
const MENTION_SOURCE = `(?<![\\p{L}\\p{N}_])@(${NAME_SOURCE}(?:(?<=homeroom) bot(?![\\p{L}\\p{N}_]))?)`;
const NAME_RE = new RegExp(`^${NAME_SOURCE}$`);

function mentionRegex() {
  return new RegExp(MENTION_SOURCE, 'giu');
}

/**
 * Every mention in `text`, in order: `{ name, index, end }`, where `index` is
 * the `@` and `end` is just past the name. `name` keeps the writer's case.
 */
function mentionTokens(text) {
  if (!text || typeof text !== 'string') return [];
  const out = [];
  const re = mentionRegex();
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push({ name: m[1], index: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** The names `text` mentions as written, lowercased, once each. */
function parseMentions(text) {
  return [...new Set(mentionTokens(text).map((t) => t.name.toLowerCase()))];
}

/**
 * The names one written name can stand for, longest first, lowercased: the
 * name itself, then each shorter name it can be cut to at a hyphen or a dot.
 * "usernode-capture-x" is usernode-capture-x, usernode-capture, usernode.
 * The bot's display name stands for no username.
 */
function nameCandidates(name) {
  const lower = String(name || '').toLowerCase();
  if (!lower || lower === BOT_DISPLAY_NAME || !NAME_RE.test(lower)) return [];
  const out = [lower];
  for (let i = lower.length - 1; i > 0; i -= 1) {
    if (!JOINER_CHARS.includes(lower[i])) continue;
    const head = lower.slice(0, i).replace(/[.-]+$/, '');
    if (head && head !== out[out.length - 1]) out.push(head);
  }
  return out;
}

/** Every name `text` could mention, lowercased, once each: what to look up. */
function candidateNames(text) {
  const out = new Set();
  for (const token of mentionTokens(text)) {
    for (const name of nameCandidates(token.name)) out.add(name);
  }
  return [...out];
}

/**
 * Pure: the names `text` mentions, each resolved to the longest name `held`
 * holds (a Set of lowercased names, or a predicate), lowercased, once each.
 * A mention none of whose names is held names nobody.
 */
function resolveMentionNames(text, held) {
  const holds = typeof held === 'function' ? held : (name) => held.has(name);
  const out = new Set();
  for (const token of mentionTokens(text)) {
    const hit = nameCandidates(token.name).find((name) => holds(name));
    if (hit) out.add(hit);
  }
  return [...out];
}

/**
 * The people `text` mentions: `{ id, username }`, once each, by the longest
 * name somebody holds, current or retired (one query). A retired handle
 * names the person who retired it: nobody else can ever hold it.
 */
async function resolveMentionedUsers(pool, text) {
  const names = candidateNames(text);
  if (!names.length) return [];
  const rows = await matchHandles(pool, names);
  const byName = new Map();
  for (const row of rows) {
    if (!byName.has(row.declared)) byName.set(row.declared, []);
    byName.get(row.declared).push(row);
  }
  const people = new Map();
  for (const name of resolveMentionNames(text, (n) => byName.has(n))) {
    for (const row of byName.get(name)) {
      if (!people.has(row.id)) people.set(row.id, { id: row.id, username: row.username });
    }
  }
  return [...people.values()];
}

/** Whether `username` is one this grammar can write as `@name`. */
function isMentionable(username) {
  return NAME_RE.test(String(username || ''));
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether `content` mentions exactly `username`, written whole, for the
 * legacy handles the grammar cannot hold (isMentionable false: a space, an
 * `@`, a `+`). Only where the people who can be named are known in advance
 * (a conversation's members): the user table cannot be searched this way.
 * The same edges as the grammar's: no letter, digit or underscore before the
 * `@`, and none, nor a joiner going on into another word, after the name.
 */
function mentionsExactly(content, username) {
  if (!content || !username) return false;
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])@${escapeRegex(username)}(?![\\p{L}\\p{N}_]|[${JOINER_CHARS}][\\p{L}\\p{N}_])`,
    'iu'
  );
  return pattern.test(content);
}

module.exports = {
  WORD_CHARS,
  JOINER_CHARS,
  MAX_NAME_LEN,
  MENTION_SOURCE,
  mentionRegex,
  mentionTokens,
  parseMentions,
  nameCandidates,
  candidateNames,
  resolveMentionNames,
  resolveMentionedUsers,
  isMentionable,
  mentionsExactly,
};
