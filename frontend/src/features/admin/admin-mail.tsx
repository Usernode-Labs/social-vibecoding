'use strict';

import { useCallback, useEffect, useRef, useState } from 'react';

// The shared admin class-string registry. This was a bare global read that
// depended on <script> order (admin-console.js loaded first); inside the
// React bundle the dependency is explicit (#1082 chunk E).
import { AdminUI } from './admin-console.js';
import { AppMail } from './admin-app-mail.tsx';
import { mountLegacyPortal, unmountLegacyPortal } from '../../lib/legacy-portals';
import {
  Badge, EmptyState, ErrorState, Field, Figures, Input, List, Panel, ScreenHeader, Segmented,
  Skeleton, TabPanel, Tabs, Toolbar,
} from './topochain/ui.tsx';
import type { Column, Figure } from './topochain/ui.tsx';

// Email delivery section of the admin console (#admin/mail).
//
// Platform outbound mail is always-200 by contract (SPEC 1667): the OTP
// request and the waitlist join tell the user "check your email" whether
// the mail was delivered, throttled, or never had a transport to go out
// on. That is deliberate — it is what stops the endpoints being account
// oracles — but it means a broken mailer is INVISIBLE from every user
// surface. This section is the compensating visibility.
//
// ── Layout (Dec 2026) ─────────────────────────────────────────────────
//
// It was one long column of five differently drawn cards: status, provider,
// test send, engagement reports and the ledger, each with its own borders and
// its own table. It is now the SMS section's shape, built from the kit's
// parts (topochain/ui.tsx):
//
//   - a one-line answer to "is mail going out, and who sends it?"
//     (#admin-mail-health), above everything, on every tab;
//   - four figures from the reads the page already makes (sent and not sent
//     in the last 24 hours, held back by the throttle, the approximate open
//     rate over 30 days);
//   - five tabs, by job, most read first:
//       Recent email activity — the ledger (#admin-mail-activity)
//       Engagement            — the 30-day reports (#admin-mail-reports)
//       From apps             — the email apps send their subscribers, which
//                               has a provider of its own (./admin-app-mail.tsx)
//       Send a test email     — the test send (#admin-mail-send)
//       Settings              — the configuration (#admin-mail-status) and
//                               who sends (#admin-mail-provider)
//
// Every panel stays mounted (TabPanel hides with the attribute), so the ids
// the declared checks select on are in the document whichever tab is up.
// The words they read stay visible on the first tab: "Recent email activity"
// is that tab's name, and "Email is sent by" opens the health line.
//
// PERMISSIONS: visible to any admin (full and view-only). The two reads
// are open to both; changing the provider and the test send are
// full-admin-only, so a view-only admin gets an explanatory note where the
// Save button and the form would be. The server enforces that independently
// via requireAdminWrite — the hidden controls are a courtesy, not the
// control.
//
// ── React-owned (#1120 slice 12) ──────────────────────────────────────
//
// The `generation` counter is gone: a test send legitimately takes up to
// ~17 seconds, so the window in which the operator navigates away
// mid-request is not theoretical. React unmounting the component covers
// that, and the `alive` ref covers the narrower "did THIS component go
// away" question rather than "does that id still belong to me".

interface ProviderOption {
  name: string;
  label?: string;
  configured?: boolean;
  /** Can be chosen: configured, or a staging preview, which only logs. */
  ready?: boolean;
  missing?: string[];
}

interface MailStatus {
  configured?: boolean;
  stagingLogOnly?: boolean;
  provider?: string;
  /** The provider that was named, or `auto` when nobody named one. */
  requestedProvider?: string;
  /** Who named it: an admin's saved choice, the deploy's variable, or neither. */
  source?: 'admin' | 'env' | 'default';
  from?: string;
  usingDefaultFrom?: boolean;
  suggestedRecipient?: string;
  affectedFlows?: string[];
  providers?: ProviderOption[];
  missing?: string[];
}

interface Outcome {
  status?: string;
  provider?: string;
  from?: string;
  reference?: string;
  providerMessageId?: string;
  durationMs?: number;
  error?: string;
  deliveryId?: number;
  message?: { subject?: string };
}

interface Delivery {
  id: number;
  created_at?: string;
  kind?: string;
  recipient?: string;
  provider?: string;
  status?: string;
  error?: string;
}

const canWrite = () => !!(typeof window !== 'undefined'
  && (window as any).AdminConsole && (window as any).AdminConsole.canWrite());

// Non-throwing fetch: an /api/* route that falls through to the SPA shell on
// auth loss answers 200 + HTML, and res.json() on that throws. `status: 0`
// means the request never got an answer at all, which the result panel
// reports differently from a send the platform refused.
async function fetchJson(url: string, opts?: RequestInit): Promise<{ status: number; ok: boolean; data: any }> {
  try {
    const res = await fetch(url, { credentials: 'same-origin', ...(opts || {}) });
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return { status: res.status, ok: res.ok, data: null };
    try { return { status: res.status, ok: res.ok, data: await res.json() }; } catch {
      return { status: res.status, ok: res.ok, data: null };
    }
  } catch {
    return { status: 0, ok: false, data: null };
  }
}

