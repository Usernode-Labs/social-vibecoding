'use strict';

// The security gates block only what a change introduces (29 Oct 2026): a
// finding on a package the baseline (a pull request's base, or what is live)
// already ships at the same version is reported, not failed. Every release
// on main had failed for hours on an advisory published that afternoon
// against decode-uri-component 0.2.2, which production already ran.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');

const { npmGate, npmFindings, imageGate, imageFindings, lockPackages, sbomPackages, report, imageAssessment } = require('../scripts/security-findings');
const { buildBaseline } = require('../scripts/security-image-baseline');
const { baselineLock } = require('../scripts/security-audit');
const { parseReleaseValues, liveRelease, liveReleaseMetadata } = require('../scripts/live-release');

const ROOT = path.join(__dirname, '..');
const NOW = Date.parse('2026-10-29T19:00:00Z');

// An npm audit of the root lockfile, as `npm audit --json` shapes it.
function audit(name, node, severity = 'high', id = 'GHSA-qr28-fpjm-wq7f') {
  return {
    metadata: { vulnerabilities: { high: 1 } },
    vulnerabilities: { [name]: { nodes: [node], via: [{ severity, url: `https://github.com/advisories/${id}` }] } },
  };
}
const LOCK = { packages: {
  '': { name: 'social-vibecoding' },
  'node_modules/minio': { version: '8.0.7' },
  'node_modules/query-string': { version: '7.1.3' },
  'node_modules/query-string/node_modules/decode-uri-component': { version: '0.2.2' },
  'node_modules/@scope/pkg': { version: '1.0.0' },
} };

test('a lockfile lists every package@version it installs, nested and scoped', () => {
  assert.deepEqual([...lockPackages(LOCK)].sort(),
    ['@scope/pkg@1.0.0', 'decode-uri-component@0.2.2', 'minio@8.0.7', 'query-string@7.1.3']);
  assert.equal(lockPackages(null).size, 0);
});

test('a finding on a package the baseline already ships is reported, not blocking', () => {
  const findings = audit('decode-uri-component', 'node_modules/query-string/node_modules/decode-uri-component', 'high', 'GHSA-new-advisory');
  const shipped = npmGate(findings, LOCK, { now: NOW, baseline: lockPackages(LOCK) });
  assert.deepEqual(shipped, { blocking: [], preexisting: ['decode-uri-component@0.2.2: GHSA-new-advisory'] });
  // The change upgraded into it, or added it: blocking.
  const before = lockPackages({ packages: { 'node_modules/decode-uri-component': { version: '0.2.1' } } });
  assert.deepEqual(npmGate(findings, LOCK, { now: NOW, baseline: before }).blocking, ['decode-uri-component@0.2.2: GHSA-new-advisory']);
  // No baseline: every finding blocks, as before.
  assert.deepEqual(npmGate(findings, LOCK, { now: NOW }).blocking, ['decode-uri-component@0.2.2: GHSA-new-advisory']);
  assert.deepEqual(npmFindings(findings, LOCK, NOW), ['decode-uri-component@0.2.2: GHSA-new-advisory'], 'the strict wrapper keeps its meaning');
  // Moderate findings never gate.
  const moderate = audit('decode-uri-component', 'node_modules/query-string/node_modules/decode-uri-component', 'moderate', 'GHSA-new-advisory');
  assert.deepEqual(npmGate(moderate, LOCK, { now: NOW }), { blocking: [], preexisting: [] });
});

test('an exception still lets an introduced finding through', () => {
  const excepted = audit('zod', 'node_modules/zod', 'high', 'GHSA-mrhx-c7xc-m3w5');
  const lock = { packages: { 'node_modules/zod': { version: '3.25.76' } } };
  assert.deepEqual(npmGate(excepted, lock, { now: Date.parse('2026-10-29'), baseline: new Set() }), { blocking: [], preexisting: [] });
});

test('an image finding on a package the live image already ships is reported, not blocking', () => {
  const scan = { SchemaVersion: 2, Results: [{ Target: 'usr/local/bin/node', Vulnerabilities: [
    { Severity: 'HIGH', PkgName: 'libssl3', InstalledVersion: '3.0.15-1~deb12u1', VulnerabilityID: 'CVE-2026-1', FixedVersion: '3.0.16-1~deb12u1' },
    { Severity: 'CRITICAL', PkgName: 'newlib', InstalledVersion: '1.0.0', VulnerabilityID: 'CVE-2026-2', FixedVersion: '1.0.1' },
    { Severity: 'HIGH', PkgName: 'unfixable', InstalledVersion: '1.0.0', VulnerabilityID: 'CVE-2026-3' },
  ] }] };
  const live = sbomPackages({ spdxVersion: 'SPDX-2.3', packages: [
    { name: 'libssl3', versionInfo: '3.0.15-1~deb12u1' }, { name: 'unfixable', versionInfo: '1.0.0' }, { name: 'noversion' },
  ] });
  assert.deepEqual(imageGate(scan, { now: NOW, component: 'platform', baseline: live }), {
    blocking: ['usr/local/bin/node: newlib@1.0.0: CVE-2026-2 (fix 1.0.1)'],
    preexisting: ['usr/local/bin/node: libssl3@3.0.15-1~deb12u1: CVE-2026-1 (fix 3.0.16-1~deb12u1)'],
  });
  assert.equal(imageFindings(scan, NOW, 'platform').length, 2, 'the strict wrapper still blocks both fixable findings');
  assert.throws(() => sbomPackages({ spdxVersion: 'SPDX-2.3', packages: [] }), /Missing or empty baseline SPDX SBOM/);
});

// The identity shapes in the failed worker scan of esbuild@0.25.12.
const goInventory = (version = 'go1.23.12', purl = `pkg:golang/stdlib@${version.replace(/^(go|v)/, '')}`) => sbomPackages({
  spdxVersion: 'SPDX-2.3', packages: [{ name: 'stdlib', versionInfo: version,
    externalRefs: purl ? [{ referenceType: 'purl', referenceLocator: purl }] : [] }],
});
const goScan = (version = 'v1.23.12', type = 'gobinary', purl = `pkg:golang/stdlib@${version}`) => ({ SchemaVersion: 2, Results: [{
  Type: type, Target: 'esbuild/bin/esbuild', Vulnerabilities: [{
    PkgName: 'stdlib', InstalledVersion: version, PkgIdentifier: { PURL: purl },
    Severity: 'HIGH', VulnerabilityID: 'CVE-2025-68121', FixedVersion: '1.25.7',
  }],
}] });

