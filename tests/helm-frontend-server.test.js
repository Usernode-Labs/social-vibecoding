'use strict';

// The shared frontend server in the platform chart
// (templates/frontend-server.yaml): off by default, adding nothing; on, a
// Deployment with no Ingress, no service account token and none of the
// platform's Secrets, reachable only by the app gate's Pods, connecting as
// the frontend tables' read-only login. The bootstrap and migration Jobs
// learn that login's name, and only the bootstrap Secret its password.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');

const helmAvailable = spawnSync('helm', ['version', '--short'], { stdio: 'ignore' }).status === 0;
const CHART = 'deploy/helm/social-vibecoding-platform';
const P = 'p'.repeat(40);
const KEY = `${'A'.repeat(43)}=`;
const BASE = ['template', 'frontend-test', CHART,
  '--set', 'enabled=true,secrets.create=true',
  '--set-string', `release.sourceRevision=${'a'.repeat(40)}`,
  '--set-string', 'secrets.databasePassword=test-only-password',
  '--set-string', 'secrets.githubAppId=123,secrets.githubPrivateKey=test-key,secrets.topochainPartnerApiKey=test-partner',
  ...['image', 'workerImage', 'captureImage'].flatMap((i) => ['--set-string', `platform.${i}.digest=sha256:${'a'.repeat(64)}`])];
const SPLIT = ['--set', 'databaseRoles.enabled=true,postgresql.enabled=false',
  '--set-string', 'postgresql.host=pg.example,postgresql.namespace=social-refresh,postgresql.podSelector.cnpg\\.io/cluster=social-pg',
  '--set-string', ['web', 'conductor', 'migrator', 'provisioner'].map((k) => `secrets.${k}DatabasePassword=${P}`).join(',')];
const ON = [...SPLIT, '--set-string', `databaseRoles.frontend=homeroom_frontend,secrets.frontendDatabasePassword=${P}`,
  '--set', 'frontendServer.enabled=true', '--set-string', 'secrets.frontendPassKey=test-signing-key', '--set-string', `frontendServer.passPublicKey=${KEY}`];

const render = (extra) => execFileSync('helm', [...BASE, ...extra], { encoding: 'utf8' });
const refusal = (extra) => {
  const res = spawnSync('helm', [...BASE, ...extra], { encoding: 'utf8' });
  assert.notEqual(res.status, 0, 'helm refuses this configuration');
  return res.stderr;
};
const docs = (yaml) => yaml.split(/^---$/m).filter((d) => /\bkind:/.test(d));
const named = (yaml, kind, name) => docs(yaml).find((d) => new RegExp(`^kind: ${kind}$`, 'm').test(d)
  && new RegExp(`^  name: ${name}$`, 'm').test(d));

test('off by default: no frontend server, no frontend login', { skip: !helmAvailable && 'helm is not installed' }, () => {
  for (const out of [render([]), render(SPLIT)]) {
    assert.doesNotMatch(out, /frontend-server|serve-frontend|FRONTEND_/);
  }
});

