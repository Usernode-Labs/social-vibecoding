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

import type { MouseEvent, ReactNode } from 'react';

import { Button } from '@/components/ui/button';

import { useMessages } from '../../lib/i18n/react';
import { draftChangeHref, draftChangesOf, liveDraftShown, useLiveDraftActs, type LiveDraft, type LiveDraftChange } from './live-draft-bar';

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

export function DraftChangesCard({ draft }: { draft: LiveDraft | null }): ReactNode {
  const t = useMessages('messages');
  const acts = useLiveDraftActs(draft);
  const view = draftCardView(draft);
  if (!draft || !view) return null;

  const { busy, error, act } = acts;
  const working = busy !== null;
  const href = draftChangeHref(draft);
  const title = draft.title || t('messages:draftCard.titleFallback', { project: draft.app.name || draft.app.slug });
  const eyebrow = view.state === 'draft' ? t('messages:draftCard.inDraft', { count: view.count })
    : view.state === 'vote' ? t('messages:draftCard.upForVote')
      : t('messages:draftCard.notInVote');
  const note = view.state === 'draft' ? t('messages:draftCard.note')
    : view.state === 'pending' ? t('messages:draftCard.pendingNote', { count: view.count })
      : t('messages:draftCard.voteNote');

  return (
    <div className="draft-card" data-draft-card="" data-draft-card-state={view.state} data-draft-id={draft.id}
      role="group" aria-label={t('messages:draftCard.label')}>
      <p className="bot-plan-eyebrow">{eyebrow}</p>
      <p className="bot-plan-title" data-draft-card-title="">
        {view.state === 'pending' ? t('messages:draftCard.pendingTitle', { count: view.count }) : title}
      </p>
      {view.list.length ? (
        <ol className="bot-plan-steps" data-draft-card-changes="">
          {view.list.map((change) => (
            <li key={change.n}>
              <span className="bot-plan-n" aria-hidden="true">{change.n}</span>
              <span className="bot-plan-step">{change.summary}</span>
            </li>
          ))}
        </ol>
      ) : null}
      <p className="draft-card-note">{note}</p>
      <div className="messages-bot-answers bot-plan-acts" role="group" aria-label={t('messages:draftCard.acts')} aria-busy={working || undefined}>
        {view.state === 'draft' ? (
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
              disabled={working || draft.live !== 'live'} onClick={() => void act('propose')}>
              <span>{busy === 'propose' ? t('messages:draftCard.proposing') : t('messages:draftCard.propose')}</span>
            </Button>
          </>
        ) : null}
        {view.state === 'pending' ? (
          <>
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-primary" data-draft-act="add"
              disabled={working || !draft.proposal?.open} onClick={() => void act('update')}>
              <span>{busy === 'update' ? t('messages:draftCard.adding') : t('messages:draftCard.add', { count: view.count })}</span>
            </Button>
            <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-draft-act="undo"
              disabled={working} onClick={() => void act('undo')}>
              <span>{busy === 'undo' ? t('messages:draftCard.undoing') : t('messages:draftCard.undoIt', { count: view.count })}</span>
            </Button>
          </>
        ) : null}
        {view.state === 'vote' ? (
          <Button type="button" variant="unstyled" size="none" ink="none" className="messages-bot-secondary" data-draft-act="more"
            onClick={focusReply}>
            <span>{t('messages:draftCard.more')}</span>
          </Button>
        ) : null}
        {href && view.state !== 'draft' ? (
          <a className="bot-plan-link" href={href} data-draft-act="open">{t('messages:draftCard.openPublic')}</a>
        ) : null}
      </div>
      {error ? <p className="messages-bot-answered" role="status" data-draft-card-error="">{error}</p> : null}
    </div>
  );
}
