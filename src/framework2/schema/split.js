'use strict';

// A data migration file split into its statements (B8), by Postgres's own
// lexical rules rather than at a `;` that ends a line: a `;` inside a
// string ('…', E'…' with its backslashes, "…"), a dollar-quoted body
// ($$…$$, $tag$…$tag$), a line comment or a nested block comment does not
// end a statement. Empty statements (only blanks and comments) are dropped.
// The data service parses each statement again with pg_query and accepts
// only what B3 allows, so this only has to find the boundaries.

const DOLLAR_TAG = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/;

function splitStatements(sql) {
  const src = String(sql);
  const out = [];
  let start = 0;
  let i = 0;
  let meaningful = false;
  const push = (end) => {
    const s = src.slice(start, end).trim();
    if (meaningful && s) out.push(s);
    meaningful = false;
  };
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '-' && next === '-') {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < src.length && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') { depth += 1; i += 2; } else if (src[i] === '*' && src[i + 1] === '/') { depth -= 1; i += 2; } else i += 1;
      }
      if (depth > 0) throw new Error('An unterminated /* comment');
      continue;
    }
    if (ch === "'") {
      // E'…' (or e'…') takes backslash escapes; '' is a quote in both.
      const escapes = i > 0 && (src[i - 1] === 'E' || src[i - 1] === 'e') && (i < 2 || !/[A-Za-z0-9_]/.test(src[i - 2]));
      meaningful = true;
      i += 1;
      for (;;) {
        if (i >= src.length) throw new Error('An unterminated string');
        if (escapes && src[i] === '\\') { i += 2; continue; }
        if (src[i] === "'") { if (src[i + 1] === "'") { i += 2; continue; } i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      meaningful = true;
      i += 1;
      for (;;) {
        if (i >= src.length) throw new Error('An unterminated quoted name');
        if (src[i] === '"') { if (src[i + 1] === '"') { i += 2; continue; } i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === '$' && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]))) {
      const m = DOLLAR_TAG.exec(src.slice(i));
      if (m) {
        const tag = m[0];
        const end = src.indexOf(tag, i + tag.length);
        if (end === -1) throw new Error(`An unterminated ${tag} body`);
        meaningful = true;
        i = end + tag.length;
        continue;
      }
    }
    if (ch === ';') {
      push(i);
      start = i + 1;
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) meaningful = true;
    i += 1;
  }
  push(src.length);
  return out;
}

module.exports = { splitStatements };
