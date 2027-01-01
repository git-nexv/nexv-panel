'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
process.env.NEXV_DATA_DIR = fs.mkdtempSync('/tmp/nexv-export-');
const db = require('../src/db');
const api = require('../src/routes/api');
const xray = require('../src/xray');
const links = require('../src/links');
const { parseShareLink } = require('../src/parselink');
const key = n => crypto.randomBytes(n).toString('base64');
const base = { address: '127.0.0.1', port: 31231, network: 'tcp', security: 'none' };

test('WireGuard QR contains the client profile, never the server secret', async t => {
  t.mock.method(xray, 'apply', async () => ({ ok: true }));
  const i = { ...base, id: 'wg', protocol: 'wireguard', wgPrivateKey: key(32) };
  db.data.inbounds = [i];
  const a = await api.createClient(i, { email: 'a' });
  const b = await api.createClient(i, { email: 'b' });
  assert.notEqual(a.wgPublicKey, b.wgPublicKey);
  assert.notDeepEqual(a.wgAllowedIPs, b.wgAllowedIPs);
  const qr = api.stack.find(s => s.route?.path === '/clients/:id/qrcode').route.stack.at(-1).handle;
  let result;
  await qr({ params: { id: a.id }, query: {} }, { set() {}, json(v) { result = v; } });
  assert.match(result.dataUrl, /^data:image\/png/);
  assert.match(result.content, /Endpoint = 127\.0\.0\.1:31231/);
  assert.ok(result.content.includes(a.wgSecret));
  assert.ok(!result.content.includes(i.wgPrivateKey));
  const edit = api.stack.find(s => s.route?.path === "/clients/:id" && s.route.methods.put).route.stack.at(-1).handle;
  const request = { params: { id: a.id }, body: { comment: "edit" } };
  await edit(request, { json() {} });
  assert.equal(db.data.clients[0].wgSecret, a.wgSecret);
  xray.apply.mock.mockImplementation(async () => ({ ok: false, error: "rejected" }));
  await edit({ ...request, body: { comment: "rejected" } }, { status() { return this; }, json() {} });
  assert.equal(db.data.clients[0].comment, "edit");
});

test('one client exports matching credentials for classic and both SS2022 key sizes', async t => {
  t.mock.method(xray, 'apply', async () => ({ ok: true }));
  const list = ['aes-128-gcm', '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm'].map((method, n) =>
    ({ ...base, id: method, tag: method, port: base.port + n, protocol: 'shadowsocks', method, password: key(n === 2 ? 32 : 16) }));
  db.data.inbounds = list;
  const c = await api.createClient(list[0], { email: 'mixed', inboundIds: list.map(i => i.id) });
  const cfg = xray.buildConfig();
  for (const i of list) {
    const parsed = parseShareLink(links.buildLink(i, c));
    const pass = cfg.inbounds.find(e => e.tag === i.tag).settings.clients[0].password;
    assert.equal(parsed.password, i === list[0] ? c.password : i.password + ':' + pass);
    if (i !== list[0]) assert.equal(Buffer.from(pass, 'base64').length, i === list[1] ? 16 : 32);
  }
});

test('WireGuard phones resolve names even when their profile names no DNS', async t => {
  t.mock.method(xray, 'apply', async () => ({ ok: true }));
  const i = { ...base, id: 'wg2', tag: 'wg2', protocol: 'wireguard', wgPrivateKey: key(32) };
  db.data.inbounds = [i];
  const a = await api.createClient(i, { email: 'dns' });
  const qr = api.stack.find(s => s.route?.path === '/clients/:id/qrcode').route.stack.at(-1).handle;
  let result;
  await qr({ params: { id: a.id }, query: {} }, { set() {}, json(v) { result = v; } });
  assert.match(result.content, /^DNS = 1\.1\.1\.1, 8\.8\.8\.8$/m);
  const cfg = xray.buildConfig();
  const rules = cfg.routing.rules;
  const dns = rules.findIndex(r => r.outboundTag === 'wg-dns');
  assert.deepEqual(rules[dns].inboundTag, ['wg2']);
  assert.ok(dns < rules.findIndex(r => r.outboundTag === 'blocked' && r.ip), 'answered before private ranges are dropped');
  assert.ok(cfg.outbounds.some(o => o.tag === 'wg-dns' && o.protocol === 'dns'));
  db.data.inbounds = [{ ...base, id: 'v', tag: 'v', protocol: 'vless' }];
  assert.ok(!xray.buildConfig().outbounds.some(o => o.tag === 'wg-dns'));
});
