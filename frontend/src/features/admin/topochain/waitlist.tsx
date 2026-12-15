'use strict';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { fetchJson, send } from './api.ts';
import { countryLabel } from './countries.ts';
import { BTN } from './tokens.ts';
import {
  Badge, CheckField, EmptyState, ErrorState, Field, Figures, FormError, Input, List, LoadMore, Pager, Panel, ScreenHeader,
  Segmented, Select, SettingRow, SettingsGroup, Skeleton, TabPanel, Tabs, Textarea, fmt,
} from './ui.tsx';
import type { Figure } from './ui.tsx';
import type { Column, PageMeta } from './ui.tsx';
import { useWaitlistOptions } from '../../auth/waitlist-shared.tsx';
import type { WaitlistOptions } from '../../auth/waitlist-shared.tsx';

// Waitlist — the platform waitlist (email-keyed queue, admitted one row at a
// time) and the block-producer queue (users who asked to produce blocks),
// stacked on one screen.
//
// ── What "release" was, and why it is "Admit" now (#1544) ──────────────
//
// Both queues used to call their action "Release", which is the name of the
// SERVER route and of nothing a person does. Feedback said so plainly: "not
// clear what release means". The two actions are not even the same kind of
// thing — one lets somebody into the platform, the other hands a phone its
// block-producer key — so one word for both could only ever be vague.
//
// The wording is the only thing that moved. `POST …/:id/release`, the
// `released_at` column, the `?status=released` filter value and the
// `waitlist_released` mail kind are all untouched: renaming a route to match
// a label is how a deploy breaks a bookmark, and the label is what the
// feedback was about. The filter's OPTION reads "Admitted" while still
// sending `status=released`.
//
// ── React-owned (#1120 slice 28) ──────────────────────────────────────
//
// Fifth screen through the portal seam, and the first with a PAGER — two of
// them, over two independently filtered lists that share one screen. The
// innerHTML version kept a `_waitlist` and a `_bpq` module global apiece
// (page, perPage, status, items, meta, error), repainted each table by id,
// and re-wired the pager's two buttons after every repaint because the markup
// they lived in had just been replaced. Both lists are one <Queue> component
// here, instantiated twice; the pager wiring is a prop.
//
// The survey-answers block keeps its rule verbatim: a signup's `made_url` is
// rendered as SELECTABLE TEXT, never an anchor. esc() alone would not stop a
// `javascript:` scheme, and no admin screen in this module renders an
// API-supplied URL as a clickable href.
//
// Ids are like-for-like — `admin-topo-wl-*` and `admin-topo-bpq-*`, including
// the two status selects and the `data-release-wl` / `data-release-bp` hooks.
// The sort select and the Export CSV button are the additions, and they
// follow the same naming, as do the search box (`admin-topo-wl-search`) and
// the batch-admit tool (`admin-topo-wl-batch*`) that came after them.

const STATUSES = ['pending', 'released', 'duplicate', 'all'] as const;
type Status = typeof STATUSES[number];

// The labels an admin reads, per queue. The VALUES are the server's and do
// not move: `pending` / `released` / `duplicate` are what `?status=` accepts,
// so these maps are presentation only. The two queues need different words
// because the two actions do different things to different subjects. The
// block-producer queue has no duplicates, so its map is partial: the options
// a select shows are the keys of the map it is given.
const WL_STATUS_LABELS: Record<Status, string> = {
  pending: 'Waiting',
  released: 'Admitted',
  duplicate: 'Duplicates',
  all: 'All',
};
const BP_STATUS_LABELS: Partial<Record<Status, string>> = {
  pending: 'Waiting',
  released: 'Enabled',
  all: 'All',
};

// A second, optional narrowing on the waitlist queue: rows whose address is
// proved, and rows that brought somebody in. Both are FILTERS an admin
// chooses, not an automatic ranking — nothing on this screen reorders the
// queue by itself.
const ONLY = ['any', 'confirmed', 'invited'] as const;
type Only = typeof ONLY[number];
const ONLY_LABELS: Record<Only, string> = {
  any: 'Everyone',
  confirmed: 'Confirmed address only',
  invited: 'Brought someone in',
};
// The same three on a toggle, where the words must be short; the full label
// is each option's tooltip.
const ONLY_SHORT: Record<Only, string> = {
  any: 'Everyone',
  confirmed: 'Confirmed',
  invited: 'Brought someone',
};

// The queue's order, as a lens the admin picks rather than a ranking the
// screen applies. `waiting` is the default and sends NO `sort` param, which
// is the server's own FIFO ordering (pending first, oldest signup first).
// `answered` asks the server for its coarse "filled more in" ordering, which
// is explicitly not a score — see services/waitlist-signals.js.
const SORTS = ['waiting', 'answered'] as const;
type Sort = typeof SORTS[number];
const SORT_LABELS: Record<Sort, string> = {
  waiting: 'Longest waiting',
  answered: 'Most answered',
};

const topo = () => (window as any).AdminTopochain;
const canWrite = () => !!topo()?.canWrite();

type WaitlistRow = {
  id: number;
  /** Null on a phone row (#4223): joined from Home with a verified phone, no email. */
  email: string | null;
  phone_only?: boolean;
  /** The phone row's number, its last four digits at most. */
  phone_last4?: string | null;
  /** A phone row waiting on outbound SMS (#4096): it cannot be admitted yet. */
  needs_sms?: boolean;
  confirmed_at?: string | null;
  submitted_at?: string | null;
  released_at?: string | null;
  linked_username?: string | null;
  has_platform_access?: boolean;
  /** Marked as a duplicate (Admin › Waitlist): when, by whom, and their note. */
  duplicate_at?: string | null;
  duplicate_note?: string | null;
  duplicate_by_username?: string | null;
  answers?: Answers | null;
  /** Who used this row's invite link to sign up, if anyone. */
  invited_by?: number | null;
  invited_by_email?: string | null;
  /** The one "you're in" mail admitting sends, if a delivery was recorded. */
  invite_email?: { status?: string | null; created_at?: string | null; error?: string | null } | null;
  /**
   * The two reminders to an admitted person who has not signed in
   * (services/waitlist-reminders.js): when each went, what its newest
   * delivery says, and whether they stopped them from the link in one.
   */
  reminders?: {
    first?: ReminderMail | null;
    last?: ReminderMail | null;
    stopped_at?: string | null;
  } | null;
  /** Facts about what this signup did. Deliberately carries no score. */
  signals?: {
    confirmed: boolean;
    verified: string[];
    sections: string[];
    /**
     * How many survey sections EXIST, alongside how many were answered. The
     * denominator used to be typed in here and had drifted a section behind
     * the server, so the column claimed "6/6 answered" for a row that had
     * answered six of seven.
     */
    sections_total?: number;
    invited: number;
  };
};

type ReminderMail = { sent_at?: string | null; status?: string | null };

type BpRow = {
  id: number;
  username?: string | null;
  display_name?: string | null;
  email?: string | null;
  bp_requested_at?: string | null;
  bp_released_at?: string | null;
};

type Answers = {
  made_url?: string;
  made_note?: string;
  country?: string;
  city?: string;
  discovery?: { source?: string; detail?: string };
  referrer_handle?: string;
  group?: { name?: string; size?: string; role?: string; tools?: string[]; need?: string };
  loss?: { had?: string; product?: string; kind?: string[]; story?: string };
  verified?: Record<string, string>;
  handles?: Record<string, string>;
  /** A self-report, kept apart from `verified`, which OAuth actually proves. */
  followed_claim?: boolean;
  /**
   * LEGACY. The stage-2 form collected up to five typed addresses before the
   * share link replaced them. Nothing writes this any more, but rows that
   * predate the change still carry it and an admin reading one should still
   * see what that person typed.
   */
  invites?: string[];
  [key: string]: unknown;
};

// How long a row has been sitting there, in the unit a person would say it
// in. Ported from admin-staging-reap.tsx, which needed the same thing for the
// same reason: an absolute timestamp answers "when", and the question about a
// queue is "how long". The exact time stays available in the cell's `title`.
function ago(iso?: string | null): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return null;
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function StatusSelect(
  { id, label, value, labels, onChange }: {
    id: string;
    label: string;
    value: Status;
    labels: Partial<Record<Status, string>>;
    onChange: (s: Status) => void;
  },
) {
  // Three choices on the block-producer queue, four here: the options come
  // from the labels the queue gave, in the order it gave them.
  return (
    <Segmented<Status>
      id={id}
      label={label}
      value={value}
      options={(Object.keys(labels) as Status[]).map((v) => ({ value: v, label: labels[v] as string }))}
      onChange={onChange}
    />
  );
}

// The stored answers are CODES (`x`, `lt10`, `shutdown`), and the map from
// code to sentence lives on the server, served to the join form at
// /api/public/waitlist/options. Reading it here means the admin screen and
// the form cannot disagree about what an answer said.
//
// The fallback is the code itself, deliberately: the options request can fail
// or simply not have landed yet, and a row that reads `lt10` is still a row
// an admin can work with. Blanking the field would be worse.
function labelFor(map: Record<string, string> | undefined, code?: string | null): string {
  if (!code) return '';
  return (map && map[code]) || code;
}

// Keys this component knows how to label. Everything else is shown verbatim
// under "Other answers" rather than dropped: an answers blob spans several
// schema versions, and an admin reading a row is entitled to see what is
// actually stored in it. `_version` is excluded because it is bookkeeping.
const KNOWN_ANSWER_KEYS = new Set([
  '_version', 'made_url', 'made_note', 'country', 'city', 'discovery',
  'referrer_handle', 'group', 'loss', 'verified', 'handles', 'followed_claim',
  'invites',
]);

// An unknown value as TEXT, never as markup. Objects are JSON so a nested
// blob is at least readable; React escapes whatever comes out.
function asText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

