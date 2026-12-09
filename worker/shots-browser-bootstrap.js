#!/usr/bin/env node
'use strict';

// Exchange short-lived app identity JWTs for ordinary browser storage state
// before the model process starts. The runner unsets the raw tokens
// immediately afterward; MCP receives only the cookie/local-storage state in
// a private file and the model has no filesystem or shell tool in shots
// mode. The guest browser is never signed in: its state is empty, so it
// sees what a visitor who is not signed in sees.

const fs = require('node:fs/promises');
const path = require('node:path');
const { SessionBootstrapError, bootstrapInternalSession } = require('./session-bootstrap');
const { loadTrustedHostedAppOrigins } = require('./shots-hosted-origins');

const reportedPersona = (persona) => (
  persona === 'member' ? 'member' : persona === 'full_admin' ? 'full_admin'
    : persona === 'guest' ? 'guest' : persona === 'invited_member' ? 'invited_member'
      : persona === 'invited_member_listed' ? 'invited_member_listed'
        : persona === 'caught_up_member' ? 'caught_up_member'
          : persona === 'newcomer' ? 'newcomer'
            : persona === 'newcomer_waitlist' ? 'newcomer_waitlist' : 'admin'
);
// The newcomers (#4105): accounts made a moment ago, whose storage starts empty.
const NEWCOMER_PERSONAS = new Set(['newcomer', 'newcomer_waitlist']);
// What the guest browser starts from: no cookie and no storage on any origin.
const SIGNED_OUT_STATE = '{"cookies":[],"origins":[]}\n';

function reportAuth(persona, side, bootstrap, sessionCookiePresent) {
  // Only fixed booleans and status cross the worker boundary. The token,
  // session cookie, URLs, and response body stay inside this process.
  process.stdout.write(`__USERNODE_SHOTS_BROWSER__ ${JSON.stringify({
    kind: 'auth_bootstrap',
    persona: reportedPersona(persona),
    side,
    attempted: bootstrap.attempted === true,
    cookieAlreadyPresent: bootstrap.cookieAlreadyPresent === true,
    sessionCookieInstalled: bootstrap.sessionCookieInstalled === true,
    sessionCookiePresent,
    ...(Number.isInteger(bootstrap.responseStatus) ? { responseStatus: bootstrap.responseStatus } : {}),
  })}\n`);
}

// THE DEMO DATA HOMEROOM'S OWN COPIES MAKE ON FIRST VIEW. A copy of Homeroom
// writes the staging Messages fixture for a person the first time they list
// their conversations with ?demo=1 (routes/conversations.js, staging-
// messages.ensureFixtures): its conversations, their unread messages and a
// dozen bell notifications. Opening the Homeroom bot's DM then adds a card
// the bot is working on, and one more (ensureDemoUnderWayCard). Made by the
// shots agent's own first such views, they landed on each side at a
// different moment of the walk, or on one side only, so one side's bell
// counted them and the other's did not (15 and 16 in #4460's shots, 27 on a
// phone screen). Each signed-in persona asks for them here instead, in the
// client's order, on both sides, before the agent starts, so both copies
// hold them from the first shot. Each side's own server makes them, from its
// own revision. Best effort: a revision without a route answers with an
// error, and nothing else happens.
const DEMO_DATA_REQUESTS = Object.freeze([
  Object.freeze({ method: 'GET', path: '/api/conversations?demo=1' }),
  Object.freeze({ method: 'POST', path: '/api/conversations/homeroom-bot/activity?demo=1' }),
]);

