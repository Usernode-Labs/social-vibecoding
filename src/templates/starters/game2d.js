'use strict';

// 2D game: "Star catcher", an arcade game drawn on a 2D canvas. Stars fall,
// a basket moves with the arrow keys, a drag, or the two on-screen buttons;
// three misses end the run; the score is posted once at game over.
module.exports = {
  id: 'game2d',
  label: '2D game',
  summary: 'An arcade game with a high-score board.',
  tables: ['scores'],
  routeNames: ['/api/scores'],
  readme: {
    demo: 'demo stores scores in a `scores` table',
    routes: 'example routes (`/api/scores`) read and write through a real Express server',
    claude: 'the Star catcher example (the demo markup in `public/index.html`, the `/api/scores` routes and the `scores` table bootstrap in `server.js`)',
  },
  hero: 'This one starts as a small arcade game. Tap the <strong class="text-violet-300 font-semibold">Homeroom icon</strong> in the header and choose <strong class="text-violet-300 font-semibold">Start a new change</strong> to make it your real app.',

  page: `    <section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 flex flex-col gap-4">
      <div class="w-full flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-medium text-zinc-500">Try the example</h2>
        <span class="text-xs text-zinc-600">This example will be replaced</span>
      </div>

      <h3 class="text-base font-semibold text-zinc-100">Star catcher</h3>
      <p class="text-sm text-zinc-400">Catch the falling stars. Miss three and it is over.</p>
      <div class="flex items-center justify-between text-sm text-zinc-300">
        <span>Score <span id="game-score" class="font-mono font-semibold text-zinc-100">0</span></span>
        <span>Lives <span id="game-lives" class="font-mono font-semibold text-zinc-100">3</span></span>
      </div>
      <canvas id="game-canvas" width="320" height="360" class="w-full rounded-lg bg-zinc-950 touch-none"></canvas>
      <div class="flex items-center justify-center gap-3">
        <button id="game-left" aria-label="Move left" class="h-10 w-16 rounded-lg bg-zinc-800 text-lg text-zinc-100 hover:bg-zinc-700">&#8592;</button>
        <button id="game-play" class="rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-500">Play again</button>
        <button id="game-right" aria-label="Move right" class="h-10 w-16 rounded-lg bg-zinc-800 text-lg text-zinc-100 hover:bg-zinc-700">&#8594;</button>
      </div>
      <p id="game-over" class="hidden text-center text-sm font-semibold text-violet-300">Game over</p>
      <div>
        <h3 class="mb-2 text-sm font-medium text-zinc-500">High scores</h3>
        <ol id="score-list" class="space-y-1"></ol>
        <p id="score-empty" class="text-center text-sm text-zinc-600">No scores yet. Be the first.</p>
      </div>
    </section>`,

  script: `    const params = new URLSearchParams(window.location.search);
    const token = params.get('token') || '';
    const headers = token ? { 'x-usernode-token': token } : {};
    const jsonHeaders = { 'Content-Type': 'application/json', ...headers };

    const canvas = document.getElementById('game-canvas');
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;
    const scoreEl = document.getElementById('game-score');
    const livesEl = document.getElementById('game-lives');
    const overEl = document.getElementById('game-over');

    let basket = W / 2;
    let stars = [];
    let score = 0;
    let lives = 3;
    let running = true;
    let posted = false;
    let last = 0;
    let spawn = 0;

    function reset() {
      basket = W / 2;
      stars = [];
      score = 0;
      lives = 3;
      posted = false;
      overEl.classList.add('hidden');
      scoreEl.textContent = '0';
      livesEl.textContent = '3';
      running = true;
      last = 0;
      spawn = 0;
      receiveFrame(performance.now());
    }

    function fall() {
      if (!running) return;
      running = false;
      if (!posted) {
        posted = true;
        fetch('/api/scores', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ score }) })
          .then(() => loadScores()).catch(() => {});
      }
    }

    function draw() {
      ctx.fillStyle = '#09090b';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#c4b5fd';
      for (const s of stars) {
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#7c3aed';
      ctx.fillRect(basket - 26, H - 24, 52, 12);
      ctx.fillStyle = '#a1a1aa';
      ctx.font = '12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(running ? 'Arrow keys move the basket' : 'Press Play again', W / 2, 20);
    }

    function receiveFrame(now) {
      const dt = last ? Math.min(now - last, 50) : 16;
      last = now;
      if (running) {
        spawn += dt;
        if (spawn > 900) {
          spawn = 0;
          stars.push({ x: 16 + Math.random() * (W - 32), y: -10, r: 8, speed: 0.06 + Math.random() * 0.05 });
        }
        for (const s of stars) s.y += s.speed * dt * 1.6;
        const hit = stars.filter((s) => s.y > H - 34 && s.y < H - 10 && Math.abs(s.x - basket) < 34);
        const missed = stars.filter((s) => s.y > H + 10);
        if (hit.length) { score += hit.length; scoreEl.textContent = String(score); }
        if (missed.length) { lives = Math.max(0, lives - missed.length); livesEl.textContent = String(lives); }
        stars = stars.filter((s) => s.y <= H + 10 && !hit.includes(s));
        if (lives === 0) fall();
      }
      draw();
      requestAnimationFrame(receiveFrame);
    }

    function move(delta) {
      basket = Math.max(30, Math.min(W - 30, basket + delta));
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') move(-28);
      if (e.key === 'ArrowRight') move(28);
    });
    document.getElementById('game-left').addEventListener('click', () => move(-28));
    document.getElementById('game-right').addEventListener('click', () => move(28));
    document.getElementById('game-play').addEventListener('click', reset);

    let dragging = false;
    canvas.addEventListener('pointerdown', (e) => {
      dragging = true;
      const rect = canvas.getBoundingClientRect();
      basket = ((e.clientX - rect.left) / rect.width) * W;
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = canvas.getBoundingClientRect();
      basket = Math.max(30, Math.min(W - 30, ((e.clientX - rect.left) / rect.width) * W));
    });
    window.addEventListener('pointerup', () => { dragging = false; });

    async function loadScores() {
      const res = await fetch('/api/scores', { headers });
      if (!res.ok) return;
      const { scores } = await res.json();
      const list = document.getElementById('score-list');
      list.replaceChildren();
      scores.forEach((row, i) => {
        const li = document.createElement('li');
        li.className = 'flex justify-between rounded px-3 py-1 text-sm ' +
          (i === 0 ? 'bg-violet-600/20 text-violet-300' : 'text-zinc-400');
        const name = document.createElement('span');
        name.textContent = i + 1 + '. ' + row.username;
        const value = document.createElement('span');
        value.className = 'font-mono';
        value.textContent = String(row.score);
        li.append(name, value);
        list.append(li);
      });
      document.getElementById('score-empty').classList.toggle('hidden', scores.length > 0);
    }

    document.getElementById('score-empty').classList.add('hidden');
    requestAnimationFrame(receiveFrame);
    loadScores();`,

  routes: `// The top ten runs.
app.get('/api/scores', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT username, MAX(score)::int AS score FROM scores GROUP BY username ORDER BY score DESC LIMIT 10'
    );
    res.json({ scores: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A finished run's score. For fun: the server takes the number the game reports.
app.post('/api/scores', async (req, res) => {
  const score = req.body.score;
  if (!Number.isInteger(score) || score < 0 || score > 100000) {
    return res.status(400).json({ error: 'Score must be a whole number from 0 to 100000.' });
  }
  try {
    await pool.query(
      'INSERT INTO scores (username, score) VALUES ($1, $2)', [req.user.username, score]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});`,

  ensureSql: `    CREATE TABLE IF NOT EXISTS scores (
      id SERIAL PRIMARY KEY,
      username VARCHAR(255) NOT NULL,
      score INTEGER NOT NULL CHECK (score >= 0 AND score <= 100000),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
};
