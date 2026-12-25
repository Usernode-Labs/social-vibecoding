// The governance gate as a pure function of facts read under the instance
// lock. rules/governance-gate.ts computeGate is the rule (pure, shared with
// every other merge path); this module folds in the vote being cast, so a
// vote and the evaluation it triggers are one transition, and adds the
// locked-app condition.

import { computeGate, rejectionReason } from '../rules/governance-gate.ts';
import type { Governance, RejectionReason } from '../rules/governance-gate.ts';
import type { RulesFacts } from '../rules/governance-rules.ts';

export type Vote = 'up' | 'down';

// A counted No from somebody whose No alone starts a clock (rules/lone-no.ts):
// one of the project's admins, an invited project's approver, or both.
export interface LoneNo { userId: number; at: string; admin: boolean; approver: boolean }

export interface GateInputs {
  gov: Governance;
  active: number;
  yes: number;
  no: number;
  otherYes: number;            // qualifying Yes from someone other than the author
  explicitApproval: boolean;   // secret changes: no clocks, and the member floor
  memberCount: number | null;
  authorId: number | null;
  openedAt: string;
  locked: boolean;
  adminUpVoters: number[];     // full admins with an Up vote
  // Whether No votes can end this vote (rules/governance-kinds.ts endedByNo),
  // and the lone No votes a clock runs from.
  endedByNo: boolean;
  loneNos: LoneNo[];
  // #4666: a project with rules of its own (rules/governance-rules.ts)
  // decides by who voted: the counted voters, and what governance.rulesFacts
  // reads for every other path.
  voters?: { yes: number[]; no: number[] } | null;
  rulesFacts?: RulesFacts | null;
}

// The person voting, as the facts saw them before this vote.
export interface Voter {
  userId: number;
  existing: Vote | null;
  reason: string | null;       // the line their vote carries
  qualifies: boolean;          // counts toward the gate (approver, not a test account)
  isAdmin: boolean;            // full admin: an Up satisfies a locked app
  counts: boolean;             // toward an outcome at all, approver or not (not a test account)
  projectAdmin: boolean;       // their No alone starts an admin's clock
  approver: boolean;           // their No alone starts an approver's clock
}

export type Waiting = 'waiting_for_votes' | 'waiting_for_window' | 'awaiting_other_member' | 'awaiting_admin';

export interface Evaluation {
  mergeable: boolean;
  waiting: Waiting | null;
  required: number;
  yes: number;
  no: number;
  active: number;
  windowEndsAt: string | null;
  // The other way it can end: when No votes end it if the votes stay as they
  // are, and why, once that time has come. Null on a kind No votes cannot end.
  rejectionEndsAt: string | null;
  rejected: RejectionReason | null;
}

// The inputs as they are once `vote` (null: retracted), cast at `now`,
// replaces the voter's existing vote.
export function withVote(g: GateInputs, voter: Voter, vote: Vote | null, now: Date): GateInputs {
  const next = {
    ...g,
    adminUpVoters: g.adminUpVoters.filter((id) => id !== voter.userId),
    loneNos: g.loneNos.filter((v) => v.userId !== voter.userId),
  };
  if (voter.isAdmin && vote === 'up') next.adminUpVoters.push(voter.userId);
  if (vote === 'down' && voter.counts && (voter.projectAdmin || voter.approver)) {
    next.loneNos.push({ userId: voter.userId, at: now.toISOString(), admin: voter.projectAdmin, approver: voter.approver });
  }
  if (!voter.qualifies) return next;
  const other = voter.userId !== g.authorId;
  const step = (v: Vote | null, sign: number) => {
    if (v === 'up') { next.yes += sign; if (other) next.otherYes += sign; }
    if (v === 'down') next.no += sign;
  };
  step(voter.existing, -1);
  step(vote, +1);
  if (g.voters) {
    const yes = g.voters.yes.filter((id) => id !== voter.userId);
    const no = g.voters.no.filter((id) => id !== voter.userId);
    if (vote === 'up') yes.push(voter.userId);
    if (vote === 'down') no.push(voter.userId);
    next.voters = { yes, no };
  }
  return next;
}

// When somebody of that standing last voted No, as a change's reads say it
// (rules/lone-no.ts), or null.
function lastNo(nos: LoneNo[], of: 'admin' | 'approver'): string | null {
  return nos.filter((v) => v[of]).map((v) => v.at).reduce<string | null>(
    (last, at) => (last === null || Date.parse(at) > Date.parse(last) ? at : last), null);
}

export function evaluate(g: GateInputs, now: Date): Evaluation {
  const gate = computeGate(
    g.gov, g.active, g.yes, g.no, g.openedAt, now.getTime(),
    {
      explicitApproval: g.explicitApproval, otherYes: g.otherYes, memberCount: g.memberCount,
      // A secret change is the only kind flagged here: its keys follow the
      // project's own rule.
      ...(g.rulesFacts ? {
        rulesFacts: g.rulesFacts, voters: g.voters, authorId: g.authorId,
        explicitReason: g.explicitApproval ? 'secrets' : null,
      } : {}),
      ...(g.endedByNo ? { adminNoAt: lastNo(g.loneNos, 'admin'), approverNoAt: lastNo(g.loneNos, 'approver') } : {}),
    },
  );
  let waiting: Waiting | null = null;
  if (!gate.mergeable) {
    if (gate.thresholdMet && gate.memberFloor?.applies && !gate.memberFloor.met) waiting = 'awaiting_other_member';
    else if ((gate.thresholdMet || gate.lazyArmed) && !gate.windowElapsed) waiting = 'waiting_for_window';
    else waiting = 'waiting_for_votes';
  } else if (g.locked && !g.adminUpVoters.length) {
    waiting = 'awaiting_admin';
  }
  return {
    mergeable: waiting === null,
    waiting,
    required: gate.required,
    yes: gate.qualifiedYes,
    no: gate.qualifiedNo,
    active: gate.activeCount,
    windowEndsAt: gate.windowEndsAt,
    rejectionEndsAt: g.endedByNo ? gate.rejectionEndsAt : null,
    rejected: g.endedByNo ? rejectionReason(gate) : null,
  };
}

// When to look again: the end of the clock that is running, the one that
// passes it or the one that ends it, else the backstop, which catches what no
// event announces (people joining or leaving the electorate, activity ageing
// out of its ten days).
export function nextCheck(e: Evaluation, now: Date, backstopMs: number): Date {
  const ends = [e.waiting === 'waiting_for_window' ? e.windowEndsAt : null, e.rejectionEndsAt]
    .map((at) => (at ? Date.parse(at) : NaN))
    .filter((ms) => Number.isFinite(ms) && ms > now.getTime());
  return new Date(Math.min(now.getTime() + backstopMs, ...ends));
}
