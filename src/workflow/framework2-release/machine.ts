// framework2-release: the releases of an app made on the new framework
// (apps.framework = 2; app framework v2, step 2, build step 6). Such an app
// has no image and no container: a release is its frontend, its declared
// backend and its functions module, made from one commit and applied to a
// database (src/framework2-platform/release.js, which the work runs).
//
// Two kinds of instance:
//
//   app:<id>       production. Asked by app-delivery, which hands a deploy
//                  of a new-framework app here instead of building an image
//                  (ReleaseRequested, reason `deploy`, with its attempt's
//                  number), and by governance-proposal when a rename is
//                  applied (reason `rename`: no commit, the serving release's
//                  frontend made again with the new name). One release at a
//                  time; what is asked during one is served by one more
//                  after it, from main's tip unless every request is a
//                  rename. app-delivery is answered (Released or
//                  ReleaseFailed, with its attempt), as its deploy's work
//                  would have answered it.
//   session:<id>   a preview. Asked by the preview machine for each attempt
//                  it prepares (PreviewRequested), and answered with the
//                  attempt's PrepareResult (ReleasePrepared), as its prepare
//                  work would have answered it. A newer attempt replaces one
//                  under way, which is cancelled. Retiring the preview is
//                  the preview machine's.
//
// A rule a row still breaks after the switch (the release stands, the rule
// stays NOT VALID) is recorded as an event of the release
// (`events.event_type = 'framework2_rule_not_valid'`). A refusal (the
// change's own fault) is answered at once; any other failure is tried again
// by the work, which resumes, and answered once its tries are spent.

import { NONE, defineMachine, ok, reject } from '../kernel/index.ts';
import type { Check, DomainWrite, Event, Json, Machine, MessageRequest, Outcome, TransitionContext, Tx, WorkRef, WorkRequest, WorkResultPayload } from '../kernel/index.ts';

export const MACHINE = 'framework2-release';
export const appKey = (appId: number) => `app:${appId}`;
export const sessionKey = (sessionId: number) => `session:${sessionId}`;

export const WORK = Object.freeze({ release: 'framework2.release', preview: 'framework2.preview' });

// Who may ask for a production release, and who is answered.
const ASKERS: ReadonlySet<string> = new Set(['app-delivery', 'governance-proposal']);
const ANSWERED: ReadonlySet<string> = new Set(['app-delivery']);
const PREVIEW = 'preview';
const REASONS: ReadonlySet<string> = new Set(['deploy', 'rename']);

// ── State ───────────────────────────────────────────────────────────────

interface Asker { machine: string; key: string }
interface Request { id: number; reason: string; from: Asker | null; attempt: number | null; at: string }
export interface AppData {
  kind: 'app';
  appId: number;
  requests: Request[];
  nextId: number;
  attempts: number;
  running: { n: number; covers: number[]; source: 'main' | 'current' } | null;
  last: { release: number | null; sha: string | null; frontendOnly: boolean; at: string } | null;
  failure: { message: string; at: string } | null;
}
export interface PreviewData {
  kind: 'session';
  sessionId: number;
  appId: number;
  preparing: { n: number; head: string; db: string } | null;
  last: { n: number; ok: boolean; at: string } | null;
}
type Data = AppData | PreviewData;
export type ReleaseState = { name: 'idle' | 'releasing'; data: Data } | { name: typeof NONE; data: null };
type Going = Extract<ReleaseState, { data: Data }>;

// ── Events ──────────────────────────────────────────────────────────────

const SHA = /^[0-9a-f]{40}$/;
const DB = /^[a-z_][a-z0-9_]{0,62}$/;
const int = (v: unknown, what: string) => {
  if (!Number.isInteger(v) || (v as number) <= 0) throw new Error(`${what} must be a positive integer`);
  return v as number;
};

const EVENTS = {
  ReleaseRequested: (p: any) => {
    const reason = String(p?.reason ?? '');
    if (!REASONS.has(reason)) throw new Error('reason must be deploy or rename');
    return { appId: int(p?.appId, 'appId'), reason, attempt: p?.attempt == null ? null : int(p.attempt, 'attempt') };
  },
  PreviewRequested: (p: any) => {
    const head = String(p?.head ?? '').toLowerCase();
    if (!SHA.test(head)) throw new Error('head must be a 40-character commit sha');
    const db = String(p?.db ?? '');
    if (!DB.test(db)) throw new Error('db must name the attempt\'s database');
    return { sessionId: int(p?.sessionId, 'sessionId'), appId: int(p?.appId, 'appId'), n: int(p?.n, 'n'), head, db };
  },
};

// ── Production ──────────────────────────────────────────────────────────

const asker = (e: Event<any>): Asker | null =>
  (e.source.kind === 'message' ? { machine: e.source.from.machine, key: e.source.from.key } : null);

