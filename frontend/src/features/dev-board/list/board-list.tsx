/**
 * THE WORKSHOP AS ONE LIST (28 Nov 2026): the board's items beside its four
 * columns (../card/dev-kanban.tsx), read as Needs you, Waiting on someone,
 * In progress and Done; since 30 Nov 2026 the Workshop's own view, the one
 * it opens on (it was All items, a page under the Workshop). What nobody
 * has started is Waiting on someone's last rows, tagged so: it waits for
 * somebody to move, as what waits on an answer does, and the Homeroom bot
 * tab calls both "Not moving". It has no section of its own.
 *
 * CARDS WITH A PEEK (30 Nov 2026), so a first visit is not four long
 * lists: each section rests as a card (./list-card.tsx) with its number,
 * its name over one line saying what it is made of, and its first three
 * things as small pictures, and opens into its rows in place. Needs you
 * starts open, because its rows are the actions; which are open is the
 * viewer's own (./open-cards.ts). Each row leads with its change's picture
 * (its after still, AppView._briefPicture), or its project's tile.
 *
 * ONE RENDERER (30 Nov 2026): the Homeroom bot tab's rows. Inside its
 * card, a section is drawn by ../../ai/lists.tsx: its row (Row: the
 * project's tile or the change's picture, its name over the item's number,
 * the title over one small line, one tag at the end), its Show more under a
 * long list, and its look in app.css.
 *
 * Which row is in which section is ./model.ts. This file turns the board's
 * rows into the tab's rows (`entryLine`) and lays out the cards.
 *
 * YOURS on (the filters' Yours chip, 30 Nov 2026; it was the List's own
 * "Only your work" box) is the Homeroom bot tab's own three bands narrowed to
 * this project, read, decided and drawn by the tab's own code: its reads
 * (../../ai/desk.ts readDesk), its rules (../../ai/model.ts), its rows'
 * words (../../ai/lines.ts useAiLines) and its bands (AiBands): the same
 * rows and ⋯, the same Show more, Done running on into this project's
 * History, and the same notes for a search, an empty band and a read that
 * failed. Nothing about what is yours is decided in this file, so the two
 * pages cannot disagree. Only the marks for what is new since a visit stay
 * the tab's: they measure a visit to the tab, which this page is not.
 * Yours off, the same Needs you leads, each thread drawn as its board row
 * where it has one, and every other open row of the project follows.
 *
 * THE HEAD AND THE CHAT (30 Nov 2026), as on the tab: over the bands, the
 * tab's head line (BotHero: the Homeroom mark, the counts the bands carry,
 * New chat), and beside the list on a wide window, the tab's own chat
 * (./beside-chat.tsx), whose resting state is a new chat set to this project.
 *
 * A row opens its item beside the list on a wide window (the Workshop's
 * panel, `openRef`) and as its page anywhere else. A private thread of the
 * viewer's opens in the chat beside the list (`openThread`), and in the
 * Homeroom bot tab, where it lives, where there is no room for it. New chat
 * opens beside the list the same way (`onNewChat`), else the tab's New chat
 * set to this project.
 *
 * React owns everything under `#dev-board-list`.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { CheckIcon, ClockIcon, UserGroupIcon, UserIcon } from '@/components/ui/icons';

import { useMessages } from '../../../lib/i18n/react';
import { useStoreState } from '../../../lib/use-store-state';
import { forgetDesk, readDesk, type DeskFailure } from '../../ai/desk';
import { botNewAddress, botTabAddress } from '../../ai/door';
import type { HistoryKind } from '../../ai/filter-address';
import { useHistory, type HistoryRow } from '../../ai/history';
import { BAND_FIRST, useAiLines, verbOf, type Line, type LineEnd } from '../../ai/lines';
import { AiBands, BandRows, BotHero, HeadCard } from '../../ai/lists';
import { NewChatButton } from '../../ai/new-chat-button';
import { useMessagesSnapshot } from '../../messages/store';
import { postMentionDismiss } from '../../ai/mention-dismiss';
import {
  NEED_PILLS, inProgress, liveThisWeek, needsYou, owedCount, upNext, withoutDismissed,
  type AiApp, type AiThread, type AiWork, type NeedItem, type WorkRow,
} from '../../ai/model';
import { devKanbanStore, devWorkshopStore } from '../card/cards-store';
import { openHref, voteSpecs } from '../card/fold';
import { FooterView } from '../card/footer';
import { ListRowView } from '../card/list-rows';
import { votedSide } from '../card/model';
import { kanbanFiltersStore } from '../kanban-filters-store';
import { codeWords, rowWords, type TopicRef } from '../workshop/work-row';
import {
  VOTE_KEY, entriesOf, groupAll, needsTally, restOf, threadOfHref, waitsOn,
  type Entry, type Item, type YourNeed,
} from './model';
import { WORKSHOP_CHAT_HOST } from './beside-chat';
import { ListCard } from './list-card';
import { setCardOpen, useOpenCards, type CardKey } from './open-cards';

interface Desk {
  work: AiWork | null;
  needs: NeedItem[] | null;
  /** Why a list could not be read, in the tab's words (../../ai/desk.ts DeskFailure); null when both arrived. */
  failed: DeskFailure;
  /** The two reads have answered, whatever they said. */
  settled: boolean;
}