test('confirmed Go stdlib versions compare across scanner prefixes without changing the reported facts', () => {
  for (const baselineVersion of ['go1.23.12', '1.23.12', 'v1.23.12']) {
    const baseline = goInventory(baselineVersion);
    assert.deepEqual([...baseline], ['pkg:golang/stdlib@1.23.12']);
    for (const version of ['go1.23.12', '1.23.12', 'v1.23.12']) for (const type of ['gobinary', 'gomod']) {
      const scan = goScan(version, type);
      const result = imageGate(scan, { component: 'worker', baseline, now: NOW });
      assert.equal(result.blocking.length, 0, `${baselineVersion} -> ${type} ${version}`);
      assert.deepEqual(result.preexisting, [`esbuild/bin/esbuild: stdlib@${version}: CVE-2025-68121 (fix 1.25.7)`]);
      const assessment = imageAssessment([scan], { component: 'worker', baseline, now: NOW });
      assert.equal(assessment.status, 'existing_findings');
      assert.equal(assessment.findings[0].version, version, 'retain the raw scanner version');
      assert.deepEqual(imageAssessment([scan], { component: 'worker', baseline, audit: true, now: NOW }).findings, assessment.findings);
    }
    assert.equal(imageGate(goScan('v1.23.13'), { baseline, now: NOW }).blocking.length, 1, 'a different patch version blocks');
  }
  assert.equal(imageGate(goScan(), { now: NOW }).blocking.length, 1, 'no baseline remains strict');
  assert.equal(imageFindings(goScan(), NOW, 'worker').length, 1, 'the strict wrapper still blocks');
});

test('Go stdlib prefix comparison requires matching Go metadata on both sides', () => {
  for (const purl of [null, 'pkg:npm/stdlib@1.23.12', 'pkg:golang/stdlib@1.23.13']) {
    assert.equal(imageGate(goScan(), { baseline: goInventory('v1.23.12', purl), now: NOW }).blocking.length, 1,
      'a confirmed Go candidate cannot fall back to an unqualified baseline');
  }
  for (const [type, purl] of [['gobinary', null], ['gobinary', 'pkg:golang/stdlib@1.23.13'],
    ['gobinary', 'pkg:npm/stdlib@v1.23.12'], ['node-pkg', 'pkg:golang/stdlib@v1.23.12'], [null, 'pkg:golang/stdlib@v1.23.12']]) {
    assert.equal(imageGate(goScan('v1.23.12', type, purl), { baseline: goInventory('v1.23.12'), now: NOW }).blocking.length, 1,
      'a candidate without confirmed Go identity cannot match the qualified baseline');
  }
});

test('Go stdlib baselines cannot waive an npm namesake in either comparison direction', () => {
  for (const version of ['go1.23.12', '1.23.12', 'v1.23.12']) {
    const goBaseline = goInventory(version);
    const npmBaseline = goInventory(version, `pkg:npm/stdlib@${version}`);
    for (const type of ['node-pkg', 'npm']) {
      assert.equal(imageGate(goScan(version, type, `pkg:npm/stdlib@${version}`), { baseline: goBaseline, now: NOW }).blocking.length, 1);
    }
    assert.equal(imageGate(goScan(version), { baseline: npmBaseline, now: NOW }).blocking.length, 1,
      'a Go candidate cannot match an npm-only baseline at the same raw version');
    for (const type of ['gobinary', 'gomod']) for (const purl of [null, `pkg:npm/stdlib@${version}`, 'pkg:golang/stdlib@1.23.13']) {
      assert.equal(imageGate(goScan(version, type, purl), { baseline: npmBaseline, now: NOW }).blocking.length, 1,
        'an unconfirmed Go candidate cannot fall back to an npm baseline');
    }
    const lock = { packages: { 'node_modules/stdlib': { version } } };
    const findings = audit('stdlib', 'node_modules/stdlib');
    assert.equal(npmGate(findings, lock, { baseline: goBaseline, now: NOW }).blocking.length, 1);
    assert.equal(npmGate(findings, lock, { baseline: lockPackages(lock), now: NOW }).preexisting.length, 1, 'exact npm lock comparison is unchanged');
  }
  const lock = { packages: { 'node_modules/stdlib': { version: 'v1.23.12' } } };
  const oldLock = { packages: { 'node_modules/stdlib': { version: 'go1.23.12' } } };
  assert.equal(npmGate(audit('stdlib', 'node_modules/stdlib'), lock, { baseline: lockPackages(oldLock), now: NOW }).blocking.length, 1,
    'npm lock versions do not gain Go prefix normalization');
});

test('the gate writes the annotations the platform reads to say why a release is blocked', () => {
  const lines = [];
  const summary = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-summary-')), 'summary.md');
  const previous = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = summary;
  try {
    report('root lockfile', { blocking: ['a@1.0.0: GHSA-x'], preexisting: ['b@2.0.0: GHSA-y'] },
      { log: (line) => lines.push(line), baselineName: 'the live release (a5f91bc5f)' });
  } finally {
    if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = previous;
  }
  assert.deepEqual(lines, [
    '::error title=Security gate: root lockfile::a@1.0.0: GHSA-x',
    '::warning title=Already shipped: root lockfile::b@2.0.0: GHSA-y (already in the live release (a5f91bc5f); not introduced by this change)',
  ]);
  const text = fs.readFileSync(summary, 'utf8');
  assert.match(text, /\*\*Blocking: introduced by this change\*\*\n\n- a@1\.0\.0: GHSA-x/);
  assert.match(text, /\*\*Already shipped in the live release \(a5f91bc5f\): reported, not blocking\*\*\n\n- b@2\.0\.0: GHSA-y/);
});

test('the baseline lockfile is read at the baseline commit; one that cannot be read is no baseline', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-baseline-'));
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q');
  fs.mkdirSync(path.join(repo, 'frontend'));
  fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify(LOCK));
  fs.writeFileSync(path.join(repo, 'frontend', 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/react': { version: '19.2.0' } } }));
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const sha = git('rev-parse', 'HEAD').stdout.trim();
  assert.ok(baselineLock(repo, sha, '.').has('decode-uri-component@0.2.2'));
  assert.deepEqual([...baselineLock(repo, sha, 'frontend')], ['react@19.2.0']);
  assert.equal(baselineLock(repo, sha, 'src/templates/node-app'), null, 'no lockfile there at that commit');
  assert.equal(baselineLock(repo, 'f'.repeat(40), '.'), null, 'a commit the clone does not have');
  assert.equal(baselineLock(repo, '', '.'), null);
});

