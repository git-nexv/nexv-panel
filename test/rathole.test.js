'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync, spawn } = require('node:child_process');
process.env.NEXV_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-rathole-'));
process.env.NEXV_SYSTEMD_DIR = '/nonexistent';
process.env.NEXV_RATHOLE_BIND = '127.0.0.2';
const db = require('../src/db');
const rh = require('../src/rathole');
const links = require('../src/links');

const BIN = process.env.NEXV_RATHOLE_BIN;
const haveBin = !!(BIN && fs.existsSync(BIN));
const needBin = { skip: !haveBin && 'set NEXV_RATHOLE_BIN to run' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function inbounds() {
  db.data.inbounds = [
    { id: 'v', tag: 'in-v', remark: 'v', protocol: 'vless', port: 39201, network: 'tcp', security: 'none' },
    { id: 's', tag: 'in-s', remark: 's', protocol: 'shadowsocks', port: 39202 },
    { id: 'w', tag: 'in-w', remark: 'w', protocol: 'wireguard', port: 39203 },
    { id: 'k', tag: 'in-k', remark: 'k', protocol: 'vmess', port: 39204, network: 'kcp' },
    { id: 'd', tag: 'in-d', remark: 'd', protocol: 'vless', port: 39201, network: 'ws' },   // same port: one service
    { id: 'off', tag: 'in-off', protocol: 'vless', port: 39205, enable: false }
  ];
}

test('each inbound is one service per transport it needs, once per port', () => {
  inbounds();
  const t = rh.normalize({ iranHost: '192.0.2.10' });
  assert.deepEqual(rh.services(t).map((s) => s.key), ['39201/tcp', '39202/tcp', '39202/udp', '39203/udp', '39204/udp']);
  const some = rh.normalize({ iranHost: '192.0.2.10', all: false, inboundIds: ['w'] });
  assert.deepEqual(rh.services(some).map((s) => s.name), ['p39203_udp']);
  assert.throws(() => rh.normalize({ iranHost: '192.0.2.10', all: false, inboundIds: [] }), /at least one/);
});

test('a tunnel refuses what cannot work and moves an automatic port out of the way', () => {
  inbounds();
  assert.throws(() => rh.normalize({ iranHost: 'nope' }), /address/);
  assert.throws(() => rh.normalize({ iranHost: '192.0.2.10', sshUser: 'a b' }), /username/);
  assert.throws(() => rh.normalize({ iranHost: '192.0.2.10', tunnelPort: 39201 }), /own/);
  db.data.inbounds.push({ id: 'x', protocol: 'vless', port: 443 });
  const t = rh.normalize({ iranHost: '192.0.2.10' });
  assert.equal(t.portAuto, true);
  assert.equal(t.tunnelPort, 8443, 'an inbound already has 443');
  assert.ok(!rh.serverToml(t).match(/# nexv-candidates .*\b443\b(?!\d)/), 'and 443 is not offered to the Iran side either');
});

test('an edit keeps the secrets, and a new Iran server has to be set up again', () => {
  inbounds();
  const t = rh.normalize({ iranHost: '192.0.2.10' });
  const done = { ...t, installedAt: 1, pushedHash: 'x', knownHosts: 'h' };
  const renamed = rh.normalize({ name: 'Tabriz', transport: 'websocket' }, done);
  assert.equal(renamed.token, t.token);
  assert.deepEqual(renamed.noise, t.noise);
  assert.deepEqual(renamed.ssh, t.ssh);
  assert.equal(renamed.installedAt, 1);
  const moved = rh.normalize({ iranHost: '192.0.2.99' }, done);
  assert.equal(moved.installedAt, null);
  assert.equal(moved.knownHosts, '');
});

test('the keys are in the formats rathole and OpenSSH read', () => {
  const k = rh.noiseKeys();
  assert.equal(Buffer.from(k.privateKey, 'base64').length, 32);
  assert.equal(Buffer.from(k.publicKey, 'base64').length, 32);
  // the public half really belongs to the private half
  const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(k.privateKey, 'base64')]), format: 'der', type: 'pkcs8' });
  assert.equal(Buffer.from(crypto.createPublicKey(priv).export({ format: 'jwk' }).x, 'base64url').toString('base64'), k.publicKey);

  const s = rh.sshKeys('nexv-rathole-test');
  const file = path.join(process.env.NEXV_DATA_DIR, 'k');
  fs.writeFileSync(file, s.privateKey, { mode: 0o600 });
  let derived;
  try { derived = execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' }).trim(); } catch (_) { return; }
  assert.equal(derived.split(' ').slice(0, 2).join(' '), s.publicKey.split(' ').slice(0, 2).join(' '));
});

