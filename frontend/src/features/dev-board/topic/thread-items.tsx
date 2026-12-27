/**
 * #6019 (threads, stage 3): the thread a request's or a change's page is in,
 * drawn under its root post (./request-head.tsx, ./change-head.tsx).
 *
 *   IN THIS THREAD                                   [🔔 Notify me]
 *   ┌──────────────────────────────────────────────────────────┐
 *   │ Dark mode toggle                                       › │
 *   │ Change #8 · Up for a vote · 2 replies                    │
 *   │   [m] @maya Works on my phone.                           │
 *   └──────────────────────────────────────────────────────────┘
 *
 * The other items in the thread, oldest first (./thread-model.ts words
 * them); a change's or a vote's newest replies fold under its row, and a tap
 * opens its page. The button is the viewer's Notify me / Mute for the whole
 * thread (routes/threads.js).
 *
 * 31 Oct 2026: on a page whose head has a ⋯ (`menuKey`), Notify me / Mute
 * and the moves are rows of that ⋯ (./thread-menu.ts), Unmute once muted,
 * and nothing of them sits under the list but a move's form, once its row
 * opened it. A page with no ⋯ keeps the button and the pills.
 *
 * Its first render is nothing: the thread is read in an effect, so the
 * markup the page first paints is the markup it painted before.
 */

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { RichMessage, useMessages } from '../../../lib/i18n/react';
import { shortDate } from '../../../lib/timestamp';
import { iconViewFor } from '../../apps/app-card.js';
import { FRESH, watch } from '../../../lib/live-reads';
import { Button } from '@/components/ui/button';
import { PersonAvatar } from '@/components/ui/feed';
import { GroupedList, ListRow, SectionHeader } from '@/components/ui/grouped-list';
import { BellIcon } from '@/components/ui/icons';
import {
  followButton,
  threadRows,
  type Phrase,
  type ThreadHere,
  type ThreadPayload,
} from './thread-model';
import { MOVE_LABELS, ThreadMoves, moveChoices, type MoveKind } from './thread-moves';
import { ThreadBallot } from './thread-ballot';
import { useThreadMenu, type ThreadMenuRow } from './thread-menu';
import { seedPrefetchedChange } from './topic-head';
import { threadApp } from './thread-app';
import { withVoteTitles } from '../../../lib/vote-title';

function openTopic(open: { kind: string; id: number }): void {
  const av = typeof window !== 'undefined' ? (window as any).AppView : null;
  if (av && typeof av.openTopic === 'function' && open.id > 0) av.openTopic(open.kind, open.id);
}

/** The project the page is on, as AppView has it. */
export function pageSlug(): string | null {
  const w = typeof window !== 'undefined' ? (window as any) : null;
  return threadApp().slug;
}

/**
 * The reads a thread page owns, for lib/live-reads.ts (#6231): its own thread
 * (today's rule), and the address a change's move is announced at
 * (`/api/apps/<slug>/threads/change/<id>`) for any change the last read
 * listed — the ones ./thread-model.ts `threadLayout` turns into `changes`. The
 * set is the caller's, read when the trigger arrives, so ids from a newer read
 * count. Pure.
 */
export function threadReads(pathname: string | null, slug: string | null, changeIds: ReadonlySet<number>): (url: URL) => boolean {
  const prefix = slug ? `/api/apps/${encodeURIComponent(slug)}/threads/change/` : null;
  return (url) => {
    if (!pathname) return false;
    if (url.pathname === pathname) return true;
    if (!prefix || !url.pathname.startsWith(prefix)) return false;
    const id = Number(url.pathname.slice(prefix.length));
    return Number.isInteger(id) && changeIds.has(id);
  };
}

/**
 * #6604: a thread's read, started when its page OPENS rather than when the
 * page's root post has painted. `public/js/app-view.js` calls
 * `UsernodeReact.devBoard.prefetchThread(slug, n)` in the same tick as its
 * item read, so the two go out together. One promise per path, kept 10 s and
 * consumed once (the page's first read takes it). Its answer also starts the
 * read of each change the thread lists, before any of them renders.
 */
export const PREFETCH_TTL_MS = 10_000;

interface PrefetchedThread {
  at: number;
  settled: boolean;
  data: ThreadPayload | null;
  promise: Promise<ThreadPayload | null>;
}

