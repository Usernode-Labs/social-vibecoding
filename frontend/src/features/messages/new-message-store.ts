/**
 * Whether New message is open over the list (./new-message.tsx), where it
 * has no room beside it: a window without room for the two, or a phone's
 * drawer. Not an address, as the Workshop's New chat has none: `#messages`
 * keeps meaning the list. Its own module, so the conversations' store
 * (./store.ts handleBack) and the phone's drawer can read it without
 * importing the pane.
 *
 * `nonce` moves on every press of New message, so a press while it is
 * already open still takes the cursor to the To field.
 */
import { createStore } from '../../lib/plain-store.js';
import { useStoreState } from '../../lib/use-store-state';

export const newMessageStore = createStore({ open: false, nonce: 0 });

/** New message: over the list where it has no room beside it, and the cursor in To. */
export function openNewMessage(): void {
  newMessageStore.set({ open: true, nonce: newMessageStore.get().nonce + 1 });
}

/** Back from New message to the list. Says whether it was open. */
export function closeNewMessage(): boolean {
  if (!newMessageStore.get().open) return false;
  newMessageStore.set({ ...newMessageStore.get(), open: false });
  return true;
}

export function useNewMessage(): { open: boolean; nonce: number } {
  return useStoreState(newMessageStore);
}