// The values.release.yaml the release job packages, as the live chart held it.
const VALUES = [
  '# Generated by .github/workflows/build-kubernetes-images.yml.',
  'release:',
  '  sourceRevision: "a5f91bc5ff8ebc2c255754663d48e62b699bcbea"',
  'platform:',
  '  image:',
  '    repository: ghcr.io/usernode-labs/social-vibecoding-platform',
  `    digest: sha256:${'f'.repeat(64)}`,
  '  workerImage:',
  '    repository: ghcr.io/usernode-labs/social-vibecoding-worker',
  `    digest: sha256:${'7'.repeat(64)}`,
  '  captureImage:',
  '    repository: ghcr.io/usernode-labs/social-vibecoding-capture',
  `    digest: sha256:${'4'.repeat(64)}`,
  '',
].join('\n');

test('the release baseline follows the promoted chart digest and is unavailable when the tag cannot be read', async () => {
  const live = {
    revision: 'a5f91bc5ff8ebc2c255754663d48e62b699bcbea',
    platform: `sha256:${'f'.repeat(64)}`, worker: `sha256:${'7'.repeat(64)}`, capture: `sha256:${'4'.repeat(64)}`,
  };
  assert.deepEqual(parseReleaseValues(VALUES), live);
  assert.equal(parseReleaseValues(VALUES.replace(/ {2}captureImage:[\s\S]*$/, '')), null, 'a digest missing');
  assert.equal(parseReleaseValues(VALUES.replace(/sourceRevision: .*/, 'sourceRevision: "main"')), null);

  const calls = [];
  const digest = `sha256:${'d'.repeat(64)}`;
  const repository = 'usernode-labs/charts/social-vibecoding-platform';
  const connect = async (...args) => {
    assert.deepEqual(args, [repository], 'the public release lookup requests read access');
    return { manifest: async ref => {
      assert.equal(ref, 'release');
      return { digest };
    } };
  };
  const helm = (file, args) => {
    calls.push([file, ...args]);
    const dir = args[args.indexOf('--untardir') + 1];
    fs.mkdirSync(path.join(dir, 'social-vibecoding-platform'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'social-vibecoding-platform', 'values.release.yaml'), VALUES);
    return { status: 0 };
  };
  assert.deepEqual(await liveRelease('usernode-labs', { connect, run: helm }), live);
  assert.deepEqual(calls[0].slice(0, 4), ['helm', 'pull', `oci://ghcr.io/${repository}@${digest}`, '--untar']);
  assert.equal(await liveRelease('usernode-labs', { connect, run: () => ({ status: 1 }) }), null);

  const missing = async () => ({ manifest: async () => null });
  const unreadable = async () => ({ manifest: async () => { throw new Error('registry unavailable'); } });
  const invalid = async () => ({ manifest: async () => ({ digest: 'not-a-digest' }) });
  for (const resolve of [missing, unreadable, invalid]) {
    assert.equal(await liveRelease('usernode-labs', { connect: resolve, run: helm }), null);
  }
  assert.equal(calls.length, 1, 'a failed lookup must never try a numeric tag or version range');
});

test('release pacing reads the verified config of the promoted chart without pulling chart contents', async () => {
  const digest = `sha256:${'d'.repeat(64)}`;
  const configDigest = `sha256:${'e'.repeat(64)}`;
  const revision = 'a'.repeat(40);
  const version = '0.1.1550001';
  const lookup = config => ({
    connect: async repository => ({
      manifest: async ref => {
        assert.equal(repository, 'usernode-labs/charts/social-vibecoding-platform');
        assert.equal(ref, 'release');
        return { digest, configDigest, version };
      },
      config: async ref => {
        assert.equal(ref, configDigest);
        return config;
      },
    }),
  });
  const config = { appVersion: revision, version, name: 'social-vibecoding-platform' };
  assert.deepEqual(await liveReleaseMetadata('usernode-labs', lookup(config)), { revision, version, digest });
  for (const corrupt of [{ version: '0.1.1550002' }, { appVersion: 'main' }, { name: 'other' }]) {
    assert.equal(await liveReleaseMetadata('usernode-labs', lookup({ ...config, ...corrupt })), null);
  }
});

test('PR findings block against the exact base; post-merge findings are advisory', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows/build-kubernetes-images.yml'), 'utf8'));
  const pr = YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows/kubernetes-pr-checks.yml'), 'utf8'));
  const lockfiles = pr.jobs['security-lockfiles'];
  const baseline = lockfiles.steps.find((step) => step.name === 'Fetch the baseline commit');
  assert.equal(baseline.env.BASE_SHA, '${{ github.event.pull_request.base.sha }}');
  assert.match(baseline.run, /git fetch --no-tags --depth=1 origin "\$revision"/);
  const auditStep = lockfiles.steps.find((s) => s.run === 'node scripts/security-audit.js');
  assert.deepEqual(auditStep.env, {
    SECURITY_BASELINE_REVISION: '${{ steps.baseline.outputs.revision }}',
    SECURITY_BASELINE_NAME: '${{ steps.baseline.outputs.name }}',
  });
  // PR images use the exact PR base, including standalone and starter.
  const prScan = pr.jobs['security-images'].steps.find((step) => step.name === 'Build and scan the finished image');
  assert.equal(prScan.env.SECURITY_BASELINE_REVISION, '${{ github.event.pull_request.base.sha }}');
  assert.equal(prScan.env.SECURITY_SCAN_PLATFORM, 'linux/amd64');
  assert.equal(prScan.env.SECURITY_AUDIT_ONLY, undefined, 'PRs retain the blocking scanner default');
  assert.equal(prScan.env.LIVE_WORKER_DIGEST, '${{ steps.live.outputs.worker }}');
  assert.equal(prScan.env.CLAUDE_CODE_VERSION, '${{ steps.claude.outputs.version }}');
  assert.match(prScan.run, /--build-arg "CLAUDE_CODE_VERSION=\$\{CLAUDE_CODE_VERSION:\?/);
  assert.match(prScan.run, /--cache-from "type=registry,ref=ghcr\.io\/.*social-vibecoding-worker@\$LIVE_WORKER_DIGEST"/);
  assert.doesNotMatch(prScan.run, /type=gha|--cache-to/,
    'PRs can import layers from the promoted image and publish no cache');
  assert.match(prScan.run, /sh scripts\/check-pr-worker-image\.sh "\$out"/);
  const workerScan = fs.readFileSync(path.join(ROOT, 'scripts/check-pr-worker-image.sh'), 'utf8');
  assert.match(workerScan, /--output "type=oci,tar=false,dest=\$layout,name=security-worker"/);
  assert.match(workerScan, /wait "\$db_pid"[\s\S]*sh scripts\/check-image-security\.sh/);
  assert.equal(pr.jobs['security-images'].steps.some((s) => s.uses?.startsWith('actions/cache')), false,
    'PR-written inventories cannot be persisted then reused by a later revision');
  const releaseScan = workflow.jobs.build.steps.find((step) => step.name === 'Verify runtime and scan the exact image SBOM');
  assert.equal(releaseScan.env.SECURITY_AUDIT_ONLY, '1');
  assert.equal(releaseScan.env.LIVE_DIGEST, '${{ steps.live.outputs[matrix.component] }}');
  assert.match(releaseScan.run, /\[ -n "\$LIVE_DIGEST" \] && \[ "\$\{IMAGE##\*@\}" = "\$LIVE_DIGEST" \]/);
  assert.match(releaseScan.run, /sh scripts\/check-published-image\.sh "\$IMAGE" "\$REPORT" "\$\{\{ matrix\.component \}\}"/);
  // Releases retain the immutable released-image comparison.
  const names = workflow.jobs.build.steps.map((s) => s.name || s.uses);
  assert.ok(names.indexOf('Read the live release') > names.indexOf('azure/setup-helm@v4'));
  for (const name of ['azure/setup-helm@v4', 'Read the live release']) {
    assert.equal(workflow.jobs.build.steps[names.indexOf(name)].if, "matrix.component == 'worker' || matrix.component == 'capture'");
  }
  assert.equal(releaseScan.if, undefined, 'platform and Wasm must still run the scan with an empty live digest');
  // The image check passes the baseline SBOM to the findings, and only when read.
  const check = fs.readFileSync(path.join(ROOT, 'scripts/check-image-security.sh'), 'utf8');
  assert.match(check, /docker buildx imagetools inspect "\$BASELINE_IMAGE" --format '\{\{json \.SBOM\}\}'/);
  assert.match(check, /node scripts\/security-findings\.js --assess "\$out" "\$component" "\$baseline"/);
  assert.match(check, /elif \[ -n "\$\{SECURITY_BASELINE_REVISION:-\}" \]/);
});

