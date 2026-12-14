'use strict';

// Social productivity app starter: a shared task list (issue #3521).

const indexExample = () => `<section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 flex flex-col gap-4">
      <div class="w-full flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-medium text-zinc-500">Try the example</h2>
        <span class="text-xs text-zinc-600">This example will be replaced</span>
      </div>

      <form id="task-form" class="flex gap-2">
        <input id="task-title" type="text" maxlength="200" placeholder="What needs doing?" aria-label="Task title" class="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600">
        <button id="task-add" type="submit" class="rounded-lg bg-violet-600 hover:bg-violet-500 px-4 py-2 text-sm font-semibold text-white">Add task</button>
      </form>

      <p id="task-progress" class="text-sm text-zinc-400">0 of 0 done</p>
      <div id="task-list" class="space-y-2"></div>
    </section>`;

const indexScript = () => `<script>
    const params = new URLSearchParams(window.location.search);
    const token = params.get('token') || '';
    const headers = token ? { 'x-usernode-token': token } : {};
    const tasksEl = document.getElementById('task-list');
    const progressEl = document.getElementById('task-progress');
    const formEl = document.getElementById('task-form');
    const inputEl = document.getElementById('task-title');

    function render(tasks) {
      tasksEl.textContent = '';
      if (!tasks.length) {
        const p = document.createElement('p');
        p.className = 'text-center text-zinc-600 text-sm';
        p.textContent = 'Nothing on the list yet.';
        tasksEl.appendChild(p);
        return;
      }
      for (const task of tasks) {
        const row = document.createElement('div');
        row.className = 'flex items-start gap-3 rounded-lg border border-zinc-800 px-3 py-2';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = !!task.done;
        box.className = 'mt-1 h-4 w-4 accent-violet-600';
        box.setAttribute('aria-label', task.done ? 'Mark not done: ' + task.title : 'Mark done: ' + task.title);
        box.addEventListener('change', async () => {
          try {
            const res = await fetch('/api/tasks/' + encodeURIComponent(task.id) + '/toggle', { method: 'POST', headers });
            if (res.ok) loadTasks();
            else box.checked = !box.checked;
          } catch {
            box.checked = !box.checked;
          }
        });
        const body = document.createElement('div');
        body.className = 'min-w-0 flex-1';
        const title = document.createElement('p');
        title.className = task.done ? 'text-sm text-zinc-500 line-through' : 'text-sm text-zinc-100';
        title.textContent = task.title;
        const who = document.createElement('p');
        who.className = 'text-xs text-zinc-500';
        who.textContent = 'Added by @' + task.username;
        body.appendChild(title);
        body.appendChild(who);
        row.appendChild(box);
        row.appendChild(body);
        tasksEl.appendChild(row);
      }
      const done = tasks.filter((t) => t.done).length;
      progressEl.textContent = done + ' of ' + tasks.length + ' done';
    }

    async function loadTasks() {
      try {
        const res = await fetch('/api/tasks', { headers });
        if (!res.ok) return;
        const data = await res.json();
        render(data.tasks || []);
      } catch {}
    }

    formEl.addEventListener('submit', async (event) => {
      event.preventDefault();
      const title = inputEl.value.trim();
      if (!title) return;
      try {
        const res = await fetch('/api/tasks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ title }),
        });
        if (res.ok) {
          inputEl.value = '';
          loadTasks();
        } else if (res.status === 401) {
          progressEl.textContent = 'Sign in to add tasks.';
        }
      } catch {}
    });

    loadTasks();
  </script>`;

const exampleRoutes = `// Shared task list
app.get('/api/tasks', async (_req, res) => {
  try {
    const { rows } = await pool.query(\`
      SELECT id, title, done, username, created_at
      FROM tasks
      ORDER BY done ASC, created_at DESC, id DESC
      LIMIT 200
    \`);
    res.json({ tasks: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add a task
app.post('/api/tasks', async (req, res) => {
  try {
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    if (!title || title.length > 200) {
      return res.status(400).json({ error: 'Task must be 1 to 200 characters' });
    }
    const { rows } = await pool.query(
      \`INSERT INTO tasks (title, user_id, username) VALUES ($1, $2, $3)
       RETURNING id, title, done, username, created_at\`,
      [title, req.user.id, req.user.username]
    );
    res.status(201).json({ task: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Check a task off or back on
app.post('/api/tasks/:id/toggle', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Task not found' });
    const { rows } = await pool.query(
      \`UPDATE tasks SET done = NOT done WHERE id = $1
       RETURNING id, title, done, username, created_at\`,
      [id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Task not found' });
    res.json({ task: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});`;

const tableSql = `    CREATE TABLE IF NOT EXISTS tasks (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      done BOOLEAN NOT NULL DEFAULT FALSE,
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;

const readme = (appName) => `# ${appName}

> **Starter template** — this repo was scaffolded by Homeroom Social
> Vibecoding. Everything in it is placeholder example code until the
> app's first real feature is built.

The scaffold is a small working demo that proves the plumbing works:

- **Sign-in** — the server verifies the platform-issued user token
  (an RS256 JWT) on every request, so the app already knows who is
  using it. No accounts to build.
- **Database** — the app has its own private Postgres database; the
  shared task list demo stores tasks in a \`tasks\` table.
- **Live API** — three example routes (\`/api/tasks\`,
  \`POST /api/tasks\` and \`POST /api/tasks/:id/toggle\`) read and write
  through a real Express server.
- **Styling** — Tailwind CSS, precompiled by \`npm run build\` during
  image creation with either Kubernetes/Paketo or standalone Docker.

## Replacing the template

Open the app on Homeroom, tap the Homeroom icon in the header, choose
**Start a new change**, and describe the app you want in plain English.
The template will be replaced with your real app. You can also run
Claude Code against this repo directly; start with \`CLAUDE.md\`, which
carries the app-specific notes and points at the platform rules.

Once the real app exists, rewrite this README to describe it.
`;

const claudeStarter = `The screen this app currently ships — the hero, the "What's already
working" card, and the shared task list example (the demo markup in
\`public/index.html\`, the \`GET /api/tasks\`, \`POST /api/tasks\` and
\`POST /api/tasks/:id/toggle\` routes, and the \`tasks\` table bootstrap in
\`server.js\`) — is placeholder content from the Homeroom starter template,
not product intent.

When the user asks for their first real feature, REPLACE the template
screen rather than building alongside it:

- remove the \`usernode-starter-notice@1\` block in \`public/index.html\`
  (both sentinel comments and everything between them),
- remove or repurpose the "Try the example" card, its demo endpoints and
  the \`tasks\` table as appropriate,
- rewrite \`README.md\` to describe the actual app.

Keep the \`usernode-dev-console@1\` forwarder \`<script>\` when rewriting the
HTML — that block is platform infrastructure, not template content.`;

module.exports = {
  indexExample,
  indexScript,
  exampleRoutes,
  tableSql,
  readme,
  claudeStarter,
};
