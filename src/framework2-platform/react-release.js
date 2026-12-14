'use strict';
const crypto = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { checkPath } = require('../framework2/frontend-store');
const { MAX_TOTAL_BYTES, MAX_FILE_BYTES, MAX_FILES } = require('../framework2/frontend-build');
const { redactString } = require('../services/log-redaction');

function buildFailureDetail(error, url, token) {
  const limit = 3000;
  const [stderr, stdout] = [error.stderr, error.stdout].map((stream) => {
    const text = String(stream || '')
      .replace(/^__HR_VITE__ .*$/gm, '')
      .replace(/HOMEROOM_ASSET_CHUNK [A-Za-z0-9+/=]+/g, '')
      .replaceAll(url, '[project repository]');
    return redactString(token ? text.replaceAll(token, '[redacted]') : text).trim();
  });
  if (!stderr || !stdout) return (stderr || stdout || 'The build worker did not complete.').slice(-limit);

  // Kubernetes puts the Job reason in stderr and the pod log in stdout.
  // Keep the tail of both, letting a short stream leave room for the other.
  const reason = stderr.slice(-Math.max(limit / 2, limit - 1 - stdout.length));
  return reason + '\n' + stdout.slice(-(limit - 1 - reason.length));
}

async function buildReactAssets(config, app, sha, signal, observe = null) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('A React release needs an exact commit');
  const { owner, repo } = require('../services/repo-ref').ownerRepo(app.repo_url) || {};
  if (!owner || !repo) throw new Error('A React release needs a project repository');
  const read = require('../services/project-source').workloadRead(owner, repo);
  const url = read?.url || (await require('../services/github').getCloneUrl(owner, repo));
  const name = 'sv-react-' + Number(app.id) + '-' + crypto.randomBytes(5).toString('hex');
  const options = {
    sessionId: app.id,
    namePrefix: name,
    image: process.env.UNIT_SUITE_IMAGE || 'usernode-worker:latest',
    // The checkout process exits and the shell replaces itself. Only the
    // trusted checkout sees credentials, including through /proc/self/environ.
    cmd: [
      'sh',
      '-ec',
      [
        'dir=$(mktemp -d)',
        'worker=/opt/homeroom/src/framework2/react-release-worker.js',
        'node "$worker" checkout "$dir"',
        'unset REPO_URL PROJECT_SOURCE_TOKEN',
        'exec node "$worker" build "$dir"',
      ].join('\n'),
    ],
    env: {
      REPO_URL: url, GIT_REF: sha, ...(read ? { PROJECT_SOURCE_TOKEN: read.token } : {}),
      ...(observe ? { HOMEROOM_VITE_OBSERVER: 'job' } : {}),
    },
    maxBuffer: Math.ceil(MAX_TOTAL_BYTES * 1.5) + 1024 * 1024,
    timeoutMs: 240000,
    memory: '2g',
    cpus: '2',
    signal,
  };
  let result;
  try {
    result =
      config.workerRuntime === 'kubernetes'
        ? await require('../services/kubernetes').runUnitSuiteJob(config, options)
        : await require('../services/docker').runOneShot(name, options);
  } catch (error) {
    signal?.throwIfAborted();
    if (observe) await observe(error.stdout);
    // A child-process error's message includes Docker's argv, which can
    // contain clone credentials. Only forward the worker's build diagnostics.
    throw new Error('React frontend build failed. ' + buildFailureDetail(error, url, read?.token));
  }
  if (observe) await observe(result.stdout);
  const lines = result.stdout.trimEnd().split('\n');
  const chunks = lines
    .filter((line) => line.startsWith('HOMEROOM_ASSET_CHUNK '))
    .map((line) => line.slice('HOMEROOM_ASSET_CHUNK '.length));
  if (!chunks.length || lines.at(-1) !== 'HOMEROOM_ASSET_END ' + chunks.length)
    throw new Error('Incomplete React build output');
  const assets = JSON.parse(
    gunzipSync(Buffer.from(chunks.join(''), 'base64'), {
      maxOutputLength: Math.ceil(MAX_TOTAL_BYTES * 1.5) + 1024 * 1024,
    }),
  );
  if (!Array.isArray(assets) || assets.length > MAX_FILES)
    throw new Error('Invalid React build output');
  const seen = new Set();
  let total = 0;
  return assets.map(({ path, data }) => {
    checkPath(path);
    if (seen.has(path)) throw new Error('Duplicate build output: ' + path);
    seen.add(path);
    const content = Buffer.from(data, 'base64');
    total += content.length;
    if (content.length > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES)
      throw new Error('Oversized React build');
    return { path: 'public/' + path, content };
  });
}
module.exports = { buildReactAssets };
