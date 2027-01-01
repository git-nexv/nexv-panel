'use strict';

const { randomUUID } = require('node:crypto');
const { buildLink, hostFor } = require('./links');
const { parseShareLink } = require('./parselink');
const xray = require('./xray');

// Compare what the running Xray would actually use. A matching UUID or port
// alone is insufficient after a manual edit to SNI, path, flow or transport.
function sameExit(a, b) {
  const identity = item => JSON.stringify(xray.outboundConfig({ ...item, tag: 'compare' }));
  return a.enable !== false && a.protocol === b.protocol && identity(a) === identity(b);
}

function canRoute(inbound) {
  return inbound.enable !== false && !xray.inboundDead(inbound) && !xray.isForeign(inbound);
}

function routeInbound(rules, tag, exit, makeRule) {
  const tags = rule => String(rule.inboundTag || '').split(/[\s,]+/).filter(Boolean);
  const matches = rules.filter(rule => (tags(rule).includes(tag) ||
    (!tags(rule).length && rule.network && rule.outboundTag === 'direct')) &&
    ['', 'tcp,udp', 'udp,tcp'].includes(String(rule.network || '').replace(/\s/g, '')) &&
    !['domain', 'ip', 'port', 'protocol', 'source', 'sourcePort', 'user']
      .some(key => String(rule[key] || '').trim()));
  const single = matches.filter(rule => tags(rule).length === 1);
  // A rule with backups may use an entirely different exit via leastPing.
  const reuse = single.find(rule => rule.outboundTag === exit && !rule.backupTags?.length);
  for (const previous of single) previous.enable = previous === reuse;
  const selected = reuse || makeRule();
  // Preserve shared rules and their other inbounds. Xray takes the first
  // match, so place this exception before the first conflicting broad rule.
  const conflict = matches.find(rule => rule !== selected && rule.enable !== false);
  if (!reuse || (conflict && rules.indexOf(conflict) < rules.indexOf(reuse))) {
    if (reuse) rules.splice(rules.indexOf(reuse), 1);
    rules.splice(conflict ? rules.indexOf(conflict) : rules.length, 0, selected);
  }
  return selected;
}

// Exercise a private copy of a supported inbound with a one-use identity.
// No real customer's UUID, counters or live listener are used by the probe.
function localEntry(inb, port) {
  if (!inb || !['vless', 'vmess', 'trojan'].includes(inb.protocol) ||
      !['tcp', 'ws', 'xhttp', 'httpupgrade'].includes(inb.network || 'tcp') ||
      !['none', 'tls'].includes(inb.security || 'none') || inb.tcpAcceptProxyProtocol ||
      inb.wsAcceptProxyProtocol || inb.sockopt?.acceptProxyProtocol || inb.tcpType === 'http' ||
      inb.externalProxy?.length) return null;
  const address = '127.0.0.1';
  const client = { uuid: randomUUID(), id: randomUUID(), email: 'probe' };
  const entry = { ...inb, fallbacks: [], sockoptEnabled: false };
  const incoming = {
    tag: 'probe-entry', listen: address, port, protocol: entry.protocol,
    settings: xray.inboundSettings(entry, [client]), streamSettings: xray.streamSettings(entry)
  };
  const link = buildLink(entry, client, { host: address, port }, 'probe');
  const dial = parseShareLink(link);
  const outgoing = xray.outboundConfig({ ...dial, tag: 'probe-client', sni: dial.sni || hostFor(inb) });
  if (dial.security === 'tls') {
    const leaf = incoming.streamSettings.tlsSettings.certificates[0];
    if (!leaf) throw new Error('The selected inbound has no TLS certificate.');
    const tls = outgoing.streamSettings.tlsSettings;
    tls.disableSystemRoot = true;
    tls.certificates = [{ usage: 'verify', certificate: leaf.certificate, certificateFile: leaf.certificateFile }];
  }
  return { incoming, outgoing };
}

module.exports = { canRoute, sameExit, routeInbound, localEntry };
