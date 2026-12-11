'use strict';

// What the admin database export (services/db-export.js) leaves out: the
// columns that hold a secret somebody could use. pg_dump cannot drop a
// column, so the dump's plain SQL is rewritten on its way to the
// compressor: every table's rows are one `COPY … FROM stdin;` block, a row a
// line and a column a tab-separated field (a tab or a newline inside a value
// is written escaped, so neither can be mistaken), and a listed column's
// field is replaced there. Nothing else in the file is read or changed.
//
// The file still restores with psql. A column that allows NULL becomes NULL
// ('null'). One that does not gets a fresh random value in each row
// ('random': "redacted-" and 16 hex characters), which also holds a UNIQUE
// or primary key, fits the shortest of these columns (32 characters), and
// is nobody's working password, token or code in the restored copy. A
// restored copy is therefore one where people set a new password, apps get
// new database passwords and tokens, and secrets are entered again.
//
// What is kept, on purpose: one-way hashes of long random tokens
// (`token_hash` and the like), which cannot be turned back into the token.
// tests/db-export-redaction.test.js reads every column in the schema and
// fails on one whose name looks like a secret and is on neither list below.

const crypto = require('node:crypto');

// 'table.column' (public schema unless it names one) → 'null' | 'random'.
const REDACTED_COLUMNS = Object.freeze({
  // Testnet private keys and the codes that claim an account (#6049 item 9).
  'onchain_accounts.secret_key': 'random',
  'onchain_accounts.registration_code': 'random',
  // Passwords (their hashes can be guessed at offline) and password resets.
  'users.password': 'random',
  'users.password_reset_token_hash': 'null',
  'demo_doors.password_hash': 'random',
  'account_email_verifications.password_hash': 'random',
  'account_username_codes.password_hash': 'random',
  // Signed-in sessions and one-time links, stored as they are sent.
  'sessions.token': 'random',
  'users.wallet_link_token': 'null',
  'users.email_confirmation_token': 'null',
  'community_invites.token': 'random',
  'activation_codes.code': 'random',
  'app_report_snapshots.share_token': 'null',
  'waitlist_signups.more_token': 'null',
  'waitlist_signups.invite_code': 'null',
  // Sign-in round trips in flight.
  'oauth_sign_in_states.nonce': 'random',
  'oauth_sign_in_states.code_verifier': 'null',
  'social_identity_oauth_states.pkce_verifier': 'random',
  'waitlist_connect_states.token': 'random',
  'waitlist_connect_states.verifier': 'null',
  // What an app or a preview signs in to its database and the platform with.
  'apps.db_password': 'null',
  'apps.llm_proxy_token': 'null',
  'apps.storage_api_token': 'null',
  'apps.groups_api_token': 'null',
  'preview_projects.db_password': 'null',
  // Encrypted secrets: API keys, OAuth tokens, app and platform settings.
  'users.anthropic_key_enc': 'null',
  'users.github_oauth_token_enc': 'null',
  'credentials.user_ai_credentials.secret_enc': 'null',
  'app_secrets.value_enc': 'random',
  'pending_secret_declarations.value_enc': 'null',
  'platform_env_values.value_enc': 'random',
  'platform_db_roles.secret_enc': 'null',
  'sign_in_providers.secret_enc': 'null',
});

// A column name that reads like a secret. A new one has to be put on the
// list above or on the one below before the unit suite passes.
const LOOKS_SECRET = /(secret|passw|private_key|api_key|key_hash|_enc$|nonce|verifier|(^|_)token(_|$))/;

// Columns that match LOOKS_SECRET and stay in the export, each for a reason.
const KEPT_COLUMNS = Object.freeze({
  // One-way hashes of long random tokens: the token cannot be read back.
  'app_access_tokens.token_hash': 'hash',
  'app_agent_tokens.token_hash': 'hash',
  'cli_access_tokens.token_hash': 'hash',
  'connector_uploads.token_hash': 'hash',
  'external_agent_upload_tokens.token_hash': 'hash',
  'global_chat_action_tokens.token_hash': 'hash',
  'mcp_tokens.token_hash': 'hash',
  'mobile_auth_tokens.token_hash': 'hash',
  'native_sign_in_tokens.token_hash': 'hash',
  'oauth_signup_sessions.token_hash': 'hash',
  'phone_sign_in_tokens.token_hash': 'hash',
  'preview_project_tokens.token_hash': 'hash',
  'waitlist_release_links.token_hash': 'hash',
  'web_signup_sessions.token_hash': 'hash',
  'credentials.managed_openrouter_keys.remote_key_hash': 'hash',
  'credentials.user_ai_credentials.secret_fingerprint': 'hash',
  // What a person is shown to tell their keys apart: a few characters.
  'credentials.user_ai_credentials.secret_last4': 'hint',
  'cli_access_tokens.token_hint': 'hint',
  'mcp_tokens.token_hint': 'hint',
  // Not a secret: a row's id, a count, a flag or a time.
  'cli_auth_audit_events.access_token_id': 'not a secret',
  'mcp_auth_audit_events.access_token_id': 'not a secret',
  'session_agent_leases.access_token_id': 'not a secret',
  'external_agent_patch_uploads.token_id': 'not a secret',
  'mcp_connector_hints.last_token_id': 'not a secret',
  'native_session_credentials.mobile_auth_token_id': 'not a secret',
  'chat_session_messages.token_count': 'not a secret',
  'users.password_set': 'not a secret',
  'users.password_reset_expires_at': 'not a secret',
  // Published in the domain's own DNS record.
  'app_domains.verification_token': 'public',
  // The id a blind comparison shows in place of what is being compared.
  'bench_tasks.label_token': 'blind id',
  'bench_trials.item_token': 'blind id',
  'bot_config_pairs.token': 'blind id',
  'shots_eval_pairs.token': 'blind id',
  // Its table's rows are left out whole (db-export.js EXCLUDED_TABLE_DATA).
  'mobile_push_registrations.registration_enc': 'rows left out',
});

