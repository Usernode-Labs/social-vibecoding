/**
 * THE TOP BAR'S SEARCH AND NEW PROJECT (version H, 7 Dec 2026). From 768px
 * the signed-in top bar is H's full-width blue band, and the search and the
 * page's one filled action live in it on every screen. app.css ("THE TOP BAR
 * AND THE MENU, VERSION H") shows them only there and only beside the menu,
 * so a phone, the admin console and the signed-out pages draw none of this.
 *
 * Home's own field, #home-search-input, stays the one the grid and the lists
 * read (Home._wireSearch, ./home/use-home-query.ts): this field writes its
 * words into it and fires the same input event, so nothing on Home changes
 * how it listens. On another screen, Enter opens Home with the words in it.
 * Home's own search row is hidden from 768px, where this one stands in for it.
 * Under 768px the bar shows only a search glyph, as H's phone bar does: it
 * opens Home with the cursor in Home's own field (Home.focusSearch).
 *
 * Nothing here depends on state at its first render: the field is
 * uncontrolled and New project appears after mount, so the prerender and
 * hydration agree. It is there on every screen (the bar is drawn only for a
 * signed-in member), not only once Home's grid has loaded.
 */
import { useEffect, useRef, useState } from 'react';

import { PlusWideIcon, SearchIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';

function homeField(): HTMLInputElement | null {
  return document.getElementById('home-search-input') as HTMLInputElement | null;
}

function homeShown(): boolean {
  const screen = document.getElementById('home-screen');
  return Boolean(screen && !screen.classList.contains('hidden'));
}

/** Hand the words to Home's own field, the way typing in it would. */
function passToHome(words: string) {
  const field = homeField();
  if (!field || field.value === words) return;
  field.value = words;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

export function HeaderSearch() {
  const t = useMessages('home');
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const own = useRef<HTMLInputElement | null>(null);

  return (
    <div className="header-h-tools" data-header-h="">
      <label className="header-h-search">
        <SearchIcon className="header-h-search-glyph" aria-hidden="true" />
        <input
          ref={own}
          id="header-search-input"
          type="search"
          autoComplete="off"
          placeholder={t('home:search.placeholderShort')}
          aria-label={t('home:search.label')}
          onInput={(e) => { if (homeShown()) passToHome(e.currentTarget.value); }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            const words = e.currentTarget.value;
            if (homeShown()) { passToHome(words); return; }
            location.hash = '#home';
            // Home's field is in the document from the start; it takes the
            // words once its screen is up.
            requestAnimationFrame(() => passToHome(words));
          }}
        />
        <kbd className="header-h-search-key" aria-hidden="true">⌘K</kbd>
      </label>
      {mounted ? (
        <button
          type="button"
          className="header-h-find"
          data-header-h-find=""
          aria-label={t('home:search.label')}
          onClick={() => { (window as any).Home?.focusSearch?.(); }}
        >
          <SearchIcon className="header-h-find-glyph" aria-hidden="true" />
        </button>
      ) : null}
      {mounted ? (
        <button
          type="button"
          id="header-new-project"
          className="header-h-new"
          onClick={() => { (window as any).App?.showCreateModal?.(); }}
        >
          <PlusWideIcon className="header-h-new-glyph" strokeWidth="2.6" aria-hidden="true" />
          {t('home:create.label')}
        </button>
      ) : null}
    </div>
  );
}
