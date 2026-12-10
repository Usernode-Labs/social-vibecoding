/**
 * THE STATUS CARD OVER THE REPLY BOX, AND ITS SHORTCUT IN THE HEAD
 * (10 Dec 2026). What it says, and which of its buttons is the main one, is
 * ./status-card-model.ts; this draws it.
 *
 * WHERE IT STANDS. A request's or a change's page draws it into
 * `#gc-thread-status` (../../group-chat/thread-shell.tsx), the last thing in
 * the thread's scroller: after the replies and the plan waiting for its OK,
 * directly over the reply box, and part of the same discussion card (app.css
 * "THE STATUS CARD"). New replies arrive above it, so a reader following the
 * thread always has it over the box, and Jump to latest hangs over the
 * scroller's foot as before. With the keyboard up on a phone it folds to its
 * title line.
 *
 * ITS BUTTONS are the page's own presses, handed in by the page that draws
 * it (`StatusButtons`): the card never decides what a press does.
 *
 * THE SHORTCUT. The head card stays pinned while the thread scrolls. Once the
 * card's main button has scrolled out of view (and, for a vote, the vote
 * panel's too), the head draws one small filled button named after it, with
 * a down arrow ("Build it ↓"). It does not act: it brings the card, or the
 * vote panel if that is nearer, back into view and moves focus to its button.
 * Where the card is is read by an IntersectionObserver over the scroller,
 * less the head over its top and the reply box over its foot; a browser
 * without one draws no shortcut.
 */

import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

