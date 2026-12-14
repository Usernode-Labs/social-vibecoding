'use strict';

const KINDS = new Set(['image', 'audio', 'video']);
const MAX_URL = 1000;
const MAX_CAPTION = 200;

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function parseId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function validHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const url = value.trim();
  if (!url || url.length > MAX_URL) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (err) {
    return false;
  }
}

function mount(app, pool) {
  const ready = pool.query(`
    CREATE TABLE IF NOT EXISTS media_posts (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      kind VARCHAR(16) NOT NULL,
      url VARCHAR(1000) NOT NULL,
      caption VARCHAR(200) NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS media_likes (
      post_id INTEGER NOT NULL REFERENCES media_posts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      PRIMARY KEY (post_id, user_id)
    );
  `).catch((err) => {
    console.error('starter table setup failed: ' + err.message);
    throw err;
  });

  function postView(row) {
    return {
      id: row.id,
      user_id: row.user_id,
      username: row.username,
      kind: row.kind,
      url: row.url,
      caption: row.caption,
      created_at: row.created_at,
      like_count: Number(row.like_count) || 0,
      liked: !!row.liked,
    };
  }

  app.get('/api/posts', async (req, res) => {
    try {
      await ready;
      const { rows } = await pool.query(
        `SELECT p.id, p.user_id, p.username, p.kind, p.url, p.caption, p.created_at,
                (SELECT COUNT(*)::int FROM media_likes l WHERE l.post_id = p.id) AS like_count,
                EXISTS (SELECT 1 FROM media_likes l WHERE l.post_id = p.id AND l.user_id = $1) AS liked
           FROM media_posts p
          ORDER BY p.created_at DESC, p.id DESC
          LIMIT 50`,
        [req.user.id]
      );
      res.json({ posts: rows.map(postView) });
    } catch (err) {
      res.status(500).json({ error: 'Could not load posts.' });
    }
  });

  app.post('/api/posts', async (req, res) => {
    try {
      const kind = req.body && req.body.kind;
      if (!KINDS.has(kind)) {
        return res.status(400).json({ error: 'Choose Photo, Audio or Video.' });
      }
      const url = req.body && typeof req.body.url === 'string' ? req.body.url.trim() : '';
      if (!validHttpUrl(url)) {
        return res.status(400).json({ error: 'Enter a public link starting with http:// or https://.' });
      }
      const caption = cleanText(req.body && req.body.caption);
      if (caption.length > MAX_CAPTION) {
        return res.status(400).json({ error: `Keep the caption to ${MAX_CAPTION} characters or fewer.` });
      }
      await ready;
      const { rows } = await pool.query(
        `INSERT INTO media_posts (user_id, username, kind, url, caption)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [req.user.id, req.user.username, kind, url, caption]
      );
      res.status(201).json({ post: postView(rows[0]) });
    } catch (err) {
      res.status(500).json({ error: 'Could not publish the post.' });
    }
  });

  app.post('/api/posts/:id/like', async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (!id) return res.status(404).json({ error: 'Post not found.' });
      await ready;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: found } = await client.query('SELECT id FROM media_posts WHERE id = $1 FOR UPDATE', [id]);
        if (!found.length) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Post not found.' });
        }
        const removed = await client.query(
          'DELETE FROM media_likes WHERE post_id = $1 AND user_id = $2',
          [id, req.user.id]
        );
        let liked;
        if (removed.rowCount > 0) {
          liked = false;
        } else {
          await client.query(
            `INSERT INTO media_likes (post_id, user_id)
             VALUES ($1, $2)
             ON CONFLICT (post_id, user_id) DO NOTHING`,
            [id, req.user.id]
          );
          liked = true;
        }
        const { rows: counted } = await client.query(
          'SELECT COUNT(*)::int AS n FROM media_likes WHERE post_id = $1',
          [id]
        );
        await client.query('COMMIT');
        res.json({ liked: liked, like_count: counted[0].n });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      res.status(500).json({ error: 'Could not update the like.' });
    }
  });
}

module.exports = { mount };
