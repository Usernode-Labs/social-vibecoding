// This app's API: a shared tier list. Anyone in the project adds things to
// rank, each person puts each one in a tier (or in Want to, below F, for one
// they have not got to yet), the group's tier list is where the average
// lands, and anyone can see who put each one where. One person's whole board
// is GET /api/people/:id. Each item's sheet carries comments anyone in the
// project can write, with @mentions resolved against the project's member
// list, a delete for the person who wrote one and a report for everyone
// else's. GET /api/presence says who has the list open right now: names kept
// in memory, never stored, and forgotten after a minute and a half without a
// look. server.js mounts it after the sign-in check: a write always has
// req.user ({ id, username }); a read may come from a guest with no account
// (req.guest, no req.user). Live updates (live-updates.js) are mounted
// before it, so every write here that succeeds tells the screens that are
// open.
//
// It came from Homeroom's ready-made tier list. Change it freely.

const IS_STAGING = process.env.USERNODE_ENV === 'staging';
const PLATFORM_API_BASE = process.env.USERNODE_PLATFORM_API_V1_URL || process.env.USERNODE_PLATFORM_API_URL;

const NAME_MAX = 60;
const ITEMS_SHOWN = 300;
const COMMENT_MAX = 500;
const COMMENTS_SHOWN = 200;
// Two different people reporting a comment hides it for everyone.
const HIDE_AFTER_REPORTS = 2;

// Kept in homeroom/state, which Homeroom gives the server and every copy of
// it shares (a module variable would be one copy's). Read when first needed,
// so a plain `node server.js` elsewhere still starts.
const state = () => require('homeroom/state');

// Who has the list open: an entry `present:<user id>` holding their name,
// which ends PRESENCE_WINDOW_MS after their last check-in. A screen checks in
// on the timer it already keeps (public/live-updates.js, a look a minute), so
// somebody gone from the window drops off within a look or two. At most this
// many names come back; `more` counts the rest.
const PRESENCE_WINDOW_MS = 90000;
const PRESENCE_NAMES = 50;

// The tiers, best first. Each is worth a score (S 5 down to F 0, in the
// query below), and an item's place on the group's list is the tier its
// average score is nearest, a tie going up: 4.5 is S, 4.4 is A.
const TIERS = ['S', 'A', 'B', 'C', 'D', 'F'];
// W is not a tier: Want to, the row below F (index.html says what to: go,
// hike, play). It is a person's one place for an item like a tier is, but
// worth no score, so no average, no "N people ranked it" and no "From N
// people's rankings" counts it.
const WANT = 'W';
const PLACES = [...TIERS, WANT];

const GONE = 'That one is not on the list any more.';

function tierOf(average) {
  return TIERS[Math.min(TIERS.length - 1, Math.max(0, Math.ceil(4.5 - average)))];
}

/** One line of text, whitespace tidied, cut to `max`. */
function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * A comment's words: line breaks kept, spaces and tabs within a line
 * collapsed, at most two blank lines in a row, cut to `max`. cleanText
 * flattens newlines, which a comment must keep.
 */
function cleanBody(value, max) {
  if (typeof value !== 'string') return '';
  const lines = value.replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim());
  const out = [];
  let blanks = 0;
  for (const line of lines) {
    if (!line) {
      blanks += 1;
      if (blanks > 2) continue;
    } else {
      blanks = 0;
    }
    out.push(line);
  }
  return out.join('\n').trim().slice(0, max);
}

