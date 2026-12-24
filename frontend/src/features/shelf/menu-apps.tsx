/**
 * A COMMUNITY'S OTHER APPS, in an app's own menu (Feedback & info,
 * ../app-context/app-context-sheet.tsx): "Also in this community", a row for
 * each, and Share, which the menu has only here. An app alone in its
 * community has neither, so its menu is as it always was.
 *
 * Read when the menu opens (GET /api/apps/:slug/apps), so the prerender and
 * the hydrating render draw nothing. Somebody who may not read it (a visitor
 * from a public link, a guest) is offered nothing.
 */

import { type ReactNode, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ShareIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import { AppTile, openShelfApp } from './hub-shelf';
import { hasShelf, opensLine, type Shelf } from './model';

/** The community's shelf while the menu is open on one of its apps; null where it has one app. */
export function useMenuShelf(slug: string | null, open: boolean): Shelf | null {
  const [read, setRead] = useState<{ slug: string; shelf: Shelf } | null>(null);
  useEffect(() => {
    if (!open || !slug) return undefined;
    let live = true;
    fetch(`/api/apps/${encodeURIComponent(slug)}/apps`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((shelf: Shelf | null) => { if (live && Array.isArray(shelf?.apps)) setRead({ slug, shelf }); })
      .catch(() => { /* the menu is the app's own rows */ });
    return () => { live = false; };
  }, [slug, open]);
  return read && read.slug === slug && hasShelf(read.shelf) && read.shelf.apps.length > 1 ? read.shelf : null;
}

export function MenuApps({ slug, shelf, row, label, leave }: {
  slug: string;
  shelf: Shelf;
  /** The menu's own row and section-label classes. */
  row: string;
  label: string;
  /** Closes the menu, then goes on. */
  leave: (then: () => void) => void;
}): ReactNode {
  const t = useMessages('shelf');
  return (
    <>
      <div id="app-menu-apps-label" className={label}>{t('shelf:menu.also')}</div>
      <ul aria-labelledby="app-menu-apps-label" data-menu-apps="">
        {shelf.apps.filter((app) => app.slug !== slug).map((app) => (
          <li key={app.slug}>
            <Button variant="unstyled" size="none" ink="none" type="button" className={`${row} w-full py-1.5 text-start`} data-menu-app={app.slug} onClick={() => leave(() => openShelfApp(app))}>
              <AppTile app={app} className="h-8 w-8 rounded-[9px]" />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{app.name}</span>
                <span className="block truncate text-[0.8125rem] text-zinc-500 dark:text-zinc-400">
                  {app.status === 'creating' ? t('shelf:tile.making') : opensLine(app.opens)}
                </span>
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** "Share Newsletter": the same sheet its page opens. */
export function MenuShare({ name, row, leave }: { name: string; row: string; leave: (then: () => void) => void }): ReactNode {
  const t = useMessages('shelf');
  return (
    <Button
      variant="unstyled"
      size="none"
      ink="none"
      type="button"
      className={`${row} w-full text-start`}
      data-menu-share=""
      onClick={() => leave(() => {
        (window as unknown as { UsernodeReact?: { dialogs?: { share?: { open: () => void } } } }).UsernodeReact?.dialogs?.share?.open();
      })}
    >
      <ShareIcon className="h-5 w-5 shrink-0 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">{t('shelf:menu.share', { app: name })}</span>
    </Button>
  );
}
