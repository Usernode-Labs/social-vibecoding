/**
 * #4453 — a request's page, drawn as a Messages reply thread: the request as
 * the root post, where it stands under it, its specs hanging off it, then
 * one stream of replies in the order they were written.
 *
 * ── Two halves, two owners ────────────────────────────────────────────
 *
 * The REQUEST (who asked, its words, its claim and the change on it) is the
 * issue row, which `AppView._topicViewFor` turns into `TopicBody.request`
 * and the topic head draws (./request-head.tsx). The STREAM (the thread's
 * own messages and the GitHub comments merged into them) is the thread
 * transcript's, which `GroupChat.renderThread` publishes. The specs are in
 * the stream (a spec_share message, or Homeroom bot's spec comment on
 * GitHub) but drawn by the head, as cards under the request, so the stream
 * publishes them here as well (`requestThreadStore`).
 *
 * Everything below is pure, so both halves read one rule for which rows
 * are a spec and which are the same spec said twice.
 */

import { t } from '../../../lib/i18n/runtime';
import { createStore } from '../../../lib/plain-store.js';
import type { TranscriptMessage } from '../../group-chat/transcript-store';

/** The GitHub account Homeroom files and mirrors through, and its name on screen. */
export const BOT_NAME = 'Homeroom bot';

export function displayName(username: string): string {
  return /^usernode-bot$|^homeroom_bot$/i.test(username) ? BOT_NAME : username;
}

/** One spec, at its newest version, as its card under the request draws it. */
export interface RequestSpecCard {
  key: string;
  title: string;
  /** Null for the bot's GitHub copy, which carries no version. */
  version: number | null;
  by: string;
  /** `by` is a stand-in word, not a name: the card uses its unnamed wording. */
  byUnknown?: boolean;
  /** `by` is the chat's "System" stand-in: the row came with no author. */
  bySystem?: boolean;
  /** Papote #3: Homeroom bot's plan that stopped waiting for Build it, replaced by a newer one or not. */
  ended?: 'replaced' | 'stopped';
  at: string | null;
  time: string;
  timeTitle: string;
  /** What Read opens: a shared version, or the GitHub copy's own text. */
  read:
    | { kind: 'shared'; sessionId: number; version: number; previewTitle: string }
    | { kind: 'text'; title: string; markdown: string; html: string };
}

/**
 * The stream a request's page draws, from the rows the thread published:
 *
 *   - A spec posted on Homeroom is mirrored to GitHub by the bot ("**evan**
 *     posted a spec…", or the bot's own "Homeroom bot wrote a spec…"). Once
 *     the thread has the posting itself, the bot's copy is the same spec
 *     said twice, and it leaves the stream.
 *   - Without one, the bot's comment is the only place the spec is, so it
 *     stays: a spec card, and the line saying it was posted.
 *   - #6020: Homeroom's comment for a plan posted here ("**evan** posted a
 *     plan for this request (version 2)…", `planMirror`) leaves only where
 *     the thread has evan's own line for version 2. Another person's plan,
 *     or another version, never stands in for it: without its line, a
 *     comment that carries the plan is that plan's card, and a link-only one
 *     stays as it was written.
 *   - Overnight audit R02 (2 Nov 2026): the platform's record that the
 *     request was filed ("evan filed request #4: "Dark mode"", or in older
 *     rows the GitHub era's "evan created issue: "Dark mode" (#4)", both
 *     still parsed by the server) leaves too. The
 *     root post the page opens on already says who asked, what and when, so
 *     the line only repeated it, in a word the product no longer uses.
 */
