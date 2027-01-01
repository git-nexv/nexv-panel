'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
process.env.NEXV_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-tunnel-'));
const db = require('../src/db');
const xray = require('../src/xray');
const tunnel = require('../src/tunnel');

const XRAY = process.env.NEXV_XRAY_BIN;
const haveXray = !!(XRAY && fs.existsSync(XRAY));
// the far end's certificate is made by xray itself, so most of this needs it
const needXray = { skip: !haveXray && 'set NEXV_XRAY_BIN to run' };

function xrayAccepts(config) {
  const file = path.join(process.env.NEXV_DATA_DIR, `t-${Date.now()}-${Math.random()}.json`);
  fs.writeFileSync(file, JSON.stringify(config));
  try { execFileSync(XRAY, ['run', '-test', '-c', file], { stdio: 'pipe' }); return true; } catch (err) {
    throw new Error(String(err.stdout || '') + String(err.stderr || ''));
  }
}

test('a new tunnel gets its own secrets, and an edit keeps them', needXray, () => {
  const t = tunnel.normalize({ name: 'Germany', host: '203.0.113.7' });
  assert.deepEqual(t.kinds, tunnel.KINDS);
  assert.equal(t.sni, tunnel.SNI_CHOICES[0]);
  assert.match(t.uuid, /^[0-9a-f-]{36}$/);
  assert.ok(t.reality.privateKey && t.reality.publicKey && t.reality.shortId);
  assert.match(t.hy2.pin, /^[0-9a-f]{64}$/);

  const renamed = tunnel.normalize({ name: 'Frankfurt' }, { ...t, installedAt: 1 });
  assert.equal(renamed.uuid, t.uuid);
  assert.deepEqual(renamed.reality, t.reality);
  assert.equal(renamed.hy2.pin, t.hy2.pin);
  assert.equal(renamed.installedAt, 1, 'a new name does not need the far server set up again');

  const moved = tunnel.normalize({ sni: 'www.microsoft.com' }, { ...t, installedAt: 1 });
  assert.notEqual(moved.hy2.pin, t.hy2.pin, 'a new disguise site gets a certificate in its name');
  assert.equal(moved.installedAt, null, 'and the far server has to be set up again');
});

test('a tunnel refuses what cannot work', () => {
  assert.throws(() => tunnel.normalize({ host: 'not a host' }), /address/);
  assert.throws(() => tunnel.normalize({ host: '203.0.113.7', sni: 'nodot' }), /domain/);
  assert.throws(() => tunnel.normalize({ host: '203.0.113.7', ports: { xhttp: 443, vision: 443 } }), /different/);
  assert.throws(() => tunnel.normalize({ host: '203.0.113.7', kinds: [] }), /at least one/);
});

test('what the page gets never carries a secret', needXray, () => {
  const t = tunnel.normalize({ host: '203.0.113.7' });
  const shown = JSON.stringify(tunnel.view(t));
  for (const secret of [t.uuid, t.reality.privateKey, t.hy2.auth, t.hy2.obfs, t.xhttpPath]) {
    assert.ok(!shown.includes(secret), `view leaked ${secret}`);
  }
});

test('the pasted command carries the far config and nothing else', needXray, () => {
  const t = tunnel.normalize({ host: '203.0.113.7' });
  const cmd = tunnel.installCommand(t);
  assert.match(cmd, /^echo '[A-Za-z0-9+/=]+' \| base64 -d \| bash$/);
  const script = Buffer.from(cmd.split("'")[1], 'base64').toString();
  assert.match(script, /NEXV_TUNNEL_OK/);
  assert.ok(script.includes(Buffer.from(JSON.stringify(tunnel.farConfig(t), null, 1)).toString('base64')));
  assert.ok(!script.includes(t.reality.publicKey), 'the far end holds the private key, not the public one');
});

