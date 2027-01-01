'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const xray = require('../src/xray');

test('installed Xray accepts each server outbound', { skip: !process.env.NEXV_XRAY_BIN }, () => {
  for (const protocol of ['vless', 'vmess', 'trojan', 'shadowsocks', 'http', 'socks']) {
    const outbound = xray.outboundConfig({
      protocol, tag: 'node-test', address: '192.0.2.1', port: 443, network: 'xhttp',
      security: 'tls', sni: 'example.org', wsPath: '/demo',
      uuid: require('node:crypto').randomUUID(), username: 'test', password: 'test'
    });
    const check = spawnSync(xray.XRAY_BIN, ['run', '-test', '-config', 'stdin:'], {
      input: JSON.stringify({ outbounds: [outbound] }), encoding: 'utf8', timeout: 5000
    });
    assert.equal(check.status, 0, protocol + ': ' + check.stdout + check.stderr);
  }
});

test('outbounds the installed Xray refuses are reported and kept out of the config',
  { skip: !process.env.NEXV_XRAY_BIN }, () => {
    const uuid = require('node:crypto').randomUUID();
    const accepted = out => spawnSync(xray.XRAY_BIN, ['run', '-test', '-config', 'stdin:'], {
      input: JSON.stringify({ outbounds: [xray.outboundConfig({ tag: 't', ...out })] }), encoding: 'utf8', timeout: 5000
    }).status === 0;
    for (const out of [
      { protocol: 'vless', address: '192.0.2.1', port: 443, uuid, security: 'none' },
      { protocol: 'vless', address: 'example.org', port: 443, uuid, network: 'ws' },
      { protocol: 'trojan', address: '192.0.2.1', port: 443, password: 'x' },
      { protocol: 'vless', address: '192.0.2.1', port: 443, uuid, security: 'tls', sni: 'example.org' },
      { protocol: 'vless', address: '10.1.2.3', port: 443, uuid },
      { protocol: 'vless', address: '172.20.0.1', port: 443, uuid },
      { protocol: 'trojan', address: 'localhost', port: 443, password: 'x' },
      { protocol: 'vmess', address: '192.0.2.1', port: 443, uuid }
    ]) {
      // the panel's verdict must match Xray's, whichever version is installed
      assert.equal(!xray.outboundProblem(out), accepted(out), JSON.stringify(out));
    }
  });
