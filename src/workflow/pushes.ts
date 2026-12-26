// What browsers hear from a machine, shaped as services/ws.js's push helpers
// shape it: the same message types, audiences and routing, so the client
// cannot tell a machine's push from a route's. A transition returns them in
// `push`, a domain write adds them with `ctx.push`; the kernel publishes them
// in the transition's transaction (platform.ts) and every web process relays
// them once it commits (services/ws-bus.js WORKFLOW_SENDER).

import type { Json, JsonObject, Push } from './kernel/index.ts';

// The WebSocket bus (services/ws-bus.js), as the transitions publish on it:
// its channel, the sender every web process recognises as a machine (it
// relays such a push to its own sockets too: the deciding process has none
// in hand), and the server's payload budget. One copy, imported back by the
// bus.
export const BUS_CHANNEL = 'usernode_ws';
export const WORKFLOW_SENDER = 'workflow';
// 8000 is the server's hard cap. The envelope around the payload is small but
// not free (instance id, kind, routing), so budget the inner JSON well under
// it rather than computing the exact remainder and living on the edge.
export const BUS_PAYLOAD_BYTES = 7000;

// The NOTIFY body for a push a transition publishes: the bus's envelope,
// from WORKFLOW_SENDER, and the bus's resync nudge in place of a payload
// over the budget. Pure.
export function workflowBody(kind: string, routing: Json | null, data: Json): string {
  const body = JSON.stringify({ i: WORKFLOW_SENDER, k: kind, r: routing || null, d: data });
  if (Buffer.byteLength(body, 'utf8') <= BUS_PAYLOAD_BYTES) return body;
  return JSON.stringify({ i: WORKFLOW_SENDER, k: kind, r: routing || null, o: 1 });
}

// Everyone who may view the app (ws.broadcastGlobalScoped).
function scoped(type: string, data: JsonObject): Push {
  return { kind: 'scoped', routing: { appId: data.appId ?? null, appSlug: data.appSlug ?? null }, data: { type, ...data } };
}

export const issueUpdate = (data: JsonObject) => scoped('issue_update', data);   // ws.pushIssueUpdate

// A card moved on a board: besides the browsers, the Workshop's placement
// stage hears it in every web process that relays the push (services/ws.js
// `routing.boardChange` → workshop-themes.noteBoardChange), the deciding one
// included: each owes the app a pass on its row (due from the first change,
// so a second relay changes nothing), which the workshop-changes clock runs.
// What ws.pushIssueUpdate / pushSessionUpdate kick in the process that calls
// them.
export const boardMoved = (p: Push): Push => ({ ...p, routing: { ...(p.routing || {}), boardChange: true } });
export const voteUpdate = (data: JsonObject) => scoped('vote_update', data);     // ws.pushVoteUpdate
export const appUpdate = (data: JsonObject) => scoped('app_update', data);       // ws.pushAppUpdate

// The version pill: the app now runs this build.
export function appVersion(d: { appId: number; appSlug: string; sha: string | null; prNumber: number | null }): Push {
  return { kind: 'scoped', routing: { appId: d.appId, appSlug: d.appSlug },
    data: { type: 'app_version_changed', appSlug: d.appSlug, sha: d.sha || null, prNumber: d.prNumber || null } };
}

// A project's status changed while it is made (app-creation): services/ws.js
// pushAppStatusUpdate's frame, scoped as it is (a new project may be
// view-private).
export function appStatus(d: {
  appId: number; appSlug: string; status: string; url?: string | null; errorReason?: string | null; missingSecrets?: string[] | null;
}): Push {
  const data: JsonObject = { type: 'app_status', appId: d.appId, slug: d.appSlug, status: d.status, url: d.url ?? null,
    errorReason: d.errorReason ?? null };
  if (d.missingSecrets) data.missingSecrets = d.missingSecrets;
  return { kind: 'scoped', routing: { appId: d.appId, appSlug: d.appSlug }, data };
}

// The step a project being made is on: services/ws.js
// pushAppCreationPhase's frame (database, repository, build, deploy).
export function creationPhase(d: { appId: number; appSlug: string; phase: string }): Push {
  return { kind: 'scoped', routing: { appId: d.appId, appSlug: d.appSlug },
    data: { type: 'app_status', appId: d.appId, slug: d.appSlug, status: 'creating', url: null, errorReason: null, phase: d.phase } };
}

