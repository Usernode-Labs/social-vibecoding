/**
 * ALL WORKSHOP THREADS, COUNTED (1 Dec 2026). The Communities page's card of
 * that name (../communities/all-cards.tsx) says how many threads the page
 * lists and what they are made of, so its numbers have to be the page's own.
 * Both read the same two lists (GET /api/ai/work and GET
 * /api/workshop/needs-feed?in=threads, ./index.tsx), split them with the
 * same model (./model.ts needsYou, inProgress, upNext, liveThisWeek), and
 * place every open row by the one set of rules
 * (../dev-board/list/task-model.ts cardOf, runningOf) off the facts the
 * page's own rows carry (./lines.ts needTask, ./model.ts threadTask). So a
 * row the page puts in Needs you is counted as needing you here, and one it
 * calls running is running here.
 *
 *   total    every open row (Needs you, Waiting on someone, In progress)
 *            and Done's this week: what the page's cards hold, as numbers
 *   needs    Needs you's number
 *   running  In progress's running rows (runningOf)
 *   waiting  Waiting on someone's rows and In progress's waiting ones: in
 *            the pipeline, with nothing running on them now
 *   done     Done's this week (the page's Done card's number)
 *
 * The four parts add up to the total, so the card's bar is the whole of it.
 * What the page holds only for a visit (a row dismissed or marked done a
 * moment ago) is read again from the server here.
 *
 * Pure; no React, no catalog.
 */

import {
  inProgress, liveThisWeek, needsYou, threadTask, upNext,
  type AiWork, type NeedItem,
} from './model';
import { needKindOf, needTask, threadKind, type Glyph } from './lines';
import { cardOf, glyphOf, runningOf, type RowPicture, type TaskFacts } from '../dev-board/list/task-model';

/** What a shut card's deck needs of a row (../dev-board/list/list-card.tsx Peek). */
export interface PeekFace {
  key: string;
  pic?: RowPicture | null;
  glyph: Glyph;
}

export interface ThreadsTally {
  total: number;
  needs: number;
  running: number;
  waiting: number;
  done: number;
  /** The rows in the page's order of cards (Needs you, then the rest, then Done), for the deck. */
  faces: PeekFace[];
}

/** Pure: the page's lists, counted as its cards count them (above). */
export function threadsTally(work: AiWork | null, needs: NeedItem[] | null, now: number = Date.now()): ThreadsTally {
  const asks = needsYou(needs, work);
  // A merged change whose release failed is Done's (./lines.ts failedShown), not open.
  const open = [...inProgress(needs, work), ...upNext(needs, work)].filter((th) => th.releaseFailed !== true);
  const live = liveThisWeek(work, now);
  const rows: { task: TaskFacts; face: PeekFace }[] = [
    ...asks.map((row) => {
      const task = needTask(row);
      return { task, face: { key: row.key, pic: row.rootId ? null : row.pic ?? null, glyph: glyphOf(task, needKindOf(row)) } };
    }),
    ...open.map((th) => {
      const task = threadTask(th);
      return { task, face: { key: String(th.threadId), pic: th.pic ?? null, glyph: glyphOf(task, threadKind(th)) } };
    }),
  ];
  let needCount = 0;
  let running = 0;
  let waiting = 0;
  const first: PeekFace[] = [];
  const rest: PeekFace[] = [];
  for (const { task, face } of rows) {
    const card = cardOf(task);
    if (card === 'done') continue;
    if (card === 'needs') { needCount += 1; first.push(face); }
    else if (card === 'progress' && runningOf(task)) { running += 1; rest.push(face); }
    else { waiting += 1; rest.push(face); }
  }
  const doneFaces: PeekFace[] = live.map((th) => ({
    key: `live:${th.threadId || th.rootId}`,
    pic: th.kind === 'private' ? null : th.pic ?? null,
    glyph: glyphOf({ stage: 'done' }, threadKind(th)),
  }));
  const done = live.length;
  return {
    total: needCount + running + waiting + done,
    needs: needCount,
    running,
    waiting,
    done,
    faces: [...first, ...rest, ...doneFaces],
  };
}

/**
 * The two reads the page's lists are made of (./index.tsx), by one spelling
 * of their addresses, so the card and the page cannot read different lists.
 * `demo` is a staging demo's `?demo=1`.
 */
export function threadListPaths(demo: boolean): { work: string; needs: string } {
  return {
    work: `/api/ai/work${demo ? '?demo=1' : ''}`,
    needs: `/api/workshop/needs-feed?in=threads${demo ? '&demo=1' : ''}`,
  };
}


export interface NeedsTally {
  count: number;
  /** Each item as the one set of rules reads it, for its card's facts (factsOf 'needs'). */
  facts: TaskFacts[];
  faces: PeekFace[];
}

/**
 * Pure: the Needs you page's feed (GET /api/workshop/needs-feed, the page
 * `#needs`, ../workshop/index.tsx), counted as this page counts a row of
 * that feed: by the row it makes of it (./model.ts needsYou) and what that
 * row asks for (./lines.ts needTask), so a vote is a vote in both places.
 */
export function needsTally(feed: NeedItem[] | null): NeedsTally {
  const rows = needsYou(feed, null);
  const facts = rows.map((row) => needTask(row));
  return {
    count: rows.length,
    facts,
    faces: rows.map((row, i) => ({ key: row.key, pic: row.pic ?? null, glyph: glyphOf(facts[i], needKindOf(row)) })),
  };
}
