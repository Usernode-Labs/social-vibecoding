import * as THREE from './vendor/three.module.js';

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

const ROUND_MS = 60000;
const ARENA = 10.5;
const GEM_COUNT = 8;
const canvas = document.getElementById('game-canvas');
const scoreEl = document.getElementById('score');
const bestEl = document.getElementById('best');
const errorEl = document.getElementById('game-error');
const playBtn = document.getElementById('play-btn');
const scoresList = document.getElementById('scores-list');

function showError(message) {
  errorEl.textContent = message || '';
  errorEl.classList.toggle('hidden', !message);
}

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(480, 360, false);
} catch (err) {
  showError('This game could not start on this device.');
  playBtn.disabled = true;
}

let scene;
let camera;
let ball;
let gems = [];
let score = 0;
let best = 0;
let playing = false;
let roundEnds = 0;
let lastTime = 0;
let frameId = 0;
const keys = { left: false, right: false, up: false, down: false };

if (renderer) {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x09090b);
  camera = new THREE.PerspectiveCamera(55, 480 / 360, 0.1, 100);
  camera.position.set(0, 9, 12);
  camera.lookAt(0, 0.8, 0);

  scene.add(new THREE.HemisphereLight(0xc4b5fd, 0x18181b, 1.2));
  const keyLight = new THREE.DirectionalLight(0xf4f4f5, 2.0);
  keyLight.position.set(6, 12, 8);
  scene.add(keyLight);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(24, 24),
    new THREE.MeshStandardMaterial({ color: 0x18181b, roughness: 0.9, metalness: 0.1 })
  );
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);

  const grid = new THREE.GridHelper(24, 24, 0x3f3f46, 0x27272a);
  grid.position.y = 0.02;
  scene.add(grid);

  const wallMaterial = new THREE.MeshStandardMaterial({ color: 0x3f3f46, roughness: 0.8 });
  const wallGeometryLong = new THREE.BoxGeometry(24.6, 1.2, 0.6);
  const wallGeometryShort = new THREE.BoxGeometry(0.6, 1.2, 24.6);
  const northWall = new THREE.Mesh(wallGeometryLong, wallMaterial);
  northWall.position.set(0, 0.6, -12);
  const southWall = new THREE.Mesh(wallGeometryLong, wallMaterial);
  southWall.position.set(0, 0.6, 12);
  const westWall = new THREE.Mesh(wallGeometryShort, wallMaterial);
  westWall.position.set(-12, 0.6, 0);
  const eastWall = new THREE.Mesh(wallGeometryShort, wallMaterial);
  eastWall.position.set(12, 0.6, 0);
  scene.add(northWall, southWall, westWall, eastWall);

  ball = new THREE.Group();
  const ballMesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.55, 24, 16),
    new THREE.MeshStandardMaterial({
      color: 0xc4b5fd,
      emissive: 0x7c3aed,
      emissiveIntensity: 1.4,
      roughness: 0.35,
    })
  );
  ball.add(ballMesh);
  const ballLight = new THREE.PointLight(0xc4b5fd, 2.5, 12);
  ballLight.position.set(0, 0.6, 0);
  ball.add(ballLight);
  ball.position.set(0, 0.55, 0);
  scene.add(ball);
}

const gemGeometry = renderer ? new THREE.OctahedronGeometry(0.38) : null;
const gemMaterial = renderer
  ? new THREE.MeshStandardMaterial({
    color: 0xfde68a,
    emissive: 0xd97706,
    emissiveIntensity: 0.9,
    roughness: 0.25,
  })
  : null;

function spawnGem() {
  if (!scene) return;
  const gem = new THREE.Mesh(gemGeometry, gemMaterial);
  const half = ARENA - 0.6;
  gem.position.set(
    (Math.random() * 2 - 1) * half,
    1.1,
    (Math.random() * 2 - 1) * half
  );
  gem.userData.baseY = 1.1;
  gem.userData.phase = Math.random() * Math.PI * 2;
  scene.add(gem);
  gems.push(gem);
}

function resetGems() {
  gems.forEach(function (gem) { scene.remove(gem); });
  gems = [];
  for (let i = 0; i < GEM_COUNT; i += 1) spawnGem();
}

function renderScene(now) {
  if (!renderer) return;
  gems.forEach(function (gem) {
    const t = (now || 0) * 0.001;
    gem.rotation.y = t * 1.4 + gem.userData.phase;
    gem.rotation.x = Math.sin(t + gem.userData.phase) * 0.25;
    gem.position.y = gem.userData.baseY + Math.sin(t * 2 + gem.userData.phase) * 0.12;
  });
  camera.position.set(ball.position.x, 9, ball.position.z + 12);
  camera.lookAt(ball.position.x, 0.8, ball.position.z);
  renderer.render(scene, camera);
}

function addScore(amount) {
  score += amount;
  scoreEl.textContent = String(score);
}

function step(now) {
  if (!playing || !renderer) return;
  const dt = Math.min(0.05, (now - lastTime) / 1000);
  lastTime = now;

  const speed = 7 * dt;
  if (keys.left) ball.position.x -= speed;
  if (keys.right) ball.position.x += speed;
  if (keys.up) ball.position.z -= speed;
  if (keys.down) ball.position.z += speed;
  ball.position.x = Math.max(-ARENA, Math.min(ARENA, ball.position.x));
  ball.position.z = Math.max(-ARENA, Math.min(ARENA, ball.position.z));

  for (let i = gems.length - 1; i >= 0; i -= 1) {
    const gem = gems[i];
    const dx = gem.position.x - ball.position.x;
    const dz = gem.position.z - ball.position.z;
    if (dx * dx + dz * dz < 0.85 * 0.85) {
      scene.remove(gem);
      gems.splice(i, 1);
      addScore(10);
      spawnGem();
    }
  }

  if (now >= roundEnds) {
    endRound();
    return;
  }

  renderScene(now);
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
  if (playing || !renderer) return;
  showError('');
  score = 0;
  scoreEl.textContent = '0';
  ball.position.set(0, 0.55, 0);
  resetGems();
  const now = performance.now();
  playing = true;
  lastTime = now;
  roundEnds = now + ROUND_MS;
  playBtn.disabled = true;
  playBtn.textContent = 'Playing…';
  renderScene(now);
  frameId = window.requestAnimationFrame(step);
}

function setKey(which, down) {
  keys[which] = down;
}

function keyWhich(key) {
  if (key === 'arrowleft' || key === 'a') return 'left';
  if (key === 'arrowright' || key === 'd') return 'right';
  if (key === 'arrowup' || key === 'w') return 'up';
  if (key === 'arrowdown' || key === 's') return 'down';
  return null;
}

window.addEventListener('keydown', function (event) {
  const which = keyWhich(event.key.toLowerCase());
  if (!which) return;
  setKey(which, true);
  if (playing) event.preventDefault();
});
window.addEventListener('keyup', function (event) {
  const which = keyWhich(event.key.toLowerCase());
  if (which) setKey(which, false);
});
window.addEventListener('blur', function () {
  keys.left = false;
  keys.right = false;
  keys.up = false;
  keys.down = false;
});

function holdButton(id, which) {
  const button = document.getElementById(id);
  if (!button) return;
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

holdButton('up-btn', 'up');
holdButton('down-btn', 'down');
holdButton('left-btn', 'left');
holdButton('right-btn', 'right');
playBtn.addEventListener('click', startRound);

if (renderer) {
  resetGems();
  renderScene(performance.now());
}
loadScores();
