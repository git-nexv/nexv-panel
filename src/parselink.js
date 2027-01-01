'use strict';
/**
 * A config from somewhere else, turned into an outbound here.
 *
 * This is how one server is chained behind another: the second server hands
 * out a vless:// (or vmess://, trojan://, ss://) link for a client, and that
 * link is everything the first server needs to dial it. Typing the same
 * fifteen fields by hand is how a chain ends up not working for a reason
 * nobody can see, so the link is parsed instead.
 *
 * An Xray outbound written as JSON is accepted too, which is what the other
 * panel copies to the clipboard.
 */

function decodeBase64(value) {
  const padded = String(value).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded + '='.repeat((4 - (padded.length % 4)) % 4), 'base64').toString('utf8');
}

/** The bits of a share link that describe the transport. */
function fromParams(params, out) {
  const get = (name) => (params.get(name) || '').trim();

  const net = get('type') || get('network') || 'tcp';
  out.network = net === 'h2' ? 'xhttp' : net;
  out.security = get('security') || 'none';

  const path = get('path');
  const host = get('host');
  if (path) out.wsPath = path;
  if (host) out.wsHost = host;
  if (get('serviceName')) out.grpcServiceName = get('serviceName');
  if (get('mode')) out.xhttpMode = get('mode');
  if (get('seed')) out.kcpSeed = get('seed');
  if (get('headerType')) out.kcpHeader = get('headerType');

  if (get('flow')) out.flow = get('flow');
  if (get('fp')) out.fingerprint = get('fp');
  if (get('sni')) out.sni = get('sni');
  if (get('alpn')) out.alpn = get('alpn').split(',').map((a) => a.trim()).filter(Boolean);
  if (get('allowInsecure') === '1' || get('allowInsecure') === 'true') out.allowInsecure = true;
  if (get('insecure') === '1' || get('insecure') === 'true') out.allowInsecure = true;
  /* pinned certificate hashes (pcs) and the name to check the certificate
     against (vcn) - a fronted link asks for one name and verifies another */
  if (get('pcs')) out.pinnedPeerCertSha256 = get('pcs').split(/[,~]/).map((a) => a.trim()).filter(Boolean);
  if (get('vcn')) out.verifyPeerCertByName = get('vcn');

  /* REALITY: the peer's public key and one short id, which is all a client
     needs and none of what a server needs */
  if (get('pbk')) out.realityPublicKey = get('pbk');
  if (get('sid')) out.realityShortId = get('sid');
  if (get('spx')) out.realitySpiderX = get('spx');

  // a REALITY link often leaves sni to the serverName parameter instead
  if (out.security === 'reality' && !out.sni && get('serverName')) out.sni = get('serverName');
  return out;
}

function parseVless(url) {
  const u = new URL(url);
  const out = fromParams(u.searchParams, {
    protocol: 'vless',
    address: decodeURIComponent(u.hostname).replace(/^\[|\]$/g, ''),
    port: Number(u.port || 443),
    uuid: decodeURIComponent(u.username || ''),
    remark: safeDecode(u.hash.slice(1) || '')
  });
  /* VLESS encryption (mlkem768x25519plus...): the server refuses a client
     that says none when it asks for this, so it has to be carried over whole */
  const enc = (u.searchParams.get('encryption') || '').trim().replace(/ /g, '+');
  if (enc && enc !== 'none') out.vlessEncryption = enc;
  return out;
}

function parseTrojan(url) {
  const u = new URL(url);
  return fromParams(u.searchParams, {
    protocol: 'trojan',
    address: decodeURIComponent(u.hostname).replace(/^\[|\]$/g, ''),
    port: Number(u.port || 443),
    password: decodeURIComponent(u.username || ''),
    remark: safeDecode(u.hash.slice(1) || '')
  });
}

