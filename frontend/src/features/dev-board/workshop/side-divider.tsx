/**
 * THE LINE BETWEEN THE LIST AND THE PANEL IS A HANDLE (18 Nov 2026). It
 * shows a grip under the pointer, and dragging it moves the line: the list
 * takes the width it is dragged to and the panel the rest, since both read
 * `--dev-ws-side-list-w` (app.css). The width is kept for the next visit;
 * a double-click goes back to the default. The arrow keys move it too.
 * The list keeps 360px and the panel 440px whatever the drag.
 *
 * It serves both the item's open panel (./side-panel.tsx) and the outlined
 * box that stands in its place before one is opened (../list/beside.tsx),
 * so the two states share one width and one grip.
 */

import { useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

import { useMessages } from '../../../lib/i18n/react';
import { dirSign } from '../../../lib/i18n/direction';
import { armOnMove, readSplitWidth, splitKey, startSplitDrag, writeSplitWidth, type SplitDrag } from '../../../lib/split-drag';

const LIST_W_KEY = 'homeroom:ws-side-list-w';
const LIST_MIN = 360;
const KEY_STEP = 24;

function listWidthValue(px: number): string {
  // The panel's floor, 440px, and the inset, gap and margin around them.
  return `clamp(${LIST_MIN}px, ${Math.round(px)}px, calc(var(--platform-usable-w) - 2 * var(--platform-gutter, 0px) - 520px))`;
}

function applyListWidth(px: number | null): void {
  if (typeof document === 'undefined') return;
  if (px == null) document.body.style.removeProperty('--dev-ws-side-list-w');
  else document.body.style.setProperty('--dev-ws-side-list-w', listWidthValue(px));
}

/** The list's width on screen now: what a drag starts from. */
function listWidthNow(): number {
  const list = document.getElementById('dev-workshop');
  return list ? list.getBoundingClientRect().width : 600;
}

const LIST_DRAG: SplitDrag = {
  start: listWidthNow,
  apply: applyListWidth,
  // Keep what the screen shows, not what the pointer reached past a floor.
  done: () => writeSplitWidth(LIST_W_KEY, listWidthNow()),
};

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
  const mid = rtl ? (l.left + c.right) / 2 : (l.right + c.left) / 2;
  const fromStart = rtl ? p.right - mid : mid - p.left;
  el.style.insetInlineStart = `${Math.round(fromStart - el.offsetWidth / 2)}px`;
}

export function SideDivider(): ReactNode {
  const t = useMessages('agent');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    applyListWidth(readSplitWidth(LIST_W_KEY, LIST_MIN));
    return () => applyListWidth(null);
  }, []);
  useLayoutEffect(() => {
    const place = () => placeDivider(ref.current);
    place();
    const late = window.setTimeout(place, 600);
    window.addEventListener('resize', place);
    const disarm = armOnMove(ref.current);
    return () => { window.clearTimeout(late); window.removeEventListener('resize', place); disarm(); };
  }, []);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => startSplitDrag(e, LIST_DRAG);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (splitKey(e.key, KEY_STEP, LIST_DRAG)) e.preventDefault();
  };
  const reset = () => {
    writeSplitWidth(LIST_W_KEY, null);
    applyListWidth(null);
  };
  return (
    <div
      className="dev-ws-side-divider split-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label={t('agent:sidePanel.resize')}
      title={t('agent:sidePanel.resizeTitle')}
      tabIndex={0}
      data-ws-side-divider=""
      ref={ref}
      onPointerEnter={() => placeDivider(ref.current)}
      onFocus={() => placeDivider(ref.current)}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={reset}
    />
  );
}
