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

const nodes = require('../src/nodes');
const wireguard = { autoProtocol: 'wireguard', inboundId: 'in' };
test('automatic WireGuard tests UDP, routes and reuses the peer', async t => {
  let created = true;
  t.mock.method(nodes, 'request', async () => ({ data: { ok: true, port: 54321, created } }));
  const res = await submit(wireguard);
  assert.equal(res.statusCode, 200);
  const [config, peer] = probe.testOutbound.mock.calls[0].arguments;
  assert.equal(peer, null);
  assert.equal(config.settings.peers[0].endpoint, '192.0.2.1:54321');
  assert.equal(config.settings.secretKey, db.data.nodes[0].wg.client.secret);
  assert.equal(res.body.outbound.wgPrivateKey, undefined);
  assert.equal(res.body.rule.outboundTag, db.data.outbounds[0].tag);
  created = false;
  await submit(wireguard);
  assert.equal(db.data.outbounds.length, 1);
  assert.equal(probe.testOutbound.mock.callCount(), 1);
});
for (const stage of ['probe', 'apply']) {
  test('WireGuard cleans up new listener on failed ' + stage, async t => {
    t.mock.method(nodes, 'request', async () => ({ data: { ok: true, port: 54321, created: true } }));
    const fail = stage === 'probe' ? probe.testOutbound : xray.apply;
    fail.mock.mockImplementationOnce(async () => ({ ok: false, error: 'failed' }));
    assert.equal((await submit(wireguard)).statusCode, 400);
    assert.equal(nodes.request.mock.calls[1].arguments[3].body.remove, true);
    assert.equal(db.data.outbounds.length, 0);
    assert.equal(db.data.routing[0].enable, true);
  });
}

test('legacy node upgrades and confirms running version before WireGuard retry', async t => {
  let attempts = 0;
  let upgraded = false;
  t.mock.method(nodes, 'request', async (_, method, path, opts) => {
    if (path === '/ping') return { data: { agent: upgraded ? '1.3.0' : '1.2.0' } };
    if (path === '/action/update-agent') {
      assert.ok(opts.body.agent);
      upgraded = true;
      return { data: { ok: true } };
    }
    attempts++;
    return { data: upgraded ? { ok: true, port: 54321, created: true } : { ok: false, error: 'unknown action' } };
  });
  const res = await submit(wireguard);
  assert.equal(res.statusCode, 200);
  assert.equal(attempts, 2);
  assert.deepEqual(nodes.request.mock.calls.map(c => c.arguments[2]),
    ['/action/wireguard', '/ping', '/action/update-agent', '/ping', '/action/wireguard']);
});

test('peer conflict preserves the live configuration without an agent restart', async t => {
  t.mock.method(nodes, 'request', async () => ({ data: { ok: false, error: 'A different WireGuard peer is already configured' } }));
  const res = await submit(wireguard);
  assert.match(res.body.error, /different WireGuard peer/);
  assert.equal(nodes.request.mock.callCount(), 1);
  assert.equal(xray.apply.mock.callCount(), 0);
  assert.equal(db.data.routing[0].enable, true);
});

test('lost upgrade response checks the live agent before uploading again', async t => {
  const node = db.data.nodes[0];
  node.id = 'lost-response';
  let uploads = 0;
  t.mock.method(nodes, 'request', async (_, method, path) => {
    if (path === '/ping') return { data: { agent: uploads ? '1.3.0' : '1.2.0' } };
    uploads++;
    throw new Error('connection closed');
  });
  assert.equal(await nodes.ensureAgent(node), null);
  assert.equal(uploads, 1);
});

test('managed VLESS uses only the selected transport and reuses matching settings', async t => {
  db.data.nodes[0].host = '127.0.0.1';
  const credential = require('crypto').randomUUID();
  t.mock.method(nodes, 'request', async () => ({ data: {
    ok: true, port: 34567, credential, path: '/' + 'a'.repeat(32)
  } }));
  const body = { inboundId: 'in', autoProtocol: 'vless', security: 'none', network: 'xhttp' };
  const res = await submit(body);
  assert.equal(res.statusCode, 200);
  assert.equal(db.data.outbounds[0].uuid, credential);
  assert.equal(probe.testOutbound.mock.calls[0].arguments[0].streamSettings.network, 'xhttp');
  assert.equal((await submit(body)).body.made, false);
  assert.equal(db.data.outbounds.length, 1);
});

