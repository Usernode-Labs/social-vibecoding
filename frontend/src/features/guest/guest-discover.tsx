/**
 * The guest Home: what a visitor with no account sees first
 * (features/auth/landing.tsx draws it under the blue top bar).
 *
 * VERSION H, SIGNED OUT (8 Dec 2026; ./guest-home.tsx). The Browse menu down
 * the left from 860px (the kinds of app, Most active this week, the month's
 * figures), the hero, the communities and apps this device pinned (#6433,
 * once it has pinned one), then Open apps, the signed-in Home's own
 * (../home/open-apps.tsx): Featured, More apps a page at a time, Build a new
 * app. Then "The app library anyone can edit.", How it works and the footer.
 * The search is the top bar's. A visitor pins an app from the bar while it
 * is open (../auth/landing.tsx), never from a row here. Pins are kept on the
 * device (./device-pins.ts) and move to the account at sign-in.
 *
 * A card is the community card (../communities/card.tsx, approved 20 Nov
 * 2026): its picture, its own icon standing on the picture's edge, its
 * name over how many members, one sentence (the project's own description,
 * at most two lines) and this week on one line, how many were active and
 * how many changes went live. Votes and the last change stay on the
 * project's page.
 *
 * THE WHOLE CARD IS ONE LINK to the project's read-only page
 * (./guest-project.tsx), whose band leads with Try it, then Join, then the
 * community. A visitor's card has no buttons of its own (#6433): a card is
 * its picture, name and sentence, and what a card can do is on the page
 * behind it. There is no Try it and no Pin or Join on one. Once mounted
 * signed in, a card carries a small report flag in its picture's top end
 * corner (CardReport); the first render and a visitor's card carry none.
 * The name is the link and
 * stretches over the card, so a tap anywhere opens it, a screen reader meets
 * one link per card, and the keyboard's focus ring goes round the whole
 * card. Its href is the clean `/app/<slug>` a search engine can follow
 * (ProjectLink); a plain click stays in the page at `#app/<slug>/workshop`,
 * also where a person lands once they sign in from there. Nothing on a card
 * is locked: the page behind it is readable by anyone. The landing's old
 * grid was taken away because 36 of its 41 tiles were locked
 * (docs/superpowers/specs/2026-09-18-logged-out-screens-design.md); a page
 * to read behind every card is what makes a grid worth having again.
 *
 * WHAT MAKES A TAP LOOK WORTH MAKING: under a pointer the card rises off
 * the page onto a shadow, its picture grows a little and an arrow slides in
 * (the arrow only there and under keyboard focus, so a screen of cards at
 * rest carries no repeated marker); a press gives under the finger; and the
 * picture grows into the project page's band as it opens (./card-morph.ts).
 * A community with no picture of its own draws its icon as the picture, on
 * a wash of its colour (../communities/card.tsx, the card with no picture).
 *
 * Above the grid: the kinds of app the directory has. What an account adds
 * is the hero's to say
 * (features/auth/story.tsx), with its one button: the "Want to join in?"
 * card that said it again partway down is gone (Evan, 22 Oct 2026). Ways in
 * are asked for where somebody wants to do something (the project page's
 * Join, Vote, Ask), never as a wall.
 */

import { type AnchorHTMLAttributes, type MouseEvent, type ReactNode, useEffect, useMemo, useState } from 'react';

import { ArrowRightShortIcon, FlagIcon } from '@/components/ui/icons';
import { cn } from '@/lib/utils';

import { openReport } from '../dialogs/report';
import { useMessages } from '../../lib/i18n/react';
import { AppsLoadError, InlineError } from '../apps/load-error';
import { matchesSearch } from '../../lib/search-rank.js';
import { useStoreState } from '../../lib/use-store-state';
import { HomeFooter } from '../home/home-footer';
import { OpenApps } from '../home/open-apps';
import type { MonthActivity } from '../auth/landing';
import { CHANGELOG_PATH } from '../auth/story';
import { GUEST_APPS_ID, GuestFooterActions, GuestHow, GuestMenu, type MenuAccount } from './guest-home';
import { CORNER_UNPIN, CommunityTileFace, MinusGlyph } from '../home/pinned-communities';
import { devicePinsStore, loadDevicePins, toggleDevicePin } from './device-pins';
import { useCommunityColor } from '../../lib/community-color';
import { AppIconContent, appIconKind } from '../apps/app-card-view';
import { CommunityCardContent, communityFromDirectory } from '../communities/card';
import { cardCover, morph, projectHero } from './card-morph';
import { CardPreview } from './card-preview';
import {
  type GuestApp,
  isNew,
  projectHash,
  projectPath,
} from './guest-data';