test('inbounds go out through the tunnel balancer, after the admin\'s own rules', needXray, async (t) => {
  t.mock.method(xray, 'apply', async () => ({ ok: true }));
  const inA = { id: 'a', tag: 'in-a', remark: 'a', protocol: 'vless', port: 31001, address: '127.0.0.1', network: 'tcp', security: 'none' };
  const inB = { id: 'b', tag: 'in-b', remark: 'b', protocol: 'vless', port: 31002, address: '127.0.0.1', network: 'tcp', security: 'none' };
  db.data.inbounds = [inA, inB];
  db.data.clients = [];
  db.data.routing = [{ id: 'r1', domain: ['domain:ir'], outboundTag: 'direct' }];
  const all = tunnel.normalize({ name: 'all', host: '203.0.113.7' });
  const some = tunnel.normalize({ name: 'some', host: '198.51.100.9', all: false, inboundIds: ['b'], kinds: ['xhttp', 'hy2'] });
  const off = tunnel.normalize({ name: 'off', host: '198.51.100.10', enable: false });
  db.data.tunnels = [all, some, off];

  const cfg = xray.buildConfig();
  const bal = cfg.routing.balancers.map((b) => b.tag);
  assert.ok(bal.includes(tunnel.balancerTag(all)) && bal.includes(tunnel.balancerTag(some)));
  assert.ok(!bal.includes(tunnel.balancerTag(off)), 'a tunnel that is off sends nothing');
  const tags = cfg.outbounds.map((o) => o.tag);
  assert.equal(tags.filter((x) => x.startsWith(tunnel.balancerTag(some))).length, 2);

  const rules = cfg.routing.rules;
  const ruleAll = rules.findIndex((r) => r.balancerTag === tunnel.balancerTag(all));
  const ruleSome = rules.find((r) => r.balancerTag === tunnel.balancerTag(some));
  assert.deepEqual(rules[ruleAll].inboundTag.sort(), ['in-a', 'in-b']);
  assert.deepEqual(ruleSome.inboundTag, ['in-b']);
  const irRule = rules.findIndex((r) => (r.domain || []).includes('domain:ir'));
  assert.ok(irRule >= 0 && irRule < ruleAll, 'a rule keeping Iranian sites direct still wins');
  const privateBlock = rules.findIndex((r) => r.outboundTag === 'blocked' && r.ip);
  assert.ok(privateBlock < ruleAll);

  assert.ok(cfg.observatory.subjectSelector.includes(tunnel.tag(all, 'hy2')));
  for (const o of cfg.outbounds.filter((x) => x.tag.startsWith('tunnel-'))) {
    assert.equal(o.streamSettings.security === 'reality' || o.protocol === 'hysteria', true, o.tag);
  }
  assert.ok(xrayAccepts(cfg));
});

test('both ends pass xray\'s own check', needXray, () => {
  const t = tunnel.normalize({ host: '203.0.113.7' });
  assert.ok(xrayAccepts(tunnel.farConfig(t)));
  const near = { outbounds: tunnel.KINDS.map((k) => tunnel.outboundFor(t, k)) };
  assert.ok(xrayAccepts(near));
});

test('every tunnel route is for the admin only', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/api.js'), 'utf8');
  const routes = src.match(/router\.\w+\('\/tunnels[^']*',[^\n]*/g);
  assert.ok(routes.length >= 8);
  for (const r of routes) assert.match(r, /leaderOnly/, r);
});

test('staging a disabled tunnel leaves active Xray alone until activation', needXray, async t => {
  const router = require('../src/routes/api');
  const apply = t.mock.method(xray, 'apply', async () => ({ ok: true }));
  const call = async (method, body, id) => {
    const path = id ? '/tunnels/:id' : '/tunnels';
    const route = router.stack.find(s => s.route?.path === path && s.route.methods[method]).route;
    let result;
    await route.stack.at(-1).handle({ body, params: { id } }, { json(v) { result = v; } });
    return result;
  };
  const item = await call('post', { host: '192.0.2.8', enable: false, all: false, inboundIds: ['one'] });
  await call('put', { inboundIds: ['two'] }, item.id);
  assert.equal(apply.mock.callCount(), 0);
  const active = await call('put', { enable: true }, item.id);
  assert.deepEqual(active.inboundIds, ['two']);
  assert.equal(apply.mock.callCount(), 1);
  await call('delete', {}, item.id);
  assert.equal(apply.mock.callCount(), 2);
});
