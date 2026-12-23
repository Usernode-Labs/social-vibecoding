#!/usr/bin/env node
'use strict';

// Image-build smoke test for the exact browser MCP command and flags used by
// before/after turns. Listing tools catches a missing MCP binary; calling a
// browser tool also catches Chromium startup failures in the worker image,
// and a named screenshot proves shots land where the shots bridge reads them,
// answered with their image (patch-playwright-mcp.js), at 1x as every run
// takes them today, and, as a run taken at device density does, at the
// browser's density: the file is the image the tool answered with, times that
// density, wide. An action's answer carries the page snapshot (the same
// patch), and closing the browser writes its clip into the same directory.

const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REQUIRED_TOOLS = [
  'browser_navigate', 'browser_navigate_back', 'browser_snapshot',
  'browser_take_screenshot', 'browser_click', 'browser_type',
  'browser_fill_form', 'browser_press_key', 'browser_select_option',
  'browser_hover', 'browser_mouse_move_xy', 'browser_drag', 'browser_resize', 'browser_wait_for',
  'browser_console_messages', 'browser_network_requests', 'browser_tabs',
  'browser_close',
];

// A PNG's width, off its header.
function pngWidth(buffer) {
  return buffer.length > 24 && buffer.toString('latin1', 12, 16) === 'IHDR' ? buffer.readUInt32BE(16) : 0;
}

// A close-up of a 20 x 10 region at 6.5 (patch-playwright-mcp.js
// `closeup`) must be saved 130 x 65, and answer with no image.
const CLOSEUP = { x: 0, y: 0, width: 20, height: 10, scale: 6.5 };
// A page with something in its snapshot, that needs no network or proxy.
const SNAPSHOT_PAGE = 'data:text/html,<title>Shots smoke</title><h1>Shots smoke</h1>';

// How long a stopped browser server gets to close Chromium and exit.
const EXIT_TIMEOUT_MS = 10_000;

