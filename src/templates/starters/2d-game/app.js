(function () {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') || '';
  const tokenHeaders = token ? { 'x-usernode-token': token } : {};

  async function api(path, options) {
    const opts = Object.assign({ method: 'GET' }, options || {});
    const headers = Object.assign({}, tokenHeaders, opts.headers || {});
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, Object.assign({}, opts, { headers: headers }));
    let data = null;
    try { data = await res.json(); } catch (e) { /* non-JSON error */ }
    if (!res.ok) {
      const message = data && data.error ? data.error : 'Something went wrong. Try again.';
      throw new Error(message);
    }
    return data || {};
  }

  const W = 480;
  const H = 360;
  const ROUND_MS = 30000;
  const SHIP_Y = H - 34;
  const canvas = document.getElementById('game-canvas');
  const ctx = canvas.getContext('2d');
  const scoreEl = document.getElementById('score');
  const bestEl = document.getElementById('best');
  const errorEl = document.getElementById('game-error');
  const playBtn = document.getElementById('play-btn');
  const leftBtn = document.getElementById('left-btn');
  const rightBtn = document.getElementById('right-btn');
  const scoresList = document.getElementById('scores-list');

  const keys = { left: false, right: false };
  let best = 0;
  let score = 0;
  let playing = false;
  let roundEnds = 0;
  let lastTime = 0;
  let nextStarAt = 0;
  let nextRockAt = 0;
  let shipX = W / 2;
  let items = [];
  let frameId = 0;

  function showError(message) {
    errorEl.textContent = message || '';
    errorEl.classList.toggle('hidden', !message);
  }

  function addScore(amount) {
    score = Math.max(0, score + amount);
    scoreEl.textContent = String(score);
  }

  function drawStar(x, y, radius, color) {
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i < 10; i += 1) {
      const r = i % 2 === 0 ? radius : radius * 0.45;
      const angle = (Math.PI / 5) * i - Math.PI / 2;
      const px = Math.cos(angle) * r;
      const py = Math.sin(angle) * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0b1020';
    ctx.fillRect(0, 0, W, H);

    items.forEach(function (item) {
      if (item.kind === 'star') {
        drawStar(item.x, item.y, 11, '#fde68a');
      } else {
        ctx.fillStyle = '#a1a1aa';
        ctx.beginPath();
        ctx.arc(item.x, item.y, 11, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#71717a';
        ctx.beginPath();
        ctx.arc(item.x - 3, item.y - 3, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    ctx.fillStyle = '#c4b5fd';
    ctx.beginPath();
    ctx.moveTo(shipX, SHIP_Y - 16);
    ctx.lineTo(shipX - 16, SHIP_Y + 12);
    ctx.lineTo(shipX + 16, SHIP_Y + 12);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#7c3aed';
    ctx.beginPath();
    ctx.arc(shipX, SHIP_Y + 4, 4, 0, Math.PI * 2);
    ctx.fill();
  }

  function spawn(kind) {
    const item = {
      kind: kind,
      x: 20 + Math.random() * (W - 40),
      y: -20,
      vy: (kind === 'star' ? 95 + Math.random() * 65 : 115 + Math.random() * 65),
    };
    items.push(item);
  }

  function step(now) {
    if (!playing) return;
    const dt = Math.min(0.05, (now - lastTime) / 1000);
    lastTime = now;

    if (keys.left) shipX -= 285 * dt;
    if (keys.right) shipX += 285 * dt;
    shipX = Math.max(18, Math.min(W - 18, shipX));

    if (now >= nextStarAt) {
      spawn('star');
      nextStarAt = now + 420 + Math.random() * 340;
    }
    if (now >= nextRockAt) {
      spawn('rock');
      nextRockAt = now + 820 + Math.random() * 560;
    }

    const remaining = [];
    items.forEach(function (item) {
      item.y += item.vy * dt;
      const caught = item.y >= SHIP_Y - 14 && item.y <= SHIP_Y + 24 && Math.abs(item.x - shipX) < 27;
      if (caught) {
        addScore(item.kind === 'star' ? 1 : -2);
        return;
      }
      if (item.y < H + 30) remaining.push(item);
    });
    items = remaining;

    if (now >= roundEnds) {
      endRound();
      return;
    }

    draw();
    frameId = window.requestAnimationFrame(step);
  }

  async function loadScores() {
    try {
      const data = await api('/api/scores');
      best = Number(data.best) || 0;
      bestEl.textContent = String(best);
      scoresList.textContent = '';
      const top = Array.isArray(data.top) ? data.top : [];
      if (!top.length) {
        const empty = document.createElement('li');
        empty.className = 'text-zinc-500';
        empty.textContent = 'No scores yet.';
        scoresList.appendChild(empty);
        return;
      }
      top.forEach(function (row, index) {
        const li = document.createElement('li');
        li.className = 'flex items-center justify-between gap-3';
        const name = document.createElement('span');
        name.className = 'truncate';
        name.textContent = (index + 1) + '. ' + row.username;
        const points = document.createElement('span');
        points.className = 'shrink-0 font-mono tabular-nums text-zinc-300';
        points.textContent = String(row.best);
        li.appendChild(name);
        li.appendChild(points);
        scoresList.appendChild(li);
      });
    } catch (err) {
      showError(err.message);
    }
  }

  async function submitScore(finalScore) {
    try {
      const data = await api('/api/scores', { method: 'POST', body: JSON.stringify({ score: finalScore }) });
      if (data && typeof data.best === 'number') {
        best = data.best;
        bestEl.textContent = String(best);
      }
      await loadScores();
    } catch (err) {
      showError(err.message);
    }
  }

  function endRound() {
    playing = false;
    window.cancelAnimationFrame(frameId);
    playBtn.disabled = false;
    playBtn.textContent = 'Play again';
    void submitScore(score);
  }

  function startRound() {
    if (playing) return;
    showError('');
    score = 0;
    scoreEl.textContent = '0';
    shipX = W / 2;
    items = [];
    const now = performance.now();
    playing = true;
    lastTime = now;
    roundEnds = now + ROUND_MS;
    nextStarAt = now + 280;
    nextRockAt = now + 760;
    playBtn.disabled = true;
    playBtn.textContent = 'Playing…';
    draw();
    frameId = window.requestAnimationFrame(step);
  }

  function setKey(which, down) {
    if (which === 'left') keys.left = down;
    else keys.right = down;
  }

  window.addEventListener('keydown', function (event) {
    const key = event.key.toLowerCase();
    if (key === 'arrowleft' || key === 'a') {
      setKey('left', true);
      if (playing) event.preventDefault();
    } else if (key === 'arrowright' || key === 'd') {
      setKey('right', true);
      if (playing) event.preventDefault();
    }
  });
  window.addEventListener('keyup', function (event) {
    const key = event.key.toLowerCase();
    if (key === 'arrowleft' || key === 'a') setKey('left', false);
    else if (key === 'arrowright' || key === 'd') setKey('right', false);
  });
  window.addEventListener('blur', function () {
    keys.left = false;
    keys.right = false;
  });

  function holdButton(button, which) {
    button.addEventListener('pointerdown', function (event) {
      event.preventDefault();
      setKey(which, true);
      if (button.setPointerCapture && event.pointerId != null) {
        try { button.setPointerCapture(event.pointerId); } catch (e) { /* ignore */ }
      }
    });
    ['pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture'].forEach(function (name) {
      button.addEventListener(name, function () { setKey(which, false); });
    });
  }

  holdButton(leftBtn, 'left');
  holdButton(rightBtn, 'right');
  playBtn.addEventListener('click', startRound);

  draw();
  loadScores();
})();
