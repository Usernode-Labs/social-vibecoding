/**
 * THE HUB'S WAY BACK ON A COMPUTER (task 3044, 17 Dec 2026).
 *
 * A phone's header carries the back disc on a community's Hub
 * (../../nav-drawer/header-drawer.tsx DrawerBack). From 768px that disc is
 * not drawn and the side menu lights Communities, so a project had no way
 * back on the page. This is the signed-out project page's chip
 * (../../guest/project-card.tsx BACK_CHIP, its "‹ All communities") over the
 * Hub's banner, naming where the community was opened from (18 Dec 2026,
 * ./hub-back.ts): "‹ All communities" when it was opened from All
 * communities, "‹ Home" otherwise.
 *
 * WHERE IT SHOWS IS CSS, NOT A WIDTH READ: its wrapper is `hidden`, and
 * app.css shows `[data-ws-hub-home]` on the Hub from 768px, so the first
 * render is the same markup at every width and matches the prerendered
 * document (a width read in render is React error #418 on a phone). It is a
 * direct child of the hub's `.dev-ws-tabbody` grid, placed first there
 * (`order: -1`).
 *
 * ITS PRESS is the phone disc's (./hub-back.ts backFromHub): a step Back when
 * that page is the entry below, so it comes back where it was left, scroll
 * and all; anything else opens it.
 */
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { ChevronLeftIcon } from '@/components/ui/icons';
import { useMessages } from '../../../lib/i18n/react';
import { BACK_CHIP } from '../../guest/project-card';
import { backFromHub, useHubOrigin } from './hub-back';

export function HubHomeChip({ slug }: { slug: string }): ReactNode {
  const t = useMessages('project');
  const toCommunities = useHubOrigin(slug) === 'communities';
  const label = toCommunities ? t('project:hub.communitiesChip.label') : t('project:hub.homeChip.label');
  return (
    <div className="hidden" data-ws-hub-home="">
      <Button
        type="button"
        variant="unstyled"
        size="none"
        ink="none"
        className={BACK_CHIP}
        aria-label={label}
        title={label}
        onClick={() => backFromHub(slug)}
      >
        <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
        {toCommunities ? t('project:hub.communitiesChip.text') : t('project:hub.homeChip.text')}
      </Button>
    </div>
  );
}
