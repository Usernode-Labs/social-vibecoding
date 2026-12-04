// Admin › Demo accounts (services/demo-accounts/README.md, routes/
// demo-accounts.js): the doors presenters sign in through on calls with
// prospective users, and the copies behind them.
//
// A door is a name and a password typed into the ordinary sign-in; each
// sign-in through it gets a disposable copy of the door's scenario of its
// own, made ahead of time (Ready) and taken down after the lease. This page
// makes doors, pauses them, changes their pool, lease and password, and
// lists the copies, with Take down for one that should go now.
//
// Admin console text stays in code (frontend/locales/README.md).

import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { AdminUI } from './admin-console.js';
import { mountLegacyPortal, unmountLegacyPortal } from '../../lib/legacy-portals';
import { agoStamp } from '../../lib/timestamp';
import { BTN } from './topochain/tokens.ts';
import {
  Badge, EmptyState, Field, FormError, FormGrid, List, ScreenHeader,
} from './topochain/ui.tsx';
import type { Column } from './topochain/ui.tsx';

export interface Door {
  id: number; name: string; scenario: string; scenarioTitle: string | null;
  poolSize: number; leaseMinutes: number; enabled: boolean; createdAt: string;
}
export interface Copy {
  id: number; door_id: number | null; scenario: string; state: string; phase: string | null;
  failure: string | null; created_at: string; ready_at: string | null; leased_at: string | null;
  lease_expires_at: string | null; retired_at: string | null; app_slug: string | null; presenter: string | null;
}
export interface Scenario { id: string; title: string; version: number }
interface Loaded { doors: Door[]; copies: Copy[]; scenarios: Scenario[] }

const BASE = '/api/admin/demo-accounts';

async function send(method: string, url: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* an empty answer */ }
  return { status: res.status, data };
}

const ok = (status: number) => status >= 200 && status < 300;

export const STATE_TONE: Record<string, string> = {
  provisioning: 'sky', ready: 'mint', leased: 'violet', retiring: 'amber', retired: 'zinc', failed: 'red',
};
export const STATE_LABEL: Record<string, string> = {
  provisioning: 'Being made', ready: 'Ready', leased: 'In use', retiring: 'Being taken down', retired: 'Taken down', failed: 'Failed',
};