const NO_DESK: Desk = { work: null, needs: null, failed: null, settled: false };

/**
 * The Homeroom bot tab's two lists (../../ai/desk.ts keeps them a short
 * while, so this costs a read only now and then): after mount, when the
 * board publishes again, when Homeroom bot's work moves, and on `retry` (a
 * Try again, or a thread marked done), which reads them afresh.
 */
function useDeskLists(slug: string, bump: unknown): Desk & { retry: () => void } {
  const [desk, setDesk] = useState<Desk>(NO_DESK);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    if (!slug || !(window as unknown as { App?: { user?: unknown } }).App?.user) {
      setDesk({ work: null, needs: null, failed: null, settled: true });
      return undefined;
    }
    let live = true;
    const read = () => {
      void readDesk().then(({ work, needs, failed }) => {
        if (live) setDesk({ work, needs, failed, settled: true });
      }, () => {
        if (live) setDesk({ work: null, needs: null, failed: 'failed', settled: true });
      });
    };
    read();
    const moved = () => { forgetDesk(); read(); };
    window.addEventListener('homeroom-bot-work-changed', moved);
    return () => { live = false; window.removeEventListener('homeroom-bot-work-changed', moved); };
  }, [slug, bump, again]);
  const retry = useCallback(() => { forgetDesk(); setAgain((n) => n + 1); }, []);
  return { ...desk, retry };
}

/** The page's `?demo=1`, which every read and write of the tab's lists carries. */
function demoQs(): string {
  if (typeof window === 'undefined') return '';
  return new URLSearchParams(window.location.search).get('demo') === '1' ? '?demo=1' : '';
}

/** This project as the tab's lists name one, from the page's own record of it. */
function appOf(slug: string): AiApp {
  const data = typeof window === 'undefined' ? null
    : (window as unknown as { AppView?: { appData?: Record<string, unknown> | null } }).AppView?.appData || null;
  const same = data && data.slug === slug ? data : null;
  return {
    slug,
    name: same && typeof same.name === 'string' ? same.name : slug,
    icon_url: same && typeof same.icon_url === 'string' ? same.icon_url : null,
    icon_emoji: same && typeof same.icon_emoji === 'string' ? same.icon_emoji : null,
  };
}

/** What a request of the viewer's own waits on them for, as the tab's pill says it. */
function yoursPill(why: string | null): string {
  const kind = why === 'plan' ? 'plan' : why === 'decide' ? 'decide' : why === 'stopped' ? 'stopped' : 'detail';
  return verbOf({ id: NEED_PILLS[kind] || 'messages:ai.pill.needsYou' });
}

const WAITS: Readonly<Record<string, string>> = {
  plan: 'project:boardList.waits.plan',
  question: 'project:boardList.waits.question',
  decide: 'project:boardList.waits.decide',
  needs_detail: 'project:boardList.waits.detail',
};

export interface BoardListProps {
  slug: string;
  /** `kind:id` of the item whose page is open beside the list, to light its row. */
  openKey?: string | null;
  /** Open a row's item beside the list. False when there is no room: then its address is followed. */
  openRef?: (ref: TopicRef) => boolean;
  /** Open one of the viewer's private threads in the chat beside the list. False when there is no room: then the tab opens it. */
  openThread?: (rootId: number) => boolean;
  /** Open a new chat set to this project beside the list. False when there is no room: then the tab's New chat opens. */
  onNewChat?: () => boolean;
}