function idParam(req) {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// A person's id may be one of the staging fakes' negative ids, so this is any
// non-zero integer rather than idParam's positive one.
function personParam(req) {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id !== 0 ? id : null;
}

function fail(res, err) {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on our side. Try again in a moment.' });
}

async function migrate(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tier_items (
      id SERIAL PRIMARY KEY,
      name VARCHAR(${NAME_MAX}) NOT NULL,
      created_by INTEGER NOT NULL,
      created_by_name VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // One of each: "Taco Place" and "taco place" are the same thing.
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS tier_items_name_idx ON tier_items (LOWER(name))');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tier_votes (
      item_id INTEGER NOT NULL REFERENCES tier_items(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      tier CHAR(1) NOT NULL CHECK (tier IN ('S', 'A', 'B', 'C', 'D', 'F', 'W')),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (item_id, user_id)
    )
  `);
  // Who put it there, by name, for "who ranked it what" (GET
  // /api/items/:id). Tiers set before the name was kept have none: they
  // get it from the items that person added, and from their next tier.
  await pool.query('ALTER TABLE tier_votes ADD COLUMN IF NOT EXISTS username VARCHAR(255)');
  await pool.query(`
    UPDATE tier_votes v SET username = i.created_by_name
      FROM tier_items i
     WHERE v.username IS NULL AND v.user_id = i.created_by
  `);

  // An item's comments, oldest first. Rows are only added or deleted, never
  // edited. `mentions` holds the handles of the project's members the writer
  // named, in the member list's own spelling. Keyed by user_id, so Homeroom's
  // default user-data sweep (usernode-user-data.js) erases them with the rest.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tier_comments (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES tier_items(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      body VARCHAR(500) NOT NULL,
      mentions TEXT[] NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS tier_comments_item_idx ON tier_comments (item_id, created_at, id)');
  // One report per person per comment. user_id is the reporter, so the
  // default sweep deletes a person's reports with their other rows.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tier_comment_reports (
      comment_id INTEGER NOT NULL REFERENCES tier_comments(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (comment_id, user_id)
    )
  `);

  // A staging preview starts with no rows, so seed a few obviously fake
  // ones for the checks in dapp.json to find: items, and tiers from three
  // fake people (negative ids, never a real account), two of whom want to
  // get to one nobody has ranked. Fixed ids and ON CONFLICT keep it
  // idempotent across rebuilds. Never runs in production.
  if (IS_STAGING) {
    await pool.query(`
      INSERT INTO tier_items (id, name, created_by, created_by_name)
      VALUES
        (900001, 'Staging demo one', 0, 'staging-demo-user'),
        (900002, 'Staging demo two', 0, 'staging-demo-user'),
        (900003, 'Staging demo three', 0, 'staging-demo-user'),
        (900004, 'Staging demo four', 0, 'staging-demo-user'),
        (900005, 'Staging demo five', 0, 'staging-demo-user')
      ON CONFLICT DO NOTHING
    `);
    await pool.query(`
      INSERT INTO tier_votes (item_id, user_id, username, tier)
      VALUES
        (900001, -1, 'staging-demo-ana', 'S'), (900001, -2, 'staging-demo-ben', 'S'), (900001, -3, 'staging-demo-cy', 'A'),
        (900002, -1, 'staging-demo-ana', 'A'), (900002, -2, 'staging-demo-ben', 'B'),
        (900003, -1, 'staging-demo-ana', 'B'), (900003, -2, 'staging-demo-ben', 'C'), (900003, -3, 'staging-demo-cy', 'B'),
        (900004, -1, 'staging-demo-ana', 'F'), (900004, -3, 'staging-demo-cy', 'D'),
        (900005, -1, 'staging-demo-ana', 'W'), (900005, -2, 'staging-demo-ben', 'W'),
        (900002, -3, 'staging-demo-cy', 'W')
      ON CONFLICT DO NOTHING
    `);
    // Two comments on the first item, so its sheet's Comments section has
    // something to show. One names the other fake person, as a mention.
    await pool.query(`
      INSERT INTO tier_comments (id, item_id, user_id, username, body, mentions, created_at)
      VALUES
        (900001, 900001, -1, 'staging-demo-ana',
         'Agree with @staging-demo-ben, this one is top of the list.',
         ARRAY['staging-demo-ben'], NOW() - INTERVAL '2 days'),
        (900002, 900001, -3, 'staging-demo-cy',
         'A close second for me.', ARRAY[]::TEXT[], NOW() - INTERVAL '1 day')
      ON CONFLICT DO NOTHING
    `);
  }
}

// The project's members, from the platform ("Members" in the platform
// conventions): what the @ list suggests, and what a comment's mentions are
// matched against. Asked with the viewer's own token, so only a member gets
// an answer; anyone else (an admin looking in, the platform's check runner)
// gets an empty list and the screen simply has no @ list. Cached for a
// minute per viewer, so the answer one member got is never shown to somebody
// the platform refuses.
const MEMBER_CACHE_MS = 60 * 1000;

async function memberList(req) {
  if (!req.user) return [];
  const token = req.query.token || req.headers['x-usernode-token'];
  if (!PLATFORM_API_BASE || !token) return [];
  const headers = { 'x-usernode-user-token': token };
  if (process.env.USERNODE_LLM_PROXY_TOKEN) headers['x-usernode-app-token'] = process.env.USERNODE_LLM_PROXY_TOKEN;
  try {
    // One list per viewer ('user'), kept through this app's own writes
    // ('keep'). A refusal or an empty answer is not kept.
    return await state().cached('members', { ttlMs: MEMBER_CACHE_MS, scope: 'user', onWrite: 'keep' }, async () => {
      const resp = await fetch(`${PLATFORM_API_BASE}/members?limit=200`, { headers });
      if (!resp.ok) throw Object.assign(new Error(`HTTP ${resp.status}`), { quiet: true });
      const body = await resp.json();
      const list = (body.members || [])
        .map((m) => ({ id: m.id, username: m.username }))
        .filter((m) => typeof m.username === 'string' && m.username);
      if (!list.length) throw Object.assign(new Error('no members'), { quiet: true });
      return list;
    });
  } catch (err) {
    if (!err.quiet) console.warn('members lookup failed: ' + err.message);
    return [];
  }
}

// Items with the group's tier, how many people ranked each and how many
// want to, and the viewer's own place ($1); the caller adds its WHERE,
// GROUP BY and ORDER. A W is worth no score, so AVG leaves it out.
const SUMMARY = `
  SELECT i.id, i.name, i.created_by, i.created_by_name,
         COUNT(v.user_id) FILTER (WHERE v.tier <> 'W')::int AS votes,
         COUNT(v.user_id) FILTER (WHERE v.tier = 'W')::int AS wants,
         AVG(CASE v.tier WHEN 'S' THEN 5 WHEN 'A' THEN 4 WHEN 'B' THEN 3
                         WHEN 'C' THEN 2 WHEN 'D' THEN 1 WHEN 'F' THEN 0 END)::float AS average,
         MAX(CASE WHEN v.user_id = $1 THEN v.tier END) AS yours
    FROM tier_items i
    LEFT JOIN tier_votes v ON v.item_id = i.id`;

function shape(r, me) {
  return {
    id: r.id,
    name: r.name,
    by: r.created_by_name,
    mine: r.created_by === me,
    votes: r.votes,
    wants: r.wants,
    average: r.votes ? Math.round(r.average * 100) / 100 : null,
    tier: r.votes ? tierOf(r.average) : null,
    yours: r.yours || null,
  };
}

function routes(app, pool) {
  // What the group would share with a Homeroom-wide tier list if it ever
  // votes to (usernode-rankings.js, off as it comes): counts, never who.
  require('./usernode-rankings').mount(app, pool);

  // Who else has the list open right now: the names of the other people seen
  // in the last ninety seconds, sorted, the viewer left out. A signed-in
  // screen is recorded and only reads; a guest only reads (req.guest, no
  // req.user) and is never listed. A GET, so it never makes the live-updates
  // hook refetch every open board; the one thing it tells screens about is a
  // new arrival, through notify(), and only then, so check-ins do not loop.
  // Real time, not req.now: a preview opened at a chosen moment still moves
  // through today.
  app.get('/api/presence', async (req, res) => {
    // Read the person out of req.user ONE guarded way, null for a guest, so
    // this read route never assumes somebody is signed in.
    const me = req.user ? req.user.id : null;
    const myName = req.user ? req.user.username : null;
    const mine = me === null ? null : `present:${me}`;
    let arrived = false;
    try {
      if (mine) {
        // An entry that ended (or never was) is somebody arriving.
        arrived = (await state().get(mine)) === undefined;
        await state().set(mine, myName, { ttlMs: PRESENCE_WINDOW_MS });
      }
      const here = (await state().list('present:'))
        .filter((e) => e.key !== mine)
        .map((e) => e.value)
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      res.json({ here: here.slice(0, PRESENCE_NAMES), more: Math.max(0, here.length - PRESENCE_NAMES) });
    } catch (err) {
      console.warn('presence failed: ' + err.message);
      res.json({ here: [], more: 0 });
    }
    if (arrived) require('./live-updates').notify();
  });

  // Every item, with the group's tier, how many people ranked it and how
  // many want to, and the viewer's own place. Oldest first, so the list
  // does not reshuffle under somebody who is sorting it.
  app.get('/api/items', async (req, res) => {
    try {
      const me = req.user ? req.user.id : null;
      const { rows } = await pool.query(
        `${SUMMARY}
          GROUP BY i.id
          ORDER BY i.created_at, i.id
          LIMIT $2`,
        [me, ITEMS_SHOWN]
      );
      const { rows: people } = await pool.query("SELECT COUNT(DISTINCT user_id)::int AS n FROM tier_votes WHERE tier <> 'W'");
      res.json({
        me: req.user ? { id: me, username: req.user.username } : null,
        tiers: TIERS,
        rankers: people[0].n,
        items: rows.map((r) => shape(r, me)),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  // One item, who put it in which tier and who wants to: what tapping it
  // shows. Best tier first, then by name. A tier from before names were
  // kept, whose person has not ranked anything since, has no name (null).
  app.get('/api/items/:id', async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: GONE });
    try {
      const me = req.user ? req.user.id : null;
      const { rows } = await pool.query(`${SUMMARY} WHERE i.id = $2 GROUP BY i.id`, [me, id]);
      if (!rows.length) return res.status(404).json({ error: GONE });
      const { rows: votes } = await pool.query(
        `SELECT user_id, username, tier FROM tier_votes WHERE item_id = $1
          ORDER BY POSITION(tier IN 'SABCDFW'), LOWER(username) NULLS LAST, user_id`,
        [id]
      );
      const person = (v) => ({ name: v.username || null, you: v.user_id === me });
      res.json({
        item: shape(rows[0], me),
        raters: votes.filter((v) => v.tier !== WANT).map((v) => ({ ...person(v), tier: v.tier })),
        wanters: votes.filter((v) => v.tier === WANT).map(person),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  // Everyone with at least one item on a board of their own, the viewer
  // first, then by name: the People row. `ranked` counts tiers, `wants`
  // counts Want to, which is a place but no ranking.
  app.get('/api/people', async (req, res) => {
    try {
      const me = req.user ? req.user.id : null;
      const { rows } = await pool.query(
        `SELECT user_id AS id, MAX(username) AS name,
                COUNT(*) FILTER (WHERE tier <> 'W')::int AS ranked,
                COUNT(*) FILTER (WHERE tier = 'W')::int AS wants
           FROM tier_votes
          GROUP BY user_id
          ORDER BY CASE WHEN user_id = $1 THEN 0 ELSE 1 END, LOWER(MAX(username)) NULLS LAST, user_id`,
        [me]
      );
      res.json({
        people: rows.map((r) => ({ id: r.id, name: r.name, you: r.id === me, ranked: r.ranked, wants: r.wants })),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  // One person's whole board: where they put each item, and their counts.
  // Reading only; nobody moves another person's items.
  app.get('/api/people/:id', async (req, res) => {
    const id = personParam(req);
    if (id === null) return res.status(404).json({ error: 'They have nothing on their board any more.' });
    try {
      const me = req.user ? req.user.id : null;
      const { rows } = await pool.query(
        `SELECT user_id AS id, MAX(username) AS name,
                COUNT(*) FILTER (WHERE tier <> 'W')::int AS ranked,
                COUNT(*) FILTER (WHERE tier = 'W')::int AS wants
           FROM tier_votes WHERE user_id = $1 GROUP BY user_id`,
        [id]
      );
      if (!rows.length) return res.status(404).json({ error: 'They have nothing on their board any more.' });
      const { rows: votes } = await pool.query('SELECT item_id, tier FROM tier_votes WHERE user_id = $1', [id]);
      const places = {};
      votes.forEach((v) => { places[v.item_id] = v.tier; });
      res.json({
        person: { id: rows[0].id, name: rows[0].name, you: rows[0].id === me, ranked: rows[0].ranked, wants: rows[0].wants },
        places,
      });
    } catch (err) {
      fail(res, err);
    }
  });

  // The project's members, for the comment field's @ list. Empty for a guest,
  // a non-member, or when the platform's member list is out of reach; the
  // screen then has no @ list, and comments still post without highlighting.
  app.get('/api/members', async (req, res) => {
    try {
      res.json({ members: await memberList(req) });
    } catch (err) {
      fail(res, err);
    }
  });

  // One item's comments, oldest first, leaving out the ones the viewer
  // reported and any that two different people have reported.
  app.get('/api/items/:id/comments', async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: GONE });
    try {
      const me = req.user ? req.user.id : null;
      const { rows: item } = await pool.query('SELECT 1 FROM tier_items WHERE id = $1', [id]);
      if (!item.length) return res.status(404).json({ error: GONE });
      const { rows } = await pool.query(
        `SELECT c.id, c.user_id, c.username, c.body, c.mentions, c.created_at
           FROM tier_comments c
          WHERE c.item_id = $1
            AND (SELECT COUNT(*) FROM tier_comment_reports r WHERE r.comment_id = c.id) < $2
            AND NOT EXISTS (
              SELECT 1 FROM tier_comment_reports r WHERE r.comment_id = c.id AND r.user_id = $3)
          ORDER BY c.created_at, c.id
          LIMIT $4`,
        [id, HIDE_AFTER_REPORTS, me, COMMENTS_SHOWN]
      );
      res.json({
        comments: rows.map((c) => ({
          id: c.id,
          name: c.username,
          you: c.user_id === me,
          body: c.body,
          mentions: c.mentions || [],
          at: c.created_at,
        })),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  // Anyone signed in can say something about an item. The @handles naming a
  // project member are kept, in the member list's own spelling.
  app.post('/api/items/:id/comments', async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: GONE });
    const body = cleanBody(req.body && req.body.body, COMMENT_MAX);
    if (!body) return res.status(400).json({ error: 'Type a comment first.' });
    try {
      const members = await memberList(req);
      const handles = new Map(members.map((m) => [m.username.toLowerCase(), m.username]));
      const mentions = [];
      const at = /@([A-Za-z0-9_.-]+)/g;
      let match;
      while ((match = at.exec(body))) {
        const own = handles.get(match[1].toLowerCase());
        if (own && !mentions.includes(own)) mentions.push(own);
      }
      const { rows } = await pool.query(
        `INSERT INTO tier_comments (item_id, user_id, username, body, mentions)
         SELECT id, $2, $3, $4, $5::text[] FROM tier_items WHERE id = $1
         RETURNING id`,
        [id, req.user.id, req.user.username, body, mentions]
      );
      if (!rows.length) return res.status(404).json({ error: GONE });
      res.status(201).json({ id: rows[0].id });
    } catch (err) {
      fail(res, err);
    }
  });

  // Only the person who wrote a comment can take it back.
  app.delete('/api/comments/:id', async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: 'That comment is not here any more.' });
    try {
      const { rowCount } = await pool.query(
        'DELETE FROM tier_comments WHERE id = $1 AND user_id = $2', [id, req.user.id]);
      if (!rowCount) {
        const { rows } = await pool.query('SELECT 1 FROM tier_comments WHERE id = $1', [id]);
        if (!rows.length) return res.status(404).json({ error: 'That comment is not here any more.' });
        return res.status(403).json({ error: 'Only the person who wrote it can delete it.' });
      }
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  // Someone else's comment can be reported, once per person; two different
  // people reporting it hide it for everyone. Your own is yours to delete.
  app.post('/api/comments/:id/report', async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: 'That comment is not here any more.' });
    try {
      const { rows } = await pool.query('SELECT user_id FROM tier_comments WHERE id = $1', [id]);
      if (!rows.length) return res.status(404).json({ error: 'That comment is not here any more.' });
      if (rows[0].user_id === req.user.id) {
        return res.status(400).json({ error: 'You can delete your own comment instead.' });
      }
      await pool.query(
        'INSERT INTO tier_comment_reports (comment_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [id, req.user.id]
      );
      res.status(202).json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  app.post('/api/items', async (req, res) => {
    const name = cleanText(req.body && req.body.name, NAME_MAX);
    if (!name) return res.status(400).json({ error: 'Type a name first.' });
    try {
      const { rows } = await pool.query(
        `INSERT INTO tier_items (name, created_by, created_by_name) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING id`,
        [name, req.user.id, req.user.username]
      );
      if (!rows.length) return res.status(409).json({ error: `"${name}" is already on the list.` });
      res.status(201).json({ id: rows[0].id });
    } catch (err) {
      fail(res, err);
    }
  });

  // Put an item in one of your tiers or in Want to (W), or take it out
  // again with tier null.
  app.put('/api/items/:id/tier', async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: GONE });
    const tier = req.body ? req.body.tier : undefined;
    if (tier !== null && !PLACES.includes(tier)) return res.status(400).json({ error: 'Pick S, A, B, C, D or F, or Want to.' });
    try {
      if (tier === null) {
        await pool.query('DELETE FROM tier_votes WHERE item_id = $1 AND user_id = $2', [id, req.user.id]);
        return res.json({ tier: null });
      }
      const { rows } = await pool.query(
        `INSERT INTO tier_votes (item_id, user_id, username, tier)
         SELECT id, $2, $4, $3 FROM tier_items WHERE id = $1
         ON CONFLICT (item_id, user_id) DO UPDATE SET tier = EXCLUDED.tier, username = EXCLUDED.username, updated_at = NOW()
         RETURNING tier`,
        [id, req.user.id, tier, req.user.username]
      );
      if (!rows.length) return res.status(404).json({ error: GONE });
      // Their name on every tier they set, so one set before names were
      // kept, or before they were renamed, says who they are now.
      await pool.query(
        'UPDATE tier_votes SET username = $2 WHERE user_id = $1 AND username IS DISTINCT FROM $2',
        [req.user.id, req.user.username]
      );
      res.json({ tier: rows[0].tier });
    } catch (err) {
      fail(res, err);
    }
  });

  // Whoever added an item can take it off the list, tiers and all.
  app.delete('/api/items/:id', async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: GONE });
    try {
      const { rowCount } = await pool.query(
        'DELETE FROM tier_items WHERE id = $1 AND created_by = $2', [id, req.user.id]);
      if (!rowCount) return res.status(403).json({ error: 'Only the person who added it can remove it.' });
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });
}

module.exports = { migrate, routes };
