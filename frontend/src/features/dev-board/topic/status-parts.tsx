/**
 * What a change brings to the status card (./status-card.tsx): its phase,
 * its tally and the viewer's own vote, and the buttons the card may draw for
 * it, every one a press its page already has:
 *
 *   - Approve and Ask for changes open the change's own vote picker on that
 *     side (../card/dev-card.tsx VoteButton `face`), from the same specs the
 *     vote panel draws its Vote from; Take back my vote is AppView.retractVote.
 *   - Try it is the preview its Preview opens (AppView.swapToStagingForSession).
 *   - See checks, See what failed and See what's wrong open the layer its
 *     timeline opens, with its tests or its merge card (`open`).
 *   - Fix it is its Testing card's (./failed-checks.ts askFix).
 *   - Open the change is its own page, from a request's page.
 *   - Open the app is the Open app its card gives a merged change.
 *
 * A request's page draws its one change's section and its status card in
 * two places (./thread-changes.tsx, ./request-head.tsx), so the section
 * publishes these parts as plain data (./step-store.ts partsStore), as it
 * publishes what the timeline reads.
 */

import type { ReactNode } from 'react';

import { t as translate } from '../../../lib/i18n/runtime';
import { changeHref } from '../../../lib/change-href';
import type { Standing } from '../../../lib/work-state';
import { VoteButton, isVoteSpec } from '../card/dev-card';
import type { ActionSpec, DevCardModel } from '../card/model';
import { votedSide } from '../card/model';
import { changePhase, fixStanding, type ChangePhase } from './card-model';
import { askFix } from './failed-checks';
import type { ChangeThreadView, FixChecksView } from './model';
import type { RailOpen } from './rail-model';
import type { StatusButtons } from './status-card';
import type { StatusActionId } from './status-card-model';

export interface ChangeParts {
  id: number;
  number: number | null;
  phase: ChangePhase;
  fix: 'fixing' | 'stopped' | 'waiting';
  /** The vote's two specs, while it may be cast (no update on its way). */
  yes: ActionSpec | null;
  no: ActionSpec | null;
  /** The viewer's own vote, as the specs say it. */
  mine: 'yes' | 'no' | null;
  /** Its preview, while it runs. */
  preview: { sessionId: number; url: string } | null;
  /** Open app, once it is merged. */
  openApp: ActionSpec | null;
  fixSpec: FixChecksView | null;
  tally: { yes: number; needed: number } | null;
  work: Standing | null;
  liveAt: string | null;
}

/** Pure: a change's parts, from its card model and its page's view. */
export function changePartsOf(id: number, card: Pick<DevCardModel, 'actions'>, v: ChangeThreadView, number: number | null = v.number ?? null): ChangeParts {
  const all: ActionSpec[] = card.actions || [];
  const yes = all.find((a) => isVoteSpec(a, 'yes')) || null;
  const no = all.find((a) => isVoteSpec(a, 'no')) || null;
  const preview = all.map((a) => a.preview).find((p) => p && p.state === 'live') || null;
  const status = v.status ? { key: v.status.key, label: v.status.label } : null;
  const needed = Number(v.status?.majority) || 0;
  return {
    id,
    number,
    phase: changePhase({ status, votes: v.votes, testing: v.testing, merge: v.merge || null }),
    fix: fixStanding(v.testing),
    yes: v.votes.hold ? null : yes,
    no: v.votes.hold ? null : no,
    mine: votedSide(yes) || votedSide(no) || v.work?.myVote || null,
    preview: preview && preview.state === 'live' ? { sessionId: preview.sessionId, url: preview.url } : null,
    openApp: all.find((a) => a.key === 'open-app') || null,
    fixSpec: v.testing.fix || null,
    tally: needed > 0 ? { yes: Math.max(0, Number(v.status?.yes) || 0), needed } : null,
    work: v.work || null,
    liveAt: v.liveAt || null,
  };
}

function call(fn: string, args: unknown[]): void {
  const av = typeof window !== 'undefined' ? (window as any).AppView : null;
  if (av && typeof av[fn] === 'function') av[fn](...args);
}

/** Pure: which of the card's change buttons this change offers now. */
export function changeCan(parts: ChangeParts, { onRequestPage }: { onRequestPage: boolean }): Partial<Record<StatusActionId, boolean>> {
  return {
    approve: !!(parts.yes && parts.no),
    askChanges: !!(parts.yes && parts.no),
    takeBack: !!(parts.yes && parts.mine),
    tryIt: !!parts.preview,
    seeChecks: true,
    seeFailed: true,
    fix: !!parts.fixSpec,
    seeMerge: true,
    openChange: onRequestPage,
    openApp: !!parts.openApp,
  };
}

/** The card's buttons for a change. `open` opens a step of its timeline over the card. */
export function changeButtons(parts: ChangeParts, { slug, open }: { slug: string; open: (step: RailOpen) => void }): StatusButtons {
  const { yes, no } = parts;
  const vote = (side: 'yes' | 'no', label: string) => (yes && no
    ? (cls: string): ReactNode => <VoteButton yes={yes} no={no} face={{ side, label, className: cls }} />
    : undefined);
  const out: StatusButtons = {
    seeChecks: { label: translate('project:topic.status.action.seeChecks'), run: () => open({ kind: 'checks', changeId: parts.id }) },
    seeFailed: { label: translate('project:topic.rail.seeFailed'), run: () => open({ kind: 'checks', changeId: parts.id }) },
    seeMerge: { label: translate('project:topic.status.action.seeMerge'), run: () => open({ kind: 'votes', changeId: parts.id }) },
  };
  if (yes && no) {
    out.approve = { label: translate('project:topic.status.action.approve'), short: translate('project:card.vote.face.vote'), render: vote('yes', translate('project:topic.status.action.approve')) };
    out.askChanges = { label: translate('project:topic.status.action.askChanges'), render: vote('no', translate('project:topic.status.action.askChanges')) };
  }
  if (yes && parts.mine) {
    const args = yes.act?.args || [];
    out.takeBack = { label: translate('project:topic.status.action.takeBack'), act: 'retractVote', run: () => call('retractVote', [args[0] ?? parts.id, args[2] ?? null]) };
  }
  if (parts.preview) {
    const p = parts.preview;
    out.tryIt = { label: translate('project:topic.status.action.tryIt'), act: 'swapToStagingForSession', run: () => call('swapToStagingForSession', [p.sessionId, p.url]) };
  }
  if (parts.fixSpec) {
    const fix = parts.fixSpec;
    out.fix = { label: translate('project:topic.change.gate.fix'), run: () => askFix(fix) };
  }
  if (slug) out.openChange = { label: translate('project:topic.status.action.openChange'), href: changeHref(slug, parts.id, parts.number) };
  if (parts.openApp?.act) {
    const act = parts.openApp.act;
    const name = (typeof window !== 'undefined' && (window as any).AppView?.appData?.name) || '';
    out.openApp = {
      label: name ? translate('project:topic.status.action.openAppNamed', { name }) : parts.openApp.label,
      act: act.fn,
      run: () => call(act.fn, act.args || []),
    };
  }
  return out;
}