function NewDoor({ scenarios, onMade }: { scenarios: Scenario[]; onMade: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    const reply = await send('POST', `${BASE}/doors`, {
      name: String(form.get('name') || ''),
      password: String(form.get('password') || ''),
      scenario: String(form.get('scenario') || ''),
      poolSize: Number(form.get('poolSize')),
      leaseMinutes: Number(form.get('leaseMinutes')),
    }).catch(() => ({ status: 0, data: null }));
    setBusy(false);
    if (!ok(reply.status)) { setError(reply.data?.error || 'The door was not made. Try again.'); return; }
    (e.target as HTMLFormElement).reset();
    onMade();
  };
  return (
    <form id="admin-demo-new-door" className={`${AdminUI.card} p-4 space-y-3`} onSubmit={(e) => { void submit(e); }}>
      <h3 className={AdminUI.cardTitle}>New door</h3>
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        Presenters type its name and password at the ordinary sign-in. The name starts with homeroom, so no account can ever take it.
      </p>
      <FormGrid cols={3}>
        <Field label="Name" htmlFor="admin-demo-door-name">
          <input id="admin-demo-door-name" name="name" required className={AdminUI.input} placeholder="homeroom_demo" autoComplete="off" />
        </Field>
        <Field label="Password" htmlFor="admin-demo-door-password" help="10 characters or more.">
          <input id="admin-demo-door-password" name="password" type="password" required minLength={10} className={AdminUI.input} autoComplete="new-password" />
        </Field>
        <Field label="Scenario" htmlFor="admin-demo-door-scenario">
          <select id="admin-demo-door-scenario" name="scenario" className={AdminUI.select}>
            {scenarios.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
          </select>
        </Field>
        <Field label="Copies kept ready" htmlFor="admin-demo-door-pool" help="How many presenters can sign in at once without waiting.">
          <input id="admin-demo-door-pool" name="poolSize" type="number" min={0} max={5} defaultValue={2} className={AdminUI.input} />
        </Field>
        <Field label="Lease, in minutes" htmlFor="admin-demo-door-lease" help="A copy is taken down after this, or once its presenter signs out.">
          <input id="admin-demo-door-lease" name="leaseMinutes" type="number" min={15} max={480} defaultValue={90} className={AdminUI.input} />
        </Field>
      </FormGrid>
      <FormError message={error} />
      <button type="submit" className={BTN.primary} disabled={busy}>{busy ? 'Making…' : 'Make door'}</button>
    </form>
  );
}

function Doors({ doors, copies, onChanged }: { doors: Door[]; copies: Copy[]; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const patch = async (door: Door, body: Record<string, unknown>) => {
    setError(null);
    const reply = await send('PATCH', `${BASE}/doors/${door.id}`, body).catch(() => ({ status: 0, data: null }));
    if (!ok(reply.status)) setError(reply.data?.error || 'Nothing was changed. Try again.');
    onChanged();
  };
  const ask = (door: Door, label: string, key: string, current: number) => {
    const raw = window.prompt(`${label} for ${door.name}`, String(current));
    if (raw != null && raw.trim() !== '') void patch(door, { [key]: Number(raw) });
  };
  const newPassword = (door: Door) => {
    const raw = window.prompt(`New password for ${door.name} (10 characters or more)`);
    if (raw) void patch(door, { password: raw });
  };
  const count = (door: Door, state: string) => copies.filter((c) => c.door_id === door.id && c.state === state).length;
  const columns: Column<Door>[] = [
    { label: 'Door', primary: true, cell: (d) => <span className="font-mono">{d.name}</span> },
    { label: 'Scenario', cell: (d) => d.scenarioTitle || d.scenario },
    { label: 'Status', cell: (d) => <Badge label={d.enabled ? 'Open' : 'Paused'} tone={d.enabled ? 'mint' : 'zinc'} /> },
    { label: 'Ready / in use', cell: (d) => `${count(d, 'ready')} of ${d.poolSize} ready · ${count(d, 'leased')} in use` },
    { label: 'Lease', cell: (d) => `${d.leaseMinutes} min` },
  ];
  return (
    <section id="admin-demo-doors" className="space-y-2">
      <h3 className={AdminUI.cardTitle}>Doors</h3>
      <FormError message={error} />
      {doors.length === 0
        ? <EmptyState title="No doors yet" body="Make one above. Its first copy is ready a few minutes later." />
        : (
          <List items={doors} columns={columns} rowKey={(d) => d.id}
            actions={(d) => (
              <span className="flex flex-wrap gap-1">
                <button type="button" className={BTN.row} onClick={() => { void patch(d, { enabled: !d.enabled }); }}>{d.enabled ? 'Pause' : 'Open'}</button>
                <button type="button" className={BTN.row} onClick={() => ask(d, 'Copies kept ready (0 to 5)', 'poolSize', d.poolSize)}>Pool</button>
                <button type="button" className={BTN.row} onClick={() => ask(d, 'Lease in minutes (15 to 480)', 'leaseMinutes', d.leaseMinutes)}>Lease</button>
                <button type="button" className={BTN.row} onClick={() => newPassword(d)}>Password</button>
              </span>
            )} />
        )}
    </section>
  );
}

function Copies({ copies, onChanged }: { copies: Copy[]; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const takeDown = async (copy: Copy) => {
    const confirm = (window as any).AdminConsole?._confirm;
    const sure = confirm
      ? await confirm({ title: `Take copy #${copy.id} down?`, message: 'Its presenter is signed out and its project is removed.', confirmLabel: 'Take down', destructive: true })
      : window.confirm(`Take copy #${copy.id} down?`);
    if (!sure) return;
    setError(null);
    const reply = await send('POST', `${BASE}/copies/${copy.id}/retire`).catch(() => ({ status: 0, data: null }));
    if (!ok(reply.status)) setError(reply.data?.error || 'It was not taken down. Try again.');
    onChanged();
  };
  const when = (c: Copy) => c.retired_at || c.leased_at || c.ready_at || c.created_at;
  const columns: Column<Copy>[] = [
    { label: 'Copy', primary: true, cell: (c) => `#${c.id}` },
    { label: 'State', cell: (c) => <Badge label={c.state === 'provisioning' && c.phase ? `${STATE_LABEL[c.state]} · ${c.phase}` : (STATE_LABEL[c.state] || c.state)} tone={STATE_TONE[c.state]} /> },
    { label: 'Project', cell: (c) => (c.app_slug ? <span className="font-mono">{c.app_slug}</span> : '—') },
    { label: 'Presenter', cell: (c) => c.presenter || '—' },
    { label: 'Since', cell: (c) => { const at = agoStamp(when(c)); return <span title={at.title}>{at.text}</span>; } },
  ];
  return (
    <section id="admin-demo-copies" className="space-y-2">
      <h3 className={AdminUI.cardTitle}>Copies</h3>
      <FormError message={error} />
      {copies.length === 0
        ? <EmptyState title="No copies yet" body="A door's copies appear here as they are made." />
        : (
          <List items={copies} columns={columns} rowKey={(c) => c.id}
            details={(c) => (c.failure ? <p className="text-sm text-red-700 dark:text-red-400">{c.failure}</p> : null)}
            actions={(c) => (['retired', 'retiring'].includes(c.state) ? null : (
              <button type="button" className={BTN.rowDanger} onClick={() => { void takeDown(c); }}>Take down</button>
            ))} />
        )}
    </section>
  );
}

export function DemoAccountsSection() {
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const reply = await send('GET', BASE).catch(() => ({ status: 0, data: null }));
    if (ok(reply.status) && reply.data) { setData(reply.data as Loaded); setError(null); } else setError(reply.data?.error || 'The demo accounts did not load. Try Refresh.');
  }, []);
  useEffect(() => { void load(); }, [load]);
  return (
    <div id="admin-demo-accounts" className="space-y-4">
      <ScreenHeader title="Demo accounts"
        subtitle="Shared sign-ins for calls with prospective users. Every sign-in gets a made-up community of its own, taken down after."
        actions={<button type="button" className={BTN.secondarySm} onClick={() => { void load(); }}>Refresh</button>} />
      <FormError message={error} />
      {data && (
        <>
          <NewDoor scenarios={data.scenarios} onMade={() => { void load(); }} />
          <Doors doors={data.doors} copies={data.copies} onChanged={() => { void load(); }} />
          <Copies copies={data.copies} onChanged={() => { void load(); }} />
        </>
      )}
    </div>
  );
}

let host: Element | null = null;

const AdminDemoAccounts = {
  render(el: Element) {
    host = el;
    mountLegacyPortal(el, <DemoAccountsSection />);
  },
  destroy() {
    unmountLegacyPortal(host);
    host = null;
  },
};

// AdminConsole._renderSection dispatches section modules through
// window[modName]. Guarded for the SSG prerender pass, which has no window.
if (typeof window !== 'undefined') (window as any).AdminDemoAccounts = AdminDemoAccounts;

export { AdminDemoAccounts };
