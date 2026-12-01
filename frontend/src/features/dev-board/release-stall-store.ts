/**
 * The Dev board's "merged but not released" banner, as a view model.
 *
 * The platform's own merges do not deploy from the platform: routes/votes.js
 * merges the PR, and the repository's Actions workflow, a Helm release, Argo
 * CD and a rollout do the rest, outside anything this process runs. When one
 * of those fails, the proposal reads "merged" here while production serves
 * the previous commit — #2589 did for half an hour, because one registry
 * connection dropped during the image build, and nobody was told.
 * services/release-watch.js notices the gap (main ahead of the running build
 * past a release's normal time) and records what it found; this banner is
 * where the board says so, in one sentence above the cards, with the run on
 * GitHub to click through to when there is one.
 *
 * Published by `AppView._renderReleaseStallNotice` from the promoted list's
 * `releaseStall` block (routes/votes.js), the same load that feeds the
 * merges-paused banner beside it.
 */

import { t } from '../../lib/i18n/runtime';
import { createStore } from '../../lib/plain-store.js';

export type ReleaseStallKind = 'workflow_failed' | 'workflow_running' | 'rollout_missing' | 'unknown';

/**
 * Where the stall stands (services/release-watch.js phaseOf): the one
 * automatic retry, Homeroom bot's request, whether anything that ships waits.
 */
export type ReleaseStallPhase = 'invisible' | 'retrying' | 'slow' | 'failed_twice' | 'failed' | 'stuck' | 'unknown';

export interface ReleaseStallState {
  /** A merged commit has not become the running release. */
  stalled: boolean;
  /** What the watch found — see services/release-watch.js. */
  kind: ReleaseStallKind | null;
  /** The merged commit, abbreviated. */
  sha: string | null;
  /** The PR that merged it, when the squash subject named one. */
  prNumber: number | null;
  /** The build that is serving instead, abbreviated. */
  running: string | null;
  /** The workflow run on GitHub, when one was found (https://github.com/… only). */
  runUrl: string | null;
  /** 1 Dec 2026: where it stands (above); null from an older server, read off `kind`. */
  phase?: ReleaseStallPhase | null;
  /** Who is looking: an admin hears every phase, a member only that an update is not live. */
  viewer?: 'admin' | 'member';
  /** When the commit merged (ISO), for how long its release has taken. */
  since?: string | null;
  /** Homeroom bot's request about it, and the project it is on. */
  requestNumber?: number | null;
  slug?: string | null;
  /** A full admin, and a run there is to re-run: Re-run release. */
  canRerun?: boolean;
}

export const releaseStallStore = createStore<ReleaseStallState>({
  stalled: false, kind: null, sha: null, prNumber: null, running: null, runUrl: null,
});

/** The phase an older server's record stands in, off its kind alone. */
const PHASE_OF_KIND: Record<ReleaseStallKind, ReleaseStallPhase> = {
  workflow_failed: 'failed', workflow_running: 'slow', rollout_missing: 'stuck', unknown: 'unknown',
};

/** The phases members are told of: past the retry, or stuck where a retry does not reach. */
const MEMBERS_TOLD: ReadonlySet<ReleaseStallPhase> = new Set(['failed_twice', 'failed', 'stuck', 'unknown']);

/**
 * The banner's words for each phase an admin sees: `[naming its PR, naming
 * its commit]`. A quiet line while it is handled (retrying, slow, nothing
 * visible waiting); amber once Homeroom bot is asked.
 */
const ADMIN_TEXT: Record<ReleaseStallPhase, [string, string]> = {
  retrying: ['project:releaseStall.admin.retrying.pr', 'project:releaseStall.admin.retrying.commit'],
  slow: ['project:releaseStall.admin.slow.pr', 'project:releaseStall.admin.slow.commit'],
  failed_twice: ['project:releaseStall.admin.failedTwice.pr', 'project:releaseStall.admin.failedTwice.commit'],
  failed: ['project:releaseStall.admin.failed.pr', 'project:releaseStall.admin.failed.commit'],
  stuck: ['project:releaseStall.admin.stuck.pr', 'project:releaseStall.admin.stuck.commit'],
  unknown: ['project:releaseStall.admin.unknown.pr', 'project:releaseStall.admin.unknown.commit'],
  invisible: ['project:releaseStall.admin.invisible.pr', 'project:releaseStall.admin.invisible.commit'],
};
const QUIET: ReadonlySet<ReleaseStallPhase> = new Set(['retrying', 'slow', 'invisible']);

/** What the banner draws, or null for nothing at all. */
export interface ReleaseStallView {
  phase: ReleaseStallPhase;
  /** `quiet`: one grey line; `notice`: amber, somebody is on it. */
  tone: 'quiet' | 'notice';
  text: string;
  /** The longer account, for its title: the commit, why, what is running. Admins only. */
  detail: string | null;
  /** A tag after the words; `work` turns. */
  tag: { text: string; work: boolean } | null;
  /** Follow it: Homeroom bot's request's page. */
  followHref: string | null;
  /** Re-run release: as a button (`button`), quietly as a link (`quiet`), or not at all. */
  rerun: 'button' | 'quiet' | null;
  runUrl: string | null;
}

/** Pure: whole minutes since `since`, at least 1; null when it cannot be read. */
export function stallMinutes(since: string | null | undefined, now: number): number | null {
  const at = Date.parse(String(since || ''));
  if (!Number.isFinite(at)) return null;
  return Math.max(1, Math.round((now - at) / 60000));
}

