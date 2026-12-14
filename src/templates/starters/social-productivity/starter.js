'use strict';

const MAX_TITLE = 120;
const MAX_NOTE = 280;

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function parseId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function mount(app, pool) {
  const ready = pool.query(`
    CREATE TABLE IF NOT EXISTS goals (
      id SERIAL PRIMARY KEY,
      title VARCHAR(120) NOT NULL,
      created_by INTEGER NOT NULL,
      created_by_name VARCHAR(255) NOT NULL,
      claimed_by INTEGER,
      claimed_by_name VARCHAR(255),
      progress INTEGER NOT NULL DEFAULT 0,
      status VARCHAR(16) NOT NULL DEFAULT 'open',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS goal_checkins (
      id SERIAL PRIMARY KEY,
      goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      note VARCHAR(280) NOT NULL,
      progress INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `).catch((err) => {
    console.error('starter table setup failed: ' + err.message);
    throw err;
  });

  function goalView(row, checkin) {
    return {
      id: row.id,
      title: row.title,
      created_by: row.created_by,
      created_by_name: row.created_by_name,
      claimed_by: row.claimed_by,
      claimed_by_name: row.claimed_by_name,
      progress: row.progress,
      status: row.status,
      created_at: row.created_at,
      latest_checkin: checkin,
    };
  }

  function checkinOf(row) {
    return row.checkin_note == null ? null : {
      note: row.checkin_note,
      progress: row.checkin_progress,
      username: row.checkin_username,
      created_at: row.checkin_created_at,
    };
  }

  async function loadGoal(id) {
    const { rows } = await pool.query(
      `SELECT g.*,
              c.note AS checkin_note, c.progress AS checkin_progress,
              c.username AS checkin_username, c.created_at AS checkin_created_at
         FROM goals g
         LEFT JOIN LATERAL (
           SELECT note, progress, username, created_at
             FROM goal_checkins
            WHERE goal_id = g.id
            ORDER BY created_at DESC, id DESC
            LIMIT 1
         ) c ON TRUE
        WHERE g.id = $1`,
      [id]
    );
    if (!rows.length) return null;
    return goalView(rows[0], checkinOf(rows[0]));
  }

  app.get('/api/goals', async (req, res) => {
    try {
      await ready;
      const { rows } = await pool.query(
        `SELECT g.*,
                c.note AS checkin_note, c.progress AS checkin_progress,
                c.username AS checkin_username, c.created_at AS checkin_created_at
           FROM goals g
           LEFT JOIN LATERAL (
             SELECT note, progress, username, created_at
               FROM goal_checkins
              WHERE goal_id = g.id
              ORDER BY created_at DESC, id DESC
              LIMIT 1
           ) c ON TRUE
          ORDER BY g.created_at DESC, g.id DESC`
      );
      res.json({
        goals: rows.map((row) => goalView(row, checkinOf(row))),
        me: { id: req.user.id, username: req.user.username },
      });
    } catch (err) {
      res.status(500).json({ error: 'Could not load goals.' });
    }
  });

  app.post('/api/goals', async (req, res) => {
    try {
      const title = cleanText(req.body && req.body.title);
      if (!title) return res.status(400).json({ error: 'Give the goal a title.' });
      if (title.length > MAX_TITLE) {
        return res.status(400).json({ error: `Keep the title to ${MAX_TITLE} characters or fewer.` });
      }
      await ready;
      const { rows } = await pool.query(
        `INSERT INTO goals (title, created_by, created_by_name)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [title, req.user.id, req.user.username]
      );
      res.status(201).json({ goal: goalView(rows[0], null) });
    } catch (err) {
      res.status(500).json({ error: 'Could not add the goal.' });
    }
  });

  app.post('/api/goals/:id/claim', async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (!id) return res.status(404).json({ error: 'Goal not found.' });
      await ready;
      const { rows } = await pool.query(
        `UPDATE goals
            SET claimed_by = $1, claimed_by_name = $2, status = 'doing'
          WHERE id = $3 AND claimed_by IS NULL AND status = 'open'
          RETURNING *`,
        [req.user.id, req.user.username, id]
      );
      if (rows.length) return res.json({ goal: goalView(rows[0], null) });
      const { rows: existing } = await pool.query('SELECT id FROM goals WHERE id = $1', [id]);
      if (!existing.length) return res.status(404).json({ error: 'Goal not found.' });
      return res.status(409).json({ error: 'Someone already claimed this goal.' });
    } catch (err) {
      res.status(500).json({ error: 'Could not claim the goal.' });
    }
  });

  app.post('/api/goals/:id/checkins', async (req, res) => {
    try {
      const id = parseId(req.params.id);
      if (!id) return res.status(404).json({ error: 'Goal not found.' });
      const note = cleanText(req.body && req.body.note);
      const progress = req.body ? req.body.progress : null;
      if (!note) return res.status(400).json({ error: 'Add a short note.' });
      if (note.length > MAX_NOTE) {
        return res.status(400).json({ error: `Keep the note to ${MAX_NOTE} characters or fewer.` });
      }
      if (typeof progress !== 'number' || !Number.isInteger(progress) || progress < 0 || progress > 100) {
        return res.status(400).json({ error: 'Progress must be a whole number from 0 to 100.' });
      }
      await ready;
      const { rows: existing } = await pool.query('SELECT id, claimed_by FROM goals WHERE id = $1', [id]);
      if (!existing.length) return res.status(404).json({ error: 'Goal not found.' });
      if (existing[0].claimed_by !== req.user.id) {
        return res.status(403).json({ error: 'Only the person who claimed this goal can check in.' });
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO goal_checkins (goal_id, user_id, username, note, progress)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, req.user.id, req.user.username, note, progress]
        );
        await client.query(
          `UPDATE goals
              SET progress = $1, status = $2
            WHERE id = $3`,
          [progress, progress >= 100 ? 'done' : 'doing', id]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      res.status(201).json({ goal: await loadGoal(id) });
    } catch (err) {
      res.status(500).json({ error: 'Could not save the check-in.' });
    }
  });
}

module.exports = { mount };
