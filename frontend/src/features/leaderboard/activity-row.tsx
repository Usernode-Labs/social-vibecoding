import type { ReactNode } from 'react';

import { useMessages } from '../../lib/i18n/react';
import { t as translate } from '../../lib/i18n/runtime';
import { getTimeZone, zonedDay } from '../../lib/time-zone';

/**
 * One points activity, with when it happened (#3648), for the activity list in
 * the standings drill-down (./topochain-standings.tsx).
 *
 * The list showed only what was done and the points, so nobody could tell
 * which day a credit belonged to or check it against what they remember
 * doing. Every activity the API returns carries `activity_at`; this turns it
 * into one compact line in the viewer's own locale and timezone (the one
 * picked in Settings › Language, #6479, else the device's):
 *
 *   this year        Fri, Oct 2 · 04:32 PM
 *   an earlier year  Fri, Oct 2, 2025 · 04:32 PM
 *
 * The API explicitly distinguishes old day-only records from precise
 * occurrence times. A real noon or midnight action keeps its hour. The noon
 * sentinel is only a fallback for responses from an older server.
 *
 * Kept out of ./topochain-leaderboard.js on purpose: that view module must
 * stay import-free (tests evaluate it in a bare vm), so it passes
 * `activity_at` through and the renderer formats it.
 */

export interface ActivityWhen {
  /** What the row shows. */
  text: string;
  /** The unelided form, for `title`. */
  title: string;
  /** The instant, for `<time dateTime>`. */
  iso: string;
}

export type ActivityTimePrecision = 'day' | 'instant';

const formatters = new Map<string, Intl.DateTimeFormat>();
function format(date: Date, key: string, options: Intl.DateTimeFormatOptions): string {
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, options);
    formatters.set(key, formatter);
  }
  return formatter.format(date);
}

/**
 * A date-only credit: the 12:00:00.000 UTC noon anchor the scorer pins, or
 * exactly 00:00:00.000 UTC, which an unmarked row saved by a day-grained
 * writer carries. Responses from an older server send no precision for
 * either, and neither may print an invented hour.
 */
export function isDateOnly(date: Date): boolean {
  if (date.getUTCMinutes() !== 0 || date.getUTCSeconds() !== 0
    || date.getUTCMilliseconds() !== 0) return false;
  const hour = date.getUTCHours();
  return hour === 12 || hour === 0;
}

export function activityWhen(
  value: string | null | undefined,
  opts: { now?: Date; precision?: ActivityTimePrecision | null; dayOnly?: boolean } = {},
): ActivityWhen | null {
  if (value == null || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const now = opts.now || new Date(Date.now());
  const dateOnly = opts.precision ? opts.precision === 'day' : isDateOnly(date);
  // The date-only case reads the calendar day in UTC, so the year test does too.
  // An instant is read in the picked zone (#6479), or the device's.
  const picked = getTimeZone();
  const year = dateOnly ? date.getUTCFullYear() : zonedDay(date).year;
  const zone: Intl.DateTimeFormatOptions = dateOnly ? { timeZone: 'UTC' } : (picked ? { timeZone: picked } : {});
  const z = dateOnly ? 'utc' : `local-${picked || ''}`;
  const day = year === zonedDay(now).year
    ? format(date, `day-${z}`, { ...zone, weekday: 'short', month: 'short', day: 'numeric' })
    : format(date, `day-year-${z}`, { ...zone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const fullDay = format(date, `full-${z}`, { ...zone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  // #6967: a "Credited Thu, Nov 12" line wants the day alone even for an
  // exact instant, so the caller can ask for it without cutting the time off
  // a translated "{{day}} · {{time}}" string.
  if (opts.dayOnly) return { text: day, title: fullDay, iso: date.toISOString() };
  if (dateOnly) return { text: day, title: fullDay, iso: date.toISOString() };
  // The hour unpadded, "4:14 AM", as every stamp is (lib/timestamp.ts).
  const time = format(date, `time-${z}`, { ...zone, hour: 'numeric', minute: '2-digit' });
  return {
    text: translate('leaderboard:activity.dayTime', { day, time }),
    title: translate('leaderboard:activity.dayTimeFull', { day: fullDay, time }),
    iso: date.toISOString(),
  };
}

/**
 * The row both lists draw: what was done, when, and the points. The date is
 * a second, smaller line under the reason, so a long reason still wraps
 * beside the points rather than pushing them off the row.
 *
 * A graded activity (#3200) also carries the grader's `reason`: one more
 * line of the same small muted text, between the label and the date, saying
 * why it earned the points it did. When there is no reason (ungraded point
 * sources) the line is absent and the markup is what it always was.
 *
 * `href` makes the reason a link (#3247): an in-app address the caller built,
 * never a URL from a payload.
 *
 * #6967 adds two optional lines for the challenge History tab: `note`, why an
 * action did not count toward the challenge's progress, and `credited`, when
 * the points were written. Both are absent everywhere else, so Standings and
 * "What counted" draw exactly the markup they always did.
 */
export function ActivityRow({ text, points, at, precision, reason, href, note, credited }: {
  text: string; points: string; at?: string | null; precision?: ActivityTimePrecision | null; reason?: string | null;
  href?: string | null; note?: string | null; credited?: string | null;
}): ReactNode {
  // Subscribed: the date line's separator is read by activityWhen.
  useMessages('leaderboard');
  const when = activityWhen(at, { precision });
  const why = typeof reason === 'string' ? reason.trim() : '';
  const creditedWhen = activityWhen(credited, { dayOnly: true });
  return (
    <li className="flex items-start justify-between gap-3 text-xs">
      <span className="min-w-0">
        {href ? (
          <a href={href} className="block text-violet-700 hover:underline dark:text-violet-400">{text}</a>
        ) : (
          <span className="block text-zinc-600 dark:text-zinc-300">{text}</span>
        )}
        {note ? (
          <span
            className="block text-[0.6875rem] text-zinc-500 dark:text-zinc-400"
            data-activity-note=""
          >
            {note}
          </span>
        ) : null}
        {why ? (
          <span
            className="block text-[0.6875rem] text-zinc-500 dark:text-zinc-400"
            data-activity-reason=""
          >
            {translate('leaderboard:activity.gradeReason', { reason: why })}
          </span>
        ) : null}
        {when ? (
          <time
            className="block text-[0.6875rem] text-zinc-500 dark:text-zinc-400"
            dateTime={when.iso}
            title={when.title}
            data-activity-when=""
          >
            {when.text}
          </time>
        ) : null}
        {creditedWhen ? (
          <time
            className="block text-[0.6875rem] text-zinc-500 dark:text-zinc-400"
            dateTime={creditedWhen.iso}
            title={creditedWhen.title}
            data-activity-credited=""
          >
            {translate('leaderboard:history.credited', { day: creditedWhen.text })}
          </time>
        ) : null}
      </span>
      {/* The page's own face, with figures of one width so a column of
          amounts lines up (phone review #100, #108: "+250" in a monospace face
          with slashed zeros beside "750 pts" in the page's sans). */}
      <span className="shrink-0 tabular-nums text-zinc-500 dark:text-zinc-400" data-activity-points="">{points}</span>
    </li>
  );
}
