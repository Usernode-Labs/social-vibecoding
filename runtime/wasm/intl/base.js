'use strict';
// The engine every app's module is built against unless its code names Intl
// or a toLocale…String method (../README.md, "Intl"); main.js is the other.
// Evaluated once, when the image's engines are made (plugin/src/lib.rs).
// - localeCompare in Node's order (collator.js). Without locale data, every
//   locale sorts in the root order, which en and id use; a tag that is not a
//   locale is refused, as Node refuses it.
// - The toLocale…String methods throw: QuickJS would answer in a format of
//   its own (1234.5 where Node writes 1,234.5). The build finds every call
//   that names them, so only a name made while the app runs reaches here,
//   and it fails where it is rather than answering differently.
// - No Intl: a use of it is a ReferenceError, as without this file.

const TAG = /^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$/;
function checkTags(locales) {
  if (locales === undefined) return 'en-US';
  const list = typeof locales === 'string' ? [locales] : Array.from(Object(locales));
  for (const l of list) {
    if (typeof l !== 'string') throw new TypeError('Language ID should be string or object.');
    if (!TAG.test(l)) throw new RangeError('Incorrect locale information provided');
  }
  return list.length ? list[0] : 'en-US';
}
require('./collator.js').installLocaleCompare(checkTags);

function withoutIntl(name) {
  return function () {
    throw new Error(`${name} needs Intl, and this app's module was built without it: the build gives Intl to code that names it or a toLocale…String method, and this call's name was made while the app ran`);
  };
}
const methods = [
  [Number.prototype, 'Number.prototype.toLocaleString', 'toLocaleString'],
  [Date.prototype, 'Date.prototype.toLocaleString', 'toLocaleString'],
  [Date.prototype, 'Date.prototype.toLocaleDateString', 'toLocaleDateString'],
  [Date.prototype, 'Date.prototype.toLocaleTimeString', 'toLocaleTimeString'],
];
if (typeof BigInt === 'function') methods.push([BigInt.prototype, 'BigInt.prototype.toLocaleString', 'toLocaleString']);
for (const [proto, name, key] of methods) {
  Object.defineProperty(proto, key, { value: withoutIntl(name), writable: true, configurable: true, enumerable: false });
}