export const SMALL_CAPS_LABEL = 'text-xs font-bold uppercase tracking-[0.06em] text-zinc-500 dark:text-zinc-400';

/** The app's icon, in the tile Discover's rows draw (app-card-view.tsx). `className` overrides the size's radius or shadow. */
export function GuestIcon({ app, size = 'md', eager = false, className }: { app: GuestApp; size?: 'sm' | 'md' | 'lg' | 'xl'; eager?: boolean; className?: string }) {
  const box = size === 'xl'
    ? 'w-20 h-20 rounded-[22px] text-4xl shadow-[0_6px_20px_rgba(0,0,0,0.18)]'
    : size === 'lg'
    ? 'w-16 h-16 rounded-2xl text-2xl shadow-[0_4px_14px_rgba(0,0,0,0.16)]'
    : size === 'sm' ? 'w-8 h-8 rounded-lg text-sm' : 'w-11 h-11 rounded-xl text-lg';
  return (
    <span
      className={cn('app-icon-tile shrink-0 overflow-hidden flex items-center justify-center font-bold', box, className)}
      data-icon={appIconKind(app)}
      aria-hidden="true"
    >
      <AppIconContent app={app} eager={eager} />
    </span>
  );
}

/**
 * A project's picture: the one its group chose for its Discover card
 * (`illustration_url`, its dark twin in the dark theme), else its icon large
 * on its own colour (lib/community-color.ts).
 */
export function GuestCover({ app, className, iconSize = 'lg', hero = false }: {
  app: GuestApp;
  className?: string;
  iconSize?: 'lg' | 'xl';
  /** The picture a Discover card grows into as its page opens (./card-morph.ts). */
  hero?: boolean;
}) {
  const color = useCommunityColor({ color: app.icon_color, iconUrl: app.icon_url, iconEmoji: app.icon_emoji, key: app.slug });
  if (app.illustration_url) {
    return (
      <span data-guest-hero={hero ? '' : undefined} className={cn('relative block overflow-hidden bg-zinc-200 dark:bg-zinc-800', className)}>
        <img
          src={app.illustration_url}
          alt=""
          loading="lazy"
          draggable={false}
          className={cn('h-full w-full object-cover', app.illustration_dark_url ? 'dark:hidden' : '')}
        />
        {app.illustration_dark_url ? (
          <img src={app.illustration_dark_url} alt="" loading="lazy" draggable={false} className="hidden h-full w-full object-cover dark:block" />
        ) : null}
      </span>
    );
  }
  return (
    <span data-guest-hero={hero ? '' : undefined} className={cn('relative flex items-center justify-center overflow-hidden', className)} style={{ background: color }}>
      <GuestIcon app={app} size={iconSize} />
    </span>
  );
}

/**
 * A link to a project's page. Its href is the page's clean address
 * (guest-data projectPath), so a crawler reading Discover finds every public
 * project at the address its preview, canonical and sitemap name. A plain
 * click on Discover stays in the page and moves the fragment, as the cards
 * always did (#app/<slug>/workshop, the address signing in returns to); a
 * click that asks for a new tab or window, or one from an address that is
 * already a path, is the browser's, and the server opens the same page.
 */
export function ProjectLink({ slug, children, ...rest }: { slug: string; children: ReactNode } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'onClick'>) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (location.pathname !== '/') return;
    e.preventDefault();
    // The card's picture grows into the page's band (./card-morph.ts).
    morph(cardCover(slug), () => { location.hash = projectHash(slug); }, () => projectHero(slug));
  };
  return <a href={projectPath(slug)} onClick={onClick} {...rest}>{children}</a>;
}

/**
 * How a card answers a pointer, a press and the keyboard: it rises under a
 * pointer (hoverOnlyWhenSupported: not on a touch screen), gives under a
 * press, is ringed when its link has the keyboard's focus, and holds still
 * for anyone who asks for less motion. Its shadow under the pointer and its
 * picture's growth are app.css's (`.cm-card[data-cm-lift]`).
 */
