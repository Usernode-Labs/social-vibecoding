'use strict';

// What the admin database export leaves out (src/services/db-export-redaction.js):
// the pinned list of secret columns, the guard that makes a new
// secret-looking column choose a list, and the rewrite of pg_dump's COPY
// blocks that blanks them.
//
// Run with: node --test tests/db-export-redaction.test.js
// test:changed: when src/db/schema.sql src/db/migrations/ (it reads every column of the schema)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { REDACTED_COLUMNS, KEPT_COLUMNS, LOOKS_SECRET, createRedactor, fieldsToRedact } = require('../src/services/db-export-redaction');
const dbExport = require('../src/services/db-export');

// Every 'table.column' the schema declares (public unless it names a
// schema), from CREATE TABLE bodies and ALTER TABLE … ADD COLUMN.
function schemaColumns() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'schema.sql'), 'utf8').replace(/--[^\n]*/g, '');
  const found = new Set();
  const add = (table, column) => found.add(`${table.replace(/^public\./, '')}.${column}`.replace(/"/g, ''));
  const create = /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."]+)\s*\(/gi;
  for (let m; (m = create.exec(sql));) {
    const parts = [];
    let depth = 1; let from = create.lastIndex;
    for (let i = from; i < sql.length && depth; i++) {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')') { depth--; if (!depth) parts.push(sql.slice(from, i)); }
      else if (sql[i] === ',' && depth === 1) { parts.push(sql.slice(from, i)); from = i + 1; }
    }
    for (const part of parts) {
      const word = /^\s*("?\w+"?)/.exec(part);
      if (word && !/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE|LIKE)$/i.test(word[1])) add(m[1], word[1]);
    }
  }
  const alter = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([\w."]+)([^;]*);/gi;
  for (let m; (m = alter.exec(sql));) {
    const column = /ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?("?\w+"?)/gi;
    for (let c; (c = column.exec(m[2]));) add(m[1], c[1]);
  }
  return found;
}

test('the columns the export blanks are this list', () => {
  assert.deepEqual(REDACTED_COLUMNS, {
    'onchain_accounts.secret_key': 'random',
    'onchain_accounts.registration_code': 'random',
    'users.password': 'random',
    'users.password_reset_token_hash': 'null',
    'demo_doors.password_hash': 'random',
    'account_email_verifications.password_hash': 'random',
    'account_username_codes.password_hash': 'random',
    'sessions.token': 'random',
    'users.wallet_link_token': 'null',
    'users.email_confirmation_token': 'null',
    'community_invites.token': 'random',
    'activation_codes.code': 'random',
    'app_report_snapshots.share_token': 'null',
    'waitlist_signups.more_token': 'null',
    'waitlist_signups.invite_code': 'null',
    'oauth_sign_in_states.nonce': 'random',
    'oauth_sign_in_states.code_verifier': 'null',
    'social_identity_oauth_states.pkce_verifier': 'random',
    'waitlist_connect_states.token': 'random',
    'waitlist_connect_states.verifier': 'null',
    'apps.db_password': 'null',
    'apps.llm_proxy_token': 'null',
    'apps.storage_api_token': 'null',
    'apps.groups_api_token': 'null',
    'preview_projects.db_password': 'null',
    'users.anthropic_key_enc': 'null',
    'users.github_oauth_token_enc': 'null',
    'credentials.user_ai_credentials.secret_enc': 'null',
    'app_secrets.value_enc': 'random',
    'pending_secret_declarations.value_enc': 'null',
    'platform_env_values.value_enc': 'random',
    'platform_db_roles.secret_enc': 'null',
    'sign_in_providers.secret_enc': 'null',
  });
  assert.ok(Object.isFrozen(REDACTED_COLUMNS) && Object.isFrozen(KEPT_COLUMNS));
});

test('every column whose name looks like a secret is blanked or kept on purpose', () => {
  const columns = schemaColumns();
  assert.ok(columns.size > 4000, `the schema was read (${columns.size} columns)`);
  const undecided = [...columns].filter((c) => LOOKS_SECRET.test(c.split('.').pop()) && !REDACTED_COLUMNS[c] && !KEPT_COLUMNS[c]);
  assert.deepEqual(undecided, [],
    'a column that looks like a secret: add it to REDACTED_COLUMNS, or to KEPT_COLUMNS with its reason, in src/services/db-export-redaction.js');
  for (const c of [...Object.keys(REDACTED_COLUMNS), ...Object.keys(KEPT_COLUMNS)]) {
    assert.ok(columns.has(c), `${c} is a column of the schema`);
    assert.ok(!(REDACTED_COLUMNS[c] && KEPT_COLUMNS[c]), `${c} is on one list`);
  }
  // A kept "rows left out" column is one whose table the dump skips.
  for (const [c, why] of Object.entries(KEPT_COLUMNS)) {
    if (why === 'rows left out') assert.ok(dbExport.EXCLUDED_TABLE_DATA.includes(c.split('.')[0]), c);
  }
});

const DUMP = [
  'SET client_encoding = \'UTF8\';',
  'COPY public.users (id, username, password, bio, anthropic_key_enc) FROM stdin;',
  '1\tada\t$2b$10$hashhashhash\tline one\\nCOPY public.users (id) FROM stdin;\\ttab\tsk-ant-enc',
  '2\tbob\t$2b$10$otherhash\t\\N\t\\N',
  '\\.',
  'COPY public.notes (id, password) FROM stdin;',
  '1\tnot a listed table',
  '\\.',
  'COPY credentials.user_ai_credentials (id, secret_enc, secret_last4) FROM stdin;',
  '7\tenc:abcdef\t1234',
  '\\.',
  'COPY public.onchain_accounts (id, secret_key, "registration_code") FROM stdin;',
  '1\tSECRETKEY\tREGCODE',
  '\\.',
  'ALTER TABLE ONLY public.users ADD CONSTRAINT users_pkey PRIMARY KEY (id);',
  '',
].join('\n');

function rewrite(text, size) {
  const redactor = createRedactor();
  const input = Buffer.from(text);
  const out = [];
  for (let i = 0; i < input.length; i += size) out.push(redactor.push(input.subarray(i, i + size)));
  out.push(redactor.end());
  return Buffer.concat(out).toString();
}

test('listed columns are blanked in their COPY blocks and nothing else changes', () => {
  // Whole, and split at every chunk size that cuts lines in different places.
  for (const size of [DUMP.length, 1, 2, 7, 64]) {
    const lines = rewrite(DUMP, size).split('\n');
    const expected = DUMP.split('\n');
    assert.equal(lines.length, expected.length);
    const changed = lines.map((line, i) => (line === expected[i] ? null : i)).filter((i) => i !== null);
    assert.deepEqual(changed, [2, 3, 9, 12], `chunks of ${size}`);
    assert.match(lines[2], /^1\tada\tredacted-[0-9a-f]{16}\tline one\\nCOPY public\.users \(id\) FROM stdin;\\ttab\t\\N$/);
    assert.match(lines[3], /^2\tbob\tredacted-[0-9a-f]{16}\t\\N\t\\N$/);
    assert.equal(lines[9], '7\t\\N\t1234');
    assert.match(lines[12], /^1\tredacted-[0-9a-f]{16}\tredacted-[0-9a-f]{16}$/);
    assert.notEqual(lines[2].split('\t')[2], lines[3].split('\t')[2], 'each row gets its own value');
  }
});

test('a NULL in a column that may not be NULL stays NULL, and a long line elsewhere passes through', () => {
  const big = 'x'.repeat(300 * 1024);
  const text = `COPY public.files (id, data) FROM stdin;\n1\t${big}\n\\.\nCOPY public.sessions (token, user_id) FROM stdin;\n\\N\t3\nabc\t4\n\\.\n`;
  const out = rewrite(text, 4096).split('\n');
  assert.equal(out[1], `1\t${big}`);
  assert.equal(out[4], '\\N\t3');
  assert.match(out[5], /^redacted-[0-9a-f]{16}\t4$/);
});

test('what cannot be rewritten safely fails the export', () => {
  assert.throws(() => fieldsToRedact('COPY public.users FROM stdin;'), /COPY header/);
  assert.throws(() => rewrite('COPY public.users (id, password) FROM stdin;\n1\n\\.\n', 100), /shorter than its COPY header/);
  assert.deepEqual(fieldsToRedact('COPY public.chat_messages (id, body) FROM stdin;'), []);
  assert.deepEqual(fieldsToRedact('COPY public.apps (id, db_password, name, llm_proxy_token) FROM stdin;'), [[1, 'null'], [3, 'null']]);
});
