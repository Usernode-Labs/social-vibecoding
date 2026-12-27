/**
 * THE LINE BETWEEN THE LIST AND THE PANEL IS A HANDLE (18 Nov 2026). It
 * shows a grip under the pointer, and dragging it moves the line: the list
 * takes the width it is dragged to and the panel the rest, since both read
 * `--dev-ws-side-list-w` (app.css). The width is kept for the next visit;
 * a double-click goes back to the default. The arrow keys move it too.
 * Within its range the list keeps 360px and the panel 440px.
 *
 * DRAGGED PAST THE LIST'S FLOOR, THE LIST SNAPS AWAY (1 Dec 2026), as the
 * Homeroom bot tab's does (#6963): by the same distance, one rule
 * (../../side-panel/resize.ts `snapsAway`, `snapsBack`), and the column
 * takes the Workshop's width (app.css, `data-ws-list-closed`). Dragged back
 * out by that distance it returns at the width last chosen and the drag
 * carries on; a double-click, the arrow key back, or the list button in the
 * column's head brings it back too. One more arrow press towards the list
 * at its floor puts it away. The choice is kept under the Workshop's own
 * key (./list-closed.ts).
 *
 * It serves both the item's open panel (./side-panel.tsx) and the outlined
 * box that stands in its place before one is opened (../list/beside.tsx),
 * so the two states share one width and one grip.
 *
 * IN A NARROWER CARD TOO (11 Dec 2026, the opened iPhone Duo). Under 1180px
 * the List stands beside the column in a compact card (`data-ws-list-
 * compact`, ./side-room.ts) at 260 to 300px, narrower than the wide floor,
 * and no grip was drawn there: on a touch screen, where the grip shows at
 * rest, there was nothing to take hold of. It is drawn now, and a drag there
 * moves the line within that card's own range, the List from COMPACT_MIN
 * to what leaves the column COMPACT_COLUMN_MIN, written as its own width
 * (`--dev-ws-compact-list-w`, kept under its own key) so the wide window's
 * width is not read there, nor this one on a wide window. Past its floor it
 * snaps away as it does on a wide window.
 */

import { useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

import { ListBulletIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { dirSign } from '../../../lib/i18n/direction';
import { armOnMove, readSplitWidth, writeSplitWidth } from '../../../lib/split-drag';
import { snapsAway, snapsBack } from '../../side-panel/resize';
import { drawWsDivider, restoreWsList, setWsListClosed, useWsListHidden, wsListHidden } from './list-closed';

const LIST_W_KEY = 'homeroom:ws-side-list-w';
const LIST_MIN = 360;
const KEY_STEP = 24;
/** The compact card's own (app.css THE LIST BESIDE THE CHAT IN A NARROWER CARD). */
const COMPACT_W_KEY = 'homeroom:ws-side-list-w-compact';
export const COMPACT_MIN = 260;
export const COMPACT_COLUMN_MIN = 400;

function listWidthValue(px: number): string {
  // The panel's floor, 440px, and the inset, gap and margin around them.
  return `clamp(${LIST_MIN}px, ${Math.round(px)}px, calc(var(--platform-usable-w) - 2 * var(--platform-gutter, 0px) - 520px))`;
}

/** Pure: the compact card's List at `px`, kept between its floor and what leaves the column its own. */
export function compactWidthValue(px: number): string {
  return `clamp(${COMPACT_MIN}px, ${Math.round(px)}px, calc(var(--platform-usable-w) - var(--ws-card-gap-start) - var(--ws-card-gap-end) - ${COMPACT_COLUMN_MIN}px))`;
}

/** Is the List beside the column in a compact card now (the page that is up)? */
function compactNow(): boolean {
  if (typeof document === 'undefined') return false;
  const page = document.querySelector('#ai-screen:not(.hidden) > .dev-ws') || document.querySelector('#dev-workshop > .dev-ws');
  return !!page && page.hasAttribute('data-ws-list-compact');
}

function applyListWidth(px: number | null, compact = compactNow()): void {
  if (typeof document === 'undefined') return;
  const prop = compact ? '--dev-ws-compact-list-w' : '--dev-ws-side-list-w';
  if (px == null) document.body.style.removeProperty(prop);
  else document.body.style.setProperty(prop, compact ? compactWidthValue(px) : listWidthValue(px));
}

/** The list's width on screen now: what a drag starts from. */
function listWidthNow(): number {
  // The Workshop's list, or All workshop threads', the same list with every
  // project (../../ai/index.tsx), whose box is its screen: whichever is up.
  for (const sel of ['#ai-screen:not(.hidden)', '#dev-workshop']) {
    const list = document.querySelector(sel);
    const width = list ? list.getBoundingClientRect().width : 0;
    if (width > 0) return width;
  }
  return 600;
}

/** Keep what the screen shows, not what the pointer reached past a floor. */
function keepListWidth(): void {
  writeSplitWidth(compactNow() ? COMPACT_W_KEY : LIST_W_KEY, listWidthNow());
}

/**
 * The grip stands in the middle of the gap the reader SEES: between the
 * list's edge and the page's pill, not the panel's box (which keeps room for
 * the cards' shadows inside it). Both edges are read off the screen, so it
 * holds whatever the list's own insets are; it is placed again when the
 * window changes and as the pointer comes to it, since the pill arrives a
 * moment after the panel. With no pill (the empty box), the box's own rect
 * is the dashed edge, so the grip sits midway in the visible gap.
 */
function placeDivider(el: HTMLElement | null): void {
  const panel = el?.parentElement;
  const list = document.getElementById('dev-workshop');
  if (!el || !panel || !list) return;
  const p = panel.getBoundingClientRect();
  const l = list.getBoundingClientRect();
  // The edge the reader sees: an item page's pill, or the chat's own head
  // card beside the list (../list/beside-chat.tsx), which stands in from the
  // column's box as the pill does.
  const page = Array.from(panel.querySelectorAll<HTMLElement>('#gc-thread-bar .messages-thread-header, #gc-thread-head, .ai-main-pane .messages-thread-header'))
    .map((node) => node.getBoundingClientRect())
    .find((rect) => rect.width > 0) || null;
  const c = page || p;
  const rtl = dirSign() < 0;
  // With the list put away the column starts where the list did, and the
  // grip stands in the gap before it: from the Workshop's own edge (the
  // content edge of the box the list stands in, whatever the list's own
  // inset is) to the column's card.
  const box = list.parentElement || list;
  const b = box.getBoundingClientRect();
  const cs = getComputedStyle(box);
  const edge = box === list ? (rtl ? l.right : l.left)
    : rtl ? b.right - (parseFloat(cs.paddingRight) || 0) : b.left + (parseFloat(cs.paddingLeft) || 0);
  const mid = wsListHidden()
    ? (rtl ? (edge + c.right) / 2 : (edge + c.left) / 2)
    : (rtl ? (l.left + c.right) / 2 : (l.right + c.left) / 2);
  const fromStart = rtl ? p.right - mid : mid - p.left;
  el.style.insetInlineStart = `${Math.round(fromStart - el.offsetWidth / 2)}px`;
}

export function SideDivider(): ReactNode {
  const t = useMessages('agent');
  const ref = useRef<HTMLDivElement>(null);
  const hidden = useWsListHidden();
  const drag = useRef<{
    id: number; startX: number; startW: number; moved: boolean;
    /** True once this drag has put the list away, and where it did. */
    collapsed: boolean; collapseX: number | null;
  } | null>(null);
  useEffect(() => {
    applyListWidth(readSplitWidth(LIST_W_KEY, LIST_MIN), false);
    applyListWidth(readSplitWidth(COMPACT_W_KEY, COMPACT_MIN), true);
    const leave = drawWsDivider();
    return () => { leave(); applyListWidth(null, false); applyListWidth(null, true); };
  }, []);
  useLayoutEffect(() => {
    const place = () => placeDivider(ref.current);
    place();
    const late = window.setTimeout(place, 600);
    window.addEventListener('resize', place);
    const disarm = armOnMove(ref.current);
    return () => { window.clearTimeout(late); window.removeEventListener('resize', place); disarm(); };
  }, [hidden]);
  // A drag that never ended (the column unmounting mid-drag) must not leave
  // the whole document stuck in the resize cursor.
  useEffect(() => () => { document.documentElement.classList.remove('side-panel-resizing'); }, []);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* still drags while over the handle */ }
    drag.current = { id: e.pointerId, startX: e.clientX, startW: listWidthNow(), moved: false, collapsed: wsListHidden(), collapseX: null };
    document.documentElement.classList.add('side-panel-resizing');
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const sign = dirSign();
    if (d.collapsed) {
      // Back out from the edge: the list returns at the width last chosen,
      // and the drag carries on from here as an ordinary one.
      if (!snapsBack((e.clientX - (d.collapseX ?? d.startX)) * sign)) return;
      flushSync(() => { setWsListClosed(false); });
      d.collapsed = false;
      d.collapseX = null;
      d.startX = e.clientX;
      d.startW = listWidthNow();
      d.moved = false;
      placeDivider(ref.current);
      return;
    }
    const raw = d.startW + (e.clientX - d.startX) * sign;
    if (snapsAway((compactNow() ? COMPACT_MIN : LIST_MIN) - raw)) {
      flushSync(() => { setWsListClosed(true); });
      d.collapsed = true;
      d.collapseX = e.clientX;
      d.moved = false;
      placeDivider(ref.current);
      return;
    }
    applyListWidth(raw);
    d.moved = true;
  };
  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    document.documentElement.classList.remove('side-panel-resizing');
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    // A press that never moved is half of a double-click, and a drag that
    // put the list away chose no width.
    if (d.moved && !d.collapsed) keepListWidth();
    placeDivider(ref.current);
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // The bot tab's keys (../../side-panel/side-panel.tsx), the line moving
    // the same way: towards the list narrows it, one more press at its floor
    // puts it away, and the arrow back brings it back.
    const narrow = dirSign() > 0 ? 'ArrowLeft' : 'ArrowRight';
    const widen = dirSign() > 0 ? 'ArrowRight' : 'ArrowLeft';
    if (wsListHidden()) {
      if (e.key === widen) {
        e.preventDefault();
        // Stepped aside for a preview in halves, the preview gives the room back.
        restoreWsList();
      }
      return;
    }
    const now = listWidthNow();
    const min = compactNow() ? COMPACT_MIN : LIST_MIN;
    if (e.key === narrow && now <= min + 1) {
      e.preventDefault();
      setWsListClosed(true);
      return;
    }
    const step = e.shiftKey ? KEY_STEP * 4 : KEY_STEP;
    let next: number | null = null;
    if (e.key === widen) next = now + step;
    else if (e.key === narrow) next = now - step;
    else if (e.key === 'Home') next = 100000;
    else if (e.key === 'End') next = min;
    if (next == null) return;
    e.preventDefault();
    applyListWidth(next);
    keepListWidth();
    placeDivider(ref.current);
  };
  const reset = () => {
    // The default split is two panes: it brings the list back too.
    setWsListClosed(false);
    writeSplitWidth(compactNow() ? COMPACT_W_KEY : LIST_W_KEY, null);
    applyListWidth(null);
  };
  return (
    <div
      className="dev-ws-side-divider split-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label={t('agent:sidePanel.resize')}
      aria-valuetext={hidden ? t('agent:sidePanel.listHidden') : undefined}
      title={t('agent:sidePanel.resizeTitle')}
      tabIndex={0}
      data-ws-side-divider=""
      ref={ref}
      onPointerEnter={() => placeDivider(ref.current)}
      onFocus={() => placeDivider(ref.current)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
      onDoubleClick={reset}
    />
  );
}

/**
 * The way back to the list while it is put away, in the tab's look and words
 * (the bot tab's side panel draws this button first in its head). For the
 * places beside the list that draw no thread head of their own: the empty
 * box, and an item's panel bar.
 */
export function ShowListButton({ className = '' }: { className?: string }): ReactNode {
  const t = useMessages('agent');
  const hidden = useWsListHidden();
  if (!hidden) return null;
  return (
    <button
      type="button"
      className={`messages-thread-action messages-thread-back ${className}`.trim()}
      data-ws-show-list=""
      aria-label={t('agent:sidePanel.showList')}
      title={t('agent:sidePanel.showList')}
      onClick={restoreWsList}
    >
      <ListBulletIcon className="dev-ws-side-glyph" aria-hidden="true" />
    </button>
  );
}
