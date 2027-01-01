'use strict';
/**
 * A reverse tunnel with Rathole: the panel sits abroad, and a server in Iran
 * becomes its front door.
 *
 * Users in Iran connect to the Iran server, which is the one address the
 * censor is least likely to bother with - a domestic IP. Nothing listens on
 * the Iran server but Rathole's server half. The panel's server dials *out* to
 * it (kharej -> Iran, the direction filtering cares least about), keeps that
 * control channel open, and every connection that lands on an exposed port in
 * Iran is carried back through it to the matching inbound here.
 *
 * So one reverse tunnel is:
 *   - on the Iran server: /usr/local/share/nexv-rathole-<id>/, with the
 *     rathole binary, its server config, a systemd unit, and apply.sh - the
 *     one command the panel's own SSH key may run there (authorized_keys
 *     command=), so later changes go out without a password;
 *   - here: a rathole client, as a systemd unit where there is systemd and as
 *     a child process of the panel where there is not.
 *
 * Which ports go through is the inbound list: each chosen inbound is one
 * service per transport it needs (TCP, UDP or both), at the same port number
 * on the Iran side, so a share link only changes its host.
 *
 * The binary is pinned: 0.5.0, with the hash of every archive and every binary
 * written down here. The panel downloads it (GitHub is reachable from abroad),
 * and hands it to the Iran server itself, because GitHub often is not reachable
 * from Iran.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFile, spawn } = require('child_process');
const db = require('./db');
const engines = require('./exit-engines');

const VERSION = '0.5.0';
const ASSETS = {
  x86_64: { asset: 'rathole-x86_64-unknown-linux-gnu.zip', zip: '3e7d0d0f365120cd3cd351d147d1a12ee960c8068b464d4dd533a3821873b80e', bin: 'd2202f2aa3a432135bddbe1c6104600c6577cd4507a70e77c08741c7ad879926' },
  aarch64: { asset: 'rathole-aarch64-unknown-linux-musl.zip', zip: 'fa4a6fc63d86f8f1faa7c103a845e4715ce79a048455c0eec897b27237576564', bin: 'c95474d2ecdc031b3bb20c495595a0d6c6440c1ff7748f594d7ecd5315d36e8f' },
  armv7: { asset: 'rathole-armv7-unknown-linux-musleabihf.zip', zip: 'e8662d80d2cc9acc5f8f4d8a1c1a5ff7717b2fa71919a405d0eed8b64c8c1d88', bin: 'f8f6765cbb045108d572a40f7280840e5c9df79d520b7f067f74a06e28fda3db' },
  arm: { asset: 'rathole-arm-unknown-linux-musleabihf.zip', zip: 'ee5d276260040e43272cdf7c70c51e4a03a959e0bd4f3f4752edb02569c7736a', bin: '572b88e51b3cafe9264dc6112dfdce890ff8cd838fa649bdcb4be67d101e219f' }
};
const RELEASE = `https://github.com/rathole-org/rathole/releases/download/v${VERSION}`;

const TRANSPORTS = ['noise', 'websocket', 'tcp'];
const LINK_MODES = ['relay', 'both'];
/* tried in order when the admin left the tunnel port to the panel and the
   first one is taken on the Iran server */
const PORT_CANDIDATES = [443, 8443, 2053, 2083, 2087, 2096, 8880, 2052];
const HOST_RE = /^[A-Za-z0-9.-]{1,253}$|^[0-9a-fA-F:]{2,39}$/;
const USER_RE = /^[A-Za-z0-9._-]{1,32}$/;
/* the Iran side listens on every IPv4 address; [::] fails where IPv6 is switched off */
const BIND = () => process.env.NEXV_RATHOLE_BIND || '0.0.0.0';
const SSH = () => process.env.NEXV_RATHOLE_SSH || 'ssh';

const ROOT = () => process.env.NEXV_RATHOLE_DIR || path.join(db.DATA_DIR, 'rathole');
const short = (t) => String(t.id).replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase();
const remoteDir = (t) => `/usr/local/share/nexv-rathole-${short(t)}`;
const remoteService = (t) => `nexv-rathole-${short(t)}`;
const localService = (t) => `nexv-rathole-c-${short(t)}`;
const workDir = (t) => path.join(ROOT(), short(t));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

function list() {
  if (!Array.isArray(db.data.reverseTunnels)) db.data.reverseTunnels = [];
  return db.data.reverseTunnels;
}
function byId(id) { return list().find((t) => t.id === id); }

