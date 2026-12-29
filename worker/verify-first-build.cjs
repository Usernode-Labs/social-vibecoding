'use strict';

// The conductor sends this file to a fresh worker without a project checkout.
// Only the driver sees credentials. Never follow redirects or allow a service
// worker to intercept the independent table observations.
// `hidden` names the tables whose rows only their own people see: the reader,
// who has nothing to do with the row, must then not get it.
// With no action, both people only open the app: it shows, what it reads
// loads, and nothing crashes. Nothing is filled in or pressed.
async function exercise(browser, { url, action, hidden = [], writer, reader }, stage = () => {}) {
  const marker = 'Check ' + require('node:crypto').randomUUID();
  const origin = new URL(url).origin;
  // The page can leave a fetch body unread. Read the exact upstream reply
  // we fulfilled instead of waiting for Chromium to drain it a second time.
  const writes = new WeakMap();
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const API = '/_homeroom/v1/', TABLES = '/_homeroom/v1/t/', FUNCTIONS = '/_homeroom/v1/f/';
  const nameOf = path => path.slice(TABLES.length).split('/')[0];
  // A server function answers what it likes, so the row it added is found by
  // reading the lists again: `added` stays false until then.
  let table, id, before, after, added = false, byFunction = false;
  async function visit(token, fn) {
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    try {
      const reads = [], found = [];
      const seen = { pending: 0, answers: new Map(), crashes: [] };
      await ctx.routeWebSocket('**/*', socket => socket.close());
      await ctx.route('**/*', async route => {
        const req = route.request();
        const target = new URL(req.url());
        if (target.origin !== origin || target.username || target.password || target.pathname === '/_homeroom/v1/live') {
          return route.abort();
        }
        seen.pending++;
        // What an app cannot do without: its data and its code. A picture, or
        // an address the page only tries, may be missing.
        const needed = target.pathname.startsWith(API) || ['script', 'stylesheet'].includes(req.resourceType());
        try {
          // Shared platform assets bypass the gate and require no credential.
          const headers = { ...req.headers() };
          if (!/^\/usernode-(bridge|native|tailwind)\//.test(target.pathname)) headers.authorization = 'DraftProbe ' + token;
          const reply = await route.fetch({ headers,
            maxRedirects: 0, timeout: 10000 });
          if (needed) seen.answers.set(target.pathname, reply.status());
          if (reply.status() >= 300 && reply.status() < 400) return await route.abort();
          if (req.method() === 'POST' || req.method() === 'PATCH') writes.set(req, reply);
          if (added && req.method() === 'GET' && reply.ok() && target.pathname.startsWith(TABLES)
              && (!table || [table, table + '/' + id].includes(target.pathname))) {
            const body = await reply.json();
            const rows = Array.isArray(body.rows) ? body.rows : [body];
            if (table) reads.push(...rows);
            else found.push(...rows.filter(holds).map(row => ({ row, table: TABLES + nameOf(target.pathname) })));
          }
          await route.fulfill({ response: reply });
        } catch {
          if (needed) seen.answers.set(target.pathname, 0);
          await route.abort().catch(() => {});
        } finally { seen.pending--; }
      });
      const page = await ctx.newPage();
      page.on('pageerror', () => seen.crashes.push(true));
      // A screen React gave up on is caught by the router, which shows its own
      // error there: only the Error in the console tells.
      page.on('console', msg => {
        if (msg.type() === 'error') seen.crashes.push(...msg.args().map(a => a.evaluate(v => v instanceof Error).catch(() => false)));
      });
      page.setDefaultTimeout(8000);
      stage('navigation');
      if (!(await page.goto(url, { waitUntil: 'domcontentloaded' }))?.ok()) throw new Error('Document unavailable');
      const row = page.getByRole('listitem').or(page.getByRole('row')).or(page.getByRole('article')).filter({ hasText: marker });
      await fn(page, row, reads, found, seen);
    } finally { await ctx.close(); }
  }
  function holds(r) { return !!r && Object.values(r).includes(marker); }
  const matching = r => holds(r) && r.id === id;
  const changed = r => matching(r) && Object.keys(after).some(k =>
    !['created_at', 'updated_at'].includes(k) && after[k] !== before[k] && after[k] === r[k]);
  if (!action) {
    for (const person of [writer, reader]) {
      await visit(person, async (page, _row, _reads, _found, seen) => {
        stage('opening');
        // Settled: a second with nothing on the way. An app that keeps asking
        // is judged on its latest answers instead.
        const until = Date.now() + 20000;
        for (let quiet = 0; quiet < 5 && Date.now() < until;) {
          await page.waitForTimeout(200);
          quiet = seen.pending ? 0 : quiet + 1;
        }
        if ((await Promise.all(seen.crashes)).includes(true)) throw new Error('The page crashed');
        for (const [path, status] of seen.answers) {
          // A server function may refuse, and one row may be gone. A list may
          // not, nor the app's own code.
          const answered = path.startsWith(FUNCTIONS) ? status < 500 : status === 404 && /^\/_homeroom\/v1\/t\/[^/]+\/./.test(path);
          if (!status || (status >= 400 && !answered)) throw new Error('Something did not load');
        }
        if (!(await page.locator('body').innerText()).trim()) throw new Error('The page is empty');
      });
    }
    return;
  }
  await visit(writer, async page => {
    stage('form');
    if (action.open) await button(page, action.open).click();
    for (const [i, f] of action.fields.entries()) {
      await page.getByLabel(f.label, { exact: true }).fill(i === 0 ? marker :
        f.type === 'number' ? '2' : f.type === 'date' ? '2030-01-01' : 'Example');
    }
    stage('create');
    const [response] = await Promise.all([page.waitForResponse(r => r.request().method() === 'POST'
      && /^\/_homeroom\/v1\/[tf]\/[A-Za-z][A-Za-z0-9_]*$/.test(new URL(r.url()).pathname)
      && r.request().postData()?.includes(marker)), button(page, action.submit).click()]);
    if (!response.ok()) throw new Error('Create failed');
    added = true;
    const path = new URL(response.url()).pathname;
    if (path.startsWith(FUNCTIONS)) return;
    table = path;
    const body = await writes.get(response.request()).json();
    before = body.rows ? body.rows.find(holds) : body;
    id = before?.id;
    if (!id || !matching(before)) throw new Error('Create failed');
  });
  await visit(writer, async (page, row, reads, found) => {
    stage('reload');
    await row.waitFor();
    if (!table) {
      // One that only its own people may read is the one to check, if any is.
      const at = found.find(f => hidden.includes(nameOf(f.table))) || found[0];
      if (!at?.row.id) throw new Error('Missing fresh read');
      ({ table, row: before } = at);
      id = before.id;
      reads.push(before);
    }
    if (!reads.some(matching)) throw new Error('Missing fresh read');
    if (!action.transition) return;
    stage('transition');
    if (await row.getByText(action.result, { exact: true }).isVisible()) throw new Error('Already complete');
    const [response] = await Promise.all([page.waitForResponse(r => {
      const path = new URL(r.url()).pathname;
      return (r.request().method() === 'PATCH' && path === table + '/' + id) || (r.request().method() === 'POST' && path.startsWith(FUNCTIONS));
    }), button(row, action.transition).click()]);
    if (!response.ok()) throw new Error('Transition failed');
    // What a function changed may be in another table: a fresh page then has
    // to show its result, below.
    byFunction = response.request().method() === 'POST';
    if (byFunction) return;
    after = await writes.get(response.request()).json();
    if (!changed(after)) throw new Error('Transition failed');
  });
  const confirm = label => async (_page, row, reads) => {
    stage(label);
    await row.waitFor();
    if (action.transition) await row.getByText(action.result, { exact: true }).waitFor();
    if (!reads.some(action.transition && !byFunction ? changed : matching)) throw new Error('Missing shared read');
  };
  if (action.transition) await visit(writer, confirm('result'));
  await visit(reader, hidden.includes(nameOf(table)) ? async (page, row, reads) => {
    stage('sharing');
    // Asked for directly, whatever the page itself reads, with proof that
    // this person may read the table at all.
    const got = await page.evaluate(async ([list, one]) => {
      const all = await fetch(list);
      return { listed: all.status, rows: (await all.json()).rows, one: (await fetch(one)).status };
    }, [table, table + '/' + id]);
    if (got.listed !== 200 || !Array.isArray(got.rows) || got.one !== 404) throw new Error('Unexpected read');
    if ([...got.rows, ...reads].some(r => r?.id === id) || await row.count()) throw new Error('Somebody else sees the row');
  } : confirm('sharing'));
}

async function main() {
  let phase = 'startup';
  try {
    await run(value => { phase = value; });
  } catch {
    console.log('FAILED ' + phase);
    process.exitCode = 1;
  }
}

async function run(stage) {
  const spec = JSON.parse(process.env.DRAFT_PROBE);
  delete process.env.DRAFT_PROBE;
  const { chromium } = require('/usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright');
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  try { await exercise(browser, spec, stage); } finally { await browser.close(); }
  console.log('VERIFIED ' + spec.challenge);
}

module.exports = { exercise };
