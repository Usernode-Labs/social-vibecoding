/**
 * The Meta ad pixel (#7872): two standard events, sent only for a visitor
 * who arrived by clicking one of Homeroom's own Meta ads.
 *
 * The Data rules (src/prompts/app-conventions.md, "Data rules") forbid
 * trackers and pixels, the platform shell included; this module is the one
 * exception they name, and its limits are the exception's limits. Changing
 * what it sends, or to whom, is a change to that rule and goes to the vote
 * as one.
 *
 * - **Who.** Only a visit whose landing address carries a `utm_source` that
 *   starts with `meta` (the ads are tagged `utm_source=meta-<ad set>`), on
 *   app.onhomeroom.com. Not a member opening the app, not an organic link
 *   from Facebook, not a staging copy, a preview or a self-hosted server.
 *   A browser that sends Global Privacy Control or Do Not Track sends
 *   nothing at all.
 * - **What.** `PageView` for that landing page, and `CompleteRegistration`
 *   once if an account is then made in the same browser within seven days.
 *   Never a page view on any other page or route, never another event.
 * - **With what.** The landing page's address with only its utm tags and
 *   Meta's own click id (`fbclid`) kept, and that click id again as `fbc`.
 *   No name, email, username, account id or any other personal detail.
 * - **How.** Each event is an image request to Meta's pixel endpoint, the
 *   `<img>` form Meta documents. No script from Meta runs on the page and
 *   the page sets no cookie for it (the browser sends facebook.com's own
 *   cookies with the request, where it allows them): the code that decides
 *   what goes is this file, in the repository the group votes on. A blocked
 *   or failed request is ignored.
 *
 * Between the landing and the join, the browser keeps one localStorage entry
 * (`VISIT_KEY`): when it arrived, the click id, and whether the join was
 * settled, nothing else. It ages out after `VISIT_TTL_MS`.
 *
 * The join is read off the session rather than off any one sign-up screen,
 * because a sign-up finishes in several places (an email code, a phone
 * number, Apple's or Google's callback, which leaves the page and comes
 * back). Every one of them ends in a web session, and `/api/auth/me` says
 * when the account was made (`createdAt`): an account made after this
 * browser's ad visit is a join; one made before it is somebody signing in.
 */

export const META_PIXEL_ID = '1123401247416099';
/** The production shell's host: nowhere else sends anything. */
export const PIXEL_HOST = 'app.onhomeroom.com';
export const PIXEL_ENDPOINT = 'https://www.facebook.com/tr';
export const VISIT_KEY = 'hr_meta_ad_visit';
/** Meta's default click attribution window. */
export const VISIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How much earlier than the visit an account may be dated and still count
 * as made after it: the visit is timed by the browser's clock and the
 * account by the server's.
 */
export const CLOCK_SKEW_MS = 60 * 60 * 1000;

/** `utm_source=meta`, `meta-<ad set>`, `meta_…`, `meta.…`, any case. */
const META_SOURCE = /^meta(?:[-_.]|$)/i;
/** The only query parameters a landing address keeps when it is sent. */
const KEPT_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid'];
const FBCLID = /^[A-Za-z0-9_-]{1,500}$/;

export type MetaAdEvent = 'PageView' | 'CompleteRegistration';

type Visit = { at: number; fbc: string | null; done: boolean };

type PixelImage = { src: string; referrerPolicy?: string };

/** What this module reads from the page; a stand-in in the tests. */
export type PixelWindow = {
  location: { href: string; hostname: string };
  navigator?: { globalPrivacyControl?: unknown; doNotTrack?: unknown } | null;
  doNotTrack?: unknown;
  localStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  Image?: new (width?: number, height?: number) => PixelImage;
};

/**
 * The landing address to send and the click id, when `href` is the landing of
 * one of Homeroom's own Meta ads; null for any other address.
 */
export function metaAdArrival(href: string): { landing: string; fbclid: string | null } | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const source = url.searchParams.get('utm_source');
  if (!source || !META_SOURCE.test(source)) return null;
  const kept = new URLSearchParams();
  for (const name of KEPT_PARAMS) {
    const value = url.searchParams.get(name);
    if (value) kept.set(name, value);
  }
  const query = kept.toString();
  const fbclid = url.searchParams.get('fbclid');
  return {
    landing: `${url.origin}${url.pathname}${query ? `?${query}` : ''}`,
    fbclid: fbclid && FBCLID.test(fbclid) ? fbclid : null,
  };
}

/** Meta's click cookie value (`_fbc`), made from a click id at `now`. */
export function fbcFrom(fbclid: string, now: number): string {
  return `fb.1.${now}.${fbclid}`;
}

/** The pixel request for `event`: the pixel id, the event, and the landing address. */
export function pixelUrl(event: MetaAdEvent, { landing, fbc }: { landing: string; fbc: string | null }): string {
  const params = new URLSearchParams({ id: META_PIXEL_ID, ev: event, dl: landing });
  if (fbc) params.set('fbc', fbc);
  return `${PIXEL_ENDPOINT}?${params.toString()}`;
}