function run(cmd, args, { timeout = 30000, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', error: err ? err.message : '' });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

/* ------------------------------- keys ---------------------------------- */

/** An x25519 pair the way rathole's --genkey prints it: plain base64 of 32 bytes. */
function noiseKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  const b64 = (s) => Buffer.from(s, 'base64url').toString('base64');
  return { privateKey: b64(privateKey.export({ format: 'jwk' }).d), publicKey: b64(publicKey.export({ format: 'jwk' }).x) };
}

/** An ed25519 key in OpenSSH's own file format, so no ssh-keygen is needed. */
function sshKeys(comment) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const str = (b) => { const s = Buffer.isBuffer(b) ? b : Buffer.from(b); const n = Buffer.alloc(4); n.writeUInt32BE(s.length); return Buffer.concat([n, s]); };
  const u32 = (v) => { const n = Buffer.alloc(4); n.writeUInt32BE(v); return n; };
  const blob = Buffer.concat([str('ssh-ed25519'), str(pub)]);
  const check = crypto.randomBytes(4).readUInt32BE();
  let priv = Buffer.concat([u32(check), u32(check), str('ssh-ed25519'), str(pub), str(Buffer.concat([seed, pub])), str(comment)]);
  const pad = [];
  for (let i = 1; (priv.length + pad.length) % 8; i++) pad.push(i);
  priv = Buffer.concat([priv, Buffer.from(pad)]);
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), str('none'), str('none'), str(''), u32(1), str(blob), str(priv)]);
  const wrapped = body.toString('base64').match(/.{1,70}/g).join('\n');
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${blob.toString('base64')} ${comment}`
  };
}

/* ------------------------------ binary --------------------------------- */

function archOf(uname) {
  const m = String(uname || '').trim();
  if (/^(x86_64|amd64)$/.test(m)) return 'x86_64';
  if (/^(aarch64|arm64|armv8b|aarch64_be)$/.test(m)) return 'aarch64';
  if (/^(armv7|armv8l)/.test(m)) return 'armv7';
  if (/^arm/.test(m)) return 'arm';
  return null;
}

function localArch() {
  if (os.arch() === 'x64') return 'x86_64';
  if (os.arch() === 'arm64') return 'aarch64';
  if (os.arch() === 'arm') return String(process.config.variables.arm_version) === '7' ? 'armv7' : 'arm';
  return null;
}

/** The one file out of a zip, with nothing but zlib. */
function unzipOne(buf, want) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('broken zip directory');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const local = buf.readUInt32LE(p + 42);
    if (name === want) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return zlib.inflateRawSync(data);
      throw new Error(`zip method ${method} is not supported`);
    }
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  throw new Error(`${want} is not in the archive`);
}

/**
 * The rathole binary for one CPU, downloaded once and kept. NEXV_RATHOLE_BIN
 * stands in for every CPU in tests.
 */
async function binaryFor(arch) {
  if (process.env.NEXV_RATHOLE_BIN) return fs.readFileSync(process.env.NEXV_RATHOLE_BIN);
  const a = ASSETS[arch];
  if (!a) throw new Error(`Rathole has no build for this CPU (${arch || 'unknown'})`);
  const cache = path.join(ROOT(), 'cache');
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  const file = path.join(cache, `${arch}-${VERSION}`);
  if (fs.existsSync(file)) {
    const b = fs.readFileSync(file);
    if (sha256(b) === a.bin) return b;
  }
  const zip = path.join(cache, `${a.asset}.part`);
  const got = await run('curl', ['-fsSL', '--retry', '3', '--max-time', '180', '-o', zip, `${RELEASE}/${a.asset}`], { timeout: 200000 });
  if (!got.ok) { try { fs.rmSync(zip, { force: true }); } catch (_) { /* gone */ } throw new Error(`could not download Rathole from GitHub: ${(got.stderr || got.error).trim().slice(0, 160)}`); }
  const buf = fs.readFileSync(zip);
  fs.rmSync(zip, { force: true });
  if (sha256(buf) !== a.zip) throw new Error('the downloaded Rathole is not the file we expected - nothing was used');
  const bin = unzipOne(buf, 'rathole');
  if (sha256(bin) !== a.bin) throw new Error('the Rathole binary inside the archive is not the one we expected');
  fs.writeFileSync(`${file}.new`, bin, { mode: 0o755 });
  fs.renameSync(`${file}.new`, file);
  return bin;
}

async function localBinary() {
  if (process.env.NEXV_RATHOLE_BIN) return process.env.NEXV_RATHOLE_BIN;
  const arch = localArch();
  await binaryFor(arch);
  return path.join(ROOT(), 'cache', `${arch}-${VERSION}`);
}

/* ------------------------------ records -------------------------------- */

function normalize(body, old) {
  const b = body || {};
  const t = old ? { ...old } : { id: db.id(), enable: true, installedAt: null, push: null, pushedHash: null };
  const has = (k) => b[k] !== undefined;
  if (has('name') || !old) t.name = String(b.name || t.name || 'Iran').trim().slice(0, 40) || 'Iran';
  if (has('iranHost') || !old) {
    const host = String(b.iranHost || '').trim().replace(/^\[|\]$/g, '');
    if (!HOST_RE.test(host) || !/[.:]/.test(host)) throw new Error('the Iran server address does not look right');
    if (old && host !== old.iranHost) { t.installedAt = null; t.knownHosts = ''; t.pushedHash = null; t.push = null; }
    t.iranHost = host;
  }
  if (has('sshPort') || !old) {
    const p = Number(b.sshPort || 22);
    if (!(Number.isInteger(p) && p > 0 && p < 65536)) throw new Error('the SSH port is a number from 1 to 65535');
    t.sshPort = p;
  }
  if (has('sshUser') || !old) {
    const u = String(b.sshUser || 'root').trim() || 'root';
    if (!USER_RE.test(u)) throw new Error('that username does not look right');
    if (old && u !== old.sshUser) t.installedAt = null;
    t.sshUser = u;
  }
  if (has('tunnelPort') || !old) {
    const raw = b.tunnelPort;
    if (raw === '' || raw === null || raw === undefined || raw === 'auto') {
      t.portAuto = true;
      if (!t.tunnelPort || !old?.portAuto) t.tunnelPort = PORT_CANDIDATES[0];
    } else {
      const p = Number(raw);
      if (!(Number.isInteger(p) && p > 0 && p < 65536)) throw new Error('the tunnel port is a number from 1 to 65535');
      t.tunnelPort = p;
      t.portAuto = false;
    }
  }
  if (has('transport') || !old) {
    t.transport = TRANSPORTS.includes(b.transport) ? b.transport : 'noise';
  }
  if (has('all') || !old) t.all = b.all !== false;
  if (has('inboundIds') || !old) t.inboundIds = Array.isArray(b.inboundIds) ? b.inboundIds.map(String).slice(0, 500) : [];
  if (!t.all && !t.inboundIds.length) throw new Error('choose at least one inbound to pass through');
  if (has('links') || !old) t.links = LINK_MODES.includes(b.links) ? b.links : 'relay';
  if (has('enable')) t.enable = b.enable !== false;

  // a clash with a passed-through port: move an automatic one, refuse a chosen one
  const used = new Set(services(t).map((s) => s.port));
  if (used.has(t.tunnelPort)) {
    if (!t.portAuto) throw new Error(`port ${t.tunnelPort} is also an inbound port - the tunnel needs a port of its own`);
    t.tunnelPort = PORT_CANDIDATES.find((p) => !used.has(p)) || 24443;
  }

  t.token = t.token || crypto.randomBytes(24).toString('hex');
  t.noise = t.noise || noiseKeys();
  t.ssh = t.ssh || sshKeys(`nexv-rathole-${short(t)}`);
  t.dlToken = t.dlToken || crypto.randomBytes(18).toString('base64url');
  return t;
}

/** What goes through: one service per port and transport, from the chosen inbounds. */
function typesOf(inb) {
  const p = String(inb.protocol || '');
  const n = String(inb.network || '');
  if (p === 'wireguard' || p.startsWith('hysteria') || n === 'kcp' || n === 'mkcp') return ['udp'];
  if (p === 'shadowsocks') return ['tcp', 'udp'];
  return ['tcp'];
}

function localAddr(inb) {
  const l = String(inb.listen || '').trim();
  if (!l || l === '0.0.0.0' || l === '::' || l === '[::]') return '127.0.0.1';
  return l.includes(':') ? `[${l.replace(/^\[|\]$/g, '')}]` : l;
}

// Panel-side listener, node-side dialler. Only an authenticated node's
// Shadowsocks service is forwarded, and only to the panel's loopback.
function exitDraft(t) {
  const nodes = require('./nodes');
  const node = nodes.byId(t.exitNode);
  if (!node || node.host !== t.iranHost || !node.ss?.password || Number(node.ss.port) !== t.exitPort) {
    throw new Error('The node changed. Recreate its reverse exit.');
  }
  if (t.engine === 'wireguard') return { tag: 'reverse-' + t.id, protocol: 'socks',
    address: '127.0.0.1', port: t.loopPort, network: 'tcp', security: 'none' };
  return { ...nodes.outboundDraft(node, 'reverse-' + t.id), address: '127.0.0.1', port: t.loopPort };
}

function remoteToml(t) {
  if (t.engine) return engines.config(t, true, remoteDir(t));
  return t.exitNode ? clientToml(t) : serverToml(t);
}

function services(t) {
  if (t.exitNode) return ['tcp', 'udp'].map(type => ({
    name: 'exit_' + type, type, key: t.loopPort + '/' + type,
    port: t.loopPort, local: '127.0.0.1:' + t.exitPort, remark: t.name
  }));
  const out = [];
  const seen = new Set();
  for (const inb of db.data.inbounds || []) {
    if (inb.enable === false) continue;
    if (!t.all && !(t.inboundIds || []).includes(inb.id)) continue;
    const port = Number(inb.port);
    if (!(port > 0 && port < 65536)) continue;
    for (const type of typesOf(inb)) {
      const key = `${port}/${type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name: `p${port}_${type}`, port, type, key, local: `${localAddr(inb)}:${port}`, inboundId: inb.id, remark: inb.remark || inb.tag || String(port) });
    }
  }
  return out;
}

