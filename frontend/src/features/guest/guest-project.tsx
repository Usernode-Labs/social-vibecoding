/**
 * A public project's page for a visitor with no account (features/auth/
 * landing.tsx draws it in Home's place for `#app/<slug>…` while signed
 * out, under the signed-out site's own bar: the wordmark, Sign in and Sign
 * up). A member sees the same page from the hub's ⋯, "See what visitors
 * see" (./visitor-view.tsx), and nothing on it differs for them.
 *
 * ONE PAGE, NO TABS (the hand-off of 11 Nov 2026; Round 2 of the app and
 * community pages, 15 Dec 2026). Top to bottom:
 *
 *   All communities   the way back to Home, a white sticker chip.
 *   The banner        the app page's one header (./project-card.tsx), on the
 *                     brand's sky: its picture (the preview loop, else the
 *                     featured illustration, else its icon), its name and
 *                     what it says it is, who is around, and the buttons.
 *                     Pressing the picture opens the app ("Open full
 *                     screen"). "Open app" is the main button where the
 *                     app has a view for somebody with no account
 *                     (./guest-discover.tsx TryLink), with Join beside it;
 *                     else Join is the main button and "Sign up to open"
 *                     sits beside it, with a line under the row saying it
 *                     needs a free account; the ⋯ holds Share and Use as
 *                     template.
 *                     Over the buttons, one line of who is around: drawn
 *                     faces, how many built it and how many were active
 *                     this week, numbers only.
 *   How this app      one strip: "Its collaborators own it", and three
 *   works             pairs: run by its collaborators; who can change it
 *                     (anyone, or its collaborators where only people let
 *                     in take part); and what makes a change live, by the
 *                     project's approval rule (./guest-data.ts howPoints).
 *   Hearts and plays  how many times the app was played (or opened) and how
 *                     many accounts gave it a heart, with the heart to give
 *                     one (../popularity/hearts-plays.tsx). Signed out, the
 *                     heart asks to sign in and is given once the account
 *                     exists.
 *   Help build it     "Suggest changes. Vote on what ships." and Sign up to
 *                     contribute.
 *   Up for a vote     compact rows: a small after picture, the title and
 *                     the tally ("3 voted yes" in green, "1 voted no" in
 *                     red when anybody did). Two, then "N more up for a
 *                     vote". A row opens the change (GuestChange): its
 *                     before & after with a slider, and Join to vote.
 *   Recently live     the last three changes that went live, each with
 *                     when and who said yes ("Approved by community" when
 *                     more than one person did), and how many more did
 *                     this month.
 *   Top contributors  the member hub's card, for visitors too
 *                     (./guest-contributors.tsx): the one place this page
 *                     names anybody.
 *   Want one for      the project as a template: the same act as the ⋯'s
 *   your own group?   Use as template.
 *   More open apps    three other projects from the directory, and
 *                     Explore all.
 *
 * "What it's like", the strip of after pictures, is gone: it showed the
 * same changes as Recently live.
 *
 * A TEMPLATE'S PAGE (the overview's `template: true`: an app that presents
 * itself as something a group starts its own from) is this page with five
 * things said its way, and nothing else moved:
 *
 *   The banner        "Template" over the picture, whose pill says "Open the
 *                     demo". Its main button is Use as template and the
 *                     white one beside it Try it; Join moves into the ⋯,
 *                     with Share. The people line says how many communities
 *                     use it, after its collaborators.
 *   How this template "Your group gets its own": pick the tools your group
 *   works             needs (the template's own first choices, named), change
 *                     it by asking, keep getting its updates.
 *   Two figures       Communities, and Opens across them, where another
 *                     page has hearts and plays; once a community has
 *                     started from it.
 *   Help build it     says what a vote here decides: what every version is
 *                     offered.
 *   Want one for      not drawn: the banner's main button is that act.
 *   your own group?
 *
 * Every Use as template on this page is `onIntent({ kind: 'template' })`,
 * and the page that draws this one decides what it does
 * (../templates/start.ts, from ../auth/landing.tsx).
 *
 * Read from GET /api/public/apps/:slug/overview (src/services/
 * public-project.js), which carries no names on purpose: how many, not who.
 * Top contributors reads its own route. Taking part (Join, Vote, Sign up to
 * open, Use as template) opens the sign-in sheet titled for it, and signing
 * in lands back here (`onIntent`).
 */

