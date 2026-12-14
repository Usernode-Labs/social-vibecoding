'use strict';

/**
 * The starting points a new project can be created from (request #3521).
 *
 * `empty` is today's scaffold, unchanged: services/template.js builds it from
 * its own shared text. Every other entry carries a working starter screen, one
 * table and a small API, so a new project opens on something people can use
 * and then rebuild with their group. Nothing is seeded: a template project
 * starts on its honest empty state.
 *
 * The ids, titles and captions here are the SERVER's copy of the list the
 * create dialog draws (frontend/src/features/dialogs/create-app.tsx mirrors
 * them; tests/app-templates.test.js keeps the two equal). The server is
 * authoritative for validation (services/create-options.js), and `apps.template`
 * remembers the choice so a Retry keeps the same starter.
 *
 * Each starter's `routes` is Express code placed between the shared server's
 * auth middleware and its static-file handler; `tables` is the CREATE TABLE
 * SQL its `start()` runs. Identity always comes from the verified token
 * (`req.user`); no request body can claim another username. Pages write what
 * people typed with `textContent`, never as markup.
 */

const TEMPLATES = [
  {
    id: 'empty',
    title: 'Empty',
    caption: 'The example screen, with sign-in and a database ready. Build anything.',
  },
  {
    id: 'social-productivity',
    title: 'Social productivity',
    caption: 'A shared task list. Add today\'s tasks and tick them off together.',
  },
  {
    id: 'multimedia-social',
    title: 'Multimedia social',
    caption: 'A photo feed. Share a picture with a caption and see what others posted.',
  },
  {
    id: 'game-2d',
    title: '2D game',
    caption: 'A quick canvas game with a best-score list.',
  },
  {
    id: 'game-3d',
    title: '3D game',
    caption: 'A first-person arena you move around in, with a best-score list.',
  },
];

const DEFAULT_TEMPLATE = 'empty';

function isTemplate(id) {
  return TEMPLATES.some((t) => t.id === id);
}

const NOTICE = `    <!-- usernode-starter-notice@1 — starter-template messaging. When building
         the real feature, replace this screen and delete this block, both
         sentinel comments included. -->
    <p class="text-center text-xs text-zinc-600">Starter template: replace this screen when your group builds its own.</p>
    <!-- /usernode-starter-notice@1 -->`;

// ── Social productivity: a shared task list ─────────────────────────────

