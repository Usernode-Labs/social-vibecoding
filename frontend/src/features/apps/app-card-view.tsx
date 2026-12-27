/**
 * The React half of the shared app-card primitives (#1191 slice 6, conv. 3).
 *
 * ./app-card.js decides WHAT an app record earns — which of image / emoji /
 * letter its tile draws, and which activity and visibility chips it carries.
 * That file keeps emitting the HTML strings the launcher grid and the app view
 * still splice in; this one renders the same two decisions as elements, for the
 * surfaces that are React now.
 *
 * Both renderers read the same descriptor functions, so a chip added in one
 * place appears in all four app surfaces and neither renderer can drift.
 *
 * The tile BOX stays each caller's own — a launcher tile is w-14, a browse row
 * w-11, the detail hero w-16 — so these components render the tile's CONTENTS
 * and the chip run, never the wrapper.
 */

import { useCallback, useState } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';

import { Glyph } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import {
  appPillsFor,
  iconViewFor,
  CHIP_BASE_CLS,
  VIS_CHIP_CLS,
  VIS_CHIP_PATHS,
} from './app-card.js';

type AppRecord = Record<string, any>;

/**
 * THE PLATFORM'S OWN MARK (#7645). A project's stored icon is drawn with a
 * 12px corner on a 28px box and, on the desktop bar, on a small white face,
 * so Homeroom's own tile read as a round badge sitting on a white square
 * while the sidebar's icons are rounded squares. The platform is not a
 * project with artwork of its own: its mark is the brand's, the same drawing
 * ../header/platform-mark.tsx draws. The two tiles that show a project's
 * icon in the header and on the Workshop's head (`header-title.tsx`,
 * ../dev-board/workshop/workshop-head.tsx) draw this instead when the
 * project is the platform's own, and app.css drops the face and clips it to
 * the tile's corner so it reads as the square the sidebar draws. Never keyed
 * on a name: a project merely called Homeroom keeps its own icon.
 */
export const PLATFORM_MARK_SRC = '/brand/homeroom-mark.png';

/**
 * An image icon, with the app's initial under it until the image has drawn
 * (polish board #11, 19 Oct 2026). On a first visit every tile on Discover was
 * an empty white square for a frame or more while its picture loaded; the
 * initial is the letter tile's own quiet placeholder (app.css
 * `.app-icon-wait`), and it goes once the picture is there, so a picture with
 * transparent parts never shows it through them.
 *
 * The picture is drawn ABOVE that placeholder (#7129): the placeholder is
 * absolutely positioned, so a plain img would paint under it and the initial
 * would sit on the picture whenever the load event never reached React. The
 * img is `relative` instead, and the placeholder is dropped as soon as the
 * picture is ready to paint — on load, on the mounted element's own check, or
 * when decode() resolves.
 */
function IconImage({ src, letter, eager }: { src: string; letter: string; eager: boolean }): ReactNode {
  const [drawn, setDrawn] = useState(false);
  // An image the browser already holds can finish before React listens for
  // its load event, so the mounted element is asked as well. decode() covers
  // the load event that never arrives at all: once it resolves the picture is
  // ready to paint, and a picture that fails leaves this the initial's tile.
  const ref = useCallback((img: HTMLImageElement | null) => {
    if (!img) return;
    if (img.complete && img.naturalWidth > 0) { setDrawn(true); return; }
    img.decode().then(() => setDrawn(true), () => {});
  }, []);
  return (
    <>
      {drawn ? null : <span className="app-icon-wait" aria-hidden="true">{letter}</span>}
      {/* w-full/h-full (not w-14/h-14): the tile draws a 1px hairline border,
          so the image fills the border box's content area and stays flush
          inside the ring instead of being cropped. `relative` (with no
          offsets, so it moves nothing) puts the picture in the same paint
          order as the absolutely positioned placeholder, after it in the DOM:
          the picture is always above the initial (#7129). No corner utility:
          the tile owns the corner, and app.css inherits it to the picture
          (#7657). */}
      <img
        ref={ref}
        src={src}
        alt=""
        loading={eager ? 'eager' : 'lazy'}
        decoding={eager ? undefined : 'async'}
        draggable="false"
        className="relative w-full h-full object-cover"
        onLoad={() => setDrawn(true)}
      />
    </>
  );
}

/**
 * The tile's inner markup. Carries no sizing of its own except the emoji's
 * `text-3xl` — the launcher tile's size, which the two browse surfaces
 * override on the wrapper, exactly as the string version documents.
 *
 * `eager` is for a tile on screen when its list first draws (Discover's first
 * rows): the browser would otherwise wait to lay the page out before asking.
 */
export function AppIconContent({ app, eager = false }: { app: AppRecord; eager?: boolean }): ReactNode {
  const icon = iconViewFor(app) as
    { kind: 'image'; src: string } | { kind: 'emoji'; emoji: string } | { kind: 'letter'; letter: string };
  if (icon.kind === 'image') {
    return <IconImage src={icon.src} letter={(app.name || '?').charAt(0).toUpperCase()} eager={eager} />;
  }
  if (icon.kind === 'emoji') {
    return <span className="app-icon-emoji text-3xl leading-none" aria-hidden="true">{icon.emoji}</span>;
  }
  return icon.letter;
}

/** Where an app's icon goes: the app itself, the path its Open link uses. */
export function appOpenHref(slug: string): string {
  return `/app/${encodeURIComponent(slug)}`;
}