test('the zip reader gets the binary out', () => {
  const body = crypto.randomBytes(5000);
  const data = zlib.deflateRawSync(body);
  const name = Buffer.from('rathole');
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(body.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42);
  const cdStart = 30 + name.length + data.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(cdStart, 16);
  const zip = Buffer.concat([local, name, data, central, name, end]);
  assert.deepEqual(rh.unzipOne(zip, 'rathole'), body);
  assert.throws(() => rh.unzipOne(zip, 'other'), /not in the archive/);
});

test('the Iran side\'s scripts are valid shell and carry only what they should', () => {
  inbounds();
  const t = rh.normalize({ iranHost: '192.0.2.10', sshUser: 'ubuntu' });
  const dir = process.env.NEXV_DATA_DIR;
  const script = rh.installScript(t, { binary: zlib.gzipSync(Buffer.from('x')), arch: 'x86_64' });
  fs.writeFileSync(path.join(dir, 'i.sh'), script);
  fs.writeFileSync(path.join(dir, 'a.sh'), rh.applyScript(t));
  execFileSync('bash', ['-n', path.join(dir, 'i.sh')]);
  execFileSync('bash', ['-n', path.join(dir, 'a.sh')]);
  assert.ok(script.includes(t.ssh.publicKey));
  assert.ok(!script.includes(t.ssh.privateKey.split('\n')[1]), 'the panel\'s private key stays here');
  assert.ok(!script.includes(t.noise.publicKey), 'the Iran side holds the noise private key, not the public one');
  assert.match(script, /sudo -n \/usr\/local\/share\/nexv-rathole-\w+\/apply\.sh \\"\$SSH_ORIGINAL_COMMAND\\"/);
  const cmd = rh.installCommand(t, 'https://panel.example:2053');
  const pasted = Buffer.from(cmd.split("'")[1], 'base64').toString();
  assert.ok(pasted.includes(`https://panel.example:2053/nexv-rathole/${t.dlToken}`));
  for (const a of Object.values(rh.ASSETS)) assert.ok(pasted.includes(a.bin), 'every build is checked by its hash');
  assert.ok(!/firewall-cmd[^\n]*--reload/.test(rh.applyScript(t) + script), 'a firewalld reload can drop a runtime-only SSH rule and lock the admin out');
});

test('the client log reads as up, down with a reason, or waiting', () => {
  inbounds();
  const t = rh.normalize({ iranHost: '192.0.2.10' });
  const log = [
    '\x1b[32mold\x1b[0m ERROR handle{service=p39201_tcp}:run: rathole::client: stale',
    '[nexv] start 2027-01-01',
    '2027-01-01T10:00:00Z  INFO handle{service=p39201_tcp}:run: rathole::client: Control channel established',
    '2027-01-01T10:00:00Z ERROR handle{service=p39202_tcp}:run: rathole::client: Failed to run the control channel: Failed to connect to 192.0.2.10:443: Connection refused (os error 111)',
    '2027-01-01T10:00:01Z ERROR handle{service=p39203_udp}:run: rathole::client: Authentication failed: p39203_udp: Incorrect token'
  ].join('\n');
  const { state } = rh.parseLog(log, t);
  assert.deepEqual(state.p39201_tcp, { up: true, error: '' });
  assert.match(state.p39202_tcp.error, /refused port 443/);
  assert.match(state.p39203_udp.error, /different token/);
});

test('links name the Iran server once the tunnel is up, and keep the direct one when asked', () => {
  inbounds();
  db.settings.serverIP = '198.51.100.1';
  const t = rh.normalize({ name: 'Tehran', iranHost: '192.0.2.10', all: false, inboundIds: ['v', 's'] });
  db.data.reverseTunnels = [t];
  const [v, s, w] = db.data.inbounds;
  assert.equal(links.addressesFor(v)[0].host, '198.51.100.1', 'not yet installed: nothing changes');
  t.installedAt = Date.now();
  assert.deepEqual(links.addressesFor(v).map((a) => a.host), ['192.0.2.10']);
  assert.equal(links.addressesFor(w)[0].host, '198.51.100.1', 'an inbound the tunnel does not carry');
  t.links = 'both';
  assert.deepEqual(links.addressesFor(v).map((a) => `${a.host}:${a.port}${a.remark ? ` ${a.remark}` : ''}`), ['192.0.2.10:39201 Tehran', '198.51.100.1:39201']);
  t.links = 'relay';
  t.push = { ok: true, skipped: ['39202/tcp', '39202/udp'] };
  assert.equal(links.addressesFor(s)[0].host, '198.51.100.1', 'a port the Iran side could not take stays direct');
  assert.ok(!rh.clientToml(t).includes('p39202'), 'and the client does not ask for it');
  t.enable = false;
  assert.equal(links.addressesFor(v)[0].host, '198.51.100.1');
  db.data.reverseTunnels = [];
});

