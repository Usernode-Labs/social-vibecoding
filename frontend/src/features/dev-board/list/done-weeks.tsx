/**
 * THE NEW WORKSHOP'S DONE CARD, OPEN (30 Nov 2026, ./board-list.tsx; an
 * experiment, Settings › Experimental). What went live this week, one Show
 * more under it, then every week before it as one row.
 *
 *   Done                                              Show less ⌃
 *   ── rows that went live this week, five, then Show more ──
 *   Earlier weeks
 *   Last week · 23 – 29 Nov                         31 live  ›
 *   16 – 22 Nov                                     40 live  ›
 *   9 – 15 Nov                                      27 live  ›
 *   All earlier weeks
 *
 * ONE SHOW MORE. The rows had two: the band's own ("Show 15 more") over
 * the Done column's pager ("Show 5,323 more"), which read the next page of
 * the history. Here one press shows twenty more of what is read, and reads
 * the next page itself once what is read runs out (AppView
 * `loadMoreMerged`), as the Homeroom bot tab's Done does. It is drawn while
 * there is more of this week to show, so it never walks into last week. (The
 * column's age cut, the last seven days, always holds all of this week: what
 * it hides is older.)
 *
 * OLDER WEEKS are the Workshop's own week rows (../workshop/week-pages.tsx
 * WeekRow: the week's name, its dates and how many went live), the first
 * three here and All earlier weeks for the rest, and each opens that week's
 * page, which reads the history back to it (AppView `openWorkshopWeek`).
 * A week is a page of its own, never a fold inside this card.
 *
 * While the filter bar narrows the list there are no weeks: the card lists
 * what matches, newest first, and Show more reads on for older matches.
 */

import { useEffect, useState, type ReactNode } from 'react';

