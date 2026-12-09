#!/usr/bin/env node
'use strict';

// The shots' deterministic first pass (Dec 2026): before the shots agent's
// model starts, follow each declared change's steps on both copies with plain
// Playwright, and save its before and after shots the way the agent would.
// Only a change whose every step this reads with certainty, and whose after
// side shows every word of its hints.expectText, is shot here; anything else
// (a step in words this does not read, a target that is missing or not the
// only one on screen, a refusal or warning from Homeroom about the saved
// files) leaves the change to the model, which takes it as it always has.
// The model's turn (about 100 s of a run's 185, measured on 41 runs, 8 Dec
// 2026) is skipped altogether when every change was shot here.
//
// What it writes: the shots, through the same control plane the shots
// bridge saves to (worker/shots-mcp.js; Homeroom runs every check on them it
// runs on the agent's), the list of changes it shot in SHOTS_REPLAY_DONE_FILE
// (the bridge's get_brief tells the model to leave them), and one
// credential-free diagnostic line with what it did, for the run's trace.
//
// Exit 0: every declared change was shot here. Exit 10: some (or none) are
// left to the model. Anything else is an error, and the model takes them all.
//
// Run by run-cc.sh in shots mode, only when the platform switched it on for
// the run (SHOTS_REPLAY=1, services/shots-replay.js), after the browsers'
// sign-in (shots-browser-bootstrap.js) wrote each persona's storage state.

const fs = require('node:fs');
const path = require('node:path');

const EXIT_ALL_DONE = 0;
const EXIT_SOME_LEFT = 10;
// The most the whole pass may take, on the agent's clock: past it, what is
// left goes to the model.
const DEFAULT_MAX_MS = 120_000;
// How long a step waits for what it names to appear, and how long the after
// side is given to show every expected word (both shorter in the tests).
const waits = { step: 8_000, expect: 10_000 };
const NAVIGATION_TIMEOUT_MS = 30_000;
// A page's own requests and markup settle for at most this long before a
// shot, as the shots browsers' screenshots wait (patch-playwright-mcp.js).
const SETTLE_MAX_MS = 3_000;
const DARK_SETTLE_MS = 600;
const PHONE_DEVICE = 'iPhone 15';
const PAGE_INIT_SCRIPT = '/usr/local/share/usernode/shots-page-init.js';
const PLAYWRIGHT = '/usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright';
const PHONE_WIDTH_BELOW = 768;

// Why a change was left to the model, from a fixed set: the run's trace
// counts them, so the hit rate can be read and the next step chosen.
const REASONS = Object.freeze([
  'motion', 'controlled', 'setup', 'no_expect_text', 'not_present', 'step_unread', 'persona', 'density',
  'step_failed', 'expect_missing', 'off_app', 'path_differs', 'navigation', 'refused', 'same_both_sides',
  'element_mismatch', 'dark_refused', 'time', 'error',
]);

// ── Reading a step ──────────────────────────────────────────────────────
//
// Steps are the author's words ("Open Members", "Type ma"). Only a few
// shapes are read, and only when they name one thing plainly; every other
// step leaves its change to the model. A name holding words that place it
// ("the ⋯ on the first row", "Save in the dialog") is not read either.

