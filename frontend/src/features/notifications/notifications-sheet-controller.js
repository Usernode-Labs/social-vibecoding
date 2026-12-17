/**
 * window.NotificationsSheet — presentation for the Notifications sheet.
 *
 * ── Why a sheet and not a screen ───────────────────────────────────────
 *
 * It was a full screen root with the header's back arrow pointing home. The
 * bell is reachable from EVERY screen, so "back" from it was a guess: open
 * it from a dev session and the arrow took you home, not to the session you
 * were reading. A sheet has no such question to answer — it presents over
 * whatever is on screen and dismisses back to exactly that.
 *
 * Rows still navigate away (`_onItemClick` writes `location.hash`), which is
 * why ./notifications.js calls `_dismissSheetForNav()` first: the sheet is
 * modal over the destination, so it has to be gone before the destination
 * arrives.
 *
 * The refresh moved here from the screen root's pull-to-refresh. A kit sheet
 * owns the vertical drag for its own dismiss gesture, so a pull-down inside
 * one cannot also mean "reload"; fetching on open is the same promise the
 * gesture made, minus the conflict.
 *
 * OPENING ONLY REFRESHES (#6527). Opening the sheet loads the latest rows and
 * marks nothing read: the badge and the Unread (N) count stay as they were
 * until the person clears something themselves (Mark all read, a row's clear,
 * opening a row). Opening used to clear what the bell counted (#6498), which
 * made a notification nobody had looked at leave Unread on every device.
 *
 * ONE PROJECT (#7884). `open({ project: slug })` presents the sheet showing
 * that project's notifications alone; a plain `open()` (the bell, a push,
 * `#notifications`) is always the ordinary sheet. Which of the two is up is
 * the store's `project`, written here BEFORE the sheet is presented so its
 * first frame is already the right list. The project's rows are a list of
 * their own (./notifications-project.js), read once the sheet is up: the
 * feed is refreshed on every opening as before (`onOpen`) and is never
 * narrowed, so "Show all" only has to drop the project. A closed sheet
 * forgets its project once it has left the screen, not while it is still
 * sliding away.
 */

import { createStandingSheet } from '../../lib/sheet';
import { notificationsSheetStore } from './notifications-sheet-store.js';

// A standing sheet (../../lib/sheet.ts): this is the name it is opened and
// closed by, and ./index.tsx presents it through `useSheet`.
export const NotificationsSheet = createStandingSheet({
  id: 'notifications-sheet',
  store: notificationsSheetStore,
  // Opening the sheet only refreshes it (#6527): the rows that arrived while
  // it was closed land on screen, and nothing is marked read. Reading is
  // explicit — Mark all read, a row's clear, or opening a row.
  onOpen: () => Promise.resolve(window.Notifications?.refresh?.()),
});

const projectList = () => (typeof window !== 'undefined' ? window.Notifications?._project : null) || null;

/** Leave the one-project view: the store's flag and that project's list. */
function dropProject() {
  if (notificationsSheetStore.get().project != null) notificationsSheetStore.set({ project: null });
  projectList()?.close?.();
}

const presentSheet = NotificationsSheet.open;
const dismissSheet = NotificationsSheet.close;

/** `open()` is the ordinary sheet; `open({ project: slug })` is one project's. */
NotificationsSheet.open = (options) => {
  const project = options && typeof options.project === 'string' && options.project
    ? options.project : null;
  if (!project) dropProject();
  else if (notificationsSheetStore.get().project !== project) notificationsSheetStore.set({ project });
  presentSheet();
  // After `onOpen`'s refresh of the feed: the project's list follows the
  // feed's reads, so this order saves it a second one.
  if (project && NotificationsSheet.isOpen()) void projectList()?.open?.(project);
};

/** Closing forgets the project once the sheet has left the screen. */
NotificationsSheet.close = () => Promise.resolve(dismissSheet()).then(() => {
  if (!NotificationsSheet.isOpen()) dropProject();
});

/** "Show all": the ordinary sheet again, in place. The feed was never narrowed. */
export function showAllNotifications() {
  dropProject();
}

if (typeof window !== 'undefined') {
  window.NotificationsSheet = NotificationsSheet;
}
