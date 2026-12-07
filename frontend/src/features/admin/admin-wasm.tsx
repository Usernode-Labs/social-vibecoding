'use strict';

import { useCallback, useEffect, useState } from 'react';

import { AdminUI } from './admin-console.js';
import { ProjectAddField } from './admin-project-field.tsx';
import { mountLegacyPortal, unmountLegacyPortal } from '../../lib/legacy-portals';
import { fetchJson, send } from './topochain/api.ts';
import { Badge, EmptyState, ErrorState, List, ScreenHeader, Skeleton, Toolbar, fmt } from './topochain/ui.tsx';
import type { Column } from './topochain/ui.tsx';

// Wasm runtime (#admin/wasm): which apps Wasm runners serve, production's
// on runners of their own and the previews' on theirs (runtime/wasm/README.md).
//
//   Production   GET/PUT /api/admin/wasm-production and POST …/:id/retry
//                (services/wasm-production.js): the apps whose production
//                address goes to production's runners while their container sleeps,
//                each one's state (on Node, switching, on Wasm, a release on
//                its way, or back on Node with why), its module and when it
//                was switched. Adding an app asks for its switch, which the
//                wasm-production clock job makes within a minute; removing
//                it routes it back to its container at once. Try again asks
//                for a failed switch once more.
//   Previews     GET/PUT /api/admin/wasm-previews (services/wasm-previews.js):
//                the projects whose proposals get a Wasm twin.
//
// Both lists are added to through ProjectAddField (admin-project-field.tsx),
// which suggests projects by any part of their name or slug and sends ids.
// PERMISSIONS: visible to every admin; every control is gated on
// AdminConsole.canWrite() here and on requireAdminWrite on the server.

type ProdState = 'wasm' | 'switching' | 'releasing' | 'failed';

interface ProdApp {
  id: number;
  slug: string;
  name: string | null;
  runtime: 'node' | 'wasm';
  state: ProdState;
  module: string | null;
  sha: string | null;
  previousModule: string | null;
  commit: string | null;
  wasmSince: string | null;
  moduleSince: string | null;
  error: string | null;
  failedAt: string | null;
}

interface ProdPayload { deploy: 'on' | 'off'; why: string | null; max: number; apps: ProdApp[] }
interface PreviewsPayload { deploy: 'on' | 'off'; projects: { id: number; slug: string }[] }

const STATE: Record<ProdState, { label: string; tone: string }> = {
  wasm: { label: 'On Wasm', tone: 'mint' },
  switching: { label: 'Switching to Wasm', tone: 'sky' },
  releasing: { label: 'New release on its way', tone: 'sky' },
  failed: { label: 'On Node', tone: 'red' },
};

const short = (hash: string | null, n: number) => (hash ? hash.slice(0, n) : '—');

