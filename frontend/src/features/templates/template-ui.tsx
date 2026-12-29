/**
 * What a TEMPLATE looks like wherever it is drawn. A template is an app that
 * presents itself as something to start from (its dapp.json's `template`
 * block); the public directory marks its row `template: true`.
 *
 *   TemplateTag     the "Template" tag over a card's picture
 *                   (../guest/guest-discover.tsx Card,
 *                   ../guest/shared-apps.tsx SharedCard) and over the
 *                   picture in its page's banner (../guest/project-card.tsx).
 *                   A card wears one tag: Template takes the place of
 *                   Joined and of New.
 *   TemplateUseBar  "Ready when you are", "Your picks come with you" and
 *                   Use as template, under a template while it is open
 *                   (one line on every step of its demo, which the shell
 *                   does not see): the
 *                   signed-out viewer (../auth/landing.tsx) and the
 *                   signed-in App tab for somebody who is not a member
 *                   (./app-frame-bar.tsx). It is the column's next child
 *                   after the app's frame, never over it, so the frame ends
 *                   above the bar and none of the app's own bottom controls
 *                   is covered. Its bottom padding clears the home
 *                   indicator, as the invite page's Join bar does
 *                   (../auth/invite-card.tsx InviteJoinBar).
 *
 * The sun fill and its ink are the brand's (app.css --gh-sun, --apb-sun),
 * spelled here because the tag stands on pages those tokens are not set on
 * (the signed-in Home's cards).
 */

import { useEffect } from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { useMessages } from '../../lib/i18n/react';

const TAG = 'rounded-full bg-[#ffee6f] px-2.5 py-0.5 text-xs font-bold leading-[18px] text-[#15140f] shadow-[inset_0_0_0_1px_#15140f] dark:bg-[color:var(--dark-sun)]';

/** "Template", over a picture. `className` places it (the card's corner by default). */
export function TemplateTag({ className = 'absolute start-2 top-2' }: { className?: string }) {
  const t = useMessages('home');
  return (
    <span data-template-tag="" className={cn(TAG, className)}>
      {t('home:template.tag')}
    </span>
  );
}

/** The frames' insets follow their boxes: tell the shell the app's frame has a new one. */
function frameResized(): void {
  const view = (window as unknown as { AppView?: { scheduleSafeAreaBroadcast?: () => void } }).AppView;
  try { view?.scheduleSafeAreaBroadcast?.(); } catch { /* the next resize says it */ }
}

export function TemplateUseBar({ slug, onUse }: {
  /** The template that is open, for the checks and the tours. */
  slug: string;
  onUse: () => void;
}) {
  const t = useMessages('home');
  // The bar takes its height out of the frame above it, and gives it back.
  useEffect(() => {
    frameResized();
    return frameResized;
  }, []);
  return (
    <div
      data-template-bar={slug}
      role="region"
      aria-label={t('home:template.bar.label')}
      className="relative z-10 flex shrink-0 items-center gap-3 bg-white px-4 pt-3 shadow-[0_-6px_24px_rgba(21,20,15,0.10)] dark:border-t dark:border-[color:var(--app-sheet-line)] dark:bg-zinc-950"
      style={{ paddingBottom: 'calc(0.75rem + var(--platform-safe-bottom, env(safe-area-inset-bottom, 0px)))' }}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[15px] font-[650] leading-5 text-zinc-900 dark:text-zinc-100">{t('home:template.bar.title')}</div>
        <div className="text-[13px] leading-[18px] text-zinc-500 dark:text-zinc-400">{t('home:template.bar.sub')}</div>
      </div>
      <Button
        type="button"
        variant="pillAccent"
        size="none"
        ink="solid"
        data-template-bar-use=""
        className="h-[50px] shrink-0 px-5 text-[15px] font-bold"
        onClick={onUse}
      >
        {t('home:template.use')}
      </Button>
    </div>
  );
}
