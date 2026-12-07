'use strict';

// The admin console's project search and the field that uses it: Admin ›
// Wasm runtime's two Add fields suggest projects as an admin types any part
// of a name or slug (frontend/src/features/admin/admin-project-field.tsx),
// from GET /api/admin/project-search (src/services/project-search.js).
//
// The field is RUN here: admin-project-field.tsx bundled as it ships,
// against a hand-stepped React (effects included, which
// renderToStaticMarkup never runs) and a fake fetch, the keys pressed on the
// element tree it returns. The search and its route run against a real
// PostgreSQL with the full schema when one is reachable (TEST_DATABASE_URL,
// or a local postgres); without one that test is skipped.
//
// Run with: node --test tests/admin-project-search.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsx, renderToHtml, createElement } = require('./lib/render-tsx');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FIELD = 'frontend/src/features/admin/admin-project-field.tsx';

// ── A React small enough to step through ─────────────────────────────────
// Hooks only: the JSX runtime stays React's own, so a render returns the
// element tree, whose handlers the test calls as the browser would.

function createFakeReact() {
  const slots = [];
  let cursor = 0;
  let renderFn = null;
  let scheduled = false;
  let unmounted = false;
  let passive = [];
  const changed = (prev, next) =>
    !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));
  const slot = (init) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = init();
    return slots[i];
  };
  function render() {
    cursor = 0;
    passive = [];
    renderFn();
    for (const run of passive) run();
  }
  function schedule() {
    if (scheduled || unmounted) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!unmounted) render();
    });
  }
  const React = {
    useRef: (current) => slot(() => ({ current })),
    useState(initial) {
      const s = slot(() => {
        const state = { value: initial };
        state.set = (next) => {
          const value = typeof next === 'function' ? next(state.value) : next;
          if (Object.is(value, state.value)) return;
          state.value = value;
          schedule();
        };
        return state;
      });
      return [s.value, s.set];
    },
    useEffect(effect, deps) {
      const s = slot(() => ({ fresh: true, deps: undefined, cleanup: undefined }));
      if (!s.fresh && !changed(s.deps, deps)) return;
      s.fresh = false;
      s.deps = deps;
      passive.push(() => {
        if (typeof s.cleanup === 'function') s.cleanup();
        s.cleanup = effect();
      });
    },
  };
  return {
    React,
    mount(fn) { renderFn = fn; render(); },
    unmount() {
      unmounted = true;
      for (const s of slots) if (s && typeof s.cleanup === 'function') s.cleanup();
    },
  };
}

// The element tree's nodes, depth first.
function* nodes(element) {
  if (Array.isArray(element)) { for (const child of element) yield* nodes(child); return; }
  if (!element || typeof element !== 'object' || !element.props) return;
  yield element;
  yield* nodes(element.props.children);
}
const find = (tree, pred) => [...nodes(tree)].find(pred) || null;
const text = (element) => [...nodes(element)].flatMap((n) => [n.props.children].flat())
  .filter((c) => typeof c === 'string' || typeof c === 'number').join('');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Past the field's 150 ms beat, and every update after the answer.
const settle = () => wait(220);
const flush = () => new Promise((resolve) => setImmediate(resolve));

// ── The pure parts ───────────────────────────────────────────────────────

