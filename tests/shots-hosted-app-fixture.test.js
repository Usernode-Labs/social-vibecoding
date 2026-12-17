'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer, HTML, INNER_HTML, INNER_PATH, NONCE } = require('../shots/hosted-app-fixture');

test('the shots hosted app is self-contained, healthy, and does not reflect launch credentials', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await fetch(`${origin}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const page = await fetch(`${origin}/?token=must-not-appear&un-theme=light`, {
      headers: { referer: 'https://paired-platform.example.invalid/private/path?token=secret' },
    });
    const body = await page.text();
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy');
    const directives = Object.fromEntries(csp.split(';').map((part) => {
      const value = part.trim();
      const name = value.split(/\s+/, 1)[0];
      return [name, value];
    }));
    assert.equal(directives['default-src'], "default-src 'none'");
    assert.equal(directives['style-src'], `style-src 'nonce-${NONCE}'`);
    assert.equal(directives['style-src-attr'], "style-src-attr 'unsafe-inline'");
    assert.equal(page.headers.get('referrer-policy'), 'origin');
    assert.match(body, /Hosted app frame/);
    assert.match(body, /\/usernode-bridge\/v1\/bridge\.js/);
    assert.match(body, /__usernode_locale/);
    assert.match(body, /__usernode_safe_area/);
    assert.match(body, /event\.source !== parent/);
    assert.match(body, /data-testid="shots-hosted-app-inner-link"/);
    assert.match(body, /href="\/inner"/);
    assert.doesNotMatch(body, /must-not-appear|paired-platform|private\/path/);

    const inner = await fetch(`${origin}${INNER_PATH}?token=must-not-appear`, {
      headers: { referer: 'https://paired-platform.example.invalid/private/path?token=secret' },
    });
    const innerBody = await inner.text();
    assert.equal(inner.status, 200);
    assert.equal(inner.headers.get('content-security-policy'), csp);
    assert.equal(inner.headers.get('referrer-policy'), 'origin');
    assert.equal(inner.headers.get('x-content-type-options'), 'nosniff');
    assert.match(innerBody, /Inner page/);
    assert.match(innerBody, /data-testid="shots-hosted-app-inner"/);
    assert.match(innerBody, /href="\/"/);
    assert.match(innerBody, /\/usernode-bridge\/v1\/bridge\.js/);
    assert.doesNotMatch(innerBody, /must-not-appear|paired-platform|private\/path/);

    const other = await fetch(`${origin}/other`);
    assert.equal(other.status, 404);

    assert.doesNotMatch(HTML, /https?:\/\//);
    assert.doesNotMatch(INNER_HTML, /https?:\/\//);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
