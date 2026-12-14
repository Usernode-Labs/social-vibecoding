'use strict';

const MAX_SCORE = 100000;

function mount(app, pool) {
  const ready = pool.query(`
    CREATE TABLE IF NOT EXISTS game_scores (
      user_id INTEGER PRIMARY KEY,
      username VARCHAR(255) NOT NULL,
      best INTEGER NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `).catch((err) => {
    console.error('starter table setup failed: ' + err.message);
    throw err;
  });

  app.get('/api/scores', async (req, res) => {
    try {
      await ready;
      const { rows: top } = await pool.query(
        `SELECT username, best
           FROM game_scores
          ORDER BY best DESC, username ASC
          LIMIT 10`
      );
      const { rows: mine } = await pool.query(
        'SELECT best FROM game_scores WHERE user_id = $1',
        [req.user.id]
      );
      res.json({
        top: top.map((row) => ({ username: row.username, best: row.best })),
        best: mine.length ? mine[0].best : 0,
      });
    } catch (err) {
      res.status(500).json({ error: 'Could not load scores.' });
    }
  });

  app.post('/api/scores', async (req, res) => {
    try {
      const score = req.body ? req.body.score : undefined;
      if (typeof score !== 'number' || !Number.isInteger(score) || score < 0 || score > MAX_SCORE) {
        return res.status(400).json({ error: `Score must be a whole number from 0 to ${MAX_SCORE}.` });
      }
      await ready;
      const { rows } = await pool.query(
        `INSERT INTO game_scores (user_id, username, best, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id) DO UPDATE
           SET best = GREATEST(game_scores.best, EXCLUDED.best),
               username = EXCLUDED.username,
               updated_at = CASE
                 WHEN EXCLUDED.best > game_scores.best THEN NOW()
                 ELSE game_scores.updated_at
               END
         RETURNING best`,
        [req.user.id, req.user.username, score]
      );
      res.status(201).json({ best: rows[0].best });
    } catch (err) {
      res.status(500).json({ error: 'Could not save the score.' });
    }
  });
}

module.exports = { mount };