const prefetchedThreads = new Map<string, PrefetchedThread>();

export function threadPath(slug: string, number: number): string {
  return `/api/apps/${encodeURIComponent(slug)}/threads/${number}`;
}

/** A thread's read with the rows of the changes it lists (#6827). */
export function pathWithChanges(path: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}with=changes`;
}

// #6827: the demo flag the page's own reads carry (`?demo=1`), so a staging
// deep link's mock rows answer every read the same way.
function demoQS(): string {
  try { return (window as any).AppView?._demoQS?.() || ''; } catch { return ''; }
}

/** The same URL carrying the demo flag, when the page is a staging deep link. */
function withDemo(url: string): string {
  const demo = demoQS();
  if (!demo) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${demo.replace(/^\?/, '')}`;
}

/**
 * #6827: one read answers a change's page — the change, where it lives, its
 * thread and its proposal row with the before/after picture addresses
 * (`GET /api/apps/:slug/changes/:number/page`). Starting it when the route
 * names the change makes the page's title and body arrive after one round
 * trip instead of a chain of four. Its answer seeds the maps the page's own
 * reads go through (prefetchedThreads, topic-head's prefetchedChanges,
 * AppView._changeHomes), so nothing on the page asks the server again, and
 * it starts the main picture loading.
 */
interface ChangePageAnswer {
  sessionId: number;
  prNumber: number;
  request: number | null;
  thread: ThreadPayload | null;
  /** The thread an unproposed draft opens instead; undefined when the answer did not say. */
  draft?: { threadRootId: number } | null;
  proposal: any;
  context: any;
}

interface PrefetchedChangePage {
  at: number;
  settled: boolean;
  data: ChangePageAnswer | null;
  promise: Promise<ChangePageAnswer | null>;
}

const prefetchedChangePages = new Map<string, PrefetchedChangePage>();

export function changePagePath(slug: string, number: number): string {
  return withDemo(`/api/apps/${encodeURIComponent(slug)}/changes/${number}/page`);
}

/** The picture a change's page draws first (after, else before). */
function preloadPicture(row: any): void {
  const shots = row && row.shots;
  if (!shots || shots.state !== 'verified' || !Array.isArray(shots.artifacts)) return;
  const still = (side: string) => shots.artifacts.find((a: any) => a
    && a.variant === 'context' && a.theme === 'light' && a.media === 'png'
    && a.side === side && typeof a.url === 'string' && a.url);
  const pick = still('head') || still('base');
  if (!pick) return;
  if (preloadedPictures.has(pick.url)) return;
  preloadedPictures.add(pick.url);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = pick.url;
  } catch { /* the card loads it when it mounts */ }
}

// One URL preloaded once per visit, however many answers name it.
const preloadedPictures = new Set<string>();

/** Load the project's icon for a thread about to be drawn: its tile shows the
 *  project's first letter until the picture is there. */
export function warmProjectIcon(app: { name: string; icon_url?: string | null; icon_emoji?: string | null } | null): void {
  const icon = app ? iconViewFor(app) : null;
  if (icon?.kind !== 'image' || !icon.src || preloadedPictures.has(icon.src)) return;
  preloadedPictures.add(icon.src);
  try { new Image().src = icon.src; } catch { /* the tile loads it when it mounts */ }
}

/** Hand a page answer to the reads the page's parts already make, so they
 *  take it instead of asking again. */
function seedChangePage(slug: string, answer: ChangePageAnswer): void {
  const n = Number(answer.prNumber);
  if (answer.thread) {
    const path = answer.request
      ? threadPath(slug, Number(answer.request))
      : `${threadPath(slug, n)}?as=change`;
    const held = prefetchedThreads.get(path);
    if (!held || Date.now() - held.at >= PREFETCH_TTL_MS || !held.settled) {
      prefetchedThreads.set(path, {
        at: Date.now(), settled: true, data: answer.thread, promise: Promise.resolve(answer.thread),
      });
    }
  }
  if (answer.proposal) {
    seedPrefetchedChange([answer.proposal]);
    preloadPicture(answer.proposal);
  }
  const av = typeof window !== 'undefined' ? (window as any).AppView : null;
  if (av && av._changeHomes instanceof Map && answer.request) {
    av._changeHomes.set(`${slug}:${answer.sessionId}`, Promise.resolve(answer.request));
  }
}

