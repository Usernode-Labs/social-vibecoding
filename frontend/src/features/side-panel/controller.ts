/**
 * The side panel: the column beside the Homeroom bot tab's list, on a window
 * from 768px wide — the TOP document's half (the panel's own document runs
 * ./embedded.ts).
 *
 * ── What it is ─────────────────────────────────────────────────────────
 *
 * While the Homeroom bot tab's page is up, the pieces of a project's work
 * its lists open — a proposal, an issue, a change — and the conversations a
 * notification points at open in the column beside the list, in the place
 * of the chat docked there, instead of replacing the page. A community's
 * page is never one of them: it is a place of its own, and a link to it
 * leaves the page, full screen (./routes.ts).
 *
 * A LINK TO A THREAD IS FOLLOWED (12 Dec 2026). A link to a request, a
 * change or a decision, wherever it is on this page (a message in the
 * chat, a reply in the thread open in the column, a framed conversation, a
 * bot card, the bell), lands on the thread's own address: its project's
 * Workshop with the thread open beside that project's list, the default
 * way to view a thread. Only this page's own rows open one in the column
 * (features/ai/ `openPublic`), and the page's own address for it
 * (`#workshop/request/…`). Back comes back here as it was: the page keeps
 * its place in the address (`#workshop/thread/<id>`, or `?side=` for a
 * conversation, `returnTo`).
 *
 * NO LONGER BESIDE A RUNNING APP (18 Nov 2026). The same panel used to open
 * those pages beside an app on its App tab, at a third of the window under
 * a header of its own (Back, the page's title, Expand, Close). That was a
 * fourth way to draw a thread; such a link now leaves the app and opens the
 * page itself, so the panel takes a page only beside the bot's page
 * (`canTake`) and goes as soon as that page does (`appPresence`).
 *
 * ── Why the panel is the platform, framed ─────────────────────────────
 *
 * The platform's screens are singletons behind one router: App._showOnlyScreen
 * shows exactly one root, the discussion renders into ids the legacy chat
 * module owns, and every store is global. Showing the bot's page and one of
 * those pages at once natively would mean re-architecting the router. So
 * the panel is a same-origin <iframe> of the platform itself at
 * `/?panel=1#<route>`, in an embedded mode that draws no chrome (see
 * lib/side-panel-mode.ts and head.html) — the pages it shows are the real
 * pages, at their phone layout, with no second copy of any of them.
 *
 * ── What this file owns ────────────────────────────────────────────────
 *
 *   - WHEN a navigation goes to the panel (`canTake`): the bot's page on
 *     screen, a window from 768px wide, not chromeless, not inside the panel
 *     itself.
 *   - The two chokepoints that catch a navigation to a conversation BEFORE
 *     it lands: a capture-phase click on a link, and (where the browser has
 *     the Navigation API) a script's `location.hash = …`. Both refuse the
 *     navigation, so the top window's history is untouched — reverting a hash
 *     after the fact leaves a dead Back entry. The Messages store calls
 *     `take` directly. A request, a change or a decision never goes to the
 *     panel: its link is followed (above), and a click on one that names
 *     this site's whole address is followed here, in this document, rather
 *     than loading the shell afresh.
 *   - The panel's own history: a stack of the pages opened in it, then the
 *     climb to the list a page belongs to (./routes.ts parentRoute). It is kept
 *     HERE rather than in the browser's session history, because an iframe's
 *     entries are the top window's entries too — and Chromium keeps them after
 *     the frame is gone, as Back presses that do nothing.
 *   - Close (the column only). Expand, the page full width (the pill's ↗),
 *     went with the item's own page (11 Dec 2026): its address opens here.
 *   - Dropping the frame when the bot's page leaves the screen by any route:
 *     App._syncPlatformTabs, the one place that decides which screen is up,
 *     calls `appPresence`.
 *   - The top window's `?side=<route>` (SIDE_PARAM): the page the panel is
 *     showing, kept in the address with replaceState so a reload brings the
 *     panel back where it was. Written while the panel is open, removed when
 *     it closes or goes with the page. */

import { isEmbeddedPanel } from '../../lib/side-panel-mode';
import { CORNER_ATTR, panelEdge, STRIP_ATTR } from '../../lib/side-strip';
import { isBotChatRoute } from '../ai/door';
import {
  embeddedAllows,
  frameUrl,
  isPanelRoute,
  isPointer,
  isShellAddress,
  panelPage,
  parentRoute,
  routeFromUrl,
  samePage,
  titleFor,
  workshopItemOf,
} from './routes';
import { nativeThreadOf, sameThread, type NativeThread } from './native-thread';
import { forgetConversationRead } from '../messages/read-place';
import { INITIAL, sidePanelRefs, sidePanelStore } from './store.js';
import { DESKTOP_QUERY } from '../../lib/layout';
import { holdFixFlag, readFixFlag } from '../../lib/fix-flag';

