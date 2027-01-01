'use strict';

const crypto = require('node:crypto');

function pair() {
  const { d, x } = crypto.generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' });
  return { secret: Buffer.from(d, 'base64url').toString('base64'),
    public: Buffer.from(x, 'base64url').toString('base64') };
}

function keys() {
  return { client: pair(), server: pair() };
}

function draft(node, port) {
  return {
    protocol: 'wireguard', address: node.host, port, enable: true,
    wgPrivateKey: node.wg.client.secret, wgPeerPublicKey: node.wg.server.public,
    wgAddress: ['10.88.0.2/32'], wgMtu: 1280
  };
}

module.exports = { keys, draft };