// 14 Dec 2026: the change pages whose last read had no answer at all (it
// threw, or the server failed), so a caller can tell that from "no change
// has this number" (../../side-panel/column-thread.tsx). Such a read is not
// kept: the next one asks again.
const unansweredChangePages = new Set<string>();

/** Whether the last read of this change page had no answer at all. */
export function changePageUnanswered(slug: string | null, number: number | null): boolean {
  return !!slug && !!number && unansweredChangePages.has(changePagePath(slug, number));
}

/** Start (or join) a change page's own read; null for anything that is not
 *  a change's number. */
export function prefetchChangePage(slug: string | null, number: number | null): Promise<ChangePageAnswer | null> | null {
  if (!slug || !number) return null;
  const path = changePagePath(slug, number);
  const hit = prefetchedChangePages.get(path);
  if (hit && Date.now() - hit.at < PREFETCH_TTL_MS) return hit.promise;
  const entry: PrefetchedChangePage = {
    at: Date.now(), settled: false, data: null, promise: Promise.resolve(null),
  };
  const unanswered = (): null => {
    entry.settled = true;
    unansweredChangePages.add(path);
    if (prefetchedChangePages.get(path) === entry) prefetchedChangePages.delete(path);
    return null;
  };
  entry.promise = fetch(path, { credentials: 'same-origin' })
    .then((res) => {
      if (res.status >= 500) return undefined;
      unansweredChangePages.delete(path);
      return res.ok ? res.json() : null;
    })
    .then((json) => {
      if (json === undefined) return unanswered();
      entry.settled = true;
      const sessionId = Number(json && json.sessionId);
      if (!json || !Number.isInteger(sessionId) || sessionId <= 0) return null;
      const answer: ChangePageAnswer = {
        sessionId,
        prNumber: Number(json.prNumber) || number,
        request: Number(json.request) > 0 ? Number(json.request) : null,
        thread: json.thread && Array.isArray(json.thread.items) ? json.thread : null,
        ...('draft' in json ? { draft: json.draft || null } : {}),
        proposal: json.proposal || null,
        context: json.context || null,
      };
      entry.data = answer;
      seedChangePage(slug, answer);
      return answer;
    })
    .catch(unanswered);
  prefetchedChangePages.set(path, entry);
  return entry.promise;
}

/** A settled change page answer for this number, if it is here; leaves the
 *  entry in place (the page's own reads take it). */
export function peekChangePage(slug: string | null, number: number | null): ChangePageAnswer | null {
  if (!slug || !number) return null;
  const hit = prefetchedChangePages.get(changePagePath(slug, number));
  if (!hit || !hit.settled || Date.now() - hit.at >= PREFETCH_TTL_MS) return null;
  return hit.data;
}

/** The change page's own read if one has started, on its way or just in;
 *  null when there is none, and nothing is asked for here. */
export function joinChangePage(slug: string | null, number: number | null): Promise<ChangePageAnswer | null> | null {
  if (!slug || !number) return null;
  const hit = prefetchedChangePages.get(changePagePath(slug, number));
  return hit && Date.now() - hit.at < PREFETCH_TTL_MS ? hit.promise : null;
}

/** The proposal row a change page's answer carried, by the change's id, so
 *  `_fetchProposalById` reads nothing when the page already has it. */
export function peekChangeProposal(slug: string | null, sessionId: number | null): { proposal: any; context: any } | null {
  if (!slug || !sessionId) return null;
  for (const hit of prefetchedChangePages.values()) {
    if (!hit.settled || !hit.data || Date.now() - hit.at >= PREFETCH_TTL_MS) continue;
    if (hit.data.sessionId === Number(sessionId) && hit.data.proposal) {
      return { proposal: hit.data.proposal, context: hit.data.context };
    }
  }
  return null;
}

/** Where a change lives, as its page's answer said it: the request its page
 *  is on, or the thread an unproposed draft opens. Null when no fresh answer
 *  says both, so `AppView._requestHomeOf` asks. */
export function peekChangeHome(slug: string | null, sessionId: number | null): { request: number | null; draft: { threadRootId: number } | null } | null {
  if (!slug || !sessionId) return null;
  const path = `/api/apps/${encodeURIComponent(slug)}/changes/`;
  for (const [key, hit] of prefetchedChangePages) {
    if (!key.startsWith(path) || !hit.settled || !hit.data || Date.now() - hit.at >= PREFETCH_TTL_MS) continue;
    if (hit.data.sessionId === Number(sessionId) && hit.data.draft !== undefined) {
      return { request: hit.data.request, draft: hit.data.draft };
    }
  }
  return null;
}

