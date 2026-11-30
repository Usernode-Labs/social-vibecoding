/**
 * THE LIST'S SWITCH (30 Nov 2026). At the far end of the filters' line on a
 * project's All items list (../workshop/workshop.tsx, `.dev-ws-allbar`): the
 * project the list is of, as its tile, its name and ⌄, the way the Homeroom
 * bot tab's project filter names the one project picked there
 * (../../ai/lists.tsx `data-ai-project-more`).
 *
 * It opens Your communities (../../workshop/community-switcher.tsx) in its
 * list mode: a community opens on its own All items, where the List view
 * carries over (./prefs.ts, the viewer's own setting) and Yours is that
 * project's own, as the board's other filters are, and
 * the All row is All projects, the Homeroom bot tab with every project's
 * work (../../workshop/community-scope.ts goToCommunityList). A menu hung
 * from the switch's right edge from 768px, the switcher's sheet on a phone.
 *
 * It sits at the far end of the head's first line (app.css), with its name.
 * (Its name was hidden under 700px of list while the List's "Only your
 * work" box shared that line; the box is gone, 30 Nov 2026.)
 */

import type { ReactNode } from 'react';

import { ChevronDownIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { useStoreState } from '../../../lib/use-store-state';
import { SmallTile } from '../../ai/small-tile';
import { communityScopeStore, toggleSwitcher } from '../../workshop/community-scope';

export function ListSwitch({ slug, name, iconUrl, iconEmoji }: {
  slug: string;
  name: string;
  iconUrl?: string | null;
  iconEmoji?: string | null;
}): ReactNode {
  const t = useMessages('project');
  const { switcher } = useStoreState(communityScopeStore);
  const label = t('project:boardList.switch.label', { project: name });
  return (
    <button
      type="button"
      className="dev-ws-switch inline-flex min-w-0 max-w-[14rem] shrink items-center gap-1.5 px-3 text-[12.5px]"
      aria-haspopup="dialog"
      aria-expanded={switcher === 'list'}
      aria-label={label}
      title={label}
      onClick={(e) => toggleSwitcher('list', e.currentTarget)}
      data-ws-list-switch=""
    >
      <SmallTile app={{ slug, name, icon_url: iconUrl || null, icon_emoji: iconEmoji || null } as never} />
      <span className="dev-ws-switch-name min-w-0 truncate">{name}</span>
      <ChevronDownIcon className="h-4 w-4 shrink-0 opacity-60" aria-hidden="true" />
    </button>
  );
}
