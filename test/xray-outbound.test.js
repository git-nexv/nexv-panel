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
