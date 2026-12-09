
/**
 * The Dev board's frame, converted from the `innerHTML` template that used to
 * live in `AppView.renderDevView()`'s card-list branch (#1084 chunk G).
 *
 * ── What React owns here, and what it deliberately does not ────────────
 *
 * Exactly the split chunk F established: React owns the FRAME plus the one
 * piece of state that genuinely changes hands (the view mode), and every deep
 * subtree that a `public/js/**` module writes into stays that module's host.
 * Nothing below is a redesign — every element, id, class string, `data-*`
 * attribute and `hidden` semantic is the one the template emitted.
 *
 * React-owned, and now stateful:
 *   * the header bar — the "+" button and its dropdown, including every
 *     `data-plus` row and the two `data-plus-group` headings. The Feed/Kanban
 *     tab strip is NOT here any more: the Board's two layouts are a choice
 *     under the Improve panel's Board row (both retired, #2718 review), because
 *     a strip whose first tab restated the destination the header chip had
 *     just named was navigation drawn twice;
 *   * `#dev-forum-scroll` and, on the kanban only, the General-discussion
 *     card. See ./discussion-store.ts for why the board carries it and why the
 *     Feed draws the same fact as an activity row instead.
 *
 * Legacy-owned hosts, rendered by React but never reconciled into:
 *   * `#dev-body` — `AppView._repaintDevBody()` replaces its `innerHTML` on
 *     every tab switch and feed reload, so its initial content is a CONSTANT
 *     `dangerouslySetInnerHTML` OBJECT (`DEV_BODY_INITIAL`). React writes it
 *     once at mount and, because the object's identity never changes, never
 *     looks inside again. The identity is what matters: React 19 diffs host
 *     props by reference and re-assigns `innerHTML` whenever the `{__html}`
 *     wrapper is a new object, even for an identical string — an inline
 *     literal here made every tab click wipe the module's paint back to
 *     "Loading…". Rendering `#dev-feed` as a JSX child instead would make
 *     every view-mode re-render reconcile against nodes the module has since
 *     replaced.
 *   * `#dc-secrets-state` —
 *     a leaf the module writes text or `innerHTML` into. It is safe because
 *     React renders its
 *     `className` as a CONSTANT prop: React
 *     only writes an attribute when the prop CHANGES, so a re-render of this
 *     component does not clobber a class or a string the module has since
 *     written. That is the same rule the dialog islands run under — see the
 *     header of ../../lib/legacy-dom.ts.
 *
 * ── Why the wiring stays in app-view.js ────────────────────────────────
 *
 * `_wirePlusMenu`, `_wireViewToggle`'s companion behaviour, `_attrInit`,
 * `_cardMenuInit`, `PlatformUI.pullToRefresh` and the delegated `#dev-body`
 * click/keydown handlers all attach LISTENERS and toggle `hidden` — the two
 * mutations the migration explicitly sanctions on React-rendered nodes. Moving
 * them would be a rewrite, and this chunk is a conversion. The one exception is
 * `_updateViewToggleUI()`, which assigned `btn.className` outright; that is
 * retired in favour of ./view-mode-store.ts.
 *
 * The frame is mounted by an interim root (../../lib/interim-root.ts) rather
 * than by `<Shell/>`, because `#app-content` ships empty and this surface only
 * exists on the Dev route. Chunk H (#1085) folds it into the main tree.
 */

import { useEffect, useRef, useState } from 'react';

import type { ReactNode } from 'react';

import {
  AppWindowIcon, ChatIcon, ChevronRightIcon, GitHubIcon, KeyIcon,
  PencilSquareIcon, UserGroupIcon,
} from '@/components/ui/icons';

import { Alert } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { StateTag } from '@/components/ui/state-tag';

