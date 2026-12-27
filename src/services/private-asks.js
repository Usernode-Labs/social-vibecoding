'use strict';

// WHAT HOMEROOM BOT ASKED IN A PRIVATE CHAT AND STILL WAITS FOR (28 Dec 2026):
// a question it put, or something it offered to do. Each is a card in its
// person's Needs you (needs-cards.js), a row in Needs you on All workshop
// threads (ai-work.js PRIVATE_SQL `open_ask`) and one of every number that
// counts what waits on them. A plan is not here: it has its own card there
// (ai-work.js OPEN_PLAN_WHERE).
//
// ONE A CHAT: the last thing the bot asked in it (LAST_ASK). What it asked
// before that, it went on without. So a question asked after a plan stands in
// front of the plan, whose card is back once the question is answered, and a
// question from before the plan has no card.
//
// WHEN IT STOPS WAITING
//   a question (a set of questions, a choice between options): once it is
//     answered on its card, or its person wrote in the chat after it, which
//     answers it in their own words
//   an offer: once it is taken or declined, or its card in the store was
//     retired (bot-cards.js). Words written after it leave it open, as they
//     leave its buttons in the chat
//   both: ASK_DAYS after it was asked, as an offer's buttons lapse in the
//     chat; once the chat is done or put away; and once it is dismissed
//     (below), which changes nothing in the chat
//
// NOT ASKED: what to say next (suggested replies, a table, versions side by
// side), the reminder to invite friends, and an admin tool's Confirm, which
// lapses in minutes.
//
// ONLY ITS OWN PERSON: every read is by the private thread's user_id, so an
// admin, or another member of the chat's project, never has a card for it.

const { OPEN_DAYS } = require('./bot-cards');

// A question goes unanswered as long as an offer stays open in the chat.
const ASK_DAYS = OPEN_DAYS;

const BOT = "m.metadata->'homeroomBot'";
const CARD = `${BOT}->'card'`;

// Offers stored on the message alone, which always ask.
const ALWAYS_ASKS = ['questions', 'options', 'file_many', 'investigation'];

/**
 * SQL: the last thing Homeroom bot asked in a private thread, decided or not,
 * as one row, or none when that is ASK_DAYS old. `p` is a private_threads row of the viewer's ($1);
 * `waits` says whether it is still to answer. The names are as OPEN_ASKS_SQL
 * reads them.
 */
const LAST_ASK = (p) => `
    SELECT m.id AS message_id, m.conversation_id, m.created_at AS at, m.content, ${BOT} AS bot,
           c.id AS card_id, c.kind AS card_kind,
           COALESCE(CASE
              WHEN c.id IS NOT NULL THEN c.kind <> 'file_request' AND c.status = 'open' AND c.expires_at > NOW()
              WHEN ${BOT}->>'kind' = 'make_offer' THEN COALESCE(${BOT}->>'status', 'open') = 'open'
              WHEN ${CARD}->>'type' IN ('questions', 'options') THEN
                jsonb_typeof(${CARD}->'answered') IS DISTINCT FROM 'array'
                AND ${CARD}->>'skipped' IS DISTINCT FROM 'true'
                AND COALESCE(${CARD}->>'picked', '') = ''
                AND NOT EXISTS (SELECT 1 FROM conversation_messages said
                                 WHERE said.thread_root_id = ${p}.root_message_id AND said.id > m.id
                                   AND said.sender_id = $1 AND said.deleted_at IS NULL)
              WHEN ${CARD}->>'type' = 'file_many' THEN COALESCE(${CARD}->>'state', 'open') = 'open'
              ELSE ${CARD}->>'state' IN ('proposed', 'offer_redo')
            END, FALSE) AS waits
      FROM conversation_messages m
      LEFT JOIN bot_cards c ON c.message_id = m.id AND c.place = 'dm' AND c.user_id = $1
     WHERE (m.thread_root_id = ${p}.root_message_id OR m.id = ${p}.root_message_id)
       AND m.created_at > NOW() - INTERVAL '${ASK_DAYS} days'
       AND m.sender_id <> $1 AND m.deleted_at IS NULL AND m.moderation_hidden_at IS NULL
       AND c.kind IS DISTINCT FROM 'invite_friends'
       AND (c.id IS NOT NULL
            OR ${BOT}->>'kind' = 'make_offer'
            OR ${CARD}->>'type' IN (${ALWAYS_ASKS.map((t) => `'${t}'`).join(', ')})
            OR (${CARD}->>'type' = 'batch' AND ${CARD}->>'state' = 'proposed')
            OR (${CARD}->>'type' = 'build_note' AND ${CARD}->>'state' = 'offer_redo'))
     ORDER BY m.id DESC
     LIMIT 1`;

/** SQL: whether that one waits on the viewer: still to answer, in a chat not finished with, and not dismissed. */
const ASK_WAITS = (p, ask) => `${ask}.waits AND ${p}.state NOT IN ('done', 'dropped')
   AND NOT EXISTS (SELECT 1 FROM private_ask_dismissals gone WHERE gone.user_id = $1 AND gone.message_id = ${ask}.message_id)`;

// $1 viewer. What waits on them, one row a chat, with the chat's project (none
// for a chat about no project). A project taken down has no cards, and nor
// have its chats.
const OPEN_ASKS_SQL = `
SELECT p.root_message_id AS root_id, ask.message_id, ask.conversation_id, ask.at, ask.content, ask.bot, ask.card_id, ask.card_kind,
       a.slug, a.name, a.icon_image_id, a.icon_emoji, a.repo_url
  FROM private_threads p
  JOIN LATERAL (${LAST_ASK('p')}
  ) ask ON TRUE
  LEFT JOIN apps a ON a.id = p.app_id
 WHERE p.user_id = $1 AND ${ASK_WAITS('p', 'ask')}
   AND (a.id IS NULL OR a.moderation_suspended_at IS NULL)
 ORDER BY ask.at DESC, ask.message_id DESC`;