import { ArrowUpIcon, CheckIcon, ClockIcon, HandRaisedIcon, SpinnerArcIcon, XIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { offerJoin } from '../../../lib/join-required';
import { reducedMotion } from '../../../lib/reduced-motion';
import type { Phrase } from '../../../lib/work-state';
import { StepLine } from '../../messages/thread-changes';
import { useCachedCommunity } from '../workshop/community-card';
import { showShortcut, shortcutTarget, type StatusActionId, type StatusIcon, type StatusView } from './status-card-model';

/** One of the card's buttons, as the page hands it in. */
export interface StatusButton {
  label: string;
  title?: string;
  /** A link rather than a press. */
  href?: string;
  run?: (from: HTMLElement) => void;
  /** The AppView method it calls, published as `data-act` (the declared checks read it). */
  act?: string;
  /** Drawn by its owner instead (the change's vote opens its own picker); `className` is the card's. */
  render?: (className: string) => ReactNode;
  /** Shorter words for the head's shortcut, where the button's own are long. */
  short?: string;
}

export type StatusButtons = Partial<Record<StatusActionId, StatusButton>>;

const GLYPHS: Readonly<Record<StatusIcon, (props: { className?: string; 'aria-hidden'?: 'true' }) => ReactNode>> = {
  working: SpinnerArcIcon,
  asks: HandRaisedIcon,
  done: CheckIcon,
  live: CheckIcon,
  failed: XIcon,
  idle: ClockIcon,
};

/** The classes of a main button and of the others: the request card's own two. */
export const PRIMARY_CLASS = 'dev-request-primary';
export const SECONDARY_CLASS = 'gc-vote-btn';

function Act({ id, primary, b }: { id: StatusActionId; primary: boolean; b: StatusButton }): ReactNode {
  const cls = primary ? PRIMARY_CLASS : SECONDARY_CLASS;
  const mark = { 'data-status-act': id, 'data-status-primary': primary ? '' : undefined };
  if (b.render) return <span className="contents" {...mark}>{b.render(cls)}</span>;
  if (b.href) {
    return <a className={cls} href={b.href} title={b.title} {...mark}>{b.label}</a>;
  }
  return (
    <button type="button" className={cls} title={b.title} data-act={b.act} {...mark} onClick={(event) => b.run?.(event.currentTarget)}>
      {b.label}
    </button>
  );
}

/** The card. `note` is a line under its buttons (a Build it refused, and why). */
export function StatusCard({ view, buttons, note = null }: { view: StatusView; buttons: StatusButtons; note?: ReactNode }): ReactNode {
  const t = useMessages('project');
  const say = (p: Phrase | string | null) => (typeof p === 'string' ? p : p ? t(p.id, p.values) : '');
  const Glyph = GLYPHS[view.icon];
  const shown = view.actions.filter((a) => !!buttons[a.id]);
  const settled = view.key === 'live' || view.key === 'closed';
  return (
    <section
      className="dev-status-card"
      data-status-card={view.key}
      data-status-icon={view.icon}
      data-status-failed={view.failed ? '' : undefined}
      data-status-settled={settled ? '' : undefined}
      aria-label={t('project:topic.status.label')}
      tabIndex={-1}
    >
      <div className="dev-status-top">
        <span className="dev-status-icon" data-icon={view.icon} aria-hidden="true">
          <Glyph className={view.icon === 'working' ? 'motion-safe:animate-spin [animation-duration:2.4s]' : undefined} aria-hidden="true" />
        </span>
        <div className="dev-status-words" role="status">
          <p className="dev-status-title">
            <b className="dev-status-state">{say(view.title)}</b>
            {view.fact ? <span className="dev-status-fact">{say(view.fact)}</span> : null}
          </p>
          {view.sentence ? <p className="dev-status-sentence">{say(view.sentence)}</p> : null}
        </div>
      </div>
      {view.steps ? (
        <div className="dev-status-steps" data-status-steps={view.steps.step} data-live={view.steps.live ? '' : undefined} data-failed={view.failed ? '' : undefined}>
          <StepLine change={{ step: view.steps.step, turn: view.steps.live ? 'live' : 'waiting', busy: view.steps.busy }} />
        </div>
      ) : null}
      {shown.length ? (
        <div className="dev-status-acts" role="group" aria-label={t('project:topic.status.actions')}>
          {shown.map((a) => <Act key={a.id} id={a.id} primary={a.primary} b={buttons[a.id]!} />)}
        </div>
      ) : null}
      {note}
    </section>
  );
}

/**
 * Who is looking, for the card's buttons: signed in, and a member of the
 * project's community (null until that is known, when nothing is held
 * back). A view-only page (AppView.readOnly) counts as no member who cannot
 * join: it keeps the buttons that only read.
 */
export function useStatusViewer(slug: string): { signedIn: boolean; member: boolean | null; canJoin: boolean } {
  const w = typeof window !== 'undefined' ? (window as any) : null;
  const signedIn = !!w?.App?.user;
  const readOnly = !!w?.AppView?.readOnly;
  // The demo's pages (`?demo=1`) draw made-up rows that no membership was
  // read for: nothing is held back there.
  const demo = !!w && new URLSearchParams(w.location?.search || '').get('demo') === '1';
  const community = useCachedCommunity(signedIn && !readOnly && !demo ? slug : '');
  if (readOnly) return { signedIn, member: false, canJoin: false };
  if (demo) return { signedIn, member: null, canJoin: false };
  return { signedIn, member: community ? !!community.is_member : null, canJoin: signedIn && !!slug };
}

/** Join, for a non-member: the platform's one Join prompt (lib/join-required.ts). */
export function joinButton(slug: string, label: string): StatusButton {
  return {
    label,
    run: () => {
      const name = (typeof window !== 'undefined' && (window as any).AppView?.appData?.name) || slug;
      void offerJoin({ code: 'join_required', app: { slug, name } });
    },
  };
}

// ── The shortcut in the pinned head ──────────────────────────────────────

interface Seen {
  card: boolean | null;
  vote: boolean | null;
}

/** The thread page a node is in, and its scroller. */
function pageOf(node: Element | null): { page: HTMLElement; scroller: HTMLElement } | null {
  const page = node?.closest<HTMLElement>('.dev-request') || null;
  const scroller = page?.querySelector<HTMLElement>(':scope > .dev-request-sheet > .dev-request-scroll') || null;
  return page && scroller ? { page, scroller } : null;
}

/** The card's main button (else the card), and the vote panel's vote button, on one page. */
function targetsOf(page: HTMLElement): { card: HTMLElement | null; vote: HTMLElement | null } {
  const card = page.querySelector<HTMLElement>('#gc-thread-status .dev-status-card');
  const marked = card?.querySelector<HTMLElement>('[data-status-primary]') || null;
  // A button drawn by its own owner (the vote picker's Approve) sits in a
  // box-less `contents` wrapper, which an observer never sees and focus
  // cannot land on: the button inside it is what is watched and focused.
  const primary = marked?.classList.contains('contents')
    ? marked.querySelector<HTMLElement>('button, a[href]') || null
    : marked;
  // The change's vote panel: its foot's vote button, in the card at the top.
  const vote = page.querySelector<HTMLElement>('#gc-thread-head .dev-thread-foot-acts .dev-vote-btn');
  return { card: primary || card, vote };
}

/**
 * How far the head covers the scroller's top and the reply box its foot, as
 * an observer's margins: the part of the scroller a reader can see.
 */
function marginsOf(page: HTMLElement, scroller: HTMLElement): string {
  const box = scroller.getBoundingClientRect();
  const head = page.querySelector<HTMLElement>(':scope > .dev-request-sheet > .dev-request-bar .messages-thread-header');
  const foot = page.querySelector<HTMLElement>(':scope > .dev-request-sheet > :is(.messages-composer, .platform-safe-bar)');
  const top = head ? Math.max(0, Math.round(head.getBoundingClientRect().bottom - box.top)) : 0;
  const bottom = foot ? Math.max(0, Math.round(box.bottom - foot.getBoundingClientRect().top)) : 0;
  return `-${top}px 0px -${bottom}px 0px`;
}

/**
 * Whether the card's main button and the vote panel are on screen, read
 * from a node in the head. `key` names what is drawn (the state and its main
 * button), so the observer is set up again when the card's button changes.
 */
function useSeen(slot: RefObject<HTMLElement | null>, key: string, active: boolean): Seen {
  const [seen, setSeen] = useState<Seen>({ card: null, vote: null });
  useEffect(() => {
    setSeen({ card: null, vote: null });
    const where = active ? pageOf(slot.current) : null;
    if (!where || typeof IntersectionObserver !== 'function') return undefined;
    const { page, scroller } = where;
    let io: IntersectionObserver | null = null;
    let frame = 0;
    const watch = () => {
      io?.disconnect();
      const { card, vote } = targetsOf(page);
      if (!card) { setSeen({ card: null, vote: null }); return; }
      io = new IntersectionObserver((entries) => {
        setSeen((was) => {
          let next = was;
          for (const entry of entries) {
            const on = entry.isIntersecting && entry.intersectionRatio >= 0.5;
            if (entry.target === card) next = { ...next, card: on };
            else if (entry.target === vote) next = { ...next, vote: on };
          }
          return next.card === was.card && next.vote === was.vote ? was : next;
        });
      }, { root: scroller, rootMargin: marginsOf(page, scroller), threshold: [0, 0.5, 1] });
      io.observe(card);
      if (vote) io.observe(vote);
      else setSeen((was) => (was.vote === false ? was : { ...was, vote: false }));
    };
    // After the card's own portal has landed.
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(watch) : 0;
    if (!frame) watch();
    // The head and the box change height (the head tightens, the box grows):
    // the margins follow.
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => watch()) : null;
    resize?.observe(scroller);
    return () => {
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      resize?.disconnect();
      io?.disconnect();
    };
  }, [slot, key, active]);
  return seen;
}

