/**
 * ALL WORKSHOP THREADS, COUNTED (1 Dec 2026). The Communities page's card of
 * that name (../communities/all-cards.tsx) says how many threads the page
 * lists and what they are made of, so its numbers have to be the page's own.
 * Both read the same two lists (GET /api/ai/work and GET
 * /api/workshop/needs-feed, ./index.tsx), split them with the same model
 * (./model.ts needsYou, inProgress, upNext, liveThisWeek), and place every
 * open row by the one set of rules (../dev-board/list/task-model.ts cardOf)
 * off the facts the page's own rows carry (./lines.ts needTask, ./model.ts
 * threadTask). So a row the page puts in Needs you is counted as needing you
 * here, and the cards agree with the pages by construction.
 *
 *   total    every open row (Needs you, Waiting on someone, In progress)
 *            and Done's this week: what the page's cards hold, as numbers
 *   needs    Needs you's number
 *   others   Waiting on someone's number
 *   progress In progress's number
 *   done     Done's this week (the page's Done card's number)
 *
 * The four parts add up to the total, so the card's bar is the whole of it.
 * What the page holds only for a visit (a row dismissed or marked done a
 * moment ago) is read again from the server here.
 *
 * 10 Dec 2026 (the twin cards): the cards draw no deck any more, so neither
 * count keeps its rows' pictures.
 *
 * Pure; no React, no catalog.
 */

import {
  inProgress, liveThisWeek, needsYou, threadTask, upNext,
  type AiThread, type AiWork, type NeedItem, type WorkRow,
} from './model';
import { needTask, type Glyph } from './lines';
import { cardOf, type RowPicture, type TaskFacts } from '../dev-board/list/task-model';

/** What a shut card's deck needs of a row (../dev-board/list/list-card.tsx Peek). */
export interface PeekFace {
  key: string;
  pic?: RowPicture | null;
  glyph: Glyph;
}

export interface ThreadsTally {
  total: number;
  needs: number;
  others: number;
  progress: number;
  done: number;
}

/** The shared Needs you list: the task-list rows and the open threads its Needs you band holds. */
export interface NeedsBand {
  rows: WorkRow[];
  threads: AiThread[];
}

/**
 * Pure: the one Needs you set every surface counts and lists. `rows` are
 * Needs you's own rows (the feed, Homeroom bot's hand-backs, @ mentions and
 * private threads with a plan to answer) that the one set of rules puts in
 * Needs you; `threads` are the open In progress or Waiting threads it puts
 * there too. A thread the feed already lists is dropped by the model's own
 * dedupe. It is the set the Needs you page has cards for
 * (src/services/needs-cards.js, 26 Dec 2026).
 */
export function needsBand(needs: NeedItem[] | null, work: AiWork | null): NeedsBand {
  const rows = needsYou(needs, work).filter((row) => cardOf(needTask(row)) === 'needs');
  // A merged change whose release failed is Done's (./lines.ts failedShown), not open.
  const open = [...inProgress(needs, work), ...upNext(needs, work)].filter((th) => th.releaseFailed !== true);
  const threads = open.filter((th) => cardOf(threadTask(th)) === 'needs');
  return { rows, threads };
}

/** Pure: the page's lists, counted as its cards count them (above). */
export function threadsTally(work: AiWork | null, needs: NeedItem[] | null, now: number = Date.now()): ThreadsTally {
  const band = needsBand(needs, work);
  // A merged change whose release failed is Done's (./lines.ts failedShown), not open.
  const open = [...inProgress(needs, work), ...upNext(needs, work)].filter((th) => th.releaseFailed !== true);
  const tasks: TaskFacts[] = [...needsYou(needs, work).map((row) => needTask(row)), ...open.map((th) => threadTask(th))];
  let others = 0;
  let progress = 0;
  for (const task of tasks) {
    const card = cardOf(task);
    if (card === 'others') others += 1;
    else if (card === 'progress') progress += 1;
  }
  const needCount = band.rows.length + band.threads.length;
  const done = liveThisWeek(work, now).length;
  return { total: needCount + others + progress + done, needs: needCount, others, progress, done };
}

/**
 * The two reads the page's lists are made of (./index.tsx), by one spelling
 * of their addresses, so the card and the page cannot read different lists.
 * `demo` is a staging demo's `?demo=1`.
 */
export function threadListPaths(demo: boolean): { work: string; needs: string } {
  return {
    work: `/api/ai/work${demo ? '?demo=1' : ''}`,
    needs: `/api/workshop/needs-feed${demo ? '?demo=1' : ''}`,
  };
}

/**
 * The Needs you card's number and what it is made of, by the kinds the task
 * rules tell apart (10 Dec 2026, the twin cards):
 *
 *   votes    a vote on a change (an approval and your own change's fix
 *            among them), a pick between versions, a group decision: what
 *            the one set of rules calls a vote (task-model.ts askOfKey)
 *   answers  Homeroom bot's questions and a request waiting on your answer
 *   act      everything else waiting on you to act on (a setup hand-back,
 *            a plan, an @ mention, your own change waiting on a fix), so
 *            the parts add up
 *
 * The parts add up to `count`, which equals threadsTally(...).needs, so the
 * card's bar and the All workshop threads card say the same number.
 */
export interface NeedsTally {
  count: number;
  votes: number;
  answers: number;
  act: number;
}

/**
 * Pure: the shared Needs you list (GET /api/ai/work and GET
 * /api/workshop/needs-feed, the page #needs, ../workshop/index.tsx),
 * counted by the same band as the task lists: by the row each item makes
 * (./model.ts needsYou, needsBand) and what that row asks for (./lines.ts
 * needTask, ./model.ts threadTask), so a vote is a vote in both places.
 */
export function needsTally(feed: NeedItem[] | null, work: AiWork | null = null): NeedsTally {
  const band = needsBand(feed, work);
  const tasks = [...band.rows.map((row) => needTask(row)), ...band.threads.map((th) => threadTask(th))];
  const votes = tasks.filter((f) => f.asks === 'vote').length;
  const answers = tasks.filter((f) => f.asks !== 'vote' && f.waitsFor === 'question').length;
  return { count: tasks.length, votes, answers, act: tasks.length - votes - answers };
}
