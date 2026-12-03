'use strict';
// createHash for cache keys only (Tailwind hashes its config with object-hash):
// two 32-bit FNV-1a variants, not a cryptographic hash. Nothing here is secret.
function createHash() {
  let a = 0x811c9dc5, b = 0x9747b28c;
  const h = {
    update(v) {
      const s = typeof v === 'string' ? v : Array.from(v || [], (c) => String.fromCharCode(c)).join('');
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        a = Math.imul(a ^ c, 0x01000193) >>> 0;
        b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
      }
      return h;
    },
    digest() { return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0'); },
  };
  return h;
}
module.exports = { createHash, getHashes: () => ['sha1', 'md5', 'sha256'] };