test('standalone PRs import only the Buildx layer cache from the main audit and scan their own image', () => {
  const pr = YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows/kubernetes-pr-checks.yml'), 'utf8'));
  const audit = YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows/security-audit.yml'), 'utf8'));
  const steps = pr.jobs['security-images'].steps;
  const find = steps.find((step) => step.id === 'standalone_cache');
  const scan = steps.find((step) => step.name === 'Build and scan the finished image');
  const publish = audit.jobs.scan.steps.find((step) => step.id === 'standalone_cache');
  assert.equal(audit.jobs.scan.if, "github.ref == 'refs/heads/main'");
  assert.match(publish.run, /--target buildx-tools[\s\S]*--cache-to "type=local,.*mode=min"/);
  assert.match(find.run, /actions\/workflows\/security-audit\.yml\/runs/);
  assert.match(find.run, /-f branch=main -f status=success/);
  assert.match(find.run, /\.head_repository\.full_name == \.repository\.full_name/);
  assert.match(find.run, /if gh run download "\$run_id"[\s\S]*&& \[ -s "\$cache\/index\.json" \]/);
  assert.equal(scan.env.STANDALONE_BUILDX_CACHE, '${{ steps.standalone_cache.outputs.path }}');
  assert.match(scan.run, /\[ "\$COMPONENT" = standalone \] && \[ -n "\$STANDALONE_BUILDX_CACHE" \]/);
  assert.match(scan.run, /--cache-from "type=local,src=\$STANDALONE_BUILDX_CACHE"/);
  assert.match(scan.run, /docker buildx build --load[\s\S]*sh scripts\/create-image-sbom\.sh[\s\S]*sh scripts\/check-image-security\.sh/);
});

test('only a digest already in the stable chart can skip the release scan', (t) => {
  const workflow = YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows/build-kubernetes-images.yml'), 'utf8'));
  const scan = workflow.jobs.build.steps.find((step) => step.name === 'Verify runtime and scan the exact image SBOM');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts', 'check-published-image.sh'), 'exit 9\n');
  const digest = 'sha256:' + 'a'.repeat(64);
  const image = 'ghcr.io/usernode-labs/social-vibecoding-worker@' + digest;
  const report = path.join(dir, 'report');
  const run = (live) => spawnSync('bash', ['-ec', scan.run.replace('${{ matrix.component }}', 'worker')], {
    cwd: dir,
    env: { ...process.env, LIVE_DIGEST: live, IMAGE: image, REPORT: report },
  });

  assert.equal(run(digest).status, 0);
  assert.equal(fs.readFileSync(path.join(report, 'image-reference.txt'), 'utf8').trim(), image);
  assert.equal(fs.existsSync(path.join(report, 'assessment.json')), false, 'reuse is not a clean scan verdict');
  assert.equal(run('sha256:' + 'b'.repeat(64)).status, 9);
  assert.equal(run('').status, 9);
});

// A fake `docker` that records each call and writes what the scan steps read:
// Trivy's reports into the mounted /output, an SBOM attestation, a saved tar.
function fakeDocker(dir) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
printf '%s\\n' "$*" >> "${path.join(dir, 'calls.log')}"
out=; prev=; report=
for a in "$@"; do
  case "$prev" in -v) case "$a" in *:/output) out="\${a%:/output}" ;; esac ;; --output) report="\${a#/output/}" ;; -o) [ "$a" = spdx-json ] || touch "$a" ;; esac
  prev="$a"
done
case "$*" in
  *"image inspect"*) echo "\${FAKE_IMAGE_ID:-sha256:${'e'.repeat(64)}}" ;;
  *"image load"*) cat >/dev/null ;;
  *"anchore/syft"*) cat "${path.join(dir, 'baseline.json')}" ;;
  *"imagetools inspect"*) cat "${path.join(dir, 'attestation.json')}" ;;
  *"--entrypoint node"*) input=$(cat); [ "\${FAKE_RUNTIME_FAILURE:-}" != 1 ] || exit 8
    case "$input" in *ms-playwright*) if [ -n "\${FAKE_BROWSERS:-}" ]; then cat "$FAKE_BROWSERS"; else echo '{}'; fi ;; *) echo '{}' ;; esac ;;
  "wait "*) echo "\${FAKE_DB_EXIT-0}" ;;
  *" image --download-db-only"*) [ "\${FAKE_DB_FAILURE:-}" != 1 ] || exit 7 ;;
  *" image --skip-db-update"*) [ "\${FAKE_IMAGE_SCAN_FAILURE:-}" != 1 ] || exit 9; cp "${path.join(dir, 'report.json')}" "$out/$report" ;;
  *" sbom "*) if [ "$report" = playwright-browser-advisories.json ]; then cp "$FAKE_BROWSER_ADVISORIES" "$out/$report"; else cp "${path.join(dir, 'report.json')}" "$out/$report"; fi ;;
