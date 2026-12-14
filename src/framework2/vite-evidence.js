'use strict';

// Worker-side diagnostics. A source fingerprint is a comparison aid, never
// a cache key. Include the lockfile, manifest and HTML substitution, omit
// generated router/types and local worker output. Never emit paths or text.
const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { readTree } = require('./project');

async function fingerprint(root, appName) {
  const hash = createHash('sha256').update(JSON.stringify([1, appName]));
  const files = await readTree(root, p => p !== '.homeroom' && p !== '.tanstack' && p !== '.unit-suite-test.log'
    && p !== 'src/routeTree.gen.ts' && p !== 'src/tables.gen.d.ts');
  for (const file of files) {
    hash.update(JSON.stringify([file.path, file.content.length])).update(file.content);
  }
  return hash.digest('hex');
}

async function build(root, appName, invoke, sink) {
  if (sink !== 'job' && !/^\/tmp\/hr-vite-[a-zA-Z0-9]{10}$/.test(sink || '')) return invoke();
  const inputs = await fingerprint(root, appName).catch(() => '-');
  const start = performance.now();
  let outcome = 'failed';
  try {
    const result = await invoke();
    outcome = 'passed';
    return result;
  } finally {
    try {
      const ms = Math.round(performance.now() - start);
      const line = `__HR_VITE__ ${randomUUID()} ${outcome} ${ms} ${inputs}\n`;
      if (sink === 'job') process.stdout.write(line);
      else fs.appendFileSync(sink, line, { flag: fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK });
    } catch { /* Diagnostics must leave the build's result intact. */ }
  }
}

module.exports = { build, fingerprint };