/** The services both ends actually carry: the Iran server refuses ports it finds taken. */
function liveServices(t) {
  const skipped = new Set((t.push && t.push.skipped) || []);
  return services(t).filter((s) => !skipped.has(s.key));
}

function bracket(host) { return host.includes(':') ? `[${host}]` : host; }

function transportBlock(t, side) {
  const lines = [`[${side}.transport]`, `type = "${t.transport}"`];
  if (t.transport === 'noise') {
    lines.push(`[${side}.transport.noise]`);
    lines.push(side === 'server' ? `local_private_key = "${t.noise.privateKey}"` : `remote_public_key = "${t.noise.publicKey}"`);
  } else if (t.transport === 'websocket') {
    lines.push(`[${side}.transport.websocket]`, 'tls = false');
  } else {
    lines.push(`[${side}.transport.tcp]`, 'nodelay = true');
  }
  return lines.join('\n');
}

function serverToml(t) {
  const cands = t.portAuto ? PORT_CANDIDATES.filter((p) => !services(t).some((s) => s.port === p)).join(' ') : '';
  const head = [
    '# written by the NexV panel - changes here are replaced on the next push',
    `# nexv-listen port=${t.tunnelPort}`,
    cands ? `# nexv-candidates ${cands}` : '# nexv-candidates',
    '[server]',
    `bind_addr = "${BIND()}:${t.tunnelPort}"`,
    `default_token = "${t.token}"`,
    'heartbeat_interval = 20',
    transportBlock(t, 'server'),
    ''
  ];
  const blocks = services(t).map((s) => [
    `# nexv port=${s.port} type=${s.type}`,
    `[server.services.${s.name}]`,
    `type = "${s.type}"`,
    `bind_addr = "${t.exitNode ? '127.0.0.1' : BIND()}:${s.port}"`,
    ...(s.type === 'tcp' ? ['nodelay = true'] : []),
    ''
  ].join('\n'));
  return `${head.join('\n')}\n${blocks.join('\n')}`;
}

function clientToml(t) {
  const head = [
    '# written by the NexV panel',
    '[client]',
    `remote_addr = "${bracket(t.exitNode ? t.panelHost : t.iranHost)}:${t.tunnelPort}"`,
    `default_token = "${t.token}"`,
    'heartbeat_timeout = 60',
    'retry_interval = 2',
    transportBlock(t, 'client'),
    ''
  ];
  const blocks = liveServices(t).map((s) => [
    `[client.services.${s.name}]`,
    `type = "${s.type}"`,
    `local_addr = "${s.local}"`,
    ...(s.type === 'tcp' ? ['nodelay = true'] : []),
    ''
  ].join('\n'));
  return `${head.join('\n')}\n${blocks.join('\n')}`;
}

/* ------------------------- the Iran server side ------------------------- */

