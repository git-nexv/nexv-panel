'use strict';
const crypto = require('node:crypto');

function keySize(method) {
  return /aes-256|chacha20/.test(method) ? 32 : 16;
}

function validKey(value, bytes) {
  return typeof value === 'string' && Buffer.from(value, 'base64').length === bytes &&
    Buffer.from(value, 'base64').toString('base64') === value;
}

function passwordFor(client, method) {
  const password = client.password || client.uuid;
  if (!method.startsWith('2022-')) return password;
  const bytes = keySize(method);
  if (validKey(password, bytes)) return password;
  return client.ssKeys?.[bytes] || password;
}

// A single account may also serve Trojan or a second SS cipher with a different key size.
function provision(client, inbounds) {
  client.ssKeys = { ...client.ssKeys };
  for (const inbound of inbounds) {
    if (inbound.protocol !== 'shadowsocks' || !inbound.method?.startsWith('2022-')) continue;
    const bytes = keySize(inbound.method);
    const key = passwordFor(client, inbound.method);
    if (!validKey(key, bytes)) {
      client.ssKeys[bytes] = crypto.randomBytes(bytes).toString('base64');
    }
  }
  if (!Object.keys(client.ssKeys).length) delete client.ssKeys;
}
module.exports = { provision, passwordFor, validKey, keySize };
