/**
 * A THREAD DRAWN IN THE COLUMN ITSELF, NOT FRAMED (12 Dec 2026; stage 4a of
 * one thread host).
 *
 * The column beside All workshop threads' list frames a whole second copy of
 * the platform for every page it shows (`/?panel=1#<route>`, ./controller.ts
 * "Why the panel is the platform, framed"), because a thread used to belong
 * to the one project AppView had loaded. Stages 1 to 3 gave a request's, a
 * change's or a decision's page its own project (AppView._topicApp,
 * `_recordTopicProject`), keyed its reads and live updates by it, and moved
 * the host it is drawn in into ../thread-host/, which either view mounts.
 *
 * So the column draws those three itself: the shared host, in this
 * document, with the item's project recorded for its thread, wearing the
 * look the framed page wore (stage 4b, compared style for style). Since
 * stage 5 (12 Dec 2026) that is the only way: no switch frames an item, a
 * framed conversation hands a link to one up to the column
 * (./embedded.ts forward), and when an item's project or change will not
 * read, the column says so in its place, with the way back to the list
 * (./column-thread.tsx ColumnThreadFailed). A
 * conversation is still framed (Messages threads are out of this work's
 * scope).
 *
 * Pure, and no React: the controller reads it to decide, ./column-thread.tsx
 * draws what it decided.
 */

import { workshopItemOf } from './routes';

/**
 * The thread the column draws itself for `route`: the item's project, and the
 * item, by its own id; a change addressed by its pull request number carries
 * that number instead (`pr`), with its session when the row knew it
 * (`dev/changes/<N>/<session>`, ../ai/door.ts botItemRoute), and
 * ./column-thread.tsx resolves the rest.
 */
export interface NativeThread {
  slug: string;
  kind: 'issue' | 'proposal' | 'gov';
  /** The item's own id; null for a change known so far only by its number. */
  id: number | null;
  /** A change's pull request number, when that is what the route named. */
  pr: number | null;
}

/** The thread the column draws itself for `route`, or null: not an item (a conversation is framed). */
export function nativeThreadOf(route: string | null | undefined): NativeThread | null {
  const item = workshopItemOf(route);
  if (!item) return null;
  if (item.ref) return { slug: item.slug, kind: item.ref.kind, id: item.ref.id, pr: null };
  if (!item.pr) return null;
  const session = /^app\/[^/]+\/dev\/changes\/\d+\/([1-9]\d{0,15})(?:[/?]|$)/.exec(String(route || ''));
  return { slug: item.slug, kind: 'proposal', id: session ? Number(session[1]) : null, pr: item.pr };
}

/** The same thread: a column already drawing it is not redrawn. */
export function sameThread(a: NativeThread | null | undefined, b: NativeThread | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.slug !== b.slug || a.kind !== b.kind) return false;
  if (a.id && b.id) return a.id === b.id;
  return !!a.pr && a.pr === b.pr;
}