test('on: a Deployment the app gate alone can reach, as the read-only login', { skip: !helmAvailable && 'helm is not installed' }, () => {
  const out = render([...ON, '--namespace', 'platform-a', '--set-string', 'clusterDomain=cluster.test']);
  for (const name of ['social-vibecoding', 'social-vibecoding-conductor']) {
    const platform = named(out, 'Deployment', name);
    assert.match(platform, /GATE_FRONTEND_URL, value: "http:\/\/social-vibecoding-frontend\.platform-a\.svc\.cluster\.test:3000"/);
  }
  const deployment = named(out, 'Deployment', 'social-vibecoding-frontend');
  assert.ok(deployment, 'a Deployment');
  assert.match(deployment, /command: \["node", "scripts\/serve-frontend.js"\]/);
  assert.match(deployment, /automountServiceAccountToken: false/);
  assert.match(deployment, /serviceAccountName: social-vibecoding-frontend/);
  assert.match(deployment, /app\.kubernetes\.io\/component: frontend-server/);
  assert.match(deployment, /FRONTEND_PASS_PUBLIC_KEY, value: "A{43}="/);
  assert.match(deployment, /name: FRONTEND_DATABASE_URL\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: social-vibecoding-frontend/);
  assert.doesNotMatch(deployment, /envFrom|social-build-policy|secretRef/, 'none of the platform\'s Secrets');
  assert.doesNotMatch(out, /kind: Ingress[\s\S]*frontend-server/, 'no Ingress');

  const platformSecret = named(out, 'Secret', 'social-vibecoding');
  assert.match(platformSecret, /FRONTEND_PASS_KEY: "test-signing-key"/);
  assert.equal((out.match(/test-signing-key/g) || []).length, 1, 'only the platform Secret holds the private key');
  const secret = named(out, 'Secret', 'social-vibecoding-frontend');
  assert.match(secret, /FRONTEND_DATABASE_URL: "postgres:\/\/homeroom_frontend:p{40}@pg\.example:5432\//);

  const policy = named(out, 'NetworkPolicy', 'social-vibecoding-frontend');
  const ingress = policy.slice(policy.indexOf('ingress:'), policy.indexOf('egress:'));
  assert.equal((ingress.match(/- from:/g) || []).length, 1, 'one way in');
  assert.match(ingress, /kubernetes\.io\/metadata\.name: "social-apps"\n\s+podSelector:\n\s+matchLabels:\n\s+app\.kubernetes\.io\/managed-by: social-vibecoding-app-gate\n\s+app\.kubernetes\.io\/name: usernode-app-gate/);
  assert.match(ingress, /port: 3000/);
  const egress = policy.slice(policy.indexOf('egress:'));
  assert.match(egress, /cnpg\.io\/cluster: social-pg/);
  assert.match(egress, /port: 53/);
  assert.doesNotMatch(egress, /0\.0\.0\.0|443/, 'no way out but the database and DNS');

  const bootstrap = named(out, 'Secret', 'social-vibecoding-database-bootstrap');
  assert.match(bootstrap, /DATABASE_FRONTEND_PASSWORD: "p{40}"/);
  for (const job of ['social-vibecoding-database-bootstrap', 'social-vibecoding-migrate']) {
    const found = named(out, 'Job', job);
    assert.ok(found, job);
    assert.match(found, /DATABASE_FRONTEND_USER, value: "homeroom_frontend"/, job);
  }
  assert.equal((out.match(/DATABASE_FRONTEND_PASSWORD/g) || []).length, 1, 'the password is in the bootstrap Secret alone');
});

test('external Secrets supply the signing key and frontend database URL', { skip: !helmAvailable && 'helm is not installed' }, () => {
  const out = render([...ON, '--set', 'secrets.create=false', '--set-string', 'secrets.frontendPassKey=,secrets.existingSecret=platform-keys,frontendServer.existingSecret=frontend-db',
    '--set-string', 'databaseRoles.existingConductorSecret=conductor,databaseRoles.existingMigrationSecret=migration,databaseRoles.existingBootstrapSecret=bootstrap']);
  assert.match(named(out, 'Deployment', 'social-vibecoding'), /secretRef:\n\s+name: platform-keys/);
  assert.match(named(out, 'Deployment', 'social-vibecoding-frontend'), /secretKeyRef:\n\s+name: frontend-db\n\s+key: FRONTEND_DATABASE_URL/);
  assert.doesNotMatch(out, /FRONTEND_PASS_KEY|test-signing-key/);
});

test('the chart refuses a frontend server it cannot run safely', { skip: !helmAvailable && 'helm is not installed' }, () => {
  const onWith = (over) => [...ON, ...over];
  assert.match(refusal(['--set', 'frontendServer.enabled=true', '--set-string', `frontendServer.passPublicKey=${KEY}`]),
    /requires databaseRoles\.enabled and databaseRoles\.frontend/);
  assert.match(refusal(onWith(['--set-string', 'secrets.frontendPassKey='])), /secrets\.frontendPassKey is required/);
  assert.match(refusal(onWith(['--set-string', 'frontendServer.passPublicKey=nope'])), /raw 32-byte public key/);
  assert.match(refusal(onWith(['--set-string', 'databaseRoles.frontend=homeroom_web'])), /apart from the four platform logins/);
  assert.match(refusal(onWith(['--set-string', 'secrets.frontendDatabasePassword=short'])), /frontendDatabasePassword must be at least 32/);
});

test('it restarts on its own Secret only, never on another of the platform\'s secrets', { skip: !helmAvailable && 'helm is not installed' }, () => {
  const sum = (extra) => /checksum\/secrets: (\S+)/.exec(named(render([...ON, ...extra]), 'Deployment', 'social-vibecoding-frontend'))[1];
  const base = sum([]);
  assert.equal(sum(['--set-string', 'secrets.githubPrivateKey=another-key']), base, 'another secret changes nothing');
  assert.notEqual(sum(['--set-string', `secrets.frontendDatabasePassword=${'q'.repeat(40)}`]), base, 'its own password does');
});
