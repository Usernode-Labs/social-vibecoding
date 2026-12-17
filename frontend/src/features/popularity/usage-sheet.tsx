/**
 * USAGE (#5624): how much a project's app was used over the last 7 or 30
 * days, for its members. The small sheet a project's Settings opens
 * (../dev-board/actions-row.tsx DevPlusMenu, the `data-plus="usage"` row).
 *
 * Read only, and made from what hearts and plays already keep
 * (GET /api/apps/:slug/usage, src/services/app-usage.js): counts, and nobody
 * named. Top to bottom:
 *
 *   the window   Last 7 days or Last 30 days, a switch of two.
 *   four cells   Plays (one per person per day), People (accounts that
 *                used it), Came back (of them, on more than one day) and
 *                Hearts (all of them, with how many are new).
 *   the time     under them, how long people used it on a day they did, on
 *                average, once five accounts are behind the figure.
 *   the days     one bar a day, oldest first, as tall as that day's plays
 *                against the busiest day. The bars are a picture: a screen
 *                reader gets the same days as a list of words. Over them, in
 *                words, whether plays went up or down on the days before.
 *
 * Drawn the way the ⋯'s other pop-ups are (../versions/updates-sheet.tsx):
 * portalled to <body> and handed to the kit as a modal, existing only while
 * it is open. The read happens in an effect, once per window.
 *
 * Last comes the app's own link: people who opened it by its address, the
 * pages they landed on and the sites they came from. Apart from plays, which
 * are opens inside Homeroom (src/services/direct-visits.js).
 */

import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

import { InlineError } from '../apps/load-error';
import { useMessages } from '../../lib/i18n/react';
import { useSheet } from '../../lib/sheet';

export interface UsageDay { day: string; plays: number }
export interface Usage {
  direct: UsageDirect;
  days: number;
  daily: UsageDay[];
  plays: number;
  people: number;
  returning: number;
  hearts: number;
  newHearts: number;
  /** The plays of the window just before, as long again. */
  previousPlays: number;
  /** Average seconds an account used it on a day it did; null while too few did. */
  visitSeconds: number | null;
}
export interface UsageDirect {
  visits: number;
  pages: { name: string; visits: number }[];
  from: { name: string; visits: number }[];
}

export const USAGE_WINDOWS = ['7', '30'] as const;

const count = (n: unknown): number => Math.max(0, Math.floor(Number(n) || 0));

/** The direct visits of the server's answer: nothing when it carries none. */
function directFrom(raw: unknown): UsageDirect {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rows = (list: unknown, key: 'path' | 'site') => (Array.isArray(list) ? list : [])
    .filter((r) => !!r && typeof (r as Record<string, unknown>)[key] === 'string')
    .map((r) => ({ name: (r as Record<string, string>)[key], visits: count((r as Record<string, unknown>).visits) }));
  return { visits: count(b.visits), pages: rows(b.pages, 'path'), from: rows(b.from, 'site') };
}

/** The server's answer, held to its shape. Null when it is not one. */
export function usageFrom(body: unknown): Usage | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const daily = (Array.isArray(b.daily) ? b.daily : [])
    .filter((d): d is { day: string; plays?: unknown } => !!d && typeof (d as { day?: unknown }).day === 'string')
    .map((d) => ({ day: d.day, plays: count(d.plays) }));
  return {
    direct: directFrom(b.direct),
    days: count(b.days),
    daily,
    plays: count(b.plays),
    people: count(b.people),
    returning: count(b.returning),
    hearts: count(b.hearts),
    newHearts: count(b.newHearts),
    previousPlays: count(b.previousPlays),
    visitSeconds: count(b.visitSeconds) || null,
  };
}

/** Read one window. Null when it could not be read. */
export async function readUsage(slug: string, days: string): Promise<Usage | null> {
  try {
    const res = await fetch(`/api/apps/${encodeURIComponent(slug)}/usage?days=${encodeURIComponent(days)}`, { credentials: 'same-origin' });
    if (!res.ok) return null;
    return usageFrom(await res.json());
  } catch {
    return null;
  }
}

/** A day of the server's (UTC) as words: "Mon, Dec 7". */
export function dayLabel(day: string, locale?: string): string {
  const at = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(at.getTime())) return day;
  try {
    return at.toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  } catch {
    return day;
  }
}

/** How tall a day's bar is, of 100: the busiest day is full, a day with any play is seen. */
export function barHeight(plays: number, most: number): number {
  if (!plays || !most) return 0;
  return Math.max(4, Math.round((plays / most) * 100));
}