const CARD_MOTION = 'cm-card group transition-[transform,box-shadow] duration-150 ease-out hover:-translate-y-1 active:scale-[0.97] active:duration-75 has-[a:focus-visible]:outline has-[a:focus-visible]:outline-2 has-[a:focus-visible]:outline-offset-[3px] has-[a:focus-visible]:outline-violet-600 motion-reduce:transition-none motion-reduce:hover:translate-y-0 motion-reduce:active:scale-100 dark:has-[a:focus-visible]:outline-violet-400';

/**
 * The small flag on a card's picture (signed in only) that opens the usual
 * Report app form for it, without opening the project. Drawn after mount
 * once the shell knows somebody is signed in, so the first render and a
 * visitor's card keep today's markup (#6433, #6609). It sits above the
 * stretched link's `z-[1]`, never inside the link.
 */
function CardReport({ app }: { app: GuestApp }) {
  const t = useMessages('auth');
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    const read = () => setSignedIn(!!(window as any).App?.user);
    read();
    document.addEventListener('sv:session', read);
    return () => document.removeEventListener('sv:session', read);
  }, []);
  if (!signedIn) return null;
  return (
    <button
      type="button"
      data-guest-card-report={app.slug}
      aria-label={t('auth:guest.card.report', { name: app.name })}
      title={t('auth:guest.card.report', { name: app.name })}
      className="un-touch-target absolute top-2 end-2 z-[2] flex h-8 w-8 items-center justify-center rounded-full bg-white/95 text-zinc-900 shadow-[0_2px_8px_rgba(0,0,0,0.2)] transition-opacity [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-violet-600 motion-reduce:transition-none"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openReport({ targetType: 'app', target: app.slug, label: app.name || app.slug });
      }}
    >
      <FlagIcon className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}

/**
 * A card: the community card (../communities/card.tsx). Its name is its one
 * link, stretched over the whole card, so the picture, the words and the
 * gaps between them all open the project's page, and nothing is a link
 * inside a link. Over the picture: "New" for a community made lately, the
 * arrow a pointer or the keyboard brings in, and a preview loop where its
 * group made one (./card-preview.tsx), only over a picture that is shown.
 * `lead` is one of Featured's first row, drawn larger.
 */
export function Card({ app, eager, featured = false, lead = false }: {
  app: GuestApp;
  eager: boolean;
  featured?: boolean;
  /** One of Featured's larger first row. */
  lead?: boolean;
}) {
  const t = useMessages('auth');
  return (
    <article
      data-guest-card={featured ? undefined : app.slug}
      data-guest-featured={featured ? app.slug : undefined}
      data-guest-lead={lead ? '' : undefined}
      data-cm-size={lead ? 'lead' : undefined}
      data-cm-lift=""
      className={CARD_MOTION}
    >
      <CommunityCardContent
        community={communityFromDirectory(app)}
        eager={eager}
        collaborators={featured}
        pictureAttrs={{ 'data-guest-card-cover': '' }}
        aboutAttrs={{ 'data-guest-card-about': '' }}
        picture={(shown) => (
          <>
            {shown && app.preview_url ? <CardPreview src={app.preview_url} /> : null}
            {isNew(app) ? (
              <span className="absolute start-2 top-2 rounded-full bg-white px-2 py-0.5 text-xs font-bold text-zinc-950 dark:bg-zinc-900 dark:text-white">
                {t('auth:guest.card.new')}
              </span>
            ) : null}
            <CardReport app={app} />
            <span
              aria-hidden="true"
              className="absolute bottom-2 end-2 flex h-8 w-8 translate-x-[calc(-0.5rem*var(--rtl-sign,1))] items-center justify-center rounded-full bg-white/95 text-zinc-900 opacity-0 shadow-[0_2px_8px_rgba(0,0,0,0.2)] transition duration-150 ease-out group-hover:translate-x-0 group-hover:opacity-100 group-has-[a:focus-visible]:translate-x-0 group-has-[a:focus-visible]:opacity-100 motion-reduce:transition-none"
            >
              <ArrowRightShortIcon className="h-[18px] w-[18px]" />
            </span>
          </>
        )}
        name={(
          <ProjectLink
            slug={app.slug}
            data-guest-card-link=""
            className="cm-card-name inline-flex min-h-11 items-center outline-none after:absolute after:inset-0 after:z-[1] after:content-['']"
          >
            {app.name}
          </ProjectLink>
        )}
      />
    </article>
  );
}