import { DevActionsRow } from './actions-row';
import { useMessages } from '../../lib/i18n/react';
import { useStoreState } from '../../lib/use-store-state';
import { useDevViewMode } from './view-mode-store';
import { discussionStore, type DiscussionState } from './discussion-store';
import { skeletonKanbanHtml, skeletonListHtml } from './card/skeleton';
import { isChannelPlace } from './workshop/places';
import {
  mainPauseAction, mainPauseShown, mainPauseStore, mainPauseTag, mainPauseText, type MainPauseState,
} from './main-pause-store';
import { releaseStallStore, releaseStallView, type ReleaseStallState } from './release-stall-store';
import { codePauseStore, type CodePauseState } from './code-pause-store';

/** `AppView.DEV_CARD_CLS`, unchanged. Passed in so there is one source of truth. */
export interface DevBoardFrameProps {
  illustrationApp?: any;
  canManageIllustration?: boolean;
  /** `AppView.appData?.self_hosted` — gates the "Dev" caption and several rows. */
  selfHosted: boolean;
  /** `AppView.readOnly`. */
  readOnly: boolean;
  /** `AppView.appData?.can_collaborate` — gates the Import-from-PR row. */
  canCollaborate: boolean;
  /** `AppView._plusMenuShowsMembers()` — the full predicate stays in the module. */
  showsMembers: boolean;
  /** `AppView.DEV_CARD_CLS`. */
  cardCls: string;
  /** `AppView.DEV_CARD_HOVER_CLS`. */
  cardHoverCls: string;
}


/**
 * `#dev-body`'s initial content, as a constant string — see the header.
 *
 * A SKELETON, not the word "Loading…". The report this answers was that
 * content "loads without you realising it's loading": eleven characters of
 * `text-xs` grey in the top-left of an empty screen is not a state anybody
 * reads, and the eye takes the blank area for an empty board rather than a
 * pending one.
 *
 * TWO constants, one per mode, CHOSEN ONCE PER MOUNT — see `useBodyInitial`
 * below. It was one constant on the argument that "card-shaped rows are a
 * fair first frame for either mode", and they are not: a cold load of
 * `/app/<slug>/board` painted this single column and then became four columns
 * when <DevKanban/> mounted. A skeleton exists to predict the shape of what is
 * coming, so predicting the wrong one is the one thing it must not do.
 *
 * What made this look unavoidable is real and is handled a different way: the
 * prop's identity has to stay stable, because React 19 assigns `innerHTML`
 * whenever the object differs and would rewrite `#dev-body` out from under
 * whatever `_repaintDevBody` had just painted there. So these stay
 * module-scope constants — the same bytes on every render — and the CHOICE
 * between them is frozen at mount rather than followed live. A view toggle
 * does not re-pick: by then the real board owns the node.
 *
 * The list form is the Workshop's (`#dev-workshop`, features/dev-board/
 * workshop/workshop.tsx), which replaced the Activity feed as the Dev
 * screen's lander; the kanban Done column renders its own completed rows.
 */
// FOUR rows, the count workshop.tsx's own loading state draws a moment later
// (`<CardSkeleton n={4}>`): the hand-off between the two is then invisible,
// where three becoming four read as the page jumping on the way in (#2880).
const DEV_BODY_WORKSHOP_INITIAL = { __html: '<div id="dev-workshop">' + skeletonListHtml(4) + '</div>' };
const DEV_BODY_KANBAN_INITIAL = { __html: skeletonKanbanHtml() };
// THE HUB AND A CHANNEL OPEN ON AN EMPTY HOST (polish board #3, #19): their
// own loading state is not the card list (workshop.tsx draws the hub's shape,
// and a channel its room's "Loading messages…", under the page's bar), so the
// card list first was a second, different loading state in front of theirs.
const DEV_BODY_PLACE_INITIAL = { __html: '<div id="dev-workshop"></div>' };

/**
 * Whether the page opens on a place that draws its own loading shape: the
 * Hub and a channel. (The Workshop place is its list, `all`, which opens on
 * the card list; its old front page, which drew its own parts, went on 9 Dec
 * 2026.)
 */
function opensOnOwnShape(): boolean {
  try {
    const tab = (window as any).AppView?._workshopTab?.();
    return tab === 'status' || isChannelPlace(tab);
  } catch {
    return false;
  }
}

