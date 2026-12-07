'use strict';
// The app both backings of `homeroom/state` are tested with: a notes-like
// counter whose count is cached in `homeroom/state`, never in a module
// variable. The e2e harness builds it for the Wasm runner (beside a
// server.js that hands it SQL), and tests/homeroom-state.test.js serves it
// on Node with the platform's copy (app-runtime/homeroom, with an
// in-memory count). The checks are
// state-checks.js, the same for both.
//
// routes(app, { state, count, press, slow, boot }): `count()` reads the
// number of presses, `press()` adds one, `slow()` takes 300 ms, `boot` names
// this instance.
function routes(app, { state, count, press, slow, boot }) {
  const TTL = { ttlMs: 60000 };
  app.post('/api/press', async (_req, res) => { await press(); res.json({ ok: true }); });
  app.get('/api/count', async (_req, res) => res.json({ n: await state.cached('count', TTL, count), boot }));
  // The count read, then 300 ms more before it is stored (a slow page).
  app.get('/api/count-slow', async (_req, res) => {
    const n = await state.cached('count', TTL, async () => { await state.incr('computes', 1, TTL); const n = await count(); await slow(); return n; });
    res.json({ n, boot });
  });
  app.get('/api/computes', async (_req, res) => res.json({ n: (await state.get('computes')) || 0 }));
  app.get('/api/wait', async (_req, res) => { await slow(); res.json({ boot }); });
  app.post('/api/hit', async (_req, res) => res.json({ n: await state.incr('hits', 1, TTL) }));
  app.get('/api/hits', async (_req, res) => res.json({ n: (await state.get('hits')) || 0 }));
  app.get('/api/big', async (_req, res) => res.json({ size: (await state.cached('big', TTL, async () => 'x'.repeat(2 << 20))).length }));
  app.get('/api/upstream', async (req, res) => res.json(await state.cached('upstream', { ttlMs: 60000, onWrite: 'keep' }, async () => ({ v: req.query.v }))));
  app.post('/api/upstream/refresh', async (_req, res) => { await state.del('upstream'); res.json({ ok: true }); });
  // A write outside /api/.
  app.post('/press', async (_req, res) => { await press(); res.json({ ok: true }); });
  // A write that fails clears nothing.
  app.post('/api/press-refused', async (_req, res) => { await press(); res.status(400).json({ refused: true }); });
  app.get('/api/me', async (req, res) => res.json(await state.cached('me', { ttlMs: 60000, scope: 'user' }, async () => ({ as: req.query.as }))));
  app.get('/api/signed-in', async (req, res) => res.json(await state.cached('signed-in', { ttlMs: 60000, scope: 'signed-in' }, async () => ({ as: req.query.as }))));
  // A compute() that fails is not stored: the next one runs.
  app.get('/api/flaky', async (req, res) => {
    try {
      res.json(await state.cached('flaky', TTL, async () => { if (req.query.fail) throw new Error('upstream down'); return { ok: req.query.v }; }));
    } catch (e) {
      res.status(502).json({ error: e.message });
    }
  });
  app.get('/api/kv', async (_req, res) => {
    const v = { a: [1] };
    await state.set('obj', v, TTL);
    v.a.push(2);
    const got = await state.get('obj');
    got.a.push(3);
    const again = await state.get('obj');
    const lock1 = await state.setIfAbsent('lock', true, TTL);
    const lock2 = await state.setIfAbsent('lock', true, TTL);
    await state.set('online:b', { name: 'b' }, TTL);
    await state.set('online:a', { name: 'a' }, TTL);
    await state.set('offline:c', { name: 'c' }, TTL);
    const online = await state.list('online:');
    await state.del('obj');
    const gone = await state.get('obj');
    const errors = {};
    const caught = async (name, f) => { try { await f(); errors[name] = null; } catch (e) { errors[name] = e.message; } };
    await caught('noTtl', () => state.set('x', 1));
    await caught('tooLong', () => state.set('x', 1, { ttlMs: 2 * 86400000 }));
    await caught('longKey', () => state.set('k'.repeat(513), 1, TTL));
    await caught('bigValue', () => state.set('x', 'x'.repeat(2 << 20), TTL));
    await state.set('word', 'w', TTL);
    await caught('notNumber', () => state.incr('word', 1, TTL));
    await state.set('huge', 1.7e308, TTL);
    await caught('notFinite', () => state.incr('huge', 1.7e308, TTL));
    await caught('badBy', () => state.incr('n', NaN, TTL));
    await caught('noValue', () => state.set('x', undefined, TTL));
    await caught('badScope', () => state.cached('x', { ttlMs: 1000, scope: 'team' }, async () => 1));
    const n1 = await state.incr('n', 2, TTL);
    const n2 = await state.incr('n', TTL);
    res.json({ again, lock1, lock2, online, gone: gone === undefined, errors, incr: [n1, n2] });
  });
  // A short time to live ends.
  app.post('/api/brief', async (_req, res) => { await state.set('brief', 1, { ttlMs: 200 }); res.json({ ok: true }); });
  app.get('/api/brief', async (_req, res) => res.json({ v: (await state.get('brief')) ?? null }));
}

module.exports = { routes };
