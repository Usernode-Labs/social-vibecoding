/**
 * WHAT THE THREAD HOST OFFERS THE PAGE IT HOLDS, AND WHO HOLDS IT (11 Dec
 * 2026; stage 3 of one thread host).
 *
 * The page in the host draws its own header pill (../dev-board/topic/
 * thread-exits.tsx) with × at its end. The page is mounted by AppView into
 * a leaf React never looks inside, so it is a separate tree: it reads the
 * host's actions here, at the moment of the press, rather than through a
 * context. (18 Nov 2026 to 11 Dec 2026 this was the Workshop's side panel's
 * own module, workshop/side-actions.ts.)
 *
 * ONE HOST AT A TIME. The page's ids (`#dev-topic-thread`, the thread's
 * `#gc-thread-*`, the detail slot's `#gc-spec-side-panel`) are document
 * ids, and AppView holds one open thread (`_devTopic`). So the host is a
 * single instance either view can mount: a host that claims it while
 * another holds it closes that one first, through the other's own close.
 * Today only the project Workshop mounts one (../dev-board/workshop/
 * side-panel.tsx); All workshop threads mounts the same host in stage 4.
 */

export interface ThreadHostActions {
  /** Close the host: its view lets the thread go. */
  close: () => void;
}

let current: ThreadHostActions | null = null;

/**
 * Take the one host for `actions` while a view holds it open. A host
 * already held by another view is closed first. Returns the release, which
 * gives it up only if it is still `actions`'s.
 */
export function claimThreadHost(actions: ThreadHostActions): () => void {
  const previous = current;
  current = actions;
  if (previous && previous !== actions) previous.close();
  return () => {
    if (current === actions) current = null;
  };
}

/** The open host's actions, or null when no host is open. */
export function threadHostActions(): ThreadHostActions | null {
  return current;
}