// Settles only once the browser server has exited: the observer writes a last
// diagnostics line as it goes, so a caller that deleted the run's directory
// any earlier could find a file back in it and fail the image build.
function verifyBrowser(server, navigationChecks = [], { density = null, closeup = false, clip = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args, {
      env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    let errors = '';
    let settled = false;
    let tools;
    let phase = 'tools/list';
    const finish = (error, tools) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      const settle = () => (error ? reject(error) : resolve(tools));
      // Never started, or already gone.
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return settle();
      const force = setTimeout(() => child.kill('SIGKILL'), EXIT_TIMEOUT_MS);
      child.once('exit', () => { clearTimeout(force); settle(); });
      child.kill();
      return undefined;
    };
    const timeout = setTimeout(() => finish(new Error(`Browser MCP ${phase} timed out after 60 seconds: ${errors.slice(-500)}`)), 60_000);
    child.on('error', (error) => finish(error));
    child.on('exit', (code, signal) => finish(new Error(`Browser MCP exited during ${phase} (${code ?? signal}): ${errors.slice(-1000)}`)));
    child.stdin.on('error', (error) => finish(error));
    child.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-2000); });
    // With clips on, closing the browser writes the session's video into its
    // directory, where the shots bridge reads the newest one.
    const closeAndCheckClip = () => {
      if (!clip) return finish(null, tools);
      phase = 'browser_close clip';
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 95, method: 'tools/call', params: {
        name: 'browser_close', arguments: {},
      } })}\n`);
      return undefined;
    };
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > 1_000_000) return finish(new Error('Browser MCP output exceeded the smoke-test limit.'));
      let end;
      while ((end = output.indexOf('\n')) !== -1) {
        const line = output.slice(0, end);
        output = output.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 2) {
          if (message.error) return finish(new Error(`Browser MCP tools/list failed: ${JSON.stringify(message.error).slice(0, 500)}`));
          tools = message.result?.tools || [];
          const names = new Set(tools.map((tool) => tool.name));
          const missing = REQUIRED_TOOLS.filter((name) => !names.has(name));
          if (missing.length) return finish(new Error(`Browser MCP is missing tools: ${missing.join(', ')}`));
          phase = 'browser_tabs';
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
            name: 'browser_tabs', arguments: { action: 'list' },
          } })}\n`);
        } else if (message.id === 3) {
          if (message.error || message.result?.isError) {
            return finish(new Error(`Browser MCP browser_tabs failed: ${JSON.stringify(message.error || message.result).slice(0, 1200)}; stderr: ${errors.slice(-500)}`));
          }
          const response = (message.result?.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
          if (!/^### Result\n(?:No open tabs|- \d+:)/m.test(response)) {
            return finish(new Error(`Browser MCP browser_tabs returned no tab listing: ${response.slice(0, 500)}`));
          }
          phase = 'browser_navigate snapshot';
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: {
            name: 'browser_navigate', arguments: { url: SNAPSHOT_PAGE },
          } })}\n`);
        } else if (message.id === 30) {
          // The shots agent reads the page from an action's answer: it has
          // no tool that could open a snapshot file.
          const response = (message.result?.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
          if (message.error || message.result?.isError
              || !/### Snapshot\n```yaml\n[\s\S]*heading "Shots smoke"/.test(response)) {
            return finish(new Error(`Browser MCP navigation did not answer with the page snapshot: ${(response || JSON.stringify(message.error)).slice(0, 600)}`));
          }
          phase = 'browser_mouse_move_xy';
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: {
            name: 'browser_mouse_move_xy', arguments: { x: 10, y: 10 },
          } })}\n`);
        } else if (message.id === 4) {
          if (message.error || message.result?.isError) {
            return finish(new Error(`Browser MCP coordinate hover failed: ${JSON.stringify(message.error || message.result).slice(0, 1200)}`));
          }
          phase = 'browser_take_screenshot';
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 90, method: 'tools/call', params: {
            name: 'browser_take_screenshot', arguments: { filename: 'image-smoke.png' },
          } })}\n`);
        } else if (message.id === 90) {
          const outputDir = server.args[server.args.indexOf('--output-dir') + 1];
          if (message.error || message.result?.isError || !server.args.includes('--output-dir')
              || !fs.existsSync(path.join(outputDir, 'image-smoke.png'))) {
            return finish(new Error(`Browser MCP did not save a named screenshot in its shots directory: ${JSON.stringify(message.error || message.result).slice(0, 600)}`));
          }
          if (!(message.result?.content || []).some((item) => item.type === 'image')) {
            return finish(new Error('Browser MCP answered a named screenshot without its image; the shots agent looks at every shot it saves (patch-playwright-mcp.js).'));
          }
          if (closeup) {
            phase = 'browser_take_screenshot closeup';
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: {
              name: 'browser_take_screenshot', arguments: { filename: 'closeup-smoke.png', closeup: CLOSEUP },
            } })}\n`);
          }
          if (density) {
            const saved = pngWidth(fs.readFileSync(path.join(outputDir, 'image-smoke.png')));
            const image = (message.result?.content || []).find((item) => item.type === 'image');
            const answered = image ? pngWidth(Buffer.from(String(image.data || ''), 'base64')) : 0;
            if (!answered || saved !== answered * density) {
              return finish(new Error(`Browser MCP saved a ${saved} px screenshot for a ${answered} px screen; `
                + `shots must be saved at ${density}x (patch-playwright-mcp.js, write-shots-mcp-config.js).`));
            }
          }
          if (closeup) return undefined;
          if (navigationChecks.length) {
            phase = 'browser_navigate';
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {
              name: 'browser_navigate', arguments: { url: navigationChecks[0].url },
            } })}\n`);
          } else return closeAndCheckClip();
        } else if (message.id === 91) {
          const outputDir = server.args[server.args.indexOf('--output-dir') + 1];
          const file = path.join(outputDir, 'closeup-smoke.png');
          const saved = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
          const size = saved.length > 24 ? [saved.readUInt32BE(16), saved.readUInt32BE(20)] : [0, 0];
          if (message.error || message.result?.isError || size[0] !== 130 || size[1] !== 65
              || (message.result?.content || []).some((item) => item.type === 'image')) {
            return finish(new Error(`Browser MCP close-up was not saved 130 x 65 without an image (${size.join(' x ')}): `
              + `${JSON.stringify(message.error || message.result).slice(0, 600)}`));
          }
          return closeAndCheckClip();
        } else if (message.id === 95) {
          const outputDir = server.args[server.args.indexOf('--output-dir') + 1];
          const clips = fs.readdirSync(outputDir).filter((name) => name.endsWith('.webm')
            && fs.statSync(path.join(outputDir, name)).size > 0);
          if (message.error || message.result?.isError || !clips.length) {
            return finish(new Error(`Browser MCP wrote no clip on close in its shots directory: ${JSON.stringify(message.error || message.result).slice(0, 600)}`));
          }
          return finish(null, tools);
        } else if (message.id >= 5 && message.id < 5 + navigationChecks.length) {
          const index = message.id - 5;
          const response = (message.result?.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
          // absentText is what must not be there: the signed-out guest must
          // see no signed-in page and no app frame. presentText is anything
          // else that must be: a phone browser's page sees a phone.
          if (message.error || message.result?.isError || !response.includes(navigationChecks[index].expectedText)
              || (navigationChecks[index].iframeText && !response.includes(navigationChecks[index].iframeText))
              || (navigationChecks[index].presentText || []).some((text) => !response.includes(text))
              || (navigationChecks[index].absentText || []).some((text) => response.includes(text))) {
            return finish(new Error(`Browser MCP ${phase} did not load its expected state: ${response.slice(0, 500)}`));
          }
          const next = navigationChecks[index + 1];
          if (!next) return closeAndCheckClip();
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id + 1, method: 'tools/call', params: {
            name: 'browser_navigate', arguments: { url: next.url },
          } })}\n`);
        }
      }
    });
    for (const message of [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'shots-image-smoke', version: '1' },
      } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    ]) child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-mcp-smoke-'));
  try {
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir);
    for (const persona of ['member', 'read_only_admin', 'full_admin', 'guest']) {
      fs.writeFileSync(path.join(stateDir, `${persona}.json`), '{"cookies":[],"origins":[]}');
    }
    const output = path.join(dir, 'mcp.json');
    const hostedFile = path.join(stateDir, 'hosted-origins.json');
    fs.writeFileSync(hostedFile, JSON.stringify({
      version: 2, baseOrigin: 'http://base.example.invalid',
      headOrigin: 'http://head.example.invalid', apps: [],
    }));
    const diagnosticFile = path.join(dir, 'browser-diagnostics.log');
    fs.writeFileSync(diagnosticFile, '');
    // Each browser as a run takes it today (1x), then the two kinds again as
    // a run taken at device density does (services/shots-density.js).
    const dense = path.join(dir, 'mcp-dense.json');
    for (const [file, density] of [[output, '0'], [dense, '1']]) execFileSync(process.execPath, [path.join(__dirname, 'write-shots-mcp-config.js'), file], {
      env: {
        ...process.env,
        SHOTS_DEVICE_DENSITY: density,
        SHOTS_BROWSER_STATE_DIR: stateDir,
        SHOTS_BROWSER_DIAGNOSTIC_FILE: diagnosticFile,
        SHOTS_PROXY_SERVER: 'http://127.0.0.1:17891',
        SHOTS_BASE_ORIGIN: 'http://base.example.invalid',
        SHOTS_HEAD_ORIGIN: 'http://head.example.invalid',
        SHOTS_HOSTED_ORIGINS_FILE: hostedFile,
        SHOTS_DIR: path.join(dir, 'shots'),
        // Exercise the clip-recording flag too; motion changes turn it on.
        SHOTS_RECORD_CLIPS: '1',
        // And a phone browser: the installed Playwright must know its device.
        SHOTS_PHONE_PERSONAS: '["member"]',
      },
    });
    for (const persona of ['member', 'admin', 'full_admin', 'guest']) {
      fs.mkdirSync(path.join(dir, 'shots', persona), { recursive: true });
    }
    const configs = { 1: JSON.parse(fs.readFileSync(output, 'utf8')), device: JSON.parse(fs.readFileSync(dense, 'utf8')) };
    for (const [persona, mode] of [['browser_member', 1], ['browser_admin', 1], ['browser_full_admin', 1],
      ['browser_guest', 1], ['browser_member_phone', 1], ['browser_member', 'device'], ['browser_member_phone', 'device']]) {
      fs.writeFileSync(diagnosticFile, '');
      const phone = persona.endsWith('_phone');
      // 1x while the experiment is off; on, 3: the iPhone 15 device's
      // density, and the desktop browsers' own (write-shots-mcp-config.js).
      const density = mode === 1 ? 1 : 3;
      // Close-ups are taken only in runs at device density.
      const tools = await verifyBrowser(configs[mode].mcpServers[persona], [], { density, closeup: mode !== 1, clip: true });
      const records = fs.readFileSync(diagnosticFile, 'utf8').trim().split('\n')
        .filter((line) => line.startsWith('__USERNODE_SHOTS_BROWSER__ '))
        .flatMap((line) => {
          try { return [JSON.parse(line.slice('__USERNODE_SHOTS_BROWSER__ '.length))]; }
          catch { return []; }
        })
        .filter((event) => event.persona === (persona === 'browser_admin' ? 'admin'
          : persona === 'browser_full_admin' ? 'full_admin'
            : persona === 'browser_guest' ? 'guest' : 'member') && (event.phone === true) === phone);
      if (!records.some((event) => event.kind === 'browser_call_start')
          || !records.some((event) => event.kind === 'browser_call_end')) {
        throw new Error(`Browser observer did not record ${persona} tool timing`);
      }
      process.stdout.write(`${persona}: ${tools.length} MCP tools available; Chromium opened a tab; shots at ${density}x; a clip on close\n`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { verifyBrowser, pngWidth, REQUIRED_TOOLS };
