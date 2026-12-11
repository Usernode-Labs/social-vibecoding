/**
 * THE HEADER PILL'S WAY OUT IN A PANEL (18 Nov 2026).
 *
 * A request's or a change's page is drawn in three places: its own page, the
 * Workshop's side panel beside the list, and the column beside Homeroom
 * bot's list (an embedded copy of the platform, ../../side-panel/). Each
 * used to draw its own chrome around the page: a bar with × and "Open as a
 * page" over the Workshop's panel, a second header over the bot's column.
 * Now the page's own header, the sheet's bar, is one pill on every surface,
 * and in a panel this disc ends it:
 *
 *   ×  closes the panel
 *
 * 11 Dec 2026: the ↗ beside it, the same item as a full page, went with that
 * page: an item's own address opens it in the Workshop's column now
 * (../../ai/door.ts), so there is nothing wider to open it in.
 *
 * It is rendered everywhere and app.css shows it only inside a panel, so the
 * bar's markup is the same on every surface. What a press does is decided at
 * the moment of the press, from where the bar is: inside the page of an open
 * thread host (the Workshop's panel today; 11 Dec 2026, stage 3 of one
 * thread host) it asks that host (../../thread-host/host-actions.ts);
 * inside the embedded column it asks the top document's panel controller,
 * which is the same origin.
 */

import type { MouseEvent, ReactNode } from 'react';

import { ListBulletIcon, XIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { isEmbeddedPanel } from '../../../lib/side-panel-mode';
import { threadHostActions } from '../../thread-host/host-actions';
import { restoreWsList } from '../workshop/list-closed';

type TopPanel = { close?: () => void };

function topPanel(): TopPanel | null {
  if (typeof window === 'undefined' || !isEmbeddedPanel()) return null;
  try {
    return ((window.parent as any)?.UsernodeReact?.sidePanel as TopPanel) || null;
  } catch {
    return null;
  }
}

/** What a press on the disc does, from where the bar is. Exported for tests. */
export function act(event: Pick<MouseEvent<HTMLButtonElement>, 'currentTarget'>, which: 'close'): void {
  if (which !== 'close') return;
  // The page's own host (`#dev-topic-thread`) while a thread host holds it.
  // The full page's frame renders the same host with no thread host open, so
  // there the press is the embedded column's, as before.
  const host = threadHostActions();
  if (host && event.currentTarget.closest('#dev-topic-thread')) {
    host.close();
    return;
  }
  topPanel()?.close?.();
}

/**
 * The way back to the Workshop's list while it is put away (1 Dec 2026).
 * Drawn first in the head, as a private thread draws it, on every surface
 * and shown by app.css only in the Workshop's panel. (10 Dec 2026: the bot
 * page's own list, which it once brought back from the side panel's frame,
 * #6973, went with that page's own shell.)
 */
export function ThreadShowList(): ReactNode {
  const t = useMessages('project');
  return (
    <button
      type="button"
      className="messages-thread-action messages-thread-back dev-thread-show-list"
      data-thread-show-list=""
      aria-label={t('project:sidePanel.showList')}
      title={t('project:sidePanel.showList')}
      // The Workshop's list (../workshop/list-closed.ts): put away by hand,
      // or (11 Dec 2026) under the item where there is no room beside it.
      onClick={() => restoreWsList()}
    >
      <ListBulletIcon aria-hidden="true" />
    </button>
  );
}

export function ThreadExits(): ReactNode {
  const t = useMessages('project');
  return (
    <span className="dev-thread-exits" data-thread-exits="">
      <button
        type="button"
        className="messages-thread-action dev-thread-exit"
        data-thread-exit="close"
        aria-label={t('core:common.close')}
        title={t('core:common.close')}
        onClick={(e) => act(e, 'close')}
      >
        <XIcon aria-hidden="true" />
      </button>
    </span>
  );
}
