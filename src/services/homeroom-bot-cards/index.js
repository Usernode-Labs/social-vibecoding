'use strict';

// Homeroom bot parity (P1-P9): the cards the bot puts under a reply beyond
// its request, change and project cards, and the taps on them.
//
// A card is the reply's metadata `card` (homeroomBot.card on the stored
// message): { type, v: 1, ...what that type draws }. The client draws it
// (frontend/src/features/messages/bot-cards/), and a tap on it comes here:
//
//   POST /api/conversations/homeroom-bot/cards/:messageId  { action, value? }
//
// decide() checks the message is the bot's, in a conversation the person is
// in, and carries a card of a type registered below; the type's handler
// decides the tap as that person. A handler answers
//   { ok: true, patch?, ...out }     patch: fields merged into the card and pushed to every open tab
//   { ok: false, status?, error }    nothing changed
// and never throws for a refusal. Taps that only send words as the person
// (pick an option, answer a question set) are sent from the client as their
// own message and never reach here.

const log = require('../logger');

const HANDLERS = Object.freeze({
  options: () => require('./options'), // P2
  questions: () => require('./questions'), // P2
  table: () => require('./table'), // P2
  compare: () => require('./compare'), // P2, design threads
  batch: () => require('./batch'), // P4
  build_note: () => require('./build-note'), // P5
  checks_green: () => require('./checks-green'), // P6
  confirm: () => require('./confirm'), // P7
  gallery: () => require('./gallery'), // P8
  investigation: () => require('./investigation'), // P9
  file_many: () => require('./file-many'), // #6305
});

const MAX_ACTION_CHARS = 60;
const MAX_VALUE_CHARS = 2000;

/** Pure: a card as stored, or null when it is not one of ours. */
function cardOf(metadata) {
  const bot = metadata && typeof metadata === 'object' ? metadata.homeroomBot : null;
  const card = bot && typeof bot === 'object' ? bot.card : null;
  if (!card || typeof card !== 'object' || typeof card.type !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(HANDLERS, card.type) ? card : null;
}

/** Pure: a tap's value, bounded: a string, a number, a boolean, or a flat list of strings. */
function boundedValue(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value.slice(0, MAX_VALUE_CHARS);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((v) => (typeof v === 'string' ? v.slice(0, 400) : null)).filter((v) => v !== null);
  }
  return null;
}

/**
 * Pure: whether a bot message's buttons are all suggestions of what to say
 * next, never a decision (the same test as homeroom-bot-dm.js suggestsOnly).
 */
function suggestionsOnly(bot) {
  const actions = Array.isArray(bot?.actions) ? bot.actions : [];
  return actions.length > 0 && actions.every((action) => action?.type === 'reply' || (action?.type === 'prompt' && !action.quote));
}

/**
 * Merge `patch` into a message's card and tell every tab that has it open.
 * `closeSuggestions` also settles the message's own suggestions in the same
 * write (#6404: answering a Questions card leaves nothing else to tap, on
 * every device at once). Never throws.
 */
async function setCardState(pool, messageId, patch, { userId = null, ws = null, closeSuggestions = false } = {}) {
  try {
    const { rows } = await pool.query(
      'SELECT metadata, conversation_id, sender_id, thread_root_id FROM conversation_messages WHERE id = $1',
      [messageId],
    );
    if (!rows.length) return false;
    const metadata = rows[0].metadata && typeof rows[0].metadata === 'object' ? rows[0].metadata : {};
    const bot = metadata.homeroomBot && typeof metadata.homeroomBot === 'object' ? metadata.homeroomBot : {};
    const card = bot.card && typeof bot.card === 'object' ? bot.card : null;
    if (!card) return false;
    const next = { ...bot, card: { ...card, ...patch } };
    if (closeSuggestions && bot.status === 'open' && suggestionsOnly(bot)) next.status = 'closed';
    await require('../conversations').setMessageMetadata(pool, messageId, { ...metadata, homeroomBot: next });
    const io = ws || require('../ws');
    io.pushConversationEvent([rows[0].sender_id, userId].filter(Boolean), {
      type: 'conversation_message_updated', conversationId: Number(rows[0].conversation_id), messageId: Number(messageId),
      threadRootId: rows[0].thread_root_id ? Number(rows[0].thread_root_id) : null,
    }, { actorUserId: rows[0].sender_id });
    // Answered or taken here: it waits on them no more, in Needs you too.
    if (userId && require('../private-asks').canAsk(bot)) require('../bot-work-changed').noteWorkChanged(userId, { ws: io });
    return true;
  } catch (err) {
    log.warn('homeroom-bot-cards', 'Could not update a card', { messageId, err: err.message });
    return false;
  }
}

