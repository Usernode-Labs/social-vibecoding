/**
 * WHAT IS IN YOUR DRAFT, IN THE THREAD (4 Dec 2026, one thread, every step).
 *
 * A thread's live draft (the editor, ./live-draft-bar.tsx) used to say what
 * it held only in the preview's own header: "2 edits", and Propose. With the
 * preview shut, nothing in the thread said a draft was there, what was in
 * it, or how to take the last thing back. This card does, once the draft
 * has a change, after the thread's newest message:
 *
 *   In your draft, 2 changes
 *   Night theme
 *   1  Added a Night theme switch to Settings
 *   2  Darkened the home screen
 *   You can see it in the editor. Nothing is posted yet.
 *   [Undo last change] [Make more changes] [Put it up for a vote]
 *
 * Up for a vote it says so, with the way to its public thread. Changed
 * again after that, the new changes are not in the vote until they are
 * added, and the card says which those are:
 *
 *   Not in the vote yet
 *   1 new change in your draft
 *   3  Made the buttons bigger
 *   Adding it starts the vote again.
 *   [Add it to the vote] [Undo it]
 *
 * One card a thread, drawn from the draft the thread's watcher holds
 * (useLiveDraftState), so it moves as the draft does. The buttons are the
 * draft's own calls (useLiveDraftActs: propose, update, undo), one at a
 * time, and a refusal is said under them in the server's words. Make more
 * changes only puts the caret in the reply box: nothing is said for them.
 *
 * A draft from a server that lists no changes yet still gets its card, by
 * its count of edits alone.
 */

import { createContext, useContext, useEffect } from 'react';
import type { MouseEvent, ReactNode } from 'react';

import { Button } from '@/components/ui/button';

import { useMessages } from '../../lib/i18n/react';
import { t as translate } from '../../lib/i18n/runtime';
import { useReleaseNow } from '../../lib/use-release-now';

import { countOf } from './approval-words';
import { approvedHere, ensureBotActivity, useBotActivity } from './bot-activity-store';
import { NudgeButton, NudgeSaid, useNudge } from './bot-nudge';
import { lookOnlyLine, readyLine, waitingOnOthers, waitsWords, type ReadyCardState } from './bot-ready';
import { draftChangeHref, draftChangesOf, liveDraftShown, useLiveDraftActs, type LiveDraft, type LiveDraftChange } from './live-draft-bar';
import type { HomeroomBotDraftNow, HomeroomBotGoesLive } from './types';

/** What the card says: a draft nobody voted on, one up for a vote, or one with changes its vote does not hold. */
export type DraftCardState = 'draft' | 'vote' | 'pending';

export interface DraftCardView {
  state: DraftCardState;
  /** How many changes it speaks of: all of the draft's, or only those not in the vote. */
  count: number;
  /** The changes it lists; empty when the server sent none. */
  list: LiveDraftChange[];
}

/**
 * Pure: what the card shows for a draft, or null for no card: no draft, one
 * put away, or one with nothing in it yet.
 */
export function draftCardView(draft: LiveDraft | null | undefined): DraftCardView | null {
  if (!liveDraftShown(draft)) return null;
  const changes = draftChangesOf(draft);
  const edits = Math.max(Number(draft.edits) || 0, changes.length);
  if (draft.state === 'proposed' && draft.proposal) {
    const waiting = changes.filter((change) => !change.inProposal);
    const pending = Math.max(Number(draft.proposal.pending) || 0, 0);
    if (pending > 0) return { state: 'pending', count: pending, list: waiting.slice(-pending) };
    return edits > 0 ? { state: 'vote', count: edits, list: changes } : null;
  }
  return edits > 0 ? { state: 'draft', count: edits, list: changes } : null;
}

function focusReply(event: MouseEvent<HTMLElement>) {
  const pane = event.currentTarget.closest('.messages-reply-pane') || document;
  pane.querySelector<HTMLTextAreaElement>('.messages-composer-input')?.focus();
}

/** What `draftVoteNext` reads of an approved vote: the Yes cast here, and what it said happens next. */
export interface DraftVoteNext {
  /** Where the draft's proposal stands, in the ready card's own states. */
  state: ReadyCardState;
  /** The reader may press Approve now. */
  approve: boolean;
  /** What happens next, or while still open what it waits on; null when nothing is known yet. */
  line: string | null;
  /** What happens once approved, for the approvals count and a nudge. */
  next: HomeroomBotGoesLive | null;
}

