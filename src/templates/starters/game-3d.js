'use strict';

// 3D game starter: Cube Collector, drawn with plain WebGL and no library
// (issue #3521).

const indexExample = () => `<section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 flex flex-col gap-4">
      <div class="w-full flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-medium text-zinc-500">Try the example</h2>
        <span class="text-xs text-zinc-600">This example will be replaced</span>
      </div>

      <div class="flex items-center justify-between gap-2">
        <h3 class="text-sm font-medium text-zinc-400">Cube Collector</h3>
        <span id="cube-score" class="text-sm text-zinc-300">0 collected · 30s</span>
      </div>

      <div class="relative w-full max-w-md mx-auto rounded-lg border border-zinc-800 bg-zinc-950 overflow-hidden">
        <canvas id="cube-canvas" width="480" height="320" aria-label="Cube Collector game" class="block w-full h-auto touch-none"></canvas>
        <p id="cube-fallback" class="hidden absolute inset-0 items-center justify-center p-4 text-center text-sm text-zinc-400">This browser cannot show 3D.</p>
      </div>

      <p class="text-center text-xs text-zinc-500">Use WASD or arrow keys to move, or drag on the scene.</p>

      <button id="cube-restart" type="button" class="mx-auto rounded-lg bg-violet-600 hover:bg-violet-500 px-4 py-2 text-sm font-semibold text-white">Start again</button>

      <div class="w-full max-w-sm mx-auto">
        <h3 class="text-sm font-medium text-zinc-500 mb-2 text-center">Best scores</h3>
        <div id="cube-scores" class="space-y-1"></div>
      </div>
    </section>`;

