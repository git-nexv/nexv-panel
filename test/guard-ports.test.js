'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.NEXV_DATA_DIR = require('node:fs').mkdtempSync('/tmp/nexv-guard-ports-');
const guard = require('../src/guard');
const db = require('../src/db');

test('port exceptions only skip meters for their own protocol', async () => {
  const before = guard.ruleset();
  assert.doesNotMatch(before, /dport/);
  const st = await guard.configure({ udpExceptions: '4000، 4001,4000', tcpExceptions: '8443' });
  assert.equal(st.udpExceptions, '4000, 4001');
  const rules = guard.ruleset();
  assert.match(rules, /tcp dport \{ 8443 \} accept/);
  assert.match(rules, /udp dport \{ 4000, 4001 \} accept/);
  assert.ok(rules.indexOf('banned_drop" drop') < rules.indexOf('tcp dport'));
  assert.ok(rules.indexOf('udp dport') < rules.indexOf('meter guard_conn4'));
  await guard.configure({ tcpExceptions: '', udpExceptions: '' });
  assert.equal(guard.ruleset(), before);
});

test('invalid input or reserved ports do not change saved settings', async () => {
  db.settings.panelPort = 2053;
  db.settings.subPort = 2096;
  db.data.server = { sshPort: 27222 };
  const before = guard.ruleset();
  for (const tcpExceptions of ['22','27222','2053','2096','0','65536','80; accept','1-65535',1234]) {
    await assert.rejects(guard.configure({ tcpExceptions, level: 'strict' }));
  }
  assert.equal(guard.ruleset(), before);
});

test('rejected nft transaction leaves the previous port list intact', async t => {
  const fs = require('node:fs');
  const previous = process.env.PATH;
  const dir = process.env.NEXV_DATA_DIR;
  fs.writeFileSync(dir + '/nft', '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  process.env.PATH = dir;
  guard.settings().enable = true;
  t.after(() => { process.env.PATH = previous; guard.settings().enable = false; });
  await assert.rejects(guard.configure({ udpExceptions: '9000' }), /nftables refused/);
  assert.doesNotMatch(guard.ruleset(), /udp dport/);
});