test('what the field offers: what matches the text now, the named one first, never a listed project', () => {
  const { namesProject, matchesProject, offeredProjects } = loadTsx(FIELD);
  const color = { id: 7, slug: 'the-best-color-f989c5', name: 'The Best Color' };
  const friends = { id: 8, slug: 'best-friends', name: 'Best Friends' };
  const listed = [{ id: 3, slug: 'listed-one' }];
  assert.equal(namesProject(' The-Best-Color-F989C5 ', color), true, 'a slug, case and spaces aside');
  assert.equal(namesProject('7', color), true, 'an id');
  assert.equal(namesProject('best', color), false, 'part of one is not its name');
  assert.equal(namesProject('', color), false);
  const found = [color, { id: 3, slug: 'listed-one', name: 'Listed One' }, friends];
  assert.deepEqual(offeredProjects('best', found, listed).map((p) => p.id), [7, 8], 'the listed one is left out');
  assert.deepEqual(offeredProjects('listed-one', found, listed), [], 'typed whole, a listed slug offers nothing');
  assert.deepEqual(offeredProjects('3', found, listed), [], 'nor does its id');
  // As the search matches: an id whole, any part of a slug or a name.
  assert.equal(matchesProject('7', color), true);
  assert.equal(matchesProject('F989', color), true);
  assert.equal(matchesProject('best co', color), true);
  assert.equal(matchesProject('friends', color), false);
  // An older answer offers only what still matches what is typed now.
  assert.deepEqual(offeredProjects('best-fr', found, listed).map((p) => p.id), [8]);
  assert.deepEqual(offeredProjects('42', found, listed), [], 'an unrelated text keeps none of it');
  // The project the text names exactly comes first, whatever the search's order.
  const abc = { id: 11, slug: 'abc', name: 'Abc' };
  const ab = { id: 12, slug: 'ab', name: 'Ab' };
  assert.deepEqual(offeredProjects('AB', [abc, ab], []).map((p) => p.id), [12, 11]);
});

test('the field draws as a combobox that has nothing to offer yet', () => {
  const { ProjectAddField } = loadTsx(FIELD);
  const html = renderToHtml(createElement(ProjectAddField, {
    id: 'admin-wasm-production-add', placeholder: 'Project name, slug or id', disabled: false, listed: [], onAdd() {},
  }));
  assert.match(html, /<input[^>]*id="admin-wasm-production-add"/);
  assert.match(html, /role="combobox"/);
  assert.match(html, /aria-autocomplete="list"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-controls="admin-wasm-production-add-suggestions"/);
  assert.match(html, /autoComplete="off"|autocomplete="off"/);
  assert.match(html, /placeholder="Project name, slug or id"/);
  assert.doesNotMatch(html, /role="listbox"/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Add<\/button>/, 'Add waits for something typed');
});

// ── The field, run ───────────────────────────────────────────────────────

const PROJECTS = [
  { id: 7, slug: 'the-best-color-f989c5', name: 'The Best Color' },
  { id: 3, slug: 'listed-one', name: 'Listed One' },
  { id: 8, slug: 'best-friends', name: 'Best Friends' },
];

