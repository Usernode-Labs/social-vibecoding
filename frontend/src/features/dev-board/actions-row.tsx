/**
 * `#dev-actions` — the Dev screen's toolbar: the shared Board/Workshop filter
 * strip — and `DevPlusMenu`, the ⋯ (it was the "+") and its menu.
 *
 * ── The ⋯ lives in the project hub's banner ──────────────────────────
 *
 * On the Workshop the ⋯ is not in this row. It sat at the end of All items'
 * search row, then closed the view-tab strip on every tab; the strip is gone
 * (the hub is one page with doors), so it ends the banner's row of buttons
 * (workshop/community-card.tsx): the project's own menu, on the project's
 * own head. It is a short list of one-line rows (16 Dec 2026): what the
 * banner hands it (`hubActs`: Invite people, Share), Suggest an improvement,
 * See what visitors see, the pins behind one "Pin to…" row, Make your own,
 * and Settings last. The settings are not in here: the row opens them on the
 * hub (workshop/hub-settings.tsx). The ways to start a change (the live
 * editor, your own agent, a pull request) are New chat's, in the Workshop.
 * workshop/workshop.tsx hands `DevPlusMenu` to the
 * banner (`inHero`) and renders this row with `withPlus={false}` in All
 * items' pane head.
 *
 * The standalone Board surface (./board-frame.tsx), unreachable since 'kanban'
 * retired as a view mode, still draws the row with its "+" at the end — the
 * default — so that surface is unchanged until the sweep that removes it.
 *
 * ── Why it is its own file now ─────────────────────────────────────────
 *
 * It lived in ./board-frame.tsx, in the frame's own chrome above
 * `#dev-forum-scroll`, and that placement carried a hard constraint worth
 * repeating because it still holds HERE:
 *
 *   `_repaintDevBody()` assigns `body.innerHTML` on every view-mode switch, so
 *   anything inside `#dev-body` is destroyed and rebuilt. The "+" is React's —
 *   button, menu, listeners — so it must never be a child that the MODULE
 *   rewrites. What makes the Workshop placement legal is that `#dev-workshop`
 *   is React-owned end to end: the module creates that host once per surface
 *   occupancy and never writes inside it again, so a React subtree mounted
 *   there is reconciled, not clobbered. A Workshop↔Board switch does rebuild
 *   the host, which is why the filter bar is REMOUNTED across that switch and
 *   re-seeds from the persisted per-app filters rather than from the DOM.
 *
 * `#dev-kanban-filterbar` stays an innerHTML host that the module fills
 * (`_renderKanbanFilterBar()`); React renders it empty, with a constant
 * className, and never reconciles inside it. This row ASKS to be filled, on
 * the effect after it mounts — see the call below for why `_repaintDevBody`'s
 * own call cannot reach the host on the Workshop.
 *
 * EXACTLY ONE of the two call sites renders at a time — ./board-frame.tsx when
 * the Dev screen is on the Board, ./workshop/workshop.tsx when it is on the
 * Workshop — which is what keeps `#dev-actions`, `#dev-plus-btn` and
 * `#dev-plus-menu` unique ids. board-frame reads the view mode to decide, and
 * the Workshop renders the ⋯ once, in the hub's hero, never in this row.
 *
 * tests/dev-plus-menu.test.js, tests/pr-import-menu.test.js and
 * tests/board-plus-menu-rows.test.js read this file's TEXT and compare row
 * positions, so the rows stay spelled out one per call rather than mapped from
 * a table.
 */

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import type { ReactNode } from 'react';

import {
  AppWindowIcon, ArrowRightIcon, BookmarkIcon, BookmarkSolidIcon, ChevronDownIcon, ChevronRightIcon, CogIcon, EllipsisHorizontalIcon, EyeIcon, HomeIcon, LightBulbIcon,
  PlusIcon, PushPinIcon, ShareIcon, UserGroupIcon, UserPlusIcon,
} from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import { callAppView } from './card/fold';
import { VisitorView } from '../guest/visitor-view';

