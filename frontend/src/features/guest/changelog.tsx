/**
 * THE PUBLIC CHANGELOG: the page a visitor with no account reads at
 * `/changelog` (features/auth/story.tsx CHANGELOG_PATH, mounted in
 * features/auth/landing.tsx), in the guest Discover's place.
 *
 * What went live on Homeroom, one day at a time, newest first (request
 * #7268). Each day has its date, then one lead change: its picture, its
 * title, a few lines saying what it does and its number. The rest of the
 * day folds into four lists, Fixes, Improvements, API and MCP server, each
 * opening to one line per change (src/services/changelog-categories.js
 * decides which). Every date in the last year is listed on the right from
 * lg, and pressing one jumps to that day; a phone shows each day's own date
 * instead.
 *
 * DRAWN IN THE WEBSITE'S LOOK, as the landing's short story and the page
 * about private communities are: the sky band with a white window in it, the
 * serif, the cream ground and thin ink outlines. Every colour is a variable
 * of public/css/app.css's "THE WEBSITE'S LOOK ON THE SIGNED-OUT PAGES",
 * which the dark shell moves, so nothing here names a dark class.
 *
 * The data is read in an effect, never in the first render (the page is not
 * in the landing's first commit). An IntersectionObserver at the foot loads
 * the next two weeks as it scrolls into view.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ChevronRightIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import { getDateLocale } from '../../lib/i18n/runtime';
import { reducedMotion } from '../../lib/reduced-motion';
import { SITE_DISPLAY, SITE_LABEL } from '../auth/story';

type ListKey = 'fixes' | 'improvements' | 'api' | 'mcp';

type Entry = { id: number; pr_number: number; title: string | null; href: string };
type Lead = Entry & { summary: string | null; picture: string | null };
type Day = { day: string; lead: Lead; lists: Record<ListKey, Entry[]> };
type Page = { days: Day[]; dates: string[]; next: string | null };

const LISTS: { key: ListKey; label: string }[] = [
  { key: 'fixes', label: 'auth:guest.changelog.list.fixes' },
  { key: 'improvements', label: 'auth:guest.changelog.list.improvements' },
  { key: 'api', label: 'auth:guest.changelog.list.api' },
  { key: 'mcp', label: 'auth:guest.changelog.list.mcp' },
];

const NUMBER = 'text-[14px] leading-5 text-[color:var(--site-label)] underline decoration-1 underline-offset-[3px] un-touch-target';
const EMPTY_PAGE: Page = { days: [], dates: [], next: null };

async function readPage(before: string | null): Promise<Page> {
  const res = await fetch(`/api/public/changelog${before ? `?before=${encodeURIComponent(before)}` : ''}`, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`changelog ${res.status}`);
  return (await res.json()) as Page;
}

export function GuestChangelog() {
  const t = useMessages('auth');
  const [page, setPage] = useState<Page>(EMPTY_PAGE);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const current = useRef<Page>(EMPTY_PAGE);
  const busy = useRef(false);
  const foot = useRef<HTMLDivElement | null>(null);

  const locale = getDateLocale();
  const formatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }),
    [locale],
  );
  const dayText = useCallback((day: string) => formatter.format(new Date(`${day}T00:00:00Z`)), [formatter]);

  const first = useCallback(async () => {
    busy.current = true;
    setStatus('loading');
    try {
      const body = await readPage(null);
      current.current = body;
      setPage(body);
      setStatus('ready');
    } catch {
      setStatus('error');
    } finally {
      busy.current = false;
    }
  }, []);

  const more = useCallback(async () => {
    if (busy.current || !current.current.next) return;
    busy.current = true;
    try {
      const body = await readPage(current.current.next);
      const next: Page = {
        days: [...current.current.days, ...body.days],
        dates: body.dates.length ? body.dates : current.current.dates,
        next: body.next,
      };
      current.current = next;
      setPage(next);
    } catch {
      /* The days already read stay; the foot tries again as it is seen. */
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => { void first(); }, [first]);

  // The next two weeks as the foot scrolls into view.
  useEffect(() => {
    const node = foot.current;
    if (!node || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void more();
    }, { rootMargin: '400px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [more, page.days.length]);

  const toggle = (key: string) => {
    setOpen((before) => {
      const after = new Set(before);
      if (after.has(key)) after.delete(key); else after.add(key);
      return after;
    });
  };

  const jumpTo = async (day: string) => {
    const find = () => document.querySelector(`[data-changelog-day="${day}"]`);
    let guard = 0;
    while (!find() && current.current.next && guard < 40) {
      await more();
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      guard += 1;
    }
    const node = find();
    if (!node) return;
    node.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
  };

  return (
    <div data-guest-changelog="" className="flex w-full grow flex-col">
      {/* THE LANDING'S HERO FRAME: the white window on the clouds. */}
      <section className="site-band site-clouds [--band:var(--site-sky)] px-3 pt-3 pb-4 md:px-6 md:pt-5 md:pb-6">
        <div className="border border-[color:var(--site-line)] bg-[var(--site-panel)] px-4 py-6 text-center md:px-10 md:py-8 lg:text-start">
          <div className={SITE_LABEL}>{t('auth:guest.changelog.label')}</div>
          <h1 className={`${SITE_DISPLAY} mt-2 text-[34px] leading-[38px] tracking-[-0.02em] text-[color:var(--site-ink)] md:text-[44px] md:leading-[50px]`}>
            {t('auth:guest.changelog.title')}
          </h1>
        </div>
      </section>

      <div className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-4 py-6 md:px-6 lg:flex-row lg:items-start lg:px-10 lg:py-10">
        <div className="min-w-0 flex-1">
          {status === 'loading' ? (
            <p data-changelog-loading="" className="text-[16px] leading-6 text-[color:var(--site-muted)]">
              {t('auth:guest.changelog.loading')}
            </p>
          ) : null}

          {status === 'error' ? (
            <div data-changelog-error="" className="flex flex-col items-start gap-3">
              <p className="text-[16px] leading-6 text-[color:var(--site-muted)]">{t('auth:guest.changelog.error')}</p>
              <button type="button" onClick={() => void first()} className="rounded-full border border-[color:var(--site-line)] bg-[var(--site-sun)] px-4 py-2 text-[15px] leading-5 font-semibold text-[color:var(--site-ink)] un-touch-target">
                {t('auth:guest.changelog.retry')}
              </button>
            </div>
          ) : null}

          {status === 'ready' && !page.days.length ? (
            <p data-changelog-empty="" className="text-[16px] leading-6 text-[color:var(--site-muted)]">
              {t('auth:guest.changelog.empty')}
            </p>
          ) : null}

          {page.days.map((day) => {
            const lists = LISTS.filter((list) => (day.lists[list.key] || []).length);
            return (
              <section
                key={day.day}
                data-changelog-day={day.day}
                className="border-t border-[color:var(--site-line-soft)] py-8 first:border-t-0 first:pt-0"
                style={{ scrollMarginTop: '64px' }}
              >
                <div className="lg:flex lg:gap-7">
                  <div className="mb-3 lg:mb-0 lg:w-[150px] lg:shrink-0">
                    <span data-changelog-date="" className="inline-block border border-[color:var(--site-line)] bg-[var(--site-sun-pale)] px-2.5 py-1 text-[14px] leading-5 font-semibold text-[color:var(--site-ink)]">
                      {dayText(day.day)}
                    </span>
                  </div>
                  <div className="min-w-0 flex-1">
                    {day.lead.picture ? (
                      <div className="flex justify-center border border-[color:var(--site-line)] bg-[var(--site-sky-pale)] px-4 py-6">
                        <img
                          src={day.lead.picture}
                          alt=""
                          draggable={false}
                          className="block h-auto w-[150px] rounded-[18px] border border-[color:var(--site-line)] bg-[var(--site-panel)] md:w-[180px]"
                        />
                      </div>
                    ) : null}
                    <h2 className={`${SITE_DISPLAY} mt-4 text-[24px] leading-[30px] tracking-[-0.01em] text-[color:var(--site-ink)] md:text-[28px] md:leading-[34px]`}>
                      {day.lead.title}
                    </h2>
                    {day.lead.summary ? (
                      <p className="mt-2 text-[16px] leading-[24px] text-[color:var(--site-muted)] md:text-[17px] md:leading-[26px]">
                        {day.lead.summary}
                      </p>
                    ) : null}
                    <p className="mt-1.5">
                      <a href={day.lead.href} target="_blank" rel="noopener" className={NUMBER}>
                        {t('auth:guest.changelog.number', { number: String(day.lead.pr_number) })}
                      </a>
                    </p>

                    {lists.length ? (
                      <div data-changelog-lists="" className="mt-5 border-b border-[color:var(--site-line-soft)]">
                        {lists.map((list) => {
                          const key = `${day.day}:${list.key}`;
                          const isOpen = open.has(key);
                          return (
                            <div key={list.key} className="border-t border-[color:var(--site-line-soft)]">
                              <button
                                type="button"
                                aria-expanded={isOpen}
                                aria-controls={`changelog-${day.day}-${list.key}`}
                                onClick={() => toggle(key)}
                                className="flex w-full items-center justify-between gap-3 py-3.5 text-start text-[16px] leading-6 font-semibold text-[color:var(--site-ink)] un-touch-target"
                              >
                                <span>{t(list.label)}</span>
                                <ChevronRightIcon
                                  aria-hidden="true"
                                  className={`h-4 w-4 shrink-0 transition-transform ${isOpen ? 'rotate-90' : ''}`}
                                />
                              </button>
                              <ul id={`changelog-${day.day}-${list.key}`} hidden={!isOpen} className="m-0 list-none p-0 pb-2">
                                {day.lists[list.key].map((entry) => (
                                  <li key={entry.id} className="flex items-start justify-between gap-3 py-1.5">
                                    <span className="min-w-0 text-[16px] leading-6 text-[color:var(--site-ink)]">
                                      {entry.title || t('auth:guest.changelog.number', { number: String(entry.pr_number) })}
                                    </span>
                                    <a href={entry.href} target="_blank" rel="noopener" className={`${NUMBER} shrink-0`}>
                                      {t('auth:guest.changelog.number', { number: String(entry.pr_number) })}
                                    </a>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                </div>
              </section>
            );
          })}

          <div ref={foot} aria-hidden="true" className="h-px" />
        </div>

        {/* EVERY DATE ON THE RIGHT, from lg (Notion's changelog). */}
        {page.dates.length ? (
          <nav data-changelog-dates="" aria-label={t('auth:guest.changelog.dates')} className="hidden w-[220px] shrink-0 lg:sticky lg:top-14 lg:block">
            <h2 className={SITE_LABEL}>{t('auth:guest.changelog.dates')}</h2>
            <div className="mt-2 border-s border-[color:var(--site-line-soft)] ps-4">
              {page.dates.map((day) => (
                <button
                  key={day}
                  type="button"
                  onClick={() => void jumpTo(day)}
                  className="block w-full py-[7px] text-start text-[15px] leading-5 text-[color:var(--site-muted)] hover:text-[color:var(--site-ink)] un-touch-target"
                >
                  {dayText(day)}
                </button>
              ))}
            </div>
          </nav>
        ) : null}
      </div>
    </div>
  );
}
