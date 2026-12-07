'use strict';
// String.prototype.localeCompare for both of the Wasm runtime's engines
// (base.js, main.js) and Intl.Collator for the one with Intl. FormatJS has no
// collator, and QuickJS's localeCompare compares code points ('B' before
// 'a'). This one follows Node's root collation, which en and id use, on what
// apps sort: names and titles.
// - Three levels, compared in turn over the whole string: the letter (a = á
//   = A), then its accents (a < á < à), then its case (a < A).
// - ASCII is in Node's own order: white space, punctuation, symbols,
//   currency, digits, then letters.
// - Accents are split off (NFD) and ranked as Node ranks them.
// - Other letters follow the Latin ones by code point (Greek, Cyrillic, ...),
//   then Han. Control and format characters are ignored.
// - The options Node takes: sensitivity, numeric, caseFirst,
//   ignorePunctuation. Where it differs from Node is in scripts and symbols
//   apps do not sort by.

// Node's order of ASCII (`[...ascii].sort(new Intl.Collator('en').compare)`).
const ORDER = '\t\n\v\f\r _-,;:!?.\'"()[]{}@*/\\&#%`^+<=>|~$';
const WHITE = 1; // the weight of ' ', for other white space
const PUNCT_END = ORDER.indexOf('%') + 1;
const SYMBOL_END = ORDER.indexOf('~') + 1;
const CURRENCY_END = ORDER.indexOf('$') + 1;
const DIGIT = 100; // + 0..9
const LETTER = 1000; // + 10 per letter of a..z
const OTHER = 2000; // + code point
const HAN = OTHER + 0x110000; // + code point

// Secondary weights: 0 none, 1 a letter's own, then the accents in Node's order.
const MARKS = [0x301, 0x300, 0x306, 0x302, 0x30c, 0x30a, 0x308, 0x30b, 0x303, 0x307, 0x327, 0x328, 0x304];
const STROKE = 2 + MARKS.length; // ø đ ł
const markWeight = (cp) => { const i = MARKS.indexOf(cp); return i >= 0 ? 2 + i : STROKE + 1 + cp; };
// Tertiary weights: 1 lower case, 2 upper case, 3 and 4 a variant in lower and
// upper case (æ and Æ against ae).
const LOWER = 1, UPPER = 2, VARIANT = 3;

// Letters Node sorts as another letter with a stroke, or as two letters.
const STROKED = new Map([['ø', 'o'], ['Ø', 'O'], ['đ', 'd'], ['Đ', 'D'], ['ł', 'l'], ['Ł', 'L'], ['ð', 'd'], ['Ð', 'D'], ['ı', 'i']]);
const EXPANDED = new Map([['ß', 'ss'], ['æ', 'ae'], ['Æ', 'AE'], ['œ', 'oe'], ['Œ', 'OE'], ['ĳ', 'ij'], ['Ĳ', 'IJ']]);

const ascii = new Int32Array(128).fill(-1); // primary weight, -1 ignored
const asciiCase = new Int8Array(128);
for (let i = 0; i < ORDER.length; i++) ascii[ORDER.charCodeAt(i)] = 1 + i;
for (let d = 0; d < 10; d++) ascii[48 + d] = DIGIT + d;
for (let l = 0; l < 26; l++) {
  ascii[97 + l] = ascii[65 + l] = LETTER + l * 10;
  asciiCase[97 + l] = LOWER; asciiCase[65 + l] = UPPER;
}

const IGNORED = /[\p{Cc}\p{Cf}]/u;
const MARK = /\p{M}/u;
const SPACE = /\p{Z}/u;
const PUNCT = /\p{P}/u;
const CURRENCY = /\p{Sc}/u;
const SYMBOL = /\p{S}/u;
const DIGITS = /\p{Nd}/u;