const QUOTED = /^["'“”‘’`](.+)["'“”‘’`]$/;
const PLACING = /\s(?:and|then|in|on|of|under|beside|next to|from|inside|within|below|above|near|at|for|with|to)\s/i;
const ROLE_WORDS = Object.freeze({
  button: 'button', link: 'link', tab: 'tab', 'menu item': 'menuitem', menuitem: 'menuitem', option: 'option',
  toggle: 'switch', switch: 'switch', checkbox: 'checkbox',
  // Words that name a kind of thing with no ARIA role of its own: found by
  // their text.
  card: null, row: null, chip: null, item: null, tile: null, entry: null, pill: null,
});
const ROLE_SUFFIX = new RegExp(`^(.+?)\\s+(${Object.keys(ROLE_WORDS).join('|')})$`, 'i');

function unquote(text) {
  const match = QUOTED.exec(text);
  return match ? match[1].trim() : text;
}

// A plain name, or null when the words place it or say more than a name.
function plainName(raw) {
  let text = String(raw || '').trim().replace(/^the\s+/i, '');
  let role;
  const quoted = QUOTED.exec(text);
  if (quoted) {
    text = quoted[1].trim();
  } else {
    const suffix = ROLE_SUFFIX.exec(text);
    if (suffix) {
      text = suffix[1].trim().replace(/^the\s+/i, '');
      role = ROLE_WORDS[suffix[2].toLowerCase()];
    }
    text = unquote(text);
    if (PLACING.test(` ${text} `) || /[,;:()]/.test(text)) return null;
  }
  if (!text || text.length > 60) return null;
  return { name: text, ...(role ? { role } : {}) };
}

/**
 * One step as an action, or null when it is not one of the shapes read here.
 */
function parseStep(raw) {
  const text = String(raw || '').trim().replace(/[.!]+$/, '').trim();
  if (!text || text.length > 200) return null;
  let match;
  // A path on the same address.
  if ((match = /^(?:go to|open|visit|navigate to|load|start at)\s+(\/\S*)$/i.exec(text))) {
    return { action: 'goto', path: match[1] };
  }
  if ((match = /^(?:press|hit)\s+(?:the\s+)?(enter|escape|esc|tab)(?:\s+key)?$/i.exec(text))) {
    const key = match[1].toLowerCase();
    return { action: 'key', key: key === 'esc' || key === 'escape' ? 'Escape' : key === 'tab' ? 'Tab' : 'Enter' };
  }
  if ((match = /^type\s+(.+?)\s+(?:in|into)\s+(?:the\s+)?(.+?)(?:\s+(?:field|box|input|search|textbox))?$/i.exec(text))) {
    const value = unquote(match[1].trim());
    const field = plainName(match[2]);
    if (!value || !field) return null;
    return { action: 'fill', value, field: field.name };
  }
  if ((match = /^type\s+(.+)$/i.exec(text))) {
    const value = unquote(match[1].trim());
    if (!value || /\s(?:in|into)\s/i.test(` ${match[1]} `) && !QUOTED.test(match[1].trim())) return null;
    return { action: 'type', value };
  }
  if ((match = /^wait (?:for|until)\s+(.+?)(?:\s+(?:to\s+)?(?:appears?|loads?|shows?))?$/i.exec(text))) {
    const target = plainName(match[1]);
    return target ? { action: 'wait', text: target.name } : null;
  }
  if ((match = /^scroll(?:\s+down)?\s+to\s+(.+)$/i.exec(text))) {
    const target = plainName(match[1]);
    return target ? { action: 'scroll', text: target.name } : null;
  }
  // Words that only say where to look: read only when they name one plain
  // thing, which must then be on screen (it is brought into view). One that
  // places its target ("the status on the first row") is not read, so the
  // model finds the place the author meant.
  if ((match = /^(?:look at|see|view|notice|observe|find|read)\s+(.+)$/i.exec(text))) {
    const target = plainName(match[1]);
    return target ? { action: 'look', text: target.name } : null;
  }
  if ((match = /^(?:click|tap|press|select|choose|open|expand|toggle)\s+(?:on\s+)?(.+)$/i.exec(text))) {
    const target = plainName(match[1]);
    return target ? { action: 'click', name: target.name, ...(target.role ? { role: target.role } : {}) } : null;
  }
  return null;
}

/**
 * Whether one declared change is one this pass takes, and its steps read:
 * `{ ok: true, steps }`, or `{ ok: false, reason }` from REASONS.
 */
function planStory(story, { statePersonas = null, deviceDensity = false } = {}) {
  const intent = story?.intent || {};
  if (deviceDensity) return { ok: false, reason: 'density' };
  if (intent.animation === 'motion') return { ok: false, reason: 'motion' };
  if (intent.controlledFailurePath || intent.controlledReply) return { ok: false, reason: 'controlled' };
  if (intent.hints?.setup) return { ok: false, reason: 'setup' };
  if (intent.baseState === 'not_present') return { ok: false, reason: 'not_present' };
  const expect = Array.isArray(intent.hints?.expectText) ? intent.hints.expectText.filter((t) => String(t || '').trim()) : [];
  if (!expect.length) return { ok: false, reason: 'no_expect_text' };
  if (statePersonas && !statePersonas.includes(story.persona)) return { ok: false, reason: 'persona' };
  if (typeof intent.startPath !== 'string' || !intent.startPath.startsWith('/')) return { ok: false, reason: 'step_unread' };
  const steps = [];
  for (const raw of intent.steps || []) {
    const step = parseStep(raw);
    if (!step) return { ok: false, reason: 'step_unread' };
    steps.push(step);
  }
  return { ok: true, steps, expect };
}

// A path with one query parameter added (before any #), as the agent is told
// to add previewAt's.
function withQuery(pathText, key, value) {
  const hashAt = pathText.indexOf('#');
  const main = hashAt === -1 ? pathText : pathText.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : pathText.slice(hashAt);
  const sep = main.includes('?') ? '&' : '?';
  return `${main}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}${hash}`;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const exactly = (name) => new RegExp(`^\\s*${escapeRegExp(name)}\\s*$`, 'i');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ReplayStop extends Error {
  constructor(reason) {
    super(reason);
    this.reason = REASONS.includes(reason) ? reason : 'error';
  }
}

// ── Driving a page ──────────────────────────────────────────────────────

async function visibleOf(locator, limit = 12) {
  const out = [];
  let count = 0;
  try { count = await locator.count(); } catch { return out; }
  for (let i = 0; i < Math.min(count, limit); i += 1) {
    const one = locator.nth(i);
    try { if (await one.isVisible()) out.push(one); } catch { /* gone meanwhile */ }
  }
  return out;
}

// The one visible thing a step names, polled until it appears; null when it
// never does, or when more than one thing answers to the name.
async function findOne(candidates, deadline) {
  for (;;) {
    for (const make of candidates) {
      const found = await visibleOf(make());
      if (found.length === 1) return found[0];
      if (found.length > 1) return null;
    }
    if (Date.now() >= deadline) return null;
    await sleep(250);
  }
}

const CLICK_ROLES = ['button', 'link', 'tab', 'menuitem', 'option', 'switch', 'checkbox', 'radio', 'treeitem'];

function clickCandidates(page, { name, role }) {
  const rx = exactly(name);
  const roles = role ? [role] : CLICK_ROLES;
  return [
    // Every role at once: a name two different controls answer to is not one.
    () => {
      let union = page.getByRole(roles[0], { name: rx });
      for (const other of roles.slice(1)) union = union.or(page.getByRole(other, { name: rx }));
      return union;
    },
    () => page.getByLabel(rx),
    ...(role ? [] : [() => page.getByText(rx)]),
  ];
}

function fieldCandidates(page, name) {
  const rx = exactly(name);
  return [
    () => page.getByLabel(rx),
    () => page.getByPlaceholder(rx),
    () => page.getByRole('textbox', { name: rx }).or(page.getByRole('searchbox', { name: rx }))
      .or(page.getByRole('combobox', { name: rx })),
  ];
}

function textCandidates(page, text) {
  return [() => page.getByText(exactly(text)), () => page.getByText(text)];
}

function focusLocator(page, target) {
  if (!target || typeof target !== 'object') return null;
  const exact = target.exact !== false;
  switch (target.by) {
    case 'testId': return page.getByTestId(String(target.value));
    case 'role': return page.getByRole(String(target.role), target.name ? { name: String(target.name), exact } : {});
    case 'label': return page.getByLabel(String(target.value), { exact });
    case 'placeholder': return page.getByPlaceholder(String(target.value), { exact });
    case 'text': return page.getByText(String(target.value), { exact });
    case 'css': return page.locator(String(target.value));
    default: return null;
  }
}

// The page's own requests finished and its markup still, at most SETTLE_MAX_MS.
async function settle(page, maxMs = SETTLE_MAX_MS) {
  const started = Date.now();
  await page.waitForLoadState('networkidle', { timeout: maxMs }).catch(() => {});
  const left = Math.max(300, maxMs - (Date.now() - started));
  await page.evaluate(([quietMs, capMs]) => new Promise((resolve) => {
    let timer = null;
    let observer = null;
    const done = () => { if (observer) observer.disconnect(); clearTimeout(timer); clearTimeout(cap); resolve(true); };
    const cap = setTimeout(done, capMs);
    try {
      observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, quietMs); });
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch { /* no observer: the cap decides */ }
    timer = setTimeout(done, quietMs);
  }), [300, left]).catch(() => {});
}

