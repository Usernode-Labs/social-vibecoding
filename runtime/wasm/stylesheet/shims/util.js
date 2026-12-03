'use strict';
module.exports = {
  deprecate: (fn) => fn,
  inspect: (v) => (typeof v === 'string' ? v : JSON.stringify(v)),
  promisify: (fn) => (...a) => new Promise((resolve, reject) => fn(...a, (e, v) => (e ? reject(e) : resolve(v)))),
  format: (...a) => a.map(String).join(' '),
  inherits: (c, p) => { Object.setPrototypeOf(c.prototype, p.prototype); Object.setPrototypeOf(c, p); },
  types: {},
  TextEncoder: globalThis.TextEncoder, TextDecoder: globalThis.TextDecoder,
};
