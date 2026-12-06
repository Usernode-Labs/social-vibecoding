/**
 * #7421: what a change's "Checks failing · N" tag stands for.
 *
 * Pressing the tag on a change's card opens this list in place under it: each
 * failed check's name, one line of why it failed, and, when the check tested
 * a page of the app, a link that opens that page of the change's preview. It
 * is the change's Testing card made small — a reading panel, so it has no
 * primary action, only ways to look closer.
 *
 * The rows are read when the list is first opened, from the endpoint the
 * Testing card already reads (`GET /api/sessions/:id/checks?results=failing`,
 * the list form: passing checks are dropped and counted by the server), so a
 * board of cards still costs one read rather than one per row.
 */

import { useEffect, useState, type ReactNode } from 'react';

import { ChevronDownIcon } from '@/components/ui/icons';
import { useMessages } from '../../../lib/i18n/react';

/** How many failures the panel lists before it points at the change's page. */
export const FAILED_SHOWN = 12;
/** The Testing card's own cut for a reason (`AppView._failureInWords`). */
const REASON_MAX = 160;

type RawRow = {
  name?: unknown;
  path?: unknown;
  status?: unknown;
  reason?: unknown;
  failureReason?: unknown;
  advisory?: unknown;
  unit?: unknown;
  index?: unknown;
  failureDetails?: unknown;
};

/** One failed check, shaped for the list. */
export type FailedCheckRow = {
  name: string;
  reason: string;
  /** A page of the app this check tested; null when it names no page. */
  path: string | null;
  advisory: boolean;
};

/** Update from another script visits this same element (`data-failed-toggle`). */

