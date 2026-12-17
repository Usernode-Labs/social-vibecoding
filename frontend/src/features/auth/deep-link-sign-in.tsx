/**
 * A shared link opened while signed out (#5264): the landing's sign-in sheet
 * (./sign-in-sheet.tsx), titled for the place the link was for, over a
 * blurred stand-in for that page.
 *
 * The router (App.restoreFromHash) remembers the address for after the
 * sign-in (AuthScreens.rememberDeepLink, the same `_pendingHash` that
 * AuthScreens.finishLogin restores) and hands it to the landing
 * (AuthScreens.showSignInFor), which opens this sheet as it shows. It used to
 * answer every such link with the full-page "Sign in" form, which said
 * nothing of where the link led.
 *
 * Why the page behind is a stand-in rather than the page itself: everything
 * a signed-in screen draws comes from an API that answers 401 to a visitor
 * with no session, so the real page has nothing to show. A quiet, blurred
 * outline of a page (a header and a few cards) on the home wallpaper takes
 * its place, so the sheet still reads as standing over something.
 */

/** The places a link can name that the sheet names back. */
export type DeepLinkScreen = 'discover' | 'messages' | 'communities' | 'notifications' | 'settings';

export type DeepLinkPlace =
  | { kind: 'screen'; screen: DeepLinkScreen }
  | { kind: 'project'; slug: string }
  | { kind: 'page' };

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

const SCREEN_FOR_HEAD: Readonly<Record<string, DeepLinkScreen>> = Object.freeze({
  apps: 'discover',
  discover: 'discover',
  messages: 'messages',
  chat: 'messages',
  communities: 'communities',
  notifications: 'notifications',
  settings: 'settings',
});

/**
 * The route a remembered address names: a fragment (`#apps`,
 * `#app/<slug>/board`) or a clean app path (`/app/<slug>/board?x=1`), the two
 * shapes App._deepLinkTarget gives. Any query is dropped.
 */
function routeOf(target: string): string {
  const raw = String(target || '');
  let route = '';
  if (raw.startsWith('#')) route = raw.slice(1);
  else if (raw.startsWith('/app/')) route = raw.slice(1);
  return route.split('?')[0];
}

/** Which place a remembered address is for, read off its first segments. */
export function deepLinkPlace(target: string): DeepLinkPlace {
  const parts = routeOf(target).split('/');
  const head = parts[0] || '';
  if (head === 'app' && parts[1]) {
    let slug = '';
    try { slug = decodeURIComponent(parts[1]); } catch { slug = ''; }
    return SLUG_RE.test(slug) ? { kind: 'project', slug } : { kind: 'page' };
  }
  const screen = Object.prototype.hasOwnProperty.call(SCREEN_FOR_HEAD, head) ? SCREEN_FOR_HEAD[head] : null;
  return screen ? { kind: 'screen', screen } : { kind: 'page' };
}

const FULL_ROUTE_RE = /^\/app\/[^/]+\/full$/;
// The server reads no more of a query than this (its DEEP_LINK_RE).
const RETURN_QUERY_MAX = 1024;