/**
 * 1 Nov 2026: beside the Homeroom bot tab's page the panel is the column a
 * thread docks in, which the page draws from 768px (features/ai/), so it
 * takes a page there from 768px. Keep in step with the
 * `(max-width: 1023.98px)` rule for #platform-side-panel in
 * public/css/app.css.
 */
export const BESIDE_AI_QUERY = DESKTOP_QUERY;

/**
 * Whether a link to `route` opens in the panel: a panel page, and not the
 * chat with Homeroom bot, which only its tab draws (features/ai/door.ts) and
 * the router takes there.
 */
function panelTakes(route: string): boolean {
  return isPanelRoute(route) && !isBotChatRoute(route);
}

/**
 * Whether a LINK to `route` opens in the panel (the two chokepoints below):
 * a conversation. A request, a change or a decision is followed to its own
 * address instead, its project's Workshop with it open (12 Dec 2026).
 */
function linkTakes(route: string): boolean {
  return panelTakes(route) && !isItemRoute(route);
}

/** What the door says of the page it opens in the panel, for the column's header row. */
export interface PanelHint {
  /**
   * The project of the page being opened, as the door names it (the AI
   * tab's list: its row's tile and name). Beside that page the header row
   * draws it as the way to the project (./side-panel.tsx).
   */
  place?: { slug: string; name: string; icon_url?: string | null; icon_emoji?: string | null } | null;
  /**
   * What the page being opened is called, as the door names it (the AI
   * tab's row: a request's or a change's title). Beside that page the header
   * row titles the column with it while the panel is still on that page.
   */
  label?: string | null;
}

/**
 * The class on the panel DOCUMENT's <html> while the panel stands beside
 * the AI tab's page rather than an app. That page draws the panel as its
 * own column, with a × and the project over it (./side-panel.tsx), so
 * the page in it leaves out its own way back (app.css: the topic's
 * "‹ Workshop" chip), which would be a second one to somewhere else.
 */
export const BESIDE_AI_CLASS = 'side-panel-beside-ai';


interface AppLike {
  user?: unknown;
  chromeless?: boolean;
  currentApp?: string | null;
  currentTab?: string;
  embeddedPanel?: boolean;
  _isScreenVisible?: (id: string) => boolean;
  _rootUrl?: (hash?: string) => string;
  _routeFromHash?: () => void;
  navigateHome?: () => void;
  openAppTab?: (slug: string, tab?: string, opts?: unknown) => unknown;
}

interface EmbedLike {
  go?: (route: string) => void;
}

function app(): AppLike | null {
  return typeof window === 'undefined' ? null : ((window as unknown as { App?: AppLike }).App || null);
}

/** The panel document's own bridge, when its frame has booted that far. */
function embed(): EmbedLike | null {
  try {
    const win = sidePanelRefs.frame?.contentWindow as unknown as
      { UsernodeReact?: { sidePanelEmbed?: EmbedLike } } | null;
    return win?.UsernodeReact?.sidePanelEmbed || null;
  } catch {
    return null;
  }
}

// ── The panel's history, and the page it is headed for ─────────────────
//
// `stack` holds the pages opened in the panel before the one on screen, most
// recent last. `desired` is the page the panel should be showing — ahead of
// the document while it boots, equal to it afterwards. `ready` is whether the
// document has booted and can be told where to go.
let stack: string[] = [];
// A panel is a column of recent pages, not an archive: the oldest fall off.
const STACK_CAP = 30;
let desired: string | null = null;
let ready = false;
let reported = '';
// A reload's `?side=` being opened, once the app it stood beside is on screen.
let restoring = false;
// Set while this module navigates the TOP window itself (Expand, or a link the
// panel's document handed up), so the Navigation API intercept below lets it
// through instead of catching its own navigation.
let bypass = false;

function remember(route: string): void {
  // A `#name` channel reference is replaced by the channel it names; coming
  // back to it would only be sent on to that channel again.
  if (isPointer(route)) return;
  stack.push(route);
  if (stack.length > STACK_CAP) stack.splice(0, stack.length - STACK_CAP);
}

function publish(route: string, extra?: Record<string, unknown>): void {
  sidePanelStore.set({
    route,
    title: titleFor(route, reported),
    reported,
    canBack: stack.length > 0 || !!parentRoute(route),
    ...extra,
  });
  writeAddress(sidePanelStore.get().open ? route : null);
}

