/**
 * THE COMMUNITIES YOU PINNED AND THE ONES YOU ARE IN (One Home, #6361): what
 * the Communities tab's page draws (../communities/), and the reads behind
 * it. Home drew them, as Pinned communities, until the tab came back; Home
 * still reads this store for what its search finds.
 *
 *   pins    GET /api/me/home-pins (src/services/home-pins.js), the account's
 *           list in its order. A community can be pinned without joining.
 *   joined  GET /api/apps?scope=joined, the communities the viewer is in, for
 *           the page's Joined group (the ones in it but not pinned).
 *   owed    GET /api/workshop/counts, each community's votes waiting on the
 *           viewer, for the tiles' blue number. An automatic membership the
 *           viewer never took part in (`unchosen`) owes nothing, as on the
 *           Communities tab before it.
 *
 * Read once the shell knows who is signed in, and again whenever a join or a
 * leave lands (Home.MEMBERSHIP_EVENT): joining pins the community on the
 * server, so the list is read back rather than guessed.
 *
 * AND READ AGAIN ON EVERY REFRESH OF HOME (request 6500): `refreshHomePins`
 * re-runs this read and the community scope's own, so a vote that went up
 * while the tab was open puts its number on the tiles without a hard reload.
 * `loadHomePins` queues one more read behind a running one, the way
 * `Home.load` does, so a refresh never ends on an answer older than itself.
 * The counts read asks the network for the current numbers (no-cache): a
 * copy the service worker saved is what left the number stuck. A counts read
 * that fails keeps the numbers already on screen instead of zeroing them.
 */
import { plainErrorText } from '../../lib/error-text';
import { communityFace, onAppFace, patchFace, patchRow } from '../../lib/app-face';
import { keepCopy, keptCopy, keptLoaded } from '../../lib/kept-copies';
import { createStore } from '../../lib/plain-store.js';
import { sharedJson } from '../../lib/shared-read';
import { keepDevicePins, takeDevicePins } from '../guest/device-pins';
import { loadCommunities } from '../workshop/community-scope';

export interface HomePin {
  slug: string;
  name: string;
  iconUrl: string | null;
  iconEmoji: string | null;
  iconColor: string | null;
  member: boolean;
  /**
   * The picture its group chose for its card, and its dark twin, where it
   * has one (services/home-pins.js `list`): the Communities page's card and
   * the kit tile's band. Optional, so a pin kept before they were sent reads
   * as one with no picture.
   */
  illustrationUrl?: string | null;
  illustrationDarkUrl?: string | null;
}

export interface JoinedCommunity {
  slug: string;
  name?: string;
  /** The name the community set for itself, or null (../../lib/app-face.ts communityNameOf). */
  community_name?: string | null;
  icon_url?: string | null;
  icon_emoji?: string | null;
  icon_color?: string | null;
  /** How many are in it (the app list's count of community members): the compact card's second line. */
  member_count?: number;
  demo?: boolean;
}

export interface HomePinsState {
  ready: boolean;
  pins: HomePin[];
  joined: JoinedCommunity[];
  owed: Record<string, number>;
  /**
   * The read had no answer and nothing was saved on this phone, so `pins`
   * and `joined` being empty says nothing about the person (the
   * native-offline proposal: Communities read "You are not in a community
   * yet" after a cold launch offline). Optional so a fixture without it reads
   * as an answer.
   */
  failed?: boolean;
}

/** The kept copy (lib/kept-copies.ts) of the last answer, drawn when a read has none. */
const KEPT_NAME = 'home:pins';

const INITIAL: HomePinsState = { ready: false, pins: [], joined: [], owed: {} };

export const homePinsStore = createStore<HomePinsState>(INITIAL);

async function readJson(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, { credentials: 'same-origin', ...init });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** The tiles' numbers from one counts answer. */
function owedFrom(countsBody: any): Record<string, number> {
  const owed: Record<string, number> = {};
  for (const [slug, c] of Object.entries(countsBody?.counts || {}) as Array<[string, any]>) {
    owed[slug] = c && !c.unchosen ? Math.max(0, Number(c.needs) || 0) : 0;
  }
  return owed;
}

let loading: Promise<void> | null = null;
let queued: Promise<void> | null = null;
// Whose account the running read was asked for (#6591), so a read once
// signed in can tell whether the one already on its way answers it.
let loadingFor: unknown = null;

