/**
 * The box of a question's card (./ask.ts), in the picture's place: each
 * question with its suggested answers, or the options with one to pick. An
 * offer has the bot's words there (./task-box.tsx), and its buttons are the
 * card's own.
 *
 * It is as tall as what it holds, up to the room the card has left, and then
 * scrolls: every answer has to be in reach. While there is more below, its
 * foot fades. The words are the bot's, drawn as text, in their own direction.
 */

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

import { useMessages } from '../../lib/i18n/react';
import { radioGroupKeys } from '../../lib/radio-group';
import { rowsOf, type Picks } from './ask';
import type { NeedsAsk } from './task';

export function AskBox({ ask, picks, onPicks, href }: {
  ask: NeedsAsk;
  picks: Picks;
  /** Not given on the copy Next leaves behind, which is still. */
  onPicks?: (picks: Picks) => void;
  /** The chat at the message, for an answer in one's own words. */
  href: string;
}): ReactNode {
  const t = useMessages('communities');
  useMessages('messages');
  const { questions, options } = rowsOf(ask);
  const ref = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  const read = () => { const el = ref.current; if (el) setCut(el.scrollHeight - el.clientHeight - el.scrollTop > 1); };
  useLayoutEffect(() => {
    const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(read) : null;
    read();
    if (ref.current) watch?.observe(ref.current);
    return () => watch?.disconnect();
  }, [ask]);
  const put = (at: number, to: number) => onPicks?.(picks.map((p, i) => (i === at ? to : p)));
  const keys = radioGroupKeys(options.map((o) => o.key), options[picks[0] ?? -1]?.key, (key) => put(0, options.findIndex((o) => o.key === key)));
  const title = typeof ask.card?.title === 'string' ? ask.card.title.trim() : '';
  const head = title || t('communities:review.task.box.choices');
  return (
    <div className="rf-box-room">
      <div ref={ref} className="rf-box" data-rf-box="ask" data-cut={cut ? '' : undefined} onScroll={read}>
        <h3 className="rf-box-head" dir="auto">{head}</h3>
        {questions.length ? (
          <ol>
            {questions.map((q, i) => (
              <li key={i} className="rf-ask" data-rf-ask={i + 1}>
                <p className="rf-ask-q" dir="auto">{q.question}</p>
                <Tabs kind="radio" look="chip" values={q.answers.map((_, j) => String(j))} value={picks[i] == null ? '' : String(picks[i])} onValueChange={(next) => put(i, Number(next))}>
                  <TabsList className="rf-why-chips flex-wrap overflow-visible" aria-label={q.question}>
                    {q.answers.map((answer, j) => <TabsTrigger key={j} value={String(j)} data-rf-ask-answer={j}><span dir="auto">{answer}</span></TabsTrigger>)}
                  </TabsList>
                </Tabs>
              </li>
            ))}
          </ol>
        ) : (
          // One tab stop, and the arrow keys move the pick (#6510).
          <div role="radiogroup" aria-label={head} className="rf-ask-options" onKeyDown={keys.onKeyDown}>
            {options.map((o, i) => (
              <button key={o.key} type="button" role="radio" aria-checked={picks[0] === i} tabIndex={keys.tabIndex(o.key)} className="rf-ask-option" data-rf-ask-option={o.key} onClick={() => put(0, i)}>
                <b className="rf-box-n" aria-hidden="true">{o.key}</b>
                <span className="rf-box-words">
                  <span className="rf-ask-q" dir="auto">{o.title}</span>
                  {o.detail ? <span className="rf-ask-sub" dir="auto">{o.detail}</span> : null}
                </span>
              </button>
            ))}
          </div>
        )}
        <a className="rf-ask-own" href={href} data-rf-ask-own="">{t('communities:review.task.ownWords')}</a>
      </div>
    </div>
  );
}
