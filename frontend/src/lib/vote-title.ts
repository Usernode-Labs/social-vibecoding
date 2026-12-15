/**
 * A vote to close or reopen a request, named by its data (15 Dec 2026).
 *
 * Such a vote's stored title is the text it was filed with: `Close issue #12:
 * "…"` before that day, `Close request #13: "…"` after. A row that carries the
 * vote's `voteTitle` facts (the server's src/services/vote-title.js: the
 * request's number and title from the vote's payload) is drawn from them
 * with the catalog, as its own card already was (public/js/app-view.js
 * `_govCardModel`), so old and new read alike and are translated. A row
 * without them keeps the title it came with.
 */
import { t } from './i18n/runtime';

export interface VoteTitleFacts {
  kind: 'close' | 'reopen';
  number: number;
  title: string;
}

/** The facts, when `value` is a whole set of them; otherwise null. */
export function voteTitleFacts(value: unknown): VoteTitleFacts | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { kind?: unknown; number?: unknown; title?: unknown };
  const kind = v.kind === 'close' || v.kind === 'reopen' ? v.kind : null;
  const number = Number(v.number);
  const title = typeof v.title === 'string' ? v.title.trim() : '';
  if (!kind || !Number.isInteger(number) || number <= 0 || !title) return null;
  return { kind, number, title };
}

/** The vote's title from `facts`, or `stored` when there are none. */
export function voteTitle(facts: unknown, stored: string): string {
  const f = voteTitleFacts(facts);
  if (!f) return stored;
  return f.kind === 'close'
    ? t('changes:governance.title.closeIssue', { number: f.number, title: f.title })
    : t('changes:governance.title.reopenIssue', { number: f.number, title: f.title });
}

/**
 * `rows` with each one's `title` drawn from its `voteTitle` facts, for a list
 * read from the server: the same array when no row carries any, so a read
 * with no vote in it is passed through untouched.
 */
export function withVoteTitles<T extends { title?: unknown; voteTitle?: unknown }>(rows: T[]): T[] {
  if (!rows.some((row) => row && voteTitleFacts(row.voteTitle))) return rows;
  return rows.map((row) => {
    if (!row || !voteTitleFacts(row.voteTitle)) return row;
    return { ...row, title: voteTitle(row.voteTitle, typeof row.title === 'string' ? row.title : '') };
  });
}