function viewerId(): unknown {
  return typeof window === 'undefined' ? null : ((window as any).App?.user?.id ?? null);
}

/**
 * Read all three. Quiet on failure: the grid keeps what it had.
 *
 * A call that lands while a read is running queues exactly ONE more read
 * behind it, shared by every caller in that window (the same shape as
 * `Home.load`): a refresh must never end on the answer it was queued to
 * replace.
 */
export function loadHomePins(): Promise<void> {
  if (loading) {
    if (!queued) {
      const rerun = () => { queued = null; return loadHomePins(); };
      queued = loading.then(rerun, rerun);
    }
    return queued;
  }
  const run = readAll();
  loading = run;
  loadingFor = viewerId();
  const settle = () => { if (loading === run) loading = null; };
  run.then(settle, settle);
  return run;
}

type KeptPins = Pick<HomePinsState, 'pins' | 'joined' | 'owed'>;

async function readAll(): Promise<void> {
  try {
    let joinedFailed = false;
    const [pinsBody, appsBody, countsBody] = await Promise.all([
      readJson('/api/me/home-pins'),
      // These two are the community scope's reads too (loadCommunities), a
      // moment apart on every page load: one request serves both (#6591).
      sharedJson<any>('/api/apps?scope=joined').catch(() => { joinedFailed = true; return null; }),
      // The current numbers, never the worker's saved copy (request 6500).
      sharedJson<any>('/api/workshop/counts', { fresh: true }).catch(() => null),
    ]);
    const current = homePinsStore.get();
    // A joined list that failed is not an empty one: keep the one on screen,
    // or the one this phone saved, rather than saying they joined nothing.
    const joined = joinedFailed
      ? (current.joined.length ? current.joined : keptCopy<KeptPins>(KEPT_NAME)?.joined || [])
      : (Array.isArray(appsBody?.apps) ? appsBody.apps : [])
        .filter((a: any) => a && a.slug && a.is_member && !a.demo);
    // A counts read that failed says nothing about the votes, so the tiles
    // keep the numbers they already had rather than dropping to zero.
    const owed = countsBody ? owedFrom(countsBody) : current.owed;
    const pins = Array.isArray(pinsBody?.pins) ? pinsBody.pins : [];
    homePinsStore.set({ ready: true, failed: false, pins, joined, owed });
    if (!joinedFailed) keepCopy(KEPT_NAME, { pins, joined, owed });
  } catch {
    const current = homePinsStore.get();
    // What is on screen came from an answer: it stays.
    if (current.ready && !current.failed) {
      homePinsStore.set({ ready: true });
      return;
    }
    // Offline, the read can fail before this device's copies have loaded.
    await keptLoaded();
    const kept = keptCopy<KeptPins>(KEPT_NAME);
    if (kept) {
      homePinsStore.set({
        ready: true,
        failed: false,
        pins: Array.isArray(kept.pins) ? kept.pins : [],
        joined: Array.isArray(kept.joined) ? kept.joined : [],
        owed: kept.owed && typeof kept.owed === 'object' ? kept.owed : {},
      });
    } else {
      homePinsStore.set({ ready: true, failed: true });
    }
  }
}

/**
 * HOW MANY CARDS THE COMMUNITIES PAGE HOLDS A PLACE FOR while its first read
 * is on its way (../communities/index.tsx): as many pinned and joined
 * communities as this device last saw for this account (the kept copy, never
 * drawn in the answer's place here, only counted). With no copy, or one that
 * says they are in none, nothing is held: a person with no communities sees
 * no placeholder come and go. `known` stays false until a copy was counted.
 */
export const homePinsHeldStore = createStore<{ known: boolean; pinned: number; joined: number }>(
  { known: false, pinned: 0, joined: 0 },
);

/** Count the kept copy for the placeholders, once the copies are readable. Does nothing once an answer is in. */
export async function holdHomePins(): Promise<void> {
  if (homePinsStore.get().ready) return;
  await keptLoaded();
  if (homePinsStore.get().ready) return;
  const kept = keptCopy<KeptPins>(KEPT_NAME);
  if (!kept) return;
  const pins = Array.isArray(kept.pins) ? kept.pins : [];
  const on = new Set(pins.map((pin) => pin && pin.slug));
  const joined = (Array.isArray(kept.joined) ? kept.joined : []).filter((row) => row && !on.has(row.slug));
  homePinsHeldStore.set({ known: true, pinned: pins.length, joined: joined.length });
}

