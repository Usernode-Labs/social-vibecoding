/**
 * THE WORKSHOP OF A COMMUNITY WITH SEVERAL APPS (docs/plans/community-apps.md):
 * a chip for each app over the list, and All, which is the first.
 *
 * Each app's work is on its own page, and the community's page is its first
 * app's. So a chip of another app goes to that app's Workshop, where the same
 * chips stand; on the community's page All adds what is open on the other
 * apps to its own list (GET /api/apps/:slug/apps/open), each row naming its
 * app, and the first app's chip leaves them out.
 *
 * The rows go into the list's own cards under its own rules
 * (../dev-board/list/task-cards.tsx): a vote the viewer still owes there is
 * under Needs you, a request nobody has started under Waiting on someone.
 */

import { type ReactNode, useEffect, useMemo, useState } from 'react';

import { Chip, ChipRail } from '@/components/ui/chip';

import { capCount } from '../../lib/count-cap';
import { useMessages } from '../../lib/i18n/react';
import { createStore } from '../../lib/plain-store.js';
import { agoStamp } from '../../lib/timestamp';
import { useStoreState } from '../../lib/use-store-state';
import type { Line } from '../ai/lines';
import { glyphOf, type TaskFacts } from '../dev-board/list/task-model';
import { openPlace } from '../dev-board/workshop/place-store';
import type { RowBrief } from '../dev-board/card/model';
import { codeWords } from '../dev-board/workshop/work-row';
import { communityScopeStore, type CommunityInfo } from '../workshop/community-scope';
import { AppTile } from './hub-shelf';
import { hasShelf, type Shelf, type ShelfApp } from './model';

/** Whose list the community's page is narrowed to its first app's: this visit's choice, kept while you look at another app. */
const onlyFirstStore = createStore<{ homes: Record<string, boolean> }>({ homes: {} });
const setOnlyFirst = (home: string, only: boolean) => onlyFirstStore.set({ homes: { ...onlyFirstStore.get().homes, [home]: only } });

export function AppChips({ slug, shelf }: { slug: string; shelf: Shelf | null | undefined }): ReactNode {
  const t = useMessages('shelf');
  const { homes } = useStoreState(onlyFirstStore);
  const { info } = useStoreState(communityScopeStore);
  if (!hasShelf(shelf) || shelf.apps.length < 2) return null;
  const home = shelf.home;
  const only = !!homes[home];
  const go = (app: string, first: boolean) => {
    setOnlyFirst(home, first);
    if (app !== slug) openPlace(app, 'workshop');
  };
  // The community's own count is every app's; its first app's is the rest of it.
  const beside = shelf.apps.filter((a) => !a.home).reduce((n, a) => n + (Number(info[a.slug]?.needs) || 0), 0);
  const owed = (app: ShelfApp) => Math.max(0, (Number(info[app.slug]?.needs) || 0) - (app.home ? beside : 0));
  return (
    <ChipRail className="shelf-chips" role="group" aria-label={t('shelf:chips.label')} data-ws-apps={home}>
      <Chip selected={slug === home && !only} data-ws-app="" onClick={() => go(home, false)}>{t('shelf:chips.all')}</Chip>
      {shelf.apps.map((app) => {
        const count = owed(app);
        return (
          <Chip key={app.slug} selected={app.home ? slug === home && only : slug === app.slug} data-ws-app={app.slug} onClick={() => go(app.slug, app.home)}>
            <span className="inline-flex max-w-[11rem] items-center gap-1.5">
              <AppTile app={app} className="h-5 w-5 rounded-md text-[13px]" />
              <span className="truncate">{app.name}</span>
              {count > 0 ? (
                <>
                  <span className="shelf-chip-count" aria-hidden="true">{capCount(count)}</span>
                  <span className="sr-only">{t('shelf:chips.votes', { count })}</span>
                </>
              ) : null}
            </span>
          </Chip>
        );
      })}
    </ChipRail>
  );
}

/** One row of GET /api/apps/:slug/apps/open (src/services/community-apps.js openWork). */
interface OpenRow {
  kind: 'change' | 'decision' | 'request';
  id: number;
  number: number | null;
  title: string;
  by: string | null;
  at: string | null;
  stage: 'vote' | 'going' | 'making' | 'open';
  href: string;
}