function freshApp(appId: number): AppData {
  return { kind: 'app', appId, requests: [], nextId: 1, attempts: 0, running: null, last: null, failure: null };
}

// One release of everything asked so far: from the serving release's own
// commit when every request is a rename, else from main's tip.
function start(d: AppData, x: { messages?: MessageRequest[]; writes?: DomainWrite[] } = {}): Outcome<ReleaseState> {
  const n = d.attempts + 1;
  const source = d.requests.every((r) => r.reason === 'rename') ? 'current' : 'main';
  const running = { n, covers: d.requests.map((r) => r.id), source } as AppData['running'];
  const work: WorkRequest[] = [{ kind: WORK.release, key: `release:${n}`, input: { appId: d.appId, n, source } }];
  return { next: { name: 'releasing', data: { ...d, attempts: n, running } }, work, messages: x.messages, writes: x.writes };
}

function requested(s: ReleaseState, e: Event<any>, ctx: TransitionContext): Outcome<ReleaseState> {
  const p = e.payload as { appId: number; reason: string; attempt: number | null };
  const d0 = s.name === NONE ? freshApp(p.appId) : (s as Going).data as AppData;
  const d: AppData = { ...d0, nextId: d0.nextId + 1, requests: [...d0.requests,
    { id: d0.nextId, reason: p.reason, from: asker(e), attempt: p.attempt, at: ctx.now.toISOString() }] };
  if (s.name === 'releasing') return { next: { name: 'releasing', data: d } };
  return start(d);
}

// The release ended: whoever waits on it is told, what came in since is
// served by one more.
function released(s: Going, e: Event<WorkResultPayload>, ctx: TransitionContext): Outcome<ReleaseState> {
  const d = s.data as AppData;
  const result = (e.type === 'WorkSucceeded' ? e.payload.result || {} : null) as
    { sha?: string; release?: number; frontendOnly?: boolean; notValid?: Json[]; failed?: string; message?: string } | null;
  const good = !!result && !result.failed;
  const message = good ? null : (result?.message || e.payload.error?.message || 'The release failed');
  const covered = new Set(d.running!.covers);
  const messages: MessageRequest[] = [];
  for (const r of d.requests) {
    if (!covered.has(r.id) || !r.from || !ANSWERED.has(r.from.machine)) continue;
    messages.push({ to: r.from, event: good
      ? { type: 'Released', payload: { attempt: r.attempt, result: { sha: result!.sha ?? null, release: result!.release ?? null, frontendOnly: !!result!.frontendOnly } } }
      : { type: 'ReleaseFailed', payload: { attempt: r.attempt, result: { message, failed: result?.failed ?? null } } } });
  }
  const writes: DomainWrite[] = good && Array.isArray(result!.notValid) && result!.notValid.length
    ? [{ type: 'notValid', appId: d.appId, sessionId: null, release: result!.release ?? null, notValid: result!.notValid }] : [];
  const at = ctx.now.toISOString();
  const next: AppData = {
    ...d, requests: d.requests.filter((r) => !covered.has(r.id)), running: null,
    last: good ? { release: result!.release ?? null, sha: result!.sha ?? null, frontendOnly: !!result!.frontendOnly, at } : d.last,
    failure: good ? null : { message: message!, at },
  };
  if (next.requests.length) return start(next, { messages, writes });
  return { next: { name: 'idle', data: next }, messages, writes };
}

// ── Previews ────────────────────────────────────────────────────────────

const previewWork = (d: PreviewData, n: number, head: string, db: string): WorkRequest =>
  ({ kind: WORK.preview, key: `preview:${n}`, input: { sessionId: d.sessionId, appId: d.appId, n, head, db } });

function previewRequested(s: ReleaseState, e: Event<any>): Outcome<ReleaseState> {
  const p = e.payload as { sessionId: number; appId: number; n: number; head: string; db: string };
  const d0: PreviewData = s.name === NONE
    ? { kind: 'session', sessionId: p.sessionId, appId: p.appId, preparing: null, last: null }
    : (s as Going).data as PreviewData;
  // A newer attempt replaces the one under way.
  const cancel: WorkRef[] = d0.preparing ? [{ kind: WORK.preview, key: `preview:${d0.preparing.n}` }] : [];
  const d: PreviewData = { ...d0, preparing: { n: p.n, head: p.head, db: p.db } };
  return { next: { name: 'releasing', data: d }, work: [previewWork(d, p.n, p.head, p.db)], cancel };
}