/**
 * Pure (7 Dec 2026): where a draft's vote stands, and what its card says,
 * from the activity read (`fresh`) and a Yes this page cast (`kept`). No
 * rule is restated: approval counting and whether the reader builds there
 * come from the server, and the words come from the ready card's own
 * (./bot-ready.tsx, ./approval-words.ts). A closed draft's vote says it was
 * closed without going live, which is the ready card's "withdrawn" line: a
 * draft's vote can end for several reasons, never "No longer needed.".
 */
export function draftVoteNext(
  fresh: HomeroomBotDraftNow | null,
  kept: { epoch: number | null; goesLive: HomeroomBotGoesLive | null } | null,
  now: Date = new Date(Date.now()),
  app: { name?: string; slug?: string } = {},
): DraftVoteNext {
  const next = fresh?.goesLive || kept?.goesLive || null;
  // A Yes cast here before the read comes back: approved at once, in the
  // ready card's own words, though what happens next may still be unread.
  if (!fresh) {
    return kept
      ? { state: 'approved', approve: false, line: readyLine('approved', next, now), next }
      : { state: 'open', approve: false, line: null, next };
  }
  let state: ReadyCardState;
  if (fresh.state === 'live') state = 'live';
  else if (fresh.state === 'going_live') state = 'going_live';
  else if (fresh.state === 'closed') state = 'withdrawn';
  else if (kept || fresh.approval?.approved) state = 'approved';
  else state = 'open';
  const line = state === 'open'
    ? (fresh.checking
      ? translate('messages:draftCard.checking', { status: waitsWords(fresh.checking) })
      : lookOnlyLine({ appName: app.name, appSlug: app.slug }, fresh))
    : readyLine(state, next, now, undefined, fresh.release || null);
  return { state, approve: state === 'open' && !!fresh.approve, line, next };
}

/**
 * 7 Dec 2026: the thread the card is drawn in, from the pane that draws it
 * (index.tsx `repliesPart`). The card's own prop is for a drawing that has
 * no pane, as the tests do.
 */
export const DraftThreadContext = createContext(0);

/** The last draft each thread's card drew up for a vote, so its card can say how the vote ended. */
const LAST_VOTE = new Map<number, LiveDraft>();

