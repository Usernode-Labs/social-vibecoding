'use strict';

// 3D game: "Gate runner", drawn on a WebGL context with hand-written
// shaders and a perspective matrix. A corridor of gates comes at you;
// steer left and right with the arrow keys or the two on-screen buttons;
// each gate passed adds a point and speeds the run up; hitting one ends it.
// No 3D library, no external script.
module.exports = {
  id: 'game3d',
  label: '3D game',
  summary: 'A 3D game you steer with the arrow keys.',
  tables: ['scores'],
  routeNames: ['/api/scores'],
  readme: {
    demo: 'demo stores scores in a `scores` table',
    routes: 'example routes (`/api/scores`) read and write through a real Express server',
    claude: 'the Gate runner example (the demo markup in `public/index.html`, the `/api/scores` routes and the `scores` table bootstrap in `server.js`)',
  },
  hero: 'This one starts as a 3D game. Tap the <strong class="text-violet-300 font-semibold">Homeroom icon</strong> in the header and choose <strong class="text-violet-300 font-semibold">Start a new change</strong> to make it your real app.',

  page: `    <section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 flex flex-col gap-4">
      <div class="w-full flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-medium text-zinc-500">Try the example</h2>
        <span class="text-xs text-zinc-600">This example will be replaced</span>
      </div>

      <h3 class="text-base font-semibold text-zinc-100">Gate runner</h3>
      <p class="text-sm text-zinc-400">Steer through the gates with the arrow keys or the buttons.</p>
      <div class="flex items-center justify-between text-sm text-zinc-300">
        <span>Score <span id="game-score" class="font-mono font-semibold text-zinc-100">0</span></span>
      </div>
      <canvas id="game-canvas" width="320" height="360" class="w-full rounded-lg bg-zinc-950 touch-none"></canvas>
      <div class="flex items-center justify-center gap-3">
        <button id="game-left" aria-label="Steer left" class="h-10 w-16 rounded-lg bg-zinc-800 text-lg text-zinc-100 hover:bg-zinc-700">&#8592;</button>
        <button id="game-play" class="rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-500">Play again</button>
        <button id="game-right" aria-label="Steer right" class="h-10 w-16 rounded-lg bg-zinc-800 text-lg text-zinc-100 hover:bg-zinc-700">&#8594;</button>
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
    const gl = canvas.getContext('webgl');
    const scoreEl = document.getElementById('game-score');
    const overEl = document.getElementById('game-over');
    const W = canvas.width;
    const H = canvas.height;

    // The shader pair, written here so the demo needs no 3D library.
    const vertex = 'attribute vec2 aPos; void main() { gl_Position = vec4(aPos, 0.0, 1.0); }';
    const fragment = 'precision mediump float; uniform vec4 uColor; void main() { gl_FragColor = uColor; }';

    function compile(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      return shader;
    }
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    gl.useProgram(program);
    const colorAt = gl.getUniformLocation(program, 'uColor');
    const buffer = gl.createBuffer();
    const posAt = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(posAt);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.vertexAttribPointer(posAt, 2, gl.FLOAT, false, 0, 0);

    // A perspective matrix over a camera at the origin looking down -z, so
    // a point at distance d from the camera is drawn at z = -d.
    function perspective(fov, aspect, near, far) {
      const f = 1 / Math.tan(fov / 2);
      return [
        f / aspect, 0, 0, 0,
        0, f, 0, 0,
        0, 0, (far + near) / (near - far), -1,
        0, 0, (2 * far * near) / (near - far), 0,
      ];
    }
    const projection = perspective(Math.PI / 2.6, W / H, 0.1, 100);

    function project(x, y, z) {
      const w = -z;
      return [(projection[0] * x) / w, (projection[5] * y) / w];
    }

    function quad(x0, y0, x1, y1, z, color) {
      const a = project(x0, y1, z);
      const b = project(x1, y1, z);
      const c = project(x0, y0, z);
      const d = project(x1, y0, z);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([...a, ...b, ...c, ...d]), gl.DYNAMIC_DRAW);
      gl.uniform4fv(colorAt, color);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }


    let lane = 0;
    let gates = [];
    let score = 0;
    let speed = 3;
    let running = true;
    let posted = false;
    let last = 0;
    let next = 5;

    function gameOver() {
      running = false;
      overEl.classList.remove('hidden');
      if (!posted) {
        posted = true;
        fetch('/api/scores', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ score }) })
          .then(() => loadScores()).catch(() => {});
      }
    }

    function reset() {
      lane = 0;
      gates = [];
      score = 0;
      speed = 3;
      next = 5;
      running = true;
      posted = false;
      overEl.classList.add('hidden');
      scoreEl.textContent = '0';
      last = 0;
      requestAnimationFrame(frame);
    }

    function frame(now) {
      const dt = last ? Math.min((now - last) / 1000, 0.05) : 0.016;
      last = now;
      if (running) {
        next -= speed * dt;
        if (next <= 0) {
          next = 4;
          gates.push({ d: 30, lane: (Math.random() * 2 - 1) * 0.6, done: false });
        }
        for (const gate of gates) {
          gate.d -= speed * dt;
          if (!gate.done && gate.d < 1.2) {
            gate.done = true;
            if (Math.abs(lane - gate.lane) < 0.34) {
              score += 1;
              scoreEl.textContent = String(score);
              speed = Math.min(12, speed + 0.35);
            } else {
              gameOver();
            }
          }
        }
        gates = gates.filter((gate) => gate.d > 0.5);
      }

      gl.viewport(0, 0, W, H);
      gl.clearColor(0.035, 0.035, 0.043, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      // The corridor floor is two long strips either side of the run.
      quad(-2, -0.9, -0.4, -0.8, -30, [0.15, 0.15, 0.18, 1]);
      quad(0.4, -0.9, 2, -0.8, -30, [0.15, 0.15, 0.18, 1]);
      for (const gate of gates) {
        const left = gate.lane - 0.9;
        const right = gate.lane + 0.9;
        quad(left - 0.18, -0.9, left + 0.18, 0.9, -gate.d, [0.49, 0.23, 0.93, 1]);
        quad(right - 0.18, -0.9, right + 0.18, 0.9, -gate.d, [0.49, 0.23, 0.93, 1]);
      }
      // Your marker, just in front of the camera.
      quad(lane - 0.2, -0.85, lane + 0.2, -0.7, -1.1, [0.98, 0.98, 0.99, 1]);
      requestAnimationFrame(frame);
    }

    function steer(delta) {
      lane = Math.max(-0.66, Math.min(0.66, lane + delta));
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') steer(-0.22);
      if (e.key === 'ArrowRight') steer(0.22);
    });
    document.getElementById('game-left').addEventListener('click', () => steer(-0.22));
    document.getElementById('game-right').addEventListener('click', () => steer(0.22));
    document.getElementById('game-play').addEventListener('click', reset);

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
    requestAnimationFrame(frame);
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
