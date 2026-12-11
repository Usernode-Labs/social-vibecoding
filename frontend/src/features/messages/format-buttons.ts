/**
 * THE FORMATTING ROW'S BUTTONS (#6035), one table for every box that opens
 * one: a channel's and a conversation's composer (./composer.tsx) and a post's
 * box on a project's hub (../dev-board/workshop/hub-discussion.tsx), which
 * copied it word for word until Dec 2026. Each button is named by its catalog
 * entry, shown as its tooltip and announced by screen readers, and applies
 * its mark through ./composer-format.ts.
 */

import { BoldIcon, HeadingIcon, ItalicIcon, LinkIcon, ListBulletIcon, QuoteIcon, StrikethroughIcon, UnderlineIcon } from '@/components/ui/icons';

import type { FormatKind } from './composer-format';

export const FORMAT_BUTTONS: ReadonlyArray<{ kind: FormatKind; label: string; Icon: typeof BoldIcon }> = [
  { kind: 'bold', label: 'messages:composer.format.bold', Icon: BoldIcon },
  { kind: 'italic', label: 'messages:composer.format.italic', Icon: ItalicIcon },
  { kind: 'underline', label: 'messages:composer.format.underline', Icon: UnderlineIcon },
  { kind: 'strike', label: 'messages:composer.format.strike', Icon: StrikethroughIcon },
  { kind: 'heading', label: 'messages:composer.format.heading', Icon: HeadingIcon },
  { kind: 'quote', label: 'messages:composer.format.quote', Icon: QuoteIcon },
  { kind: 'bullet', label: 'messages:composer.format.bullets', Icon: ListBulletIcon },
  { kind: 'link', label: 'messages:composer.format.link', Icon: LinkIcon },
];