// The version pill's "deploying", started or ended: services/app-deploy-status.js
// markStart/markEnd's broadcast, to the project's current viewers.
export function redeployStatus(d: {
  appSlug: string; deploying: boolean; startedAt: string; fromSha: string | null;
  toSha?: string | null; failed?: boolean; missingSecrets?: string[] | null;
}): Push {
  const data: JsonObject = { type: 'app_redeploy_status', appSlug: d.appSlug, deploying: d.deploying, startedAt: d.startedAt, fromSha: d.fromSha };
  if (!d.deploying) Object.assign(data, { toSha: d.toSha ?? null, failed: !!d.failed, missingSecrets: d.missingSecrets ?? null });
  return { kind: 'scoped', routing: { appSlug: d.appSlug }, data };
}

// One person's tabs (ws.pushToUser).
export const toUser = (userId: number, data: JsonObject): Push => ({ kind: 'user', routing: { userId }, data });

// Notification rows a transition wrote, named for the relaying process (it
// reads each one for the recipient's open tabs; the row's own trigger rings
// the phone).
export const notified = (rows: { id: number; user_id: number }[] | null | undefined): Push[] =>
  (rows || []).map((r) => toUser(Number(r.user_id), { type: 'notification_new', notificationId: Number(r.id) }));

// A thread line the transition wrote, to the app's chat room, as
// ws.sendSystemMessage broadcasts it, from the row its INSERT returned (id,
// app_id, content, msg_type, metadata, thread_type, thread_ref,
// created_at). `wfEvent`, the machine's own marker on the row, stays out of
// what browsers get.
export interface LineRow {
  id: number; app_id: number; content: string; msg_type: string; metadata: JsonObject | null;
  thread_type: string; thread_ref: number; created_at: Date | string;
}
export function chatLine(row: LineRow): Push {
  const { wfEvent, ...metadata } = (row.metadata || {}) as JsonObject;
  void wfEvent;
  return { kind: 'room', routing: { appId: row.app_id }, data: {
    type: 'chat', id: Number(row.id), userId: null, username: null, content: row.content, msgType: row.msg_type,
    ...(Object.keys(metadata).length ? { metadata } : {}),
    thread: { type: row.thread_type, ref: Number(row.thread_ref) },
    createdAt: (row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at) as Json,
  } };
}

// One session's live event (ws.broadcastGlobal's `session_event`, routed by
// session as services/ws.js broadcastSessionEvent routes it): the owner's
// tabs and the tabs watching the session, and for the few events lists and
// boards draw (a checks run's progress and verdict, a preview built, woken
// or failed) everyone who may view the app. `seq` is the client's dedup key
// (`_seq`), unique per event: the transition's instance and version.
const SESSION_FANOUT_EVENTS: ReadonlySet<string> = new Set(['checks_ready', 'staging_ready', 'staging_awake', 'staging_failed']);
export interface SessionRoute { sessionId: number; userId: number | null; appId: number | null; appSlug: string | null }
export function sessionEvent(to: SessionRoute, event: string, seq: string, data: JsonObject): Push {
  return {
    kind: 'session',
    routing: { sessionId: to.sessionId, userId: to.userId, appId: to.appId, appSlug: to.appSlug,
      fanout: SESSION_FANOUT_EVENTS.has(event) },
    data: { _seq: seq, ...data, type: 'session_event', sessionId: to.sessionId, event },
  };
}

// A session's working state (ws.pushSessionState: services/session-state.js
// buildPayload's shape): to everyone who may view the app for a shared
// session, else to its owner. `phase` and `stopping` are a process's own to
// tell, so a machine says none.
export interface SessionStateRow {
  id: number; app_id: number; user_id: number; status: string | null; shared: boolean; app_slug: string | null;
}
export function sessionState(row: SessionStateRow, busy: boolean, at: Date): Push {
  const shared = !!row.shared;
  const data: JsonObject = {
    type: 'session_state', sessionId: Number(row.id), appId: row.app_id, appSlug: row.app_slug, userId: row.user_id,
    busy, phase: null, stopping: false, status: row.status,
    shared, at: at.getTime(),
  };
  return shared ? scoped('session_state', data) : toUser(row.user_id, data);
}

// A session's card moved on a board or list (ws.pushSessionUpdate, without
// its in-process Workshop listener).
export const sessionUpdate = (data: JsonObject) => scoped('session_update', data);

// A change joined a thread or moved in it (proposed, back to underway,
// paused, resumed, merged, withdrawn, brought back, or its checks starting
// or settling): the pages that read that thread read it again, through the
// one live-reads seam (public/js/app.js → liveReads.resync('thread')).
// `numbers` names the requests it closes and its own pull request, so a
// request's page hears of a change listed under it by the change's id alone.
// Same audience as session_update: everyone who may view the app.
export function threadChanged(d: {
  appId: number; appSlug: string; sessionId: number; numbers: Array<number | null | undefined>;
}): Push {
  const numbers = [...new Set(d.numbers.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  return scoped('thread_changed', { appId: d.appId, appSlug: d.appSlug, sessionId: d.sessionId, numbers });
}
