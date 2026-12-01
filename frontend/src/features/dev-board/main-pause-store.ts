/**
 * The Dev board's "merges are paused" banner, as a view model.
 *
 * services/main-watch.js runs the repo's unit suite on every merge commit;
 * a confirmed red pauses the app's merges until a fix lands or an admin
 * resumes them. That is the APP's state, and for one afternoon it lived only
 * inside each card's collapsed requirements ledger while the cards' pills
 * kept reading "Passed, merging shortly". The banner is one sentence at the
 * top of the card list, for everyone.
 *
 * It says where the FIX stands rather than which test failed (the test is
 * the fix request's title, services/main-red-fix.js): Homeroom bot files
 * "Main is failing: <test>" on a confirmed red and puts it at the front of
 * its queue, so the useful thing to say is how far that request has got and
 * where to follow it. The step is read off the request's stored work state
 * on the server (main-watch.js fixOf), so the banner and the request's own
 * page never disagree:
 *
 *   planning / building / checking   "Homeroom bot is fixing it." + working tag
 *   vote                             "Homeroom bot's fix is ready." + votes
 *   merged                           "The fix is in. Checking main again…"
 *   stuck                            "Homeroom bot couldn't fix it on its own."
 *   none (no request filed)          "Homeroom bot is looking into it."
 *
 * A first red being re-run (`confirming`) shows no banner at all: the re-run
 * settles it in minutes, and most first reds are flakes it clears.
 *
 * Published by `AppView._renderMainPauseNotice` from the promoted list's
 * `mainCheck` block (routes/votes.js), the same load that feeds the locked
 * banner beside it.
 */

import { t } from '../../lib/i18n/runtime';
import { createStore } from '../../lib/plain-store.js';
import type { TagState } from '@/components/ui/state-tag';

export type MainFixStep = 'none' | 'planning' | 'building' | 'checking' | 'vote' | 'merged' | 'stuck';

export interface MainPauseState {
  /** The app's merges are paused by a red main. */
  paused: boolean;
  /** The red is a first failure being re-run once before it counts. */
  confirming: boolean;
  /** Where the fix request stands ('none': no request was filed). */
  step: MainFixStep;
  /** When the request reached its stage (ISO), for the build's minutes. */
  since: string | null;
  /** The fix's votes while it is up for one: yes so far, and how many it needs. */
  votesYes: number | null;
  votesRequired: number | null;
  /** The viewer can still vote on the fix. */
  voteOwed: boolean;
  /** The fix request's page (its thread: plan, change, tests, vote). */
  requestHref: string | null;
  /** The fix change's page, where its vote is. */
  voteHref: string | null;
  /** The viewer may resume merges (full admin, not read-only). */
  canResume: boolean;
  /** The app the banner is about, for the resume call. */
  slug: string | null;
}

export const mainPauseStore = createStore<MainPauseState>({
  paused: false,
  confirming: false,
  step: 'none',
  since: null,
  votesYes: null,
  votesRequired: null,
  voteOwed: false,
  requestHref: null,
  voteHref: null,
  canResume: false,
  slug: null,
});

/** Whether the banner shows: a confirmed pause, never the re-run before it. */
export function mainPauseShown(s: Pick<MainPauseState, 'paused' | 'confirming'>): boolean {
  return !!s.paused && !s.confirming;
}

/** The banner's sentence — one spelling, for the frame and its tests. */
export function mainPauseText(s: Pick<MainPauseState, 'step'>): string {
  // Each sentence is a whole message. The component that shows it
  // subscribes (useMessages in ./board-frame.tsx).
  switch (s.step) {
    case 'planning':
    case 'building':
    case 'checking':
      return t('project:pause.fix.working');
    case 'vote':
      return t('project:pause.fix.ready');
    case 'merged':
      return t('project:pause.fix.merged');
    case 'stuck':
      return t('project:pause.fix.stuck');
    default:
      return t('project:pause.fix.looking');
  }
}

/** Whole minutes since `since`, at least one; null when it cannot be read. */
export function minutesSince(since: string | null, now: number = Date.now()): number | null {
  const at = since ? Date.parse(since) : NaN;
  if (!Number.isFinite(at)) return null;
  return Math.max(1, Math.floor((now - at) / 60000));
}

/** The fix's stage as one StateTag, or null when the step has none. */
export function mainPauseTag(
  s: Pick<MainPauseState, 'step' | 'since' | 'votesYes' | 'votesRequired'>,
  now: number = Date.now(),
): { state: TagState; text: string } | null {
  switch (s.step) {
    case 'planning':
      return { state: 'working', text: t('project:pause.tag.planning') };
    case 'building': {
      const minutes = minutesSince(s.since, now);
      return {
        state: 'working',
        text: minutes == null
          ? t('project:pause.tag.building')
          : t('project:pause.tag.buildingFor', { minutes }),
      };
    }
    case 'checking':
      return { state: 'working', text: t('project:pause.tag.checking') };
    case 'vote':
      return {
        state: 'plain',
        text: s.votesYes != null && s.votesRequired != null
          ? t('project:pause.tag.voteCount', { yes: s.votesYes, required: s.votesRequired })
          : t('project:pause.tag.vote'),
      };
    case 'merged':
      return { state: 'working', text: t('project:pause.tag.checkingMain') };
    default:
      return null;
  }
}

/** The banner's one door, or null: where to follow, vote on or look at the fix. */
export function mainPauseAction(
  s: Pick<MainPauseState, 'step' | 'voteOwed' | 'requestHref' | 'voteHref'>,
): { kind: 'follow' | 'vote' | 'look'; href: string; text: string } | null {
  if (s.step === 'none' || s.step === 'merged') return null;
  if (s.step === 'vote' && s.voteOwed && s.voteHref) {
    return { kind: 'vote', href: s.voteHref, text: t('project:pause.action.vote') };
  }
  if (!s.requestHref) return null;
  if (s.step === 'stuck') return { kind: 'look', href: s.requestHref, text: t('project:pause.action.look') };
  return { kind: 'follow', href: s.requestHref, text: t('project:pause.action.follow') };
}