const FILED_LINE = /^\S+ (?:created issue: ".*" \(#\d+\)|filed request #\d+: ".*")$/s;

/**
 * Whether a row is the platform's record of the request being filed: "X filed
 * request #4: "…"" from 15 Dec 2026, "X created issue: "…" (#4)" before.
 */
export function isFiledLine(m: TranscriptMessage): boolean {
  return m.kind === 'system' && FILED_LINE.test((m.systemText || '').trim());
}

export function requestStream(rows: TranscriptMessage[]): { rows: TranscriptMessage[]; specs: RequestSpecCard[] } {
  const shared = rows.some((m) => m.kind === 'spec_share' && !!m.specShare);
  const announced = (mirror: { author: string; version: number }) => rows.some((m) => m.kind === 'spec_share'
    && !!m.specShare && !m.specShare.sharedByUnknown
    && String(m.specShare.sharedBy).toLowerCase() === mirror.author.toLowerCase()
    && Number(m.specShare.version) === mirror.version);
  const kept = rows.filter((m) => {
    if (isFiledLine(m)) return false;
    if (m.kind !== 'github') return true;
    if (m.planMirror) return !announced(m.planMirror);
    return !(shared && m.githubSpec);
  });
  const specs: RequestSpecCard[] = [];
  const bySession = new Map<string, number>();
  for (const m of kept) {
    if (m.kind === 'spec_share' && m.specShare) {
      const s = m.specShare;
      const key = s.sessionId != null ? `s${s.sessionId}` : `t${s.title}`;
      const card: RequestSpecCard = {
        key,
        title: s.title,
        version: s.version,
        by: displayName(s.sharedBy),
        byUnknown: !!s.sharedByUnknown,
        ...(s.botNote === 'replaced' || s.botNote === 'stopped' ? { ended: s.botNote } : {}),
        at: m.at || null,
        time: m.time,
        timeTitle: m.timeTitle,
        read: { kind: 'shared', sessionId: Number(s.sessionId), version: s.version, previewTitle: s.previewTitle },
      };
      const at = bySession.get(key);
      if (at == null) { bySession.set(key, specs.length); specs.push(card); }
      else if ((specs[at].version || 0) <= s.version) specs[at] = card;
    } else if (m.kind === 'github' && m.githubSpec) {
      specs.push({
        key: `g${m.key || specs.length}`,
        title: m.githubSpec.title || t('project:topic.request.spec.untitled'),
        version: null,
        by: m.planMirror ? m.planMirror.author : displayName(m.username),
        bySystem: !m.planMirror && !!m.usernameMissing,
        at: m.at || null,
        time: m.time,
        timeTitle: m.timeTitle,
        read: { kind: 'text', title: m.githubSpec.title || t('project:topic.request.spec.untitled'), markdown: m.githubSpec.markdown, html: m.githubSpec.html },
      });
    }
  }
  return { rows: kept, specs };
}

/** The people in the stream: what "N replies" counts. */
export function replyCount(rows: TranscriptMessage[]): number {
  // #7216: a vote's reason drawn as a post is the vote's own words, not a
  // reply of the request's thread, so it counts as a vote line did.
  return rows.filter((m) => (m.kind === 'message' || (m.kind === 'github' && !m.githubSpec)) && !m.deleted && !m.voteReasonPost).length;
}

/** A claim, in the words of the page: "evan started working on this". */
export function eventText(m: TranscriptMessage): string {
  const text = m.systemText || '';
  const claimed = /^(\S+) claimed this (?:issue|request)$/.exec(text.trim());
  return claimed ? t('project:topic.request.stream.claimedPlain', { member: claimed[1] }) : text;
}

/**
 * Open a spec card's Read in the detail column beside the thread (#6230).
 * A shared spec is fetched by its session and version; a plan that exists
 * only in the card carries its own words.
 */
export function openRequestSpec(card: RequestSpecCard): Promise<void> | void {
  const detail = typeof window !== 'undefined' ? (window as any).UsernodeReact?.detail : null;
  if (!detail) return;
  if (card.read.kind === 'shared') {
    detail.open({
      kind: 'plan',
      ref: { sessionId: card.read.sessionId },
      version: card.read.version,
      payload: { title: card.read.previewTitle },
    });
    return;
  }
  detail.open({
    kind: 'plan',
    ref: {},
    version: null,
    payload: { title: card.read.title, markdown: card.read.markdown, html: card.read.html },
  });
}

/** Where a request is: the stepper's four stops. */
export type RequestStage = 'asked' | 'spec' | 'built' | 'voted';

/** Each stop and its label's message id, read where the stepper is drawn. */
export const STAGES: { key: RequestStage; label: string }[] = [
  { key: 'asked', label: 'project:topic.request.stage.asked' },
  { key: 'spec', label: 'project:topic.request.stage.spec' },
  { key: 'built', label: 'project:topic.request.stage.built' },
  { key: 'voted', label: 'project:topic.request.stage.voted' },
];

/**
 * The stage, from what the issue row knows (a change underway or in review
 * is Built, merged is Voted in) and what the stream knows (a spec posted is
 * Spec). The row's own stage wins when it is further on.
 */
export function requestStage(fromRow: RequestStage, specs: number): RequestStage {
  if (fromRow === 'asked' && specs > 0) return 'spec';
  return fromRow;
}

/** The newest spec's version, for "Plan v2 is ready for comments." */
export function newestSpecVersion(specs: RequestSpecCard[]): number | null {
  const versions = specs.map((s) => s.version).filter((v): v is number => v != null);
  return versions.length ? Math.max(...versions) : null;
}

/**
 * 1 Dec 2026 (the decision sits at the foot): Homeroom bot's overlap note on
 * this request (#6211) while its choices wait for the person it asks. The
 * request's foot draws the question and the choices (./request-ask.tsx
 * FootAsk); the note in the replies keeps its words and points there.
 */
export interface RequestAsk {
  /** The note's message, which a choice is sent for (GroupChat.decideBotOffer). */
  messageId: number;
  /** Its card's id. */
  offerId: number | null;
  /** What the read found ('duplicate', 'part_of', 'overlaps'), or null from a note that did not say. */
  overlap: string | null;
  /** The other request's number, or null from a note that did not say. */
  other: number | null;
  actions: { id: 'yes' | 'no' | 'first'; label: string; primary: boolean }[];
}

/** Pure: the newest overlap note still asking the reader, from the stream's rows, or null. */
export function requestAsk(rows: readonly TranscriptMessage[]): RequestAsk | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const m = rows[i];
    const offer = m.botOffer;
    if (!offer || offer.kind !== 'overlap' || !offer.forMe || offer.status !== 'open' || !offer.actions.length) continue;
    const messageId = Number(m.id);
    if (!Number.isSafeInteger(messageId) || messageId <= 0) continue;
    return {
      messageId,
      offerId: Number(offer.id) > 0 ? Number(offer.id) : null,
      overlap: offer.overlap || null,
      other: Number(offer.other) > 0 ? Number(offer.other) : null,
      actions: offer.actions.map((a) => ({ id: a.id, label: a.label, primary: !!a.primary })),
    };
  }
  return null;
}