test('the field suggests projects as you type, and the keys and the pointer pick one', async (t) => {
  const fake = createFakeReact();
  const { ProjectAddField } = loadTsx(FIELD, { stubs: { react: fake.React } });
  const asked = [];
  // A query fetch answers when the test says, so a late answer can be staged.
  const held = new Map();
  const json = (status, body) => ({
    ok: status >= 200 && status < 300, status,
    headers: { get: () => 'application/json' },
    json: async () => body,
  });
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    asked.push(url);
    const search = /^\/api\/admin\/project-search\?q=(.*)$/.exec(url);
    if (search) {
      const q = decodeURIComponent(search[1]).toLowerCase();
      if (held.has(q)) await held.get(q).promise;
      return json(200, { projects: PROJECTS.filter((p) => String(p.id) === q || p.slug.includes(q) || p.name.toLowerCase().includes(q)) });
    }
    const app = /^\/api\/apps\/([^/?]+)$/.exec(url);
    const known = app && PROJECTS.find((p) => p.slug === decodeURIComponent(app[1]));
    return known ? json(200, { app: { id: known.id, slug: known.slug } }) : json(404, { error: 'App not found' });
  };
  const added = [];
  let tree = null;
  fake.mount(() => {
    tree = ProjectAddField({
      id: 'f', placeholder: 'Project name, slug or id', disabled: false,
      listed: [{ id: 3, slug: 'listed-one' }],
      onAdd: async (id) => { added.push(id); },
    });
  });
  t.after(() => { fake.unmount(); global.fetch = realFetch; });

  const input = () => find(tree, (n) => n.props.id === 'f');
  const list = () => find(tree, (n) => n.props.role === 'listbox');
  const options = () => [...nodes(list())].filter((n) => n.props.role === 'option');
  const alert = () => find(tree, (n) => n.props.role === 'alert');
  const type = async (value) => {
    input().props.onFocus();
    input().props.onChange({ currentTarget: { value } });
    await flush();
  };
  const key = async (name) => {
    let prevented = false;
    input().props.onKeyDown({ key: name, preventDefault() { prevented = true; } });
    await flush();
    return prevented;
  };

  await t.test('part of a name lists the matching projects by name and slug, the listed one left out', async () => {
    await type('best');
    await settle();
    assert.ok(asked.includes('/api/admin/project-search?q=best'));
    assert.equal(list().props.id, 'f-suggestions');
    assert.equal(list().props['aria-label'], 'Projects matching best');
    assert.deepEqual(options().map((o) => o.props['data-admin-project']), [7, 8]);
    assert.match(text(options()[0]), /The Best Color.*the-best-color-f989c5/);
    assert.equal(input().props['aria-expanded'], true);
    assert.equal(input().props['aria-activedescendant'], 'f-suggestions-0', 'the first is lit');
    assert.equal(options()[0].props['aria-selected'], true);
  });

  await t.test('arrows move and wrap, Escape closes, ArrowDown opens again', async () => {
    assert.equal(await key('ArrowDown'), true);
    assert.equal(input().props['aria-activedescendant'], 'f-suggestions-1');
    await key('ArrowDown');
    assert.equal(input().props['aria-activedescendant'], 'f-suggestions-0', 'past the end is the start');
    await key('ArrowUp');
    assert.equal(input().props['aria-activedescendant'], 'f-suggestions-1', 'before the start is the end');
    assert.equal(await key('Escape'), true);
    assert.equal(list(), null);
    assert.equal(input().props['aria-expanded'], false);
    await key('ArrowDown');
    await settle();
    assert.equal(options().length, 2, 'ArrowDown opens it again');
  });

  await t.test('Enter adds the lit project and empties the field', async () => {
    await key('ArrowDown');
    assert.equal(input().props['aria-activedescendant'], 'f-suggestions-1');
    assert.equal(await key('Enter'), true);
    await flush();
    assert.deepEqual(added, [8]);
    assert.equal(input().props.value, '');
    assert.equal(list(), null);
  });

  await t.test('the pointer takes one on mousedown, before the field blurs', async () => {
    await type('color');
    await settle();
    let prevented = false;
    options()[0].props.onMouseDown({ preventDefault() { prevented = true; } });
    await flush();
    assert.equal(prevented, true, 'the field keeps its focus');
    assert.deepEqual(added, [8, 7]);
  });

  await t.test('an exact slug typed and Enter adds that project, listed or not', async () => {
    await type('the-best-color-f989c5');
    await settle();
    await key('Enter');
    await flush();
    assert.deepEqual(added.slice(-1), [7], 'its own suggestion comes first');

    await type('listed-one');
    await settle();
    assert.equal(list(), null, 'a listed project is never offered');
    await key('Enter');
    await flush(); await flush();
    assert.ok(asked.includes('/api/apps/listed-one'), 'looked up as before');
    assert.deepEqual(added.slice(-1), [3], 'which changes nothing on the list');
  });

  await t.test('an id with no suggestion is added as typed, and an unknown name says so', async () => {
    await type('42');
    await settle();
    assert.equal(list(), null);
    await key('Enter');
    await flush();
    assert.deepEqual(added.slice(-1), [42]);

    const before = added.length;
    await type('nope');
    await settle();
    await key('Enter');
    await flush(); await flush();
    assert.equal(added.length, before);
    assert.equal(text(alert()), 'No project called nope.');
    await type('nop');
    assert.equal(alert(), null, 'typing again clears it');
  });

  await t.test('Enter right after typing, before the newer answer, never takes an older suggestion', async () => {
    await type('best');
    await settle();
    assert.deepEqual(options().map((o) => o.props['data-admin-project']), [7, 8]);
    await key('ArrowDown');
    await type('best-friends');
    assert.deepEqual(options().map((o) => o.props['data-admin-project']), [8],
      'what no longer matches goes at once, and the first is lit again');
    assert.equal(input().props['aria-activedescendant'], 'f-suggestions-0');
    await key('Enter');
    await flush();
    assert.deepEqual(added.slice(-1), [8]);

    await type('best');
    await settle();
    await type('42');
    assert.equal(list(), null, 'a text the last answer does not match offers nothing');
    await key('Enter');
    await flush();
    assert.deepEqual(added.slice(-1), [42], 'and Enter adds what is typed');
    await settle();
  });

  await t.test('a late answer to an older query never replaces a newer one', async () => {
    let release;
    // "b" would answer both projects; "friends" answers one.
    held.set('b', { promise: new Promise((resolve) => { release = resolve; }) });
    await type('b');
    await settle();
    assert.ok(asked.includes('/api/admin/project-search?q=b'), 'the older query is out');
    await type('friends');
    await settle();
    assert.deepEqual(options().map((o) => o.props['data-admin-project']), [8]);
    release();
    await settle();
    assert.deepEqual(options().map((o) => o.props['data-admin-project']), [8], 'still the newer answer');
  });

  await t.test('the list closes when the field loses focus', async () => {
    input().props.onBlur();
    await flush();
    assert.equal(list(), null);
  });
});

