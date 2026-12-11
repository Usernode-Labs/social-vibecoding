// The shared app-card primitives — one source of truth for the parts every
// app-tile surface on the platform draws the same way (#1083 chunk F).
//
// Four surfaces render an app: the home launcher grid (Home.renderAppCard),
// the browse screen's list rows and detail hero (./browse-list.tsx /
// ./browse-detail.tsx), and the app view's header tile (app-view.js). They render at
// four different SIZES, so the tile BOX is each caller's own — what they must
// agree on is the tile's CONTENT (which of image / emoji / letter to draw, and
// the `data-icon` kind that goes with it) and the activity/visibility chip
// strip. Both used to live in home.js and be reached through `window.Home`
// from browse.js, which made the launcher grid's owner the de-facto owner of
// the browse screen's markup too.
//
// This module is deliberately the SMALL half of that split. It holds the two
// pure functions — app record in, HTML string out, no DOM reads, no module
// state — and nothing else. `isYours`, `matchesQuery`, `menuItemsFor` and
// `toggleAdded` stay on Home: each one reads or writes Home's loaded-app list
// and the viewer's permissions, so they are state, not markup.
//
// Home keeps `Home.iconTileFor` / `Home.renderAppPillsHtml` as delegating
// methods rather than dropping them: public/js/app-view.js calls the first for
// its header tile, and two declared checks plus tests/home-card-menu.test.js
// call them by those names. Same functions, one implementation.
//
// escapeHtml is duplicated here rather than imported, for the same reason each
// legacy module has its own copy: it is three lines, and a shared import would
// be a load-order dependency between classic scripts that don't have one.


