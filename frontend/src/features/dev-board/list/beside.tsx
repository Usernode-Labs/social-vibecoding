/**
 * THE LIST'S PLACE FOR AN ITEM, BEFORE ONE IS OPENED (28 Nov 2026). On a
 * wide window the All items list (./board-list.tsx) keeps one width and
 * its item opens beside it (../workshop/side-panel.tsx). Until one is
 * open, this outlined box stands where the item's page will, so opening
 * one moves nothing, and says what goes there.
 *
 * The line beside it is the same handle an open item has
 * (../workshop/side-divider.tsx): drag it to resize the list, and both
 * states keep one saved width. Dragged past the list's floor it puts the
 * list away, as the bot tab's does, and the box's corner offers it back.
 *
 * Into <body>, as the item's own panel is: the Workshop sits inside the
 * page's frosted layers, whose transforms would make `position: fixed`
 * relative to them. It takes the panel's class for its place alone.
 */

import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { ChatBubbleTailIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { ShowListButton, SideDivider } from '../workshop/side-divider';

export function BesideEmpty(): ReactNode {
  const t = useMessages('project');
  if (typeof document === 'undefined') return null;
  return createPortal((
    <aside className="dev-ws-side dev-ws-side-empty" data-ws-side-empty="">
      <SideDivider />
      <ShowListButton className="dev-ws-side-show-list" />
      <span className="dev-ws-side-empty-tile" aria-hidden="true"><ChatBubbleTailIcon aria-hidden="true" /></span>
      <p className="dev-ws-side-empty-title">{t('project:boardList.beside.title')}</p>
      <p className="dev-ws-side-empty-sub">{t('project:boardList.beside.sub')}</p>
    </aside>
  ), document.body);
}