function collapse(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function cutOneLine(text: string): string {
  const said = collapse(text);
  return said.length > REASON_MAX ? `${said.slice(0, REASON_MAX - 1).trimEnd()}…` : said;
}

/** The error line of a unit test's stored excerpt, or its first real line. */
function saidOf(excerpt: unknown): string {
  const text = String(excerpt || '');
  if (!text) return '';
  for (const line of text.split('\n')) {
    const error = /^\s*error:\s*(.*)$/.exec(line);
    if (error) return error[1].replace(/^['"]|['"]$/g, '');
  }
  const first = text.split('\n').find((line) => line.trim() && !/^\s{2}[a-z_]+:/.test(line));
  return first || '';
}

/**
 * Pure: the rows the panel lists, blocking checks before advisory ones, each
 * with the one-line reason the Testing card would give it.
 */
export function failureRows(raw: unknown): FailedCheckRow[] {
  const rows = Array.isArray(raw) ? raw.filter((r) => r && typeof r === 'object') as RawRow[] : [];
  const failed = rows.filter((r) => r.status !== 'pass');
  const blocking = failed.filter((r) => !r.advisory);
  const advisory = failed.filter((r) => r.advisory);
  return [...blocking, ...advisory].map((r) => {
    const name = collapse(String(r.name || r.path || ''));
    const details = Array.isArray(r.failureDetails) ? r.failureDetails : [];
    const first = details[0] && typeof details[0] === 'object' ? details[0] as Record<string, unknown> : null;
    const unit = r.index === -3 || (first && !('said' in first) && /Repo unit suite/.test(name));
    let reason: string;
    if (first && (unit || typeof first.said === 'string' || typeof first.excerpt === 'string')) {
      const said = typeof first.said === 'string' ? first.said : saidOf(first.excerpt);
      reason = said ? `${String(first.test || '')}: ${said}` : '';
      if (!first.test) reason = said;
    } else {
      reason = String(r.failureReason || r.reason || '').split(' | ')[0];
    }
    const path = typeof r.path === 'string' && r.path.startsWith('/') && !r.path.startsWith('//') ? r.path : null;
    return { name, reason: cutOneLine(reason), path, advisory: !!r.advisory };
  });
}

/** The failing checks of one change, read once, as the list's state. */
type Read = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; rows: unknown[] };

function checksUrl(sessionId: number): string {
  const av = typeof window === 'undefined' ? null : (window as unknown as { AppView?: Record<string, any> }).AppView;
  const demo = av && typeof av._withDemo === 'function' ? av._withDemo('results=failing') : 'results=failing';
  return `/api/sessions/${sessionId}/checks?${demo}`;
}

/**
 * The list itself. `sessionId` is the change's own id; `count` is what the
 * tag said, shown only while the read is under way.
 */
export function FailedChecks({ sessionId }: { sessionId: number }): ReactNode {
  const t = useMessages('changes');
  const [read, setRead] = useState<Read>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setRead({ kind: 'loading' });
    fetch(checksUrl(sessionId), { credentials: 'same-origin', cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        if (!live) return;
        const session = body && body.session ? body.session : null;
        if (!session) {
          setRead({ kind: 'error' });
          return;
        }
        setRead({ kind: 'ready', rows: Array.isArray(session.test_results) ? session.test_results : [] });
      })
      .catch(() => { if (live) setRead({ kind: 'error' }); });
    return () => { live = false; };
  }, [sessionId, attempt]);

  const openPreview = (path: string) => {
    const av = typeof window === 'undefined' ? null : (window as unknown as { AppView?: Record<string, any> }).AppView;
    if (av && typeof av.ensureStaging === 'function') {
      av.ensureStaging(sessionId, '', { md: null, path }, {});
    }
  };

  const seeAll = () => {
    const av = typeof window === 'undefined' ? null : (window as unknown as { AppView?: Record<string, any> }).AppView;
    if (av && typeof av.openTopic === 'function') av.openTopic('proposal', sessionId);
  };

  if (read.kind === 'loading') {
    return (
      <div className="mt-2 rounded-[14px] px-3 py-1.5 shadow-[inset_0_0_0_1px_var(--app-sheet-line)]" data-failed-checks="">
        <p className="py-1.5 text-[13px] text-zinc-500 dark:text-zinc-400" aria-live="polite">{t('changes:failedChecks.loading')}</p>
      </div>
    );
  }
  if (read.kind === 'error') {
    return (
      <div className="mt-2 rounded-[14px] px-3 py-1.5 shadow-[inset_0_0_0_1px_var(--app-sheet-line)]" data-failed-checks="">
        <p className="py-1.5 text-[13px] text-zinc-500 dark:text-zinc-400" aria-live="polite">{t('changes:failedChecks.error')}</p>
        <button type="button" className="pb-1.5 text-[13px] font-semibold text-violet-700 hover:underline dark:text-violet-300"
          onClick={() => setAttempt((n) => n + 1)}>{t('changes:failedChecks.retry')}</button>
      </div>
    );
  }

  const rows = failureRows(read.rows);
  if (!rows.length) {
    return (
      <div className="mt-2 rounded-[14px] px-3 py-1.5 shadow-[inset_0_0_0_1px_var(--app-sheet-line)]" data-failed-checks="">
        <p className="py-1.5 text-[13px] text-zinc-500 dark:text-zinc-400" aria-live="polite">{t('changes:failedChecks.none')}</p>
      </div>
    );
  }
  const shown = rows.slice(0, FAILED_SHOWN);
  return (
    <div className="mt-2 rounded-[14px] px-3 py-1.5 shadow-[inset_0_0_0_1px_var(--app-sheet-line)]" data-failed-checks="">
      {shown.map((row, i) => (
        <div key={`${row.name}:${i}`}
          className={`py-[7px] text-[13px] leading-[18px]${i ? ' border-t border-zinc-900/[0.06] dark:border-white/[0.08]' : ''}`}>
          <span className="break-words font-semibold text-zinc-900 dark:text-zinc-100">
            {row.name || t('changes:failedChecks.unnamed')}
          </span>
          {row.advisory ? (
            <span className="dev-badge ms-1.5 align-middle bg-amber-500/10 text-amber-800 dark:text-amber-400">
              {t('changes:failedChecks.advisory')}
            </span>
          ) : null}
          <br />
          <span className="break-words text-zinc-500 dark:text-zinc-400">
            {row.reason || t('changes:failedChecks.noReason')}
          </span>
          {row.path ? (
            <>
              {' '}
              <button type="button"
                className="break-words font-semibold text-violet-700 hover:underline dark:text-violet-300"
                onClick={() => openPreview(row.path!)}>
                {t('changes:failedChecks.openPage', { path: row.path })}
              </button>
            </>
          ) : null}
        </div>
      ))}
      <div className="border-t border-zinc-900/[0.06] pt-2 text-[13px] dark:border-white/[0.08]">
        {rows.length > shown.length ? (
          <span className="text-zinc-500 dark:text-zinc-400">
            {t('changes:failedChecks.shown', { shown: shown.length, count: rows.length })}{' '}
          </span>
        ) : null}
        <button type="button" className="font-semibold text-violet-700 hover:underline dark:text-violet-300" onClick={seeAll}>
          {t('changes:failedChecks.seeAll')}
        </button>
      </div>
    </div>
  );
}

/**
 * The tag as a button: the same chip, with the arrow, that opens or closes
 * the list. `controls` points at the id of the list it owns.
 */
export function FailedChecksToggle({ open, onClick, className, title, data, label }: {
  open: boolean;
  onClick: () => void;
  className: string;
  title?: string;
  data?: Record<string, string>;
  label: string;
}): ReactNode {
  const t = useMessages('changes');
  return (
    <button
      type="button"
      className={className}
      title={title}
      aria-expanded={open}
      aria-label={`${label}, ${t('changes:failedChecks.toggle')}`}
      data-failed-toggle=""
      {...(data || {})}
      onClick={onClick}
    >
      {label}
      <ChevronDownIcon
        className={`ms-1 inline-block h-3 w-3 align-middle transition-transform${open ? ' rotate-180' : ''}`}
        aria-hidden="true"
      />
    </button>
  );
}