import { ChevronDownIcon, ChevronRightIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { BandNote, BandRows, MORE } from '../../ai/lists';
import { BAND_FIRST, DONE_STEP, type Line } from '../../ai/lines';
import { newFirst } from '../../ai/visit';
import type { FooterSpec } from '../card/model';
import { WeekRow } from '../workshop/week-pages';
import type { SinceWeek } from '../workshop/workshop';
import { doneWords, type TaskWords } from './task-model';

/** The earlier weeks the card lists before All earlier weeks. */
export const DONE_WEEKS_FIRST = 3;

/** Pure: Monday 00:00 UTC of the week `ms` is in, the week "went live this week" counts. */
export function weekStartUtc(ms: number): number {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
}

const DAY_MS = 86400000;

/** Pure: 00:00 UTC of the day `ms` is in, the day "today" counts from (the week's own clock). */
export function dayStartUtc(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** One day of Done's week on its shut card (./list-card.tsx). */
export interface DayBar {
  /** 00:00 UTC of the day. */
  at: number;
  /** How many went live that day; null where the list has not read that far back yet. */
  n: number | null;
  today: boolean;
  /** Still to come. */
  later: boolean;
}

/**
 * Pure: this week's days, Monday first, by the UTC clock the week's count
 * keeps: how many of the rows read went live on each. While the history
 * reads on (`more`: the oldest row read is still this week's), the days
 * before that row's are not known, and say so rather than zero.
 */
export function doneDays(items: readonly DoneItem[], more: boolean, nowMs: number): DayBar[] {
  const start = weekStartUtc(nowMs);
  const today = Math.min(6, Math.floor((nowMs - start) / DAY_MS));
  const counts = [0, 0, 0, 0, 0, 0, 0];
  for (const item of items) {
    const i = Math.floor((item.at - start) / DAY_MS);
    if (i >= 0 && i < 7) counts[i] += 1;
  }
  const oldest = items.length ? items[items.length - 1].at : nowMs;
  const known = more ? Math.max(0, Math.floor((oldest - start) / DAY_MS)) : 0;
  return counts.map((n, i) => ({
    at: start + i * DAY_MS,
    n: i > today ? 0 : i < known ? null : n,
    today: i === today,
    later: i > today,
  }));
}

/** One Done row and when it went live (ms; 0 where nobody said). */
export interface DoneItem {
  line: Line;
  at: number;
}

/**
 * Pure: what the card lists. Unnarrowed, the rows of this week (from
 * Monday 00:00 UTC) and whether the history may hold more of it (the
 * oldest row read is still this week's and the pager reads on); narrowed,
 * every row, and more while the pager reads on.
 */
export function doneRows(items: readonly DoneItem[], narrowed: boolean, pagerMore: boolean, nowMs: number): { lines: Line[]; more: boolean } {
  if (narrowed) return { lines: items.map((item) => item.line), more: pagerMore };
  const start = weekStartUtc(nowMs);
  const week = items.filter((item) => item.at >= start);
  const oldest = items.length ? items[items.length - 1].at : 0;
  return { lines: week.map((item) => item.line), more: pagerMore && (!items.length || oldest >= start) };
}

/**
 * Pure (1 Dec 2026): Done's number and line while the filters' Yours is
 * ticked, which narrows the rows and leaves the card as it was: what of
 * yours went live this week, or "None this week · N before" (N+ while the
 * pager reads on), never everything of yours ever as one number.
 */
export function yoursDoneHead(items: readonly DoneItem[], pagerMore: boolean, nowMs: number): { week: number; said: TaskWords } {
  const start = weekStartUtc(nowMs);
  const week = items.filter((item) => item.at >= start).length;
  return { week, said: doneWords({ week, before: items.length - week, more: pagerMore }) };
}

/** Pure: the weeks before this one, newest first (the Workshop's week list, ../workshop/workshop.tsx sinceWeeks). */
export function earlierWeeks(weeks: readonly SinceWeek[], nowMs: number): SinceWeek[] {
  const start = weekStartUtc(nowMs);
  return weeks.filter((week) => !week.live && week.startMs < start);
}

function callAppView(fn: string): void {
  const av = typeof window !== 'undefined' ? (window as any).AppView : null;
  if (av && typeof av[fn] === 'function') av[fn]();
}

export interface DoneWeeksProps {
  items: readonly DoneItem[];
  /** The filter bar narrows the list: no weeks, every match. */
  narrowed: boolean;
  /** The Done column's pager (AppView), for what is not read yet. */
  footer: FooterSpec | null;
  /** The weeks before this one; none while narrowed. */
  weeks: readonly SinceWeek[];
  onWeek?: (week: SinceWeek) => void;
  onEarlier?: () => void;
  /**
   * 1 Dec 2026: when your last visit to this list ended, as its line says it
   * ("New since 9:40"): what went live since then (each row's `isNew`,
   * ./visit-marks.ts) comes first, the line under it. '' marks nothing.
   */
  since?: string;
}

export function DoneWeeks({ items, narrowed, footer, weeks, onWeek, onEarlier, since = '' }: DoneWeeksProps): ReactNode {
  const t = useMessages('project');
  const tm = useMessages('messages');
  const [shown, setShown] = useState<number>(BAND_FIRST.done);
  useEffect(() => { setShown(BAND_FIRST.done); }, [narrowed]);
  const pager = !!footer && footer.kind === 'loadMerged';
  const reading = !!footer && footer.kind === 'loadMerged' && footer.loading;
  const now = Date.now();
  const rowsNow = doneRows(items, narrowed, pager, now);
  const lines = newFirst(rowsNow.lines);
  const { more } = rowsNow;
  const drawn = lines.slice(0, shown);
  const can = lines.length > shown || more;
  const showMore = () => {
    setShown((n) => n + DONE_STEP);
    // What is read runs out within this press: read on.
    if (lines.length - shown > DONE_STEP || !more || reading) return;
    callAppView('loadMoreMerged');
  };
  const past = narrowed ? [] : earlierWeeks(weeks, now);
  return (
    <>
      {drawn.length ? <BandRows lines={drawn} first={Infinity} lift={false} since={since} /> : (
        <BandNote>{narrowed ? t('project:boardList.card.filtered') : t('project:boardList.done.noneThisWeek')}</BandNote>
      )}
      {can ? (
        <button type="button" className={MORE} onClick={showMore} disabled={reading && lines.length <= shown} data-ai-history-more="" data-board-done-more="">
          {reading && lines.length <= shown ? t('project:kanban.footer.loading') : tm('messages:ai.band.showMore')}
          <ChevronDownIcon className="h-4 w-4" aria-hidden="true" />
        </button>
      ) : null}
      {past.length ? (
        <div className="board-done-weeks" role="group" aria-labelledby="board-done-weeks-label" data-board-done-weeks="">
          <h4 className="board-done-weeks-label" id="board-done-weeks-label">{t('project:boardList.done.weeksHeading')}</h4>
          <div className="dev-ws-wlist">
            {past.slice(0, DONE_WEEKS_FIRST).map((week) => <WeekRow key={week.key} week={week} onOpen={() => onWeek?.(week)} />)}
          </div>
          {past.length > DONE_WEEKS_FIRST && onEarlier ? (
            <button type="button" className={MORE} onClick={onEarlier} data-ai-history-more="" data-board-done-earlier="">
              {t('project:boardList.done.allEarlier')}
              <ChevronRightIcon className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