function applyScript(t) {
  return `#!/bin/bash
# Written by the NexV panel. This is the only command the panel's SSH key may
# run on this server: config (new settings on stdin), status, restart, uninstall.
DIR=${remoteDir(t)}
SERVICE=${remoteService(t)}
TAG=nexv-rathole-${short(t)}
KEYUSER=${shq(t.sshUser || 'root')}
ACTION="\${1:-$SSH_ORIGINAL_COMMAND}"
fail() { echo "NEXV_RATHOLE_ERROR=$*"; exit 1; }
[ "$(id -u)" = 0 ] || fail "apply.sh must run as root"
# a port this tunnel already holds is not busy: ss -p cannot always name the owner
ours() {
  systemctl is-active -q "$SERVICE" 2>/dev/null || return 1
  if [ "$3" = listen ]; then grep -q "^# nexv-listen port=$1\$" "$DIR/config.toml" 2>/dev/null
  else grep -q "^# nexv port=$1 type=$2\$" "$DIR/config.toml" 2>/dev/null; fi
}
busy() {
  ours "$@" && return 1
  command -v ss >/dev/null 2>&1 || return 1
  if [ "$2" = udp ]; then f=-Hnulp; else f=-Hntlp; fi
  # only a listener on an address the Iran side binds counts: all of them, or ours
  ss $f "sport = :$1" 2>/dev/null | awk -v ip="$BIP" -v p=":$1" '
    { a = $4; if (ip == "0.0.0.0" || a == "*" p || a == "0.0.0.0" p || a == "[::]" p || a == ip p) f = 1 }
    END { exit !f }'
}
# firewalld: added now and for good, never --reload - a reload throws away
# rules someone added only for now, such as a custom SSH port, and locks them out
openport() {
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then ufw allow "$1/$2" >/dev/null 2>&1; fi
  if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then firewall-cmd -q --add-port="$1/$2" 2>/dev/null; firewall-cmd -q --permanent --add-port="$1/$2" 2>/dev/null; fi
  if command -v iptables >/dev/null 2>&1 && iptables -S INPUT 2>/dev/null | grep -q -- '-P INPUT DROP'; then
    iptables -C INPUT -p "$2" --dport "$1" -j ACCEPT 2>/dev/null || iptables -I INPUT -p "$2" --dport "$1" -j ACCEPT
  fi
}
lastlog() { journalctl -u "$SERVICE" -n "\${1:-3}" --no-pager -o cat 2>/dev/null | sed 's/\\x1b\\[[0-9;]*m//g'; }
failure_reason() {
  local logs
  logs=$(lastlog 30)
  if echo "$logs" | grep -qiE 'address already in use|os error 98'; then echo "Port already in use"
  elif echo "$logs" | grep -qiE 'permission denied|os error 13'; then echo "Permission denied"
  elif echo "$logs" | grep -qiE 'parse|invalid|config error'; then echo "Invalid Rathole configuration"
  else echo "Check journalctl -u $SERVICE -n 30"; fi
}
case "$ACTION" in
  config)
    umask 077
    head -c 1048576 > "$DIR/new.toml"
    if [ "${t.exitNode ? 'client' : 'server'}" = client ]; then
      # This role never needs arbitrary service mappings from the SSH key.
      [ "$(sha256sum "$DIR/new.toml" | cut -d' ' -f1)" = "${t.exitNode ? sha256(remoteToml(t)) : ''}" ] || fail "Unexpected node exit configuration. Reinstall this exit."
      LP= ASKED= SKIP= CANDS=
    else
    grep -q '^\\[server\\]' "$DIR/new.toml" || fail "the panel sent an empty config"
    BIP=$(sed -n 's/^bind_addr = "\\(.*\\):[0-9]*"$/\\1/p' "$DIR/new.toml" | head -1)
    LP=$(sed -n 's/^# nexv-listen port=\\([0-9]*\\).*/\\1/p' "$DIR/new.toml" | head -1)
    CANDS=$(sed -n 's/^# nexv-candidates *//p' "$DIR/new.toml" | head -1)
    ASKED=$LP
    moveto() {
      sed -i "0,/^bind_addr = /s/:$LP\\"/:$1\\"/" "$DIR/new.toml"
      sed -i "s/^# nexv-listen port=$LP/# nexv-listen port=$1/" "$DIR/new.toml"
      LP=$1
    }
    if busy "$LP" tcp listen; then
      NEW=
      for p in $CANDS; do [ "$p" = "$LP" ] && continue; busy "$p" tcp listen || { NEW=$p; break; }; done
      [ -n "$NEW" ] || fail "port $LP is already used by another program on the Iran server - choose another tunnel port"
      moveto "$NEW"
    fi
    SKIP=" "
    while read -r p t; do
      if [ "$p" = "$LP" ] || busy "$p" "$t"; then SKIP="$SKIP$p/$t "; fi
    done < <(sed -n 's/^# nexv port=\\([0-9]*\\) type=\\([a-z]*\\)$/\\1 \\2/p' "$DIR/new.toml")
    awk -v skip="$SKIP" '
      /^# nexv port=/ { split($3, a, "="); split($4, b, "="); drop = index(skip, " " a[2] "/" b[2] " ") > 0 }
      /^$/ { if (drop) { drop = 0; next } }
      !drop { print }' "$DIR/new.toml" > "$DIR/new2.toml" && mv "$DIR/new2.toml" "$DIR/new.toml"
    openport "$LP" tcp
    for s in $(sed -n 's/^# nexv port=\\([0-9]*\\) type=\\([a-z]*\\)$/\\1\\/\\2/p' "$DIR/new.toml"); do openport "\${s%/*}" "\${s#*/}"; done
    grep -q '^# nexv port=' "$DIR/new.toml" || fail "No free inbound port on the relay. Check for a port conflict or reversed server roles."
    fi
    if cmp -s "$DIR/new.toml" "$DIR/config.toml" && systemctl is-active -q "$SERVICE"; then
      rm -f "$DIR/new.toml"
    else
      cp "$DIR/new.toml" "$DIR/config.toml"
      systemctl restart "$SERVICE"
      sleep 2
      # the port looked free but Rathole could not take it (taken a moment ago,
      # or not allowed): with an automatic port, walk on to the next one
      TRIED=" $LP "
      while ! systemctl is-active -q "$SERVICE" && [ -n "$CANDS" ] && lastlog 5 | grep -qiE 'os error (13|98)|address already in use|permission denied'; do
        NEW=
        for p in $CANDS; do case "$TRIED" in *" $p "*) continue ;; esac; busy "$p" tcp listen || { NEW=$p; break; }; done
        [ -n "$NEW" ] || break
        TRIED="$TRIED$NEW "
        openport "$NEW" tcp
        moveto "$NEW"
        cp "$DIR/new.toml" "$DIR/config.toml"
        systemctl restart "$SERVICE"
        sleep 2
      done
      rm -f "$DIR/new.toml"
      systemctl is-active -q "$SERVICE" || fail "Tunnel failed: $(failure_reason)"
    fi
    [ "$LP" != "$ASKED" ] && echo "NEXV_RATHOLE_PORT=$LP"
    echo "NEXV_RATHOLE_SKIPPED=$(echo $SKIP)"
    echo "NEXV_RATHOLE_OK"
    ;;
  status)
    echo "NEXV_RATHOLE_ACTIVE=$(systemctl is-active "$SERVICE" 2>/dev/null)"
    lastlog 30
    echo "NEXV_RATHOLE_OK"
    ;;
  restart)
    systemctl restart "$SERVICE"; sleep 2
      systemctl is-active -q "$SERVICE" || fail "Tunnel failed: $(failure_reason)"
    echo "NEXV_RATHOLE_OK"
    ;;
  uninstall)
    systemctl disable --now "$SERVICE" >/dev/null 2>&1
    rm -f "/etc/systemd/system/$SERVICE.service" "/etc/sudoers.d/$TAG"
    systemctl daemon-reload 2>/dev/null
    for f in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys "$(getent passwd "$KEYUSER" | cut -d: -f6)/.ssh/authorized_keys"; do [ -f "$f" ] && sed -i "/ $TAG\\$/d" "$f"; done
    echo "NEXV_RATHOLE_OK"
    exec rm -rf "$DIR"
    ;;
  *) fail "unknown action" ;;
esac
`;
}

/**
 * The installer for the Iran server, run as root. `binary` is the gzipped
 * rathole for one CPU, carried inside the script (SSH install); without it the
 * script fetches its own, from the panel first and GitHub second.
 */
