#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { browserAllowedOrigins } = require('./shots-hosted-origins');

const output = process.argv[2];
const stateDir = process.env.SHOTS_BROWSER_STATE_DIR;
const proxy = process.env.SHOTS_PROXY_SERVER;
const hostedFile = process.env.SHOTS_HOSTED_ORIGINS_FILE;
if (!output || !stateDir || !proxy || !hostedFile) {
  throw new Error('Shots MCP config inputs are incomplete.');
}
const baseOrigin = new URL(process.env.SHOTS_BASE_ORIGIN).origin;
const headOrigin = new URL(process.env.SHOTS_HEAD_ORIGIN).origin;
// The browsers carry no origin allowlist of their own: they may load the
// public internet (a CDN script, map tiles), and the shots proxy is the
// boundary that keeps them off every non-public address (shots-boundary.js).
// The pair and the hosted-app catalog are still checked here, so a run whose
// catalog does not match its pair fails before any browser starts.
browserAllowedOrigins(baseOrigin, headOrigin, hostedFile);
// Each persona's browser saves the shots agent's named screenshots, and
// its clips when a browser session closes, into its own directory, where the
// shots bridge (and nothing else) reads them back. Video is recorded only
// when a declared change is motion a still cannot show.
const shotsDir = process.env.SHOTS_DIR;
if (!shotsDir) throw new Error('Shots MCP config inputs are incomplete.');
const recordClips = process.env.SHOTS_RECORD_CLIPS === '1';
// Clips are recorded at the motion screens' own size (a phone clip at a
// desktop size is mostly grey); 1280x800 when the platform names none. The
// phone browsers record at the phone motion screens' size.
const SIZE = /^[1-9][0-9]{2,3}x[1-9][0-9]{2,3}$/;
const clipSize = SIZE.test(process.env.SHOTS_CLIP_SIZE || '') ? process.env.SHOTS_CLIP_SIZE : '1280x800';
const phoneClipSize = SIZE.test(process.env.SHOTS_PHONE_CLIP_SIZE || '')
  ? process.env.SHOTS_PHONE_CLIP_SIZE : clipSize;
// A persona with a phone screen (narrower than a tablet,
// visible-changes.phoneScreen) also gets a phone browser: the same storage
// state, proxy listener and init script, presenting as an iPhone running
// Safari through Playwright's device descriptor (its user agent, touch,
// isMobile and screen density), so a page that asks what it runs on answers
// as a phone. It saves into its own directory beside the persona's
// (`member_phone`): the boundary keeps one closed-session record per
// directory, so a desktop session can never stand for a phone clip's.
const PHONE_DEVICE = 'iPhone 15';
// Experimental, off unless the platform switched it on for this run
// (services/shots-density.js): shots saved at the screen's own density.
// The browsers then save at device scale (patch-playwright-mcp.js
// reads SHOTS_SCREENSHOT_SCALE), so the browser's density is the shots'
// density: the phone's is its device's (3), and a desktop browser draws at
// 3 too, so a card can zoom into a change without drawing it soft (at 2,
// one desktop piece in eight the card shows needed more: the close-up
// capture design, 2026-10-21). Playwright takes a density only with a fixed viewport, so the
// desktop browser opens at 1280x720 instead of its window's size; the agent
// resizes to each declared screen before it shoots, as it always has. Off,
// every shot is 1x, as it always was.
const deviceDensity = process.env.SHOTS_DEVICE_DENSITY === '1';
const DESKTOP_DENSITY = 3;
const sizeOf = (size) => {
  const [width, height] = size.split('x').map(Number);
  return { width, height };
};
const PERSONAS = ['member', 'read_only_admin', 'full_admin', 'guest', 'invited_member', 'invited_member_listed', 'caught_up_member',
  'newcomer', 'newcomer_waitlist'];