export function BoardList({ slug, openKey = null, openRef, openThread, onNewChat }: BoardListProps): ReactNode {
  const t = useMessages('project');
  const tm = useMessages('messages');
  const v = useStoreState(devKanbanStore);
  const filters = useStoreState(kanbanFiltersStore);
  // Which cards are open (./open-cards.ts), and the Workshop's own count of
  // what went live this week, Done's number.
  const opened = useOpenCards();
  const dashboard = useStoreState(devWorkshopStore).dashboard || null;
  const desk = useDeskLists(slug, v);
  // YOURS (30 Nov 2026) is the filters' Yours chip, the page's one way to
  // narrow it to your own work, on the Board and here: on, the list is the
  // Homeroom bot tab's own bands for this project. It is somebody's, so
  // signed out the list is everyone's whatever was stored (the board's
  // filter view says it is off then too).
  const signedIn = typeof window !== 'undefined' && !!(window as unknown as { App?: { user?: unknown } }).App?.user;
  const yours = signedIn && !!filters.yours;
  // Done's kind chips (History's), this page's own pick; a project starts on All.
  const [historyKind, setHistoryKind] = useState<HistoryKind | null>(null);
  useEffect(() => { setHistoryKind(null); }, [slug]);
  // As the tab does it: a private thread marked done from its row's ⋯ leaves
  // at once, and an @ row's Dismiss takes it out of Needs you at once, its
  // thread back where it would be; the next read of the lists confirms both.
  const [doneRoots, setDoneRoots] = useState<ReadonlySet<number>>(() => new Set());
  const [dismissed, setDismissed] = useState<ReadonlyMap<number, string | null>>(() => new Map());
  useEffect(() => { setDoneRoots(new Set()); setDismissed(new Map()); }, [slug]);

  const app = useMemo(() => appOf(slug), [slug]);
  const entries = useMemo(() => entriesOf(v.cols), [v.cols]);
  const filtering = !!filters.q || filters.count > 0;

  // The tab's lists, by the tab's rules. `read`: both arrived, which is what
  // everyone's Needs you takes as the viewer's word on what is theirs.
  // `listed`: at least one did, which Your work draws, as the tab draws what
  // it has under its note when the other could not be read.
  const read = desk.settled && !!desk.work && !!desk.needs;
  const listed = desk.settled && (!!desk.work || !!desk.needs);
  const listedWork = useMemo(() => withoutDismissed(desk.work, dismissed), [desk.work, dismissed]);
  const rows = useMemo(
    () => (listed ? needsYou(desk.needs, listedWork).filter((row) => !row.rootId || !doneRoots.has(row.rootId)) : []),
    [listed, desk.needs, listedWork, doneRoots],
  );
  const progress = useMemo(() => (listed ? inProgress(desk.needs, listedWork) : []), [listed, desk.needs, listedWork]);
  const waiting = useMemo(() => (listed ? upNext(desk.needs, listedWork) : []), [listed, desk.needs, listedWork]);
  const live = useMemo(() => (listed ? liveThisWeek(desk.work) : []), [listed, desk.work]);

  // Done runs on into this project's History, as the tab's does with this
  // project picked: read once Your work is shown, and again when Homeroom
  // bot's work moves (the server narrows it to the project).
  const [showings, setShowings] = useState(1);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const moved = () => setShowings((n) => n + 1);
    window.addEventListener('homeroom-bot-work-changed', moved);
    return () => window.removeEventListener('homeroom-bot-work-changed', moved);
  }, []);
  const history = useHistory({
    showing: yours ? showings : 0,
    signedIn,
    projects: [slug],
    kind: historyKind,
    demo: !!demoQs(),
  });

  const dismissNamed = (row: WorkRow) => {
    const threadId = row.threadId;
    const named = row.app?.slug;
    if (!threadId || !named) return;
    setDismissed((had) => new Map([...had, [threadId, row.at]]));
    void postMentionDismiss(named, threadId, demoQs()).then((ok) => {
      if (ok) return;
      setDismissed((had) => {
        if (!had.has(threadId)) return had;
        const next = new Map(had);
        next.delete(threadId);
        return next;
      });
      (window as unknown as { PlatformUI?: { toast?: (text: string) => void } }).PlatformUI?.toast?.(tm('messages:ai.named.dismissFailed'));
    });
  };
  const markedDone = (rootId: number) => {
    setDoneRoots((had) => new Set([...had, rootId]));
    desk.retry();
  };
  // Done's strip says when the search narrows it, and its chip ends the
  // search: the Workshop's own, which the filter bar's Search chip clears.
  const clearQuery = () => {
    (window as unknown as { AppView?: { _dismissKanbanFilter?: (key: string) => void } }).AppView?._dismissKanbanFilter?.('q');
  };

  // A row of the tab's opens beside the list where the board has room, and
  // as its own address otherwise; a private thread is the tab's to show.
  const follow = (href: string | null | undefined, rootId: number | null | undefined) => {
    if (typeof window === 'undefined') return;
    if (rootId) {
      if (openThread && openThread(rootId)) return;
      window.location.hash = botTabAddress({ threadRootId: rootId });
      return;
    }
    const ref = refOfHref(href, slug, entries);
    if (ref && openRef && openRef(ref)) return;
    if (href) window.location.hash = href;
  };
  // The row lit is what is open beside the list: an item's page, or a
  // private thread in the chat there (the tab's own key for it).
  const chat = useMessagesSnapshot().route;
  const chatRoot = chat.embedded && chat.host === WORKSHOP_CHAT_HOST ? chat.threadRootId : null;
  const lit = chatRoot ? `private:${chatRoot}` : litKey(openKey, slug, entries);
  const lines = useAiLines({
    query: yours ? filters.q : '',
    lit,
    ready: read,
    rows,
    owed: owedCount(rows),
    progress,
    waiting,
    live,
    openRow: (row: WorkRow) => follow(row.href, row.rootId),
    openThread: (th: AiThread) => follow(th.href, th.rootId ?? null),
    onDone: markedDone,
    onDismiss: dismissNamed,
    picked: [slug],
    appFor: (s: string) => (s === slug ? app : null),
    history,
    openHistory: (row: HistoryRow) => follow(row.href, row.rootId ?? null),
    historyKind,
  });

  const byKey = new Map(rows.map((row) => [row.key, row]));
  const yourNeeds: YourNeed<Line>[] | null = read ? lines.needLines.map((line) => {
    const row = byKey.get(line.key);
    return {
      key: line.key,
      thread: row && !row.rootId ? threadOfHref(row.href, slug, entries) : null,
      vote: VOTE_KEY.test(line.key),
      line,
    };
  }) : null;
  const groups = groupAll<Line>({ entries, needs: yourNeeds, filtering });

  const loading = !!v.loading;

  // ── One row ────────────────────────────────────────────────────────────
  // Where a board row stands, said as the tab's row ends: what you do (act),
  // where it stands (state), or a tick once it is live.
  const entryEnd = (item: Item<Line>): LineEnd | null => {
    const e = item.entry!;
    const b = e.row.brief!;
    const end = item.end;
    if (end.kind === 'line') return item.line && item.line.end ? { kind: 'act', text: item.line.end.text } : null;
    if (end.kind === 'vote') return { kind: 'act', text: tm('messages:ai.pill.vote') };
    if (end.kind === 'yours') return { kind: 'act', text: tm(yoursPill(end.why)) };
    if (end.kind === 'waits') {
      return {
        kind: 'state',
        text: end.who
          ? t(WAITS[end.why || ''] || 'project:boardList.waits.plain', { who: end.who })
          : t('project:boardList.waits.someone'),
      };
    }
    if (end.kind === 'tick') return { kind: 'tick', text: t('project:boardList.live') };
    const pill = b.pill || e.row.card.pill?.state || null;
    // A change up for approval says where its vote stands, and the viewer's
    // own vote where they have cast one: its pill's own words unless those
    // are the bare tally, which alone ("1 / 3") says too little on a row.
    if (e.col === 'inreview' && b.vote) {
      const specs = voteSpecs(e.row.card);
      const mine = specs ? (votedSide(specs.yes) || votedSide(specs.no)) : null;
      const tally = { yes: b.vote.yes, need: b.vote.need };
      if (mine === 'yes') return { kind: 'state', text: t('project:boardList.vote.saidYes', tally) };
      if (mine === 'no') return { kind: 'state', text: t('project:boardList.vote.saidNo', tally) };
      if (!pill || pill.plainVote) return { kind: 'state', text: t('project:boardList.vote.open', tally) };
      return { kind: 'state', text: pill.label };
    }
    const word = b.tags[0]?.label || pill?.label || '';
    return word ? { kind: 'state', text: word } : null;
  };

  // A board row as the tab's row (../../ai/lists.tsx Row) draws one: this
  // project's tile, its name over the item's code ("PR#40", "R#18"), the
  // title over who, when and what it is for, one tag at its end. It opens
  // beside the list where the board has room, and as its page otherwise.
  // A Needs you row the tab listed keeps what the tab's row carried: the
  // Dismiss of a thread somebody named you in, and its new-messages mark.
  const entryLine = (item: Item<Line>): Line => {
    const e = item.entry!;
    const tab = item.line;
    const b = e.row.brief!;
    const title = e.row.card.title.text;
    const href = openHref(slug, e.row.card);
    const end = entryEnd(item);
    return {
      key: item.key,
      kind: b.kind,
      app,
      glyph: 'code',
      number: Number(b.n) || null,
      title,
      right: end ? end.text : '',
      tooltip: title,
      why: null,
      owe: !!end && end.kind === 'act',
      lit: !!openKey && !!e.ref && `${e.ref.kind}:${e.ref.id}` === openKey,
      open: () => {
        if (e.ref && openRef && openRef(e.ref)) return;
        if (href && typeof window !== 'undefined') window.location.hash = href;
      },
      // One project's list: the row names its number alone, beside its picture.
      project: '',
      ref: b.n ? codeWords(b) : '',
      sub: rowWords(b, { whoFirst: true, code: false }),
      end: end || undefined,
      dismiss: tab?.dismiss ?? null,
      fresh: !!tab?.fresh,
      pic: b.pic || null,
    };
  };
  // A row the tab lists that the board has no row for (a private thread, a
  // thread only the tab's lists reach) is the tab's own line already.
  // Every row of the list is a picture row: a tab's line too, framed.
  const itemLines = (items: readonly Item<Line>[]): Line[] => items.flatMap((item) => (
    item.entry ? [entryLine(item)] : item.line ? [{ ...item.line, pic: item.line.pic ?? null }] : []
  ));

  // ── The sections' names ────────────────────────────────────────────────
  const names = {
    needs: t('project:boardList.group.needs'),
    others: t('project:boardList.group.others'),
    progress: t('project:boardList.group.progress'),
    done: t('project:boardList.group.done'),
  };
  // While the filter bar narrows the board, every match is in sight.
  const first = (n: number) => (filtering ? Infinity : n);
  // While a section is read its card says so, where its line will be.
  const reading = (name: string) => t('project:kanban.column.loading', { column: name });
  // Short facts on one line, joined as the language on screen joins them.
  const facts = (parts: readonly string[]) => parts.filter(Boolean)
    .reduce((first2, second) => (first2 ? t('project:facts.pair', { first: first2, second }) : second), '');

  // ── The head: the tab's own line, over either view ────────────────────
  // New chat opens beside the list where the chat is (the Workshop's
  // `onNewChat`), else the tab's New chat set to this project. A guest has
  // nothing of their own to count and no chat, so no head.
  const openNewChat = () => {
    if (onNewChat && onNewChat()) return;
    if (typeof window !== 'undefined') window.location.hash = botNewAddress({ project: slug });
  };
  const headCard = (ready: boolean, needCount: number, progressCount: number) => (signedIn ? (
    <HeadCard flush>
      <BotHero heading={false} ready={ready} needCount={needCount} progressCount={progressCount} newChat={<NewChatButton onOpen={openNewChat} />} />
    </HeadCard>
  ) : null);

  // ── Your work: the tab's three bands for this project, drawn by the tab ─
  if (yours) {
    return (
      <div id="dev-board-list" className="board-list" data-board-list="yours">
        <div className="ai-lists flex min-w-0 flex-col gap-3">
          {headCard(read, lines.needCount, lines.progressCount)}
          <AiBands
            flush
            lines={lines}
            ready={read}
            failed={desk.settled ? desk.failed : null}
            onRetry={desk.retry}
            query={filters.q}
            onQueryClear={clearQuery}
            history={history}
            historyKind={historyKind}
            onHistoryKind={setHistoryKind}
          />
        </div>
      </div>
    );
  }

  // ── Everyone's: the board's rows, a card a section, what needs you first
  const waitingNeeds = loading || !desk.settled;
  const doneCol = v.cols.find((c) => c.key === 'done') || null;
  const issuesCol = v.cols.find((c) => c.key === 'issues') || null;
  const extras = restOf(v.cols, 'inprogress');
  const needLines = itemLines(groups.needs);
  // In progress: what is being made, then what waits for approval, each row's
  // tag saying which. Only what moves.
  const movingLines = itemLines([...groups.making, ...groups.review]);
  // Waiting on someone: what waits on a person's answer, then what nobody
  // has started, last, each row tagged Not started. Both wait for somebody
  // to move, as the Homeroom bot tab's "Not moving" says of either; its
  // card's line says the two apart ("1 waiting on @jo · 67 not started"),
  // so a long backlog does not bury the few somebody can unblock.
  const answerLines = itemLines(groups.others);
  const notStarted = t('project:boardList.notStarted');
  const backlogLines = itemLines(groups.backlog).map((line): Line => ({
    ...line, right: notStarted, owe: false, end: { kind: 'state', text: notStarted },
  }));
  const othersLines = [...answerLines, ...backlogLines];
  const doneLines = itemLines(groups.done);
  const issuesFoot = issuesCol && issuesCol.footer ? <div className="board-list-foot"><FooterView f={issuesCol.footer} /></div> : null;
  const doneFoot = doneCol && doneCol.footer ? <div className="board-list-foot"><FooterView f={doneCol.footer} /></div> : null;

  // Each card's one line: what it is made of, or why it is empty.
  const tally = needsTally(groups.needs);
  const needsLine = needLines.length ? facts([
    tally.votes ? t('project:boardList.card.needs.votes', { count: tally.votes }) : '',
    tally.plans ? t('project:boardList.card.needs.plans', { count: tally.plans }) : '',
    tally.replies ? t('project:boardList.card.needs.replies', { count: tally.replies }) : '',
    tally.other ? t('project:boardList.card.needs.other', { count: tally.other }) : '',
  ]) : t(filtering ? 'project:boardList.card.filtered' : 'project:boardList.card.needs.none');
  const who = waitsOn(groups.others);
  const othersLine = othersLines.length ? facts([
    answerLines.length
      ? (who ? t('project:boardList.card.others.on', { count: answerLines.length, who }) : t('project:boardList.card.others.answer', { count: answerLines.length }))
      : '',
    backlogLines.length ? t('project:boardList.waiting.notStarted', { count: backlogLines.length }) : '',
  ]) : t(filtering ? 'project:boardList.card.filtered' : 'project:boardList.card.others.none');
  const progressLine = movingLines.length ? facts([
    groups.making.length ? t('project:boardList.card.progress.making', { count: groups.making.length }) : '',
    groups.review.length ? t('project:boardList.card.progress.review', { count: groups.review.length }) : '',
  ]) : t(filtering ? 'project:boardList.card.filtered' : 'project:boardList.card.progress.none');
  // Done's number is what went live this week (the Workshop's own count,
  // AppView's dashboard), its rows everything done, newest first; while the
  // filter bar narrows the list, what matches.
  const total = doneCol ? doneCol.count : doneLines.length;
  const week = dashboard ? Math.max(0, Number(dashboard.shippedWeek) || 0) : null;
  const doneCount = filtering ? doneLines.length : week ?? total;
  const doneLine = filtering
    ? (doneLines.length ? t('project:boardList.card.done.live', { count: doneLines.length }) : t('project:boardList.card.filtered'))
    : !total ? tm('messages:ai.history.empty')
      : week == null ? t('project:boardList.card.done.live', { count: total })
        : week ? t('project:boardList.card.done.week', { count: week })
          : t('project:boardList.card.done.quiet', { count: total });

  // A card's rows open and shut with it; while the filter bar narrows the
  // list, every card with a match is open.
  const toggle = (key: CardKey) => (next: boolean) => setCardOpen(key, next);
  return (
    <div id="dev-board-list" className="board-list" data-board-list="all">
      <div className="ai-lists flex min-w-0 flex-col gap-3">
        {headCard(!loading && desk.settled, needLines.length, movingLines.length)}
        <ListCard
          id="needs"
          list="work"
          name={names.needs}
          icon={<UserIcon />}
          count={waitingNeeds ? null : needLines.length}
          line={waitingNeeds ? reading(names.needs) : needsLine}
          owe
          peeks={needLines}
          open={opened.needs}
          some={needLines.length > 0}
          held={filtering}
          onToggle={toggle('needs')}
        >
          <BandRows lines={needLines} first={first(BAND_FIRST.needs)} />
        </ListCard>

        <ListCard
          id="others"
          list="others"
          name={names.others}
          icon={<UserGroupIcon />}
          count={loading ? null : othersLines.length}
          line={loading ? reading(names.others) : othersLine}
          peeks={othersLines}
          open={opened.others}
          some={othersLines.length > 0 || !!issuesFoot}
          held={filtering}
          onToggle={toggle('others')}
        >
          {othersLines.length ? <BandRows lines={othersLines} first={first(BAND_FIRST.busy)} /> : null}
          {issuesFoot}
        </ListCard>

        <ListCard
          id="progress"
          list="busy"
          name={names.progress}
          icon={<ClockIcon />}
          count={loading ? null : movingLines.length}
          line={loading ? reading(names.progress) : progressLine}
          peeks={movingLines}
          open={opened.progress}
          some={movingLines.length > 0 || extras.length > 0}
          held={filtering}
          onToggle={toggle('progress')}
        >
          {movingLines.length ? <BandRows lines={movingLines} first={first(BAND_FIRST.busy)} /> : null}
          {extras.map((row) => <div key={row.key} className="board-list-extra"><ListRowView row={row} /></div>)}
        </ListCard>

        <ListCard
          id="done"
          list="done"
          name={names.done}
          icon={<CheckIcon strokeWidth="2.25" />}
          count={loading || doneCol?.pending ? null : doneCount}
          line={loading || doneCol?.pending ? reading(names.done) : doneLine}
          peeks={doneLines}
          open={opened.done}
          some={doneLines.length > 0 || !!doneFoot}
          held={filtering}
          onToggle={toggle('done')}
        >
          {doneCol && doneCol.status ? <p className="board-list-status" title={doneCol.status.title}>{doneCol.status.text}</p> : null}
          {doneLines.length ? <BandRows lines={doneLines} first={first(BAND_FIRST.done)} /> : null}
          {doneFoot}
        </ListCard>
      </div>
    </div>
  );
}

