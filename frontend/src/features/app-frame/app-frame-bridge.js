/**
 * The App tab's app-frame bridge (#1085 chunk H, step 2).
 *
 * Split out of ./mount.ts, and plain JS with no React import, for one reason:
 * tests/app-frame-identity.test.js drives THIS code — the real bridge over the
 * real store — against the real public/js/app-view.js. An identity guarantee
 * asserted against a re-implementation is not an identity guarantee.
 *
 * `public/js/app-view.js` calls every method here by name through
 * `AppView._appFrame()`, which resolves `window.UsernodeReact.appFrame` or falls
 * back to `AppView._appFrameDom` — an adapter with this exact API that keeps
 * writing `#app-content` by hand for contexts where this bundle is not present.
 * Exactly one of the two is live in any context, so no node ever has two
 * writers.
 *
 * ── The one method whose answer differs between the two adapters ──────────
 *
 * `keeps({ slug, src })`. The React bridge says yes when the mounted frame is
 * already this app at already this url, which is what makes a tab switch and a
 * chromeless exit free. The DOM adapter says no, always: it has no frame that
 * survives an `#app-content` write, so "rebuild" is the only truthful answer it
 * can give — and that is exactly the pre-chunk-H behaviour the vm-context tests
 * pin. The difference is the point of the chunk, not a leak.
 */

import {
  appFrameRefs, appFrameStore, COVER_DEFAULTS, keepAliveLimit, liveAppSlugs,
} from './app-frame-store.js';
import {
  allowAttribute, BASE_ALLOW, isSafeAppFrameSrc, sameFrameDocument, sameFrameSrc,
} from './app-frame-policy.js';
import { appActivity } from './app-activity.js';

/** Frames created. A tab switch must NEVER move this. */
let mounts = 0;
/**
 * Genuine `src` assignments on #app-iframe — i.e. document loads.
 *
 * tests/app-frame-identity.test.js's core assertion: every state change that is
 * not a navigation (tab switch, chromeless enter/exit, staging preview open and
 * close, surface flip, cover reveal) must leave this untouched AND leave the
 * element the same object; a token refresh moves it by exactly one, on that
 * same element.
 */
let navigations = 0;
/** #2902: the last `seq` handed out — see `seq` in ./app-frame-store.js. */
let frames = 0;

/**
 * #2902: the slug whose mounted frame was RESUMED — brought back from being
 * kept alive, document untouched — and has not navigated since. renderAppTab
 * adopts such a frame even though the src it would build carries a newer
 * token than the one the document booted with; see `resumed()`.
 */
let resumedSlug = '';

/** The mounted frame, as a kept-alive record (#2902). */
const keptRecord = (s) => ({
  slug: s.slug,
  seq: s.seq,
  background: s.background,
  sandboxReady: s.sandboxReady,
  allow: s.allow,
  navigatedAt: s.navigatedAt,
  title: s.title,
  build: s.build,
});

/**
 * Is a document loaded on build `have` known to be older than build `want`?
 * Only a KNOWN mismatch says so: a frame stamped with no build, or a caller
 * that knows none, is not a reason to throw the user's document away.
 */
const otherBuild = (have, want) => !!have && !!want && have !== want;

/**
 * Tell an app's document it has been hidden, or shown again (#2902). The
 * shared bridge (public/usernode-bridge/v1/bridge.js) pauses the page's audio
 * and video on `hidden` and resumes what it paused on `visible`, and fires
 * `usernode:visibility-changed` for anything else an app wants to stop. A
 * frame kept alive behind the one on screen must not keep playing into the
 * room. Best-effort: a document without the bridge simply ignores it.
 */
function announce(el, visible) {
  try {
    el?.contentWindow?.postMessage({ __usernode_visibility: visible ? 'visible' : 'hidden' }, '*');
  } catch { /* a frame mid-teardown has nothing to tell */ }
}

