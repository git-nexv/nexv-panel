'use strict';
/**
 * Xray-core lifecycle: render config.json from the panel model, control the
 * systemd unit, and read per-client traffic counters back out of the stats API.
 */
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const db = require('./db');
const ssKeys = require('./ss-keys');
const tunnel = require('./tunnel');
const certs = require('./certs');
const online = require('./online');
const membership = require('./membership');
const sharedport = require('./sharedport');

const XRAY_BIN = process.env.NEXV_XRAY_BIN || '/usr/local/bin/xray';
const XRAY_CONFIG = process.env.NEXV_XRAY_CONFIG || '/usr/local/etc/xray/config.json';
const NEXV_CLI = process.env.NEXV_CLI || '/usr/local/bin/nexv';
const ACCESS_LOG = process.env.NEXV_XRAY_ACCESS_LOG || '/var/log/xray/access.log';
const XRAY_SERVICE = process.env.NEXV_XRAY_SERVICE || 'xray';
const API_PORT = 62789;
/*
 * A local proxy the panel's own Telegram bot speaks through.
 *
 * A server in Iran cannot reach api.telegram.org, so a bot running on one
 * never comes up at all - but the same box already has working outbounds
 * abroad, because that is what it sells. This inbound is a door onto one of
 * them: it listens on the loopback only, and a routing rule pins everything
 * arriving at it to the outbound the admin picked. It exists only while they
 * have picked one.
 */
const BOT_PROXY_PORT = 62790;

/**
 * Protocols that are not Xray's at all.
 *
 * MTProto is Telegram's own, and Xray-core removed it years ago - a config
 * with an `mtproto` inbound in it is one Xray refuses to start on. It is in
 * the panel's protocol list all the same, because from the admin's side it is
 * exactly what an inbound is: a port, a disguise, something clients connect
 * to, listed with the rest. What is behind it is a second daemon the panel
 * runs, and the one rule that makes this safe is here: these never reach the
 * generated config.
 */
const FOREIGN_PROTOCOLS = ['mtproto'];

function isForeign(inb) {
  return FOREIGN_PROTOCOLS.includes(String(inb && inb.protocol || ''));
}

/** Inbound protocols the panel can configure. */
const INBOUND_PROTOCOLS = [
  'vless', 'vmess', 'trojan', 'shadowsocks',
  'socks', 'http', 'dokodemo-door', 'wireguard', 'mtproto'
];

/** Outbound protocols the panel can configure. */
const OUTBOUND_PROTOCOLS = [
  'freedom', 'blackhole', 'dns',
  'vless', 'vmess', 'trojan', 'shadowsocks',
  'socks', 'http', 'wireguard'
];

/** Protocols that carry per-user accounts, so the Clients page applies to them. */
const CLIENT_PROTOCOLS = ['vless', 'vmess', 'trojan', 'shadowsocks', 'socks', 'http', 'wireguard'];

/** Protocols whose clients get a shareable subscription link. */
const LINK_PROTOCOLS = ['vless', 'vmess', 'trojan', 'shadowsocks', 'socks'];

function run(cmd, args, timeout = 15000, env = null) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8', env: env || process.env }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (err.code ?? 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
        failure: err ? err.message : ''
      });
    });
  });
}

/**
 * What actually went wrong, in words.
 *
 * Xray prints the reason a config was rejected on stdout, not stderr, so
 * reporting stderr alone left the panel showing Node's own
 * "Command failed: /usr/local/bin/xray run -test ..." - which says nothing at
 * all. The reason is the line that names it, usually the last one.
 */
function messageOf(result) {
  const lines = `${result.stdout || ''}\n${result.stderr || ''}`
    .split('\n')
    .map((line) => line.replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} /, '').trim())
    .filter(Boolean);

  const blamed = lines.filter((line) => /failed|error|panic|denied|invalid|unable|refus/i.test(line));
  const best = blamed[blamed.length - 1] || lines[lines.length - 1] || '';
  // "Failed to start: main: failed to load config files: [...] > the real reason"
  const detail = best.includes(' > ') ? best.slice(best.lastIndexOf(' > ') + 3).trim() : best;
  return (detail || result.failure || '').slice(0, 300);
}

/** systemd is absent in some containers; degrade to config-only mode there. */
let systemdWarned = false;
function hasSystemd() {
  // the canonical check: systemd creates this directory only when it is PID 1.
  // The path is settable so the service handling can be exercised off a box
  // that runs systemd for real.
  const available = fs.existsSync(process.env.NEXV_SYSTEMD_DIR || '/run/systemd/system');
  if (!available && !systemdWarned) {
    systemdWarned = true;
    console.warn('[xray] systemd unavailable - config is written but the service is not managed');
  }
  return available;
}

/**
 * TLS for an inbound. A certificate is taken either from files on disk or
 * pasted inline; inline wins when present, because someone who pasted a
 * certificate meant to use it.
 */
function tlsSettings(inb, net) {
  const alpn = (inb.alpn && inb.alpn.length)
    ? inb.alpn
    : (net === 'grpc' ? ['h2'] : ['h2', 'http/1.1']);

  const certificate = () => {
    const base = {
      ocspStapling: Number(inb.ocspStapling || 0),
      usage: inb.certUsage || 'encipherment',
      oneTimeLoading: !!inb.certOneTimeLoading
    };
    // only meaningful when the certificate is being issued by xray itself
    if (base.usage === 'issue' && inb.certBuildChain) base.buildChain = true;
    if (inb.certContent && inb.keyContent) {
      return [Object.assign(base, {
        certificate: String(inb.certContent).split('\n'),
        key: String(inb.keyContent).split('\n')
      })];
    }
    const cert = inb.certFile || db.settings.certFile;
    const key = inb.keyFile || db.settings.keyFile;
    if (!cert || !key) return [];
    /* xray may not be allowed to open the file the admin named; hand it a copy
       it can read rather than a path that dies at startup */
    const usable = certs.forXray(cert, key, serviceOwner());
    return [Object.assign(base, { certificateFile: usable.cert, keyFile: usable.key })];
  };

  const out = {
    serverName: inb.sni || db.settings.domain || '',
    minVersion: inb.tlsMinVersion || '1.2',
    maxVersion: inb.tlsMaxVersion || '1.3',
    rejectUnknownSni: !!inb.rejectUnknownSni,
    alpn,
    certificates: certificate()
  };
  if (inb.cipherSuites) out.cipherSuites = inb.cipherSuites;
  if (inb.curvePreferences && inb.curvePreferences.length) out.curvePreferences = inb.curvePreferences;
  if (inb.masterKeyLog) out.masterKeyLog = inb.masterKeyLog;
  if (inb.echServerKeys) out.echServerKeys = inb.echServerKeys;
  if (inb.disableSystemRoot) out.disableSystemRoot = true;
  if (inb.enableSessionResumption) out.enableSessionResumption = true;
  if (inb.verifyPeerCertInNames) {
    out.verifyPeerCertInNames = String(inb.verifyPeerCertInNames)
      .split(',').map((n) => n.trim()).filter(Boolean);
  }
  if (inb.echForceQuery) out.echForceQuery = inb.echForceQuery;
  if (inb.fingerprint || inb.echConfigList || inb.tlsAllowInsecure) {
    out.settings = {};
    if (inb.fingerprint) out.settings.fingerprint = inb.fingerprint;
    if (inb.echConfigList) out.settings.echConfigList = inb.echConfigList;
    if (inb.tlsAllowInsecure) out.settings.allowInsecure = true;
  }
  return out;
}

/**
 * Headers, in the two shapes Xray actually wants.
 *
 * They are not the same shape, which is easy to get wrong and impossible to
 * guess: the HTTP disguise on a raw TCP inbound takes {name: [value]}, because
 * a disguised request may repeat a header; websocket, httpupgrade and xhttp
 * take {name: value}, a plain string, and reject the array outright. Both are
 * built from the same list of {name, value} rows the form collects.
 */
function headerRows(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({ name: String((row && row.name) || '').trim(), value: String((row && row.value) || '') }))
    .filter((row) => row.name);
}

/** {name: [value]} - the TCP disguise only. */
function headerObject(rows) {
  const out = {};
  for (const row of headerRows(rows)) out[row.name] = [row.value];
  return out;
}

/** {name: value} - websocket, httpupgrade and xhttp. */
function headerMap(rows) {
  const out = {};
  for (const row of headerRows(rows)) out[row.name] = row.value;
  return out;
}

