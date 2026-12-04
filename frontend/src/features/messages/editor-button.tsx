/**
 * THE THREAD'S EDITOR BUTTON (4 Dec 2026, one thread, every step).
 *
 * A private thread with Homeroom bot on a project can be worked on in the
 * editor: a live draft of the project beside the chat, changed by telling
 * the bot what to change (./live-draft-bar.tsx). It could only be reached
 * by asking the bot in words, or from New chat's Live preview start, and
 * once its pane was shut the way back was the Artifacts button, which did
 * not say "editor" anywhere.
 *
 * The head now has an Editor button from the start, wherever a draft can be
 * started in the thread or already exists (the server says: `enabled`,
 * routes/live-drafts.js; off, the button is not drawn). A press starts the
 * thread's draft, which opens beside the chat; with a draft, it shows its
 * pane, or puts it away. It is pressed, and drawn dark, while the pane is
 * open on this thread's draft.
 *
 * The Artifacts button beside it stays for a thread's designs and pages; it
 * no longer stands for the draft where this button does (./index.tsx).
 */

import { useState } from 'react';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { PencilSquareIcon } from '@/components/ui/icons';

import { useMessages } from '../../lib/i18n/react';
import { closeLivePreview, openLivePreview, startLiveDraft, useDraftPaneOpen, type LiveDraft } from './live-draft-bar';

/** Pure: whether the head draws the button: the thread is theirs, and it has a draft or can start one. */
export function editorButtonShown(input: { mine: boolean; draft: LiveDraft | null; enabled: boolean }): boolean {
  return input.mine && (!!input.draft || input.enabled);
}

/** Pure: what the button says it does, as a message id: hide the open pane, show a draft's, or start one. */
export function editorButtonLabel(open: boolean, draft: LiveDraft | null): string {
  if (open) return 'messages:threadEditor.hide';
  return draft ? 'messages:threadEditor.show' : 'messages:threadEditor.start';
}

export function EditorButton({ rootId, draft, enabled, className }: {
  rootId: number;
  /** The thread's live draft while one runs. */
  draft: LiveDraft | null;
  /** A draft can be started in this thread. */
  enabled: boolean;
  className: string;
}): ReactNode {
  const t = useMessages('messages');
  const open = useDraftPaneOpen(draft);
  const [starting, setStarting] = useState(false);
  if (!draft && !enabled) return null;
  const press = () => {
    if (draft) {
      if (open) closeLivePreview();
      else openLivePreview(draft);
      return;
    }
    if (starting) return;
    setStarting(true);
    // The thread says the editor is starting, or why it could not (the server's `start`).
    void startLiveDraft(rootId).finally(() => setStarting(false));
  };
  const label = t(editorButtonLabel(open, draft));
  return (
    <Button type="button" variant="unstyled" size="none" ink="none" className={className}
      data-thread-editor={open ? 'open' : draft ? 'draft' : 'start'}
      aria-pressed={open} aria-busy={starting || undefined} aria-label={label} title={label} onClick={press}>
      <PencilSquareIcon className="messages-thread-artifacts-glyph" aria-hidden="true" />
      <span className="messages-thread-artifacts-word">{t('messages:threadEditor.button')}</span>
    </Button>
  );
}
