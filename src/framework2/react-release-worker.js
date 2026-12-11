'use strict';

// Compiles the exact commit inside a disposable check worker. Output is a
// bounded list of browser assets, consumed by the ordinary frontend store.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { gzipSync } = require('node:zlib');
const { frontend, check } = require('./react-toolchain');
const { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES } = require('./frontend-build');

function checkout(root) {
  const url = process.env.REPO_URL;
  const env = { ...process.env };
  const auth = [];
  if (env.PROJECT_SOURCE_TOKEN) {
    env.PROJECT_SOURCE_HEADER = 'Authorization: Bearer ' + env.PROJECT_SOURCE_TOKEN;
    auth.push('--config-env=http.' + url + '.extraHeader=PROJECT_SOURCE_HEADER');
  }
  const git = (args) =>
    execFileSync('git', args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  git([
    ...auth,
    '-c',
    'http.followRedirects=false',
    'fetch',
    '-q',
    '--depth=1',
    '--no-recurse-submodules',
    url,
    env.GIT_REF,
  ]);
  git(['checkout', '-q', '--detach', 'FETCH_HEAD']);
  if (git(['rev-parse', 'HEAD']).toString().trim() !== env.GIT_REF)
    throw new Error('Worker checkout differs from release commit');
  fs.rmSync(path.join(root, '.git'), { recursive: true });
}

async function main() {
  const root = process.argv[3];
  if (process.argv[2] === 'checkout') {
    checkout(root);
    return;
  }
  try {
    // Only the checked-in lockfile and source cross the checkout boundary.
    // The image supplies the initial toolchain and disables install hooks.
    if (fs.existsSync(path.join(root, 'node_modules')))
      throw new Error('Do not commit node_modules');
    await frontend(root);
    await check(root);
    const dist = path.join(root, '.homeroom/dist');
    const files = [];
    let total = 0;
    function collect(dir) {
      for (const entry of fs.readdirSync(path.join(dist, dir), { withFileTypes: true })) {
        const name = path.posix.join(dir, entry.name);
        if (entry.isDirectory()) {
          collect(name);
          continue;
        }
        if (!entry.isFile()) throw new Error('Invalid frontend output: ' + name);
        const bytes = fs.readFileSync(path.join(dist, name));
        total += bytes.length;
        if (bytes.length > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES || files.length >= MAX_FILES)
          throw new Error('Frontend output exceeds the release limits');
        files.push({ path: name, data: bytes.toString('base64') });
      }
    }
    collect('');
    const encoded = gzipSync(JSON.stringify(files)).toString('base64');
    const chunks = encoded.match(/.{1,4096}/g);
    for (const chunk of chunks) process.stdout.write('HOMEROOM_ASSET_CHUNK ' + chunk + '\n');
    process.stdout.write('HOMEROOM_ASSET_END ' + chunks.length + '\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error.message.replace(/(https?:\/\/)[^\s/@]+@/g, '$1[redacted]@'));
  process.exitCode = 1;
});