/**
 * Which of the two this mount opens with, decided ONCE.
 *
 * The mode is known by now: `restoreFromHash` applies `boardView` BEFORE it
 * dispatches, precisely so "a cold entry paints the right layout on the
 * board's first frame" — this is the frame that note is about.
 *
 * A ref rather than the live `useDevViewMode()` value, because the object
 * identity is the contract: re-reading it would hand React a different object
 * the moment somebody toggled the view, and React would assign `innerHTML`
 * over the real board.
 */
function useBodyInitial(): { __html: string } {
  const mode = useDevViewMode();
  const chosen = useRef<{ __html: string } | null>(null);
  if (!chosen.current) {
    chosen.current = mode === 'kanban' ? DEV_BODY_KANBAN_INITIAL
      : opensOnOwnShape() ? DEV_BODY_PLACE_INITIAL : DEV_BODY_WORKSHOP_INITIAL;
  }
  return chosen.current;
}

/**
 * The General-discussion card — the kanban's door to the app's general chat.
 *
 * ── Why it is here and only on the kanban ──────────────────────────────
 *
 * The card shipped, was retired when Activity became a first-class hash for
 * the general chat, and is back because Activity stopped meaning the general
 * chat: the board's recency stream took the name, and the screen it displaced
 * was left reachable only from a notification.
 *
 * It draws on the KANBAN only. The Workshop draws the same fact as one of its
 * own rows (`AppView._discussionCardModel`), in its own place between the
 * strips and the themes, so a second copy above the host would be the
 * discussion twice. The kanban is a prioritised worklist with no such slot,
 * so there the card is chrome above the columns — which is exactly what it
 * always was.
 *
 * ── An anchor ──────────────────────────────────────────────────────────
 *
 * `#app/<slug>/dev/chat` is a real address, so cmd/ctrl-click and "open in new
 * tab" work on it — the rule tests/nav-new-tab.test.js pins across the shell,
 * and the reason the card it replaces (a `<button>` with a delegated handler)
 * is not simply restored as it was.
 *
 * `href: null` — no app open — renders nothing rather than a dead card.
 */
function DiscussionCard({ cardCls, cardHoverCls }: { cardCls: string; cardHoverCls: string }) {
  const t = useMessages('project');
  const mode = useDevViewMode();
  const { href, preview } = useStoreState<DiscussionState>(discussionStore);
  if (mode !== 'kanban' || !href) return null;
  return (
    <div className="px-3 pt-2">
      <a
        id="dev-chat-card"
        href={href}
        className={`${cardCls} ${cardHoverCls}`}
        title={t('project:board.discussion.open')}
      >
        <span className="w-9 h-9 rounded-lg bg-violet-600/15 text-violet-700 flex items-center justify-center shrink-0 dark:text-violet-400">
          <ChatIcon className="w-5 h-5" aria-hidden="true" />
        </span>
        <span className="flex-1 min-w-0">
          <span className="block text-sm font-medium text-zinc-800 dark:text-zinc-200">
            {t('project:board.discussion.title')}
          </span>
          {/* The last thing said in it, or the standing description until the
              one request for it lands. RENDERED, not an innerHTML host: the
              card it replaces had `#dev-chat-card-preview` written into by
              `_loadChatCardPreview`, which is two owners of one node. The
              module publishes the line now (./discussion-store.ts). */}
          <span
            id="dev-chat-card-preview"
            className="block text-xs text-zinc-500 dark:text-zinc-400 truncate"
          >
            {preview}
          </span>
        </span>
        <ChevronRightIcon className="w-4 h-4 text-zinc-500 dark:text-zinc-500 shrink-0" aria-hidden="true" />
      </a>
    </div>
  );
}

