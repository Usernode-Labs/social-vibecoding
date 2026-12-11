/**
 * THE BUILDING CARD (8 Dec 2026, request #7529; 10 Dec 2026, "pinned bar,
 * plain card"; 11 Dec 2026, request #7677: the bar moves to the task row).
 *
 * A private thread with Homeroom bot can hold several changes, and each has
 * its own part of the thread: from the bot's plan for it down to where the
 * next change begins. Where a change stands is said by its row in the task
 * lists (../ai/lists.tsx Row, ../dev-board/list/task-cards.tsx), never by a
 * card pinned under the thread's head: those cards, and the rows held under
 * the head as the reader scrolled, are gone (request #7677).
 *
 * What stays in the thread is the discussion card's last block while the bot
 * builds something here or something waits its turn:
 *
 *   ┌ Homeroom bot is building it ──────────────────────────────┐
 *   │ Night theme · Sample Garden                               │
 *   │ Homeroom bot is building it                               │
 *   │ About 13 minutes left. You will get a vote when it is ready.│
 *   └───────────────────────────────────────────────────────────┘
 *
 * One change says its title and project over the words and the time left;
 * with several, each row keeps its name and its own status under them. No
 * bar is drawn here: the change's row in the task lists carries it.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { useMessages } from '../../lib/i18n/react';
import { dotText } from './bot-shared';
import type { ThreadChange } from './thread-changes';

// ── The building card ────────────────────────────────────────────────────

/** One row of the building card. */
export interface BuildRow {
  change: ThreadChange;
  state: 'building' | 'checking' | 'line';
  /** Minutes left, about: null when there is no clock to go by, 0 when it is taking longer than usual. */
  left: number | null;
}

/**
 * Pure: what the building card holds: each change the bot is building, then
 * each that waits its turn, in the thread's order. Its time left is the
 * bot's usual build time less how long this try has run, never below 1
 * while within it; past it, 0 ("taking longer than usual").
 */
export function buildRows(changes: readonly ThreadChange[], now = Date.now()): BuildRow[] {
  const rows: BuildRow[] = [];
  for (const change of changes) {
    if (change.turn !== 'building') continue;
    const started = change.startedAt ? Date.parse(change.startedAt) : NaN;
    const typical = Number(change.typicalMinutes) || 0;
    let left: number | null = null;
    if (Number.isFinite(started) && typical > 0) {
      const ran = Math.max(0, (now - started) / 60000);
      left = ran >= typical ? 0 : Math.max(1, Math.round(typical - ran));
    }
    rows.push({ change, state: change.checking ? 'checking' : 'building', left });
  }
  for (const change of changes) {
    if (change.turn === 'line') rows.push({ change, state: 'line', left: null });
  }
  return rows;
}

/** Pure: the card's words, as message ids and values. */
export function buildingWords(rows: readonly BuildRow[]): { title: { id: string; values?: Record<string, unknown> }; sub: { id: string; values?: Record<string, unknown> } } | null {
  if (!rows.length) return null;
  if (rows.length === 1) {
    const [row] = rows;
    if (row.state === 'line') {
      return { title: { id: 'messages:threadChanges.building.lineTitle' }, sub: { id: 'messages:threadChanges.building.lineSub' } };
    }
    const title = { id: row.state === 'checking' ? 'messages:threadChanges.building.checkingTitle' : 'messages:threadChanges.building.title' };
    if (row.state === 'checking') return { title, sub: { id: 'messages:threadChanges.building.checkingSub' } };
    if (row.left === null) return { title, sub: { id: 'messages:threadChanges.building.sub' } };
    if (row.left === 0) return { title, sub: { id: 'messages:threadChanges.building.longerSub' } };
    return { title, sub: { id: 'messages:threadChanges.building.leftSub', values: { count: row.left } } };
  }
  const building = rows.filter((r) => r.state !== 'line').length;
  return {
    title: building
      ? { id: 'messages:threadChanges.building.many', values: { count: building } }
      : { id: 'messages:threadChanges.building.manyLine', values: { count: rows.length } },
    sub: { id: 'messages:threadChanges.building.manySub' },
  };
}

/** Pure: a row's own status, beside its name on a card with more than one. */
export function rowStatus(row: BuildRow): { id: string; values?: Record<string, unknown> } {
  if (row.state === 'line') return { id: 'messages:threadChanges.turn.line' };
  if (row.state === 'checking') return { id: 'messages:threadChanges.building.rowChecking' };
  if (row.left === null) return { id: 'messages:threadChanges.turn.building' };
  if (row.left === 0) return { id: 'messages:threadChanges.building.rowLonger' };
  return { id: 'messages:threadChanges.building.rowLeft', values: { count: row.left } };
}

/**
 * The building card: the discussion card's last block while the bot builds
 * a change of this thread, or one waits its turn. Nothing is drawn with
 * neither. It keeps the words and the time left; the change's progress bar
 * is on its row in the task lists now.
 */
export function ThreadBuildingCard({ changes }: { changes: readonly ThreadChange[] | null | undefined }): ReactNode {
  const t = useMessages('messages');
  const list = changes || [];
  const ticking = list.some((c) => c.turn === 'building' && c.startedAt && c.typicalMinutes);
  // The time left moves with the clock: read again every half minute while it says one.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, [ticking]);
  const rows = buildRows(list, now);
  const words = buildingWords(rows);
  if (!words) return null;
  const many = rows.length > 1;
  const one = rows[0].change;
  return (
    <div className="thread-building" data-thread-building="" data-thread-building-count={rows.length} role="status">
      {many ? null : (
        <div className="thread-building-eyebrow" data-thread-building-eyebrow="">{dotText([one.title, one.app.name])}</div>
      )}
      <div className="thread-building-title" data-thread-building-title="">{t(words.title.id, words.title.values)}</div>
      <div className="thread-building-sub">{t(words.sub.id, words.sub.values)}</div>
      {many ? rows.map((row) => {
        const status = rowStatus(row);
        return (
          <div key={row.change.key} className="thread-building-row" data-thread-building-row={row.state}>
            <div className="thread-building-row-head">
              <span className="thread-building-row-name" title={row.change.title}>{row.change.title}</span>
              <span className="thread-building-row-status">{t(status.id, status.values)}</span>
            </div>
          </div>
        );
      }) : null}
    </div>
  );
}
