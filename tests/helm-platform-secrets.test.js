'use strict';

// One contract for the platform chart's optional secrets
// (deploy/helm/social-vibecoding-platform): each is empty when unset,
// written into the chart's Secret when set, imported by the platform
// through that Secret, rolls the platform out when it is enabled or
// rotated, and leaves the Secret to an existingSecret when the chart does
// not create one. It used to be two copied suites, helm-github-webhook and
// helm-mail-tracking; each target below runs the same assertions, plus
// what is only its own.
//
// Targets:
//  - GITHUB_WEBHOOK_SECRET (secrets.githubWebhookSecret), and the retired
//    bot token, which the chart neither renders nor writes.
//  - PLATFORM_MAIL_TRACKING_SECRET (secrets.platformMailTrackingSecret),
//    which does not change the sender: Gmail stays as it was and no
//    PLATFORM_MAIL_PROVIDER is written.
//
// Skipped where helm is not installed.
//
// test:changed: when deploy/helm/social-vibecoding-platform (the chart it renders, named here only as a directory)
//
// Run with: node --test tests/helm-platform-secrets.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');

const helmAvailable = spawnSync('helm', ['version', '--short'], { stdio: 'ignore' }).status === 0;

const TARGETS = [
  {
    title: 'Helm supplies the webhook secret to the platform and rolls out secret changes',
    release: 'webhook-test',
    value: 'secrets.githubWebhookSecret',
    env: 'GITHUB_WEBHOOK_SECRET',
    secret: 'test-webhook-secret',
    what: 'the webhook',
    extra(enabled, render) {
      // The bot token is gone: the chart renders without it, never writes it,
      // and ignores a value an environment's values still carry.
      assert.doesNotMatch(enabled, /GITHUB_BOT_TOKEN/);
      const leftover = render(['--set-string', 'secrets.githubBotToken=leftover-test-value']);
      assert.doesNotMatch(leftover, /GITHUB_BOT_TOKEN|leftover-test-value/);
    },
  },
  {
    title: 'Helm supplies optional mail tracking without changing Gmail and rolls out secret changes',
    release: 'mail-tracking-test',
    value: 'secrets.platformMailTrackingSecret',
    env: 'PLATFORM_MAIL_TRACKING_SECRET',
    secret: 'test-tracking-secret',
    what: 'tracking',
    extra(enabled) {
      assert.match(enabled, /GMAIL_OAUTH_CLIENT_ID: ""/);
      assert.doesNotMatch(enabled, /PLATFORM_MAIL_PROVIDER:/, 'tracking does not switch the sender');
    },
  },
];

for (const t of TARGETS) {
  test(t.title, { skip: !helmAvailable && 'helm is not installed' }, () => {
    const args = ['template', t.release, 'deploy/helm/social-vibecoding-platform',
      '--set', 'enabled=true,secrets.create=true',
      '--set-string', `release.sourceRevision=${'a'.repeat(40)}`,
      '--set-string', 'secrets.databasePassword=test-only-password',
      '--set-string', 'secrets.githubAppId=123,secrets.githubPrivateKey=test-key,secrets.topochainPartnerApiKey=test-partner'];
    for (const image of ['image', 'workerImage', 'captureImage']) {
      args.push('--set-string', `platform.${image}.digest=sha256:${'a'.repeat(64)}`);
    }
    const render = (overrides) => execFileSync('helm', [...args, ...overrides], { encoding: 'utf8' });
    const disabled = render([]);
    const enabled = render(['--set-string', `${t.value}=${t.secret}`]);
    const rotated = render(['--set-string', `${t.value}=rotated-test-secret`]);

    assert.match(disabled, new RegExp(`${t.env}: ""`));
    assert.match(enabled, new RegExp(`${t.env}: "${t.secret}"`));
    t.extra(enabled, render);
    const name = enabled.match(/kind: Secret\nmetadata:\n  name: (\S+)/)?.[1];
    assert.ok(name, 'chart creates the Secret');
    assert.ok(enabled.includes(`- secretRef:\n                name: ${name}`), 'platform imports that Secret');
    const checksum = (manifest) => manifest.match(/checksum\/secrets: ([a-f0-9]{64})/)?.[1];
    assert.ok(checksum(enabled));
    assert.notEqual(checksum(disabled), checksum(enabled), `enabling ${t.what} rolls out the platform`);
    assert.notEqual(checksum(enabled), checksum(rotated), 'rotating the secret rolls out the platform');

    const external = render(['--set', 'secrets.create=false', '--set-string', 'secrets.existingSecret=external-platform']);
    assert.doesNotMatch(external, /^kind: Secret$/m);
    assert.ok(external.includes('- secretRef:\n                name: external-platform'));
  });
}