function installScript(t, { binary, arch, panelUrl } = {}) {
  const dir = remoteDir(t);
  const alternative = t.engine && engines.remoteInstall(t, dir);
  const svc = remoteService(t);
  const tag = `nexv-rathole-${short(t)}`;
  const keyUser = t.sshUser || 'root';
  const opts = 'no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty';
  const keyLine = keyUser === 'root'
    ? `command="${dir}/apply.sh",${opts} ${t.ssh.publicKey}`
    : `command="sudo -n ${dir}/apply.sh \\"$SSH_ORIGINAL_COMMAND\\"",${opts} ${t.ssh.publicKey}`;
  const sums = Object.entries(ASSETS).map(([k, a]) => `SUM_${k}=${a.bin}`).join('\n');
  const fetchBinary = binary
    ? `[ "$ARCH" = ${arch} ] || fail "this server is $ARCH but the panel sent the ${arch} build"
base64 -d > "$DIR/rathole.gz" <<'NEXVBIN'
${binary.toString('base64').match(/.{1,76}/g).join('\n')}
NEXVBIN
gunzip -c "$DIR/rathole.gz" > "$DIR/rathole.new"; rm -f "$DIR/rathole.gz"
good "$DIR/rathole.new" || fail "the binary did not arrive whole - try again"`
    : `command -v curl >/dev/null || { (apt-get update -qq && apt-get install -y -qq curl) >/dev/null 2>&1 || yum install -y -q curl >/dev/null 2>&1 || fail "install curl first"; }
${panelUrl ? `say "downloading Rathole from the panel"
curl -fsSLk --retry 2 --max-time 120 ${shq(panelUrl)}"/$ARCH" 2>/dev/null | gunzip -c > "$DIR/rathole.new" 2>/dev/null` : ': > "$DIR/rathole.new"'}
if ! good "$DIR/rathole.new"; then
  say "downloading Rathole from GitHub"
  eval "A=\\$ASSET_$ARCH"
  curl -fsSL --retry 3 --max-time 180 -o "$DIR/r.zip" "${RELEASE}/$A" || fail "could not download Rathole - neither the panel nor GitHub answered"
  if command -v unzip >/dev/null; then unzip -p "$DIR/r.zip" rathole > "$DIR/rathole.new"
  elif command -v python3 >/dev/null; then python3 -c "import zipfile,sys; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read('rathole'))" "$DIR/r.zip" > "$DIR/rathole.new"
  elif command -v busybox >/dev/null; then busybox unzip -p "$DIR/r.zip" rathole > "$DIR/rathole.new"
  else fail "install unzip first"; fi
  rm -f "$DIR/r.zip"
  good "$DIR/rathole.new" || fail "the downloaded Rathole is not the file we expected"
fi`;
  const assets = Object.entries(ASSETS).map(([k, a]) => `ASSET_${k}=${a.asset}`).join('\n');
  return `#!/bin/bash
say() { echo "NEXV_RATHOLE: $*"; }
warn() { echo "NEXV_RATHOLE_WARN=$*"; }
fail() { echo "NEXV_RATHOLE_ERROR=$*"; exit 1; }
[ "$(id -u)" = 0 ] || fail "run this as root"
command -v systemctl >/dev/null || fail "this server has no systemd"
DIR=${dir}
SERVICE=${svc}
KEYUSER=${shq(keyUser)}
mkdir -p "$DIR" && chmod 700 "$DIR" || fail "could not create $DIR"
case "$(uname -m)" in
  x86_64|amd64) ARCH=x86_64 ;; aarch64|arm64) ARCH=aarch64 ;; armv7*|armv8l) ARCH=armv7 ;; arm*) ARCH=arm ;;
  *) fail "unsupported CPU $(uname -m)" ;;
esac
${alternative ? alternative.setup : `${sums}
${assets}
eval "WANT=\\$SUM_$ARCH"
good() { [ -s "$1" ] && [ "$(sha256sum "$1" | cut -d' ' -f1)" = "$WANT" ]; }
if ! good "$DIR/rathole"; then
${fetchBinary}
  chmod 755 "$DIR/rathole.new" && mv -f "$DIR/rathole.new" "$DIR/rathole"
fi
`}
cat > "$DIR/apply.sh" <<'NEXVAPPLY'
${applyScript(t)}NEXVAPPLY
chmod 700 "$DIR/apply.sh"
cat > /etc/systemd/system/$SERVICE.service <<UNIT
[Unit]
Description=NexV reverse tunnel (Rathole server)
After=network-online.target
Wants=network-online.target
[Service]
UnsetEnvironment=HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy
ExecStart=${alternative ? alternative.command : `$DIR/rathole --${t.exitNode ? 'client' : 'server'} $DIR/config.toml`}
Restart=always
RestartSec=2
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q $SERVICE 2>/dev/null
# the panel's key, allowed to run apply.sh and nothing else
HOME_DIR=$(getent passwd "$KEYUSER" | cut -d: -f6)
[ -n "$HOME_DIR" ] || fail "there is no user $KEYUSER on this server"
mkdir -p "$HOME_DIR/.ssh" && chmod 700 "$HOME_DIR/.ssh"
touch "$HOME_DIR/.ssh/authorized_keys"
sed -i "/ ${tag}\\$/d" "$HOME_DIR/.ssh/authorized_keys"
echo ${shq(keyLine)} >> "$HOME_DIR/.ssh/authorized_keys"
chmod 600 "$HOME_DIR/.ssh/authorized_keys"
chown -R "$KEYUSER": "$HOME_DIR/.ssh" 2>/dev/null
command -v restorecon >/dev/null && restorecon -R "$HOME_DIR/.ssh" 2>/dev/null
if [ "$KEYUSER" != root ]; then
  echo "$KEYUSER ALL=(root) NOPASSWD: $DIR/apply.sh" > /etc/sudoers.d/${tag}
  chmod 440 /etc/sudoers.d/${tag}
  visudo -cf /etc/sudoers.d/${tag} >/dev/null 2>&1 || { rm -f /etc/sudoers.d/${tag}; warn "sudo rules could not be set, so changes will need the password again"; }
fi
if command -v sshd >/dev/null; then
  sshd -T 2>/dev/null | grep -qi '^pubkeyauthentication no' && warn "this server refuses SSH keys, so later changes will need the password again"
  [ "$KEYUSER" = root ] && sshd -T 2>/dev/null | grep -qi '^permitrootlogin no' && warn "root may not log in over SSH here, so later changes will need another user"
fi
# BBR, where the kernel has it: better speed over a long, lossy path
if [ "${t.exitNode ? 1 : 0}" = 0 ] && ! sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null | grep -q bbr; then
  modprobe tcp_bbr 2>/dev/null
  if sysctl -n net.ipv4.tcp_available_congestion_control 2>/dev/null | grep -q bbr; then
    printf 'net.core.default_qdisc=fq\\nnet.ipv4.tcp_congestion_control=bbr\\n' > /etc/sysctl.d/99-nexv-bbr.conf
    sysctl -q -p /etc/sysctl.d/99-nexv-bbr.conf >/dev/null 2>&1
  fi
fi
echo '${Buffer.from(remoteToml(t)).toString('base64')}' | base64 -d | "$DIR/apply.sh" config
`;
}

function installCommand(t, panelBase) {
  const panelUrl = panelBase ? `${panelBase.replace(/\/+$/, '')}/nexv-rathole/${t.dlToken}` : '';
  return `echo '${Buffer.from(installScript(t, { panelUrl })).toString('base64')}' | base64 -d | bash`;
}