test('managed listener rejects invalid combinations before contacting the node', async t => {
  t.mock.method(nodes, 'request', async () => { throw new Error(); });
  const combos = [['trojan', 'ws', 'none'], ['vmess', 'bad', 'tls'], ['vless','tcp','bad']];
  // current Xray refuses plain VLESS to a public address, so the node is never asked for one
  if (xray.outboundProblem({ protocol: 'vless', security: 'none', address: '192.0.2.1' })) combos.push(['vless', 'tcp', 'none']);
  for (const [autoProtocol, network, security] of combos) {
    assert.equal((await submit({ autoProtocol, network, security })).statusCode, 400);
  }
  assert.equal(nodes.request.mock.callCount(), 0);
});

test('managed TLS uses the generated certificate and rolls back on probe failure', async t => {
  const certificate = require('child_process').execFileSync('openssl', ['req', '-x509', '-newkey',
    'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', '/dev/null',
    '-subj', '/CN=nexv-node.internal'], {encoding:'utf8', stdio:['ignore','pipe','ignore']});
  const credential = require('crypto').randomUUID();
  t.mock.method(nodes, 'request', async () => ({ data: {
    ok: true, port: 34567, credential, path: '/' + 'b'.repeat(32), certificate, created: true
  } }));
  probe.testOutbound.mock.mockImplementationOnce(async () => ({ ok: false }));
  const res = await submit({ inboundId: 'in', autoProtocol: 'vless', security: 'tls', network: 'ws' });
  assert.equal(res.statusCode, 400);
  const tls = probe.testOutbound.mock.calls[0].arguments[0].streamSettings.tlsSettings;
  assert.equal(tls.disableSystemRoot, true);
  assert.equal(tls.certificates[0].usage, 'verify');
  assert.equal(nodes.request.mock.calls[1].arguments[3].body.remove, credential);
  assert.equal(db.data.routing[0].enable, true);
});

test('a saved WireGuard test cannot take over the live peer', async () => {
  const out = { id: 'wg', enable: true, protocol: 'wireguard', wgPrivateKey: 'test' };
  db.data.outbounds.push(out);
  const route = router.stack.find(s => s.route?.path === '/outbounds/test').route.stack.at(-1).handle;
  const res = { status(code) { this.code = code; return this; }, json() {} };
  await route({ body: { id: out.id } }, res);
  assert.equal(res.code, 400);
  assert.equal(probe.testOutbound.mock.callCount(), 0);
  assert.equal(xray.outboundConfig(out).settings.peers[0].keepAlive, 25);
});

test('tested exit wins over an older copy with a different transport', async () => {
  const request = { autoProtocol: 'shadowsocks', inboundId: 'in' };
  const existing = (await submit(request)).body.outbound;
  db.data.outbounds[0].network = 'ws';
  const saved = await submit(request);
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.body.made, true);
  assert.notEqual(saved.body.outbound.tag, existing.tag);
  const selected = db.data.outbounds.find(o => o.tag === saved.body.rule.outboundTag);
  const [config, , inbound] = probe.testOutbound.mock.calls.at(-1).arguments;
  assert.equal(inbound, db.data.inbounds[0]);
  assert.deepEqual(xray.outboundConfig(selected), config);
  assert.equal(selected.network, 'tcp');
});

test('a linked exit is checked again and failed verification leaves the previous route intact', async () => {
  await submit({ custom });
  const previous = structuredClone(db.data.routing);
  probe.testOutbound.mock.mockImplementationOnce(async () => ({ ok: false, error: 'unreachable' }));
  const saved = await submit({ inboundId: 'in' });
  assert.equal(saved.statusCode, 400);
  assert.equal(saved.body.error, 'unreachable');
  assert.equal(probe.testOutbound.mock.callCount(), 2);
  assert.equal(xray.apply.mock.callCount(), 1);
  assert.deepEqual(db.data.routing, previous);
});

