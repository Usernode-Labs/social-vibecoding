import { useWorkshopPreview } from '../../staging/preview-observation';
/**
 * THE STATUS CARD OVER THE REPLY BOX, AND THE MAIN ACTION IN THE HEAD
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
 * ONE YELLOW MAIN ACTION, ALWAYS ONE TO REACH (11 Dec 2026, later). That
 * still put two yellow Votes on screen on a page of middling length, and
 * the head's shortcut ("Build it ↓", 10 Dec 2026) a third yellow button that
 * only scrolled down. Whatever the state expects of the viewer is now in
 * three places at once: the head (`StatusHead`, which does the action
 * itself and replaces the shortcut), the description card (`StatusVoteRow`,
 * now its action row) and this card; exactly one of them is the yellow
 * primary, by where the reader is. Which one is decided in one place,
 * ./action-places.ts, and handed to all three (`places`).
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';

import { ArrowUpIcon, ArrowUpTrayIcon, CheckIcon, ClockIcon, HandRaisedIcon, SpinnerArcIcon, XIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { offerJoin } from '../../../lib/join-required';
import { reducedMotion } from '../../../lib/reduced-motion';
import type { Phrase } from '../../../lib/work-state';
import { StepLine } from '../../messages/thread-changes';
import { useCachedCommunity } from '../workshop/community-card';
import { actionRow, type StatusActionId, type StatusIcon, type StatusView } from './status-card-model';
import { dotLine } from './topic-page';
import { placeActions, type ActionPlaces } from './action-places';
import { threadApp } from './thread-app';

/** One of the card's buttons, as the page hands it in. */
export interface StatusButton {
  observation?: { sessionId: number; observationSha?: string };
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
  /** Shorter words for the head's copy, where the button's own are long. */
  short?: string;
  /**
   * 11 Dec 2026: the press needs something chosen first, in a place of its
   * own (a plan's choices, picked in its card; Homeroom bot's question,
   * answered in the replies). The head's and the description card's copies
   * do not act blind: they take the viewer to that place instead
   * (./action-places.ts); the status card's own button acts.
   */
  choose?: (from: HTMLElement) => void;
}

export type StatusButtons = Partial<Record<StatusActionId, StatusButton>>;

const GLYPHS: Readonly<Record<StatusIcon, (props: { className?: string; 'aria-hidden'?: 'true' }) => ReactNode>> = {
  working: SpinnerArcIcon,
  goingLive: ArrowUpTrayIcon,
  asks: HandRaisedIcon,
  done: CheckIcon,
  live: CheckIcon,
  failed: XIcon,
  idle: ClockIcon,
};

/** The classes of a main button and of the others: the request card's own two. */
export const PRIMARY_CLASS = 'dev-request-primary';
export const SECONDARY_CLASS = 'gc-vote-btn';

/** The head's copy of the main action: the shortcut's size, yellow or grey. */
export const HEAD_CLASS = 'dev-status-jump dev-status-head-act';
export const HEAD_QUIET_CLASS = 'dev-status-head-act-quiet';

/**
 * One button, in one of the three places that draw the card's buttons
 * (./action-places.ts): the card itself, the description card's row
 * (`StatusVoteRow`) or the head (`StatusHead`). Each place marks its own,
 * so what finds the card's buttons finds only those. Away from the card, a
 * press that needs a choice first (`choose`) takes the viewer to where they
 * choose, with a down arrow, instead of acting.
 */
function Act({ id, primary, b, place = 'card' }: {
  id: StatusActionId; primary: boolean; b: StatusButton;
  place?: 'card' | 'row' | 'head';
}): ReactNode {
  const t = useMessages('project');
  const observed = useWorkshopPreview(b.observation);
  const cls = place === 'head'
    ? (primary ? HEAD_CLASS : `${HEAD_CLASS} ${HEAD_QUIET_CLASS}`)
    : (primary ? PRIMARY_CLASS : SECONDARY_CLASS);
  const mark = place === 'row'
    ? { 'data-status-vote-act': id, 'data-status-vote-primary': primary ? '' : undefined }
    : place === 'head'
      ? { 'data-head-act': id, 'data-head-act-primary': primary ? '' : undefined }
      : { 'data-status-act': id, 'data-status-primary': primary ? '' : undefined };
  // The head says it in its shorter words, where the button has them.
  const words = place === 'head' ? (b.short || b.label) : b.label;
  const choose = place !== 'card' ? b.choose : undefined;
  if (choose) {
    const where = t('project:topic.status.shortcut', { action: words });
    return (
      <button type="button" className={cls} title={where} aria-label={where} data-status-choose="" {...mark} onClick={(event) => choose(event.currentTarget)}>
        <span className="dev-status-jump-words">{words}</span>
        <ArrowUpIcon className="dev-status-jump-arrow rotate-180" aria-hidden="true" />
      </button>
    );
  }
  if (b.render) return <span className="contents" {...mark}>{b.render(cls, place === 'head' ? words : undefined)}</span>;
  const inner = place === 'head' ? <span className="dev-status-jump-words">{words}</span> : words;
  if (b.href) {
    return <a className={cls} href={b.href} title={b.title} {...mark}>{inner}</a>;
  }
  return (
    <button type="button" className={cls} ref={observed} title={b.title} data-act={b.act} {...mark} onClick={(event) => b.run?.(event.currentTarget)}>
      {inner}
    </button>
  );
}