// Only on the platform's own pairs (SHOTS_PLATFORM_ASSETS is '0' exactly
// there: services/worker.js; the shots proxy reads it the same way), and only
// for a run whose paths can show the demo: a start path, testing path or
// declared check with ?demo=1 (SHOTS_NAVIGATION_HINTS). A child app's server
// never sees these requests, and a run with no demo path anywhere keeps the
// bell as quiet as the demo states keep it.
const DEMO_PATH = /[?&]demo=1(?:[&#]|$)/;
function warmsDemoData(env = process.env) {
  if (env.SHOTS_PLATFORM_ASSETS !== '0') return false;
  let hints;
  try { hints = JSON.parse(env.SHOTS_NAVIGATION_HINTS || '{}') || {}; } catch { return false; }
  return ['intentPaths', 'testingPaths', 'declaredPaths'].some((key) => Array.isArray(hints[key])
    && hints[key].some((route) => typeof route === 'string' && DEMO_PATH.test(route)));
}

async function warmDemoData(context, origin, report = () => {}) {
  for (const { method, path: route } of DEMO_DATA_REQUESTS) {
    let response = null;
    try {
      response = await context.request.fetch(new URL(route, origin).href, {
        method, failOnStatusCode: false, maxRedirects: 0, timeout: 10_000,
      });
      const status = response.status();
      report({ outcome: status >= 200 && status < 300 ? 'ok' : 'http_error', httpStatus: status });
    } catch {
      report({ outcome: 'network_error' });
    } finally {
      await response?.dispose?.().catch(() => {});
    }
  }
}

// Where the bootstrap was when it failed. A failure used to reach the run as
// one generic line, "shots browser authentication failed", which three
// production runs on 2026-09-30 carried and nothing more: the success event
// above is only written after a sign-in works. The failure is now reported
// the same way, from fixed values only.
const FAILURE_STAGES = Object.freeze({
  configure: 'reading its configuration',
  launch: 'starting the browser',
  exchange: 'exchanging the sign-in token',
  navigate: 'opening the app',
  cookie: 'keeping the session cookie',
  hosted_catalog: 'listing hosted apps',
  storage_state: 'saving the browser state',
  allowlist: 'writing the hosted-app allowlist',
});

// Classified from the error, never copied from it: a Playwright message can
// carry the token-bearing navigation URL.
function errorClass(error) {
  const text = `${error?.name || ''} ${error?.message || ''}`;
  if (/TimeoutError|Timeout \d+ms exceeded/.test(text)) return 'timeout';
  if (/net::ERR_|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up/.test(text)) return 'network';
  if (/(Target page, context or browser has been closed|browser has been closed|Browser closed)/i.test(text)) {
    return 'browser_closed';
  }
  return 'other';
}

function failureEvent(error, progress = {}) {
  const bootstrap = progress.bootstrap || {};
  const code = error instanceof SessionBootstrapError && /^[a-z_]{1,40}$/.test(String(error.code || ''))
    ? error.code : null;
  return {
    kind: 'auth_bootstrap',
    outcome: 'error',
    ...(progress.persona ? { persona: reportedPersona(progress.persona) } : {}),
    ...(progress.side === 'base' || progress.side === 'head' ? { side: progress.side } : {}),
    failureStage: Object.prototype.hasOwnProperty.call(FAILURE_STAGES, progress.stage)
      ? progress.stage : 'configure',
    ...(code ? { failureCode: code } : {}),
    errorClass: errorClass(error),
    ...(typeof bootstrap.attempted === 'boolean' ? { attempted: bootstrap.attempted } : {}),
    ...(Number.isInteger(bootstrap.responseStatus) ? { responseStatus: bootstrap.responseStatus } : {}),
  };
}

// One line for the run's failure reason, from the event's fixed values.
function failureSummary(event) {
  const who = [event.persona, event.side].filter(Boolean).join(' on ');
  const detail = [
    event.failureCode || event.errorClass,
    Number.isInteger(event.responseStatus) ? `HTTP ${event.responseStatus}` : null,
  ].filter(Boolean).join(', ');
  return `shots browser authentication failed${who ? ` (${who})` : ''}`
    + ` while ${FAILURE_STAGES[event.failureStage]}: ${detail}`;
}

// How many personas sign in at once (SHOTS_BOOTSTRAP_CONCURRENCY, 1 to 8;
// 3 by default: the ordinary signed-in personas all at once). One context and
// two page loads each, in one Chromium.
function personaConcurrency(env = process.env) {
  const value = Number.parseInt(env.SHOTS_BOOTSTRAP_CONCURRENCY || '', 10);
  return Number.isSafeInteger(value) && value >= 1 && value <= 8 ? value : 3;
}

// Runs `task` over `items`, at most `limit` at a time, and rejects with the
// first error once every started task has settled (no task is left running
// against a browser the caller is about to close).
async function eachLimited(items, limit, task) {
  const queue = [...items];
  let firstError = null;
  const lanes = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length && !firstError) {
      const item = queue.shift();
      try { await task(item); } catch (error) { if (!firstError) firstError = error; }
    }
  });
  await Promise.all(lanes);
  if (firstError) throw firstError;
}