test('disabled or mismatched links and disabled inbounds are never routed', async () => {
  const node = db.data.nodes[0];
  await submit({ custom });
  assert.equal(nodes.view(node).hasOutbound, true);
  db.data.outbounds[0].enable = false;
  assert.equal(nodes.view(node).hasOutbound, false);
  assert.equal((await submit({ inboundId: 'in' })).statusCode, 400);
  db.data.outbounds[0].enable = true;
  db.data.outbounds[0].address = '192.0.2.2';
  assert.equal(nodes.view(node).hasOutbound, false);
  assert.equal((await submit({ inboundId: 'in' })).statusCode, 400);
  db.data.inbounds[0].enable = false;
  assert.equal((await submit({ custom, inboundId: 'in' })).statusCode, 400);
  assert.equal(xray.apply.mock.callCount(), 1);
});

test('the chosen exit precedes a shared rule and preserves other inbounds and user rules', async () => {
  const shared = { inboundTag: 'other,entry', network: 'tcp,udp', outboundTag: 'direct', enable: true };
  db.data.routing.push(shared);
  const saved = await submit({ custom, inboundId: 'in' });
  assert.equal(saved.statusCode, 200);
  assert.equal(db.data.routing[1].user, 'one');
  assert.equal(db.data.routing[1].enable, true);
  assert.equal(db.data.routing[2].outboundTag, saved.body.outbound.tag);
  assert.equal(db.data.routing[3], shared);
  assert.equal(shared.enable, true);
  db.data.routing.unshift(db.data.routing.pop());
  await submit({ inboundId: 'in' });
  assert.equal(db.data.routing[0].outboundTag, saved.body.outbound.tag);
  assert.equal(db.data.routing[1], shared);
  assert.equal(db.data.routing.length, 4);
});

test('XHTTP links retain the selected mode and TLS server name in the probe', () => {
  const { localEntry } = require('../src/node-route');
  for (const protocol of ['vless', 'vmess', 'trojan']) {
    const inbound = { protocol, network: 'xhttp', xhttpMode: 'packet-up', wsPath: '/news',
      security: 'tls', certContent: 'test', keyContent: 'test', sni: 'localhost' };
    const { incoming, outgoing } = localEntry(inbound, 12345);
    assert.equal(outgoing.streamSettings.xhttpSettings.mode, 'packet-up');
    assert.equal(outgoing.streamSettings.xhttpSettings.path, '/news');
    assert.equal(outgoing.streamSettings.tlsSettings.serverName, 'localhost');
    assert.equal(incoming.listen, '127.0.0.1');
    assert.equal(localEntry({ ...inbound, externalProxy: [{ dest: 'example.org' }] }, 12345), null);
  }
});

test('HTTP proxy TLS uses HTTP/1.1 by default and respects explicit ALPN', () => {
  const params = { protocol: 'http', network: 'tcp', security: 'tls', address: 'localhost' };
  const alpn = options => xray.outboundStream({ ...params, ...options }).tlsSettings.alpn;
  assert.deepEqual(alpn({}), ['http/1.1']);
  assert.deepEqual(alpn({ alpn: ['h2'] }), ['h2']);
  assert.equal(alpn({ protocol: 'vless' }), undefined);
});

test('removed protocols are rejected before provisioning', async t => {
  t.mock.method(nodes, 'request', async () => { throw new Error(); });
  for (const autoProtocol of ['auto','vmess','trojan','http','socks']) {
    assert.equal((await submit({ autoProtocol, network: 'tcp', security: 'tls' })).statusCode, 400);
  }
  assert.equal(nodes.request.mock.callCount(), 0);
});

test('a global direct fallback cannot swallow the selected inbound', async () => {
  const fallback = { network: 'tcp,udp', outboundTag: 'direct', enable: true };
  db.data.routing = [fallback];
  const saved = await submit({ autoProtocol: 'shadowsocks', inboundId: 'in' });
  assert.equal(db.data.routing[0].outboundTag, saved.body.outbound.tag);
  assert.equal(db.data.routing[1], fallback);
});