/**
 * The "merges are paused" banner (./main-pause-store.ts). Amber, because it
 * is a condition somebody may need to act on, and above the cards, because
 * it is the one fact that applies to every card at once: a red main pauses
 * the app's merges, whatever each proposal's own vote and checks say.
 *
 * It says where Homeroom bot's fix stands: one sentence, the fix's stage as
 * the one StateTag (with its turning mark while something is under way), and
 * one door, to the fix request's page or, for a viewer who can still vote on
 * the fix, to where its vote is. For an admin it ends with "Resume merges",
 * a quiet link, which calls the same `AppView.resumeMainMerges` the per-card
 * ledger's button does, so there is one resume path and one toast. A first
 * red being re-run shows nothing.
 */
function MainPauseNotice(): ReactNode {
  // Subscribed: mainPauseText, mainPauseTag and mainPauseAction read the runtime's `t`.
  const t = useMessages('project');
  const s = useStoreState<MainPauseState>(mainPauseStore);
  const btnRef = useRef<HTMLButtonElement>(null);
  // A build's minutes move on while the banner is up: once a minute, and
  // only while it says them. The first render reads the clock as it is.
  const [now, setNow] = useState(() => Date.now());
  const ticking = mainPauseShown(s) && s.step === 'building';
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(id);
  }, [ticking]);
  if (!mainPauseShown(s)) return null;
  const resume = () => {
    if (!s.slug) return;
    window.AppView?.resumeMainMerges?.(s.slug, btnRef.current);
  };
  const tag = mainPauseTag(s, now);
  const action = mainPauseAction(s);
  return (
    <Alert
      variant="notice"
      density="compact"
      data-main-pause={s.step}
    >
      <div className="flex flex-col gap-2">
        <span className="min-w-0">{mainPauseText(s)}</span>
        {tag || action || s.canResume ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {tag ? (
              <StateTag state={tag.state} data-main-pause-tag="">
                {tag.text}
              </StateTag>
            ) : null}
            {action ? (
              <a
                href={action.href}
                data-main-pause-action={action.kind}
                className={buttonVariants({ variant: 'neutral', ink: 'neutral', size: 'xs', layout: 'shrink' })}
              >
                {action.text}
              </a>
            ) : null}
            {s.canResume ? (
              <Button
                ref={btnRef}
                variant="link"
                size="link"
                ink="link"
                className="ms-auto"
                onClick={resume}
                title={t('project:pause.resumeHint')}
              >
                {t('project:pause.resume')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </Alert>
  );
}

/**
 * The "merged but not released" banner (./release-stall-store.ts), for the
 * platform's own app, worded for whoever is looking (releaseStallView).
 * Members hear only that the latest update is not live and that Homeroom bot
 * is on it, and nothing while the release is retrying, slow or carries
 * nothing anybody would see. Admins see every phase: a quiet line while it is
 * handled (retrying once, slow, tests only), amber once Homeroom bot is
 * asked. The workflow run is a plain link: the URL is GitHub's own
 * `html_url`, and the store only carries it when it is on github.com. Re-run
 * release (full admins) posts to the admin route that asks a conductor to
 * re-run the run's failed jobs.
 */
function ReleaseStallNotice(): ReactNode {
  // Subscribed: releaseStallView reads the runtime's `t`.
  const t = useMessages('project');
  const s = useStoreState<ReleaseStallState>(releaseStallStore);
  const [rerun, setRerun] = useState<'idle' | 'busy' | 'asked' | 'failed'>('idle');
  // How long a slow release has taken moves on while it is up: once a minute.
  const [now, setNow] = useState(() => Date.now());
  const view = releaseStallView(s, now);
  const ticking = !!view && view.phase === 'slow';
  useEffect(() => {
    if (!ticking) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(id);
  }, [ticking]);
  if (!view) return null;
  const askRerun = async () => {
    if (rerun === 'busy') return;
    setRerun('busy');
    try {
      const resp = await fetch('/api/admin/release-stall/rerun', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
      setRerun(resp.ok ? 'asked' : 'failed');
    } catch {
      setRerun('failed');
    }
  };
  const quiet = view.tone === 'quiet';
  const body = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      {/* One text child per element: adjacent text runs fail hydration (React #418). */}
      <span className="min-w-0">{view.text}</span>
      {view.tag ? (
        <StateTag state={view.tag.work ? 'working' : 'plain'} data-release-stall-tag="">
          {view.tag.text}
        </StateTag>
      ) : null}
      {view.followHref ? (
        <a
          href={view.followHref}
          data-release-stall-follow=""
          className={buttonVariants({ variant: 'neutral', ink: 'neutral', size: 'xs', layout: 'shrink' })}
        >
          {t('project:releaseStall.followIt')}
        </a>
      ) : null}
      {view.rerun === 'button' && rerun !== 'asked' ? (
        <Button
          variant="neutral"
          ink="neutral"
          size="xs"
          layout="shrink"
          data-release-stall-rerun="button"
          disabled={rerun === 'busy'}
          onClick={askRerun}
        >
          {rerun === 'busy' ? t('project:releaseStall.rerunning') : t('project:releaseStall.rerun')}
        </Button>
      ) : null}
      {view.rerun === 'quiet' && rerun !== 'asked' ? (
        <Button
          variant="link"
          size="link"
          ink="link"
          data-release-stall-rerun="quiet"
          disabled={rerun === 'busy'}
          onClick={askRerun}
        >
          {rerun === 'busy' ? t('project:releaseStall.rerunning') : t('project:releaseStall.rerun')}
        </Button>
      ) : null}
      {view.runUrl ? (
        <a
          href={view.runUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2"
        >
          {t('project:releaseStall.openRun')}
        </a>
      ) : null}
      {rerun === 'asked' || rerun === 'failed' ? (
        <span role="status" className="min-w-0">
          {rerun === 'asked' ? t('project:releaseStall.rerunAsked') : t('project:releaseStall.rerunFailed')}
        </span>
      ) : null}
    </div>
  );
  if (quiet) {
    return (
      <div
        data-release-stall={view.phase}
        data-release-stall-kind={s.kind || 'unknown'}
        title={view.detail || undefined}
        className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/40 dark:text-zinc-400"
      >
        {body}
      </div>
    );
  }
  return (
    <Alert
      variant="notice"
      density="compact"
      data-release-stall={view.phase}
      data-release-stall-kind={s.kind || 'unknown'}
      title={view.detail || undefined}
    >
      {body}
    </Alert>
  );
}

/**
 * The "code changes are paused" banner (./code-pause-store.ts), for a project
 * whose code is still on GitHub while Homeroom is not using GitHub. Amber like
 * the two above: it is the one fact that applies to every change of the
 * project at once, and it says what still works, so a member does not read
 * the whole project as stopped.
 */
function CodePauseNotice(): ReactNode {
  const t = useMessages('project');
  const s = useStoreState<CodePauseState>(codePauseStore);
  if (!s.paused) return null;
  return (
    // The title carries the whole sentence: from 900px the notice is one line in the top bar, cut with an ellipsis where it does not fit.
    <Alert variant="notice" density="compact" data-code-pause="github" title={t('project:codePause.notice')}>
      <span>{t('project:codePause.notice')}</span>
    </Alert>
  );
}

export function DevBoardFrame({
  illustrationApp,
  canManageIllustration,
  selfHosted,
  readOnly,
  canCollaborate,
  showsMembers,
  cardCls,
  cardHoverCls,
}: DevBoardFrameProps) {
  const mainPaused = mainPauseShown(useStoreState<MainPauseState>(mainPauseStore));
  // The slot shows only when the banner draws something for this viewer.
  const releaseStalled = !!releaseStallView(useStoreState<ReleaseStallState>(releaseStallStore));
  const codePaused = useStoreState<CodePauseState>(codePauseStore).paused;
  // The toolbar's home depends on the surface — see the DevActionsRow render
  // below. Subscribing the frame to the mode is safe for the one node this
  // file hands to the module: `#dev-body`'s `dangerouslySetInnerHTML` object
  // is ref-stable (useBodyInitial), so a re-render never rewrites it.
  const mode = useDevViewMode();
  const bodyInitial = useBodyInitial();
  return (
    <div className="flex flex-col h-full min-h-0 dc-lift dc-lift-strip">
      {/*
          THE BOARD IS THE STRIP. The dev area is drawn on the lift ladder
          (`.dc-lift` in app.css): this column is
          the frosted strip on the wallpaper, and a topic or the Discussion
          opens as the sheet rising on it (./topic-frame.tsx, ./chat-frame.tsx).
          Nothing inside the column changes.
      */}
      {/*
          THE "DEV" SUB-HEADER ROW IS GONE (#1367 follow-up).

          It carried three things: a "Dev" caption, the Feed/Kanban tabs, and
          the "+" menu. The caption named an area the header already names, the
          tabs are the header's App/Feed/Kanban toggle now (see the note above),
          and with both gone the row was a full-height strip of chrome holding
          one button — so the button moved down to sit with the filter controls
          and the row went.

          `#dev-actions` is that new row, and the "+" sits at its right end with
          the filter controls to its left. The controls are legacy-rendered, so
          the row carries an innerHTML HOST for them rather than the markup —
          the same seam `#dev-body` below already is.

          THE HOST IS OUTSIDE `#dev-body` ON PURPOSE, and it is the whole reason
          this row is shaped this way. `_repaintDevBody()` assigns
          `body.innerHTML` on every view switch; anything living in there is
          destroyed and rebuilt. The "+" is React's — button, menu, listeners —
          so it can never be a child of that node, and moving it in and out
          around each repaint would be a race waiting to happen. Keeping BOTH
          the filter host and the button up here means the row is stable, React
          never reconciles inside the host, and the module never writes outside
          it. `_renderKanbanFilterBar()` fills the shared Board/Activity strip.
      */}
      {/* The toolbar. On the WORKSHOP it renders inside that surface's own
          pane, directly above its By category / By stage tabs and sticky with
          them — see ./workshop/workshop.tsx — so this row would be an empty
          strip of chrome here. Rendering exactly one of the two is also what
          keeps #dev-actions / #dev-plus-btn / #dev-plus-menu unique ids. */}
      {mode === 'workshop' ? null : (
        <DevActionsRow
          illustrationApp={illustrationApp}
          canManageIllustration={canManageIllustration}
          selfHosted={selfHosted}
          readOnly={readOnly}
          canCollaborate={canCollaborate}
          showsMembers={showsMembers}
        />
      )}

      {/* The card list: general-chat card, session rows, the
          intermixed feed, and the Completed section. */}
      <div
        id="dev-forum-scroll"
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain platform-safe-scroll"
      >
        {/*
            The merges-paused banner (services/main-watch.js). One store,
            one writer, one spelling. Absent — not hidden — while merges are
            not paused or a first red is being re-run,
            so a board that is fine carries no extra node.
        */}
        <div id="dev-main-pause-notice" className={mainPaused ? 'px-3 pt-2' : 'px-3 pt-2 hidden'}>
          <MainPauseNotice />
        </div>
        {/*
            The merged-but-not-released banner (services/release-watch.js),
            for the platform's own app. Same arrangement again.
        */}
        <div id="dev-release-stall-notice" className={releaseStalled ? 'px-3 pt-2' : 'px-3 pt-2 hidden'}>
          <ReleaseStallNotice />
        </div>
        {/*
            The code-changes-paused banner (services/github-pause.js), for a
            project still on GitHub while GitHub is paused. Same arrangement
            again; every other project draws nothing.
        */}
        <div id="dev-code-pause-notice" className={codePaused ? 'px-3 pt-2' : 'px-3 pt-2 hidden'}>
          <CodePauseNotice />
        </div>
        <DiscussionCard cardCls={cardCls} cardHoverCls={cardHoverCls} />
        {/* Body region: the Workshop mounts #dev-workshop here; Kanban mounts
            #dev-kanban-board. _repaintDevBody() owns the swap. The wrapper
            node is stable across tab switches so the delegated card-open
            handler (bound by the module) survives both. */}
        <div
          id="dev-body"
          className="px-3 py-2"
          dangerouslySetInnerHTML={bodyInitial}
        />
      </div>
    </div>
  );
}
