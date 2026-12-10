// Timers: an instance's single deadline becomes an event when it passes.
// The row is locked with SKIP LOCKED and the deadline cleared in the same
// transaction, so concurrent loops in several processes fire it once; the
// request key `timer:<version that set it>` makes a duplicate a replay.

import { checkout, enterPipeline } from './pipeline.ts';
import { PURGE_LOCK } from './services.ts';
import type { Machine } from './machine.ts';
import type { Pool, PoolClient } from './types.ts';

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
// last update). A receipt of the kernel's own (INTERNAL_KEYS) goes after
// `internalReceiptsDays`, ended instance or not. Instances themselves are
// kept.
//
// Fourteen days: nothing decides from an older event. What a reader needs
// for longer is kept on the instance (the shots declaration's time and
// actor, a proposal's last reopen); the other readers look back minutes to
// hours (a campaign's refused promote, a recovered turn's asks, a reask),
// and a duplicate request is answered from its receipt, which outlives
// the event.
export const RETAIN_DAYS = 14;

// The request keys the kernel makes itself: a fired timer's (fireDueTimers),
// a message's (pipeline.ts) and a work result's (services.ts). Each event is
// appended once, in the transaction that uses up what it came from (the
// deadline cleared, the sending event processed, the claim reported), so
// its key is never asked again and its receipt only says what happened.
// Some machines never end (an app's merge queue), and theirs would be kept
// for good. A route's, a boot's or an agent's key may be asked again late,
// and keeps its receipt by the rules above.
export const INTERNAL_KEYS = '^(timer:[0-9]+|msg:[0-9]+:[0-9]+'
  + '|work:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+)$';

// The purge deletes in small transactions, each up to `batchSize` rows of
// one rule, walking the table's primary key, so a large backlog (the first
// run after a window shrinks) is many short commits rather than one long
// transaction past the statement limit and one burst of WAL. A run stops
// after `budgetMs` and the next hourly run carries on from the start.
export const PURGE_BATCH = 5000;
export const PURGE_BUDGET_MS = 5 * 60 * 1000;

type Rule = { table: string; keys: string[]; where: string; params: unknown[] };

export async function purge(pool: Pool, opts: {
  lockTimeoutMs: number; statementTimeoutMs: number;
  machines: ReadonlyMap<string, Machine<any, any>>; eventsDays?: number; receiptsDays?: number; workDays?: number;
  internalReceiptsDays?: number; batchSize?: number; budgetMs?: number;
}): Promise<boolean> {
  const client = await checkout(pool);
  const batch = opts.batchSize ?? PURGE_BATCH;
  const until = Date.now() + (opts.budgetMs ?? PURGE_BUDGET_MS);
  let locked = false;
  try {
    // One process purges at a time; another finding it under way skips. The
    // lock is the session's, held across the batches' transactions.
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1, 0) AS got', [PURGE_LOCK]);
    if (!lock.got) return false;
    locked = true;
    const rules: Rule[] = [
      { table: 'wf_events', keys: ['id'], where: `status = 'processed' AND processed_at < now() - make_interval(days => $1)`,
        params: [opts.eventsDays ?? RETAIN_DAYS] },
      { table: 'wf_work', keys: ['id'], where: `status = 'settled' AND settled_at < now() - make_interval(days => $1)`,
        params: [opts.workDays ?? RETAIN_DAYS] },
    ];
    // A machine that keeps a shorter history (its `retainDays`: a clock that
    // runs every minute) loses its processed events and settled work sooner.
    for (const [machine, { retainDays }] of opts.machines) {
      if (retainDays == null) continue;
      rules.push(
        { table: 'wf_events', keys: ['id'], where: `machine = $1 AND status = 'processed' AND processed_at < now() - make_interval(days => $2)`,
          params: [machine, retainDays] },
        { table: 'wf_work', keys: ['id'], where: `machine = $1 AND status = 'settled' AND settled_at < now() - make_interval(days => $2)`,
          params: [machine, retainDays] },
        // Its receipts too, ended instance or not: such a machine's request
        // keys never come back after that long (a timer's names its version,
        // a work result its item).
        { table: 'wf_receipts', keys: ['machine', 'key', 'request_key'],
          where: `machine = $1 AND created_at < now() - make_interval(days => $2)`, params: [machine, retainDays] });
    }
    for (const [machine, { terminal }] of opts.machines) {
      if (!terminal.size) continue;
      rules.push({ table: 'wf_receipts', keys: ['machine', 'key', 'request_key'],
        where: `machine = $1 AND EXISTS (SELECT 1 FROM wf_instances i WHERE i.machine = wf_receipts.machine AND i.key = wf_receipts.key
                  AND i.state = ANY($2::text[]) AND i.updated_at < now() - make_interval(days => $3))`,
        params: [machine, [...terminal], opts.receiptsDays ?? 30] });
    }
    // Last: it names no machine, so it reads the whole table.
    rules.push({ table: 'wf_receipts', keys: ['machine', 'key', 'request_key'],
      where: `request_key ~ $1 AND created_at < now() - make_interval(days => $2)`,
      params: [INTERNAL_KEYS, opts.internalReceiptsDays ?? RETAIN_DAYS] });
    for (const rule of rules) {
      if (!(await purgeRule(client, opts, rule, batch, until))) break;
    }
    return true;
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1, 0)', [PURGE_LOCK]).catch(() => {});
    client.release();
  }
}

// One rule, a batch per transaction: the next `batch` keys past the last one
// that match, then those rows (the same range, the same test). False when
// the run's time is spent.
async function purgeRule(client: PoolClient, opts: { lockTimeoutMs: number; statementTimeoutMs: number },
  rule: Rule, batch: number, until: number): Promise<boolean> {
  const cols = rule.keys.join(', ');
  const n = rule.params.length;
  const tuple = (from: number) => `(${rule.keys.map((_, i) => `$${from + i}`).join(', ')})`;
  let after: unknown[] | null = null;
  for (;;) {
    if (Date.now() >= until) return false;
    await enterPipeline(client, { ...opts, statementTimeoutMs: Math.max(opts.statementTimeoutMs, 60000) });
    try {
      const past: string = after ? ` AND (${cols}) > ${tuple(n + 1)}` : '';
      const { rows }: { rows: Record<string, unknown>[] } = await client.query(
        `SELECT ${cols} FROM ${rule.table} WHERE ${rule.where}${past} ORDER BY ${cols} LIMIT ${batch}`,
        [...rule.params, ...(after ?? [])]);
      if (!rows.length) { await client.query('COMMIT'); return true; }
      const last: unknown[] = rule.keys.map((k: string): unknown => rows[rows.length - 1][k]);
      const upTo = ` AND (${cols}) <= ${tuple(n + (after ? rule.keys.length : 0) + 1)}`;
      await client.query(`DELETE FROM ${rule.table} WHERE ${rule.where}${past}${upTo}`,
        [...rule.params, ...(after ?? []), ...last]);
      await client.query('COMMIT');
      if (rows.length < batch) return true;
      after = last;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  }
}