/** The card's words, said by the catalog (a phrase) or as the page gave them. */
function useSay(): (p: Phrase | string | null) => string {
  const t = useMessages('project');
  return (p) => (typeof p === 'string' ? p : p ? t(p.id, p.values) : '');
}

/**
 * Where it stands, in the status card's own words: the state and, unless
 * the place says it otherwise (`fact` false), its short fact. Drawn by the
 * card and, while the card is not on screen with it, by the description
 * card (`StatusVoteRow`), from the same view: the words are said once.
 */
function StatusTitle({ view, fact = true }: { view: StatusView; fact?: boolean }): ReactNode {
  const say = useSay();
  return (
    <p className="dev-status-title">
      <b className="dev-status-state">{say(view.title)}</b>
      {fact && view.fact ? <span className="dev-status-fact">{say(view.fact)}</span> : null}
    </p>
  );
}

/** The five steps, as the card draws them; nothing for a state with none. */
function StatusSteps({ view }: { view: StatusView }): ReactNode {
  if (!view.steps) return null;
  return (
    <div className="dev-status-steps" data-status-steps={view.steps.step} data-live={view.steps.live ? '' : undefined} data-failed={view.failed ? '' : undefined}>
      <StepLine change={{ step: view.steps.step, turn: view.steps.live ? 'live' : 'waiting', busy: view.steps.busy }} />
    </div>
  );
}

/**
 * The card. `note` is a line under its buttons (a Build it refused, and why).
 * `places` says whether its main button is the page's yellow one
 * (./action-places.ts).
 */
export function StatusCard({ view, buttons, note = null, places = null }: {
  view: StatusView; buttons: StatusButtons; note?: ReactNode; places?: ActionPlaces | null;
}): ReactNode {
  const t = useMessages('project');
  const say = useSay();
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
          {/* Only the round Working glyph turns; Going live's arrow out of a tray stays still. */}
          <Glyph className={view.icon === 'working' ? 'motion-safe:animate-spin [animation-duration:2.4s]' : undefined} aria-hidden="true" />
        </span>
        <div className="dev-status-words" role="status">
          <StatusTitle view={view} />
          {view.sentence ? <p className="dev-status-sentence">{say(view.sentence)}</p> : null}
          {view.detail ? <p className="dev-status-detail" data-status-detail="">{view.detail}</p> : null}
        </div>
      </div>
      <StatusSteps view={view} />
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
  const readOnly = threadApp().readOnly;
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
      const name = threadApp().name || slug;
      void offerJoin({ code: 'join_required', app: { slug, name } });
    },
  };
}

// ── The page around the card ──────────────────────────────────────────

/** The thread page a node is in, and its scroller. */
function pageOf(node: Element | null): { page: HTMLElement; scroller: HTMLElement } | null {
  const page = node?.closest<HTMLElement>('.dev-request') || null;
  const scroller = page?.querySelector<HTMLElement>(':scope > .dev-request-sheet > .dev-request-scroll') || null;
  return page && scroller ? { page, scroller } : null;
}

/**
 * Scroll the thread so `node` stands just under the pinned head (`start`) or
 * just over the reply box (`end`), moving only the thread's own scroller.
 * `scrollIntoView` would move every scrollable box around it too, and the
 * shell's frame round the page then slid up under the window's top, head
 * and all. False when `node` is in no thread page.
 */
