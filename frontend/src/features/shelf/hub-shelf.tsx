/**
 * THE SHELF: a community's apps, on its page.
 *
 *   HubShelf        the row under the banner's words, from the community's
 *                   second app: a card for each app (its picture, its name
 *                   and who can open it), the ones being voted on, and "Add
 *                   an app". Past three apps the cards are icons, so eight
 *                   of them stay two short rows on a phone.
 *   PartOf          on an added app's page, the way to its community.
 *   GoesWellCard    on a community made from a template: what the template
 *                   suggests beside it, each its own choice.
 *
 * A community with one app draws none of it: its page is that app's, as it
 * always was, and "Add an app" is a row of its ⋯ and of its Settings.
 */

import { type ReactNode, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { GlobeIcon, LinkIcon, PlusIcon, UserGroupIcon } from '@/components/ui/icons';
import { cn } from '@/lib/utils';

import { useMessages } from '../../lib/i18n/react';
import { AppIconContent, appIconKind } from '../apps/app-card-view';
import { useHubHeld } from '../dev-board/workshop/hub-copy';
import { useHubDismissed } from '../dev-board/workshop/hub-dismissed';
import { GuestCover } from '../guest/guest-discover';
import { openAddApp } from './open';
import { hasShelf, opensLine, PICTURES_UP_TO, type Opens, type Shelf, type ShelfApp, type SuggestedApp } from './model';

const OPENS_ICON: Record<Opens, typeof LinkIcon> = { anyone: GlobeIcon, link: LinkIcon, members: UserGroupIcon };

/** An app's icon in its tile, at the size the class says: an emoji or a letter at the tile's own type size. */
export function AppTile({ app, className }: {
  app: Pick<ShelfApp, 'name' | 'icon_url' | 'icon_emoji'>;
  className?: string;
}): ReactNode {
  return (
    <span className={cn('app-icon-tile flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-[10px] text-lg font-bold [&>span]:text-[length:inherit]', className)} data-icon={appIconKind(app)} aria-hidden="true">
      <AppIconContent app={app} />
    </span>
  );
}

/** Open an app of the shelf: its app when it runs, else its page, which says where its build stands. */
export function openShelfApp(app: Pick<ShelfApp, 'slug' | 'status'>): void {
  const w = window as unknown as { App?: { openAppTab?: (slug: string, tab: string) => void } };
  w.App?.openAppTab?.(app.slug, app.status === 'running' ? 'app' : 'dev');
}

function AppCard({ app, pictures }: { app: ShelfApp; pictures: boolean }): ReactNode {
  const t = useMessages('shelf');
  const making = app.status === 'creating';
  const line = making ? t('shelf:tile.making') : opensLine(app.opens);
  const Glyph = OPENS_ICON[app.opens];
  return (
    <a
      className="shelf-tile"
      data-shelf-app={app.slug}
      href={app.status === 'running' ? `/app/${encodeURIComponent(app.slug)}` : `#app/${encodeURIComponent(app.slug)}/workshop`}
      title={app.name}
      aria-label={t('shelf:tile.label', { app: app.name, opens: line })}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openShelfApp(app);
      }}
    >
      {pictures ? (
        <GuestCover app={{ ...app, ...(app.cover || {}) }} className="shelf-tile-pic" />
      ) : null}
      <span className="shelf-tile-words">
        <AppTile app={app} className="shelf-tile-icon" />
        <span className="shelf-tile-text">
          <span className="shelf-tile-name">{app.name}</span>
          <span className="shelf-tile-sub">
            {making ? null : <Glyph aria-hidden="true" />}
            {making ? t('shelf:tile.making') : t(app.opens === 'link' ? 'shelf:tile.link' : app.opens === 'anyone' ? 'shelf:tile.anyone' : 'shelf:tile.members')}
          </span>
        </span>
      </span>
    </a>
  );
}