/**
 * ── The first navigation of a new frame (2 Nov 2026) ─────────────────────
 *
 * WebKit (the iOS app's web view, and Safari) decides whether a frame's
 * navigation may be answered by a service worker from the sandbox flags of
 * the document the frame HOLDS, not the ones it navigates with. A new frame
 * holds the fully restricted pending blank (see ./app-frame-policy.js), so
 * its first app load went past the app's own worker every time: on the iOS
 * 26.4 simulator, Todo List's first open read `controller` null and
 * `workerStart` 0, and a frame switched from `sandbox=""` to the app sandbox
 * even 200 ms before its `src` was the same. A reload of that frame, a frame
 * made with the app sandbox, or one with none, was served by the worker. So
 * an app that precaches its own shell never opened offline, and the bridge
 * said "not-ready" on every open.
 *
 * So the first navigation goes through an empty `data:` document, loaded
 * under the app sandbox, and `src` is assigned once it is in (4-13 ms
 * measured). A data: document has an opaque origin whatever
 * `allow-same-origin` says, so it is not the escapable same-origin blank the
 * pending sandbox is there to avoid, and it holds and runs nothing. Its
 * `load` is stopped in the capture phase, so none of the frame's own load
 * listeners (the reveal ladder, AppView's onload, appActivity) take it for
 * the app's. Neither WebKit nor Chromium added a history entry for it.
 */
const PRIMER_SRC = 'data:text/html,';
/** The longest a primed frame waits for that document before navigating anyway. */
const PRIMER_CAP_MS = 1000;
/** Frames whose empty document is on its way, and the `src` each goes to next. */
const primers = new WeakMap();

/** The one assignment of an app frame's `src`: setSrc's, directly or once primed. */
function navigate(el, src) {
  el.src = src;
}

/**
 * Load the empty document into `el`, then point it at `src`. False when the
 * frame's window cannot be navigated from here (never so in a browser), and
 * the caller assigns `src` itself, as it always did.
 */
function prime(el, src) {
  const doc = el.ownerDocument;
  let location = null;
  try { location = el.contentWindow ? el.contentWindow.location : null; } catch { location = null; }
  if (!doc || typeof doc.addEventListener !== 'function'
      || !location || typeof location.replace !== 'function') return false;
  const job = { src, timer: null };
  const done = () => {
    if (primers.get(el) !== job) return;
    primers.delete(el);
    doc.removeEventListener('load', swallow, true);
    clearTimeout(job.timer);
    // A frame let go meanwhile has nowhere to go; a kept one still loads.
    if (el.isConnected) navigate(el, job.src);
  };
  function swallow(event) {
    if (event.target !== el) return;
    event.stopPropagation();
    done();
  }
  primers.set(el, job);
  doc.addEventListener('load', swallow, true);
  job.timer = setTimeout(done, PRIMER_CAP_MS);
  try { location.replace(PRIMER_SRC); } catch { done(); }
  return true;
}

// The frame's document address: its `src`, or the one a primed frame is
// about to be given.
const srcOf = (el) => (el && typeof el.getAttribute === 'function' ? el.getAttribute('src') : null)
  || (el && primers.has(el) ? primers.get(el).src : '') || '';

/**
 * A stale mounted frame (see `markStale`) that is not on screen: parked behind
 * its own Workshop, about to be shown again. Bringing it back is the next open,
 * which loads the new build. While it IS on screen a render leaves it alone:
 * reloading the app under the viewer is the Improve offer's call, not ours.
 */
const returning = (s) => !!s.stale && !s.active;

/** #7753: how long `handToken` waits for the app's bridge to take the token. */
export const TOKEN_ACK_MS = 4000;

