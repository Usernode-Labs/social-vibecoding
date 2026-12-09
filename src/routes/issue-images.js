'use strict';

const { Router } = require('express');
const { getPool } = require('../db/pool');
const log = require('../services/logger');
const media = require('../services/media-store');

// Issue-screenshot image serving (#683) — sibling of /visuals/:id and
// /app-icons/:id (see src/routes/visuals.js for the full rationale).
//
// Mounted in server.js BEFORE authMiddleware: the screenshot is embedded
// as a markdown image in a GitHub issue body, and GitHub's camo proxy
// fetches embeds anonymously — a login redirect would break every embed.
// The in-app topic view and the coding agents' `curl` also load it with
// no special auth. The only access control is the unguessable 32-hex id
// (random 16 bytes, generated in routes/feedback.js) — the same image is
// already public in the GitHub issue body anyway.
//
// Rows are immutable (one upload, linked once), so the year-long
// immutable cache header is safe; a GC'd orphan id just 404s for fresh
// fetchers. No Range support — these are small images, not video.
//
// The bytes are in the platform media store once a row has a key
// (media-store.js). They are read whole and sent as before, so the
// response, its Express ETag and its 304s are what they were (the
// largest stored screenshot was 3.3 MB on 9 Dec 2026).
function issueImageRoutes(config) {
  const router = Router();
  const pool = getPool(config);

  router.get('/issue-images/:id', async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[a-f0-9]{32}$/.test(id)) return res.status(404).end();
    try {
      const { rows } = await pool.query(
        'SELECT content_type, data, object_key FROM issue_screenshots WHERE id = $1',
        [id]
      );
      if (!rows.length) return res.status(404).end();
      const data = await media.rowBytes(rows[0].object_key ? media.getStore(config) : null, rows[0]);
      // #2515: the type here is a STORED value, so a file whose recorded
      // content_type says image/* while its bytes are markup must not be
      // sniffed into HTML on the platform's own origin.
      res.set('Content-Type', rows[0].content_type || 'application/octet-stream');
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Cache-Control', 'public, max-age=31536000, immutable');
      res.send(data);
    } catch (err) {
      log.error('issue-images', 'Failed to serve issue screenshot', { id, err: err.message });
      res.status(500).end();
    }
  });

  return router;
}

module.exports = { issueImageRoutes };