async function openPath(page, origin, pathText) {
  let response;
  try {
    response = await page.goto(new URL(pathText, origin).href, { waitUntil: 'load', timeout: NAVIGATION_TIMEOUT_MS });
  } catch { throw new ReplayStop('navigation'); }
  if (response && response.status() >= 400) throw new ReplayStop('navigation');
  if (new URL(page.url()).origin !== origin) throw new ReplayStop('off_app');
  await settle(page);
}

async function takeStep(page, origin, step, deadline) {
  const until = Math.min(deadline, Date.now() + waits.step);
  switch (step.action) {
    case 'goto': return openPath(page, origin, step.path);
    case 'key': await page.keyboard.press(step.key); break;
    case 'click': {
      const target = await findOne(clickCandidates(page, step), until);
      if (!target) throw new ReplayStop('step_failed');
      await target.click({ timeout: waits.step }).catch(() => { throw new ReplayStop('step_failed'); });
      break;
    }
    case 'fill': {
      const field = await findOne(fieldCandidates(page, step.field), until);
      if (!field) throw new ReplayStop('step_failed');
      await field.fill(step.value, { timeout: waits.step }).catch(() => { throw new ReplayStop('step_failed'); });
      break;
    }
    case 'type': {
      const editable = await page.evaluate(() => {
        const el = document.activeElement;
        return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA)$/.test(el.tagName));
      }).catch(() => false);
      if (!editable) throw new ReplayStop('step_failed');
      await page.keyboard.type(step.value, { delay: 20 });
      break;
    }
    case 'wait': {
      if (!await findOne(textCandidates(page, step.text), Math.min(deadline, Date.now() + waits.expect))) {
        throw new ReplayStop('step_failed');
      }
      break;
    }
    case 'scroll': {
      const target = await findOne(textCandidates(page, step.text), until);
      if (!target) throw new ReplayStop('step_failed');
      await target.scrollIntoViewIfNeeded({ timeout: waits.step }).catch(() => {});
      break;
    }
    case 'look': {
      const target = await findOne(textCandidates(page, step.text), until);
      if (!target) throw new ReplayStop('step_failed');
      await target.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
      break;
    }
    default: throw new ReplayStop('step_unread');
  }
  if (new URL(page.url()).origin !== origin) throw new ReplayStop('off_app');
  await settle(page);
  return undefined;
}