function sameAsk(a: RequestAsk | null | undefined, b: RequestAsk | null): boolean {
  if (!a || !b) return !a && !b;
  return a.messageId === b.messageId && a.offerId === b.offerId && a.overlap === b.overlap && a.other === b.other
    && a.actions.length === b.actions.length && a.actions.every((x, i) => x.id === b.actions[i].id && x.label === b.actions[i].label);
}

export interface RequestThreadState {
  /** The request the rows are for, so a page left behind is not read as this one. */
  number: number | null;
  specs: RequestSpecCard[];
  /** The overlap note still asking the reader, which the foot draws (`requestAsk`). */
  ask?: RequestAsk | null;
}

export const requestThreadStore = createStore<RequestThreadState>({ number: null, specs: [], ask: null });

/** Called by `GroupChat.renderThread` (through mount.ts) on every render of a request's stream. */
export function publishRequestThread(number: number, rows: TranscriptMessage[]): void {
  const { specs } = requestStream(rows);
  const ask = requestAsk(rows);
  const prev = requestThreadStore.get();
  // The transcript republishes on every reaction and typing tick; keep the
  // head's store still unless the specs or the question themselves moved.
  const same = prev.number === number && prev.specs.length === specs.length
    && prev.specs.every((s, i) => s.key === specs[i].key && s.version === specs[i].version && s.title === specs[i].title && s.time === specs[i].time
      && s.ended === specs[i].ended)
    && sameAsk(prev.ask, ask);
  if (!same) requestThreadStore.set({ number, specs, ask });
}

/**
 * The overlap note the request's foot is drawing right now, by message id.
 * While it is, the note's own buttons in the replies give way to a line that
 * points at the foot (../../group-chat/transcript.tsx); with no foot to draw
 * it (a change is being built, say), the note keeps its buttons.
 */
export const footAskStore = createStore<{ messageId: number | null }>({ messageId: null });

export function carryAsk(messageId: number | null): void {
  if (footAskStore.get().messageId !== messageId) footAskStore.set({ messageId });
}

/** Asks the foot to open the choices of the note `detail` (its message id) and bring them into view. */
export const OPEN_ASK_EVENT = 'request-foot-ask-open';

/**
 * 1 Nov 2026 (one page per thread): the changes in the open request's
 * thread, by session id, with their numbers: what a row written on one of
 * them is tagged with in the request's one discussion (RequestRows).
 * Published by the request's head (./request-head.tsx) once its thread is
 * read.
 */
export interface RequestChangesState {
  number: number | null;
  numbers: Record<number, number | null>;
  /**
   * #6236: each change's title, by session id, for the line under the
   * bot's "It's up for a vote" post that names the change and offers See
   * the vote (../../group-chat/vote-card.tsx VoteLine).
   */
  titles: Record<number, string | null>;
  /** Phone review #116: the changes that are live, whose line says See the change. */
  live?: Record<number, boolean>;
}

export const requestChangesStore = createStore<RequestChangesState>({ number: null, numbers: {}, titles: {}, live: {} });

export function publishRequestChanges(number: number, changes: readonly { id: number; number: number | null; title?: string | null; state?: string | null }[]): void {
  const numbers: Record<number, number | null> = {};
  const titles: Record<number, string | null> = {};
  const live: Record<number, boolean> = {};
  for (const c of changes) {
    numbers[Number(c.id)] = c.number == null ? null : Number(c.number);
    titles[Number(c.id)] = c.title ? String(c.title) : null;
    if (c.state === 'merged') live[Number(c.id)] = true;
  }
  const prev = requestChangesStore.get();
  if (prev.number === number && JSON.stringify(prev.numbers) === JSON.stringify(numbers)
    && JSON.stringify(prev.titles) === JSON.stringify(titles)
    && JSON.stringify(prev.live || {}) === JSON.stringify(live)) return;
  requestChangesStore.set({ number, numbers, titles, live });
}
