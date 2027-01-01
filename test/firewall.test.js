'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');
const calls = [];
let fail;
const original = cp.execFile;
cp.execFile = (cmd, args, opts, cb) => {
  calls.push([cmd, ...args].join(' '));
  const bad = !args.includes('--permanent') && args.includes(fail);
  cb(bad ? Error('refused') : null, cmd === 'ufw' ? 'Status: inactive' : '', bad ? 'refused' : '');
};
const fw = require('../src/firewall');
cp.execFile = original;
process.env.NEXV_SYSTEMD_DIR = __dirname;
delete process.env.NEXV_FIREWALL;
delete process.env.NEXV_FIREWALL_TOOL;
const db = { data: { settings: { panelPort: 8443 }, inbounds: [{ port: 8443 }] } };
test('active firewalld wins over installed inactive ufw, preserves other live rules', async () => {
  assert.equal(await fw.tool(), 'firewalld');
  assert.equal((await fw.sync(db)).ok, true);
  assert.equal((await fw.deny(8443, 'tcp')).ok, true);
  for (const op of ['add', 'remove']) {
    for (const flag of ['', '--permanent ']) assert.ok(calls.includes(`firewall-cmd ${flag}--${op}-port=8443/tcp`));
  }
  assert.ok(!calls.some(c => c.includes('--reload')));
});
test('live failure is reported and failed listing causes no writes', async () => {
  fail = '--add-port=8443/tcp';
  assert.match((await fw.sync(db)).failed[0].reason, /runtime: refused/);
  fail = '--list-ports';
  calls.length = 0;
  assert.equal((await fw.sync(db)).ok, false);
  assert.ok(!calls.some(c => c.includes('--add-port')));
});
test('UFW status failure cannot trigger automatic writes', async () => {
  process.env.NEXV_FIREWALL = 'ufw';
  fail = 'status';
  calls.length = 0;
  assert.equal((await fw.sync(db)).ok, false);
  assert.deepEqual(calls, ['ufw status']);
});

test('installers and tunnel scripts never reload the whole firewall', () => {
  for (const file of ['install.sh', 'scripts/nexv', 'scripts/node-agent.py', 'scripts/node-install.sh', 'src/tunnel.js']) {
    const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(source, /firewall-cmd[^\n]*--reload/, file);
  }
});
