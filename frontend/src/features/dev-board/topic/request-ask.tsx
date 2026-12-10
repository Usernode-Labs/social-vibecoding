/**
 * HOMEROOM BOT'S QUESTION AT THE FOOT OF THE REQUEST'S CARD (1 Dec 2026).
 *
 * A thread's decision sits at the foot of its card: a change's Preview and
 * Vote, a request's Build it (now the status card's, ./status-card.tsx). Homeroom
 * bot's overlap note (#6211: this request overlaps another, is part of it,
 * or asks for the same thing) asked its question only in the replies, under
 * its words, and nothing at the foot said the bot was asking. Now the foot
 * asks it in a row of its own, under where the request stands:
 *
 *   Request #6277 changes the same part of the app.       [Choose]
 *   Which should be built first?
 *
 * Choose opens the note's own choices in the row (Build #6277 first, Build
 * this one first, Keep separate), with Cancel, as the ballot between
 * competing changes asks at its foot (./thread-changes.tsx). A choice is the
 * note's own tap (GroupChat.decideBotOffer), so it records itself where it
 * always did, and the row goes once the note is decided.
 *
 * The note keeps its words in the replies. While this row is drawn it says
 * so (`carryAsk`), and the note's buttons give way to a line that opens the
 * choices here (../../group-chat/transcript.tsx). Only the person the note
 * asks sees the row, as only they see its buttons (`requestAsk`).
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';

import { useMessages } from '../../../lib/i18n/react';
import { carryAsk, OPEN_ASK_EVENT, type RequestAsk } from './request-model';

/** Pure: the foot's question for the note, by what its read found and the request it names. */
export function askQuestion(ask: Pick<RequestAsk, 'overlap' | 'other'>): { id: string; values?: Record<string, string> } {
  if (!ask.other) return { id: 'project:topic.card.foot.ask.unnamed' };
  const values = { other: String(ask.other) };
  if (ask.overlap === 'duplicate') return { id: 'project:topic.card.foot.ask.duplicate', values };
  if (ask.overlap === 'part_of') return { id: 'project:topic.card.foot.ask.partOf', values };
  return { id: 'project:topic.card.foot.ask.overlaps', values };
}

export function FootAsk({ ask }: { ask: RequestAsk }): ReactNode {
  const t = useMessages('project');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // The note's buttons in the replies give way while this row is drawn.
  useEffect(() => {
    carryAsk(ask.messageId);
    return () => carryAsk(null);
  }, [ask.messageId]);
  // The note's line in the replies opens the choices here.
  useEffect(() => {
    const open = (event: Event) => {
      if (Number((event as CustomEvent).detail) !== ask.messageId) return;
      setAsking(true);
      box.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    };
    window.addEventListener(OPEN_ASK_EVENT, open);
    return () => window.removeEventListener(OPEN_ASK_EVENT, open);
  }, [ask.messageId]);
  const choose = async (choice: RequestAsk['actions'][number]['id']) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const chat = typeof window !== 'undefined' ? (window as any).GroupChat : null;
      const out = await chat?.decideBotOffer?.(ask.messageId, choice, undefined, ask.offerId ?? undefined);
      if (out && out.ok === false && out.code) setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const question = askQuestion(ask);
  const words = t(question.id, question.values);
  return (
    <div ref={box} className="dev-thread-foot-ask" data-thread-foot-ask={ask.messageId} role="group" aria-label={words}>
      <p className="dev-thread-foot-q">{words}</p>
      {asking ? (
        <>
          {ask.actions.map((a) => (
            <button
              key={a.id}
              type="button"
              className={a.primary ? 'dev-vote-btn' : 'gc-vote-btn'}
              style={a.primary ? { minWidth: 0 } : undefined}
              data-thread-foot-ask-choice={a.id}
              aria-busy={busy || undefined}
              disabled={busy}
              onClick={() => { void choose(a.id); }}
            >
              {a.label}
            </button>
          ))}
          <button type="button" className="dev-change-gate-link" data-thread-foot-ask-cancel="" onClick={() => setAsking(false)}>
            {t('core:common.cancel')}
          </button>
        </>
      ) : (
        <button type="button" className="gc-vote-btn" data-thread-foot-ask-choose="" onClick={() => setAsking(true)}>
          {t('project:topic.card.foot.ask.choose')}
        </button>
      )}
      {failed ? <p className="dev-thread-foot-also" role="status" data-thread-foot-ask-failed="">{t('chat:group.botOffer.failed')}</p> : null}
    </div>
  );
}
