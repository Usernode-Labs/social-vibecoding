'use strict';
// The engine with Intl (../README.md, "Intl"): the one an app's module is built
// against when its code names Intl or a toLocale…String method. QuickJS has
// no Intl, so this engine carries FormatJS's polyfills and the CLDR data of
// locales.txt. This file is evaluated once, when the image's engines are made
// (plugin/src/lib.rs, under Wizer): every instance starts with it already
// loaded, at no cost. The other engine is base.js's.
//
// On top of FormatJS:
// - Formatters are kept by their arguments. Building one costs milliseconds
//   in QuickJS (Node: about 0.08 ms), and apps build them per call
//   (`new Intl.DateTimeFormat('en-CA', { timeZone }).format(d)`). A kept one
//   formats in about 0.1 ms. Formatters cannot be changed, so a kept one is
//   the same as a new one, except that two are the same object.
// - toLocaleString, toLocaleDateString and toLocaleTimeString use the kept
//   formatters (FormatJS's own build a new one on every call).
// - Intl.Collator and String.prototype.localeCompare (collator.js): FormatJS
//   has no collator, and QuickJS's localeCompare compares code points.

require('@formatjs/intl-getcanonicallocales/polyfill-force.js');
require('@formatjs/intl-locale/polyfill-force.js');
require('@formatjs/intl-pluralrules/polyfill-force.js');
require('@formatjs/intl-numberformat/polyfill-force.js');
require('@formatjs/intl-datetimeformat/polyfill-force.js');
require('@formatjs/intl-datetimeformat/add-all-tz.js');

// en's data is published as en-US, Node's default locale in the apps' image
// (FormatJS takes the first locale published as its default). en-US is en in
// CLDR, so the formats are the same; a formatter asked for en says en-US.
for (const C of [Intl.PluralRules, Intl.NumberFormat, Intl.DateTimeFormat]) {
  const add = C.__addLocaleData;
  C.__addLocaleData = function (...entries) {
    return add.apply(this, entries.map((e) => (e.locale === 'en' ? { ...e, locale: 'en-US' } : e)));
  };
}
require('./locales.gen.js');

// As V8 (Node 22): format() and so the toLocale…String methods write a plain
// space where CLDR has U+202F (before AM and PM); formatToParts and
// formatRange keep it.
{
  const P = Intl.DateTimeFormat.prototype;
  const getFormat = Object.getOwnPropertyDescriptor(P, 'format').get;
  const plain = new WeakMap();
  const get = function () {
    const inner = getFormat.call(this);
    let f = plain.get(inner);
    if (f === undefined) {
      f = (date) => {
        const s = inner(date);
        return s.indexOf('\u202f') === -1 ? s : s.replace(/\u202f/g, ' ');
      };
      plain.set(inner, f);
    }
    return f;
  };
  Object.defineProperty(get, 'name', { value: 'get format' });
  Object.defineProperty(P, 'format', { get, enumerable: false, configurable: true });
}

// Intl.Collator and localeCompare (collator.js), for the locales FormatJS has.
const collator = require('./collator.js');
function collatorLocale(locales) {
  const supported = Intl.NumberFormat.supportedLocalesOf(Intl.getCanonicalLocales(locales));
  return supported.length ? supported[0] : Intl.NumberFormat.supportedLocalesOf([])[0] || 'en-US';
}
collator.installCollator(Intl, collatorLocale);
collator.installLocaleCompare(collatorLocale);

// The apps' containers run in UTC.
Intl.DateTimeFormat.__setDefaultTimeZone('UTC');

const KEEP = 256;