esac
`, { mode: 0o755 });
  return bin;
}

test('the PR worker scans and probes the freshly built OCI image, and rejects an unexpected loaded digest', t => {
  if (spawnSync('jq', ['--version']).status !== 0) return t.skip('jq is required for OCI image checks');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-worker-image-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const layout = path.join(dir, 'layout');
  const blobs = path.join(layout, 'blobs', 'sha256');
  fs.mkdirSync(blobs, { recursive: true });
  const manifest = 'a'.repeat(64);
  const config = 'b'.repeat(64);
  fs.writeFileSync(path.join(layout, 'index.json'), JSON.stringify({ manifests: [{ digest: `sha256:${manifest}` }] }));
  fs.writeFileSync(path.join(blobs, manifest), JSON.stringify({ config: { digest: `sha256:${config}` } }));
  fs.writeFileSync(path.join(blobs, config), JSON.stringify({ os: 'linux', architecture: 'amd64' }));
  fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify({
    spdxVersion: 'SPDX-2.3', packages: [{ name: 'test-package', versionInfo: '1.0.0' }],
  }));
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({
    SchemaVersion: 2, Results: [{ Target: 'security-worker', Vulnerabilities: [] }],
  }));
  const bin = fakeDocker(dir);

  const run = (folder, inspectedDigest) => {
    const out = path.join(dir, folder);
    const result = spawnSync('sh', ['scripts/check-image-security.sh', 'security-worker', out,
      path.join(out, 'sbom.spdx.json'), 'worker', layout], {
      cwd: ROOT, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SECURITY_TRIVY_DB_READY: '1', FAKE_IMAGE_ID: inspectedDigest },
    });
    return { result, verdict: JSON.parse(fs.readFileSync(path.join(out, 'assessment.json'))) };
  };

  for (const id of [manifest, config]) {
    const { result, verdict } = run(id, `sha256:${id}`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(verdict.status, 'clean');
    assert.equal(verdict.image, `sha256:${id}`);
  }
  const calls = fs.readFileSync(path.join(dir, 'calls.log'), 'utf8');
  assert.match(calls, /syft:v1\.55\.0 oci-dir:\/image/);
  assert.match(calls, / image --skip-db-update.*--input \/image /);
  assert.match(calls, / sbom --skip-db-update/);
  assert.equal((calls.match(/--entrypoint node/g) || []).length, 6);
  assert.doesNotMatch(calls, /image save|--download-db-only/);

  const mismatched = run('unexpected', `sha256:${'e'.repeat(64)}`);
  assert.equal(mismatched.result.status, 1);
  assert.equal(mismatched.verdict.status, 'unavailable');
});

test('an image with the same digest as the live image is not pulled, saved or rescanned, and cannot block', () => {
  const live = 'ghcr.io/usernode-labs/social-vibecoding-worker@sha256:' + 'c'.repeat(64);
  const other = 'ghcr.io/usernode-labs/social-vibecoding-worker@sha256:' + 'd'.repeat(64);
  const sbom = { spdxVersion: 'SPDX-2.3', packages: [{ name: 'libssl3', versionInfo: '3.0.15-1~deb12u1' }] };
  // A fixable HIGH on a package the image ships: only the live image's own
  // SBOM makes it "already shipped".
  const report = { SchemaVersion: 2, Results: [{ Target: 'worker', Vulnerabilities: [
    { Severity: 'HIGH', PkgName: 'libssl3', InstalledVersion: '3.0.15-1~deb12u1', VulnerabilityID: 'CVE-2026-9', FixedVersion: '3.0.16-1~deb12u1' },
  ] }] };
  const run = (image, baselineImage, attestation) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-check-'));
    const out = path.join(dir, 'out');
    fs.writeFileSync(path.join(dir, 'sbom.spdx.json'), JSON.stringify(sbom));
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report));
    fs.writeFileSync(path.join(dir, 'attestation.json'), JSON.stringify(attestation));
    const res = spawnSync('sh', ['scripts/check-image-security.sh', image, out, path.join(dir, 'sbom.spdx.json'), 'worker'], {
      cwd: ROOT, encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeDocker(dir)}:${process.env.PATH}`, BASELINE_IMAGE: baselineImage, GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') },
    });
    return { res, dir, out, calls: fs.readFileSync(path.join(dir, 'calls.log'), 'utf8') };
  };

  // The live image, reused: no probe, no save, no second SBOM read; it passes.
  const same = run(live, live, {});
  assert.equal(same.res.status, 0, same.res.stderr);
  assert.doesNotMatch(same.calls, /--entrypoint node/, 'not run for the runtime probes');
  assert.doesNotMatch(same.calls, /image save/, 'not saved to a tar');
  assert.doesNotMatch(same.calls, /imagetools inspect/, 'its own SBOM is the live SBOM');
  assert.match(same.calls, / sbom --skip-db-update/, 'the SBOM scan still runs');
  assert.match(same.res.stdout, /::notice title=worker image is the live image::Same digest as the live image \(sha256:c{64}\)/);
  assert.match(same.res.stdout, /::warning title=Already shipped: worker image::worker: libssl3@3\.0\.15-1~deb12u1: CVE-2026-9/);
  assert.ok(fs.existsSync(path.join(same.out, 'live-image.txt')));
  assert.match(fs.readFileSync(path.join(same.dir, 'summary.md'), 'utf8'), /### worker image\n\nSame digest as the live image/);

  // A different image keeps every check, against the live image's attestation.
  const changed = run(other, live, { SPDX: sbom });
  assert.equal(changed.res.status, 0, changed.res.stderr);
  assert.equal((changed.calls.match(/--entrypoint node/g) || []).length, 3, 'every runtime probe, the Playwright browsers\' included');
  assert.match(changed.calls, /image save -o/);
  assert.match(changed.calls, /imagetools inspect ghcr\.io\/usernode-labs\/social-vibecoding-worker@sha256:c{64}/);
  assert.match(changed.calls, / image --skip-db-update/, 'the full-image scan');
  assert.ok(!fs.existsSync(path.join(changed.out, 'live-image.txt')));

  // A different image with no readable live SBOM blocks on the finding.
  const strict = run(other, live, {});
  assert.equal(strict.res.status, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(strict.out, 'assessment.json'))).status, 'unavailable');
  assert.match(strict.res.stderr, /Security assessment unavailable/);
  assert.doesNotMatch(strict.res.stdout, /Security gate: worker image/, 'failed comparison does not invent a regression');
});

