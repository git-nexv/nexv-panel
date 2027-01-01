'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
process.env.NEXV_DATA_DIR = fs.mkdtempSync('/tmp/nexv-switch-');
const db = require('../src/db');
const api = require('../src/routes/api');
const xray = require('../src/xray');
const firewall = require('../src/firewall');

async function request(method, path, body) {
  const route = api.stack.find(s => s.route?.path === path && s.route.methods[method]).route;
  let result;
  await route.stack.at(-1).handle({ params: { id: 'a' }, body }, {
    status() { return this; }, json(value) { result = value; }
  });
  return result;
}

test('switch an existing inbound and attach existing clients', async t => {
  t.mock.method(firewall, 'sync', async () => null);
  t.mock.method(xray, 'apply', async () => {
    const cfg = xray.buildConfig();
    if (process.env.NEXV_XRAY_BIN) {
      const file = process.env.NEXV_DATA_DIR + '/test.json';
      fs.writeFileSync(file, JSON.stringify(cfg));
      const run = spawnSync(process.env.NEXV_XRAY_BIN, ['run', '-test', '-c', file], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.stdout + run.stderr);
    }
    return { ok: true };
  });
  db.data.inbounds = [{ id: 'a', tag: 'sample', protocol: 'vless', port: 31001 }];
  db.data.clients = ['one','two'].map((id,index) => ({ id, email: id, uuid: require('crypto').randomUUID(),
    password: 'original-' + id, inboundId: index ? 'other' : 'a' }));
  const edit = body => request('put', '/inbounds/:id', body);
  for (const protocol of ['shadowsocks','wireguard','trojan','vmess','socks','http','dokodemo-door','mtproto','vless']) {
    const value = await edit({ protocol, targetPort: 80 });
    assert.equal(value.protocol, protocol, value.error);
    if (protocol === 'shadowsocks') {
      assert.equal((await request('post','/inbounds/:id/attach',{ all: true })).moved, 1);
      for (const method of ['2022-blake3-aes-256-gcm','aes-128-gcm','aes-256-gcm','chacha20-ietf-poly1305']) {
        const out = await edit({ method });
        assert.equal(out.method, method, out.error);
      }
    }
    if (protocol === 'wireguard') {
      assert.equal(new Set(db.data.clients.map(c => c.wgAllowedIPs[0])).size, 2);
    }
  }
  assert.equal(db.data.clients[0].password, 'original-one');
  assert.match((await edit({ protocol: 'shadowsocks', method: '2022-blake3-aes-256-gcm', password: 'invalid' })).error, /Invalid Shadowsocks/);
  const saved = structuredClone(db.data.clients);
  xray.apply.mock.mockImplementation(async () => ({ ok: false, error: 'rejected' }));
  assert.equal((await edit({ protocol: 'wireguard' })).error, 'rejected');
  assert.deepEqual(db.data.clients, saved);
  assert.equal(db.data.inbounds[0].protocol, 'vless');
});
