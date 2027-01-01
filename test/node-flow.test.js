'use strict';

// Opt in with an absolute NEXV_XRAY_BIN. This suite needs Python, OpenSSL and curl.
// Use TEST_NODE_BIN to reproduce a node running a different Xray release.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { randomUUID, randomBytes, X509Certificate } = require('node:crypto');
const { execFileSync, execFile, spawn } = require('node:child_process');
const wait = require('node:timers/promises').setTimeout;
const run = require('node:util').promisify(execFile);
const host = '127.0.0.1';

function fixtureListener(draft, cert, key) {
  const { protocol, port, username, password, uuid, method } = draft;
  const settings = {
    vless: { clients: [{ id: uuid }], decryption: 'none' },
    vmess: { clients: [{ id: uuid }] },
    trojan: { clients: [{ password }] },
    shadowsocks: { method, password, network: 'tcp,udp' }
  }[protocol] || { auth: 'password', accounts: [{ user: username, pass: password }] };
  const streamSettings = draft.security === 'tls' ? {
    network: 'tcp', security: 'tls', tlsSettings: { certificates: [{ certificateFile: cert, keyFile: key }] }
  } : undefined;
  return { protocol, port, settings, streamSettings };
}


async function port() {
  const socket = net.createServer().listen(0, host);
  await once(socket, 'listening');
  const value = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return value;
}

async function start(t, command, args, listenPort) {
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode) return;
    const exited = once(child, 'exit');
    process.kill(-child.pid, 'SIGTERM');
    await exited;
  });
  for (let i = 0; i < 80; i++) {
    assert.equal(child.exitCode, null, 'test process exited at startup');
    const sock = net.connect(listenPort, host);
    const ready = await once(sock, 'connect').then(() => true, () => false);
    sock.destroy();
    if (ready) return;
    await wait(50);
  }
  assert.fail('listener did not start');
}

