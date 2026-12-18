/**
 * `#dev-kanban-filterbar` — the All items list's search field and Yours toggle.
 */
import { useLayoutEffect, useRef } from 'react';

import { useRailFade } from '@/components/ui/chip';
import { SearchIcon, UserIcon } from '@/components/ui/icons';

import { kanbanFiltersStore, type KanbanFiltersState } from './kanban-filters-store';
import { useMessages } from '../../lib/i18n/react';
import { useStoreState } from '../../lib/use-store-state';
import { BOT_SEARCH_SHORTCUT_KEYS, installBotSearchShortcut } from '../ai/search-shortcut';

function controller(): any {
  return (typeof window !== 'undefined' ? (window as any).AppView : null) || null;
}

const CHIP_BASE = 'h-8 rounded-full border border-transparent text-xs transition-colors shrink-0 '
  + 'inline-flex items-center gap-1';
const CHIP_IDLE = 'bg-white dark:bg-zinc-900 '
  + 'text-zinc-900 dark:text-zinc-100 hover:bg-zinc-50 dark:hover:bg-zinc-800';
const CHIP_ON = 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900';
const iconChipCls = (active: boolean) => `${CHIP_BASE} relative justify-center min-w-8 px-2 ${active ? CHIP_ON : CHIP_IDLE}`;
const CHIP_ICON = 'w-4 h-4 shrink-0';

export function KanbanFiltersView({ mounted, q, seq, quick }: KanbanFiltersState) {
  const t = useMessages('project');
  const chipsRef = useRef<HTMLSpanElement | null>(null);
  const chipsFade = useRailFade(chipsRef).style;
  useLayoutEffect(() => (mounted
    ? installBotSearchShortcut(() => document.getElementById('dev-kanban-search') as HTMLInputElement | null)
    : undefined), [mounted]);
  if (!mounted) return null;
  const yoursLabel = t('project:filters.quick.yours');
  return (
    <div id="dev-filter-row" className="flex flex-wrap items-center gap-2">
      <label className="dev-ws-search" data-kanban-search-box="">
        <SearchIcon className="dev-ws-search-glyph" aria-hidden="true" />
        <input
          key={`q${seq}`}
          id="dev-kanban-search"
          type="search"
          placeholder={t('project:filters.search.placeholder')}
          defaultValue={q}
          aria-label={t('project:filters.search.label')}
          aria-keyshortcuts={BOT_SEARCH_SHORTCUT_KEYS}
          className="dev-ws-search-input"
          onChange={() => controller()?._onKanbanSearchInput?.()}
        />
      </label>
      <span id="dev-filter-chips" ref={chipsRef} className="contents" style={chipsFade}>
        {quick ? (
          <button
            key="yours"
            type="button"
            data-quick-filter="yours"
            aria-pressed={quick.yours ? 'true' : 'false'}
            aria-label={yoursLabel}
            className={iconChipCls(!!quick.yours)}
            title={yoursLabel}
            onClick={() => controller()?._toggleKanbanQuickFilter?.('yours')}
          >
            <UserIcon className={CHIP_ICON} aria-hidden="true" />
            <span className="sr-only dev-chip-word">{yoursLabel}</span>
          </button>
        ) : null}
      </span>
    </div>
  );
}

export function KanbanFilters() {
  return <KanbanFiltersView {...useStoreState<KanbanFiltersState>(kanbanFiltersStore)} />;
}