// One character's elements, pushed onto the three levels.
function push(ch, cp, p, s, t) {
  if (cp < 128) {
    const w = ascii[cp];
    if (w < 0) return;
    p.push(w); s.push(1); t.push(asciiCase[cp] || LOWER);
    return;
  }
  const x = EXPANDED.get(ch);
  if (x !== undefined) {
    for (const c of x) { p.push(ascii[c.charCodeAt(0)]); s.push(1); t.push(asciiCase[c.charCodeAt(0)] === UPPER ? VARIANT + 1 : VARIANT); }
    return;
  }
  const y = STROKED.get(ch);
  if (y !== undefined) {
    const c = y.charCodeAt(0);
    p.push(ascii[c]); s.push(1, STROKE); t.push(asciiCase[c]);
    return;
  }
  if (IGNORED.test(ch)) return;
  if (MARK.test(ch)) { s.push(markWeight(cp)); return; }
  let w;
  if (SPACE.test(ch)) w = WHITE;
  else if (PUNCT.test(ch)) w = PUNCT_END + cp / 0x110000;
  else if (CURRENCY.test(ch)) w = CURRENCY_END + cp / 0x110000;
  else if (SYMBOL.test(ch)) w = SYMBOL_END + cp / 0x110000;
  else if (DIGITS.test(ch)) w = DIGIT + 10 + cp / 0x110000;
  else if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x20000 && cp <= 0x3134f)) w = HAN + cp;
  else {
    const lower = ch.toLowerCase();
    w = OTHER + (lower.length === ch.length ? lower.codePointAt(0) : cp);
    p.push(w); s.push(1); t.push(lower === ch ? LOWER : UPPER);
    return;
  }
  p.push(w); s.push(1); t.push(cp === 0xa0 ? VARIANT : LOWER);
}

function keys(str, o) {
  const p = [], s = [], t = [];
  const n = str.normalize('NFD');
  for (let i = 0; i < n.length;) {
    const cp = n.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    if (o.numeric && cp >= 48 && cp <= 57) {
      // A run of digits is one number: its length, then its digits (no leading zeros).
      let j = i;
      while (j < n.length && n.charCodeAt(j) >= 48 && n.charCodeAt(j) <= 57) j++;
      let k = i;
      while (k < j - 1 && n.charCodeAt(k) === 48) k++;
      p.push(DIGIT + 10 + (j - k) / 0x10000); s.push(1); t.push(LOWER);
      for (; k < j; k++) { p.push(DIGIT + n.charCodeAt(k) - 48); s.push(1); t.push(LOWER); }
      i = j;
      continue;
    }
    const before = p.length;
    push(ch, cp, p, s, t);
    if (o.ignorePunctuation && p.length > before && p[before] < DIGIT) { p.length = before; s.length = before; t.length = before; }
    i += ch.length;
  }
  return [p, s, t];
}

// A sort compares each string many times: its keys are kept a while.
function keyed(str, o) {
  let k = o.keys.get(str);
  if (k === undefined) {
    if (o.keys.size >= 4096) o.keys.clear();
    k = keys(str, o);
    o.keys.set(str, k);
  }
  return k;
}

function cmp(a, b, upper) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) {
      if (upper && (a[i] === LOWER || a[i] === UPPER) && (b[i] === LOWER || b[i] === UPPER)) return a[i] === UPPER ? -1 : 1;
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

// Both strings printable ASCII, no options that change elements: no arrays.
const PLAIN = /^[\x20-\x7e]*$/;
function plain(a, b, o) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = ascii[a.charCodeAt(i)], y = ascii[b.charCodeAt(i)];
    if (x !== y) return x < y ? -1 : 1;
  }
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (!o.tertiary) return 0;
  for (let i = 0; i < n; i++) {
    const x = asciiCase[a.charCodeAt(i)], y = asciiCase[b.charCodeAt(i)];
    if (x !== y) return (x === UPPER) === o.upper ? -1 : 1;
  }
  return 0;
}

function compare(o, a, b) {
  a = String(a); b = String(b);
  if (a === b) return 0;
  if (!o.numeric && !o.ignorePunctuation && PLAIN.test(a) && PLAIN.test(b)) return plain(a, b, o);
  const [pa, sa, ta] = keyed(a, o), [pb, sb, tb] = keyed(b, o);
  let c = cmp(pa, pb, false);
  if (c !== 0 || o.sensitivity === 'base') return c;
  if (o.secondary && (c = cmp(sa, sb, false)) !== 0) return c;
  return o.tertiary ? cmp(ta, tb, o.upper) : 0;
}

