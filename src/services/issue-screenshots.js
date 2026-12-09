'use strict';

// A request's pictures (issue_screenshots): the one way one is saved. The
// image goes to the platform media store and its row names its key, in one
// transaction (media-store.js), whoever saves it: the feedback dialog's
// upload, the connector's, a picture copied from a chat or a thread, or one
// of Homeroom bot's pictures used in the app. The row is linked to its issue
// later, and an unlinked one is swept after a day (upload-retention.js); the
// media cleanup takes its file once no row names it.

const crypto = require('node:crypto');
const media = require('./media-store');

/**
 * Save one picture for `userId`. Resolves its id, the 32-hex address
 * /issue-images/:id serves. Throws when the media store cannot keep it.
 * `store` is the caller's own when it was handed one (a test's).
 */
async function saveIssueScreenshot(pool, {
  userId, contentType, data, id = crypto.randomBytes(16).toString('hex'), store = media.getStore(),
}) {
  if (!Buffer.isBuffer(data) || !data.length) throw new TypeError('saveIssueScreenshot: data must be a non-empty Buffer');
  await media.inTransaction(pool, async (tx) => {
    const key = await media.put(tx, store, data, contentType);
    await tx.query(
      `INSERT INTO issue_screenshots (id, user_id, content_type, size_bytes, object_key)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, Number(userId), contentType, data.length, key],
    );
  });
  return id;
}

module.exports = { saveIssueScreenshot };