export function bringIntoThread(node: HTMLElement, block: 'start' | 'end' = 'start'): boolean {
  const where = pageOf(node);
  if (!where) return false;
  const { page, scroller } = where;
  const box = scroller.getBoundingClientRect();
  const head = page.querySelector<HTMLElement>(':scope > .dev-request-sheet > .dev-request-bar .messages-thread-header')?.getBoundingClientRect();
  const foot = page.querySelector<HTMLElement>(':scope > .dev-request-sheet > :is(.messages-composer, .platform-safe-bar)')?.getBoundingClientRect();
  const top = (head && head.height > 0 ? Math.max(box.top, head.bottom) : box.top) + 12;
  const bottom = (foot && foot.height > 0 ? Math.min(box.bottom, foot.top) : box.bottom) - 12;
  const at = node.getBoundingClientRect();
  const by = block === 'start' ? at.top - top : at.bottom - bottom;
  if (typeof scroller.scrollBy === 'function') scroller.scrollBy({ top: by, behavior: reducedMotion() ? 'auto' : 'smooth' });
  else scroller.scrollTop += by;
  return true;
}

/**
 * Bring the card into view and move focus to its button `id` (else to the
 * card), from a node anywhere on the page: where a copy that needs a choice
 * takes the viewer when there is no nearer place to choose.
 */
export function goToStatus(from: Element | null, id: StatusActionId | null = null): void {
  const where = pageOf(from);
  const card = where?.page.querySelector<HTMLElement>('#gc-thread-status .dev-status-card') || null;
  if (!card) return;
  const marked = id ? card.querySelector<HTMLElement>(`[data-status-act="${id}"]`) : null;
  // A button drawn by its own owner sits in a box-less `contents` wrapper,
  // which focus cannot land on: the button inside it is what is focused.
  const node = (marked?.classList.contains('contents') ? marked.querySelector<HTMLElement>('button, a[href]') : marked) || card;
  // The card's host, whose foot clears the reply box the thread runs on
  // under, so the card lands whole over the box.
  const into = node.closest<HTMLElement>('#gc-thread-status') || node;
  bringIntoThread(into, 'end');
  node.focus?.({ preventScroll: true });
}

// ── The vote at the foot of the description card ─────────────────────────

/** Whether the status card's buttons, and its words, would be on screen with the thread at its top. */
interface CardAtTop {
  acts: boolean;
  words: boolean;
}

/**
 * Whether the status card is on screen with the description card: whether
 * its buttons (its `.dev-status-acts`, else the card) would be on screen
 * with the thread scrolled to its top (`acts`, for the vote row #7686
 * drew), and whether its words (its `.dev-status-top`: the state and its
 * sentence) would be (`words`, for where it stands). It is read off the layout, never off
 * where the reader is, so what depends on it does not come and go while
 * they read.
 *
 * The buttons are measured where they stand now plus how far the thread is
 * scrolled: where they would stand at its top. That is on screen when it is
 * above the reply box over the scroller's foot. The head is laid over the
 * scroller's top, and tightening it moves nothing in the scroller
 * (./thread-head-fit.ts), so a scroll never changes the answer.
 *
 * WHEN IT IS READ (11 Dec 2026, later), so the description card never
 * changes height under the reader's finger:
 *   - once when the page opens, in a layout effect, so the first paint is
 *     already right, and again whenever the thread's state changes
 *     (`stateKey`);
 *   - whenever the window is resized;
 *   - while the page is still settling, as its parts grow (the replies, the
 *     pictures landing, the card's own buttons): until the reader first
 *     moves the thread (a wheel, a touch, a press, a key in it). From then
 *     on its content's growth no longer decides it.
 * Never on scroll.
 *
 * What it decides stands above the card, so while it is drawn it is part of
 * what is measured: drawing it can only push the card further down. The
 * card then counts as in view only when it is in view below it too, so it
 * goes again only when the card would be in view either way, and the answer
 * never swaps back and forth because of what it draws.
 *
 * Null until measured, with no page around it, with no card, or without a
 * ResizeObserver. While a phone's keyboard is up it is not read again (the
 * card folds then): the answer from before it opened stands until the
 * scroller grows back.
 */