const SENSITIVITY = ['base', 'accent', 'case', 'variant'];
function option(options, name, allowed, fallback) {
  const v = options[name];
  if (v === undefined) return fallback;
  const s = String(v);
  if (allowed && !allowed.includes(s)) throw new RangeError(`Value ${s} out of range for Intl.Collator options property ${name}`);
  return s;
}

// What a collator compares with. `locale` turns the locales argument into the
// locale it names (refusing one that is not a locale, as Node does): every
// locale the engines carry sorts in the root order.
function resolve(locales, options, locale) {
  const name = locale(locales);
  const o = options === undefined ? {} : Object(options);
  const usage = option(o, 'usage', ['sort', 'search'], 'sort');
  const sensitivity = option(o, 'sensitivity', SENSITIVITY, 'variant');
  const caseFirst = option(o, 'caseFirst', ['upper', 'lower', 'false'], 'false');
  const numeric = o.numeric === undefined ? false : Boolean(o.numeric);
  const ignorePunctuation = o.ignorePunctuation === undefined ? false : Boolean(o.ignorePunctuation);
  return {
    resolved: { locale: name, usage, sensitivity, ignorePunctuation, collation: 'default', numeric, caseFirst },
    numeric, ignorePunctuation, sensitivity,
    secondary: sensitivity === 'accent' || sensitivity === 'variant',
    tertiary: sensitivity === 'case' || sensitivity === 'variant',
    upper: caseFirst === 'upper',
    keys: new Map(),
  };
}

// String.prototype.localeCompare, on both engines: the collator its
// arguments name, kept as main.js keeps formatters.
function installLocaleCompare(locale) {
  const kept = new Map();
  const defaults = resolve(undefined, undefined, locale);
  Object.defineProperty(String.prototype, 'localeCompare', {
    configurable: true, writable: true, enumerable: false,
    value: function localeCompare(that, locales, options) {
      if (this == null) throw new TypeError('String.prototype.localeCompare called on null or undefined');
      let o = defaults;
      if (locales !== undefined || options !== undefined) {
        let key = null;
        try { key = JSON.stringify([locales === undefined ? null : locales, options === undefined ? null : options]); } catch { key = null; }
        o = key === null ? undefined : kept.get(key);
        if (o === undefined) {
          o = resolve(locales, options, locale);
          if (key !== null) { if (kept.size >= 64) kept.delete(kept.keys().next().value); kept.set(key, o); }
        }
      }
      return compare(o, this, that);
    },
  });
}

// Intl.Collator, on the engine with Intl.
function installCollator(intl, locale) {
  const state = new WeakMap();
  function Collator(locales, options) {
    const self = new.target ? this : Object.create(Collator.prototype);
    state.set(self, resolve(locales, options, locale));
    return self;
  }
  const own = (c) => {
    const s = state.get(c);
    if (s === undefined) throw new TypeError('Method called on an object that is not an Intl.Collator');
    return s;
  };
  const bound = new WeakMap();
  Object.defineProperty(Collator.prototype, 'compare', {
    configurable: true,
    get() {
      const s = own(this);
      let f = bound.get(this);
      if (f === undefined) { f = (a, b) => compare(s, a, b); bound.set(this, f); }
      return f;
    },
  });
  Object.defineProperty(Collator.prototype, 'resolvedOptions', {
    configurable: true, writable: true,
    value: function resolvedOptions() { return { ...own(this).resolved }; },
  });
  Object.defineProperty(Collator.prototype, Symbol.toStringTag, { configurable: true, value: 'Intl.Collator' });
  Object.defineProperty(Collator, 'supportedLocalesOf', {
    configurable: true, writable: true,
    value: function supportedLocalesOf(locales) { return intl.NumberFormat.supportedLocalesOf(locales); },
  });
  Object.defineProperty(intl, 'Collator', { value: Collator, writable: true, configurable: true, enumerable: false });
}

module.exports = { installLocaleCompare, installCollator };