/** Start (or join, within 10 s) a thread's own read. Returns its promise. */
export function prefetchThread(slug: string | null, number: number | null): Promise<ThreadPayload | null> | null {
  if (!slug || !number) return null;
  const path = threadPath(slug, number);
  const hit = prefetchedThreads.get(path);
  if (hit && Date.now() - hit.at < PREFETCH_TTL_MS) return hit.promise;
  const entry: PrefetchedThread = {
    at: Date.now(), settled: false, data: null, promise: Promise.resolve(null),
  };
  entry.promise = fetch(withDemo(pathWithChanges(path)), { credentials: 'same-origin' })
    .then((res) => (res.ok ? res.json() : null))
    .then((json) => {
      entry.settled = true;
      entry.data = json && Array.isArray(json.items) ? json : null;
      // #6827: the thread also carries its changes' rows (`?with=changes`),
      // so each card's page has its proposal before it renders.
      if (json && json.changes && typeof json.changes === 'object') {
        seedPrefetchedChange(json.changes);
      }
      return entry.data;
    })
    .catch(() => { entry.settled = true; return null; });
  prefetchedThreads.set(path, entry);
  return entry.promise;
}

/** The prefetched answer, if it is already here; leaves the entry in place. */
export function peekThread(path: string | null): ThreadPayload | null {
  if (!path) return null;
  const hit = prefetchedThreads.get(path);
  if (!hit || !hit.settled || Date.now() - hit.at >= PREFETCH_TTL_MS) return null;
  return hit.data;
}

/** Take the prefetched read for `path`, once. */
function takePrefetched(path: string): PrefetchedThread | null {
  const hit = prefetchedThreads.get(path);
  if (!hit) return null;
  if (Date.now() - hit.at >= PREFETCH_TTL_MS) { prefetchedThreads.delete(path); return null; }
  prefetchedThreads.delete(path);
  return hit;
}

/**
 * A page's read of its thread (routes/threads.js), and a way to read it
 * again after something on the page changed it (a vote, a move). Null until
 * it is read, so the page's first paint is the one it had before.
 */
export function useThreadPayload(slug: string | null, number: number | null, threadId: number | null = null, skip = false, asChange = false): {
  data: ThreadPayload | null;
  setData: (update: (was: ThreadPayload | null) => ThreadPayload | null) => void;
  reread: () => void;
  /** True until the first read of this path settles, whether it answers or fails. */
  loading: boolean;
} {
  const path = skip ? null : number && slug ? `/api/apps/${encodeURIComponent(slug)}/threads/${number}${asChange ? '?as=change' : ''}`
    : threadId ? `/api/threads/${threadId}` : null;
  // #6604: a read another module started before this page mounted (the
  // topic's own open, prefetchThread) is already the page's first read, so
  // its answer is here on the first render rather than a moment later.
  const peeked = titledPayload(peekThread(path));
  const [data, setData] = useState<ThreadPayload | null>(peeked);
  // Read again after a move changed the thread (./thread-moves.tsx).
  const [revision, setRevision] = useState(0);
  // #6387: the path whose read settled, so "still loading" and "nothing to
  // show" stop looking the same: a failed read clears it too.
  const [settledPath, setSettledPath] = useState<string | null>(peeked ? path : null);
  // #6139: a gap (a dropped socket, a sleeping tab) reads it again, past any saved copy.
  const freshNext = useRef(false);
  const readPath = useRef<string | null>(peeked ? path : null);
  // #6231: the changes this page last read, so a move announced by the
  // change's own id (`thread_changed`) still reaches this thread.
  const changeIds = useRef<Set<number>>(new Set());
  // A re-read of the same path keeps `data`, so it never shows as loading.
  const loading = !!path && !data && settledPath !== path;
  useEffect(() => {
    // Reading the same thread again keeps what the page shows, also if that
    // read fails; another thread starts empty.
    const again = !!path && readPath.current === path;
    readPath.current = path;
    const ids = changeIds.current;
    if (!again) { setData(null); ids.clear(); }
    if (!path) return undefined;
    let live = true;
    const fresh = freshNext.current;
    freshNext.current = false;
    const init: RequestInit = { credentials: 'same-origin', ...(fresh ? FRESH : {}) };
    // #6604: the read started when the topic opened answers this one, once.
    const pre = fresh ? null : takePrefetched(path);
    const read: Promise<ThreadPayload | null> = pre
      ? pre.promise
      : fetch(path, init)
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);
    read
      .then((json) => {
        if (!live) return;
        setSettledPath(path);
        if (json && Array.isArray(json.items)) {
          ids.clear();
          for (const item of json.items) {
            if (item && item.type === 'change' && Number.isInteger(Number(item.id))) ids.add(Number(item.id));
          }
          setData(titledPayload(json));
        } else if (!again) setData(null);
      });
    const pathname = path.split('?')[0];
    const unwatch = watch(() => {
      freshNext.current = true;
      setRevision((n) => n + 1);
    }, { reads: threadReads(pathname, slug, ids) });
    return () => { live = false; unwatch(); };
  }, [path, revision, slug]);
  return { data, setData, reread: () => setRevision((n) => n + 1), loading };
}

