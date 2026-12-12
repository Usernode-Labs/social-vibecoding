'use strict';

const DEVICE_RE = /^svdev_[A-Za-z0-9_-]{43}$/;
const ACCESS_RE = /^svcli_[A-Za-z0-9_-]{43}$/;

// JSON.parse intentionally accepts duplicate object members. Security state
// requests and credential stores do not: a duplicated key is ambiguous to
// humans and to implementations in other languages. This small recursive
// scanner decodes object keys and rejects a duplicate at any nesting depth;
// JSON.parse remains the authority for all other JSON syntax.
function assertNoDuplicateJsonKeys(text) {
  let index = 0;
  const skipWhitespace = () => {
    while (/[\t\n\r ]/.test(text[index] || '')) index += 1;
  };
  const scanString = () => {
    const start = index;
    if (text[index] !== '"') throw new SyntaxError('expected JSON string');
    index += 1;
    while (index < text.length) {
      if (text[index] === '\\') {
        index += 2;
        continue;
      }
      if (text[index] === '"') {
        index += 1;
        return JSON.parse(text.slice(start, index));
      }
      index += 1;
    }
    throw new SyntaxError('unterminated JSON string');
  };
  const scanValue = () => {
    skipWhitespace();
    if (text[index] === '{') {
      index += 1;
      skipWhitespace();
      const keys = new Set();
      if (text[index] === '}') {
        index += 1;
        return;
      }
      while (index < text.length) {
        const key = scanString();
        if (keys.has(key)) throw new SyntaxError('duplicate JSON member');
        keys.add(key);
        skipWhitespace();
        if (text[index++] !== ':') throw new SyntaxError('expected colon');
        scanValue();
        skipWhitespace();
        if (text[index] === '}') {
          index += 1;
          return;
        }
        if (text[index++] !== ',') throw new SyntaxError('expected comma');
        skipWhitespace();
      }
      throw new SyntaxError('unterminated JSON object');
    }
    if (text[index] === '[') {
      index += 1;
      skipWhitespace();
      if (text[index] === ']') {
        index += 1;
        return;
      }
      while (index < text.length) {
        scanValue();
        skipWhitespace();
        if (text[index] === ']') {
          index += 1;
          return;
        }
        if (text[index++] !== ',') throw new SyntaxError('expected comma');
      }
      throw new SyntaxError('unterminated JSON array');
    }
    if (text[index] === '"') {
      scanString();
      return;
    }
    const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(
      text.slice(index)
    );
    if (!match) throw new SyntaxError('invalid JSON value');
    index += match[0].length;
  };
  scanValue();
  skipWhitespace();
  if (index !== text.length) throw new SyntaxError('trailing JSON data');
}

function parseStrictJson(text) {
  assertNoDuplicateJsonKeys(text);
  return JSON.parse(text);
}

function isCanonicalSecret(value, kind) {
  if (typeof value !== 'string') return false;
  const re = kind === 'device' ? DEVICE_RE : ACCESS_RE;
  const prefixLength = kind === 'device' ? 6 : 6;
  if (!re.test(value)) return false;
  try {
    const decoded = Buffer.from(value.slice(prefixLength), 'base64url');
    return decoded.length === 32
      && decoded.toString('base64url') === value.slice(prefixLength);
  } catch {
    return false;
  }
}

function isExactObject(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

module.exports = { DEVICE_RE, ACCESS_RE, assertNoDuplicateJsonKeys, parseStrictJson, isCanonicalSecret, isExactObject };
