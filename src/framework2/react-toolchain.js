'use strict';

// This module runs in the project worker or the developer's local checkout.
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const execFileAsync = require('node:util').promisify(execFile);
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
const D = require('./declarations');

async function prepare(root) {
  const modules = path.join(root, 'node_modules');
  const cache = process.env.HOMEROOM_REACT_TOOLCHAIN;
  const installed = fs.lstatSync(modules, { throwIfNoEntry: false });
  if (!cache) {
    if (installed) return;
    throw new Error('Run npm ci in the project to install its locked frontend dependencies.');
  }
  const prepared = path.join(cache, 'node_modules');
  if (installed && (!installed.isSymbolicLink() || fs.realpathSync(modules) !== fs.realpathSync(prepared))) return;
  const lock = dir => fs.readFileSync(path.join(dir, 'package-lock.json'));
  if (lock(root).equals(lock(cache))) {
    if (!installed) {
      try { fs.symlinkSync(prepared, modules, 'dir'); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    return;
  }
  // A project may add its own dependencies. Install its committed lock in
  // this checkout, leaving the image's read-only starter modules intact.
  if (installed) fs.unlinkSync(modules);
  await execFileAsync('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: root, timeout: 120000,
  });
}

const TYPES = {
  text: 'string',
  int: 'number',
  number: 'number',
  bool: 'boolean',
  timestamp: 'string',
  date: 'string',
  json: 'unknown',
  ref: 'number',
  user: 'number',
  zone: 'string',
};

function writeTableTypes(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dapp.json'), 'utf8'));
  const checked = D.checkDeclarations(manifest);
  if (!checked.ok)
    throw new Error(checked.errors.map((e) => 'dapp.json ' + e.path + ': ' + e.message).join('\n'));
  const lines = [
    '// Generated from dapp.json by app dev and app test.',
    'export interface Tables {',
  ];
  for (const [name, table] of Object.entries(checked.declarations.tables)) {
    const keys = Object.entries(table.columns);
    lines.push(JSON.stringify(name) + ': { input: {');
    for (const [key, col] of keys)
      lines.push(
        JSON.stringify(key) +
          (!col.required || col.default != null ? '?' : '') +
          ': ' +
          TYPES[col.type] +
          (!col.required ? ' | null' : '') +
          ';',
      );
    lines.push(
      '}; row: { id: number; owner_id: number | null; created_at: string; updated_at: string;',
    );
    for (const [key, col] of keys)
      lines.push(
        JSON.stringify(key) + ': ' + TYPES[col.type] + (!col.required ? ' | null' : '') + ';',
      );
    lines.push('} };');
  }
  lines.push('}', '');
  const file = path.join(root, 'src/tables.gen.d.ts');
  const text = lines.join('\n');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text);
}

async function frontend(root, { server = null, appName = null } = {}) {
  const observer = process.env.HOMEROOM_VITE_OBSERVER;
  if (observer) delete process.env.HOMEROOM_VITE_OBSERVER;
  await prepare(root);
  writeTableTypes(root);
  const requireFrom = createRequire(path.join(root, 'package.json'));
  const load = (name) => import(pathToFileURL(requireFrom.resolve(name)).href);
  const [vite, react, router] = await Promise.all([
    load('vite'),
    load('@vitejs/plugin-react'),
    load('@tanstack/router-plugin/vite'),
  ]);
  const config = {
    root,
    configFile: false,
    envDir: false,
    cacheDir: path.join(root, '.homeroom/vite'),
    css: { postcss: { plugins: [] } },
    plugins: [
      router.tanstackRouter({
        target: 'react',
        tmpDir: path.join(root, '.homeroom/router-tmp'),
        routesDirectory: path.join(root, 'src/routes'),
        generatedRouteTree: path.join(root, 'src/routeTree.gen.ts'),
      }),
      (react.default?.default || react.default)(),
      {
        name: 'homeroom-frame',
        transformIndexHtml(html) {
          // The frame provides these stylesheet and script URLs independently of Vite.
          if (server) {
            const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dapp.json'), 'utf8'));
            html = require('./frontend-build').stampApiVersion(
              html,
              require('./project').apiVersionOf(manifest),
              'index.html',
            );
          }
          return html
            .replace(
              '<!-- homeroom-native-style -->',
              '<link rel="stylesheet" href="/usernode-native/v1/native.css">',
            )
            .replace('{{APP_NAME}}', () =>
              (appName || '{{APP_NAME}}')
                .replaceAll('&', '&amp;')
                .replaceAll('<', '&lt;')
                .replaceAll('>', '&gt;'),
            );
        },
      },
    ],
    build: { outDir: path.join(root, '.homeroom/dist'), emptyOutDir: true },
  };
  if (!server) {
    await require('./vite-evidence').build(root, appName, () => vite.build(config), observer);
    return;
  }
  config.server = {
    middlewareMode: true,
    hmr: { server },
    fs: { allow: [root, fs.realpathSync(path.join(root, 'node_modules'))] },
  };
  return vite.createServer(config);
}

function checker(root, tool, args, { watch = false, report = console.error } = {}) {
  const bin = path.join(root, 'node_modules/.bin', tool);
  const child = spawn(bin, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => report(String(chunk).trimEnd()));
  child.stderr.on('data', (chunk) => report(String(chunk).trimEnd()));
  if (watch) {
    child.once('error', (err) => report(err.message));
    return child;
  }
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) =>
      code === 0 ? resolve() : reject(new Error(tool + ' failed (' + (signal || code) + ')')),
    );
  });
}

async function check(root, report) {
  await checker(root, 'tsc', ['--noEmit', '--pretty', 'false'], { report });
  await checker(root, 'oxlint', ['-c', '.oxlintrc.json', 'src'], { report });
}

module.exports = { prepare, frontend, check, checker, writeTableTypes };
