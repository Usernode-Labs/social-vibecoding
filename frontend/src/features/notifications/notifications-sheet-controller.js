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
 * their own (./notifications-project.js), read once the sheet is up.
 *
 * AN OPENING ON ONE PROJECT DOES NOT READ THE FEED. A read replaces the
 * feed's rows with its first page and re-seeds its cursors, and the person
 * may have paged the ordinary sheet and then followed a link to one project
 * while it was still open: "Show all" must hand that list back as it was.
 * So `onOpen` reads the feed only for an ordinary opening, and "Show all"
 * reads it only when this opening has not read it yet (it began on a
 * project), which is the read an ordinary opening would have made and
 * replaces nothing the person paged in while the sheet has been up. A
 * closed sheet forgets its project once it has left the screen, not while it
 * is still sliding away.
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
  // #7884: not when the opening is on one project (the header says why).
  onOpen: () => (window.NotificationsSheet?.project?.()
    ? undefined
    : Promise.resolve(window.Notifications?.refresh?.())),
});

/** The slug of the one project the sheet is showing, else null. */
NotificationsSheet.project = () => notificationsSheetStore.get().project || null;

const projectList = () => (typeof window !== 'undefined' ? window.Notifications?._project : null) || null;

/** Leave the one-project view: the store's flag and that project's list. */
function dropProject() {
  if (notificationsSheetStore.get().project != null) notificationsSheetStore.set({ project: null });
  projectList()?.close?.();
}

const presentSheet = NotificationsSheet.open;
const dismissSheet = NotificationsSheet.close;
// Whether the feed has been read since the sheet was last closed.
let feedRead = false;

/** `open()` is the ordinary sheet; `open({ project: slug })` is one project's. */
NotificationsSheet.open = (options) => {
  const project = options && typeof options.project === 'string' && options.project
    ? options.project : null;
  if (!project) dropProject();
  else if (notificationsSheetStore.get().project !== project) notificationsSheetStore.set({ project });
  presentSheet();
  // No panel to present in: nothing is showing, so no project is either.
  if (!NotificationsSheet.isOpen()) { dropProject(); return; }
  if (project) void projectList()?.open?.(project);
  else feedRead = true;
};

/** Closing forgets the project once the sheet has left the screen. */
NotificationsSheet.close = () => Promise.resolve(dismissSheet()).then(() => {
  if (NotificationsSheet.isOpen()) return;
  dropProject();
  feedRead = false;
});

/**
 * "Show all": the ordinary sheet again, in place. The feed was never
 * narrowed, so its rows and cursors are as they were; it is read only if
 * this opening has not read it yet.
 */
export function showAllNotifications() {
  dropProject();
  if (feedRead || !NotificationsSheet.isOpen()) return;
  feedRead = true;
  void window.Notifications?.refresh?.();
}

if (typeof window !== 'undefined') {
  window.NotificationsSheet = NotificationsSheet;
}