// Human-readable rendering of a signup's two-stage survey answers
// (waitlist_signups.answers — stage 1 at join, stage 2 merged in later).
function SurveyAnswers({ answers, options }: { answers: Answers; options?: WaitlistOptions | null }) {
  const lines: ReactNode[] = [];
  const line = (label: string, value: ReactNode) => {
    if (value) {
      lines.push(
        <div key={label}>
          {/* The separating space lives INSIDE the label span rather than
              between two children: a whitespace-only JSX expression cannot
              survive hydration (React #418), and the span carries only a
              colour, so the space renders identically either side of it. */}
          <span className="text-zinc-500 dark:text-zinc-400">{`${label}: `}</span>
          {value}
        </div>,
      );
    }
  };
  const a = answers;
  const o = options || null;
  if (a.made_url) {
    // Selectable text, not an anchor — this screen never renders an
    // API-supplied URL as a clickable href (escaping alone would not stop a
    // `javascript:` scheme). Admins can copy the URL out.
    line('Made', (
      <>
        <span className="select-all break-all">{a.made_url}</span>
        {a.made_note ? ` (${a.made_note})` : ''}
      </>
    ));
  }
  // The country half is a stored CODE — rendered through countryLabel so an
  // admin reads "Germany" rather than "DE", and "Elsewhere in Latin America
  // (region)" rather than "X-LA", which is a retired region answer and not
  // Laos. `city` is free text and passes through untouched. Still a plain
  // text child either way, so React escapes it and the module's rule that no
  // answer is ever an anchor is untouched.
  if (a.country || a.city) {
    line('Where', [a.city, a.country ? countryLabel(a.country) : ''].filter(Boolean).join(', '));
  }
  if (a.discovery && a.discovery.source) {
    const source = labelFor(o?.discovery_sources, a.discovery.source);
    line('Found us', source + (a.discovery.detail ? ` (${a.discovery.detail})` : ''));
  }
  if (a.referrer_handle) line('Referred by', a.referrer_handle);
  if (a.group && Object.keys(a.group).length) {
    const g = a.group;
    line('Group', [
      g.name,
      labelFor(o?.group_sizes, g.size),
      labelFor(o?.group_roles, g.role),
      (g.tools || []).map((t) => labelFor(o?.group_tools, t)).filter(Boolean).join(' / '),
    ].filter(Boolean).join(' · '));
    if (g.need) line('Group need', g.need);
  }
  if (a.loss && Object.keys(a.loss).length) {
    const l = a.loss;
    line('Lost a tool', [
      labelFor(o?.loss_answers, l.had),
      l.product,
      (l.kind || []).map((k) => labelFor(o?.loss_kinds, k)).filter(Boolean).join(' / '),
    ].filter(Boolean).join(' · '));
    if (l.story) line('Loss story', l.story);
  }
  if (a.verified && Object.keys(a.verified).length) {
    line('Verified', Object.entries(a.verified).map(([pf, h]) => (
      <span key={pf} className="text-emerald-700 dark:text-emerald-400">{`✓ ${pf} · ${h}  `}</span>
    )));
  }
  if (a.handles && Object.keys(a.handles).length) {
    line('Handles', Object.entries(a.handles).map(([pf, h]) => `${pf}: ${h}`).join(' · '));
  }
  // A CLAIM, and the copy says so. No network will confirm a follow for us
  // (see the note on `followed_claim` in services/waitlist-questions.js), so
  // an admin must not read this beside `Verified` and think we checked.
  if (a.followed_claim) line('Follow', 'Says they follow us (not verified)');
  // Legacy rows only — see Answers.invites. New signups record who they
  // brought in through invited_by, which surfaces in the Referrals column.
  if (Array.isArray(a.invites) && a.invites.length) {
    line('Invites (typed)', a.invites.join(', '));
  }
  const other = Object.keys(a).filter((k) => !KNOWN_ANSWER_KEYS.has(k)).sort();
  if (other.length) {
    line('Other answers', other.map((k) => `${k}: ${asText(a[k])}`).join(' · '));
  }
  if (!lines.length) return <div className="text-zinc-500 dark:text-zinc-400">No survey answers.</div>;
  return <>{lines}</>;
}

// What the row's own delivery record says about the one mail admitting sends.
// Null on every row in a staging clone: mail_deliveries is staging:private,
// so the table is copied schema-only and the seed writes its own fixtures.
function inviteMailLine(row: WaitlistRow): string | null {
  const m = row.invite_email;
  if (!m || !m.status) {
    if (!row.released_at) return null;
    return 'No delivery recorded.';
  }
  const when = m.created_at ? ` (${fmt(m.created_at)})` : '';
  if (m.status === 'sent') return `Sent${when}`;
  return `${m.status}${when}${m.error ? `: ${m.error}` : ''}`;
}

// The duplicate mark: when an admin set it and, when the account still
// exists, who. Null on a row that is not marked.
function duplicateLine(row: WaitlistRow): string | null {
  if (!row.duplicate_at) return null;
  return [fmt(row.duplicate_at), row.duplicate_by_username ? `by ${row.duplicate_by_username}` : null]
    .filter(Boolean).join(', ');
}

// What the Status badge's hover says: who and when, and the note if any.
function duplicateTitle(row: WaitlistRow): string {
  return `Marked as a duplicate${duplicateLine(row) ? ` on ${duplicateLine(row)}` : ''}`
    + `${row.duplicate_note ? `. Note: ${row.duplicate_note}` : ''}`;
}

// One reminder's line: when it went, and what its delivery says when that is
// not plain "sent". Null before it went.
function reminderLine(m?: ReminderMail | null): string | null {
  if (!m || !m.sent_at) return null;
  const when = fmt(m.sent_at);
  if (!m.status || m.status === 'sent') return `Sent ${when}`;
  return `${when} (${m.status})`;
}

// "Send a reminder now" (POST /api/v4/admin/waitlist/:id/remind): the row's
// next reminder, now. The server refuses one that signed in, stopped them,
// or had both, and says which; the line under the button shows that or what
// the send did.
function RemindNow({ row, onSent }: { row: WaitlistRow; onSent: () => void }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const r = row.reminders || {};
  const next = r.first?.sent_at ? 'the last reminder' : 'the first reminder';
  const remind = useCallback(async () => {
    if (!canWrite() || busy) return;
    const okd = await topo()._confirm({
      title: `Send ${next} to ${signupLabel(row)} now?`,
      message: 'It goes now, whatever the usual spacing, even when reminders are off or in dry run. '
        + 'Nobody gets more than two.',
      confirmLabel: 'Send now',
    });
    if (!okd) return;
    setBusy(true);
    const { ok, data } = await send('POST', `/api/v4/admin/waitlist/${row.id}/remind`);
    setBusy(false);
    if (!ok || !data?.success) { setSaid(data?.error || 'Could not send the reminder.'); return; }
    const status = data.data?.status;
    const which = data.data?.reminder === 2 ? 'the last reminder' : 'the first reminder';
    if (!status || status === 'sent' || status === 'skipped_staging') setSaid(`Sent ${which}.`);
    else if (data.data?.owed_again) setSaid(`Not sent (${status}). It is owed again, and the clock will try later.`);
    else setSaid(`${which.charAt(0).toUpperCase()}${which.slice(1)} did not go out (${status}). It counts as sent.`);
    onSent();
  }, [busy, next, row, onSent]);
  return (
    <div className="pt-1">
      <button
        data-remind-wl={row.id}
        type="button"
        className={BTN.row}
        disabled={busy}
        onClick={remind}
      >
        Send a reminder now
      </button>
      {said ? <p data-remind-wl-said={row.id} className="mt-1 text-zinc-500 dark:text-zinc-400">{said}</p> : null}
    </div>
  );
}

// The expandable block under a waitlist row: the dates the columns compress,
// what happened to the admit mail and its reminders, and the survey answers.
// It is a component rather than a fragment the column builder returns
// because it reads the shared options fetch, and a hook needs a component to
// live in.
function WaitlistDetails({ row, reload, bare }: { row: WaitlistRow; reload?: () => void; bare?: boolean }) {
  const options = useWaitlistOptions();
  const mail = inviteMailLine(row);
  const reminders = row.reminders || {};
  const admitted = !!row.released_at && !row.phone_only;
  const detail = (label: string, value: ReactNode) => (value ? (
    <div key={label}>
      <span className="text-zinc-500 dark:text-zinc-400">{`${label}: `}</span>
      {value}
    </div>
  ) : null);
  const facts = (
    <>
        {detail('Signed up', fmt(row.submitted_at))}
        {row.phone_only
          ? detail('Joined with', `A verified phone${row.phone_last4 ? ` ending ${row.phone_last4}` : ''}, no email`)
          : detail('Address confirmed', row.confirmed_at
            ? fmt(row.confirmed_at)
            : 'Never. The link in the join email was not followed.')}
        {detail('Admitted', row.released_at ? fmt(row.released_at) : 'Not yet.')}
        {detail('Marked duplicate', duplicateLine(row))}
        {detail('Duplicate note', row.duplicate_note || null)}
        {detail('Admit email', mail)}
        {admitted ? detail('Reminder 1', reminderLine(reminders.first) || 'Not sent.') : null}
        {admitted ? detail('Reminder 2', reminderLine(reminders.last) || 'Not sent.') : null}
        {admitted ? detail('Reminders stopped', reminders.stopped_at
          ? `Yes, from the link in one (${fmt(reminders.stopped_at)})`
          : 'No') : null}
        {admitted && reload && canWrite() && !reminders.stopped_at && !(reminders.first?.sent_at && reminders.last?.sent_at)
          ? <RemindNow row={row} onSent={reload} />
          : null}
        {detail('Invite link used by', row.signals?.invited
          ? `${row.signals.invited} signup${row.signals.invited === 1 ? '' : 's'}`
          : null)}
        {detail('Came from', row.invited_by_email
          || (row.invited_by ? `signup #${row.invited_by}` : null))}
        <SurveyAnswers answers={row.answers || {}} options={options} />
    </>
  );
  // In the list, the row's own arrow opens this (ui.tsx `List`, `details`), so
  // it is the facts alone; anywhere else it folds itself.
  if (bare) return <div className="text-xs space-y-1 text-zinc-600 dark:text-zinc-300">{facts}</div>;
  return (
    <details className="text-xs">
      <summary className="cursor-pointer select-none text-zinc-500 dark:text-zinc-400 min-h-[36px] flex items-center">
        Details
      </summary>
      <div className="mt-1 space-y-0.5 text-zinc-600 dark:text-zinc-300">{facts}</div>
    </details>
  );
}

