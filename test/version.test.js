'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('manual version checks distinguish failures from a verified version', async t => {
  let response = 'invalid';
  t.mock.method(require('child_process'), 'execFile', (_, args, options, done) => {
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
