'use strict';

// #7501, #7516: a request filed on the platform and the bot's place in its
// line are one write. The create route opens a transaction, inserts the
// request, owes the bot's look on that same connection, commits, settles the
// debt (at most 3 s), pushes "created" and only then answers 201. So the
// first answer already shows the request In progress ("Waiting its turn"),
// and a failed owe still files the request and records an incident.
//
// The router's handler is driven directly, as close-issue-proposal.test.js
// does, with a fake pool, a fake connection and a fake workflow runtime.
//
// Run with: node --test tests/request-filing-owe.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const APP = {
  id: 9, slug: 'demo', name: 'Demo', repo_url: 'https://github.com/owner/demo',
  view_visibility: 'public', collab_visibility: 'public',
};

function makeHarness({ oweThrows = false } = {}) {
  const order = [];
  const state = { projected: false, work: null, incidents: [] };
  let client = null;

  const platform = {
    async botOwed(db, payload) {
      order.push('OWED');
      assert.equal(db, client, 'the debt is appended on the request\'s own connection');
      if (oweThrows) throw new Error('append failed');
      return 1;
    },
    async settleBotOwed(eventId, waitMs) {
      order.push('settle');
      assert.equal(eventId, 1);
      assert.equal(waitMs, 3000, 'the answer waits at most 3 s');
      // The runtime projected the queue row: the request is in line now.
      state.projected = true;
      const { derive } = require('../src/services/work-state');
      state.work = derive({
        app_id: 9, issue_number: 77, mode: 'live', queue_id: 1,
        enqueued_at: new Date().toISOString(), queue_place: 1, verdict: null, run_at: null,
      });
      return { status: 'accepted' };
    },
    async botRefresh() { order.push('wake'); },
    async botActivityNow() {},
    async fileProposal() {},
    async botRequestState() { return null; },
    async adminApplyProposal() { return { status: 200, body: {} }; },
  };

  const pool = {
    async query(sql, params) {
      const s = String(sql);
      if (/SELECT key, value FROM platform_settings WHERE key = ANY/.test(s)) {
        return { rows: [{ key: 'homeroom_bot_mode', value: 'live' }] };
      }
      if (/\$1::int IS NULL OR id = \$1/.test(s)) {
        return { rows: [APP] };
      }
      if (/INSERT INTO events/.test(s)) {
        state.incidents.push(JSON.parse(params[4]));
        return { rows: [] };
      }
      return { rows: [] };
    },
    async connect() {
      client = {
        async query(sql, params) {
          const s = String(sql);
          if (s === 'BEGIN' || s === 'COMMIT') { order.push(s); return { rows: [] }; }
          if (/^SAVEPOINT|^RELEASE SAVEPOINT|^ROLLBACK TO SAVEPOINT/.test(s)) {
            if (/^ROLLBACK TO SAVEPOINT/.test(s)) order.push(s);
            return { rows: [] };
          }
          if (/INSERT INTO issues/.test(s)) {
            order.push('INSERT');
            return { rows: [{ id: 5, app_id: 9, github_issue_number: 77, title: 'Dark mode' }] };
          }
          if (/INSERT INTO wf_events/.test(s)) {
            order.push('append-on-client');
            if (oweThrows) throw new Error('append failed');
            return { rows: [{ id: 1 }] };
          }
          return pool.query(sql, params);
        },
        release() { order.push('release'); },
      };
      return client;
    },
  };

  return { order, state, pool, platform };
}

