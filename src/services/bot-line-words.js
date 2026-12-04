'use strict';

// 4 Dec 2026: the bot's fixed lines, worded by the reader's screen.
//
// A line Homeroom bot's code writes itself, rather than its model ("Stopped.
// Nothing was filed or changed.", "The live preview of X closed after two
// hours with no changes."), was stored as English words and shown as stored,
// so somebody reading Homeroom in Indonesian read those lines in English in
// the middle of a conversation in their own language. Such a line now
// carries a code and its values beside its words (metadata.homeroomBot.words),
// and the client words it from the language catalogs
// (frontend/src/features/messages/bot-words.ts, frontend/locales/en/
// messages.json `bot.words.*`), as it already does for what happens after a
// design is filed (design-threads.js filedNext). The stored words stay: the
// inbox preview, a push, a quote and the model's own history read them.
//
// A code's English here and its catalog entry are the same sentence:
// tests/bot-line-words.test.js holds them together.

const LINES = Object.freeze({
  stopped_nothing: () => 'Stopped. Nothing was filed or changed.',
  stopped_unsure: () => 'Stopped. Anything I had already done stays done.',
  draft_done: () => 'Done. The preview has the change.',
  preview_idle: ({ project }) => `The live preview of ${project} closed after two hours with no changes. Ask me to open it again any time.`,
  preview_merged: ({ project }) => `This draft's proposal went live on ${project}, so the live preview is closed. Ask me to open a new one to keep changing it.`,
  preview_ended: ({ project }) => `This draft's proposal was withdrawn, so the live preview of ${project} is closed. Ask me to open a new one to start again.`,
  built_testing: () => 'Built. Testing it: its checks, and its before and after screens.',
  building_now: () => 'Building it now. I\'ll tell you when it\'s ready to try.',
  filed_builds: ({ number }) => `Filed as request #${number}. I'll look at it now. How it goes shows on its page.`,
  filed_waits: ({ number, project }) => `Filed as request #${number}. I don't build on ${project} yet, so it waits in its requests for the group.`,
  filed_line_builds: () => 'Filed. I\'ll look at it now. How it goes shows on its page.',
  filed_line_waits: ({ project }) => `Filed. I don't build on ${project} yet, so it waits in its requests for the group.`,
  offer_request: ({ project }) => `Here is the request I'd file on ${project}.`,
  offer_guess: ({ project }) => `Did you mean ${project}? Here is the request I'd file there.`,
  // 4 Dec 2026 (one thread, every step): the plan card's lead, and what the
  // card says once its request is posted without a build, or its plan went
  // to the editor (homeroom-bot-mayor.js offer, settleOffer, openPlanEditor).
  plan_offer: ({ project }) => `Here is what I would build on ${project}.`,
  posted_waits: ({ number }) => `Posted as request #${number}. Nobody is building it yet.`,
  editor_working: () => 'Working on it in the editor.',
  opened_draft_request: ({ project }) => `I drafted it as a request on ${project}, in a thread only you can see. Nothing is filed until you file it.`,
  opened_draft_reply: ({ project }) => `I drafted that to post on ${project}, in a thread only you can see. Nothing is posted until you post it.`,
  about_request: ({ number }) => `New thread about #${number}. Only you can see it.`,
  about_request_titled: ({ number, title }) => `New thread about #${number} ${title}. Only you can see it.`,
  about_request_holds: ({ number }) => `New thread about #${number}. Only you can see it. I'll wait for your plan before I build it.`,
  about_request_holds_titled: ({ number, title }) => `New thread about #${number} ${title}. Only you can see it. I'll wait for your plan before I build it.`,
  about_change: ({ number }) => `New thread about change #${number}. Only you can see it.`,
  about_change_titled: ({ number, title }) => `New thread about change #${number} ${title}. Only you can see it.`,
});

const VALUE_KEYS = Object.freeze(['project', 'number', 'title']);
const MAX_VALUE_CHARS = 240;

/**
 * Pure: a fixed line, as { content, words }: its English words, and the code
 * and values a message's metadata carries so the client can word it
 * (`words`: { code, project?, number?, title? }, every value a string).
 * Throws on a code that is not one of LINES: a typo is a bug, never a line.
 */
function line(code, values = {}) {
  const write = LINES[code];
  if (!write) throw new Error(`bot-line-words: unknown line "${code}"`);
  const clean = {};
  for (const key of VALUE_KEYS) {
    if (values[key] == null || values[key] === '') continue;
    clean[key] = String(values[key]).slice(0, MAX_VALUE_CHARS);
  }
  return { content: write(clean), words: { code, ...clean } };
}

module.exports = { LINES, VALUE_KEYS, line };
