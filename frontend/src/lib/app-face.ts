/**
 * AN APP'S FACE CHANGED: every place that keeps it hears once (10 Dec 2026).
 *
 * ── The problem, stated as somebody hit it ────────────────────────────
 *
 * An owner had a project's hub open on an iPhone when a change that gave the
 * project a real icon (dapp.json `icon`) went live. The hub kept its letter
 * tile and its purple bar. After leaving and coming back the hero and the bar
 * turned green, but the Resume strip above the tab bar (`#platform-parked`)
 * still showed the letter. The server had said so at once: a deploy that
 * changes the icon broadcasts `app_update` with `action: 'icon_changed'`
 * (src/services/app-manifest.js reconcileAppIcon, src/services/app-sketch.js
 * saveIcon), to every signed-in client that can see the app
 * (src/services/ws-delivery.js). Its one listener (public/js/app.js
 * handleAppUpdate) patched Home's tile and nothing else, so every other copy
 * of the face kept the old one, some of them in storage across reloads.
 *
 * ── The rule ─────────────────────────────────────────────────────────
 *
 * An app's FACE is what a surface draws it with: its name, its icon (an image
 * or an emoji), the colour its dapp.json sets beside the icon (the page
 * derives one from the icon when it sets none: ./community-color.ts), and its
 * card picture. Many places keep a copy, each for its own reasons, and each
 * one subscribes here (`onAppFace`) and patches its own copy, in memory and in
 * the storage it keeps, so a surface mounted later draws the new face too:
 *   - the open project: the header's record (../features/improve/), which the
 *     header tile, the hub's hero and the project's colour read, and the app
 *     view's own record (public/js/app.js `_onAppFace`, AppView.appData);
 *   - the app you left and the app on screen (../features/nav/parked-store.js),
 *     the apps you left (recent-apps-store.js) and your pinned communities
 *     (pinned-apps-store.js): ../features/nav/mount.ts;
 *   - your communities (../features/workshop/community-scope.ts): the sidebar,
 *     the switcher, the phone's drawer;
 *   - Home's apps and pinned communities and the Communities page
 *     (../features/home/home.js, home-pins-store.ts);
 *   - the project channels in Messages (../features/messages/store.ts).
 * Nothing here keeps a face of its own: a copy that nobody keeps cannot go
 * stale.
 *
 * Two kinds of news come in:
 *   - the server's push (`applyAppUpdate`): `renamed`, `icon_changed` and
 *     `illustration_changed`, the three `app_update` actions that are about
 *     the face, and `community_named`, about the name its community set for
 *     itself, which a copy that stands for the community is drawn with
 *     (`communityFace`);
 *   - an app's record as the server answered it (`applyAppRecord`): the app
 *     view's read of GET /api/apps/:slug, never the service worker's saved
 *     copy (AppView._noteAppRecordRead). That is how a device that was asleep
 *     when the push went out catches up: the router reads the record again on
 *     a reconnect and on coming back to the tab (App._refreshAppFaces).
 *
 * ── The saved copy of the record ─────────────────────────────────────
 *
 * GET /api/apps/:slug is in the service worker's boot lane (public/sw.js
 * BOOT_READ_PATTERNS): on a slow link the next open is answered from the copy
 * saved before the change. So a push also MARKS the app (in storage, so the
 * mark outlives a reload) until a record the server answered arrives, and the
 * app view asks for a marked app's record with `cache: 'no-store'`, which the
 * worker answers from the network and which retires its saved copy
 * (public/sw.js, the `no-store` branch of its fetch handler). No request is
 * made at the moment of the push: every client that can see the app hears
 * it at once, and a read each would be a burst for nothing.
 *
 * NOTHING HERE MAY BE CALLED DURING AN INITIAL RENDER: the mark is read from
 * storage, and the subscribers write to stores.
 */

/** What a face can carry. A field that is absent is not known, and is left as it is. */
export interface AppFacePatch {
  slug: string;
  /** A name of its own, never the slug standing in for one. */
  name?: string;
  /** On a community's first app: the name the community set for itself, or null for none. */
  communityName?: string | null;
  /** The icon image, `/app-icons/<id>`, or null for none. */
  iconUrl?: string | null;
  /** The emoji icon, for an app with no image, or null. */
  iconEmoji?: string | null;
  /** What dapp.json sets beside the icon (`icon.color`), or null. */
  iconColor?: string | null;
  /** The card picture its group voted in (`apps.featured_illustration`), or null. */
  featuredIllustration?: unknown;
}

/** Where the news came from: the server's push, or a record it answered. */
export type AppFaceSource = 'push' | 'record';

export type AppFaceListener = (patch: AppFacePatch, source: AppFaceSource) => void;