test('unchanged vulnerable Buildx warns; an introduced version blocks; audits retain unfixable and accepted findings', () => {
  const scan = { SchemaVersion: 2, Results: [{ Target: 'buildx', Vulnerabilities: [
    { Severity: 'HIGH', PkgName: 'golang.org/x/net', InstalledVersion: 'v0.59.0', VulnerabilityID: 'CVE-2026-78661', FixedVersion: '0.62.0' },
    { Severity: 'CRITICAL', PkgName: 'unfixable', InstalledVersion: '1', VulnerabilityID: 'CVE-2026-12345' },
    { Severity: 'HIGH', PkgName: 'zod', InstalledVersion: '3.25.76', VulnerabilityID: 'CVE-2023-54404', FixedVersion: '4.0.0' },
  ] }] };
  const unchanged = imageAssessment([scan], { component: 'standalone', baseline: new Set(['golang.org/x/net@v0.59.0']), now: NOW });
  assert.equal(unchanged.status, 'existing_findings');
  assert.equal(unchanged.blocking.length, 0);
  assert.equal(unchanged.preexisting.length, 1);
  const changed = imageAssessment([scan], { component: 'standalone', baseline: new Set(['golang.org/x/net@v0.58.0']), now: NOW });
  assert.equal(changed.status, 'regression');
  assert.equal(changed.blocking.length, 1);
  const full = imageAssessment([scan, scan], { component: 'standalone', audit: true, now: NOW });
  assert.equal(full.findings.length, 3, 'deduplicate SBOM/full-image matches but retain all risk categories');
  assert.equal(full.blocking.length, 0);
  assert.equal(full.findings.find((f) => f.id === 'CVE-2023-54404').acceptedUntil, '2026-11-22');
  const lower = JSON.parse(JSON.stringify(scan));
  lower.Results[0].Vulnerabilities[0].Severity = 'LOW';
  const merged = imageAssessment([scan, lower], { component: 'standalone', audit: true, now: NOW });
  assert.equal(merged.findings.find((f) => f.id === 'CVE-2026-78661').severity, 'HIGH', 'a second report cannot downgrade the alert');
  assert.throws(() => imageAssessment([{ SchemaVersion: 2, Results: [] }], { component: 'standalone' }), /invalid image scan/);
});