// One persona: its sign-in on each side, in order, in its own context, then
// its storage state. `memberCatalogs` gets the member's hosted-app catalog of
// each side at that side's index.
async function bootstrapPersona({
  browser, persona, token, origins, outputDir, listedHomeKey, warmDemo, memberCatalogs, progress,
}) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    for (const [index, origin] of origins.entries()) {
      const url = new URL('/', origin);
      url.searchParams.set('token', token);
      const bootstrap = {};
      progress.side = index === 0 ? 'base' : 'head';
      progress.bootstrap = bootstrap;
      progress.stage = 'exchange';
      // Use the same token-to-session exchange as deterministic replay.
      // Navigating alone loses a Secure session cookie on private HTTP.
      await bootstrapInternalSession(context, origin, url.href, token, bootstrap);
      progress.stage = 'navigate';
      const page = await context.newPage();
      await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const final = new URL(page.url());
      if (final.origin !== origin) {
        throw new SessionBootstrapError('cross_origin_navigation', 'Shots authentication left its private origin.');
      }
      if (persona === 'invited_member_listed' && listedHomeKey) {
        // This member has been Home before: the app remembers it in this
        // browser's storage, which the saved state carries forward.
        await page.evaluate((key) => {
          localStorage.setItem(key, String(Date.now()));
        }, listedHomeKey);
      }
      if (NEWCOMER_PERSONAS.has(persona)) {
        // A newcomer's first run starts as a fresh browser would (#4105):
        // whatever this one load left in storage is dropped, so the saved
        // state carries only the session cookie.
        await page.evaluate(() => {
          localStorage.clear();
          sessionStorage.clear();
        });
      }
      await page.close();
      progress.stage = 'cookie';
      const sessionCookiePresent = (await context.cookies(origin)).some((cookie) =>
        cookie.name === 'session' || (origin.startsWith('https:') && cookie.name === '__Host-usernode_session'));
      reportAuth(persona, index === 0 ? 'base' : 'head', bootstrap, sessionCookiePresent);
      if (bootstrap.sessionCookieInstalled && !sessionCookiePresent) {
        throw new SessionBootstrapError('session_bootstrap_failed', 'The shots browser did not retain its private session cookie.');
      }
      if (persona === 'member') {
        progress.stage = 'hosted_catalog';
        const side = index === 0 ? 'base' : 'head';
        memberCatalogs[index] = await loadTrustedHostedAppOrigins(context, origin, (result) => {
          process.stdout.write(`__USERNODE_SHOTS_BROWSER__ ${JSON.stringify({
            kind: 'hosted_app_catalog', side, ...result,
          })}\n`);
        }, process.env.SHOTS_RUN_ID);
      }
      if (warmDemo) {
        const side = index === 0 ? 'base' : 'head';
        await warmDemoData(context, origin, (result) => {
          process.stdout.write(`__USERNODE_SHOTS_BROWSER__ ${JSON.stringify({
            kind: 'demo_data', persona: reportedPersona(persona), side, ...result,
          })}\n`);
        });
      }
    }
    progress.stage = 'storage_state';
    progress.side = null;
    progress.bootstrap = null;
    const target = path.join(outputDir, `${persona}.json`);
    await context.storageState({ path: target });
    await fs.chmod(target, 0o600);
  } finally { await context.close(); }
}