function useCardAtTop(slot: RefObject<HTMLElement | null>, stateKey: string, active: boolean): CardAtTop | null {
  const [fits, setFits] = useState<CardAtTop | null>(null);
  const fitsRef = useRef<CardAtTop | null>(fits);
  fitsRef.current = fits;
  const same = (a: CardAtTop | null, b: CardAtTop | null) => a === b || (!!a && !!b && a.acts === b.acts && a.words === b.words);
  // The reader has moved the thread since it opened or its state changed.
  const settled = useRef(false);
  // The answer now, or undefined when it cannot be read (a phone's keyboard up).
  const read = (): CardAtTop | null | undefined => {
    const where = active ? pageOf(slot.current) : null;
    if (!where || typeof ResizeObserver !== 'function') return null;
    const { page, scroller } = where;
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (root && (root.classList.contains('un-kb') || root.classList.contains('platform-kb-open'))) return undefined;
    const card = page.querySelector<HTMLElement>('#gc-thread-status .dev-status-card');
    if (!card) return null;
    const box = scroller.getBoundingClientRect();
    const foot = page.querySelector<HTMLElement>(':scope > .dev-request-sheet > :is(.messages-composer, .platform-safe-bar)');
    const covered = foot ? Math.max(0, box.bottom - foot.getBoundingClientRect().top) : 0;
    const onScreen = (node: HTMLElement) => {
      const atTop = node.getBoundingClientRect().bottom + scroller.scrollTop;
      return atTop <= box.bottom - covered + 1;
    };
    const acts = card.querySelector<HTMLElement>('.dev-status-acts');
    const words = card.querySelector<HTMLElement>('.dev-status-top');
    return {
      acts: onScreen(acts && acts.getBoundingClientRect().height > 0 ? acts : card),
      words: onScreen(words && words.getBoundingClientRect().height > 0 ? words : card),
    };
  };
  const readRef = useRef(read);
  readRef.current = read;
  // The page opening, and each new state: before the browser paints.
  useLayoutEffect(() => {
    settled.current = false;
    const next = readRef.current();
    if (next !== undefined && !same(next, fitsRef.current)) setFits(next);
  }, [slot, stateKey, active]);
  useEffect(() => {
    const where = active ? pageOf(slot.current) : null;
    if (!where || typeof ResizeObserver !== 'function') return undefined;
    const { scroller } = where;
    const update = () => {
      const next = readRef.current();
      if (next === undefined || same(next, fitsRef.current)) return;
      fitsRef.current = next;
      flushSync(() => setFits(next));
    };
    const settling = () => { if (!settled.current) update(); };
    const sizes = new ResizeObserver(settling);
    const watchParts = () => {
      sizes.disconnect();
      sizes.observe(scroller);
      for (const part of Array.from(scroller.children)) sizes.observe(part);
    };
    watchParts();
    // A part put in or taken out (a host the thread fills later).
    const parts = typeof MutationObserver === 'function' ? new MutationObserver(() => { watchParts(); settling(); }) : null;
    parts?.observe(scroller, { childList: true });
    // The reader's first move ends the settling.
    const moved = () => { settled.current = true; };
    const moves = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const type of moves) scroller.addEventListener(type, moved, { passive: true });
    if (typeof window !== 'undefined') window.addEventListener('resize', update);
    return () => {
      sizes.disconnect();
      parts?.disconnect();
      for (const type of moves) scroller.removeEventListener(type, moved);
      if (typeof window !== 'undefined') window.removeEventListener('resize', update);
    };
  }, [slot, active]);
  return fits;
}

/**
 * THE VOTE AT THE FOOT OF THE DESCRIPTION CARD (11 Dec 2026), AND ITS
 * ACTION ROW. Since the card over the reply box became the one place to
 * vote (#7649), nothing near the top of a long thread said how its vote
 * stood or let the reader vote: they had to scroll past every reply to find
 * out. So the description card ends on one row: where the vote stands ("1
 * of 2 yes · 3 waiting · You haven't voted", or "You voted yes"), then the
 * card's own vote buttons (Vote, or Approve on a project that is just
 * yours, with Ask for changes where the card offers it; Take back my vote
 * once voted; Join for a non-member) and Try it.
 *
 * 11 Dec 2026, later: it is the description card's action row for whatever
 * the state expects of the viewer, not only a vote (`actionRow`): its main
 * button (Build it, Fix it, the request's next step, …) with the buttons
 * that belong beside it, and no words: where the thread stands is said
 * once, by the status card.
 *
 * WHEN IT IS DRAWN. While the state expects something of the viewer, or
 * their vote is cast and can be taken back (./action-places.ts
 * `actionStanding`), always: its main button is one of the page's three
 * copies and is yellow only while it is the one the rule picks (`places`).
 * Otherwise (a vote open while the change's tests run, which asks nothing
 * of anyone) as #7686 drew it: only while the card is NOT on screen with the
 * thread at its top, read off the layout.
 *
 * AND WHERE IT STANDS (11 Dec 2026, later). While the status card is not
 * on screen together with this card (`useCardAtTop`: read when the page
 * opens, when its state changes and when the window is resized, never on
 * scroll), the row opens on where the thread stands: the card's own title,
 * its sentence and its five steps, drawn by the card's own pieces from the
 * same view (`StatusTitle`, `StatusSteps`), with or without buttons under
 * them. The vote's tally keeps its own line, so the title says no fact
 * beside it.
 *
 * Its buttons are the card's: the same view (`actionRow` filters the card's
 * actions), the same presses and words (`buttons`, the page's own), drawn by
 * the same `Act`, marked as the row's. The marks keep their vote names
 * (`data-status-vote-*`), which the declared checks read.
 */