async function showsAll(page, words, deadline) {
  for (const word of words) {
    const until = Math.min(deadline, Date.now() + waits.expect);
    let seen = false;
    while (!seen) {
      seen = (await visibleOf(page.getByText(String(word)), 4)).length > 0;
      if (seen || Date.now() >= until) break;
      await sleep(250);
    }
    if (!seen) return false;
  }
  return true;
}

// Where the element is on the visible screen and on the page, as the
// browser observer measures an element shot (shots-browser-observer.js
// elementBoxFunction), for Homeroom to frame the change on.
async function elementBox(locator) {
  return locator.evaluate((element) => {
    const r = element.getBoundingClientRect();
    const v = window.visualViewport;
    const s = v && v.scale > 0 ? v.scale : 1;
    const ox = v ? v.offsetLeft : 0;
    const oy = v ? v.offsetTop : 0;
    const x0 = Math.floor((r.left - ox) * s); const y0 = Math.floor((r.top - oy) * s);
    const x1 = Math.ceil((r.right - ox) * s); const y1 = Math.ceil((r.bottom - oy) * s);
    const px = Math.floor(r.left + window.scrollX); const py = Math.floor(r.top + window.scrollY);
    const pw = Math.ceil(r.left + window.scrollX + r.width) - px; const ph = Math.ceil(r.top + window.scrollY + r.height) - py;
    return { view: [x0, y0, x1 - x0, y1 - y0], page: [px, py, pw, ph] };
  }).catch(() => null);
}

const SHOT = { scale: 'css', animations: 'disabled', timeout: 15_000 };

