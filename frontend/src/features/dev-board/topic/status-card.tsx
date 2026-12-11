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
 * card's main button has scrolled out of view, the head draws one small
 * filled button named after it, with a down arrow ("Build it ↓"). It does not
 * act: it brings the card back into view and moves focus to its button.
 * Where the card is is read by an IntersectionObserver over the scroller,
 * less the head over its top and the reply box over its foot; a browser
 * without one draws no shortcut.
 *
 * ONE PLACE TO VOTE (10 Dec 2026, the follow-up to #7620). A change's page
 * drew its old vote panel under the summary as well (headline, facts,
 * Preview and Vote): two places to vote. Wherever this card speaks for a
 * change it is the only one, so the panel is gone there, and what it said
 * that the card's own words do not is the card's `detail` line.
 *
 * ONE PLACE ON SCREEN (11 Dec 2026). On a long thread that left nothing near
 * the top to vote with or to say how the vote stood. So while the card is
 * out of view with the thread at its top, the description card ends on the
 * card's own vote (`StatusVoteRow`, below): its buttons and where the vote
 * stands. When the card is in view at the top, that row is not drawn.
 *
 * ONE YELLOW VOTE, ALWAYS ONE TO REACH (11 Dec 2026, later). That still put
 * two yellow Votes on screen on a page of middling length. While the change
 * is up for a vote and the viewer can vote and has not, Vote is now in three
 * places at once, the head
 * (`StatusHead`), the description card and this card, and exactly one of
 * them is the yellow primary, by where the reader is; once they voted, none
 * is drawn and the head says how they voted. Which one is yellow is decided
 * in one place, ./vote-places.ts, and handed to all three (`places`).
 */

import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

import { ArrowUpIcon, CheckIcon, ClockIcon, HandRaisedIcon, SpinnerArcIcon, XIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { offerJoin } from '../../../lib/join-required';
import { reducedMotion } from '../../../lib/reduced-motion';
import type { Phrase } from '../../../lib/work-state';
import { StepLine } from '../../messages/thread-changes';
import { useCachedCommunity } from '../workshop/community-card';
import { showShortcut, voteRow, type StatusActionId, type StatusIcon, type StatusView } from './status-card-model';
import { dotLine } from './topic-page';
import { placeActions, type VotePlaces } from './vote-places';

/** One of the card's buttons, as the page hands it in. */
export interface StatusButton {
  label: string;
  title?: string;
  /** A link rather than a press. */
  href?: string;
  run?: (from: HTMLElement) => void;
  /** The AppView method it calls, published as `data-act` (the declared checks read it). */
  act?: string;
  /**
   * Drawn by its owner instead (the change's vote opens its own picker);
   * `className` is the place's, and `label`, when given, the words it wears
   * there (the head's shorter "Vote").
   */
  render?: (className: string, label?: string) => ReactNode;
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

function Act({ id, primary, b, row = false }: {
  id: StatusActionId; primary: boolean; b: StatusButton;
  /**
   * Drawn in the description card's vote row (`StatusVoteRow`): marked as
   * the row's, so what finds the card's own buttons finds only those.
   */
  row?: boolean;
}): ReactNode {
  const cls = primary ? PRIMARY_CLASS : SECONDARY_CLASS;
  const mark = row
    ? { 'data-status-vote-act': id, 'data-status-vote-primary': primary ? '' : undefined }
    : { 'data-status-act': id, 'data-status-primary': primary ? '' : undefined };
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

/**
 * The card. `note` is a line under its buttons (a Build it refused, and why).
 * `places` says whether its Vote is the page's yellow one (./vote-places.ts).
 */
export function StatusCard({ view, buttons, note = null, places = null }: {
  view: StatusView; buttons: StatusButtons; note?: ReactNode; places?: VotePlaces | null;
}): ReactNode {
  const t = useMessages('project');
  const say = (p: Phrase | string | null) => (typeof p === 'string' ? p : p ? t(p.id, p.values) : '');
  const Glyph = GLYPHS[view.icon];
  const shown = placeActions(view.actions, places, 'card').filter((a) => !!buttons[a.id]);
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
          {view.detail ? <p className="dev-status-detail" data-status-detail="">{view.detail}</p> : null}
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

/** The thread page a node is in, and its scroller. */
function pageOf(node: Element | null): { page: HTMLElement; scroller: HTMLElement } | null {
  const page = node?.closest<HTMLElement>('.dev-request') || null;
  const scroller = page?.querySelector<HTMLElement>(':scope > .dev-request-sheet > .dev-request-scroll') || null;
  return page && scroller ? { page, scroller } : null;
}

/** The card's main button, else the card, on one page. */
function targetOf(page: HTMLElement): HTMLElement | null {
  const card = page.querySelector<HTMLElement>('#gc-thread-status .dev-status-card');
  const marked = card?.querySelector<HTMLElement>('[data-status-primary]') || null;
  // A button drawn by its own owner (the vote picker's Approve) sits in a
  // box-less `contents` wrapper, which an observer never sees and focus
  // cannot land on: the button inside it is what is watched and focused.
  const primary = marked?.classList.contains('contents')
    ? marked.querySelector<HTMLElement>('button, a[href]') || null
    : marked;
  return primary || card;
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
 * Whether the card's main button is on screen, read from a node in the
 * head. `key` names what is drawn (the state and its main button), so the
 * observer is set up again when the card's button changes.
 */
function useSeen(slot: RefObject<HTMLElement | null>, key: string, active: boolean): boolean | null {
  const [seen, setSeen] = useState<boolean | null>(null);
  useEffect(() => {
    setSeen(null);
    const where = active ? pageOf(slot.current) : null;
    if (!where || typeof IntersectionObserver !== 'function') return undefined;
    const { page, scroller } = where;
    let io: IntersectionObserver | null = null;
    let frame = 0;
    const watch = () => {
      io?.disconnect();
      const card = targetOf(page);
      if (!card) { setSeen(null); return; }
      io = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry.target === card) setSeen(entry.isIntersecting && entry.intersectionRatio >= 0.5);
        }
      }, { root: scroller, rootMargin: marginsOf(page, scroller), threshold: [0, 0.5, 1] });
      io.observe(card);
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

/** Bring the card into view and move focus to its main button. */
export function goToStatus(from: Element | null): void {
  const where = pageOf(from);
  if (!where) return;
  const node = targetOf(where.page);
  if (!node) return;
  // The card's host, whose foot clears the reply box the thread runs on
  // under, so the card lands whole over the box.
  const into = node.closest<HTMLElement>('#gc-thread-status') || node;
  into.scrollIntoView?.({ block: 'end', behavior: reducedMotion() ? 'auto' : 'smooth' });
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
  const show = showShortcut({ primary, cardSeen: seen });
  return (
    <span ref={slot} className="contents" data-status-jump-slot="">
      {show ? (
        <button
          type="button"
          className="dev-status-jump"
          data-status-jump={primary || ''}
          aria-label={t('project:topic.status.shortcut', { action: label })}
          title={t('project:topic.status.shortcut', { action: label })}
          onClick={(event) => goToStatus(event.currentTarget)}
        >
          <span className="dev-status-jump-words">{label}</span>
          <ArrowUpIcon className="dev-status-jump-arrow rotate-180" aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );
}

// ── The vote at the foot of the description card ─────────────────────────

/**
 * Whether the card's buttons would be on screen with the thread scrolled to
 * its top: read off the layout, never off where the reader is, so a row
 * that depends on it does not come and go while they read.
 *
 * The card's buttons (its `.dev-status-acts`, else the card) are measured
 * where they stand now plus how far the thread is scrolled: where they
 * would stand at its top. That is on screen when it is above the reply box
 * over the scroller's foot. The head is laid over the scroller's top, and
 * tightening it moves nothing in the scroller (./thread-head-fit.ts), so a
 * scroll never changes the answer and is not listened for. What does change
 * it is read again, once a frame at most: the scroller's size (the window,
 * the reply box growing) and the size of each of its parts (a new reply,
 * pictures landing, the card's own buttons changing).
 *
 * The row this decides stands above the card, so while it is drawn it is
 * part of what is measured: drawing it can only push the card further
 * down. The card then counts as in view only when it is in view below the
 * row too, so the row, once drawn, goes again only when the card would be in
 * view either way, and the answer never swaps back and forth because of the
 * row itself.
 *
 * Null until measured, with no page around it, with no card, or without a
 * ResizeObserver. While a phone's keyboard is up it is not read again (the
 * card folds then): the answer from before it opened stands until the
 * scroller grows back.
 */
function useCardAtTop(slot: RefObject<HTMLElement | null>, active: boolean): boolean | null {
  const [fits, setFits] = useState<boolean | null>(null);
  useEffect(() => {
    const where = active ? pageOf(slot.current) : null;
    if (!where || typeof ResizeObserver !== 'function') { setFits(null); return undefined; }
    const { page, scroller } = where;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const root = typeof document !== 'undefined' ? document.documentElement : null;
      if (root && (root.classList.contains('un-kb') || root.classList.contains('platform-kb-open'))) return;
      const card = page.querySelector<HTMLElement>('#gc-thread-status .dev-status-card');
      if (!card) { setFits(null); return; }
      const acts = card.querySelector<HTMLElement>('.dev-status-acts');
      const target = acts && acts.getBoundingClientRect().height > 0 ? acts : card;
      const box = scroller.getBoundingClientRect();
      const foot = page.querySelector<HTMLElement>(':scope > .dev-request-sheet > :is(.messages-composer, .platform-safe-bar)');
      const covered = foot ? Math.max(0, box.bottom - foot.getBoundingClientRect().top) : 0;
      const atTop = target.getBoundingClientRect().bottom + scroller.scrollTop;
      setFits(atTop <= box.bottom - covered + 1);
    };
    const later = () => {
      if (frame) return;
      frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : 0;
      if (!frame) measure();
    };
    const sizes = new ResizeObserver(later);
    const watchParts = () => {
      sizes.disconnect();
      sizes.observe(scroller);
      for (const part of Array.from(scroller.children)) sizes.observe(part);
    };
    watchParts();
    // A part put in or taken out (a host the thread fills later).
    const parts = typeof MutationObserver === 'function' ? new MutationObserver(() => { watchParts(); later(); }) : null;
    parts?.observe(scroller, { childList: true });
    later();
    return () => {
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      sizes.disconnect();
      parts?.disconnect();
    };
  }, [slot, active]);
  return fits;
}

/**
 * THE VOTE AT THE FOOT OF THE DESCRIPTION CARD (11 Dec 2026). Since the card
 * over the reply box became the one place to vote (#7649), nothing near the
 * top of a long thread said how its vote stood or let the reader vote: they
 * had to scroll past every reply to find out. So the description card ends
 * on one row: where the vote stands ("1 of 2 yes · 3 waiting · You haven't
 * voted", or "You voted yes"), then the card's own vote buttons (Vote, or
 * Approve on a project that is just yours, with Ask for changes where the
 * card offers it; Take back my vote once voted; Join for a non-member) and
 * Try it.
 *
 * WHEN IT IS DRAWN. While the change is up for a vote and the viewer can
 * vote, or has voted and can take it back (./vote-places.ts
 * `voteStanding`), always: its Vote is one of the page's three and is
 * yellow only while it is the one the rule picks (`places`). In any other
 * case (Join for a non-member, a vote open while its tests run or after
 * they failed) as #7686 drew it: only while the card is NOT on screen with
 * the thread at its top, read off the layout.
 *
 * Its buttons are the card's: the same view (`voteRow` filters the card's
 * actions), the same presses and words (`buttons`, the page's own), drawn by
 * the same `Act`, marked as the row's.
 */
export function StatusVoteRow({ view, buttons, places = null }: { view: StatusView; buttons: StatusButtons; places?: VotePlaces | null }): ReactNode {
  const t = useMessages('project');
  const vote = voteRow(view);
  const shown = vote ? placeActions(vote.actions, places, 'description').filter((a) => !!buttons[a.id]) : [];
  const active = shown.some((a) => a.id === 'approve' || a.id === 'takeBack' || a.id === 'join');
  // One of the page's three Votes, or the vote the viewer cast: always drawn.
  const always = active && !!places && places.standing !== null;
  const own = useRef<HTMLDivElement>(null);
  const slot = places ? places.anchor : own;
  const fits = useCardAtTop(slot, active && !always);
  // Facts as the card's detail line says them: short, a dot between them.
  const line = vote ? dotLine(vote.facts.map((p) => t(p.id, p.values).replace(/[.\s]+$/, ''))) : '';
  return (
    <div ref={slot} className="contents" data-status-vote-slot="">
      {always || (active && fits === false) ? (
        <div className="dev-status-vote" data-status-vote={view.key} role="group" aria-label={t('project:topic.status.vote.label')}>
          {line ? <p className="dev-status-vote-line" data-status-vote-line="">{line}</p> : null}
          <div className="dev-status-acts dev-status-vote-acts">
            {shown.map((a) => <Act key={a.id} id={a.id} primary={a.primary} b={buttons[a.id]!} row />)}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ── The head's own Vote ──────────────────────────────────────────────────

/**
 * WHAT THE PINNED HEAD DRAWS BEFORE ITS ⋯ (11 Dec 2026).
 *
 *   - While the change is up for a vote and the viewer can vote and has
 *     not: Vote, one of the page's three (./vote-places.ts). It is the
 *     yellow one while neither card's Vote is on screen, grey otherwise, and
 *     opens the same vote as the cards' (the page's own press,
 *     `buttons.approve`, in the head's shorter words).
 *   - Once they voted: "You voted yes" (or no) with a check, and no button.
 *   - Anything else: the shortcut to the card's main button, as before
 *     (`StatusShortcut`: "Build it ↓"); a vote no longer has one, since the
 *     head holds the vote itself.
 */
export function StatusHead({ view, buttons, places }: { view: StatusView; buttons: StatusButtons; places: VotePlaces }): ReactNode {
  const t = useMessages('project');
  const approve = buttons.approve;
  if (places.standing === 'cast' && approve) {
    const primary = places.place === 'head';
    // The head's own words for the vote, as its shortcut said it: "Vote".
    const words = approve.short || approve.label;
    const cls = primary ? 'dev-status-jump dev-status-head-vote' : 'dev-status-jump dev-status-head-vote dev-status-head-vote-quiet';
    const mark = { 'data-head-vote': '', 'data-head-vote-primary': primary ? '' : undefined };
    if (approve.render) return <span className="contents" {...mark}>{approve.render(cls, words)}</span>;
    return (
      <button type="button" className={cls} title={approve.title} data-act={approve.act} {...mark} onClick={(event) => approve.run?.(event.currentTarget)}>
        {words}
      </button>
    );
  }
  if (places.standing === 'voted' && view.vote?.mine) {
    const words = t(view.vote.mine === 'yes' ? 'project:topic.status.head.votedYes' : 'project:topic.status.head.votedNo');
    return (
      <span className="dev-status-head-voted" data-head-voted={view.vote.mine} title={words}>
        <CheckIcon className="dev-status-head-voted-check" aria-hidden="true" />
        <span className="dev-status-head-voted-words">{words}</span>
      </span>
    );
  }
  const primary = view.primary ? buttons[view.primary] : null;
  return <StatusShortcut primary={view.primary} label={primary ? primary.short || primary.label : ''} stateKey={view.key} />;
}