// The kit's soft pill per delivery status, for a status repeated down a list.
// `sent` is the only unambiguously good outcome; `suppressed_rate_limit` is the
// throttle working, not a fault, so it reads as "needs a look", not red. The
// raw status is the pill's word: it is the same word the ledger stores, and an
// operator comparing the test result to the list should see one vocabulary.
const STATUS_TONES: Record<string, string> = {
  sent: 'mint',
  skipped_staging: 'sky',
  suppressed_rate_limit: 'amber',
  no_transport: 'amber',
  failed: 'red',
  suppressed_bounce: 'red',
  suppressed_invalid: 'red',
  no_template: 'red',
  invalid_recipient: 'red',
};

function StatusBadge({ status }: { status?: string }) {
  return <Badge tone={STATUS_TONES[status || ''] || 'zinc'} label={status || 'unknown'} />;
}

// One plain-English sentence per outcome. The raw status is shown too — it is
// the same word the ledger uses.
function outcomeHeadline(outcome: Outcome): string {
  switch (outcome.status) {
    case 'sent': return 'Delivered to the provider. Check the inbox.';
    case 'skipped_staging': return 'Rendered to the platform log. Staging never delivers mail.';
    case 'failed': return 'The provider refused the message.';
    case 'no_transport': return 'Nothing was sent: no mail transport is configured.';
    case 'no_template': return 'Nothing was sent: no email template could be loaded or rendered.';
    case 'suppressed_bounce': return 'Nothing was sent: this address has bounced or reported spam.';
    case 'suppressed_invalid': return 'Nothing was sent: this account is marked invalid (Admin › Users).';
    case 'suppressed_rate_limit': return 'Held back by the outbound throttle.';
    case 'invalid_recipient': return 'Nothing was sent: that address could not be used.';
    default: return 'The send finished with an unexpected result.';
  }
}

const MUTED = 'text-xs text-zinc-500 dark:text-zinc-400';
const SUBHEAD = 'adm-title text-sm font-semibold mb-2';

function Mono({ children }: { children: React.ReactNode }) {
  return <code className="font-mono text-xs">{children}</code>;
}

/** Comma-joined `<code>` list — the `.map(...).join(', ')` the templates used. */
function CodeList({ keys }: { keys?: string[] }) {
  return (
    <>
      {(keys || []).map((k, i) => (
        // eslint-disable-next-line react/no-array-index-key
        <span key={i}>{i ? ', ' : ''}<Mono>{k}</Mono></span>
      ))}
    </>
  );
}

const when = (iso?: string) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '');

function providerLabel(status: MailStatus, name?: string): string {
  const o = (status.providers || []).find((p) => p.name === name);
  return (o && o.label) || name || 'unknown';
}

// ── The answer above the tabs ──────────────────────────────────────────

/**
 * One line, on every tab: does mail go out, and who sends it. The detail
 * (what each provider lacks, which flows are affected) is on the Settings
 * tab, beside the control that fixes it.
 */
function MailHealth({ status, failed, onSettings }: {
  status: MailStatus | null; failed: boolean; onSettings: () => void;
}) {
  let badge: React.ReactNode = null;
  let line: React.ReactNode;
  if (failed) {
    badge = <Badge tone="red" label="Unknown" />;
    line = 'Could not load the mail configuration.';
  } else if (!status) {
    line = <span className={AdminUI.loading}>Loading…</span>;
  } else if (status.stagingLogOnly) {
    // A staging preview is a clone of production data, so it can never reach
    // a real provider: say so plainly rather than letting a tester wait for
    // an inbox that will never fill.
    badge = <Badge tone="sky" label="Staging" />;
    line = <>
      {'Email is sent by nobody on this staging preview: every message is written to the platform log ('}
      <Mono>platform-mail</Mono>{') instead.'}
    </>;
  } else if (status.configured) {
    badge = <Badge tone="mint" label="Working" />;
    line = <>
      {'Email is sent by '}<span className="font-medium">{providerLabel(status, status.provider)}</span>
      {', as '}<Mono>{status.from || '(unset)'}</Mono>{'.'}
    </>;
  } else {
    badge = <Badge tone="red" label="Not deliverable" />;
    line = 'Email is sent by nobody: no mail sender is configured, and people are still told to check their email.';
  }
  return (
    <div id="admin-mail-health" className={`${AdminUI.card} mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm`}>
      {badge}
      <span className="min-w-0 flex-1 break-words">{line}</span>
      {status && !failed && !status.configured && !status.stagingLogOnly ? (
        <button type="button" className={AdminUI.btn.outlineSm} onClick={onSettings}>How to fix it</button>
      ) : null}
    </div>
  );
}

