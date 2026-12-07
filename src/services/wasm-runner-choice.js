'use strict';

// Which Wasm runner serves an app database (runtime/wasm/README.md).
//
// Every request of one app database goes to one runner: the runner holding
// the database's live-update streams must see its writes, and what the runner
// keeps for it between requests must be one copy. The app gate
// (scripts/app-gate.js) picks it for a visitor's request and the platform
// (application-runtime productionTarget) for its own calls, both here, so
// both reach the same runner.
//
// The choice is keyed by the database the pass names, not by the address the
// request came in on: one app reached under two hosts (a domain move, an
// alias) is still one database, and must stay on one runner.

const crypto = require('crypto');

// The headless Service beside each runner Service, which lists the ready
// runners' own addresses (src/services/kubernetes.js).
const PODS_SUFFIX = '-pods';

// The runner that ranks highest for `key` (rendezvous hashing): the same key
// and the same runners give the same one wherever it is asked, whatever order
// the addresses come in, and a runner that comes or goes moves only the keys
// that ranked it first. null with no runners.
function highestFor(key, addrs) {
  let best = null;
  let bestScore = -1;
  for (const addr of addrs) {
    const score = crypto.createHash('sha256').update(`${key}\n${addr}`).digest().readUInt32BE(0);
    if (score > bestScore || (score === bestScore && addr < best)) { best = addr; bestScore = score; }
  }
  return best;
}

// The key a request is routed by: the app database its pass names, or
// `fallback` when the pass cannot be read. The pass is
// `base64url(JSON).signature`; its claims are read here, not trusted: the
// runner checks the signature, and a forged pass only chooses which runner
// refuses it.
function routeKey(pass, fallback = '') {
  const body = String(pass || '').split('.')[0];
  if (!body) return fallback;
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (claims && typeof claims.db === 'string' && claims.db) return `db:${claims.db}`;
  } catch {
    // Not a pass this code can read: route by the fallback.
  }
  return fallback;
}

// The ready runners' addresses behind a runner Service, read from its
// headless Service with the system's resolver. [] when none is listed, the
// name does not resolve, or the answer takes longer than `timeoutMs`.
async function lookupRunners(host, { timeoutMs = 1000, lookup = require('dns').promises.lookup } = {}) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve([]), timeoutMs); });
  try {
    return await Promise.race([
      lookup(host, { all: true, family: 4 }).then((found) => [...new Set(found.map((a) => a.address))]).catch(() => []),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { PODS_SUFFIX, highestFor, routeKey, lookupRunners };
