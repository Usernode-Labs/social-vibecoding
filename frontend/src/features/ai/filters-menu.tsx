/**
 * THE HOMEROOM BOT TAB'S FILTERS (1 Dec 2026, one task list, ./lists.tsx
 * AiHead). History's kind chips, which sat under Done's strip once its Show
 * more was pressed, are options here: All, Changes, Requests, Votes and
 * Private threads. A pick narrows Done to that kind, its this-week rows
 * too, as the chips did; Done's open card then says which kind it shows.
 * The button names the kind picked, so a narrowed Done is never a surprise.
 *
 *   ( 🔍 Search threads…  ⌘K ) ( ⫶ Filters ⌄ )
 *                              ┌──────────────────┐
 *                              │ SHOW IN DONE     │
 *                              │ ● All            │
 *                              │ ○ Changes        │
 *                              │ ○ Requests  …    │
 *                              └──────────────────┘
 *
 * A menu hung under the button (right edges together, ./picker-box.ts),
 * closing on a press outside, Escape, Back or the page moving (lib/menu.ts).
 * Rendered only while open, into document.body: nothing here is in the
 * prerendered shell.
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { SectionHeader } from '@/components/ui/grouped-list';
import { AdjustmentsIcon, CheckIcon, ChevronDownIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import { useMenu } from '../../lib/menu';
import { HISTORY_KINDS, type HistoryKind } from './filter-address';
import { pickerMenuBox } from './picker-box';

const FOCUS = 'outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--accent)]';

/** The catalog's word for a kind, as Done's chips said it. */
export const KIND_WORDS: Readonly<Record<HistoryKind, string>> = {
  change: 'messages:ai.history.kind.change',
  request: 'messages:ai.history.kind.request',
  vote: 'messages:ai.history.kind.vote',
  solo: 'messages:ai.history.kind.solo',
};

function KindMenu({ anchor, kind, onKind, onClose }: {
  anchor: DOMRect;
  kind: HistoryKind | null;
  onKind: (kind: HistoryKind | null) => void;
  onClose: () => void;
}): ReactNode {
  const t = useMessages('messages');
  const panel = useRef<HTMLDivElement | null>(null);
  const { panelProps } = useMenu(true, {
    panel,
    onClose,
    move: true,
    inside: (target) => !!target.closest('[data-ai-filters]'),
  });
  // A route change closes it: the page it was about has gone.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onRoute = () => close.current();
    window.addEventListener('hashchange', onRoute);
    return () => window.removeEventListener('hashchange', onRoute);
  }, []);
  const box = pickerMenuBox(anchor, window.innerWidth);
  const options: (HistoryKind | null)[] = [null, ...HISTORY_KINDS];
  return (
    <div
      ref={panel}
      className="fixed z-[60] flex w-[240px] max-w-[calc(100vw_-_16px)] flex-col rounded-2xl bg-[color:var(--dc-sheet)] p-1.5 text-zinc-900 shadow-[0_0_0_1px_var(--app-sheet-line),0_14px_40px_rgba(0,0,0,0.18)] dark:text-zinc-100"
      role="menu"
      aria-label={t('messages:ai.filters.label')}
      style={{ top: `${box.top}px`, left: `${Math.max(8, box.left + box.width - 240)}px` }}
      data-ai-filters-menu=""
      {...panelProps}
    >
      <SectionHeader className="px-2.5 pb-1 pt-2">{t('messages:ai.filters.doneHeading')}</SectionHeader>
      {options.map((option) => {
        const on = option === kind;
        return (
          <button
            key={option || 'all'}
            type="button"
            role="menuitemradio"
            aria-checked={on}
            className={`flex min-h-[44px] md:min-h-[38px] w-full items-center gap-2.5 rounded-[10px] px-2.5 text-start text-[15px] font-medium hover:bg-zinc-900/[0.04] dark:hover:bg-white/[0.06] ${FOCUS}`}
            onClick={() => { onKind(option); onClose(); }}
            data-ai-history-kind={option || 'all'}
            data-picked={on ? '' : undefined}
          >
            <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
              {on ? <CheckIcon className="h-4 w-4" strokeWidth="2.25" /> : null}
            </span>
            <span className="min-w-0 flex-1 truncate">{option ? t(KIND_WORDS[option]) : t('messages:ai.history.kind.all')}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The Filters button on the head's second line, and its menu while open.
 * `kind`: the kind Done is narrowed to, which the button names.
 */
export function FiltersButton({ kind, onKind }: {
  kind: HistoryKind | null;
  onKind: (kind: HistoryKind | null) => void;
}): ReactNode {
  const t = useMessages('messages');
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const words = kind ? t('messages:ai.filters.picked', { kind: t(KIND_WORDS[kind]) }) : t('messages:ai.filters.button');
  return (
    <>
      <button
        type="button"
        className={`inline-flex h-9 min-w-0 shrink-0 items-center gap-1.5 rounded-[10px] px-3 text-[13px] font-semibold text-zinc-900 shadow-[inset_0_0_0_1px_var(--app-sheet-line)] hover:bg-zinc-900/[0.04] active:bg-zinc-900/[0.07] dark:text-zinc-100 dark:hover:bg-white/[0.06] dark:active:bg-white/[0.1] ${FOCUS} one-chip`}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        aria-label={kind ? t('messages:ai.filters.buttonPicked', { kind: t(KIND_WORDS[kind]) }) : t('messages:ai.filters.button')}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect())}
        data-ai-filters=""
        data-ai-filter-kind={kind || undefined}
      >
        <AdjustmentsIcon className="h-4 w-4 shrink-0 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />
        <span className="min-w-0 truncate">{words}</span>
        <ChevronDownIcon className="h-4 w-4 shrink-0 text-zinc-500 dark:text-zinc-400" aria-hidden="true" />
      </button>
      {anchor && typeof document !== 'undefined'
        ? createPortal(<KindMenu anchor={anchor} kind={kind} onKind={onKind} onClose={() => setAnchor(null)} />, document.body)
        : null}
    </>
  );
}