// ── Settings: the configuration and who sends ──────────────────────────

function Sender({ s }: { s: MailStatus }) {
  return (
    <p className={`${MUTED} mt-2`}>
      {'Sending as '}<Mono>{s.from || '(unset)'}</Mono>
      {s.usingDefaultFrom ? ' (built-in default)' : null}
    </p>
  );
}

function StatusCard({ status, failed }: { status: MailStatus | null; failed: boolean }) {
  if (failed) return <ErrorState title="Could not load the mail configuration." />;
  if (!status) return <Skeleton rows={3} />;

  if (status.stagingLogOnly) {
    return (
      <Panel title="Staging preview: email is rendered to the log, never delivered">
        <p className="text-sm">
          {'This preview holds a clone of production data, so it must not mail real people. Login codes and links appear in the platform log ('}
          <Mono>platform-mail</Mono>
          {') so you can complete a flow by hand. A test send here checks the plumbing up to the transport and stops there.'}
        </p>
        <Sender s={status} />
      </Panel>
    );
  }

  if (status.configured) {
    return (
      <Panel title="Configuration">
        <p className="text-sm">
          <Badge tone="mint" label="Email is configured" />
          {' Login codes and waitlist confirmations are being sent via '}
          <span className="font-medium">{status.provider || 'unknown'}</span>{'.'}
        </p>
        <Sender s={status} />
      </Panel>
    );
  }

  return (
    <Panel title="Email is not deliverable: no mail sender configured" tone="danger">
      <p className="text-sm">These flows still report success to the user but deliver nothing:</p>
      <ul className="list-disc ms-5 mt-1 text-sm">
        {/* eslint-disable-next-line react/no-array-index-key */}
        {(status.affectedFlows || []).map((f, i) => <li key={i}>{f}</li>)}
      </ul>
      <p className="text-sm mt-3">
        {'Set '}<CodeList keys={status.missing} />
        {' in the platform’s Platform variables panel, then redeploy. The mailbox behind those credentials must also be authorised to send as '}
        <Mono>{status.from || ''}</Mono>{'.'}
      </p>
    </Panel>
  );
}

const SOURCE_NOTES: Record<string, string> = {
  admin: 'Saved by an admin. That choice wins over the deploy’s default.',
  env: 'The deploy’s default, from PLATFORM_MAIL_PROVIDER. An admin can change it here.',
  default: 'The deploy’s default: Gmail, or the HTTP API when Gmail is not set up. An admin can change it here.',
};

/** The option the card shows as chosen: the one that was named, else the one sending. */
function selectedProvider(status: MailStatus): string {
  const names = (status.providers || []).map((o) => o.name);
  if (status.requestedProvider && names.includes(status.requestedProvider)) return status.requestedProvider;
  if (status.provider && names.includes(status.provider)) return status.provider;
  return '';
}

/**
 * Who sends platform mail. The saved choice wins over PLATFORM_MAIL_PROVIDER
 * and is read at send time, so it takes effect within seconds, with no
 * redeploy. A provider that is not ready cannot be chosen, here or on the
 * server (409). Each provider says what it lacks, so this card is also the
 * list of what to set up.
 */