/** Which way plays went on the window before: the message, less its prefix. */
export function trendKey(plays: number, previous: number): 'first' | 'up' | 'down' | 'same' {
  if (!previous) return 'first';
  if (plays > previous) return 'up';
  return plays < previous ? 'down' : 'same';
}

const TRENDS = {
  up: 'project:usage.trend.up',
  down: 'project:usage.trend.down',
  same: 'project:usage.trend.same',
} as const;

const CELLS = 'grid grid-cols-2 overflow-hidden rounded-[20px] shadow-[inset_0_0_0_1px_var(--app-sheet-line)]';
const CELL = 'flex min-w-0 flex-col gap-0.5 px-4 py-3';
const CELL_START = 'shadow-[inset_0_1px_0_var(--app-sheet-line)]';
const CELL_END = 'shadow-[inset_1px_0_0_var(--app-sheet-line)]';
const CELL_WIDE = 'col-span-2 shadow-[inset_0_1px_0_var(--app-sheet-line)]';
const CELL_LAST = 'shadow-[inset_1px_1px_0_var(--app-sheet-line)]';
const LABEL = 'text-xs font-semibold leading-4 tracking-[0.02em] text-zinc-500 dark:text-zinc-400';
const NUMBER = 'text-[1.625rem] font-bold leading-9 tracking-[-0.01em] tabular-nums text-zinc-900 dark:text-zinc-100';
const NOTE = 'text-xs leading-4 text-zinc-500 dark:text-zinc-400';

function Cell({ label, value, note, edge, ...data }: {
  label: string; value: number | string; note: string; edge: string;
} & { [key: `data-${string}`]: string | undefined }) {
  return (
    <div {...data} className={`${CELL} ${edge}`}>
      <span className={LABEL}>{label}</span>
      <span className={NUMBER}>{typeof value === 'number' ? value.toLocaleString() : value}</span>
      <span className={NOTE}>{note}</span>
    </div>
  );
}

