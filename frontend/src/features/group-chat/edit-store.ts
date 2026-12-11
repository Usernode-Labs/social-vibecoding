/**
 * WHICH OF THE GROUP CHAT'S MESSAGES IS BEING EDITED (Dec 2026).
 *
 * A project's channel, a topic and a request's or a change's page draw their
 * rows in React (./transcript.tsx), and an edit now opens in the row as the
 * shared box (../message-actions/edit-box.tsx), as it does in Messages. Until
 * now the legacy module (`GroupChat._startEdit`, public/js/group-chat.js)
 * built the box by hand and inserted it into the row React draws, which the
 * one-owner rule forbids and which kept the two chats' boxes apart.
 *
 * One message is edited at a time, on the list it was opened from: a reply
 * stands in the channel and in its thread, and only the row the Edit was
 * pressed on opens. Saving goes over the chat's socket (`GroupChat.sendEdit`,
 * fire-and-forget, the broadcast is the truth): with the socket down the box
 * stays open and says so, as it did. The new words are painted at once
 * (`GroupChat._patchBody`). A broadcast of the same message's edit closes the
 * box (`GroupChat._applyEdit` calls `stopChatEdit`).
 */

import { createStore } from '../../lib/plain-store.js';
import { t as translate } from '../../lib/i18n/runtime';

export type EditSurface = 'main' | 'thread';

export interface ChatEdit {
  id: number | null;
  surface: EditSurface | null;
  /** What went wrong, said in the box. */
  notice: string | null;
}

const CLOSED: ChatEdit = { id: null, surface: null, notice: null };

export const chatEditStore = createStore<ChatEdit>(CLOSED);

/** Open the box on message `id`, in the list it was pressed on. */
export function startChatEdit(id: number, surface: EditSurface): void {
  chatEditStore.set({ id, surface, notice: null });
}

/** Close the box, or only the one on `id` when it is given. */
export function stopChatEdit(id?: number | string | null): void {
  const now = chatEditStore.get();
  if (now.id == null) return;
  if (id != null && String(now.id) !== String(id)) return;
  chatEditStore.set(CLOSED);
}

interface EditingChat {
  sendEdit?: (id: number, content: string) => boolean;
  _patchBody?: (id: number, content: string) => void;
}

/** Send the new words, paint them, and close; with the socket down, keep the box open and say so. */
export function saveChatEdit(id: number, content: string): void {
  const chat = (typeof window !== 'undefined' ? (window as unknown as { GroupChat?: EditingChat }).GroupChat : undefined) || null;
  if (!chat?.sendEdit?.(id, content)) {
    chatEditStore.set({ ...chatEditStore.get(), notice: translate('chat:group.edit.notConnected') });
    return;
  }
  chat._patchBody?.(id, content);
  stopChatEdit(id);
}
