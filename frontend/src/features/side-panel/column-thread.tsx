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
 * failing, the column says so in the thread's place, with the way back to
 * All workshop threads' list (12 Dec 2026, stage 5): a project the viewer
 * cannot see or a number no change has is "may have been removed, or in a
 * project you can't see"; no connection, or the server not answering, is
 * "check your connection" with Try again. Until stage 5 the column framed
 * the page then, and for a moment stage 5 sent the item to its project's
 * Workshop, which a project nobody can see or a change that is not there
 * left empty.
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

import { Button } from '@/components/ui/button';
import { AppsLoadError } from '../apps/load-error';
import { prefetchChangePage } from '../dev-board/topic/thread-items';
import { ThreadHost, type ThreadProject, type ThreadRef } from '../thread-host/thread-host';
import { useMessages } from '../../lib/i18n/react';
import { close } from './controller';
import type { NativeThread } from './native-thread';
import { sidePanelStore } from './store.js';

interface Ready {
  item: ThreadRef;
  project: ThreadProject;
}

/** Why the thread could not be opened: not there (or not to be seen), or not read at all. */
export type ThreadFailure = 'gone' | 'offline';

/** The project's record, as AppView reads it: AppView's own when it holds it. */
async function projectRecord(slug: string): Promise<ThreadProject | ThreadFailure> {
  const av = typeof window !== 'undefined' ? (window as any).AppView : null;
  const held = av && av.appData && av.appData.slug === slug ? av.appData : null;
  if (held) return { slug, data: held, readOnly: held.can_collaborate === false };
  try {
    const res = await fetch(`/api/apps/${encodeURIComponent(slug)}?manifest=summary`, { credentials: 'same-origin' });
    if (!res.ok) return res.status >= 500 ? 'offline' : 'gone';
    const body = await res.json();
    const app = body && body.app && typeof body.app === 'object' ? body.app : null;
    if (!app || app.slug !== slug) return 'gone';
    return { slug, data: app, readOnly: app.can_collaborate === false };
  } catch {
    return 'offline';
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

/**
 * The thread's place when it could not be opened: what happened, Try again
 * where another read could work, and the way back to the list. The words
 * and the block are the ones a failed load draws on Home and Discover
 * (../apps/load-error.tsx); the column's body holds it as it holds a page.
 */
export function ColumnThreadFailed({ failure, onRetry }: { failure: ThreadFailure; onRetry: () => void }): ReactNode {
  const t = useMessages('agent');
  const back = t('agent:sidePanel.thread.failed.back');
  return (
    <div className="dev-ws-side-body side-panel-thread side-panel-thread-failed" data-thread-failed={failure}>
      <AppsLoadError
        title={t('agent:sidePanel.thread.failed.title')}
        detail={t(failure === 'gone' ? 'agent:sidePanel.thread.failed.gone' : 'agent:sidePanel.thread.failed.offline')}
        onRetry={failure === 'gone' ? close : onRetry}
        retryLabel={failure === 'gone' ? back : undefined}
        retryAttrs={failure === 'gone' ? { 'data-thread-failed-back': '' } : { 'data-thread-failed-retry': '' }}
      />
      {failure === 'gone' ? null : (
        <Button type="button" variant="link" size="link" ink="link" className="self-center" onClick={close} data-thread-failed-back="">
          {back}
        </Button>
      )}
    </div>
  );
}

export function ColumnThread({ thread }: { thread: NativeThread }): ReactNode {
  const [ready, setReady] = useState<Ready | ThreadFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setReady(null);
    void Promise.all([projectRecord(thread.slug), threadItem(thread)]).then(([project, item]) => {
      if (!live) return;
      sidePanelStore.set({ loading: false });
      if (typeof project === 'string') setReady(project);
      else if (!item) setReady('gone');
      else setReady({ item, project });
    });
    return () => { live = false; };
  }, [thread.slug, thread.kind, thread.id, thread.pr, attempt]);
  if (!ready) return null;
  if (typeof ready === 'string') return <ColumnThreadFailed failure={ready} onRetry={() => setAttempt((n) => n + 1)} />;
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