// A line that is not a row to rewrite is passed on once it is this long
// without ending (a 20 MB attachment is one line); a COPY header is far
// shorter. A row of a table with a listed column is always held whole, up
// to MAX_ROW_BYTES, past which the export fails rather than let it through.
const MAX_HELD_BYTES = 64 * 1024;
const MAX_ROW_BYTES = 64 * 1024 * 1024;

const NL = 0x0a;
const TAB = 0x09;
const COPY_PREFIX = Buffer.from('COPY ');
const COPY_END = Buffer.from('\\.');
const NULL_FIELD = Buffer.from('\\N');
const EMPTY = Buffer.alloc(0);
const HEADER = /^COPY (.+?) \((.*)\) FROM stdin;$/;

const unquote = (name) => (/^".*"$/.test(name) ? name.slice(1, -1).replace(/""/g, '"') : name);

// The fields to replace in a COPY block's rows, from its header line:
// [[index, mode]], empty for a table with nothing listed. A header that
// cannot be read throws: the block might be a listed table's.
function fieldsToRedact(headerLine) {
  const m = HEADER.exec(headerLine);
  if (!m) throw new Error('database export: a COPY header could not be read');
  const dot = m[1].indexOf('.');
  const schema = dot === -1 ? 'public' : unquote(m[1].slice(0, dot));
  const table = unquote(m[1].slice(dot + 1));
  const prefix = (schema === 'public' ? '' : schema + '.') + table + '.';
  const fields = [];
  m[2].split(', ').forEach((column, index) => {
    const mode = REDACTED_COLUMNS[prefix + unquote(column)];
    if (mode) fields.push([index, mode]);
  });
  return fields;
}

function redactRow(line, fields) {
  const parts = [];
  for (let from = 0; ;) {
    const tab = line.indexOf(TAB, from);
    if (tab === -1) { parts.push(line.subarray(from)); break; }
    parts.push(line.subarray(from, tab));
    from = tab + 1;
  }
  for (const [index, mode] of fields) {
    if (index >= parts.length) throw new Error('database export: a row is shorter than its COPY header');
    if (mode === 'null') parts[index] = NULL_FIELD;
    else if (!parts[index].equals(NULL_FIELD)) parts[index] = Buffer.from('redacted-' + crypto.randomBytes(8).toString('hex'));
  }
  const out = [];
  parts.forEach((part, i) => { if (i) out.push(Buffer.from('\t')); out.push(part); });
  return Buffer.concat(out);
}

/**
 * A rewriter for one dump. push(chunk) returns the bytes to send on for
 * it, and end() the rest. Both throw when a listed column cannot be
 * removed safely; the caller fails the export.
 */
function createRedactor() {
  let held = EMPTY;      // the start of a line whose end has not arrived
  let skipping = false;  // inside a long line already being passed on
  let inCopy = false;
  let fields = [];       // what to replace in this COPY block's rows

  // A whole line, without its newline. Returns its replacement, or null to
  // send it on as it is.
  const line = (bytes) => {
    if (!inCopy) {
      if (bytes.length > 5 && bytes.subarray(0, 5).equals(COPY_PREFIX) && bytes.subarray(-12).toString() === ' FROM stdin;') {
        fields = fieldsToRedact(bytes.toString('utf8'));
        inCopy = true;
      }
      return null;
    }
    if (bytes.equals(COPY_END)) { inCopy = false; fields = []; return null; }
    return fields.length ? redactRow(bytes, fields) : null;
  };

  const push = (chunk) => {
    const buf = held.length ? Buffer.concat([held, chunk]) : chunk;
    held = EMPTY;
    const out = [];
    let sent = 0; // everything before this index is in `out`
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(NL, pos);
      if (skipping) {
        if (nl === -1) { pos = buf.length; break; }
        skipping = false; pos = nl + 1; continue;
      }
      if (nl === -1) {
        const rewriting = inCopy && fields.length;
        if (rewriting && buf.length - pos > MAX_ROW_BYTES) throw new Error('database export: a row with a secret column is too long to rewrite');
        if (!rewriting && buf.length - pos > MAX_HELD_BYTES) { skipping = true; pos = buf.length; break; }
        out.push(buf.subarray(sent, pos));
        held = Buffer.from(buf.subarray(pos));
        return out.length === 1 ? out[0] : Buffer.concat(out);
      }
      const replaced = line(buf.subarray(pos, nl));
      if (replaced) { out.push(buf.subarray(sent, pos), replaced); sent = nl; }
      pos = nl + 1;
    }
    out.push(buf.subarray(sent, pos));
    return out.length === 1 ? out[0] : Buffer.concat(out);
  };

  const end = () => {
    const rest = held;
    held = EMPTY;
    if (!rest.length) return EMPTY;
    return line(rest) || rest;
  };

  return { push, end };
}

module.exports = { REDACTED_COLUMNS, KEPT_COLUMNS, LOOKS_SECRET, createRedactor, fieldsToRedact };
