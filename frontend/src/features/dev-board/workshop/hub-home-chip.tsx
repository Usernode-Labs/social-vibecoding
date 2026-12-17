/**
 * THE HUB'S WAY BACK TO HOME ON A COMPUTER (task 3044, 17 Dec 2026).
 *
 * A phone's header carries the back disc on a community's Hub
 * (../../nav-drawer/header-drawer.tsx DrawerBack, "Back to Home"). From
 * 768px that disc is not drawn and the side menu lights Communities, so a
 * project opened from Home had no way back to it on the page. This is the
 * signed-out project page's chip (../../guest/project-card.tsx BACK_CHIP,
 * its "‹ All communities") reading "‹ Home", over the Hub's banner.
 *
 * WHERE IT SHOWS IS CSS, NOT A WIDTH READ: its wrapper is `hidden`, and
 * app.css shows `[data-ws-hub-home]` on the Hub from 768px, so the first
 * render is the same markup at every width and matches the prerendered
 * document (a width read in render is React error #418 on a phone). It is a
 * direct child of the hub's `.dev-ws-tabbody` grid, placed first there
 * (`order: -1`).
 *
 * ITS PRESS: a step Back when the entry below is Home (App._stepBackTo, the
 * rule the header's arrow follows, #3620), so Home comes back where it was
 * left, scroll and all; anything else opens Home as the phone's disc does.
 */
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { ChevronLeftIcon } from '@/components/ui/icons';
import { useMessages } from '../../../lib/i18n/react';
import { BACK_CHIP } from '../../guest/project-card';
import { toHome } from '../../nav-drawer/header-drawer';

/** Home, by a step Back when it is the entry below, else by opening it. */
export function backToHome(): void {
  const app = (window as { App?: { _stepBackTo?: (href: string) => boolean } }).App;
  try {
    if (app?._stepBackTo?.('/')) return;
  } catch { /* open Home instead */ }
  toHome();
}

export function HubHomeChip(): ReactNode {
  const t = useMessages('project');
  return (
    <div className="hidden" data-ws-hub-home="">
      <Button
        type="button"
        variant="unstyled"
        size="none"
        ink="none"
        className={BACK_CHIP}
        aria-label={t('project:hub.homeChip.label')}
        title={t('project:hub.homeChip.label')}
        onClick={backToHome}
      >
        <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
        {t('project:hub.homeChip.text')}
      </Button>
    </div>
  );
}
