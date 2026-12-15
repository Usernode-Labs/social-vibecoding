// Each session owns at most one immutable checkpoint. The final build and
// checks preview never wait for or receive the result of this work.
import { NONE, appendEvent, defineMachine, ok, reject } from '../kernel/index.ts';
import type { Json, Outcome, Queryable } from '../kernel/index.ts';

export const MACHINE = 'first-build-draft';
export const WORK = 'draft.prepare';
type Request = { appId: number; sessionId: number; runId: number; sha: string };
type State = { name: typeof NONE | 'queued' | 'done' | 'failed'; data: Json };
const key = (id: number) => 'session:' + id;

function request(p: any): Request {
  for (const id of [p?.appId, p?.sessionId, p?.runId]) {
    if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) throw new Error('Invalid draft identity');
  }
  if (typeof p.sha !== 'string' || !/^[a-f0-9]{40}$/.test(p.sha)) throw new Error('Invalid draft commit');
  return { appId: p.appId, sessionId: p.sessionId, runId: p.runId, sha: p.sha };
}

export function enqueue(db: Queryable, p: Request) {
  return appendEvent(db, MACHINE, key(p.sessionId), { type: 'Requested', payload: request(p) },
    { requestKey: 'prepare', appId: p.appId, source: { kind: 'system', name: MACHINE } });
}

export function firstBuildDraft() {
  const failed = { to: (): Outcome<State> => ({ next: { name: 'failed', data: null } }) };
  return defineMachine<State, boolean>({
    name: MACHINE, version: 1, retainDays: 1,
    events: { Requested: request }, create: ['Requested'], web: [], terminal: ['done', 'failed'],
    decode: row => ({ name: row.state, data: row.data }) as State,
    async facts(_tx, _state, e, ctx) {
      return e.type === 'Requested' && ctx.key === key(e.payload.sessionId) && ctx.appId === e.payload.appId;
    },
    authorize: { Requested: (e, matches) => matches && e.source.kind === 'system' && e.source.name === MACHINE
      ? ok() : reject('invalid_draft_request') },
    transitions: {
      [NONE]: { Requested: { to: (_s, e) => ({ next: { name: 'queued', data: null },
        work: [{ kind: WORK, key: 'prepare', input: request(e.payload) }] }) } },
      queued: {
        Requested: { ignore: 'already_requested' },
        WorkSucceeded: { to: (_s, e) => ({ next: { name: 'done', data: e.payload.result ?? null } }) },
        WorkFailed: failed, WorkExhausted: failed,
      },
      done: { '*': { ignore: 'done' } }, failed: { '*': { ignore: 'failed' } },
    },
  });
}
