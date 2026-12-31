'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nexv-route-'));
process.env.NEXV_DATA_DIR = dir;
const router = require('../src/routes/api');
const db = require('../src/db');
const probe = require('../src/probe');
const xray = require('../src/xray');
const handle = router.stack.find(s => s.route?.path === '/nodes/:id/outbound').route.stack.at(-1).handle;
test.after(() => { db.saveNow(); fs.rmSync(dir, { recursive: true, force: true }); });

async function submit(body) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
  await handle({ body, params: { id: 'de' } }, res, e => { throw e; });
  return res;
}
const custom = { protocol: 'vless', network: 'xhttp', security: 'tls', port: 443,
  address: 'ignored.invalid', uuid: require('node:crypto').randomUUID(), wsPath: '/demo', sni: 'example.org' };
test.beforeEach(t => {
  Object.assign(db.data, {
    nodes: [{ id: 'de', name: 'DE', host: '192.0.2.1', ss: { port: 12345 } }],
    inbounds: [{ id: 'in', tag: 'entry' }],
    routing: [{ inboundTag: 'entry', outboundTag: 'direct', enable: true },
      { inboundTag: 'entry', user: 'one', outboundTag: 'direct', enable: true }],
    outbounds: []
  });
  t.mock.method(probe, 'testOutbound', async () => ({ ok: true }));
  t.mock.method(xray, 'apply', async () => ({ ok: true }));
});
test('custom stream targets selected host and only moves unconditional route', async () => {
  const res = await submit({ custom, inboundId: 'in' });
  assert.equal(res.statusCode, 200);
  const [config, peer] = probe.testOutbound.mock.calls[0].arguments;
  assert.equal(peer.address, '192.0.2.1');
  assert.equal(config.streamSettings.xhttpSettings.path, '/demo');
  assert.equal(config.streamSettings.security, 'tls');
  assert.equal(res.body.rule.outboundTag, res.body.outbound.tag);
  assert.deepEqual(db.data.routing.map(r => r.enable), [false, true, true]);
  db.data.routing[2].enable = false;
  await submit({ inboundId: 'in' });
  assert.equal(db.data.routing.length, 3);
  assert.equal(db.data.routing[2].enable, true);
});
test('invalid input or failed probe never applies changes', async () => {
  for (const change of [{protocol:'freedom'}, {port:0}, {uuid:''}, {security:'bad'}, {network:'bad'}]) {
    assert.equal((await submit({ custom: {...custom, ...change} })).statusCode, 400);
  }
  assert.equal(probe.testOutbound.mock.callCount(), 0);
  probe.testOutbound.mock.mockImplementation(async () => ({ ok: false }));
  assert.equal((await submit({ custom, inboundId: 'in' })).statusCode, 400);
  assert.equal(xray.apply.mock.callCount(), 0);
  assert.equal(db.data.outbounds.length, 0);
  assert.equal(db.data.routing[0].enable, true);
});
test('failed apply restores prior node and route', async () => {
  xray.apply.mock.mockImplementationOnce(async () => ({ ok: false, error: 'failed' }));
  assert.equal((await submit({ custom, inboundId:'in' })).statusCode, 400);
  assert.equal(db.data.routing[0].enable, true);
  assert.equal(db.data.outbounds.length, 0);
  assert.equal(db.data.nodes[0].outboundTag, undefined);
});
test('default still creates Shadowsocks without routing and custom preserves it', async () => {
  const first = await submit({});
  assert.equal(first.body.outbound.protocol, 'shadowsocks');
  assert.equal(first.body.rule, null);
  const second = await submit({custom});
  assert.notEqual(second.body.outbound.tag, first.body.outbound.tag);
  assert.equal(db.data.outbounds.length, 2);
});
