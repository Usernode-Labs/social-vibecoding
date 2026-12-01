/**
 * WHAT IS NEW SINCE YOUR LAST VISIT TO THIS PROJECT'S LIST (1 Dec 2026): the
 * Workshop's List, the new Workshop's cards and the old one's bands alike,
 * marks it as the Homeroom bot tab marks its own (../../ai/visit.ts): a dot
 * on each new row, the new rows first with the accent line under them ("New
 * since 9:40"), and a count on the card or the band ("2 new"), all drawn by
 * the tab's own code (../../ai/lists.tsx BandRows `since`, Row, BandHead
 * `news`, and the cards' tag). The visit is to this project's list, not to
 * the tab: kept on the server per person per project (ai-visits.js scopeOf),
 * read and told by the tab's own hook (../../ai/use-visit.ts, `app`).
 *
 * THE RECORD a visit leaves is the tab's shape, `{ needs, busy, done }`, each
 * a map of a row's key to where it stood, keyed by the list's own rows:
 *   needs  every row of Needs you ('' : being there is what counts)
 *   busy   every row of Waiting on someone and In progress, by where it
 *          stands: `others` (waits on an answer), `backlog` (not started),
 *          `making` or `review`
 *   done   every row of Done
 * The old Workshop's Only your work draws the tab's own three bands for this
 * project, so the record keeps the tab's identities for those as well
 * (../../ai/visit.ts visitSeen), after the list's own; the two never share a
 * key.
 *
 * A ROW IS NEW, as on the tab, when since then it arrived in its band, moved
 * (its standing differs), or has messages you have not read; in Done, one
 * not in the record is new only when it also went live after the visit
 * ended, since Done's older rows were never all in view. A first visit
 * marks nothing (unread rows keep their dot, which is their own mark).
 *
 * Pure; no React.
 */

import type { Line } from '../../ai/lines';
import type { LastVisit, VisitSeen } from '../../ai/visit';

/** Where a row of the middle bands stands, as the record keeps it. */
export type BusyStanding = 'others' | 'backlog' | 'making' | 'review';

/** A band of the list, and how its record is keyed. */
export type MarkBand = 'needs' | 'busy' | 'done';

/** Pure: what this list holds now, the record this visit leaves for the next (its own rows first, then the tab's). */
export function listSeen(
  bands: { needs: readonly Line[]; busy: readonly (readonly [Line, BusyStanding])[]; done: readonly Line[] },
  tab: VisitSeen | null = null,
): VisitSeen {
  const seen: VisitSeen = { needs: {}, busy: {}, done: {} };
  for (const line of bands.needs) seen.needs[line.key] = '';
  for (const [line, standing] of bands.busy) seen.busy[line.key] = standing;
  for (const line of bands.done) seen.done[line.key] = '';
  if (tab) {
    for (const name of ['needs', 'busy', 'done'] as const) {
      for (const [key, standing] of Object.entries(tab[name])) {
        if (!Object.prototype.hasOwnProperty.call(seen[name], key)) seen[name][key] = standing;
      }
    }
  }
  return seen;
}

/** Pure: whether a row arrived in, or moved within, its band since `visit`, by the record's rule above. */
export function arrived(visit: LastVisit | null, band: MarkBand, key: string, standing = '', at: number | null = null): boolean {
  if (!visit) return false;
  const record = visit.seen[band] || {};
  const had = Object.prototype.hasOwnProperty.call(record, key);
  if (band === 'needs') return !had;
  if (band === 'busy') return !had || record[key] !== standing;
  if (had) return false;
  const since = new Date(visit.since).getTime();
  return at != null && Number.isFinite(at) && Number.isFinite(since) && at > since;
}

/** Pure: a row with its mark: new since `visit` when it arrived, moved, or has unread messages. Never on a first visit. */
export function marked(line: Line, visit: LastVisit | null, band: MarkBand, standing = '', at: number | null = null): Line {
  const isNew = !!visit && (!!line.fresh || arrived(visit, band, line.key, standing, at));
  return line.isNew === isNew ? line : { ...line, isNew };
}