/** Global Privacy Control or Do Not Track: either one means send nothing. */
export function privacySignal(win: PixelWindow): boolean {
  const nav = win.navigator;
  return nav?.globalPrivacyControl === true
    || nav?.doNotTrack === '1'
    || win.doNotTrack === '1';
}

function readVisit(win: PixelWindow, now: number): Visit | null {
  try {
    const raw = win.localStorage?.getItem(VISIT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Visit> | null;
    const at = Number(parsed?.at);
    if (!Number.isFinite(at) || now - at > VISIT_TTL_MS || at - now > CLOCK_SKEW_MS) {
      win.localStorage?.removeItem(VISIT_KEY);
      return null;
    }
    const fbc = typeof parsed?.fbc === 'string' ? parsed.fbc : null;
    return { at, fbc, done: parsed?.done === true };
  } catch {
    return null;
  }
}

function writeVisit(win: PixelWindow, visit: Visit): void {
  try {
    win.localStorage?.setItem(VISIT_KEY, JSON.stringify(visit));
  } catch {
    // Storage refused (a private window, a full quota): the join goes unsent.
  }
}

function forgetVisit(win: PixelWindow): void {
  try {
    win.localStorage?.removeItem(VISIT_KEY);
  } catch {
    // Nothing kept, or nothing to forget.
  }
}

function send(win: PixelWindow, url: string): void {
  if (typeof win.Image !== 'function') return;
  try {
    const img = new win.Image(1, 1);
    img.referrerPolicy = 'no-referrer';
    img.src = url;
  } catch {
    // An event that cannot be sent is simply not sent.
  }
}

function defaultWindow(): PixelWindow | null {
  return typeof window === 'undefined' ? null : (window as unknown as PixelWindow);
}

/**
 * At boot, before the router rewrites the address: when this page is the
 * landing of one of Homeroom's own Meta ads, send its `PageView` and keep the
 * visit for the join. Returns whether it sent. Never throws.
 */
export function noteMetaAdLanding(win: PixelWindow | null = defaultWindow(), now: number = Date.now()): boolean {
  try {
    if (!win || win.location.hostname !== PIXEL_HOST) return false;
    const arrival = metaAdArrival(win.location.href);
    if (!arrival) return false;
    if (privacySignal(win)) {
      forgetVisit(win);
      return false;
    }
    const kept = readVisit(win, now);
    const fbc = arrival.fbclid ? fbcFrom(arrival.fbclid, now) : kept?.fbc ?? null;
    send(win, pixelUrl('PageView', { landing: arrival.landing, fbc }));
    // The first arrival in the window dates the visit, and a join already
    // sent stays sent: a reload of the same tagged address after signing up
    // must not count the account again.
    writeVisit(win, { at: kept?.at ?? now, fbc, done: kept?.done === true });
    return true;
  } catch {
    return false;
  }
}

type SessionUser = { createdAt?: unknown; uiTelemetryEligible?: unknown } | null | undefined;

/**
 * On every web session (`sv:session`): when this browser arrived from one of
 * Homeroom's own Meta ads and the account signed in was made after that,
 * send `CompleteRegistration`, once. Returns whether it sent. Never throws.
 */
export function noteMetaAdJoin(
  user: SessionUser,
  win: PixelWindow | null = defaultWindow(),
  now: number = Date.now(),
): boolean {
  try {
    if (!win || win.location.hostname !== PIXEL_HOST) return false;
    const visit = readVisit(win, now);
    if (!visit || visit.done) return false;
    // An older session snapshot has no `createdAt`: wait for the server's answer.
    const created = typeof user?.createdAt === 'string' ? Date.parse(user.createdAt) : NaN;
    if (!Number.isFinite(created)) return false;
    const madeAfterVisit = created >= visit.at - CLOCK_SKEW_MS;
    // Somebody who asked not to be recorded (Settings > Privacy) is not sent
    // either, nor is a browser that has since turned on a privacy signal.
    const allowed = madeAfterVisit && user?.uiTelemetryEligible !== false && !privacySignal(win);
    if (allowed) {
      send(win, pixelUrl('CompleteRegistration', { landing: `https://${PIXEL_HOST}/`, fbc: visit.fbc }));
    }
    // Sent, or an account that already existed: either way this visit is settled.
    writeVisit(win, { ...visit, done: true });
    return allowed;
  } catch {
    return false;
  }
}

/** Wires both into the shell: the landing now, the join on each web session. */
export function installMetaAdPixel(): void {
  noteMetaAdLanding();
  if (typeof document === 'undefined') return;
  document.addEventListener('sv:session', (event) => {
    const detail = (event as CustomEvent<{ user?: SessionUser; verifiedSession?: boolean }>).detail;
    // A session painted from the offline snapshot is not the server's answer.
    if (!detail || detail.verifiedSession === false) return;
    noteMetaAdJoin(detail.user);
  });
}