/** Is the panel beside the AI tab's page, rather than beside an app? */
export function isBesideAi(): boolean {
  const A = app();
  return !!A && typeof A._isScreenVisible === 'function' && A._isScreenVisible('ai-screen');
}

/**
 * Tell the panel's document which it is beside (BESIDE_AI_CLASS). Run as a
 * page is opened, when the document has routed its first page (before the
 * frame is shown) and whenever the screen beside it changes.
 */
function markBeside(): void {
  try {
    const root = sidePanelRefs.frame?.contentDocument?.documentElement;
    root?.classList.toggle(BESIDE_AI_CLASS, isBesideAi());
  } catch {
    /* a frame that is going away: the next one is marked when it reports */
  }
  markEdge();
}

/**
 * The width the top window must keep clear of iPhone Duo's column of system
 * chrome, published onto the panel document's root (#6970). The panel's own
 * document reads no insets (side-strip.ts NO_INSETS), so without this its
 * head card's ⋯, open as page and close sat under the clock while the top
 * window's headers padded themselves by `--ai-edge`. app.css pads the head
 * card by this property.
 */
export const EDGE_PROP = '--side-panel-edge';

/** The observer that keeps the frame's edge in step with the top root. */
let edgeObserver: MutationObserver | null = null;

function markEdge(): void {
  const px = typeof document === 'undefined' ? 0 : Math.round(panelEdge(document));
  const value = px > 0 ? `${px}px` : '';
  // A page the column draws itself (stage 4b of one thread host) is in this
  // document, under the same edge: the top root carries it for that page's
  // head card, as the frame's root does for a framed one. <html> is not
  // React's (main.tsx hydrates <body>).
  if (typeof document !== 'undefined') writeEdge(document.documentElement, value);
  try {
    const root = sidePanelRefs.frame?.contentDocument?.documentElement;
    if (root) writeEdge(root, value);
  } catch {
    /* a frame that is going away: the next one is marked when it reports */
  }
}

function writeEdge(root: HTMLElement | null | undefined, value: string): void {
  if (!root || !root.style) return;
  if ((root.style.getPropertyValue(EDGE_PROP) || '') === value) return;
  if (value) root.style.setProperty(EDGE_PROP, value);
  else root.style.removeProperty(EDGE_PROP);
}

/**
 * Follow the top root, so folding, turning, Split View and a resume move the
 * frame's edge too. `watchSideStrip` already rewrites these attributes on
 * every read (a resize, an inset change, RESUME_SETTLE_MS), so observing them
 * is the same information without a second set of device listeners. Started
 * once, the first time a frame is opened.
 */
function watchEdge(): void {
  if (edgeObserver || typeof MutationObserver === 'undefined') return;
  try {
    edgeObserver = new MutationObserver(() => markEdge());
    edgeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [STRIP_ATTR, CORNER_ATTR, 'style', 'dir'],
    });
  } catch {
    edgeObserver = null;
  }
}

// ── The panel in the top window's address ───────────────────────────────

/** The top window's query parameter naming the page the panel shows. */
export const SIDE_PARAM = 'side';

function paramKey(part: string): string {
  const key = part.split('=', 1)[0].replace(/\+/g, ' ');
  try { return decodeURIComponent(key); } catch { return key; }
}

/** The panel page a top-window query names, or null. */
export function sideRouteFrom(search: string): string | null {
  const raw = String(search || '').replace(/^\?/, '');
  for (const part of raw ? raw.split('&') : []) {
    if (paramKey(part) !== SIDE_PARAM) continue;
    let value = part.slice(part.indexOf('=') + 1).replace(/\+/g, ' ');
    try { value = decodeURIComponent(value); } catch { return null; }
    return part.includes('=') && embeddedAllows(value) ? value : null;
  }
  return null;
}

/**
 * Put `route` in the top window's address (null takes it out), in place: no
 * history entry, and every other parameter byte for byte, as the router's own
 * App._routeSearch keeps them. The router carries the query across its own
 * navigations, so this only has to follow the panel.
 */
function writeAddress(route: string | null): void {
  if (typeof window === 'undefined' || isEmbeddedPanel()) return;
  try {
    const loc = window.location;
    const raw = String(loc.search || '').replace(/^\?/, '');
    const kept = raw ? raw.split('&').filter((part) => part && paramKey(part) !== SIDE_PARAM) : [];
    if (route) kept.push(`${SIDE_PARAM}=${encodeURIComponent(route).replace(/%2F/gi, '/')}`);
    const search = kept.length ? `?${kept.join('&')}` : '';
    if (search === (loc.search || '')) return;
    window.history.replaceState(window.history.state, '', `${loc.pathname}${search}${loc.hash}`);
  } catch {
    /* an address that cannot be rewritten only loses the panel on reload */
  }
}

