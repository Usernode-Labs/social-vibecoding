/**
 * `#dev-kanban-filterbar` — the kanban board's filter strip — as the only
 * React writer below that host.
 *
 * With the stage board and its Filters dialog removed, the strip is the search
 * box and the Yours quick toggle.
 *
 * ── One pill, every time ──────────────────────────────────────────────
 *
 * Every control here is the SAME Material filter chip: 32px tall, fully
 * rounded, hairline outline, compact label, in the two states it actually has
 * — unselected is an outlined transparent pill, selected is a filled tonal one
 * that KEEPS the outline so the row's rhythm does not shift by a pixel when
 * you toggle it. The `Filters (n)` chip wears the selected state while any
 * dialog-owned filter is set; an active-filter chip always wears it.
 *
 * The search field is the one control that is not a chip: it takes typing, so
 * it keeps a real field's affordance. It wears the chip's height and radius so
 * the row still reads as one strip.
 *
 * ── The search box is uncontrolled, on purpose ────────────────────────
 *
 * An ordinary board repaint must not disturb what someone is typing or where
 * their caret sits — that is why the bar's node used to be left untouched
 * while `#dev-kanban-board` was rewritten around it. `defaultValue` plus a
 * `key` the module bumps when the Search chip is dismissed preserves exactly
 * that: every repaint reconciles the same node, and only the dismissal
 * replaces it. See ./kanban-filters-store.ts.
 *
 * ── The List has no Filters button (11 Dec 2026) ─────────────────────
 *
 * On the Workshop's List (`listView` in the store, published by app-view.js
 * from the Workshop's own `listView`) the strip draws the search and the
 * Yours toggle only: no `Filters (n)` button and no active-filter chips.
 * The List's job is reading, and a filter it cannot show must not narrow
 * it. The Board keeps the whole strip, ids included.
 *
 * ── What stays in app-view.js ─────────────────────────────────────────
 *
 * The filters themselves (`_kanbanFilters`, persisted per app in
 * localStorage), the 150ms debounce on typing, which cards each filter
 * keeps, the chip-row data and the `Filters (n)` count, the dialog's open()
 * payload (vocabularies included), and the repaint every control triggers.
 */

import { useLayoutEffect, type ComponentType } from 'react';

import { SearchIcon, UserIcon, type IconProps } from '@/components/ui/icons';

import {
  kanbanFiltersStore,
  type KanbanFiltersState,
} from './kanban-filters-store';
import { useMessages } from '../../lib/i18n/react';
import { useStoreState } from '../../lib/use-store-state';
import { BOT_SEARCH_SHORTCUT_KEYS, installBotSearchShortcut } from '../ai/search-shortcut';

function controller(): any {
  return (typeof window !== 'undefined' ? (window as any).AppView : null) || null;
}

/**
 * #4916: Filters and the two quick toggles are ICON chips: a 16px glyph at
 * the shell's 2px stroke, a 32px circle on the board (All items' head sizes
 * every chip in its row as a 28px pill, app.css `.dev-ws-allbar`). Their
 * words stay on each one two ways: `title` for the pointer's tooltip and
 * `aria-label` for a screen reader, plus a copy that is `sr-only` on a phone
 * and a visible label from 700px up (#5820). The copy keeps the text in the
 * page's innerText at every width, where the declared checks' `expectText`
 * reads it (`relative` keeps it inside the chip, and so inside the strip's
 * scroller on a phone). Filters with filters on adds its count after the
 * glyph, so it grows to a pill; from 700px up the count is part of the word
 * instead, and `.dev-chip-count` hides the separate number.
 */
const CHIP_BASE = 'h-8 rounded-full border border-transparent text-xs transition-colors shrink-0 '
  + 'inline-flex items-center gap-1';
const CHIP_IDLE = 'bg-white dark:bg-zinc-900 '
  + 'text-zinc-900 dark:text-zinc-100 hover:bg-zinc-50 dark:hover:bg-zinc-800';
const CHIP_ON = 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900';
const ICON_CHIP_PAD = 'relative justify-center min-w-8 px-2';
const iconChipCls = (active: boolean) => `${CHIP_BASE} ${ICON_CHIP_PAD} ${active ? CHIP_ON : CHIP_IDLE}`;
const CHIP_ICON = 'w-4 h-4 shrink-0';

/**
 * #1935: the two one-tap filters for the viewer's own board. They are the
 * same chip as everything else in the strip, as TOGGLES — selected while on,
 * with aria-pressed saying so — rather than options buried in the dialog,
 * because "what is mine" is the filter people reach for most.
 */
// `label` is a message id (frontend/locales/en/project.json), read when the strip renders.
const QUICK_FILTERS: Array<{
  key: 'yours';
  label: string;
  Icon: ComponentType<IconProps>;
}> = [
  { key: 'yours', label: 'project:filters.quick.yours', Icon: UserIcon },
];

export function KanbanFiltersView({
  mounted, q, seq, quick,
}: KanbanFiltersState) {
  const t = useMessages('project');
  // 1 Dec 2026 (one task list, rule 9): Ctrl+K
  // (⌘K) puts the cursor in this search while it is on screen, as it does in
  // the Homeroom bot tab's (../ai/search-shortcut.ts, the same listener).
  useLayoutEffect(() => (mounted
    ? installBotSearchShortcut(() => document.getElementById('dev-kanban-search') as HTMLInputElement | null)
    : undefined), [mounted]);
  if (!mounted) return null;
  return (
    <div id="dev-filter-row" className="flex flex-wrap items-center gap-2">
      {/* 30 Nov 2026: the search is the app's own field, the Homeroom bot
          tab's: its glyph inside a hairline box that takes the accent while
          it has the cursor (app.css, THE NEW WORKSHOP'S HEAD). The field
          keeps its id, which AppView reads. */}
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
      {/* #4486: the chips, one group: `display: contents` here, so they are
          the row's own items as they always were, and one wrapping item in
          All items' one-row head (app.css `.dev-ws-allbar`). */}
      <span id="dev-filter-chips" className="contents">
        {/* The toggle the board publishes: Yours. */}
        {quick ? QUICK_FILTERS.filter(({ key }) => key in quick).map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            data-quick-filter={key}
            aria-pressed={quick[key] ? 'true' : 'false'}
            aria-label={t(label)}
            className={iconChipCls(!!quick[key])}
            title={t(label)}
            onClick={() => controller()?._toggleKanbanQuickFilter?.(key)}
          >
            <Icon className={CHIP_ICON} aria-hidden="true" />
            <span className="sr-only dev-chip-word">{t(label)}</span>
          </button>
        )) : null}
        <span id="dev-kanban-active-chips" className="contents" />
      </span>
    </div>
  );
}

export function KanbanFilters() {
  return <KanbanFiltersView {...useStoreState<KanbanFiltersState>(kanbanFiltersStore)} />;
}
