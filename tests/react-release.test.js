'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildReactAssets } = require('../src/framework2/react-release');
const kubernetes = require('../src/services/kubernetes');
const projectSource = require('../src/services/project-source');

test('a failed React release reports both the Job reason and sanitized pod output', async (t) => {
  const url = 'https://source.example.test/project.git';
  const token = 'synthetic-source-grant';
  t.mock.method(projectSource, 'workloadRead', () => ({ url, token }));
  const failure = new Error('synthetic private runner argv');
  t.mock.method(kubernetes, 'runUnitSuiteJob', async () => { throw failure; });

  const reason = 'BackoffLimitExceeded: Error';
  const diagnostic = 'Do not commit node_modules';
  const prefix = 'React frontend build failed. ';
  const run = (stderr, stdout) => {
    Object.assign(failure, { stderr, stdout });
    return buildReactAssets({ workerRuntime: 'kubernetes' },
      { id: 42, repo_url: 'https://github.com/example/project' }, 'a'.repeat(40));
  };

  await assert.rejects(run(reason, Buffer.from([url, token, 'HOMEROOM_ASSET_CHUNK YWJj', diagnostic].join('\n'))), {
    message: prefix + reason + '\n[project repository]\n[redacted]\n\n' + diagnostic,
  });
  await assert.rejects(run('x'.repeat(4000) + reason, 'y'.repeat(4000) + diagnostic), (err) => {
    assert.equal(err.message.length, prefix.length + 3000);
    assert.ok(err.message.includes(reason + '\n'));
    assert.ok(err.message.endsWith(diagnostic));
    return true;
  });
  await assert.rejects(run(' ', diagnostic), { message: prefix + diagnostic });
  await assert.rejects(run(reason, ''), { message: prefix + reason });
  await assert.rejects(run('', 'HOMEROOM_ASSET_CHUNK YWJj'), { message: prefix + 'The build worker did not complete.' });
});