function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Icon-tile inner markup + kind. Priority: custom image (dapp.json
// icon.image, served via /app-icons/:id or a staging demo data-URI) > emoji
// (dapp.json icon.emoji) > the first-letter fallback every app always had.
// The kind lands on the tile as data-icon so tests, app.css's letter-glyph
// treatment and the rename handler (app.js) can tell a custom icon from the
// letter placeholder.
//
// The returned `html` carries NO sizing of its own — w-full/h-full on the
// image, a text-size class on the emoji — because the tile box differs per
// surface (w-14 on a launcher tile, w-11 on a browse row, w-16 on the detail
// hero) and the border box is what draws the hairline. The one exception is
// the emoji's `text-3xl`, which is the launcher tile's size; the two browse
// surfaces override it on the wrapper.
// A picture's address at the size it is drawn (request #7165, point 5). The
// server keeps a few smaller copies of an icon and of a community's picture
// (src/services/picture-sizes.js) and sends one for `?w=`; without it the
// whole file comes, 100 KB and more for a 56px tile. Only the two stored
// kinds are sized, and only their plain address: a data: picture, an address
// with a query already, or anything else is returned as it came. The data
// keeps the plain address (`app.icon_url`), which is what a link preview, the
// phone app and the colour read off an icon use.
const SIZED_PICTURE_RE = /^\/app-(?:icons|illustrations)\/[a-f0-9]{32}$/;
// An icon tile is 64px at its largest (the card band, the detail hero), so
// 192 is sharp on a 3x phone.
export const ICON_PICTURE_WIDTH = 192;
export function sizedPicture(url, width) {
  return typeof url === 'string' && SIZED_PICTURE_RE.test(url) ? `${url}?w=${width}` : url;
}

// The same decision as iconTileFor, as DATA rather than markup (#1191 slice 6
// conversion 3). The browse screen renders its tiles in React now, so it needs
// the choice without the string; iconTileFor below is built on top of this, so
// the priority order has one source and the two renderers cannot drift.
export function iconViewFor(app) {
  if (app.icon_url) return { kind: 'image', src: sizedPicture(app.icon_url, ICON_PICTURE_WIDTH) };
  if (app.icon_emoji) return { kind: 'emoji', emoji: app.icon_emoji };
  return { kind: 'letter', letter: (app.name || '?').charAt(0).toUpperCase() };
}

export function iconTileFor(app) {
  if (app.icon_url) {
    return {
      kind: 'image',
      // w-full/h-full (not w-14/h-14): the tile draws a 1px hairline border,
      // so the image fills the border box's *content* area and stays flush
      // inside the ring instead of being cropped. The tile owns the corner:
      // app.css inherits it to the picture (#7657).
      html: `<img src="${escapeHtml(sizedPicture(app.icon_url, ICON_PICTURE_WIDTH))}" alt="" loading="lazy" draggable="false" class="w-full h-full object-cover">`,
    };
  }
  if (app.icon_emoji) {
    return {
      kind: 'emoji',
      html: `<span class="text-3xl leading-none" aria-hidden="true">${escapeHtml(app.icon_emoji)}</span>`,
    };
  }
  return { kind: 'letter', html: escapeHtml((app.name || '?').charAt(0).toUpperCase()) };
}

// The activity + visibility chip strip. A quiet, fully-public app carries no
// chips. Order: missing secrets (most urgent), PRs awaiting votes, dev
// sessions in flight, open issues, privacy chip last. All display-only spans.
// Returns joined HTML, '' when there's nothing to flag.
//
// Development-activity counts (#57) come straight from /api/apps (DB-derived,
// no GitHub calls); zero-count chips are dropped. The missing-secrets chip
// deliberately omits the key NAMES — those live in the app view's Secrets
// panel.
//
// #1191 slice 6 conversion 3 split this in two: appPillsFor decides WHICH
// chips a record earns, renderAppPillsHtml turns that decision into the string
// the launcher grid and the app view still splice in. One decision, two
// renderers — the same shape the notifications rows landed in.
// A "New" chip's window (#5928 item 9): an app CREATED within this many days.
// The same fortnight as Discover's New filter (browse.js NEW_WINDOW_DAYS, which
// cannot be imported here without a cycle; a test holds the two equal).
export const NEW_PILL_DAYS = 14;

// `opts.newBadge` asks for the "New" chip, which Discover's rows want (a
// directory is where "new" means something) and Home's tiles do not: your own
// project is not news to you for a fortnight. `opts.now` is for the tests.
export function appPillsFor(app, opts = {}) {
  const openPrs = parseInt(app.open_prs || 0);
  const activeSessions = parseInt(app.active_sessions || 0);
  const openIssues = parseInt(app.open_issues || 0);
  const hasMissing = Array.isArray(app.missingSecrets) && app.missingSecrets.length;
  const chipDefs = [];
  if (hasMissing) {
    const n = app.missingSecrets.length;
    chipDefs.push({
      cls: 'bg-red-500/10 text-red-700 dark:text-red-400',
      label: PlatformI18n.t('discover:pill.missingSecrets'),
      tip: PlatformI18n.t('discover:pill.missingSecretsTip', { count: n }),
    });
  }
  // "N to vote" asks the viewer to vote, which only a member may (polish
  // N12: Discover drew it on communities you have not joined). A record
  // that does not say (`is_member` absent) keeps it.
  if (openPrs > 0 && app.is_member !== false) {
    chipDefs.push({
      cls: 'bg-amber-500/10 text-amber-800 dark:text-amber-400',
      label: PlatformI18n.t('discover:pill.toVote', { count: openPrs }),
      tip: PlatformI18n.t('discover:pill.toVoteTip', { count: openPrs }),
    });
  }
  if (activeSessions > 0) {
    chipDefs.push({
      cls: 'bg-sky-500/10 text-sky-700 dark:text-sky-400',
      label: PlatformI18n.t('discover:pill.inDev', { count: activeSessions }),
      tip: PlatformI18n.t('discover:pill.inDevTip', { count: activeSessions }),
    });
  }
  if (openIssues > 0) {
    chipDefs.push({
      cls: 'bg-zinc-500/10 text-zinc-600 dark:text-zinc-400',
      label: PlatformI18n.t('discover:pill.issues', { count: openIssues }),
      tip: PlatformI18n.t('discover:pill.issuesTip', { count: openIssues }),
    });
  }
  // #5928 item 9: a trust signal on a directory row. The quietest chip, after
  // anything that asks for attention, so a brand-new app with nothing going on
  // still says one true thing about itself.
  if (opts.newBadge && app.created_at) {
    const created = new Date(app.created_at).getTime();
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    if (!Number.isNaN(created) && now - created <= NEW_PILL_DAYS * 24 * 60 * 60 * 1000) {
      chipDefs.push({
        cls: 'bg-zinc-500/10 text-zinc-600 dark:text-zinc-400',
        label: PlatformI18n.t('discover:pill.new'),
        tip: PlatformI18n.t('discover:pill.newTip', { count: NEW_PILL_DAYS }),
      });
    }
  }
  // Visibility chip for non-default settings. View-private dominates (it
  // implies collab-private); collab-private alone reads as "invite-only
  // build" since anyone can still see/use the app.
  const vis = app.view_visibility === 'private'
    ? {
      icon: 'lock',
      label: PlatformI18n.t('discover:pill.private'),
      tip: PlatformI18n.t('discover:pill.privateTip'),
    }
    : (app.collab_visibility === 'private'
      ? {
        icon: 'mail',
        label: PlatformI18n.t('discover:pill.inviteOnly'),
        tip: PlatformI18n.t('discover:pill.inviteOnlyTip'),
      }
      : null);

  return { chips: chipDefs, vis };
}

// The chip classes, shared by both renderers so a restyle lands on all four
// app surfaces at once.
//
// The INK is a -700 in light and a -400 in dark. A single -400/-500 was a
// dark-shell value: on the light page a `text-sky-700 dark:text-sky-400` label over a 10% sky
// tint measured 2.3:1, which is a colour you can see but not read. The tint
// behind it is unchanged — it is the same 10% wash in both themes, and it is
// the ink that has to move.
export const CHIP_BASE_CLS = 'activity-chip inline-flex items-center px-1.5 py-0.5 rounded-full text-xs font-medium';
export const VIS_CHIP_CLS = 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-xs font-medium bg-violet-500/10 text-violet-700 dark:text-violet-400';
// Heroicons v1 outline paths, drawn as inline currentColor SVGs (rather than
// emoji) so the glyphs tint violet with the chip in both themes.
export const VIS_CHIP_PATHS = {
  lock: 'M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z',
  mail: 'M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z',
};

export function renderAppPillsHtml(app) {
  const { chips, vis } = appPillsFor(app);
  // The words come from the language catalog now, so they are escaped like
  // any other text spliced into this string.
  const attr = (text) => escapeHtml(text).replace(/"/g, '&quot;');
  const chipsHtml = chips.map((c) =>
    `<span class="${CHIP_BASE_CLS} ${c.cls}" title="${attr(c.tip)}">${escapeHtml(c.label)}</span>`
  ).join('');
  const visChipIcon = (d) => `<svg class="w-3 h-3 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="${d}"/></svg>`;
  const visChipHtml = vis
    ? `<span class="${VIS_CHIP_CLS}" title="${attr(vis.tip)}">${visChipIcon(VIS_CHIP_PATHS[vis.icon])} ${escapeHtml(vis.label)}</span>`
    : '';
  return `${chipsHtml}${visChipHtml}`;
}

export const AppCard = {
  iconTileFor, renderAppPillsHtml, iconViewFor, appPillsFor, NEW_PILL_DAYS, sizedPicture,
};

// Published for the legacy half of the split. Both in-bundle consumers
// (features/apps/browse.js and features/home/home.js, whose two card methods
// delegate here) `import` these instead, so as of chunk F step 4 nothing reads
// the global — it stays because the shell's classic scripts are a moving
// target during the migration and a card builder is exactly the kind of thing
// one of them would reach for next. Guarded because the SSG prerender pass
// evaluates this graph in Node.
if (typeof window !== 'undefined') window.AppCard = AppCard;