/** The item a page address names, as the Workshop's panel opens one: by its number for a request or a decision, by the change's own id for a change. */
export function refOfHref(href: string | null | undefined, slug: string, entries: readonly Entry[]): TopicRef | null {
  const match = /^#?\/?app\/([^/?#]+)\/dev\/(issues|changes|governance)\/(\d{1,10})/.exec(String(href || ''));
  if (!match) return null;
  let named = match[1];
  try { named = decodeURIComponent(named); } catch { /* as written */ }
  if (named !== slug) return null;
  const n = Number(match[3]);
  if (match[2] === 'issues') return { kind: 'issue', id: n };
  if (match[2] === 'governance') return { kind: 'gov', id: n };
  const found = entries.find((e) => {
    const b = e.row.brief!;
    return b.kind !== 'request' && b.kind !== 'vote' && Number(b.n) === n && !!e.ref && e.ref.kind === 'proposal';
  });
  return found ? found.ref : null;
}

/** The tab's own key for the page open beside the list (../../ai/column.ts columnKey), so its row is lit. */
export function litKey(openKey: string | null, slug: string, entries: readonly Entry[]): string | null {
  const match = /^(issue|proposal|gov):(\d+)$/.exec(String(openKey || ''));
  if (!match) return null;
  const id = Number(match[2]);
  const app = `app/${slug}/dev`;
  if (match[1] === 'issue') return `page:${app}/issues/${id}`;
  if (match[1] === 'gov') return `page:${app}/governance/${id}`;
  const entry = entries.find((e) => !!e.ref && e.ref.kind === 'proposal' && e.ref.id === id);
  const n = entry ? Number(entry.row.brief!.n) : 0;
  // A change made for a request is its request's thread, and that is the row the tab lists.
  const linked = entry ? entry.row.brief!.linked : [];
  if (linked.length) return `page:${app}/issues/${linked[0]}`;
  return n ? `page:${app}/changes/${n}` : null;
}