test('saved Shadowsocks test catches a stopped inbound and probes the selected entry when live', async t => {
  await submit({ autoProtocol: 'shadowsocks', inboundId: 'in' });
  const entry = db.data.inbounds[0];
  const route = router.stack.find(s => s.route?.path === '/outbounds/test').route.stack.at(-1).handle;
  const req = { body: { id: db.data.outbounds[0].id } };
  const res = { json(value) { this.body = value; } };
  t.mock.method(probe, 'listenerReady', async () => false);
  await route(req, res);
  assert.equal(res.body.ok, false);
  probe.listenerReady.mock.mockImplementation(async () => true);
  await route(req, res);
  assert.equal(probe.testOutbound.mock.calls.at(-1).arguments[2], entry);
});

test('Routing updates and toggles respect order and roll back failed changes', async () => {
  await submit({ autoProtocol: 'shadowsocks' });
  const outboundTag = db.data.outbounds[0].tag;
  const fallback = { id: 'catch', network: 'tcp,udp', outboundTag: 'direct' };
  const filter = { id: 'policy', ip: '192.0.2.0/24', outboundTag: 'blocked' };
  db.data.routing = [filter, fallback, { id: 'move', inboundTag: 'entry', outboundTag, enable: false }];
  async function change(path, method, body) {
    const fn = router.stack.find(s => s.route?.path === path && s.route.methods[method]).route.stack.at(-1).handle;
    const res = { code: 200, status(v) { this.code = v; return this; }, json() {} };
    await fn({ params: { id: 'move' }, body }, res);
    return res.code;
  }
  const toggle = () => change('/routing/:id/toggle', 'post', {});
  xray.apply.mock.mockImplementationOnce(async () => ({ ok: false, error: 'failed' }));
  assert.equal(await toggle(), 400);
  assert.equal(db.data.routing[2].enable, false);
  assert.equal(await toggle(), 200);
  assert.deepEqual(db.data.routing.map(r => r.id), ['policy', 'move', 'catch']);
  assert.equal(await change('/routing/:id', 'put', { inboundTag: 'missing' }), 400);
  assert.equal(await change('/routing/reorder', 'post', { order: ['move','move','catch'] }), 400);
  assert.equal(db.data.routing[1].inboundTag, 'entry');
});

test('manual outbounds and Chain accept all supported protocols independently of Servers', async () => {
  async function call(path, body, method = 'post') {
    const handler = router.stack.find(s => s.route?.path === path && s.route.methods[method]).route.stack.at(-1).handle;
    const res = { code: 200, status(v) { this.code = v; return this; }, json(v) { this.body = v; } };
    await handler({ body }, res);
    return res;
  }
  const protocols = (await call('/protocols', {}, 'get')).body.outbound;
  assert.deepEqual(protocols, xray.OUTBOUND_PROTOCOLS);
  const cred = require('node:crypto').randomUUID();
  for (const protocol of protocols) {
    const draft = { protocol, address: '192.0.2.1', port: 443, tag: 'test-' + protocol,
      uuid: cred, username: 'test', password: cred, security: 'tls', network: 'tcp',
      wgPrivateKey: cred, wgPeerPublicKey: cred, wgPreSharedKey: cred };
    const text = JSON.stringify(xray.outboundConfig(draft));
    const parsed = await call('/outbounds/import', { text });
    assert.equal(parsed.code, 200, protocol);
    assert.equal(parsed.body.protocol, protocol);
    if (protocol === 'wireguard') assert.equal(parsed.body.wgPreSharedKey, cred);
    if (['socks', 'http'].includes(protocol)) assert.equal(parsed.body.username, 'test');
    const saved = await call('/outbounds', parsed.body);
    assert.equal(saved.code, 200, protocol);
    assert.equal(saved.body.protocol, protocol);
    if (protocol !== 'wireguard') assert.equal((await call('/outbounds/test', draft)).code, 200);
  }
  assert.equal((await call('/outbounds/import', { text: '{"protocol":"invalid"}' })).code, 400);
  assert.equal((await call('/outbounds', { protocol: 'invalid', tag: 'bad' })).code, 400);
  db.data.nodes[0].outboundTag = 'test-trojan';
  assert.equal((await submit({ inboundId: 'in' })).statusCode, 400);
  assert.equal((await submit({ custom: { ...custom, protocol: 'vmess' } })).statusCode, 400);
});
