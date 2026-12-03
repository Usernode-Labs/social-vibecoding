'use strict';
// fs, read-only, over the job's files (compiler.js mounts them): what
// Tailwind, postcss-import and their helpers read. Nothing is ever written.

let files = new Map();
let dirs = new Set(['/']);

function mount(map) {
  files = map;
  dirs = new Set(['/']);
  for (const k of map.keys()) {
    for (let i = k.indexOf('/', 1); i > 0; i = k.indexOf('/', i + 1)) dirs.add(k.slice(0, i));
  }
}

function fail(code, syscall, p) {
  const e = new Error(`${code}: ${syscall} '${p}'`);
  e.code = code; e.syscall = syscall; e.path = p; e.errno = code === 'ENOENT' ? -2 : -1;
  return e;
}
function norm(p) {
  let s = typeof p === 'string' ? p : p && typeof p.pathname === 'string' ? p.pathname : String(p);
  if (s.startsWith('file://')) s = s.slice(7);
  return s.length > 1 && s.endsWith('/') ? s.slice(0, -1) : s;
}
function stat(p) {
  const s = norm(p);
  const f = files.get(s);
  const dir = f === undefined && dirs.has(s);
  if (f === undefined && !dir) throw fail('ENOENT', 'stat', s);
  const t = new Date(0);
  return {
    size: dir ? 4096 : f.length, mode: dir ? 0o40555 : 0o100444, mtime: t, ctime: t, atime: t, birthtime: t,
    mtimeMs: 0, ctimeMs: 0, atimeMs: 0, birthtimeMs: 0, dev: 0, ino: 0, nlink: 1, uid: 0, gid: 0,
    isFile: () => !dir, isDirectory: () => dir, isSymbolicLink: () => false,
    isFIFO: () => false, isSocket: () => false, isBlockDevice: () => false, isCharacterDevice: () => false,
  };
}
function readFileSync(p) {
  const s = norm(p);
  const f = files.get(s);
  if (f === undefined) throw fail(dirs.has(s) ? 'EISDIR' : 'ENOENT', 'open', s);
  return f;
}
function readdirSync(p, o) {
  const s = norm(p);
  if (!dirs.has(s)) throw fail(files.has(s) ? 'ENOTDIR' : 'ENOENT', 'scandir', s);
  const pre = s === '/' ? '/' : s + '/';
  const names = new Map();
  for (const k of files.keys()) {
    if (!k.startsWith(pre)) continue;
    const rest = k.slice(pre.length);
    const i = rest.indexOf('/');
    names.set(i < 0 ? rest : rest.slice(0, i), i >= 0);
  }
  const list = [...names.keys()].sort();
  if (o && o.withFileTypes) {
    return list.map((name) => {
      const dir = names.get(name);
      return { name, path: s, parentPath: s, isFile: () => !dir, isDirectory: () => dir, isSymbolicLink: () => false,
        isFIFO: () => false, isSocket: () => false, isBlockDevice: () => false, isCharacterDevice: () => false };
    });
  }
  return list;
}
function existsSync(p) { try { stat(p); return true; } catch (_) { return false; } }
const realpathSync = (p) => { stat(p); return norm(p); };
realpathSync.native = realpathSync;

// The callback forms, answered on the next job (compiler.js's queue).
const later = (fn, args, cb) => { let r, e = null; try { r = fn(...args); } catch (x) { e = x; } queueMicrotask(() => cb(e, r)); };
const opts = (o, cb) => (typeof o === 'function' ? [undefined, o] : [o, cb]);

module.exports = {
  mount,
  readFileSync, readdirSync, existsSync, realpathSync, statSync: stat, lstatSync: stat,
  accessSync: (p) => { stat(p); },
  readFile: (p, o, cb) => { const [, c] = opts(o, cb); later(readFileSync, [p], c); },
  readdir: (p, o, cb) => { const [op, c] = opts(o, cb); later(readdirSync, [p, op], c); },
  stat: (p, o, cb) => { const [, c] = opts(o, cb); later(stat, [p], c); },
  lstat: (p, o, cb) => { const [, c] = opts(o, cb); later(stat, [p], c); },
  realpath: Object.assign((p, o, cb) => { const [, c] = opts(o, cb); later(realpathSync, [p], c); }, { native: (p, o, cb) => { const [, c] = opts(o, cb); later(realpathSync, [p], c); } }),
  access: (p, o, cb) => { const [, c] = opts(o, cb); later((x) => { stat(x); }, [p], c); },
  promises: {
    readFile: async (p) => readFileSync(p),
    readdir: async (p, o) => readdirSync(p, o),
    stat: async (p) => stat(p),
    lstat: async (p) => stat(p),
    realpath: async (p) => realpathSync(p),
    access: async (p) => { stat(p); },
  },
  constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
};