async function main(progress) {
  const { chromium } = require('/usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright');
  const origins = JSON.parse(process.env.SHOTS_ALLOWED_ORIGINS || '[]').map((value) => new URL(value).origin);
  const outputDir = String(process.env.SHOTS_BROWSER_STATE_DIR || '');
  const proxy = String(process.env.SHOTS_PROXY_SERVER || '');
  // The personas that sign in. The guest has no token to exchange (its
  // optional guest token is the proxy's alone), so none is required for it.
  const personas = {
    member: String(process.env.SHOTS_MEMBER_TOKEN || ''),
    read_only_admin: String(process.env.SHOTS_ADMIN_TOKEN || ''),
    full_admin: String(process.env.SHOTS_FULL_ADMIN_TOKEN || ''),
  };
  // The invited fixtures' browsers (#4437) join only when this run carries
  // their tokens: a run whose declared changes name them, on the platform's
  // own copies.
  if (process.env.SHOTS_INVITED_MEMBER_TOKEN) {
    personas.invited_member = String(process.env.SHOTS_INVITED_MEMBER_TOKEN);
  }
  if (process.env.SHOTS_INVITED_MEMBER_LISTED_TOKEN) {
    personas.invited_member_listed = String(process.env.SHOTS_INVITED_MEMBER_LISTED_TOKEN);
  }
  // The caught-up member (#7382) joins the same way: its demo state, installed
  // on the platform's own paired copies, wrote the matching account.
  if (process.env.SHOTS_CAUGHT_UP_MEMBER_TOKEN) {
    personas.caught_up_member = String(process.env.SHOTS_CAUGHT_UP_MEMBER_TOKEN);
  }
  // The newcomers (#4105) too: resetPair made their accounts on both copies.
  if (process.env.SHOTS_NEWCOMER_TOKEN) {
    personas.newcomer = String(process.env.SHOTS_NEWCOMER_TOKEN);
  }
  if (process.env.SHOTS_NEWCOMER_WAITLIST_TOKEN) {
    personas.newcomer_waitlist = String(process.env.SHOTS_NEWCOMER_WAITLIST_TOKEN);
  }
  if (origins.length !== 2 || !outputDir || !proxy || Object.values(personas).some((value) => !value)) {
    throw new Error('Shots browser bootstrap configuration is incomplete.');
  }
  // Where the listed invited member's browser records that it has been
  // Home (public/js/app.js reads it on its own origin): its storage state
  // must carry it on both origins, so the app treats it past its first
  // visit. The first-visit persona's state carries none, by leaving it out.
  const listedHomeKey = String(process.env.SHOTS_LISTED_HOME_KEY || '');
  const hostedFile = path.resolve(outputDir, 'hosted-origins.json');
  if (!process.env.SHOTS_HOSTED_ORIGINS_FILE
      || path.resolve(process.env.SHOTS_HOSTED_ORIGINS_FILE) !== hostedFile) {
    throw new Error('Shots hosted-app catalog path does not match the private browser state directory.');
  }
  await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
  const memberCatalogs = [];
  const warmDemo = warmsDemoData();
  progress.stage = 'launch';
  const browser = await chromium.launch({
    channel: 'chromium', headless: true, proxy: { server: proxy },
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    // Each persona signs in in a browser context of its own, so the
    // personas are independent: they sign in side by side, at most
    // personaConcurrency() at once, instead of one after another (on
    // Homeroom's own copies each sign-in opens the whole shell on both
    // sides, several seconds each, all on the agent's clock). Within a
    // persona the two sides still go one after the other, in one context, as
    // before. Each persona keeps its own progress; the first to fail is the
    // one the failure names.
    let failed = false;
    await eachLimited(Object.entries(personas), personaConcurrency(), async ([persona, token]) => {
      const own = { stage: 'exchange', persona, side: null, bootstrap: null };
      try {
        await bootstrapPersona({
          browser, persona, token, origins, outputDir, listedHomeKey, warmDemo, memberCatalogs, progress: own,
        });
      } catch (error) {
        if (!failed) {
          failed = true;
          Object.assign(progress, own);
        }
        throw error;
      }
    });
    progress.persona = 'guest';
    progress.stage = 'storage_state';
    const guestState = path.join(outputDir, 'guest.json');
    await fs.writeFile(guestState, SIGNED_OUT_STATE, { mode: 0o600 });
    await fs.chmod(guestState, 0o600);
    progress.stage = 'allowlist';
    progress.persona = null;
    const hostedApps = [...(memberCatalogs[0] || new Map())]
      .filter(([origin, slug]) => memberCatalogs[1]?.get(origin) === slug)
      .map(([origin, slug]) => ({ origin, slug }))
      .sort((a, b) => a.slug.localeCompare(b.slug));
    const stagedHostedFile = `${hostedFile}.${process.pid}.tmp`;
    await fs.writeFile(stagedHostedFile, `${JSON.stringify({
      version: 2, baseOrigin: origins[0], headOrigin: origins[1], apps: hostedApps,
    })}\n`, { mode: 0o600, flag: 'wx' });
    await fs.rename(stagedHostedFile, hostedFile);
    process.stdout.write(`__USERNODE_SHOTS_BROWSER__ ${JSON.stringify({
      kind: 'hosted_app_allowlist', count: hostedApps.length,
    })}\n`);
  } finally { await browser.close(); }
}

async function run() {
  const progress = { stage: 'configure', persona: null, side: null, bootstrap: null };
  try {
    await main(progress);
  } catch (error) {
    // Playwright errors may include a token-bearing navigation URL. Only
    // fixed values cross the worker boundary: the event joins the run's
    // trace, and the summary becomes its failure reason (run-cc.sh reads it
    // from SHOTS_BOOTSTRAP_FAILURE_FILE).
    const event = failureEvent(error, progress);
    process.stdout.write(`__USERNODE_SHOTS_BROWSER__ ${JSON.stringify(event)}\n`);
    const summary = failureSummary(event);
    process.stderr.write(`${summary}\n`);
    if (process.env.SHOTS_BOOTSTRAP_FAILURE_FILE) {
      await fs.writeFile(process.env.SHOTS_BOOTSTRAP_FAILURE_FILE, summary, { mode: 0o600 }).catch(() => {});
    }
    process.exit(1);
  }
}

if (require.main === module) run();

module.exports = {
  FAILURE_STAGES, SIGNED_OUT_STATE, DEMO_DATA_REQUESTS, bootstrapPersona, eachLimited, personaConcurrency, errorClass, failureEvent, failureSummary, warmsDemoData, warmDemoData,
};