test('what the page gets never carries a secret', () => {
  inbounds();
  const t = rh.normalize({ iranHost: '192.0.2.10' });
  const shown = JSON.stringify(rh.view(t, null));
  for (const secret of [t.token, t.noise.privateKey, t.ssh.privateKey.split('\n')[1], t.dlToken]) {
    assert.ok(!shown.includes(secret), `view leaked ${secret.slice(0, 12)}`);
  }
});

test('every reverse tunnel route is for the admin only', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/api.js'), 'utf8');
  const routes = src.match(/router\.\w+\('\/reverse[^']*',[^\n]*/g);
  assert.ok(routes.length >= 9);
  for (const r of routes) assert.match(r, /leaderOnly/, r);
});

test('the download route wants the tunnel\'s own token', async () => {
  inbounds();
  const t = rh.normalize({ iranHost: '192.0.2.10' });
  db.data.reverseTunnels = [t];
  assert.equal(await rh.download('wrong', 'x86_64'), null);
  assert.equal(await rh.download(t.dlToken, 'sparc'), null);
  db.data.reverseTunnels = [];
});

test('the panel\'s client carries TCP and UDP through a real rathole server', needBin, async (ctx) => {
  process.env.NEXV_RATHOLE_BIN = BIN;
  const echo = net.createServer((s) => s.on('data', (d) => s.end(`got ${d}`))).listen(39211, '127.0.0.1');
  const udp = require('node:dgram').createSocket('udp4');
  udp.on('message', (m, r) => udp.send(`got ${m}`, r.port, r.address)).bind(39212, '127.0.0.1');
  db.data.inbounds = [{ id: 'a', protocol: 'vless', port: 39211 }, { id: 'b', protocol: 'wireguard', port: 39212 }];
  ctx.after(() => { echo.close(); udp.close(); });
  for (const transport of rh.TRANSPORTS) {
    const t = rh.normalize({ iranHost: '127.0.0.2', tunnelPort: 39210, transport });
    t.installedAt = Date.now();
    t.pushedHash = crypto.createHash('sha256').update(rh.serverToml(t)).digest('hex');   // as if sent
    db.data.reverseTunnels = [t];
    const conf = path.join(process.env.NEXV_DATA_DIR, `server-${transport}.toml`);
    fs.writeFileSync(conf, rh.serverToml(t));
    const server = spawn(BIN, ['--server', conf], { stdio: 'ignore' });
    try {
      await sleep(300);
      await rh.sync();
      let st;
      for (let i = 0; i < 30; i++) { await sleep(200); st = await rh.statusOf(t); if (st.up === 2) break; }
      assert.equal(st.up, 2, `${transport}: ${JSON.stringify(st)}`);
      const tcp = await new Promise((resolve, reject) => {
        const s = net.connect(39211, '127.0.0.2', () => s.write('tcp'));
        s.on('data', (d) => resolve(String(d))); s.on('error', reject);
      });
      assert.equal(tcp, 'got tcp');
      const u = require('node:dgram').createSocket('udp4');
      const back = await new Promise((resolve) => { u.on('message', (m) => resolve(String(m))); u.send('udp', 39212, '127.0.0.2'); setTimeout(() => resolve('timeout'), 3000); });
      u.close();
      assert.equal(back, 'got udp', transport);
    } finally {
      server.kill();
      db.data.reverseTunnels = [];
      await rh.sync();   // stops the client of a tunnel that is gone
    }
  }
});

