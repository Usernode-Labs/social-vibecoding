/**
 * What the Improve button is ABOUT, and what its version dot says.
 *
 * Two publishers, one lifecycle. `setAppOpen` says which app (or the platform
 * itself) the header's Improve control is scoped to; `refreshDeployDot` says
 * whether a platform deploy is rolling out or the tab has fallen behind. Both
 * end in a `window.Improve.*` publish — nothing here touches a node the
 * Improve button renders, because that button is React-owned end to end.
 *
 * ── Why it is not called DrawerStatus any more ─────────────────────────
 *
 * It was, for as long as the hamburger drawer existed: the status pane, the
 * version footer and the App/Dev switch all hung off this one call. Every one
 * of those has since moved — the rows to Settings' About block, the switch to
 * the Improve button — so by the time the drawer is taken down there is
 * nothing left here that refers to it. A `DrawerStatus` that publishes only
 * Improve state is the kind of name that outlives everyone who remembers what
 * it referred to, which is the same reason `#header-menu-deploy-dot` is not
 * allowed to keep its name when it moves.
 *
 * app.js keeps `App.ImproveStatus` as a thin forwarder onto the global, so its
 * own call sites plus app-view.js address it the classic way.
 *
 * The publication is guarded on `window` because the SSG prerender pass
 * evaluates this module's whole graph in Node.
 */