/* ------------------------------- SSH ----------------------------------- */

function sshFiles(t) {
  const dir = workDir(t);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = path.join(dir, 'id_ed25519');
  const kh = path.join(dir, 'known_hosts');
  fs.writeFileSync(key, t.ssh.privateKey, { mode: 0o600 });
  fs.writeFileSync(kh, t.knownHosts || '', { mode: 0o600 });
  return { key, kh };
}

function sshError(out, code, withPassword) {
  const said = /NEXV_RATHOLE_ERROR=(.+)/.exec(out);
  if (said) return new Error(said[1].trim());
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(out)) return new Error('the Iran server\'s SSH identity changed (was it reinstalled?) - set it up again with the password');
  if (/Permission denied|Authentication failed/i.test(out)) {
    return new Error(withPassword ? 'wrong username or password (or this server does not allow password login)' : 'the Iran server no longer accepts the panel\'s key - set it up again with the password');
  }
  if (/sudo: .*password is required|a terminal is required/i.test(out)) return new Error('sudo asked for a password - set it up again with the password');
  if (/Connection refused/i.test(out)) return new Error('SSH is not open on that port');
  if (/timed out|No route to host|Network is unreachable/i.test(out)) return new Error('the Iran server did not answer on that port');
  if (/Could not resolve hostname/i.test(out)) return new Error('that address could not be found');
  return new Error((out.trim().split('\n').pop() || `ssh exited with ${code}`).slice(0, 300));
}

function sshBase(t, port) {
  return ['-p', String(port || t.sshPort || 22), '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];
}

/** One ssh run; resolves with everything it printed, rejects with a sentence. */
function sshSpawn(args, { env, input, timeout, withPassword }) {
  return new Promise((resolve, reject) => {
    const child = spawn(SSH(), args, { detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: Object.assign({}, process.env, env || {}) });
    let out = '';
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { child.kill('SIGKILL'); } }, timeout);
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { out += b; });
    child.stdin.on('error', () => { /* the far end hung up; close says why */ });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`could not run ssh: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (/NEXV_RATHOLE_OK/.test(out) || (code === 0 && !/NEXV_RATHOLE_ERROR=/.test(out) && input === undefined)) return resolve(out);
      reject(sshError(out, code, withPassword));
    });
    child.stdin.end(input === undefined ? '' : input);
  });
}

/** With the panel's own key, no password: only apply.sh runs at the other end. */
async function sshKey(t, action, input, timeout = 60000) {
  const { key, kh } = sshFiles(t);
  try {
    return await sshSpawn([...sshBase(t), '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
      '-o', `UserKnownHostsFile=${kh}`, '-o', 'StrictHostKeyChecking=accept-new',
      `${t.sshUser || 'root'}@${t.iranHost}`, action], { input: input === undefined ? '' : input, timeout });
  } finally {
    try { t.knownHosts = fs.readFileSync(kh, 'utf8'); } catch (_) { /* kept */ }
  }
}

/** With a password, the way the forward tunnel installs: SSH_ASKPASS, never argv. */
async function sshPassword(t, { port, user, password }, remote, input, timeout) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-rh-'));
  const helper = path.join(dir, 'pass');
  fs.writeFileSync(helper, '#!/bin/sh\nprintf \'%s\\n\' "$NEXV_SSH_PASS"\n', { mode: 0o700 });
  const { kh } = sshFiles(t);
  try {
    return await sshSpawn([...sshBase(t, port), '-o', `UserKnownHostsFile=${kh}`, '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '-o', 'NumberOfPasswordPrompts=1', `${user}@${t.iranHost}`, remote], {
      env: { SSH_ASKPASS: helper, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || ':0', NEXV_SSH_PASS: password },
      input, timeout, withPassword: true
    });
  } finally {
    try { t.knownHosts = fs.readFileSync(kh, 'utf8'); } catch (_) { /* kept */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readResult(t, out) {
  const skipped = (/NEXV_RATHOLE_SKIPPED=(.*)/.exec(out) || [, ''])[1].trim().split(/\s+/).filter(Boolean);
  const moved = /NEXV_RATHOLE_PORT=(\d+)/.exec(out);
  if (moved) t.tunnelPort = Number(moved[1]);
  const warnings = [...out.matchAll(/NEXV_RATHOLE_WARN=(.+)/g)].map((m) => m[1].trim());
  t.push = { at: Date.now(), ok: true, error: '', skipped };
  t.pushedHash = sha256(remoteToml(t));
  return { skipped, warnings, movedTo: moved ? Number(moved[1]) : null };
}

/**
 * Set up the Iran server with a password: look at its CPU, then send the
 * installer with the right binary inside it. Afterwards the panel's key does
 * everything and the password is not kept.
 */
async function installOverSsh(t, { port, user, password }, onStep = () => {}) {
  port = Number(port) || 22;
  user = String(user || 'root').trim() || 'root';
  if (!USER_RE.test(user)) throw new Error('that username does not look right');
  if (!(port > 0 && port < 65536)) throw new Error('the SSH port is a number from 1 to 65535');
  if (!password) throw new Error('the password is empty');
  t.sshPort = port;
  t.sshUser = user;
  t.knownHosts = '';     // a password install trusts the server it reaches now
  onStep('connecting');
  const uname = await sshPassword(t, { port, user, password }, 'uname -m', undefined, 30000);
  const arch = archOf((uname.trim().split('\n').pop() || ''));
  if (!arch) throw new Error(`Rathole has no build for that server's CPU (${uname.trim().slice(0, 40)})`);
  onStep('downloading');
  const binary = t.engine ? null : zlib.gzipSync(await binaryFor(arch), { level: 9 });
  onStep('installing');
  const script = installScript(t, { binary, arch });
  const remote = user === 'root' ? 'bash -s' : "sudo -S -p '' bash -c 'exec bash -s'";
  const out = await sshPassword(t, { port, user, password }, remote, (user === 'root' ? '' : `${password}\n`) + script, 5 * 60 * 1000);
  const res = readResult(t, out);
  t.installedAt = Date.now();
  return res;
}

/** Send the current settings over the panel's key. */
async function push(t) {
  const before = t.tunnelPort;
  try {
    const out = await sshKey(t, 'config', remoteToml(t));
    const res = readResult(t, out);
    if (!t.installedAt) t.installedAt = Date.now();
    return Object.assign(res, { ok: true, portChanged: before !== t.tunnelPort });
  } catch (err) {
    t.push = { at: Date.now(), ok: false, error: err.message, skipped: (t.push && t.push.skipped) || [] };
    throw err;
  } finally {
    db.saveNow();
  }
}

