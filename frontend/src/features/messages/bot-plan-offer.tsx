/**
 * THE REQUEST AND ITS PLAN IN ONE CARD (4 Dec 2026, one thread, every step).
 *
 * On a project Homeroom bot builds on, its offer to file a request is not
 * "File it / Not now" under a request's card any more. It is the plan:
 *
 *   Here is what I would build
 *   Night theme
 *   Plant Pal (my guess) · Change project
 *   A dark look for the whole app, picked in Settings.
 *   1  Add a Night theme switch to Settings
 *   2  Darken every screen when it is on
 *   [Build it] [Change something] [Just post it] [Work on it in the editor first]
 *
 * The message is the offer it always was (kind `confirm`, its line "**App**
 * · new request: Title" and the request's words after it, which
 * ./bot-head-card.tsx reads); what makes it this card is `planOffer` in its
 * metadata. A card without one is drawn as before (./bot-question.tsx), so
 * every offer already sent keeps its two buttons.
 *
 * Every button is decided on the server, once, through the path a bot
 * card's buttons always took (store.tapBotAction): Build it (`yes`), Just
 * post it (`post`), Work on it in the editor first (`editor`), and, on a
 * card that was only posted, Build it again (`start`). Two are the person's
 * own words instead: Change something quotes the card in the reply box, and
 * Change project asks in the thread, quoting the card, and the bot asks
 * which project it is for.
 *
 * Change project is offered only where the project was the bot's pick: its
 * guess at a name they wrote (`guess`, "Plant Pal (my guess)"), or a thread
 * that is about no project. Until 10 Dec 2026 it was "Wrong project", on
 * every card, which read as a warning that something had gone wrong. On the
 * project the thread is about (a Workshop chat, New chat's About), which the
 * person chose, there is nothing to change: the server says so
 * (`chosen`, homeroom-bot-mayor.js planPlace) and the card offers none.
 *
 * What came of it stays on the card, where the buttons were:
 *   filed     the build was asked for; the request's live card follows it
 *   posted    posted, nobody building it: Build it, and its public thread
 *   editor    taken to the editor, which opens beside the thread
 *   declined  as an offer's always was
 * and a card a newer plan replaced is one quiet line.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';

import { useMessages } from '../../lib/i18n/react';
import { DraftFold, DRAFT_FOLD_CHARS, type BotHead } from './bot-head-card';
import { OfferOutcome, OfferRefused, refusalOf, retiredLine, type OfferRefusal } from './bot-question';
import { draftLabels } from './bot-words';
import { MessageMarkdown } from './format';
import { draftStarted, type LiveDraft } from './live-draft-bar';
import { quoteInComposer, tapBotAction } from './store';
import type { BotPlanOffer, ConversationMessage, HomeroomBotMeta } from './types';

/** Pure: the plan a bot message offers, or null: only the bot's own offer carries one. */
export function planOfferOf(message: ConversationMessage): BotPlanOffer | null {
  if (!message.sender.bot || message.deleted) return null;
  const meta = message.metadata?.homeroomBot;
  return meta && meta.kind === 'confirm' && meta.planOffer ? meta.planOffer : null;
}

/** Where a plan card stands. */
export type PlanOfferState = 'open' | 'answered' | 'filed' | 'posted' | 'editor' | 'declined' | 'failed' | 'done' | 'replaced' | 'closed';

/**
 * Pure: where a plan card stands, from its message. What came of it wins
 * (`outcome`); a card settled before the plan's own states were written
 * says `done`, which is `filed` when it names the request it became.
 */
export function planOfferState(meta: Pick<HomeroomBotMeta, 'status' | 'outcome' | 'replaced'>): PlanOfferState {
  const outcome = meta.outcome;
  if (outcome) {
    if (outcome.state === 'done') return outcome.issueNumber ? 'filed' : 'done';
    return outcome.state;
  }
  if (meta.status === 'closed') return meta.replaced ? 'replaced' : 'closed';
  return meta.status === 'answered' ? 'answered' : 'open';
}

/** Pure: the public thread of the request a posted plan became, or null. */
export function planRequestHref(meta: Pick<HomeroomBotMeta, 'appSlug' | 'issueNumber' | 'outcome'>): string | null {
  const number = Number(meta.outcome?.issueNumber || meta.issueNumber);
  if (!meta.appSlug || !Number.isInteger(number) || number <= 0) return null;
  return `#app/${encodeURIComponent(meta.appSlug)}/dev/issues/${number}`;
}