/**
 * Pure: the banner for whoever is looking (the approved design, 1 Dec 2026).
 *
 *   members   nothing while it is retrying or slow, nor when nothing that
 *             ships is waiting; past the retry, or stuck: "Homeroom's latest
 *             update isn't live yet. Homeroom bot is looking into it.", with
 *             Follow it to the bot's request
 *   admins    retrying: a quiet line, "Retrying the release" turning, the run
 *             slow: a quiet line, "Releasing · 14 min" turning, the run
 *             failed twice / could not re-run: amber, Follow it, Re-run
 *             release, the run
 *             stuck (built, not switched): amber, Follow it, the run
 *             no run found: amber, Follow it
 *             only tests changed: a quiet line, a quiet Re-run release
 */
export function releaseStallView(s: ReleaseStallState, now: number = Date.now()): ReleaseStallView | null {
  if (!s.stalled) return null;
  const phase: ReleaseStallPhase = s.phase || PHASE_OF_KIND[s.kind || 'unknown'] || 'unknown';
  const followHref = s.requestNumber && s.slug
    ? `#app/${encodeURIComponent(s.slug)}/dev/issues/${Number(s.requestNumber)}` : null;
  if (s.viewer !== 'admin') {
    if (!MEMBERS_TOLD.has(phase)) return null;
    return {
      phase, tone: 'notice', text: t('project:releaseStall.member.notLive'), detail: null, tag: null,
      followHref, rerun: null, runUrl: null,
    };
  }
  const ids = ADMIN_TEXT[phase];
  const values = { pr: s.prNumber || '', commit: s.sha || '' };
  const text = t(s.prNumber ? ids[0] : ids[1], values);
  let tag: ReleaseStallView['tag'] = null;
  if (phase === 'retrying') tag = { text: t('project:releaseStall.admin.tag.retrying'), work: true };
  if (phase === 'slow') {
    const minutes = stallMinutes(s.since, now);
    tag = { text: minutes ? t('project:releaseStall.admin.tag.releasingFor', { count: minutes }) : t('project:releaseStall.admin.tag.releasing'), work: true };
  }
  const canRerun = !!s.canRerun;
  const rerun = !canRerun ? null : phase === 'failed_twice' || phase === 'failed' ? 'button' : phase === 'invisible' ? 'quiet' : null;
  return {
    phase,
    tone: QUIET.has(phase) ? 'quiet' : 'notice',
    text,
    detail: releaseStallText(s),
    tag,
    followHref: QUIET.has(phase) ? null : followHref,
    rerun,
    runUrl: phase === 'unknown' ? null : s.runUrl,
  };
}

/**
 * The admin banner's longer account (its title), as message ids. One whole message per finding, per
 * way the merge is named (a squash merge names its PR, with or without the
 * commit; a direct push only has the commit), and per whether the build still
 * serving is known: `[without it, with it]`.
 */
/** `commitUnknown`: a direct push whose commit is not known either; the sentence says so in its own words. */
type StallSubject = 'prCommit' | 'pr' | 'commit' | 'commitUnknown';
const STALL_TEXT: Record<ReleaseStallKind, Record<StallSubject, [string, string]>> = {
  workflow_failed: {
    prCommit: ['project:releaseStall.failed.prCommit', 'project:releaseStall.failed.prCommitRunning'],
    pr: ['project:releaseStall.failed.pr', 'project:releaseStall.failed.prRunning'],
    commit: ['project:releaseStall.failed.commit', 'project:releaseStall.failed.commitRunning'],
    commitUnknown: ['project:releaseStall.failed.commitUnknown', 'project:releaseStall.failed.commitUnknownRunning'],
  },
  workflow_running: {
    prCommit: ['project:releaseStall.slow.prCommit', 'project:releaseStall.slow.prCommitRunning'],
    pr: ['project:releaseStall.slow.pr', 'project:releaseStall.slow.prRunning'],
    commit: ['project:releaseStall.slow.commit', 'project:releaseStall.slow.commitRunning'],
    commitUnknown: ['project:releaseStall.slow.commitUnknown', 'project:releaseStall.slow.commitUnknownRunning'],
  },
  rollout_missing: {
    prCommit: ['project:releaseStall.notRolled.prCommit', 'project:releaseStall.notRolled.prCommitRunning'],
    pr: ['project:releaseStall.notRolled.pr', 'project:releaseStall.notRolled.prRunning'],
    commit: ['project:releaseStall.notRolled.commit', 'project:releaseStall.notRolled.commitRunning'],
    commitUnknown: ['project:releaseStall.notRolled.commitUnknown', 'project:releaseStall.notRolled.commitUnknownRunning'],
  },
  unknown: {
    prCommit: ['project:releaseStall.noRun.prCommit', 'project:releaseStall.noRun.prCommitRunning'],
    pr: ['project:releaseStall.noRun.pr', 'project:releaseStall.noRun.prRunning'],
    commit: ['project:releaseStall.noRun.commit', 'project:releaseStall.noRun.commitRunning'],
    commitUnknown: ['project:releaseStall.noRun.commitUnknown', 'project:releaseStall.noRun.commitUnknownRunning'],
  },
};

export function releaseStallText(s: Pick<ReleaseStallState, 'kind' | 'sha' | 'prNumber' | 'running'>): string {
  // A squash merge names its PR; a direct push only has the commit.
  const subject: StallSubject = s.prNumber ? (s.sha ? 'prCommit' : 'pr') : (s.sha ? 'commit' : 'commitUnknown');
  const ids = (s.kind && STALL_TEXT[s.kind]) || STALL_TEXT.unknown;
  return t(ids[subject][s.running ? 1 : 0], {
    pr: s.prNumber || '',
    commit: s.sha || '',
    running: s.running || '',
  });
}