/** The fields of a face, as a camel-cased copy names them (the strips, the communities, Home's pins). */
export const FACE_FIELDS = ['name', 'iconUrl', 'iconEmoji', 'iconColor'] as const;
export type FaceField = (typeof FACE_FIELDS)[number];

/** The same fields, as an API row names them (Home's apps, AppView.appData, the joined list). */
const ROW_FIELDS: Record<FaceField | 'featuredIllustration', string> = {
  name: 'name',
  iconUrl: 'icon_url',
  iconEmoji: 'icon_emoji',
  iconColor: 'icon_color',
  featuredIllustration: 'featured_illustration',
};

const listeners = new Set<AppFaceListener>();

/** Hear every change of an app's face. Returns the unsubscribe. */
export function onAppFace(listener: AppFaceListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

/** The icon image's address off an API row: `icon_url`, else the raw `icon_image_id`. */
function rowIconUrl(row: Record<string, unknown>): string | null | undefined {
  if (!('icon_url' in row) && !('icon_image_id' in row)) return undefined;
  const url = str(row.icon_url);
  if (url) return url;
  const id = str(row.icon_image_id);
  return id ? `/app-icons/${id}` : null;
}

/** A face from an API row (GET /api/apps/:slug), or null when it names no app. */
export function faceFromRecord(row: unknown): AppFacePatch | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const slug = str(r.slug);
  if (!slug) return null;
  const patch: AppFacePatch = { slug };
  const name = str(r.name);
  if (name && name !== slug) patch.name = name;
  if ('community_name' in r) patch.communityName = str(r.community_name);
  const iconUrl = rowIconUrl(r);
  if (iconUrl !== undefined) patch.iconUrl = iconUrl;
  if ('icon_emoji' in r) patch.iconEmoji = str(r.icon_emoji);
  if ('icon_color' in r) patch.iconColor = str(r.icon_color);
  if ('featured_illustration' in r) patch.featuredIllustration = r.featured_illustration ?? null;
  return patch;
}

/** A face from an `app_update` push, or null when the push is not about one. */
export function faceFromAppUpdate(data: unknown): AppFacePatch | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const slug = str(d.slug) || str(d.appSlug);
  if (!slug) return null;
  if (d.action === 'renamed') {
    const name = str(d.newName);
    return name && name !== slug ? { slug, name } : null;
  }
  if (d.action === 'community_named') {
    const name = str(d.appName);
    return { slug, ...(name && name !== slug ? { name } : {}), communityName: str(d.communityName) };
  }
  if (d.action === 'icon_changed') {
    const patch: AppFacePatch = { slug, iconUrl: str(d.iconUrl), iconEmoji: str(d.iconEmoji) };
    // The colour rides the same push from the deploys that send it; a push
    // that does not carry it says nothing about it.
    if ('iconColor' in d) patch.iconColor = str(d.iconColor);
    return patch;
  }
  if (d.action === 'illustration_changed') {
    return { slug, featuredIllustration: d.illustration ?? null };
  }
  return null;
}

// The names communities set for themselves, as the shared store knows them
// (features/workshop/community-scope.ts registers itself here): a copy of a
// face then asks for one without importing that store.
let ownNames: (slug: string) => string | null | undefined = () => null;
export function readCommunityNames(read: typeof ownNames): void { ownNames = read; }

/**
 * The face as a copy that stands for the COMMUNITY takes it (a pin, its
 * channel): named by the name the community set for itself, where it has one.
 */
export function communityFace(patch: AppFacePatch): AppFacePatch {
  // A rename of its first app does not say what the community is called.
  const own = patch.communityName !== undefined ? patch.communityName : ownNames(patch.slug);
  return own ? { ...patch, name: own } : patch;
}

/**
 * What the community is called, off an API row of any app in it, or the shared
 * store's entry for it: either says so where that is not the app's own name.
 */
export function communityNameOf(row: {
  slug?: string; name?: string | null; community_name?: string | null; communityName?: string | null; home_name?: string | null;
} | null | undefined): string {
  return row?.home_name || row?.community_name || row?.communityName || row?.name || row?.slug || '';
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  // A card picture is an object; two copies of the same one are the same.
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
  }
  return false;
}

/**
 * `entry` with the patch's fields among `fields`, or `entry` itself when it
 * is another app's or nothing differs (so a store can skip a write).
 */
export function patchFace<T extends { slug?: string | null }>(
  entry: T,
  patch: AppFacePatch,
  fields: readonly FaceField[] = FACE_FIELDS,
): T {
  if (!entry || entry.slug !== patch.slug) return entry;
  let next: T | null = null;
  for (const field of fields) {
    const value = patch[field];
    if (value === undefined) continue;
    const current = (entry as Record<string, unknown>)[field];
    if ((current ?? null) === (value ?? null)) continue;
    if (!next) next = { ...entry };
    (next as Record<string, unknown>)[field] = value ?? null;
  }
  return next || entry;
}