/**
 * Pure (10 Dec 2026): whether an open card offers Change project. Not on the
 * project the thread is about, which the person chose; always on the bot's
 * guess, and on a card from before `chosen` was written.
 */
export function offersProjectChange(plan: Pick<BotPlanOffer, 'guess' | 'chosen'>): boolean {
  return !!plan.guess || !plan.chosen;
}

/** Pure: whether the bot's words before the card only say what the card's heading says. */
export function repeatsHeading(before: string, ...lines: string[]): boolean {
  const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return !!plain(before) && lines.some((line) => plain(before) === plain(line));
}

type Choice = 'yes' | 'post' | 'no' | 'editor' | 'start';

export function BotPlanOfferCard({ message, conversationId, head = null, channels, marks = null }: {
  message: ConversationMessage;
  conversationId: number;
  /** The offer's line, split from the words around it (./bot-head-card.tsx botHead); null when it does not read as one. */
  head?: BotHead | null;
  channels?: ReadonlySet<string>;
  marks?: string | null;
}): ReactNode {
  const t = useMessages('messages');
  const meta = message.metadata?.homeroomBot || null;
  const plan = planOfferOf(message);
  // The choice pressed here, until the message's own state comes back.
  const [pending, setPending] = useState<Choice | 'words' | null>(null);
  const [refused, setRefused] = useState<OfferRefusal | null>(null);
  const settledAs = meta ? `${meta.status || ''}:${meta.outcome?.state || ''}` : '';
  useEffect(() => { setPending(null); setRefused(null); }, [settledAs]);
  if (!meta || !plan) return null;

  const state = planOfferState(meta);
  const words = (text: string) => (text
    ? <MessageMarkdown content={text} channels={channels} appSlug={meta.appSlug} marks={marks} />
    : null);
  const heading = t('messages:planOffer.heading');
  // With no line to split at, the message's own words stand over the card.
  // The bot's fixed lead ("Here is what I would build on <project>.") says
  // what the heading and the project's name under it say: it goes too.
  const lead = meta.appName ? t('messages:bot.words.planOffer', { project: meta.appName }) : '';
  const before = head ? (repeatsHeading(head.before, heading, lead) ? '' : head.before) : message.content;

  if (state === 'replaced') {
    return (
      <>
        {words(before)}
        <p className="bot-plan-replaced" data-bot-plan-offer="" data-plan-state="replaced">{t('messages:planOffer.replaced')}</p>
      </>
    );
  }

  const decide = (choice: Choice) => {
    setPending(choice);
    setRefused(null);
    void tapBotAction(message, { id: choice, label: choice, style: 'secondary', type: 'server' })
      .then((out) => {
        if (choice !== 'editor' || !out) return;
        // The editor opens beside the thread, and what the plan was for is
        // said in the thread as the person's own message, for the bot to act on.
        draftStarted(out.draft as LiveDraft | null);
        if (out.say) void tapBotAction(message, { id: 'say', label: out.say, style: 'secondary', type: 'prompt' }).catch(() => {});
      })
      .catch((error: unknown) => {
        setPending(null);
        setRefused(refusalOf(error));
      });
  };
  const changeProject = () => {
    setPending('words');
    void tapBotAction(message, { id: 'wrong', label: t('messages:planOffer.changeProjectWords'), style: 'secondary', type: 'prompt', quote: true })
      .catch(() => {})
      .then(() => setPending(null));
  };

  const open = state === 'open';
  const busy = pending !== null;
  const project = meta.appName || head?.appName || meta.appSlug || '';
  // #7797: the answer buttons in the language the bot is replying in, when
  // the server resolved it; the screen's own words otherwise. `lang` lets a
  // screen reader say them in that language.
  const label = (key: 'build' | 'change' | 'post' | 'editor' | 'joinBuild' | 'joinPost' | 'notNow', id: string): string =>
    plan.labels?.[key] || t(id);
  const labelLang = plan.labels?.language || undefined;
  const details = head ? draftLabels(head.rest) : '';
  const steps = plan.steps || [];
  const href = planRequestHref(meta);
  const closedLine = state === 'closed'
    ? (meta.closedWhy || (meta.retired ? t(retiredLine(meta.retired)) : meta.expired ? t('messages:bot.offer.expired') : t('messages:bot.actions.closed')))
    : null;

  return (
    <>
      {words(before)}
      <div className="bot-plan-offer" data-bot-plan-offer="" data-plan-state={state} data-plan-join={plan.join ? '' : undefined}
        data-plan-lang={labelLang}>
        <p className="bot-plan-eyebrow">{open ? heading : t('messages:planOffer.headingSettled')}</p>
        <p className="bot-plan-title" data-plan-offer-title="">{plan.title}</p>
        {project ? (
          <p className="bot-plan-project">
            <span data-plan-offer-project="">{plan.guess && open ? t('messages:planOffer.projectGuess', { project }) : project}</span>
            {open && offersProjectChange(plan) ? (
              <Button type="button" variant="unstyled" size="none" ink="none" className="bot-plan-wrong" data-plan-offer="wrong"
                disabled={busy} onClick={changeProject}>
                {t('messages:planOffer.changeProject')}
              </Button>
            ) : null}
          </p>
        ) : null}
        {details ? (
          <div className="bot-plan-details" data-plan-offer-details="">
            {details.length > DRAFT_FOLD_CHARS ? <DraftFold rest={details}>{words(details)}</DraftFold> : words(details)}
          </div>
        ) : null}
        {steps.length ? (
          <ol className="bot-plan-steps" data-plan-offer-steps="">
            {steps.map((step, index) => (
              <li key={`${index}-${step}`}>
                <span className="bot-plan-n" aria-hidden="true">{index + 1}</span>
                <span className="bot-plan-step">{step}</span>
              </li>
            ))}
          </ol>
        ) : null}
        {open ? (
          <div className="messages-bot-answers bot-plan-acts" role="group" aria-label={meta.question || heading} aria-busy={busy || undefined}>
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-primary" data-plan-offer="build"
              disabled={busy} onClick={() => decide('yes')}>
              <span lang={labelLang}>{plan.join ? label('joinBuild', 'messages:planOffer.joinBuild') : label('build', 'messages:planOffer.build')}</span>
            </Button>
            {plan.join ? null : (
              <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-plan-offer="change"
                disabled={busy} onClick={() => quoteInComposer(message, conversationId)}>
                <span lang={labelLang}>{label('change', 'messages:planOffer.change')}</span>
              </Button>
            )}
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-plan-offer="post"
              disabled={busy} onClick={() => decide('post')}>
              <span lang={labelLang}>{plan.join ? label('joinPost', 'messages:planOffer.joinPost') : label('post', 'messages:planOffer.post')}</span>
            </Button>
            {plan.editor && !plan.join ? (
              <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-plan-offer="editor"
                disabled={busy} onClick={() => decide('editor')}>
                <span lang={labelLang}>{label('editor', 'messages:planOffer.editor')}</span>
              </Button>
            ) : null}
            {plan.join ? (
              <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-plan-offer="no"
                disabled={busy} onClick={() => decide('no')}>
                <span lang={labelLang}>{label('notNow', 'messages:planOffer.notNow')}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
        {meta.outcome ? <OfferOutcome outcome={meta.outcome} /> : null}
        {state === 'answered' && meta.answer ? <p className="messages-bot-answered">{t('messages:bot.actions.youChose', { choice: meta.answer })}</p> : null}
        {closedLine ? <p className="messages-bot-answered" data-bot-retired={meta.retired || undefined}>{closedLine}</p> : null}
        {state === 'posted' ? (
          <div className="messages-bot-answers bot-plan-acts" role="group" aria-label={t('messages:planOffer.postedActs')} aria-busy={busy || undefined}>
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-primary" data-plan-offer="start"
              disabled={busy} onClick={() => decide('start')}>
              <span lang={labelLang}>{label('build', 'messages:planOffer.build')}</span>
            </Button>
            {href ? (
              <a className="bot-plan-link" href={href} data-plan-offer="open">{t('messages:planOffer.openPublic')}</a>
            ) : null}
          </div>
        ) : null}
        {open || state === 'posted' ? <OfferRefused refusal={refused} /> : null}
      </div>
    </>
  );
}
