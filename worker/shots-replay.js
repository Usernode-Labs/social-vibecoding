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
// A change that declares a fixed shot (#7795, intent.shot: a path, at most
// five structured actions and one target element) is shot without reading
// any sentence: open the path, run the actions, wait for the target, shoot.
// So is a change whose model reached it on an earlier run of the same
// proposal, by the actions the model took there (context.learnedPlans,
// recorded by shots-browser-observer.js and saved by the shots bridge).
//
// Run by run-cc.sh in shots mode, only when the platform switched it on for
// the run (SHOTS_REPLAY=1, services/shots-replay.js), after the browsers'
// sign-in (shots-browser-bootstrap.js) wrote each persona's storage state.

const fs = require('node:fs');
const path = require('node:path');
const device = require('./shots-device');

const EXIT_ALL_DONE = 0;
const EXIT_SOME_LEFT = 10;
// The most the whole pass may take, on the agent's clock: past it, what is
// left goes to the model.
const DEFAULT_MAX_MS = 120_000;
// How long a step waits for what it names to appear, and how long the after
// side is given to show every expected word (both shorter in the tests).
// A step's wait was 8 s until the first live runs (9 Dec 2026) spent 11 s and
// 16 s on a target that never came; the page has settled before each step.
const waits = { step: 5_000, expect: 10_000 };
const NAVIGATION_TIMEOUT_MS = 30_000;
// A page's own requests and markup settle for at most this long before a
// shot, as the shots browsers' screenshots wait (patch-playwright-mcp.js).
const SETTLE_MAX_MS = 3_000;
const DARK_SETTLE_MS = 600;
const PAGE_INIT_SCRIPT = '/usr/local/share/usernode/shots-page-init.js';
const PLAYWRIGHT = '/usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright';
const PHONE_WIDTH_BELOW = 768;

// Why a change was left to the model, from a fixed set: the run's trace
// counts them, so the hit rate can be read and the next step chosen.
const REASONS = Object.freeze([
  'motion', 'controlled', 'setup', 'no_expect_text', 'not_present', 'step_unread', 'persona',
  'step_failed', 'expect_missing', 'off_app', 'path_differs', 'navigation', 'refused', 'screen_size', 'same_both_sides',
  'element_mismatch', 'dark_refused', 'time', 'error',
  // A fixed shot (#7795): its target not exactly one element, its actions
  // not in the fixed shapes, or its path the shots app's.
  'target_missing', 'shot_invalid', 'shots_app',
]);
// The ways a change is taken here, as the trace counts them.
const WAYS = Object.freeze(['fixed', 'learned', 'steps']);
// A fixed shot's before side of a change new in the proposal: what opens it
// may be missing there, so each action waits only this long before the side
// is shot where it stands.
const ABSENT_WAIT_MS = 1_000;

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

// What a scroll step names, from the words authors write (Dec 2026, read off
// the first runs' declared steps): "the Discover more apps heading near the
// foot of the page", "the section headed Discover more apps so its Featured
// cards are in view", "past the hero to the Featured apps". The words that
// only say why or roughly where (", about one screen down", "so … in view",
// "near the foot of the page") are dropped; what is left must be one plain
// name, found on screen as a heading first when the author called it one.
function scrollTarget(raw) {
  const whole = String(raw || '').trim().replace(/^the\s+/i, '');
  // A quoted name is taken whole, commas and all, whatever follows it.
  const quoted = /^["“‘`]([^"”’`]+)["”’`]/.exec(whole);
  if (quoted) {
    const name = quoted[1].trim();
    return name && name.length <= 60 ? { text: name } : null;
  }
  let text = whole
    .replace(/\s*,.*$/, '')
    .replace(/\s+so\s+(?:that\s+)?.*$/i, '')
    .replace(/\s+(?:near|at|towards?|by)\s+the\s+(?:foot|bottom|top|end|middle|head)\b.*$/i, '')
    .replace(/\s+about\s+.*$/i, '')
    .replace(/^the\s+/i, '');
  if (/^(?:bottom|foot|end)(?:\s+of\s+(?:the\s+)?(?:page|screen))?$/i.test(text)) return { bottom: true };
  let heading = false;
  let match;
  if ((match = /^(?:section|part|card)\s+(?:headed|titled|called|named)\s+(.+)$/i.exec(text))) {
    text = match[1];
    heading = true;
  } else if ((match = /^(.+?)\s+(?:heading|section|header|title)$/i.exec(text))) {
    text = match[1];
    heading = true;
  }
  const target = plainName(text);
  if (!target || target.role) return null;
  return { text: target.name, ...(heading ? { heading: true } : {}) };
}

// A click's purpose, said after its name ("Press Gas to start the race"): the
// name is what comes before it. Only a verb from this list starts a purpose,
// so a name like "Add to cart" stays whole (and is then not read, unquoted).
const PURPOSE = /^(.+?)\s+to\s+(?:start|begin|open|show|see|reveal|close|shut|save|submit|send|play|launch|expand|collapse|confirm|continue|bring up|switch|turn|view|use|apply|finish)\b.*$/i;

// Words after a name that only say where it is or what the copy holds
// (Dec 2026, read off the declared steps after the first fix): "the Eraser
// button in the drawing bar", "the Sudah tidak ada chip at the start of the
// filter row", "Journal from the side menu", "Stylist with the sample
// wardrobe", "the Search button on the right of the place search box".
// They are dropped only when what is left is a name as the screen writes it
// (quoted, or starting with a capital letter or a digit): "the status on the
// first row" keeps its place and goes to the model. Dropping is safe because
// a step acts only on the one visible thing with that name (findOne): if the
// place was what told two of them apart, the step fails and the model takes
// the change.
const PLACE_TAIL = /\s+(?:(?:in|on|at|from|inside|within|under|near|beside)\s+(?:the|a|an|its|your)\s+\S.*|on\s+the\s+(?:left|right)\b.*|with\s+(?:the\s+|its\s+|some\s+)?(?:staging\s+|seeded\s+)?(?:demo|sample|example|seeded|test|staging|fake)\b.*)$/i;