// One side of one screen: opened, its steps followed, its shots taken.
async function shootSide({ browser, devices, options, story, viewport, plan, side, origin, deadline, dark }) {
  const phone = options.phone;
  const context = await browser.newContext({
    ...(phone ? devices[PHONE_DEVICE] : {}),
    viewport: { width: viewport.width, height: viewport.height },
    storageState: options.storageState,
    proxy: { server: options.proxy, bypass: '<-loopback>' },
    serviceWorkers: 'block',
  });
  try {
    if (fs.existsSync(PAGE_INIT_SCRIPT)) await context.addInitScript({ path: PAGE_INIT_SCRIPT });
    const page = await context.newPage();
    const follow = async (startPath) => {
      await openPath(page, origin, startPath);
      for (const step of plan.steps) {
        if (Date.now() >= deadline) throw new ReplayStop('time');
        await takeStep(page, origin, step, deadline);
      }
    };
    await follow(options.startPath);
    if (side === 'after' && !await showsAll(page, plan.expect, deadline)) throw new ReplayStop('expect_missing');
    const locator = focusLocator(page, story.intent?.hints?.focusTarget);
    const focus = locator ? (await visibleOf(locator, 2)) : [];
    const element = focus.length === 1 ? focus[0] : null;
    if (element) await element.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
    else if (side === 'after') {
      const first = (await visibleOf(page.getByText(String(plan.expect[0])), 1))[0];
      if (first) await first.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
    }
    await settle(page, 1_500);
    if (new URL(page.url()).origin !== origin) throw new ReplayStop('off_app');
    // The whole address but its origin: a tab or filter kept in the query is
    // part of the state the two sides must share.
    const where = (() => { const u = new URL(page.url()); return `${u.pathname}${u.search}${u.hash}`; })();
    const screen = await page.screenshot(SHOT);
    let elementShot = null;
    if (element) {
      const box = await elementBox(element);
      const fits = box && box.view[2] > 0 && box.view[3] > 0
        && box.view[2] <= viewport.width && box.view[3] <= viewport.height * 2;
      if (fits) {
        try { elementShot = { image: await element.screenshot(SHOT), box }; } catch { elementShot = null; }
      }
    }
    let darkShot = null;
    if (dark.inPlace) {
      try {
        await page.emulateMedia({ colorScheme: 'dark' });
        await sleep(DARK_SETTLE_MS);
        darkShot = await page.screenshot(SHOT);
      } finally {
        await page.emulateMedia({ colorScheme: 'light' }).catch(() => {});
      }
    } else if (dark.param) {
      // The page follows a URL parameter, not the system's mode: the same
      // state again with darkMode's parameter, scrolled to the same place.
      await follow(withQuery(options.startPath, dark.param, dark.value));
      if (element) {
        const again = (await visibleOf(focusLocator(page, story.intent.hints.focusTarget), 2));
        if (again.length === 1) await again[0].scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
      } else if (side === 'after') {
        const first = (await visibleOf(page.getByText(String(plan.expect[0])), 1))[0];
        if (first) await first.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
      }
      await settle(page, 1_500);
      darkShot = await page.screenshot(SHOT);
    }
    return { screen, element: elementShot, dark: darkShot, where };
  } finally {
    await context.close().catch(() => {});
  }
}

// ── Saving through the control plane ────────────────────────────────────

