// One app of a community reading another: why it cannot be allowed, and
// allowing it, in the transaction that decides its vote
// (docs/plans/community-apps.md, "Connected apps"). The vote is asked on the
// app being read. services/app-connections.js is everything else.

import type { Queryable } from './db.ts';

export interface ConnectionPayload { readerAppId?: number; readerName?: string; offer?: string; offerName?: string }

export async function connectionRefusal(db: Queryable, providerId: number, p: ConnectionPayload): Promise<string | null> {
  if (!(Number(p.readerAppId) > 0) || !p.offer) return 'missing_connection';
  const { rows: [r] } = await db.query(
    `SELECT (reader.community_id = provider.community_id) AS together,
            EXISTS (SELECT 1 FROM app_connections c
                     WHERE c.provider_app_id = provider.id AND c.reader_app_id = reader.id
                       AND c.offer_key = $3 AND c.turned_off_at IS NULL) AS live
       FROM apps provider JOIN apps reader ON reader.id = $2
      WHERE provider.id = $1`, [providerId, Number(p.readerAppId), p.offer]);
  if (!r?.together) return 'reader_gone';
  return r.live ? 'connection_is_on' : null;
}

export async function allowConnection(db: Queryable, providerId: number, p: ConnectionPayload, issueId: number): Promise<void> {
  await db.query(
    `INSERT INTO app_connections (provider_app_id, reader_app_id, offer_key, issue_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (provider_app_id, reader_app_id, offer_key) WHERE turned_off_at IS NULL DO NOTHING`,
    [providerId, Number(p.readerAppId), p.offer, issueId]);
}
