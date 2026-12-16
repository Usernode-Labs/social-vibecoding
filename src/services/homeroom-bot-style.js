'use strict';

// How Homeroom bot writes to one person (Settings › Experimental, "Short,
// simple answers from Homeroom bot", 10 Dec 2026).
//
//   users.bot_reply_style   NULL: nobody chose, so 'simple' (the default)
//                           'detailed': the person turned the switch off
//                           'simple': one short line and the next step
//
// Everybody gets short answers unless they turn them off, and everybody may:
// the switch is shown to every account and the routes save it for any
// account. Only 'detailed' means a person chose the longer answers, so
// anything else stored in the column, or a read that failed, reads as
// 'simple'.
//
// The style is the asker's: in the DM, its owner's; in a thread, the person
// whose message the bot answers (homeroom-bot-voice.js converse). Everybody
// else in the thread reads that same reply.
//
// `simpleLines` are the prompt's rules for 'simple'. Each prompt builder
// (homeroom-bot-mayor.js and homeroom-bot-voice.js systemPrompt) drops its
// own rules that ask for long, laid-out answers in that style and adds these
// last, so they are read after everything they narrow.

const log = require('./logger');

const DETAILED = 'detailed';
const SIMPLE = 'simple';
const STYLES = Object.freeze([DETAILED, SIMPLE]);

/**
 * Pure: a sent or prompt value as a style; anything unknown is 'detailed'.
 * The prompt builders and `parseUpdate` depend on this: a call with no style
 * builds today's detailed prompt.
 */
function normalize(value) {
  return value === SIMPLE ? SIMPLE : DETAILED;
}

/**
 * Pure: a stored value as the style to answer in; only 'detailed' (somebody
 * turned the switch off) is detailed, and NULL, the default, is 'simple'.
 */
function storedStyle(value) {
  return value === DETAILED ? DETAILED : SIMPLE;
}

/** Pure: the style a row ({ bot_reply_style }) is answered in. */
function styleOfRow(row) {
  return storedStyle(row && row.bot_reply_style);
}

/**
 * The style Homeroom bot answers `userId` in. Never throws: a failed read is
 * 'simple', the default. `deps.replyStyle` stands in for the read (tests).
 */
async function styleFor(db, userId, deps = {}) {
  if (deps && deps.replyStyle !== undefined) return normalize(deps.replyStyle);
  const id = Number(userId);
  if (!db || !Number.isInteger(id) || id <= 0) return SIMPLE;
  try {
    const { rows } = await db.query('SELECT bot_reply_style FROM users WHERE id = $1', [id]);
    return styleOfRow(rows[0]);
  } catch (err) {
    log.warn('homeroom-bot-style', 'Could not read a reply style', { userId: id, err: err.message });
    return SIMPLE;
  }
}

async function readSettings(db, userId) {
  const { rows } = await db.query('SELECT bot_reply_style FROM users WHERE id = $1', [userId]);
  if (!rows.length) return null;
  return { style: storedStyle(rows[0].bot_reply_style) };
}

/** Validates `{ style }`. Returns { ok, value } or { ok: false, error }. */
function parseUpdate(body) {
  const input = body && typeof body === 'object' ? body : {};
  if (!STYLES.includes(input.style)) return { ok: false, error: `style must be one of ${STYLES.join(', ')}` };
  return { ok: true, value: { style: input.style } };
}

async function saveSettings(db, userId, { style }) {
  const { rows } = await db.query(
    'UPDATE users SET bot_reply_style = $2 WHERE id = $1 RETURNING bot_reply_style',
    [userId, normalize(style)]
  );
  return rows.length ? { style: storedStyle(rows[0].bot_reply_style) } : null;
}

/**
 * Pure: the rules for the 'simple' style, as prompt lines. `thread`: the
 * reply is read by everybody in a thread, not only the person asking.
 */
function simpleLines({ thread = false } = {}) {
  return [
    '',
    'HOW YOU WRITE TO THIS PERSON',
    `${thread ? 'The person you are answering' : 'They'} asked for short, simple answers. They may never have used an AI`,
    'before. These rules come last and win over any rule above about how long or how laid out a reply is.',
    '- One short sentence that answers, then one short sentence with the next step: the screen or the button to',
    '  tap. Nothing else: no background, no reasons, no second idea, never a list of steps. Never how you work',
    '  inside.',
    '- Go longer only when the message you are answering asks for more ("explain", "why", "tell me more",',
    '  "details"), and then still in short plain sentences. That is for that one reply:',
    '  the next reply is short again.',
    '- Never use words about AI or software: AI, model, prompt, agent, token, code, deploy, branch, commit, API,',
    '  database, server. Say "I" and what they will see on their screen.',
    '- The first time a Homeroom word matters (request, change, vote), say what it means in a few words, for',
    '  example "a request (an idea for the project)".',
    '- Do not list options. Pick the sensible one, say it, and offer to change it ("I\'ll make it blue. Want another',
    '  colour?").',
    '- Ask at most one question, and give two or three short suggested answers they can tap when the reply tool',
    '  takes them.',
    '- When you cannot do something, say so in one line and what they can do instead.',
    '- Short, common words. No idioms, no jokes that need explaining, no headings and no tables.',
  ];
}

module.exports = {
  DETAILED,
  SIMPLE,
  STYLES,
  normalize,
  storedStyle,
  styleOfRow,
  styleFor,
  readSettings,
  parseUpdate,
  saveSettings,
  simpleLines,
};
