// Timers: an instance's single deadline becomes an event when it passes.
// The row is locked with SKIP LOCKED and the deadline cleared in the same
// transaction, so concurrent loops in several processes fire it once; the
// request key `timer:<version that set it>` makes a duplicate a replay.

import { checkout, enterPipeline } from './pipeline.ts';
import { PURGE_LOCK } from './services.ts';
import type { Machine } from './machine.ts';
import type { Pool } from './types.ts';

export async function fireDueTimers(pool: Pool, opts: { lockTimeoutMs: number; statementTimeoutMs: number; limit?: number }): Promise<number> {
  const client = await checkout(pool);
  let broken: Error | undefined;
  try {
    await enterPipeline(client, opts);
    const { rows } = await client.query(
      `SELECT machine, key, app_id, deadline_event, deadline_version
         FROM wf_instances
        WHERE deadline_at <= now() AND flag IS DISTINCT FROM 'faulted'
        ORDER BY deadline_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED`, [opts.limit ?? 100]);
    for (const row of rows) {
      const setAt = Number(row.deadline_version);
      await client.query(
        `INSERT INTO wf_events (machine, key, app_id, type, payload, source, actor, request_key)
         VALUES ($1, $2, $3, $4, $5, $6, 'timer', $7)`,
        [row.machine, row.key, row.app_id, row.deadline_event.type, JSON.stringify(row.deadline_event.payload ?? {}),
          JSON.stringify({ kind: 'timer', setAtVersion: setAt }), `timer:${setAt}`]);
      await client.query(
        `UPDATE wf_instances SET deadline_at = NULL, deadline_event = NULL, deadline_version = NULL
          WHERE machine = $1 AND key = $2`, [row.machine, row.key]);
    }
    if (rows.length) await client.query(`SELECT pg_notify('wf_events', 'timer')`);
    await client.query('COMMIT');
    return rows.length;
  } catch (err) {
    broken = err as Error;
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release(broken && !(broken as { code?: string }).code ? broken : undefined);
  }
}

// Milliseconds until the next deadline (negative when one is overdue), or
// null when none is set. The timer loop sleeps until then; a deadline set
// meanwhile is announced on wf_timer and wakes it if it is earlier.
export async function nextDeadlineMs(pool: Pool): Promise<number | null> {
  const { rows: [r] } = await pool.query(
    `SELECT (EXTRACT(EPOCH FROM min(deadline_at) - now()) * 1000)::float8 AS ms
       FROM wf_instances WHERE deadline_at IS NOT NULL AND flag IS DISTINCT FROM 'faulted'`);
  return r?.ms == null ? null : Number(r.ms);
}

// Retention: processed events and settled work after `eventsDays` /
// `workDays` (a machine's own `retainDays` when it keeps less), receipts
// `receiptsDays` after their instance went terminal (approximated by its
// last update). Instances themselves are kept.
//
// Fourteen days: nothing decides from an older event. What a reader needs
// for longer is kept on the instance (the shots declaration's time and
// actor, a proposal's last reopen); the other readers look back minutes to
// hours (a campaign's refused promote, a recovered turn's asks, a reask),
// and a duplicate request is answered from its receipt, which outlives
// the event.
export const RETAIN_DAYS = 14;

export async function purge(pool: Pool, opts: {
  lockTimeoutMs: number; statementTimeoutMs: number;
  machines: ReadonlyMap<string, Machine<any, any>>; eventsDays?: number; receiptsDays?: number; workDays?: number;
}): Promise<boolean> {
  const client = await checkout(pool);
  try {
    await enterPipeline(client, { ...opts, statementTimeoutMs: Math.max(opts.statementTimeoutMs, 60000) });
    // One process purges at a time; another finding it under way skips.
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_xact_lock($1, 0) AS got', [PURGE_LOCK]);
    if (!lock.got) {
      await client.query('COMMIT');
      return false;
    }
    await client.query(
      `DELETE FROM wf_events WHERE status = 'processed' AND processed_at < now() - make_interval(days => $1)`,
      [opts.eventsDays ?? RETAIN_DAYS]);
    await client.query(
      `DELETE FROM wf_work WHERE status = 'settled' AND settled_at < now() - make_interval(days => $1)`,
      [opts.workDays ?? RETAIN_DAYS]);
    // A machine that keeps a shorter history (its `retainDays`: a clock that
    // runs every minute) loses its processed events and settled work sooner.
    for (const [machine, { retainDays }] of opts.machines) {
      if (retainDays == null) continue;
      await client.query(
        `DELETE FROM wf_events WHERE machine = $1 AND status = 'processed' AND processed_at < now() - make_interval(days => $2)`,
        [machine, retainDays]);
      await client.query(
        `DELETE FROM wf_work WHERE machine = $1 AND status = 'settled' AND settled_at < now() - make_interval(days => $2)`,
        [machine, retainDays]);
      // Its receipts too, ended instance or not: such a machine's request
      // keys never come back after that long (a timer's names its version,
      // a work result its item).
      await client.query(
        `DELETE FROM wf_receipts WHERE machine = $1 AND created_at < now() - make_interval(days => $2)`,
        [machine, retainDays]);
    }
    for (const [machine, { terminal }] of opts.machines) {
      if (!terminal.size) continue;
      await client.query(
        `DELETE FROM wf_receipts r USING wf_instances i
          WHERE r.machine = $1 AND i.machine = r.machine AND i.key = r.key
            AND i.state = ANY($2::text[]) AND i.updated_at < now() - make_interval(days => $3)`,
        [machine, [...terminal], opts.receiptsDays ?? 30]);
    }
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
