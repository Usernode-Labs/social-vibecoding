'use strict';

// A directory as the gzip tar a Wasm runner builds a module from
// (runtime/wasm/README.md, "Build"): the platform's builds, and a project's
// functions in the CLI's dev host.

const { execFile } = require('node:child_process');

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;

/** `dir` as a gzip tar, without its Git data or installed packages. */
function sourceArchive(dir) {
  return new Promise((resolve, reject) => {
    execFile('tar', ['-czf', '-', '--exclude=./.git', '--exclude=./node_modules', '-C', dir, '.'],
      { encoding: 'buffer', maxBuffer: MAX_SOURCE_BYTES + 1, timeout: 60000 },
      (err, stdout) => {
        if (err) {
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            return reject(Object.assign(new Error('The source is larger than 20 MB, too large for a Wasm build'), { wasmBuild: true }));
          }
          return reject(err);
        }
        resolve(stdout);
      });
  });
}

module.exports = { MAX_SOURCE_BYTES, sourceArchive };