async function remoteStatus(t) {
  const out = await sshKey(t, 'status', '', 20000);
  return { active: (/NEXV_RATHOLE_ACTIVE=(\S+)/.exec(out) || [, 'unknown'])[1], log: out.replace(/NEXV_RATHOLE_\w+=?\S*\n?/g, '').trim().split('\n').slice(-12) };
}

/* ------------------------------ the client ------------------------------ */

function hasSystemd() {
  return fs.existsSync(process.env.NEXV_SYSTEMD_DIR || '/run/systemd/system');
}

const children = new Map();   // short id -> { child, stop, timer }
const logFile = (t) => path.join(workDir(t), 'client.log');
const confFile = (t) => path.join(workDir(t), ['wireguard', 'gost'].includes(t.engine) ? 'client.json' : 'client.toml');

function trimLog(file) {
  try { if (fs.statSync(file).size > 2 * 1024 * 1024) fs.truncateSync(file, 0); } catch (_) { /* none yet */ }
}

function spawnChild(id, bin, args, log) {
  const entry = children.get(id) || { stop: false };
  children.set(id, entry);
  const fd = fs.openSync(log, 'a');
  // parseLog needs the INFO message confirming the control channel.
  const child = spawn(bin, args, {
    stdio: ['ignore', fd, fd], env: { ...process.env, RUST_LOG: 'info' }
  });
  fs.closeSync(fd);
  entry.child = child;
  child.on('error', () => { /* exit follows */ });
  child.on('exit', () => {
    if (entry.child !== child || entry.stop) return;
    entry.timer = setTimeout(() => { if (!entry.stop) spawnChild(id, bin, args, log); }, 3000);
  });
}

async function startClient(t, bin) {
  const conf = confFile(t);
  const args = t.engine ? engines.args(t.engine, conf, false) : [t.exitNode ? '--server' : '--client', conf];
  if (t.engine === 'ssh') {
    fs.writeFileSync(path.join(workDir(t), 'host_key'), t.hostKey.privateKey, { mode: 0o600 });
    fs.writeFileSync(path.join(workDir(t), 'allowed'),
      `restrict,port-forwarding,permitlisten="127.0.0.1:${t.loopPort}" ${t.dialKey.publicKey}\n`, { mode: 0o600 });
  }
  const log = logFile(t);
  fs.appendFileSync(log, `[nexv] start ${new Date().toISOString()}\n`);
  if (hasSystemd()) {
    const unit = `/etc/systemd/system/${localService(t)}.service`;
    const text = `[Unit]
Description=NexV reverse tunnel to ${t.iranHost} (Rathole client)
After=network-online.target
Wants=network-online.target
[Service]
Environment=RUST_LOG=info
ExecStart=${bin} ${args.join(' ')}
Restart=always
RestartSec=2
StandardOutput=append:${log}
StandardError=append:${log}
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
`;
    let old = '';
    try { old = fs.readFileSync(unit, 'utf8'); } catch (_) { /* new */ }
    if (old !== text) { fs.writeFileSync(unit, text); await run('systemctl', ['daemon-reload'], { timeout: 15000 }); }
    await run('systemctl', ['enable', '-q', localService(t)], { timeout: 15000 });
    const r = await run('systemctl', ['restart', localService(t)], { timeout: 30000 });
    if (!r.ok) throw new Error(`could not start the tunnel here: ${(r.stderr || r.error).trim().slice(0, 160)}`);
    return;
  }
  await stopChild(short(t));
  spawnChild(short(t), bin, args, log);
}

function stopChild(id) {
  const entry = children.get(id);
  if (!entry) return Promise.resolve();
  entry.stop = true;
  clearTimeout(entry.timer);
  children.delete(id);
  const c = entry.child;
  if (!c || c.exitCode !== null || c.signalCode) return Promise.resolve();
  return new Promise((resolve) => {
    const done = setTimeout(() => { try { c.kill('SIGKILL'); } catch (_) { /* gone */ } resolve(); }, 3000);
    c.once('exit', () => { clearTimeout(done); resolve(); });
    c.kill('SIGTERM');
  });
}

async function stopClient(id) {
  await stopChild(id);
  if (hasSystemd()) {
    const name = `nexv-rathole-c-${id}`;
    const unit = `/etc/systemd/system/${name}.service`;
    if (fs.existsSync(unit)) {
      await run('systemctl', ['disable', '--now', name], { timeout: 30000 });
      fs.rmSync(unit, { force: true });
      await run('systemctl', ['daemon-reload'], { timeout: 15000 });
    }
  }
}

async function clientRunning(t) {
  if (hasSystemd()) return (await run('systemctl', ['is-active', '--quiet', localService(t)], { timeout: 8000 })).ok;
  const e = children.get(short(t));
  return !!(e && e.child && e.child.exitCode === null && !e.child.signalCode);
}

/* -------------------------------- sync --------------------------------- */

let syncing = null;
let again = false;

/** Bring both ends in line with the records. Calls that overlap run once more after. */
function sync(opts) {
  if (syncing) { again = true; return syncing; }
  syncing = syncNow(opts || {}).catch((err) => { console.error('[rathole]', err.message); return { error: err.message }; })
    .finally(() => {
      syncing = null;
      if (again) { again = false; sync(); }
    });
  return syncing;
}

async function syncNow({ force } = {}) {
  const tunnels = list();
  const want = new Set();
  let bin = null;
  const result = { pushed: [], failed: [] };
  for (const t of tunnels) {
    if (t.enable === false || !t.installedAt) continue;
    want.add(short(t));
    const hash = sha256(remoteToml(t));
    const waited = !t.push || t.push.ok || Date.now() - t.push.at > 120000;
    if (hash !== t.pushedHash && (force || waited)) {
      try { await push(t); result.pushed.push(t.id); } catch (err) { result.failed.push({ id: t.id, error: err.message }); }
    }
    try {
      const executable = t.engine ? await engines.binary(t.engine, localArch(), path.join(ROOT(), 'cache'))
        : (bin ||= await localBinary());
      fs.mkdirSync(workDir(t), { recursive: true, mode: 0o700 });
      trimLog(logFile(t));
      const text = t.engine ? engines.config(t, false, workDir(t)) : t.exitNode ? serverToml(t) : clientToml(t);
      let old = '';
      try { old = fs.readFileSync(confFile(t), 'utf8'); } catch (_) { /* first */ }
      if (old !== text) fs.writeFileSync(confFile(t), text, { mode: 0o600 });
      if (old !== text || !(await clientRunning(t))) await startClient(t, executable);
    } catch (err) {
      result.failed.push({ id: t.id, error: err.message });
      t.clientError = err.message;
    }
  }
  // whatever runs here for a tunnel that is gone or off
  const running = new Set([...children.keys()]);
  if (hasSystemd()) {
    try {
      for (const f of fs.readdirSync('/etc/systemd/system')) {
        const m = /^nexv-rathole-c-([a-z0-9]+)\.service$/.exec(f);
        if (m) running.add(m[1]);
      }
    } catch (_) { /* none */ }
  }
  for (const id of running) if (!want.has(id)) await stopClient(id);
  return result;
}

