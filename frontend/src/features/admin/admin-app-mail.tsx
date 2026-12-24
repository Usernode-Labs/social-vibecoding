import { useCallback, useEffect, useRef, useState } from 'react';

import { AdminUI } from './admin-console.js';
import { Badge, EmptyState, ErrorState, List, Panel, Skeleton } from './topochain/ui.tsx';
import type { Column } from './topochain/ui.tsx';

// Admin → Email delivery → From apps: the email apps send to people who asked
// for it (services/app-mail/, docs/app-mail.md). It has another provider and
// another sending address than the rest of this section, so it says for itself
// whether it is on and what it lacks, then lists every community whose apps
// keep a list. A community whose readers object is held by the platform; a
// full admin lets it go here, or holds one by hand.

interface Community {
  id: number; slug: string; name: string;
  subscribers: number; sent: number; bounced: number; complained: number;
  paused_at: string | null; paused_reason: string | null;
}
interface Overview { on: boolean; missing: string[]; dailyMax: number; communities: Community[] }

const canWrite = () => !!(typeof window !== 'undefined'
  && (window as any).AdminConsole && (window as any).AdminConsole.canWrite());

const REASONS: Record<string, string> = {
  complained: 'Held: readers called it spam',
  bounced: 'Held: too many addresses do not exist',
  admin: 'Held by an admin',
};

async function read(url: string, init?: RequestInit): Promise<Overview | null> {
  try {
    const res = await fetch(url, { credentials: 'same-origin', ...(init || {}) });
    const data = await res.json();
    return res.ok && Array.isArray(data.communities) ? data : null;
  } catch {
    return null;
  }
}

export function AppMail({ first = null }: { first?: Overview | null }) {
  const [data, setData] = useState<Overview | null>(first);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const load = useCallback(async () => {
    const next = await read('/api/admin/app-mail');
    if (!alive.current) return;
    setFailed(!next);
    if (next) setData(next);
  }, []);
  useEffect(() => { if (!first) void load(); }, [first, load]);

  const hold = async (c: Community, held: boolean) => {
    if (busy) return;
    setBusy(c.slug);
    setError('');
    const next = await read(`/api/admin/app-mail/${encodeURIComponent(c.slug)}/hold`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ held }),
    });
    if (!alive.current) return;
    setBusy(null);
    if (next) setData(next);
    else setError(held ? 'It was not held. Try again.' : 'It was not let go. Try again.');
  };

  if (failed && !data) return <ErrorState title="Could not load the email apps send." onRetry={load} />;
  if (!data) return <Skeleton rows={4} />;

  const write = canWrite();
  const columns: Column<Community>[] = [
    { label: 'Community', primary: true, cell: (c) => c.name },
    { label: 'Subscribers', tdClass: 'tabular-nums', cell: (c) => c.subscribers.toLocaleString() },
    { label: 'Sent, 30 days', tdClass: 'tabular-nums', cell: (c) => c.sent.toLocaleString() },
    { label: 'Came back', tdClass: 'tabular-nums', cell: (c) => c.bounced.toLocaleString() },
    { label: 'Called spam', tdClass: 'tabular-nums', cell: (c) => c.complained.toLocaleString() },
    {
      label: 'State',
      cell: (c) => (c.paused_at
        ? <Badge tone="amber" label={REASONS[c.paused_reason || ''] || REASONS.admin} />
        : <Badge tone="mint" label="Can send" />),
    },
    ...(write ? [{
      label: '',
      cell: (c: Community) => (
        <button type="button" className={AdminUI.btn.outlineSm} disabled={!!busy} data-app-mail-hold={c.slug}
          onClick={() => { void hold(c, !c.paused_at); }}>
          {c.paused_at ? 'Let it send' : 'Hold'}
        </button>
      ),
    }] : []),
  ];
  return (
    <div id="admin-app-mail">
      <Panel title={data.on ? 'Apps can send email to their subscribers' : 'Apps cannot send email yet'}>
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          {data.on
            ? `Sent through Amazon SES. The apps of one community can send ${data.dailyMax.toLocaleString()} emails a day together.`
            : data.missing.length ? `Set ${data.missing.join(', ')} to turn it on.` : 'A preview never sends any.'}
        </p>
      </Panel>
      {error ? <p role="alert" className="mt-2 text-sm text-rose-600 dark:text-rose-400">{error}</p> : null}
      {data.communities.length ? (
        <List<Community> items={data.communities} columns={columns} rowKey={(c) => c.id} />
      ) : (
        <EmptyState title="No app keeps a list yet." body="A community appears here once one of its apps offers email." />
      )}
    </div>
  );
}