/**
 * A community's face changed (../../lib/app-face.ts): its pin and its row in
 * the joined list take the new one, on Home's pinned communities and the
 * Communities page alike, and so does the copy this phone keeps for a read
 * that gets no answer. A new card picture has no address in the push (the
 * pins read it off the picture's own row), so a pinned one is read again.
 */
onAppFace((patch, source) => {
  const cur = homePinsStore.get();
  if (!cur.ready) return;
  // A pin is named as its community is.
  const named = communityFace(patch);
  const pins = cur.pins.map((pin) => patchFace(pin, named));
  const joined = cur.joined.map((row) => patchRow(row, patch));
  const changed = pins.some((pin, i) => pin !== cur.pins[i]) || joined.some((row, i) => row !== cur.joined[i]);
  if (changed) {
    homePinsStore.set({ pins, joined });
    if (!cur.failed) keepCopy(KEPT_NAME, { pins, joined, owed: cur.owed });
  }
  // Only the push: every record carries its picture, changed or not.
  if (source === 'push' && patch.featuredIllustration !== undefined && cur.pins.some((pin) => pin.slug === patch.slug)) {
    void loadHomePins();
  }
});

/**
 * The read once signed in (the session event, Home's first mount). It says
 * nothing new about the pins, so a read already on its way for the same
 * account answers it, rather than queueing a second read of all three
 * (#6591: every cold load read the pins, the joined list and the counts
 * twice, Home.load's read and then this one queued behind it). A read for
 * another account, or none running, reads as `loadHomePins` does.
 */
export function loadHomePinsForSession(userId: unknown = viewerId()): Promise<void> {
  if (loading && userId != null && loadingFor === userId) return queued || loading;
  return loadHomePins();
}

/**
 * Re-read what Home's tiles count (request 6500): the pins, the joined
 * communities and the votes waiting (`loadHomePins`), and the community
 * scope's list and counts (`loadCommunities`), which fills the switcher, the
 * sidebar and the Needs you total. Every path back to Home and every pull to
 * refresh calls it; a pull passes `{ force: true }`, which skips the scope's
 * thirty-second wait and asks the server rather than a saved copy. Signed
 * out it does nothing.
 */
export async function refreshHomePins({ force = false }: { force?: boolean } = {}): Promise<void> {
  if (typeof window === 'undefined' || !(window as any).App?.user) return;
  await Promise.all([loadHomePins(), loadCommunities(force)]);
}

/**
 * WHAT IS GOING ON IN EACH OF YOUR COMMUNITIES (Drea's review of #6699), for
 * the cards the Communities page draws: the ones you pinned (from 768px)
 * and the compact cards of the ones you joined (at every width;
 * ../communities/card.tsx): GET /api/me/home-pins/activity
 * (services/home-pins.js `activity`), keyed by slug, for the ones you pinned
 * and the others you are in. Read only where the cards are drawn, so a page
 * that draws tiles asks for nothing it does not show; quiet on failure, when
 * each card draws its name (and a joined one its members) alone.
 */
export interface PinActivity {
  members: number;
  liveWeek: number;
  activeWeek: number;
  people: Array<{ username: string; avatarUrl: string | null }>;
  /** What the community says it is, when it says anything. */
  description?: string;
}

export const homePinsActivityStore = createStore<{ ready: boolean; bySlug: Record<string, PinActivity> }>(
  { ready: false, bySlug: {} },
);

let activityLoading: Promise<void> | null = null;

async function readActivity(): Promise<void> {
  try {
    const body = await readJson('/api/me/home-pins/activity');
    const bySlug = body && body.activity && typeof body.activity === 'object' ? body.activity : {};
    homePinsActivityStore.set({ ready: true, bySlug });
  } catch {
    /* the cards keep what they had */
  }
}

export function loadHomePinsActivity(): Promise<void> {
  if (activityLoading) return activityLoading;
  const run = readActivity();
  activityLoading = run;
  const settle = () => { if (activityLoading === run) activityLoading = null; };
  run.then(settle, settle);
  return run;
}

function toast(text: string) {
  try { (window as any).PlatformUI?.toast?.(text); } catch { /* no kit */ }
}

