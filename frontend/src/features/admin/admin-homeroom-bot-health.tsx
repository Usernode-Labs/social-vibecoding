'use strict';

import { AdminUI } from './admin-console.js';
import { Badge } from './topochain/ui.tsx';

// Rollout health (#admin/homeroom-bot, Overview): whether the bot is
// working, over the last week. The numbers and
// which of them are past their line come from the dashboard's payload
// (services/homeroom-bot-health.js); this file only says them. A figure
// with too little behind it says so instead of passing a verdict, and only
// a figure past its line gets a badge.

type Watch = boolean | null;

export interface RolloutHealthData {
  days: number;
  proposals: {
    up: number; merged: number; closed: number; open: number; settled: number;
    mergeRate: number | null; timed: number;
    medianHoursToProposal: number | null; slowestHoursToProposal: number | null;
  };
  questions: {
    asked: number; answered: number; settledOtherwise: number; waitingOfAsked: number;
    medianMinutesToAnswer: number | null; waiting: number; oldestWaitingAt: string | null;
  };
  turns: { runs: number; failed: number; builds: number; buildsFailed: number };
  chat: { turns: number; failed: number; unanswered: number; recovered: number; claimsCaught: number };
  cards: { total: number; repaired: number; whole: number; lines: number; fallback: number; kinds: Record<string, number> };
  watch: { mergeRate: Watch; hoursToProposal: Watch; questionsWaiting: Watch; turnFailures: Watch; chatFailures: Watch; cardFallbacks: Watch };
  rereads?: Rereads | null;
}

// Step 5 of the bot's one model (services/homeroom-bot-health.js
// shapeRereads): whether it reads requests again less, and says less twice.
export interface RereadWeek {
  week: string;
  reads: number;
  why: Record<string, number>;
  taps: number;
  notFound: number;
  gone: number;
  surfaces: Record<string, { taps: number; notFound: number; gone: number }>;
}

export interface Rereads {
  days: number;
  weeks: number;
  reads: number;
  requests: number;
  perRequest: number | null;
  otherRuns: Record<string, number>;
  byWeek: RereadWeek[];
  claimRepair: { recovered: number; turns: number; rate: number | null };
  // Counted by step 4 from its said-once keys; null until then.
  duplicateNotes: number | null;
}

export interface RereadRow {
  key: 'reads' | 'why' | 'repair' | 'taps' | 'notes';
  label: string;
  value: string;
  lines: string[];
}

// One DM answer that failed on the way, as the payload's dmChat lists the
// last week's (homeroom-bot.js dmChatSummary): codes, never the words.
export interface ChatFailure {
  at: string;
  username: string;
  error: string | null;
  failures: string[];
  fallback: string | null;
  rounds: number;
}