export interface DevActionsRowProps {
  /** The open project's record (AppView.appData). */
  illustrationApp?: any;
  selfHosted: boolean;
  readOnly: boolean;
  /**
   * Whether the row carries the ⋯ at its end. The Board frame's row does
   * (the default); the Workshop's pane-head row does not, because the
   * Workshop draws it in the hub's hero — see the header.
   */
  withPlus?: boolean;
  /**
   * Drawn in the hub's banner, last in its row of buttons, rather than at
   * the end of a strip: the banner's CSS makes it the row's white round
   * button. See `DevPlusMenu`.
   */
  inHero?: boolean;
  /**
   * Settings, the menu's last row: the project's settings, drawn on its hub
   * in place of the hub's cards (./workshop/hub-settings.tsx). Without one
   * (the Board's row) the row lands on the project's page there.
   */
  onSettings?: (() => void) | null;
  /**
   * #4045: Leave, for a member who did not start the project
   * (community-card.tsx canLeave / leaveCommunity). It was the hero's
   * Joined pill, which a tap turned into the way out; the hub's row says
   * what you can do, and leaving is a setting of yours. Absent everywhere
   * else.
   */
  onLeave?: (() => void) | null;
  /** The project's name, for "Leave <name>". */
  appName?: string | null;
  /**
   * Pin the community to the desktop sidebar, or unpin it (18 Oct 2026,
   * ../nav/pin-actions.ts): for a member, beside the sidebar only, where
   * the pins are drawn. Null leaves the row out.
   */
  pin?: { pinned: boolean; onToggle: () => void } | null;
  /** ONE HOME (#6361): pin this project's APP to Home (its tile opens the app). */
  homeApp?: { pinned: boolean; onToggle: () => void } | null;
  /** ONE HOME (#6361): pin this COMMUNITY to Home (its tile opens this hub). */
  homeCommunity?: { pinned: boolean; onToggle: () => void } | null;
  /**
   * SEE WHAT VISITORS SEE (the hand-off of 11 Nov 2026): the menu's first
   * row, on a public project's hub, opening its signed-out page for the
   * member, read only (../guest/visitor-view.tsx). Null leaves it out:
   * a private project has no page for visitors, and the platform's own is
   * not in the public directory.
   */
  visitorView?: { slug: string } | null;
  /**
   * WHAT THE HUB'S BANNER HANDS THE MENU TO LEAD WITH (Round 2, 15 Dec 2026;
   * workshop/community-card.tsx HubMenuActs): Invite people and Share, which
   * were buttons in the old hero's row, and on a template's page Join, whose
   * place there is Use as template's. The banner keeps one main button and
   * this ⋯; each act is null where it is not offered.
   */
  hubActs?: { invite: (() => void) | null; share: (() => void) | null; join?: (() => void) | null; addApp?: (() => void) | null } | null;
}

/**
 * The shared row shell for every `data-plus` action.
 *
 * #1615: the same shape as the app chip's menu — a leading glyph, `gap-3`,
 * `px-5`, a 44px floor and that menu's hover tint — so the two lists in this
 * shell read as one kind of thing. One line per row, as that menu's are
 * (16 Dec 2026): the subtitles went with the settings they explained, and the
 * menu fits on the screen it opens on.
 *
 * The row's title carries `data-plus-title`, and `AppView._wirePlusMenu` reads
 * THAT for its touch action sheet. It used to take `querySelector('span')` —
 * the first span in the row — which was the title only by accident of source
 * order, and any wrapper introduced above it (this layout needs one for the
 * text column) would have handed every sheet row the wrong label, or none.
 */
const PLUS_ROW_CLS =
  'w-full text-start flex items-center gap-3 px-5 py-2.5 min-h-[44px] '
  + 'hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors';
const PLUS_ROW_DIVIDER_CLS = ' border-t border-zinc-200 dark:border-zinc-800';
const PLUS_ICON_CLS = 'shrink-0 w-5 h-5 text-zinc-500 dark:text-zinc-400';
const PLUS_TITLE_CLS = 'block text-sm font-medium text-zinc-800 dark:text-zinc-200';
const PLUS_TITLE_BAD_CLS = 'block text-sm font-medium text-red-600 dark:text-red-400';
/** The ⋯ in the hero: Invite's pill fill (`pillNeutral`), as a circle. */
const HERO_BTN_CLS = 'dev-ws-plus-btn dev-ws-plus-btn-hero un-touch-target '
  + 'bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-900 dark:text-zinc-100';
/** The menu's one lit row, Suggest an improvement (the owner, 8 Oct 2026):
    the accent's tint behind it and its title bold. Every other row stays plain. */