/**
 * Pin or unpin a community on Home. Optimistic: the tile moves at once, and
 * the server's answer (the whole list) replaces it. `say` writes the toast.
 */
export async function setHomePin(pin: Omit<HomePin, 'member'> & { member?: boolean }, on: boolean, say: {
  pinned: string; unpinned: string; failed: (reason: string) => string;
}): Promise<boolean> {
  const before = homePinsStore.get().pins;
  const next = on
    ? (before.some((p) => p.slug === pin.slug) ? before : [...before, { member: false, ...pin } as HomePin])
    : before.filter((p) => p.slug !== pin.slug);
  homePinsStore.set({ pins: next });
  try {
    const res = await fetch(`/api/me/home-pins/${encodeURIComponent(pin.slug)}`, {
      method: on ? 'PUT' : 'DELETE',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
    if (Array.isArray(body?.pins)) homePinsStore.set({ pins: body.pins });
    toast(on ? say.pinned : say.unpinned);
    return true;
  } catch (err) {
    homePinsStore.set({ pins: before });
    toast(say.failed(plainErrorText(err)));
    return false;
  }
}

/**
 * Pins kept on this device while signed out move to the account, once, at
 * the first session (One Home, #6361; ../guest/device-pins.ts). Quiet when
 * there are none; a toast says how many moved when there were.
 */
let importing: Promise<number> | null = null;
/** Resolves with how many pins moved: none means the account's list is as it was. */
export function importDevicePins(say: (count: number) => string): Promise<number> {
  if (importing) return importing;
  importing = (async () => {
    const pins = takeDevicePins();
    if (!pins.apps.length && !pins.communities.length) return 0;
    // A request that fails puts its pins back on the device, for the next
    // session to move; a slug the server refuses (gone, or not visible) is
    // dropped, as the import route skips it.
    const post = (url: string, body: unknown) => fetch(url, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((res) => res.ok || (res.status >= 400 && res.status < 500 && res.status !== 401)).catch(() => false);
    const left = { apps: [] as string[], communities: [] as string[] };
    if (pins.communities.length && !(await post('/api/me/home-pins/import', { slugs: pins.communities }))) {
      left.communities = pins.communities;
    }
    for (const slug of pins.apps) {
      if (!(await post(`/api/apps/${encodeURIComponent(slug)}/favorite`, { favorited: true }))) left.apps.push(slug);
    }
    keepDevicePins(left);
    const moved = pins.apps.length - left.apps.length + pins.communities.length - left.communities.length;
    if (moved) toast(say(moved));
    try { await (window as any).Home?.load?.(); } catch { /* the grid reads them on its next load */ }
    return moved;
  })().finally(() => { importing = null; });
  return importing;
}

/** Keep the list fresh: after a join or a leave, and once signed in. */
export function wireHomePins(moveMessage?: (count: number) => string): () => void {
  if (typeof document === 'undefined') return () => {};
  const reload = (event: Event) => {
    // Signed out: nothing to read, and nothing of the last account to keep.
    if (event.type === 'sv:session' && !(event as CustomEvent).detail?.user) {
      homePinsStore.set({ ...INITIAL });
      return;
    }
    if (event.type === 'sv:session') {
      const userId = (event as CustomEvent).detail?.user?.id ?? null;
      // Pins that moved changed the list on the server: read it back after
      // them. Otherwise a read already running for this account will do.
      const moving = moveMessage ? importDevicePins(moveMessage) : Promise.resolve(0);
      void moving.then((moved) => (moved ? loadHomePins() : loadHomePinsForSession(userId)));
      return;
    }
    void loadHomePins();
  };
  document.addEventListener('sv:membership-changed', reload);
  document.addEventListener('sv:session', reload);
  // The legacy screens reach the refresh through the bridge, as they reach
  // every island: Home._loadOnce and app.js's Home pull (request 6500).
  const host = window as unknown as { UsernodeReact?: Record<string, unknown> };
  (host.UsernodeReact ||= {}).homePins = { refresh: refreshHomePins };
  return () => {
    document.removeEventListener('sv:membership-changed', reload);
    document.removeEventListener('sv:session', reload);
    const bridge = (window as unknown as { UsernodeReact?: Record<string, unknown> }).UsernodeReact;
    if (bridge?.homePins) delete bridge.homePins;
  };
}