/** vmess:// is a base64 blob of JSON, with single-letter keys. */
function parseVmess(url) {
  const raw = url.slice('vmess://'.length).trim();
  let conf;
  try { conf = JSON.parse(decodeBase64(raw)); } catch (_) { throw new Error('that vmess link is not readable'); }

  const out = {
    protocol: 'vmess',
    address: String(conf.add || ''),
    port: Number(conf.port || 443),
    uuid: String(conf.id || ''),
    encryption: conf.scy || 'auto',
    network: conf.net === 'h2' ? 'xhttp' : (conf.net || 'tcp'),
    security: conf.tls === 'tls' ? 'tls' : 'none',
    remark: String(conf.ps || '')
  };
  if (conf.path) out.wsPath = String(conf.path);
  if (out.network === 'xhttp' && conf.mode) out.xhttpMode = String(conf.mode);
  if (conf.host) out.wsHost = String(conf.host);
  if (conf.sni) out.sni = String(conf.sni);
  if (conf.fp) out.fingerprint = String(conf.fp);
  if (out.network === 'grpc' && conf.path) out.grpcServiceName = String(conf.path);
  return out;
}

/** ss:// is base64 of method:password, or the same in userinfo form. */
function parseShadowsocks(url) {
  let body = url.slice('ss://'.length).trim();
  const hash = body.indexOf('#');
  const remark = hash >= 0 ? safeDecode(body.slice(hash + 1)) : '';
  if (hash >= 0) body = body.slice(0, hash);
  const q = body.indexOf('?');
  const params = new URLSearchParams(q >= 0 ? body.slice(q + 1) : '');
  if (q >= 0) body = body.slice(0, q);
  // "host:port/" - many apps put a slash after the port; it is not part of it
  body = body.replace(/\/+$/, '');

  /* the old form is one base64 blob of method:password@host:port */
  if (!body.includes('@')) body = decodeBase64(safeDecode(body)).trim();
  const at = body.lastIndexOf('@');
  if (at < 0) throw new Error('that shadowsocks link is missing its server');

  let userinfo = safeDecode(body.slice(0, at));
  if (!userinfo.includes(':')) userinfo = decodeBase64(userinfo);
  const colon = userinfo.indexOf(':');
  if (colon < 0) throw new Error('that shadowsocks link has no cipher and password');

  const hostPart = body.slice(at + 1).split('/')[0];
  const lastColon = hostPart.lastIndexOf(':');
  const port = Number(lastColon >= 0 ? hostPart.slice(lastColon + 1) : '');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`that shadowsocks link has no usable port ("${hostPart}")`);
  }

  /* a plugin (obfs, v2ray-plugin...) is a separate program Xray cannot run */
  const plugin = (params.get('plugin') || '').split(';')[0].trim();
  if (plugin && plugin !== 'none') {
    throw new Error(`it needs the "${plugin}" plugin, which Xray cannot run`);
  }

  const out = {
    protocol: 'shadowsocks',
    method: userinfo.slice(0, colon).trim().toLowerCase(),
    password: userinfo.slice(colon + 1),
    address: hostPart.slice(0, lastColon).replace(/^\[|\]$/g, ''),
    port,
    network: 'tcp',
    security: 'none',
    remark
  };
  // some apps carry a transport on shadowsocks too (type=ws&path=...)
  if (params.get('type') || params.get('security')) fromParams(params, out);
  return out;
}

/* decodeURIComponent that leaves a stray % alone instead of throwing */
function safeDecode(text) {
  try { return decodeURIComponent(text); } catch (_) { return text; }
}