/**
 * The thread with each vote to close or reopen a request titled from its data
 * (lib/vote-title.ts), whatever words its stored title was filed in.
 */
function titledPayload(json: ThreadPayload | null): ThreadPayload | null {
  if (!json || !Array.isArray(json.items)) return json;
  const items = withVoteTitles(json.items);
  return items === json.items ? json : { ...json, items };
}

export function ThreadItems({ slug, number = null, asChange = false, threadId = null, here, payload, items, onChanged, menuKey }: {
  slug: string | null;
  /** Any number in the thread: the request's, or the change's own. */
  number?: number | null;
  /**
   * `number` is the change's own pull request number: read that change's
   * thread, which a request sharing the number does not lead.
   */
  asChange?: boolean;
  /** Or the thread itself, for a decision that has no number. */
  threadId?: number | null;
  here: ThreadHere;
  /** The page's own read, when it has one (./request-head.tsx): then this reads nothing itself. */
  payload?: ThreadPayload | null;
  /** The items the list names, when the page draws the rest itself. */
  items?: ThreadPayload['items'];
  onChanged?: () => void;
  /** The key of the page's ⋯, which lists Notify me / Mute and the moves. Without one, they are drawn here. */
  menuKey?: string | null;
}): ReactNode {
  const t = useMessages('project');
  const controlled = payload !== undefined;
  const own = useThreadPayload(slug, number, threadId, controlled, asChange);
  const data = controlled ? payload : own.data;
  const setData = controlled ? null : own.setData;
  const changed = onChanged || own.reread;
  const [follow, setFollow] = useState<ThreadPayload['follow'] | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setFollow(undefined); }, [data]);
  const shown = useMemo(() => (data && items ? { ...data, items } : data), [data, items]);
  const rows = useMemo(() => threadRows(shown, here), [shown, here.type, here.id]);
  const followNow = follow === undefined ? (data ? data.follow : null) : follow;
  const button = followButton(followNow);
  const [moveOpen, setMoveOpen] = useState<MoveKind | null>(null);
  useEffect(() => { setMoveOpen(null); }, [data?.thread.id]);
  const inMenu = !!menuKey;
  const moves = slug && data && data.follow ? moveChoices(data) : [];
  const menuRows: ThreadMenuRow[] = inMenu ? [
    ...(button ? [{
      // Muted, the row says what it does: Unmute.
      label: t(button.pressed ? 'project:topic.thread.follow.unmute' : button.label),
      title: t(button.hint),
      icon: followNow?.state === 'following' ? 'mute' : 'notify',
      act: () => { void press(); },
    }] : []),
    ...moves.map((kind) => ({ label: t(MOVE_LABELS[kind]), icon: 'move', act: () => setMoveOpen(kind) })),
  ] : [];
  useThreadMenu(menuKey, 'thread', menuRows);
  const pending = !!data && (data.moves || []).length > 0;
  // 1 Dec 2026: a change that went on in its own thread when the request it
  // was made for closed says so, and links back to it (thread-spin-out.js).
  const spunOutOf = data && here.type === 'change' ? data.spunOutOf || null : null;
  const spunNote = spunOutOf ? <SpunOutOf slug={slug} of={spunOutOf} /> : null;
  if (!data || (!rows.length && !(inMenu ? (pending || moveOpen) : button))) return spunNote;
  const say = (p: Phrase | string) => (typeof p === 'string' ? p : t(p.id, p.values));

  async function press() {
    if (busy || !button || !data) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/threads/${data.thread.id}/follow`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notify: button.next }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const now = await res.json();
      const next = { state: now.state, chosen: !!now.chosen };
      if (setData) setData((was) => (was ? { ...was, follow: next } : was));
      else setFollow(next);
    } catch {
      // The button says what is stored; a write that failed changed nothing.
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
    {spunNote}
    <section className="mt-3" data-thread={data.thread.id} aria-label={t('project:topic.thread.label')}>
      {rows.length || (button && !inMenu) ? <div className="flex items-center justify-between gap-2">
        {rows.length
          ? <SectionHeader className="px-0 pb-2 pt-2">{t('project:topic.thread.label')}</SectionHeader>
          : <span />}
        {button && !inMenu ? (
          <Button
            type="button"
            variant="pillNeutral"
            size="sm"
            ink="neutral"
            layout="iconRow"
            className="shrink-0"
            data-thread-follow={followNow ? followNow.state : ''}
            aria-pressed={button.pressed}
            disabled={busy}
            title={t(button.hint)}
            onClick={() => { void press(); }}
          >
            <BellIcon className="h-4 w-4" aria-hidden="true" />
            {t(button.label)}
          </Button>
        ) : null}
      </div> : null}
      {rows.length ? (
        <GroupedList data-thread-items={data.thread.id}>
          {rows.map((row) => (
            <Fragment key={row.key}>
              <ListRow
                as="button"
                title={say(row.title)}
                tooltip={say(row.title)}
                subtitle={row.facts.map(say).join(' · ')}
                data-thread-item={row.key}
                onClick={() => openTopic(row.open)}
              />
              {row.folded.length ? (
                <div className="flex flex-col gap-1 px-4 pb-3" data-thread-fold={row.key}>
                  {row.folded.map((reply) => (
                    <span key={reply.id} className="msgx-thread-line">
                      <span className="msgx-thread-face">
                        <PersonAvatar name={reply.username} size={36} aria-hidden="true" />
                      </span>
                      <strong className="msgx-thread-line-name">{reply.bot ? reply.username : `@${reply.username}`}</strong>
                      <span className="msgx-thread-line-text">{reply.text}</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </Fragment>
          ))}
        </GroupedList>
      ) : null}
      {/* Stage 6: competing changes, as one ballot. A request's page draws
          it with its changes (./thread-changes.tsx). */}
      {data.follow && here.type !== 'request' ? <ThreadBallot slug={slug} data={data} here={here} onChanged={changed} /> : null}
      {/* Stage 6: merging and splitting, for a signed-in viewer. */}
      {slug && data.follow ? (
        inMenu
          ? <ThreadMoves slug={slug} data={data} onChanged={changed} open={moveOpen} onOpen={setMoveOpen} pills={false} />
          : <ThreadMoves slug={slug} data={data} onChanged={changed} />
      ) : null}
    </section>
    </>
  );
}

/**
 * 1 Dec 2026: the line on a change's own page that says which request it was
 * made for, and when that request closed: the change was still open then,
 * so it went on in a thread of its own (services/thread-spin-out.js). The
 * number opens the request's page.
 */
function SpunOutOf({ slug, of }: { slug: string | null; of: NonNullable<ThreadPayload['spunOutOf']> }): ReactNode {
  const href = slug ? `#app/${encodeURIComponent(slug)}/dev/issues/${of.number}` : `#${of.number}`;
  const date = of.closedAt ? shortDate(of.closedAt) : '';
  const open = (event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault: () => void }) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openTopic({ kind: 'issue', id: of.number });
  };
  return (
    <p className="dev-change-stale mt-3" role="note" data-thread-spun-out-of={of.number}>
      <RichMessage
        id={date ? 'project:topic.thread.spunOutOf' : 'project:topic.thread.spunOutOfOpen'}
        values={date ? { number: of.number, date } : { number: of.number }}
        components={[<a key="n" href={href} className="font-semibold text-violet-700 hover:underline dark:text-violet-300" title={of.title || undefined} data-thread-spun-out-request={of.number} onClick={open} />]}
      />
    </p>
  );
}
