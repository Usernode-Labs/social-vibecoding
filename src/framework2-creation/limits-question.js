'use strict';

// The limits a first version's request gives, asked in a short question of
// their own beside its plan, as who sees what is (rules-question.js), and of
// the same model. The planner wrote them among its five plan lines and left
// out about a third (28 Dec 2026, "a room can't hold more people than it has
// beds"). Asked for them as a list, it invented some, which Homeroom would
// then have the app enforce.
const log = require('../services/logger');
const { MODEL, EFFORT } = require('./rules-question');

const MAX_TOKENS = 2000;
// Beside a call that takes a second or two, and nothing waits on a second miss.
const TRY_MS = 8000;
const TRIES = 2;
// With the plan's own five lines, what every plan card shows (routes/apps.js, messages/api.ts).
const MAX_LIMITS = 10;

const SYSTEM = `You list the limits in the description of a new app on Homeroom, where small groups of people (friends, a club, a
household) make apps together. Its creator just described what the app should do. Homeroom shows your list to the creator,
who confirms it, and the app then refuses whatever breaks one.

Respond with ONLY a JSON object, no prose before or after: {"limits": ["At most three people per shift"]}
- limits: each rule in the description that the app has to refuse something for: how many or how often, only once, until
  when, whose turn it is, what can't happen at the same time, what can't be changed or taken back afterwards.
- One short line each, clear on its own, in the description's language, with its own numbers and conditions. Two rules in
  one sentence are two lines. Look in every sentence, also in one about something else.
- Only what the description says. Leave out what merely follows from it, what apps like this usually have, and anything
  you would have to guess.
- These are no limits: a goal to reach, a usual or expected number, a size, distance or number of people that is only a
  fact, a total the app shows, and what people can do.
- Who may see something, and who may change or delete what somebody else added, is decided elsewhere. Leave it out.
- Many descriptions have no limit. The list is then empty.`;

const SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: { limits: { type: 'array', items: { type: 'string' } } },
  required: ['limits'],
});

const key = (line) => line.toLowerCase().replace(/[\s.]+$/, '');

/** Pure: the reply's limits as plan lines, or null when it cannot be read. */
function read(text) {
  const { planBullets } = require('../services/homeroom-bot');
  const { withoutEmDashes } = require('../services/em-dashes');
  const out = String(text || '');
  let given;
  try { given = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))?.limits; } catch { return null; }
  if (!Array.isArray(given) || given.some((line) => typeof line !== 'string')) return null;
  const seen = new Set();
  return given.flatMap((line) => planBullets([line])).map((line) => withoutEmDashes(line))
    .filter((line) => !seen.has(key(line)) && seen.add(key(line))).slice(0, MAX_LIMITS);
}

/** Pure: the plan's lines, then each limit that is not already one of them. */
function under(bullets, limits) {
  const said = new Set(bullets.map(key));
  return [...bullets, ...(limits || []).filter((line) => !said.has(key(line)))];
}

/**
 * Asks for them. `user` is the plan's own user message, and `onReply` gets
 * each reply, to record what it cost. Resolves the lines, none when it was
 * not answered: whoever writes and checks the app reads the request itself,
 * so a plan is not held back for them. Never throws.
 */
async function ask({ llm, user, telemetryContext, onReply = async () => {} }) {
  for (let tried = 1; tried <= TRIES; tried += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const reply = await llm.askFirstVersionRules({
        system: SYSTEM, user, schema: SCHEMA, model: MODEL, effort: EFFORT, maxTokens: MAX_TOKENS, timeoutMs: TRY_MS, telemetryContext,
      });
      // eslint-disable-next-line no-await-in-loop
      await onReply(reply);
      const limits = read(reply?.text);
      if (limits) return limits;
      log.warn('first-version-limits', 'The limits of a request came back unreadable', { tried, chars: String(reply?.text || '').length });
    } catch (err) {
      log.warn('first-version-limits', 'The limits of a request were not answered', { tried, err: err.message });
    }
  }
  return [];
}

module.exports = { SYSTEM, SCHEMA, MAX_LIMITS, read, under, ask };