function loadRoute(harness, { pushIssueUpdate }) {
  const ids = {
    pool: require.resolve('../src/db/pool'),
    ws: require.resolve('../src/services/ws'),
    github: require.resolve('../src/services/github'),
    appAccess: require.resolve('../src/services/app-access'),
    notifications: require.resolve('../src/services/notifications'),
    platform: require.resolve('../src/workflow/platform.ts'),
    subject: require.resolve('../src/routes/issues'),
  };
  const orig = {};
  for (const [k, id] of Object.entries(ids)) orig[k] = require.cache[id];
  const stub = (id, exports) => {
    require.cache[id] = { id, filename: id, loaded: true, paths: [], exports };
  };
  stub(ids.pool, { getPool: () => harness.pool });
  stub(ids.ws, {
    sendSystemMessage: async () => {},
    pushIssueUpdate,
    pushAppUpdate: () => {},
  });
  stub(ids.github, {
    isEnabled: () => true,
    safeMention: (text) => text,
    createIssue: async () => ({ number: 77 }),
  });
  stub(ids.appAccess, {
    ACCESS_COLUMNS: '*',
    issueCollabGuard: () => (_req, _res, next) => next(),
    getAppForUser: async () => APP,
  });
  stub(ids.notifications, { notifyIssueFiled: () => {} });
  stub(ids.platform, harness.platform);

  delete require.cache[ids.subject];
  // The bot module is required lazily by the handler; load it under the
  // same stubs, fresh, so the fake runtime is the one it reaches.
  delete require.cache[require.resolve('../src/services/homeroom-bot')];
  const subject = require('../src/routes/issues');
  const router = subject.issueRoutes({});
  const restore = () => {
    for (const [k, id] of Object.entries(ids)) {
      if (orig[k]) require.cache[id] = orig[k]; else delete require.cache[id];
    }
    delete require.cache[ids.subject];
    delete require.cache[require.resolve('../src/services/homeroom-bot')];
  };
  return { subject, router, restore };
}

function routeHandler(router, path, method = 'post') {
  for (const layer of router.stack) {
    if (layer.route && layer.route.path === path && layer.route.methods[method]) {
      return layer.route.stack[layer.route.stack.length - 1].handle;
    }
  }
  throw new Error(`${method} ${path} route not found`);
}

function mockRes(order, state) {
  return {
    statusCode: 200,
    body: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) {
      order.push('201');
      // Whatever the queue shows at the answer is what the first paint shows.
      state.sawProjection = state.projected;
      this.body = b;
      return this;
    },
  };
}

async function fileRequest(harness, { pushIssueUpdate = null } = {}) {
  const pushes = [];
  const { router, restore } = loadRoute(harness, {
    pushIssueUpdate: (data) => { harness.order.push('created'); pushes.push(data); if (pushIssueUpdate) pushIssueUpdate(data); },
  });
  try {
    const handler = routeHandler(router, '/api/apps/:slug/issues');
    const req = {
      params: { slug: APP.slug },
      user: { id: 5, username: 'alice' },
      body: { title: 'Dark mode', description: 'Please add one.' },
    };
    const res = mockRes(harness.order, harness.state);
    await handler(req, res);
    return { res, pushes };
  } finally {
    restore();
  }
}

test('#7516: the request and the bot\'s place in line are one write, answered last', async () => {
  const harness = makeHarness();
  const { res } = await fileRequest(harness);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.issue.id, 5);
  assert.deepEqual(harness.order, ['BEGIN', 'INSERT', 'OWED', 'COMMIT', 'release', 'settle', 'wake', 'created', '201'],
    'the INSERT and its owe commit together; settle, the created push and the answer follow');
  assert.equal(harness.state.sawProjection, true, 'the 201 is sent only once the runtime projected the queue row');
  assert.deepEqual([harness.state.work.stage, harness.state.work.line.code], ['reading', 'queued'],
    'the first answer shows the request waiting its turn (In progress), never Take a look');
  assert.deepEqual(harness.state.incidents, []);
});

test('#7516: a failed owe still files the request, answers 201 and records an incident', async () => {
  const harness = makeHarness({ oweThrows: true });
  const { res } = await fileRequest(harness);
  assert.equal(res.statusCode, 201, 'the request is kept');
  assert.equal(res.body.issue.id, 5);
  assert.ok(harness.order.includes('ROLLBACK TO SAVEPOINT bot_filing_owe'),
    'the savepoint keeps the INSERT alive');
  assert.equal(harness.state.projected, false, 'no debt was taken, so nothing is settled');
  assert.deepEqual(harness.order.slice(-2), ['created', '201']);
  assert.deepEqual(
    [harness.state.incidents[0].kind, harness.state.incidents[0].issueNumber, harness.state.incidents[0].step],
    ['bot_filing_unqueued', 77, 'append'],
    'the miss is recorded for admins, and the refresh picks the request up',
  );
});