/**
 * A tap on a card, decided as `user`. Resolves { ok, ... } or
 * { ok: false, status, error }. Never throws.
 */
async function decide(pool, config, { user, messageId, action, value = null, deps = {} }) {
  try {
    if (!user?.id || user.isSynthetic) return { ok: false, status: 403, error: 'forbidden' };
    const id = Number(messageId);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return { ok: false, status: 404, error: 'No such card' };
    const act = typeof action === 'string' ? action.trim().slice(0, MAX_ACTION_CHARS) : '';
    if (!act) return { ok: false, status: 400, error: 'Say what was tapped' };
    const { rows } = await pool.query(
      `SELECT m.id, m.conversation_id, m.sender_id, m.thread_root_id, m.metadata, u.is_synthetic
         FROM conversation_messages m
         JOIN users u ON u.id = m.sender_id
         JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = $2 AND cm.status = 'member'
        WHERE m.id = $1 AND m.deleted_at IS NULL`,
      [id, user.id],
    );
    const row = rows[0];
    if (!row || !row.is_synthetic) return { ok: false, status: 404, error: 'No such card' };
    const card = cardOf(row.metadata);
    if (!card) return { ok: false, status: 404, error: 'No such card' };
    const handler = (deps.cardHandlers && deps.cardHandlers[card.type]) || HANDLERS[card.type]();
    if (!handler || typeof handler.decide !== 'function') return { ok: false, status: 404, error: 'No such card' };
    const out = await handler.decide(pool, config, {
      user, card, action: act, value: boundedValue(value), deps,
      message: {
        id: Number(row.id), conversationId: Number(row.conversation_id), botId: Number(row.sender_id),
        threadRootId: row.thread_root_id ? Number(row.thread_root_id) : null,
      },
    });
    if (!out || typeof out !== 'object') return { ok: false, status: 500, error: 'That did not work just now' };
    if (out.ok && out.patch && typeof out.patch === 'object') {
      // #6404: a Questions card is the message's one set of answers, so
      // answering or skipping it closes its suggested replies too.
      await setCardState(pool, Number(row.id), out.patch, {
        userId: user.id, ws: deps.ws || null, closeSuggestions: card.type === 'questions',
      });
    }
    const { patch: _patch, ...rest } = out;
    return rest;
  } catch (err) {
    log.warn('homeroom-bot-cards', 'A card tap failed', { messageId, err: err.message });
    return { ok: false, status: 500, error: 'That did not work just now' };
  }
}

const MAX_HISTORY_LINE_CHARS = 1500;

/**
 * Pure: how a card reads in the model's history, under the reply it was put
 * under ("[Homeroom: under this reply you offered ...]"), from its type's
 * handler (`historyLine(card)`, optional), or null. The model never sees a
 * card otherwise: its tool call is not kept. Never throws.
 */
function historyLine(card) {
  try {
    if (!card || typeof card !== 'object' || typeof card.type !== 'string') return null;
    if (!Object.prototype.hasOwnProperty.call(HANDLERS, card.type)) return null;
    const handler = HANDLERS[card.type]();
    const line = typeof handler?.historyLine === 'function' ? handler.historyLine(card) : null;
    if (typeof line !== 'string' || !line.trim()) return null;
    return line.length > MAX_HISTORY_LINE_CHARS ? `${line.slice(0, MAX_HISTORY_LINE_CHARS - 2)}…]` : line;
  } catch (err) {
    log.warn('homeroom-bot-cards', 'Could not read a card back for the history', { type: String(card?.type).slice(0, 40), err: err.message });
    return null;
  }
}

// ── An offer, read back ─────────────────────────────────────────────────
//
// #7125: an offer is a message whose whole text is the draft (lead, heading,
// details, Where, Done when) with a card under it. Read back as its own words
// at full length, the model learns that an offer is a block of text, and
// after one or two in a thread it writes the block with no card at all
// (`historyMessages` guarded platform-written lines the same way, #3772).
// Its message's `actionId` names its bot_cards row; these two helpers turn
// that pair into the lead, the heading, and what became of the card.

const MAX_OFFER_TITLE_CHARS = 140;

