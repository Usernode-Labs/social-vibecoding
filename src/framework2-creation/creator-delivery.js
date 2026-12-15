'use strict';

const { randomUUID, timingSafeEqual } = require('node:crypto');
const { measured, writeReceipts, visitToken } = require('./preview-journey');

const CLIENT = ['opened', 'painted', 'write_ok', 'write_failed', 'failed'];
const KINDS = new Set(['creator_ready', 'creator_servable', 'creator_visible', ...CLIENT.map(k => 'creator_' + k)]);

// Separate from checks-bound preview events even when both use the same SHA.
// Use the committed verification timestamp for the start of the access window.
async function record(pool, session, kind, visitId = null) {
  const result = await pool.query(`INSERT INTO events(app_id,user_id,session_id,event_type,metadata,created_at)
    SELECT d.app_id,d.creator_id,d.session_id,'tables_creation',
      jsonb_build_object('key',concat_ws(':',$2::text,d.sha,d.release_seq,$3::text),
        'kind',$2::text,'visitId',$3::text,'runId',d.run_id,'sha',d.sha,'release',d.release_seq),
      CASE WHEN $2='creator_ready' THEN d.verified_at ELSE clock_timestamp() END
    FROM verified_first_build_drafts d JOIN events e ON e.app_id=d.app_id AND e.user_id=d.creator_id
    WHERE d.session_id=$1 AND e.event_type='tables_creation' AND e.metadata->>'key'='request'
    FOR SHARE OF e ON CONFLICT DO NOTHING`, [session, kind, visitId]);
  return result.rowCount === 1;
}

async function visit(pool, d) {
  if (!await measured(pool, d.app_id, d.creator_id)) return null;
  return visitToken(randomUUID(), String(Date.now()), d.creator_id, d.session_id, d.release_seq, ['creator']);
}

async function observe(pool, d, { event, visit, proof }) {
  if (event === 'visible') return record(pool, d.session_id, 'creator_visible');
  if (!CLIENT.includes(event)) return;
  const receipts = writeReceipts(visit, d.creator_id, d.session_id, d.release_seq, ['creator']);
  if (!receipts) return;
  if (event.startsWith('write_')) {
    const expected = receipts.split('.')[event === 'write_ok' ? 0 : 1];
    if (typeof proof !== 'string' || !/^[\w-]{43}$/.test(proof)
        || !timingSafeEqual(Buffer.from(proof), Buffer.from(expected))) return;
  }
  return record(pool, d.session_id, 'creator_' + event, visit.split('.')[0]);
}

module.exports = { record, visit, observe, KINDS };
