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
test('warn only after repeated absence, recover on IPv6 and ignore UDP and disabled ports', () => {
  let table = '';
  const check = require('../src/listenercheck')(file => file.endsWith('6') ? table : '');
  const events = [];
  const tick = () => check([{port:443}, {port:53,protocol:'wireguard'}, {port:80,enable:false}], m => events.push(m));
  tick();
  assert.equal(events.length, 0);
  tick(); tick();
  assert.equal(events.length, 1);
  assert.match(events[0], /: 443$/);
  table = '0: 00000000:01BB 00000000:0000 0A';
  tick(); tick();
  assert.equal(events.length, 2);
  assert.match(events[1], /restored/);
});
test('UFW status failure cannot trigger automatic writes', async () => {
  process.env.NEXV_FIREWALL = 'ufw';
  fail = 'status';
  calls.length = 0;
  assert.equal((await fw.sync(db)).ok, false);
  assert.deepEqual(calls, ['ufw status']);
});
