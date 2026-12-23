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
 * here, and one it calls in progress is in progress here.
 *
 *   total     every open row (Needs you, Waiting on someone, In progress)
 *             and Done's this week: what the page's cards hold, as numbers
 *   needs     Needs you's number (the shared Needs you list)
 *   waiting   Waiting on someone's rows (cardOf 'others')
 *   progress  In progress's rows (cardOf 'progress')
 *   done      Done's this week (the page's Done card's number)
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
  type AiWork, type NeedItem, type WorkRow,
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
  waiting: number;
  progress: number;
  done: number;
}

/**
 * Pure: the shared Needs you list: the rows needsYou makes of both reads,
 * kept to those the one set of rules places in its Needs you card. The
 * Communities Needs you card, the Needs you page and All workshop threads all
 * count this same set, so a row is in Needs you on all three or none.
 */
export function sharedNeeds(feed: NeedItem[] | null, work: AiWork | null): WorkRow[] {
  return needsYou(feed, work).filter((row) => cardOf(needTask(row)) === 'needs');
}

/** Pure: the page's lists, counted as its cards count them (above). */
export function threadsTally(work: AiWork | null, needs: NeedItem[] | null, now: number = Date.now()): ThreadsTally {
  // A merged change whose release failed is Done's (./lines.ts failedShown), not open.
  const open = [...inProgress(needs, work), ...upNext(needs, work)].filter((th) => th.releaseFailed !== true);
  const tasks: TaskFacts[] = [...needsYou(needs, work).map((row) => needTask(row)), ...open.map((th) => threadTask(th))];
  let needCount = 0;
  let waiting = 0;
  let progress = 0;
  for (const task of tasks) {
    const card = cardOf(task);
    if (card === 'done') continue;
    if (card === 'needs') needCount += 1;
    else if (card === 'others') waiting += 1;
    else progress += 1;
  }
  const done = liveThisWeek(work, now).length;
  return { total: needCount + waiting + progress + done, needs: needCount, waiting, progress, done };
}

/**
 * The two reads the page's lists are made of (./index.tsx), by one spelling
 * of their addresses, so the card and the page cannot read different lists.
 * The global surfaces read the all-decisions feed, never `?in=threads`.
 * `demo` is a staging demo's `?demo=1`.
 */
export function threadListPaths(demo: boolean): { work: string; needs: string } {
  return {
    work: `/api/ai/work${demo ? '?demo=1' : ''}`,
    needs: `/api/workshop/needs-feed${demo ? '?demo=1' : ''}`,
  };
}

/**
 * The Needs you card's number and what it is made of, from the shared Needs
 * you list (sharedNeeds):
 *
 *   votes    a vote on a change (an approval and your own change's fix
 *            among them), a pick between versions, a group decision: what
 *            the one set of rules calls a vote (task-model.ts askOfKey)
 *   answers  Homeroom bot's questions, waiting on your answer
 *   other    everything else waiting on you to act, so the parts add up
 *
 * The parts add up to `count`, so the card's bar is the whole of it.
 */
export interface NeedsTally {
  count: number;
  votes: number;
  answers: number;
  other: number;
}

/**
 * Pure: the shared Needs you list counted as the page counts its rows: by
 * the row needsYou makes of them (./model.ts) and what that row asks for
 * (./lines.ts needTask), so a vote is a vote in both places and the three
 * surfaces show one number.
 */
export function needsTally(feed: NeedItem[] | null, work: AiWork | null = null): NeedsTally {
  const rows = sharedNeeds(feed, work);
  const votes = rows.filter((row) => /^need:(proposal|governance|ballot):/.test(row.key)).length;
  const answers = rows.filter((row) => /^need:question:/.test(row.key)).length;
  return { count: rows.length, votes, answers, other: rows.length - votes - answers };
}
