'use strict';
const toUrl = (p) => ({ href: 'file://' + p, pathname: p, protocol: 'file:', toString() { return this.href; } });
module.exports = {
  URL: globalThis.URL,
  pathToFileURL: (p) => toUrl(String(p)),
  fileURLToPath: (u) => String(typeof u === 'string' ? u : u.href || u).replace(/^file:\/\//, ''),
  parse: (s) => ({ href: s, pathname: s }),
};