import { type CSSProperties, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { SectionHeader } from '@/components/ui/grouped-list';
import { AppWindowIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, LightBulbIcon, PlusIcon, ShareIcon, UserGroupIcon } from '@/components/ui/icons';
import { cn } from '@/lib/utils';

import { communityNameOf } from '../../lib/app-face';
import { RichMessage, useMessages } from '../../lib/i18n/react';
import { listText } from '../../lib/i18n/runtime';
import { useCommunityColor } from '../../lib/community-color';
import { agoStamp } from '../../lib/timestamp';
import { GuestIcon, ProjectLink, TryLink } from './guest-discover';
import { GuestContributors } from './guest-contributors';
import { GuestDiscussion } from './guest-discussion';
import { HeartsPlays, useHeart } from '../popularity/hearts-plays';
import { readHeart, type HeartState } from '../popularity/popularity';
import { crewFaces } from '../communities/card';
import { GoesWellPick } from '../shelf/goes-well';
import { readSuggested } from '../shelf/model';
import { TemplateTag } from '../templates/template-ui';
import { BACK_CHIP, BannerMore, BannerPeople, CARD_MAIN_BTN, CARD_ROUND_BTN, CARD_SECOND_BTN, PEOPLE_CARD, ProjectCard } from './project-card';
import {
  type GuestApp, type GuestMerged, type GuestOverview, type GuestTopContributors, type GuestVote, MIN_ACTIVE,
  buildersOf, canTryHere, fetchOverview, howPoints, inHomeroomApp, isTemplate, templateCommunities, templatePickNames, templatePlays,
} from './guest-data';

/** What somebody tried to do: the sign-in sheet is titled for it. */
export type GuestIntent =
  | { kind: 'join'; app: GuestApp }
  | { kind: 'vote'; app: GuestApp; change: string }
  | { kind: 'ask'; app: GuestApp }
  | { kind: 'chat'; app: GuestApp }
  | { kind: 'heart'; app: GuestApp }
  | { kind: 'template'; app: GuestApp }
  | { kind: 'use'; app: GuestApp };

/** The changes each list shows before its "N more" row opens the rest. */
export const VOTES_SHOWN = 2;
export const LIVE_SHOWN = 3;
/** The page's way back; it lives beside the banner it sits over (./project-card.tsx). */
export { BACK_CHIP };
/** How many other projects the page's last row names. */
export const MORE_APPS = 3;
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

const SECTION = 'mt-8 md:mt-9';
const ROW_LINE = 'shadow-[inset_0_-1px_0_var(--app-sheet-line)]';
/** A list's closing row ("10 more up for a vote"): the plane under the rows. */
const MORE_ROW = 'flex min-h-[56px] w-full items-center gap-3 bg-zinc-50 px-3.5 py-2 text-start dark:bg-zinc-800/60';
const MORE_PILL = 'inline-flex h-8 min-w-[56px] shrink-0 items-center justify-center rounded-lg bg-violet-100 px-2 text-[13px] font-bold text-violet-700 dark:bg-violet-950 dark:text-violet-300';

/** A game is played; anything else is used. */
function playsIt(app: GuestApp): boolean {
  return app.category === 'games';
}

/** Whether a change went live within the last thirty days (the month's count). */
function thisMonth(m: GuestMerged, now: number): boolean {
  const at = m.merged_at ? Date.parse(m.merged_at) : NaN;
  return Number.isFinite(at) && now - at <= MONTH_MS;
}

/** The words for who said yes to a change that went live (GuestMerged.approved_by), or null to say nothing. */
export function approvedId(by: GuestMerged['approved_by']): string | null {
  if (by === 'community') return 'auth:guest.project.approved.community';
  if (by === 'creator') return 'auth:guest.project.approved.creator';
  if (by === 'member') return 'auth:guest.project.approved.member';
  return null;
}

/** The project's tile on its colour, where a change has no picture anybody may see. */
function TilePicture({ app, color, className }: { app: GuestApp; color: string; className: string }) {
  return (
    <span className={cn('flex items-center justify-center overflow-hidden', className)} style={{ background: color }} aria-hidden="true">
      <GuestIcon app={app} size="sm" />
    </span>
  );
}

/**
 * One change up for a vote, as a row: its small after picture, its title,
 * the tally under it and a chevron. The row opens the change, where Join to
 * vote is. One form at every width: the rows sit in the side column from
 * 768px (27 Nov 2026), which is no wider than a phone, so the wide row a
 * 768 to 1023px window drew (a before & after badge, a line of the summary
 * and a Vote button) has no window left to show in.
 */
function VoteRow({ vote, app, color, last, onOpen }: {
  vote: GuestVote;
  app: GuestApp;
  color: string;
  last: boolean;
  onOpen: () => void;
}) {
  const t = useMessages('auth');
  const title = vote.title || t('auth:guest.project.untitledChange');
  const pic = vote.pictures?.after || null;
  return (
    <div data-guest-vote={vote.id} className={cn('flex items-center gap-2 pe-3.5', last ? '' : ROW_LINE)}>
      <button type="button" data-guest-vote-open="" className="flex min-h-[72px] min-w-0 flex-1 items-center gap-3.5 py-2.5 ps-3.5 text-start" onClick={onOpen}>
        <span className="relative h-[72px] w-[72px] shrink-0 overflow-hidden rounded-xl bg-zinc-100 dark:bg-zinc-800">
          {pic ? (
            <img src={pic} alt="" loading="lazy" draggable={false} className="h-full w-full object-cover object-top" />
          ) : (
            <TilePicture app={app} color={color} className="h-full w-full" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-[650] leading-5 text-zinc-900 dark:text-zinc-100">{title}</span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[13px] font-semibold leading-[18px]">
            <span data-guest-vote-yes="" className="inline-flex items-center gap-1 text-[color:var(--ghp-yes)]">
              <CheckIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {t('auth:guest.project.votedYes', { count: vote.yes })}
            </span>
            {vote.no > 0 ? (
              <span data-guest-vote-no="" className="text-[color:var(--ghp-no)]">{t('auth:guest.project.votedNo', { count: vote.no })}</span>
            ) : null}
          </span>
        </span>
        <ChevronRightIcon className="h-[18px] w-[18px] shrink-0 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * A Recently live row's second line: when it went live, then who said yes,
 * a small green check and muted words ("1h ago ✓ Approved by community").
 * Nothing about the yeses when none was counted (a first version).
 */
function LiveLine({ merged }: { merged: GuestMerged }) {
  const t = useMessages('auth');
  const approved = approvedId(merged.approved_by);
  if (!merged.merged_at && !approved) return null;
  const stamp = merged.merged_at ? agoStamp(merged.merged_at) : null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 text-[13px] leading-[18px] text-zinc-500 dark:text-zinc-400">
      {stamp ? <span title={stamp.title}>{stamp.text}</span> : null}
      {approved ? (
        <span data-guest-merged-approved={merged.approved_by || ''} className="inline-flex items-center gap-1">
          <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[color:var(--state-ok)]" aria-hidden="true" />
          {t(approved)}
        </span>
      ) : null}
    </div>
  );
}

/**
 * A change opened from Up for a vote: its title and summary, its before and
 * after with a slider between them, the tally, and Join to vote. The page's
 * chip goes back to the project.
 */
export function GuestChange({ vote, app, signedIn = false, onBack, onIntent }: {
  vote: GuestVote;
  app: GuestApp;
  signedIn?: boolean;
  onBack: () => void;
  onIntent: (i: GuestIntent) => void;
}) {
  const t = useMessages('auth');
  const title = vote.title || t('auth:guest.project.untitledChange');
  const before = vote.pictures?.before || null;
  const after = vote.pictures?.after || null;
  // Where the seam is, from the left: Before shows to its left, After to its right.
  const [seam, setSeam] = useState(50);
  return (
    <div data-guest-change={vote.id} className="flex flex-col gap-4">
      <button
        type="button"
        data-guest-change-back=""
        aria-label={t('auth:guest.project.change.back', { project: communityNameOf(app) })}
        className={BACK_CHIP}
        onClick={onBack}
      >
        <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
        {communityNameOf(app)}
      </button>
      <article className={cn(PEOPLE_CARD, 'flex flex-col gap-3 p-4 md:p-5')}>
        <SectionHeader className="p-0">{t('auth:guest.project.upForVote')}</SectionHeader>
        <div>
          <h2 className="text-[20px] font-bold leading-[26px] text-zinc-900 dark:text-zinc-100">{title}</h2>
          {vote.summary ? <p className="mt-1 text-[15px] leading-[21px] text-zinc-600 dark:text-zinc-300">{vote.summary}</p> : null}
        </div>
        {after ? (
          <div className="flex flex-col gap-2.5">
            <div data-guest-change-compare="" className="relative h-[min(62vh,520px)] overflow-hidden rounded-2xl bg-zinc-50 shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-800">
              <img src={after} alt={t('auth:guest.project.after')} draggable={false} className="absolute inset-0 h-full w-full object-contain" />
              {before ? (
                <>
                  <img
                    src={before}
                    alt={t('auth:guest.project.before')}
                    draggable={false}
                    className="absolute inset-0 h-full w-full object-contain"
                    style={{ clipPath: `inset(0 ${100 - seam}% 0 0)` }}
                  />
                  <span className="pointer-events-none absolute inset-y-0 w-0.5 bg-violet-600" style={{ insetInlineStart: `${seam}%` }} aria-hidden="true" />
                  <span className="absolute start-2.5 top-2.5 rounded-full bg-zinc-950/70 px-2 py-0.5 text-[11px] font-bold text-white">{t('auth:guest.project.before')}</span>
                </>
              ) : null}
              <span className="absolute end-2.5 top-2.5 rounded-full bg-zinc-950/70 px-2 py-0.5 text-[11px] font-bold text-white">{t('auth:guest.project.after')}</span>
            </div>
            {before ? (
              <label className="flex items-center gap-3 text-[13px] text-zinc-500 dark:text-zinc-400">
                <span aria-hidden="true">{t('auth:guest.project.before')}</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={seam}
                  data-guest-change-slider=""
                  aria-label={t('auth:guest.project.change.slider')}
                  className="h-11 min-w-0 flex-1 accent-violet-600"
                  onChange={(e) => setSeam(Number(e.currentTarget.value))}
                />
                <span aria-hidden="true">{t('auth:guest.project.after')}</span>
              </label>
            ) : null}
          </div>
        ) : null}
        <div className={cn('flex flex-wrap items-center gap-3 pt-3', 'shadow-[inset_0_1px_0_var(--app-sheet-line)]')}>
          <span className="min-w-0 flex-1 text-[15px] text-zinc-600 dark:text-zinc-300">
            {t('auth:guest.project.change.tally', { yes: vote.yes, no: vote.no })}
          </span>
          {signedIn ? (
            <span data-guest-vote-later="" className="text-[13px] font-semibold text-zinc-500 dark:text-zinc-400">{t('auth:guest.project.voteLater')}</span>
          ) : (
            <Button
              type="button"
              variant="pillAccent"
              size="none"
              ink="solid"
              data-guest-change-join=""
              className="h-11 px-5 text-[15px] font-bold"
              onClick={() => onIntent({ kind: 'vote', app, change: title })}
            >
              {t('auth:guest.project.change.joinToVote')}
            </Button>
          )}
        </div>
      </article>
    </div>
  );
}

/** The figures' card and cells, as Hearts and plays draws its own (../popularity/hearts-plays.tsx). */
const FIGURES = 'flex overflow-hidden rounded-[20px] bg-white shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900';
const FIGURE = 'flex min-w-0 flex-1 flex-col items-center gap-1 px-4 pb-3.5 pt-3';
const FIGURE_LINE = 'shadow-[inset_1px_0_0_var(--app-sheet-line)]';
const FIGURE_LABEL = 'text-center text-xs font-semibold leading-4 tracking-[0.02em] text-zinc-500 dark:text-zinc-400';
const FIGURE_NUMBER = 'text-[26px] font-bold leading-9 tracking-[-0.01em] tabular-nums text-zinc-900 dark:text-zinc-100';

/**
 * A template's two figures: how many communities started from it, and how
 * many times it and theirs were opened (played, for a game). The second is
 * left out while it is zero.
 */
export function TemplateFigures({ communities, plays, played }: { communities: number; plays: number; played: boolean }) {
  const t = useMessages('auth');
  return (
    <div data-template-figures="" className={FIGURES}>
      <div data-template-figure-communities={String(communities)} className={FIGURE}>
        <span className={FIGURE_LABEL}>{t('auth:guest.project.templateFigures.communities')}</span>
        <span className={FIGURE_NUMBER}>{communities.toLocaleString()}</span>
      </div>
      {plays ? (
        <div data-template-figure-plays={String(plays)} className={cn(FIGURE, FIGURE_LINE)}>
          <span className={FIGURE_LABEL}>
            {played ? t('auth:guest.project.templateFigures.plays') : t('auth:guest.project.templateFigures.opens')}
          </span>
          <span className={FIGURE_NUMBER}>{plays.toLocaleString()}</span>
        </div>
      ) : null}
    </div>
  );
}

/** What the signed-out project page is drawn from (also by ./guest-project-page.tsx). */
export interface GuestProjectProps {
  /** The project's card from the public directory. */
  app: GuestApp;
  /**
   * An account still on the waitlist is looking (landing.tsx): every public
   * app opens for it, signed in, and joining and voting wait until it is let
   * in. A member's "See what visitors see" is NOT this: it is a visitor's
   * page exactly (./visitor-view.tsx).
   */
  signedIn?: boolean;
  /** The landing's pill class. The card draws its own buttons now; kept so callers need not change. */
  primaryClass?: string;
  onIntent: (intent: GuestIntent) => void;
  /** Open the app in the page's own viewer; `from` is what was pressed (Open, or the card's picture), for the app to grow out of. */
  onOpenInside: (app: GuestApp, from?: HTMLElement | null) => void;
  onShare: (app: GuestApp) => void;
  /** The All communities chip: back to Home. */
  onAllCommunities?: () => void;
  /**
   * A member looking at it from the hub's ⋯ (./visitor-view.tsx): the page
   * is a visitor's in every way, and Open hands the app to `onOpenInside`.
   */
  preview?: boolean;
  /** The overview already read (the visitor view reads it to find the app). */
  initialOverview?: GuestOverview | null;
  /** Top contributors already read (tests); otherwise the card reads its own. */
  initialContributors?: GuestTopContributors | null;
  /**
   * The public directory, for the page's last row, "More open apps on
   * Homeroom" (./guest-project-page.tsx hands it the landing's). Without it
   * the row is not drawn ("See what visitors see" has no directory).
   */
  others?: GuestApp[] | null;
}

/**
 * The other projects the page's last row names: the busiest this week first,
 * then the most joined, in the directory's order between equals. Pure.
 */
export function moreApps(apps: readonly GuestApp[] | null | undefined, slug: string, n = MORE_APPS): GuestApp[] {
  return (apps || [])
    .filter((a) => a.slug !== slug)
    .map((app, i) => ({ app, i }))
    .sort((a, b) => (b.app.active_users || 0) - (a.app.active_users || 0)
      || (b.app.member_count || 0) - (a.app.member_count || 0) || a.i - b.i)
    .slice(0, n)
    .map((x) => x.app);
}

export function GuestProject({ app, onIntent, onOpenInside, onShare, onAllCommunities, signedIn = false, preview = false, initialOverview = null, initialContributors = null, others = null }: GuestProjectProps) {
  const t = useMessages('auth');
  const color = useCommunityColor({ color: app.icon_color, iconUrl: app.icon_url, iconEmoji: app.icon_emoji, key: app.slug });
  const [overview, setOverview] = useState<GuestOverview | null>(initialOverview);
  const [loaded, setLoaded] = useState(!!initialOverview);
  // The change opened from Up for a vote, and whether each list is open in full.
  const [opened, setOpened] = useState<number | null>(null);
  const [allVotes, setAllVotes] = useState(false);
  const [allLive, setAllLive] = useState(false);

  useEffect(() => {
    let live = true;
    setOpened(null);
    setAllVotes(false);
    setAllLive(false);
    if (initialOverview && initialOverview.app.slug === app.slug) {
      setOverview(initialOverview);
      setLoaded(true);
      return () => { live = false; };
    }
    setOverview(null);
    setLoaded(false);
    void fetchOverview(app.slug).then((o) => {
      if (!live) return;
      setOverview(o);
      setLoaded(true);
    });
    return () => { live = false; };
  }, [app.slug, initialOverview]);

  // Whether the signed-in reader gave it a heart: undefined while asked.
  const [mine, setMine] = useState<HeartState | null | undefined>(undefined);
  useEffect(() => {
    if (!signedIn) return undefined;
    let live = true;
    setMine(undefined);
    void readHeart(app.slug).then((state) => { if (live) setMine(state); });
    return () => { live = false; };
  }, [app.slug, signedIn]);

  // A change opened, or closed again, starts at the top of the page.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.getElementById('auth-landing-scroll')?.scrollTo?.(0, 0);
    document.querySelector('[data-visitor-view-scroll]')?.scrollTo?.(0, 0);
  }, [opened]);

  const canTry = signedIn || canTryHere(app, inHomeroomApp());
  // A TEMPLATE (the header): the overview's own word once it has come, the
  // directory's until then. An app that is not one reads false and zero.
  const template = isTemplate(overview?.app ?? app);
  const suggested = readSuggested(overview?.goes_well_with);
  const communities = templateCommunities(overview?.app ?? app);
  const acrossPlays = templatePlays(overview?.app ?? app);

  const now = Date.now();
  const votes = overview?.votes || [];
  const voteCount = Math.max(overview?.app.open_votes ?? app.open_votes ?? 0, votes.length);
  const merged = overview?.merged || [];
  const month = Math.max(0, Number(overview?.activity?.merged_month) || 0);
  // The week's count only from its minimum (guest-data MIN_ACTIVE): a small
  // one reads as a project nobody uses, so it says nothing.
  const activeWeek = Number(overview?.activity?.active_week) || 0;
  const active = activeWeek >= MIN_ACTIVE ? activeWeek : 0;
  // How many people built it: the directory's count, the one Featured's card
  // says (../communities/card.tsx), and the overview's once it has answered.
  const collaborators = Math.max(0, Number(overview?.app.builders ?? buildersOf(app)) || 0);
  const openVote = opened == null ? null : votes.find((v) => v.id === opened) || null;
  // HEARTS AND PLAYS (../popularity/). The counts are the directory's, and
  // the overview's once it has answered. A visitor has no heart of their
  // own; for somebody signed in the page asks whether they gave one, and a
  // read that fails is drawn as not given rather than as no panel.
  const plays = overview?.app.plays ?? app.plays ?? 0;
  const hearts = overview?.app.hearts ?? app.hearts ?? 0;
  const heart = useHeart({
    slug: app.slug,
    initial: !signedIn ? { hearted: false, hearts } : mine === undefined ? null : mine || { hearted: false, hearts },
    signedIn,
    onSignIn: () => onIntent({ kind: 'heart', app }),
  });

  const votesShown = allVotes ? votes : votes.slice(0, VOTES_SHOWN);
  const votesMore = Math.max(0, voteCount - votesShown.length);
  const liveShown = allLive ? merged : merged.slice(0, LIVE_SHOWN);
  const liveMore = Math.max(0, month - liveShown.filter((m) => thisMonth(m, now)).length);

  if (openVote) {
    return (
      <div data-guest-project={app.slug} data-guest-h-project="" className="mx-auto flex w-full max-w-3xl flex-col px-4 pb-10 pt-4" style={{ '--ghp-color': color } as CSSProperties}>
        <GuestChange vote={openVote} app={app} signedIn={signedIn} onBack={() => setOpened(null)} onIntent={onIntent} />
      </div>
    );
  }

  const openLabel = t('auth:guest.project.openNamed', { project: app.name });
  // The strip's pairs, for this project: the overview's card where it has
  // come (the one read by slug), else the directory's.
  const how = howPoints(overview?.app ?? app);
  // Whether Open keeps the app inside Homeroom (TryLink): then the picture does too.
  const openInside = signedIn || preview || app.guest_ready === true;
  // THE PICTURE DOES WHAT THE FIRST BUTTON SAYS (27 Nov 2026). Open where the
  // app can be tried: in the page's viewer, growing out of the picture, or
  // at the app's own address where Open's link goes there. Where the app
  // needs an account it asks to sign up for it, as "Sign up to open" does.
  const openFromPicture = (from: HTMLElement) => {
    if (!canTry) { onIntent({ kind: 'use', app }); return; }
    if (openInside || app.requires_login === false) { onOpenInside(app, from); return; }
    if (app.url && typeof window !== 'undefined') window.location.assign(app.url);
  };
  // THE BANNER'S BUTTONS (Round 2, 15 Dec 2026; Open first, 18 Dec 2026).
  // Where a visitor can open the app, Open app is the page's main action,
  // the sun pill, first: trying it is what a visitor came for, and the
  // picture above does the same. Join is the white one beside it. Where the
  // app needs an account there is nothing to open yet: Join stays the sun
  // pill and the second button says so ("Sign up to open") over the line
  // that explains it. The ⋯ holds Share and Use as template. An account
  // still waiting cannot join yet: Open is its main action, and Share
  // stands alone (it cannot make a project of its own either).
  const useAsTemplate = () => onIntent({ kind: 'template', app });
  const join = signedIn ? null : (
    <button type="button" data-guest-join-project="" className={canTry ? CARD_SECOND_BTN : CARD_MAIN_BTN} onClick={() => onIntent({ kind: 'join', app })}>
      <PlusIcon className="h-4 w-4" strokeWidth="2.4" aria-hidden="true" />
      {t('auth:guest.project.join')}
    </button>
  );
  // Where the app has no view for somebody with no account: the white pill
  // that opens the sign-up, on either set of buttons.
  const signUpToOpen = (
    <button type="button" data-guest-use="" className={CARD_SECOND_BTN} onClick={() => onIntent({ kind: 'use', app })}>
      <span className="truncate">{t('auth:guest.project.signUpToOpen')}</span>
    </button>
  );
  // A TEMPLATE'S BUTTONS: Use as template is what its page is for, so it is
  // the sun pill; Try it, the demo, is the white one beside it (or Sign up to
  // open, where the demo needs an account); Join keeps its place in the ⋯.
  const templateActions = (
    <>
      {/* The banner's own sticker pill (app.css .apb-btn), through the primitive. */}
      <Button type="button" variant="unstyled" size="none" ink="none" data-guest-template-main="" className={CARD_MAIN_BTN} onClick={useAsTemplate}>
        <span className="truncate">{t('auth:guest.project.useAsTemplate')}</span>
      </Button>
      {canTry ? (
        <TryLink app={app} inside={openInside} onOpenInside={onOpenInside} className={CARD_SECOND_BTN}>
          <span className="truncate">{t('auth:guest.project.tryIt')}</span>
        </TryLink>
      ) : signUpToOpen}
      <BannerMore
        label={t('auth:guest.project.more')}
        items={[
          { key: 'share', icon: <ShareIcon aria-hidden="true" />, label: t('auth:guest.project.share'), onSelect: () => onShare(app) },
          { key: 'join', icon: <PlusIcon aria-hidden="true" />, label: t('auth:guest.project.join'), onSelect: () => onIntent({ kind: 'join', app }) },
        ]}
      />
    </>
  );
  const actions = template && !signedIn ? templateActions : (
    <>
      {canTry ? (
        <>
          <TryLink app={app} inside={openInside} onOpenInside={onOpenInside} className={CARD_MAIN_BTN}>
            <span className="truncate">{signedIn ? openLabel : t('auth:guest.project.openApp')}</span>
          </TryLink>
          {join}
        </>
      ) : (
        <>
          {join}
          {signUpToOpen}
        </>
      )}
      {signedIn ? (
        <button
          type="button"
          data-guest-share=""
          aria-label={t('auth:guest.project.share')}
          className={CARD_ROUND_BTN}
          onClick={() => onShare(app)}
        >
          <ShareIcon className="h-5 w-5" aria-hidden="true" />
        </button>
      ) : (
        <BannerMore
          label={t('auth:guest.project.more')}
          items={[
            { key: 'share', icon: <ShareIcon aria-hidden="true" />, label: t('auth:guest.project.share'), onSelect: () => onShare(app) },
            { key: 'template', icon: <AppWindowIcon aria-hidden="true" />, label: t('auth:guest.project.useAsTemplate'), onSelect: useAsTemplate },
          ]}
        />
      )}
    </>
  );
  // Who is around, over the buttons: a few drawn faces (pictures, not the
  // people: ../communities/card.tsx crewFaces), how many built it and how
  // many were active this week, numbers only. The week's count shows from
  // its minimum (guest-data MIN_ACTIVE), where a small one reads as a project
  // nobody uses. Two whole messages on one line, a dot between.
  const faces = crewFaces(app.slug, collaborators);
  // A template says how many communities use it where another page says
  // who was active this week.
  const people = collaborators || active || communities ? (
    <BannerPeople
      data-guest-people=""
      faces={faces.length ? (
        <span className="apb-faces" aria-hidden="true">
          {faces.map((f) => <img key={f} src={`/brand/groups/avatar-${f}.webp`} alt="" width={30} height={30} decoding="async" draggable={false} />)}
        </span>
      ) : null}
    >
      {collaborators ? (
        <span data-guest-people-collaborators="">
          <RichMessage id="auth:guest.project.people.collaborators" values={{ count: collaborators }} components={[<b />]} />
        </span>
      ) : null}
      {collaborators && (communities || active) ? <span aria-hidden="true"> · </span> : null}
      {communities ? (
        <span data-guest-people-communities="">
          <RichMessage id="auth:guest.project.people.communities" values={{ count: communities }} components={[<b />]} />
        </span>
      ) : active ? (
        <span data-guest-people-active="">
          <RichMessage id="auth:guest.project.people.active" values={{ count: active }} components={[<b />]} />
        </span>
      ) : null}
    </BannerPeople>
  ) : null;
  const note = canTry ? null : (
    <p data-guest-needs-account="" className="apb-note">
      {playsIt(app)
        ? t('auth:guest.project.needsAccountPlay', { project: app.name })
        : t('auth:guest.project.needsAccountUse', { project: app.name })}
    </p>
  );
  const more = moreApps(others, app.slug);
  // HOW THIS TEMPLATE WORKS: the strip's three pairs for a template. The
  // first names the template's own choices, as the template wrote them: its
  // first three "and more" where it has more, all of them where it has
  // fewer, and plain words where the overview carries none.
  const pickNames = template ? templatePickNames(overview?.app.template_block) : [];
  const pickSub = pickNames.length > 3
    ? t('auth:guest.project.templateHow.pick.subNamed', { first: pickNames[0], second: pickNames[1], third: pickNames[2] })
    : pickNames.length ? listText(pickNames) : t('auth:guest.project.templateHow.pick.sub');
  const howRows = template ? [
    { key: 'run', Icon: UserGroupIcon, title: t('auth:guest.project.templateHow.pick.title'), sub: pickSub },
    { key: 'change', Icon: LightBulbIcon, title: t('auth:guest.project.templateHow.ask.title'), sub: t('auth:guest.project.templateHow.ask.sub') },
    { key: 'votes', Icon: CheckIcon, title: t('auth:guest.project.templateHow.updates.title'), sub: t('auth:guest.project.templateHow.updates.sub') },
  ] : [
    { key: 'run', Icon: UserGroupIcon, title: t(how.run.title), sub: t(how.run.sub) },
    { key: 'change', Icon: LightBulbIcon, title: t(how.change.title), sub: t(how.change.sub) },
    { key: 'votes', Icon: CheckIcon, title: t(how.votes.title), sub: t(how.votes.sub) },
  ];

  return (
    <div data-guest-project={app.slug} data-guest-h-project="" className="mx-auto flex w-full flex-col px-4 pb-10 pt-4" style={{ '--ghp-color': color } as CSSProperties}>
      <button
        type="button"
        data-guest-all-communities=""
        className={cn(BACK_CHIP, 'mb-3.5')}
        onClick={() => onAllCommunities?.()}
      >
        <ChevronLeftIcon className="h-4 w-4" aria-hidden="true" />
        {t('auth:guest.project.allCommunities')}
      </button>

      <ProjectCard
        place="guest"
        app={app}
        cover={app}
        color={color}
        description={app.description}
        actions={actions}
        people={people}
        note={note}
        onOpenPicture={openFromPicture}
        openPictureLabel={template ? t('auth:guest.project.card.openDemo') : undefined}
        pictureTag={template ? <TemplateTag className="" /> : null}
        data-guest-project-band=""
        data-guest-project-template={template ? '' : undefined}
      />

      {/* HOW THIS APP WORKS (Round 2): one strip under the banner, for a
          visitor only, saying whose it is in three short pairs. A member's
          hub does not carry it: they are in it. Where each part sits is
          app.css's, by the strip's own width (the menu beside the page takes
          a third of a laptop's window): the heading over an even row of
          three where the longest line fits a third of it, the heading
          beside the three in a column narrower still, and one under another
          on a phone. No pair is left alone on a row, and no line is squeezed
          into two. The second and third pairs are this project's own
          (./guest-data.ts howPoints): who can change it follows who may take
          part, and what makes a change live follows its approval rule. */}
      <section data-guest-how="" className={cn(PEOPLE_CARD, 'mt-4 px-5 py-4 md:mt-5')}>
        <div data-guest-how-parts="">
          <div data-guest-how-head="" className="flex min-w-0 flex-col">
            <span data-ghp-cap="">{template ? t('auth:guest.project.templateHow.label') : t('auth:guest.project.how.label')}</span>
            <h2 data-ghp-serif="" className="text-[22px] leading-[1.15]">{template ? t('auth:guest.project.templateHow.title') : t('auth:guest.project.how.title')}</h2>
          </div>
          {howRows.map(({ key, Icon, title, sub }) => (
            <div key={key} data-guest-how-point={key} className="flex min-w-0 items-center gap-2.5">
              <span data-ghp-tag={key} className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px]" aria-hidden="true">
                <Icon className="h-[17px] w-[17px]" />
              </span>
              <div className="min-w-0">
                <b className="block text-[15px] font-semibold leading-5">{title}</b>
                <span data-ghp-mut="" className="block text-[13px] leading-[18px]">{sub}</span>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* TWO COLUMNS FROM 768px (f-so2, 26 Nov 2026; from 1024px until
          27 Nov): as the member's hub, a side column of the join card, Up
          for a vote, Recently live and Top contributors, and the project's
          Discussion beside it. The column is 300px up to 1024px, where the
          Discussion still gets 416px of a 768px window (more than a phone
          gives it, and 768px is where it stops being the phone's preview),
          and 340px from there. Narrower, one column: on a phone (f-so3) the
          Discussion's card comes after Up for a vote, the side column's
          parts placed around it by `order` (the column is `contents`). */}
      <div data-guest-cols="" className="flex flex-col md:mt-8 md:grid md:grid-cols-[300px_minmax(0,1fr)] md:items-start md:gap-5 lg:grid-cols-[340px_minmax(0,1fr)] lg:gap-6">
      <div data-guest-side="" className="contents md:flex md:min-w-0 md:flex-col md:[&>*:first-child]:mt-0">
      {/* Hearts and plays lead the column, above the join card (owner, 27 Nov
          2026): what a visitor reads first is how much it is played and liked. */}
      {template && communities ? (
        // A TEMPLATE'S FIGURES stand where hearts and plays do: how many
        // communities started from it, and their opens with its own.
        <div data-guest-template-figures="" className={cn(SECTION, 'order-1 md:order-none')}>
          <TemplateFigures communities={communities} plays={acrossPlays} played={playsIt(app)} />
        </div>
      ) : heart.state ? (
        <div data-guest-popularity="" className={cn(SECTION, 'order-1 md:order-none')}>
          <HeartsPlays
            name={app.name}
            played={playsIt(app)}
            plays={plays}
            heart={heart.state}
            busy={heart.busy}
            onHeart={heart.toggle}
          />
        </div>
      ) : null}
      {/* WHAT GOES WELL WITH A TEMPLATE: ticked here, made with it. */}
      {template && !signedIn && suggested.length ? (
        <div className={cn(SECTION, 'order-1 md:order-none')}>
          <GoesWellPick template={app.slug} name={app.name} suggested={suggested} className={cn(PEOPLE_CARD, 'px-5 pb-2 pt-4')} />
        </div>
      ) : null}
      {/* HELP BUILD IT (Round 2): the page's second ask, in the side
          column: what joining lets you do, and one sun button. It was "Made
          by the people who play it." over how many changes went live this
          month, which the strip above and Recently live below now say. */}
      <section data-guest-made="" className={cn(SECTION, 'order-1 md:order-none')}>
        <div className={cn(PEOPLE_CARD, 'flex flex-col gap-2.5 p-5')}>
          <div className="min-w-0 flex-1">
            <h2 className="text-[17px] font-bold leading-6 text-zinc-900 dark:text-zinc-100">
              {t('auth:guest.project.helpBuild.title')}
            </h2>
            <p className="mt-1 text-[15px] leading-[21px] text-zinc-600 dark:text-zinc-300">
              {template ? t('auth:guest.project.helpBuild.subTemplate') : t('auth:guest.project.helpBuild.sub')}
            </p>
          </div>
          {signedIn ? (
            <p className="text-[13px] font-semibold text-zinc-500 dark:text-zinc-400">{t('auth:guest.project.joinLater')}</p>
          ) : (
            <Button
              type="button"
              variant="pillAccent"
              size="none"
              ink="solid"
              data-guest-made-join=""
              className="mt-1 h-[52px] w-full shrink-0 px-6 text-[16px] font-semibold"
              onClick={() => onIntent({ kind: 'join', app })}
            >
              {t('auth:guest.project.helpBuild.signUp')}
            </Button>
          )}
        </div>
      </section>

      {votes.length ? (
        <section data-guest-votes="" className={cn(SECTION, 'order-2 md:order-none')}>
          <div className="flex items-center justify-between gap-2 px-1 pb-2">
            <SectionHeader className="p-0">{t('auth:guest.project.upForVoteCount', { count: voteCount })}</SectionHeader>
            {!allVotes && votes.length > VOTES_SHOWN ? (
              <button type="button" data-guest-votes-all="" data-ghp-link="" className="un-touch-target text-[15px] font-semibold text-violet-700 dark:text-violet-300" onClick={() => setAllVotes(true)}>
                {t('auth:guest.project.seeAllCount', { count: voteCount })}
              </button>
            ) : null}
          </div>
          <div className={cn(PEOPLE_CARD, 'overflow-hidden')}>
            {votesShown.map((v, i) => (
              <VoteRow
                key={v.id}
                vote={v}
                app={app}
                color={color}
                last={i === votesShown.length - 1 && !votesMore}
                onOpen={() => setOpened(v.id)}
              />
            ))}
            {votesMore ? (
              allVotes || votes.length <= VOTES_SHOWN ? (
                <div data-guest-votes-more="" className={MORE_ROW}>
                  <span data-ghp-more-pill="" className={MORE_PILL}>{t('auth:guest.project.morePill', { count: votesMore })}</span>
                  <span className="flex-1 text-[15px] font-semibold text-zinc-700 dark:text-zinc-300">{t('auth:guest.project.moreVotes', { count: votesMore })}</span>
                </div>
              ) : (
                <button type="button" data-guest-votes-more="" className={MORE_ROW} onClick={() => setAllVotes(true)}>
                  <span data-ghp-more-pill="" className={MORE_PILL}>{t('auth:guest.project.morePill', { count: votesMore })}</span>
                  <span className="flex-1 text-[15px] font-semibold text-violet-700 dark:text-violet-300">{t('auth:guest.project.moreVotes', { count: votesMore })}</span>
                  <ChevronRightIcon className="h-[18px] w-[18px] text-violet-700 dark:text-violet-300" aria-hidden="true" />
                </button>
              )
            ) : null}
          </div>
        </section>
      ) : null}

      {merged.length ? (
        <section data-guest-live="" className={cn(SECTION, 'order-4 md:order-none')}>
          <div className="flex items-center justify-between gap-2 px-1 pb-2">
            <SectionHeader className="p-0">{t('auth:guest.project.recentlyLive')}</SectionHeader>
            {!allLive && merged.length > LIVE_SHOWN ? (
              <button type="button" data-guest-live-all="" data-ghp-link="" className="un-touch-target text-[15px] font-semibold text-violet-700 dark:text-violet-300" onClick={() => setAllLive(true)}>
                {t('auth:guest.project.seeAll')}
              </button>
            ) : null}
          </div>
          <div className={cn(PEOPLE_CARD, 'overflow-hidden')}>
            {liveShown.map((m, i) => (
              <div key={m.id} data-guest-merged={m.id} className={cn('flex min-h-[64px] items-center gap-3 px-3.5 py-3', i < liveShown.length - 1 || liveMore ? ROW_LINE : '')}>
                <span className="h-10 w-16 shrink-0 overflow-hidden rounded-lg bg-zinc-100 dark:bg-zinc-800">
                  {m.picture ? (
                    <img src={m.picture} alt="" loading="lazy" draggable={false} className="h-full w-full object-cover object-top" />
                  ) : (
                    <TilePicture app={app} color={color} className="h-full w-full" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-[650] leading-5 text-zinc-900 dark:text-zinc-100">{m.title || t('auth:guest.project.untitledChange')}</div>
                  <LiveLine merged={m} />
                </div>
              </div>
            ))}
            {liveMore ? (
              !allLive && merged.length > LIVE_SHOWN ? (
                <button type="button" data-guest-live-more="" className={MORE_ROW} onClick={() => setAllLive(true)}>
                  <span data-ghp-more-pill="" className={MORE_PILL}>{t('auth:guest.project.morePill', { count: liveMore })}</span>
                  <span className="flex-1 text-[15px] font-semibold text-violet-700 dark:text-violet-300">{t('auth:guest.project.moreLive', { count: liveMore })}</span>
                  <ChevronRightIcon className="h-[18px] w-[18px] text-violet-700 dark:text-violet-300" aria-hidden="true" />
                </button>
              ) : (
                <div data-guest-live-more="" className={MORE_ROW}>
                  <span data-ghp-more-pill="" className={MORE_PILL}>{t('auth:guest.project.morePill', { count: liveMore })}</span>
                  <span className="flex-1 text-[15px] font-semibold text-zinc-700 dark:text-zinc-300">{t('auth:guest.project.moreLive', { count: liveMore })}</span>
                </div>
              )
            ) : null}
          </div>
        </section>
      ) : null}

      <div data-guest-side-contributors="" className="order-5 md:order-none">
        <GuestContributors slug={app.slug} initial={initialContributors} className={SECTION} />
      </div>
      </div>

      {/* The project's Discussion, read only: its posts and their replies,
          and "Start a post…" asking the visitor to sign in
          (./guest-discussion.tsx). A preview on a phone, whole from 768px. */}
      <div data-guest-talk="" className={cn(SECTION, 'order-3 min-w-0 md:order-none md:mt-0')}>
        <GuestDiscussion app={app} onSignIn={() => onIntent({ kind: 'chat', app })} />
      </div>
      </div>

      {!loaded ? <p className="mt-8 px-1 text-[15px] text-zinc-500 dark:text-zinc-400">{t('auth:guest.project.loading')}</p> : null}

      {/* WANT ONE FOR YOUR OWN GROUP? (Round 2): the project as a template,
          the same act as the ⋯'s row. Not for an account still waiting,
          which cannot make a project yet. Not on a template's own page,
          whose banner leads with that button. */}
      {signedIn || template ? null : (
        <section data-guest-template="" className="mt-8 flex flex-wrap items-center gap-[18px] rounded-[22px] px-6 py-[22px] md:mt-9">
          <span data-ghp-template-tile="" className="grid h-12 w-12 shrink-0 place-items-center rounded-[14px]" aria-hidden="true">
            <AppWindowIcon className="h-[22px] w-[22px]" />
          </span>
          <div className="flex min-w-0 flex-[1_1_340px] flex-col gap-[3px]">
            <h2 data-ghp-serif="" className="text-[22px] leading-[1.2]">{t('auth:guest.project.template.title')}</h2>
            <p data-ghp-mut="" className="text-[14.5px] leading-[21px]">
              {playsIt(app)
                ? t('auth:guest.project.template.bodyGame', { project: app.name })
                : t('auth:guest.project.template.body', { project: app.name })}
            </p>
          </div>
          <button type="button" data-guest-template-use="" className="apb-btn apb-btn-white apb-btn-sm shrink-0" onClick={useAsTemplate}>
            <AppWindowIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
            {t('auth:guest.project.useAsTemplate')}
          </button>
        </section>
      )}

      {/* MORE OPEN APPS ON HOMEROOM (Round 2): three other projects from the
          directory, and the way back to all of them. */}
      {more.length ? (
        <section data-guest-more-apps="" className="mt-8 flex flex-col gap-3 md:mt-9">
          <div className="flex items-baseline justify-between gap-3 px-1">
            <h2 data-ghp-cap="">{t('auth:guest.project.moreApps.label')}</h2>
            <button type="button" data-guest-more-apps-all="" className="un-touch-target text-[13.5px] font-semibold" onClick={() => onAllCommunities?.()}>
              {t('auth:guest.project.moreApps.exploreAll')}
            </button>
          </div>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(220px,100%),1fr))] gap-3">
            {more.map((other) => (
              <ProjectLink key={other.slug} slug={other.slug} data-guest-more-app={other.slug} className={cn(PEOPLE_CARD, 'flex min-w-0 items-center gap-3 p-3')}>
                <GuestIcon app={other} size="md" />
                <span className="flex min-w-0 flex-col">
                  <b className="truncate text-[14.5px] font-semibold leading-5">{other.name}</b>
                  {(other.member_count || 0) > 0 ? (
                    <span data-ghp-mut="" className="text-[12.5px] leading-[17px]">{t('auth:guest.project.moreApps.members', { count: other.member_count || 0 })}</span>
                  ) : null}
                </span>
              </ProjectLink>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