/** The distance from the part of the scroller on screen to a node, in pixels. */
function distance(node: HTMLElement | null, scroller: HTMLElement): number | null {
  if (!node) return null;
  const view = scroller.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  if (r.bottom < view.top) return view.top - r.bottom;
  if (r.top > view.bottom) return r.top - view.bottom;
  return 0;
}

/**
 * Bring the card, or the vote panel when that is nearer, into view, and
 * move focus to its button.
 */
export function goToStatus(from: Element | null, primary: StatusActionId | null): void {
  const where = pageOf(from);
  if (!where) return;
  const { card, vote } = targetsOf(where.page);
  const target = shortcutTarget(primary, {
    toCard: distance(card, where.scroller) ?? Number.POSITIVE_INFINITY,
    toVote: distance(vote, where.scroller),
  });
  const node = target === 'vote' ? vote : card;
  if (!node) return;
  // The card's host, whose foot clears the reply box the thread runs on
  // under, so the card lands whole over the box.
  const into = target === 'vote' ? node : (node.closest<HTMLElement>('#gc-thread-status') || node);
  into.scrollIntoView?.({ block: target === 'vote' ? 'center' : 'end', behavior: reducedMotion() ? 'auto' : 'smooth' });
  node.focus?.({ preventScroll: true });
}

/**
 * The head's shortcut: a slot that is always there (it is what the page is
 * found from), and the button in it while the card's main button is out of
 * view. Drawn before the head's ⋯.
 */
export function StatusShortcut({ primary, label, stateKey }: {
  primary: StatusActionId | null;
  /** The main button's words (or their short form). */
  label: string;
  /** The card's state, so the observer follows a new main button. */
  stateKey: string;
}): ReactNode {
  const t = useMessages('project');
  const slot = useRef<HTMLSpanElement>(null);
  const seen = useSeen(slot, `${stateKey}:${primary || ''}`, !!primary);
  const show = showShortcut({ primary, cardSeen: seen.card, voteSeen: seen.vote });
  return (
    <span ref={slot} className="contents" data-status-jump-slot="">
      {show ? (
        <button
          type="button"
          className="dev-status-jump"
          data-status-jump={primary || ''}
          aria-label={t('project:topic.status.shortcut', { action: label })}
          title={t('project:topic.status.shortcut', { action: label })}
          onClick={(event) => goToStatus(event.currentTarget, primary)}
        >
          <span className="dev-status-jump-words">{label}</span>
          <ArrowUpIcon className="dev-status-jump-arrow rotate-180" aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );
}
