/**
 * A thread's own rows on its page's ⋯ (31 Oct 2026, from the review of how
 * threads show): Notify me or Mute, Merge into another thread, Split one
 * out, Break it up and, on a request, Build it with your own Claude Code.
 * They sat on the page as pills and a fold, under every request and change.
 *
 * The ⋯ is the card menu (public/js/app-view.js `_cardMenuItems`), whose
 * rows are descriptors with closures, so a head publishes its rows there
 * (`AppView._setThreadCardActions`) under the ⋯'s key, one list per
 * `source`, and takes them back when it goes. The rows act through the
 * newest closures the head rendered with, so a row never acts on a state
 * the page has moved past.
 */

import { useEffect, useRef } from 'react';
import { openReport } from '../../dialogs/report';
import { useMessages } from '../../../lib/i18n/react';

export interface ThreadMenuRow {
  /** The row's words, already translated. */
  label: string;
  /** Its tooltip. */
  title?: string | null;
  /** A key of AppView.MENU_ICONS. */
  icon?: string;
  act: () => void;
}

/** The key a request's ⋯ carries, whether or not the request has rows of its own. */
export const requestMenuKey = (menuKey: string | null | undefined, number: number): string => menuKey || `request:${number}`;

/** The key a change's ⋯ carries (AppView._topicViewFor's `detail:` key). */
export const changeMenuKey = (menuKey: string | null | undefined, id: number | null): string => menuKey || (id ? `detail:proposal:${id}` : '');

export function useThreadMenu(key: string | null | undefined, source: string, rows: readonly ThreadMenuRow[]): void {
  const latest = useRef(rows);
  latest.current = rows;
  const signature = rows.map((r) => `${r.icon || ''}|${r.label}|${r.title || ''}`).join('\n');
  useEffect(() => {
    const av = typeof window !== 'undefined' ? (window as any).AppView : null;
    if (!key || !av || typeof av._setThreadCardActions !== 'function') return undefined;
    av._setThreadCardActions(key, source, latest.current.map((row, i) => ({
      label: row.label,
      title: row.title || null,
      icon: row.icon || 'default',
      act: () => latest.current[i]?.act(),
    })));
    return () => av._setThreadCardActions(key, source, []);
  }, [key, source, signature]);
}

/**
 * #6049: Report, the last row of a request's or a change's ⋯ for anyone
 * signed in but its maker. It opens the shared report sheet
 * (../../dialogs/report.tsx), which files into the one moderation queue; the
 * server decides again who may report what (services/moderation.js).
 * `target` is "<slug>/<number>" for a request and the change's id for a
 * change; `by` is who made it, as the page names them. Answers whether the
 * row is offered, for a head that draws its ⋯ only when it has rows.
 */
/** Whether the viewer is offered Report: signed in, and not its maker. */
export function canReport(by?: string | null, mine = false): boolean {
  const user = typeof window !== 'undefined' ? (window as any).App?.user : null;
  const own = mine || (!!by && !!user?.username && by.replace(/^@/, '').toLowerCase() === String(user.username).toLowerCase());
  return !!user && !own;
}
export function useReportRow(key: string | null | undefined, kind: 'request' | 'change', target: string | number | null | undefined, number: number | null | undefined, by?: string | null, mine = false): boolean {
  const t = useMessages('project');
  const offered = !!target && canReport(by, mine);
  const label = number
    ? t(kind === 'request' ? 'project:topic.thread.report.requestLabel' : 'project:topic.thread.report.changeLabel', { number })
    : t('project:topic.thread.report.changeUnnumbered');
  // The source's name sorts it after the thread's own rows (AppView._threadMenuRows).
  useThreadMenu(offered ? key : null, 'unsafe', offered ? [{
    label: t(kind === 'request' ? 'project:topic.thread.report.request' : 'project:topic.thread.report.change'),
    icon: 'report',
    act: () => openReport({ targetType: kind, target: target!, label }),
  }] : []);
  return offered;
}
