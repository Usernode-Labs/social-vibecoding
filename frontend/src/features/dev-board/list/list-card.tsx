/**
 * ONE OF THE WORKSHOP LIST'S CARDS (30 Nov 2026, ./board-list.tsx): a
 * section of the list (Needs you, Waiting on someone, In progress, Done) in
 * one shape, so a first visit reads four numbers rather than four lists.
 *
 *   ┌───────────────────────────────────────────────────────────┐
 *   │  3   👥 Waiting on someone                    ▫▫▫     ›   │
 *   │      1 waiting on @jo · 2 not started                     │
 *   └───────────────────────────────────────────────────────────┘
 *
 * Shut, it is its number, its name over one line saying what it is made of,
 * and three of its things as small pictures (not on a phone, app.css): the
 * ones with a picture first, and what a row is where it has none. A
 * press anywhere on it opens its rows in place, under the same head, which
 * then says Show less. With nothing in it the card says 0 and why, and is
 * not a button: there is nothing to open. While the filter bar narrows the
 * list, a card with matches is open and stays so (`held`), as every match
 * was in sight before the cards.
 *
 * The heading is the section's name and count, as the bands' was
 * (BandHead's spoken name), and the button inside it is the disclosure.
 */

import { useId, type ReactNode } from 'react';

import { ChevronDownIcon, ChevronRightIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { GlyphTile } from '../../ai/glyph-tile';
import type { Line } from '../../ai/lines';
import type { CardKey } from './open-cards';

/** The first three things a shut card shows, as their rows' pictures. */
export const PEEK_MAX = 3;

export interface ListCardProps {
  id: CardKey;
  /** `data-ai-list` of the section: which of the tab's lists it is. */
  list: string;
  name: string;
  icon: ReactNode;
  /** The card's number; null while the section is still being read. */
  count: number | null;
  /** What it is made of, or why it is empty. */
  line: string;
  /** It asks for you (Needs you): its number in the accent, its card tinted. */
  owe?: boolean;
  /** Its rows, for the shut card's pictures. */
  peeks?: readonly Line[];
  open: boolean;
  /** There is something to open. */
  some: boolean;
  /** Open whatever the viewer chose (the filter bar narrows the list). */
  held?: boolean;
  onToggle: (open: boolean) => void;
  children?: ReactNode;
}

/** Pure: the rows a shut card shows, those with a picture first, then the rest in order. */
export function peekLines(lines: readonly Line[]): Line[] {
  return [...lines.filter((line) => !!line.pic), ...lines.filter((line) => !line.pic)].slice(0, PEEK_MAX);
}

function Peek({ lines }: { lines: readonly Line[] }): ReactNode {
  const shown = peekLines(lines);
  if (!shown.length) return null;
  // A row with no picture is what it is (../../ai/glyph-tile.tsx), not the project's tile again.
  return (
    <span className="board-card-peek" aria-hidden="true" data-board-card-peek="">
      {shown.map((line) => (
        <span key={line.key} className="board-card-peek-one" data-board-card-peek-one={line.pic ? 'shot' : 'glyph'}>
          {line.pic ? <img src={line.pic} alt="" loading="lazy" decoding="async" /> : <GlyphTile glyph={line.glyph} />}
        </span>
      ))}
    </span>
  );
}

export function ListCard({
  id, list, name, icon, count, line, owe = false, peeks = [], open, some, held = false, onToggle, children = null,
}: ListCardProps): ReactNode {
  const t = useMessages('project');
  const tm = useMessages('messages');
  const bodyId = useId();
  const loading = count == null;
  // Open while it has something; a card that holds nothing, or is still
  // being read, is its head alone.
  const shown = !loading && some && (open || held);
  const toggles = !loading && some && !held;
  const spoken = count ? t('project:boardList.heading.count', { count, group: name }) : name;
  const head = (
    <>
      <span className="board-card-n" aria-hidden="true" data-board-card-n="">{loading ? '' : count}</span>
      <span className="board-card-text">
        <span className="board-card-name" aria-hidden="true">
          <span className="board-card-icon">{icon}</span>
          <span className="truncate">{name}</span>
        </span>
        <span className="sr-only">{spoken}</span>
        <span className="board-card-line" data-board-card-line="">{line}</span>
      </span>
      {!loading && !shown && some ? <Peek lines={peeks} /> : null}
      {toggles ? (
        shown ? (
          <span className="board-card-less" data-board-card-less="">
            {tm('messages:ai.work.showLess')}
            <ChevronDownIcon className="board-card-chev rotate-180" aria-hidden="true" />
          </span>
        ) : <ChevronRightIcon className="board-card-chev" aria-hidden="true" />
      ) : null}
    </>
  );
  return (
    <div
      className="board-card"
      data-ai-sheet={id}
      data-board-card={shown ? 'open' : 'shut'}
      data-owe={owe && count ? '' : undefined}
      data-empty={!loading && !some ? '' : undefined}
    >
      <section data-ai-list={list} data-board-list-group={id}>
        <h3 className="m-0">
          {toggles ? (
            <button
              type="button"
              className="board-card-head"
              aria-expanded={shown}
              aria-controls={shown ? bodyId : undefined}
              onClick={() => onToggle(!shown)}
              data-board-card-toggle=""
            >
              {head}
            </button>
          ) : (
            <span className="board-card-head">{head}</span>
          )}
        </h3>
        {shown ? <div id={bodyId} className="pt-1" data-board-card-body="">{children}</div> : null}
      </section>
    </div>
  );
}