/** Only the keys somebody actually filled in; Xray has its own defaults. */
function pruned(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '' || Number.isNaN(v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Low-level socket options, the ones that are set on the listening socket
 * rather than on the protocol. Written only when the switch is on, because an
 * empty sockopt block changes Xray's behaviour on some of these.
 */
function sockoptSettings(inb) {
  const o = inb.sockopt || {};
  if (!inb.sockoptEnabled) return null;
  const out = pruned({
    mark: Number(o.mark) || undefined,
    tcpKeepAliveInterval: Number(o.tcpKeepAliveInterval) || undefined,
    tcpKeepAliveIdle: Number(o.tcpKeepAliveIdle) || undefined,
    tcpMaxSeg: Number(o.tcpMaxSeg) || undefined,
    tcpUserTimeout: Number(o.tcpUserTimeout) || undefined,
    tcpWindowClamp: Number(o.tcpWindowClamp) || undefined,
    domainStrategy: o.domainStrategy || undefined,
    tcpcongestion: o.tcpcongestion || undefined,
    tproxy: o.tproxy && o.tproxy !== 'off' ? o.tproxy : undefined,
    dialerProxy: o.dialerProxy || undefined,
    interfaceName: o.interfaceName || undefined
  });
  // switches are written even when false only if they were turned on once
  if (o.acceptProxyProtocol) out.acceptProxyProtocol = true;
  if (o.tcpFastOpen) out.tcpFastOpen = true;
  if (o.tcpMptcp) out.tcpMptcp = true;
  if (o.penetrate) out.penetrate = true;
  if (o.V6Only) out.V6Only = true;
  return Object.keys(out).length ? out : null;
}

/** The HTTP disguise on a raw TCP inbound: a request and a response shape. */
function tcpHeader(inb) {
  if (inb.tcpType !== 'http') return { type: 'none' };
  const req = inb.tcpRequest || {};
  const res = inb.tcpResponse || {};
  const paths = Array.isArray(req.path) ? req.path.filter(Boolean) : [];
  return {
    type: 'http',
    request: {
      version: req.version || '1.1',
      method: req.method || 'GET',
      path: paths.length ? paths : ['/'],
      headers: headerObject(req.headers)
    },
    response: {
      version: res.version || '1.1',
      status: String(res.status || '200'),
      reason: res.reason || 'OK',
      headers: headerObject(res.headers)
    }
  };
}

function streamSettings(inb) {
  const net = inb.network || 'tcp';
  const s = { network: net, security: inb.security || 'none' };

  if (net === 'ws') {
    s.wsSettings = { path: inb.wsPath || '/' };
    if (inb.wsHost) s.wsSettings.host = inb.wsHost;
    if (inb.wsAcceptProxyProtocol) s.wsSettings.acceptProxyProtocol = true;
    if (Number(inb.wsHeartbeatPeriod)) s.wsSettings.heartbeatPeriod = Number(inb.wsHeartbeatPeriod);
    const headers = headerMap(inb.wsHeaders);
    if (Object.keys(headers).length) s.wsSettings.headers = headers;
  } else if (net === 'grpc') {
    s.grpcSettings = { serviceName: inb.grpcServiceName || '', multiMode: !!inb.grpcMultiMode };
    if (inb.grpcAuthority) s.grpcSettings.authority = inb.grpcAuthority;
  } else if (net === 'httpupgrade') {
    s.httpupgradeSettings = { path: inb.wsPath || '/', host: inb.wsHost || '' };
    if (inb.wsAcceptProxyProtocol) s.httpupgradeSettings.acceptProxyProtocol = true;
    const headers = headerMap(inb.wsHeaders);
    if (Object.keys(headers).length) s.httpupgradeSettings.headers = headers;
  } else if (net === 'xhttp') {
    s.xhttpSettings = { path: inb.wsPath || '/', host: inb.wsHost || '', mode: inb.xhttpMode || 'auto' };
    // all optional; xray falls back to its own defaults when they are absent
    if (inb.xhttpMaxUploadSize) s.xhttpSettings.scMaxEachPostBytes = String(inb.xhttpMaxUploadSize);
    if (inb.xhttpMaxBufferedUpload) s.xhttpSettings.scMaxBufferedPosts = Number(inb.xhttpMaxBufferedUpload);
    if (inb.xhttpMinUploadInterval) s.xhttpSettings.scMinPostsIntervalMs = String(inb.xhttpMinUploadInterval);
    if (inb.xhttpMaxHeaderBytes) s.xhttpSettings.headerBytes = Number(inb.xhttpMaxHeaderBytes);
    if (inb.xhttpStreamUpServerSecs) s.xhttpSettings.scStreamUpServerSecs = String(inb.xhttpStreamUpServerSecs);
    if (inb.xhttpPaddingBytes) s.xhttpSettings.xPaddingBytes = String(inb.xhttpPaddingBytes);
    if (inb.xhttpNoSSEHeader) s.xhttpSettings.noSSEHeader = true;
    const headers = headerMap(inb.wsHeaders);
    if (Object.keys(headers).length) s.xhttpSettings.headers = headers;
  } else if (net === 'kcp') {
    s.kcpSettings = Object.assign(
      { seed: inb.kcpSeed || '', header: { type: inb.kcpHeader || 'none' } },
      pruned({
        mtu: Number(inb.kcpMtu) || undefined,
        tti: Number(inb.kcpTti) || undefined,
        uplinkCapacity: Number(inb.kcpUplink) || undefined,
        downlinkCapacity: Number(inb.kcpDownlink) || undefined,
        readBufferSize: Number(inb.kcpReadBuffer) || undefined,
        writeBufferSize: Number(inb.kcpWriteBuffer) || undefined
      })
    );
    // congestion is a boolean, so it cannot go through pruned()
    if (inb.kcpCongestion) s.kcpSettings.congestion = true;
  } else {
    s.tcpSettings = { header: tcpHeader(inb) };
    if (inb.tcpAcceptProxyProtocol) s.tcpSettings.acceptProxyProtocol = true;
  }

  const sockopt = sockoptSettings(inb);
  if (sockopt) s.sockopt = sockopt;

  if (s.security === 'tls') {
    s.tlsSettings = tlsSettings(inb, net);
  } else if (s.security === 'reality') {
    const r = inb.reality || {};
    s.realitySettings = {
      show: !!r.show,
      dest: r.dest || 'www.cloudflare.com:443',
      xver: Number(r.xver) || 0,
      serverNames: (r.serverNames && r.serverNames.length ? r.serverNames : ['www.cloudflare.com']),
      privateKey: r.privateKey || '',
      shortIds: (r.shortIds && r.shortIds.length ? r.shortIds : ['']),
      fingerprint: r.fingerprint || 'chrome'
    };
    Object.assign(s.realitySettings, pruned({
      maxTimeDiff: Number(r.maxTimeDiff) || undefined,
      minClientVer: r.minClientVer || undefined,
      maxClientVer: r.maxClientVer || undefined,
      spiderX: r.spiderX || undefined,
      mldsa65Seed: r.mldsa65Seed || undefined
    }));
  }
  return s;
}

function inboundSettings(inb, clients) {
  const active = clients.filter((c) => c.enable !== false
    /* not isOverIpLimit: an account in too many places keeps serving the
       devices that were there first, and the extra ones are refused by a
       routing rule instead - see ipSeats() */
    && !isExpired(c) && !isOverQuota(c));
  switch (inb.protocol) {
    case 'vless':
      return {
        clients: active.map((c) => ({ id: c.uuid, email: clientTag(c), flow: c.flow || '' })),
        decryption: 'none',
        fallbacks: inb.fallbacks || []
      };
    case 'vmess':
      return {
        clients: active.map((c) => ({ id: c.uuid, email: clientTag(c), alterId: 0 }))
      };
    case 'trojan':
      return {
        clients: active.map((c) => ({ password: c.password || c.uuid, email: clientTag(c) })),
        fallbacks: inb.fallbacks || []
      };
    case 'shadowsocks': {
      /*
       * The two families want the cipher in different places, and getting it
       * wrong is not a warning - Xray refuses to start with "unsupported cipher
       * method:" and an empty name. ss-2022 takes it on the inbound and rejects
       * it on a client; everything older takes it on each client and ignores
       * the inbound's.
       */
      const method = inb.method || '2022-blake3-aes-128-gcm';
      const is2022 = method.startsWith('2022-');
      return {
        method,
        password: inb.password || '',
        network: inb.ssNetwork || 'tcp,udp',
        ivCheck: !!inb.ssIvCheck,
        clients: active.map((c) => {
          const entry = { password: ssKeys.passwordFor(c, method), email: clientTag(c) };
          if (!is2022) entry.method = method;
          return entry;
        })
      };
    }
    case 'socks':
      // with no accounts the inbound would be an open proxy, so require auth
      return {
        auth: active.length ? 'password' : 'noauth',
        accounts: active.map((c) => ({ user: c.email, pass: c.password || c.uuid })),
        udp: inb.udp !== false,
        ip: inb.udp !== false ? (inb.listen && inb.listen !== '0.0.0.0' ? inb.listen : '127.0.0.1') : undefined
      };
    case 'http':
      return {
        accounts: active.map((c) => ({ user: c.email, pass: c.password || c.uuid })),
        allowTransparent: !!inb.allowTransparent
      };
    case 'dokodemo-door': {
      const out = {
        address: inb.targetAddress || '127.0.0.1',
        port: Number(inb.targetPort || 0) || undefined,
        network: inb.targetNetwork || 'tcp,udp',
        followRedirect: !!inb.followRedirect
      };
      /* port -> address, for forwarding a range of ports to different places */
      const map = {};
      for (const row of (inb.portMap || [])) {
        const from = String((row && row.name) || '').trim();
        if (from) map[from] = String((row && row.value) || '');
      }
      if (Object.keys(map).length) out.portMap = map;
      return out;
    }
    case 'wireguard': {
      const out = {
        secretKey: inb.wgPrivateKey || '',
        mtu: Number(inb.wgMtu || 1420),
        peers: active.map((c) => {
          const peer = {
            publicKey: c.wgPublicKey || '',
            allowedIPs: (c.wgAllowedIPs && c.wgAllowedIPs.length)
              ? c.wgAllowedIPs
              : ['0.0.0.0/0', '::/0']
          };
          if (c.wgPresharedKey) peer.preSharedKey = c.wgPresharedKey;
          if (Number(c.wgKeepAlive)) peer.keepAlive = Number(c.wgKeepAlive);
          return peer;
        }).filter((p) => p.publicKey)
      };
      if (inb.wgNoKernelTun) out.noKernelTun = true;
      return out;
    }
    default:
      return { clients: [] };
  }
}

/**
 * The stream settings of an OUTBOUND, which are not the stream settings of an
 * inbound wearing a different hat.
 *
 * This was the bug behind "outbounds do not work". An outbound was rendered
 * with streamSettings(), the function that builds the listening side: for TLS
 * it emitted a certificate list, and for REALITY the server's own private key,
 * dest and serverNames. Xray wants the opposite of each - the name to ask for,
 * the peer's public key, one short id - so an outbound pointed at a REALITY
 * inbound on another server could not connect at all, whatever was typed into
 * it. The two sides are written out separately now.
 */
function outboundStream(out) {
  const net = out.network || 'tcp';
  const security = out.security || 'none';
  const s = { network: net, security };

  if (net === 'ws') {
    s.wsSettings = { path: out.wsPath || '/' };
    if (out.wsHost) s.wsSettings.headers = { Host: out.wsHost };
  } else if (net === 'httpupgrade') {
    s.httpupgradeSettings = { path: out.wsPath || '/' };
    if (out.wsHost) s.httpupgradeSettings.host = out.wsHost;
  } else if (net === 'xhttp') {
    s.xhttpSettings = { path: out.wsPath || '/', mode: out.xhttpMode || 'auto' };
    if (out.wsHost) s.xhttpSettings.host = out.wsHost;
  } else if (net === 'grpc') {
    s.grpcSettings = { serviceName: out.grpcServiceName || '' };
    if (out.grpcMultiMode) s.grpcSettings.multiMode = true;
  } else if (net === 'kcp') {
    s.kcpSettings = { header: { type: out.kcpHeader || 'none' } };
    if (out.kcpSeed) s.kcpSettings.seed = out.kcpSeed;
  }

  if (security === 'tls') {
    s.tlsSettings = {
      serverName: out.sni || out.address || '',
      fingerprint: out.fingerprint || 'chrome'
    };
    // newer Xray refuses allowInsecure: true (it wants pcs/vcn instead), so send it only when asked
    if (out.allowInsecure) s.tlsSettings.allowInsecure = true;
    if (out.alpn && out.alpn.length) s.tlsSettings.alpn = out.alpn;
    if (out.pinnedPeerCertSha256 && out.pinnedPeerCertSha256.length) {
      // Xray reads this as one string of hex hashes, comma separated
      s.tlsSettings.pinnedPeerCertSha256 = [].concat(out.pinnedPeerCertSha256).join(',');
    }
    if (out.verifyPeerCertByName) s.tlsSettings.verifyPeerCertByName = out.verifyPeerCertByName;
  } else if (security === 'reality') {
    s.realitySettings = {
      serverName: out.sni || '',
      fingerprint: out.fingerprint || 'chrome',
      publicKey: out.realityPublicKey || '',
      shortId: out.realityShortId || '',
      spiderX: out.realitySpiderX || '/'
    };
  }
  return s;
}

/*
 * Nested or flat outbound settings.
 *
 * Newer Xray removed the nested "vnext" (VLESS, VMess) and "servers" (Trojan,
 * Shadowsocks, SOCKS, HTTP) outbound settings and refuses a config that still
 * has them: "settings.vnext has been removed and migrated to flat settings".
 * Older Xray only knows the nested form. Each protocol moved in its own
 * release, so the installed binary is asked once per protocol with a nested
 * sample, and again after an in-place Xray update. A config test never starts
 * listeners or contacts the sample address.
 */
const PROBE_ID = '27848739-7e62-4138-9fd3-098a63964b6b';
const NESTED_SAMPLES = {
  vless: { vnext: [{ address: '192.0.2.1', port: 443, users: [{ id: PROBE_ID, encryption: 'none' }] }] },
  vmess: { vnext: [{ address: '192.0.2.1', port: 443, users: [{ id: PROBE_ID, alterId: 0, security: 'auto' }] }] },
  trojan: { servers: [{ address: '192.0.2.1', port: 443, password: 'probe' }] },
  shadowsocks: { servers: [{ address: '192.0.2.1', port: 1080, method: 'aes-256-gcm', password: 'probe' }] },
  socks: { servers: [{ address: '192.0.2.1', port: 1080 }] },
  http: { servers: [{ address: '192.0.2.1', port: 8080 }] }
};
let outboundFormat = { key: null, flat: {} };
function needsFlatSettings(protocol = 'shadowsocks') {
  if (!NESTED_SAMPLES[protocol]) return false;
  let stat;
  try { stat = fs.statSync(XRAY_BIN); } catch { return false; }
  const key = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  if (outboundFormat.key !== key) outboundFormat = { key, flat: {} };
  if (protocol in outboundFormat.flat) return outboundFormat.flat[protocol];
  let flat = false;
  try {
    execFileSync(XRAY_BIN, ['run', '-test', '-config', 'stdin:'], {
      input: JSON.stringify({ outbounds: [{ protocol, settings: NESTED_SAMPLES[protocol] }] }), timeout: 3000, stdio: 'pipe'
    });
  } catch (err) {
    if (/migrated to flat/i.test(`${err.stdout} ${err.stderr}`)) flat = true;
    // no answer in time says nothing about the format: ask again next time
    else if (err.code === 'ETIMEDOUT' || err.signal) return false;
  }
  outboundFormat.flat[protocol] = flat;
  return flat;
}

/*
 * One server with its (single) user, nested the old way or flat the new way.
 * The flat form carries the user's fields next to the address: VLESS/VMess
 * "id", SOCKS/HTTP "user"/"pass".
 */
function peerSettings(protocol, server, user, listKey) {
  if (needsFlatSettings(protocol)) return Object.assign({}, server, user || {});
  const nested = Object.assign({}, server);
  if (user) nested.users = [user];
  return { [listKey]: [nested] };
}

/** Render one stored outbound into the shape xray expects. */
function outboundConfig(out) {
  const stream = () => {
    const s = outboundStream(out);
    // an outbound with plain tcp and no security needs no streamSettings at all
    if (s.network === 'tcp' && s.security === 'none') return undefined;
    return s;
  };
  const host = out.address || '';
  const port = Number(out.port || 0);

  switch (out.protocol) {
    case 'freedom':
      return {
        tag: out.tag,
        protocol: 'freedom',
        settings: {
          domainStrategy: out.domainStrategy || 'AsIs',
          redirect: out.redirect || undefined
        }
      };
    case 'blackhole':
      return {
        tag: out.tag,
        protocol: 'blackhole',
        settings: { response: { type: out.blackholeResponse || 'none' } }
      };
    case 'dns':
      return { tag: out.tag, protocol: 'dns', settings: {} };
    case 'vless':
      return {
        tag: out.tag,
        protocol: 'vless',
        settings: peerSettings('vless', { address: host, port },
          { id: out.uuid || '', encryption: out.vlessEncryption || 'none', flow: out.flow || '' }, 'vnext'),
        streamSettings: stream()
      };
    case 'vmess':
      return {
        tag: out.tag,
        protocol: 'vmess',
        settings: needsFlatSettings('vmess')
          ? { address: host, port, id: out.uuid || '', security: out.encryption || 'auto' }
          : { vnext: [{ address: host, port, users: [{ id: out.uuid || '', alterId: 0, security: out.encryption || 'auto' }] }] },
        streamSettings: stream()
      };
    case 'trojan':
      return {
        tag: out.tag,
        protocol: 'trojan',
        settings: peerSettings('trojan', { address: host, port, password: out.password || '' }, null, 'servers'),
        streamSettings: stream()
      };
    case 'shadowsocks': {
      const server = {
        address: host,
        port,
        method: out.method || 'aes-256-gcm',
        password: out.password || '',
        uot: !!out.uot
      };
      return {
        tag: out.tag,
        protocol: 'shadowsocks',
        settings: needsFlatSettings('shadowsocks') ? server : { servers: [server] },
        streamSettings: stream()
      };
    }
    case 'socks':
      return {
        tag: out.tag,
        protocol: 'socks',
        settings: peerSettings('socks', { address: host, port },
          out.username ? { user: out.username, pass: out.password || '' } : null, 'servers'),
        streamSettings: stream()
      };
    case 'http':
      return {
        tag: out.tag,
        protocol: 'http',
        settings: peerSettings('http', { address: host, port },
          out.username ? { user: out.username, pass: out.password || '' } : null, 'servers'),
        streamSettings: stream()
      };
    case 'wireguard':
      return {
        tag: out.tag,
        protocol: 'wireguard',
        settings: {
          secretKey: out.wgPrivateKey || '',
          address: (out.wgAddress && out.wgAddress.length) ? out.wgAddress : ['10.0.0.2/32'],
          mtu: Number(out.wgMtu || 1420),
          peers: [{
            publicKey: out.wgPeerPublicKey || '',
            endpoint: host && port ? `${host}:${port}` : '',
            allowedIPs: ['0.0.0.0/0', '::/0'],
            preSharedKey: out.wgPreSharedKey || undefined
          }]
        }
      };
    default:
      return null;
  }
}

/** Turn a stored routing rule into an xray routing rule, dropping empty fields. */
function routingRule(rule) {
  const list = (value) => {
    if (Array.isArray(value)) return value.filter(Boolean);
    const parts = String(value || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    return parts.length ? parts : undefined;
  };
  const out = {
    type: 'field',
    outboundTag: rule.outboundTag || 'direct',
    domain: list(rule.domain),
    ip: list(rule.ip),
    port: rule.port ? String(rule.port) : undefined,
    sourcePort: rule.sourcePort ? String(rule.sourcePort) : undefined,
    network: rule.network || undefined,
    protocol: list(rule.protocol),
    source: list(rule.source),
    user: list(rule.user),
    inboundTag: list(rule.inboundTag)
  };
  for (const key of Object.keys(out)) {
    if (out[key] === undefined) delete out[key];
  }
  // a rule with no condition would swallow every connection
  const hasCondition = ['domain', 'ip', 'port', 'sourcePort', 'network', 'protocol', 'source', 'user', 'inboundTag']
    .some((key) => out[key] !== undefined);
  return hasCondition ? out : null;
}

/** Stats keys are per-email, so the tag must be unique across all inbounds. */
/**
 * Can Xray write its access log where we expect it?
 *
 * Pointing `log.access` at a path the service user cannot write makes Xray
 * refuse to start, so this never assumes: the directory is created when the
 * panel runs as root, and the setting is skipped entirely when it cannot be.
 */
function accessLogUsable() {
  const dir = path.dirname(ACCESS_LOG);
  try {
    if (!fs.existsSync(dir)) return false;
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch (_) { return false; }
}

/** Make the log directory, owned by whoever xray runs as. Best effort. */
async function ensureAccessLog() {
  const dir = path.dirname(ACCESS_LOG);
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    if (!fs.existsSync(ACCESS_LOG)) fs.writeFileSync(ACCESS_LOG, '', { mode: 0o644 });
    const user = await serviceUser();
    if (user && user !== 'root' && process.getuid && process.getuid() === 0) {
      await run('chown', ['-R', `${user}:`, dir], 8000);
    }
    return accessLogUsable();
  } catch (err) {
    console.error('[xray] cannot prepare the access log:', err.message);
    return false;
  }
}

function clientTag(c) {
  return `${c.email}#${c.id.slice(0, 8)}`;
}

/*
 * When a deadline is a deadline.
 *
 * Three shapes reach this from outside and only one of them is ours:
 *
 *   a millisecond timestamp  what this panel writes
 *   a second timestamp       what some panels export, and what an API client
 *                            written against a different panel sends. Read as
 *                            milliseconds it is a date in 1970, so the client
 *                            reads as expired while the page shows a quota of
 *                            Unlimited and a date nobody set - which is
 *                            exactly how a working config comes to be labelled
 *                            Expired
 *   a negative number        3x-ui's "this many milliseconds once it starts".
 *                            It is a length, not a date, and nothing has
 *                            started, so it is not a deadline at all
 *
 * Anything that is not a finite positive number is no deadline either. The
 * cutoff is the year 2001 in milliseconds: no deadline this panel ever wrote
 * is below it, and every second-timestamp from now until the year 33000 is.
 */
const MS_FLOOR = 1000000000000;        // 2001-09-09, in milliseconds

function deadlineOf(c) {
  const raw = Number(c && c.expiryTime);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw < MS_FLOOR ? raw * 1000 : raw;
}

function isExpired(c) {
  const at = deadlineOf(c);
  return !!at && at < Date.now();
}

/**
 * Put every deadline in the store into milliseconds, once.
 *
 * `deadlineOf` reads the odd shapes correctly, but it is one function and
 * there are a dozen other places - the subscription headers, the bot's "how
 * long is left", the dashboard's next-expiry - that compare the stored number
 * directly. Teaching all of them the same trick would mean the next one added
 * gets it wrong. So the value is corrected where it lives, at startup, and
 * everything downstream goes on reading a plain millisecond timestamp.
 *
 * A negative one is 3x-ui's way of writing "this long once it starts", which
 * is what this panel calls startAfterFirstUse plus a number of days, so it is
 * written that way instead of being thrown away.
 */
function repairClocks(db) {
  const d = db.data;
  let seconds = 0;
  let durations = 0;

  for (const list of [d.clients || [], d.inbounds || []]) {
    for (const c of list) {
      const raw = Number(c.expiryTime);
      if (!Number.isFinite(raw) || raw === 0) continue;
      if (raw < 0) {
        const days = Math.round(-raw / 86400000);
        c.expiryTime = 0;
        if (days > 0 && !(Number(c.expiryDays) > 0)) {
          c.expiryDays = days;
          c.startAfterFirstUse = true;
        }
        durations++;
      } else if (raw < MS_FLOOR) {
        c.expiryTime = raw * 1000;
        seconds++;
      }
    }
  }

  if (seconds || durations) {
    db.saveNow();
    (d.logs = d.logs || []).unshift({ at: Date.now(), type: 'client',
      message: `Fixed ${seconds + durations} expiry date(s) that were stored in another panel's format`
        + `${seconds ? ` - ${seconds} in seconds rather than milliseconds, which read as 1970 and`
          + ' therefore as expired' : ''}` });
    if (d.logs.length > 500) d.logs.length = 500;
  }
  return { seconds, durations };
}

function isOverQuota(c) {
  if (!c.totalGB || c.totalGB <= 0) return false;
  return (c.up || 0) + (c.down || 0) >= c.totalGB * 1024 ** 3;
}

/**
 * An inbound can carry a cap and an expiry of its own, the way 3x-ui's does.
 *
 * It is not the sum of its clients' caps: it is the port itself going quiet -
 * useful for a trial inbound, or a box rented by the month. The same two tests
 * a client gets, against the inbound's own figures.
 */
function inboundDead(inb) {
  if (isExpired(inb)) return 'expired';
  if (isOverQuota(inb)) return 'out of quota';
  return '';
}

/**
 * More places at once than this client is allowed.
 *
 * The field has been on the client form all along and did nothing whatsoever -
 * a limit the panel collected, displayed, and never applied. It counts the
 * addresses seen in the last five minutes, which is the same list the Clients
 * page shows behind the green dot, so what disables an account is exactly what
 * the admin can see. Zero means no limit, and that is the default.
 */
/*
 * Which of this client's addresses hold a seat, and which are the extras.
 *
 * The limit is meant to stop one subscription being shared around, and the
 * way it did that was to disable the whole client - so the person who was
 * already connected lost their service because somebody else had pasted
 * their link somewhere. That punishes the customer for the copy. What it
 * should do, and now does, is let the devices that were there first carry
 * on and give the extra one nothing.
 *
 * Seats go to the addresses seen earliest, so a phone that is already
 * connected keeps working and the app opened afterwards is the one that is
 * refused. Nothing is written down: the seats are read from the same
 * five-minute window the Clients page shows, which means what the admin sees
 * is exactly what is enforced, a seat frees itself when a device really stops
 * using it, and the admin can free one by hand by removing the address.
 */
function ipSeats(c) {
  const limit = Number(c.limitIp || 0);
  const out = { limit, allowed: [], blocked: [], exempt: [] };
  const seen = online.forTag(clientTag(c)).ips;
  if (!seen.length) return out;

  const netfilter = require('./netfilter');
  const counted = [];
  for (const entry of seen) {
    /* addresses on the allowlist never count and are never blocked: one
       shared office address is one address to the server and thirty people
       to whoever is paying, and without this a limit of two is unusable
       behind any NAT.

       The list holds a record per address, not a bare string; passing the
       whole record stringified it to "[object Object]", which matches no
       rule anybody could write, so the allowlist never once exempted
       anything. */
    if (netfilter.ipLimitExempt(entry.ip)) out.exempt.push(entry.ip);
    else counted.push(entry);
  }
  if (!limit || limit <= 0) {
    out.allowed = counted.map((e) => e.ip);
    return out;
  }

  /* oldest first: whoever was here before the limit was reached keeps the
     seat. forTag sorts by most recent, which is the opposite of what the
     question needs. */
  counted.sort((a, b) => (a.first || a.at || 0) - (b.first || b.at || 0));
  out.allowed = counted.slice(0, limit).map((e) => e.ip);
  out.blocked = counted.slice(limit).map((e) => e.ip);
  return out;
}

/**
 * Is this client in more places than it is allowed?
 *
 * Still asked, and still shown on the Clients page - but it no longer
 * disables anybody. It means "there is an address being refused", which is
 * worth seeing; it is not a reason to take the service away from the device
 * that was there first.
 */
function isOverIpLimit(c) {
  const limit = Number(c.limitIp || 0);
  if (!limit || limit <= 0) return false;
  return ipSeats(c).blocked.length > 0;
}

/*
 * The rules that actually refuse the extra devices.
 *
 * One rule per client that has an address over its limit, matching that
 * client's own name and that address together - Xray ANDs the conditions in
 * a rule - so the traffic from that one device, on that one account, goes to
 * the blackhole. Everybody else on the same address, and every other device
 * on the same account, is untouched.
 *
 * This is the whole of the enforcement. There is no "cut the client off"
 * any more.
 */
function ipBlockRules(d) {
  const rules = [];
  for (const c of (d.clients || [])) {
    if (c.enable === false || c.autoDisabled) continue;
    if (!(Number(c.limitIp) > 0)) continue;
    const seats = ipSeats(c);
    if (!seats.blocked.length) continue;
    rules.push({
      type: 'field',
      user: [clientTag(c)],
      source: seats.blocked,
      outboundTag: 'blocked'
    });
  }
  return rules;
}

/** What the blocking rules come to, so a change can be noticed cheaply. */
function ipBlockPrint(d) {
  return ipBlockRules(d).map((r) => `${r.user[0]}:${r.source.join(',')}`).sort().join('|');
}

/** RFC1918 + loopback + link-local; keeps clients from reaching the server's own LAN. */
const PRIVATE_RANGES = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '224.0.0.0/4', '240.0.0.0/4', '::1/128', 'fc00::/7', 'fe80::/10'
];

/**
 * A stand-in that owns a shared port when none of the admin's own inbounds
 * can. It carries the certificate of the inbound it was built from so the
 * handshake succeeds, and no clients at all, so the only way past it is a
 * fallback into one of the real inbounds behind it.
 */
function portOwner(donor, fallbacks) {
  const stream = streamSettings(Object.assign({}, donor, { network: 'tcp', alpn: ['http/1.1'] }));
  return {
    tag: `share-${donor.listen || '0.0.0.0'}-${donor.port}`,
    listen: donor.listen || '0.0.0.0',
    port: Number(donor.port),
    protocol: 'vless',
    settings: { clients: [], decryption: 'none', fallbacks },
    streamSettings: stream
  };
}

/**
 * The outbound the bot's own traffic was told to take, or '' for none.
 *
 * A tag that no longer names an enabled outbound comes back empty rather than
 * being written into the config: Xray refuses a rule pointing at an outbound
 * that is not there, and that would take the whole config down - every client
 * offline because a bot setting went stale.
 */
/*
 * Switching to a backup outbound when one goes down.
 *
 * A rule with backups becomes an Xray balancer over its outbounds, and the
 * observatory tries each of them every half minute through a real request.
 * leastPing then sends the traffic to the quickest one that answered, so a
 * dead outbound drops out on its own and comes back once it answers again;
 * before anything has been measured - right after a restart - the rule's own
 * outbound is used.
 *
 * Xray picks a balancer's members by tag PREFIX: "proxy" would also take in
 * "proxy-2". A member whose tag is the start of another outbound's tag gets
 * a copy under a name nothing else begins with, so a rule only ever switches
 * between the outbounds that were ticked for it.
 *
 * Switched off, a rule simply uses its own outbound and the backups wait.
 */
const FAILOVER_PROBE_URL = 'https://www.google.com/generate_204';
const FAILOVER_INTERVAL = '30s';

function failoverPlan(d, outbounds) {
  const plan = { balancers: [], byRule: new Map(), observatory: null };
  if (d.settings.routingFailover === false) return plan;

  const present = new Map(outbounds.map((o) => [o.tag, o]));
  const watched = new Set();
  let n = 0;
  for (const rule of (d.routing || [])) {
    if (rule.enable === false) continue;
    const wanted = [rule.outboundTag || 'direct', ...(rule.backupTags || [])]
      .filter((t, i, all) => all.indexOf(t) === i && present.has(t));
    if (wanted.length < 2 || wanted[0] !== (rule.outboundTag || 'direct')) continue;
    n += 1;

    const members = wanted.map((tag, i) => {
      // the copies made here all start with "failover-", so those count as well
      const clash = 'failover-'.startsWith(tag)
        || [...present.keys()].some((other) => other !== tag && other.startsWith(tag));
      if (!clash) return tag;
      const copy = Object.assign({}, present.get(tag), { tag: `failover-${n}-${i}` });
      outbounds.push(copy);
      return copy.tag;
    });
    const tag = `failover-${n}`;
    plan.balancers.push({
      tag,
      selector: members,
      strategy: { type: 'leastPing' },
      fallbackTag: members[0]
    });
    plan.byRule.set(rule, tag);
    for (const m of members) watched.add(m);
  }
  if (watched.size) {
    plan.observatory = {
      subjectSelector: [...watched],
      probeUrl: FAILOVER_PROBE_URL,
      probeInterval: FAILOVER_INTERVAL,
      enableConcurrency: true
    };
  }
  return plan;
}

function botVia(d) {
  const tag = String(((d.bot || {}).viaOutbound) || '').trim();
  if (!tag) return '';
  if (tag === 'direct' || tag === 'blocked') return tag;
  const out = (d.outbounds || []).find((o) => o.tag === tag && o.enable !== false);
  return out ? tag : '';
}

function buildConfig() {
  const d = db.data;
  const inbounds = [
    {
      tag: 'api',
      port: API_PORT,
      listen: '127.0.0.1',
      protocol: 'dokodemo-door',
      settings: { address: '127.0.0.1' }
    }
  ];

  /* several inbounds may name the same port; one of them owns the listener
     and the rest are moved onto the loopback behind it */
  /* foreign protocols are not Xray's to serve: they are listed as inbounds on
     the panel and run by their own daemon, and putting one in this config
     would stop Xray from starting at all */
  const live = d.inbounds.filter((inb) => inb.enable !== false && !inboundDead(inb) && !isForeign(inb));
  const share = sharedport.plan(live, [API_PORT, Number(d.settings.panelPort || 0),
    Number(process.env.NEXV_PORT || 0), Number(d.settings.subPort || 0)]);

  for (const inb of live) {
    const clients = membership.clientsOn(d.clients, inb.id);
    const behind = share.moved.get(inb.id);
    const entry = {
      tag: inb.tag,
      listen: behind ? behind.listen : (inb.listen || '0.0.0.0'),
      port: behind ? behind.port : Number(inb.port),
      protocol: inb.protocol,
      settings: inboundSettings(inb, clients),
      sniffing: {
        enabled: inb.sniffing !== false,
        destOverride: (inb.sniffDestOverride && inb.sniffDestOverride.length)
          ? inb.sniffDestOverride
          : ['http', 'tls', 'quic'],
        metadataOnly: !!inb.sniffMetadataOnly,
        routeOnly: !!inb.sniffRouteOnly
      }
    };
    // wireguard and dokodemo-door carry no transport of their own
    if (inb.protocol !== 'wireguard') {
      /* the owner of the port has already unwrapped TLS, so an inbound behind
         it reads plain bytes however its own links are written */
      entry.streamSettings = streamSettings(behind ? Object.assign({}, inb, { security: 'none' }) : inb);
    }
    const adopted = share.adopt.get(inb.id);
    if (adopted && entry.settings) {
      entry.settings.fallbacks = [...(entry.settings.fallbacks || []), ...adopted];
      if (entry.streamSettings && entry.streamSettings.tlsSettings) {
        entry.streamSettings.tlsSettings.alpn = ['http/1.1'];
      }
    }
    inbounds.push(entry);
  }

  for (const own of share.owners) inbounds.push(portOwner(own.donor, own.fallbacks));

  const via = botVia(d);
  if (via) {
    inbounds.push({
      tag: 'bot-via',
      listen: '127.0.0.1',
      port: BOT_PROXY_PORT,
      protocol: 'http',
      settings: { allowTransparent: false }
    });
  }

  const builtin = [
    { tag: 'direct', protocol: 'freedom', settings: {} },
    { tag: 'blocked', protocol: 'blackhole', settings: {} }
  ];
  /* a WireGuard phone whose profile names no DNS asks its carrier's resolver,
     usually a private address, and the private-range block below drops it:
     the tunnel shows connected and no site opens. Answer every DNS query that
     comes out of a WireGuard inbound here instead, whatever address it was for */
  const wgTags = inbounds.filter(i => i.protocol === 'wireguard').map(i => i.tag).filter(Boolean);
  if (wgTags.length) builtin.push({ tag: 'wg-dns', protocol: 'dns', settings: {} });
  const custom = [];
  for (const out of (d.outbounds || [])) {
    if (out.enable === false) continue;
    const rendered = outboundConfig(out);
    if (rendered) custom.push(rendered);
  }

  // the first outbound is xray's default for traffic no rule matched
  const defaultTag = d.settings.defaultOutbound || 'direct';
  const outbounds = [...builtin, ...custom];
  const defaultIdx = outbounds.findIndex((o) => o.tag === defaultTag);
  if (defaultIdx > 0) outbounds.unshift(outbounds.splice(defaultIdx, 1)[0]);

  const rules = [
    { type: 'field', inboundTag: ['api'], outboundTag: 'api' }
  ];
  /* above the blocks and the admin's own rules: what arrives on the bot's
     private door goes where the bot was told, and nowhere else */
  if (via) rules.push({ type: 'field', inboundTag: ['bot-via'], outboundTag: via });
  // explicit CIDRs rather than geoip:private, so the config never depends
  // on geoip.dat being present next to the binary
  if (wgTags.length) rules.push({ type: 'field', inboundTag: wgTags, port: '53', outboundTag: 'wg-dns' });
  rules.push({ type: 'field', outboundTag: 'blocked', ip: PRIVATE_RANGES });
  /* above the admin's own rules: a device over its account's limit is refused
     whatever else the routing says, so no hand-written rule can let it past */
  for (const rule of ipBlockRules(d)) rules.push(rule);
  const failover = failoverPlan(d, outbounds);
  for (const rule of (d.routing || [])) {
    if (rule.enable === false) continue;
    const rendered = routingRule(rule);
    if (!rendered) continue;
    const balancer = failover.byRule.get(rule);
    if (balancer) {
      delete rendered.outboundTag;
      rendered.balancerTag = balancer;
    }
    rules.push(rendered);
  }
  if (d.settings.blockTorrent) {
    rules.push({ type: 'field', protocol: ['bittorrent'], outboundTag: 'blocked' });
  }
  /* tunnels to a server abroad: after the admin's own rules, so a rule that
     keeps Iranian sites direct still wins, and before the default outbound */
  // Explicit reverse exits precede the direct tunnel's catch-all. Keep
  // security filters and administrator routing rules ahead of both.
  for (const t of d.reverseTunnels || []) {
    if (!t.exitNode || !t.installedAt || !t.routed || !t.enable) continue;
    const inboundTag = live.filter(i => t.inboundIds.includes(i.id)).map(i => i.tag);
    if (!inboundTag.length) continue;
    const draft = require('./rathole').exitDraft(t);
    outbounds.push(outboundConfig(draft));
    rules.push({ type: 'field', inboundTag, outboundTag: draft.tag });
  }
  const tunnels = tunnel.contribute(d, live);
  if (tunnels.outbounds.length) {
    outbounds.push(...tunnels.outbounds);
    rules.push(...tunnels.rules);
    failover.balancers.push(...tunnels.balancers);
    if (failover.observatory) {
      failover.observatory.subjectSelector = [...new Set([...failover.observatory.subjectSelector, ...tunnels.subjects])];
    } else {
      failover.observatory = { subjectSelector: tunnels.subjects, probeUrl: tunnel.PROBE_URL, probeInterval: FAILOVER_INTERVAL, enableConcurrency: true };
    }
  }

  return {
    // the access log is the only place a client's source address appears, so it
    // is what "who is online, and from which IP" is read from
    log: Object.assign(
      { loglevel: d.settings.xrayLogLevel || 'warning' },
      d.settings.trackIps === false || !accessLogUsable() ? {} : { access: ACCESS_LOG }
    ),
    api: { tag: 'api', services: ['HandlerService', 'StatsService', 'LoggerService'] },
    stats: {},
    policy: {
      levels: { '0': { statsUserUplink: true, statsUserDownlink: true } },
      system: { statsInboundUplink: true, statsInboundDownlink: true }
    },
    inbounds,
    outbounds,
    routing: Object.assign(
      { domainStrategy: d.settings.domainStrategy || 'AsIs', rules },
      failover.balancers.length ? { balancers: failover.balancers } : {}
    ),
    ...(failover.observatory ? { observatory: failover.observatory } : {})
  };
}
/**
 * Write the config where Xray can actually read it.
 *
 * It was written 0600 and owned by root while the service runs as `nobody`,
 * which cannot open it. Every single apply therefore came back
 * "open /usr/local/etc/xray/config.json: permission denied", was taken for a
 * broken config, and rolled back - so nothing could be saved and Xray could
 * never start. The certificate beside it has been handed over correctly for
 * ages; the config itself never was.
 *
 * Root keeps ownership so the service cannot rewrite what it is told to run,
 * and the service user's own group is what opens it - the same arrangement
 * certs.js already uses for the private key.
 */
function writeConfig() {
  const cfg = buildConfig();
  const dir = path.dirname(XRAY_CONFIG);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(XRAY_CONFIG, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  handOverConfig();
  return cfg;
}

/** Let the user xray runs as read the config, and nobody else. */
function handOverConfig() {
  if (!fs.existsSync(XRAY_CONFIG)) return;
  const owner = serviceOwner();
  if (!owner.user || owner.user === 'root') return;      // nothing to hand over
  if (owner.gid === null || owner.gid === undefined) return;
  try {
    // the directory has to be walkable before the file inside it can be opened
    fs.chmodSync(path.dirname(XRAY_CONFIG), 0o755);
    fs.chmodSync(XRAY_CONFIG, 0o640);
    fs.chownSync(XRAY_CONFIG, 0, owner.gid);
  } catch (_) { /* not root, or no such group: the test below will say so */ }
}

/** The user systemd starts xray as - usually `nobody`, sometimes root. */
let serviceUserCache = null;
async function serviceUser() {
  if (serviceUserCache !== null) return serviceUserCache;
  const res = await run('systemctl', ['show', XRAY_SERVICE, '-p', 'User', '--value'], 5000);
  serviceUserCache = (res.ok ? res.stdout.trim() : '') || 'root';
  return serviceUserCache;
}

/*
 * The same answer, but available while the config is being built - which is
 * synchronous, and has to know whether the certificate needs a readable copy.
 * Both spellings share the one cache, so this asks systemd at most once.
 */
let serviceOwnerCache = null;
function serviceOwner() {
  if (serviceOwnerCache) return serviceOwnerCache;
  if (serviceUserCache === null && process.env.NEXV_XRAY_USER) {
    serviceUserCache = process.env.NEXV_XRAY_USER;
  }
  if (serviceUserCache === null) {
    try {
      const out = execFileSync('systemctl', ['show', XRAY_SERVICE, '-p', 'User', '--value'], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore']
      });
      serviceUserCache = out.trim() || 'root';
    } catch (_) {
      // no systemd, or no such unit: nothing is dropping privileges either
      serviceUserCache = 'root';
    }
  }
  serviceOwnerCache = { user: serviceUserCache, gid: groupIdOf(serviceUserCache) };
  return serviceOwnerCache;
}

/** The primary group of an account, straight out of /etc/passwd. */
function groupIdOf(user) {
  if (!user || user === 'root') return 0;
  try {
    const line = fs.readFileSync('/etc/passwd', 'utf8')
      .split('\n').find((l) => l.startsWith(`${user}:`));
    const gid = line ? Number(line.split(':')[3]) : NaN;
    return Number.isFinite(gid) ? gid : null;
  } catch (_) {
    return null;
  }
}

/**
 * Validate the config the way the service will load it.
 *
 * Running the test as root hides the most common TLS failure there is: the
 * certificate lives under /etc/letsencrypt, which is root-only, while xray
 * runs as `nobody`. Root passes the test, the service then dies on
 * "permission denied", and the panel believes it wrote a good config.
 */
async function testConfig() {
  if (!fs.existsSync(XRAY_BIN)) {
    return { ok: false, stderr: '', message: `the xray binary is missing from ${XRAY_BIN} - reinstall it with: nexv update` };
  }
  const user = await serviceUser();
  if (user && user !== 'root' && process.getuid && process.getuid() === 0) {
    const asUser = await run('runuser', ['-u', user, '--', XRAY_BIN, 'run', '-test', '-config', XRAY_CONFIG]);
    // runuser may be missing on minimal images; fall back rather than block
    if (asUser.ok || !/runuser|No such file/i.test(asUser.stderr)) {
      return Object.assign(asUser, { message: asUser.ok ? '' : messageOf(asUser) });
    }
  }
  const asRoot = await run(XRAY_BIN, ['run', '-test', '-config', XRAY_CONFIG]);
  return Object.assign(asRoot, { message: asRoot.ok ? '' : messageOf(asRoot) });
}

/**
 * Hand the certificate to the user xray runs as.
 *
 * A certificate under /etc/letsencrypt is root-only while xray runs as
 * `nobody`, which is the most common reason it dies and stays dead. The nexv
 * CLI already knows how to make a readable copy and repoint the inbounds at
 * it, so the panel calls that rather than keeping a second copy of the logic.
 */
async function repairCerts() {
  if (!fs.existsSync(NEXV_CLI)) return { ok: false, message: 'the nexv command is not installed' };
  // nothing is there to answer its questions, so it must not ask any
  const result = await run(NEXV_CLI, ['cert-fix'], 60000, { ...process.env, NEXV_ASSUME_YES: '1' });
  return { ok: result.ok, message: result.ok ? '' : messageOf(result) };
}

/*
 * The last configuration Xray actually started on.
 *
 * Rolling back to "whatever was on disk a moment ago" is not the same thing:
 * that copy may itself be one Xray refuses, left behind by an earlier failure,
 * in which case the rollback restores the breakage. This is only ever written
 * after the service has come up on it.
 */
const GOOD_CONFIG = `${XRAY_CONFIG}.good`;

/*
 * The least Xray will start on: no inbounds, one direct outbound. It serves
 * nobody, which is the point - it is what goes down when the alternative is a
 * service that cannot start at all and a panel with no way back.
 */
function writeMinimalConfig() {
  const bare = { log: { loglevel: 'warning' }, inbounds: [], outbounds: [{ protocol: 'freedom', tag: 'direct' }] };
  fs.writeFileSync(XRAY_CONFIG, JSON.stringify(bare, null, 2), { mode: 0o600 });
  handOverConfig();
}

function keepGood() {
  try { fs.copyFileSync(XRAY_CONFIG, GOOD_CONFIG); } catch (_) { /* best effort */ }
}

/** Put back something Xray will start on, and say which it was. */
function rollBack(previous) {
  if (fs.existsSync(GOOD_CONFIG)) {
    try {
      fs.copyFileSync(GOOD_CONFIG, XRAY_CONFIG);
      handOverConfig();
      return true;
    } catch (_) { /* fall through to the in-memory copy */ }
  }
  if (previous !== null) {
    fs.writeFileSync(XRAY_CONFIG, previous, { mode: 0o600 });
    handOverConfig();
    return true;
  }
  return false;
}

/** Write the config, verify it parses, and reload the service. Rolls back on a bad config. */
async function apply() {
  // whatever happens below changes the service, so the held status is stale now
  forgetServiceStatus();

  /*
   * The inbounds that are not Xray's.
   *
   * Applying the configuration means making the server match the panel, and
   * since an MTProto inbound is an inbound like any other on the page, that
   * has to include the daemons behind them. It goes through the same call
   * every route already makes rather than being bolted onto each one, so
   * there is no path that changes an inbound and forgets. It does nothing at
   * all when none of them has moved, and it never fails this: a Telegram
   * proxy that would not start is not a reason to refuse an Xray config.
   */
  /*
   * Awaited, not fired and forgotten. It used to run behind the answer, so
   * switching a Telegram proxy on returned before its service had started -
   * the page redrew, asked, and was told "not running". The admin pressed
   * again, which switched it off, and only the third press stuck. It is
   * cheap to wait for: when no MTProto inbound has moved it returns at once.
   */
  try {
    const out = await require('./mtproto').sync();
    for (const bad of (out.failed || [])) console.error(`[mtproto] ${bad.id}: ${bad.reason}`);
  } catch (err) { console.error('[mtproto] could not apply:', err.message); }
  /* reverse tunnels carry inbound ports: a new or moved port goes to the Iran
     server now, without holding up the save */
  require('./rathole').sync().catch(() => null);
  let previous = null;
  if (fs.existsSync(XRAY_CONFIG)) previous = fs.readFileSync(XRAY_CONFIG, 'utf8');

  writeConfig();
  let test = await testConfig();

  /*
   * A certificate the service user cannot read is a permissions problem with a
   * known fix, and the config writer has already applied it: every such file is
   * mirrored somewhere readable. Force the mirror to be rebuilt - the copy can
   * predate a renewal, or have been deleted - and test once more before giving
   * up. This used to shell out to `nexv cert-fix`, which restarts the panel:
   * the request that triggered it died with the service that was serving it.
   */
  if (!test.ok && /permission denied/i.test(test.message || '')) {
    certs.refresh();
    writeConfig();
    test = await testConfig();
  }

  if (!test.ok && fs.existsSync(XRAY_BIN)) {
    /*
     * Leaving the refused config on disk used to be possible whenever there
     * was nothing to put back - a first run, or a file somebody had removed -
     * and Xray then failed every later start too, which looks exactly like a
     * service that disables itself. Something it will start on always goes
     * back, even if that means an empty one.
     */
    if (!rollBack(previous)) writeMinimalConfig();
    return { ok: false, error: test.message || test.stderr.trim() || 'invalid xray config' };
  }
  if (!hasSystemd()) return { ok: true, warning: 'systemd unavailable; xray was not restarted' };

  const restart = await serviceCommand('restart');
  if (restart.ok) {
    keepGood();
    return { ok: true };
  }

  /*
   * `xray run -test` only parses the config; it cannot know that a port is
   * already taken. Such a config passes the test and then kills the service on
   * start - and until now it stayed on disk, so every later `systemctl start`
   * failed too and xray looked permanently dead. Put the working config back
   * and bring the service up on it, then report the failure.
   */
  if (rollBack(previous)) {
    const recovered = await serviceCommand('restart');
    const detail = await lastServiceError();
    return {
      ok: false,
      error: `${detail || messageOf(restart) || 'xray failed to start'}${recovered.ok ? ' (previous configuration restored)' : ''}`
    };
  }
  return { ok: false, error: (await lastServiceError()) || messageOf(restart) || 'failed to restart xray' };
}

/*
 * Lines systemd writes about a failure, which say nothing about the failure.
 *
 * Every dead unit ends with the same three or four sentences - the job
 * failed, the process exited with an error code, see systemctl status, see
 * journalctl. They match any search for "failed" and they come last, so a
 * search that takes the last match takes one of these and never the line
 * above them where Xray said what was actually wrong. That is why the panel
 * was showing "Job for xray.service failed because the control process
 * exited with error code" and nothing else.
 */
const SYSTEMD_NOISE = new RegExp([
  'Job for .* failed',
  'Failed to start [A-Z]',          // systemd's own "Failed to start Xray Service."
  'Deactivated successfully',
  'control process exited',
  'Failed with result',
  'Unit .* entered failed state',
  'Scheduled restart job',
  'Stopped ', 'Stopping ', 'Started ', 'Starting ',
  'See "?systemctl status', 'journalctl -xe',
  'Main process exited',
  'Dependency failed'
].join('|'), 'i');

/** The line that actually says why xray refused to start. */
async function lastServiceError() {
  const log = await run('journalctl', ['-u', XRAY_SERVICE, '-n', '40', '--no-pager'], 8000);
  if (!log.ok) return '';

  const clean = (line) => line
    .replace(/^.*?(?:xray\[\d+\]|systemd\[\d+\]):\s*/, '')
    .trim();

  const lines = log.stdout.split('\n').map((l) => l.trim()).filter(Boolean);

  /*
   * Xray's own words first. It writes through the unit as xray[pid], and what
   * it says - the config file it could not load, the port already in use, the
   * key it could not read - is the whole answer. Only when it said nothing at
   * all does anything systemd wrote become worth printing.
   */
  const mine = lines.filter((l) => /xray\[\d+\]:/.test(l) && !SYSTEMD_NOISE.test(l));
  const failed = mine.filter((l) => /fail|error|invalid|unable|cannot|denied|refus|in use|panic|no such/i.test(l));
  const pick = failed[failed.length - 1] || mine[mine.length - 1] || '';
  if (pick) return clean(pick).slice(0, 300);

  const other = lines.filter((l) => !SYSTEMD_NOISE.test(l)
    && /fail|error|invalid|unable|cannot|denied|refus|in use|panic/i.test(l));
  return clean(other[other.length - 1] || '').slice(0, 300);
}

/**
 * Why Xray will not start, in the plainest terms available.
 *
 * Asked in the order that gives the most useful answer rather than the
 * quickest. The config test is first because it reproduces the failure
 * without the service and answers with Xray's own message; the journal is
 * next, for anything that only goes wrong at run time; systemd's own sentence
 * is last, because it never says anything. A port already in use gets the
 * name of whatever is holding it, which is the one question that message
 * always raises and never answers.
 */
async function whyDown(fallback) {
  const test = await testConfig();
  let reason = '';
  if (!test.ok && (test.message || test.stderr)) {
    reason = String(test.message || test.stderr).trim().slice(0, 300);
  }
  if (!reason) reason = await lastServiceError();
  if (!reason) reason = String(fallback || '').trim().slice(0, 300);
  if (!reason) return '';

  const port = /address already in use|bind:.*:(\d+)|:(\d+).*address already in use/i.exec(reason);
  if (/address already in use/i.test(reason)) {
    const want = Number((port && (port[1] || port[2])) || 0)
      || Number((/:(\d{2,5})\b/.exec(reason) || [])[1] || 0);
    if (want) {
      try {
        const who = await require('./firewall').whoHas(want);
        if (who && who.name) reason += ` — port ${want} is held by ${who.name} (pid ${who.pid})`;
      } catch (_) { /* the message is still better than it was */ }
    }
  }
  return reason;
}

let versionCache = null;
/** The binary's version cannot change while the process runs, so read it once. */
async function xrayVersion() {
  if (versionCache !== null) return versionCache;
  if (!fs.existsSync(XRAY_BIN)) return '';
  // never execFileSync here: spawning the (large) xray binary can take seconds
  // on a small VPS and would block the event loop for every other request
  const res = await run(XRAY_BIN, ['version'], 8000);
  versionCache = res.ok ? (res.stdout.split('\n')[0] || '').trim() : '';
  return versionCache;
}

/*
 * The dashboard asks for this every eight seconds, and every tab asks
 * separately. Answering it from scratch means spawning systemctl, and - when
 * Xray is down, which is exactly when somebody is watching - journalctl on top
 * of it, which on a box with a full journal is not quick. Two processes every
 * eight seconds for a line of text nobody can change that fast.
 *
 * So the answer is held for a moment and shared. It is short enough that
 * pressing Start still turns the chip green on the next poll, and anything
 * that changes the service itself clears it so it never shows a stale state.
 */
const STATUS_TTL = 4000;
let statusCache = { at: 0, value: null, pending: null };

function forgetServiceStatus() { statusCache = { at: 0, value: null, pending: null }; }

async function readServiceStatus() {
  const active = hasSystemd()
    ? await run('systemctl', ['is-active', XRAY_SERVICE], 5000)
    : { stdout: 'unmanaged' };
  const state = active.stdout.trim() || 'unknown';
  const running = state === 'active';
  /*
   * "Xray down" on its own is a dead end: it is the one thing the panel says
   * about the most important process on the machine, and it never said why.
   * The journal already holds the answer - a port in use, a key it will not
   * parse, a certificate it cannot read - so the header carries it too.
   */
  return {
    running,
    state,
    reason: running ? '' : await lastServiceError(),
    version: await xrayVersion()
  };
}

async function serviceStatus() {
  if (statusCache.value && Date.now() - statusCache.at < STATUS_TTL) return statusCache.value;
  // two tabs asking at once share one answer rather than racing two systemctls
  if (statusCache.pending) return statusCache.pending;
  statusCache.pending = readServiceStatus()
    .then((value) => {
      statusCache = { at: Date.now(), value, pending: null };
      return value;
    })
    .catch((err) => {
      statusCache.pending = null;
      throw err;
    });
  return statusCache.pending;
}

/* each of these changes the very thing the cache holds: it is dropped before,
   so a poll during the command reads the real state, and again after, so the
   first poll afterwards sees the result rather than a mid-restart snapshot */
async function serviceCommand(verb) {
  forgetServiceStatus();
  try {
    return await run('systemctl', [verb, XRAY_SERVICE], 30000);
  } finally {
    forgetServiceStatus();
  }
}

/*
 * Bring Xray up if it is not up, and leave it alone if it is.
 *
 * A fresh install enabled the service but never started it, on the reasoning
 * that there was no config to serve yet. The effect was that the first thing
 * anybody saw after installing was a panel reporting "Xray down", which they
 * then had to start by hand from the header or the terminal - every single
 * time. There is nothing to wait for: a config with only the panel's own API
 * inbound in it is a perfectly good config, Xray runs on it happily, and the
 * moment an inbound is added apply() reloads it.
 *
 * It never restarts a running service: a panel that restarts for its own
 * reasons must not cut off everybody who is connected.
 */
async function ensureRunning() {
  if (!hasSystemd()) return { ok: false, reason: 'systemd is not available here' };
  if (!fs.existsSync(XRAY_BIN)) return { ok: false, reason: 'the xray binary is not installed yet' };

  const before = await serviceStatus();
  if (before.running) return { ok: true, already: true };

  // whatever is on disk may be from a version that is gone; make it ours again
  try { writeConfig(); } catch (err) { return { ok: false, reason: err.message }; }
  let test = await testConfig();
  if (!test.ok) {
    /* the stored setup does not build into something Xray will take. Rather
       than leave the service down, put back the last config it did start on,
       or an empty one, so the panel is at least running and can be fixed */
    if (!rollBack(null)) writeMinimalConfig();
    test = await testConfig();
    if (!test.ok) return { ok: false, reason: test.message || 'xray refused every config' };
  }

  const started = await serviceCommand('start');
  if (!started.ok) return { ok: false, reason: messageOf(started) };
  const after = await serviceStatus();
  if (after.running) keepGood();
  return { ok: after.running, reason: after.running ? '' : (after.reason || 'the service did not come up') };
}

async function restart() { return serviceCommand('restart'); }
async function stop() { return serviceCommand('stop'); }
async function start() { return serviceCommand('start'); }

/**
 * Pull user counters from the stats API and fold them into stored totals.
 * `reset` makes Xray zero its counters, so each poll adds only the delta.
 */
/* Per-client rate from the last window; in memory, never written to disk. */
const rates = new Map();
let lastCollect = 0;

async function collectTraffic() {
  if (!fs.existsSync(XRAY_BIN)) return { ok: false };
  const res = await run(XRAY_BIN, [
    'api', 'statsquery', `--server=127.0.0.1:${API_PORT}`, '-pattern=user>>>', '-reset'
  ], 10000);
  if (!res.ok) return { ok: false, error: res.stderr.trim() };

  let stat = [];
  try {
    stat = (JSON.parse(res.stdout || '{}').stat) || [];
  } catch (_) { return { ok: false, error: 'unparsable stats output' }; }

  const byTag = new Map();
  for (const row of stat) {
    // name looks like: user>>>email#abcd1234>>>traffic>>>uplink
    const m = /^user>>>(.+?)>>>traffic>>>(uplink|downlink)$/.exec(row.name || '');
    if (!m) continue;
    const entry = byTag.get(m[1]) || { up: 0, down: 0 };
    entry[m[2] === 'uplink' ? 'up' : 'down'] += Number(row.value || 0);
    byTag.set(m[1], entry);
  }

  const d = db.data;
  const now = Date.now();
  // every poll asks for the counters and resets them, so what comes back is
  // the traffic of one window - divide by the window and that is the rate
  const window = lastCollect ? Math.max(1, (now - lastCollect) / 1000) : 0;
  let changed = false;

  for (const c of d.clients) {
    const delta = byTag.get(clientTag(c));
    if (!delta || (!delta.up && !delta.down)) {
      rates.delete(c.id);
      continue;
    }
    c.up = (c.up || 0) + delta.up;
    c.down = (c.down || 0) + delta.down;

    c.lastSeen = now;
    if (window) {
      rates.set(c.id, { up: delta.up / window, down: delta.down / window, at: now });
    }
    changed = true;
  }
  lastCollect = now;
  if (changed) db.save();
  return { ok: true, count: byTag.size };
}

/** The rate a client was moving at over the last window, in bytes per second. */
function rateFor(clientId) {
  const entry = rates.get(clientId);
  if (!entry || Date.now() - entry.at > 90000) return { up: 0, down: 0 };
  return { up: entry.up, down: entry.down };
}

/*
 * Say so once, not once a minute: an account being shared flips over and back
 * as addresses age out of the five-minute window, and a log full of the same
 * line is a log nobody reads.
 */
const toldAbout = new Map();
const TELL_AGAIN = 60 * 60 * 1000;

/*
 * There was a cool-off period here, and a map of who was serving it.
 *
 * It existed because crossing the limit disabled the client, addresses fall
 * out of the five-minute window one at a time, and so an account would be
 * disabled and re-enabled every thirty seconds - each flip rewriting the
 * config and restarting Xray, which drops every other connection on the
 * server. Nothing is disabled for this any more; a device that loses its
 * seat is simply refused, and one that gains a seat is simply served, so
 * there is no flip to damp and nothing to wait out.
 */

function noteOverIpLimit(c) {
  const last = toldAbout.get(c.id) || 0;
  if (Date.now() - last < TELL_AGAIN) return;
  toldAbout.set(c.id, Date.now());
  const seen = online.forTag(clientTag(c)).ips.length;
  const d = db.data;
  d.logs.unshift({
    at: Date.now(),
    type: 'client',
    message: `${c.email}: ${seen} addresses at once, ${c.limitIp} allowed `
      + '- the extra ones are being refused'
  });
  if (d.logs.length > 500) d.logs.length = 500;
}

/** Disable clients that ran out of quota or time or are in too many places. */
/*
 * A config sold with the clock unwound starts it the first time it is used.
 *
 * Worked out from the totals the client carries, not from the delta of one
 * traffic poll. It used to live inside that poll's loop, which meant the whole
 * countdown hung on a single reading being taken, parsed and matched to this
 * client at the one moment it first moved any bytes: a poll that failed, a
 * panel restarted in the wrong minute, a stats API that answers for a while
 * and then does not, and the config quietly never expired at all. From the
 * totals it is simply true whenever it is true, and it is re-checked every
 * thirty seconds until it is.
 */
function startClockIfUsed(c, now, d) {
  if (!c.startAfterFirstUse || c.expiryTime || !(c.expiryDays > 0)) return false;

  const used = ((c.up || 0) + (c.down || 0)) > 0;

  /*
   * Two ways a waiting config gets its deadline, and the second one is why
   * this is not simply "has it moved any traffic yet".
   *
   * Waiting for first use is a setting, and a config made while it was on
   * keeps waiting after it is turned off - for ever, because nothing else
   * ever gave it a date. That is most of "the time limit is still not
   * applied": the panel was set to start at the sale, and configs made
   * earlier sat there with no expiry at all.
   *
   * And a config only ever hears about its own traffic through the stats
   * poll. On a box where that poll cannot reach Xray - no systemd, the API
   * port shut, the client on an inbound Xray never carried - it reads zero
   * for ever, and a "30 day" service runs until somebody notices by hand.
   * So a config that has sat unused longer than the term it was sold for
   * starts counting anyway. Nobody is cheated: they get their whole term,
   * it simply cannot be postponed indefinitely.
   */
  const waitingIsOff = !(db.data.bot && db.data.bot.startOnFirstUse === true);
  const since = Number(c.createdAt || 0);
  const grace = Math.max(c.expiryDays, 7) * 86400000;
  const satTooLong = since > 0 && now - since > grace;

  if (!used && !waitingIsOff && !satTooLong) return false;

  c.expiryTime = now + c.expiryDays * 86400000;
  c.startedAt = c.startedAt || now;
  d.logs.unshift({
    at: now,
    type: 'client',
    message: used
      ? `${c.email} was used for the first time - its ${c.expiryDays} days start now`
      : (waitingIsOff
        ? `${c.email} had no expiry date - its ${c.expiryDays} days start now`
        : `${c.email} was never used - its ${c.expiryDays} days start now rather than never`)
  });
  if (d.logs.length > 500) d.logs.length = 500;
  return true;
}

/**
 * The clock starts when the config is imported, not when it is first used.
 *
 * A config sold "days start on first use" has no expiry date until something
 * moves traffic through it - and the only thing that ever noticed was the
 * stats poll, half a minute later. So the buyer imported their subscription,
 * their app asked how long it had, and was told nothing at all; the thirty
 * days turned up some refreshes later, once they had connected and the poll
 * had come round. That is "I have to hit update several times".
 *
 * Fetching the subscription is the import, and the import is the first use:
 * the app is asking for the configs because somebody is adding them. Starting
 * the clock here means the first answer the app ever gets already carries the
 * date, and nothing has to be refreshed for it to appear.
 *
 * Returns how many were started, so the caller can decide whether to save.
 */
function startClockOnImport(subId) {
  const d = db.data;
  const now = Date.now();
  let started = 0;
  for (const c of d.clients) {
    if (c.subId !== subId) continue;
    if (c.expiryTime || !c.startAfterFirstUse || !(Number(c.expiryDays) > 0)) continue;
    c.expiryTime = now + Number(c.expiryDays) * 86400000;
    c.startedAt = c.startedAt || now;
    started++;
    d.logs.unshift({ at: now, type: 'client',
      message: `${c.email} was added to an app - its ${c.expiryDays} days start now` });
  }
  if (started && d.logs.length > 500) d.logs.length = 500;
  return started;
}

/*
 * What the blocking rules looked like last time the config was written.
 *
 * A device appearing or going quiet changes the routing but not the stored
 * data, so there is nothing for `dirty` to notice - and without this the new
 * rule would sit in the panel until something else happened to trigger a
 * write. Compared rather than recomputed into the config every thirty
 * seconds, because rewriting an identical config and reloading Xray for it
 * is a cost paid for nothing.
 */
let lastIpBlocks = null;

async function enforceLimits() {
  const d = db.data;
  let dirty = false;
  const now = Date.now();
  /*
   * A test config from the bot is deleted once its time is up, rather than
   * left in the list disabled. It was only ever a taster, and a page full of
   * dead trials buries the clients who actually pay. Who has had one is kept
   * in the bot's own record, not in the config, so deleting it does not hand
   * that person a second trial.
   */
  const spentTrials = d.clients.filter((c) => c.isTrial && isExpired(c));
  if (spentTrials.length) {
    const gone = new Set(spentTrials.map((c) => c.id));
    d.clients = d.clients.filter((c) => !gone.has(c.id));
    for (const c of spentTrials) {
      try { require('./online').forget(clientTag(c)); } catch (_) { /* nothing live to forget */ }
    }
    if (Array.isArray(d.logs)) {
      d.logs.unshift({ at: now, type: 'client', message: `deleted ${spentTrials.length} expired test config(s): ${spentTrials.map((c) => c.email).join(', ')}` });
      if (d.logs.length > 500) d.logs.length = 500;
    }
    dirty = true;
  }
  for (const c of d.clients) {
    // before anything is judged: a config that has been used has a deadline
    if (startClockIfUsed(c, now, d)) dirty = true;
    /*
     * Being in too many places is no longer one of these.
     *
     * It used to disable the whole client, which took the service away from
     * the device that was there first because somebody else had pasted the
     * link somewhere - the customer punished for the copy. The extra devices
     * are refused by a routing rule now (see ipSeats), and the account keeps
     * working for the ones that hold a seat.
     */
    const shouldDisable = isExpired(c) || isOverQuota(c);
    if (shouldDisable && c.enable !== false && !c.autoDisabled) {
      c.autoDisabled = true;
      dirty = true;
    } else if (!shouldDisable && c.autoDisabled) {
      c.autoDisabled = false;
      dirty = true;
    }
    if (isOverIpLimit(c)) noteOverIpLimit(c);
  }

  /* and the rules themselves, which move without anything being saved */
  const blocks = ipBlockPrint(d);
  const blocksMoved = lastIpBlocks !== null && blocks !== lastIpBlocks;
  lastIpBlocks = blocks;

  if (dirty || blocksMoved) {
    if (dirty) db.save();
    await apply();
    /*
     * apply() rewrites the config and reloads it, which is enough for a client
     * that has just been cut off to stop being offered - but an existing
     * connection it already holds is not torn down by a reload. Restarting is
     * the only thing that drops it. Off by default, because a restart is a
     * blip for everybody else on the server to end one person's session early.
     */
    if (dirty && db.settings.restartXrayOnAutoDisable) await restart();
  }
  return dirty || blocksMoved;
}

/**
 * ECH key material for an inbound: the server keys go in the config, the
 * config list is what clients need.
 *
 * `xray tls ech` prints four lines - a label, the base64, another label, the
 * base64 - with no blank line anywhere, and the config list comes first. The
 * old parser split on blank lines and took the keys to be first, so it handed
 * back the whole output as the key and nothing at all as the config. Both
 * fields want plain base64, which is what this command prints without --pem.
 */
function parseECH(text) {
  const lines = String(text || '').split('\n').map((line) => line.trim());
  const isBase64 = (line) => /^[A-Za-z0-9+/]{24,}={0,2}$/.test(line);
  const found = { echConfigList: '', echServerKeys: '' };

  lines.forEach((line, index) => {
    const label = line.toLowerCase();
    const sameLine = line.slice(line.indexOf(':') + 1).trim();
    const value = isBase64(sameLine) ? sameLine : (lines.slice(index + 1).find(Boolean) || '');
    if (!isBase64(value)) return;
    if (/ech\s*config\s*list/.test(label)) found.echConfigList = value;
    if (/ech\s*server\s*keys/.test(label)) found.echServerKeys = value;
  });

  // a build that labels them differently still prints the pair in this order
  if (!found.echConfigList || !found.echServerKeys) {
    const blobs = lines.filter(isBase64);
    if (blobs.length >= 2) {
      found.echConfigList = found.echConfigList || blobs[0];
      found.echServerKeys = found.echServerKeys || blobs[1];
    }
  }
  return found;
}

async function generateECH(serverName) {
  const sni = String(serverName || '').trim();
  if (!sni) throw new Error('an SNI is needed before ECH keys can be generated');
  const res = await run(XRAY_BIN, ['tls', 'ech', '--serverName', sni], 15000);
  if (!res.ok) throw new Error(messageOf(res) || 'xray tls ech failed');

  const found = parseECH(`${res.stdout}\n${res.stderr}`);
  if (!found.echServerKeys || !found.echConfigList) {
    throw new Error(`could not read xray's ECH output: ${String(res.stdout).trim().slice(0, 160)}`);
  }
  return found;
}

async function generateReality() {
  const res = await run(XRAY_BIN, ['x25519'], 8000);
  if (!res.ok) throw new Error(messageOf(res) || 'xray x25519 failed');
  const out = res.stdout;
  // output wording differs across xray versions:
  //   old: "Private key: X" / "Public key: Y"
  //   new: "PrivateKey: X"  / "Password (PublicKey): Y"
  const priv = /Private\s*Key:\s*(\S+)/i.exec(out);
  const pub = /(?:Password\s*\(PublicKey\)|Public\s*Key|Password):\s*(\S+)/i.exec(out);
  if (!priv || !pub) throw new Error(`could not parse xray x25519 output: ${out.trim().slice(0, 120)}`);
  return { privateKey: priv[1], publicKey: pub[1] };
}

module.exports = {
  deadlineOf, repairClocks, isForeign, FOREIGN_PROTOCOLS,
  whyDown, lastServiceError,
  xrayVersion,
  XRAY_BIN, XRAY_CONFIG, XRAY_SERVICE, API_PORT, BOT_PROXY_PORT, botVia, handOverConfig,
  buildConfig, writeConfig, testConfig, apply, serviceStatus, repairCerts, messageOf, isOverIpLimit,
  ipSeats, ipBlockRules, ipBlockPrint,
  outboundConfig, outboundStream, needsFlatSettings,
  INBOUND_PROTOCOLS, OUTBOUND_PROTOCOLS, CLIENT_PROTOCOLS, LINK_PROTOCOLS,
  restart, start, stop, ensureRunning, collectTraffic, enforceLimits, ensureAccessLog, accessLogUsable, ACCESS_LOG, rateFor,
  clientTag, isExpired, isOverQuota, inboundDead, startClockOnImport, generateReality, generateECH, parseECH, run, serviceUser
};