/**
 * The bot's page is on screen and the address names a panel page nobody has
 * opened yet — a reload, or Back to the page: open it. The page is revealed in
 * a transition after the router reports it, so this waits (briefly) for the
 * moment the panel may take a page, and gives up by taking the parameter out.
 */
function restoreFromAddress(): void {
  if (restoring || typeof window === 'undefined' || isEmbeddedPanel()) return;
  if (sidePanelStore.get().frameSrc || sidePanelStore.get().native) return;
  const route = sideRouteFrom(window.location.search);
  if (!route) return;
  restoring = true;
  let tries = 0;
  const attempt = () => {
    if (!restoring) return;
    if (sidePanelStore.get().frameSrc || sidePanelStore.get().native) { restoring = false; return; }
    if (sideRouteFrom(window.location.search) !== route) { restoring = false; return; }
    if (canTake(route)) {
      restoring = false;
      returning = true;
      try { open(route, null); } finally { returning = false; }
      return;
    }
    tries += 1;
    if (tries >= 20) {
      restoring = false;
      writeAddress(null);
      return;
    }
    window.setTimeout(attempt, 100);
  };
  window.setTimeout(attempt, 0);
}

/**
 * Back or Forward onto All workshop threads' own address, `#workshop`, whose
 * `?side=` names a page (12 Dec 2026): a conversation, or an item the page
 * gave no address of its own, was open beside the list when the person
 * left (a link to a thread followed from it, a tab), so it opens there again
 * rather than the column closing. Only while the panel is shut: the tab's
 * address followed with something open beside the list still closes it
 * (#6425). The tab's entry an item's own `#workshop/<kind>/…` address was
 * pushed over is left without `side=` (features/ai/ showAddress), so Back
 * to it still closes the column. Returns whether the panel has the page or
 * is waiting to take it (`restoreFromAddress`); the router closes the
 * column when it says no.
 */
export function returnTo(): boolean {
  if (typeof window === 'undefined' || isEmbeddedPanel()) return false;
  const route = sideRouteFrom(window.location.search);
  if (!route || !panelTakes(route) || isOpen()) return false;
  returning = true;
  try {
    if (take(route)) return true;
  } finally {
    returning = false;
  }
  restoreFromAddress();
  return true;
}

// 14 Dec 2026: Back or Forward to the page beside the list (`returnTo`),
// rather than a fresh open of one.
let returning = false;

function go(route: string): void {
  const target = embed();
  if (!target || typeof target.go !== 'function') return;
  try {
    target.go(route);
  } catch {
    /* a frame that is going away mid-call: the next open starts a new one */
  }
}

/**
 * May a navigation to a panel page go to the panel right now?
 *
 * Only in the TOP document, only while the Homeroom bot tab's page is up
 * (features/ai/: the panel takes the place of Main, the chat docked beside
 * the list, so a request opened from the list keeps the list), only from
 * 768px, and not in chromeless mode. Everywhere else every one of these
 * links navigates exactly as it always has.
 *
 * NEVER BESIDE A RUNNING APP (18 Nov 2026). A request, a change or a
 * conversation opened while an app ran used to open in this panel beside
 * the app. It was a fourth way to draw a thread, at a third of the window,
 * with two headers stacked over it; such a link now leaves the app and
 * opens the page itself, as a link to a community already did.
 *
 * BESIDE THE HOMEROOM BOT TAB, THE NATIVE APP TOO (1 Nov 2026). Unfolded and
 * held sideways, iPhone Duo draws the tab's page with Main docked, and a
 * request opened from its list took the whole screen instead of the
 * column's place. That page is a root with no back arrow, so the WebView's back swipe
 * is off there already (header/native-back-navigation.ts), and the column's
 * own × is the way back.
 */
export function canTake(route?: string | null): boolean {
  if (typeof window === 'undefined' || isEmbeddedPanel()) return false;
  const A = app();
  if (!A || !A.user || A.chromeless) return false;
  if (typeof A._isScreenVisible !== 'function' || !A._isScreenVisible('ai-screen')) return false;
  try {
    if (window.matchMedia(BESIDE_AI_QUERY).matches) return true;
  } catch {
    return false;
  }
  // UNDER 768px, A REQUEST, A CHANGE OR A DECISION ONLY (11 Dec 2026). The
  // item's own page is retired (its addresses open its project's Workshop),
  // so a row of All workshop threads opens its item in the column on a phone
  // too, over the list, as a thread is drawn there. A conversation keeps its
  // own screen on a phone.
  return !!route && isItemRoute(route);
}

