'use strict';

// Social productivity: a shared to-do list everyone in the app can add to,
// claim and tick off. The username always comes from the verified token
// (req.user), never from the request body.
module.exports = {
  id: 'social',
  label: 'Social productivity',
  summary: 'A shared to-do list everyone can claim and tick off.',
  tables: ['tasks'],
  routeNames: ['/api/tasks', '/api/tasks/:id/claim', '/api/tasks/:id/done'],
  readme: {
    demo: 'demo stores tasks in a `tasks` table',
    routes: 'example routes (`/api/tasks`, `/api/tasks/:id/claim`, `/api/tasks/:id/done`) read and write through a real Express server',
    claude: 'the Shared to-do example (the demo markup in `public/index.html`, the `/api/tasks` routes and the `tasks` table bootstrap in `server.js`)',
  },
  hero: 'This one starts as a shared to-do list. Tap the <strong class="text-violet-300 font-semibold">Homeroom icon</strong> in the header and choose <strong class="text-violet-300 font-semibold">Start a new change</strong> to make it your real app.',

  page: `    <section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 flex flex-col gap-4">
      <div class="w-full flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-medium text-zinc-500">Try the example</h2>
        <span class="text-xs text-zinc-600">This example will be replaced</span>
      </div>

      <h3 class="text-base font-semibold text-zinc-100">Shared to-do</h3>
      <div class="flex gap-2">
        <input id="task-input" maxlength="200" aria-label="What needs doing?" placeholder="What needs doing?"
               class="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500">
        <button id="task-add" class="rounded-lg bg-violet-600 hover:bg-violet-500 px-4 py-2 text-sm font-semibold text-white">Add</button>
      </div>
      <ul id="task-list" class="divide-y divide-zinc-800"></ul>
      <p id="task-empty" class="text-center text-sm text-zinc-600">Nothing on the list yet.</p>
      <p id="task-done" class="text-sm text-zinc-500"></p>
    </section>`,

  script: `    const params = new URLSearchParams(window.location.search);
    const token = params.get('token') || '';
    const headers = token ? { 'x-usernode-token': token } : {};
    const jsonHeaders = { 'Content-Type': 'application/json', ...headers };

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    }

    function actionButton(label, onClick) {
      const b = el('button', 'ml-auto shrink-0 rounded-md bg-zinc-800 px-2.5 py-1 text-xs font-semibold text-zinc-200 hover:bg-zinc-700', label);
      b.addEventListener('click', onClick);
      return b;
    }

    async function act(url, done) {
      try {
        const res = await fetch(url, { method: 'POST', headers: jsonHeaders });
        if (res.ok) loadTasks();
        else if (res.status === 401) done('Sign in to take part.');
      } catch {}
    }

    async function loadTasks() {
      const res = await fetch('/api/tasks', { headers });
      if (!res.ok) return;
      const { tasks } = await res.json();
      const list = document.getElementById('task-list');
      list.replaceChildren();
      let doneCount = 0;
      for (const task of tasks) {
        if (task.done) { doneCount += 1; continue; }
        const row = el('li', 'flex items-center gap-2 py-2 text-sm text-zinc-100');
        const body = el('span', 'min-w-0 flex flex-col');
        body.append(el('span', '', task.title));
        const meta = task.assignee ? 'Doing: @' + task.assignee : 'Anyone can take it';
        body.append(el('span', 'text-xs text-zinc-500', meta));
        row.append(body);
        if (!task.assignee) {
          row.append(el('span', 'text-xs text-zinc-600', 'Added by @' + task.created_by));
          row.append(actionButton("I'll do it", () => act('/api/tasks/' + task.id + '/claim')));
        } else {
          row.append(actionButton('Done', () => act('/api/tasks/' + task.id + '/done')));
        }
        list.append(row);
      }
      document.getElementById('task-empty').classList.toggle('hidden', tasks.length > 0);
      const done = document.getElementById('task-done');
      done.textContent = doneCount ? doneCount + ' done' : '';
      done.classList.toggle('hidden', !doneCount);
    }

    async function addTask() {
      const input = document.getElementById('task-input');
      const title = input.value.trim();
      if (!title) return;
      try {
        const res = await fetch('/api/tasks', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ title }) });
        if (res.ok) { input.value = ''; loadTasks(); }
      } catch {}
    }

    document.getElementById('task-add').addEventListener('click', addTask);
    document.getElementById('task-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addTask();
    });

    loadTasks();`,

  routes: `// The list: open and done tasks, oldest first.
app.get('/api/tasks', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, title, created_by, assignee, done FROM tasks ORDER BY done ASC, created_at ASC LIMIT 200'
    );
    res.json({ tasks: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add a task. The title is the caller's; the username is the token's.
app.post('/api/tasks', async (req, res) => {
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  if (!title || title.length > 200) return res.status(400).json({ error: 'A task needs a title of 200 characters or fewer.' });
  try {
    const { rows } = await pool.query(
      'INSERT INTO tasks (title, created_by) VALUES ($1, $2) RETURNING id, title, created_by, assignee, done',
      [title, req.user.username]
    );
    res.json({ task: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Claim an open task. The assignee is set only when nobody has it yet.
app.post('/api/tasks/:id/claim', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'UPDATE tasks SET assignee = $1 WHERE id = $2 AND assignee IS NULL AND done = FALSE RETURNING id, title, created_by, assignee, done',
      [req.user.username, req.params.id]
    );
    if (!rows.length) return res.status(409).json({ error: 'Someone already took it.' });
    res.json({ task: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Tick a task off.
app.post('/api/tasks/:id/done', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'UPDATE tasks SET done = TRUE WHERE id = $1 AND done = FALSE RETURNING id, title, created_by, assignee, done',
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'That task is already done.' });
    res.json({ task: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});`,

  ensureSql: `    CREATE TABLE IF NOT EXISTS tasks (
      id SERIAL PRIMARY KEY,
      title VARCHAR(200) NOT NULL,
      created_by VARCHAR(255) NOT NULL,
      assignee VARCHAR(255),
      done BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
};