export function StatusVoteRow({ view, buttons, places = null }: { view: StatusView; buttons: StatusButtons; places?: ActionPlaces | null }): ReactNode {
  const t = useMessages('project');
  const say = useSay();
  const row = actionRow(view);
  const shown = row ? placeActions(row.actions, places, 'description').filter((a) => !!buttons[a.id]) : [];
  const standing = places ? places.standing : null;
  // The page's main action, or the vote the viewer cast: always drawn.
  const always = !!standing && shown.some((a) => (standing.kind === 'act' ? a.id === standing.id : a.id === 'takeBack'));
  const active = always || shown.some((a) => a.id === 'approve' || a.id === 'takeBack' || a.id === 'join');
  const own = useRef<HTMLDivElement>(null);
  const slot = places ? places.anchor : own;
  // Is the status card on screen with this card? Read when the page opens,
  // when its state changes and when the window is resized; never on scroll.
  const fits = useCardAtTop(slot, view.key, true);
  // Where it stands, while the card's own words are not on screen with
  // this card; the vote's row #7686 drew, while the card's buttons are not.
  const away = !!fits && !fits.words;
  const rowShown = always || (active && !!fits && !fits.acts);
  // Where the vote stands, as the card's detail line says it (short, a dot
  // between them). Any other row is its buttons alone.
  const voting = !!row && (row.facts.length > 0 || row.actions.some((a) => a.id === 'approve' || a.id === 'takeBack'));
  const line = rowShown && row && voting ? dotLine(row.facts.map((p) => t(p.id, p.values).replace(/[.\s]+$/, ''))) : '';
  const acts = rowShown ? shown : [];
  const label = voting && rowShown ? 'project:topic.status.vote.label' : acts.length ? 'project:topic.status.actions' : 'project:topic.status.label';
  return (
    <div ref={slot} className="contents" data-status-vote-slot="">
      {away || rowShown ? (
        <div className="dev-status-vote" data-status-vote={view.key} role="group" aria-label={t(label)}>
          {/* 11 Dec 2026, later: while the status card is not on screen with
              this card, where it stands, in the card's own words and steps
              (the tally keeps its own line, so the title says no fact). */}
          {away ? (
            <div className="dev-status-vote-status" data-status-vote-status="">
              <StatusTitle view={view} fact={!line} />
              {view.sentence ? <p className="dev-status-sentence">{say(view.sentence)}</p> : null}
              <StatusSteps view={view} />
            </div>
          ) : null}
          {line ? <p className="dev-status-vote-line" data-status-vote-line="">{line}</p> : null}
          {acts.length ? (
            <div className="dev-status-acts dev-status-vote-acts">
              {acts.map((a) => <Act key={a.id} id={a.id} primary={a.primary} b={buttons[a.id]!} place="row" />)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ── The head's copy of the main action ───────────────────────────────────

/**
 * WHAT THE PINNED HEAD DRAWS BEFORE ITS ⋯ (11 Dec 2026, later). It replaces
 * the shortcut that only scrolled down to the card ("Build it ↓").
 *
 *   - While the state expects something of the viewer: that button, one of
 *     the page's three copies (./action-places.ts), doing what the card's
 *     does (the page's own press, in its shorter words where it has them).
 *     It is the yellow one while neither card's copy is on screen, grey
 *     otherwise. A press that needs a choice first takes the viewer to
 *     where they choose instead (`StatusButton.choose`).
 *   - Once they voted: "You voted yes" (or no) with a check, and no button.
 *   - A state that expects nothing of the viewer: nothing.
 */
export function StatusHead({ buttons, places }: { buttons: StatusButtons; places: ActionPlaces }): ReactNode {
  const t = useMessages('project');
  const standing = places.standing;
  if (standing && standing.kind === 'act') {
    const b = buttons[standing.id];
    return b ? <Act id={standing.id} primary={places.place === 'head'} b={b} place="head" /> : null;
  }
  if (standing && standing.kind === 'voted') {
    const words = t(standing.mine === 'yes' ? 'project:topic.status.head.votedYes' : 'project:topic.status.head.votedNo');
    return (
      <span className="dev-status-head-voted" data-head-voted={standing.mine} title={words}>
        <CheckIcon className="dev-status-head-voted-check" aria-hidden="true" />
        <span className="dev-status-head-voted-words">{words}</span>
      </span>
    );
  }
  return null;
}