test('a release scan waits for the advisory database its job started fetching, and fails when that failed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-db-container-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ SchemaVersion: 2, Results: [{ Target: 'image' }] }));
  const sbom = path.join(dir, 'sbom.json');
  fs.writeFileSync(sbom, '{}');
  const calls = path.join(dir, 'calls.log');
  const run = (exit) => {
    const out = path.join(dir, `out-${exit}`);
    fs.rmSync(calls, { force: true });
    const result = spawnSync('sh', ['scripts/check-image-security.sh', 'fixture', out, sbom, 'platform'], {
      cwd: ROOT, encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeDocker(dir)}:${process.env.PATH}`, FAKE_DB_EXIT: exit,
        SECURITY_TRIVY_DB_CONTAINER: 'security-trivy-db', SECURITY_AUDIT_ONLY: '1' },
    });
    return { result, calls: fs.readFileSync(calls, 'utf8'), verdict: JSON.parse(fs.readFileSync(path.join(out, 'assessment.json'))) };
  };
  const fetched = run('0');
  assert.equal(fetched.result.status, 0, fetched.result.stderr);
  assert.equal(fetched.verdict.status, 'clean');
  assert.match(fetched.calls, /^wait security-trivy-db$/m);
  assert.doesNotMatch(fetched.calls, /--download-db-only/, 'fetched once, by the job');
  assert.ok(fetched.calls.indexOf('wait security-trivy-db') < fetched.calls.indexOf(' sbom --skip-db-update'), 'no scanner opens it before');
  for (const exit of ['1', '137', '']) {
    const failed = run(exit);
    assert.notEqual(failed.result.status, 0, `exit ${JSON.stringify(exit)}`);
    assert.equal(failed.verdict.status, 'unavailable');
    assert.doesNotMatch(failed.calls, / sbom --skip-db-update/, 'nothing is scanned without it');
  }
  const workflow = YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows/build-kubernetes-images.yml'), 'utf8'));
  const steps = workflow.jobs.build.steps;
  const start = steps.findIndex((s) => s.id === 'trivy');
  assert.equal(steps[start].if, "matrix.component == 'platform'");
  assert.match(steps[start].run, /docker run --detach --name security-trivy-db -v social-security-trivy-db:\/root\/\.cache\/trivy/);
  assert.ok(start < steps.findIndex((s) => s.id === 'image'), 'it overlaps the build');
  const scan = steps.find((s) => s.name === 'Verify runtime and scan the exact image SBOM');
  assert.equal(scan.env.SECURITY_TRIVY_DB_CONTAINER, '${{ steps.trivy.outputs.container }}');
  const prefetch = steps.findIndex((s) => s.id === 'scanner');
  assert.ok(prefetch >= 0 && prefetch < steps.findIndex((s) => s.uses?.startsWith('actions/checkout')));
  assert.equal(steps[prefetch].if, steps[start].if);
  assert.match(steps[prefetch].run, /docker pull "\$image".*&$/m);
  assert.ok(steps[start].run.includes('"${{ steps.scanner.outputs.image }}" image --download-db-only'));
  const trivy = /aquasec\/trivy:[\d.]+/.exec(steps[prefetch].run)[0];
  assert.ok(fs.readFileSync(path.join(ROOT, 'scripts/check-image-security.sh'), 'utf8').includes(`${trivy} image --download-db-only`),
    'the same scanner version as the scan');
});

test('a failed full-image scan invalidates an earlier clean assessment and cannot resolve an alert', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-partial-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'assessment.json'), JSON.stringify({ complete: true, status: 'clean' }));
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ SchemaVersion: 2, Results: [{ Target: 'image' }] }));
  const sbom = path.join(dir, 'sbom.json');
  fs.writeFileSync(sbom, '{}');
  const result = spawnSync('sh', ['scripts/check-image-security.sh', 'fixture', out, sbom, 'standalone'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, PATH: `${fakeDocker(dir)}:${process.env.PATH}`, FAKE_IMAGE_SCAN_FAILURE: '1', SECURITY_AUDIT_ONLY: '1' },
  });
  assert.equal(result.status, 9);
  const data = JSON.parse(fs.readFileSync(path.join(out, 'assessment.json')));
  assert.equal(data.complete, false);
  assert.equal(data.status, 'unavailable');
  assert.match(data.reason, /full-image scan/);
});

test('a failed database download cannot open the offline scanner or complete an assessment', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-db-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'out');
  const sbom = path.join(dir, 'sbom.json');
  fs.writeFileSync(sbom, '{}');
  const result = spawnSync('sh', ['scripts/check-image-security.sh', 'fixture', out, sbom, 'standalone'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, PATH: `${fakeDocker(dir)}:${process.env.PATH}`, FAKE_DB_FAILURE: '1', SECURITY_AUDIT_ONLY: '1' },
  });
  assert.equal(result.status, 7, result.stderr);
  const data = JSON.parse(fs.readFileSync(path.join(out, 'assessment.json')));
  assert.equal(data.complete, false);
  assert.equal(data.status, 'unavailable');
  assert.match(data.reason, /vulnerability database download/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'calls.log'), 'utf8'), /--skip-db-update/);
});

test('a clean candidate skips baseline builds; a potential finding generates a fresh exact-base inventory', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-lazy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reportFile = path.join(dir, 'report.json');
  fs.writeFileSync(reportFile, JSON.stringify({ SchemaVersion: 2, Results: [{ Target: 'buildx' }] }));
  const sbom = path.join(dir, 'sbom.json');
  fs.writeFileSync(sbom, '{}');
  const bin = fakeDocker(dir);
  const source = path.join(dir, 'base-source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'Dockerfile'), 'FROM scratch\n');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
printf '%s\\n' "$*" >> "${path.join(dir, 'git-calls.log')}"
if [ "$1" = archive ]; then tar -cf "$4" -C "${source}" .; fi
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SECURITY_BASELINE_REVISION: 'a'.repeat(40),
    SECURITY_SCAN_PLATFORM: 'linux/amd64', SECURITY_AUDIT_ONLY: '', GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') };
  const run = (folder) => spawnSync('sh', ['scripts/check-image-security.sh', 'fixture', path.join(dir, folder), sbom, 'standalone'], { cwd: ROOT, encoding: 'utf8', env });
  assert.equal(run('clean').status, 0);
  assert.equal(fs.existsSync(path.join(dir, 'git-calls.log')), false, 'no baseline is needed for a clean candidate');
  fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify({ spdxVersion: 'SPDX-2.3', packages: [{ name: 'golang.org/x/net', versionInfo: 'v0.59.0' }] }));
  fs.writeFileSync(reportFile, JSON.stringify({ SchemaVersion: 2, Results: [{ Target: 'buildx', Vulnerabilities: [
    { Severity: 'HIGH', PkgName: 'golang.org/x/net', InstalledVersion: 'v0.59.0', VulnerabilityID: 'CVE-2026-78661', FixedVersion: '0.62.0' },
  ] }] }));
  const result = run('finding');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /baseline.*built/);
  assert.match(fs.readFileSync(path.join(dir, 'git-calls.log'), 'utf8'), /archive.*aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'finding', 'assessment.json'))).status, 'existing_findings');
});

test('baseline generation pins the exact commit and architecture, validates output and reports timing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-base-build-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previousSummary = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = path.join(dir, 'summary.md');
  t.after(() => { if (previousSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = previousSummary; });
  const calls = [];
  const revision = 'b'.repeat(40);
  const inventory = { spdxVersion: 'SPDX-2.3', packages: [{ name: 'x', versionInfo: '1' }] };
  const run = (file, args) => {
    calls.push([file, args]);
    if (file === 'sh') fs.writeFileSync(args[2], JSON.stringify(inventory));
  };
  const opts = { component: 'standalone', revision, output: path.join(dir, 'out.json'), platform: 'linux/amd64', run };
  assert.ok(buildBaseline(opts).ms >= 0);
  assert.ok(calls.some(([file, args]) => file === 'git' && args[0] === 'archive' && args.at(-1) === revision));
  assert.ok(calls.some(([file, args]) => file === 'docker' && args.includes('--platform') && args.includes('linux/amd64')));
  assert.deepEqual(JSON.parse(fs.readFileSync(opts.output)), inventory);
  assert.throws(() => buildBaseline({ ...opts, revision: 'main' }), /Invalid baseline/);
  assert.throws(() => buildBaseline({ ...opts, platform: 'linux/386' }), /Invalid baseline/);
});

test('an unavailable lockfile baseline is an assessment failure rather than an invented dependency regression', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-lock-unavailable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(dir, 'audit.json'), JSON.stringify(audit('minio', 'node_modules/minio', 'high', 'GHSA-new')));
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\ncat "${path.join(dir, 'audit.json')}"\n`, { mode: 0o755 });
  const out = path.join(dir, 'reports');
  const result = spawnSync(process.execPath, ['scripts/security-audit.js'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`,
      SECURITY_BASELINE_REVISION: 'f'.repeat(40), SECURITY_REPORT_DIR: out },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Security assessment unavailable/);
  assert.doesNotMatch(result.stdout, /Security gate: root lockfile/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'root-gate.json'))).blocking, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'root-gate.json'))).status, 'unavailable');
});

test('post-merge lockfile findings warn without a baseline, but failed or malformed audits still fail', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-lock-advisory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const auditFile = path.join(dir, 'audit.json');
  fs.writeFileSync(auditFile, JSON.stringify(audit('minio', 'node_modules/minio', 'high', 'GHSA-new')));
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\ncat "${auditFile}"\nexit "\${FAKE_AUDIT_EXIT:-1}"\n`, { mode: 0o755 });
  const out = path.join(dir, 'reports');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SECURITY_AUDIT_ONLY: '1',
    SECURITY_BASELINE_REVISION: 'f'.repeat(40), SECURITY_REPORT_DIR: out, GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') };
  const run = (extra = {}) => spawnSync(process.execPath, ['scripts/security-audit.js'], { cwd: ROOT, encoding: 'utf8', env: { ...env, ...extra } });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /::warning title=Security finding: root lockfile::minio@.*: GHSA-new/);
  assert.doesNotMatch(result.stdout, /::error|Already shipped/);
  const assessment = JSON.parse(fs.readFileSync(path.join(out, 'root-gate.json')));
  assert.equal(assessment.mode, 'audit');
  assert.equal(assessment.status, 'findings');
  assert.deepEqual(assessment.blocking, []);
  assert.equal(assessment.advisory.length, 1);
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Security findings: advisory after merge/);
  assert.equal(run({ FAKE_AUDIT_EXIT: '2' }).status, 1, 'audit execution errors still fail');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'root-gate.json'))).status, 'unavailable');
  fs.writeFileSync(auditFile, '{}');
  assert.equal(run().status, 1, 'an invalid audit is not a clean or advisory verdict');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'root-gate.json'))).status, 'unavailable');
});