function VisitList({ title, rows }: { title: string; rows: { name: string; visits: number }[] }) {
  if (!rows.length) return null;
  return (
    <div>
      <h4 className={LABEL}>{title}</h4>
      <ul className="mt-1">
        {rows.map((r) => (
          <li key={r.name} className="flex items-baseline justify-between gap-3 py-1 text-sm">
            <span className="min-w-0 truncate" dir="ltr">{r.name}</span>
            <span className="tabular-nums text-zinc-500 dark:text-zinc-400">{r.visits.toLocaleString()}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function UsageSheet({ slug, name, onClose }: { slug: string; name: string; onClose: () => void }) {
  const t = useMessages('project');
  // Lifted into the kit's modal while it is open (lib/sheet.ts), which owns
  // the backdrop, Escape, Back and focus.
  const { rootRef: root, panelRef: card } = useSheet({ kind: 'modal', onClose });
  const [days, setDays] = useState<string>(USAGE_WINDOWS[0]);
  // What each window answered: undefined until it has, null when it failed.
  const [read, setRead] = useState<Record<string, Usage | null | undefined>>({});
  const usage = read[days];
  useEffect(() => {
    if (read[days] !== undefined) return undefined;
    let live = true;
    void readUsage(slug, days).then((found) => {
      if (live) setRead((before) => ({ ...before, [days]: found }));
    });
    return () => { live = false; };
  }, [slug, days, read]);

  const most = usage ? usage.daily.reduce((top, d) => Math.max(top, d.plays), 0) : 0;
  const first = usage && usage.daily.length ? usage.daily[0].day : '';
  const last = usage && usage.daily.length ? usage.daily[usage.daily.length - 1].day : '';
  const visitTime = (seconds: number | null): string => {
    if (!seconds) return '–';
    const minutes = Math.round(seconds / 60);
    return minutes ? t('project:usage.time.minutes', { count: minutes }) : t('project:usage.time.short');
  };
  const trend = usage ? trendKey(usage.plays, usage.previousPlays) : 'first';
  const title = t('project:usage.title', { project: name });
  return (
    <div ref={root} className="rounded-2xl bg-white dark:bg-zinc-900 mb-5">
      <div ref={card} id="usage-sheet" className="flex flex-col px-4 pb-5" aria-label={title}>
        <h2 className="text-lg font-bold pt-3 pb-1 break-words">{title}</h2>
        <p className="pb-3 text-sm text-zinc-500 dark:text-zinc-400">{t('project:usage.lead')}</p>
        <Tabs kind="radio" look="segment" size="md" fill values={USAGE_WINDOWS} value={days} onValueChange={setDays}>
          <TabsList aria-label={t('project:usage.window.label')}>
            <TabsTrigger value="7" data-usage-window="7">{t('project:usage.window.week')}</TabsTrigger>
            <TabsTrigger value="30" data-usage-window="30">{t('project:usage.window.month')}</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="mt-4 space-y-4" aria-live="polite" aria-busy={usage === undefined}>
          {usage === undefined ? (
            <p className="py-8 text-center text-sm text-zinc-500 dark:text-zinc-400" role="status" data-usage-loading="">{t('project:usage.loading')}</p>
          ) : null}
          {usage === null ? <InlineError message={t('project:usage.failed')} /> : null}
          {usage ? (
            <>
              <div className={CELLS} data-usage-figures={String(usage.days)}>
                <Cell data-usage-plays={String(usage.plays)} edge="" label={t('project:usage.plays.label')} value={usage.plays} note={t('project:usage.plays.note')} />
                <Cell data-usage-people={String(usage.people)} edge={CELL_END} label={t('project:usage.people.label')} value={usage.people} note={t('project:usage.people.note')} />
                <Cell data-usage-returning={String(usage.returning)} edge={CELL_START} label={t('project:usage.returning.label')} value={usage.returning} note={t('project:usage.returning.note')} />
                <Cell data-usage-hearts={String(usage.hearts)} edge={CELL_LAST} label={t('project:usage.hearts.label')} value={usage.hearts} note={t('project:usage.hearts.note', { count: usage.newHearts })} />
                <Cell
                  data-usage-time={String(usage.visitSeconds ?? '')}
                  edge={CELL_WIDE}
                  label={t('project:usage.time.label')}
                  value={visitTime(usage.visitSeconds)}
                  note={usage.visitSeconds ? t('project:usage.time.note') : t('project:usage.time.few')}
                />
              </div>
              {usage.plays || usage.previousPlays ? (
                <p className="text-sm text-zinc-700 dark:text-zinc-300" data-usage-trend={trend}>
                  {trend === 'first'
                    ? (days === '30' ? t('project:usage.trend.first.month') : t('project:usage.trend.first.week'))
                    : t(TRENDS[trend], { count: usage.previousPlays, days: usage.days })}
                </p>
              ) : null}
              {most ? (
                <div data-usage-days={String(usage.daily.length)}>
                  <h3 className={LABEL}>{t('project:usage.days.title')}</h3>
                  <div className="mt-2 flex h-24 items-end gap-px" aria-hidden="true">
                    {usage.daily.map((d) => (
                      <span key={d.day} className="flex h-full min-w-0 flex-1 items-end" title={t('project:usage.days.day', { day: dayLabel(d.day), count: d.plays })}>
                        <span
                          className={`w-full rounded-t-sm ${d.plays ? 'bg-zinc-400 dark:bg-zinc-500' : 'bg-zinc-200 dark:bg-zinc-800'}`}
                          style={{ height: d.plays ? `${barHeight(d.plays, most)}%` : '2px' }}
                        />
                      </span>
                    ))}
                  </div>
                  <div className={`mt-1 flex justify-between ${NOTE}`} aria-hidden="true">
                    <span>{dayLabel(first)}</span>
                    <span>{t('project:usage.days.most', { count: most })}</span>
                    <span>{dayLabel(last)}</span>
                  </div>
                  <ul className="sr-only">
                    {usage.daily.map((d) => (
                      <li key={d.day}>{t('project:usage.days.day', { day: dayLabel(d.day), count: d.plays })}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="text-sm text-zinc-500 dark:text-zinc-400" data-usage-none="">
                  {days === '30' ? t('project:usage.none.month') : t('project:usage.none.week')}
                </p>
              )}
              <section className="space-y-3" data-usage-direct={String(usage.direct.visits)}>
                <div className="flex flex-col gap-0.5">
                  <h3 className={LABEL}>{t('project:usage.direct.title')}</h3>
                  <span className={NUMBER}>{usage.direct.visits.toLocaleString()}</span>
                  <span className={NOTE}>{t('project:usage.direct.note')}</span>
                </div>
                <VisitList title={t('project:usage.direct.pages')} rows={usage.direct.pages} />
                <VisitList title={t('project:usage.direct.from')} rows={usage.direct.from} />
              </section>
            </>
          ) : null}
        </div>
        <div className="flex gap-3 mt-5">
          <Button type="button" className="min-h-[44px] flex-1" onClick={onClose}>{t('core:common.done')}</Button>
        </div>
      </div>
    </div>
  );
}
