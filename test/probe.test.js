'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { once } = require('node:events');
const { execFile, execFileSync } = require('node:child_process');
const run = require('node:util').promisify(execFile);

// A fresh process is needed for each CA bundle. Both the probe and the
// destination stay local, including when a certificate is rejected.
test('HTTPS probe verifies trust, name and status through Xray', {
  skip: !process.env.NEXV_XRAY_BIN || process.env.NEXV_TEST_FLOW !== '1'
}, async t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nexv-https-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  let code = 204;
  const server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (_, res) => {
    res.writeHead(code);
    res.end();
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const port = String(server.address().port);
  const outbound = { protocol: 'freedom', settings: {
    redirect: '127.0.0.1:' + port,
    firewall: [{ action: 'allow', ip: ['127.0.0.1'], port }]
  } };
  async function check(overrides = {}) {
    const { stdout } = await run(process.execPath, ['-e',
      "require('./src/probe').testOutbound(JSON.parse(process.argv[1])).then(r => console.log(JSON.stringify(r)))",
      JSON.stringify(outbound)], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, NEXV_PROBE_HOST: 'localhost', NEXV_PROBE_TLS: '1',
        NEXV_PROBE_PORT: port, NODE_EXTRA_CA_CERTS: cert, ...overrides },
      timeout: 15000
    });
    return JSON.parse(stdout);
  }
  assert.equal((await check()).status, 204);
  assert.equal((await check({ NODE_EXTRA_CA_CERTS: '' })).ok, false);
  assert.equal((await check({ NEXV_PROBE_HOST: 'invalid.test' })).ok, false);
  assert.match((await check({ NEXV_PROBE_PORT: '70000' })).error, /invalid probe target/);
  code = 503;
  assert.match((await check()).error, /HTTP 503/);
});