// One filtered, paged queue. Both lists on this screen are this component:
// they differ only in their endpoint, their columns and what admitting means.
function Queue<T>({
  hostId, title, subtitle, filterId, filterLabel, statusLabels, endpoint, columns,
  rowKey, empty, errorTitle, actions, extra, onlyFilterId, sortId, exportCsv,
  deleteAction, markAction, analytics, panel, search, toolbar, refreshKey, inline, show, details, endless,
}: {
  hostId: string;
  title: string;
  subtitle: string;
  filterId: string;
  filterLabel: string;
  statusLabels: Partial<Record<Status, string>>;
  endpoint: string;
  columns: Column<T>[];
  rowKey: (item: T) => string | number;
  /**
   * The empty state, as a function of the filters that produced it. A single
   * pair of strings could only describe the unfiltered case, so "no rows"
   * under `only=confirmed` read as "nobody has signed up" when what it meant
   * was "nobody waiting has confirmed their address" — and the way out (widen
   * the filter) was exactly what the message failed to mention.
   */
  empty: (state: { status: Status; only: Only; q: string }) => { title: string; body: string };
  errorTitle: string;
  actions?: (item: T, reload: () => void) => ReactNode;
  extra?: (item: T, reload: () => void) => ReactNode;
  /**
   * No pages: the rest of the list comes as its foot scrolls into view, under
   * the rows already shown (ui.tsx `LoadMore`). The word is what a row is
   * ("people"), for "Showing 50 of 383 people".
   */
  endless?: string;
  /** More about a row, behind the row's arrow (ui.tsx `List`). */
  details?: (item: T, reload: () => void) => ReactNode;
  /** Set to render the second `?only=` narrowing. Omitted: no second select. */
  onlyFilterId?: string;
  /** Set to render the order select. Omitted: the server's FIFO order only. */
  sortId?: string;
  /**
   * A CSV endpoint that takes the same `?status=` / `?only=` filters, set
   * only for an admin allowed to download it. Renders "Export CSV", which
   * downloads EVERY row the filters select rather than the page on screen.
   */
  exportCsv?: { id: string; path: string };
  /**
   * Turns on a checkbox per row plus a "Delete N selected" header button,
   * set only for an admin allowed to write. Omitted: no selection column,
   * same as before this existed.
   */
  deleteAction?: {
    bulkPath: string;
    itemLabel: (item: T) => string;
    confirmTitle: (n: number) => string;
    confirmMessage: (n: number) => string;
  };
  /**
   * Turns on the same row selection for marking duplicates, without a
   * delete. Under the Duplicates filter the same selection unmarks instead.
   * `done` clears the selection and reloads the page on screen.
   */
  markAction?: {
    onMark: (ids: Array<string | number>, done: () => void) => void;
    onUnmark: (ids: Array<string | number>, done: () => void) => void;
    itemLabel: (item: T) => string;
  };
  /**
   * Renders "Analytics" immediately before Export CSV, set only where a
   * dashboard exists for this queue. `onClick` is a toggle, not a route —
   * the caller owns the boolean that decides whether `panel` renders.
   */
  analytics?: { id: string; onClick: () => void };
  /**
   * Arbitrary content shown between the header and the table, the same slot
   * onchain-accounts.tsx's `#admin-topo-oa-form` fills for its import panel.
   */
  panel?: ReactNode;
  /**
   * Set to render a search box directly above the table, sent as `?q=` with
   * the other filters (and so carried into Export CSV too). Omitted: none.
   */
  search?: { id: string; label: string; placeholder: string };
  /** More header controls, rendered ahead of Analytics. */
  toolbar?: ReactNode;
  /** Bump to reload the page on screen, e.g. after something else admitted rows. */
  refreshKey?: number;
  /**
   * Under a screen's own header and tabs: no header of the queue's, and the
   * search, the filters and the actions in one bar over the table they act on.
   */
  inline?: boolean;
  /** Set the status filter from outside (a figure pressed); `n` changes per press. */
  show?: { status: Status; n: number };
}) {
  const [status, setStatus] = useState<Status>('pending');
  const [only, setOnly] = useState<Only>('any');
  const [sort, setSort] = useState<Sort>('waiting');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<T[] | null>(null);
  const [meta, setMeta] = useState<PageMeta | null>(null);
  const [error, setError] = useState<{ status: number; message: string | null } | null>(null);
  const [selected, setSelected] = useState<Set<string | number>>(new Set());
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  // A new page or a changed filter is a different set of rows, so a
  // selection made under the old ones no longer means anything.
  useEffect(() => { setSelected(new Set()); }, [status, only, sort, q, page]);

  // The filters alone, shared by the page fetch and the export so the file
  // always holds the rows the selects describe.
  const filterParams = useCallback(() => {
    const params = new URLSearchParams();
    if (status !== 'all') params.set('status', status);
    if (onlyFilterId && only !== 'any') params.set('only', only);
    if (search && q) params.set('q', q);
    return params;
  }, [only, onlyFilterId, q, search, status]);

  const fetchPage = useCallback((p: number) => {
    const params = filterParams();
    params.set('page', String(p));
    params.set('per_page', '50');
    // `waiting` is the absence of a sort param, not a value the server knows.
    if (sortId && sort === 'answered') params.set('sort', 'answered');
    return fetchJson(`${endpoint}?${params}`);
  }, [endpoint, filterParams, sort, sortId]);

  // An endless list keeps how far it has read here, not in `page`: reading on
  // must not be a reason to read everything again. A changed filter starts
  // over; this effect is declared before the one that loads, so it runs first.
  const reach = useRef(1);
  const reading = useRef(false);
  useEffect(() => { reach.current = 1; }, [status, only, sort, q]);

  // Everything on screen, read again: one page of a paged list, or every page
  // an endless one has reached, so a row admitted or deleted far down goes
  // without the reader being sent back to the top.
  const load = useCallback(async () => {
    const from = endless ? 1 : page;
    const upto = endless ? reach.current : page;
    let rows: T[] = [];
    let last: PageMeta | null = null;
    for (let p = from; p <= upto; p += 1) {
      const res = await fetchPage(p);
      if (!alive.current) return;
      if (!(res.ok && res.data?.success)) {
        setItems([]);
        setMeta(null);
        setError({ status: res.status, message: (res.data && res.data.error) || null });
        return;
      }
      rows = rows.concat(res.data.data);
      last = res.data.meta || null;
      // The list got shorter than what was reached: stop at its end.
      if (last && p >= last.total_pages) { reach.current = Math.max(1, Math.min(reach.current, last.total_pages)); break; }
    }
    setItems(rows);
    setMeta(last);
    setError(null);
  }, [endless, fetchPage, page]);

  const hasMore = !!endless && !!meta && meta.page < meta.total_pages;
  const more = useCallback(async () => {
    if (!hasMore || reading.current) return;
    reading.current = true;
    const next = reach.current + 1;
    const res = await fetchPage(next);
    reading.current = false;
    if (!alive.current || !(res.ok && res.data?.success)) return;
    // A filter changed while it was on its way: these rows are not the list's.
    if (reach.current + 1 !== next) return;
    reach.current = next;
    setItems((prev) => {
      const have = new Set((prev || []).map(rowKey));
      return (prev || []).concat((res.data.data as T[]).filter((it) => !have.has(rowKey(it))));
    });
    setMeta(res.data.meta || null);
  }, [fetchPage, hasMore, rowKey]);

  useEffect(() => { load(); }, [load, refreshKey]);

  // The search box drives a paged server query, so it commits on Enter or
  // blur rather than on every keystroke (AGENTS.md, "The console is React").
  // Emptying it is the one exception: that commits at once, since the way
  // back to the whole list should not need a second gesture.
  const commitSearch = useCallback((value: string) => {
    const next = value.trim();
    if (next === q) return;
    setQ(next);
    setPage(1);
  }, [q]);

  const runBulkDelete = useCallback(async () => {
    if (!canWrite() || !deleteAction || !selected.size) return;
    const n = selected.size;
    const okd = await topo()._confirm({
      title: deleteAction.confirmTitle(n),
      message: deleteAction.confirmMessage(n),
      confirmLabel: 'Delete',
    });
    if (!okd) return;
    const { ok, data } = await send('POST', deleteAction.bulkPath, { ids: Array.from(selected) });
    if (!ok || !data?.success) {
      topo()._alert(data?.error || 'Could not delete the selected entries.');
      return;
    }
    setSelected(new Set());
    load();
  }, [deleteAction, load, selected]);

  const blank = empty({ status, only, q });

  useEffect(() => {
    if (!show) return;
    setStatus(show.status);
    setPage(1);
  }, [show]);

  const controls = (
          <>
            {markAction && selected.size > 0 ? (
              <button
                id={`${hostId}-bulk-duplicate`}
                type="button"
                className={BTN.secondarySm}
                onClick={() => {
                  const ids = Array.from(selected);
                  const done = () => { setSelected(new Set()); load(); };
                  if (status === 'duplicate') markAction.onUnmark(ids, done);
                  else markAction.onMark(ids, done);
                }}
              >
                {status === 'duplicate'
                  ? `Unmark ${selected.size} selected`
                  : `Mark ${selected.size} selected as duplicate`}
              </button>
            ) : null}
            {deleteAction && selected.size > 0 ? (
              <button
                id={`${hostId}-bulk-delete`}
                type="button"
                className={BTN.dangerSm}
                onClick={runBulkDelete}
              >
                {`Delete ${selected.size} selected`}
              </button>
            ) : null}
            <StatusSelect
              id={filterId}
              label={filterLabel}
              value={status}
              labels={statusLabels}
              onChange={(next) => { setStatus(next); setPage(1); }}
            />
            {onlyFilterId ? (
              <Segmented<Only>
                id={onlyFilterId}
                label="Filter by what the signup did"
                value={only}
                options={ONLY.map((v) => ({ value: v, label: ONLY_SHORT[v], title: ONLY_LABELS[v] }))}
                onChange={(next) => { setOnly(next); setPage(1); }}
              />
            ) : null}
            {sortId ? (
              <Segmented<Sort>
                id={sortId}
                label="Order the queue"
                value={sort}
                options={SORTS.map((v) => ({ value: v, label: SORT_LABELS[v] }))}
                onChange={(next) => { setSort(next); setPage(1); }}
              />
            ) : null}
            {toolbar}
            {analytics ? (
              <button
                id={analytics.id}
                type="button"
                className={BTN.secondarySm}
                title="See signup totals and trends for this queue"
                onClick={analytics.onClick}
              >
                Analytics
              </button>
            ) : null}
            {exportCsv ? (
              <button
                id={exportCsv.id}
                type="button"
                className={BTN.secondarySm}
                title="Download every signup these filters select, not just this page"
                onClick={() => {
                  // Navigation, not a Blob: the server streams the file as an
                  // attachment, the same as the Users screen's export. The
                  // path is a constant and the query is built from the
                  // selects' own fixed values.
                  const query = filterParams().toString();
                  window.location.href = query ? `${exportCsv.path}?${query}` : exportCsv.path;
                }}
              >
                Export CSV
              </button>
            ) : null}
          </>
  );
  const searchBox = search ? (
          <Input
            id={search.id}
            type="search"
            aria-label={search.label}
            placeholder={search.placeholder}
            maxLength={320}
            autoComplete="off"
            spellCheck={false}
            onBlur={(e) => commitSearch(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitSearch(e.currentTarget.value);
              }
            }}
            onChange={(e) => { if (!e.currentTarget.value) commitSearch(''); }}
          />
  ) : null;

  return (
    <>
      {inline ? (
        <>
          {panel}
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {searchBox ? <div className="min-w-[14rem] flex-1">{searchBox}</div> : null}
            {controls}
          </div>
        </>
      ) : (
        <>
          <ScreenHeader title={title} subtitle={subtitle} actions={controls} />
          {panel}
          {searchBox ? <div className="mb-3">{searchBox}</div> : null}
        </>
      )}
      <div id={hostId}>
        {items === null ? <Skeleton rows={4} /> : null}
        {error ? (
          <ErrorState
            title={errorTitle}
            status={error.status}
            message={error.message}
            onRetry={load}
          />
        ) : null}
        {items !== null && !error && !items.length ? (
          <EmptyState title={blank.title} body={blank.body} />
        ) : null}
        {items !== null && !error && items.length ? (
          <>
            <List
              items={items}
              rowKey={rowKey}
              columns={columns}
              actions={actions ? (it) => actions(it, load) : undefined}
              extra={extra ? (it) => extra(it, load) : undefined}
              details={details ? (it) => details(it, load) : undefined}
              selection={deleteAction || markAction ? {
                isSelected: (it) => selected.has(rowKey(it)),
                onToggle: (it, checked) => {
                  setSelected((prev) => {
                    const next = new Set(prev);
                    if (checked) next.add(rowKey(it)); else next.delete(rowKey(it));
                    return next;
                  });
                },
                allSelected: items.length > 0 && items.every((it) => selected.has(rowKey(it))),
                onToggleAll: (checked) => {
                  setSelected(checked ? new Set(items.map(rowKey)) : new Set());
                },
                itemLabel: (it) => `Select ${(deleteAction || markAction)!.itemLabel(it)}`,
              } : undefined}
            />
            {endless && meta ? (
              <LoadMore shown={items.length} total={meta.total} hasMore={hasMore} onMore={more} noun={endless} />
            ) : <Pager meta={meta} onPage={setPage} />}
          </>
        ) : null}
      </div>
    </>
  );
}

// ── Waitlist analytics dashboard (#2748) ────────────────────────────────
//
// A read-only summary layered over the same rows the queue above lists.
// Every figure comes straight off `/api/v4/admin/waitlist/analytics`,
// which itself derives everything from columns the queue already renders
// (`released_at`, `confirmed_at`, `linked_user_id`) — no invented status
// enum on either side of the wire.

type WaitlistAnalytics = {
  totalSignups: number;
  waiting: number;
  admitted: number;
  /** Signups marked as duplicates, left out of `waiting`. */
  duplicates: number;
  confirmed: number;
  linked: number;
  series: { day: string; count: number }[];
};

// The signup trend is a single series, so it takes one hue with no legend
// box (the heading above the chart already names what is plotted) — this
// is the same indigo already shipped for a primary/signup-like metric in
// the admin analytics screen (`SPEND_PLATFORM`).
const WL_TREND_COLOR = '#6366f1';