const list = (value) => (Array.isArray(value) ? value : []);

/**
 * Pure: how one is answered on its card, off its message: what the chat
 * itself offers under it (frontend/src/features/messages/bot-cards/,
 * bot-question.tsx).
 *
 *   { form: 'questions' | 'options', card }   the bot's questions, or options
 *   { form: 'offer', actionId, actions }      an offer's own buttons
 *   { form: 'make', project }                 "Make it": the sheet that makes a project
 *   { form: 'chat' }                          anything else: in the chat, at the message
 */
function formOf(row) {
  const bot = row?.bot && typeof row.bot === 'object' ? row.bot : {};
  const card = bot.card && typeof bot.card === 'object' ? bot.card : null;
  const asks = !row?.card_id && card ? {
    questions: list(card.questions).some((q) => q && q.question && list(q.answers).length > 1),
    options: list(card.options).filter((o) => o && o.key && o.title).length > 1,
  }[card.type] : false;
  if (asks) return { form: card.type, card };
  if (!row?.card_id && bot.kind === 'make_offer' && bot.makeProject) return { form: 'make', project: bot.makeProject };
  // An offer whose buttons are all decided on the server. One that also
  // starts a message ("Write the rows in first") is answered where they type.
  const actions = list(bot.actions).filter((a) => a && a.id && a.label);
  if (row?.card_id && actions.length && actions.length <= 2 && actions.every((a) => a.type === 'server')) {
    return {
      form: 'offer', actionId: Number(row.card_id),
      actions: actions.map((a) => ({ id: String(a.id), label: String(a.label), style: a.style === 'primary' ? 'primary' : 'secondary', type: 'server' })),
    };
  }
  return { form: 'chat' };
}

/** What waits on the viewer in their private chats, newest first: OPEN_ASKS_SQL's rows. */
async function openAsks(pool, userId) {
  const { rows } = await pool.query(OPEN_ASKS_SQL, [Number(userId)]);
  return rows;
}

/** Whether `messageId` is Homeroom bot's, in a private thread of this person's. */
const THEIR_ASK_SQL = `
SELECT m.id FROM conversation_messages m
  JOIN private_threads p ON p.root_message_id = COALESCE(m.thread_root_id, m.id) AND p.user_id = $1
 WHERE m.id = $2 AND m.sender_id <> $1 AND m.deleted_at IS NULL`;

/**
 * Dismiss: one question or offer out of this person's Needs you, on all their
 * devices. The chat is left as it is, so it can still be answered there; the
 * bot's next one in that chat has a card again. `undo` brings it back.
 * Resolves whether it was theirs to dismiss.
 */
async function dismiss(pool, { userId, messageId, undo = false, deps = {} }) {
  const { rows } = await pool.query(THEIR_ASK_SQL, [Number(userId), Number(messageId)]);
  if (!rows.length) return false;
  if (undo) await pool.query('DELETE FROM private_ask_dismissals WHERE user_id = $1 AND message_id = $2', [Number(userId), Number(messageId)]);
  else {
    await pool.query(
      'INSERT INTO private_ask_dismissals (user_id, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [Number(userId), Number(messageId)]);
  }
  require('./bot-work-changed').noteWorkChanged(userId, deps);
  return true;
}

// $1 the person, $2 the private thread's first message, $3 what they just
// wrote in it. A row when that is their first word since the bot's question.
const ANSWERS_SQL = `
SELECT 1
  FROM private_threads p
  JOIN LATERAL (${LAST_ASK('p')}
  ) ask ON TRUE
 WHERE p.user_id = $1 AND p.root_message_id = $2 AND ask.card_id IS NULL
   AND ask.bot->'card'->>'type' IN ('questions', 'options')
   AND NOT EXISTS (SELECT 1 FROM conversation_messages said
                    WHERE said.thread_root_id = $2 AND said.sender_id = $1 AND said.deleted_at IS NULL
                      AND said.id > ask.message_id AND said.id < $3)`;

/** Something they wrote in a private thread: when it answers the bot's question there, their pages read again. Never throws. */
async function wrote(pool, { userId, rootId, messageId, deps = {} }) {
  if (!rootId || !messageId) return;
  try {
    const { rows } = await pool.query(ANSWERS_SQL, [Number(userId), Number(rootId), Number(messageId)]);
    if (rows.length) require('./bot-work-changed').noteWorkChanged(userId, deps);
  } catch (err) {
    require('./logger').warn('private-asks', 'Could not tell whether a question was answered', { err: err.message });
  }
}

/** Pure: whether a bot message's metadata (`homeroomBot`) can hold something it asked, so its coming, or a change to it, can move what waits. */
function canAsk(bot) {
  if (!bot || typeof bot !== 'object') return false;
  return bot.actionId != null || bot.kind === 'make_offer' || (typeof bot.card?.type === 'string' && (ALWAYS_ASKS.includes(bot.card.type) || bot.card.type === 'batch' || bot.card.type === 'build_note'));
}

module.exports = { ASK_DAYS, LAST_ASK, ASK_WAITS, OPEN_ASKS_SQL, THEIR_ASK_SQL, ANSWERS_SQL, formOf, openAsks, dismiss, wrote, canAsk };
