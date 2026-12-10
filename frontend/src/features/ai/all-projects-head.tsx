/**
 * ALL WORKSHOP THREADS' TITLE LINE (10 Dec 2026, one Workshop shell). This
 * page is a project's Workshop with every project in it, so its head is the
 * Workshop's (../dev-board/workshop/workshop-head.tsx ListHeadHero): where
 * the Workshop names its project, this names what the list is of, and the
 * name is the project picker (./project-picker.tsx) that narrows it, as the
 * Workshop's name is its switch:
 *
 *   [◉] All projects ⌄                [▣] Garden club ⌄
 *       All workshop threads              All workshop threads
 *
 * The picker keeps its address (`?project=`, ./filter-address.ts) and its
 * `data-ai-project-more`, which the page's checks find it by. Under 768px
 * the title line is not drawn (app.css, as on the Workshop), and the same
 * picker is a pill on the controls' line (`AllProjectsSwitch`), as the
 * Workshop's switch is (../dev-board/list/list-switch.tsx).
 */

import type { ReactNode } from 'react';

import { ChevronDownIcon, HomeroomBotIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import { AppIconContent, appIconKind } from '../apps/app-card-view';
import { ListHeadHero } from '../dev-board/workshop/workshop-head';
import type { AiApp } from './model';
import { SmallTile } from './small-tile';

export interface PickerFace {
  /** What the list is of now: all projects, the one picked, or how many. */
  words: string;
  /** The one project picked, else null. */
  only: AiApp | null;
  /** The slugs picked, for `data-ai-picked`. */
  picked: readonly string[];
  /** Nothing to pick from yet. */
  disabled: boolean;
  open: boolean;
  onPress: (rect: DOMRect) => void;
}

export function AllProjectsHero({ face }: { face: PickerFace }): ReactNode {
  const t = useMessages('messages');
  const label = t('messages:ai.filter.button', { shown: face.words });
  const app = face.only ? { slug: face.only.slug, name: face.only.name, icon_url: face.only.icon_url || null, icon_emoji: face.only.icon_emoji || null } : null;
  return (
    <ListHeadHero
      tile={app ? (
        <span className="app-icon-tile dev-ws-headhero-tile" data-icon={appIconKind(app as never)} aria-hidden="true">
          <AppIconContent app={app as never} />
        </span>
      ) : (
        <span className="app-icon-tile dev-ws-headhero-tile dev-ws-headhero-tile-all" aria-hidden="true" data-ws-head-all="">
          <HomeroomBotIcon />
        </span>
      )}
      title={(
        <button
          type="button"
          className="dev-ws-headhero-switch"
          aria-haspopup="dialog"
          aria-expanded={face.open}
          aria-label={label}
          title={label}
          disabled={face.disabled}
          onClick={(e) => face.onPress(e.currentTarget.getBoundingClientRect())}
          data-ws-head-switch=""
          data-ai-project-more=""
          data-ai-picked={face.picked.length ? face.picked.join(' ') : undefined}
        >
          <span className="min-w-0 truncate">{face.words}</span>
          <ChevronDownIcon className="dev-ws-headhero-chev" aria-hidden="true" />
        </button>
      )}
      meta={(
        <div className="dev-ws-headhero-meta" data-ws-head-meta="" aria-hidden="true">
          <span className="dev-ws-headhero-audience">{t('messages:ai.hero.name')}</span>
        </div>
      )}
    />
  );
}

/** The same picker as a pill on the controls' line, where the title line is not drawn (a phone). */
export function AllProjectsSwitch({ face }: { face: PickerFace }): ReactNode {
  const t = useMessages('messages');
  const label = t('messages:ai.filter.button', { shown: face.words });
  return (
    <button
      type="button"
      className="dev-ws-switch inline-flex min-w-0 max-w-[14rem] shrink items-center gap-1.5 px-3 text-[12.5px]"
      aria-haspopup="dialog"
      aria-expanded={face.open}
      aria-label={label}
      title={label}
      disabled={face.disabled}
      onClick={(e) => face.onPress(e.currentTarget.getBoundingClientRect())}
      data-ws-list-switch=""
      data-ai-project-more=""
      data-ai-picked={face.picked.length ? face.picked.join(' ') : undefined}
    >
      {face.only ? <SmallTile app={face.only} /> : <HomeroomBotIcon className="h-4 w-4 shrink-0" aria-hidden="true" />}
      <span className="dev-ws-switch-name min-w-0 truncate">{face.words}</span>
      <ChevronDownIcon className="h-4 w-4 shrink-0 opacity-60" aria-hidden="true" />
    </button>
  );
}