// Which desktop browsers this run starts (services/worker.js
// SHOTS_BROWSER_PERSONAS): the four ordinary ones, plus an invited
// fixture's only when the run's declared changes name it.
const ORDINARY_PERSONAS = ['member', 'read_only_admin', 'full_admin', 'guest'];
let browserPersonas;
try { browserPersonas = JSON.parse(process.env.SHOTS_BROWSER_PERSONAS || 'null'); } catch { browserPersonas = null; }
if (!Array.isArray(browserPersonas) || !browserPersonas.length
    || !browserPersonas.every((persona) => PERSONAS.includes(persona))
    || !ORDINARY_PERSONAS.every((persona) => browserPersonas.includes(persona))) {
  browserPersonas = [...ORDINARY_PERSONAS];
}
let phonePersonas;
try { phonePersonas = JSON.parse(process.env.SHOTS_PHONE_PERSONAS || '[]'); } catch { phonePersonas = null; }
if (!Array.isArray(phonePersonas) || !phonePersonas.every((persona) => PERSONAS.includes(persona))) {
  throw new Error('Shots MCP config inputs are invalid.');
}
// A phone browser reads its persona's saved storage state, so its desktop
// browser must have been bootstrapped for it.
phonePersonas = phonePersonas.filter((persona) => browserPersonas.includes(persona));
const directory = (persona, phone = false, before = false) => (
  `${persona === 'read_only_admin' ? 'admin' : persona}${phone ? '_phone' : ''}${before ? '_before' : ''}`);