const indexScript = () => `<script>
    const params = new URLSearchParams(window.location.search);
    const token = params.get('token') || '';
    const headers = token ? { 'x-usernode-token': token } : {};
    const canvas = document.getElementById('cube-canvas');
    const fallback = document.getElementById('cube-fallback');
    const scoreEl = document.getElementById('cube-score');
    const scoresEl = document.getElementById('cube-scores');
    const restartBtn = document.getElementById('cube-restart');
    const ROUND_SECONDS = 30;
    const keys = new Set();
    const player = { x: 0, z: 0 };
    let targets = [];
    let collected = 0;
    let running = false;
    let startedAt = 0;
    let lastFrame = 0;
    let rafId = 0;
    let dragging = false;
    let lastPointer = null;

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

    async function postScore(value) {
      try {
        const res = await fetch('/api/scores', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ score: value }),
        });
        if (res.ok) loadScores();
        else if (res.status === 401) scoreEl.textContent = value + ' collected · sign in to save';
      } catch {}
    }

    const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl) {
      canvas.classList.add('hidden');
      fallback.classList.remove('hidden');
      fallback.classList.add('flex');
      scoreEl.textContent = '3D unavailable';
      restartBtn.disabled = true;
      loadScores();
    } else {
      const vertexSource = \`
        attribute vec3 aPosition;
        attribute vec3 aColor;
        uniform mat4 uProjection;
        uniform mat4 uModel;
        uniform vec3 uTint;
        varying vec3 vColor;
        void main() {
          vColor = aColor * uTint;
          gl_Position = uProjection * uModel * vec4(aPosition, 1.0);
        }
      \`;
      const fragmentSource = \`
        precision mediump float;
        varying vec3 vColor;
        void main() {
          gl_FragColor = vec4(vColor, 1.0);
        }
      \`;

      function compile(type, source) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return null;
        return shader;
      }

      const vs = compile(gl.VERTEX_SHADER, vertexSource);
      const fs = compile(gl.FRAGMENT_SHADER, fragmentSource);
      const program = gl.createProgram();
      if (!vs || !fs) {
        canvas.classList.add('hidden');
        fallback.classList.remove('hidden');
        fallback.classList.add('flex');
        scoreEl.textContent = '3D unavailable';
        restartBtn.disabled = true;
        loadScores();
      } else {
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        gl.useProgram(program);

        const aPosition = gl.getAttribLocation(program, 'aPosition');
        const aColor = gl.getAttribLocation(program, 'aColor');
        const uProjection = gl.getUniformLocation(program, 'uProjection');
        const uModel = gl.getUniformLocation(program, 'uModel');
        const uTint = gl.getUniformLocation(program, 'uTint');

        function cubeData() {
          const faces = [
            [[-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5]],
            [[0.5, -0.5, -0.5], [-0.5, -0.5, -0.5], [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5]],
            [[-0.5, -0.5, -0.5], [-0.5, -0.5, 0.5], [-0.5, 0.5, 0.5], [-0.5, 0.5, -0.5]],
            [[0.5, -0.5, 0.5], [0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [0.5, 0.5, 0.5]],
            [[-0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5]],
            [[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5], [-0.5, -0.5, 0.5]],
          ];
          const out = [];
          for (const face of faces) {
            const corners = [face[0], face[1], face[2], face[0], face[2], face[3]];
            for (const p of corners) out.push(p[0], p[1], p[2], 1, 1, 1);
          }
          return new Float32Array(out);
        }

        function planeData() {
          const corners = [
            [-10, 0, 10], [10, 0, 10], [10, 0, -10],
            [-10, 0, 10], [10, 0, -10], [-10, 0, -10],
          ];
          const out = [];
          for (const p of corners) out.push(p[0], p[1], p[2], 0.18, 0.2, 0.26);
          return new Float32Array(out);
        }

        const cubeBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, cubeBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, cubeData(), gl.STATIC_DRAW);
        const planeBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, planeBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, planeData(), gl.STATIC_DRAW);

        const STRIDE = 24;
        function bindBuffer(buffer) {
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
          gl.enableVertexAttribArray(aPosition);
          gl.vertexAttribPointer(aPosition, 3, gl.FLOAT, false, STRIDE, 0);
          gl.enableVertexAttribArray(aColor);
          gl.vertexAttribPointer(aColor, 3, gl.FLOAT, false, STRIDE, 12);
        }

        function multiply(a, b) {
          const out = new Float32Array(16);
          for (let col = 0; col < 4; col++) {
            for (let row = 0; row < 4; row++) {
              out[col * 4 + row] =
                a[row] * b[col * 4] +
                a[4 + row] * b[col * 4 + 1] +
                a[8 + row] * b[col * 4 + 2] +
                a[12 + row] * b[col * 4 + 3];
            }
          }
          return out;
        }

        function perspective(fovy, aspect, near, far) {
          const f = 1 / Math.tan(fovy / 2);
          const nf = 1 / (near - far);
          return new Float32Array([
            f / aspect, 0, 0, 0,
            0, f, 0, 0,
            0, 0, (far + near) * nf, -1,
            0, 0, 2 * far * near * nf, 0,
          ]);
        }

        function lookAt(eye, center, up) {
          const z0 = eye[0] - center[0], z1 = eye[1] - center[1], z2 = eye[2] - center[2];
          let len = Math.hypot(z0, z1, z2) || 1;
          const z = [z0 / len, z1 / len, z2 / len];
          let x = [up[1] * z[2] - up[2] * z[1], up[2] * z[0] - up[0] * z[2], up[0] * z[1] - up[1] * z[0]];
          len = Math.hypot(x[0], x[1], x[2]) || 1;
          x = [x[0] / len, x[1] / len, x[2] / len];
          const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
          return new Float32Array([
            x[0], y[0], z[0], 0,
            x[1], y[1], z[1], 0,
            x[2], y[2], z[2], 0,
            -(x[0] * eye[0] + x[1] * eye[1] + x[2] * eye[2]),
            -(y[0] * eye[0] + y[1] * eye[1] + y[2] * eye[2]),
            -(z[0] * eye[0] + z[1] * eye[1] + z[2] * eye[2]),
            1,
          ]);
        }

        function modelAt(tx, ty, tz, scale) {
          return new Float32Array([
            scale, 0, 0, 0,
            0, scale, 0, 0,
            0, 0, scale, 0,
            tx, ty, tz, 1,
          ]);
        }

        const projection = perspective(Math.PI / 3, canvas.width / canvas.height, 0.1, 100);
        const view = lookAt([0, 12, 16], [0, 0, 0], [0, 1, 0]);
        const viewProjection = multiply(projection, view);
        const identityModel = modelAt(0, 0, 0, 1);

        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.enable(gl.DEPTH_TEST);

        function placeTarget() {
          let x = (Math.random() * 16) - 8;
          let z = (Math.random() * 16) - 8;
          if (Math.hypot(x - player.x, z - player.z) < 3) {
            x = -x || 4;
            z = -z || 4;
          }
          return { x, z };
        }

        function startRound() {
          if (rafId) cancelAnimationFrame(rafId);
          player.x = 0;
          player.z = 0;
          collected = 0;
          targets = Array.from({ length: 6 }, () => placeTarget());
          running = true;
          startedAt = performance.now();
          lastFrame = 0;
          scoreEl.textContent = '0 collected · ' + ROUND_SECONDS + 's';
          rafId = requestAnimationFrame(frame);
        }

        function finishRound() {
          if (!running) return;
          running = false;
          if (rafId) cancelAnimationFrame(rafId);
          rafId = 0;
          scoreEl.textContent = collected + ' collected · 0s';
          postScore(collected);
        }

        function frame(now) {
          if (!running) return;
          if (!lastFrame) lastFrame = now;
          const dt = Math.min(0.05, (now - lastFrame) / 1000);
          lastFrame = now;
          let dx = 0;
          let dz = 0;
          if (keys.has('a') || keys.has('ArrowLeft')) dx -= 1;
          if (keys.has('d') || keys.has('ArrowRight')) dx += 1;
          if (keys.has('w') || keys.has('ArrowUp')) dz -= 1;
          if (keys.has('s') || keys.has('ArrowDown')) dz += 1;
          player.x = Math.max(-9, Math.min(9, player.x + dx * 7 * dt));
          player.z = Math.max(-9, Math.min(9, player.z + dz * 7 * dt));

          for (let i = 0; i < targets.length; i++) {
            const target = targets[i];
            if (Math.hypot(player.x - target.x, player.z - target.z) < 1.15) {
              collected += 1;
              targets[i] = placeTarget();
            }
          }

          const elapsed = (now - startedAt) / 1000;
          const remaining = Math.max(0, ROUND_SECONDS - elapsed);
          scoreEl.textContent = collected + ' collected · ' + Math.ceil(remaining) + 's';

          gl.clearColor(0.035, 0.035, 0.043, 1);
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
          gl.uniformMatrix4fv(uProjection, false, viewProjection);

          bindBuffer(planeBuffer);
          gl.uniformMatrix4fv(uModel, false, identityModel);
          gl.uniform3f(uTint, 1, 1, 1);
          gl.drawArrays(gl.TRIANGLES, 0, 6);

          bindBuffer(cubeBuffer);
          gl.uniform3f(uTint, 0.55, 0.32, 0.95);
          gl.uniformMatrix4fv(uModel, false, modelAt(player.x, 0.5, player.z, 1));
          gl.drawArrays(gl.TRIANGLES, 0, 36);

          gl.uniform3f(uTint, 0.98, 0.75, 0.14);
          for (let i = 0; i < targets.length; i++) {
            const target = targets[i];
            const bob = 1 + Math.sin(now / 420 + i) * 0.12;
            gl.uniformMatrix4fv(uModel, false, modelAt(target.x, bob, target.z, 0.7));
            gl.drawArrays(gl.TRIANGLES, 0, 36);
          }

          if (elapsed >= ROUND_SECONDS) {
            finishRound();
            return;
          }
          rafId = requestAnimationFrame(frame);
        }

        window.addEventListener('keydown', (event) => {
          const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
          if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'a', 'd', 'w', 's'].includes(key)) {
            if (key.startsWith('Arrow')) event.preventDefault();
            keys.add(key);
          }
        });
        window.addEventListener('keyup', (event) => {
          const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
          keys.delete(key);
        });

        canvas.addEventListener('pointerdown', (event) => {
          dragging = true;
          lastPointer = { x: event.clientX, y: event.clientY };
          canvas.setPointerCapture(event.pointerId);
        });
        canvas.addEventListener('pointermove', (event) => {
          if (!dragging || !lastPointer) return;
          const dx = event.clientX - lastPointer.x;
          const dy = event.clientY - lastPointer.y;
          lastPointer = { x: event.clientX, y: event.clientY };
          player.x = Math.max(-9, Math.min(9, player.x + dx * 0.03));
          player.z = Math.max(-9, Math.min(9, player.z + dy * 0.03));
        });
        const endDrag = () => { dragging = false; lastPointer = null; };
        canvas.addEventListener('pointerup', endDrag);
        canvas.addEventListener('pointercancel', endDrag);

        restartBtn.addEventListener('click', startRound);

        loadScores();
        startRound();
      }
    }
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

// Save a finished round's score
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
  Cube Collector demo stores best scores in a \`scores\` table.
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
working" card, and the Cube Collector example (the demo markup in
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
