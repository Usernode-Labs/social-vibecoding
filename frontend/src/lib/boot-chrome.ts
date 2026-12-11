/**
 * THE SHELL'S CHROME AS APP.JS'S BOOT STEP DREW IT, BEFORE HYDRATION
 * (11 Dec 2026).
 *
 * The prerender has no route and no window, so it draws the sidebar open,
 * no tab lit and no back button. On a cold load, app.js's boot step
 * (App._applyBootScreen, public/js/app.js) draws what the router will: the
 * sidebar folded to its strip from 768px to 1023px (App._foldBootRail), the
 * lit tab and, on Settings, the sidebar's Settings row (App._drawBootChrome),
 * and the header's back slot (App.setBackIcon's own pre-hydration writes).
 *
 * Hydration renders exactly what the document carries, read here once: a
 * first render that disagreed would be a mismatch React never repairs (it
 * keeps the attribute the document has, and writes it again only when the
 * prop changes). The bar and the header then keep these answers until the
 * router publishes its own (navStore `routed`, the back slot's store `href`),
 * which are the same ones, so React takes them over and nothing in app.js
 * writes them again. On the server every read is the prerender's.
 */

/** Read the document, or answer the prerender's where there is none to read. */
function read<T>(fn: (doc: Document) => T, prerender: T): T {
  if (typeof document === 'undefined') return prerender;
  try {
    return fn(document);
  } catch {
    return prerender;
  }
}

/** `#platform-tabs` carries the folded class: the sidebar is its strip. */
export function drawnRailFolded(): boolean {
  return read((doc) => !!doc.getElementById('platform-tabs')?.classList.contains('platform-tabs-folded'), false);
}

/** The tab the document lights (`aria-current="page"`), or null. */
export function drawnLitTab(): string | null {
  return read((doc) => doc.querySelector('#platform-tabs > .platform-tab[aria-current="page"]')?.getAttribute('data-tab') || null, null);
}

/** The sidebar's Settings row is lit, as it is on Settings. */
export function drawnSettingsLit(): boolean {
  return read((doc) => doc.getElementById('platform-rail-settings')?.getAttribute('aria-current') === 'page', false);
}

export interface DrawnBackSlot {
  mode: 'none' | 'home' | 'arrow' | 'close';
  href: string;
  /** The anchor's label as the document has it. */
  label: string | null;
}

/**
 * The header's back slot as the document draws it, or null when nothing has
 * drawn one: the prerender's anchor has no href at all, and setBackIcon
 * always writes one.
 */
export function drawnBackSlot(): DrawnBackSlot | null {
  return read((doc) => {
    const anchor = doc.getElementById('back-btn');
    const href = anchor?.getAttribute('href');
    if (!anchor || !href) return null;
    const shown = (id: string) => {
      const glyph = doc.getElementById(id);
      return !!glyph && !glyph.classList.contains('hidden');
    };
    const mode = anchor.classList.contains('hidden') ? 'none'
      : shown('back-icon-arrow') ? 'arrow'
        : shown('back-icon-close') ? 'close'
          : 'home';
    return { mode, href, label: anchor.getAttribute('aria-label') } as DrawnBackSlot;
  }, null);
}
