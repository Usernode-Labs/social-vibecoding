/**
 * The "‹ Workshop" chip: a Workshop topic's one back control (#2916).
 *
 * ── Where back lives on a topic page, and how it got here ─────────────
 *
 * An issue, a proposal, a governance vote or a shared session opened from the
 * Workshop is still the Workshop's content, and its level up is the board it
 * was opened from. That control has moved twice:
 *
 *   1. A full-width "← Back" bar at the top of the page (topic-frame.tsx).
 *      Retired because it sat one row under the header's chevron to the same
 *      place: two back controls, one row apart.
 *   2. The header's chevron, alone. #2916 asked for it to sit "inside" the
 *      Workshop pane instead: at the top-left of the page, beside the thing
 *      it leaves, rather than in the platform bar above everything.
 *   3. This chip. The header draws NO back control on these routes now
 *      (../../header/platform-header.tsx), so there is still exactly one.
 *
 * Both halves read `topicBackHref` (../../improve/improve-store.js): the chip
 * renders when it has an answer, and the header forces its own slot to 'none'
 * on the same answer. One fact, two readers, so neither zero nor two back
 * controls is a state the page can reach by ordering. A route that is not a
 * topic (a dev session, the Workshop itself) gets null here and nothing is
 * drawn: sessions are Messages threads and keep the header's arrow (#2770).
 *
 * ── What it is, precisely ─────────────────────────────────────────────
 *
 * The FIRST child of `.dev-topic`, above the proposal's hero or the issue's
 * card, left-aligned with that card's edge. It scrolls away with the page
 * rather than being pinned: it belongs to the page, not to chrome.
 *
 * A real `<a href>`, so cmd/ctrl-click, middle-click and "Open in new tab"
 * are the browser's (#1036). The href is `boardHref(slug, boardView)`, the
 * exact destination the header's chevron carried, so the Workshop layout you
 * came from is the one you go back to. A PLAIN click does what the header's
 * listener in public/js/app.js did on this route once its claim chain
 * declined: `NavLink.isNativeClick` first, then preventDefault, then follow
 * the href by assigning `location.hash`. It does not consult that chain:
 * nothing in it claims a topic, and the href is the answer.
 *
 * The label is the destination's name, "Workshop", with the chevron as its
 * glyph; the accessible name says the whole thing. The native back-swipe
 * follows this chip too; see ../../header/native-back-navigation.ts.
 *
 * ── Opened from Messages: two chips (#3691) ───────────────────────────
 *
 * A card opened from a Messages conversation goes back to it (#3103), so its
 * chip reads "‹ Messages". That left the project the card belongs to with no
 * way in from the card's own page, so a second chip, "‹ Workshop", follows
 * it: the same pill, to the board the chip would have named had the card
 * been opened there (`topicWorkshopHref`). The pair sits in a row
 * (`.dev-topic-backs`) in the first chip's place. Back itself is unchanged:
 * the header, the native back-swipe and the first chip all still read
 * `topicBackHref`, the conversation. A card opened from the Workshop keeps
 * its one chip, exactly as before.
 *
 * Mounted client-side only (a legacy portal, never prerendered), so reading
 * the store during render cannot mismatch hydration.
 */

import type { MouseEvent, ReactNode } from 'react';

import { ChevronLeftIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { useStoreState } from '../../../lib/use-store-state';
import { backsToBot, improveStore, topicBackHref, topicWorkshopHref } from '../../improve/improve-store.js';
import { placeHandle } from '../workshop/places';
import { newWorkshopOn } from '../../../lib/new-workshop';

function onBackClick(event: MouseEvent<HTMLAnchorElement>): void {
  const nav = (window as unknown as {
    NavLink?: { isNativeClick?: (e: unknown) => boolean };
  }).NavLink;
  if (nav?.isNativeClick?.(event)) return;
  const href = event.currentTarget.getAttribute('href');
  if (!href) return;
  event.preventDefault();
  // #3620: a step Back when the entry below is where the chip points (the
  // board it was opened from), so the device's Back afterwards does not
  // reopen this item. Anywhere else (a cold link) it pushes, as it did.
  const app = (window as unknown as { App?: { _stepBackTo?: (h: string) => boolean } }).App;
  if (app?._stepBackTo?.(href)) return;
  window.location.hash = href;
}

/** Where a chip goes: the screen it names. */
type ChipKey = 'messages' | 'bot' | 'workshop' | 'allItems' | 'hub' | 'needs' | 'discussion' | 'channel';

/**
 * The chip's words by destination, as message ids. The key names the
 * destination and is never shown.
 */
const CHIP_TEXT: Record<ChipKey, { label: string; name: string }> = {
  messages: { label: 'project:topic.back.messages', name: 'project:topic.back.toMessages' },
  bot: { label: 'project:topic.back.bot', name: 'project:topic.back.toBot' },
  workshop: { label: 'project:topic.back.workshop', name: 'project:topic.back.toWorkshop' },
  allItems: { label: 'project:topic.back.allItems', name: 'project:topic.back.toAllItems' },
  hub: { label: 'project:topic.back.hub', name: 'project:topic.back.toHub' },
  needs: { label: 'project:topic.back.needs', name: 'project:topic.back.toNeeds' },
  discussion: { label: 'project:topic.back.discussion', name: 'project:topic.back.toDiscussion' },
  channel: { label: 'project:topic.back.channel', name: 'project:topic.back.toChannel' },
};

/**
 * THE CHIP NAMES THE PLACE IT OPENS (audit N05, 1 Nov 2026; its follow-up,
 * 2 Nov). Its href is the project's /workshop address, and a press does one
 * of two things (onBackClick): when the entry below is that page, it steps
 * Back to it, which shows the place that entry was left on, the one the page
 * remembers (AppView._workshopTab: the Hub, Needs you, the Workshop, All
 * items or a channel); otherwise it follows the link, and a link to
 * /workshop opens the Workshop (App._linkOpensWorkshop). So the chip names
 * the place for a step Back and "Workshop" for a link, and the phone
 * header's line and the sidebar's lit row read the same answer
 * (../workshop/place-store.ts itemReturnPlace).
 */
export function placeChip(workshopTab: string | null): { to: ChipKey; handle?: string } {
  // With the new Workshop on (../../../lib/new-workshop.ts), All items is the Workshop itself.
  if (workshopTab === 'all') return newWorkshopOn() ? { to: 'workshop' } : { to: 'allItems' };
  if (workshopTab === 'status' || workshopTab === 'plan') return { to: 'hub' };
  if (workshopTab === 'needs') return { to: 'needs' };
  // #general is the Discussion, named in words (26 Nov 2026).
  if (workshopTab === 'discussion' || workshopTab === 'posts') return { to: 'discussion' };
  const handle = placeHandle(workshopTab);
  if (handle) return { to: 'channel', handle };
  return { to: 'workshop' };
}

/**
 * The destination `href` names, as a key: the rule `topicBackLabel`
 * (../../improve/improve-store.js) words. A card opened from a Messages
 * conversation goes back to it (#3103); one opened from the Homeroom bot
 * tab's page goes back there (29 Oct 2026); one opened from All items goes
 * back there when the Workshop reopens on it (#4486); anything else goes
 * back to the Workshop. Read as state, so the chip never compares its own
 * words.
 */
export function chipFor(href: string, workshopTab: string | null, stepsBack = false): { to: ChipKey; handle?: string } {
  if (href.startsWith('#messages')) return { to: 'messages' };
  if (backsToBot(href)) return { to: 'bot' };
  // #7045: opened from Needs you (every community's decisions, `#needs`), it goes back there.
  if (href === '#needs') return { to: 'needs' };
  return /\/workshop$/.test(href) && stepsBack ? placeChip(workshopTab) : { to: 'workshop' };
}

/** Whether a press on a chip to `href` steps Back (App._canStepBackTo). */
function stepsBackTo(href: string): boolean {
  if (typeof window === 'undefined') return false;
  const app = (window as unknown as { App?: { _canStepBackTo?: (h: string) => boolean } }).App;
  try { return !!app?._canStepBackTo?.(href); } catch { return false; }
}

/** One chip: the destination's name behind the chevron. */
function TopicChip({ href, to, handle }: { href: string; to: ChipKey; handle?: string }): ReactNode {
  const t = useMessages('project');
  const values = handle ? { handle } : undefined;
  return (
    <a
      className="dev-topic-back un-touch-target"
      href={href}
      aria-label={t(CHIP_TEXT[to].name, values)}
      onClick={onBackClick}
    >
      <ChevronLeftIcon className="dev-topic-back-icon" aria-hidden="true" />
      <span>{t(CHIP_TEXT[to].label, values)}</span>
    </a>
  );
}

/**
 * The first chip's accessible name ("Back to Workshop"), or null where the
 * page has no chip. ONE LOOK (25 Nov 2026): on a phone the bar draws the
 * page's way back as its white disc (../../nav-drawer/header-drawer.tsx
 * DrawerBack), and the disc says what the chip it presses says.
 */
export function useTopicBackName(): string | null {
  const t = useMessages('project');
  const { slug, tab, subTab, boardView, topicOrigin } = useStoreState(improveStore);
  const href = topicBackHref({ slug, tab, subTab, boardView, topicOrigin });
  if (!href) return null;
  const av = typeof window !== 'undefined' ? (window as any).AppView : null;
  const workshopTab = av && typeof av._workshopTab === 'function' ? av._workshopTab() : null;
  const { to, handle } = chipFor(href, workshopTab, stepsBackTo(href));
  return t(CHIP_TEXT[to].name, handle ? { handle } : undefined);
}

export function TopicBack(): ReactNode {
  const { slug, tab, subTab, boardView, topicOrigin } = useStoreState(improveStore);
  const href = topicBackHref({ slug, tab, subTab, boardView, topicOrigin });
  if (!href) return null;
  // #3103: a card opened from a Messages conversation goes back to it, and
  // says so; everywhere else the chip is the Workshop's.
  // #4486: "‹ All items" when the Workshop reopens on All items, the page
  // the item was opened from.
  const av = typeof window !== 'undefined' ? (window as any).AppView : null;
  const workshopTab = av && typeof av._workshopTab === 'function' ? av._workshopTab() : null;
  const back = <TopicChip href={href} {...chipFor(href, workshopTab, stepsBackTo(href))} />;
  // #3691: and offers its project's Workshop beside that, styled the same
  // (a card opened from the Homeroom bot tab's page too).
  const workshop = topicWorkshopHref({ slug, tab, subTab, boardView, topicOrigin });
  if (!workshop) return back;
  return (
    <div className="dev-topic-backs">
      {back}
      <TopicChip href={workshop} {...chipFor(workshop, workshopTab, stepsBackTo(workshop))} />
    </div>
  );
}
