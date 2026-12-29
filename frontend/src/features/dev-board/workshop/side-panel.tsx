/**
 * The panel beside the Workshop tab's list, on a wide window (#4457).
 *
 * A row opens its item's page here, so the list stays where it was and the
 * next row is one tap away: go down your work, or a week's changes, one
 * after another. The row you are on is highlighted in the list, and ✕
 * closes the panel. (11 Dec 2026: this is where an item's own address opens
 * too, so it has no page of its own to give the whole tab: "Open as a page"
 * is gone.)
 *
 * The page itself, its detail slot, Escape and the page's own × are the
 * thread host's (../../thread-host/thread-host.tsx; 11 Dec 2026, stage 3 of
 * one thread host): the one host either view mounts. This panel is the
 * Workshop's chrome around it: the divider that sizes it against the list,
 * the bar with the list's way back and ✕, and the list stepping aside for a
 * preview beside the page (./list-closed.ts).
 *
 * The panel is portalled into <body>, out of the page's frosted layers,
 * whose transforms would pin a `position: fixed` box to them.
 */

import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { XIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { slotOpens } from '../../detail/detail-slot';
import { useDetailLayout, useDetailState } from '../../ai/detail';
import { ThreadHost } from '../../thread-host/thread-host';
import { ShowListButton, SideDivider } from './side-divider';
import { useWsPreview } from './list-closed';
import type { TopicRef } from './work-row';


export function TopicSidePanel({ item, onClose, listIn = true }: {
  item: TopicRef; onClose: () => void;
  /** Whether the list is drawn: the divider takes its place from it. */
  listIn?: boolean;
}): ReactNode {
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
  if (typeof document === 'undefined') return null;
  // Into <body>: the Workshop sits inside the page's frosted layers, whose
  // transforms would make `position: fixed` relative to them.
  return createPortal((
    <aside className="dev-ws-side" data-ws-side={`${item.kind}:${item.id}`} aria-label={t('project:sidePanel.label')}>
      {listIn ? <SideDivider /> : null}
      <div className="dev-ws-side-bar">
        {/* The list put away (./list-closed.ts): the way back, first in the
            bar, as the bot tab's panel draws it. A page with its own pill
            draws it there (../topic/thread-exits.tsx ThreadShowList). */}
        <ShowListButton />
        <button type="button" className="dev-ws-side-btn dev-ws-side-close" aria-label={t('core:common.close')} data-ws-side-close="" onClick={onClose}>
          <XIcon className="dev-ws-side-glyph" aria-hidden="true" />
        </button>
      </div>
      {/* The page and its detail slot: the thread host. In halves the page
          and the plan share the panel, the List stepped aside; where the
          Workshop's room holds all three they stand side by side. */}
      <ThreadHost item={item} surface="workshop" className="dev-ws-side-body" pageClassName="dev-ws-side-page" onClose={onClose} />
    </aside>
  ), document.body);
}
