/**
 * NUDGE THE PEOPLE A CHANGE WAITS ON (4 Dec 2026, one thread, every step).
 *
 * A change up for a vote that the reader has approved can sit for days on
 * somebody else's Yes, and the only thing its card offered was to wait. The
 * card now has a Nudge button: Homeroom bot reminds the people the change
 * still waits on (POST /api/conversations/homeroom-bot/nudge/:sessionId),
 * once a day at most for a change. Pressed, the button reads "Nudged" and
 * cannot be pressed again; when somebody was nudged today already it says
 * so under the buttons.
 *
 * Two places draw it: a change's ready card, once its reader approved and
 * it still waits on others (./bot-ready.tsx), and any bot message that
 * carries a `nudge` button (./bot-question.tsx).
 */

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';

import { useMessages } from '../../lib/i18n/react';
import * as api from './api';

export type NudgeState = 'idle' | 'busy' | 'done' | 'soon';

export interface Nudge {
  state: NudgeState;
  /** Why it did not go, or that somebody was nudged today already; null otherwise. */
  said: string | null;
  press: () => void;
}

// The changes nudged from this page, and when: a card drawn again within the
// day still reads "Nudged" (the server would refuse a second one anyway).
const nudgedHere = new Map<number, number>();
const DAY_MS = 24 * 60 * 60 * 1000;

/** Pure: whether a nudge sent at `at` still stands at `now`: the server allows one a day. */
export function nudgeStands(at: number | undefined, now: number): boolean {
  return typeof at === 'number' && now - at < DAY_MS;
}

/** The nudge of one change, held where its button is drawn. */
export function useNudge(sessionId: number | null | undefined): Nudge {
  const [state, setState] = useState<NudgeState>(() => (sessionId && nudgeStands(nudgedHere.get(sessionId), Date.now()) ? 'done' : 'idle'));
  const [said, setSaid] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const press = () => {
    if (!sessionId || state !== 'idle') return;
    setState('busy');
    setSaid(null);
    void api.nudgeChange(sessionId).then((out) => {
      if (out.ok || out.tooSoon) nudgedHere.set(sessionId, Date.now());
      if (!alive.current) return;
      setState(out.ok ? 'done' : out.tooSoon ? 'soon' : 'idle');
      setSaid(out.ok ? null : out.error);
    });
  };
  return { state, said, press };
}

/**
 * Pure: the button's words, as a message id and its values. One person is
 * named ("Nudge maya"); several are "them". Pressed, or refused as too soon,
 * it reads "Nudged".
 */
export function nudgeWords(state: NudgeState, names: readonly string[], more = 0): { id: string; values?: Record<string, unknown> } {
  if (state === 'done' || state === 'soon') return { id: 'messages:ready.nudged' };
  if (state === 'busy') return { id: 'messages:ready.nudging' };
  return names.length === 1 && !more
    ? { id: 'messages:ready.nudgeOne', values: { name: names[0].replace(/^@/, '') } }
    : { id: 'messages:ready.nudgeThem' };
}

/** The button. `label` is a bot message's own words for it, shown until it is pressed. */
export function NudgeButton({ nudge, names = [], more = 0, label = null, className, hook }: {
  nudge: Nudge;
  names?: readonly string[];
  more?: number;
  label?: string | null;
  className: string;
  /** The data attributes its card finds it by. */
  hook?: Record<`data-${string}`, string>;
}): ReactNode {
  const t = useMessages('messages');
  const words = nudgeWords(nudge.state, names, more);
  return (
    <Button type="button" variant="unstyled" size="none" ink="none" className={className}
      {...hook} data-nudge={nudge.state} disabled={nudge.state !== 'idle'} onClick={nudge.press}>
      <span>{nudge.state === 'idle' && label ? label : t(words.id, words.values)}</span>
    </Button>
  );
}

/** What a nudge said, under its buttons: a refusal, or that somebody was nudged today already. */
export function NudgeSaid({ nudge }: { nudge: Nudge }): ReactNode {
  if (!nudge.said) return null;
  return <p className="messages-bot-answered" role="status" data-nudge-said={nudge.state}>{nudge.said}</p>;
}
