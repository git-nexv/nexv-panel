'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('manual version checks distinguish failures from a verified version', async t => {
  let response = 'invalid';
  t.mock.method(require('child_process'), 'execFile', (_, args, options, done) => {
    if (args.at(-1).startsWith('https://api.github.com/')) return done(new Error('offline'));
    assert.match(args.at(-1), /package\.json\?check=\d+$/);
    done(response === null ? new Error('offline') : null, response);
  });
  const version = require('../src/version');
  assert.equal((await version.check(true)).checkFailed, true);
  response = JSON.stringify({ version: '999.0.0' });
  const success = await version.check(true);
  assert.equal(success.checkFailed, false);
  assert.equal(success.updateAvailable, true);
  response = null;
  assert.deepEqual(await version.check(true), { ...success, checkFailed: true });
  response = JSON.stringify({ version: version.current });
  const recovered = await version.check(true);
  assert.equal(recovered.checkFailed, false);
  assert.equal(recovered.updateAvailable, false);
});

test('background checks use the same branch through GitHub API if raw is stale', async t => {
  const version = require('../src/version');
  const calls = [];
  t.mock.method(require('child_process'), 'execFile', (_, args, options, done) => {
    calls.push(args.at(-1));
    if (calls.length === 1) return done(null, JSON.stringify({ version: version.current }));
    assert.ok(args.includes('Accept: application/vnd.github.raw+json'));
    done(null, '{"version":"999.0.1"}');
  });
  await version.refresh();
  assert.match(calls[0], /package\.json\?check=\d+$/);
  assert.match(calls[1], /api\.github\.com\/repos\/git-nexv\/nexv-panel\/contents\/package\.json\?ref=main&check=/);
  assert.equal(version.peek().updateAvailable, true);
  assert.equal(version.peek().checkFailed, false);
});
