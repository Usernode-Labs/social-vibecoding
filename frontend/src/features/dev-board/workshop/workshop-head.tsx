/**
 * THE WORKSHOP LIST'S HEAD CARD, ITS FIRST LINE (9 Dec 2026). On the new
 * Workshop's List from 768px (./workshop.tsx `.dev-ws-pane-head`), the head
 * card is dressed as the hub's hero and leads with who this is, over the
 * controls it already held:
 *
 *   ┌──────────────────────────────────────────────────────────────┐
 *   │ [▣]  Homeroom ⌄                                              │
 *   │      Public community · 265 members · ◉◉◉◉◉ 26 active …      │
 *   │ ← Back to Hub  [Board | List]  ⚙                 + New chat  │
 *   │ 🔍 Search requests, changes, comments or #   Yours             │
 *   └──────────────────────────────────────────────────────────────┘
 *
 * The name is the project's switch (../list/list-switch.tsx did this job as
 * a pill at the end of the first line, and still does on a phone, where the
 * hero is not drawn): it opens Your communities in its list mode, the same
 * call. The line under
 * it is the hub's own (./community-card.tsx): who the community is for and
 * how many are in it, then who was around this week, their faces and count
 * (the names stay the hub's, app.css). Read from the community record the
 * page already shares, so it adds no request of its own.
 *
 * Back to Hub is the place's way up (`onHub`, the Workshop's `upTab`): a step
 * Back when the hub is the entry below, as a page's own "‹ Hub" is (#7045).
 *
 * 10 Dec 2026, THE WORKSHOP IS ONE CARD (app.css): the List is a panel of
 * that card, and this is its title, pinned over the controls. It says who
 * the community is for and how many are in it; who was around this week is
 * the hub's to say (the faces are still rendered, and app.css leaves them
 * out here). Back to Hub ends this line, so the controls under it are the
 * List's own: New chat, the search with Yours only at its end, then Filters,
 * the two views and the gear.
 *
 *   [▣] Homeroom ⌄                       ← Back to Hub
 *       Public community · 265 members
 *   [            + New chat            ]
 *   [ 🔍 Search requests, changes…   ][ Yours only ]
 *   Filters                        [Board | List]  ⚙
 *
 * A phone keeps the old order: the search fills its own line and Yours only
 * stays on the filters' row, beside Filters.
 */

import type { ReactNode } from 'react';

import { ArrowLeftIcon, ChevronDownIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { useStoreState } from '../../../lib/use-store-state';
import { AppIconContent, PLATFORM_MARK_SRC, appIconKind } from '../../apps/app-card-view';
import { communityScopeStore, toggleSwitcher } from '../../workshop/community-scope';
import { HeroActive, audienceLine, useCachedCommunity } from './community-card';

/**
 * THE TITLE LINE, FOR ANY SCOPE (10 Dec 2026, one Workshop shell). Who the
 * list is of: a project's Workshop names the project (WorkshopHeadHero,
 * below), and All workshop threads, the same page with every project, names
 * that (../../ai/all-projects-head.tsx). Its tile, its title (the switch or
 * the picker, a button), the line under it and what ends the line (Back to
 * Hub) are the scope's; the box, its classes and where it stands are this.
 */
export function ListHeadHero({ tile, title, meta = null, end = null }: {
  /** What goes in the tile: the project's icon, or every project's glyph. */
  tile: ReactNode;
  /** The name, as the button that changes what the list is of. */
  title: ReactNode;
  /** The line under the name, if the scope has one. */
  meta?: ReactNode;
  /** What ends the line (Back to Hub on a project's Workshop). */
  end?: ReactNode;
}): ReactNode {
  return (
    <div className="dev-ws-headhero" data-ws-head-hero="">
      {tile}
      <div className="dev-ws-headhero-text">
        <h2 className="dev-ws-headhero-name">{title}</h2>
        {meta}
      </div>
      {end}
    </div>
  );
}

export function WorkshopHeadHero({ slug, name, iconUrl, iconEmoji, onHub, platform = false }: {
  slug: string;
  name: string;
  iconUrl?: string | null;
  iconEmoji?: string | null;
  /** The way up to the hub, at the end of this line (10 Dec 2026). */
  onHub?: () => void;
  /**
   * The project is the platform's own (#7645): its tile draws the brand mark
   * edge to edge rather than a stored icon on a face, as the top bar's does
   * (../../apps/app-card-view.tsx, PLATFORM_MARK_SRC).
   */
  platform?: boolean;
}): ReactNode {
  const t = useMessages('project');
  const community = useCachedCommunity(slug);
  const { switcher } = useStoreState(communityScopeStore);
  const app = platform
    ? { slug, name, icon_url: PLATFORM_MARK_SRC, icon_emoji: null }
    : { slug, name, icon_url: iconUrl || null, icon_emoji: iconEmoji || null };
  const label = t('project:boardList.switch.label', { project: name });
  return (
    <ListHeadHero
      tile={(
        <span
          className="app-icon-tile dev-ws-headhero-tile"
          data-icon={appIconKind(app)}
          {...(platform ? { 'data-platform-mark': '' } : null)}
          aria-hidden="true"
        >
          <AppIconContent app={app} />
        </span>
      )}
      title={(
        <button
          type="button"
          className="dev-ws-headhero-switch"
          aria-haspopup="dialog"
          aria-expanded={switcher === 'list'}
          aria-label={label}
          title={label}
          onClick={(e) => toggleSwitcher('list', e.currentTarget)}
          data-ws-head-switch=""
        >
          <span className="min-w-0 truncate">{name}</span>
          <ChevronDownIcon className="dev-ws-headhero-chev" aria-hidden="true" />
        </button>
      )}
      meta={community ? (
        <div className="dev-ws-headhero-meta" data-ws-head-meta="">
          <span className="dev-ws-headhero-audience">{audienceLine(community)}</span>
          <HeroActive activity={community.activity} />
        </div>
      ) : null}
      end={onHub ? <BackToHub onHub={onHub} /> : null}
    />
  );
}

/** The way up to the project's hub, at the end of the head's first line. */
export function BackToHub({ onHub }: { onHub: () => void }): ReactNode {
  const t = useMessages('project');
  return (
    <button type="button" className="dev-ws-backhub" title={t('project:workshop.head.backToHub')} onClick={onHub} data-ws-back-hub="">
      <ArrowLeftIcon className="dev-ws-backhub-glyph" aria-hidden="true" />
      <span className="dev-ws-backhub-word">{t('project:workshop.head.backToHub')}</span>
    </button>
  );
}