/** Is `route` a request's, a change's or a decision's page? */
function isItemRoute(route: string): boolean {
  const kind = panelPage(route)?.kind;
  return kind === 'issue' || kind === 'proposal' || kind === 'change';
}

/**
 * Open `route` in the panel if this is a moment the panel takes it. Returns
 * whether it did, so a caller that asked falls through to its ordinary
 * navigation when it did not.
 */
export function take(route: string, hint?: PanelHint | null): boolean {
  if (!panelTakes(route) || !canTake(route)) return false;
  open(route, hint || null);
  return true;
}

/**
 * Stage 4a of one thread host (./native-thread.ts): draw `native` in the
 * column itself. A frame the column had goes (the next framed page boots a
 * new one); the page it showed stays somewhere Back comes back to.
 */
function openNative(route: string, native: NativeThread, hint: { place: PanelHint['place']; label: string | null }): void {
  const s = sidePanelStore.get();
  if (!s.open) stack = [];
  else if (s.route && !samePage(s.route, route)) remember(s.route);
  if (!samePage(s.route, route)) reported = '';
  desired = route;
  ready = false;
  sidePanelStore.set({
    open: true,
    native: sameThread(s.native, native) ? s.native : native,
    frameSrc: null,
    loading: !sameThread(s.native, native),
  });
  publish(route, { place: hint.place, label: hint.label ? { route, text: hint.label } : null });
  markEdge();
}

/** Boot a panel document at `route`, the column drawing it framed. */
function bootFrame(route: string): void {
  const s = sidePanelStore.get();
  ready = false;
  desired = route;
  sidePanelStore.set({
    open: true,
    native: null,
    frameSrc: frameUrl(route, window.location.search),
    frameKey: s.frameKey + 1,
    loading: true,
  });
}

/**
 * Put `route` in the panel, starting its document if there is none yet.
 *
 * 14 Dec 2026: the bot tab's Fix it (`?fix=<change id>` after the item's
 * route, lib/fix-flag.ts) is not part of which page it is. Left on, the item
 * was not known as one (`nativeThreadOf`), so it was framed, the framed page
 * took the item's address to its project's Workshop, and the tab followed it
 * there. The item opens here without it, and the flag is held for its thread
 * as the router holds a page's own: on a fresh open only, so a reload or Back
 * (`returning`) never writes the bot's message again, and it never reaches
 * `?side=`.
 */
