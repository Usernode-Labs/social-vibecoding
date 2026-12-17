'use strict';

// The admin Users section: tidy list rows, and a details view behind "More"
// (#admin/users/<id>) that holds every per-user dial. Source-level pins, in
// the same style as topochain-admin-screens.test.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const USERS = read('frontend/src/features/admin/admin-users.tsx');
const PROGRAMME = read('frontend/src/features/admin/topochain/programme-users.tsx');
const DELETIONS = read('frontend/src/features/admin/account-deletions.tsx');
const MIGRATE = read('src/db/migrate.js');
const DAPP = JSON.parse(read('dapp.json'));

// Strip comments so prose (which may use em dashes or name credentials while
// explaining why they are absent) does not trip the code-only assertions.
function code(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

test('the details view exists and reads the v4 programme profile', () => {
  assert.match(USERS, /function UserDetails\(/);
  assert.match(USERS, /id="admin-user-details"/);
  assert.match(USERS, /fetchJson\(`\/api\/v4\/admin\/users\/\$\{encodeURIComponent\(user\.id\)\}`\)/);
  assert.match(USERS, /send\('PUT', `\/api\/v4\/admin\/users\/\$\{encodeURIComponent\(user\.id\)\}`/);
  assert.match(USERS, /Add an email, Telegram or Discord to save programme details\./,
    'the v4 PUT needs one identifier, so Save says why it is disabled');
});

test('the details view reuses the existing write routes and pinned hooks', () => {
  for (const route of [
    '/api/admin/users/${user.id}/is-admin',
    '/api/admin/users/${user.id}/app-quota',
    '/api/admin/users/${user.id}/wallet',
    '/api/admin/users/${user.id}/reset-password',
    '/api/admin/openrouter-keys/${user.openrouter_key_id}',
  ]) assert.ok(USERS.includes(route), `reuses ${route}`);
  assert.match(USERS, /commitLimit\('daily-limit', 'Cap', 'daily_limit_cents'\)/);
  assert.match(USERS, /commitLimit\('weekly-limit', 'Weekly cap', 'weekly_limit_cents'\)/);
  for (const hook of ['admin-role-select', 'admin-quota-input', 'admin-user-limit-input',
    'admin-user-weekly-limit-input', 'admin-wallet-input', 'admin-openrouter-toggle',
    'admin-openrouter-delete', 'admin-reset-pw-btn', 'admin-delete-user-btn', 'admin-user-tier']) {
    assert.ok(USERS.includes(hook), `keeps the ${hook} hook`);
  }
});

test('the #admin/users/<id> tail is written only while inside the section', () => {
  assert.match(USERS, /if \(!String\(location\.hash \|\| ''\)\.startsWith\('#admin\/users'\)\) return;/);
  assert.match(USERS, /history\.replaceState\(null, '', target\)/);
  assert.match(USERS, /\^#admin\\\/users\\\/\(\\d\+\)/, 'a deep link opens the details view on mount');
  assert.match(USERS, /User #\$\{detailId\} was not found\./);
});

test('no credential is read or rendered by the new screens', () => {
  for (const src of [USERS, PROGRAMME]) {
    assert.ok(!/password_hash|api_key|registration_code|\bsecret\b/i.test(code(src)));
  }
});

test('the list keeps its hooks, pages by 50, and moves bulk quota to the footer', () => {
  for (const id of ['admin-users-filter', 'admin-user-list', 'admin-bulk-quota-control',
    'admin-bulk-quota-input', 'admin-bulk-quota-btn']) {
    assert.ok(USERS.includes(`id="${id}"`), `keeps #${id}`);
  }
  assert.ok(USERS.indexOf('id="admin-bulk-quota-control"') > USERS.indexOf('id="admin-user-list"'),
    'Set all quotas sits under the list, not above it');
  assert.match(USERS, /const PAGE = 50;/);
  assert.match(USERS, />Show 50 more</);
  assert.match(USERS, /data-user-more=\{user\.id\}/);
  assert.match(USERS, /`App slot requests \(\$\{requestCount\}\)`/);
  assert.ok(USERS.indexOf('id="admin-users-programme"') < USERS.indexOf('<AccountDeletions />'),
    'deleted account cleanup is the last card');
});

test('the list row carries a Podium column with the switch inline (#3938)', () => {
  assert.match(USERS, /data-users-sort="podium"[\s\S]{0,220}Podium/, 'the header names the column');
  assert.match(USERS, /data-user-podium=\{user\.id\}/, 'every row says podium yes or no');
  assert.match(USERS, /PodiumCell user=\{user\} canWrite=\{canWrite\} onReload=\{onReload\}/);
  const cell = USERS.slice(USERS.indexOf('function PodiumCell'), USERS.indexOf('function UserListRow'));
  assert.match(cell, /toggle-exclude-podium/, 'the switch calls the same v4 toggle route');
  assert.match(cell, /canWrite \? \(/, 'the switch renders for a writing admin only');
  assert.match(cell, /admin-user-podium-toggle/, 'the switch carries its hook');
  assert.ok(USERS.indexOf('data-user-podium={user.id}') < USERS.indexOf('admin-user-podium-toggle'),
    'the yes or no is the value, the switch sits beside it');
  // The list query returns the flag the column reads.
  assert.match(read('src/routes/admin.js'), /u\.exclude_podium,/);
  // Folded into the existing list check (the manifest stays at its cap):
  // the podium assertion rides that check's expectSelector with :has().
  const listCheck = DAPP.tests.find((t) => t.path === '/#admin/users' && /Total points/.test(t.name));
  assert.match(listCheck.expectSelector, /data-user-podium/);
});

test('programme users: More and an overflow menu, no Edit, no Email column', () => {
  assert.match(PROGRAMME, /data-more-u=\{u\.id\}/);
  assert.ok(!/data-edit-u/.test(PROGRAMME), 'editing lives in the details view');
  assert.ok(!/label: 'Email'/.test(PROGRAMME));
  assert.match(PROGRAMME, /data-delete-u=\{u\.id\}/);
  assert.match(PROGRAMME, /onOpenDetails\?: \(id: number\) => void/);
  assert.match(USERS, /<ProgrammeUsers onOpenDetails=\{openDetails\} \/>/);
});

test('deleted account cleanup is padded and collapsible', () => {
  assert.match(DELETIONS, /aria-label="Deleted account cleanup"/);
  assert.match(DELETIONS, /mt-6 p-4/);
  assert.match(DELETIONS, /aria-expanded=\{open\}/);
  assert.match(DELETIONS, /all cleaned up/);
});

test('no em dash in the user-facing strings of the new screens', () => {
  for (const [name, src] of [['admin-users', USERS], ['programme-users', PROGRAMME], ['account-deletions', DELETIONS]]) {
    const lines = code(src).split('\n')
      // A lone dash is the placeholder for a missing value.
      .filter((l) => l.includes('—') && !/\|\| '—'/.test(l));
    assert.deepStrictEqual(lines, [], `${name} has no em dash in copy`);
  }
});

test('staging seeds a fake user for the details view, and dapp.json checks it', () => {
  const fn = MIGRATE.slice(MIGRATE.indexOf('async function seedStagingAdminDetailsUser'));
  assert.ok(fn.length > 0 && /USERNODE_ENV !== 'staging'/.test(fn.slice(0, 400)), 'gated on staging');
  assert.match(fn, /900301/);
  assert.match(fn, /ON CONFLICT/);
  assert.match(MIGRATE, /await seedStagingAdminDetailsUser\(pool\);/);
  const check = DAPP.tests.find((t) => t.path === '/#admin/users/900301');
  assert.ok(check, 'a declared check opens the deep link');
  // Folded into the #1788 weekly-cap check (the manifest keeps 20 slots
  // clear of MAX_DECLARED_TESTS), since that input now lives in this view.
  assert.match(check.expectSelector, /^#admin-user-details /);
  // Declared checks sign in as a VIEW-ONLY admin, who sees the cap as text:
  // selecting the write-only input failed on every run.
  assert.equal(check.expectSelector, '#admin-user-details .admin-user-weekly-limit-value');
  assert.match(USERS, /<span className="admin-user-weekly-limit-value">/,
    'the read-only cap carries the class the check selects');
});

test('details cards come from the shared parts and link to Support', () => {
  assert.match(USERS, /from '\.\/admin-detail-parts\.tsx'/);
  assert.match(USERS, /id="admin-user-details-open-support"/);
  assert.match(USERS, /location\.hash = `#admin\/support\/\$\{user\.id\}`/);
  assert.match(USERS, /data-open-support=\{user\.id\}/);
});

// 10 Dec 2026: an account marked invalid gets no mail but the codes it asks
// for and no phone alerts. The Access card says so and holds the switch; the
// list tags it. A view-only admin reads the status and gets no control.
test('the Access card shows whether the account is invalid, and a full admin can change it', () => {
  const src = code(USERS);
  assert.match(src, /function ValidityRow\(/);
  assert.match(src, /<ValidityRow user=\{user\} canWrite=\{canWrite\}/);
  assert.match(src, /`\/api\/admin\/users\/\$\{user\.id\}\/validity`/);
  assert.match(src, /invalid_at\?: string \| null/);
  assert.match(src, /invalid_reason\?: 'invalid_email' \| 'duplicate' \| 'other' \| null/);
  // "Invalid email" is the first reason offered.
  assert.match(src, /INVALID_REASONS[^\n]*=\s*\[\s*\['invalid_email', 'Invalid email'\],\s*\['duplicate', 'Duplicate account'\],\s*\['other', 'Other'\]/);
  assert.match(src, /Mark invalid/);
  assert.match(src, /Mark valid/);
  assert.match(src, /canWrite && \(user\.invalid_at \|\| !user\.is_self\)/, 'no switch for a view-only admin; on yourself only Mark valid');
  assert.match(src, /data-user-invalid=\{user\.id\}/, 'the list row tags an invalid account');
});

// #7875: sort the Accounts list by any column and filter it by role, tier,
// validity, podium and apps, all client-side over the one-shot list.
test('the Accounts list sorts by its columns and filters by role, tier and status', () => {
  const src = code(USERS);
  for (const id of ['admin-users-role', 'admin-users-tier', 'admin-users-validity',
    'admin-users-podium', 'admin-users-apps', 'admin-users-sort']) {
    assert.ok(src.includes(`id="${id}"`), `adds #${id}`);
  }
  for (const key of ['user', 'spend', 'tier', 'apps', 'points', 'podium']) {
    assert.ok(src.includes(`data-users-sort="${key}"`), `header sorts by ${key}`);
  }
  assert.match(src, /id="admin-users-points-header"[^>]*aria-sort=\{ariaSort\('points'\)\}/,
    'the points header keeps its id and carries aria-sort');
  assert.match(src, /const TIER_RANK: Record<string, number> = \{ unverified: 0, exempt: 1, phone: 2, social: 3, zkpassport: 4 \};/,
    'tier sorts least to most verified, with exempt between unverified and phone');
  assert.match(src, /if \(u\.identity_tier === 'phone' && !u\.has_phone\) return 'exempt';/,
    'the tier filter has its own exempt choice');
  assert.match(src, /const week = Number\(a\.cost_week_cents \|\| 0\) - Number\(b\.cost_week_cents \|\| 0\);/,
    'spend sorts by this week');
  assert.match(src, /return Number\(a\.cost_today_cents \|\| 0\) - Number\(b\.cost_today_cents \|\| 0\);/,
    'today breaks spend ties');
  assert.match(src, /const SORT_FIRST_DIR: Record<SortKey, SortDir> = \{\s*user: 'asc', spend: 'desc', tier: 'asc', apps: 'desc', points: 'desc', podium: 'asc',\s*\};/,
    'number columns start largest first, User and Tier A to Z');
  assert.match(src, /return directed !== 0 \? directed : a\.index - b\.index;/,
    'ties fall back to the original API index');
  assert.match(src, /const shown = \(users \|\| \[\]\)\s*\.map\(\(u, index\) => \(\{ u, index \}\)\)/,
    'the list carries the API index for the stable tie-break');
  assert.match(src, /No user matches these filters\./);
  assert.match(src, /'No pending app slot requests match this filter\.'/);
  assert.match(src, /setRoleFilter\('all'\); setTierFilter\('all'\); setValidFilter\('all'\);/,
    'the Accounts figure clears the new filters too');
  assert.match(src, /\[filter, requestsOnly, roleFilter, tierFilter, validFilter, podiumFilter, appsFilter, sort\]/,
    'a new filter or order starts back at the first page');
  const toolbar = src.slice(src.indexOf('<Toolbar>'), src.indexOf('</Toolbar>'));
  assert.ok(!/canWrite/.test(toolbar), 'view-only admins get the same sort and filters');
  assert.match(toolbar, /id="admin-users-sort"[\s\S]*?className="md:hidden"/,
    'the phone sort menu is hidden from md up');
});