const KIND: Record<OpenRow['kind'], 'change' | 'vote' | 'request'> = { change: 'change', decision: 'vote', request: 'request' };

/** Pure: whether the viewer still owes this row their vote, by the keys their counts name votes by. */
export function owesVote(row: Pick<OpenRow, 'kind' | 'id'>, owed: readonly string[] | undefined): boolean {
  const key = row.kind === 'decision' ? `governance:${row.id}` : `proposal:${row.id}`;
  return row.kind !== 'request' && (owed || []).some((k) => k === key || k.startsWith(`${key}@`));
}

/** Pure: a row's facts, as the list's one set of rules reads them. */
export function openFacts(row: OpenRow, owed: readonly string[] | undefined, viewer: string | null): TaskFacts {
  const yours = !!viewer && row.by === viewer;
  if (row.stage === 'vote') return { stage: 'approval', asks: owesVote(row, owed) ? 'vote' : null, yours };
  if (row.stage === 'going') return { stage: 'almost', yours };
  return { stage: row.stage === 'making' ? 'making' : 'notStarted', yours };
}

/**
 * The other apps' open rows, for the community's list while All is on: null
 * where the list is one app's. Read again whenever work moves anywhere, a
 * burst of moves at once.
 */
export function useOpenBeside(slug: string, shelf: Shelf | null | undefined, shown: boolean): Line[] | null {
  const t = useMessages('messages');
  const { homes } = useStoreState(onlyFirstStore);
  const { info } = useStoreState(communityScopeStore);
  const wanted = hasShelf(shelf) && shelf.apps.length > 1 && shelf.home === slug && !homes[slug];
  const [read, setRead] = useState<{ slug: string; apps: Record<string, { total: number; rows: OpenRow[] }> } | null>(null);
  useEffect(() => {
    if (!wanted || !shown) return undefined;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = () => fetch(`/api/apps/${encodeURIComponent(slug)}/apps/open`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => { if (live && body?.apps) setRead({ slug, apps: body.apps }); })
      .catch(() => { /* the list keeps what it had */ });
    const again = () => { if (!timer) timer = setTimeout(() => { timer = null; void load(); }, 1500); };
    void load();
    window.addEventListener('homeroom-bot-work-changed', again);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener('homeroom-bot-work-changed', again);
    };
  }, [slug, wanted, shown]);
  const viewer = typeof window === 'undefined' ? null
    : (window as unknown as { App?: { user?: { username?: string } } }).App?.user?.username || null;
  return useMemo(() => {
    if (!wanted) return null;
    if (read?.slug !== slug || !shelf) return [];
    return shelf.apps.filter((a) => !a.home).flatMap((app) => (read.apps[app.slug]?.rows || []).map((row) => lineOf(row, app, info[app.slug], viewer, t('messages:ai.pill.vote'))));
  }, [wanted, read, slug, shelf, info, viewer, t]);
}

function lineOf(row: OpenRow, app: ShelfApp, known: CommunityInfo | undefined, viewer: string | null, vote: string): Line {
  const task = openFacts(row, known?.owed, viewer);
  const ago = agoStamp(row.at).text;
  return {
    key: `beside:${app.slug}:${row.kind}:${row.id}`,
    kind: row.kind,
    app: { slug: app.slug, name: app.name, icon_url: app.icon_url, icon_emoji: app.icon_emoji },
    glyph: glyphOf(task, KIND[row.kind]),
    number: row.number,
    title: row.title,
    right: task.asks ? vote : '',
    end: task.asks ? { kind: 'act', text: vote, decision: true } : undefined,
    tooltip: row.title,
    why: null,
    owe: !!task.asks,
    open: () => { window.location.hash = row.href; },
    project: app.name,
    ref: codeWords({ noun: KIND[row.kind], n: row.kind === 'decision' ? row.id : row.number } as RowBrief),
    sub: [row.by, ago].filter(Boolean).join(' · '),
    when: ago,
    task,
    at: row.at,
    lastAt: row.at,
    past: KIND[row.kind],
  };
}