function ProviderCard({ status, write, onSaved }: {
  status: MailStatus; write: boolean; onSaved: () => void;
}) {
  const options = status.providers || [];
  const selected = selectedProvider(status);
  const [picked, setPicked] = useState(selected);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => { setPicked(selected); }, [selected]);

  const option = options.find((o) => o.name === picked);
  const changed = picked !== selected;

  const save = async () => {
    if (!write || saving || !option || !option.ready) return;
    setSaving(true);
    setNote(null);
    const res = await fetchJson('/api/admin/mail/provider', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: picked }),
    });
    if (!alive.current) return;
    setSaving(false);
    if (res.status === 0) {
      setNote({ text: 'Could not reach the platform. The provider was not changed.', bad: true });
      return;
    }
    if (!res.ok) {
      const missing = res.data && Array.isArray(res.data.missing) ? res.data.missing : [];
      setNote({
        text: `${(res.data && res.data.error) || 'The platform refused the change.'}${missing.length ? ` Missing: ${missing.join(', ')}.` : ''}`,
        bad: true,
      });
      return;
    }
    setNote({
      text: status.stagingLogOnly
        ? `Saved: ${option.label || option.name}. This preview still only logs.`
        : `Saved. Email is now sent by ${option.label || option.name}. Send a test email to check it.`,
    });
    onSaved();
  };

  return (
    <div id="admin-mail-provider">
      <Panel
        title="Email is sent by"
        footer={write ? (
          <button
            id="admin-mail-provider-save"
            type="button"
            className={AdminUI.btn.primary}
            disabled={saving || !changed || !option || !option.ready}
            onClick={save}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        ) : undefined}
      >
        {options.map((o) => (
          <label key={o.name} className="flex items-start gap-2 text-sm py-1">
            <input
              type="radio"
              name="admin-mail-provider"
              value={o.name}
              checked={picked === o.name}
              disabled={!write || !o.ready}
              onChange={() => setPicked(o.name)}
              className="mt-1"
            />
            <span>
              <span className="font-medium">{o.label || o.name}</span>
              {o.ready ? (
                <span className="text-xs text-emerald-700 dark:text-emerald-400">{' Ready'}</span>
              ) : (
                <span className="text-xs text-amber-700 dark:text-amber-400">
                  {' Needs '}<CodeList keys={o.missing} />
                </span>
              )}
            </span>
          </label>
        ))}
        <p className={`${MUTED} mt-1`}>
          {SOURCE_NOTES[status.source || 'default'] || SOURCE_NOTES.default}
          {' A provider that is not ready cannot be chosen.'}
          {status.stagingLogOnly ? ' This preview saves the choice and still only logs.' : ''}
        </p>
        {!write ? (
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-2">
            Changing who sends email needs full admin access. Any admin can read this section.
          </p>
        ) : null}
        {note ? (
          <p className={`text-sm mt-2 ${note.bad ? 'text-rose-600 dark:text-rose-400' : 'text-zinc-500 dark:text-zinc-400'}`}>
            {note.text}
          </p>
        ) : null}
      </Panel>
    </div>
  );
}

// ── Send a test email ──────────────────────────────────────────────────

function OutcomeRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-2">
      <dt className="text-zinc-500 dark:text-zinc-400 w-24 shrink-0">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function OutcomePanel({ outcome, onShow }: { outcome: Outcome; onShow: () => void }) {
  const subject = outcome.message && outcome.message.subject;
  return (
    <div className={`${AdminUI.card} px-4 py-3 text-sm mt-3`}>
      <div className="font-semibold mb-2">{outcomeHeadline(outcome)}</div>
      <dl className="space-y-1">
        <OutcomeRow label="Status"><StatusBadge status={outcome.status} /></OutcomeRow>
        <OutcomeRow label="Provider">{outcome.provider || '—'}</OutcomeRow>
        <OutcomeRow label="Sent as"><Mono>{outcome.from || '(unset)'}</Mono></OutcomeRow>
        {outcome.reference ? <OutcomeRow label="Reference"><Mono>{outcome.reference}</Mono></OutcomeRow> : null}
        {outcome.providerMessageId
          ? <OutcomeRow label="Provider id"><Mono>{outcome.providerMessageId}</Mono></OutcomeRow>
          : null}
        {Number.isFinite(outcome.durationMs as number)
          ? <OutcomeRow label="Took">{`${outcome.durationMs} ms`}</OutcomeRow>
          : null}
        {outcome.error ? <OutcomeRow label="Detail">{outcome.error}</OutcomeRow> : null}
      </dl>
      {subject ? <div className={`${MUTED} mt-2`}>{`Subject: ${subject}`}</div> : null}
      {outcome.deliveryId ? (
        <button type="button" className={`${AdminUI.btn.link} text-sm mt-2`} onClick={onShow}>
          Show it in Recent email activity
        </button>
      ) : null}
    </div>
  );
}

/**
 * Distinct from every mail outcome: the platform never answered, so we cannot
 * say whether anything was attempted. Saying "failed" here would be a claim
 * about the mailer we have no evidence for.
 */
function TransportError() {
  return (
    <div className="mt-3">
      <ErrorState
        title="Could not reach the platform"
        message="The request did not get a reply, so whether the email was attempted is
          unknown. Check Recent email activity before sending again."
      />
    </div>
  );
}

// ── Recent email activity: the ledger ──────────────────────────────────

