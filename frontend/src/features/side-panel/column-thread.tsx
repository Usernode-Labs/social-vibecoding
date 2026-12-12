/**
 * The thread the column draws itself (12 Dec 2026; stage 4a of one thread
 * host, ./native-thread.ts): a request's, a change's or a decision's page in
 * the shared host (../thread-host/thread-host.tsx), in this document, where
 * the column otherwise frames a second copy of the platform.
 *
 * Before the host mounts it knows two things the framed copy learned by
 * loading the item's project as its own: the project's record (the same
 * `GET /api/apps/<slug>?manifest=summary` AppView reads; AppView's own when
 * it holds that project), which AppView records for the thread, and the
 * change's session when the route named it by its pull request number (the
 * change page's own read, ../dev-board/topic/thread-items.tsx
 * prefetchChangePage, whose answer the page then draws from). Either read
 * failing (a project the viewer cannot see, a number no change has, no
 * connection), the item opens at its own address instead, its project's
 * Workshop, whose page already says each of those (./controller.ts
 * openInWorkshop, the column's "Open in workshop"). Until stage 5 the column
 * framed the page then.
 *
 * The host is keyed by the project and the item, so another project's #7 is
 * a fresh host, its thread opened again. Its classes are the Workshop
 * panel's (`dev-ws-side-body`, `dev-ws-side-page`), so the page lays out as
 * it does in a panel beside a list; app.css fills the column's body with it.
 * `side-panel-thread` gives it the framed page's look (stage 4b): app.css
 * names it wherever it names the framed document beside All workshop
 * threads (`html.in-side-panel.side-panel-beside-ai`), at the same
 * specificity, so the two cascade alike.
 */

import { useEffect, useState, type ReactNode } from 'react';

import { prefetchChangePage } from '../dev-board/topic/thread-items';
import { ThreadHost, type ThreadProject, type ThreadRef } from '../thread-host/thread-host';
import { close, openInWorkshop } from './controller';
import type { NativeThread } from './native-thread';
import { sidePanelStore } from './store.js';

interface Ready {
  item: ThreadRef;
  project: ThreadProject;
}

/** The project's record, as AppView reads it: AppView's own when it holds it. */
async function projectRecord(slug: string): Promise<ThreadProject | null> {
  const av = typeof window !== 'undefined' ? (window as any).AppView : null;
  const held = av && av.appData && av.appData.slug === slug ? av.appData : null;
  if (held) return { slug, data: held, readOnly: held.can_collaborate === false };
  try {
    const res = await fetch(`/api/apps/${encodeURIComponent(slug)}?manifest=summary`, { credentials: 'same-origin' });
    if (!res.ok) return null;
    const body = await res.json();
    const app = body && body.app && typeof body.app === 'object' ? body.app : null;
    if (!app || app.slug !== slug) return null;
    return { slug, data: app, readOnly: app.can_collaborate === false };
  } catch {
    return null;
  }
}

/** The item by its own id: a change known by its number is read for its session. */
async function threadItem(thread: NativeThread): Promise<ThreadRef | null> {
  if (thread.id) return { kind: thread.kind, id: thread.id };
  if (!thread.pr) return null;
  const answer = await prefetchChangePage(thread.slug, thread.pr);
  const id = Number(answer && answer.sessionId);
  return Number.isSafeInteger(id) && id > 0 ? { kind: 'proposal', id } : null;
}

export function ColumnThread({ thread }: { thread: NativeThread }): ReactNode {
  const [ready, setReady] = useState<Ready | null>(null);
  useEffect(() => {
    let live = true;
    setReady(null);
    void Promise.all([projectRecord(thread.slug), threadItem(thread)]).then(([project, item]) => {
      if (!live) return;
      if (!project || !item) {
        openInWorkshop();
        return;
      }
      setReady({ item, project });
      sidePanelStore.set({ loading: false });
    });
    return () => { live = false; };
  }, [thread.slug, thread.kind, thread.id, thread.pr]);
  if (!ready) return null;
  return (
    <ThreadHost
      key={`${ready.project.slug}:${ready.item.kind}:${ready.item.id}`}
      item={ready.item}
      project={ready.project}
      surface="topic"
      className="dev-ws-side-body side-panel-thread"
      pageClassName="dev-ws-side-page"
      onClose={close}
    />
  );
}
