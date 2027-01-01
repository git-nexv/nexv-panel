'use strict';
const crypto = require('node:crypto');
const net = require('node:net');

function publicKey(secret) {
  const raw = Buffer.from(secret, 'base64');
  if (raw.length !== 32) throw new Error('Invalid WireGuard key');
  const key = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), raw]),
    format: 'der', type: 'pkcs8'
  });
  return Buffer.from(crypto.createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('base64');
}

function provision(client, clients) {
  if (client.wgPublicKey) {
    if (!client.wgSecret) return;
    if (publicKey(client.wgSecret) !== client.wgPublicKey) {
      delete client.wgSecret;
      return;
    }
    if (client.wgAllowedIPs?.length) return;
  }
  client.wgSecret = client.wgSecret || crypto.randomBytes(32).toString('base64');
  client.wgPublicKey = publicKey(client.wgSecret);
  const used = new Set(clients.flatMap(c => c.wgAllowedIPs || []).map(ip => ip.split('/')[0]));
  for (let n = 0; n < 256 * 253; n++) {
    const ip = '10.77.' + Math.floor(n / 253) + '.' + (2 + n % 253);
    if (!used.has(ip)) {
      client.wgAllowedIPs = [ip + '/32'];
      return;
    }
  }
  throw new Error('WireGuard address pool exhausted');
}

function profile(inb, client, endpoint) {
  if (!client.wgSecret || publicKey(client.wgSecret) !== client.wgPublicKey) return '';
  const host = endpoint.host.replace(/^\[|\]$/g, '');
  if (!/^[a-z0-9.-]+$/i.test(host) && !net.isIPv6(host)) return '';
  const address = client.wgAllowedIPs?.find(ip => net.isIPv4(ip.split('/')[0]) && ip.endsWith('/32'));
  if (!address || !inb.wgPrivateKey) return '';
  return [
    '[Interface]', 'PrivateKey = ' + client.wgSecret, 'Address = ' + address,
    'DNS = 1.1.1.1, 8.8.8.8', 'MTU = ' + Number(inb.wgMtu || 1420), '', '[Peer]',
    'PublicKey = ' + publicKey(inb.wgPrivateKey),
    'Endpoint = ' + (net.isIPv6(host) ? '[' + host + ']' : host) + ':' + Number(endpoint.port),
    'AllowedIPs = 0.0.0.0/0', 'PersistentKeepalive = 25', ''
  ].join('\n');
}
module.exports = { provision, profile };