const DELIVERY_COLUMNS: Column<Delivery>[] = [
  { label: 'When (UTC)', primary: true, tdClass: 'whitespace-nowrap text-zinc-500 dark:text-zinc-400', cell: (r) => when(r.created_at) },
  { label: 'Kind', tdClass: 'whitespace-nowrap', cell: (r) => r.kind || '' },
  { label: 'Recipient', tdClass: 'break-words', cell: (r) => r.recipient || '' },
  { label: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
];

// The rarely read half of a row: who carried it and what the provider said.
function DeliveryDetails({ r }: { r: Delivery }) {
  return (
    <dl className="grid gap-1 text-sm">
      <OutcomeRow label="Provider">{r.provider || '—'}</OutcomeRow>
      <OutcomeRow label="Detail">{r.error || '—'}</OutcomeRow>
      <OutcomeRow label="Ledger id"><Mono>{r.id}</Mono></OutcomeRow>
    </dl>
  );
}

type Activity = { deliveries?: Delivery[]; last24h?: Record<string, number>; reports?: MailReports };

function ActivityCard({
  data, failed, kindFilter, onFilter, onRefresh, highlightId,
}: {
  data: Activity | null;
  failed: boolean; kindFilter: string | null; highlightId: number | null;
  onFilter: (kind: string | null) => void; onRefresh: () => void;
}) {
  const deliveries = (data && data.deliveries) || [];
  const last24h = (data && data.last24h) || {};
  const totals = Object.keys(last24h).sort().map((k) => `${k} ${last24h[k]}`).join(' · ');
  return (
    <div id="admin-mail-activity">
      <Toolbar>
        <Segmented<'all' | 'test'>
          id="admin-mail-filter"
          label="Which mail"
          value={kindFilter ? 'test' : 'all'}
          options={[{ value: 'all', label: 'All mail' }, { value: 'test', label: 'Test emails only' }]}
          onChange={(v) => onFilter(v === 'test' ? 'admin_test' : null)}
        />
        <button id="admin-mail-refresh" type="button" className={AdminUI.btn.outlineSm} onClick={onRefresh}>Refresh</button>
      </Toolbar>
      {failed ? (
        <ErrorState title="Could not load recent activity." onRetry={onRefresh} />
      ) : !data ? (
        <Skeleton rows={6} />
      ) : deliveries.length ? (
        <>
          <List<Delivery>
            items={deliveries}
            columns={DELIVERY_COLUMNS}
            rowKey={(r) => r.id}
            details={(r) => <DeliveryDetails r={r} />}
            rowClass={(r) => (highlightId && r.id === highlightId ? 'bg-violet-50 dark:bg-violet-950/40' : '')}
          />
          <p className={`${MUTED} mt-2`}>
            {`The 25 most recent, newest first. Open a row for its provider and what the provider said. ${totals ? `Last 24 hours: ${totals}.` : 'Nothing in the last 24 hours.'}`}
          </p>
        </>
      ) : (
        <EmptyState
          title={kindFilter ? 'No test emails have been sent yet.' : 'No mail has been attempted yet.'}
          body="Every send, whatever its outcome, appears here."
        />
      )}
    </div>
  );
}

// ── Engagement: the 30-day reports ─────────────────────────────────────

interface MailMetric {
  label: string; sent: number; tracked_sent: number; delivered: number; bounced: number; complained: number;
  opened: number; clicked: number; unsubscribed: number;
}
interface TrackingEvent {
  id: number; type: string; kind: string; recipient: string; url?: string;
  user_agent_class?: string; created_at: string; meta?: { demo?: string; proxyOrPrefetch?: boolean };
}
interface MailReports {
  byKind: MailMetric[]; byDay: MailMetric[]; trackingEnabled: boolean;
  /** False unless mail goes out through Resend or Brevo with its webhook connected. */
  deliveryEvents?: boolean;
  recentEvents: TrackingEvent[];
}
const METRICS = [
  ['sent', 'Sent'], ['delivered', 'Delivered'], ['bounced', 'Bounced'], ['complained', 'Complained'],
  ['opened', 'Opened (approx.)'], ['clicked', 'Clicked'], ['unsubscribed', 'Unsubscribed'],
] as const;
// Only Resend's and Brevo's webhooks report these, so they are left out rather than
// shown as a 0 that reads as "nothing was delivered" (reports.js).
const DELIVERY_METRICS = new Set<string>(['delivered', 'bounced', 'complained']);

const openRate = (opened: number, trackedSent: number) => (trackedSent ? `${Math.round(opened / trackedSent * 100)}%` : '—');

const EVENT_COLUMNS: Column<TrackingEvent>[] = [
  { label: 'When (UTC)', primary: true, tdClass: 'whitespace-nowrap text-zinc-500 dark:text-zinc-400', cell: (e) => when(e.created_at) },
  { label: 'Event', cell: (e) => <>{e.type}{e.meta?.demo ? <> <Badge tone="sky" label="Staging demo" /></> : null}</> },
  { label: 'Kind', tdClass: 'whitespace-nowrap', cell: (e) => e.kind },
  { label: 'Recipient', tdClass: 'break-words', cell: (e) => e.recipient },
];

// A tracked link is shown as text, never as a link: it is API-supplied.
function EventDetails({ e }: { e: TrackingEvent }) {
  return (
    <dl className="grid gap-1 text-sm">
      <OutcomeRow label="Reader">{e.user_agent_class || '—'}</OutcomeRow>
      <OutcomeRow label="Link">{e.url ? <span className="font-mono text-xs break-all">{e.url}</span> : '—'}</OutcomeRow>
    </dl>
  );
}

function TrackingReports({ reports, failed, onRefresh }: { reports: MailReports | null; failed: boolean; onRefresh: () => void }) {
  const [group, setGroup] = useState<'byKind' | 'byDay'>('byKind');
  const metrics = reports ? METRICS.filter(([key]) => reports.deliveryEvents || !DELIVERY_METRICS.has(key)) : [];
  const columns: Column<MailMetric>[] = [
    { label: group === 'byKind' ? 'Kind' : 'Day (UTC)', primary: true, tdClass: 'font-medium', cell: (row) => row.label },
    ...metrics.map(([key, label]) => ({ label, tdClass: 'tabular-nums', cell: (row: MailMetric) => row[key] })),
    { label: 'Open rate (approx.)', tdClass: 'tabular-nums', cell: (row) => openRate(row.opened, row.tracked_sent) },
  ];
  return (
    <div id="admin-mail-reports">
      <Toolbar>
        <Segmented<'byKind' | 'byDay'>
          id="admin-mail-report-group"
          label="Report grouping"
          value={group}
          options={[{ value: 'byKind', label: 'By kind' }, { value: 'byDay', label: 'By day' }]}
          onChange={setGroup}
        />
        <button type="button" className={AdminUI.btn.outlineSm} onClick={onRefresh}>Refresh reports</button>
      </Toolbar>
      <p className={`${MUTED} mb-2`}>Last 30 days, non-transactional mail only.</p>
      {failed ? <ErrorState title="Could not load email reports." onRetry={onRefresh} /> : !reports
        ? <Skeleton rows={5} /> : <>
          {!reports.deliveryEvents ? <p id="admin-mail-delivery-off" className={`${MUTED} mb-2`}>Delivered, bounced and complained are not shown: only the Resend and Brevo transports, with their webhooks connected, report them. Gmail does not.</p> : null}
          {!reports.trackingEnabled ? <p className={`${MUTED} mb-2`}>Click and open tracking is off. Set PLATFORM_MAIL_TRACKING_SECRET in Platform variables to track future non-transactional mail.</p> : null}
          {reports[group].length
            ? <List<MailMetric> items={reports[group]} columns={columns} rowKey={(row) => row.label} />
            : <EmptyState title="No tracked messages in the last 30 days." />}
          <details className={`${MUTED} mt-2`}>
            <summary className="cursor-pointer">How these are counted</summary>
            <p className="mt-1">Counts are unique messages, grouped by kind or send day in UTC. Sent means accepted by the provider.</p>
            <p className="mt-1">Open rate is approximate. Apple Mail privacy protection, image proxies and link scanners may fetch content before a person reads it.
              User agent classes are hints and cannot identify every proxy. Open rate uses only messages sent with tracking enabled.</p>
          </details>
          <h3 className={`${SUBHEAD} mt-6`}>Recent tracking events</h3>
          {reports.recentEvents.length
            ? <List<TrackingEvent> items={reports.recentEvents} columns={EVENT_COLUMNS} rowKey={(e) => e.id} details={(e) => <EventDetails e={e} />} />
            : <EmptyState title="No tracking events yet." />}
        </>}
    </div>
  );
}

// ── The figures ────────────────────────────────────────────────────────

// Statuses that mean nothing went out and something is wrong. The throttle
// (`suppressed_rate_limit`) is counted on its own, and a staging preview's
// `skipped_staging` is what "sent" means there.
const NOT_SENT = ['failed', 'no_transport', 'no_template', 'suppressed_bounce', 'suppressed_invalid', 'invalid_recipient'];

function mailFigures(
  status: MailStatus | null, last24h: Record<string, number> | null, reports: MailReports | null,
  show: (tab: MailTab) => void,
): Figure[] {
  const n = (k: string) => (last24h ? last24h[k] || 0 : 0);
  const staging = !!(status && status.stagingLogOnly);
  // A preview is a clone of production, so its `sent` rows are production's:
  // what the preview itself did is only what it logged.
  const sent = last24h ? (staging ? n('skipped_staging') : n('sent')) : null;
  const notSent = last24h ? NOT_SENT.reduce((sum, k) => sum + n(k), 0) : null;
  const held = last24h ? n('suppressed_rate_limit') : null;
  let rate: string | null = null;
  if (reports) {
    const opened = reports.byKind.reduce((sum, r) => sum + (r.opened || 0), 0);
    const tracked = reports.byKind.reduce((sum, r) => sum + (r.tracked_sent || 0), 0);
    rate = openRate(opened, tracked);
  }
  return [
    { key: 'sent', label: staging ? 'Logged, last 24 hours' : 'Sent, last 24 hours', value: sent === null ? null : sent.toLocaleString(), tone: 'green', onClick: () => show('activity'), title: 'Show recent email activity' },
    { key: 'not-sent', label: 'Not sent, last 24 hours', value: notSent === null ? null : notSent.toLocaleString(), tone: notSent ? 'yellow' : 'sky', onClick: () => show('activity'), title: 'Show recent email activity' },
    { key: 'held', label: 'Held back, last 24 hours', title: 'Held back by the outbound throttle', value: held === null ? null : held.toLocaleString(), tone: held ? 'yellow' : 'sky' },
    { key: 'open-rate', label: 'Opened, last 30 days (approx.)', value: rate, tone: 'sky', onClick: () => show('engagement'), title: 'Show engagement' },
  ];
}

type Result =
  | { kind: 'none' }
  | { kind: 'note'; text: string; bad?: boolean }
  | { kind: 'outcome'; outcome: Outcome }
  | { kind: 'transport' };

type MailTab = 'activity' | 'engagement' | 'apps' | 'test' | 'settings';
const MAIL_TABS_ID = 'admin-mail-tabs';

function MailSection() {
  const write = canWrite();
  const [tab, setTab] = useState<MailTab>('activity');
  const [status, setStatus] = useState<MailStatus | null>(null);
  const [statusFailed, setStatusFailed] = useState(false);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [activityFailed, setActivityFailed] = useState(false);
  // The figures count all mail. The ledger's filter narrows the 24-hour
  // totals the same read returns, so the figures keep the last unfiltered
  // answer instead of jumping to the test emails' counts.
  const [allLast24h, setAllLast24h] = useState<Record<string, number> | null>(null);
  const [kindFilter, setKindFilter] = useState<string | null>(null);
  // Ledger id of the row the last test produced, so it can be pointed at in
  // the ledger rather than described in prose.
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const [to, setTo] = useState('');
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<Result>({ kind: 'none' });
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  // Only the latest ledger read may land: switching the filter while an
  // earlier read is out must not leave that read's rows under the new choice.
  const activitySeq = useRef(0);

  const loadActivity = useCallback(async (filter: string | null) => {
    const mine = ++activitySeq.current;
    const url = `/api/admin/mail/activity?limit=25${filter ? `&kind=${encodeURIComponent(filter)}` : ''}`;
    const { ok, data } = await fetchJson(url);
    if (!alive.current) return;
    if (mine !== activitySeq.current) return;
    if (!ok || !data) { setActivityFailed(true); return; }
    setActivityFailed(false);
    setActivity(data);
    if (!filter) setAllLast24h(data.last24h || {});
  }, []);

  const loadStatus = useCallback(async () => {
    const { ok, data } = await fetchJson('/api/admin/mail/status');
    if (!alive.current) return;
    if (!ok || !data) { setStatusFailed(true); return; }
    setStatusFailed(false);
    setStatus(data);
    // Pre-fill the test form with the admin's own address, once the status
    // answers. Never overwrite something already typed.
    if (data.suggestedRecipient) setTo((prev) => prev || data.suggestedRecipient);
  }, []);

  useEffect(() => { loadStatus(); }, [loadStatus]);

  useEffect(() => { loadActivity(kindFilter); }, [kindFilter, loadActivity]);

  // A new provider changes the status and what the reports can show
  // (delivered, bounced and complained come from the provider's webhook).
  const providerSaved = () => { loadStatus(); loadActivity(kindFilter); };

  const sendTest = async () => {
    if (sending) return;
    const addr = to.trim();
    if (!addr) { setResult({ kind: 'note', text: 'Enter an email address first.', bad: true }); return; }
    setSending(true);
    setHighlightId(null);
    // A send can legitimately take a while: the transports allow 8s per
    // attempt and retry once, so the honest worst case is ~17 seconds. Say
    // so, rather than letting a patient operator think it hung.
    setResult({ kind: 'note', text: 'Sending… this can take up to about 17 seconds if the provider is slow.' });

    const res = await fetchJson('/api/admin/mail/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: addr }),
    });
    if (!alive.current) return;
    setSending(false);

    if (res.status === 0) { setResult({ kind: 'transport' }); return; }
    if (!res.ok || !res.data) {
      setResult({
        kind: 'note',
        text: (res.data && res.data.error) || 'The platform refused the request.',
        bad: true,
      });
      return;
    }
    const outcome: Outcome = res.data.outcome || {};
    setHighlightId(outcome.deliveryId || null);
    setResult({ kind: 'outcome', outcome });
    // The new ledger row is the durable half of the answer — pull it in
    // straight away so the result and the ledger agree.
    loadActivity(kindFilter);
  };

  const reports = activity?.reports || null;

  // The result's "Show it" hides the panel it sits in, so focus goes to the
  // tab it opened rather than being dropped on the page.
  const showActivity = () => {
    setTab('activity');
    if (typeof document !== 'undefined') document.getElementById(`${MAIL_TABS_ID}-tab-activity`)?.focus();
  };

  return (
    <div>
      <ScreenHeader
        title="Email delivery"
        subtitle="Login codes and waitlist mail are sent on always-200 endpoints, so a user is told “check your email” whether or not anything went out. This is where that becomes visible."
      />
      <MailHealth status={status} failed={statusFailed} onSettings={() => setTab('settings')} />
      <Figures id="admin-mail-figures" items={mailFigures(status, allLast24h, reports, setTab)} />
      <Tabs<MailTab>
        id={MAIL_TABS_ID}
        label="Email delivery"
        value={tab}
        onChange={setTab}
        tabs={[
          { key: 'activity', label: 'Recent email activity' },
          { key: 'engagement', label: 'Engagement' },
          { key: 'apps', label: 'From apps' },
          { key: 'test', label: 'Send a test email' },
          { key: 'settings', label: 'Settings' },
        ]}
      />
      <TabPanel tabsId={MAIL_TABS_ID} tab="activity" active={tab === 'activity'}>
        <ActivityCard
          data={activity} failed={activityFailed} kindFilter={kindFilter} highlightId={highlightId}
          onFilter={setKindFilter}
          onRefresh={() => loadActivity(kindFilter)}
        />
      </TabPanel>
      <TabPanel tabsId={MAIL_TABS_ID} tab="engagement" active={tab === 'engagement'}>
        <TrackingReports reports={reports} failed={activityFailed} onRefresh={() => loadActivity(kindFilter)} />
      </TabPanel>
      <TabPanel tabsId={MAIL_TABS_ID} tab="apps" active={tab === 'apps'}>
        <AppMail />
      </TabPanel>
      <TabPanel tabsId={MAIL_TABS_ID} tab="test" active={tab === 'test'}>
        <Panel title="Send a test email">
          {write ? (
            <>
              <div className="flex flex-wrap items-end gap-2">
                <Field label="Recipient" htmlFor="admin-mail-to" className="grow max-w-md">
                  <Input id="admin-mail-to" type="email" autoComplete="off" spellCheck={false}
                    placeholder="you@example.com"
                    value={to}
                    onChange={(e) => setTo(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); sendTest(); } }} />
                </Field>
                <button id="admin-mail-send" type="button" className={AdminUI.btn.primary}
                  disabled={sending} onClick={sendTest}>
                  {sending ? 'Sending…' : 'Send test email'}
                </button>
              </div>
              <p className={`${MUTED} mt-2`}>
                Sends one message through the configured provider and reports exactly what
                happened, unlike the flows this checks, which always report success. Up to
                10 per hour, and no more than one to the same address every 30 seconds.
              </p>
            </>
          ) : (
            <p className="text-sm text-zinc-500 dark:text-zinc-400">
              Sending a test email needs full admin access. The configuration on the Settings
              tab and the delivery history are readable by any admin.
            </p>
          )}
          <div id="admin-mail-result">
            {result.kind === 'outcome' ? <OutcomePanel outcome={result.outcome} onShow={showActivity} /> : null}
            {result.kind === 'transport' ? <TransportError /> : null}
            {result.kind === 'note' ? (
              <p className={`text-sm mt-3 ${result.bad ? 'text-rose-600 dark:text-rose-400' : 'text-zinc-500 dark:text-zinc-400'}`}>
                {result.text}
              </p>
            ) : null}
          </div>
        </Panel>
      </TabPanel>
      <TabPanel tabsId={MAIL_TABS_ID} tab="settings" active={tab === 'settings'}>
        {/* The status and the provider stay siblings, in this order: a
            declared check selects `#admin-mail-status ~ #admin-mail-provider`. */}
        <div id="admin-mail-status" className="mb-4">
          <StatusCard status={status} failed={statusFailed} />
        </div>
        {status && !statusFailed && (status.providers || []).length ? (
          <ProviderCard status={status} write={write} onSaved={providerSaved} />
        ) : null}
      </TabPanel>
    </div>
  );
}

let host: Element | null = null;

const AdminMail = {
  render(el: Element) {
    host = el;
    mountLegacyPortal(el, <MailSection />);
  },

  // No timers to clear — nothing here polls. Dropping the portal is the
  // teardown: any in-flight status/activity/test response resolves into a
  // no-op instead of writing into the next section's host element.
  destroy() {
    unmountLegacyPortal(host);
    host = null;
  },
};

// Published on the global because AdminConsole._renderSection dispatches
// section modules through window[modName]. Guarded: the SSG prerender pass
// evaluates this module in Node, where there is no window.
if (typeof window !== 'undefined') (window as any).AdminMail = AdminMail;

// ProviderCard is exported for tests/admin-mail-provider.test.js, which
// renders it: which option is checked and which are disabled is decided at
// render time, and no declared check sees a full admin's Save button (the
// checker is a view-only admin). MailSection and MailHealth are exported for
// tests/admin-mail-tabs.test.js, which renders the tabs.
export { AdminMail, MailHealth, MailSection, ProviderCard };