function previewEnded(s: Going, e: Event<WorkResultPayload>, ctx: TransitionContext): Outcome<ReleaseState> {
  const d = s.data as PreviewData;
  const n = d.preparing!.n;
  const r = (e.type === 'WorkSucceeded' ? e.payload.result || {} : null) as
    { ok?: boolean; stale?: boolean; release?: number; notValid?: Json[] } | null;
  const result: Json = r ? r as Json
    : { ok: false, detail: e.payload.error?.message || 'The preview could not be prepared', infrastructure: true };
  const next: PreviewData = { ...d, preparing: null, last: { n, ok: !!r?.ok, at: ctx.now.toISOString() } };
  // An attempt the preview machine gave up on hears nothing.
  const messages: MessageRequest[] = r?.stale ? [] : [{
    to: { machine: PREVIEW, key: `session:${d.sessionId}` },
    event: { type: 'ReleasePrepared', payload: { sessionId: d.sessionId, n, result } },
  }];
  const writes: DomainWrite[] = r?.ok && Array.isArray(r.notValid) && r.notValid.length
    ? [{ type: 'notValid', appId: d.appId, sessionId: d.sessionId, release: r.release ?? null, notValid: r.notValid }] : [];
  return { next: { name: 'idle', data: next }, messages, writes };
}

// ── The machine ─────────────────────────────────────────────────────────

const isApp = (s: any) => s.data?.kind === 'app';
const ofWork = (s: any, e: Event<WorkResultPayload>): Check => {
  const p = e.payload;
  if (isApp(s)) return p.kind === WORK.release && s.data.running && p.workKey === `release:${s.data.running.n}` ? ok() : reject('stale_result');
  return p.kind === WORK.preview && s.data.preparing && p.workKey === `preview:${s.data.preparing.n}` ? ok() : reject('stale_result');
};

export function framework2Release(): Machine<ReleaseState, null> {
  const release = {
    guard: (s: any, e: Event<any>, f: null, ctx: TransitionContext): Check => {
      if (ctx.key !== appKey(e.payload.appId)) return reject('key_mismatch');
      return s.name === NONE || isApp(s) ? ok() : reject('key_mismatch');
    },
    to: (s: any, e: Event<any>, f: null, ctx: TransitionContext) => requested(s, e, ctx),
  };
  const preview = {
    guard: (s: any, e: Event<any>, f: null, ctx: TransitionContext): Check => {
      if (ctx.key !== sessionKey(e.payload.sessionId)) return reject('key_mismatch');
      if (s.name === NONE) return ok();
      if (isApp(s) || s.data.appId !== e.payload.appId) return reject('key_mismatch');
      // An older attempt than the one under way, or than the last one.
      const newest = Math.max(s.data.preparing?.n ?? 0, s.data.last?.n ?? 0);
      return e.payload.n > newest ? ok() : reject('stale_attempt');
    },
    to: (s: any, e: Event<any>) => previewRequested(s, e),
  };
  const ended = {
    guard: ofWork,
    to: (s: any, e: Event<any>, f: null, ctx: TransitionContext) => (isApp(s) ? released(s, e, ctx) : previewEnded(s, e, ctx)),
  };
  const noWork = { ignore: 'no_work' };

  return defineMachine<ReleaseState, null>({
    name: MACHINE,
    version: 1,
    events: EVENTS,
    create: ['ReleaseRequested', 'PreviewRequested'],
    web: [],
    decode: (row) => ({ name: row.state, data: row.data } as ReleaseState),
    authorize: {
      // A deploy app-delivery hands over, a rename governance applied, or
      // the platform's own (an admin's, a script's).
      ReleaseRequested: (e) => ((e.source.kind === 'message' && ASKERS.has(e.source.from.machine))
        || e.source.kind === 'system' || e.source.kind === 'admin' ? ok() : reject('internal_only')),
      PreviewRequested: (e) => (e.source.kind === 'message' && e.source.from.machine === PREVIEW ? ok() : reject('preview_only')),
    },
    transitions: {
      [NONE]: { ReleaseRequested: release, PreviewRequested: preview },
      idle: { ReleaseRequested: release, PreviewRequested: preview, WorkSucceeded: noWork, WorkFailed: noWork, WorkExhausted: noWork },
      releasing: { ReleaseRequested: release, PreviewRequested: preview, WorkSucceeded: ended, WorkFailed: ended, WorkExhausted: ended },
    },
    writes: {
      // The release stands with a rule still NOT VALID (a row the serving
      // release wrote between the pre-check and the switch breaks it): said
      // once, as an event of the release; the next release validates it again.
      notValid: async (tx: Tx, w: any) => {
        await tx.query(
          `INSERT INTO events (app_id, session_id, event_type, metadata) VALUES ($1, $2, 'framework2_rule_not_valid', $3::jsonb)`,
          [w.appId, w.sessionId, JSON.stringify({ release: w.release, notValid: w.notValid })]);
      },
    },
  });
}