let timer = null;
function resume() {
  if (timer) return;
  timer = setInterval(() => { sync(); }, 60000);
  timer.unref();
  return sync();
}

async function remove(t) {
  await stopClient(short(t));
  let remote = null;
  /* a set-up that broke halfway (a pasted command whose last step failed, an
     SSH install cut off) can leave the folder and the key behind without
     installedAt ever being set - knock with the key then too, and keep quiet
     if it is refused, since then nothing of ours is there */
  if (t.installedAt || t.push || t.knownHosts) {
    try { await sshKey(t, 'uninstall', '', 20000); remote = true; } catch (err) { remote = t.installedAt ? err.message : null; }
  }
  fs.rmSync(workDir(t), { recursive: true, force: true });
  return remote;
}

/* ------------------------------- status -------------------------------- */

function friendly(msg, t) {
  const m = String(msg || '');
  if (/Connection refused/i.test(m)) return `the Iran server refused port ${t.tunnelPort} - Rathole is not running there, or the port is closed`;
  if (/timed out|deadline has elapsed|Connection timed out/i.test(m)) return `no answer from the Iran server on port ${t.tunnelPort} - a firewall may be blocking it`;
  if (/Incorrect token/i.test(m)) return 'the Iran server has a different token - send the settings again';
  if (/noise handshake|decrypt/i.test(m)) return 'the keys do not match - send the settings again';
  if (/not exist|No such service/i.test(m)) return 'the Iran server does not carry this port yet - send the settings again';
  if (/No route|unreachable/i.test(m)) return 'the Iran server cannot be reached from here';
  if (/dns|resolve|lookup/i.test(m)) return 'the Iran server\'s name could not be found';
  return m.replace(/^.*rathole::\w+:\s*/, '').slice(0, 200);
}

/** What the client's log says about each service since it last started. */
function parseLog(text, t) {
  const lines = String(text || '').replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  let from = 0;
  lines.forEach((l, i) => { if (l.startsWith('[nexv] start')) from = i + 1; });
  const state = {};
  let general = '';
  for (const line of lines.slice(from)) {
    const svc = /service=([A-Za-z0-9_]+)/.exec(line);
    const isErr = /\b(ERROR|WARN)\b/.test(line);
    if (!svc) { if (isErr) general = friendly(line, t); continue; }
    if (/Control channel established/.test(line)) state[svc[1]] = { up: true, error: '' };
    else if (isErr) state[svc[1]] = { up: false, error: friendly(line, t) };
  }
  return { state, general };
}

function tail(file, bytes = 32768) {
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch (_) { return ''; }
}

async function statusOf(t) {
  const all = services(t);
  const live = new Set(liveServices(t).map((s) => s.key));
  const running = t.installedAt && t.enable !== false ? await clientRunning(t) : false;
  if (t.exitNode) {
    const up = running && (await reach('127.0.0.1', t.loopPort, 500)).ok ? 1 : 0;
    return { running, up, total: 1, services: [], error: t.clientError || '' };
  }
  const { state, general } = parseLog(tail(logFile(t)), t);
  const rows = all.map((s) => {
    if (!live.has(s.key)) return { ...s, state: 'skipped', error: `port ${s.port}/${s.type.toUpperCase()} is taken by another program on the Iran server` };
    const st = state[s.name];
    if (!running) return { ...s, state: 'off', error: '' };
    if (!st) return { ...s, state: 'waiting', error: general };
    return { ...s, state: st.up ? 'up' : 'down', error: st.error };
  });
  const up = rows.filter((r) => r.state === 'up').length;
  return { running, services: rows, up, total: rows.filter((r) => r.state !== 'skipped').length, error: running ? general : (t.clientError || '') };
}

/** For links.js: the Iran addresses this inbound is reachable through. */
function relaysFor(inb) {
  const out = [];
  for (const t of db.data.reverseTunnels || []) {
    if (t.exitNode) continue;
    if (t.enable === false || !t.installedAt) continue;
    if (!t.all && !(t.inboundIds || []).includes(inb.id)) continue;
    const skipped = new Set((t.push && t.push.skipped) || []);
    if (typesOf(inb).every((type) => skipped.has(`${Number(inb.port)}/${type}`))) continue;
    out.push({ host: t.iranHost, name: t.name, both: t.links === 'both' });
  }
  return out;
}

function view(t, status) {
  return {
    ...(t.exitNode ? { engine: t.engine || 'rathole', exitNode: t.exitNode, panelHost: t.panelHost, routed: !!t.routed } : {}),
    id: t.id, name: t.name, iranHost: t.iranHost, sshPort: t.sshPort, sshUser: t.sshUser,
    tunnelPort: t.tunnelPort, portAuto: !!t.portAuto, transport: t.transport, all: t.all,
    inboundIds: t.inboundIds, links: t.links, enable: t.enable !== false, installedAt: t.installedAt || null,
    push: t.push || null, pending: !!t.installedAt && sha256(remoteToml(t)) !== t.pushedHash,
    status: status || null
  };
}

/** The gzipped binary for the public download route, or null for a wrong token. */
async function download(token, arch) {
  const t = list().find((x) => x.dlToken && token && x.dlToken.length === String(token).length
    && crypto.timingSafeEqual(Buffer.from(x.dlToken), Buffer.from(String(token))));
  if (!t || !ASSETS[arch]) return null;
  return zlib.gzipSync(await binaryFor(arch));
}

/** Knock on a TCP port. */
function reach(host, port, timeout = 5000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const s = net.connect({ host, port });
    const done = (ok, error) => { s.destroy(); resolve({ ok, ms: Date.now() - started, error }); };
    s.setTimeout(timeout, () => done(false, 'no answer in time'));
    s.once('connect', () => done(true, ''));
    s.once('error', (e) => done(false, /ECONNREFUSED/.test(e.code) ? 'refused' : e.message));
  });
}

module.exports = {
  VERSION, ASSETS, TRANSPORTS, LINK_MODES, PORT_CANDIDATES,
  exitDraft, normalize, services, liveServices, typesOf, serverToml, clientToml, applyScript, installScript, installCommand,
  installOverSsh, push, remoteStatus, sync, resume, remove, statusOf, parseLog, relaysFor, view, download, reach,
  noiseKeys, sshKeys, unzipOne, archOf, binaryFor, byId, list, short, remoteDir, remoteService, stopClient, hasSystemd
};