// ── Where it is used, and how it looks ────────────────────────────────────

test('both Wasm runtime Add fields are the project field, fed what each list already holds', () => {
  const wasm = read('frontend/src/features/admin/admin-wasm.tsx');
  assert.match(wasm, /import \{ ProjectAddField \} from '\.\/admin-project-field\.tsx';/);
  assert.match(wasm, /<ProjectAddField\s+id="admin-wasm-production-add"[\s\S]{0,200}listed=\{data\.apps\}/);
  assert.match(wasm, /<ProjectAddField id="admin-wasm-previews-add"[\s\S]{0,200}listed=\{data\.projects\}/);
  assert.doesNotMatch(wasm, /function AddField\(/, 'the plain field is gone');
  const field = read(FIELD);
  assert.match(field, /export const PROJECT_SEARCH_PATH = '\/api\/admin\/project-search';/);
  assert.match(field, /if \(mine !== seq\.current\) return;/);
  assert.doesNotMatch(field, /@\/components\/ui/, 'admin code draws from the console\'s own parts');
});

test('every suggestion list in the console is one recipe, drawn in option A', () => {
  const consoleJs = read('frontend/src/features/admin/admin-console.js');
  assert.match(consoleJs, /suggestList: 'adm-suggest absolute /);
  assert.match(consoleJs, /suggestOption: 'adm-suggest-opt /);
  for (const rel of [FIELD, 'frontend/src/features/admin/admin-user-field.tsx']) {
    const src = read(rel);
    assert.match(src, /role="listbox"[^>]*className=\{AdminUI\.suggestList\}|className=\{AdminUI\.suggestList\}/, `${rel} draws its list with the recipe`);
    assert.match(src, /className=\{AdminUI\.suggestOption\}/, `${rel} draws its options with the recipe`);
  }
  const css = read('public/css/app.css');
  const block = css.slice(css.indexOf('/* THE CONSOLE IN OPTION A'), css.indexOf('/* END OF THE CONSOLE IN OPTION A. */'));
  assert.match(block, /#admin-screen \.adm-suggest \{ border: 1px solid var\(--stk-line\);[^}]*box-shadow: var\(--stk-edge\);/);
  assert.match(block, /#admin-screen \.adm-suggest-opt\[aria-selected="true"\] \{ background: /);
});

// ── Against PostgreSQL ───────────────────────────────────────────────────

test('against PostgreSQL: the search and its admin route', { timeout: 180000 }, async (t) => {
  const { Pool } = require('pg');
  const express = require('express');
  const dsn = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';
  const admin = new Pool({ connectionString: dsn, connectionTimeoutMillis: 2000 });
  admin.on('error', () => {});
  try { await admin.query('SELECT 1'); } catch (err) {
    await admin.end();
    if (process.env.TEST_DATABASE_URL) throw err;
    t.skip('PostgreSQL unavailable; set TEST_DATABASE_URL to require this check');
    return;
  }
  const name = `project_search_${crypto.randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(dsn);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: String(url), max: 4 });
  pool.on('error', () => {});
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });
  await require('../src/db/schema-migrations').applySchemaWithLockRetry(pool);
  await require('../src/db/reference-data').seedReferenceData(pool);

  const projectSearch = require('../src/services/project-search');
  const make = async (appName, slug) => (await pool.query(
    'INSERT INTO apps (name, slug) VALUES ($1, $2) RETURNING id', [appName, slug])).rows[0].id;
  const color = await make('The Best Color', 'the-best-color-f989c5');
  const friends = await make('Best Friends', 'best-friends');
  const colorful = await make('Colorful', 'colorful');
  const sale = await make('Fifty % off', 'fifty-off');
  for (let i = 0; i < 10; i += 1) await make(`Pile ${i}`, `zz-pile-${i}`);
  const slugs = (rows) => rows.map((r) => r.slug);

  await t.test('any part of a name or slug, case ignored; what starts with it first', async () => {
    assert.deepEqual(slugs(await projectSearch.searchProjects(pool, 'COLOR')), ['colorful', 'the-best-color-f989c5']);
    assert.deepEqual(slugs(await projectSearch.searchProjects(pool, 'best')), ['best-friends', 'the-best-color-f989c5'],
      'a slug that starts with it before one that only holds it');
    assert.deepEqual(slugs(await projectSearch.searchProjects(pool, 'f989')), ['the-best-color-f989c5'], 'part of a slug');
    const [first] = await projectSearch.searchProjects(pool, 'colorful');
    assert.deepEqual(first, { id: colorful, slug: 'colorful', name: 'Colorful' }, 'each answer is its id, slug and name');
  });

  await t.test('an exact slug or id comes first', async () => {
    assert.equal((await projectSearch.searchProjects(pool, 'Best-Friends'))[0].id, friends);
    assert.equal((await projectSearch.searchProjects(pool, String(color)))[0].id, color);
    assert.deepEqual(await projectSearch.searchProjects(pool, '9999999999'), [], 'a number too long for an id matches nothing');
  });

  await t.test('LIKE wildcards are literal, and nothing typed is nothing found', async () => {
    assert.deepEqual(slugs(await projectSearch.searchProjects(pool, '%')), ['fifty-off']);
    assert.equal(sale > 0, true);
    assert.deepEqual(await projectSearch.searchProjects(pool, '_'), []);
    assert.deepEqual(await projectSearch.searchProjects(pool, '   '), []);
    assert.deepEqual(await projectSearch.searchProjects(pool, undefined), []);
    assert.deepEqual(await projectSearch.searchProjects(pool, ['best']), [], 'a repeated ?q= is no query');
  });

  await t.test('a few at most', async () => {
    assert.equal((await projectSearch.searchProjects(pool, 'zz-pile')).length, projectSearch.SEARCH_LIMIT);
  });

  await t.test('the route answers every admin, view-only ones too, and turns anyone else away', async () => {
    const poolMod = require('../src/db/pool');
    const prior = poolMod.getPool;
    poolMod.getPool = () => pool;
    const { adminRoutes } = require('../src/routes/admin');
    let viewer = { id: 1, username: 'viewer', isAdmin: true, canAdminWrite: false, adminReadonly: true };
    const app = express();
    app.use((req, _res, next) => { req.user = viewer; next(); });
    app.use(adminRoutes({ jwtSecret: 'test' }));
    poolMod.getPool = prior;
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      let res = await fetch(`${base}/api/admin/project-search?q=best`);
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).projects.map((p) => p.slug), ['best-friends', 'the-best-color-f989c5']);
      res = await fetch(`${base}/api/admin/project-search`);
      assert.deepEqual(await res.json(), { projects: [] });
      // adminMiddleware, mounted on /api/admin, turns anyone else away as it
      // does on every console route.
      viewer = { id: 2, username: 'member', isAdmin: false };
      res = await fetch(`${base}/api/admin/project-search?q=best`, { redirect: 'manual' });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), '/');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
