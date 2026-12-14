'use strict';

// 2D game starter: Star Catch, drawn with the browser's 2D canvas (issue #3521).

const indexExample = () => `<section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 flex flex-col gap-4">
      <div class="w-full flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-medium text-zinc-500">Try the example</h2>
        <span class="text-xs text-zinc-600">This example will be replaced</span>
      </div>

      <div class="flex items-center justify-between gap-2">
        <h3 class="text-sm font-medium text-zinc-400">Star Catch</h3>
        <span id="star-score" class="text-sm text-zinc-300">Score: 0</span>
      </div>

      <canvas id="star-canvas" width="480" height="320" aria-label="Star Catch game" class="w-full max-w-md mx-auto rounded-lg border border-zinc-800 bg-zinc-950 touch-none"></canvas>

      <p id="star-status" class="text-center text-xs text-zinc-500">Use the arrow keys or drag to move the paddle.</p>

      <button id="star-restart" type="button" class="mx-auto rounded-lg bg-violet-600 hover:bg-violet-500 px-4 py-2 text-sm font-semibold text-white">Play again</button>

      <div class="w-full max-w-sm mx-auto">
        <h3 class="text-sm font-medium text-zinc-500 mb-2 text-center">Best scores</h3>
        <div id="star-scores" class="space-y-1"></div>
      </div>
    </section>`;

const indexScript = () => `<script>
    const params = new URLSearchParams(window.location.search);
    const token = params.get('token') || '';
    const headers = token ? { 'x-usernode-token': token } : {};
    const canvas = document.getElementById('star-canvas');
    const ctx = canvas.getContext('2d');
    const scoreEl = document.getElementById('star-score');
    const statusEl = document.getElementById('star-status');
    const scoresEl = document.getElementById('star-scores');
    const restartBtn = document.getElementById('star-restart');
    const W = canvas.width;
    const H = canvas.height;
    const PADDLE_W = 90;
    const PADDLE_H = 12;
    const MISS_LIMIT = 3;
    const keys = new Set();
    let paddleX = (W - PADDLE_W) / 2;
    let stars = [];
    let score = 0;
    let misses = 0;
    let running = true;
    let lastSpawn = 0;
    let lastTime = 0;
    let dragging = false;
    let rafId = 0;

    function reset() {
      if (rafId) cancelAnimationFrame(rafId);
      paddleX = (W - PADDLE_W) / 2;
      stars = [];
      score = 0;
      misses = 0;
      running = true;
      lastSpawn = 0;
      lastTime = 0;
      scoreEl.textContent = 'Score: 0';
      statusEl.textContent = 'Use the arrow keys or drag to move the paddle.';
      rafId = requestAnimationFrame(frame);
    }

    function spawnStar() {
      stars.push({
        x: 16 + Math.random() * (W - 32),
        y: -12,
        r: 11,
        speed: 80 + Math.random() * 70 + score * 6,
      });
    }

    function drawStar(x, y, r) {
      ctx.beginPath();
      for (let i = 0; i < 10; i++) {
        const radius = i % 2 === 0 ? r : r * 0.45;
        const angle = -Math.PI / 2 + (i * Math.PI) / 5;
        const px = x + Math.cos(angle) * radius;
        const py = y + Math.sin(angle) * radius;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = '#fbbf24';
      ctx.fill();
    }

    function endRun() {
      if (!running) return;
      running = false;
      statusEl.textContent = 'Run over. You caught ' + score + ' stars.';
      postScore(score);
    }

    async function postScore(value) {
      try {
        const res = await fetch('/api/scores', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ score: value }),
        });
        if (res.ok) loadScores();
        else if (res.status === 401) statusEl.textContent = 'Sign in to save your score.';
      } catch {}
    }

    function render() {
      ctx.fillStyle = '#09090b';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#7c3aed';
      ctx.fillRect(paddleX, H - PADDLE_H - 10, PADDLE_W, PADDLE_H);
      for (const star of stars) drawStar(star.x, star.y, star.r);
    }

    function frame(now) {
      if (!running) return;
      if (!lastTime) lastTime = now;
      const dt = Math.min(0.05, (now - lastTime) / 1000);
      lastTime = now;
      const move = (keys.has('ArrowLeft') ? -1 : 0) + (keys.has('ArrowRight') ? 1 : 0);
      paddleX = Math.max(0, Math.min(W - PADDLE_W, paddleX + move * 360 * dt));
      lastSpawn += dt;
      if (lastSpawn > 0.65) {
        lastSpawn = 0;
        spawnStar();
      }
      const paddleY = H - PADDLE_H - 10;
      stars = stars.filter((star) => {
        star.y += star.speed * dt;
        const hitX = star.x > paddleX - star.r && star.x < paddleX + PADDLE_W + star.r;
        const hitY = star.y + star.r > paddleY && star.y - star.r < paddleY + PADDLE_H;
        if (hitX && hitY) {
          score += 1;
          scoreEl.textContent = 'Score: ' + score;
          return false;
        }
        if (star.y - star.r > H) {
          misses += 1;
          if (misses >= MISS_LIMIT) endRun();
          return false;
        }
        return true;
      });
      render();
      if (running) rafId = requestAnimationFrame(frame);
      else rafId = 0;
    }

    function renderScores(scores) {
      scoresEl.textContent = '';
      if (!scores.length) {
        const p = document.createElement('p');
        p.className = 'text-center text-zinc-600 text-sm';
        p.textContent = 'No scores yet.';
        scoresEl.appendChild(p);
        return;
      }
      scores.forEach((row, i) => {
        const line = document.createElement('div');
        line.className = 'flex justify-between px-3 py-1 rounded ' + (i === 0 ? 'bg-violet-600/20 text-violet-300' : 'text-zinc-400');
        const who = document.createElement('span');
        who.textContent = (i + 1) + '. ' + row.username;
        const points = document.createElement('span');
        points.className = 'font-mono';
        points.textContent = row.score;
        line.appendChild(who);
        line.appendChild(points);
        scoresEl.appendChild(line);
      });
    }

    async function loadScores() {
      try {
        const res = await fetch('/api/scores', { headers });
        if (!res.ok) return;
        const data = await res.json();
        renderScores(data.scores || []);
      } catch {}
    }

    window.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        keys.add(event.key);
      }
    });
    window.addEventListener('keyup', (event) => keys.delete(event.key));

    function pointerPaddle(event) {
      const rect = canvas.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * W;
      paddleX = Math.max(0, Math.min(W - PADDLE_W, x - PADDLE_W / 2));
    }
    canvas.addEventListener('pointerdown', (event) => {
      dragging = true;
      canvas.setPointerCapture(event.pointerId);
      pointerPaddle(event);
    });
    canvas.addEventListener('pointermove', (event) => {
      if (dragging) pointerPaddle(event);
    });
    canvas.addEventListener('pointerup', () => { dragging = false; });
    canvas.addEventListener('pointercancel', () => { dragging = false; });

    restartBtn.addEventListener('click', reset);

    loadScores();
    reset();
  </script>`;