const PLUS_ROW_LIT_CLS =
  'w-full text-start flex items-center gap-3 px-5 py-2.5 min-h-[44px] '
  + 'bg-violet-50 hover:bg-violet-100 dark:bg-violet-900/30 dark:hover:bg-violet-900/40 transition-colors';
const PLUS_TITLE_LIT_CLS = 'block text-sm font-bold text-zinc-900 dark:text-zinc-100';

/**
 * One `data-plus` action, as the row shell above.
 *
 * The action and the divider come in spelled exactly as the markup spells
 * them, rather than as an `action` string and a boolean. Two reasons, and the
 * second is why it is worth the slightly odd prop name: the source stays
 * greppable per row, which is how tests/dev-plus-menu.test.js and
 * tests/pr-import-menu.test.js locate each one and prove its gate (they read
 * this file's TEXT and compare positions, so no example row name appears in
 * this comment); and the divider EXPRESSIONS stay visible at the call site,
 * where the condition ("does the members row render above me?") is the
 * interesting part.
 */
function PlusRow({
  'data-plus': action, icon, title, dividerCls = '', onClick, group, trailing, lit = false, destructive = false,
}: {
  'data-plus': string;
  /** Phone review #115: a row that takes something away (Leave), in red,
      and red in the phone's sheet too (`data-plus-destructive`). */
  destructive?: boolean;
  /** The highlighted row: a tint behind it and a bold title (PLUS_ROW_LIT_CLS). */
  lit?: boolean;
  /** A row that opens a group of rows (Pin to…) carries the group's
      `data-plus-group` marker, and a chevron as `trailing`. */
  group?: string;
  trailing?: ReactNode;
  onClick?: () => void;
  icon: ReactNode;
  title: string;
  dividerCls?: string;
}): ReactNode {
  return (
    <button
      data-plus={action}
      data-plus-group={group}
      data-plus-lit={lit ? '' : undefined}
      data-plus-destructive={destructive ? '' : undefined}
      aria-expanded={group ? 'false' : undefined}
      onClick={onClick}
      className={(lit ? PLUS_ROW_LIT_CLS : PLUS_ROW_CLS) + dividerCls}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span data-plus-title className={lit ? PLUS_TITLE_LIT_CLS : destructive ? PLUS_TITLE_BAD_CLS : PLUS_TITLE_CLS}>{title}</span>
      </span>
      {trailing}
    </button>
  );
}

/**
 * The ⋯ and its menu: `#dev-plus-btn` and `#dev-plus-menu` (the ids are the
 * "+"'s, kept, because the wiring and the declared checks look them up).
 *
 * ── Where it renders ────────────────────────────────────────────────────
 *
 * On the Workshop, at the END OF THE HUB BANNER'S ROW OF BUTTONS
 * (community-card.tsx, `inHero`): the banner's white round button, as tall
 * as the pills beside it (app.css, THE APP PAGE'S BANNER). Its menu hangs
 * below it, opening leftward from the row's end, and the banner lifts over
 * the cards under it while it is open.
 *
 * On the (unreachable) Board, at the end of `#dev-actions`, as it always was.
 *
 * ── Who owns what ───────────────────────────────────────────────────────
 *
 * React renders the button, the menu and its rows; `AppView._wirePlusMenu`
 * (public/js/app-view.js) co-owns the two nodes for their listeners, the
 * menu's `hidden` and the button's `aria-expanded` — the two mutations the
 * migration sanctions on a React-rendered node. Both are looked up BY ID, so
 * exactly one of these may be mounted at a time.
 *
 * ── Why it asks to be wired (#2141) ─────────────────────────────────────
 *
 * `_wirePlusMenu` binds the button's handlers by looking `#dev-plus-btn` up,
 * and `_repaintDevBody` re-runs it right after `_rerenderWorkshop()`, which is
 * sound only while the button is in the DOM by then. It is not always: the
 * Workshop renders a skeleton until its data lands, and a deep-linked tab
 * reaches the lander through a late-arrival effect whose render lands a task
 * AFTER the synchronous publish `_rewirePlusMenu()` follows. A button that
 * arrived after the one call that wires it stayed dead until the next body
 * repaint — "sometimes need to refresh before it works". So the "+" asks for
 * itself on mount. `_rewirePlusMenu` aborts the previous controller before
 * binding, so this call on top of the module's own leaves exactly one handler
 * per node. In the effect BODY: it binds listeners and flushes nothing
 * through React, and the nodes it looks up are committed by the time any
 * effect runs — which is also before anyone can have tapped.
 */