function StatTile({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg bg-zinc-100 dark:bg-zinc-800 p-3">
      <div className="text-xs uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{label}</div>
      <div className="mt-1 text-2xl font-semibold text-zinc-900 dark:text-zinc-100">
        {value.toLocaleString()}
      </div>
    </div>
  );
}

function WaitlistTrendChart({ series }: { series: { day: string; count: number }[] }) {
  const W = 640;
  const H = 160;
  const padTop = 16;
  const padBottom = 8;
  const n = series.length;
  const counts = series.map((p) => p.count);
  const max = Math.max(1, ...counts);
  const step = n > 1 ? W / (n - 1) : W;
  const x = (i: number) => i * step;
  const y = (v: number) => padTop + (H - padTop - padBottom) * (1 - v / max);
  const points = counts.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const lastIndex = n - 1;
  const lastValue = lastIndex >= 0 ? counts[lastIndex] : 0;

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="w-full"
      style={{ height: '160px' }}
      role="img"
      aria-label={`Signups per day over the last ${n} days, most recently ${lastValue}`}
    >
      {[0, 0.5, 1].map((f) => {
        const gy = padTop + (H - padTop - padBottom) * f;
        return (
          <line
            key={f}
            x1={0}
            y1={gy}
            x2={W}
            y2={gy}
            stroke="currentColor"
            strokeOpacity={0.12}
            strokeWidth={1}
            className="text-zinc-400 dark:text-zinc-500"
          />
        );
      })}
      {n > 0 ? (
        <polyline
          points={points}
          fill="none"
          stroke={WL_TREND_COLOR}
          strokeWidth={2}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      ) : null}
      {series.map((p, i) => (
        <circle
          key={p.day}
          cx={x(i)}
          cy={y(p.count)}
          r={i === lastIndex ? 5 : 3}
          fill={WL_TREND_COLOR}
          strokeWidth={2}
          className="stroke-white dark:stroke-zinc-900"
        >
          <title>{`${p.day}: ${p.count} signup${p.count === 1 ? '' : 's'}`}</title>
        </circle>
      ))}
    </svg>
  );
}

// The waiting/admitted split is a status (a signup's lifecycle state), not
// an open-ended category, so it reuses the exact reserved tones the queue's
// own Status column already wears (`Badge tone="amber"` / `tone="green"`)
// rather than picking a new pair.
function WaitlistStatusBreakdown({ waiting, admitted }: { waiting: number; admitted: number }) {
  const total = Math.max(1, waiting + admitted);
  const waitingPct = Math.round((waiting / total) * 100);
  const admittedPct = 100 - waitingPct;
  return (
    <div>
      <div
        className="flex h-3 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800"
        role="img"
        aria-label={`${waiting} waiting, ${admitted} admitted`}
      >
        {waiting > 0 ? (
          <div
            className="h-full bg-amber-400 dark:bg-amber-500"
            style={{ width: `${waitingPct}%`, marginRight: admitted > 0 ? '2px' : 0 }}
          />
        ) : null}
        {admitted > 0 ? (
          <div className="h-full bg-green-500 dark:bg-green-600" style={{ width: `${admittedPct}%` }} />
        ) : null}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-600 dark:text-zinc-300">
        <span className="inline-flex items-center gap-1.5">
          <Badge tone="sky" label="Waiting" />
          {`${waiting.toLocaleString()} (${waitingPct}%)`}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Badge tone="green" label="Admitted" />
          {`${admitted.toLocaleString()} (${admittedPct}%)`}
        </span>
      </div>
    </div>
  );
}

function WaitlistAnalyticsPanel({ onClose }: { onClose?: () => void }) {
  const [data, setData] = useState<WaitlistAnalytics | null>(null);
  const [error, setError] = useState<{ status: number; message: string | null } | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const load = useCallback(async () => {
    setError(null);
    const res = await fetchJson('/api/v4/admin/waitlist/analytics');
    if (!alive.current) return;
    if (res.ok && res.data?.success) {
      setData(res.data.data);
      return;
    }
    setData(null);
    setError({ status: res.status, message: (res.data && res.data.error) || null });
  }, []);

  useEffect(() => { load(); }, [load]);

  return (
    <div id="admin-topo-wl-analytics-panel">
      <Panel
        title="Waitlist analytics"
        subtitle="Totals and a 30-day trend for the signups in the queue below."
        onClose={onClose}
        closeLabel="Close the waitlist analytics dashboard"
      >
        {data === null && !error ? <Skeleton rows={3} /> : null}
        {error ? (
          <ErrorState
            title="Couldn't load waitlist analytics"
            status={error.status}
            message={error.message}
            onRetry={load}
          />
        ) : null}
        {data ? (
          <div className="flex flex-col gap-5">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              <StatTile label="Total signups" value={data.totalSignups} />
              <StatTile label="Waiting" value={data.waiting} />
              <StatTile label="Admitted" value={data.admitted} />
              <StatTile label="Confirmed email" value={data.confirmed} />
              <StatTile label="Linked to an account" value={data.linked} />
            </div>
            <div>
              <div className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                Signups, last 30 days
              </div>
              <WaitlistTrendChart series={data.series} />
            </div>
            <WaitlistStatusBreakdown waiting={data.waiting} admitted={data.admitted} />
          </div>
        ) : null}
      </Panel>
    </div>
  );
}

