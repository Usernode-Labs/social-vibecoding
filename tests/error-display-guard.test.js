'use strict';

// test:changed: when frontend/locales/en/ (member-facing error wording; #7399)
//
// No member-facing sentence names an HTTP status number or describes a raw
// browser message as something a person should read. The admin console keeps
// its own deliberately plain look, so its namespaces are exempt.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LOCALES = path.join(ROOT, 'frontend/locales/en');
const ADMIN_NAMESPACES = new Set(['admin']);

test('no member-facing catalog text prints an HTTP status number', () => {
  const offenders = [];
  for (const file of fs.readdirSync(LOCALES).filter((name) => name.endsWith('.json'))) {
    if (ADMIN_NAMESPACES.has(file.replace(/\.json$/, ''))) continue;
    const catalog = JSON.parse(fs.readFileSync(path.join(LOCALES, file), 'utf8'));
    for (const [id, entry] of Object.entries(catalog)) {
      const text = entry && entry.text;
      const description = (entry && entry.description) || '';
      if (typeof text === 'string' && (
        /HTTP \{\{status\}\}/.test(text)
        || (/\(\{\{status\}\}\)/.test(text) && /HTTP|status number|status code/i.test(description))
      )) {
        offenders.push(`${file}:${id}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `these entries show a status number:\n${offenders.join('\n')}`);
});

test('no member-facing catalog describes a raw browser message as the reason', () => {
  const offenders = [];
  for (const file of fs.readdirSync(LOCALES).filter((name) => name.endsWith('.json'))) {
    if (ADMIN_NAMESPACES.has(file.replace(/\.json$/, ''))) continue;
    const catalog = JSON.parse(fs.readFileSync(path.join(LOCALES, file), 'utf8'));
    for (const [id, entry] of Object.entries(catalog)) {
      const description = entry && entry.description;
      const text = entry && entry.text;
      if (typeof description === 'string' && typeof text === 'string'
          && /\{\{reason\}\}/.test(text)
          && /browser['’]s own (technical )?(message|description|words)/i.test(description)) {
        offenders.push(`${file}:${id}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `these entries show the browser's own words:\n${offenders.join('\n')}`);
});
