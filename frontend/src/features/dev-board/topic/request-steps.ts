/**
 * A REQUEST'S FIVE STEPS IN ITS HEAD (8 Dec 2026). A private thread with
 * Homeroom bot draws how far each change has come as five bars, Ask · Plan ·
 * Build · Vote · Live (../../messages/thread-changes.tsx StepLine). A
 * request's page is the public thread of the same work, and its head card now
 * draws the same line under its title (./request-head.tsx RequestBar), so a
 * reader sees where it stands at a glance, as the private thread's reader
 * does.
 *
 * Pure: the step is read off the request's stored standing, as the private
 * thread reads its own (src/services/private-thread-changes.js `standOf`),
 * by the same stage table (work-stages.json `step`). A change in the thread
 * that has since merged is newer than any stored row (lib/work-state.ts, THE
 * RULE), so it says Live whatever the row says. A request closed with nothing
 * live has no line: it went no further, and its pill says how it ended.
 */

import type { WorkState } from '../../../lib/work-state';
import type { ChangeStep } from '../../messages/thread-changes';
import type { ChangePhase } from './card-model';

export interface RequestSteps {
  /** The step it is at now. */
  step: ChangeStep;
  /** Everything is live: every bar is done, and green. */
  live: boolean;
  /** Under way at its step: being built or checked, or going live. */
  busy: boolean;
}

interface ChangeFact {
  state?: 'underway' | 'review' | 'merged' | null;
  /** Null from the merge until the rollout ends; absent reads as live. */
  liveAt?: string | null;
}

/** Pure: where a request stands among the five steps, or null for no line. */
export function requestSteps({ standing, changes, closed }: {
  standing: Pick<WorkState, 'stage'> | null | undefined;
  changes: readonly ChangeFact[];
  closed: boolean;
}): RequestSteps | null {
  // A merged change speaks for the request once nothing else in its thread is
  // still going: a second change under way after the first went live is the
  // standing's to say.
  const going = changes.some((change) => change.state === 'underway' || change.state === 'review');
  const merged = going ? [] : changes.filter((change) => change.state === 'merged');
  const stage = standing?.stage || null;
  if (stage === 'live') return { step: 'live', live: true, busy: false };
  if (merged.some((change) => change.liveAt !== null)) return { step: 'live', live: true, busy: false };
  if (stage === 'going_live' || merged.length) return { step: 'live', live: false, busy: true };
  if (closed || stage === 'closed') return null;
  switch (stage) {
    case 'up_for_vote': return { step: 'vote', live: false, busy: false };
    case 'building':
    case 'checking': return { step: 'build', live: false, busy: stage === 'checking' };
    case 'stopped': return { step: changes.length ? 'build' : 'plan', live: false, busy: false };
    case 'waiting_for_you':
    case 'reading':
    case 'planning': return { step: 'plan', live: false, busy: false };
    default: break;
  }
  // An older server sent no standing: the changes say how far it came.
  if (changes.some((change) => change.state === 'review')) return { step: 'vote', live: false, busy: false };
  if (changes.some((change) => change.state === 'underway')) return { step: 'build', live: false, busy: false };
  return { step: 'plan', live: false, busy: false };
}

/**
 * A CHANGE'S OWN PAGE DRAWS THE SAME LINE (10 Dec 2026). A change with no
 * request keeps a page of its own (./change-head.tsx ChangeBar), and its
 * head said where it stands only in its pill: the reader of a request's page
 * saw five bars, the reader of a change's none. Its head card draws them
 * too.
 *
 * Pure: the step is read off the one phase the change is in (./card-model.ts
 * `changePhase`), the same fact its foot is drawn from. A change is built
 * already, so it is never before Build: being tested or failed is Build,
 * waiting on votes or approved is Vote, merging or stalled on its way out is
 * Live, and live is every step done. One that was closed has no line.
 */
export function changeSteps(phase: ChangePhase): RequestSteps | null {
  switch (phase) {
    case 'live': return { step: 'live', live: true, busy: false };
    case 'going': return { step: 'live', live: false, busy: true };
    case 'stuck': return { step: 'live', live: false, busy: false };
    case 'vote':
    case 'approved': return { step: 'vote', live: false, busy: false };
    case 'testing': return { step: 'build', live: false, busy: true };
    case 'failed': return { step: 'build', live: false, busy: false };
    default: return null;
  }
}