/**
 * An API row (snake-cased) with the patch's fields, or `row` itself when it
 * is another app's or nothing differs. `featured_illustration` too, and the
 * raw `icon_image_id` beside `icon_url`, so a reader that falls back to it
 * never draws the old image.
 */
export function patchRow<T extends { slug?: string | null }>(row: T, patch: AppFacePatch): T {
  if (!row || row.slug !== patch.slug) return row;
  const r = row as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  const put = (key: string, value: unknown) => {
    if (same(r[key] ?? null, value ?? null)) return;
    if (!next) next = { ...r };
    next[key] = value ?? null;
  };
  for (const field of [...FACE_FIELDS, 'featuredIllustration'] as const) {
    const value = patch[field];
    if (value !== undefined) put(ROW_FIELDS[field], value);
  }
  if (patch.communityName !== undefined) put('community_name', patch.communityName);
  if (patch.iconUrl !== undefined && 'icon_image_id' in r) {
    const id = typeof patch.iconUrl === 'string' ? /^\/app-icons\/([^/?#]+)$/.exec(patch.iconUrl)?.[1] || null : null;
    put('icon_image_id', id);
  }
  return (next || row) as T;
}

/* ── the mark: a face changed since the worker saved the record ───────── */

const MARK_KEY = 'homeroom:app-face-changed:v1';
/** As long as the worker keeps an API answer (public/sw.js API_CACHE_MAX_AGE_MS). */
const MARK_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MARK_MAX = 50;

function readMarks(now = Date.now()): Record<string, number> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(MARK_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return {};
    const marks: Record<string, number> = {};
    for (const [slug, at] of Object.entries(raw)) {
      if (typeof at === 'number' && now - at < MARK_MAX_AGE_MS) marks[slug] = at;
    }
    return marks;
  } catch {
    return {};
  }
}

function writeMarks(marks: Record<string, number>): void {
  try {
    const slugs = Object.keys(marks).sort((a, b) => marks[b] - marks[a]).slice(0, MARK_MAX);
    if (!slugs.length) { window.localStorage.removeItem(MARK_KEY); return; }
    window.localStorage.setItem(MARK_KEY, JSON.stringify(Object.fromEntries(slugs.map((s) => [s, marks[s]]))));
  } catch { /* no storage: the record is asked for as usual */ }
}

/** Whether `slug`'s face changed since a record the server answered: ask past every saved copy. */
export function faceChanged(slug: string): boolean {
  if (!slug || typeof window === 'undefined') return false;
  return slug in readMarks();
}

function mark(slug: string): void {
  if (typeof window === 'undefined') return;
  const marks = readMarks();
  marks[slug] = Date.now();
  writeMarks(marks);
}

function unmark(slug: string): void {
  if (typeof window === 'undefined') return;
  const marks = readMarks();
  if (!(slug in marks)) return;
  delete marks[slug];
  writeMarks(marks);
}

/* ── the two ways in ──────────────────────────────────────────────── */

function notify(patch: AppFacePatch, source: AppFaceSource): void {
  for (const listener of [...listeners]) {
    // One holder's failure never keeps the others from hearing.
    try { listener(patch, source); } catch (err) {
      try { console.warn('[app-face] a holder failed to take the new face', err); } catch { /* no console */ }
    }
  }
}

/** The server's push (`app_update`). True when it was about a face. */
export function applyAppUpdate(data: unknown): boolean {
  const patch = faceFromAppUpdate(data);
  if (!patch) return false;
  mark(patch.slug);
  notify(patch, 'push');
  return true;
}

/**
 * An app's record as the SERVER answered it. Never hand in the worker's
 * saved copy: it is the old face this exists to replace.
 */
export function applyAppRecord(row: unknown): boolean {
  const patch = faceFromRecord(row);
  if (!patch) return false;
  unmark(patch.slug);
  notify(patch, 'record');
  return true;
}

/* ── the bridge, for the classic scripts ──────────────────────────────── */

if (typeof window !== 'undefined') {
  const host = window as unknown as { UsernodeReact?: Record<string, unknown> };
  const bridge = (host.UsernodeReact ||= {});
  bridge.appFace = {
    /** public/js/app.js handleAppUpdate. */
    applyUpdate: applyAppUpdate,
    /** public/js/app-view.js _noteAppRecordRead, for an answer the server gave. */
    applyRecord: applyAppRecord,
    /** public/js/app.js: the router's own records (AppView.appData, the running app). */
    subscribe: onAppFace,
    /** public/js/app-view.js open: whether to ask past the worker's saved copy. */
    changed: faceChanged,
  };
}
