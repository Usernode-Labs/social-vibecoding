'use strict';

// The one short question asked beside a first version's plan: who sees and
// changes each kind of its data. Opus answers it, at low effort, with one of
// the answers a table can hold (framework2/agreed-rules.js). On 23 December
// 2026 it was right on 64 of 64 tries over 32 requests, usually in 1.6
// seconds. The small model that writes the plan, Haiku and Sonnet each gave
// somebody's data away in the same tests, so nothing stands in for it: when
// it does not answer twice, there is no agreement and no plan.
//
// It stays on Opus 5.5, the model that was tested, while the platform's other
// calls are on Opus 5.6 and Sonnet 5.6: a new model needs the test run first.
const log = require('../services/logger');
const agreedRules = require('../framework2/agreed-rules');

const MODEL = 'claude-opus-5-5';
const EFFORT = 'low';
const MAX_TOKENS = 3000;
// The slowest answer in the test took 7.4 seconds.
const TRY_MS = 15000;
const TRIES = 2;

// Word for word what was tested. A change to it needs the test run again.
const SYSTEM = `You decide who may see and who may change the data of a new app on Homeroom, where small groups of people (friends, a
club, a household) make apps together. Its creator just described what the app should do. Homeroom enforces your
answer in the database and shows it to the creator, who confirms it before the app is built.

Respond with ONLY a JSON object, no prose before or after: {"data": [{"what": "Loans", "who": "everyone"}]}
- data: one entry for each kind of thing people save in the app, at most 4. Two kinds with different answers are always
  two entries.
- what: its name in the creator's language, 1 to 4 words, close to the description's own words.
- who: one of these, true of every entry of that kind:
  "everyone": every member of the project sees, adds, changes and deletes all of them, also those of others.
  "author_changes": every member sees all of them. Each person changes and deletes only what they added.
  "author_only": each person sees and changes only what they added. No other member sees it.
  "group_only": only the people of one group inside the project, such as one club or one family, see that group's.
  "other": none of these is what the description asks.
- For each kind ask yourself two things. Should every member see it? Should members change what somebody else added?
  Start from the description's words, and take them for everything they cover.
- What somebody says or does for themselves, such as a rating, an answer or a message, is at least "author_changes",
  also where the description does not say it. If others are not meant to see it, it is "author_only".
- What the group keeps together is "everyone", unless the description limits it. Never add a limit it does not ask for.
- Never give an answer that lets somebody see or change more than the description wants. "other" is better than that.`;

const SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    data: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { what: { type: 'string' }, who: { type: 'string', enum: agreedRules.WHO } },
        required: ['what', 'who'],
      },
    },
  },
  required: ['data'],
});

/** Pure: the reply as an agreement, or null. */
function read(text) {
  const out = String(text || '');
  const first = out.indexOf('{');
  if (first < 0) return null;
  try { return agreedRules.fromAnswer(JSON.parse(out.slice(first, out.lastIndexOf('}') + 1))); } catch { return null; }
}

/**
 * Asks who sees and changes what. `user` is the plan's own user message
 * (first-version-plan.js planUserPrompt), and `onReply` gets each reply, to
 * record what it cost. Resolves the agreement, or null when no usable answer
 * came. Never throws.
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
      const agreed = read(reply?.text);
      if (agreed) return agreed;
      log.warn('first-version-rules', 'Who sees and changes what came back unreadable', { tried, chars: String(reply?.text || '').length });
    } catch (err) {
      log.warn('first-version-rules', 'Who sees and changes what was not answered', { tried, err: err.message });
    }
  }
  return null;
}

module.exports = { MODEL, EFFORT, SYSTEM, SCHEMA, UNANSWERED: 'access_unanswered', read, ask };