export interface HealthRow {
  key: 'proposals' | 'time' | 'questions' | 'turns' | 'chat' | 'cards';
  label: string;
  value: string;
  detail: string;
  watch: Watch;
  // What to look at when it is past its line, or why there is no verdict.
  note: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A span of hours as a person says it: "40 min", "3 h", "2 d 4 h". Pure. */
export function duration(hours: number | null | undefined): string {
  if (hours == null || !Number.isFinite(hours) || hours < 0) return '–';
  const minutes = Math.round(hours * 60);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  const h = Math.round(hours);
  if (h < 24) return `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

const percent = (rate: number | null) => (rate == null ? '–' : `${Math.round(rate * 100)}%`);

// #6269: a plan card check that broke, by the code the event carries.
const CARD_KIND: Record<string, string> = {
  summary_long: 'summary too long',
  line_empty: 'line empty',
  line_long: 'line too long',
  line_not_sentence: 'line not a whole sentence',
  line_unmarked: 'no screen marks the change',
};

/** The rule cards broke most often, "summary too long (4)", or ''. Pure. */
function cardKindLine(kinds: Record<string, number>): string {
  const entries = Object.entries(kinds).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!entries.length) return '';
  const [code, n] = entries[0];
  return `${CARD_KIND[code] || code} (${n})`;
}

/** The panel's rows, from the payload's figures. Pure. */
export function healthRows(h: RolloutHealthData, now: number = Date.now()): HealthRow[] {
  const { proposals: p, questions: q, turns: t, chat: c, cards: k, watch: w } = h;
  const tooFew = (what: string) => `Too few ${what} to judge yet.`;
  const oldest = q.oldestWaitingAt ? Date.parse(q.oldestWaitingAt) : NaN;
  return [
    {
      key: 'proposals',
      label: 'Its proposals that merged',
      value: percent(p.mergeRate),
      detail: p.up
        ? `${plural(p.up, 'proposal')} put up: ${p.merged} merged, ${p.closed} closed without merging, ${p.open} still open.`
        : 'It put up no proposals.',
      watch: w.mergeRate,
      note: w.mergeRate ? 'Fewer than half of its settled proposals merged. The closed ones say what the groups turned down.'
        : w.mergeRate == null ? tooFew('settled proposals') : '',
    },
    {
      key: 'time',
      label: 'From request to proposal',
      value: duration(p.medianHoursToProposal),
      detail: p.timed
        ? `The median over ${plural(p.timed, 'proposal')}. The slowest took ${duration(p.slowestHoursToProposal)}.`
        : 'No proposal to time yet.',
      watch: w.hoursToProposal,
      note: w.hoursToProposal ? 'Half its proposals took more than a day from the request. The queue and the builds say where the time went.'
        : w.hoursToProposal == null ? tooFew('proposals') : '',
    },
    {
      key: 'questions',
      label: 'Its questions still waiting',
      value: q.asked ? `${q.waitingOfAsked} of ${q.asked}` : '0',
      detail: `${q.answered} answered${q.medianMinutesToAnswer == null ? '' : ` (in ${duration(q.medianMinutesToAnswer / 60)}, the median)`}, ${q.settledOtherwise} settled another way. ${
        q.waiting ? `${plural(q.waiting, 'question')} waiting in all; the oldest was asked ${duration(Number.isNaN(oldest) ? null : (now - oldest) / 3600000)} ago.` : 'None is waiting.'}`,
      watch: w.questionsWaiting,
      note: w.questionsWaiting ? 'More than half of this week\'s questions are still waiting on an answer. Are they hard to answer?'
        : w.questionsWaiting == null ? tooFew('questions') : '',
    },
    {
      key: 'turns',
      label: 'Its turns that failed',
      value: `${t.failed + t.buildsFailed} of ${t.runs + t.builds}`,
      detail: `${t.failed} of ${plural(t.runs, 'triage and follow-up turn')}, ${t.buildsFailed} of ${plural(t.builds, 'build')}. A turn stopped on its budget is not counted.`,
      watch: w.turnFailures,
      note: w.turnFailures ? 'More than 1 in 10 of its turns failed. Verdicts, filtered to Failed, has the errors.'
        : w.turnFailures == null ? tooFew('turns') : '',
    },
    {
      key: 'chat',
      label: 'DM answers it could not write',
      value: `${c.failed} of ${c.turns}`,
      detail: `${c.unanswered} answered by nothing at all, ${c.recovered} answered after a retry, ${c.claimsCaught} said it had done something it had not and were written again.`,
      watch: w.chatFailures,
      note: w.chatFailures ? 'More than 1 in 10 of its DM answers failed. The failures are listed below.'
        : w.chatFailures == null ? tooFew('DM answers') : '',
    },
    {
      key: 'cards',
      label: 'Plan cards that fell back',
      value: `${k.fallback} of ${k.total}`,
      detail: k.total
        ? `${k.repaired} fixed by a repair turn, ${k.lines} kept their numbered lines without a summary, ${k.fallback} fell back to the older lines.${cardKindLine(k.kinds) ? ` Most often: ${cardKindLine(k.kinds)}.` : ''}`
        : 'No plan card failed its checks.',
      watch: w.cardFallbacks,
      note: w.cardFallbacks ? 'More than 1 in 5 of its plan cards fell back to the older lines. The rules they broke are the place to start.'
        : w.cardFallbacks == null ? tooFew('plan cards') : '',
    },
  ];
}

// The runs that read no request, by their kind (homeroom_bot_runs.look_kind).
const RUN_KIND: Record<string, string> = {
  fix: 'fix round',
  sync: 'sync with main',
  hand_off: 'hand-off',
  retry: 'retry',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Week of 9 Nov", from the week's Monday ("2026-11-09"). Pure. */
export function weekLabel(week: string): string {
  const d = new Date(`${week}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? week : `Week of ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** What started a week's reads, most first: "changed:discussion 5, new 2". Pure. */
function whyLine(why: Record<string, number>): string {
  return Object.entries(why || {}).filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([code, n]) => `${code} ${n}`).join(', ');
}

/** The re-read numbers' rows (step 5), newest week first. Pure. */
export function rereadRows(r: Rereads): RereadRow[] {
  const weeks = r.byWeek || [];
  const latest = weeks[0];
  const other = Object.entries(r.otherRuns || {}).filter(([, n]) => n > 0)
    .map(([kind, n]) => plural(n, RUN_KIND[kind] || kind)).join(', ');
  const read = weeks.filter((w) => w.reads > 0);
  const tapped = weeks.filter((w) => w.taps > 0);
  return [
    {
      key: 'reads',
      label: 'Reads per request',
      value: r.perRequest == null ? '–' : r.perRequest.toFixed(1),
      lines: [
        `${plural(r.reads, 'read')} of ${plural(r.requests, 'request')} in the last ${r.days} days. A held verdict used again without a read is not one.`,
        other ? `Not reads: ${other}.` : 'Every run was a read.',
      ],
    },
    {
      key: 'why',
      label: 'Why it read, by week',
      value: latest ? String(latest.reads) : '0',
      lines: read.length ? read.map((w) => `${weekLabel(w.week)}: ${whyLine(w.why)}.`) : [`No reads in the last ${r.weeks} weeks.`],
    },
    {
      key: 'repair',
      label: 'Chat answers repaired',
      value: percent(r.claimRepair.rate),
      lines: [`${r.claimRepair.recovered} of ${plural(r.claimRepair.turns, 'answer')} in the last ${r.days} days were asked again before they were sent: a request that failed, or a claim it had not done.`],
    },
    {
      key: 'taps',
      label: 'Taps on buttons that did nothing',
      value: latest ? `${latest.notFound + latest.gone} of ${latest.taps}` : '0',
      lines: tapped.length
        ? tapped.map((w) => `${weekLabel(w.week)}: ${w.notFound} found nothing to do (404), ${w.gone} found the offer gone (410), of ${plural(w.taps, 'tap')}.`)
        : [`No taps on its offers in the last ${r.weeks} weeks.`],
    },
    {
      key: 'notes',
      label: 'Notes said twice per request',
      value: r.duplicateNotes == null ? '–' : String(r.duplicateNotes),
      lines: [r.duplicateNotes == null ? 'Could not be counted just now.' : `Notes on requests said, or asked for, more than once in the last ${r.days} days.`],
    },
  ];
}

// One figure's tile, in the rollout rows and the re-read rows alike.
const FIGURE = 'rounded-xl bg-zinc-100 dark:bg-zinc-800 p-3';

// #4210: an error that should not happen, as the payload's incidents list
// them (services/platform-incidents.js): build_interrupted, and a red check
// that is not its change's doing (checks_not_change).
export interface Incident {
  at: string;
  kind: string;
  app: string | null;
  runId: number | null;
  issueNumber: number | null;
  why: string | null;
  outcome: string | null;
}

export interface Incidents {
  days: number;
  total: number;
  items: Incident[];
}

export const INCIDENT_KIND: Record<string, string> = {
  build_interrupted: 'Build interrupted',
  checks_not_change: 'Red check not caused by its change',
  // The leaked-link guard (services/community-invites.js GUARD).
  invite_link_busy: 'Invite link brought in many people',
  invite_link_paused: 'Invite link paused',
  // services/openrouter-credit.js noteOutage, bot-turn-failure.js. One kind
  // for both causes (the account's credit, or the bot's weekly budget); the
  // incident's own `why` beside it says which, in the refusal's words.
  credit_out: 'Credit or the weekly budget ran out',
  bot_turn_platform: 'Bot turn failed on Homeroom\'s side',
  // #7516: a filed request's place in the bot's line could not be recorded
  // with it; the request is kept and the refresh queues it shortly.
  bot_filing_unqueued: 'A filed request could not be queued',
  // services/wasm-production.js fallBack: an app served from Wasm in
  // production is back on its container; `why` says what failed.
  wasm_fell_back: 'App went back from Wasm to Node',
};

export const INCIDENT_OUTCOME: Record<string, string> = {
  resumed: 'carried on from its plan',
  requeued: 'started over from the request',
  failed: 'stopped: too many in a row',
  // A first version's review a restart cut short (homeroom-bot.js
  // noteReviewIncident): what was proposed.
  fix_kept: 'review fix booted, proposed',
  fix_rolled_back: 'review fix rolled back, proposed',
  proposed_as_it_stood: 'proposed as it stood',
  review_carried_on: 'review carried on where it was cut',
  not_open: 'request no longer open',
  // wasm_fell_back: the app is served by its container again.
  node: 'served by its container again',
};

/** One incident as a line: when, what, where, why, what became of it. Pure. */
export function incidentLine(i: Incident): string {
  const at = new Date(i.at);
  const when = Number.isNaN(at.getTime()) ? '' : at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const where = i.app ? `${i.app}${i.issueNumber != null ? ` #${i.issueNumber}` : ''}` : '';
  return [
    when,
    INCIDENT_KIND[i.kind] || i.kind,
    where,
    i.runId != null ? `run ${i.runId}` : '',
    i.why || '',
    i.outcome ? (INCIDENT_OUTCOME[i.outcome] || i.outcome) : '',
  ].filter(Boolean).join(' · ');
}

/** One failed DM answer as a line: when, who, why, what answered. Pure. */
export function failureLine(f: ChatFailure): string {
  const at = new Date(f.at);
  const when = Number.isNaN(at.getTime()) ? '' : at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return [
    when,
    `@${f.username}`,
    f.error ? f.error : 'answered after a retry',
    f.failures.length ? f.failures.join(', ') : '',
    f.fallback ? `answered by: ${f.fallback}` : '',
  ].filter(Boolean).join(' · ');
}

export function RolloutHealth({ health, failures, incidents }: {
  health?: RolloutHealthData | null; failures?: ChatFailure[]; incidents?: Incidents | null;
}) {
  const rows = health ? healthRows(health) : [];
  const flagged = rows.filter((r) => r.watch).length;
  const list = failures || [];
  const unexpected = incidents?.items || [];
  const unexpectedTotal = incidents?.total || 0;
  return (
    <div className={`${AdminUI.card} p-4`} id="admin-homeroom-bot-rollout">
      <div className={AdminUI.cardHeader}>
        <h3 className={AdminUI.cardTitle}>Rollout health</h3>
        <span className={AdminUI.cardDescription} id="admin-homeroom-bot-rollout-summary">
          {!health ? 'Loading…'
            : flagged ? `${plural(flagged, 'figure')} worth a look`
              : `Nothing past its line in the last ${health.days} days`}
        </span>
      </div>
      {health ? (
        <ul className="grid gap-3 md:grid-cols-2" id="admin-homeroom-bot-rollout-rows">
          {rows.map((r) => (
            <li key={r.key} className={FIGURE} data-rollout={r.key} data-watch={r.watch == null ? 'unknown' : String(r.watch)}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className={AdminUI.muted}>{r.label}</span>
                {r.watch ? <Badge tone="amber" label="Worth a look" /> : null}
              </div>
              <div className="text-2xl font-semibold mt-0.5 tabular-nums">{r.value}</div>
              <p className={AdminUI.muted}>{r.detail}</p>
              {r.note ? <p className={`${AdminUI.muted} mt-1`}>{r.note}</p> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {health?.rereads ? (
        <div className="mt-4" id="admin-homeroom-bot-rereads">
          <div className={AdminUI.cardHeader}>
            <h4 className={AdminUI.sectionTitle}>Reading again</h4>
            <span className={AdminUI.cardDescription}>Whether it reads requests again less, and says less twice</span>
          </div>
          <ul className="grid gap-3 md:grid-cols-2" id="admin-homeroom-bot-rereads-rows">
            {rereadRows(health.rereads).map((r) => (
              <li key={r.key} className={FIGURE} data-reread={r.key}>
                <span className={AdminUI.muted}>{r.label}</span>
                <div className="text-2xl font-semibold mt-0.5 tabular-nums">{r.value}</div>
                {r.lines.map((line, i) => <p key={i} className={AdminUI.muted}>{line}</p>)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <details className="mt-3" id="admin-homeroom-bot-rollout-failures">
        <summary className={`${AdminUI.muted} cursor-pointer`}>
          {list.length ? `DM answers that failed in the last 7 days (${list.length}${list.length >= 20 ? ', the latest' : ''})` : 'No DM answer failed in the last 7 days'}
        </summary>
        {list.length ? (
          <ul className="text-sm space-y-1 mt-2">
            {list.map((f, i) => <li key={`${f.at}-${i}`} className="break-words">{failureLine(f)}</li>)}
          </ul>
        ) : null}
      </details>
      <details className="mt-2" id="admin-homeroom-bot-unexpected" data-count={unexpectedTotal}>
        <summary className={`${AdminUI.muted} cursor-pointer`}>
          {unexpectedTotal
            ? `Unexpected events in the last ${incidents?.days ?? 7} days (${unexpectedTotal}${unexpectedTotal > unexpected.length ? `, the latest ${unexpected.length}` : ''})`
            : `No unexpected events in the last ${incidents?.days ?? 7} days`}
        </summary>
        {unexpected.length ? (
          <ul className="text-sm space-y-1 mt-2" id="admin-homeroom-bot-unexpected-list">
            {unexpected.map((i, n) => <li key={`${i.at}-${n}`} className="break-words" data-kind={i.kind}>{incidentLine(i)}</li>)}
          </ul>
        ) : null}
        {/* #4296: the whole log, every kind, with filters and daily counts. */}
        <a className={`${AdminUI.btn.link} text-sm inline-block mt-2`} href="#admin/incidents" id="admin-homeroom-bot-unexpected-all">
          All unexpected events
        </a>
      </details>
    </div>
  );
}
