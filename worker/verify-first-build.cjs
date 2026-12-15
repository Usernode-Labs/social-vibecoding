'use strict';

// The conductor sends this file to a fresh worker without a project checkout.
// Only the driver sees credentials. Never follow redirects or allow a service
// worker to intercept the independent table observations.
async function exercise(browser, { url, action, writer, reader }) {
  const marker = 'Check ' + require('node:crypto').randomUUID();
  const origin = new URL(url).origin;
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  let table, id, before, after;
  async function visit(token, fn) {
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    try {
      const reads = [];
      await ctx.routeWebSocket('**/*', socket => socket.close());
      await ctx.route('**/*', async route => {
        const req = route.request();
        const target = new URL(req.url());
        if (target.origin !== origin || target.username || target.password || target.pathname === '/_homeroom/v1/live') {
          return route.abort();
        }
        try {
          const reply = await route.fetch({ headers: { ...req.headers(), authorization: 'DraftProbe ' + token },
            maxRedirects: 0, timeout: 10000 });
          if (reply.status() >= 300 && reply.status() < 400) return await route.abort();
          if (table && req.method() === 'GET' && reply.ok() && [table, table + '/' + id].includes(target.pathname)) {
            const body = await reply.json();
            reads.push(...(Array.isArray(body.rows) ? body.rows : [body]));
          }
          await route.fulfill({ response: reply });
        } catch { await route.abort().catch(() => {}); }
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(8000);
      if (!(await page.goto(url, { waitUntil: 'domcontentloaded' }))?.ok()) throw new Error('Document unavailable');
      const row = page.getByRole('listitem').or(page.getByRole('row')).or(page.getByRole('article')).filter({ hasText: marker });
      await fn(page, row, reads);
    } finally { await ctx.close(); }
  }
  const matching = r => r && r.id === id && Object.values(r).includes(marker);
  const changed = r => matching(r) && Object.keys(after).some(k =>
    !['created_at', 'updated_at'].includes(k) && after[k] !== before[k] && after[k] === r[k]);
  await visit(writer, async page => {
    if (action.open) await button(page, action.open).click();
    for (const [i, f] of action.fields.entries()) {
      await page.getByLabel(f.label, { exact: true }).fill(i === 0 ? marker :
        f.type === 'number' ? '2' : f.type === 'date' ? '2030-01-01' : 'Example');
    }
    const [response] = await Promise.all([page.waitForResponse(r => r.request().method() === 'POST'
      && /^\/_homeroom\/v1\/t\/[a-z][a-z0-9_]*$/.test(new URL(r.url()).pathname)
      && r.request().postData()?.includes(marker)), button(page, action.submit).click()]);
    table = new URL(response.url()).pathname;
    const body = await response.json();
    before = body.rows ? body.rows.find(r => Object.values(r).includes(marker)) : body;
    id = before?.id;
    if (!response.ok() || !id || !matching(before)) throw new Error('Create failed');
  });
  await visit(writer, async (page, row, reads) => {
    await row.waitFor();
    if (!reads.some(matching)) throw new Error('Missing fresh read');
    if (!action.transition) return;
    if (await row.getByText(action.result, { exact: true }).isVisible()) throw new Error('Already complete');
    const [response] = await Promise.all([page.waitForResponse(r => r.request().method() === 'PATCH'
      && new URL(r.url()).pathname === table + '/' + id), button(row, action.transition).click()]);
    after = await response.json();
    if (!response.ok() || !changed(after)) throw new Error('Transition failed');
  });
  const confirm = async (_page, row, reads) => {
    await row.waitFor();
    if (action.transition) await row.getByText(action.result, { exact: true }).waitFor();
    if (!reads.some(action.transition ? changed : matching)) throw new Error('Missing shared read');
  };
  if (action.transition) await visit(writer, confirm);
  await visit(reader, confirm);
}

async function main() {
  const spec = JSON.parse(process.env.DRAFT_PROBE);
  delete process.env.DRAFT_PROBE;
  const { chromium } = require('/usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright');
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  try { await exercise(browser, spec); } finally { await browser.close(); }
  console.log('VERIFIED ' + spec.challenge);
}

module.exports = { exercise };
