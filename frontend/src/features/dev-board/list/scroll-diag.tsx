/**
 * ?scrolldiag=1: A DEVELOPER'S READOUT OF WHAT SCROLLS (12 Dec 2026).
 *
 * The thread list's tray and the List's scrolling on a phone (./list-tray.tsx,
 * app.css THE TRAY) were built and tested in a desktop Chromium, which has
 * no rubber band, no home-indicator strip and no native web view. When a
 * device does something the tests did not, the person holding it opens the
 * list with `?scrolldiag=1` (in the address, or in the fragment's own query:
 * `#workshop?scrolldiag=1`), takes a screenshot, and the readout says why:
 * which box last scrolled and how far, whether the document or the visual
 * viewport moved, which scroll mode the shell is in, the insets and tab bar
 * as this list reads them, and where the tray's sheet and bar stand against
 * the panel's foot, with how far the head and the sheet moved during the
 * last touch.
 *
 * Off by default, and nothing runs while it is off: the tray asks once,
 * after it mounts, and draws nothing. Once asked it stays on in this browser
 * (so a route that drops the address's query keeps it) until
 * `?scrolldiag=0`. One readout however many trays are mounted (All workshop
 * threads stays mounted, hidden, behind a project's page); it reads
 * whichever tray is on screen. Drawn in a portal on <body>, outside the
 * list, never in its first render, and it takes no pointer.
 *
 * Developer-only: what it says is identifiers, CSS names and numbers, not
 * interface text, so none of it is in a catalog (frontend/locales/README.md,
 * "What stays in code").
 */

import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const FLAG = 'scrolldiag';
const KEY = 'scrollDiag';

/** Pure: what an address says of the readout: on (true), off (false), or nothing (null). */
export function diagAsked(search: string, hash: string): boolean | null {
  const read = (query: string): string | null => {
    try { return new URLSearchParams(query).get(FLAG); } catch { return null; }
  };
  const at = hash.indexOf('?');
  const said = read(search) ?? (at >= 0 ? read(hash.slice(at + 1)) : null);
  if (said === '1') return true;
  if (said === '0') return false;
  return null;
}

/** Whether the readout is on in this browser, writing what the address asked. */
function diagOn(): boolean {
  const asked = diagAsked(window.location.search, window.location.hash);
  try {
    if (asked === true) window.localStorage.setItem(KEY, '1');
    if (asked === false) window.localStorage.removeItem(KEY);
    return asked ?? window.localStorage.getItem(KEY) === '1';
  } catch {
    return asked === true;
  }
}

// One readout: the first tray to mount draws it, and hands it on when it goes.
let owner: symbol | null = null;
const waiting = new Set<() => void>();

/** The readout, drawn by the first tray mounted while `?scrolldiag=1` is on; nothing otherwise. */
export function ScrollDiag(): ReactNode {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!diagOn()) return undefined;
    const me = Symbol(FLAG);
    const take = () => {
      if (owner) return;
      owner = me;
      waiting.delete(take);
      setOn(true);
    };
    take();
    if (owner !== me) waiting.add(take);
    return () => {
      waiting.delete(take);
      if (owner !== me) return;
      owner = null;
      const next = waiting.values().next();
      if (!next.done) next.value();
    };
  }, []);
  return on && typeof document !== 'undefined' ? createPortal(<Readout />, document.body) : null;
}

/** A box as `tag#id.class`, short. */
function nameOf(target: EventTarget | null): string {
  if (!target) return '-';
  if (target === document) return 'document';
  const el = target as Element;
  if (!el.tagName) return '?';
  const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/)[0]}` : '';
  return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls}`;
}

const round = (n: number | null | undefined): string => (n == null || !Number.isFinite(n) ? '-' : String(Math.round(n * 10) / 10));

/** The tray on screen, with the list, its pane's head, its rows and its panel. */
function visibleTray() {
  for (const tray of Array.from(document.querySelectorAll<HTMLElement>('.ai-tray'))) {
    const box = tray.getBoundingClientRect();
    if (!box.width && !box.height) continue;
    const list = tray.closest<HTMLElement>('#dev-board-list, #ai-board-list');
    const pane = tray.closest('.dev-ws-pane');
    return {
      tray,
      list,
      sheet: tray.querySelector<HTMLElement>('.ai-tray-sheet'),
      bar: tray.querySelector<HTMLElement>('[data-ai-tray-toggle]'),
      head: pane ? pane.querySelector<HTMLElement>('.dev-ws-pane-head') : null,
      rows: list ? list.querySelector<HTMLElement>(':scope > .ai-lists') : null,
      panel: tray.closest<HTMLElement>('#dev-forum-scroll, #ai-screen'),
    };
  }
  return null;
}

