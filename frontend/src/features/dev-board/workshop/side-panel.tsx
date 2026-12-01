/**
 * The panel beside the Workshop tab's list, on a wide window (#4457).
 *
 * A row opens its item's page here, so the list stays where it was and the
 * next row is one tap away: go down your work, or a week's changes, one
 * after another. The row you are on is highlighted in the list, ✕ closes
 * the panel, and "Open as a page" gives the page the whole tab (its own
 * route, with its "‹ Workshop" chip).
 *
 * ── The SAME page, not a copy ─────────────────────────────────────────
 *
 * The page in here is the request's or the change's page itself: the panel
 * renders `#dev-topic-thread`, the host the full page's frame renders
 * (../topic-frame.tsx), and `AppView.openTopicInPanel` mounts into it
 * exactly what `_renderTopicSubView` mounts there — the request's Messages
 * thread (GroupChat.mountThread, RequestShell) or the change page
 * (mountChangePage). The topic sub-view is never up while the Workshop is,
 * so the id stays unique.
 *
 * The panel is portalled into <body>, out of the page's frosted layers,
 * whose transforms would pin a `position: fixed` box to them.
 *
 * The host is an empty leaf React never looks inside, like the full page's.
 * It is KEYED by the item, so another row gets a fresh host rather than a
 * second page mounted over the first one's portal (the NotFoundError
 * `_renderTopicHead`'s header describes).
 *
 * ── The detail column has a slot here too (#4875, #6230) ──────────────
 *
 * A request's page shows its plan card, and its Read opens the one detail
 * column beside the page (../../detail/detail-slot.tsx). In the panel's
 * width the page and the plan share it in halves, instead of the plan
 * covering the page. The topic frame is never up while this panel is, so
 * the id stays unique. Escape closes the detail before the panel, and the
 * panel closes the detail on its way out, so a plan read here is not left
 * open for the next screen to restore.
 */

import { useEffect, useLayoutEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { ArrowRightIcon, XIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { callAppView } from '../card/fold';
import { DetailSlot, slotOpens } from '../../detail/detail-slot';
import { useDetailLayout, useDetailState } from '../../ai/detail';
import { ShowListButton, SideDivider } from './side-divider';
import { useWsPreview } from './list-closed';
import { setWorkshopSideActions } from './side-actions';
import type { TopicRef } from './work-row';


export function TopicSidePanel({ item, onClose }: { item: TopicRef; onClose: () => void }): ReactNode {
  const t = useMessages('project');
  // A PREVIEW BESIDE THE PAGE (1 Dec 2026), as on the Homeroom bot tab: the
  // plan, or the change's before and after, the page opened. Where the
  // Workshop's room holds the List, the page and it, the three side by side;
  // where it does not, the page and it in halves and the List stepped aside
  // (./list-closed.ts), back when it closes. One rule for both pages
  // (../../detail/arrangement.ts), the room measured from the List's start.
  const detailLayout = useDetailLayout('workshop');
  const detailOpen = slotOpens(useDetailState().entry);
  useWsPreview(detailOpen ? detailLayout : null);
  // Mount the page once the host is in the document, and take it down with
  // the panel (or before the next item's).
  //
  // IN A MICROTASK, the defer actions-row.tsx already gives the kanban
  // filter bar: the mount publishes through a `flushSync`
  // (lib/legacy-portals.tsx), which React drops while it is still
  // committing — and an effect body is inside the commit. mountThread then
  // read its container before the shell was in the DOM, and the panel's
  // Reply box was never wired (#4629). From the microtask the flushSync
  // runs and the page, its box included, is drawn at once.
  useEffect(() => {
    let live = true;
    queueMicrotask(() => { if (live) void callAppView('openTopicInPanel', item.kind, item.id); });
    return () => { live = false; callAppView('closeTopicPanel', item.kind, item.id); };
  }, [item.kind, item.id]);
  // A plan open in this panel's reader closes with the panel (or before the
  // next item's page). A LAYOUT cleanup, so it runs while the slot is still
  // in the document: `_closeSpecPanel` finds the host by id, and a passive
  // cleanup runs after the panel has already left.
  useLayoutEffect(() => () => {
    (window as any).UsernodeReact?.detail?.close?.();
  }, [item.kind, item.id]);
  // Escape closes it, as it closes a sheet: but a detail open beside the
  // page goes first. The detail column's own capture listener (#6230,
  // ../../ai/detail.ts) closes it and calls preventDefault, so this one
  // sees that and stays.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target && target.closest('input, textarea, [contenteditable="true"]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  const openFull = () => {
    onClose();
    callAppView('openTopic', item.kind, item.id);
  };
  // 18 Nov 2026: the page's own header pill ends with ↗ and × here
  // (../topic/thread-exits.tsx), which do what this panel's bar did.
  useEffect(() => {
    setWorkshopSideActions({ close: onClose, openFull });
    return () => setWorkshopSideActions(null);
  });
  if (typeof document === 'undefined') return null;
  // Into <body>: the Workshop sits inside the page's frosted layers, whose
  // transforms would make `position: fixed` relative to them.
  return createPortal((
    <aside className="dev-ws-side" data-ws-side={`${item.kind}:${item.id}`} aria-label={t('project:sidePanel.label')}>
      <SideDivider />
      <div className="dev-ws-side-bar">
        {/* The list put away (./list-closed.ts): the way back, first in the
            bar, as the bot tab's panel draws it. A page with its own pill
            draws it there (../topic/thread-exits.tsx ThreadShowList). */}
        <ShowListButton />
        <button type="button" className="dev-ws-side-btn dev-ws-side-close" aria-label={t('core:common.close')} data-ws-side-close="" onClick={onClose}>
          <XIcon aria-hidden="true" />
        </button>
        <button type="button" className="dev-ws-side-btn dev-ws-side-full" data-ws-side-full="" onClick={openFull}>
          {t('project:sidePanel.openAsPage')}
          <ArrowRightIcon aria-hidden="true" />
        </button>
      </div>
      <div className="dev-ws-side-body">
        <div key={`${item.kind}:${item.id}`} id="dev-topic-thread" className="dev-ws-side-page" />
        {/* #4875, #6230: the detail column's slot. In halves the page and
            the plan share the panel, the List stepped aside; where the
            Workshop's room holds all three they stand side by side. React
            owns it (../../detail/detail-slot.tsx). */}
        <DetailSlot key={`spec:${item.kind}:${item.id}`} surface="workshop" resizerLabel={t('project:topic.frame.resizeSpecPanel')} />
      </div>
    </aside>
  ), document.body);
}