function openApp(event: MouseEvent | KeyboardEvent, slug: string, onOpen?: (slug: string) => void): void {
  // The icon may sit inside a card or row with its own destination: the tap
  // is the icon's, never also the card's.
  event.stopPropagation();
  const win = window as unknown as {
    NavLink?: { isNativeClick?: (e: unknown) => boolean };
    App?: { openAppTab?: (slug: string, tab: string) => void };
  };
  if (event.type === 'click' && event.currentTarget instanceof HTMLAnchorElement
      && win.NavLink?.isNativeClick?.(event)) return;
  event.preventDefault();
  if (onOpen) onOpen(slug);
  else if (win.App?.openAppTab) win.App.openAppTab(slug, 'app');
  else window.location.assign(appOpenHref(slug));
}

/**
 * An app's icon tile that opens the app (#3365). It keeps the caller's tile
 * box exactly: `className` and `data-icon` are the ones the caller drew
 * before, and this only adds the link, the pointer and the label.
 *
 * `nested` is for a tile inside something that is already a link or button
 * going elsewhere (an inbox row, a Workshop row). An anchor inside an anchor
 * is invalid markup, so there the tile is a focusable `role="link"` span,
 * and either way the click stops at the tile. With no slug the tile renders
 * as the plain box it was.
 */
export function AppIconLink({
  slug, name, nested = false, onOpen, className, children, id, 'data-icon': dataIcon, platformMark = false,
}: {
  slug: string | null | undefined;
  name: string | null | undefined;
  nested?: boolean;
  /** Replaces the default open, for a surface that must close first. */
  onOpen?: (slug: string) => void;
  className?: string;
  children: ReactNode;
  id?: string;
  'data-icon'?: string;
  /**
   * The platform's own mark, which is its own tile: app.css drops the tile's
   * face and hairline and clips the picture to the tile's corner (#7645).
   * Only the platform's own project sets it, never a project merely named
   * Homeroom — the caller decides from the record, not the name.
   */
  platformMark?: boolean;
}): ReactNode {
  const t = useMessages('discover');
  const platform = platformMark ? { 'data-platform-mark': '' } : null;
  if (!slug) {
    return <span id={id} data-icon={dataIcon} className={className} aria-hidden="true" {...platform}>{children}</span>;
  }
  const label = t('discover:card.openApp', { app: name || slug });
  const cls = `${className || ''} app-icon-link cursor-pointer`;
  if (nested) {
    return (
      <span
        id={id}
        role="link"
        tabIndex={0}
        aria-label={label}
        title={label}
        data-icon={dataIcon}
        data-app-icon-link={slug}
        className={cls}
        onClick={(event) => openApp(event, slug, onOpen)}
        onKeyDown={(event) => { if (event.key === 'Enter') openApp(event, slug, onOpen); }}
        {...platform}
      >
        {children}
      </span>
    );
  }
  return (
    <a
      id={id}
      href={appOpenHref(slug)}
      aria-label={label}
      title={label}
      data-icon={dataIcon}
      data-app-icon-link={slug}
      className={cls}
      onClick={(event) => openApp(event, slug, onOpen)}
      {...platform}
    >
      {children}
    </a>
  );
}

/** The `data-icon` kind that goes on the tile box, for app.css and the tests. */
export function appIconKind(app: AppRecord): string {
  return iconViewFor(app).kind;
}

/**
 * The activity + visibility chip run. Renders nothing for a quiet, fully
 * public app — callers check `hasAppPills` before drawing the wrapper, because
 * the wrapper's `mt-1` / `mt-2` is a gap nobody wants on an empty run.
 */
export function AppPills({ app, limit, newBadge = false }: {
  app: AppRecord;
  /**
   * At most this many pills, taken in appPillsFor's order (what needs
   * attention first) with the visibility chip last. Unset: every pill.
   */
  limit?: number;
  /** Offer the "New" chip for an app created in the last fortnight (#5928). */
  newBadge?: boolean;
}): ReactNode {
  // Subscribed: appPillsFor reads the pills' words as it is called.
  useMessages('discover');
  const all = appPillsFor(app, { newBadge }) as {
    chips: Array<{ cls: string; label: string; tip: string }>;
    vis: { icon: 'lock' | 'mail'; label: string; tip: string } | null;
  };
  const max = limit == null ? Infinity : Math.max(0, limit);
  const chips = all.chips.slice(0, max);
  const vis = chips.length < max ? all.vis : null;
  return (
    <>
      {chips.map((c) => (
        <span key={c.label} className={`${CHIP_BASE_CLS} ${c.cls}`} title={c.tip}>{c.label}</span>
      ))}
      {vis ? (
        <span className={VIS_CHIP_CLS} title={vis.tip}>
          {/* <Glyph>, not a named export: the two visibility paths live in
              app-card.js's VIS_CHIP_PATHS because the string renderer there
              interpolates the same table, and one table beats two copies. */}
          <Glyph className="w-3 h-3 shrink-0" aria-hidden="true" d={VIS_CHIP_PATHS[vis.icon]} />
          {` ${vis.label}`}
        </span>
      ) : null}
    </>
  );
}

export function hasAppPills(app: AppRecord, newBadge = false): boolean {
  const { chips, vis } = appPillsFor(app, { newBadge }) as { chips: unknown[]; vis: unknown };
  return chips.length > 0 || !!vis;
}