export function DevPlusMenu({
  illustrationApp,
  selfHosted,
  readOnly,
  inHero = false,
  onSettings = null,
  onLeave = null,
  appName = null,
  pin = null,
  homeApp = null,
  homeCommunity = null,
  visitorView = null,
  hubActs = null,
}: DevActionsRowProps): ReactNode {
  const t = useMessages('project');
  const [visiting, setVisiting] = useState(false);
  useEffect(() => {
    callAppView('_rewirePlusMenu');
  }, []);
  // What the menu holds is settled after it mounts (the community's read,
  // the pins), and "Pin to…" is bound by AppView: ask again when it arrives.
  const hasPins = !!(homeApp || homeCommunity || pin);
  useEffect(() => {
    if (hasPins) callAppView('_rewirePlusMenu');
  }, [hasPins]);
  // The pin row's glyph: filled while it is pinned.
  const PinIcon = pin?.pinned ? BookmarkSolidIcon : BookmarkIcon;
  const appData = (typeof window !== 'undefined' ? window.AppView?.appData : null) ?? illustrationApp;
  // #7801: whether this viewer may make their own version — the maker and
  // the app's admins always may, everyone else unless the maker switched
  // copying off. `can_copy` is the server's answer; an older payload lacks
  // it, so the row stays hidden until the app reloads.
  const canCopy = !selfHosted && appData?.can_copy === true;
  const openSettings = () => {
    callAppView('_closePlusMenu');
    if (onSettings) onSettings();
    else if (appData?.slug) callAppView('_landOnTab', appData.slug, 'settings');
  };
  const act = (run: () => void) => () => { callAppView('_closePlusMenu'); run(); };
  /*
      #2478 — ONE string for the "+" button's tooltip and its accessible
      name. The button's only child is a glyph, so a screen reader announced
      it as "+": `title` is a tooltip, and no assistive technology is obliged
      to fall back to it for a name (VoiceOver in Safari does not). Every
      other glyph-only trigger on this board already pairs the two —
      `MenuTrigger` in card/dev-card.tsx, the rail's "More" in
      workshop/workshop.tsx — and this was the last one without.
      Held in a const rather than written twice so the tooltip and the name
      cannot drift apart.

      `aria-label` is a STATIC attribute here and nothing outside React writes
      it. `_wirePlusMenu` (public/js/app-view.js) co-owns this node, but only
      its listeners and `aria-expanded`; it never sets `aria-label` and never
      replaces the node's attributes wholesale, so the two owners do not meet.
  */
  const plusLabel = readOnly
    ? t('project:menu.button.remix')
    : t('project:menu.button.manage');
  return (
    <>
  {/* The native modal reparents its card under body. Portal there too so React's delegated events stay on the card's ancestor. */}
  {visiting && visitorView ? createPortal(<VisitorView key={visitorView.slug} slug={visitorView.slug} onClose={() => setVisiting(false)} />, document.body) : null}
    {/*
        The wrapper is the menu's containing block (`.dev-ws-plus` is
        `position: relative` in app.css). Hidden outright for a read-only
        viewer who may not copy: they get neither Fork nor any board write,
        so the menu would be empty.
    */}
    <div className={`dev-ws-plus ${readOnly && !canCopy ? 'hidden' : ''}`}>
      <button
        id="dev-plus-btn"
        type="button"
        aria-haspopup="true"
        aria-expanded="false"
        aria-label={plusLabel}
        className={inHero ? HERO_BTN_CLS : 'dev-ws-plus-btn un-touch-target'}
        title={plusLabel}
      >
        {/* A ⋯, not a "+": on the hub the button sits in the hero beside
            Invite and holds the project's settings as much as anything to
            add, and a "+" there read as "add a member". Decoration: the
            name is the label above. */}
        <EllipsisHorizontalIcon className="dev-ws-plus-glyph" aria-hidden="true" />
      </button>
      {/*
          The desktop dropdown. `end-0` hangs it off the right edge of the
          "+"'s circle (this wrapper, #2934), so it opens leftward into the
          column from the end of the strip, and `top-full mt-2` sets it 8px
          under that circle at either size of the strip. On touch
          `_wirePlusMenu` presents the same rows as the kit's action sheet
          instead and this stays hidden.
      */}
      <div
        id="dev-plus-menu"
        className="hidden absolute end-0 top-full mt-2 z-30 w-64 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-2xl overflow-hidden"
      >
        {readOnly ? null : (
          <>
            {/* WHAT YOU DO WITH IT, one line each: the banner's own acts
                (Round 2, 15 Dec 2026), then Suggest an improvement, then the
                page a visitor gets. */}
            {hubActs?.invite ? (
              <PlusRow
                data-plus="invite"
                icon={<UserPlusIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                title={t('project:menu.invite.title')}
                onClick={act(hubActs.invite)}
              />
            ) : null}
            {hubActs?.share ? (
              <PlusRow
                data-plus="share"
                icon={<ShareIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                title={t('project:menu.share.title')}
                onClick={act(hubActs.share)}
              />
            ) : null}
            {hubActs?.join ? (
              <PlusRow
                data-plus="join"
                icon={<UserGroupIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                title={t('project:menu.join.title')}
                onClick={act(hubActs.join)}
              />
            ) : null}
            {/* ADD AN APP (docs/plans/community-apps.md): a second app for
                the same people. From then on the banner's shelf has it. */}
            {hubActs?.addApp ? (
              <PlusRow
                data-plus="add-app"
                icon={<PlusIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                title={t('project:menu.addApp.title')}
                onClick={act(hubActs.addApp)}
              />
            ) : null}
            {/* Asking for a change (#1900): the same dialog as the Homeroom
                menu's, with the open project preselected. Bound by
                `_wirePlusMenu`. Building one is New chat's, in the Workshop. */}
            <PlusRow
              data-plus="issue"
              icon={<LightBulbIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
              title={t('project:menu.suggest.title')}
            />
            {/* SEE WHAT VISITORS SEE (the hand-off of 11 Nov 2026): this
                project's signed-out page, for the member, read only, with
                the way back to the hub on it. */}
            {visitorView ? (
              <PlusRow
                data-plus="visitor-view"
                icon={<EyeIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                title={t('project:menu.visitorView.title')}
                onClick={act(() => setVisiting(true))}
              />
            ) : null}
            {/* PIN TO…, one row for the three pins: the app to Home and the
                community to Communities (ONE HOME, #6361), and the community
                to the sidebar (18 Oct 2026). It opens them under itself on a
                wide window and as a sheet of their own on touch
                (`_wirePlusMenu`); none joins, and the two Home ones need
                nobody to have joined. */}
            {hasPins ? (
              <>
                <PlusRow
                  data-plus="pin-to"
                  group="pins"
                  icon={<PushPinIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                  title={t('project:menu.pinTo')}
                  trailing={<ChevronDownIcon className="dev-plus-pins-chev shrink-0 w-4 h-4 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />}
                  dividerCls={PLUS_ROW_DIVIDER_CLS}
                />
                <div id="dev-plus-pins" className="dev-plus-pins" role="group" aria-label={t('project:menu.pinTo')}>
                  {homeApp ? (
                    <PlusRow
                      data-plus="home-app"
                      icon={<HomeIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                      title={homeApp.pinned ? t('project:menu.homeApp.remove') : t('project:menu.homeApp.add')}
                      onClick={act(homeApp.onToggle)}
                    />
                  ) : null}
                  {homeCommunity ? (
                    <PlusRow
                      data-plus="home-community"
                      icon={<UserGroupIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                      title={homeCommunity.pinned ? t('project:menu.homeCommunity.remove') : t('project:menu.homeCommunity.add')}
                      onClick={act(homeCommunity.onToggle)}
                    />
                  ) : null}
                  {pin ? (
                    <PlusRow
                      data-plus="pin"
                      icon={<PinIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                      title={pin.pinned ? t('project:menu.pin.remove') : t('project:menu.pin.add')}
                      onClick={act(pin.onToggle)}
                    />
                  ) : null}
                </div>
              </>
            ) : null}
          </>
        )}
        {/* A read-only viewer has no settings: Make your own is the menu's one row, when they may copy. */}
        {canCopy ? (
          <PlusRow
            data-plus="fork"
            icon={<AppWindowIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
            title={t('project:menu.remix.title')}
          />
        ) : null}
        {readOnly ? null : (
          <>
            <PlusRow
              data-plus="settings"
              icon={<CogIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
              title={t('project:menu.settings.title')}
              trailing={<ChevronRightIcon className="shrink-0 w-4 h-4 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />}
              dividerCls={PLUS_ROW_DIVIDER_CLS}
              onClick={openSettings}
            />
            {onLeave ? (
              <PlusRow
                data-plus="leave"
                icon={<ArrowRightIcon className={PLUS_ICON_CLS} aria-hidden="true" />}
                title={appName ? t('project:menu.leave.named', { project: appName }) : t('project:menu.leave.plain')}
                destructive
                dividerCls={PLUS_ROW_DIVIDER_CLS}
                // Home.setMembership asks before it takes them out.
                onClick={act(onLeave)}
              />
            ) : null}
          </>
        )}
      </div>
    </div>
    </>
  );
}

export function DevActionsRow({
  withPlus = true,
  ...plusProps
}: DevActionsRowProps): ReactNode {
  /**
   * FILL THE FILTER HOST THE FRAME BELOW RENDERS, as soon as it exists.
   *
   * `_renderKanbanFilterBar()` is called from `_repaintDevBody()`, and on the
   * Workshop that call runs BEFORE the surface it is filling has rendered:
   * the branch creates an empty `#dev-workshop` and then calls the filler,
   * but `#dev-kanban-filterbar` is a node of THIS row, which the Workshop's
   * All-items pane renders — so the filler found no host, returned, and the
   * search field only appeared on whatever repaint happened to come next.
   * A WebSocket push or a pull-to-refresh, which is why it read as "the
   * search is missing for a few seconds, then it is there".
   *
   * So the host asks to be filled itself, on the effect after it mounts.
   * `mountKanbanFilters` is idempotent per host (legacy-portals keeps one
   * entry per element and reconciles on a re-mount), and the publish that
   * follows it is the same view model `_repaintDevBody` would have sent.
   *
   * IN A MICROTASK, which is React's own advice and not a superstition. The
   * mount publishes inside `flushSync` (lib/legacy-portals.tsx — that is
   * where the module's synchronous-DOM contract comes from), and React
   * answers a `flushSync` raised while it is still committing with "flushSync
   * was called from inside a lifecycle method… Consider moving this call to a
   * scheduler task or micro task". An effect body is inside that commit,
   * passive or not. Verified both ways in a browser against a DEVELOPMENT
   * React build, which is the only build that carries the complaint: from the
   * effect body it fires, from the microtask it does not. The shipped shell
   * is a production build, so this is not what stands between the app and a
   * green check — it is the difference between calling this where React says
   * it is legal and calling it where React says it is not.
   *
   * Nothing waits on the microtask: it runs as soon as React's work loop
   * unwinds, and the host below holds the field's row open with `min-h-8`
   * from the frame's first paint, so arriving a beat later shifts nothing.
   *
   * The "+" asks to be WIRED on its own mount now (#2141) — see
   * `DevPlusMenu` — because on the Workshop it is no longer in this row.
   */
  useEffect(() => {
    let live = true;
    queueMicrotask(() => { if (live) callAppView('_renderKanbanFilterBar'); });
    return () => { live = false; };
  }, []);
  return (
  <div id="dev-actions" className="flex items-center gap-2 px-3 pt-2 shrink-0">
    {/*
        Legacy portal host for the filter strip. It ships EMPTY because the
        store is published only after the first data load, but `min-h-8`
        reserves the search field's one-row height from the frame's first
        paint. Without that reservation, a read-only self-hosted view —
        where the "+" is hidden — grows by 32px when the search arrives and
        pushes the scrolling board down. `min-height`, rather than a fixed
        height, still lets active chips wrap onto extra rows.
    */}
    <div id="dev-kanban-filterbar" className="flex-1 min-w-0 min-h-8" />
    {/*
        The filter host's `flex-1` places the "+" at the right edge of the
        Board's row. On the Workshop there is no "+" here: it is the last
        item of the view-tab strip above the pane.
    */}
    {withPlus ? <DevPlusMenu {...plusProps} /> : null}
  </div>
  );
}
