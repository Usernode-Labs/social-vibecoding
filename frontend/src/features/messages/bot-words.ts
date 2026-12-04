/**
 * 4 Dec 2026: Homeroom bot's fixed lines, worded in the reader's language.
 *
 * A line the bot's code writes itself (not its model) is stored as English
 * words, and was shown as stored: "Stopped. Nothing was filed or changed."
 * in the middle of a conversation in Indonesian. Such a message now carries
 * the line's code and values (metadata.homeroomBot.words, services/
 * bot-line-words.js), and this words it from the catalog. The stored words
 * stay the fallback: a code this build does not know, or a message sent
 * before the code existed, reads as it always did.
 *
 * The labels a request's draft carries in its words ("Where:", "Done when:")
 * and the two answers under it are fixed too (homeroom-bot-mayor.js
 * draftExtrasText, FILE_IT, NOT_NOW): they are swapped for the catalog's by
 * their exact English, so a draft sent before this reads translated as well.
 */
import { t as translate } from '../../lib/i18n/runtime';
import type { BotLineWords } from './types';

type Values = Record<string, string>;
const project = (w: BotLineWords): Values => ({ project: w.project || '' });
const number = (w: BotLineWords): Values => ({ number: w.number || '' });
const titled = (w: BotLineWords): Values => ({ number: w.number || '', title: w.title || '' });

/** Each code's sentence. An id is a whole literal, so the extraction check can see it. */
const LINES: Record<string, (w: BotLineWords) => string | null> = {
  stopped_nothing: () => translate('messages:bot.words.stoppedNothing'),
  stopped_unsure: () => translate('messages:bot.words.stoppedUnsure'),
  draft_done: () => translate('messages:bot.words.draftDone'),
  preview_idle: (w) => (w.project ? translate('messages:bot.words.previewIdle', project(w)) : null),
  preview_merged: (w) => (w.project ? translate('messages:bot.words.previewMerged', project(w)) : null),
  preview_ended: (w) => (w.project ? translate('messages:bot.words.previewEnded', project(w)) : null),
  built_testing: () => translate('messages:bot.words.builtTesting'),
  building_now: () => translate('messages:bot.words.buildingNow'),
  filed_builds: (w) => (w.number ? translate('messages:bot.words.filedBuilds', number(w)) : null),
  filed_waits: (w) => (w.number && w.project ? translate('messages:bot.words.filedWaits', { ...number(w), ...project(w) }) : null),
  filed_line_builds: () => translate('messages:bot.words.filedLineBuilds'),
  filed_line_waits: (w) => (w.project ? translate('messages:bot.words.filedLineWaits', project(w)) : null),
  offer_request: (w) => (w.project ? translate('messages:bot.words.offerRequest', project(w)) : null),
  offer_guess: (w) => (w.project ? translate('messages:bot.words.offerGuess', project(w)) : null),
  // One thread, every step (4 Dec 2026): the plan card's lead, and what it
  // says once its request is posted without a build or went to the editor.
  plan_offer: (w) => (w.project ? translate('messages:bot.words.planOffer', project(w)) : null),
  posted_waits: (w) => (w.number ? translate('messages:bot.words.postedWaits', number(w)) : null),
  editor_working: () => translate('messages:bot.words.editorWorking'),
  opened_draft_request: (w) => (w.project ? translate('messages:bot.words.openedDraftRequest', project(w)) : null),
  opened_draft_reply: (w) => (w.project ? translate('messages:bot.words.openedDraftReply', project(w)) : null),
  about_request: (w) => (w.number ? translate('messages:bot.words.aboutRequest', number(w)) : null),
  about_request_titled: (w) => (w.number && w.title ? translate('messages:bot.words.aboutRequestTitled', titled(w)) : null),
  about_request_holds: (w) => (w.number ? translate('messages:bot.words.aboutRequestHolds', number(w)) : null),
  about_request_holds_titled: (w) => (w.number && w.title ? translate('messages:bot.words.aboutRequestHoldsTitled', titled(w)) : null),
  about_change: (w) => (w.number ? translate('messages:bot.words.aboutChange', number(w)) : null),
  about_change_titled: (w) => (w.number && w.title ? translate('messages:bot.words.aboutChangeTitled', titled(w)) : null),
};

/** The codes this build can word (the server's are services/bot-line-words.js LINES). */
export const BOT_LINE_CODES: readonly string[] = Object.keys(LINES);

/** Pure: a fixed line in the reader's language, or null to show the stored words. */
export function botLine(words: BotLineWords | null | undefined): string | null {
  if (!words || !Object.prototype.hasOwnProperty.call(LINES, words.code)) return null;
  return LINES[words.code](words) || null;
}

/** The labels a draft's words carry, by their exact stored English. */
const DRAFT_LABELS: ReadonlyArray<readonly [string, () => string]> = [
  ['Where', () => translate('messages:draft.pane.where')],
  ['Related', () => translate('messages:draft.pane.related')],
  ['Still undecided', () => translate('messages:draft.pane.undecided')],
  ['Files it carries', () => translate('messages:draft.pane.files')],
  ['Done when', () => translate('messages:draft.pane.doneWhen')],
];

/**
 * Pure: a draft's words with each of its labels in the reader's language. A
 * label is the bold opening of a line ("**Where:** …", "**Done when:**"),
 * exactly as draftExtrasText writes it; anything else is left as it is.
 */
export function draftLabels(rest: string): string {
  if (!rest || !rest.includes('**')) return rest;
  return rest.split('\n').map((line) => {
    for (const [english, label] of DRAFT_LABELS) {
      const lead = `**${english}:**`;
      if (line === lead || line.startsWith(`${lead} `)) return `**${label()}:**${line.slice(lead.length)}`;
    }
    return line;
  }).join('\n');
}

/**
 * Pure: an answer under a request's draft in the reader's language. Only the
 * two the server writes for it ("File it", "Not now"), by their place (`id`)
 * and their exact words; any other label is the server's own.
 */
export function draftAnswerLabel(action: { id: string; label: string }): string {
  if (action.id === 'yes' && action.label === 'File it') return translate('messages:draft.pane.file');
  if (action.id === 'no' && action.label === 'Not now') return translate('messages:draft.pane.notNow');
  return action.label;
}