/**
 * "Try it", where the app has a view for somebody with no account, else a
 * way to read about it. An app that answers a visitor with no credential at
 * all opens in the landing's own viewer, inside Homeroom; one that answers a
 * guest opens at its own address, where the app host gives the visitor a
 * guest's view, the "You're looking around" strip and "Make an account to
 * continue" (src/services/edge-gate.js, public/usernode-bridge.js).
 *
 * The opener is handed the link itself as well: a page that wants the app to
 * grow out of what was pressed (a project's page, features/auth/landing.tsx)
 * reads it, and one that does not takes the app alone.
 */
export function TryLink({ app, className, onOpenInside, inside = false, children }: {
  app: GuestApp;
  className: string;
  onOpenInside: (app: GuestApp, from?: HTMLElement | null) => void;
  /** Open it in the landing's viewer whatever it needs: the visitor is signed in (a waitlisted account). */
  inside?: boolean;
  children: ReactNode;
}) {
  return (
    <a
      href={app.url}
      data-guest-try={app.slug}
      className={className}
      onClick={(e) => {
        if (inside || app.requires_login === false) {
          e.preventDefault();
          onOpenInside(app, e.currentTarget);
        }
      }}
    >
      {children}
    </a>
  );
}

export function GuestDiscover({ apps, failed, hero, onRetry, signedIn = false, onOpenInside, query = '', month = null, onStart, account = null, kind: kindProp, onKind: onKindProp }: {
  /** The public directory, or null while it loads. */
  apps: GuestApp[] | null;
  /** The directory could not be read. */
  failed: boolean;
  /** The hero above everything (./guest-home.tsx GuestHero, or a waiting account's card). */
  hero: ReactNode;
  /** Read the directory again, from the line that says it could not be. */
  onRetry?: () => void;
  /**
   * An account still on the waitlist is looking (landing.tsx): every public
   * app opens for it, signed in, and joining waits until it is let in.
   */
  signedIn?: boolean;
  /** Open an app in the landing's own viewer (TryLink). */
  onOpenInside?: (app: GuestApp) => void;
  /** What the top bar's search holds (./guest-home.tsx GuestBarSearch). */
  query?: string;
  /** The month's figures, for the Browse menu. */
  month?: MonthActivity | null;
  /** Make an account: Build a new app and the footer's Come build with us. */
  onStart?: () => void;
  /** Sign in and Sign up at the foot of the Browse menu (./guest-home.tsx). None for a waiting account. */
  account?: MenuAccount | null;
  /**
   * The kind picked, when the landing holds it (a kind picked in a project
   * page's menu arrives here, ./guest-project-page.tsx). Without `onKind`
   * the page keeps its own.
   */
  kind?: string | null;
  onKind?: (kind: string | null) => void;
}) {
  // THE SIGNED-OUT HOME IN VERSION H (8 Dec 2026; ./guest-home.tsx): the
  // Browse menu down the left from 860px, then the hero, the device's pins
  // (once it has pinned something), Open apps (the signed-in Home's own,
  // ../home/open-apps.tsx), How it works and the footer. The search is the
  // top bar's (../auth/landing.tsx). Pins are kept on the device
  // (./device-pins.ts) and move to the account at sign-in.
  const t = useMessages('auth');
  const th = useMessages('home');
  const [ownKind, setOwnKind] = useState<string | null>(null);
  const kind = onKindProp ? kindProp ?? null : ownKind;
  const setKind = onKindProp || setOwnKind;

  const device = useStoreStateLocal();
  useEffect(() => { loadDevicePins(); }, []);

  const all = apps || [];
  const bySlug = useMemo(() => new Map(all.map((a) => [a.slug, a])), [all]);
  const q = query.trim();
  const matches = (app: GuestApp) => matchesSearch(q, app.name, app.slug, app.description);
  const pinnedApps = device.apps.map((s) => bySlug.get(s)).filter((a): a is GuestApp => !!a && matches(a));
  const pinnedCommunities = device.communities.map((s) => bySlug.get(s)).filter((a): a is GuestApp => !!a && matches(a));
  const open = onOpenInside || (() => {});
  const start = onStart || (() => {});

  const appTile = (app: GuestApp) => (
    <span key={app.slug} className="relative flex min-w-0 flex-col items-center gap-1.5 py-1 text-center" data-guest-pinned-app={app.slug}>
      <TryLink app={app} className="flex min-w-0 flex-col items-center gap-1.5 no-underline" onOpenInside={open} inside={signedIn}>
        <GuestIcon app={app} size="lg" className="gh-pin-icon" />
        <span className="gh-pin-name">{app.name}</span>
      </TryLink>
      {/* #6389: the control's box is 44px so a finger finds it; the drawn
          badge stays 24px, centred where it was, so nothing about the tile
          looks different. */}
      <button
        type="button"
        className="absolute -top-4 -end-1.5 w-11 h-11 flex items-center justify-center"
        aria-label={th('home:guest.unpinApp', { app: app.name })}
        onClick={() => { toggleDevicePin('apps', app.slug); }}
      >
        <span className={`w-6 h-6 rounded-full flex items-center justify-center shadow-[0_0_0_2px_var(--dc-sheet-solid)] ${CORNER_UNPIN}`}>
          <MinusGlyph />
        </span>
      </button>
    </span>
  );

  return (
    <div data-guest-discover="" data-guest-h="" className="gh-page">
      <div className="gh-lay">
        <GuestMenu apps={all} kind={kind} onKind={setKind} month={month} account={signedIn ? null : account} />
        <div className="gh-main">
          <div className="gh-col">
            {hero}

            {/* What this device pinned, drawn as the signed-in Home's Pinned apps:
                a serif heading over a white card of tiles (app.css .gh-pins). */}
            {pinnedApps.length || pinnedCommunities.length ? (
              <div className="gh-pins">
                {pinnedApps.length ? (
                  <section data-guest-pinned-apps="">
                    <h2 className="gh-pins-label">{th('home:grid.heading')}</h2>
                    <div className="gh-pins-card">
                      {pinnedApps.map((a) => appTile(a))}
                    </div>
                  </section>
                ) : null}
                {pinnedCommunities.length ? (
                  <section data-guest-pinned-communities="">
                    <h2 className="gh-pins-label">{th('home:communities.heading')}</h2>
                    <div className="gh-pins-card">
                      {pinnedCommunities.map((app) => (
                        <ProjectLink key={app.slug} slug={app.slug} className="flex min-w-0 flex-col items-center gap-1.5 rounded-2xl py-1 text-center no-underline" data-guest-pinned-community={app.slug}>
                          <CommunityTileFace slug={app.slug} name={app.name || app.slug} iconUrl={app.icon_url || null} iconEmoji={app.icon_emoji || null} iconColor={app.icon_color || null} />
                          <span className="gh-pin-name">{app.name}</span>
                        </ProjectLink>
                      ))}
                    </div>
                  </section>
                ) : null}
              </div>
            ) : null}

            {failed && !apps?.length ? (
              // #7399: the same warning block as the app list's on Home, with its
              // icon, what happened and Try again, rather than a bare line.
              <div id={GUEST_APPS_ID} className="flex flex-col items-center py-6">
                <AppsLoadError
                  title={th('home:join.failed')}
                  detail={th('home:join.failedDetail')}
                  retryLabel={t('auth:guest.retry')}
                  retryAttrs={{ 'data-guest-retry': '' }}
                  onRetry={onRetry}
                />
              </div>
            ) : (
              <div>
                {failed ? (
                  // A cached list is still worth showing, but say it could not be
                  // read fresh, with a way to try again (#7399).
                  <InlineError
                    message={th('home:join.failed')}
                    onRetry={onRetry}
                    retryAttrs={{ 'data-guest-retry': '' }}
                    className="mb-3 px-2"
                  />
                ) : null}
                {/* The visitor's apps are the signed-in Home's Open apps, from one path. */}
                <OpenApps
                  apps={apps}
                  all={apps}
                  query={q}
                  kind={kind}
                  onKind={setKind}
                  sectionId={GUEST_APPS_ID}
                  visitor
                  month={month}
                  onRetry={onRetry}
                />
              </div>
            )}

            {signedIn ? null : <GuestHow />}
          </div>
        </div>
      </div>
      <HomeFooter
        id="guest-footer"
        actions={signedIn ? undefined : <GuestFooterActions onStart={start} />}
        small={<a href={CHANGELOG_PATH} data-landing-story-changelog="">{t('auth:guest.h.changelog')}</a>}
      />
    </div>
  );
}


function useStoreStateLocal() {
  return useStoreState(devicePinsStore);
}