// A key for arguments made only of plain values, else null (not kept).
function keyOf(locales, options) {
  if (!(locales === undefined || typeof locales === 'string'
    || (Array.isArray(locales) && locales.every((l) => typeof l === 'string')))) return null;
  if (options !== undefined) {
    if (options === null || typeof options !== 'object' || Object.getPrototypeOf(options) !== Object.prototype) return null;
    for (const k of Object.keys(options)) {
      const v = options[k];
      if (!(v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) return null;
    }
  }
  return JSON.stringify([locales === undefined ? null : locales, options === undefined ? null : options]);
}

function keeping(Ctor) {
  const kept = new Map();
  function make(locales, options) {
    const key = keyOf(locales, options);
    if (key === null) return new Ctor(locales, options);
    let f = kept.get(key);
    if (f === undefined) {
      f = new Ctor(locales, options);
      if (kept.size >= KEEP) kept.delete(kept.keys().next().value);
      kept.set(key, f);
    }
    return f;
  }
  // With or without `new`, as the built-in: the prototype, statics and name are Ctor's.
  const Kept = function DateTimeFormatOrNumberFormat(locales, options) { return make(locales, options); };
  Object.defineProperty(Kept, 'name', { value: Ctor.name });
  Object.defineProperty(Kept, 'length', { value: 0 });
  Object.defineProperty(Kept, 'prototype', { value: Ctor.prototype, writable: false });
  Object.setPrototypeOf(Kept, Ctor);
  return { Kept, make };
}

const DTF = keeping(Intl.DateTimeFormat);
const NF = keeping(Intl.NumberFormat);
Object.defineProperty(Intl, 'DateTimeFormat', { value: DTF.Kept, writable: true, configurable: true, enumerable: false });
Object.defineProperty(Intl, 'NumberFormat', { value: NF.Kept, writable: true, configurable: true, enumerable: false });

// ECMA-402 ToDateTimeOptions: the options a toLocale*String call formats with.
const DATE_FIELDS = ['weekday', 'year', 'month', 'day'];
const TIME_FIELDS = ['dayPeriod', 'hour', 'minute', 'second', 'fractionalSecondDigits'];
function dateOptions(options, required, defaults) {
  if (options === null) throw new TypeError('Cannot convert null to object');
  const o = {};
  if (options !== undefined) {
    const from = Object(options);
    for (const k in from) o[k] = from[k];
  }
  let needDefaults = true;
  if (required === 'date' || required === 'any') for (const k of DATE_FIELDS) if (o[k] !== undefined) needDefaults = false;
  if (required === 'time' || required === 'any') for (const k of TIME_FIELDS) if (o[k] !== undefined) needDefaults = false;
  if (o.dateStyle !== undefined || o.timeStyle !== undefined) needDefaults = false;
  if (required === 'date' && o.timeStyle !== undefined) throw new TypeError('Invalid option : timeStyle');
  if (required === 'time' && o.dateStyle !== undefined) throw new TypeError('Invalid option : dateStyle');
  if (needDefaults && (defaults === 'date' || defaults === 'all')) { o.year = 'numeric'; o.month = 'numeric'; o.day = 'numeric'; }
  if (needDefaults && (defaults === 'time' || defaults === 'all')) { o.hour = 'numeric'; o.minute = 'numeric'; o.second = 'numeric'; }
  return o;
}

const getTime = Date.prototype.getTime;
function dateMethod(required, defaults) {
  return function (locales, options) {
    const t = getTime.call(this);
    if (t !== t) return 'Invalid Date';
    return DTF.make(locales, dateOptions(options, required, defaults)).format(t);
  };
}
const methods = {
  toLocaleString: dateMethod('any', 'all'),
  toLocaleDateString: dateMethod('date', 'date'),
  toLocaleTimeString: dateMethod('time', 'time'),
};
for (const k of Object.keys(methods)) {
  Object.defineProperty(Date.prototype, k, { value: methods[k], writable: true, configurable: true, enumerable: false });
}

const numberValue = Number.prototype.valueOf;
Object.defineProperty(Number.prototype, 'toLocaleString', {
  value: function toLocaleString(locales, options) { return NF.make(locales, options).format(numberValue.call(this)); },
  writable: true, configurable: true, enumerable: false,
});
if (typeof BigInt === 'function') {
  const bigintValue = BigInt.prototype.valueOf;
  Object.defineProperty(BigInt.prototype, 'toLocaleString', {
    value: function toLocaleString(locales, options) { return NF.make(locales, options).format(bigintValue.call(this)); },
    writable: true, configurable: true, enumerable: false,
  });
}

// Done once here rather than in the first request: FormatJS fills its caches
// on the first formatter of each locale (about 0.35 s in QuickJS). Formatters
// made here are not kept.
const RawDTF = Object.getPrototypeOf(DTF.Kept);
const RawNF = Object.getPrototypeOf(NF.Kept);
for (const locale of RawDTF.availableLocales) {
  new RawDTF(locale, { timeZone: 'UTC' }).format(0);
  new RawDTF(locale, { timeZone: 'America/New_York', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', weekday: 'long' }).formatToParts(0);
  new RawNF(locale).format(1234.5);
}