test('the same image finding blocks a PR and warns after merge while runtime and scanner failures still fail', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-image-advisory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  const scan = { SchemaVersion: 2, Results: [{ Target: 'worker', Vulnerabilities: [
    { Severity: 'HIGH', PkgName: 'stdlib', InstalledVersion: 'v1.23.12', VulnerabilityID: 'CVE-fixture', FixedVersion: '1.27.3' },
  ] }] };
  fs.writeFileSync(path.join(out, 'vulnerabilities.json'), JSON.stringify(scan));
  const env = { ...process.env, SECURITY_AUDIT_ONLY: '0', GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') };
  const strict = spawnSync(process.execPath, ['scripts/security-findings.js', '--assess', out, 'worker'], { cwd: ROOT, encoding: 'utf8', env });
  assert.equal(strict.status, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'assessment.json'))).status, 'regression');
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(scan));
  const sbom = path.join(dir, 'sbom.json');
  fs.writeFileSync(sbom, '{}');
  const bin = fakeDocker(dir);
  const run = (extra = {}) => spawnSync('sh', ['scripts/check-image-security.sh', 'fixture', out, sbom, 'worker'], {
    cwd: ROOT, encoding: 'utf8', env: { ...env, PATH: `${bin}:${process.env.PATH}`, SECURITY_AUDIT_ONLY: '1', ...extra },
  });
  const advisory = run();
  assert.equal(advisory.status, 0, advisory.stderr);
  assert.match(advisory.stdout, /::warning title=Security finding: worker image::stdlib@v1\.23\.12: CVE-fixture/);
  const assessment = JSON.parse(fs.readFileSync(path.join(out, 'assessment.json')));
  assert.equal(assessment.status, 'findings');
  assert.equal(assessment.complete, true);
  assert.deepEqual(assessment.blocking, []);
  assert.equal(assessment.findings[0].id, 'CVE-fixture');
  const calls = fs.readFileSync(path.join(dir, 'calls.log'), 'utf8');
  assert.match(calls, /--entrypoint node/);
  assert.match(calls, / image --skip-db-update/);
  assert.doesNotMatch(calls, /imagetools inspect|anchore\/syft/, 'post-merge audits do not need a baseline');
  assert.equal(run({ FAKE_RUNTIME_FAILURE: '1' }).status, 8);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'assessment.json'))).status, 'unavailable');
  assert.equal(run({ FAKE_IMAGE_SCAN_FAILURE: '1' }).status, 9);
  fs.writeFileSync(path.join(dir, 'report.json'), '{}');
  assert.equal(run().status, 1, 'invalid scan reports still fail');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'assessment.json'))).status, 'unavailable');
});

// A Chromium Playwright downloaded is in no distro database and no lockfile
// (Chromium 141 sat in the worker image for a year with no finding). The
// image check inventories it, matches it against the Chromium advisories in
// the same offline database, and gates it like any finding: by the
// Playwright that installed it, which the baseline's SBOM does list.
test('a Playwright browser in the image is found, gated by its Playwright, and never assessed blind', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-browsers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const live = 'ghcr.io/usernode-labs/social-vibecoding-worker@sha256:' + 'c'.repeat(64);
  const candidate = 'ghcr.io/usernode-labs/social-vibecoding-worker@sha256:' + 'd'.repeat(64);
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ SchemaVersion: 2, Results: [{ Target: 'worker' }] }));
  const sbom = path.join(dir, 'sbom.spdx.json');
  fs.writeFileSync(sbom, JSON.stringify({ spdxVersion: 'SPDX-2.3', packages: [{ name: 'playwright-core', versionInfo: '1.56.0' }] }));
  const browsers = path.join(dir, 'browsers.json');
  const inventory = (version) => fs.writeFileSync(browsers, JSON.stringify({ browsers: [
    { dir: '/home/node/.cache/ms-playwright/chromium-1194', kind: 'chromium', revision: '1194', version, installedBy: ['playwright-core@1.56.0'] },
  ] }));
  const advisories = path.join(dir, 'advisories.json');
  fs.writeFileSync(advisories, JSON.stringify({ SchemaVersion: 2, Results: [{ Target: 'query', Vulnerabilities: [
    { VulnerabilityID: 'CVE-2026-121076', Severity: 'HIGH', Description: 'Use after free in WebXR in Google Chrome prior to 157.0.8103.38 allowed a remote attacker to execute arbitrary code.' },
  ] }] }));
  const attestation = path.join(dir, 'attestation.json');
  const bin = fakeDocker(dir);
  const run = (out, extra = {}) => spawnSync('sh', ['scripts/check-image-security.sh', candidate, path.join(dir, out), sbom, 'worker'], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BASELINE_IMAGE: live, SECURITY_AUDIT_ONLY: '',
      FAKE_BROWSERS: browsers, FAKE_BROWSER_ADVISORIES: advisories, GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md'), ...extra },
  });
  const assessment = (out) => JSON.parse(fs.readFileSync(path.join(dir, out, 'assessment.json'), 'utf8'));

  // The audit lists it, under its own name, fixed in the Chrome release.
  inventory('141.0.7390.37');
  const audit = run('audit', { SECURITY_AUDIT_ONLY: '1' });
  assert.equal(audit.status, 0, audit.stderr);
  assert.deepEqual(assessment('audit').findings, [{ id: 'CVE-2026-121076', package: 'playwright-chromium',
    version: '141.0.7390.37', severity: 'HIGH', fixedVersion: '157.0.8103.38' }]);
  assert.match(fs.readFileSync(path.join(dir, 'calls.log'), 'utf8'), / sbom --skip-db-update[^\n]*playwright-browser-query\.cdx\.json/);

  // Shipped by the live image's Playwright: reported, not blocking.
  fs.writeFileSync(attestation, JSON.stringify({ SPDX: { spdxVersion: 'SPDX-2.3', packages: [{ name: 'playwright-core', versionInfo: '1.56.0' }] } }));
  const shipped = run('shipped');
  assert.equal(shipped.status, 0, shipped.stderr);
  assert.equal(assessment('shipped').status, 'existing_findings');
  // A Playwright the live image does not install introduces it: blocking.
  fs.writeFileSync(attestation, JSON.stringify({ SPDX: { spdxVersion: 'SPDX-2.3', packages: [{ name: 'playwright-core', versionInfo: '1.55.0' }] } }));
  const introduced = run('introduced');
  assert.equal(introduced.status, 1);
  assert.equal(assessment('introduced').status, 'regression');
  assert.match(introduced.stdout, /::error title=Security gate: worker image::[^\n]*playwright-chromium@141\.0\.7390\.37: CVE-2026-121076 \(fix 157\.0\.8103\.38\)/);

  // A browser whose version cannot be read is never assessed as clean.
  inventory(null);
  const blind = run('blind', { SECURITY_AUDIT_ONLY: '1' });
  assert.notEqual(blind.status, 0);
  assert.equal(assessment('blind').status, 'unavailable');
  assert.match(assessment('blind').reason, /Playwright browser scan failed/);
});