const TASKS_TABLE = `CREATE TABLE IF NOT EXISTS tasks (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      title VARCHAR(200) NOT NULL,
      done BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;

const TASKS_ROUTES = `
// Today's tasks: undone first, newest first (request #3521).
app.get('/api/tasks', async (req, res) => {
  try {
    const { rows } = await pool.query(\`
      SELECT id, username, title, done
      FROM tasks
      ORDER BY done ASC, created_at DESC
      LIMIT 100
    \`);
    res.json({ tasks: rows, me: req.user.username });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Who added a task is the verified token's user, never the body's.
app.post('/api/tasks', async (req, res) => {
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  if (!title || title.length > 200) {
    return res.status(400).json({ error: 'Give the task a title of up to 200 characters.' });
  }
  try {
    const { rows } = await pool.query(\`
      INSERT INTO tasks (user_id, username, title) VALUES ($1, $2, $3)
      RETURNING id, username, title, done
    \`, [req.user.id, req.user.username, title]);
    res.status(201).json({ task: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Tick a task off (or back on). A task belongs to the shared list.
app.post('/api/tasks/:id/done', async (req, res) => {
  const done = req.body.done === true;
  try {
    const { rows } = await pool.query(\`
      UPDATE tasks SET done = $1 WHERE id = $2
      RETURNING id, username, title, done
    \`, [done, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'No such task.' });
    res.json({ task: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
`;

const TASKS_BODY = `  <main class="max-w-md mx-auto px-4 py-10 flex flex-col gap-6">
    <div class="flex items-baseline justify-between gap-2">
      <h1 class="text-2xl font-bold">Today</h1>
      <span id="me" class="text-sm text-zinc-400"></span>
    </div>

    <section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
      <label for="task-title" class="block text-sm font-medium text-zinc-400 mb-2">Add a task</label>
      <div class="flex gap-2">
        <input id="task-title" maxlength="200" autocomplete="off" placeholder="What needs doing?" class="flex-1 min-w-0 rounded-lg bg-zinc-800 text-zinc-100 placeholder-zinc-500 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500">
        <button id="task-add" type="button" class="rounded-full bg-violet-600 hover:bg-violet-500 px-5 py-2 text-sm font-semibold text-white">Add</button>
      </div>
      <p id="task-error" class="mt-2 text-sm text-red-400 hidden" role="alert"></p>
    </section>

    <section>
      <h2 class="text-sm font-medium text-zinc-500 mb-2 px-1">Tasks</h2>
      <div id="tasks" class="rounded-xl border border-zinc-800 bg-zinc-900/60 divide-y divide-zinc-800"></div>
    </section>

${NOTICE}
  </main>`;

const TASKS_SCRIPT = `  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      var token = params.get('token') || '';
      var headers = token ? { 'x-usernode-token': token } : {};
      var tasks = [];

      function el(id) { return document.getElementById(id); }
      function showError(text) {
        var box = el('task-error');
        box.textContent = text || '';
        box.classList.toggle('hidden', !text);
      }

      function render() {
        var box = el('tasks');
        box.textContent = '';
        if (!tasks.length) {
          var empty = document.createElement('p');
          empty.className = 'p-4 text-center text-sm text-zinc-500';
          empty.textContent = 'Nothing for today yet. Add the first task.';
          box.appendChild(empty);
          return;
        }
        tasks.forEach(function (task) {
          var row = document.createElement('div');
          row.className = 'flex items-center gap-3 p-3';
          var check = document.createElement('input');
          check.type = 'checkbox';
          check.checked = task.done;
          check.className = 'w-5 h-5 shrink-0 accent-violet-600';
          check.setAttribute('aria-label', 'Done: ' + task.title);
          check.addEventListener('change', function () { setDone(task.id, check.checked); });
          var title = document.createElement('span');
          title.className = 'min-w-0 flex-1 text-sm ' + (task.done ? 'line-through text-zinc-500' : 'text-zinc-100');
          title.textContent = task.title;
          var who = document.createElement('span');
          who.className = 'shrink-0 text-xs text-zinc-500';
          who.textContent = '@' + task.username;
          row.appendChild(check);
          row.appendChild(title);
          row.appendChild(who);
          box.appendChild(row);
        });
      }

      function load() {
        fetch('/api/tasks', { headers: headers }).then(function (res) {
          if (!res.ok) throw new Error('Could not load the tasks.');
          return res.json();
        }).then(function (data) {
          tasks = data.tasks || [];
          el('me').textContent = data.me ? '@' + data.me : '';
          render();
        }).catch(function (err) { showError(err.message); });
      }

      function add() {
        var input = el('task-title');
        var title = input.value.trim();
        if (!title) return;
        fetch('/api/tasks', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
          body: JSON.stringify({ title: title }),
        }).then(function (res) {
          if (!res.ok) {
            return res.json().then(function (d) { throw new Error(d.error || 'Could not add the task.'); });
          }
          return res.json();
        }).then(function (data) {
          input.value = '';
          showError('');
          tasks.unshift(data.task);
          render();
        }).catch(function (err) { showError(err.message); });
      }

      function setDone(id, done) {
        fetch('/api/tasks/' + encodeURIComponent(id) + '/done', {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
          body: JSON.stringify({ done: done }),
        }).then(function (res) {
          if (!res.ok) throw new Error('Could not update the task.');
          return res.json();
        }).then(load).catch(function (err) { showError(err.message); });
      }

      el('task-add').addEventListener('click', add);
      el('task-title').addEventListener('keydown', function (e) { if (e.key === 'Enter') add(); });
      load();
    })();
  </script>`;

// ── Multimedia social: a photo feed ─────────────────────────────────────

const POSTS_TABLE = `CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      caption VARCHAR(280),
      media_url TEXT NOT NULL,
      media_id VARCHAR(64),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;

const POSTS_ROUTES = `
// The feed: newest first, with whether each post is yours to remove.
app.get('/api/posts', async (req, res) => {
  try {
    const { rows } = await pool.query(\`
      SELECT id, username, caption, media_url, media_id,
             (user_id = $1) AS mine
      FROM posts
      ORDER BY created_at DESC, id DESC
      LIMIT 50
    \`, [req.user.id]);
    res.json({ posts: rows, me: req.user.username });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A post is an image already stored through the platform's file storage.
// Only http(s) URLs are accepted, so a stored value can never become a
// javascript: image source.
app.post('/api/posts', async (req, res) => {
  const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
  const mediaUrl = typeof req.body.mediaUrl === 'string' ? req.body.mediaUrl.trim() : '';
  const mediaId = typeof req.body.mediaId === 'string' ? req.body.mediaId.trim() : null;
  if (caption.length > 280) {
    return res.status(400).json({ error: 'Keep the caption to 280 characters or fewer.' });
  }
  if (!mediaUrl || mediaUrl.length > 2048 || !/^https?:\\/\\//i.test(mediaUrl)) {
    return res.status(400).json({ error: 'Share an image from the Homeroom app first.' });
  }
  if (mediaId && mediaId.length > 64) {
    return res.status(400).json({ error: 'That image reference is too long.' });
  }
  try {
    const { rows } = await pool.query(\`
      INSERT INTO posts (user_id, username, caption, media_url, media_id)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, username, caption, media_url, media_id, TRUE AS mine
    \`, [req.user.id, req.user.username, caption || null, mediaUrl, mediaId]);
    res.status(201).json({ post: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Remove your own post, and only your own.
app.delete('/api/posts/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(\`
      DELETE FROM posts WHERE id = $1 AND user_id = $2
      RETURNING media_id
    \`, [req.params.id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'No such post of yours.' });
    res.json({ ok: true, mediaId: rows[0].media_id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
`;

const POSTS_BODY = `  <main class="max-w-md mx-auto px-4 py-10 flex flex-col gap-5">
    <div class="flex items-baseline justify-between gap-2">
      <h1 class="text-2xl font-bold">Feed</h1>
      <span id="me" class="text-sm text-zinc-400"></span>
    </div>

    <section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
      <p class="text-sm font-medium text-zinc-400 mb-2">Share a photo</p>
      <input id="post-file" type="file" accept="image/*" class="hidden">
      <div class="flex gap-2 items-center">
        <button id="post-choose" type="button" class="shrink-0 rounded-full bg-violet-600 hover:bg-violet-500 px-4 py-2 text-sm font-semibold text-white">Choose a photo</button>
        <input id="post-caption" maxlength="280" autocomplete="off" placeholder="Say something about it (optional)" class="flex-1 min-w-0 rounded-lg bg-zinc-800 text-zinc-100 placeholder-zinc-500 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500">
      </div>
      <img id="post-preview" alt="Preview of your photo" class="hidden mt-3 max-h-60 w-full rounded-lg object-cover">
      <p id="post-note" class="mt-2 text-xs text-zinc-500"></p>
      <p id="post-error" class="mt-2 text-sm text-red-400 hidden" role="alert"></p>
      <div class="mt-3 flex justify-end">
        <button id="post-submit" type="button" disabled class="rounded-full bg-violet-600 hover:bg-violet-500 disabled:opacity-50 disabled:cursor-not-allowed px-5 py-2 text-sm font-semibold text-white">Post</button>
      </div>
    </section>

    <div id="posts" class="space-y-3"></div>

${NOTICE}
  </main>`;

const POSTS_SCRIPT = `  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      var token = params.get('token') || '';
      var headers = token ? { 'x-usernode-token': token } : {};
      var picked = null;
      var previewUrl = '';
      var storage = !!(window.usernode && typeof window.usernode.uploadFile === 'function');

      function el(id) { return document.getElementById(id); }
      function showError(text) {
        var box = el('post-error');
        box.textContent = text || '';
        box.classList.toggle('hidden', !text);
      }
      function setBusy(busy) {
        var button = el('post-submit');
        button.disabled = busy || !storage || !picked;
        button.textContent = busy ? 'Posting…' : 'Post';
      }

      function render(posts, me) {
        el('me').textContent = me ? '@' + me : '';
        var box = el('posts');
        box.textContent = '';
        if (!posts.length) {
          var empty = document.createElement('p');
          empty.className = 'text-center text-sm text-zinc-500 py-4';
          empty.textContent = 'No photos yet. Share the first one.';
          box.appendChild(empty);
          return;
        }
        posts.forEach(function (post) {
          var card = document.createElement('article');
          card.className = 'rounded-xl border border-zinc-800 bg-zinc-900/60 overflow-hidden';
          var img = document.createElement('img');
          img.src = post.media_url;
          img.alt = post.caption || 'Photo shared on the feed';
          img.className = 'w-full max-h-96 object-cover bg-zinc-800';
          card.appendChild(img);
          var body = document.createElement('div');
          body.className = 'p-4';
          if (post.caption) {
            var caption = document.createElement('p');
            caption.className = 'text-sm text-zinc-100 whitespace-pre-line';
            caption.textContent = post.caption;
            body.appendChild(caption);
          }
          var foot = document.createElement('div');
          foot.className = 'mt-2 flex items-center justify-between gap-2';
          var who = document.createElement('span');
          who.className = 'text-xs text-zinc-500';
          who.textContent = '@' + post.username;
          foot.appendChild(who);
          if (post.mine) {
            var remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'text-xs font-medium text-zinc-400 hover:text-red-400';
            remove.textContent = 'Remove';
            remove.addEventListener('click', function () { removePost(post); });
            foot.appendChild(remove);
          }
          body.appendChild(foot);
          card.appendChild(body);
          box.appendChild(card);
        });
      }

      function load() {
        fetch('/api/posts', { headers: headers }).then(function (res) {
          if (!res.ok) throw new Error('Could not load the feed.');
          return res.json();
        }).then(function (data) {
          render(data.posts || [], data.me || '');
        }).catch(function (err) { showError(err.message); });
      }

      function choose() {
        if (!storage) {
          showError('Photos need the Homeroom app.');
          return;
        }
        el('post-file').click();
      }

      el('post-file').addEventListener('change', function () {
        var file = el('post-file').files[0];
        if (!file) return;
        picked = file;
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = URL.createObjectURL(file);
        var preview = el('post-preview');
        preview.src = previewUrl;
        preview.classList.remove('hidden');
        el('post-note').textContent = '';
        showError('');
        setBusy(false);
      });

      function post() {
        if (!picked || !storage) return;
        setBusy(true);
        showError('');
        window.usernode.uploadFile(picked, { visibility: 'public' }).then(function (stored) {
          return fetch('/api/posts', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
            body: JSON.stringify({
              caption: el('post-caption').value.trim(),
              mediaUrl: stored.url,
              mediaId: stored.id || undefined,
            }),
          });
        }).then(function (res) {
          if (!res.ok) {
            return res.json().then(function (d) { throw new Error(d.error || 'Could not post the photo.'); });
          }
          return res.json();
        }).then(function () {
          picked = null;
          el('post-file').value = '';
          el('post-caption').value = '';
          el('post-preview').classList.add('hidden');
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          previewUrl = '';
          load();
        }).catch(function (err) {
          showError(err.message || 'Could not post the photo.');
        }).then(function () { setBusy(false); });
      }

      function removePost(item) {
        fetch('/api/posts/' + encodeURIComponent(item.id), { method: 'DELETE', headers: headers }).then(function (res) {
          if (!res.ok) throw new Error('Could not remove the post.');
          return res.json();
        }).then(function (data) {
          if (data.mediaId && window.usernode && typeof window.usernode.deleteFile === 'function') {
            window.usernode.deleteFile(data.mediaId).catch(function () {});
          }
          load();
        }).catch(function (err) { showError(err.message); });
      }

      el('post-choose').addEventListener('click', choose);
      el('post-submit').addEventListener('click', post);

      if (!storage) {
        el('post-choose').disabled = true;
        el('post-choose').classList.add('opacity-50', 'cursor-not-allowed');
        el('post-note').textContent = 'Photos need the Homeroom app.';
      } else {
        el('post-note').textContent = 'Images only, up to 5 MB.';
      }
      load();
    })();
  </script>`;

// ── The games: one best score per person ────────────────────────────────

const SCORES_TABLE = `CREATE TABLE IF NOT EXISTS scores (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL UNIQUE,
      username VARCHAR(255) NOT NULL,
      score INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`;

const SCORES_ROUTES = `
// Best runs: the top ten, with whether each is yours.
app.get('/api/scores', async (req, res) => {
  try {
    const { rows } = await pool.query(\`
      SELECT username, score, (user_id = $1) AS mine
      FROM scores
      ORDER BY score DESC, updated_at ASC
      LIMIT 10
    \`, [req.user.id]);
    res.json({ scores: rows, me: req.user.username });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One best score per person: a lower new score leaves the stored one alone.
app.post('/api/scores', async (req, res) => {
  const score = req.body.score;
  if (!Number.isInteger(score) || score < 0 || score > 100000) {
    return res.status(400).json({ error: 'A score is a whole number from 0 to 100000.' });
  }
  try {
    const { rows } = await pool.query(\`
      INSERT INTO scores (user_id, username, score) VALUES ($1, $2, $3)
      ON CONFLICT (user_id) DO UPDATE SET
        username = EXCLUDED.username,
        score = GREATEST(scores.score, EXCLUDED.score),
        updated_at = CASE WHEN EXCLUDED.score > scores.score THEN NOW() ELSE scores.updated_at END
      RETURNING username, score
    \`, [req.user.id, req.user.username, score]);
    res.status(201).json({ score: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
`;

const SCORES_HELPERS = `    function showError(text) {
      var box = document.getElementById('game-error');
      box.textContent = text || '';
      box.classList.toggle('hidden', !text);
    }

    function postScore(n) {
      fetch('/api/scores', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
        body: JSON.stringify({ score: n }),
      }).then(function (res) {
        if (!res.ok) throw new Error('Could not save the score.');
        return res.json();
      }).then(loadScores).catch(function (err) { showError(err.message); });
    }

    function loadScores() {
      fetch('/api/scores', { headers: headers }).then(function (res) {
        if (!res.ok) throw new Error('Could not load the best runs.');
        return res.json();
      }).then(function (data) {
        var me = document.getElementById('me');
        if (me) me.textContent = data.me ? '@' + data.me : '';
        var box = document.getElementById('scores');
        box.textContent = '';
        var rows = data.scores || [];
        if (!rows.length) {
          var empty = document.createElement('p');
          empty.className = 'p-4 text-center text-sm text-zinc-500';
          empty.textContent = 'No runs yet. Be the first.';
          box.appendChild(empty);
          return;
        }
        rows.forEach(function (row, i) {
          var line = document.createElement('div');
          line.className = 'flex items-center justify-between gap-3 px-3 py-2 text-sm ' +
            (i === 0 ? 'text-violet-300' : 'text-zinc-300');
          var who = document.createElement('span');
          who.className = 'min-w-0 truncate';
          who.textContent = (i + 1) + '. @' + row.username + (row.mine ? ' (you)' : '');
          var value = document.createElement('span');
          value.className = 'font-mono shrink-0';
          value.textContent = String(row.score);
          line.appendChild(who);
          line.appendChild(value);
          box.appendChild(line);
        });
      }).catch(function (err) { showError(err.message); });
    }`;

const SCORES_HEAD = `  <main class="max-w-md mx-auto px-4 py-10 flex flex-col gap-5">
    <div class="flex items-baseline justify-between gap-2">
      <h1 class="text-2xl font-bold">STAR_RUN_TITLE</h1>
      <span id="me" class="text-sm text-zinc-400"></span>
    </div>`;

const SCORES_FOOT = `    <section>
      <h2 class="text-sm font-medium text-zinc-500 mb-2 px-1">Best runs</h2>
      <div id="scores" class="rounded-xl border border-zinc-800 bg-zinc-900/60 divide-y divide-zinc-800"></div>
    </section>

    <p id="game-error" class="text-sm text-red-400 hidden" role="alert"></p>

${NOTICE}
  </main>`;

// 2D game: a canvas playfield.
const GAME2D_BODY = `${SCORES_HEAD.replace('STAR_RUN_TITLE', 'Star run')}
    <section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
      <div class="flex items-center justify-between gap-2 mb-2 px-1">
        <span id="game-score" class="text-sm text-zinc-300">Score 0</span>
        <span id="game-time" class="text-xs text-zinc-500">Arrow keys or pointer</span>
      </div>
      <canvas id="game-canvas" width="360" height="440" class="w-full rounded-lg bg-zinc-950 border border-zinc-800 touch-none select-none"></canvas>
      <div id="game-over" class="hidden mt-3 rounded-lg border border-zinc-800 bg-zinc-950 p-4 text-center">
        <p id="game-over-text" class="text-sm text-zinc-300"></p>
        <button id="play-again" type="button" class="mt-3 rounded-full bg-violet-600 hover:bg-violet-500 px-5 py-2 text-sm font-semibold text-white">Play again</button>
      </div>
    </section>

${SCORES_FOOT}`;

const GAME2D_SCRIPT = `  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      var token = params.get('token') || '';
      var headers = token ? { 'x-usernode-token': token } : {};
      var canvas = document.getElementById('game-canvas');
      var ctx = canvas.getContext('2d');
      var W = canvas.width, H = canvas.height;
      var shipX = W / 2;
      var stars = [], rocks = [];
      var score = 0, running = false, last = 0, starIn = 0, rockIn = 0, frame = 0;
      var keys = {};

${SCORES_HELPERS}

      function randomX(pad) { return pad + Math.random() * (W - pad * 2); }
      function clearOverlay() {
        document.getElementById('game-over').classList.add('hidden');
      }
      function showScore() {
        document.getElementById('game-score').textContent = 'Score ' + score;
      }

      function start() {
        stars = []; rocks = []; score = 0; shipX = W / 2;
        last = 0; starIn = 300; rockIn = 900; running = true;
        clearOverlay();
        showScore();
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(loop);
      }

      function loop(ts) {
        if (!running) return;
        var dt = last ? Math.min(50, ts - last) : 16;
        last = ts;

        var dir = 0;
        if (keys.ArrowLeft || keys.a) dir -= 1;
        if (keys.ArrowRight || keys.d) dir += 1;
        shipX = Math.max(16, Math.min(W - 16, shipX + dir * dt * 0.28));

        starIn -= dt;
        rockIn -= dt;
        if (starIn <= 0) { stars.push({ x: randomX(14), y: -10 }); starIn = 650; }
        if (rockIn <= 0) { rocks.push({ x: randomX(16), y: -12, r: 9 }); rockIn = 1100 + Math.random() * 600; }

        stars.forEach(function (s) { s.y += dt * 0.16; });
        rocks.forEach(function (r) { r.y += dt * 0.2; });

        stars = stars.filter(function (s) {
          if (s.y > H - 34 && Math.abs(s.x - shipX) < 18) { score += 1; showScore(); return false; }
          return s.y < H + 12;
        });
        for (var i = 0; i < rocks.length; i += 1) {
          var r = rocks[i];
          if (r.y > H - 40 && Math.abs(r.x - shipX) < 20) { end(); return; }
        }
        rocks = rocks.filter(function (r) { return r.y < H + 16; });

        draw();
        frame = requestAnimationFrame(loop);
      }

      function draw() {
        ctx.clearRect(0, 0, W, H);
        // Stars.
        stars.forEach(function (s) {
          ctx.fillStyle = '#fbbf24';
          ctx.beginPath();
          ctx.arc(s.x, s.y, 6, 0, Math.PI * 2);
          ctx.fill();
        });
        // Rocks.
        rocks.forEach(function (r) {
          ctx.fillStyle = '#71717a';
          ctx.beginPath();
          ctx.arc(r.x, r.y, r.r, 0, Math.PI * 2);
          ctx.fill();
        });
        // The ship.
        ctx.fillStyle = '#8b5cf6';
        ctx.beginPath();
        ctx.moveTo(shipX, H - 52);
        ctx.lineTo(shipX - 16, H - 24);
        ctx.lineTo(shipX + 16, H - 24);
        ctx.closePath();
        ctx.fill();
      }

      function end() {
        running = false;
        cancelAnimationFrame(frame);
        document.getElementById('game-over-text').textContent = 'Run over. You collected ' + score + ' star' + (score === 1 ? '' : 's') + '.';
        document.getElementById('game-over').classList.remove('hidden');
        postScore(score);
      }

      document.addEventListener('keydown', function (e) {
        if (e.key in keys || /^Arrow(Left|Right)$/.test(e.key)) {
          keys[e.key] = true;
          if (e.key.indexOf('Arrow') === 0) e.preventDefault();
        }
      });
      document.addEventListener('keyup', function (e) { keys[e.key] = false; });
      canvas.addEventListener('pointermove', function (e) {
        var rect = canvas.getBoundingClientRect();
        if (!rect.width) return;
        shipX = Math.max(16, Math.min(W - 16, ((e.clientX - rect.left) / rect.width) * W));
      });

      document.getElementById('play-again').addEventListener('click', start);
      loadScores();
      start();
    })();
  </script>`;

// 3D game: a first-person WebGL arena.
const GAME3D_BODY = `${SCORES_HEAD.replace('STAR_RUN_TITLE', 'Orb arena')}
    <section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
      <div class="flex items-center justify-between gap-2 mb-2 px-1">
        <span id="game-score" class="text-sm text-zinc-300">Score 0</span>
        <span id="game-time" class="text-xs text-zinc-500">WASD or arrow keys</span>
      </div>
      <canvas id="game-canvas" width="360" height="440" class="w-full rounded-lg bg-zinc-950 border border-zinc-800 touch-none select-none"></canvas>
      <p id="game-fallback" class="hidden rounded-lg border border-zinc-800 bg-zinc-950 p-6 text-center text-sm text-zinc-400">This browser cannot show 3D. Try another browser.</p>
      <div id="game-over" class="hidden mt-3 rounded-lg border border-zinc-800 bg-zinc-950 p-4 text-center">
        <p id="game-over-text" class="text-sm text-zinc-300"></p>
        <button id="play-again" type="button" class="mt-3 rounded-full bg-violet-600 hover:bg-violet-500 px-5 py-2 text-sm font-semibold text-white">Play again</button>
      </div>
    </section>

${SCORES_FOOT}`;

const GAME3D_SCRIPT = `  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      var token = params.get('token') || '';
      var headers = token ? { 'x-usernode-token': token } : {};
      var canvas = document.getElementById('game-canvas');
      var gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');

${SCORES_HELPERS}

      if (!gl) {
        canvas.classList.add('hidden');
        document.getElementById('game-fallback').classList.remove('hidden');
        loadScores();
        return;
      }

      function compile(type, source) {
        var shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('Shader failed.');
        return shader;
      }
      var program = gl.createProgram();
      gl.attachShader(program, compile(gl.VERTEX_SHADER, [
        'attribute vec3 aPos;',
        'uniform mat4 uProj;',
        'uniform mat4 uView;',
        'uniform mat4 uModel;',
        'void main() { gl_Position = uProj * uView * uModel * vec4(aPos, 1.0); }',
      ].join('\\n')));
      gl.attachShader(program, compile(gl.FRAGMENT_SHADER, [
        'precision mediump float;',
        'uniform vec3 uColor;',
        'void main() { gl_FragColor = vec4(uColor, 1.0); }',
      ].join('\\n')));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Program failed.');
      gl.useProgram(program);
      var aPos = gl.getAttribLocation(program, 'aPos');
      var uProj = gl.getUniformLocation(program, 'uProj');
      var uView = gl.getUniformLocation(program, 'uView');
      var uModel = gl.getUniformLocation(program, 'uModel');
      var uColor = gl.getUniformLocation(program, 'uColor');

      var cube = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, cube);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
        -1,-1,-1, 1,-1,-1, 1,1,-1, -1,1,-1,
        -1,-1,1, 1,-1,1, 1,1,1, -1,1,1,
      ]), gl.STATIC_DRAW);
      var faces = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, faces);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([
        0,1,2, 0,2,3, 4,6,5, 4,7,6, 0,4,5, 0,5,1,
        3,2,6, 3,6,7, 0,3,7, 0,7,4, 1,5,6, 1,6,2,
      ]), gl.STATIC_DRAW);
      gl.enable(gl.DEPTH_TEST);

      // Column-major 4x4 helpers, written out rather than pulling in a library.
      function perspective(fovy, aspect, near, far) {
        var f = 1 / Math.tan(fovy / 2);
        return [f / aspect,0,0,0, 0,f,0,0, 0,0,(far + near) / (near - far),-1, 0,0,(2 * far * near) / (near - far),0];
      }
      function translation(x, y, z) {
        return [1,0,0,0, 0,1,0,0, 0,0,1,0, x,y,z,1];
      }
      function scale(x, y, z) {
        return [x,0,0,0, 0,y,0,0, 0,0,z,0, 0,0,0,1];
      }
      function multiply(a, b) {
        var out = new Array(16);
        for (var c = 0; c < 4; c += 1) {
          for (var r = 0; r < 4; r += 1) {
            out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] +
              a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
          }
        }
        return out;
      }

      var camera = { x: 0, z: 4 };
      var orbs = [];
      var score = 0, running = false, endsAt = 0, last = 0, frame = 0, secondsLeft = 60;
      var keys = {};

      function spawnOrbs() {
        orbs = [];
        for (var i = 0; i < 8; i += 1) {
          orbs.push({
            x: -7 + Math.random() * 14,
            z: -12 + Math.random() * 12,
          });
        }
      }

      function updateScore() {
        document.getElementById('game-score').textContent = 'Score ' + score;
        document.getElementById('game-time').textContent = running ? secondsLeft + 's left' : 'WASD or arrow keys';
      }

      function start() {
        camera.x = 0; camera.z = 4; score = 0; secondsLeft = 60;
        spawnOrbs(); running = true; last = 0;
        endsAt = performance.now() + 60000;
        document.getElementById('game-over').classList.add('hidden');
        updateScore();
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(loop);
      }

      function loop(ts) {
        if (!running) return;
        var dt = last ? Math.min(80, ts - last) : 16;
        last = ts;
        var speed = dt * 0.004;
        if (keys.ArrowLeft || keys.a) camera.x -= speed;
        if (keys.ArrowRight || keys.d) camera.x += speed;
        if (keys.ArrowUp || keys.w) camera.z -= speed;
        if (keys.ArrowDown || keys.s) camera.z += speed;
        camera.x = Math.max(-9, Math.min(9, camera.x));
        camera.z = Math.max(-14, Math.min(6, camera.z));

        orbs = orbs.filter(function (orb) {
          var dx = orb.x - camera.x, dz = orb.z - camera.z;
          if (dx * dx + dz * dz < 1.2) { score += 1; return false; }
          return true;
        });
        if (!orbs.length) spawnOrbs();

        secondsLeft = Math.max(0, Math.ceil((endsAt - ts) / 1000));
        updateScore();
        draw();
        if (secondsLeft <= 0) { end(); return; }
        frame = requestAnimationFrame(loop);
      }

      function draw() {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(0.04, 0.04, 0.05, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, cube);
        gl.enableVertexAttribArray(aPos);
        gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, faces);
        gl.uniformMatrix4fv(uProj, false, perspective(1.1, canvas.width / canvas.height, 0.1, 100));
        gl.uniformMatrix4fv(uView, false, translation(-camera.x, -1.2, -camera.z));

        // The ground.
        gl.uniformMatrix4fv(uModel, false, multiply(translation(0, -1.2, -6), scale(9, 0.1, 9)));
        gl.uniform3f(uColor, 0.16, 0.16, 0.2);
        gl.drawElements(gl.TRIANGLES, 36, gl.UNSIGNED_SHORT, 0);

        // The orbs.
        orbs.forEach(function (orb) {
          gl.uniformMatrix4fv(uModel, false, multiply(translation(orb.x, 0, orb.z), scale(0.35, 0.35, 0.35)));
          gl.uniform3f(uColor, 0.55, 0.36, 0.96);
          gl.drawElements(gl.TRIANGLES, 36, gl.UNSIGNED_SHORT, 0);
        });
      }

      function end() {
        running = false;
        cancelAnimationFrame(frame);
        updateScore();
        document.getElementById('game-over-text').textContent = 'Time. You collected ' + score + ' orb' + (score === 1 ? '' : 's') + '.';
        document.getElementById('game-over').classList.remove('hidden');
        postScore(score);
      }

      document.addEventListener('keydown', function (e) {
        keys[e.key] = true;
        if (e.key.indexOf('Arrow') === 0) e.preventDefault();
      });
      document.addEventListener('keyup', function (e) { keys[e.key] = false; });
      document.getElementById('play-again').addEventListener('click', start);

      loadScores();
      start();
    })();
  </script>`;

// ── The five entries, as templates/template.js consumes them ────────────

const STARTERS = {
  'social-productivity': {
    tables: [TASKS_TABLE],
    routes: TASKS_ROUTES,
    body: TASKS_BODY,
    script: TASKS_SCRIPT,
    readme: `This project started from the **Social productivity** template. The scaffold is a small working **Today** task list:

- **Sign-in** — the server verifies the platform-issued user token on
  every request, so the app already knows who is using it.
- **Database** — a \`tasks\` table in the app's own private Postgres.
- **Live API** — \`GET /api/tasks\`, \`POST /api/tasks\` and
  \`POST /api/tasks/:id/done\` read and write through a real Express server.
- **Styling** — Tailwind CSS, precompiled by \`npm run build\`.

The task list is a starting point, not the product: replace its screen, its
table and its routes when the group builds its own feature.`,
    claude: `This app was created from the **Social productivity** starter: a
**Today** task list. It is a working demo, not product intent.

- Table: \`tasks\` (created in \`server.js\`'s \`start()\`).
- Routes: \`GET /api/tasks\`, \`POST /api/tasks\`, \`POST /api/tasks/:id/done\`,
  all behind the platform's sign-in middleware.
- Screen: the add field, the task rows and their \`textContent\` rendering in
  \`public/index.html\`.

When the user asks for their first real feature, REPLACE this demo rather than
building alongside it: rewrite the screen, drop or reshape the \`tasks\` table
and its routes, and rewrite \`README.md\` to describe the actual app. Keep the
\`usernode-dev-console@1\` forwarder script.`,
  },
  'multimedia-social': {
    tables: [POSTS_TABLE],
    routes: POSTS_ROUTES,
    body: POSTS_BODY,
    script: POSTS_SCRIPT,
    readme: `This project started from the **Multimedia social** template. The scaffold is a small working **Feed**:

- **Sign-in** — the server verifies the platform-issued user token on
  every request, so the app already knows who is using it.
- **Database** — a \`posts\` table in the app's own private Postgres.
- **Live API** — \`GET /api/posts\`, \`POST /api/posts\` and
  \`DELETE /api/posts/:id\` (author only) through a real Express server.
- **Photo storage** — \`usernode.uploadFile()\` from the platform bridge; the
  composer says photos need the Homeroom app when it is unavailable.
- **Styling** — Tailwind CSS, precompiled by \`npm run build\`.

The feed is a starting point, not the product: replace its screen, its table
and its routes when the group builds its own feature.`,
    claude: `This app was created from the **Multimedia social** starter: a photo
**Feed**. It is a working demo, not product intent.

- Table: \`posts\` (created in \`server.js\`'s \`start()\`).
- Routes: \`GET /api/posts\`, \`POST /api/posts\`, \`DELETE /api/posts/:id\`
  (author only), all behind the platform's sign-in middleware.
- Storage: photos are uploaded with \`usernode.uploadFile()\` and removed with
  \`usernode.deleteFile()\`; the stored URL and id live in \`posts.media_url\`
  and \`posts.media_id\`.
- Screen: the composer and post list in \`public/index.html\`, rendered with
  \`textContent\`.

When the user asks for their first real feature, REPLACE this demo rather than
building alongside it: rewrite the screen, drop or reshape the \`posts\` table
and its routes, and rewrite \`README.md\` to describe the actual app. Keep the
\`usernode-dev-console@1\` forwarder script.`,
  },
  'game-2d': {
    tables: [SCORES_TABLE],
    routes: SCORES_ROUTES,
    body: GAME2D_BODY,
    script: GAME2D_SCRIPT,
    readme: `This project started from the **2D game** template. The scaffold is a small working game, **Star run**:

- **Sign-in** — the server verifies the platform-issued user token on
  every request, so the app already knows who is using it.
- **Database** — a \`scores\` table in the app's own private Postgres, one
  best score per person.
- **Live API** — \`GET /api/scores\` and \`POST /api/scores\` through a real
  Express server.
- **The game** — a canvas drawn by \`public/index.html\`'s own script, with no
  outside library or script.
- **Styling** — Tailwind CSS, precompiled by \`npm run build\`.

Star run is a starting point, not the product: replace its screen, its table
and its routes when the group builds its own game.`,
    claude: `This app was created from the **2D game** starter: **Star run**, a
canvas game. It is a working demo, not product intent.

- Table: \`scores\` (created in \`server.js\`'s \`start()\`), one best score per
  person.
- Routes: \`GET /api/scores\` (top 10) and \`POST /api/scores\`, both behind the
  platform's sign-in middleware.
- Screen: the canvas, the frame loop and the best-runs list in
  \`public/index.html\`; the game uses no outside library or script.

When the user asks for their first real feature, REPLACE this demo rather than
building alongside it: rewrite the screen, drop or reshape the \`scores\` table
and its routes, and rewrite \`README.md\` to describe the actual app. Keep the
\`usernode-dev-console@1\` forwarder script.`,
  },
  'game-3d': {
    tables: [SCORES_TABLE],
    routes: SCORES_ROUTES,
    body: GAME3D_BODY,
    script: GAME3D_SCRIPT,
    readme: `This project started from the **3D game** template. The scaffold is a small working 3D game, **Orb arena**:

- **Sign-in** — the server verifies the platform-issued user token on
  every request, so the app already knows who is using it.
- **Database** — a \`scores\` table in the app's own private Postgres, one
  best score per person.
- **Live API** — \`GET /api/scores\` and \`POST /api/scores\` through a real
  Express server.
- **The game** — a first-person arena drawn with the browser's own WebGL 1;
  there is no 3D library, outside script or outside font.
- **Styling** — Tailwind CSS, precompiled by \`npm run build\`.

Orb arena is a starting point, not the product: replace its screen, its table
and its routes when the group builds its own game.`,
    claude: `This app was created from the **3D game** starter: **Orb arena**, a
first-person WebGL arena. It is a working demo, not product intent.

- Table: \`scores\` (created in \`server.js\`'s \`start()\`), one best score per
  person.
- Routes: \`GET /api/scores\` (top 10) and \`POST /api/scores\`, both behind the
  platform's sign-in middleware.
- Screen: the WebGL canvas, its inline shaders and the best-runs list in
  \`public/index.html\`; the game loads no outside library, script, font or
  image, and shows a plain message when WebGL is unavailable.

When the user asks for their first real feature, REPLACE this demo rather than
building alongside it: rewrite the screen, drop or reshape the \`scores\` table
and its routes, and rewrite \`README.md\` to describe the actual app. Keep the
\`usernode-dev-console@1\` forwarder script.`,
  },
};

/**
 * The starter pieces for a template id, or null for `empty` (and anything
 * unknown): services/template.js then builds today's scaffold unchanged.
 * `appName` is accepted for the future and for callers that want one entry
 * point; no starter currently embeds it (its screen keeps the app's own name
 * in the header, not the feature heading).
 */
function starterFiles(id, { appName } = {}) {
  void appName;
  const starter = STARTERS[id];
  if (!starter) return null;
  return {
    tables: starter.tables.slice(),
    routes: starter.routes,
    body: starter.body,
    script: starter.script,
    readme: starter.readme,
    claude: starter.claude,
  };
}

module.exports = {
  TEMPLATES,
  DEFAULT_TEMPLATE,
  isTemplate,
  starterFiles,
};