const ImproveStatus = {
  // THE APP A LAUNCH IS OPENING, from the launcher's cached record, until its
  // own read lands and setAppOpen publishes the confirmed target (polish
  // board #9, 19 Oct 2026). Opening an app from Home drew the header as
  // "Homeroom" with a blank tile for the whole zoom, and named the app only
  // once GET /api/apps/:slug answered. This carries only what the header
  // draws, the app's name and icon: nothing it offers (sharing, its repo,
  // reporting) is said until the read confirms it, and a read that fails
  // clears it through setAppOpen as before. Only for the app the router is
  // opening, so a late call cannot name another.
  setPendingApp(record) {
    const currentSlug = window.App?.currentApp;
    if (!record || !record.slug || record.self_hosted || record.slug !== currentSlug) return;
    window.Improve?.setTarget({
      kind: 'app',
      slug: record.slug,
      name: record.name || record.slug,
      communityName: record.community_name || null,
      iconUrl: record.icon_url || null,
      iconEmoji: record.icon_emoji || null,
      iconColor: record.icon_color || null,
      // Not yet the app's own record: the top bar takes no colour read off
      // this one's icon (features/header/community-tint.ts).
      pending: true,
    });
  },

  // THE SAME FOR A PROJECT'S HUB drawn from this device's copy (29 Dec 2026,
  // features/dev-board/workshop/hub-copy.ts): the header names the project as
  // the banner under it does, until the project's own record is in.
  setPendingHub(slug, face) {
    if (!slug || !face || slug !== window.App?.currentApp) return;
    window.Improve?.setTarget({
      kind: face.platform ? 'platform' : 'app',
      slug,
      name: face.name || slug,
      communityName: face.communityName,
      selfHosted: !!face.platform,
      iconUrl: face.iconUrl,
      iconEmoji: face.iconEmoji,
      iconColor: null,
      pending: true,
    });
    window.Improve?.setTab?.('dev', 'forum');
  },

  // The header's App/Dev switch rides the SAME lifecycle, which is why
  // it's owned here rather than in a seventh place: this one call
  // already covers openApp, navigateHome, AppView.close() and all six
  // other-screen navigations (leaderboard, challenges, profile, admin,
  // settings, topochain). It used to be free — the old #app-tabs bar
  // was a child of #app-view and disappeared whenever that did — but a
  // header-resident control has to be hidden explicitly.
  setAppOpen(open) {
    // Fork lineage is app-scoped too — closing an app can never leave
    // the previous app's "Forked from" line behind.
    // THE UI OVERHAUL: this used to show and hide #app-mode-switch, the
    // App/Dev segmented control. There is no App/Dev switch any more — an
    // app is just an app, and "Dev" is somewhere the Improve panel links to.
    // What this call publishes now is that panel's TARGET, which is what
    // decides whether the control that opens it exists at all — #improve-btn
    // in the header until #2718, #app-menu-row-improve in the mark's menu
    // since — so it still rides exactly this one lifecycle: it already covers
    // openApp, navigateHome, AppView.close() and all six other-screen
    // navigations.
    //
    // The self-hosted platform row is NOT excluded here, unlike the switch it
    // replaced. That exclusion existed because the row's App mode had no
    // reachable iframe target, which made a two-option control a control with
    // one dead option. Improve has no such problem — everything it offers
    // works on the platform's own row, opened like any other app.
    const appData = window.AppView?.appData;
    const currentSlug = window.App?.currentApp;
    if (open && appData?.slug && (!currentSlug || appData.slug === currentSlug)) {
      window.Improve?.setTarget({
        kind: appData.self_hosted ? 'platform' : 'app',
        slug: appData.slug,
        name: appData.name || appData.slug,
        communityName: appData.community_name || null,
        selfHosted: !!appData.self_hosted,
        repoUrl: appData.repo_url || null,
        iconUrl: appData.icon_url || null,
        iconEmoji: appData.icon_emoji || null,
        iconColor: appData.icon_color || null,
        version: appData.main_sha ? appData.main_sha.slice(0, 7) : null,
        deploying: appData.status === 'deploying',
        readOnly: !!window.AppView?.readOnly,
        canShare: appData.status === 'running' && !!appData.url,
        canReport: appData.can_report === true,
      });
    } else {
      // A pending or failed app load has no confirmed target. Leaving the
      // previous one here would report Homeroom (or the previous app) from
      // the new app's menu. Only an actual app exit restores the platform.
      window.Improve?.setTarget(null);
      // Closing an app does not mean there is nothing to improve — it means
      // the PLATFORM is what is on screen. So this is a swap, not a clear.
      //
      // It used to clear, and home alone republished its own row on top
      // (#1367, Home.publishImproveTarget). That left every other platform
      // screen — settings, profile, browse, the leaderboard, admin — with an
      // empty right slot, which was fine while Improve was a contextual
      // action and wrong the moment it became the header's standing one:
      // the control people reach for most cannot be missing from half the
      // screens. `Home.publishImproveTarget` is still the publisher (it owns
      // both gates — an app must not be on screen, and the viewer must
      // actually have been served the self-hosted row), and it is a no-op
      // when either fails, in which case the cleared target stands.
      if (!open) window.Home?.publishImproveTarget?.();
    }
    ImproveStatus.refreshDeployDot();
  },

  // Mirror the platform version row's state onto the Improve button. Read
  // straight off the rendered row rather than threading state: its markup is
  // already the single source of truth for both conditions.
  //
  // Scoped to #improve-footer — the panel's reference block, where #1443 put
  // the version rows back after #1431 had scattered them — so a deploying dApp
  // pill on a home tile can never light this dot. The rows are in the shell at
  // all times (the panel is hidden, never unmounted), so reading them does not
  // depend on the panel being open.
  //
  // THE DOT MOVED WITH THE ROWS. It was `#header-menu-deploy-dot` on the
  // hamburger, from when the version rows lived in that drawer's footer; they
  // are in the Improve panel's footer now, so the cue that says "go and look
  // at them" belongs on the control that opens it. The name went too — a dot
  // called `header-menu-*` on the Improve button would have been a lie that
  // outlives everyone who remembers the move, and it has since outlived the
  // button too (#2718).
  //
  // And it PUBLISHES rather than toggling a class: every renderer of this
  // state is React-owned end to end — the panel, and the glyph on the row
  // that opens it — so its indicators are store state. That also lets the second
  // state exist at all — `button.drawer-ver--stale`, the violet "the platform
  // rolled past the SHA this tab loaded against" reload affordance, which the
  // old dot could not show because it had exactly one colour.
  // IT READS THE STATE, IT NO LONGER GUESSES IT.
  //
  // This used to query `#improve-footer .drawer-ver--deploying` / `--stale`:
  // the classes App.renderPlatformVersionPill had just painted, read back out
  // of the DOM to recover what that function already knew. Two things were
  // wrong with it. It tied the header button's indicator to WHERE the version
  // rows were rendered, so moving them to Settings would have silently killed
  // the dot; and `--stale` deliberately conflated "downloading the new build"
  // with "the new build is ready", so nothing downstream could tell a note
  // from a reload offer.
  //
  // The renderer names its state on App.platformUpdateState instead. This
  // stays the one publisher into the store, and stays the function every
  // lifecycle path calls, so all of its callers are unchanged.
  refreshDeployDot() {
    const state = (typeof window !== 'undefined' && window.App?.platformUpdateState)
      || 'idle';
    if (typeof window !== 'undefined') window.Improve?.setVersionState?.(state);
  },
};

if (typeof window !== 'undefined') {
  window.ImproveStatus = ImproveStatus;
}

export { ImproveStatus };