export function open(route: string, given?: PanelHint | null): void {
  watchEdge();
  const fix = readFixFlag(`#${route}`);
  if (fix) {
    route = fix.rest.replace(/^#/, '');
    if (!returning) holdFixFlag(fix.changeId);
  }
  // 14 Dec 2026: a fresh open (a row, the bell, a link) is written over the
  // entry on screen (`?side=`, writeAddress), so where that entry kept a
  // conversation being read is not this open's: it opens at the end. Back
  // (`returnTo`) and a reload (`restoreFromAddress`) keep it, and the
  // conversation opens where it was read (../messages/read-place.ts).
  if (!returning) forgetConversationRead();
  const s = sidePanelStore.get();
  const { place = null, label = null } = given || {};
  const native = nativeThreadOf(route);
  if (native) {
    openNative(route, native, { place, label });
    return;
  }
  if (!s.frameSrc) {
    // From a page the column drew itself, that page is somewhere to come back to.
    if (s.native && s.open && s.route && !samePage(s.route, route)) remember(s.route);
    else stack = [];
    reported = '';
    ready = false;
    desired = route;
    sidePanelStore.set({
      open: true,
      native: null,
      frameSrc: frameUrl(route, window.location.search),
      frameKey: s.frameKey + 1,
      loading: true,
    });
    publish(route, { place, label: label ? { route, text: label } : null });
    return;
  }
  // A panel the viewer had closed starts a fresh history; an open one keeps
  // the page it was on as somewhere to come back to.
  if (!s.open) stack = [];
  else if (s.route && !samePage(s.route, route)) remember(s.route);
  if (!samePage(s.route, route)) reported = '';
  desired = route;
  sidePanelStore.set({ open: true });
  publish(route, { place, label: label ? { route, text: label } : null });
  markBeside();
  if (ready) go(route);
}

/**
 * 24 Nov 2026 (mobile 04): the page just put in the panel opens at one of
 * its thread's messages, the one that named the viewer with @ (the Homeroom
 * bot tab's Reply). The panel is its own document, so the request goes to
 * that document's GroupChat (public/js/group-chat.js revealInThread), which
 * waits for the thread that holds the message: now when the document is up,
 * else once it has booted. A request not passed on within REVEAL_MS lapses.
 */
const REVEAL_MS = 20000;
let reveal: { slug: string; id: number; at: number } | null = null;
export function revealMessage(slug: string, messageId: number): void {
  if (!slug || !(Number(messageId) > 0)) return;
  reveal = { slug, id: Number(messageId), at: Date.now() };
  passReveal();
}
function passReveal(): void {
  if (!reveal || !ready) return;
  const want = reveal;
  if (Date.now() - want.at > REVEAL_MS) { reveal = null; return; }
  try {
    const gc = (sidePanelRefs.frame?.contentWindow as unknown as
      { GroupChat?: { revealInThread?: (slug: string, id: number) => void } } | null)?.GroupChat;
    if (!gc?.revealInThread) return;
    reveal = null;
    gc.revealInThread(want.slug, want.id);
  } catch {
    reveal = null;
  }
}

/**
 * Close: the panel only. The frame stays, so reopening is a navigation; a
 * thread the column drew itself goes with it (its host lets the thread go).
 */
export function close(): void {
  stack = [];
  const s = sidePanelStore.get();
  if (s.open || s.native) sidePanelStore.set({ open: false, native: null });
  writeAddress(null);
}

/** Drop the panel and its document — the app it stood beside is gone. */
export function drop(): void {
  stack = [];
  desired = null;
  ready = false;
  reported = '';
  // The address is cleared only when there was a panel (or a reload's panel
  // on its way) to clear: the router reports "no app on screen" on its way
  // through boot, before it reaches the app a reloaded address names, and
  // that must not take the panel's page out from under it.
  const pending = restoring;
  restoring = false;
  const s = sidePanelStore.get();
  if (!s.frameSrc && !s.native && !s.open && !s.route) {
    if (pending) writeAddress(null);
    return;
  }
  writeAddress(null);
  sidePanelStore.set({ ...INITIAL, frameKey: s.frameKey });
}

/**
 * Back: the page opened before this one, and once those are spent, the list
 * this page belongs to — a thread to Messages (a piece of work has none here:
 * its community is never the panel's). The control is hidden when there is
 * neither.
 */
export function back(): void {
  const s = sidePanelStore.get();
  if (!s.open || !s.route) return;
  const target = stack.pop() || parentRoute(s.route);
  if (!target) {
    publish(s.route);
    return;
  }
  reported = '';
  desired = target;
  // Stage 4a: a page the column draws itself, or a framed page after one.
  const native = nativeThreadOf(target);
  if (native) {
    sidePanelStore.set({ native: sameThread(s.native, native) ? s.native : native, frameSrc: null, loading: !sameThread(s.native, native) });
    ready = false;
  } else if (!s.frameSrc) {
    bootFrame(target);
  }
  publish(target);
  if (ready) go(target);
}

/**
 * Navigate the top window to `route` with its ordinary routing, as a real
 * history entry. Pushed and routed here rather than by assigning the hash, so
 * it runs once and at once instead of on a later hashchange. `replace` trades
 * the entry on screen for `route` instead, for a page handed up from the
 * panel that takes the place of the address it was opened from (#7140).
 */
function navigateTop(route: string, options?: { replace?: boolean }): void {
  const A = app();
  if (!A) return;
  bypass = true;
  try {
    if (!route) {
      A.navigateHome?.();
      return;
    }
    const url = typeof A._rootUrl === 'function' ? A._rootUrl(`#${route}`) : `/#${route}`;
    if (options && options.replace) window.history.replaceState(null, '', url);
    else window.history.pushState(null, '', url);
    A._routeFromHash?.();
  } finally {
    bypass = false;
  }
}

/**
 * Open in workshop (#6380): the project's Workshop, with this request, change
 * or decision open in the panel beside its list, the way its own row opens it
 * there (frontend/src/features/dev-board/workshop/).
 *
 * 11 Dec 2026: by the item's own address, which is that (App.
 * _leaveTopicForWorkshop): the item has no page of its own any more, so a
 * window too narrow for the panel beside the list draws it over the list
 * instead of sending it to one. The column goes with the page it was showing.
 */
export function openInWorkshop(): void {
  const route = sidePanelStore.get().route;
  const item = route ? workshopItemOf(route) : null;
  if (!item || !route) return;
  navigateTop(route.split('?')[0]);
  if (sidePanelStore.get().open || sidePanelStore.get().frameSrc) drop();
}

/**
 * The router's word on whether the Homeroom bot tab's page is still on
 * screen, from App._syncPlatformTabs — every route away from it passes
 * through there: a tab, the peeked rail, Back, Expand, chromeless, the
 * signed-out shell, and opening an app (18 Nov 2026: the panel no longer
 * stays beside one). The name is the one the router has always called.
 */
export function appPresence(onBotPage: boolean): void {
  if (!onBotPage) drop();
  else {
    restoreFromAddress();
    markBeside();
  }
}

/** Is the panel on screen (the viewer has it open)? */
export function isOpen(): boolean {
  const s = sidePanelStore.get();
  return !!(s.open && (s.frameSrc || s.native));
}

// ── What the panel's document tells this one (./embedded.ts) ───────────

/** Its first page is routed: show it, or send it where the viewer went since. */
function embeddedReady(route: string, title: string): void {
  const s = sidePanelStore.get();
  if (!s.frameSrc) return;
  ready = true;
  reported = title || '';
  // Before the frame is shown, so its page never draws a way back it is
  // about to put away.
  markBeside();
  sidePanelStore.set({ loading: false });
  if (desired && !samePage(desired, route)) {
    reported = '';
    publish(desired);
    go(desired);
    return;
  }
  if (route) {
    desired = route;
    publish(route);
  }
  // Mobile 04: a message the page should open at, asked for while the
  // panel's document was still booting.
  passReveal();
}

/**
 * It moved, or retitled. `push` is a navigation the viewer made INSIDE the
 * panel, which Back comes back from; anything else is the same page settling
 * (a canonical address, a title that loaded).
 */
function embeddedNavigated(route: string, title: string, push: boolean): void {
  const s = sidePanelStore.get();
  if (!s.frameSrc || !ready || !route) return;
  if (push && s.route && !samePage(s.route, route)) remember(s.route);
  reported = title || '';
  desired = route;
  publish(route);
}

/**
 * The panel never runs an app. Its document hands an app's App tab up here,
 * and the top window opens it, which leaves the bot's page and so drops the
 * panel (18 Nov 2026: it no longer stays beside the app).
 */
function embeddedOpenApp(slug: string): void {
  window.setTimeout(() => {
    const A = app();
    if (!A || !slug) return;
    A.openAppTab?.(slug, 'app');
  }, 0);
}

/**
 * A link inside the panel to somewhere the panel does not go — a profile, a
 * tab, Settings: the top window goes there, which leaves the app (and so
 * drops the panel), exactly as following it from the app's own menu would.
 * On the top window's own turn of the event loop, never inside the call from
 * the frame that is about to be removed.
 */
function embeddedLeave(route: string): void {
  window.setTimeout(() => navigateTop(route), 0);
}

/** A `history.back()` inside the panel's document is the panel's Back. */
function embeddedBack(): void {
  window.setTimeout(back, 0);
}

/**
 * A link inside a framed conversation to a request, a change or a decision
 * (stage 5 of one thread host): the panel's document never draws one, and
 * hands it up here. It is followed like any link to a thread (12 Dec 2026):
 * the top window goes to its address, its project's Workshop with it open,
 * as a new history entry, and leaving this page drops the panel. The entry
 * it leaves keeps the conversation in its `?side=`, so Back opens it here
 * again (`returnTo`). On the top window's own turn, never inside the call
 * from the frame that is about to go.
 */
function embeddedOpen(route: string): void {
  window.setTimeout(() => { if (route) navigateTop(route); }, 0);
}

/**
 * #7140: a page the panel's document must not draw — the Homeroom bot tab,
 * whose list belongs to the top window — is handed up by the frame. The top
 * REPLACES its own entry with it, so the thread takes the place of the
 * address it was opened from and leaves no Back step of its own. On the top
 * window's own turn, never inside the frame's call: that frame is dropped as
 * the bot page's thread takes the column.
 */
function embeddedSwap(route: string): void {
  window.setTimeout(() => navigateTop(route, { replace: true }), 0);
}

export const embeddedApi = {
  ready: embeddedReady,
  navigated: embeddedNavigated,
  openApp: embeddedOpenApp,
  leave: embeddedLeave,
  open: embeddedOpen,
  back: embeddedBack,
  swap: embeddedSwap,
};

// ── The two chokepoints ──────────────────────────────────────────────────

/**
 * A plain click on a link to a conversation, in the top document, or to a
 * request, a change or a decision, followed to its own address. Capture phase
 * on `window`, so it runs before any handler below it and before the browser
 * follows the link: `preventDefault` here is what keeps the top window's
 * history untouched. Propagation is NOT stopped — the mark menu's rows still
 * dismiss their sheet in their own handler — and NavLink-bound handlers see
 * `defaultPrevented` and stand down (NavLink.isNativeClick).
 *
 * Modified clicks (a new tab or window) and links with a target or a download
 * are the browser's, exactly as before.
 */
export function onClickCapture(e: MouseEvent): void {
  if (e.defaultPrevented || e.button !== 0) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const origin = window.location.origin;
  const target = e.target as Element | null;
  const a = (target && typeof target.closest === 'function'
    ? target.closest('a[href]') : null) as HTMLAnchorElement | null;
  if (!a) return;
  // THE HEADER'S ✕ LEAVES THE APP, whatever it names. It goes back to the
  // page the app was opened from (App.closeApp), and its href names that page
  // for a modified click — a thread or a Workshop card as often as not, which
  // is a panel page. Taken here, closing the app would open that page BESIDE
  // it instead. The rail's tabs and the ✕ are the two ways out (#2854).
  // The app menu's "Go to community" is a third, and needs nothing here: a
  // community's page is never the panel's (./routes.ts), so its link is
  // followed full width like any other.
  if (a.id === 'back-btn' || a.id === 'app-menu-row-workshop') return;
  if (a.target && a.target !== '_self') return;
  if (a.hasAttribute('download')) return;
  if (!isShellAddress(a.href, origin)) return;
  const route = routeFromUrl(a.href);
  if (!panelTakes(route) || !canTake(route)) return;
  // A request, a change or a decision: followed to its own address. A link
  // within this document (`#app/…`) is left to the browser and to the
  // page's own handlers (group-chat.js's reference chips follow theirs
  // themselves), exactly as on any other page: one history entry. One that
  // names this site's whole address (a bot's message writes them so) would
  // load the shell afresh, so it is followed here, in this document.
  if (!linkTakes(route)) {
    if (sameDocument(a.href)) return;
    e.preventDefault();
    navigateTop(route);
    return;
  }
  e.preventDefault();
  open(route, null);
}

/** Does `href` differ from this document's address only in its fragment? */
function sameDocument(href: string): boolean {
  try {
    const here = window.location;
    const url = new URL(href, here.href);
    return url.origin === here.origin && url.pathname === here.pathname && url.search === here.search && !!url.hash;
  } catch {
    return false;
  }
}

interface NavigateEventLike {
  navigationType?: string;
  hashChange?: boolean;
  cancelable?: boolean;
  downloadRequest?: string | null;
  formData?: unknown;
  destination?: { url?: string };
  preventDefault(): void;
}

/**
 * A script's `location.hash = '#…'` to a conversation, where the browser has
 * the Navigation API: refused before it lands, and opened in the panel. Only
 * PUSHES, never a traversal — the browser's Back to a page the viewer was on
 * before opening the app is not "following a link", it is leaving the app.
 */
export function onNavigate(e: NavigateEventLike): void {
  if (bypass) return;
  if (e.navigationType !== 'push' || !e.hashChange || !e.cancelable) return;
  if (e.downloadRequest || e.formData) return;
  const url = e.destination && e.destination.url;
  if (!url) return;
  const route = routeFromUrl(url);
  if (!linkTakes(route) || !canTake(route)) return;
  e.preventDefault();
  open(route, null);
}

/** Install both chokepoints. The top document only. */
export function installIntercepts(win: Window): void {
  if (isEmbeddedPanel()) return;
  win.addEventListener('click', onClickCapture, true);
  const nav = (win as unknown as {
    navigation?: { addEventListener?: (type: string, fn: (e: NavigateEventLike) => void) => void };
  }).navigation;
  if (nav && typeof nav.addEventListener === 'function') {
    nav.addEventListener('navigate', onNavigate);
  }
}

/** The bridge: window.UsernodeReact.sidePanel (see ./mount.ts). */
export const SidePanel = {
  canTake,
  take,
  returnTo,
  open,
  close,
  revealMessage,
  drop,
  back,
  openInWorkshop,
  appPresence,
  isOpen,
  embedded: embeddedApi,
};

/** For tests: forget everything between cases. */
export function _resetForTests(): void {
  stack = [];
  desired = null;
  ready = false;
  reported = '';
  bypass = false;
  restoring = false;
  edgeObserver?.disconnect();
  edgeObserver = null;
  sidePanelStore.set({ ...INITIAL });
  sidePanelRefs.frame = null;
}
