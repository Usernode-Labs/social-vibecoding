/**
 * HOMEROOM'S BUTTONS OVER A PREVIEW (29 Dec 2026).
 *
 * Homeroom draws its own controls over an app in two places, and neither was
 * in a change's preview: somebody whose menu button lay under one could only
 * see their fix once it was voted in and live. A disc in the preview's header
 * picks what to show:
 *
 *   none   the app on its own, as a preview always opens.
 *   link   the app opened by its own link: the black H tab on the edge and
 *          the footer. The bridge draws those in the app's own page, so the
 *          bridge draws them here too, with the same code and the same rules
 *          for keeping clear of the app's controls (public/usernode-bridge.js,
 *          "THE ONE EXCEPTION IS A CHANGE'S PREVIEW"). This side only answers
 *          the frame when it asks and says when the pick changes; nothing
 *          reloads the preview.
 *   phone  the app inside Homeroom on a phone, in Advanced mode: the bell and
 *          the H in one pill over its top corner. That pill is the shell's
 *          header, so this is a picture of it at the same size and offsets
 *          (app.css, "ON A PHONE, A RUNNING APP'S BAR IS THE BELL AND THE H").
 *          It takes the taps that land on it, as the real one does.
 *
 * The pick is kept while the page is, so the next version of a change opens
 * the way the last one was looked at. Homeroom's own previews
 * (`selfHosted`) have neither control over them, and no disc.
 *
 * Neither the disc nor the picture is in the page until a preview needs it:
 * every page load would carry them otherwise (tests/mount-on-reveal.test.js
 * counts what the document ships).
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { BellIcon, CheckIcon, ChevronDownIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import { useMenu } from '../../lib/menu';
import { stagingRefs, stagingStore } from './staging-store.js';

export type HomeButtons = 'none' | 'link' | 'phone';

/** The choices, in the order the menu lists them, each with its catalog words. */
const CHOICES: ReadonlyMap<HomeButtons, { title: string; line: string }> = new Map([
  ['none', { title: 'devchat:staging.buttons.none', line: 'devchat:staging.buttons.noneLine' }],
  ['link', { title: 'devchat:staging.buttons.link', line: 'devchat:staging.buttons.linkLine' }],
  ['phone', { title: 'devchat:staging.buttons.phone', line: 'devchat:staging.buttons.phoneLine' }],
]);

const MARK = '/brand/homeroom-mark.png';
const MENU_WIDTH = 320;
const MENU_EDGE = 12;

/** Tells the previewed page whether to draw the H tab and the footer. */
export function useHomeButtonsFrame(link: boolean): void {
  const now = useRef(link);
  const told = useRef(false);
  now.current = link;
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = stagingRefs.iframe?.contentWindow;
      if (!frame || event.source !== frame) return;
      const data = event.data as { __usernode_home_buttons?: unknown; id?: unknown } | null;
      if (!data || data.__usernode_home_buttons !== 'get' || typeof data.id !== 'string') return;
      told.current = now.current;
      frame.postMessage({ __usernode_home_buttons: 'response', id: data.id, value: { link: now.current } }, '*');
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  useEffect(() => {
    if (told.current === link) return;
    told.current = link;
    stagingRefs.iframe?.contentWindow?.postMessage({ __usernode_home_buttons: 'changed', value: { link } }, '*');
  }, [link]);
}

/** Under the disc, its end edge on the disc's, kept inside the window. */
function menuPlace(disc: DOMRect): { top: number; width: number; left?: number; right?: number } {
  const width = Math.min(MENU_WIDTH, window.innerWidth - MENU_EDGE * 2);
  const rtl = document.documentElement.dir === 'rtl';
  const end = rtl ? disc.left : window.innerWidth - disc.right;
  const at = Math.max(MENU_EDGE, Math.min(end, window.innerWidth - width - MENU_EDGE));
  return { top: disc.bottom + 8, width, ...(rtl ? { left: at } : { right: at }) };
}

/** The disc in the preview's header, and its menu while open. */
export function HomeButtonsControl({ pick, hidden }: { pick: HomeButtons; hidden: boolean }): ReactNode {
  const t = useMessages('devchat');
  const disc = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<ReturnType<typeof menuPlace> | null>(null);
  const open = !!place && !hidden;
  const close = () => setPlace(null);
  useEffect(() => { if (hidden) setPlace(null); }, [hidden]);
  const { panelProps } = useMenu(open, {
    trigger: disc,
    panel: list,
    onClose: close,
    move: true,
    initialFocus: (panel) => panel.querySelector<HTMLElement>('[aria-checked="true"]'),
  });
  if (hidden) return null;
  const label = pick === 'none'
    ? t('devchat:staging.buttons.label')
    : t('devchat:staging.buttons.labelOn', { choice: t(CHOICES.get(pick)!.title) });
  return (
    <>
      <button
        id="staging-buttons-btn"
        ref={disc}
        type="button"
        className="staging-disc"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        data-on={pick === 'none' ? undefined : ''}
        onClick={(event) => setPlace(open ? null : menuPlace(event.currentTarget.getBoundingClientRect()))}
      >
        <img src={MARK} alt="" aria-hidden="true" draggable="false" width={18} height={18} className="staging-buttons-mark" />
      </button>
      {open && place ? createPortal(
        <div
          ref={list}
          className="detail-card-menu"
          role="menu"
          aria-label={t('devchat:staging.buttons.label')}
          style={place}
          data-staging-buttons-menu=""
          {...panelProps}
        >
          <div className="detail-card-menu-head">{t('devchat:staging.buttons.label')}</div>
          {[...CHOICES].map(([value, words]) => (
            <button
              key={value}
              type="button"
              role="menuitemradio"
              aria-checked={value === pick}
              className="detail-card-row"
              data-current={value === pick ? '' : undefined}
              data-staging-buttons={value}
              onClick={() => { stagingStore.set({ buttons: value }); close(); }}
            >
              <span className="min-w-0 flex-1">
                <b>{t(words.title)}</b>
                <small>{t(words.line)}</small>
              </span>
              {value === pick ? <CheckIcon className="h-[18px] w-[18px] shrink-0" aria-hidden="true" /> : null}
            </button>
          ))}
        </div>,
        document.body,
      ) : null}
    </>
  );
}

/** The bell and the H as they stand over an app on a phone: a picture of them. */
export function HomePhonePill({ shown }: { shown: boolean }): ReactNode {
  if (!shown) return null;
  return (
    <div id="staging-home-pill" className="staging-home-pill" aria-hidden="true">
      <span className="staging-home-pill-bell"><BellIcon className="w-5 h-5" /></span>
      <span className="staging-home-pill-mark">
        <img src={MARK} alt="" draggable="false" width={26} height={26} className="platform-mark-tile w-[26px] h-[26px] rounded-[7px] shrink-0" />
        <ChevronDownIcon className="w-4 h-4 shrink-0" />
      </span>
    </div>
  );
}
