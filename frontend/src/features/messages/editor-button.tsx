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
 *
 * IN THE ⋯ ON A PHONE (10 Dec 2026). Where the head has no room for the pill
 * (the Workshop's chat drawn over the Workshop on a phone,
 * ../dev-board/list/beside-chat.tsx), the same action is the first item of
 * the thread's ⋯ (./private-thread-done.tsx), said in words: "Open the
 * editor", "Show the editor" or "Hide the editor". The head and the item
 * press the same action (`useEditorAction`), so a start under way in one is
 * under way in the other.
 */

import { createContext, useSyncExternalStore } from 'react';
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

/**
 * Whether the thread's ⋯ holds the editor instead of its head: true where a
 * surface says its head has no room for the pill (above). False everywhere
 * else, so every other head keeps its Editor button.
 */
export const EditorInMenu = createContext(false);

// The threads whose draft this page is starting, so a second press, from the
// head or from the ⋯, waits for the first.
let startingRoots: ReadonlySet<number> = new Set();
const startingListeners = new Set<() => void>();
function setStarting(rootId: number, on: boolean): void {
  const next = new Set(startingRoots);
  if (on) next.add(rootId);
  else next.delete(rootId);
  startingRoots = next;
  for (const listener of startingListeners) listener();
}
function subscribeStarting(listener: () => void): () => void {
  startingListeners.add(listener);
  return () => { startingListeners.delete(listener); };
}

/**
 * The editor's one action, for the head's button and the ⋯'s item: start the
 * thread's draft, which opens beside the chat; with a draft, show its pane, or
 * put it away. `state` is what it does now, as `data-thread-editor` says it.
 */
export function useEditorAction(rootId: number, draft: LiveDraft | null): {
  open: boolean;
  starting: boolean;
  state: 'open' | 'draft' | 'start';
  label: string;
  press: () => void;
} {
  const open = useDraftPaneOpen(draft);
  const starting = useSyncExternalStore(subscribeStarting, () => startingRoots.has(rootId), () => false);
  const press = () => {
    if (draft) {
      if (open) closeLivePreview();
      else openLivePreview(draft);
      return;
    }
    if (startingRoots.has(rootId)) return;
    setStarting(rootId, true);
    // The thread says the editor is starting, or why it could not (the server's `start`).
    void startLiveDraft(rootId).finally(() => setStarting(rootId, false));
  };
  return { open, starting, state: open ? 'open' : draft ? 'draft' : 'start', label: editorButtonLabel(open, draft), press };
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
  const { open, starting, state, label: labelId, press } = useEditorAction(rootId, draft);
  if (!draft && !enabled) return null;
  const label = t(labelId);
  return (
    <Button type="button" variant="unstyled" size="none" ink="none" className={className}
      data-thread-editor={state}
      aria-pressed={open} aria-busy={starting || undefined} aria-label={label} title={label} onClick={press}>
      <PencilSquareIcon className="messages-thread-artifacts-glyph" aria-hidden="true" />
      <span className="messages-thread-artifacts-word">{t('messages:threadEditor.button')}</span>
    </Button>
  );
}

/**
 * The same action as the first item of the thread's ⋯ (./private-thread-done.tsx),
 * in words: the label the head's button carries as its name. `onPressed`
 * closes the menu before the action runs, as its other items do.
 */
export function EditorMenuItem({ rootId, draft, enabled, onPressed }: {
  rootId: number;
  draft: LiveDraft | null;
  enabled: boolean;
  onPressed: () => void;
}): ReactNode {
  const t = useMessages('messages');
  const { starting, state, label, press } = useEditorAction(rootId, draft);
  if (!draft && !enabled) return null;
  return (
    <button type="button" role="menuitem" data-private-thread-act="editor" data-thread-editor={state}
      aria-busy={starting || undefined} onClick={(e) => { e.stopPropagation(); onPressed(); press(); }}>
      {t(label)}
    </button>
  );
}