export const appFrameBridge = {
  /**
   * Show the frame host with a frame for `slug`, optionally behind a launch
   * cover. Mounting the app that is ALREADY mounted only re-activates it —
   * `slug` is unchanged, so React keeps the element.
   *
   * Returns whether a frame element is live afterwards, which is what
   * `beginLaunch` needs before it can arm the reveal ladder on it. The store's
   * flush is `flushSync` (see ./mount.ts), so the ref is registered by the time
   * this returns.
   */
  mount({ slug, cover = null, faded = true, title = '' } = {}) {
    if (!slug) return false;
    const current = appFrameStore.get();
    const sameFrame = current.slug === slug;
    // The frame's accessible name (QA 2026-09-24 Q20): the caller's app name,
    // else the launch cover's, else whatever this app's frame already had.
    const named = title || (cover && cover.name) || '';
    if (sameFrame) {
      appFrameStore.set({
        active: true,
        faded: !!faded,
        cover: cover ? { ...COVER_DEFAULTS, ...cover } : null,
        title: named || current.title,
      });
      return !!appFrameRefs.iframe;
    }
    // #2902: a DIFFERENT app. The one mounted now is not dropped — if it ever
    // loaded a document it is kept alive, hidden, at the front of the kept
    // list, and the least recently used beyond the limit are let go. If the
    // app being mounted is itself kept, its element comes back (same `key`, so
    // React keeps the node) with the attributes its document was loaded with.
    const restored = current.kept.find((k) => k.slug === slug) || null;
    let kept = current.kept.filter((k) => k.slug !== slug);
    // A stale frame (see markStale) is let go rather than kept: it is a build
    // that has since been replaced, and the next open should load the new one.
    if (current.slug && current.navigatedAt && !current.stale) kept = [keptRecord(current), ...kept];
    kept = kept.slice(0, Math.max(0, keepAliveLimit() - 1));
    if (!restored) mounts += 1;
    const outgoing = current.slug ? appFrameRefs.iframe : null;
    resumedSlug = '';
    appFrameStore.set({
      slug,
      seq: restored ? restored.seq : (frames += 1),
      active: true,
      faded: !!faded,
      // A DIFFERENT app starts from the ungated base. setSrc recomputes it
      // before the navigation that would use it, so this is belt-and-braces
      // rather than the gate — but the belt is one line and what it guards
      // against is one app's camera grant sitting on another app's frame.
      background: restored ? restored.background : '',
      sandboxReady: restored ? restored.sandboxReady : false,
      allow: restored ? restored.allow : BASE_ALLOW,
      navigatedAt: restored ? restored.navigatedAt : 0,
      title: named || (restored && restored.title) || '',
      build: restored ? restored.build : '',
      stale: false,
      cover: cover ? { ...COVER_DEFAULTS, ...cover } : null,
      kept,
    });
    if (outgoing && kept.some((k) => k.slug === current.slug)) announce(outgoing, false);
    return !!appFrameRefs.iframe;
  },

  /**
   * #2902: bring `slug`'s frame back exactly as it was left — no cover, no
   * navigation, the same document. True when there was one to bring back:
   * the app's frame is mounted or kept, it has loaded a document, and that
   * load is younger than `maxAgeMs` (the caller passes the token refresh
   * period, past which the document's token is due a refresh anyway and a
   * reload is what would have happened had it stayed on screen). False
   * leaves everything as it was, and the caller launches the ordinary way.
   *
   * `build` is the commit the app is on now, as far as the caller knows. A
   * frame that loaded a different one is a previous build, and is not brought
   * back even if every event that should have let it go was missed (a phone
   * asleep, a dropped socket). A stale frame (see markStale) never is.
   */
  resume(slug, { maxAgeMs = 0, build = '' } = {}) {
    if (!slug) return false;
    const current = appFrameStore.get();
    const fresh = (at) => at > 0 && (!maxAgeMs || Date.now() - at < maxAgeMs);
    if (current.slug === slug) {
      if (!appFrameRefs.iframe || !current.sandboxReady || !fresh(current.navigatedAt)
          || current.stale || otherBuild(current.build, build)) return false;
      appFrameStore.set({ active: true, faded: false, cover: null });
    } else {
      const kept = current.kept.find((k) => k.slug === slug);
      if (!kept || !kept.sandboxReady || !fresh(kept.navigatedAt)
          || otherBuild(kept.build, build)) return false;
      appFrameBridge.mount({ slug, faded: false });
      if (appFrameStore.get().slug !== slug || !appFrameRefs.iframe) return false;
    }
    resumedSlug = slug;
    appActivity.adoptFrame({ slug, frame: appFrameRefs.iframe, src: srcOf(appFrameRefs.iframe) });
    // Keep the visibility signal last. Existing app documents observe resume
    // on this edge, and the frame identity contract pins it as the final
    // lifecycle message; the readiness probe is independent and scoped.
    announce(appFrameRefs.iframe, true);
    return true;
  },

  /**
   * #2902: was the mounted frame for `slug` resumed, and has it not navigated
   * since? Such a frame is the user's document as they left it, and a render
   * must adopt it rather than rebuild it — see renderAppTab.
   *
   * Not a stale one coming back from behind another screen (see markStale):
   * that is the next open, and it loads the new build.
   */
  resumed(slug) {
    return !!slug && resumedSlug === slug && appFrameStore.get().slug === slug
      && !!appFrameRefs.iframe && !returning(appFrameStore.get());
  },

  /** #2902: every app with a live frame, mounted first. */
  liveSlugs() {
    return liveAppSlugs(appFrameStore.get());
  },

  /** #2902: ms since the mounted frame last navigated; 0 if it has not. */
  navigatedAgo() {
    const at = appFrameStore.get().navigatedAt;
    return at ? Math.max(0, Date.now() - at) : 0;
  },

  /**
   * Is the mounted frame already this app at this url? A `true` here is a
   * render that must touch nothing at all.
   */
  keeps({ slug, src } = {}) {
    if (!slug || !src) return false;
    const el = appFrameRefs.iframe;
    if (!el) return false;
    const current = appFrameStore.get();
    // A stale frame coming back from behind another screen is the next open,
    // and loads the new build (see markStale).
    if (returning(current)) return false;
    // #3257: a theme toggle since the frame loaded is not a new url.
    return current.slug === slug && sameFrameSrc(srcOf(el), src);
  },

  /**
   * #7733: would mounting `src` throw away the document the viewer is USING?
   *
   * `keeps` answers "nothing to do"; this answers "nothing must change". A
   * re-minted token, a dropped connection, or a source address built without
   * one are all a different src and the same document, and reloading that
   * restarts whatever is running inside another developer's app: a game round,
   * a half-filled form, a live match. It is true only for a frame that is
   * mounted, on screen and loaded with a token (see sameFrameDocument).
   *
   * A stale frame parked behind another screen is NOT held: coming back to it
   * is the next open, and loads the new build (`returning`).
   */
  keepsLive({ slug, src } = {}) {
    if (!slug || !src) return false;
    const el = appFrameRefs.iframe;
    if (!el) return false;
    const current = appFrameStore.get();
    if (current.slug !== slug) return false;
    if (!current.sandboxReady || !(current.navigatedAt > 0)) return false;
    if (returning(current)) return false;
    return sameFrameDocument(srcOf(el), src);
  },

  /**
   * #7733: tell the app on screen that a new version of it is live, so it can
   * pick its own safe moment to load it (the end of a round, the end of a
   * save). Best-effort, like `announce()`: an app that ignores the message
   * simply sees the new version the next time it is opened. The shared bridge
   * turns this into a `usernode:update-ready` event on the app's window.
   */
  announceUpdateReady(slug, build = '') {
    if (!slug || appFrameStore.get().slug !== slug) return false;
    const el = appFrameRefs.iframe;
    if (!el) return false;
    try {
      el.contentWindow?.postMessage({ __usernode_update_ready: true, build: String(build || '') }, '*');
      return true;
    } catch { return false; }
  },

  /**
   * #7753: hand the app's document a newer sign-in token WITHOUT navigating it.
   *
   * Navigating the frame to an address with the new `?token=` is a full reload:
   * a game in progress went back to its first screen every 45 minutes. So the
   * token is posted to the document instead, and the shared bridge
   * (public/usernode-bridge/v1/bridge.js, "token renew") puts it where the app
   * reads it and answers `{ __usernode_token: 'renewed' }`.
   *
   * Only for the frame `keepsLive` would keep (this app, loaded WITH a token,
   * the same document token aside), and only to the origin that document was
   * opened at: `postMessage`'s target origin, so a frame that has somehow left
   * the app's origin is never given its token.
   *
   * Resolves true once that frame's bridge said it took the token; false at
   * once when there is nothing to hand it to, or after TOKEN_ACK_MS with no
   * answer (an app without the bridge, an old copy of it, a token for another
   * person). On false the caller navigates, as it always did.
   */
  handToken({ slug, src, token } = {}) {
    if (!token || !appFrameBridge.keepsLive({ slug, src })) return Promise.resolve(false);
    const el = appFrameRefs.iframe;
    const win = el?.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
    const child = el?.contentWindow;
    let origin = '';
    try { origin = new URL(srcOf(el)).origin; } catch { origin = ''; }
    if (!win || typeof win.addEventListener !== 'function' || !child || !origin || origin === 'null') {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let timer = null;
      const finish = (ok) => {
        win.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(ok);
      };
      function onMessage(e) {
        if (e.source !== child || e.origin !== origin) return;
        if (!e.data || e.data.__usernode_token !== 'renewed') return;
        finish(true);
      }
      win.addEventListener('message', onMessage);
      timer = setTimeout(() => finish(false), TOKEN_ACK_MS);
      try {
        child.postMessage({ __usernode_token: 'renew', token: String(token) }, origin);
      } catch {
        finish(false);
      }
    });
  },

  /** Reveal the (already mounted) frame host — the App tab is on screen again. */
  activate() {
    if (!appFrameStore.get().slug) return false;
    appFrameStore.set({ active: true });
    return true;
  },
  /**
   * Hide the frame host and hand #app-content back to whatever is painting
   * there (Dev mode, a status placeholder). The frame stays mounted and the app
   * keeps running — see the `active` note in ./app-frame-store.js.
   */
  park() {
    appFrameStore.set({ active: false });
  },
  isActive() {
    return appFrameStore.get().active;
  },
  /**
   * Drop the mounted frame entirely: there is no running app behind it worth
   * keeping (a placeholder, a screenshot state). Frames kept alive for OTHER
   * apps stay as they are.
   */
  unmount() {
    resumedSlug = '';
    appActivity.detachFrame(appFrameRefs.iframe);
    appFrameStore.set({
      slug: '', active: false, faded: true, background: '', sandboxReady: false,
      allow: BASE_ALLOW, cover: null, seq: 0, navigatedAt: 0, title: '', build: '', stale: false,
    });
  },

  /**
   * #2902: the app is being LEFT (backing out to Home). Its frame is kept
   * alive, hidden, so reopening it is instant and exactly as it was — unless
   * it never loaded a document, in which case there is nothing to keep and it
   * is dropped like `unmount`. A stale frame (see markStale) is dropped too:
   * the build it shows has been replaced, and the next open loads the new one.
   */
  retire() {
    const current = appFrameStore.get();
    const el = appFrameRefs.iframe;
    if (!current.slug || !current.navigatedAt || !el || current.stale) {
      appFrameBridge.unmount();
      return false;
    }
    const kept = [keptRecord(current), ...current.kept.filter((k) => k.slug !== current.slug)]
      .slice(0, keepAliveLimit());
    resumedSlug = '';
    appActivity.detachFrame(el);
    appFrameStore.set({
      slug: '', active: false, faded: true, background: '', sandboxReady: false,
      allow: BASE_ALLOW, cover: null, seq: 0, navigatedAt: 0, title: '', build: '', stale: false, kept,
    });
    announce(el, false);
    return true;
  },

  /**
   * A new build landed for the app on screen. Its document stays exactly as
   * it is while the viewer is using it (the Improve offer is how they reload
   * it), but it is now a previous build: leaving it lets it go instead of
   * keeping it, and coming back to it (resume, or a render from behind its
   * Workshop) loads the new one. Cleared by the next navigation, which loads
   * what is deployed now.
   */
  markStale(slug) {
    if (!slug || appFrameStore.get().slug !== slug || !appFrameRefs.iframe) return false;
    appFrameStore.set({ stale: true });
    return true;
  },

  /**
   * Is `slug`'s document on screen: the mounted frame this app's, shown, and
   * loaded? Only then is there a build the viewer is looking at, for a new
   * one to be offered over (AppView.frameShowing). A frame mounted for a
   * launch that has not navigated yet is not one.
   */
  showing(slug) {
    const current = appFrameStore.get();
    return !!slug && current.slug === slug && !!current.active && current.navigatedAt > 0 && !!appFrameRefs.iframe;
  },

  /**
   * #2902: let one app's frame go — a kept one, or the mounted one. For an app
   * whose build just changed underneath it: the next open loads the new one.
   */
  evict(slug) {
    if (!slug) return false;
    const current = appFrameStore.get();
    if (current.slug === slug) {
      appFrameBridge.unmount();
      return true;
    }
    if (!current.kept.some((k) => k.slug === slug)) return false;
    appFrameStore.set({ kept: current.kept.filter((k) => k.slug !== slug) });
    return true;
  },

  /**
   * #2902: `?shot=apps-kept` only. Stand up kept records for `slugs` as the
   * fully restricted pending frame — `sandboxReady: false`, never navigated
   * — so the dot and the hidden frames can be pictured and checked. Such a
   * record cannot be resumed (resume requires a sandboxed, loaded document);
   * opening the app launches it the ordinary way.
   */
  keepForShot(slugs = []) {
    const current = appFrameStore.get();
    const fresh = slugs.filter((slug) => slug && slug !== current.slug
      && !current.kept.some((k) => k.slug === slug));
    const kept = [
      ...fresh.map((slug) => ({
        slug, seq: (frames += 1), background: '', sandboxReady: false,
        allow: BASE_ALLOW, navigatedAt: Date.now(), title: '', build: '',
      })),
      ...current.kept,
    ].slice(0, keepAliveLimit());
    appFrameStore.set({ kept });
    return kept.length;
  },

  /** #2902: let every frame go — sign-out. Nothing of one viewer's apps outlives them. */
  evictAll() {
    appFrameBridge.unmount();
    appFrameStore.set({ kept: [] });
  },

  slug() {
    return appFrameStore.get().slug;
  },
  /** The live element, or null before hydration / while unmounted. */
  frame() {
    return appFrameRefs.iframe;
  },
  hasFrame() {
    return !!appFrameRefs.iframe;
  },

  /** Paint iOS's iframe overscroll surface without navigating or remounting it. */
  setBackground(background) {
    if (!appFrameRefs.iframe) return;
    appFrameStore.set({ background: background || '' });
  },

  /**
   * Point the frame at `src`. The ONLY way its `src` ever changes, and an
   * imperative write by design — see app-frame-store.js.
   *
   * `granted` (#2219) is this user's granted capabilities for this app, as
   * the iframe-token mint returned them. It has to arrive HERE, with the
   * navigation, and not a moment later: a frame's Permissions Policy is
   * computed from `allow` when it navigates, so an attribute written after
   * the fact applies to nothing. That is the same two-phase property the
   * sandbox switch below relies on, and the same flushSync carries both.
   *
   * Omitting `granted` narrows the frame to the ungated base rather than
   * leaving the previous app's delegation in place. A caller that has not
   * read the grants yet must not accidentally hand them on.
   *
   * `build` is the commit this load is of, as far as the caller knows ('' when
   * it does not), stamped on the frame so `resume` can tell a previous build
   * from the current one. Omitting it stamps nothing, for the same reason: a
   * load is never credited with the last load's build. A navigation loads what
   * is deployed now, so it also clears `stale`.
   *
   * The first navigation of a new frame goes through an empty document first,
   * so WebKit lets the app's own service worker answer it (see `prime`).
   */
  setSrc(src, { granted = [], build = '' } = {}) {
    const el = appFrameRefs.iframe;
    if (!el || !src) return false;
    const platformOrigin = el.ownerDocument?.defaultView?.location?.origin;
    if (!isSafeAppFrameSrc(src, platformOrigin)) return false;
    // Still the pending blank, until the switch below.
    const pending = !appFrameStore.get().sandboxReady;
    // flushSync updates the sandbox AND the permission policy on this same
    // element before the navigation.
    appFrameStore.set({
      sandboxReady: true, allow: allowAttribute(granted), navigatedAt: Date.now(),
      build: build ? String(build) : '', stale: false,
    });
    resumedSlug = '';
    navigations += 1;
    appActivity.frameNavigated({ slug: appFrameStore.get().slug, frame: el, src });
    const priming = primers.get(el);
    if (priming) {
      // Asked again before the empty document is in: it goes here instead.
      priming.src = src;
      return true;
    }
    if (pending && prime(el, src)) return true;
    navigate(el, src);
    return true;
  },

  /**
   * The delegation the mounted frame's CURRENT document actually holds.
   *
   * Read back off the store rather than the element so it answers the same
   * before and after a render. The permission relay uses it to tell "granted
   * and live" apart from "granted, and this document predates the grant" —
   * the difference between answering the app and reloading it.
   */
  allow() {
    return appFrameStore.get().allow;
  },

  /**
   * Which production app posted `source`: the mounted frame's, or one kept
   * alive behind it (#2902). Answers `{ slug, name, origin, mounted }`, or null
   * for every other window: the staging preview, the landing viewer, a page an
   * app nests inside its own frame, a frame that has not been pointed at an app
   * yet, and anything else.
   *
   * The reader is the phone wallet relay in the shared bridge
   * (public/usernode-bridge.js), through `window.__usernodeAppFrameFor`
   * (./mount.ts). That relay acts with the platform's own native session, so
   * being named here is what lets a frame reach the wallet at all, and nothing
   * else may be. `origin` is where this frame was pointed, so the relay can
   * tell the app's own document from another site the frame was navigated to
   * later. `mounted` is true only for THE frame (`#app-iframe`): a kept app is
   * hidden, and the relay holds it to the rule every shell relay applies to a
   * hidden app.
   *
   * @param {unknown} source a message event's `source`
   * @returns {{ slug: string, name: string, origin: string, mounted: boolean } | null}
   */
  appForSource(source) {
    if (!source) return null;
    const state = appFrameStore.get();
    /**
     * @param {string} slug
     * @param {string} title
     * @param {HTMLIFrameElement | null | undefined} el
     * @param {boolean} ready the frame's sandbox was switched for an app load
     * @param {boolean} mounted
     */
    const entry = (slug, title, el, ready, mounted) => {
      if (!slug || !el || !ready || el.contentWindow !== source) return null;
      const src = srcOf(el);
      const platformOrigin = el.ownerDocument?.defaultView?.location?.origin;
      if (!isSafeAppFrameSrc(src, platformOrigin)) return null;
      let origin = '';
      try {
        origin = new URL(src).origin;
      } catch {
        return null;
      }
      return { slug, name: title || slug, origin, mounted };
    };
    const found = entry(state.slug, state.title, appFrameRefs.iframe, state.sandboxReady, true);
    if (found) return found;
    for (const k of state.kept) {
      const kept = entry(k.slug, k.title, appFrameRefs.kept[k.slug], k.sandboxReady, false);
      if (kept) return kept;
    }
    return null;
  },

  /**
   * Install the frame's load handler.
   *
   * `el.onload = fn` rather than `addEventListener`, deliberately: the element
   * now outlives a render, so a listener added per render would stack. The
   * property slot holds one handler, and the reveal ladder
   * (`AppView.watchSurfaceLoad`) writes the same slot — the two are alternative
   * paths over the same frame, never concurrent.
   */
  setOnLoad(fn) {
    const el = appFrameRefs.iframe;
    if (!el) return false;
    el.onload = fn || null;
    return true;
  },

  // ── The launch cover (#931) ─────────────────────────────────────────────
  hasCover() {
    return !!appFrameStore.get().cover;
  },
  coverSpinner(visible) {
    appFrameStore.set((s) => (s.cover ? { ...s, cover: { ...s.cover, spinner: !!visible } } : s));
  },
  coverNote(text) {
    appFrameStore.set((s) => (s.cover ? { ...s, cover: { ...s.cover, note: text || '' } } : s));
  },
  /**
   * #4813: the launch failed, or the failed launch is being retried. With
   * `true` the cover keeps its icon and name and shows the failed card in
   * place of the wait; with `false` the card goes away and the cover returns
   * to "Opening…" while the retry's src assignment re-arms the ladder. Both
   * are no-ops without a cover, like `coverNote`.
   */
  coverFailed(failed) {
    appFrameStore.set((s) => (s.cover
      ? {
        ...s,
        cover: failed
          ? { ...s.cover, failed: true, spinner: false }
          : { ...s.cover, failed: false, note: null, spinner: false, out: false },
      }
      : s));
  },
  /**
   * Cross-fade the app in and the cover out. `reduceMotion` drops the cover
   * outright (the CSS kills both transitions on that path anyway); otherwise
   * the caller drops it after LAUNCH_FADE_MS, exactly as `cover.remove()` used
   * to be scheduled.
   */
  reveal({ reduceMotion = false } = {}) {
    appFrameStore.set({ faded: false });
    if (!appFrameStore.get().cover) return false;
    if (reduceMotion) {
      appFrameStore.set({ cover: null });
      return false;
    }
    appFrameStore.set((s) => (s.cover ? { ...s, cover: { ...s.cover, out: true } } : s));
    return true;
  },
  dropCover() {
    appFrameStore.set({ cover: null });
  },

  /** Diagnostics for tests/app-frame-identity.test.js. */
  stats() {
    return { mounts, navigations };
  },
};