function ProductionPart({ canWrite }: { canWrite: boolean }) {
  const [data, setData] = useState<ProdPayload | null>(null);
  const [failed, setFailed] = useState<{ status: number; message: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { ok, status, data: body } = await fetchJson('/api/admin/wasm-production');
    if (!ok) { setFailed({ status, message: body?.error || null }); return; }
    setFailed(null);
    setData(body);
  }, []);
  useEffect(() => {
    load();
    // A switch takes a minute or so: the states follow it while the page is open.
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (method: string, url: string, body?: unknown) => {
    setBusy(true);
    setNote(null);
    const res = await send(method, url, body);
    setBusy(false);
    if (!res.ok) { setNote(res.data?.error || `Not done (HTTP ${res.status}).`); return; }
    setData(res.data);
  };
  const ids = (data?.apps || []).map((a) => a.id);
  const put = (next: number[]) => act('PUT', '/api/admin/wasm-production', { apps: next });

  if (failed) return <ErrorState title="Couldn't load the production list" status={failed.status} message={failed.message} onRetry={load} />;
  if (!data) return <Skeleton rows={3} />;

  const columns: Column<ProdApp>[] = [
    { label: 'App', primary: true, cell: (a) => (
      <span><span className="font-medium">{a.name || a.slug}</span> <span className="text-zinc-500 dark:text-zinc-400">{a.slug}</span></span>
    ) },
    { label: 'Serves from', cell: (a) => <Badge label={STATE[a.state]?.label || a.state} tone={STATE[a.state]?.tone} /> },
    { label: 'Module', tdClass: 'font-mono text-xs', cell: (a) => (a.runtime === 'wasm' ? short(a.module, 12) : '—') },
    { label: 'Commit', tdClass: 'font-mono text-xs', cell: (a) => short(a.runtime === 'wasm' ? a.sha : a.commit, 7) },
    { label: 'On Wasm since', cell: (a) => (a.runtime === 'wasm' ? fmt(a.wasmSince) : '—') },
  ];
  return (
    <>
      <p className="mb-3 text-sm text-zinc-600 dark:text-zinc-300" data-wasm-production-deploy={data.deploy}>
        {data.deploy === 'on'
          ? 'Apps listed here answer from the Wasm runners, with their own production database; their container sleeps. Each release is built and set up on Wasm first, and goes back to Node if that fails. Remove an app to put it back on Node.'
          : `Nothing is switched on this deploy: ${data.why || 'Wasm in production is off'}.`}
      </p>
      {canWrite ? (
        <Toolbar>
          <ProjectAddField
            id="admin-wasm-production-add"
            placeholder="Project name, slug or id"
            disabled={busy || ids.length >= data.max}
            listed={data.apps}
            onAdd={(id) => put([...new Set([...ids, id])])}
          />
        </Toolbar>
      ) : null}
      {note ? <p className="mb-3 text-sm text-red-700 dark:text-red-400" role="alert">{note}</p> : null}
      {data.apps.length ? (
        <List
          items={data.apps}
          columns={columns}
          rowKey={(a) => a.id}
          details={(a) => (
            <div className="space-y-1 text-xs text-zinc-600 dark:text-zinc-300">
              {a.error ? <p><span className="font-medium">Why it is on Node:</span> {a.error} ({fmt(a.failedAt)})</p> : null}
              <p>Production runs commit <span className="font-mono">{short(a.commit, 12)}</span>.</p>
              {a.module ? <p>Module <span className="font-mono">{short(a.module, 16)}</span>, since {fmt(a.moduleSince)}.</p> : null}
              {a.previousModule ? <p>Kept for a rollback: <span className="font-mono">{short(a.previousModule, 16)}</span>.</p> : null}
            </div>
          )}
          actions={canWrite ? (a) => (
            <div className="flex flex-wrap gap-2">
              {a.state === 'failed' ? (
                <button type="button" className={AdminUI.btn.outlineSm} disabled={busy}
                  onClick={() => act('POST', `/api/admin/wasm-production/${a.id}/retry`)}>Try again</button>
              ) : null}
              <button type="button" className={AdminUI.btn.outlineSm} disabled={busy}
                onClick={() => put(ids.filter((id) => id !== a.id))}>Remove</button>
            </div>
          ) : undefined}
        />
      ) : (
        <EmptyState title="No app is served from Wasm in production" body="Add an app that passed the side-by-side check." />
      )}
    </>
  );
}

function PreviewsPart({ canWrite }: { canWrite: boolean }) {
  const [data, setData] = useState<PreviewsPayload | null>(null);
  const [failed, setFailed] = useState<{ status: number; message: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(async () => {
    const { ok, status, data: body } = await fetchJson('/api/admin/wasm-previews');
    if (!ok) { setFailed({ status, message: body?.error || null }); return; }
    setFailed(null);
    setData(body);
  }, []);
  useEffect(() => { load(); }, [load]);
  const ids = (data?.projects || []).map((p) => p.id);
  const put = async (next: number[]) => {
    setBusy(true);
    setNote(null);
    const res = await send('PUT', '/api/admin/wasm-previews', { projects: next });
    setBusy(false);
    if (!res.ok) { setNote(res.data?.error || `Not done (HTTP ${res.status}).`); return; }
    setData(res.data);
  };
  if (failed) return <ErrorState title="Couldn't load the previews list" status={failed.status} message={failed.message} onRetry={load} />;
  if (!data) return <Skeleton rows={2} />;
  return (
    <>
      <p className="mb-3 text-sm text-zinc-600 dark:text-zinc-300">
        {data.deploy === 'on'
          ? "Each proposal of these projects gets a Wasm twin beside its Node preview."
          : 'Wasm previews are off on this deploy (WASM_PREVIEWS): the list is kept and does nothing.'}
      </p>
      {canWrite ? (
        <Toolbar>
          <ProjectAddField id="admin-wasm-previews-add" placeholder="Project name, slug or id" disabled={busy}
            listed={data.projects} onAdd={(id) => put([...new Set([...ids, id])])} />
        </Toolbar>
      ) : null}
      {note ? <p className="mb-3 text-sm text-red-700 dark:text-red-400" role="alert">{note}</p> : null}
      {data.projects.length ? (
        <List
          items={data.projects}
          columns={[
            { label: 'Project', primary: true, cell: (p) => p.slug },
            { label: 'Id', tdClass: 'font-mono text-xs', cell: (p) => String(p.id) },
          ]}
          rowKey={(p) => p.id}
          actions={canWrite ? (p) => (
            <button type="button" className={AdminUI.btn.outlineSm} disabled={busy}
              onClick={() => put(ids.filter((id) => id !== p.id))}>Remove</button>
          ) : undefined}
        />
      ) : (
        <EmptyState title="No project gets Wasm previews" />
      )}
    </>
  );
}

function WasmSection() {
  const canWrite = !!(window as any).AdminConsole?.canWrite();
  return (
    <div id="admin-wasm">
      <ScreenHeader title="Wasm runtime" subtitle="Apps answered by Wasm runners instead of their own container. Production has runners of its own." />
      <h3 className={`${AdminUI.cardTitle} mb-2`}>Production</h3>
      <ProductionPart canWrite={canWrite} />
      <h3 className={`${AdminUI.cardTitle} mt-8 mb-2`}>Previews</h3>
      <PreviewsPart canWrite={canWrite} />
    </div>
  );
}

let host: HTMLElement | null = null;

const AdminWasm = {
  render(el: HTMLElement) {
    host = el;
    mountLegacyPortal(el, <WasmSection />);
  },
  destroy() {
    if (host) unmountLegacyPortal(host);
    host = null;
  },
};

if (typeof window !== 'undefined') (window as any).AdminWasm = AdminWasm;

export { AdminWasm };