function controlClient({ platform, runId, token, fetchImpl = fetch }) {
  return async function request(route, { method = 'GET', binary = null, timeoutMs = 60_000 } = {}) {
    const response = await fetchImpl(`${platform}/api/internal/shots/${runId}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(binary != null ? { 'content-type': 'application/octet-stream' } : {}),
      },
      body: binary != null ? binary : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (!response.ok || payload?.ok !== true) {
      const error = new ReplayStop('refused');
      error.status = response.status;
      throw error;
    }
    return payload;
  };
}

// Uploads may run a little past the pass's own deadline, never long: the
// model must still have its time for what is left.
const UPLOAD_GRACE_MS = 15_000;

async function saveOne(request, { change, screen, side, kind, theme = null, image, box = null, deadline = Infinity }) {
  const left = deadline + UPLOAD_GRACE_MS - Date.now();
  if (left <= 0) throw new ReplayStop('time');
  const query = new URLSearchParams({
    change, screen, side, kind, ...(theme ? { theme } : {}),
    // Whether a still shows anybody's private things is the agent's call;
    // this pass cannot tell, so it says what the agent says when unsure.
    showsPrivate: '1',
    ...(box ? { focus: box.view.join(','), focusPage: box.page.join(',') } : {}),
  });
  const { result } = await request(`/shot?${query}`, { method: 'POST', binary: image, timeoutMs: Math.min(60_000, left) });
  return result || {};
}

// Both sides' shots of one screen, in the order Homeroom checks them: the
// before screen, the after screen against it, each element shot against its
// screen, then the dark screens against their light ones.
async function saveScreen(request, { story, viewport, shots, afterOnly, dark, deadline = Infinity }) {
  const sides = afterOnly ? ['after'] : ['before', 'after'];
  const base = { change: story.id, screen: viewport.name, deadline };
  for (const side of sides) {
    const result = await saveOne(request, { ...base, side, kind: 'screen', image: shots[side].screen });
    if (result.saved === false) throw new ReplayStop('refused');
    if (result.sameAsOtherSide) throw new ReplayStop('same_both_sides');
  }
  for (const side of sides) {
    const element = shots[side].element;
    if (!element) continue;
    const result = await saveOne(request, { ...base, side, kind: 'element', image: element.image, box: element.box });
    if (result.saved === false || result.elementNotInScreen) throw new ReplayStop('element_mismatch');
  }
  // Each side's dark shot is decided on its own: a proposal that adds a
  // dark mode has a before side that looks the same in dark (not kept) and
  // an after side that does not.
  let taken = 0;
  let same = 0;
  for (const side of sides) {
    const image = shots[side].dark;
    if (!image) continue;
    taken += 1;
    let result;
    try { result = await saveOne(request, { ...base, side, kind: 'screen', theme: 'dark', image }); }
    catch (error) { throw new ReplayStop(error?.reason === 'time' ? 'time' : 'dark_refused'); }
    if (result.sameAsLight) { same += 1; continue; }
    if (result.saved === false) throw new ReplayStop('dark_refused');
  }
  // Switching the system's mode changed nothing on either side: this screen
  // is taken again with darkMode's parameter, and so are the next; when that
  // changes nothing either, the app has no dark mode and none is taken.
  if (taken && same === taken) {
    if (dark.inPlace) { dark.inPlace = false; dark.retryThis = true; } else { dark.param = null; }
  }
}

// ── The pass ────────────────────────────────────────────────────────────

function emit(event) {
  process.stdout.write(`__USERNODE_SHOTS_BROWSER__ ${JSON.stringify({ kind: 'shots_replay', ...event })}\n`);
}

function personaPorts() {
  try { return JSON.parse(process.env.SHOTS_PROXY_PERSONA_PORTS || '{}') || {}; } catch { return {}; }
}

function proxyFor(persona, shared, ports = personaPorts()) {
  const port = ports[persona];
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return shared;
  const url = new URL(shared);
  return `${url.protocol}//${url.hostname}:${port}`;
}

async function replay({ env = process.env, playwright = null, fetchImpl = fetch, now = Date.now } = {}) {
  const started = now();
  const maxMs = Number(env.SHOTS_REPLAY_MAX_MS) > 0 ? Number(env.SHOTS_REPLAY_MAX_MS) : DEFAULT_MAX_MS;
  const deadline = started + maxMs;
  if (Number(env.SHOTS_REPLAY_STEP_WAIT_MS) > 0) {
    waits.step = Number(env.SHOTS_REPLAY_STEP_WAIT_MS);
    waits.expect = Number(env.SHOTS_REPLAY_STEP_WAIT_MS);
  }
  const platform = String(env.PLATFORM_URL || '').replace(/\/$/, '');
  const runId = String(env.SHOTS_RUN_ID || '');
  const token = String(env.SHOTS_JWT || '');
  const stateDir = String(env.SHOTS_BROWSER_STATE_DIR || '');
  const sharedProxy = String(env.SHOTS_PROXY_SERVER || '');
  if (!/^https?:\/\//.test(platform) || !/^[0-9a-f]{32}$/.test(runId) || !token || !stateDir || !sharedProxy) {
    throw new Error('The shots replay configuration is incomplete.');
  }
  const request = controlClient({ platform, runId, token, fetchImpl });
  const context = (await request('/context', { timeoutMs: 30_000 })).context;
  const stories = Array.isArray(context?.declaredChanges) ? context.declaredChanges : [];
  const origins = context?.origins;
  if (!origins?.base || !origins?.head) throw new Error('The brief has no before and after addresses.');
  const sideOrigin = { before: new URL(origins.base).origin, after: new URL(origins.head).origin };
  const afterOnly = !!context.afterOnly;
  const statePersonas = stories.map((story) => story.persona)
    .filter((persona) => fs.existsSync(path.join(stateDir, `${persona}.json`)));
  const deviceDensity = env.SHOTS_DEVICE_DENSITY === '1';
  const reasons = {};
  const leave = (reason) => { reasons[reason] = (reasons[reason] || 0) + 1; };
  const plans = stories.map((story) => ({ story, plan: planStory(story, { statePersonas, deviceDensity }) }));
  for (const { plan } of plans) if (!plan.ok) leave(plan.reason);
  const done = [];
  const todo = plans.filter(({ plan }) => plan.ok);
  if (todo.length) {
    const pw = playwright || require(PLAYWRIGHT);
    const browser = await pw.chromium.launch({
      channel: 'chromium', headless: true, proxy: { server: sharedProxy, bypass: '<-loopback>' },
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    const dark = context.darkMode?.param
      ? { inPlace: true, param: String(context.darkMode.param), value: String(context.darkMode.value || 'dark') }
      : { inPlace: false, param: null };
    try {
      for (const { story, plan } of todo) {
        try {
          for (const viewport of story.viewports || []) {
            const browserName = context.screenBrowsers?.[story.id]?.[viewport.name];
            const phone = typeof browserName === 'string' ? /_phone$/.test(browserName) : viewport.width < PHONE_WIDTH_BELOW;
            let startPath = story.intent.startPath;
            if (context.previewAt?.param && context.previewAt?.at) {
              startPath = withQuery(startPath, String(context.previewAt.param), String(context.previewAt.at));
            }
            const options = {
              phone,
              startPath,
              storageState: path.join(stateDir, `${story.persona}.json`),
              proxy: proxyFor(story.persona, sharedProxy),
            };
            for (let attempt = 0; attempt < 2; attempt += 1) {
              if (now() >= deadline) throw new ReplayStop('time');
              const sides = afterOnly ? ['after'] : ['before', 'after'];
              const taken = await Promise.all(sides.map((side) => shootSide({
                browser, devices: pw.devices, options, story, viewport, plan, side,
                origin: sideOrigin[side], deadline, dark,
              })));
              const shots = Object.fromEntries(sides.map((side, i) => [side, taken[i]]));
              // Both sides must have ended on the same page: a before side
              // that landed elsewhere (a sign-in page, a redirect) is not the
              // state the after side shows.
              if (!afterOnly && shots.before.where !== shots.after.where) throw new ReplayStop('path_differs');
              dark.retryThis = false;
              await saveScreen(request, { story, viewport, shots, afterOnly, dark, deadline });
              // A dark shot the system's mode could not take is taken again
              // once, with darkMode's parameter.
              if (!dark.retryThis) break;
            }
          }
          done.push(story.id);
        } catch (error) {
          leave(error instanceof ReplayStop ? error.reason : 'error');
        }
      }
    } finally {
      await browser.close().catch(() => {});
    }
  }
  return {
    declared: stories.length,
    done,
    reasons,
    durationMs: Math.max(0, now() - started),
  };
}

async function main() {
  const started = Date.now();
  let outcome;
  try {
    outcome = await replay();
  } catch {
    // Nothing of the cause crosses the worker boundary but its kind.
    emit({ outcome: 'error', durationMs: Date.now() - started });
    process.exit(1);
  }
  const doneFile = String(process.env.SHOTS_REPLAY_DONE_FILE || '');
  if (doneFile) {
    try { fs.writeFileSync(doneFile, `${JSON.stringify({ changes: outcome.done })}\n`, { mode: 0o600 }); } catch { /* the model takes them all */ }
  }
  const allDone = outcome.declared > 0 && outcome.done.length === outcome.declared;
  emit({
    outcome: allDone ? 'ok' : 'partial',
    storyCount: outcome.declared,
    count: outcome.done.length,
    durationMs: outcome.durationMs,
    reasons: outcome.reasons,
  });
  process.exit(allDone ? EXIT_ALL_DONE : EXIT_SOME_LEFT);
}

if (require.main === module) main();

module.exports = {
  EXIT_ALL_DONE, EXIT_SOME_LEFT, REASONS, parseStep, planStory, plainName, withQuery, proxyFor, replay,
};
