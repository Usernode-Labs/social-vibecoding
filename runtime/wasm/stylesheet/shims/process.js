// process, as Tailwind and its helpers read it (injected into the bundle: build.sh).
export const process = {
  env: { NODE_ENV: 'production', BROWSERSLIST_IGNORE_OLD_DATA: '1' },
  argv: [], execArgv: [], platform: 'linux', arch: 'x64', pid: 1, version: 'v22.0.0', versions: { node: '22.0.0' },
  cwd: () => '/app', chdir: () => {}, umask: () => 0o22, exit: () => {}, emitWarning: () => {},
  on() { return this; }, once() { return this; }, off() { return this; }, removeListener() { return this; }, listeners: () => [],
  nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
  hrtime: Object.assign((prev) => {
    const ms = Date.now();
    const t = [Math.floor(ms / 1e3), (ms % 1e3) * 1e6];
    return prev ? [t[0] - prev[0], t[1] - prev[1]] : t;
  }, { bigint: () => BigInt(Date.now()) * 1000000n }),
  memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0 }),
  stdout: { isTTY: false, write: () => true }, stderr: { isTTY: false, write: () => true }, stdin: { isTTY: false },
};
