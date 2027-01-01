'use strict';

function host(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\.$/, '') : '';
}

// Only migrate exact references to the old public endpoint. CDN aliases,
// REALITY targets, outbound peers and client identifiers are independent.
function replaceHost(inbounds, from, to) {
  const old = host(from);
  if (!old || !host(to) || old === host(to)) return 0;
  let changed = 0;
  function replace(row, key) {
    if (row && host(row[key]) === old) {
      row[key] = to;
      changed++;
    }
  }
  for (const inbound of inbounds) {
    replace(inbound, 'address');
    replace(inbound, 'wsHost');
    if (inbound.security === 'tls') replace(inbound, 'sni');
    if (Array.isArray(inbound.externalProxy)) {
      for (const proxy of inbound.externalProxy) replace(proxy, 'dest');
    }
  }
  return changed;
}

function prepareRestore(incoming, local) {
  const saved = incoming.settings || {};
  const old = saved.domain || saved.serverIP;
  const keys = ['panelPort', 'webBasePath', 'panelListen', 'panelDomain',
    'panelCertFile', 'panelKeyFile'];
  if (host(local.domain) || host(local.subDomain)) {
    keys.push('subDomain', 'subPort', 'subPath');
    if (!local.subDomain) delete saved.subDomain;
  }
  if (host(local.domain)) {
    keys.push('domain');
    replaceHost(incoming.inbounds, old, local.domain);
    if (local.certFile && local.keyFile) {
      keys.push('certFile', 'keyFile');
      // Explicit copies of the old default should follow the migrated host.
      const live = '/etc/letsencrypt/live/' + host(old);
      for (const i of incoming.inbounds) {
        if (i.security !== 'tls' || !host(old) || host(old) === host(local.domain) ||
            host(i.sni || i.address) !== host(local.domain) || i.certContent || i.keyContent) continue;
        if ((saved.certFile && saved.keyFile && i.certFile === saved.certFile && i.keyFile === saved.keyFile) ||
            (i.certFile === live + '/fullchain.pem' && i.keyFile === live + '/privkey.pem')) {
          i.certFile = '';
          i.keyFile = '';
        }
      }
    }
  }
  if (local.serverIP) keys.push('serverIP');
  const kept = [];
  incoming.settings = { ...saved };
  for (const key of keys) {
    if (local[key] === undefined) {
      if (['panelDomain', 'panelListen', 'webBasePath', 'panelCertFile', 'panelKeyFile'].includes(key)) {
        if (saved[key]) kept.push(key);
        delete incoming.settings[key];
      }
      continue;
    }
    if (String(saved[key] ?? '') !== String(local[key] ?? '')) kept.push(key);
    incoming.settings[key] = local[key];
  }
  return kept;
}

module.exports = { prepareRestore, replaceHost };