export function HubShelf({ slug, shelf }: { slug: string; shelf: Shelf | null | undefined }): ReactNode {
  const t = useMessages('shelf');
  // From this device's copy of the Hub, Add an app waits for the server.
  const waiting = !!useHubHeld()?.community;
  if (!hasShelf(shelf) || shelf.home !== slug) return null;
  const pictures = shelf.apps.length <= PICTURES_UP_TO;
  return (
    <nav className="shelf-row" data-shelf={slug} data-shelf-look={pictures ? 'pictures' : 'icons'} aria-label={t('shelf:row.label')}>
      {shelf.apps.map((app) => <AppCard key={app.slug} app={app} pictures={pictures} />)}
      {shelf.asked.map((ask) => (
        <a key={ask.issueId} className="shelf-tile shelf-tile-asked" data-shelf-asked={String(ask.issueId)} href={ask.href} title={ask.name}>
          {/* It has no picture yet: its icon is what stands there. */}
          {pictures ? (
            <span className="shelf-tile-pic shelf-tile-pic-asked" aria-hidden="true">
              <AppTile app={{ name: ask.name, icon_url: null, icon_emoji: ask.icon }} className="h-14 w-14 rounded-[16px] text-[28px]" />
            </span>
          ) : null}
          <span className="shelf-tile-words">
            {pictures ? null : <AppTile app={{ name: ask.name, icon_url: null, icon_emoji: ask.icon }} className="shelf-tile-icon" />}
            <span className="shelf-tile-text">
              <span className="shelf-tile-name">{ask.name}</span>
              <span className="shelf-tile-sub">{t('shelf:tile.asked')}</span>
            </span>
          </span>
        </a>
      ))}
      {shelf.canAdd ? (
        <Button variant="unstyled" size="none" ink="none" type="button" className="shelf-tile shelf-tile-add" data-shelf-add="" disabled={waiting} onClick={() => openAddApp(slug)}>
          <span className="shelf-add-disc"><PlusIcon aria-hidden="true" /></span>
          <span className="shelf-tile-name">{pictures ? t('shelf:add.title') : t('shelf:add.short')}</span>
        </Button>
      ) : null}
    </nav>
  );
}

/** On an added app's page: which community it is in, and the way there. */
export function PartOf({ home }: { home: { slug: string; name: string } }): ReactNode {
  const t = useMessages('shelf');
  return (
    <a className="apb-chip shelf-part-of" data-shelf-part-of={home.slug} href={`#app/${encodeURIComponent(home.slug)}/workshop`}>
      <UserGroupIcon aria-hidden="true" />
      <span className="truncate">{t('shelf:partOf', { community: home.name })}</span>
    </a>
  );
}

/**
 * "Goes well with Runs": what the template a community was made from suggests
 * that the community does not have yet. Add opens the add sheet on it; Not now
 * closes the card on this device for good. Drawn only once the shelf has been
 * asked for them, and only for a member.
 */
export function GoesWellCard({ slug, shelf }: { slug: string; shelf: Shelf | null | undefined }): ReactNode {
  const t = useMessages('shelf');
  const [closed, close] = useHubDismissed(slug, 'suggested_apps');
  const [suggested, setSuggested] = useState<SuggestedApp[]>([]);
  // Read again when an app is added or asked for: the server leaves those out.
  const have = shelf ? shelf.apps.length + shelf.asked.length : 0;
  const ask = !!shelf?.canAdd && shelf.home === slug && !closed;
  useEffect(() => {
    if (!ask) return undefined;
    let live = true;
    fetch(`/api/apps/${encodeURIComponent(slug)}/apps`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: Shelf | null) => { if (live) setSuggested(Array.isArray(body?.suggested) ? body.suggested : []); })
      .catch(() => { /* nothing offered this time */ });
    return () => { live = false; };
  }, [slug, ask, have]);
  if (!ask || !shelf || !suggested.length) return null;
  return (
    <section className="dev-ws-hub-section" data-shelf-suggested="">
      <div className="dev-ws-strip shelf-suggest">
        <h2 className="shelf-suggest-title">{t('shelf:goesWell.title', { app: shelf.name })}</h2>
        <p className="shelf-suggest-sub">{t('shelf:goesWell.fromTemplate')}</p>
        {suggested.map((app) => (
          <div key={app.slug} className="shelf-suggest-row" data-shelf-suggest={app.slug}>
            <AppTile app={app} className="h-11 w-11 text-xl" />
            <span className="min-w-0 flex-1">
              <span className="shelf-suggest-name">{app.name}</span>
              {app.why ? <span className="shelf-suggest-why">{app.why}</span> : null}
            </span>
            <Button type="button" variant="neutral" ink="neutral" size="sm" onClick={() => openAddApp(slug, app)}>
              {t('shelf:goesWell.add')}
            </Button>
          </div>
        ))}
        <Button variant="unstyled" size="none" ink="none" type="button" className="shelf-suggest-later un-touch-target" onClick={close}>{t('shelf:goesWell.notNow')}</Button>
      </div>
    </section>
  );
}