// The browsers that get a twin for the before side (services/worker.js
// SHOTS_TWIN_BROWSERS): the ones the run's declared changes are shot in,
// unless the run takes only the after side. A twin is the same browser (the
// same persona, storage state, proxy listener and device) saving into its own
// directory, `<…>_before`, so the agent can take the same step on both sides
// in one turn instead of walking the before side after the after side.
// Chromium starts only on a browser's first call, so an unused twin costs
// one idle server process.
let twinBrowsers;
try { twinBrowsers = JSON.parse(process.env.SHOTS_TWIN_BROWSERS || '[]'); } catch { twinBrowsers = []; }
if (!Array.isArray(twinBrowsers)) twinBrowsers = [];
const twinned = (persona, phone = false) => twinBrowsers.includes(`browser_${directory(persona, phone)}`);
for (const persona of browserPersonas) {
  fs.mkdirSync(path.join(shotsDir, directory(persona)), { recursive: true, mode: 0o700 });
  if (twinned(persona)) fs.mkdirSync(path.join(shotsDir, directory(persona, false, true)), { recursive: true, mode: 0o700 });
  if (phonePersonas.includes(persona)) {
    fs.mkdirSync(path.join(shotsDir, directory(persona, true)), { recursive: true, mode: 0o700 });
    if (twinned(persona, true)) {
      fs.mkdirSync(path.join(shotsDir, directory(persona, true, true)), { recursive: true, mode: 0o700 });
    }
  }
}
// Each persona's browser reaches its own proxy listener, which is how the
// proxy knows whose identity a hosted app's page load should carry. Without
// the ports (the image-build verifiers) every browser shares one listener
// and nothing is attached, as before. A phone browser shares its persona's.
let personaPorts = {};
try { personaPorts = JSON.parse(process.env.SHOTS_PROXY_PERSONA_PORTS || '{}') || {}; } catch { personaPorts = {}; }
const proxyFor = (persona) => {
  const personaPort = personaPorts[persona];
  if (!Number.isSafeInteger(personaPort) || personaPort <= 0 || personaPort > 65535) return proxy;
  const shared = new URL(proxy);
  return `${shared.protocol}//${shared.hostname}:${personaPort}`;
};
// A browser's own Playwright settings, written beside this config when it
// has any: the desktop density's fixed viewport, and the clip recording (the
// browser's video of each page, saved into its directory when the page
// closes). A phone's screen comes from its --device; Playwright merges the
// two key by key.
const browserConfig = (persona, phone, before = false) => {
  const observed = directory(persona, phone, before);
  const contextOptions = {
    ...(!phone && deviceDensity
      ? { viewport: { width: 1280, height: 720 }, deviceScaleFactor: DESKTOP_DENSITY } : {}),
    ...(recordClips
      ? { recordVideo: { dir: path.join(shotsDir, observed), size: sizeOf(phone ? phoneClipSize : clipSize) } } : {}),
  };
  if (!Object.keys(contextOptions).length) return null;
  const file = path.join(path.dirname(path.resolve(output)), `shots-browser-${observed}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ browser: { contextOptions } })}\n`, { mode: 0o600 });
  return file;
};
const browserArgs = (persona, { phone = false, before = false } = {}) => {
  const observed = directory(persona, phone, before);
  const settings = browserConfig(persona, phone, before);
  return [
    '/usr/local/bin/shots-browser-observer.js',
    observed,
    '--browser', 'chromium', '--headless', '--isolated', '--no-sandbox', '--caps', 'vision',
    ...(phone ? ['--device', PHONE_DEVICE] : []),
    ...(settings ? ['--config', settings] : []),
    '--storage-state', path.join(stateDir, `${persona}.json`),
    '--block-service-workers', '--image-responses', 'allow',
    '--proxy-server', proxyFor(persona),
    // Chromium sends loopback addresses past a proxy unless told not to.
    // Playwright adds this rule by default; naming it here keeps the worker's
    // own loopback services behind the proxy's refusal if that default goes.
    '--proxy-bypass', '<-loopback>',
    '--timeout-action', '10000', '--timeout-navigation', '30000',
    // #4087: every page starts with the install strip already dismissed.
    '--init-script', '/usr/local/share/usernode/shots-page-init.js',
    '--output-dir', path.join(shotsDir, observed),
    // The files a page may be handed are the server's workspace: the
    // observer starts it in the read-only samples directory, and the root is
    // that directory rather than the one the agent's client names. Answers
    // name saved files by their whole path, which the observer stamps.
    '--ignore-roots', '--file-paths', 'absolute',
  ];
};
const browserEnv = {
  SHOTS_ALLOWED_ORIGINS: JSON.stringify([baseOrigin, headOrigin]),
  SHOTS_BROWSER_DIAGNOSTIC_FILE: process.env.SHOTS_BROWSER_DIAGNOSTIC_FILE || '',
  SHOTS_NAVIGATION_HINTS: process.env.SHOTS_NAVIGATION_HINTS || '{}',
  // #6379: every shots browser's screenshot first waits for the page to
  // settle. The coding agent's in-loop browser is not written here and does
  // not get it.
  SHOTS_SCREENSHOT_SETTLE: '1',
  ...(deviceDensity ? { SHOTS_SCREENSHOT_SCALE: 'device' } : {}),
  // The observer parks the pointer before a recorded session ends.
  ...(recordClips ? { SHOTS_RECORD_CLIPS: '1' } : {}),
};
const config = {
  mcpServers: {
    shots: { command: 'node', args: ['/usr/local/bin/shots-mcp.js'] },
    // Each ordinary persona's desktop browser, always started, plus an
    // invited fixture's when this run declares a change for it: each is one
    // more browser server in the worker's memory.
    ...Object.fromEntries(browserPersonas.map((persona) => [`browser_${directory(persona)}`,
      { command: 'node', args: browserArgs(persona), env: browserEnv }])),
    // Only the phone browsers this run's phone screens need: each is one
    // more browser server in the worker's memory.
    ...Object.fromEntries(phonePersonas.map((persona) => [`browser_${directory(persona, true)}`,
      { command: 'node', args: browserArgs(persona, { phone: true }), env: browserEnv }])),
    // Their twins for the before side, the same browser saving apart.
    ...Object.fromEntries(browserPersonas.filter((persona) => twinned(persona))
      .map((persona) => [`browser_${directory(persona, false, true)}`,
        { command: 'node', args: browserArgs(persona, { before: true }), env: browserEnv }])),
    ...Object.fromEntries(phonePersonas.filter((persona) => twinned(persona, true))
      .map((persona) => [`browser_${directory(persona, true, true)}`,
        { command: 'node', args: browserArgs(persona, { phone: true, before: true }), env: browserEnv }])),
  },
};
fs.writeFileSync(output, `${JSON.stringify(config)}\n`, { mode: 0o600 });
