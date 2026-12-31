'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const cp = require('node:child_process');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nexv-ssh-'));
process.env.NEXV_DATA_DIR = dir;
process.env.NEXV_SSHD_CONFIG = path.join(dir, 'sshd_config');
fs.writeFileSync(process.env.NEXV_SSHD_CONFIG, 'Port 22');
const db = require('../src/db');
const telegram = require('../src/telegram');
const firewall = require('../src/firewall');
const calls = [];
const original = cp.execFile;
cp.execFile = (cmd, args, opts, callback) => {
  calls.push(path.basename(cmd));
  queueMicrotask(() => callback(null, 'port 22', ''));
  return { stdin: { on() {}, end() {} } };
};
const pw = require('../src/rootpw');
const ssh = require('../src/sshlogin');
cp.execFile = original;
test.after(() => { db.saveNow(); fs.rmSync(dir, {recursive:true,force:true}); });
test.beforeEach(t => {
  calls.length = 0;
  db.data.server = { user:'admin', managedUser:true, hourlyDefaults:true, rotatePort:true,
    sshPort:22, notifyBot:true, autoRotate:true, setAt:1, password:'old' };
  t.mock.method(process, 'getuid', () => 0);
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', file => String(file).endsWith('/chpasswd') || exists(file));
  t.mock.method(telegram, 'adminChat', () => '123');
  t.mock.method(telegram, 'call', async () => { throw Error('offline'); });
  t.mock.method(ssh, 'randomPort', async () => 51234);
});
test('failed notification or wrong receipt prevents all login changes', async () => {
  for (const response of [null, {message_id:1,chat:{id:456,type:'private'}}]) {
    if (response) telegram.call.mock.mockImplementation(async () => response);
    await assert.rejects(pw.rotateIfDue(), /postponed/);
    assert.equal(db.data.server.password, 'old');
    assert.equal(db.data.server.setAt, 1);
  }
  assert.deepEqual(calls, ['sshd','sshd']);
});
test('deliver first, keep managed user and persist password before moving port', async t => {
  let message;
  telegram.call.mock.mockImplementation(async (_, body) => {
    message = body.text;
    assert.ok(!calls.includes('chpasswd'));
    return {message_id:1,chat:{type:'private',id:123}};
  });
  t.mock.method(ssh, 'setPort', async port => {
    assert.equal(port, 51234);
    assert.ok(message.includes(db.data.server.password));
    assert.ok(message.includes('51234'));
    assert.equal(db.data.server.user,'admin');
  });
  assert.ok((await pw.rotateIfDue()).rotated);
  assert.equal(ssh.setPort.mock.callCount(),1);
  assert.deepEqual(calls,['sshd','chpasswd']);
});
test('a rejected firewall change leaves SSH untouched', async t => {
  t.mock.method(firewall,'allow',async () => ({ok:false,reason:'denied'}));
  await assert.rejects(ssh.setPort(51234), /denied/);
  assert.equal(fs.readFileSync(process.env.NEXV_SSHD_CONFIG,'utf8'),'Port 22');
  assert.deepEqual(calls,['sshd']);
});
test('a recovery marker pauses automatic changes without disabling the schedule', async t => {
  const marker = path.join(dir, 'pause-ssh-rotation');
  fs.writeFileSync(marker, '');
  t.after(() => fs.unlinkSync(marker));
  assert.equal((await pw.rotateIfDue()).rotated, false);
  assert.equal(telegram.call.mock.callCount(), 0);
  assert.equal(db.data.server.autoRotate, true);
  assert.deepEqual(calls, []);
});