/** A custom property as `el` computes it, in px where it resolves to a length (measured on `probe`), and as written. */
function prop(el: Element | null, name: string, probe: HTMLElement | null): string {
  if (!el) return '-';
  const raw = getComputedStyle(el).getPropertyValue(name).trim();
  if (!raw) return 'unset';
  let px = '';
  if (probe) {
    probe.style.height = '';
    probe.style.height = raw;
    if (probe.style.height) px = `${round(probe.getBoundingClientRect().height)}px`;
  }
  return px && px !== raw ? `${px} (${raw.length > 48 ? `${raw.slice(0, 45)}...` : raw})` : raw;
}

interface Moved { head: number; sheet: number; doc: number; vv: number; pull: string }

function Readout(): ReactNode {
  const [text, setText] = useState('');
  const [probe, setProbe] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    let lastScroll = '-';
    let lastTouch = '-';
    // Since the last touch: where the head and the sheet were, and the most either moved.
    let base: { head: number; sheet: number; doc: number; vv: number } | null = null;
    const moved: Moved = { head: 0, sheet: 0, doc: 0, vv: 0, pull: '-' };
    let touching = false;
    let frame = 0;
    const doc = () => (document.scrollingElement || document.documentElement) as HTMLElement;

    const track = () => {
      frame = 0;
      const seen = visibleTray();
      if (base && seen) {
        const head = seen.head ? seen.head.getBoundingClientRect().top : 0;
        const sheet = seen.sheet ? seen.sheet.getBoundingClientRect().top : 0;
        const keep = (key: keyof Omit<Moved, 'pull'>, now: number) => {
          const was = base ? base[key] : now;
          if (Math.abs(now - was) > Math.abs(moved[key])) moved[key] = now - was;
        };
        keep('head', head);
        keep('sheet', sheet);
        keep('doc', doc().scrollTop);
        keep('vv', window.visualViewport ? window.visualViewport.offsetTop : 0);
        const pull = document.getElementById('dev-forum-scroll')?.style.getPropertyValue('--dev-ptr-pull');
        if (pull) moved.pull = pull;
      }
      if (touching) frame = requestAnimationFrame(track);
    };
    const onScroll = (e: Event) => {
      const t = e.target;
      lastScroll = t === document ? `document ${round(doc().scrollTop)}` : `${nameOf(t)} ${round((t as Element).scrollTop)}`;
      if (!frame) frame = requestAnimationFrame(track);
    };
    const onDown = (e: Event) => {
      lastTouch = `${e.type} ${nameOf(e.target)}`;
      const seen = visibleTray();
      base = {
        head: seen?.head ? seen.head.getBoundingClientRect().top : 0,
        sheet: seen?.sheet ? seen.sheet.getBoundingClientRect().top : 0,
        doc: doc().scrollTop,
        vv: window.visualViewport ? window.visualViewport.offsetTop : 0,
      };
      Object.assign(moved, { head: 0, sheet: 0, doc: 0, vv: 0, pull: '-' });
      touching = true;
      if (!frame) frame = requestAnimationFrame(track);
    };
    const onUp = () => {
      // The rubber band and the pull settle after the finger lifts: keep watching a moment.
      window.setTimeout(() => { touching = false; }, 800);
    };

    const write = () => {
      const html = document.documentElement;
      const vv = window.visualViewport;
      const seen = visibleTray();
      const r = (el: Element | null | undefined) => (el ? el.getBoundingClientRect() : null);
      const tabs = document.getElementById('platform-tabs');
      const tabsBox = tabs && getComputedStyle(tabs).display !== 'none' ? tabs.getBoundingClientRect() : null;
      const panel = seen?.panel || null;
      const panelBox = r(panel);
      const panelCs = panel ? getComputedStyle(panel) : null;
      const sheet = r(seen?.sheet);
      const bar = r(seen?.bar);
      const list = r(seen?.list);
      const head = r(seen?.head);
      const rows = seen?.rows || null;
      const foot = panelBox && panelCs ? panelBox.bottom - parseFloat(panelCs.borderBottomWidth) - parseFloat(panelCs.paddingBottom) : null;
      const modes = ['in-native-webview', 'un-ios', 'un-android', 'un-desktop', 'un-kb', 'platform-kb-open'].filter((c) => html.classList.contains(c));
      const lines = [
        `scrolldiag  ${window.innerWidth}x${window.innerHeight}  dpr ${window.devicePixelRatio}`,
        `mode  scroller=${html.dataset.browserScroller || 'none'} strip=${html.dataset.sideStrip || '-'} corner=${html.dataset.sideCorner || '-'} [${modes.join(' ')}]`,
        `last scroll  ${lastScroll}`,
        `last touch   ${lastTouch}`,
        `doc.scrollTop ${round(doc().scrollTop)}  scrollY ${round(window.scrollY)}  body ${round(document.body.scrollTop)}`,
        `visualViewport  top ${round(vv?.offsetTop)} h ${round(vv?.height)} scale ${round(vv?.scale)}`,
        `moved in last touch  head ${round(moved.head)} sheet ${round(moved.sheet)} doc ${round(moved.doc)} vv ${round(moved.vv)} pull ${moved.pull}`,
        `--platform-foot        ${prop(seen?.list || html, '--platform-foot', probe)}`,
        `--platform-safe-bottom ${prop(seen?.list || html, '--platform-safe-bottom', probe)}`,
        `--platform-tabs-h      ${prop(seen?.list || html, '--platform-tabs-h', probe)}`,
        `--ws-gap               ${prop(seen?.list || html, '--ws-gap', probe)}`,
        `tabs  ${tabsBox ? `top ${round(tabsBox.top)} bottom ${round(tabsBox.bottom)} w ${round(tabsBox.width)}` : 'not shown'}`,
      ];
      if (!seen) {
        lines.push('tray  none on screen');
      } else {
        lines.push(
          `panel ${nameOf(panel)}  top ${round(panelBox?.top)} bottom ${round(panelBox?.bottom)} pad-b ${panelCs ? panelCs.paddingBottom : '-'} overflow-y ${panelCs ? panelCs.overflowY : '-'} scrollTop ${round(panel?.scrollTop)}`,
          `panel foot (inner) ${round(foot)}  list bottom ${round(list?.bottom)}`,
          `head  top ${round(head?.top)} bottom ${round(head?.bottom)}`,
          `rows  scrollTop ${round(rows?.scrollTop)} of ${round(rows ? rows.scrollHeight - rows.clientHeight : null)}  overflow-y ${rows ? getComputedStyle(rows).overflowY : '-'}`,
          `tray  ${seen.tray.dataset.aiTray || '-'}${seen.tray.dataset.aiTrayDrag != null ? ' dragging' : ''}  room ${seen.tray.style.getPropertyValue('--ai-tray-room') || '-'}  kept share ${(() => { try { return window.localStorage.getItem('workshopTrayShare') || '-'; } catch { return '?'; } })()}`,
          `sheet top ${round(sheet?.top)} bottom ${round(sheet?.bottom)} h ${round(sheet?.height)}`,
          `bar   top ${round(bar?.top)} bottom ${round(bar?.bottom)} h ${round(bar?.height)}`,
          `sheet.bottom - panel foot ${round(sheet && foot != null ? sheet.bottom - foot : null)}  bar.bottom - sheet.bottom ${round(sheet && bar ? bar.bottom - sheet.bottom : null)}`,
          `sheet.bottom - screen foot ${round(sheet ? sheet.bottom - (tabsBox && tabsBox.bottom >= window.innerHeight - 1 && tabsBox.width > window.innerWidth / 2 ? tabsBox.top : window.innerHeight) : null)}`,
        );
      }
      setText(lines.join('\n'));
    };

    const cap = { capture: true, passive: true } as const;
    document.addEventListener('scroll', onScroll, cap);
    document.addEventListener('touchstart', onDown, cap);
    document.addEventListener('pointerdown', onDown, cap);
    document.addEventListener('touchend', onUp, cap);
    document.addEventListener('pointerup', onUp, cap);
    const tick = window.setInterval(write, 250);
    write();
    return () => {
      document.removeEventListener('scroll', onScroll, cap);
      document.removeEventListener('touchstart', onDown, cap);
      document.removeEventListener('pointerdown', onDown, cap);
      document.removeEventListener('touchend', onUp, cap);
      document.removeEventListener('pointerup', onUp, cap);
      window.clearInterval(tick);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [probe]);
  return (
    <div
      data-scroll-diag=""
      aria-hidden="true"
      style={{
        position: 'fixed', top: 4, left: 4, zIndex: 2147483000, maxWidth: 'calc(100vw - 8px)',
        padding: '4px 6px', borderRadius: 6, background: 'rgba(0, 0, 0, 0.8)', color: '#fff',
        font: '10px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
        pointerEvents: 'none',
      }}
    >
      {text}
      <div ref={setProbe} style={{ position: 'absolute', visibility: 'hidden', width: 0, top: 0, left: 0 }} />
    </div>
  );
}