// Which tool put the card, by its kind, as the note names it.
const OFFER_TOOLS = Object.freeze({
  file_request: 'offer_request',
  move_request: 'offer_move_request',
  copy_request: 'offer_copy_request',
  close_request: 'offer_close_request',
  withdraw_proposal: 'withdraw_proposal',
  propose_draft: 'offer_propose_draft',
  update_draft_proposal: 'offer_propose_draft',
});

const oneLine = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Pure: an offer message's text as the model reads it back: everything above
 * its heading line (the lead), then the heading itself; the draft's details,
 * Where and Done when are left out. With no heading, its first paragraph.
 * Null when there is no text. Never throws.
 */
function offerHistoryText(content) {
  try {
    const text = typeof content === 'string' ? content : '';
    if (!text.trim()) return null;
    const lines = text.split('\n');
    const at = lines.findIndex((line) => /^\*\*[^*\n]+\*\* · /.test(line.trim()));
    let above;
    if (at >= 0) {
      above = lines.slice(0, at).map((line) => line.trimEnd());
      while (above.length && !above[0].trim()) above.shift();
      while (above.length && !above[above.length - 1].trim()) above.pop();
      above = [...above, '', lines[at].trim()];
    } else {
      const end = lines.findIndex((line) => !line.trim());
      above = lines.slice(0, end === -1 ? lines.length : end).map((line) => line.trim()).filter(Boolean);
    }
    const out = above.join('\n').trim();
    if (!out) return null;
    return out.length > MAX_HISTORY_LINE_CHARS ? `${out.slice(0, MAX_HISTORY_LINE_CHARS - 1)}…` : out;
  } catch (err) {
    log.warn('homeroom-bot-cards', 'Could not read an offer back for the history', { err: err.message });
    return null;
  }
}

/**
 * Pure: what became of an offer's card, as the line the model reads under
 * the message: "[Homeroom: under this reply, offer_request put a File it
 * card for "<title>" on <name>. They tapped File it, and it was filed as
 * #7121.]" `words` is the card's two button words `[yes, no]`, `expired`
 * whether an open one is past `expires_at` (bot-cards.js stillOpen). Null on
 * input it cannot word, in which case the message reads as it is stored.
 * Never throws.
 */
function offerHistoryLine({ kind, status, title, issueNumber, expired = false, name = '', words = null } = {}) {
  try {
    const state = typeof status === 'string' ? status : '';
    const yes = oneLine(Array.isArray(words) ? words[0] : '', 40) || 'Yes';
    const no = oneLine(Array.isArray(words) ? words[1] : '', 40) || 'No';
    const who = OFFER_TOOLS[kind] || 'you';
    // A post's stored title is an internal tag ("dm_answer"), not words a
    // person wrote, so it is never read back.
    const named = kind !== 'post_reply' && oneLine(title, MAX_OFFER_TITLE_CHARS)
      ? ` for "${oneLine(title, MAX_OFFER_TITLE_CHARS)}"` : '';
    const where = oneLine(name, 120) ? ` on ${oneLine(name, 120)}` : '';
    const number = Number(issueNumber) > 0 ? Number(issueNumber) : null;
    let outcome;
    if (state === 'expired' || (state === 'open' && expired)) outcome = 'Its buttons went after 14 days with no answer.';
    else if (state === 'open') outcome = 'It is still waiting for their answer.';
    else if (state === 'deciding') outcome = `They tapped ${yes}, and it is being done now.`;
    else if (state === 'declined') outcome = `They tapped ${no}.`;
    else if (state === 'failed') outcome = `They tapped ${yes}, but it did not go through.`;
    else if (state === 'retired') outcome = 'Its buttons went: what it was about moved on.';
    else if (state === 'done') {
      outcome = number && kind === 'move_request' ? `They tapped ${yes}, and it was moved, now request #${number}.`
        : number && kind === 'copy_request' ? `They tapped ${yes}, and it was copied as request #${number}.`
          : number && kind === 'file_request' ? `They tapped ${yes}, and it was filed as #${number}.`
            : `They tapped ${yes}, and it went through.`;
    } else return null;
    return `[Homeroom: under this reply, ${who} put a ${yes} card${named}${where}. ${outcome}]`;
  } catch (err) {
    log.warn('homeroom-bot-cards', 'Could not read an offer card back for the history', { err: err.message });
    return null;
  }
}

module.exports = {
  decide, setCardState, cardOf, boundedValue, historyLine, offerHistoryText, offerHistoryLine, HANDLERS,
};