test('Servers: panel → TLS agent → Xray probe → routed VLESS/XHTTP/TLS client', {
  skip: !process.env.NEXV_XRAY_BIN || process.env.NEXV_TEST_FLOW !== '1'
}, async t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nexv-flow-'));
  const file = name => path.join(dir, name);
  const marker = randomUUID();
  let originStatus = 200;
  const origin = http.createServer((req, res) => {
    res.writeHead(originStatus);
    originStatus = 200;
    res.end(marker);
  }).listen(0, host);
  await once(origin, 'listening');
  const bin = path.resolve(process.env.NEXV_XRAY_BIN);
  Object.assign(process.env, {
    NEXV_XRAY_BIN: bin, NEXV_DATA_DIR: dir, NEXV_NODE_CONF: file('agent.json'),
    NEXV_SYSTEMD_DIR: file('no-systemd'), NEXV_XRAY_USER: 'root', NEXV_XRAY_CONFIG: file('panel.json'),
    NEXV_XRAY_ACCESS_LOG: file('access.log'), NEXV_MTG_DIR: file('mtg'),
    NEXV_PROBE_TLS: '0', NEXV_PROBE_HOST: '192.0.2.1', NEXV_PROBE_PORT: '80', NEXV_PROBE_PATH: '/probe',
    TEST_NODE_BIN: path.resolve(process.env.TEST_NODE_BIN || bin),
    TEST_ORIGIN_PORT: String(origin.address().port)
  });
  const router = require('../src/routes/api');
  const db = require('../src/db');
  const xray = require('../src/xray');
  const nodes = require('../src/nodes');
  t.after(() => {
    origin.close();
    db.saveNow();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const handler = router.stack.find(s => s.route?.path === '/nodes/:id/outbound').route.stack.at(-1).handle;
  const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value), { mode: 0o600 });
  const key = file('key.pem'), cert = file('cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  const certificate = fs.readFileSync(cert, 'utf8');
  process.env.SSL_CERT_FILE = cert;
  const pin = new X509Certificate(certificate).fingerprint256.replaceAll(':', '').toLowerCase();
  const agentPort = await port();
  const token = randomBytes(32).toString('hex');
  const wrapper = path.resolve(__dirname, 'fixtures/node-loopback.py');
  write('agent.json', { token, port: agentPort, listen: host, cert, key, xrayBin: wrapper });
  // Suppress any host firewall helpers. No system service or host rules are touched.
  const agent = path.resolve(__dirname, '../scripts/node-agent.py');
  const launch = "import runpy, shutil, sys; shutil.which = lambda *a: None; runpy.run_path(sys.argv[1], run_name='__main__')";
  await start(t, 'python3', ['-c', launch, agent], agentPort);
  const ss = { method: '2022-blake3-aes-128-gcm', password: randomBytes(16).toString('base64'), port: await port() };
  const node = { id: 'exit', name: 'Exit', host, agentPort, token, ss, fingerprint: new X509Certificate(certificate).fingerprint256 };
  assert.equal((await nodes.request(node, 'GET', '/ping')).data.ok, true);
  const uuid = randomUUID();
  const inbound = { id: 'entry', tag: 'entry', protocol: 'vless', port: await port(), listen: host,
    network: 'xhttp', wsPath: '/entry', security: 'tls', sni: 'localhost',
    certContent: certificate, keyContent: fs.readFileSync(key, 'utf8') };
  Object.assign(db.data, { nodes: [node], clients: [{ id: 'test', email: 'test', uuid, inboundIds: ['entry'] }],
    inbounds: [inbound], outbounds: [], routing: [{ network: 'tcp,udp', outboundTag: 'direct', enable: true }] });
  const originPort = origin.address().port;
  const choices = [{ autoProtocol: 'shadowsocks' }, { autoProtocol: 'wireguard' }];
  for (const autoProtocol of ['vless']) {
    for (const network of ['tcp', 'ws', 'xhttp']) {
      for (const security of ['tls', 'none']) {
        choices.push({ autoProtocol, network, security });
      }
    }
  }
  for (const protocol of ['vless', 'shadowsocks']) {
    const modes = ['tls'];
    for (const security of modes) {
      choices.push({ custom: {
        protocol, security, network: 'tcp', sni: 'localhost', port: await port(),
        pinnedPeerCertSha256: security === 'tls' ? [pin] : [],
        username: 'user', password: randomUUID(), uuid: randomUUID(), method: 'aes-256-gcm'
      } });
    }
  }
  for (const choice of choices) {
    const name = choice.custom ? 'custom ' + choice.custom.protocol + ' ' + choice.custom.security
      : Object.values(choice).join(' ');
    await t.test(name, async s => {
      const custom = choice.custom;
      if (custom || choice.autoProtocol === 'shadowsocks') {
        const listener = fixtureListener(custom || { protocol: 'shadowsocks', ...ss }, cert, key);
        write('existing.json', { inbounds: [listener], outbounds: [{ protocol: 'freedom' }] });
        await start(s, wrapper, ['run', '-c', file('existing.json')], listener.port);
      }
      const res = { statusCode: 200, status(v) { this.statusCode = v; return this; }, json(v) { this.body = v; } };
      const manual = choice.autoProtocol === 'shadowsocks';
      await handler({ params: { id: node.id }, body: { ...choice, inboundId: manual ? undefined : inbound.id } }, res, e => { throw e; });
      assert.equal(res.statusCode, 200, res.body.error);
      if (manual) {
        const save = router.stack.find(s => s.route?.path === '/routing' && s.route.methods.post).route.stack.at(-1).handle;
        const body = { inboundTag: inbound.tag, outboundTag: res.body.outbound.tag };
        await save({ body }, { json(rule) { assert.equal(rule.outboundTag, body.outboundTag); } });
      } else assert.equal(res.body.check.inboundTested, true);
      const config = JSON.parse(fs.readFileSync(file('panel.json')));
      const rule = config.routing.rules.find(r => r.inboundTag?.includes(inbound.tag));
      assert.equal(rule.outboundTag, res.body.outbound.tag);
      await start(s, bin, ['run', '-c', file('panel.json')], inbound.port);
      const clientPort = await port();
      const link = require('../src/links').buildLink(inbound, db.data.clients[0], { host, port: inbound.port });
      const outbound = xray.outboundConfig({ ...require('../src/parselink').parseShareLink(link), nodeCertificate: certificate });
      write('client.json', {
        inbounds: [{ listen: host, port: clientPort, protocol: 'socks', settings: { auth: 'noauth' } }],
        outbounds: [outbound]
      });
      await start(s, bin, ['run', '-c', file('client.json')], clientPort);
      const { stdout } = await run('curl', ['--noproxy', '', '--max-time', '7', '-fsS', '--socks5-hostname',
        host + ':' + clientPort, 'http://192.0.2.1:' + originPort + '/check']);
      assert.equal(stdout, marker);
      if (choice.autoProtocol === 'shadowsocks') {
        originStatus = 403;
        const { testOutbound } = require('../src/probe');
        const exit = config.outbounds.find(o => o.tag === rule.outboundTag);
        const answer = await testOutbound(exit);
        originStatus = 200;
        assert.equal(answer.ok, false);
        assert.match(answer.error, /HTTP 403/);
        const wrongName = await testOutbound(exit, null, { ...inbound, sni: 'invalid.test' });
        assert.equal(wrongName.ok, false);
        assert.equal(wrongName.stage, 'inbound');
      }
    });
  }

  const post = path => router.stack.find(s => s.route?.path === path && s.route.methods.post).route.stack.at(-1).handle;
  for (const protocol of ['vmess', 'trojan', 'http', 'socks']) {
    await t.test('manual Chain ' + protocol, async s => {
      const draft = { protocol, address: host, port: await port(), network: 'tcp', security: 'tls',
        sni: 'localhost', pinnedPeerCertSha256: [pin], uuid: randomUUID(), username: 'test', password: randomUUID() };
      write('manual.json', { inbounds: [fixtureListener(draft, cert, key)], outbounds: [{ protocol: 'freedom' }] });
      await start(s, wrapper, ['run', '-c', file('manual.json')], draft.port);
      const text = JSON.stringify(xray.outboundConfig(draft));
      const res = { json(body) { this.body = body; } };
      await post('/outbounds/import')({ body: { text } }, res);
      assert.equal(res.body.protocol, protocol);
      await post('/outbounds/test')({ body: res.body }, res);
      assert.equal(res.body.ok, true, res.body.error);
    });
  }
});