test('foreign node dials the panel and exposes only its local exit on loopback', needBin, async ctx => {
  inbounds();
  const api = require('../src/routes/api');
  const xray = require('../src/xray');
  const probe = require('../src/probe');
  const node = { id: 'de', name: 'DE', host: '192.0.2.7',
    ss: { port: 39214, method: 'aes-256-gcm', password: crypto.randomUUID() } };
  db.data.nodes = [node];
  db.data.reverseTunnels = [];
  const call = async (method, body, id) => {
    const path = id ? '/reverse/:id' : '/reverse';
    const route = api.stack.find(s => s.route?.path === path && s.route.methods[method]).route;
    let response;
    await route.stack.at(-1).handle({ body, params: { id }, query: {} },
      { status() { return this; }, json(v) { response = v; } });
    return response;
  };
  const saved = await call('post', { exitNode: node.id, panelHost: '127.0.0.2', inboundIds: ['v'] });
  assert.ok(saved.id, saved.error);
  const t = rh.byId(saved.id);
  const echo = net.createServer(s => s.on('data', buf => s.end(buf))).listen(node.ss.port, '127.0.0.1');
  const conf = path.join(process.env.NEXV_DATA_DIR, 'exit-client.toml');
  fs.writeFileSync(conf, rh.clientToml(t));
  t.pushedHash = crypto.createHash('sha256').update(rh.clientToml(t)).digest('hex');
  t.installedAt = Date.now();
  execFileSync('bash', ['-n'], { input: rh.installScript(t) });
  assert.match(rh.installScript(t), /rathole --client/);
  const client = spawn(BIN, ['--client', conf], { stdio: 'ignore' });
  ctx.after(async () => {
    client.kill();
    echo.close();
    db.data.reverseTunnels = [];
    await rh.sync();
  });
  await rh.sync();
  for (let i = 0; i < 40 && !(await rh.statusOf(t)).up; i++) await sleep(200);
  assert.equal((await rh.statusOf(t)).up, 1);
  assert.equal((await rh.reach('127.0.0.2', t.loopPort)).ok, false);
  const payload = await new Promise((resolve, reject) => {
    const s = net.connect(t.loopPort, '127.0.0.1', () => s.write('reverse'));
    s.setTimeout(3000, () => s.destroy(new Error('timeout')));
    s.on('data', data => { resolve(String(data)); s.destroy(); });
    s.on('error', reject);
  });
  assert.equal(payload, 'reverse');
  const udp = require('node:dgram').createSocket('udp4');
  const phone = require('node:dgram').createSocket('udp4');
  ctx.after(() => { udp.close(); phone.close(); });
  udp.on('message', (m, r) => udp.send(m, r.port, r.address)).bind(node.ss.port, '127.0.0.1');
  await new Promise(resolve => udp.once('listening', resolve));
  const reply = await new Promise(resolve => {
    const timer = setTimeout(() => resolve('timeout'), 3000);
    phone.once('message', m => { clearTimeout(timer); resolve(String(m)); });
    phone.send('reverse udp', t.loopPort, '127.0.0.1');
  });
  assert.equal(reply, 'reverse udp');
  assert.deepEqual(rh.relaysFor(db.data.inbounds[0]), []);
  ctx.mock.method(xray, 'apply', async () => ({ ok: true }));
  ctx.mock.method(probe, 'testOutbound', async () => ({ ok: false, error: 'offline' }));
  assert.equal((await call('put', { routed: true }, t.id)).error, 'offline');
  assert.equal(rh.byId(t.id).routed, false);
  probe.testOutbound.mock.mockImplementation(async () => ({ ok: true }));
  assert.equal((await call('put', { routed: true }, t.id)).routed, true);
  const cfg = xray.buildConfig();
  const rule = cfg.routing.rules.find(r => r.outboundTag === 'reverse-' + t.id);
  assert.deepEqual(rule.inboundTag, ['in-v']);
  assert.equal((await call('put', { routed: false }, t.id)).routed, false);
});

test('paired node engines coexist without activating a route or exposing private keys', async () => {
  inbounds();
  db.data.nodes = [{ id: 'de', name: 'DE', host: '192.0.2.7',
    ss: { port: 39214, method: 'aes-256-gcm', password: crypto.randomUUID() } }];
  db.data.reverseTunnels = [];
  const api = require('../src/routes/api');
  const handler = api.stack.find(s => s.route?.path === '/reverse' && s.route.methods.post).route.stack.at(-1).handle;
  async function create(engine) {
    let result;
    const body = { engine, exitNode: 'de', panelHost: '192.0.2.1', inboundIds: ['v'] };
    await handler({ body, query: {} }, { status() { return this; }, json(v) { result = v; } });
    return result;
  }
  for (const engine of ['rathole', 'backhaul', 'backhaul-mux', 'frp', 'kcp', 'gost', 'wireguard', 'ssh']) {
    const result = await create(engine);
    assert.ok(result.id, result.error);
    const tunnel = rh.byId(result.id);
    assert.equal(tunnel.engine || 'rathole', engine);
    assert.equal(tunnel.routed, false);
    const payload = rh.installScript(tunnel).match(/echo '([^']+)' \| base64 -d \| "\$DIR\/apply.sh" config/)[1];
    if (engine === 'backhaul-mux' || engine === 'backhaul') {
      const engines = require('../src/exit-engines');
      const transport = engine === 'backhaul-mux' ? 'tcpmux' : 'tcp';
      for (const config of [engines.config(tunnel, false), Buffer.from(payload, 'base64').toString()]) {
        assert.ok(config.includes(`transport = "${transport}"`));
      }
      assert.deepEqual(engines.asset(engine, 'x86_64'), engines.asset('backhaul', 'x86_64'));
    }
    const digest = crypto.createHash('sha256').update(Buffer.from(payload, 'base64')).digest('hex');
    assert.ok(rh.applyScript(tunnel).includes(digest), engine);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE KEY|privateKey/);
    for (const script of [rh.installScript(tunnel), rh.applyScript(tunnel)]) {
      execFileSync('bash', ['-n'], { input: script });
    }
    assert.ok((await create(engine)).error);
  }
  assert.ok((await create('unknown')).error);
  assert.equal(db.data.reverseTunnels.length, 8);
});