/** A page inside an app the router would open (App._validateInnerPath), or ''. */
function innerPath(value: string | null): string {
  const path = (value || '').trim();
  const ok = path && path.length <= 512 && path.startsWith('/') && !path.startsWith('//')
    && !/[\s\\`'"<>]/.test(path)
    // eslint-disable-next-line no-control-regex
    && !/[\x00-\x1f\x7f]/.test(path);
  return ok ? path : '';
}

/**
 * The part of a link's query that crosses Apple's or Google's trip (#7882),
 * as the server writes it too (services/sign-in-providers.js returnQuery):
 * `report=app` (an app's Report link), `do=suggest`, and `path`, the page
 * inside the app, beside `do=suggest` or on the full-screen route. The rest
 * of the query stays behind, and so does a query too long to carry.
 */
function returnQuery(search: string, fullRoute: boolean): string {
  const params = new URLSearchParams(search);
  const kept: string[] = [];
  if (params.get('report') === 'app') kept.push('report=app');
  const suggest = params.get('do') === 'suggest';
  if (suggest) kept.push('do=suggest');
  if (suggest || fullRoute) {
    const inner = innerPath(params.get('path'));
    if (inner) kept.push(`path=${encodeURIComponent(inner)}`);
  }
  const query = kept.join('&');
  return query && query.length <= RETURN_QUERY_MAX ? `?${query}` : '';
}

/** The query of the address the page is on, which a fragment link's is. */
function pageSearch(): string {
  return typeof location === 'undefined' ? '' : location.search || '';
}

/**
 * Where Apple's or Google's trip comes back to: the same page, so a sign-in
 * there lands on it too. A fragment comes back on `/`, an app path as
 * itself, each with what returnQuery keeps of its query: the page's for a
 * fragment (`search`), and the one it was remembered with for an app path.
 * A sign-in by code never leaves the page and restores the address through
 * App._rootUrl, which keeps a fragment link's query except `path`: the
 * suggest link's page is for that link's own handler to keep (#7881). The server takes only
 * those shapes and answers anything else with Home
 * (services/sign-in-providers.js safeReturnTo).
 */
export function deepLinkReturnTo(target: string, search: string = pageSearch()): string {
  const raw = String(target || '');
  if (raw.startsWith('#') && raw.length > 1) return '/' + returnQuery(search, false) + raw;
  if (raw.startsWith('/app/')) {
    const at = raw.indexOf('?');
    const path = at === -1 ? raw : raw.slice(0, at);
    return path + returnQuery(at === -1 ? '' : raw.slice(at), FULL_ROUTE_RE.test(path));
  }
  return '/';
}

/**
 * Where any of the landing's sheets sends Apple's or Google's trip back to
 * (#7299): the address the router remembered for after the sign-in
 * (AuthScreens._pendingHash), which is where a sign-in by code lands too
 * (AuthScreens.finishLogin), else the sheet's own place. A session that
 * ended on a request's page reloads signed out on that page; signing in
 * again from the story's bar, or after closing the link's sheet, came back
 * to Home or the project's hub instead of the page itself. Only the shapes
 * deepLinkReturnTo gives are sent, and the server checks them again.
 */
export function signInReturnTo(remembered: string, fallback: string): string {
  const back = deepLinkReturnTo(remembered);
  return back === '/' ? fallback : back;
}

/**
 * Whether a remembered address is a page inside project `slug` deeper than
 * its hub (a request, a change, a channel): taking part there keeps it, so
 * signing in comes back to that page rather than the project's hub.
 */
export function deeperInProject(target: string, slug: string): boolean {
  const place = deepLinkPlace(target);
  if (place.kind !== 'project' || place.slug !== slug) return false;
  const rest = routeOf(target).split('/').slice(2).filter(Boolean);
  return rest.length > 0 && !(rest.length <= 2 && rest[0] === 'dev' && (rest[1] ?? 'hub') === 'hub');
}

/** The sheet's title for that place. Each one is a whole message. */
export function deepLinkTitle(
  place: DeepLinkPlace,
  projectName: string | null,
  t: (id: string, params?: Record<string, unknown>) => string,
): string {
  if (place.kind === 'project') {
    return projectName
      ? t('auth:deepLinkSignIn.project', { project: projectName })
      : t('auth:deepLinkSignIn.someProject');
  }
  if (place.kind === 'screen') {
    switch (place.screen) {
      case 'discover': return t('auth:deepLinkSignIn.discover');
      case 'messages': return t('auth:deepLinkSignIn.messages');
      case 'communities': return t('auth:deepLinkSignIn.communities');
      case 'notifications': return t('auth:deepLinkSignIn.notifications');
      case 'settings': return t('auth:deepLinkSignIn.settings');
      default: break;
    }
  }
  return t('auth:deepLinkSignIn.page');
}

/**
 * The page behind the sheet: an outline of a screen, blurred, on the home
 * wallpaper. Under the sheet's own dim (z-50) and over the landing's story,
 * so the story does not show through while the sheet is up.
 */
export function DeepLinkBackdrop() {
  const card = 'rounded-[20px] bg-white shadow-[inset_0_0_0_1px_var(--app-sheet-line)] dark:bg-zinc-900';
  return (
    <div
      aria-hidden="true"
      data-deep-link-backdrop=""
      className="fixed inset-0 z-[45] touch-none overflow-hidden"
      style={{ background: 'var(--home-wallpaper)' }}
    >
      <div className="mx-auto flex h-full max-w-2xl flex-col gap-4 px-4 pt-[max(1rem,env(safe-area-inset-top))] opacity-80 blur-md">
        <div className="flex items-center gap-3 py-2">
          <div className="h-9 w-9 rounded-full bg-zinc-300 dark:bg-zinc-700" />
          <div className="h-5 w-40 rounded-full bg-zinc-300 dark:bg-zinc-700" />
        </div>
        <div className={`${card} h-40`} />
        <div className="h-3 w-24 rounded-full bg-zinc-300 dark:bg-zinc-700" />
        <div className={`${card} h-56`} />
        <div className={`${card} h-32`} />
      </div>
    </div>
  );
}