/** An Xray outbound as JSON - what the other panel's clipboard holds. */
function parseOutboundJson(text) {
  let conf;
  try { conf = JSON.parse(text); } catch (_) { return null; }
  if (Array.isArray(conf)) conf = conf[0];
  if (!conf || typeof conf !== 'object') return null;
  if (conf.outbounds && conf.outbounds.length) conf = conf.outbounds[0];
  if (!conf || typeof conf.protocol !== 'string') return null;

  const stream = conf.streamSettings || {};
  const settings = conf.settings || {};
  const peer = (settings.vnext && settings.vnext[0])
    || (settings.servers && settings.servers[0])
    || settings;
  const user = (peer.users && peer.users[0]) || peer;

  const out = {
    protocol: conf.protocol,
    remark: conf.tag || '',
    address: typeof peer.address === 'string' ? peer.address : '',
    port: Number(peer.port || 0),
    uuid: user.id || '',
    password: peer.password || user.pass || '',
    username: user.user || '',
    method: peer.method || '',
    encryption: user.security || 'auto',
    flow: user.flow || '',
    network: stream.network === 'h2' ? 'xhttp' : (stream.network || 'tcp'),
    security: stream.security || 'none'
  };

  if (out.protocol === 'wireguard') {
    const remote = settings.peers?.[0];
    const endpoint = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(remote?.endpoint || '');
    if (!endpoint || settings.peers.length !== 1) throw new Error('Expected one WireGuard peer with a host and port.');
    out.address = endpoint[1];
    out.port = Number(endpoint[2]);
    out.wgPrivateKey = settings.secretKey || '';
    out.wgPeerPublicKey = remote.publicKey || '';
    out.wgPreSharedKey = remote.preSharedKey || '';
    if (Array.isArray(settings.address)) out.wgAddress = settings.address;
    out.wgMtu = settings.mtu || 1420;
  }
  if (out.protocol === 'vless') out.vlessEncryption = user.encryption || 'none';
  if (out.protocol === 'shadowsocks') out.uot = !!peer.uot;
  if (out.protocol === 'freedom') {
    out.domainStrategy = settings.domainStrategy || 'AsIs';
    out.redirect = settings.redirect || '';
  }
  if (out.protocol === 'blackhole') out.blackholeResponse = settings.response?.type || 'none';

  const ws = stream.wsSettings || stream.httpupgradeSettings || stream.xhttpSettings || {};
  if (ws.path) out.wsPath = ws.path;
  if (ws.host) out.wsHost = ws.host;
  if (ws.headers && ws.headers.Host) out.wsHost = ws.headers.Host;
  if (stream.xhttpSettings && stream.xhttpSettings.mode) out.xhttpMode = stream.xhttpSettings.mode;
  if (stream.grpcSettings) out.grpcServiceName = stream.grpcSettings.serviceName || '';

  const tls = stream.tlsSettings || {};
  if (typeof tls.pinnedPeerCertSha256 === 'string') out.pinnedPeerCertSha256 = tls.pinnedPeerCertSha256.split(',');
  if (tls.verifyPeerCertByName) out.verifyPeerCertByName = tls.verifyPeerCertByName;
  if (tls.serverName) out.sni = tls.serverName;
  if (tls.fingerprint) out.fingerprint = tls.fingerprint;
  if (tls.allowInsecure) out.allowInsecure = true;
  if (Array.isArray(tls.alpn)) out.alpn = tls.alpn;

  const reality = stream.realitySettings || {};
  if (reality.serverName) out.sni = reality.serverName;
  if (reality.publicKey) out.realityPublicKey = reality.publicKey;
  if (reality.shortId) out.realityShortId = reality.shortId;
  if (reality.spiderX) out.realitySpiderX = reality.spiderX;
  if (reality.fingerprint) out.fingerprint = reality.fingerprint;

  return out;
}

/**
 * One share link or one outbound JSON in, the fields of an outbound out.
 * Throws with something a person can act on rather than returning null.
 */
function parseShareLink(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('paste a config link or an outbound JSON first');

  const asJson = parseOutboundJson(trimmed);
  if (asJson) return asJson;

  try {
    if (trimmed.startsWith('vless://')) return parseVless(trimmed);
    if (trimmed.startsWith('trojan://')) return parseTrojan(trimmed);
    if (trimmed.startsWith('vmess://')) return parseVmess(trimmed);
    if (trimmed.startsWith('ss://')) return parseShadowsocks(trimmed);
  } catch (err) {
    throw new Error(`that link could not be read: ${err.message}`);
  }
  throw new Error('paste a vless://, vmess://, trojan:// or ss:// link, or an outbound in JSON');
}

module.exports = { parseShareLink, parseOutboundJson };