// ── Invites: retired ─────────────────────────────────────────────────────
//
// The switch for invite links skipping the waitlist ("the invite tree")
// lived here. Private membership replaced it: anyone new an invite link
// brings in joins its community straight away as a private member, and is
// admitted from this queue like anybody else (services/community-invites.js).

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ── The waitlist itself: whether a new account waits (#6633) ────────────
//
// On (the default), an account a sign-up makes waits here until admitted.
// Off, it is let in as soon as it exists (services/waitlist.js admitIfOpen):
// no waiting room and no "you're in" email. Turning it off asks, each time,
// what to do with the people already waiting: keep them in the list, or let
// them all in, which a background run does a few at a time under the release
// email's switch (services/waitlist-open.js). So unticking the box only
// opens that question; one of its two buttons is what switches it off.

type WaitlistSwitch = {
  enabled: boolean;
  updated_at?: string | null;
  updated_by?: string | null;
  waiting: number;
  admitting?: { remaining: number } | null;
  release_email: boolean;
};

function waitingWords(n: number): string {
  return n === 1 ? '1 person is waiting now.' : `${n} people are waiting now.`;
}

function WaitlistSwitchPanel({ onChanged }: { onChanged?: () => void }) {
  const [setting, setSetting] = useState<WaitlistSwitch | null>(null);
  const [error, setError] = useState<{ status: number; message: string | null } | null>(null);
  const [asking, setAsking] = useState(false);
  const saving = useRef(false);

  const load = useCallback(async () => {
    setError(null);
    const { status, ok, data } = await fetchJson('/api/v4/admin/waitlist-enabled');
    if (!ok || !data?.success) { setError({ status, message: data?.error || null }); return; }
    setSetting(data.data);
  }, []);
  useEffect(() => { load(); }, [load]);

  const save = useCallback(async (body: { enabled: boolean; waiting?: 'keep' | 'admit' }) => {
    if (!canWrite() || saving.current) return;
    saving.current = true;
    const { ok, data } = await send('PUT', '/api/v4/admin/waitlist-enabled', body);
    saving.current = false;
    if (!ok || !data?.success) { topo()._alert(data?.error || 'Could not save the waitlist setting.'); return; }
    setAsking(false);
    setSetting(data.data);
    if (onChanged) onChanged();
  }, [onChanged]);

  // Ticking it switches the waitlist on at once (or only takes the question
  // back, when it was never switched off). Unticking only asks.
  const toggle = useCallback((next: boolean) => {
    if (next) {
      setAsking(false);
      if (!setting?.enabled) save({ enabled: true });
      return;
    }
    load();
    setAsking(true);
  }, [load, save, setting]);

  const help = 'Someone who creates an account waits here until admitted. Off, a new account is let in '
    + 'as soon as it exists: no waiting room and no "you\'re in" email.';
  const mailNote = setting?.release_email
    ? 'Each person gets the "you\'re in" email, as with Admit, because the release email is on. They are let in a few a minute, so a long list takes a while.'
    : 'Nobody is emailed, because the release email is off.';
  const left = setting?.admitting ? setting.admitting.remaining : 0;
  return (
    <SettingRow
      wrapId="admin-topo-wl-switch"
      id="admin-topo-wl-switch-enabled"
      title="New accounts wait to be admitted"
      help={help}
      checked={setting ? setting.enabled && !asking : null}
      onChange={toggle}
      canEdit={canWrite()}
      meta={setting?.updated_at ? `Last switched ${fmt(setting.updated_at)}${setting.updated_by ? ` by ${setting.updated_by}` : ''}.` : null}
      error={error ? (
        <ErrorState title="Couldn't load the waitlist setting" status={error.status} message={error.message} onRetry={load} />
      ) : null}
    >
        {!error && setting && asking ? (
          <div id="admin-topo-wl-switch-ask" className="mt-2 rounded-lg border border-amber-300 dark:border-amber-700 p-3">
            <p className="text-sm font-medium">Turn the waitlist off?</p>
            <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
              {setting.waiting
                ? `${waitingWords(setting.waiting)} New accounts will be let in at once. What about the people already waiting?`
                : 'Nobody is waiting now. New accounts will be let in at once.'}
            </p>
            {setting.waiting ? (
              <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">{`If you let them all in: ${mailNote}`}</p>
            ) : null}
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" id="admin-topo-wl-switch-keep" className={BTN.secondary} onClick={() => save({ enabled: false, waiting: 'keep' })}>
                {setting.waiting ? 'Turn off, keep them waiting' : 'Turn off'}
              </button>
              {setting.waiting ? (
                <button type="button" id="admin-topo-wl-switch-admit" className={BTN.primary} onClick={() => save({ enabled: false, waiting: 'admit' })}>
                  Turn off, let them all in now
                </button>
              ) : null}
              <button type="button" id="admin-topo-wl-switch-cancel" className={BTN.secondary} onClick={() => setAsking(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}
        {!error && setting && !setting.enabled && !asking ? (
          <div id="admin-topo-wl-switch-off" className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
            {setting.admitting ? (
              <p>
                {`Letting in the people who were waiting: ${left} still to go. ${mailNote} Turning the waitlist back on stops this.`}
              </p>
            ) : setting.waiting ? (
              <p>
                {`${waitingWords(setting.waiting)} They stay in the list until admitted. `}
                {canWrite() ? (
                  <button type="button" id="admin-topo-wl-switch-admit-rest" className={BTN.row} onClick={() => save({ enabled: false, waiting: 'admit' })}>
                    Let them all in now
                  </button>
                ) : null}
              </p>
            ) : null}
          </div>
        ) : null}
    </SettingRow>
  );
}

// ── The story landing: what a signed-out visitor is asked to do ─────────
//
// On (the default), the landing tells the first-session story and asks them
// to get started: an account is made on the spot (services/first-session.js).
// Off, it points at the waitlist ("Join the waitlist"). It belongs beside the
// invite setting because it is the same valve.

type StoryLanding = { enabled: boolean; updated_at?: string | null; updated_by?: string | null };

function StoryLandingPanel() {
  const [story, setStory] = useState<StoryLanding | null>(null);
  const [error, setError] = useState<{ status: number; message: string | null } | null>(null);
  const saving = useRef(false);

  const load = useCallback(async () => {
    setError(null);
    const { status, ok, data } = await fetchJson('/api/v4/admin/story-landing');
    if (!ok || !data?.success) { setError({ status, message: data?.error || null }); return; }
    setStory(data.data);
  }, []);
  useEffect(() => { load(); }, [load]);

  const toggle = useCallback(async (next: boolean) => {
    if (!canWrite() || saving.current) return;
    saving.current = true;
    const { ok, data } = await send('PUT', '/api/v4/admin/story-landing', { enabled: next });
    saving.current = false;
    if (!ok || !data?.success) { topo()._alert(data?.error || 'Could not save the landing setting.'); return; }
    setStory(data.data);
  }, []);

  const help = 'Signed-out visitors see what Homeroom is and "Make an account", which then asks '
    + 'them what to make. Off, they are sent to the waitlist instead. Anyone new still '
    + 'waits here until admitted unless they already have access.';
  return (
    <SettingRow
      wrapId="admin-topo-wl-story"
      id="admin-topo-wl-story-enabled"
      title="Signed-out landing asks people to get started"
      help={help}
      checked={story ? story.enabled : null}
      onChange={toggle}
      canEdit={canWrite()}
      meta={story?.updated_at ? `Last switched ${fmt(story.updated_at)}${story.updated_by ? ` by ${story.updated_by}` : ''}.` : null}
      error={error ? (
        <ErrorState title="Couldn't load the landing setting" status={error.status} message={error.message} onRetry={load} />
      ) : null}
    />
  );
}

// ── The release email: whether admitting someone emails them (#5971) ────
//
// On (the default), Admit, Batch admit and a direct access grant send the
// "You're in" email (services/release-mail-setting.js). Off, they still let
// the person in and send nothing; a phone row's text is not covered.

type ReleaseEmail = { enabled: boolean; updated_at?: string | null; updated_by?: string | null };

// What the Admit confirmations say about the email. Read fresh each time, so
// a switch made in another tab is what the confirmation describes; a failed
// read assumes on, as the server does.
async function releaseEmailOn(): Promise<boolean> {
  const { ok, data } = await fetchJson('/api/v4/admin/release-email');
  return !(ok && data?.success && data.data?.enabled === false);
}

function ReleaseEmailPanel() {
  const [setting, setSetting] = useState<ReleaseEmail | null>(null);
  const [error, setError] = useState<{ status: number; message: string | null } | null>(null);
  const saving = useRef(false);

  const load = useCallback(async () => {
    setError(null);
    const { status, ok, data } = await fetchJson('/api/v4/admin/release-email');
    if (!ok || !data?.success) { setError({ status, message: data?.error || null }); return; }
    setSetting(data.data);
  }, []);
  useEffect(() => { load(); }, [load]);

  const toggle = useCallback(async (next: boolean) => {
    if (!canWrite() || saving.current) return;
    saving.current = true;
    const { ok, data } = await send('PUT', '/api/v4/admin/release-email', { enabled: next });
    saving.current = false;
    if (!ok || !data?.success) { topo()._alert(data?.error || 'Could not save the release email setting.'); return; }
    setSetting(data.data);
  }, []);

  const help = 'Admitting someone emails them a link to sign in or create their account. '
    + 'Off, they are still let in, but no email is sent.';
  return (
    <SettingRow
      wrapId="admin-topo-wl-release-email"
      id="admin-topo-wl-release-email-enabled"
      title="Email people when they are admitted"
      help={help}
      checked={setting ? setting.enabled : null}
      onChange={toggle}
      canEdit={canWrite()}
      meta={setting?.updated_at ? `Last switched ${fmt(setting.updated_at)}${setting.updated_by ? ` by ${setting.updated_by}` : ''}.` : null}
      error={error ? (
        <ErrorState title="Couldn't load the release email setting" status={error.status} message={error.message} onRetry={load} />
      ) : null}
    />
  );
}

// ── The reminders: two emails to admitted people who have not signed in ──
//
// The waitlist-reminders clock emails each admitted person who has not signed
// in twice: two days after the admit, then once more
// (services/waitlist-reminders.js). Its mode is On, Dry run or Off, and it
// starts at Dry run: nothing is sent, and the list under it shows who would
// get which reminder now, exactly what On would send. Off sends none either.
// "Send a reminder now" on a row sends in every mode. Independent of the
// release email above.

type ReminderMode = 'on' | 'dry_run' | 'off';
type ReminderDue = { id: number; email?: string | null; released_at?: string | null; reminder: number };
type ReminderSetting = {
  mode: ReminderMode;
  enabled: boolean;
  updated_at?: string | null;
  updated_by?: string | null;
  due?: { first: number; last: number; rows: ReminderDue[] } | null;
};

const REMINDER_MODE_LABELS: Record<ReminderMode, string> = {
  on: 'On: send them',
  dry_run: 'Dry run: send nothing, list who would get one',
  off: 'Off: send nothing',
};

// What the list's heading says in each mode.
function dueHeading(mode: ReminderMode, total: number): string {
  if (!total) return 'Nobody is owed a reminder right now.';
  const people = `${total} ${total === 1 ? 'person' : 'people'}`;
  if (mode === 'on') return `${people} owed a reminder now. The clock sends 8 every 10 minutes.`;
  if (mode === 'dry_run') return `Dry run: ${people} would get a reminder now. Nothing is sent.`;
  return `Off: ${people} would be owed a reminder. Nothing is sent.`;
}

function ReminderEmailPanel() {
  const [setting, setSetting] = useState<ReminderSetting | null>(null);
  const [error, setError] = useState<{ status: number; message: string | null } | null>(null);
  const saving = useRef(false);

  const load = useCallback(async () => {
    setError(null);
    const { status, ok, data } = await fetchJson('/api/v4/admin/reminder-email');
    if (!ok || !data?.success) { setError({ status, message: data?.error || null }); return; }
    setSetting(data.data);
  }, []);
  useEffect(() => { load(); }, [load]);

  const choose = useCallback(async (mode: ReminderMode) => {
    if (!canWrite() || saving.current) return;
    if (mode === 'on') {
      const total = (setting?.due?.first || 0) + (setting?.due?.last || 0);
      const okd = await topo()._confirm({
        title: 'Turn reminders on?',
        message: total
          ? `${total} ${total === 1 ? 'person is' : 'people are'} owed a reminder now, and the clock starts sending them in the next 10 minutes, 8 at a time.`
          : 'The clock sends each reminder as it falls due.',
        confirmLabel: 'Turn on',
      });
      if (!okd) return;
    }
    saving.current = true;
    const { ok, data } = await send('PUT', '/api/v4/admin/reminder-email', { mode });
    saving.current = false;
    if (!ok || !data?.success) { topo()._alert(data?.error || 'Could not save the reminders setting.'); return; }
    setSetting(data.data);
  }, [setting]);

  const help = 'Admitted people who have not signed in get two reminder emails: the first two days '
    + 'after they were let in, the last four days after that. Each has a link to stop them. '
    + '"Send a reminder now" on a row sends one in every mode.';
  const due = setting?.due || null;
  const total = due ? due.first + due.last : 0;
  return (
    <div id="admin-topo-wl-reminder-email">
      <Panel title="Reminders">
        {error ? (
          <ErrorState title="Couldn't load the reminders setting" status={error.status} message={error.message} onRetry={load} />
        ) : null}
        {!error && !setting ? <Skeleton rows={1} /> : null}
        {!error && setting ? (
          canWrite() ? (
            <Field label="Reminder emails" htmlFor="admin-topo-wl-reminder-email-mode" help={help}>
              <Select
                id="admin-topo-wl-reminder-email-mode"
                value={setting.mode}
                onChange={(e) => choose(e.target.value as ReminderMode)}
              >
                {(['on', 'dry_run', 'off'] as ReminderMode[]).map((m) => (
                  <option key={m} value={m}>{REMINDER_MODE_LABELS[m]}</option>
                ))}
              </Select>
            </Field>
          ) : (
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              <span className="font-medium">{REMINDER_MODE_LABELS[setting.mode] || setting.mode}.</span>
              {` ${help}`}
            </p>
          )
        ) : null}
        {setting?.updated_at ? (
          <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
            {`Last set ${fmt(setting.updated_at)}${setting.updated_by ? ` by ${setting.updated_by}` : ''}.`}
          </p>
        ) : null}
        {!error && setting && due ? (
          <div id="admin-topo-wl-reminder-due" className="mt-3 text-xs text-zinc-600 dark:text-zinc-400">
            <p className="font-medium">{dueHeading(setting.mode, total)}</p>
            {total ? (
              <>
                <p className="mt-0.5">{`First reminder: ${due.first}. Last reminder: ${due.last}.`}</p>
                {/* Folded: fifty-odd lines of addresses stood between the
                    setting and everything under it. */}
                <details className="mt-2">
                  <summary className="cursor-pointer font-medium">{`Show the ${due.rows.length} ${due.rows.length === 1 ? 'person' : 'people'}`}</summary>
                  <ul className="mt-2 space-y-0.5">
                    {due.rows.map((r) => (
                      <li key={`${r.id}:${r.reminder}`} data-reminder-due={r.id}>
                        {`${r.email || `signup #${r.id}`}: ${r.reminder === 2 ? 'last reminder' : 'first reminder'}, let in ${fmt(r.released_at)}`}
                      </li>
                    ))}
                  </ul>
                </details>
                {total > due.rows.length ? (
                  <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">{`The ${due.rows.length} let in longest ago are shown.`}</p>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </Panel>
    </div>
  );
}

// ── Batch admit: paste a list, see who is there, admit them together ────
//
// For the case the one-row Admit button handles badly: a list of addresses
// that came from somewhere else (a sign-up sheet, an event, a spreadsheet)
// and needs letting in. The panel resolves the paste against the waitlist
// first (POST …/waitlist/resolve), shows what each address turned out to be,
// and only then offers to admit the ones actually waiting
// (POST …/waitlist/bulk-release). Nothing is admitted by the lookup.
//
// The lookup answers from the text it was GIVEN, and Admit acts on the rows
// that answer listed — not on whatever the box holds now. Editing the paste
// after looking it up therefore cannot slip an unreviewed address into the
// admit; it shows as unchecked until "Look up" runs again.

type ResolvedEntry = {
  input: string;
  email: string | null;
  match: 'waiting' | 'admitted' | 'duplicate' | 'not_found' | 'invalid';
  signup?: {
    id: number;
    email: string;
    submitted_at?: string | null;
    released_at?: string | null;
    confirmed_at?: string | null;
    duplicate_at?: string | null;
    linked_username?: string | null;
    has_platform_access?: boolean | null;
  };
  account?: { username: string | null; has_platform_access: boolean } | null;
};

type Resolution = {
  entries: ResolvedEntry[];
  skipped: number;
  duplicates: number;
  admit_max: number;
};

type AdmitOutcome = {
  admitted: number[];
  already_admitted: number[];
  not_found: number[];
  /** Phone rows skipped: they wait on outbound SMS (#4096). */
  needs_sms?: number[];
  /** Rows skipped because they are marked as duplicates. */
  duplicate?: number[];
  failed: number[];
};

const MATCH_BADGE: Record<ResolvedEntry['match'], { tone: string; label: string }> = {
  waiting: { tone: 'amber', label: 'Waiting' },
  admitted: { tone: 'green', label: 'Already admitted' },
  duplicate: { tone: 'zinc', label: 'Marked duplicate' },
  not_found: { tone: 'zinc', label: 'Not on the waitlist' },
  invalid: { tone: 'zinc', label: 'Not an address' },
};

// What else is worth knowing about one resolved address, in a sentence.
function resolvedDetail(e: ResolvedEntry): string {
  if (e.match === 'invalid') return 'This doesn’t look like an email address.';
  if (e.match === 'not_found') {
    if (!e.account) return 'Nobody with this address has joined the waitlist or made an account.';
    const who = e.account.username ? ` (${e.account.username})` : '';
    return e.account.has_platform_access
      ? `Not on the waitlist, but has an account${who} that already has access.`
      : `Not on the waitlist, but has an account${who} without access. Grant it from Users.`;
  }
  const s = e.signup;
  if (!s) return '';
  if (e.match === 'duplicate') {
    return `Marked as a duplicate${s.duplicate_at ? ` on ${fmt(s.duplicate_at)}` : ''}. Unmark it in the list to admit it.`;
  }
  if (e.match === 'admitted') return `Admitted ${fmt(s.released_at)}.`;
  const bits = [
    s.confirmed_at ? 'Confirmed address' : 'Never confirmed their address',
    s.linked_username ? `account ${s.linked_username}` : 'no account yet',
  ];
  const waited = ago(s.submitted_at);
  if (waited) bits.push(`joined ${waited}`);
  return `${bits.join(' · ')}.`;
}

const RESOLVED_COLUMNS: Column<ResolvedEntry>[] = [
  {
    // Same treatment as the queue's Signup column, so an address reads the
    // same in both tables.
    label: 'Address',
    primary: true,
    tdClass: 'font-mono',
    cell: (e) => e.email || e.input,
  },
  {
    label: 'Found',
    tdClass: 'whitespace-nowrap',
    cell: (e) => <Badge tone={MATCH_BADGE[e.match].tone} label={MATCH_BADGE[e.match].label} />,
  },
  {
    label: 'Details',
    tdClass: 'text-xs text-zinc-600 dark:text-zinc-300',
    cell: (e) => resolvedDetail(e),
  },
];

// The result of the lookup in one line, counts first. (`plural` is the
// Invites panel's, above.)
function resolutionSummary(r: Resolution): string {
  const count = (m: ResolvedEntry['match']) => r.entries.filter((e) => e.match === m).length;
  const parts = [
    `${count('waiting')} waiting`,
    `${count('admitted')} already admitted`,
    `${count('not_found')} not on the waitlist`,
  ];
  const marked = count('duplicate');
  if (marked) parts.push(`${marked} marked duplicate`);
  const invalid = count('invalid');
  if (invalid) parts.push(`${invalid} not ${invalid === 1 ? 'an address' : 'addresses'}`);
  const aside: string[] = [];
  if (r.duplicates) aside.push(`${plural(r.duplicates, 'repeat', 'repeats')} dropped`);
  if (r.skipped) aside.push(`${plural(r.skipped, 'word', 'words')} without an @ ignored`);
  return `${plural(r.entries.length, 'address', 'addresses')}: ${parts.join(' · ')}.`
    + (aside.length ? ` (${aside.join(', ')}.)` : '');
}

function admitOutcomeLine(o: AdmitOutcome): string {
  const parts = [`Admitted ${plural(o.admitted.length, 'signup', 'signups')}.`];
  const already = o.already_admitted.length;
  if (already) parts.push(`${already} ${already === 1 ? 'was' : 'were'} already in.`);
  if (o.not_found.length) parts.push(`${o.not_found.length} had been deleted from the waitlist.`);
  const sms = o.needs_sms?.length || 0;
  if (sms) parts.push(`${sms} joined by phone and ${sms === 1 ? 'waits' : 'wait'} for texts (#4096).`);
  const marked = o.duplicate?.length || 0;
  if (marked) {
    parts.push(`${marked} marked ${marked === 1 ? 'as a duplicate was' : 'as duplicates were'} not admitted.`);
  }
  if (o.failed.length) {
    parts.push(`${o.failed.length} could not be admitted; look the list up again and retry.`);
  }
  return parts.join(' ');
}

function BatchAdmitPanel({ onClose, onAdmitted }: { onClose: () => void; onAdmitted: () => void }) {
  const [text, setText] = useState('');
  const [resolvedText, setResolvedText] = useState<string | null>(null);
  const [result, setResult] = useState<Resolution | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<'resolve' | 'admit' | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const resolve = useCallback(async (source: string) => {
    // A read, but behind the write gate on the server (see the route), so
    // it is guarded like the admit it exists for.
    if (!canWrite()) return;
    setBusy('resolve');
    setError(null);
    const { ok, data } = await send('POST', '/api/v4/admin/waitlist/resolve', { text: source });
    if (!alive.current) return;
    setBusy(null);
    if (!ok || !data?.success) {
      setResult(null);
      setResolvedText(null);
      setError(data?.error || 'Could not look these addresses up.');
      return;
    }
    setResult(data.data);
    setResolvedText(source);
  }, []);

  const waiting = result ? result.entries.filter((e) => e.match === 'waiting' && e.signup) : [];
  const admitMax = result ? result.admit_max : 0;
  const batch = waiting.slice(0, admitMax);
  const stale = result !== null && resolvedText !== text;

  const admitAll = async () => {
    if (!canWrite() || !batch.length || resolvedText === null) return;
    const n = batch.length;
    const unconfirmed = batch.filter((e) => !e.signup?.confirmed_at).length;
    const mailOn = await releaseEmailOn();
    const okd = await topo()._confirm({
      title: `Admit ${plural(n, 'signup', 'signups')} off the waitlist?`,
      message: `Each gets platform access straight away if they already have an account, `
        + (mailOn
          ? `otherwise the moment they create one, and is emailed a link to sign in or create `
            + `their account.${unconfirmed
              ? ` ${plural(unconfirmed, 'address was', 'addresses were')} never confirmed, so `
                + `${unconfirmed === 1 ? 'that email' : 'those emails'} may not reach anyone.`
              : ''}`
          : `otherwise the moment they create one. Nobody is emailed: the release email is switched off.`)
        + ` This cannot be undone from here.`,
      confirmLabel: `Admit ${n}`,
    });
    if (!okd) return;
    setBusy('admit');
    setError(null);
    setNotice(null);
    const { ok, data } = await send('POST', '/api/v4/admin/waitlist/bulk-release', {
      ids: batch.map((e) => e.signup!.id),
    });
    if (!alive.current) return;
    setBusy(null);
    if (!ok || !data?.success) {
      setError(data?.error || 'Could not admit these signups.');
      return;
    }
    setNotice(admitOutcomeLine(data.data));
    onAdmitted();
    // Look the same list up again, so every row reads what it is now and a
    // list longer than one batch shows the rest still waiting.
    resolve(resolvedText);
  };

  const clear = () => {
    setText('');
    setResult(null);
    setResolvedText(null);
    setError(null);
    setNotice(null);
  };

  return (
    <div id="admin-topo-wl-batch-panel">
      <Panel
        title="Batch admit"
        subtitle="Paste a list of email addresses to see which of them are on the waitlist, then admit everyone who is waiting in one go."
        onClose={onClose}
        closeLabel="Close the batch admit tool"
        footer={(
          <>
            <button
              id="admin-topo-wl-batch-resolve"
              type="button"
              className={result && !stale ? BTN.secondary : BTN.primary}
              disabled={busy !== null || !text.trim()}
              onClick={() => resolve(text)}
            >
              {busy === 'resolve' ? 'Looking up…' : 'Look up'}
            </button>
            {result && batch.length ? (
              <button
                id="admin-topo-wl-batch-admit"
                type="button"
                className={BTN.primary}
                disabled={busy !== null || stale}
                title={stale ? 'The list changed since it was looked up. Look it up again first.' : undefined}
                onClick={admitAll}
              >
                {busy === 'admit'
                  ? 'Admitting…'
                  : (waiting.length > admitMax
                    ? `Admit the first ${batch.length} waiting`
                    : `Admit all ${batch.length} waiting`)}
              </button>
            ) : null}
            <button
              id="admin-topo-wl-batch-clear"
              type="button"
              className={BTN.secondary}
              disabled={busy !== null || (!text && !result)}
              onClick={clear}
            >
              Clear
            </button>
          </>
        )}
      >
        <Field
          label="Email addresses"
          htmlFor="admin-topo-wl-batch-input"
          help="One per line, or separated by commas or spaces. A copied spreadsheet column or a mail client’s “Name <address>” list works too."
        >
          <Textarea
            id="admin-topo-wl-batch-input"
            rows={6}
            spellCheck={false}
            placeholder={'jane@example.com\nsam@example.com'}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </Field>
        <FormError message={error} />
        {notice ? (
          <p
            id="admin-topo-wl-batch-notice"
            role="status"
            className="mt-3 rounded-lg bg-green-50 dark:bg-green-950/40 px-3 py-2 text-xs text-green-700 dark:text-green-400"
          >
            {notice}
          </p>
        ) : null}
        {result ? (
          <div id="admin-topo-wl-batch-results" className="mt-4">
            <p className="mb-2 text-xs text-zinc-600 dark:text-zinc-300">{resolutionSummary(result)}</p>
            {stale ? (
              <p className="mb-2 text-xs text-amber-800 dark:text-amber-400">
                The list has changed since it was looked up. Look it up again before admitting.
              </p>
            ) : null}
            {waiting.length > admitMax ? (
              <p className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">
                {`Admitting sends each person an email, and the hourly email budget is shared with sign-in codes, so one batch admits at most ${admitMax}. Run it again for the rest.`}
              </p>
            ) : null}
            <List
              items={result.entries}
              rowKey={(e, i) => `${i}:${e.input}`}
              columns={RESOLVED_COLUMNS}
            />
          </div>
        ) : null}
      </Panel>
    </div>
  );
}

// How a row is named in a sentence: its address, or for a phone row its
// account, since that row has no address to show.
function signupLabel(w: WaitlistRow): string {
  if (w.email) return w.email;
  return w.linked_username ? `@${w.linked_username}` : `signup #${w.id}`;
}

// Mark one or several signups as duplicates, with an optional note. The mark
// leaves them out of Waiting and blocks admitting them until it is removed
// (POST …/waitlist/mark-duplicate). It sends nothing and deletes nothing.
function DuplicatePanel({
  ids, label, onClose, onMarked,
}: { ids: number[]; label?: string; onClose: () => void; onMarked: () => void }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const heading = ids.length === 1
    ? `Mark ${label || `signup #${ids[0]}`} as a duplicate`
    : `Mark ${ids.length} signups as duplicates`;
  const submit = async () => {
    if (!canWrite() || busy || !ids.length) return;
    setBusy(true);
    const { ok, data } = await send('POST', '/api/v4/admin/waitlist/mark-duplicate', { ids, note });
    setBusy(false);
    if (!ok || !data?.success) {
      topo()._alert(data?.error || 'Could not mark these signups as duplicates.');
      return;
    }
    onMarked();
  };
  return (
    <div id="admin-topo-wl-duplicate-panel">
      <Panel
        title={heading}
        subtitle="They leave the Waiting list and cannot be admitted until the mark is removed. Nothing is sent to them and nothing is deleted."
        onClose={onClose}
        closeLabel="Close the duplicate mark"
        footer={(
          <>
            <button
              id="admin-topo-wl-duplicate-save"
              type="button"
              className={BTN.primarySm}
              disabled={busy}
              onClick={submit}
            >
              {busy ? 'Marking…' : 'Mark as duplicate'}
            </button>
            <button
              id="admin-topo-wl-duplicate-cancel"
              type="button"
              className={BTN.secondarySm}
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </button>
          </>
        )}
      >
        <Field label="Note (optional)" htmlFor="admin-topo-wl-duplicate-note">
          <Input
            id="admin-topo-wl-duplicate-note"
            type="text"
            maxLength={240}
            placeholder="Note (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </Panel>
    </div>
  );
}

const WAITLIST_COLUMNS: Column<WaitlistRow>[] = [
  {
    // Who it is, in two lines (26 Nov 2026): the address with whether it was
    // confirmed, then the account it belongs to. The account was a column of
    // its own at the far end of the row, repeating the address.
    label: 'Signup',
    primary: true,
    cell: (w) => (
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-medium break-all">
          {w.phone_only ? signupLabel(w) : w.email}
          {w.phone_only ? (
            <span title="Joined from Home with the account's verified phone number, without an email">
              <Badge label={`Phone${w.phone_last4 ? ` ···${w.phone_last4}` : ''}`} />
            </span>
          ) : w.confirmed_at ? (
            <span title={`Followed the confirm link in the join email on ${fmt(w.confirmed_at)}`}>
              <Badge tone="green" label="Confirmed" />
            </span>
          ) : (
            <span title="Never followed the confirm link in the join email, so this address is unproven">
              <Badge label="Unconfirmed" />
            </span>
          )}
        </div>
        <div className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
          {w.linked_username ? (
            <>
              {`Account ${w.linked_username}`}
              {w.has_platform_access ? (
                <span className="text-emerald-700 dark:text-emerald-400">{' · has access'}</span>
              ) : null}
            </>
          ) : 'No account yet'}
        </div>
      </div>
    ),
  },
  {
    // Where the row is in the one process this screen runs, said in the two
    // words the action uses. "pending" and "Released <date>" were the old
    // pair, and neither named what an admin was looking at.
    label: 'Status',
    cell: (w) => (w.duplicate_at ? (
      <span title={duplicateTitle(w)}><Badge tone="zinc" label="Duplicate" /></span>
    ) : w.released_at ? (
      <span title={`Admitted ${fmt(w.released_at)}`}><Badge tone="mint" label="Admitted" /></span>
    ) : <Badge tone="sky" label="Waiting" />),
  },
  {
    // The queue question is "how long has this person been waiting", which an
    // absolute timestamp makes the reader compute. The timestamp is still one
    // hover away.
    label: 'Waiting',
    tdClass: 'text-xs text-zinc-500 dark:text-zinc-400',
    cell: (w) => (
      <span title={fmt(w.submitted_at)}>{(ago(w.submitted_at) || fmt(w.submitted_at)).replace(/ ago$/, '')}</span>
    ),
  },
  {
    // What this signup DID, from services/waitlist-signals.js. Facts, not a
    // score: nothing here reorders the queue by itself, and how much each of
    // these is worth is still an open product decision.
    //
    // The denominator comes from the server (`sections_total`) rather than
    // being typed in here, which is the bug this column shipped with: the
    // section list grew to seven and the column kept saying "/6".
    label: 'Answers',
    hideOnCard: true,
    cell: (w) => {
      const s = w.signals;
      const done = s ? s.sections.length : 0;
      const total = s ? s.sections_total : 0;
      if (!total) return <span className="text-xs text-zinc-500 dark:text-zinc-400">Nothing answered yet</span>;
      return (
        <div className="text-xs text-zinc-600 dark:text-zinc-300">
          <div className="flex items-center gap-2">
            <span className="adm-meter" aria-hidden="true"><i style={{ width: `${Math.round((done / total) * 100)}%` }} /></span>
            <span className="tabular-nums">{`${done} of ${total} answered`}</span>
          </div>
          {s && s.verified.length ? <div className="mt-0.5">{`verified ${s.verified.join(', ')}`}</div> : null}
        </div>
      );
    },
  },
  {
    // Both directions of the invite graph. `invited` counts who used this
    // row's link; `invited_by_email` is whose link this row used, which is
    // the half the screen never showed.
    label: 'Referrals',
    cell: (w) => {
      const brought = w.signals?.invited || 0;
      const bits: string[] = [];
      if (brought) bits.push(`Brought in ${brought}`);
      if (w.invited_by_email) bits.push(`Came from ${w.invited_by_email}`);
      else if (w.invited_by) bits.push(`Came from signup #${w.invited_by}`);
      return bits.length
        ? <span className="text-xs text-zinc-600 dark:text-zinc-300">{bits.join(' · ')}</span>
        : <span className="text-xs text-zinc-500 dark:text-zinc-400">None</span>;
    },
  },
];

const bpIdent = (u: BpRow) => u.display_name || u.username || u.email || `user #${u.id}`;

const BP_COLUMNS: Column<BpRow>[] = [
  { label: 'User', primary: true, cell: (u) => u.display_name || u.username || `user #${u.id}` },
  { label: 'Email', cell: (u) => u.email || '—', tdClass: 'text-xs text-zinc-500 font-mono dark:text-zinc-400' },
  { label: 'Requested', cell: (u) => fmt(u.bp_requested_at), tdClass: 'text-xs text-zinc-500 dark:text-zinc-400' },
  {
    label: 'Status',
    cell: (u) => (u.bp_released_at
      ? <Badge tone="green" label={`Enabled ${fmt(u.bp_released_at)}`} />
      : <Badge tone="sky" label="Waiting" />),
  },
];

// The empty states, per filter combination. Each says what this VIEW is
// empty of and how to widen it, because "No waitlist entries" under
// `only=confirmed` was reporting the filter as if it were the database.
function waitlistEmpty({ status, only, q }: { status: Status; only: Only; q: string }) {
  const scope = status === 'pending'
    ? 'waiting'
    : (status === 'released' ? 'admitted' : (status === 'duplicate' ? 'marked duplicate' : 'listed'));
  // The search goes first: it is the narrowing an admin applied last, and
  // the one most likely to be why the view is empty.
  if (q) {
    const narrowed = status !== 'all' || only !== 'any';
    return {
      title: `No ${scope} signup matches “${q}”`,
      body: 'Search looks for this text anywhere in the address or the account’s username. '
        + (narrowed
          ? 'Clear the search, or set the filters to All and Everyone, to see the rest.'
          : 'Clear the search to see the rest.'),
    };
  }
  if (only === 'confirmed') {
    return {
      title: 'Nobody here has confirmed their address',
      body: `No ${scope} signup has followed the link in its join email. `
        + 'Set the second filter back to Everyone to see the rest.',
    };
  }
  if (only === 'invited') {
    return {
      title: 'Nobody here has brought anyone in',
      body: `No ${scope} signup has had its invite link used. `
        + 'Set the second filter back to Everyone to see the rest.',
    };
  }
  if (status === 'duplicate') {
    return {
      title: 'No signup is marked as a duplicate',
      body: 'Use Mark duplicate on a waiting row, or tick several rows, to set one aside.',
    };
  }
  if (status === 'pending') {
    return {
      title: 'Nobody is waiting',
      body: 'Everyone who has signed up is already in. New signups from the public join form land here.',
    };
  }
  if (status === 'released') {
    return {
      title: 'Nobody has been admitted yet',
      body: 'Admit a waiting signup and it moves here, with the date it was let in.',
    };
  }
  return {
    title: 'No waitlist entries',
    body: 'Signups from the public join form land here.',
  };
}

function bpEmpty({ status }: { status: Status; only: Only }) {
  if (status === 'pending') {
    return {
      title: 'No requests waiting',
      body: 'Every request has been handled. A new one appears when someone asks for producer keys from the app.',
    };
  }
  if (status === 'released') {
    return {
      title: 'Nobody is producing blocks yet',
      body: 'Enable a waiting request and it moves here, with the date it happened.',
    };
  }
  return {
    title: 'No block-production requests',
    body: 'Requests appear here when a user asks for producer keys from the app.',
  };
}

// A module constant rather than an inline literal: the Queue's page fetch
// depends on it, so a fresh object per render would re-fetch the page every
// time this screen re-rendered (opening a panel, say).
const WAITLIST_SEARCH = {
  id: 'admin-topo-wl-search',
  label: 'Search the waitlist by email or username',
  placeholder: 'Search by email or username',
};

// ── The screen's shape (26 Nov 2026) ────────────────────────────────────
//
// The page was the four settings cards, then the list: its first row was
// 1,800px down, under a reminders card that printed every address it would
// write to. It is a header, four figures, and tabs now: People (the list,
// with its search, filters and actions in one bar), Trends, Reminders,
// Settings and Block producers. Every panel but Trends stays mounted.

type WaitlistTab = 'people' | 'trends' | 'reminders' | 'settings' | 'producers';
const WL_TABS_ID = 'admin-topo-wl-tabs';

/** "127 days", for the figure: how long the first in line has waited. */
function waitedFor(iso?: string | null): string | null {
  const said = ago(iso);
  if (!said) return null;
  return said === 'just now' ? 'Under a minute' : said.replace(/ ago$/, '');
}

/**
 * Waiting, admitted, who is due a reminder (admitted, not signed in yet) and
 * how long the first in line has waited. Three reads the screen already
 * makes elsewhere; a figure whose read failed or has not come is a dash.
 */
function WaitlistFigures({ refreshKey, onShow }: { refreshKey: number; onShow: (status: Status) => void }) {
  const [counts, setCounts] = useState<{ waiting: number; admitted: number; duplicates: number } | null>(null);
  const [due, setDue] = useState<number | null>(null);
  const [longest, setLongest] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  useEffect(() => {
    (async () => {
      const [analytics, reminder, first] = await Promise.all([
        fetchJson('/api/v4/admin/waitlist/analytics'),
        fetchJson('/api/v4/admin/reminder-email'),
        fetchJson('/api/v4/admin/waitlist?status=pending&page=1&per_page=1'),
      ]);
      if (!alive.current) return;
      if (analytics.ok && analytics.data?.success) {
        setCounts({
          waiting: analytics.data.data.waiting,
          admitted: analytics.data.data.admitted,
          duplicates: analytics.data.data.duplicates || 0,
        });
      }
      const d = reminder.ok && reminder.data?.success ? reminder.data.data?.due : null;
      if (d) setDue((Number(d.first) || 0) + (Number(d.last) || 0));
      if (first.ok && first.data?.success) {
        const row = (first.data.data || [])[0];
        setLongest(row ? waitedFor(row.submitted_at) : 'Nobody waiting');
      }
    })();
  }, [refreshKey]);

  const figures: Figure[] = [
    { key: 'waiting', label: 'Waiting', value: counts ? counts.waiting.toLocaleString() : null, tone: 'sky', onClick: () => onShow('pending'), title: 'Show who is waiting', detail: counts && counts.duplicates > 0 ? `${counts.duplicates.toLocaleString()} duplicates not counted` : undefined },
    { key: 'admitted', label: 'Admitted', value: counts ? counts.admitted.toLocaleString() : null, tone: 'green', onClick: () => onShow('released'), title: 'Show who was admitted' },
    { key: 'due', label: 'Admitted, due a reminder', value: due === null ? null : due.toLocaleString(), tone: 'yellow' },
    { key: 'longest', label: 'Longest wait', value: longest, tone: 'sky' },
  ];
  return <Figures id="admin-topo-wl-figures" items={figures} />;
}

function WaitlistScreen() {
  const write = canWrite();
  const [tab, setTab] = useState<WaitlistTab>('people');
  const [showBatch, setShowBatch] = useState(false);
  // A figure pressed: the People tab, on the rows it counts.
  const [show, setShow] = useState<{ status: Status; n: number } | undefined>(undefined);
  const showStatus = useCallback((status: Status) => {
    setTab('people');
    setShow((prev) => ({ status, n: (prev ? prev.n : 0) + 1 }));
  }, []);
  // Bumped when the batch-admit panel admits rows, so the queue under it
  // re-reads the page it is on instead of listing them as still waiting.
  const [refreshKey, setRefreshKey] = useState(0);
  const onBatchAdmitted = useCallback(() => setRefreshKey((k) => k + 1), []);
  // The duplicate-mark panel: which rows, how to name them, and the queue's
  // own "clear the selection and reload" once the mark is saved.
  const [markTarget, setMarkTarget] = useState<
    { ids: number[]; label?: string; done: () => void } | null
  >(null);
  const openMarkDuplicates = useCallback((ids: Array<string | number>, done: () => void) => {
    setMarkTarget({ ids: ids.map(Number), done });
  }, []);
  // One row's "Unmark duplicate", and the bulk one under the Duplicates
  // filter: no confirmation, the same as "Mark valid" on an account.
  const unmarkDuplicates = useCallback(async (ids: Array<string | number>, done: () => void) => {
    if (!canWrite()) return;
    const { ok, data } = await send('POST', '/api/v4/admin/waitlist/unmark-duplicate', { ids });
    if (!ok || !data?.success) {
      topo()._alert(data?.error || 'Could not remove the duplicate mark.');
      return;
    }
    done();
    setRefreshKey((k) => k + 1);
  }, []);

  // "Admit", not "Release". The route, the column and the mail kind keep
  // their names; this is the only place a person reads the word.
  const admitWaitlist = useCallback(async (w: WaitlistRow, reload: () => void) => {
    // A phone row waits on outbound SMS (#4096); its Admit is disabled too.
    if (!canWrite() || w.needs_sms) return;
    const unconfirmed = !w.confirmed_at
      ? ' This address was never confirmed, so the email may not reach anyone.'
      : '';
    const mailLine = (await releaseEmailOn())
      ? ` They will be emailed a link to sign in or create their account.${unconfirmed}`
      : ' They will not be emailed: the release email is switched off.';
    const okd = await topo()._confirm({
      title: `Admit ${signupLabel(w)} off the waitlist?`,
      message: `They get platform access straight away if they already have an account, `
        + `otherwise the moment they create one.${mailLine} This cannot be undone from here.`,
      confirmLabel: 'Admit',
    });
    if (!okd) return;
    const { ok, data } = await send('POST', `/api/v4/admin/waitlist/${w.id}/release`);
    if (!ok || !data?.success) { topo()._alert(data?.error || 'Could not admit this signup.'); return; }
    reload();
  }, []);

  const deleteWaitlistEntry = useCallback(async (w: WaitlistRow, reload: () => void) => {
    if (!canWrite()) return;
    const okd = await topo()._confirm({
      title: `Delete ${signupLabel(w)} from the waitlist?`,
      message: 'This removes the signup and its survey answers entirely. Anyone who used its invite '
        + 'link keeps their own place in line. This cannot be undone.',
      confirmLabel: 'Delete',
    });
    if (!okd) return;
    const { ok, data } = await send('DELETE', `/api/v4/admin/waitlist/${w.id}`);
    if (!ok || !data?.success) { topo()._alert(data?.error || 'Could not delete this signup.'); return; }
    reload();
  }, []);

  const enableBp = useCallback(async (u: BpRow, reload: () => void) => {
    if (!canWrite()) return;
    const okd = await topo()._confirm({
      title: `Enable block production for ${bpIdent(u)}?`,
      message: `Their phone gets the producer key and starts producing blocks the next time `
        + 'the app syncs its profile. This cannot be undone from here.',
      confirmLabel: 'Enable',
    });
    if (!okd) return;
    const { ok, data } = await send('POST', `/api/v4/admin/users/${u.id}/release-bp`);
    if (!ok || !data?.success) {
      topo()._alert(data?.error || 'Could not enable block production.');
      return;
    }
    reload();
  }, []);

  return (
    <>
      <ScreenHeader
        title="Waitlist"
        subtitle="Signups from the public join form. Admitting one grants platform access now if they have an account, or at signup if they do not, and emails them a link to get in."
      />
      <WaitlistFigures refreshKey={refreshKey} onShow={showStatus} />
      <Tabs<WaitlistTab>
        id={WL_TABS_ID}
        label="Waitlist"
        value={tab}
        onChange={setTab}
        tabs={[
          { key: 'people', label: 'People' },
          { key: 'trends', label: 'Trends', id: 'admin-topo-wl-analytics' },
          { key: 'reminders', label: 'Reminders' },
          { key: 'settings', label: 'Settings' },
          { key: 'producers', label: 'Block producers' },
        ]}
      />
      <TabPanel tabsId={WL_TABS_ID} tab="people" active={tab === 'people'}>
        <Queue<WaitlistRow>
          inline
          endless="people"
          show={show}
          hostId="admin-topo-wl-table"
          title="Platform waitlist"
          subtitle=""
          filterId="admin-topo-wl-status"
          filterLabel="Filter the waitlist by status"
          statusLabels={WL_STATUS_LABELS}
          onlyFilterId="admin-topo-wl-only"
          sortId="admin-topo-wl-sort"
          endpoint="/api/v4/admin/waitlist"
          search={WAITLIST_SEARCH}
          refreshKey={refreshKey}
          toolbar={write ? (
            <button
              id="admin-topo-wl-batch"
              type="button"
              className={BTN.secondarySm}
              title="Paste a list of email addresses, check who is on the waitlist, and admit them together"
              onClick={() => setShowBatch((s) => !s)}
            >
              Batch admit
            </button>
          ) : null}
          panel={showBatch ? (
            <BatchAdmitPanel onClose={() => setShowBatch(false)} onAdmitted={onBatchAdmitted} />
          ) : markTarget ? (
            <DuplicatePanel
              ids={markTarget.ids}
              label={markTarget.label}
              onClose={() => setMarkTarget(null)}
              onMarked={() => {
                const done = markTarget.done;
                setMarkTarget(null);
                done();
                setRefreshKey((k) => k + 1);
              }}
            />
          ) : null}
          exportCsv={write
            ? { id: 'admin-topo-wl-export', path: '/api/v4/admin/waitlist/export-csv' }
            : undefined}
          columns={WAITLIST_COLUMNS}
          rowKey={(w) => w.id}
          empty={waitlistEmpty}
          errorTitle="Couldn't load the waitlist"
          actions={write ? (w, reload) => (
            <>
              {!w.released_at && !w.duplicate_at ? (
                <button
                  data-release-wl={w.id}
                  data-email={w.email || undefined}
                  type="button"
                  className={BTN.rowMain}
                  disabled={!!w.needs_sms}
                  onClick={() => admitWaitlist(w, reload)}
                >
                  Admit
                </button>
              ) : null}
              {!w.released_at && !w.duplicate_at && w.needs_sms ? (
                <span data-needs-sms-wl={w.id} className="text-xs text-zinc-500 dark:text-zinc-400">
                  Needs SMS (#4096)
                </span>
              ) : null}
              {w.duplicate_at ? (
                <button
                  data-unmark-wl={w.id}
                  data-email={w.email || undefined}
                  type="button"
                  className={BTN.row}
                  onClick={() => unmarkDuplicates([w.id], reload)}
                >
                  Unmark duplicate
                </button>
              ) : (
                <button
                  data-duplicate-wl={w.id}
                  data-email={w.email || undefined}
                  type="button"
                  className={BTN.row}
                  onClick={() => setMarkTarget({ ids: [w.id], label: signupLabel(w), done: reload })}
                >
                  Mark duplicate
                </button>
              )}
              <button
                data-delete-wl={w.id}
                data-email={w.email || undefined}
                type="button"
                className={BTN.rowDanger}
                onClick={() => deleteWaitlistEntry(w, reload)}
              >
                Delete
              </button>
            </>
          ) : undefined}
          markAction={write ? {
            onMark: openMarkDuplicates,
            onUnmark: unmarkDuplicates,
            itemLabel: (w) => signupLabel(w),
          } : undefined}
          details={(w, reload) => <WaitlistDetails row={w} reload={reload} bare />}
          deleteAction={write ? {
            bulkPath: '/api/v4/admin/waitlist/bulk-delete',
            itemLabel: (w) => signupLabel(w),
            confirmTitle: (n) => `Delete ${n} waitlist ${n === 1 ? 'entry' : 'entries'}?`,
            confirmMessage: (n) => `This removes ${n === 1 ? 'this signup' : 'these signups'} and `
              + `${n === 1 ? 'its' : 'their'} survey answers entirely. This cannot be undone.`,
          } : undefined}
        />
      </TabPanel>
      {/* Its figures and chart are read when the tab is first opened, as they
          were when Analytics was a button that opened a panel. */}
      <TabPanel tabsId={WL_TABS_ID} tab="trends" active={tab === 'trends'} lazy>
        <WaitlistAnalyticsPanel />
      </TabPanel>
      <TabPanel tabsId={WL_TABS_ID} tab="reminders" active={tab === 'reminders'}>
        <ReminderEmailPanel />
      </TabPanel>
      <TabPanel tabsId={WL_TABS_ID} tab="settings" active={tab === 'settings'}>
        <SettingsGroup title="Waitlist settings" subtitle="How people get in, and what they are told. Each switch takes effect as soon as it is pressed.">
          <WaitlistSwitchPanel onChanged={onBatchAdmitted} />
          <StoryLandingPanel />
          <ReleaseEmailPanel />
        </SettingsGroup>
      </TabPanel>
      <TabPanel tabsId={WL_TABS_ID} tab="producers" active={tab === 'producers'}>
        <Queue<BpRow>
          hostId="admin-topo-bpq-table"
          title="Block-producer queue"
          subtitle="Users who asked to produce blocks. Enabling one hands their phone the producer key."
          filterId="admin-topo-bpq-status"
          filterLabel="Filter the block-producer queue by status"
          statusLabels={BP_STATUS_LABELS}
          endpoint="/api/v4/admin/bp-queue"
          columns={BP_COLUMNS}
          rowKey={(u) => u.id}
          empty={bpEmpty}
          errorTitle="Couldn't load block-production requests"
          actions={write ? (u, reload) => (!u.bp_released_at ? (
            <button
              data-release-bp={u.id}
              data-identifier={bpIdent(u)}
              type="button"
              className={BTN.rowPrimary}
              onClick={() => enableBp(u, reload)}
            >
              Enable
            </button>
          ) : null) : undefined}
        />
      </TabPanel>
    </>
  );
}

// SurveyAnswers is exported for tests/topochain-waitlist-survey.test.js, which
// renders it against a hostile payload. The staging seed's answers are fixtures
// of our own writing, so a declared browser check cannot reach a real one — and
// the rule this enforces (an API-supplied URL is never a clickable href) is
// exactly the kind that needs executing, not grepping.
//
// WAITLIST_COLUMNS is exported for the same reason, for
// tests/admin-waitlist-status-column.test.js. The Status cell's admitted
// shape cannot be reached by a declared browser check either: the queue opens
// on `status: 'pending'`, whose server filter is `released_at IS NULL`, so an
// admitted row is never in the table a check at `/#admin/waitlist` sees.
//
// The batch-admit copy helpers and waitlistEmpty are exported for
// tests/topochain-admin-waitlist-batch.test.js: a lookup's answer only exists
// after a POST, so no static render or declared check reaches the sentences
// an admin reads about each pasted address.
export {
  SurveyAnswers, WaitlistScreen, WAITLIST_COLUMNS, WaitlistDetails, reminderLine,
  BatchAdmitPanel, WaitlistSwitchPanel, admitOutcomeLine, resolutionSummary, resolvedDetail, waitlistEmpty,
};
