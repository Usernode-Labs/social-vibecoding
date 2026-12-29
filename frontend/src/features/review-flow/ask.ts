/**
 * THE CARD OF WHAT HOMEROOM BOT ASKED IN A PRIVATE CHAT (28 Dec 2026,
 * src/services/private-asks.js): a question it put, or something it offered to
 * do, still waiting. The card offers the answers the chat offers under the
 * same message, and sends them the chat's own way: this file only calls it
 * (../messages/bot-cards/questions.tsx and options.tsx, ../messages/store.ts
 * tapBotAction). What the chat answers with words of one's own, or with a card
 * of several steps, opens the chat at the message, and has no part in here.
 *
 *   questions  each with its suggested answers, the bot's guess picked to
 *              begin with: Send answers, or You decide
 *   options    one to pick, then Pick
 *   offer      its own two buttons ("Post it", "Not now")
 *   make       a new project: the sheet that makes it (../messages/bot-make.tsx)
 */

import type { ConversationMessage, HomeroomBotAction, HomeroomBotMeta } from '../messages/types';
import { leaveAnswers, questionsOf, sendAnswers, type QuestionRow } from '../messages/bot-cards/questions';
import { optionsOf, pickOption, type OptionRow } from '../messages/bot-cards/options';
import { refusalLine, refusalOf } from '../messages/bot-question';
import { tapBotAction } from '../messages/store';
import type { NeedsAsk } from './task';

/** What is picked on a card: an answer's place for each question, or the one option's. */
export type Picks = readonly (number | null)[];

/** Pure: its questions, or its options; empty for the other forms. */
export function rowsOf(ask: NeedsAsk): { questions: QuestionRow[]; options: OptionRow[] } {
  const card = (ask.card || {}) as Record<string, unknown>;
  return {
    questions: ask.form === 'questions' ? questionsOf(card) : [],
    options: ask.form === 'options' ? optionsOf(card) : [],
  };
}

/** Pure: what is picked before the person picks: the bot's guesses, and no option. */
export function firstPicks(ask: NeedsAsk): Picks {
  return ask.form === 'questions' ? rowsOf(ask).questions.map((q) => q.guess) : [null];
}

/** Pure: whether everything it asks has an answer picked. */
export function allPicked(ask: NeedsAsk, picks: Picks): boolean {
  const { questions, options } = rowsOf(ask);
  if (ask.form === 'questions') return questions.every((q, i) => picks[i] != null && !!q.answers[picks[i] as number]);
  return ask.form !== 'options' || (picks[0] != null && !!options[picks[0]]);
}

/** Pure: the bot's message, as the chat's own answers take it. */
export function messageOf(ask: NeedsAsk): ConversationMessage {
  return {
    id: ask.messageId, conversationId: ask.conversationId, threadRootId: ask.rootId,
    sender: { id: 0, username: '', bot: true }, content: ask.words, createdAt: '',
    reactions: [], attachments: [], objects: [],
    metadata: { homeroomBot: { kind: 'chat', actionId: ask.actionId, actions: ask.actions, card: ask.card } as unknown as HomeroomBotMeta },
  };
}

/** How one is answered: its picks sent, left to the bot, or a button of the offer's. */
export type Answer = 'send' | 'leave' | HomeroomBotAction;

/** Send it, the chat's own way. Rejects when it did not go. */
export async function answerAsk(ask: NeedsAsk, answer: Answer, picks: Picks): Promise<void> {
  const message = messageOf(ask);
  if (typeof answer === 'object') { await tapBotAction(message, answer); return; }
  if (answer === 'leave') { await leaveAnswers(message); return; }
  const { questions, options } = rowsOf(ask);
  if (ask.form === 'options') await pickOption(message, options[picks[0] as number]);
  else await sendAnswers(message, questions.map((q, i) => q.answers[picks[i] as number]));
}

/** Pure: the line for an answer that did not go: why the server refused an offer's button, else that it did not go through. */
export function notSentLine(answer: Answer, error: unknown): string {
  return typeof answer === 'object' ? refusalLine(refusalOf(error)) : 'messages:botCards.failed';
}