function withoutPlace(words) {
  const text = String(words || '').trim();
  const match = PLACE_TAIL.exec(text);
  if (!match) return null;
  const name = text.slice(0, match.index).trim();
  const bare = name.replace(/^the\s+/i, '');
  if (!/^(?:["“‘`'][^"”’`']+["”’`']|[A-Z0-9])/.test(bare)) return null;
  return name;
}

// A condition said before the step ("With the demo player bar showing, tap
// the Speed button"): the page is in that state or the step fails, so only
// the step is read.
const LEADING_CONDITION = /^(?:with|while|once|when|after)\s+[^,]{1,80},\s*(.+)$/i;

// One step of two actions ("Tap Timed Challenge, then Start the clock"):
// read as two steps. The second takes the first's verb when it has none of
// its own. Returns the parts, or the step alone.
const THEN = /\s*(?:,\s*(?:and\s+)?then|;\s*then|\s+and\s+then|\s+then)\s+/i;
const CLICK_VERB = /^(click|tap|press|select|choose|pick|open|expand|toggle)\s+/i;

function splitThen(raw) {
  const text = String(raw || '').trim().replace(/[.!]+$/, '').trim();
  // A quoted name may hold the word itself: such a step is not split.
  if (/["“”‘’`]/.test(text)) return [raw];
  const parts = text.split(THEN).map((p) => p.trim()).filter(Boolean);
  if (parts.length !== 2) return [raw];
  const verb = CLICK_VERB.exec(parts[0]);
  if (verb && !parseStep(parts[1])) parts[1] = `${verb[1]} ${parts[1]}`;
  return parts;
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
  // Waiting for a page or a part of it to load, described in lower-case
  // words ("the garage", "the project card and its sections"): the page's
  // own requests and markup settle, as after every step, and what it shows
  // is checked by the change's expected words. A name that reads as the
  // screen's own label ("Wait for Results to load", quoted or capitalised)
  // is still waited for as text, below.
  if ((match = /^wait\s+(?:for|until)\s+(?:the\s+)?(.+?)\s+(?:to\s+(?:finish\s+)?load(?:ing)?|(?:has|have)\s+loaded|loads?|to\s+settle|is\s+ready|are\s+ready)$/i.exec(text))
    && /^[a-z][a-z0-9 '-]*$/.test(match[1])) {
    return { action: 'settle' };
  }
  if (/^wait\s+for\s+(?:the\s+)?(?:page|screen|app)(?:\s+to\s+(?:finish\s+)?load(?:ing)?)?$/i.test(text)) {
    return { action: 'settle' };
  }
  if ((match = /^wait\s+(?:for\s+)?(\d{1,2})\s*(?:s|secs?|seconds?)$/i.exec(text))) {
    const seconds = Number(match[1]);
    return seconds > 0 && seconds <= 5 ? { action: 'pause', ms: seconds * 1000 } : null;
  }
  // Words that only say how the screen should be framed when the shot is
  // taken ("Stop with the heading at the top of the screen, so the cards
  // under it are in view"): the shot frames the change's focus itself.
  if (/^(?:stop|stay|pause|hold)\s+(?:with|so|when|once)\b.*\b(?:in view|on screen|visible|at the top|at the bottom)\b/i.test(text)) {
    return { action: 'frame' };
  }
  // Watching something: nothing is pressed. The shot is taken where the
  // steps end, and the change's expected words still have to show.
  if (/^watch\s+\S/i.test(text)) return { action: 'frame' };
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
  if ((match = /^scroll(?:\s+(?:down|up))?(?:\s+past\s+.+?)?\s+(?:to|until)\s+(.+)$/i.exec(text))) {
    const target = scrollTarget(match[1]);
    return target ? { action: 'scroll', ...target } : null;
  }
  if (/^scroll\s+(?:all\s+the\s+way\s+)?down(?:\s+to\s+the\s+(?:bottom|end|foot))?(?:\s+of\s+the\s+page)?$/i.test(text)
    && /\b(?:bottom|end|foot|all the way)\b/i.test(text)) {
    return { action: 'scroll', bottom: true };
  }
  // Words that only say where to look: read only when they name one plain
  // thing, which must then be on screen (it is brought into view). One that
  // places its target ("the status on the first row") is not read, so the
  // model finds the place the author meant.
  if ((match = /^(?:look at|see|view|notice|observe|find|read)\s+(.+)$/i.exec(text))) {
    const placed = plainName(match[1]) ? null : withoutPlace(match[1]);
    const target = plainName(placed ?? match[1]);
    return target ? { action: 'look', text: target.name } : null;
  }
  if ((match = /^(?:click|tap|press|select|choose|pick|open|expand|toggle)\s+(?:on\s+)?(.+)$/i.exec(text))) {
    let words = match[1];
    const purpose = QUOTED.test(words.trim()) ? null : PURPOSE.exec(words);
    if (purpose) words = purpose[1];
    if (!plainName(words)) words = withoutPlace(words) ?? words;
    const target = plainName(words);
    return target ? { action: 'click', name: target.name, ...(target.role ? { role: target.role } : {}) } : null;
  }
  if ((match = LEADING_CONDITION.exec(text))) return parseStep(match[1]);
  return null;
}

// ── Where the steps start ───────────────────────────────────────────────
//
// A first step often only restates where the change starts ("Open the title
// screen", "Open Home", "Open the page while signed out", "Open the Homeroom
// project's Workshop on a desktop-width window; it opens on its List"): the
// start address already put the browser there. Read as a click, it named
// nothing on screen and cost a step's whole wait before the model took over.
// Such a step is passed over only when every word it names is a word of the
// start address or a word that names a page in general, and its signed-in or
// signed-out matches the persona; anything else is read as before.

const PAGE_WORDS = new Set([
  'the', 'a', 'an', 'this', 'its', 'their', 'your', 'page', 'screen', 'address', 'url', 'app', 'site', 'view',
  'copy', 'project', "project's", 'homeroom', "homeroom's", 'with', 'while', 'on', 'in', 'as', 'window',
  'browser', 'desktop', 'desktop-width', 'wide', 'wider', 'phone', 'phone-width', 'mobile', 'narrow', 'width',
  'signed', 'out', 'signed-out', 'signed-in', 'logged', 'logged-out', 'logged-in',
]);
// Words a root address ("/", "/#home", "/?demo=1") answers to.
const ROOT_WORDS = ['home', 'landing', 'title', 'start', 'main', 'front', 'homepage', 'home page'];

function startWords(startPath) {
  let url;
  try { url = new URL(startPath, 'http://start.invalid'); } catch { return new Set(); }
  const hash = url.hash.replace(/^#/, '');
  const words = new Set(`${url.pathname} ${url.search} ${hash}`.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const firstHash = hash.split(/[/?]/)[0].toLowerCase();
  if (url.pathname === '/' && ['', 'home', 'apps'].includes(firstHash)) for (const w of ROOT_WORDS) words.add(w);
  return words;
}

/**
 * Whether a first step only says to open the page the change starts on.
 */
function restatesStart(raw, { startPath, persona }) {
  const text = String(raw || '').trim().replace(/[.!]+$/, '');
  const match = /^(?:open|go to|visit|load|start (?:on|at|from)|begin (?:on|at)|be on|navigate to)\s+(.+)$/i.exec(text);
  if (!match) return false;
  // What follows a semicolon, colon, comma or dash describes the page.
  // So do the words that say how it was reached or what the copy holds
  // ("Open the Journal from the side menu", "Open the Dashboard with the
  // staging demo data").
  const named = match[1].split(/\s*[;:,—–]\s*|\s+-\s+/)[0]
    .replace(/\s+(?:from|via|through)\s+(?:the|a|an|its|your)\s+.+$/i, '')
    .replace(/\s+with\s+(?:the\s+|its\s+|some\s+)?(?:staging\s+|seeded\s+)?(?:demo|sample|example|seeded|test|staging|fake)\b.*$/i, '')
    .trim();
  if (!named || /^\//.test(named)) return false;
  const lower = named.toLowerCase();
  const signedOut = /\b(?:signed|logged)[\s-]out\b|\bas a guest\b|\bas a visitor\b/.test(lower);
  const signedIn = /\b(?:signed|logged)[\s-]in\b/.test(lower);
  if (signedOut && persona !== 'guest') return false;
  if (signedIn && persona === 'guest') return false;
  const known = startWords(startPath);
  // A query the step names ("with ?demo=1") must be the start's own, each
  // key with its value.
  let names = 0;
  const startQuery = new URL(startPath, 'http://start.invalid').searchParams;
  for (const query of named.match(/\?\S+/g) || []) {
    for (const [key, value] of new URLSearchParams(query.slice(1))) {
      if (!startQuery.has(key) || startQuery.get(key) !== value) return false;
      names += 1;
    }
  }
  const words = lower.replace(/\bas a (?:guest|visitor)\b/g, ' ').replace(/\?\S+/g, ' ')
    .split(/[^a-z0-9'-]+/).filter(Boolean);
  if (!words.length && !names) return false;
  for (const word of words) {
    const bare = word.replace(/'s$/, '');
    if (known.has(bare) || known.has(word)) { names += 1; continue; }
    if (PAGE_WORDS.has(word) || PAGE_WORDS.has(bare)) continue;
    return false;
  }
  if (names > 0) return true;
  // "Open the page" says nothing of which page: only the start can be meant.
  // Words that could name another place ("the project page") need a word of
  // the start address beside them.
  return words.every((w) => PLAIN_PAGE.has(w)) && words.some((w) => ['page', 'screen', 'address', 'url', 'app', 'site'].includes(w));
}
const PLAIN_PAGE = new Set([
  'the', 'a', 'an', 'this', 'its', 'page', 'screen', 'address', 'url', 'app', 'site', 'while', 'with', 'as', 'on',
  'in', 'signed', 'out', 'signed-out', 'signed-in', 'logged', 'logged-out', 'logged-in', 'window', 'browser',
  'desktop', 'desktop-width', 'wide', 'phone', 'phone-width', 'mobile', 'narrow',
]);

// ── Setup hints ─────────────────────────────────────────────────────────
//
// hints.setup is guidance for the model, and hints are never executed
// (AGENTS.md). This pass takes a change despite its setup only when every
// part of the setup asks for nothing: one that says nothing needs making
// ("Nothing to create or sign in to …", "It needs no click, only a scroll"),
// one that says any of a kind will do ("Any public project in the directory
// works"), and a fallback for when the copy lacks something ("if Game Corner
// is missing on the copy, open Home…"): a missing thing leaves the after side
// without the change's expected words, and the model takes the change. A
// setup that asks for anything (data, a click) leaves the change to the
// model. Returns true when the setup asks for nothing.

function setupAsksNothing(setup) {
  const parts = String(setup || '').split(/(?<=[.;!])\s+|[;]\s*/).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const clause = part.replace(/[.;!]+$/, '').trim();
    if (!clause) continue;
    if (/^(?:nothing|none|no\s+(?:setup|data|set-up)|not needed|no need)\b/i.test(clause)) continue;
    if (/^(?:it|this|the (?:change|state|section|screen))\s+needs\s+(?:no|nothing)\b/i.test(clause)) continue;
    if (/^any\b.+\b(?:works?|will do|is fine|does)$/i.test(clause)) continue;
    if (/^if\b/i.test(clause)) continue;
    return false;
  }
  return true;
}

// ── Structured actions ──────────────────────────────────────────────────
//
// A fixed shot's actions, in the shapes services/visible-changes.js accepts:
// { click: { role, name } }, { click: { selector } }, { fill: { selector,
// text } }, { press: key }, { scroll: { selector } }. A learned plan may
// also open a path ({ goto }) and fill a field named by role and name, as
// the model's browser saw it. Returns them in this pass's own form, or null
// when any is not one of these.

const SHOT_KEY = /^(?:(?:Control|Shift|Alt|Meta)\+){0,3}[A-Za-z0-9]{1,16}$/;
const isText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;

function readAction(raw, { learned = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1) return null;
  const [kind] = keys;
  const value = raw[kind];
  if (kind === 'press') return typeof value === 'string' && SHOT_KEY.test(value) ? { action: 'press', key: value } : null;
  if (kind === 'goto') {
    return learned && typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && value.length <= 512
      ? { action: 'goto', path: value } : null;
  }
  if (!value || typeof value !== 'object') return null;
  const byRole = isText(value.role, 64) && isText(value.name, 256);
  const bySelector = isText(value.selector, 256);
  if (kind === 'click') {
    if (byRole && !bySelector) return { action: 'press_on', role: value.role, name: value.name };
    if (bySelector && !byRole) return { action: 'press_on', selector: value.selector };
    return null;
  }
  if (kind === 'fill') {
    if (typeof value.text !== 'string' || value.text.length > 500) return null;
    if (bySelector && !byRole) return { action: 'fill_in', selector: value.selector, value: value.text };
    if (learned && byRole && !bySelector) return { action: 'fill_in', role: value.role, name: value.name, value: value.text };
    return null;
  }
  if (kind === 'scroll') return bySelector ? { action: 'scroll_to', selector: value.selector } : null;
  return null;
}

function readActions(list, { learned = false, max = 5 } = {}) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > max) return null;
  const out = list.map((raw) => readAction(raw, { learned }));
  return out.every(Boolean) ? out : null;
}

// The plans the model's path left on an earlier run of this proposal
// (context.learnedPlans, services/shots-learned-plans.js): for each screen,
// the path it opened and the structured actions it took from there. Null
// unless every screen the change declares has one this pass can follow.
const MAX_LEARNED_ACTIONS = 20;
function learnedScreen(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string') return null;
  if (!raw.path.startsWith('/') || raw.path.startsWith('//') || raw.path.length > 512) return null;
  const actions = readActions(raw.actions, { learned: true, max: MAX_LEARNED_ACTIONS });
  return actions ? { path: raw.path, actions } : null;
}

function learnedPlan(raw, viewports) {
  if (!raw || typeof raw !== 'object' || !raw.screens || typeof raw.screens !== 'object') return null;
  const names = (Array.isArray(viewports) ? viewports : []).map((viewport) => viewport?.name);
  if (!names.length) return null;
  const screens = {};
  for (const name of names) {
    const screen = learnedScreen(raw.screens[name]);
    if (!screen) return null;
    screens[name] = screen;
  }
  return { screens };
}

const SHOTS_APP_PATH = /^\/app\/@shots-app(?:[/?#]|$)/;

/**
 * Whether one declared change is one this pass takes, and how: `{ ok: true,
 * way, … }` (`fixed`: its intent.shot; `learned`: the model's path on an
 * earlier run, `learned`; `steps`: its sentence steps read), or `{ ok:
 * false, reason }` from REASONS.
 */
function planStory(story, { statePersonas = null, learned = null } = {}) {
  const intent = story?.intent || {};
  if (intent.animation === 'motion') return { ok: false, reason: 'motion' };
  if (intent.controlledFailurePath || intent.controlledReply) return { ok: false, reason: 'controlled' };
  if (intent.hints?.setup && !setupAsksNothing(intent.hints.setup)) return { ok: false, reason: 'setup' };
  const expect = Array.isArray(intent.hints?.expectText) ? intent.hints.expectText.filter((t) => String(t || '').trim()) : [];
  const notPresent = intent.baseState === 'not_present';
  if (intent.shot) {
    // No sentence is read: the path, actions and target are the plan.
    const shot = intent.shot;
    if (typeof shot.path !== 'string' || !shot.path.startsWith('/') || shot.path.startsWith('//')
      || !isText(shot.target, 256)) return { ok: false, reason: 'shot_invalid' };
    if (SHOTS_APP_PATH.test(shot.path) || story.shotsApp) return { ok: false, reason: 'shots_app' };
    const actions = readActions(shot.actions);
    if (!actions) return { ok: false, reason: 'shot_invalid' };
    if (statePersonas && !statePersonas.includes(story.persona)) return { ok: false, reason: 'persona' };
    return { ok: true, way: 'fixed', path: shot.path, actions, target: shot.target, notPresent, expect, steps: [] };
  }
  const remembered = learnedPlan(learned, story?.viewports);
  if (remembered && !story.shotsApp) {
    if (statePersonas && !statePersonas.includes(story.persona)) return { ok: false, reason: 'persona' };
    return { ok: true, way: 'learned', ...remembered, target: null, notPresent, expect, steps: [] };
  }
  if (notPresent) return { ok: false, reason: 'not_present' };
  if (!expect.length) return { ok: false, reason: 'no_expect_text' };
  if (statePersonas && !statePersonas.includes(story.persona)) return { ok: false, reason: 'persona' };
  if (typeof intent.startPath !== 'string' || !intent.startPath.startsWith('/')) return { ok: false, reason: 'step_unread' };
  const steps = [];
  const declared = Array.isArray(intent.steps) ? intent.steps : [];
  for (let i = 0; i < declared.length; i += 1) {
    // Only the first step can be the start restated: after any other step
    // the page has moved.
    if (i === 0 && restatesStart(declared[i], { startPath: intent.startPath, persona: story.persona })) continue;
    const whole = parseStep(declared[i]);
    const parts = whole ? [whole] : splitThen(declared[i]).map((part) => parseStep(part));
    if (!parts.length || parts.some((step) => !step)) return { ok: false, reason: 'step_unread' };
    steps.push(...parts);
  }
  return { ok: true, way: 'steps', steps, expect };
}

// A path with one query parameter added (before any #), as the agent is told
// to add previewAt's.
function withQuery(pathText, key, value, { keep = false } = {}) {
  const hashAt = pathText.indexOf('#');
  const main = hashAt === -1 ? pathText : pathText.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : pathText.slice(hashAt);
  // A learned path already carries the parameter the model added.
  if (keep && new URL(main, 'http://path.invalid').searchParams.has(key)) return pathText;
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
// `abort` is the screen's shared flag: once the other side has failed, this
// one stops looking at once rather than waiting out its step.
async function findOne(candidates, deadline, abort = null) {
  for (;;) {
    for (const make of candidates) {
      const found = await visibleOf(make());
      if (found.length === 1) return found[0];
      if (found.length > 1) return null;
    }
    if (Date.now() >= deadline || abort?.reason) return null;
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

function scrollCandidates(page, { text, heading }) {
  return [...(heading ? [() => page.getByRole('heading', { name: exactly(text) })] : []), ...textCandidates(page, text)];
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

async function takeStep(page, origin, step, deadline, abort = null) {
  const until = Math.min(deadline, Date.now() + waits.step);
  switch (step.action) {
    case 'goto': return openPath(page, origin, step.path);
    case 'key': await page.keyboard.press(step.key); break;
    // Settling follows every step below; these add nothing more.
    case 'settle': case 'frame': break;
    case 'pause': {
      const end = Math.min(deadline, Date.now() + step.ms);
      while (Date.now() < end && !abort?.reason) await sleep(Math.min(250, end - Date.now()));
      break;
    }
    case 'click': {
      const target = await findOne(clickCandidates(page, step), until, abort);
      if (!target) throw new ReplayStop('step_failed');
      await target.click({ timeout: waits.step }).catch(() => { throw new ReplayStop('step_failed'); });
      break;
    }
    case 'fill': {
      const field = await findOne(fieldCandidates(page, step.field), until, abort);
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
      if (!await findOne(textCandidates(page, step.text), Math.min(deadline, Date.now() + waits.expect), abort)) {
        throw new ReplayStop('step_failed');
      }
      break;
    }
    case 'scroll': {
      if (step.bottom) {
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)).catch(() => {});
        break;
      }
      const target = await findOne(scrollCandidates(page, step), until, abort);
      if (!target) throw new ReplayStop('step_failed');
      await target.scrollIntoViewIfNeeded({ timeout: waits.step }).catch(() => {});
      break;
    }
    case 'look': {
      const target = await findOne(textCandidates(page, step.text), until, abort);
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

// One structured action (readAction), on the one visible element it names.
async function takeAction(page, origin, step, deadline, abort = null, waitMs = waits.step) {
  const until = Math.min(deadline, Date.now() + waitMs);
  const one = () => (step.selector
    ? [() => page.locator(step.selector)]
    : [() => page.getByRole(step.role, { name: step.name, exact: true })]);
  switch (step.action) {
    case 'goto': return openPath(page, origin, step.path);
    case 'press': await page.keyboard.press(step.key).catch(() => { throw new ReplayStop('step_failed'); }); break;
    case 'press_on': {
      const target = await findOne(one(), until, abort);
      if (!target) throw new ReplayStop('step_failed');
      await target.click({ timeout: waitMs }).catch(() => { throw new ReplayStop('step_failed'); });
      break;
    }
    case 'fill_in': {
      const field = await findOne(one(), until, abort);
      if (!field) throw new ReplayStop('step_failed');
      await field.fill(step.value, { timeout: waitMs }).catch(() => { throw new ReplayStop('step_failed'); });
      break;
    }
    case 'scroll_to': {
      const target = await findOne(one(), until, abort);
      if (!target) throw new ReplayStop('step_failed');
      await target.scrollIntoViewIfNeeded({ timeout: waitMs }).catch(() => {});
      break;
    }
    default: throw new ReplayStop('shot_invalid');
  }
  if (new URL(page.url()).origin !== origin) throw new ReplayStop('off_app');
  await settle(page);
  return undefined;
}

// A fixed shot's target: the one visible element its selector matches,
// waited for until `until`; null when none or more than one is there.
async function findTarget(page, selector, until, abort = null) {
  return findOne([() => page.locator(selector)], until, abort);
}

async function showsAll(page, words, deadline, abort = null) {
  for (const word of words) {
    const until = Math.min(deadline, Date.now() + waits.expect);
    let seen = false;
    while (!seen) {
      seen = (await visibleOf(page.getByText(String(word)), 4)).length > 0;
      if (seen || Date.now() >= until || abort?.reason) break;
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

const SHOT = { animations: 'disabled', timeout: 15_000 };
// A still at the density its browser saves at: CSS scale at 1x, else the
// device's (shots-device.js), as the agent's patched screenshot tool does
// (patch-playwright-mcp.js, SHOTS_SCREENSHOT_SCALE).
const shotAt = (density) => ({ ...SHOT, scale: density > 1 ? 'device' : 'css' });

// One side of one screen: opened in a browser that presents as the agent's
// does for that screen (shots-device.js: the phone's device descriptor, the
// desktop's density, at the declared size), its steps followed, its light
// shots taken. The page stays open for the close-ups and the dark shot
// (darkShot); `close` ends it.
async function openSide({ browser, devices, options, story, viewport, plan, side, origin, deadline, abort = null }) {
  if (abort?.reason) throw new ReplayStop(abort.reason);
  const context = await browser.newContext({
    ...device.screenContextOptions({ devices, phone: options.phone, deviceDensity: options.deviceDensity, viewport }),
    storageState: options.storageState,
    proxy: { server: options.proxy, bypass: '<-loopback>' },
    serviceWorkers: 'block',
  });
  const close = () => context.close().catch(() => {});
  // Closed by the other side's failure: whatever this side is waiting on
  // (a navigation, a click) ends there and then.
  if (abort) abort.closers.push(close);
  try {
    if (abort?.reason) throw new ReplayStop(abort.reason);
    if (fs.existsSync(PAGE_INIT_SCRIPT)) await context.addInitScript({ path: PAGE_INIT_SCRIPT });
    const page = await context.newPage();
    const shot = shotAt(options.density);
    // The before side of a change new in the proposal: what the actions
    // name may not be there, and the side is shot where it stands.
    const absent = side === 'before' && plan.notPresent === true;
    const follow = async (startPath) => {
      await openPath(page, origin, startPath);
      for (const step of plan.steps) {
        if (abort?.reason) throw new ReplayStop(abort.reason);
        if (Date.now() >= deadline) throw new ReplayStop('time');
        await takeStep(page, origin, step, deadline, abort);
      }
      for (const action of plan.actions || []) {
        if (abort?.reason) throw new ReplayStop(abort.reason);
        if (Date.now() >= deadline) throw new ReplayStop('time');
        try {
          await takeAction(page, origin, action, deadline, abort, absent ? ABSENT_WAIT_MS : waits.step);
        } catch (error) {
          if (absent && error instanceof ReplayStop && error.reason === 'step_failed') break;
          throw error;
        }
      }
    };
    // Brought into view: a fixed shot's target, which must be the one
    // element its selector matches (on a before side of a change new in the
    // proposal it may be missing, never more than one); else the element
    // the hints point at, else on the after side the first expected word.
    const bringIntoView = async () => {
      if (plan.target) {
        const until = absent ? Date.now() : Math.min(deadline, Date.now() + waits.expect);
        const element = await findTarget(page, plan.target, until, abort);
        if (!element && !absent) throw new ReplayStop(abort?.reason || 'target_missing');
        if (element) await element.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
        await settle(page, 800);
        return element;
      }
      const locator = focusLocator(page, story.intent?.hints?.focusTarget);
      const focus = locator ? (await visibleOf(locator, 2)) : [];
      const element = focus.length === 1 ? focus[0] : null;
      if (element) await element.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
      else if (side === 'after' && plan.expect.length) {
        const first = (await visibleOf(page.getByText(String(plan.expect[0])), 1))[0];
        if (first) await first.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
      }
      await settle(page, 1_500);
      return element;
    };
    await follow(options.startPath);
    if (side === 'after' && !await showsAll(page, plan.expect, deadline, abort)) {
      throw new ReplayStop(abort?.reason || 'expect_missing');
    }
    if (abort?.reason) throw new ReplayStop(abort.reason);
    const element = await bringIntoView();
    if (new URL(page.url()).origin !== origin) throw new ReplayStop('off_app');
    // The whole address but its origin: a tab or filter kept in the query is
    // part of the state the two sides must share.
    const where = (() => { const u = new URL(page.url()); return `${u.pathname}${u.search}${u.hash}`; })();
    const screen = await page.screenshot(shot);
    let elementShot = null;
    if (element) {
      const box = await elementBox(element);
      const fits = box && box.view[2] > 0 && box.view[3] > 0
        && box.view[2] <= viewport.width && box.view[3] <= viewport.height * 2;
      if (fits) {
        try { elementShot = { image: await element.screenshot(shot), box }; } catch { elementShot = null; }
      }
    }
    return {
      screen, element: elementShot, where, density: options.density, page, close,
      async darkShot(dark) {
        if (dark.inPlace) {
          try {
            await page.emulateMedia({ colorScheme: 'dark' });
            await sleep(DARK_SETTLE_MS);
            return await page.screenshot(shot);
          } finally {
            await page.emulateMedia({ colorScheme: 'light' }).catch(() => {});
          }
        }
        if (!dark.param) return null;
        // The page follows a URL parameter, not the system's mode: the same
        // state again with darkMode's parameter, scrolled to the same place.
        await follow(withQuery(options.startPath, dark.param, dark.value, { keep: plan.way === 'learned' }));
        await bringIntoView();
        return page.screenshot(shot);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

// A close-up (services/shots-closeups.js) of the after page where it stands:
// one region of the visible screen at a density, captured by Chrome's own
// clip.scale with the page's animations held, as the agent's browser takes
// one (patch-playwright-mcp.js CLOSEUP_HANDLER, its arguments read by the
// observer's closeupArgs). The region is in the screen still's coordinates;
// Chrome's clip is the document's.
async function takeCloseup(page, ask) {
  const { closeupArgs } = require('./shots-browser-observer');
  const c = closeupArgs({ rect: ask.rect, scale: ask.scale });
  if (!c) return null;
  const at = await page.evaluate(() => (window.visualViewport
    ? { x: window.visualViewport.pageLeft, y: window.visualViewport.pageTop, k: window.visualViewport.scale || 1 }
    : { x: window.scrollX, y: window.scrollY, k: 1 }));
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    const held = [];
    for (const a of document.getAnimations()) {
      try {
        const t = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : null;
        if (t && t.iterations === Infinity) { a.cancel(); held.push(a); } else a.finish();
      } catch { /* one that cannot be held is left */ }
    }
    window.__usernodeShotsHeld = held;
  }).catch(() => {});
  try {
    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      clip: {
        x: Math.round(at.x + c.x / at.k), y: Math.round(at.y + c.y / at.k),
        width: Math.max(1, Math.round(c.width / at.k)), height: Math.max(1, Math.round(c.height / at.k)),
        scale: c.scale * at.k,
      },
    });
    return Buffer.from(shot.data, 'base64');
  } finally {
    await page.evaluate(() => {
      for (const a of window.__usernodeShotsHeld || []) { try { a.play(); } catch { /* gone */ } }
      window.__usernodeShotsHeld = null;
    }).catch(() => {});
    await cdp.detach().catch(() => {});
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
      // A screen shot at a size the change did not declare is refused by
      // the same guard the agent's are (shots-files.checkScreenSize).
      const error = new ReplayStop(payload?.code === 'screen_size_mismatch' ? 'screen_size' : 'refused');
      error.status = response.status;
      throw error;
    }
    return payload;
  };
}

// Uploads may run a little past the pass's own deadline, never long: the
// model must still have its time for what is left.
const UPLOAD_GRACE_MS = 15_000;

async function saveOne(request, { change, screen, side, kind, theme = null, image, box = null, density = 1, deadline = Infinity }) {
  const left = deadline + UPLOAD_GRACE_MS - Date.now();
  if (left <= 0) throw new ReplayStop('time');
  const query = new URLSearchParams({
    change, screen, side, kind, ...(theme ? { theme } : {}),
    // Whether a still shows anybody's private things is the agent's call;
    // this pass cannot tell, so it says what the agent says when unsure.
    showsPrivate: '1',
    // The still's density, as the agent's bridge says it (shots-mcp.js
    // savedScreenshot): Homeroom keeps its 1x copy beside it.
    ...(density > 1 ? { density: String(density) } : {}),
    ...(box ? { focus: box.view.join(','), focusPage: box.page.join(',') } : {}),
  });
  const { result } = await request(`/shot?${query}`, { method: 'POST', binary: image, timeoutMs: Math.min(60_000, left) });
  return result || {};
}

// Both sides' light shots of one screen, in the order Homeroom checks them:
// the before screen, the after screen against it, then each element shot
// against its screen.
async function saveLight(request, { story, viewport, shots, sides, deadline = Infinity }) {
  const base = { change: story.id, screen: viewport.name, deadline };
  for (const side of sides) {
    const result = await saveOne(request, { ...base, side, kind: 'screen', image: shots[side].screen, density: shots[side].density });
    if (result.saved === false) throw new ReplayStop('refused');
    if (result.sameAsOtherSide) throw new ReplayStop('same_both_sides');
  }
  for (const side of sides) {
    const element = shots[side].element;
    if (!element) continue;
    const result = await saveOne(request, {
      ...base, side, kind: 'element', image: element.image, box: element.box, density: shots[side].density,
    });
    if (result.saved === false || result.elementNotInScreen) throw new ReplayStop('element_mismatch');
  }
}

// In a run taken at device density, the close-ups Homeroom wants of this
// screen once both its light screens are saved, taken on the after page
// where it stands, as the agent's bridge takes them behind its save_shot
// (shots-mcp.js takeCloseups). One that cannot be taken or is not kept is
// left, as the agent is told to leave it: the card draws that piece from the
// still.
// They are optional, so they never run past the pass's own deadline: the
// model must still have its time for what is left.
const CLOSEUP_MAX_MS = 10_000;
const HUNG = Symbol('hung');
async function saveCloseups(request, { story, viewport, page, deadline = Infinity }) {
  const left = () => deadline - Date.now();
  if (left() <= 0) return 0;
  let wanted = [];
  try {
    wanted = (await request('/closeups', { timeoutMs: Math.min(30_000, left()) })).result?.closeups || [];
  } catch { return 0; }
  let kept = 0;
  for (const ask of wanted) {
    if (ask.saved || ask.change !== story.id || ask.screen !== viewport.name) continue;
    if (left() <= 0) break;
    try {
      // A page that stops answering mid-capture must not hold the pass
      // past its deadline: the capture is given up on, and the page's
      // context is closed with the screen's others when this returns.
      let timer;
      const image = await Promise.race([
        takeCloseup(page, ask),
        new Promise((resolve) => { timer = setTimeout(() => resolve(HUNG), Math.min(CLOSEUP_MAX_MS, left())); }),
      ]).finally(() => clearTimeout(timer));
      if (image === HUNG) break;
      if (!image || left() <= 0) continue;
      const query = new URLSearchParams({ change: ask.change, screen: ask.screen, part: String(ask.part) });
      await request(`/closeup?${query}`, { method: 'POST', binary: image, timeoutMs: Math.min(60_000, left()) });
      kept += 1;
    } catch { /* left: the card draws it from the still */ }
  }
  return kept;
}

// Each side's dark shot, decided on its own: a proposal that adds a dark
// mode has a before side that looks the same in dark (not kept) and an after
// side that does not. Taken after the light shots and close-ups, so those
// show the light page where it stood.
async function saveDark(request, { story, viewport, taken, sides, dark, deadline = Infinity }) {
  const base = { change: story.id, screen: viewport.name, deadline };
  let tried = 0;
  let same = 0;
  for (const side of sides) {
    let image;
    try { image = await taken[side].darkShot(dark); } catch (error) {
      throw new ReplayStop(error?.reason === 'time' ? 'time' : 'dark_refused');
    }
    if (!image) continue;
    tried += 1;
    let result;
    try { result = await saveOne(request, { ...base, side, kind: 'screen', theme: 'dark', image, density: taken[side].density }); }
    catch (error) { throw new ReplayStop(error?.reason === 'time' ? 'time' : 'dark_refused'); }
    if (result.sameAsLight) { same += 1; continue; }
    if (result.saved === false) throw new ReplayStop('dark_refused');
  }
  // Switching the system's mode changed nothing on either side: this screen
  // is taken again with darkMode's parameter, and so are the next; when that
  // changes nothing either, the app has no dark mode and none is taken.
  if (tried && same === tried) {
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
  // A run taken at the screen's own density (services/shots-density.js) is
  // shot at it here too, as the agent's browsers would (shots-device.js).
  const deviceDensity = device.deviceDensityOn(env);
  const reasons = {};
  const leave = (reason) => { reasons[reason] = (reasons[reason] || 0) + 1; };
  const learnedPlans = context?.learnedPlans && typeof context.learnedPlans === 'object' ? context.learnedPlans : {};
  const plans = stories.map((story) => ({
    story, plan: planStory(story, { statePersonas, learned: learnedPlans[story?.id] || null }),
  }));
  // Each change's way and time, for the run's trace (#7795).
  const timings = [];
  for (const { story, plan } of plans) {
    if (!plan.ok) {
      leave(plan.reason);
      timings.push({ id: story?.id, way: story?.intent?.shot ? 'fixed' : 'steps', ms: 0, shot: false, reason: plan.reason });
    }
  }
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
        const storyStarted = now();
        // A screen's both sides, opened at once: the first side to fail
        // stops the other at once, as the change is the model's either way.
        const capture = (screen) => {
          const sides = afterOnly ? ['after'] : ['before', 'after'];
          const abort = { reason: null, closers: [] };
          return Promise.allSettled(sides.map((side) => openSide({
            browser, devices: pw.devices, options: screen.options, story, viewport: screen.viewport, plan: screen.plan, side,
            origin: sideOrigin[side], deadline, abort,
          }).catch((error) => {
            if (!abort.reason) {
              abort.reason = error instanceof ReplayStop ? error.reason : 'error';
              for (const close of abort.closers) close();
            }
            throw error;
          }))).then((opened) => ({ sides, abort, opened }));
        };
        const closeAll = (captured) => Promise.all(captured.opened
          .filter((one) => one.status === 'fulfilled' && one.value).map((one) => one.value.close()));
        let pending = [];
        try {
          if (now() >= deadline) throw new ReplayStop('time');
          const screens = (story.viewports || []).map((viewport) => {
            const browserName = context.screenBrowsers?.[story.id]?.[viewport.name];
            const phone = typeof browserName === 'string' ? /_phone$/.test(browserName) : viewport.width < PHONE_WIDTH_BELOW;
            // A learned plan has a path and actions of each screen's own.
            const screenPlan = plan.way === 'learned' ? { ...plan, ...plan.screens[viewport.name] } : plan;
            let startPath = plan.way === 'steps' ? story.intent.startPath : screenPlan.path;
            if (context.previewAt?.param && context.previewAt?.at) {
              startPath = withQuery(startPath, String(context.previewAt.param), String(context.previewAt.at),
                { keep: plan.way === 'learned' });
            }
            return {
              viewport,
              plan: screenPlan,
              options: {
                phone,
                deviceDensity,
                density: device.stillDensity({ phone, deviceDensity }),
                startPath,
                storageState: path.join(stateDir, `${story.persona}.json`),
                proxy: proxyFor(story.persona, sharedProxy),
              },
            };
          });
          // A fixed or learned plan opens every screen at once (#7795): it
          // waits on nothing it reads, so its screens do not depend on each
          // other. A plan read from sentences keeps one screen at a time.
          pending = plan.way === 'steps' ? [] : screens.map(capture);
          for (let i = 0; i < screens.length; i += 1) {
            const { viewport } = screens[i];
            if (now() >= deadline) throw new ReplayStop('time');
            const captured = pending[i] ? await pending[i] : await capture(screens[i]);
            const { sides, abort, opened } = captured;
            const taken = Object.fromEntries(sides.map((side, j) => [side, opened[j].value]));
            try {
              // The side that failed first names the reason: the other only
              // stopped because of it.
              const failed = opened.find((one) => one.status === 'rejected');
              if (failed) throw abort.reason ? new ReplayStop(abort.reason) : failed.reason;
              // Both sides must have ended on the same page: a before side
              // that landed elsewhere (a sign-in page, a redirect) is not the
              // state the after side shows. A change new in the proposal is
              // shot where its before side stands.
              if (!afterOnly && !plan.notPresent && taken.before.where !== taken.after.where) throw new ReplayStop('path_differs');
              dark.retryThis = false;
              await saveLight(request, { story, viewport, shots: taken, sides, deadline });
              if (deviceDensity && !afterOnly) await saveCloseups(request, { story, viewport, page: taken.after.page, deadline });
              await saveDark(request, { story, viewport, taken, sides, dark, deadline });
              // A dark shot the system's mode could not take is taken again
              // once, with darkMode's parameter, on the same pages: the light
              // stills and their close-ups stay the ones already saved.
              if (dark.retryThis) {
                dark.retryThis = false;
                await saveDark(request, { story, viewport, taken, sides, dark, deadline });
              }
            } finally {
              pending[i] = null;
              await closeAll(captured);
            }
          }
          done.push(story.id);
          timings.push({ id: story.id, way: plan.way, ms: Math.max(0, now() - storyStarted), shot: true });
        } catch (error) {
          const reason = error instanceof ReplayStop ? error.reason : 'error';
          leave(reason);
          timings.push({ id: story.id, way: plan.way, ms: Math.max(0, now() - storyStarted), shot: false, reason });
        } finally {
          // Screens opened ahead of one that failed are closed too.
          await Promise.all(pending.filter(Boolean).map((one) => one.then(closeAll).catch(() => {})));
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
    stories: timings,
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
    stories: outcome.stories,
  });
  process.exit(allDone ? EXIT_ALL_DONE : EXIT_SOME_LEFT);
}

if (require.main === module) main();

module.exports = {
  EXIT_ALL_DONE, EXIT_SOME_LEFT, REASONS, WAYS, parseStep, planStory, plainName, restatesStart, setupAsksNothing, splitThen,
  withoutPlace, withQuery, readAction, readActions, learnedPlan,
  proxyFor, replay,
};