const exampleRoutes = `// Shared best scores
app.get('/api/scores', async (_req, res) => {
  try {
    const { rows } = await pool.query(\`
      SELECT id, username, score, created_at
      FROM scores
      ORDER BY score DESC, created_at ASC, id ASC
      LIMIT 20
    \`);
    res.json({ scores: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Save a finished run's score
app.post('/api/scores', async (req, res) => {
  try {
    const score = req.body.score;
    if (!Number.isInteger(score) || score < 0 || score > 100000) {
      return res.status(400).json({ error: 'Score must be an integer from 0 to 100000' });
    }
    const { rows } = await pool.query(
      \`INSERT INTO scores (user_id, username, score) VALUES ($1, $2, $3)
       RETURNING id, username, score, created_at\`,
      [req.user.id, req.user.username, score]
    );
    res.status(201).json({ score: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});`;

const tableSql = `    CREATE TABLE IF NOT EXISTS scores (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      score INTEGER NOT NULL,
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
  Star Catch demo stores best scores in a \`scores\` table.
- **Live API** — two example routes (\`GET /api/scores\` and
  \`POST /api/scores\`) read and write through a real Express server.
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
working" card, and the Star Catch example (the demo markup in
\`public/index.html\`, the \`GET /api/scores\` and \`POST /api/scores\` routes,
and the \`scores\` table bootstrap in \`server.js\`) — is placeholder content
from the Homeroom starter template, not product intent.

When the user asks for their first real feature, REPLACE the template
screen rather than building alongside it:

- remove the \`usernode-starter-notice@1\` block in \`public/index.html\`
  (both sentinel comments and everything between them),
- remove or repurpose the "Try the example" card, its demo endpoints and
  the \`scores\` table as appropriate,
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