export function DraftChangesCard({ draft, rootId: ownRoot = 0 }: { draft: LiveDraft | null; rootId?: number }): ReactNode {
  const t = useMessages('messages');
  const acts = useLiveDraftActs(draft);
  const rootId = ownRoot || useContext(DraftThreadContext);
  const snap = useBotActivity();
  const view = draftCardView(draft);
  const settled = !draft;
  const shownDraft = settled ? (rootId ? LAST_VOTE.get(rootId) || null : null) : draft;
  const shownView = shownDraft ? draftCardView(shownDraft) : null;
  const sessionId = shownDraft?.proposal?.sessionId ?? null;
  const fresh = sessionId ? snap.drafts.get(sessionId) || null : null;
  const kept = sessionId ? approvedHere(sessionId, fresh?.epoch ?? null) : null;
  const nudge = useNudge(sessionId);
  const release = fresh && fresh.state === 'going_live' ? fresh.release || null : null;
  const tick = useReleaseNow(release);
  const next = draftVoteNext(fresh, kept, new Date(tick), shownDraft?.app);
  useEffect(() => { if (sessionId) ensureBotActivity(); }, [sessionId]);
  // Remember the thread's last draft drawn up for a vote: once the draft
  // itself closes, its card goes on saying where that vote stands for the
  // page's lifetime (a reload starts from the server's news instead).
  useEffect(() => {
    if (draft && view?.state === 'vote' && rootId) LAST_VOTE.set(rootId, draft);
  }, [draft, view?.state, rootId]);
  if (!shownDraft || !shownView) return null;
  // A kept card is drawn only once its proposal reads an end state; until
  // the read says so the card is gone, as it is after a reload.
  if (settled && !(next.state === 'going_live' || next.state === 'live' || next.state === 'withdrawn')) return null;

  const { busy, error, act } = acts;
  const working = busy !== null;
  const href = draftChangeHref(shownDraft);
  const title = shownDraft.title || t('messages:draftCard.titleFallback', { project: shownDraft.app.name || shownDraft.app.slug });
  const eyebrow = shownView.state === 'draft' ? t('messages:draftCard.inDraft', { count: shownView.count })
    : shownView.state === 'vote' ? t('messages:draftCard.upForVote')
      : t('messages:draftCard.notInVote');
  const note = shownView.state === 'draft' ? t('messages:draftCard.note')
    : shownView.state === 'pending' ? t('messages:draftCard.pendingNote', { count: shownView.count })
      : t('messages:draftCard.voteNote');
  // Once the reader approved and other people are still needed: how many
  // approvals are in and who a nudge would go to (the ready card's own rule).
  const others = waitingOnOthers(next.state, next.next, countOf(fresh?.approval?.needed));
  // Make more changes only while the draft is still the thread's and its vote goes on.
  const showMore = !settled && (next.state === 'open' || next.state === 'approved');

  return (
    <div className="draft-card" data-draft-card="" data-draft-card-state={shownView.state} data-draft-id={shownDraft.id}
      role="group" aria-label={t('messages:draftCard.label')}>
      <p className="bot-plan-eyebrow">{eyebrow}</p>
      <p className="bot-plan-title" data-draft-card-title="">
        {shownView.state === 'pending' ? t('messages:draftCard.pendingTitle', { count: shownView.count }) : title}
      </p>
      {shownView.list.length ? (
        <ol className="bot-plan-steps" data-draft-card-changes="">
          {shownView.list.map((change) => (
            <li key={change.n}>
              <span className="bot-plan-n" aria-hidden="true">{change.n}</span>
              <span className="bot-plan-step">{change.summary}</span>
            </li>
          ))}
        </ol>
      ) : null}
      <p className="draft-card-note">{note}</p>
      {shownView.state === 'vote' && others && others.yes !== null && others.needed !== null ? (
        <p className="bot-ready-count" data-draft-card-count="">{t('messages:ready.approvals', { yes: others.yes, count: others.needed })}</p>
      ) : null}
      {shownView.state === 'vote' && next.line ? (
        <p className="messages-bot-answered" role="status" data-draft-card-next="">{next.line}</p>
      ) : null}
      {shownView.state === 'vote' && nudge && others && others.names.length ? (
        <div className="messages-bot-answers bot-plan-acts" role="group" aria-label={t('messages:ready.waitingActs')} data-draft-card-waiting="">
          <NudgeButton nudge={nudge} names={others.names} more={others.more} className="messages-bot-secondary" hook={{ 'data-draft-act': 'nudge' }} />
        </div>
      ) : null}
      {shownView.state === 'vote' && nudge && others ? <NudgeSaid nudge={nudge} /> : null}
      <div className="messages-bot-answers bot-plan-acts" role="group" aria-label={t('messages:draftCard.acts')} aria-busy={working || undefined}>
        {shownView.state === 'draft' ? (
          <>
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-draft-act="undo"
              disabled={working} onClick={() => void act('undo')}>
              <span>{busy === 'undo' ? t('messages:draftCard.undoing') : t('messages:draftCard.undoLast')}</span>
            </Button>
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-draft-act="more"
              onClick={focusReply}>
              <span>{t('messages:draftCard.more')}</span>
            </Button>
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-primary" data-draft-act="propose"
              disabled={working || shownDraft.live !== 'live'} onClick={() => void act('propose')}>
              <span>{busy === 'propose' ? t('messages:draftCard.proposing') : t('messages:draftCard.propose')}</span>
            </Button>
          </>
        ) : null}
        {shownView.state === 'pending' ? (
          <>
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-primary" data-draft-act="add"
              disabled={working || !shownDraft.proposal?.open} onClick={() => void act('update')}>
              <span>{busy === 'update' ? t('messages:draftCard.adding') : t('messages:draftCard.add', { count: shownView.count })}</span>
            </Button>
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-draft-act="undo"
              disabled={working} onClick={() => void act('undo')}>
              <span>{busy === 'undo' ? t('messages:draftCard.undoing') : t('messages:draftCard.undoIt', { count: shownView.count })}</span>
            </Button>
          </>
        ) : null}
        {shownView.state === 'vote' ? (
          <>
            {showMore ? (
              <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-draft-act="more"
                onClick={focusReply}>
                <span>{t('messages:draftCard.more')}</span>
              </Button>
            ) : null}
            {next.approve ? (
              <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-primary" data-draft-act="approve"
                disabled={working} onClick={() => void act('approve', { sessionId: sessionId ?? 0, epoch: fresh?.epoch ?? null })}>
                <span>{busy === 'approve' ? t('messages:draftCard.approving') : t('messages:draftCard.approve')}</span>
              </Button>
            ) : null}
          </>
        ) : null}
        {href && shownView.state !== 'draft' ? (
          <a className="bot-plan-link" href={href} data-draft-act="open">{t('messages:draftCard.openPublic')}</a>
        ) : null}
      </div>
      {error ? <p className="messages-bot-answered" role="status" data-draft-card-error="">{error}</p> : null}
    </div>
  );
}
