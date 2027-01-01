'use strict';
/*
 * Tunnels: this server (in Iran) to a server abroad.
 *
 * The far server runs no panel. It runs one small Xray of its own, installed
 * by a single pasted command (or over SSH from here), listening on three
 * doors at once, each dressed as something different:
 *
 *   xhttp   VLESS over XHTTP inside REALITY - to a censor it is an ordinary
 *           HTTPS visit to the disguise site, with a real certificate, and the
 *           traffic is split into web-like requests
 *   hy2     Hysteria2 with Salamander - QUIC on UDP, every byte scrambled so
 *           no QUIC or Hysteria fingerprint is left; fast on bad links
 *   vision  VLESS + Vision inside REALITY on raw TCP - the classic, as a spare
 *
 * This panel dials all three and keeps them in one balancer that probes each
 * every minute, so traffic moves on its own to whichever door still answers
 * when one gets blocked. Inbounds chosen on the tunnel then leave through it.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const XRAY_BIN = process.env.NEXV_XRAY_BIN || '/usr/local/bin/xray';
const SNI_CHOICES = ['www.speedtest.net', 'www.microsoft.com', 'dl.google.com', 'www.apple.com', 'www.yahoo.com'];
const KINDS = ['xhttp', 'hy2', 'vision'];
const DEFAULT_PORTS = { xhttp: 443, hy2: 443, vision: 8443 };
const PROBE_URL = 'https://www.gstatic.com/generate_204';
const SERVICE = 'nexv-tunnel';
const HOST_RE = /^[A-Za-z0-9.-]{1,253}$|^[0-9a-fA-F:]{2,39}$/;

function b64url(buf) { return Buffer.from(buf).toString('base64url'); }

/** A REALITY key pair in the form Xray prints. */
function realityPair() {
  const { d, x } = crypto.generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' });
  return { privateKey: d, publicKey: x };
}

/** A self-signed certificate for the Hysteria door, good for ten years, and its pin. */
function selfCert(domain) {
  const out = execFileSync(XRAY_BIN, ['tls', 'cert', `--domain=${domain}`, '--json', '--expire=87600h'], { timeout: 15000 }).toString();
  const { certificate, key } = JSON.parse(out);
  const pin = new crypto.X509Certificate(certificate.join('\n')).fingerprint256.replace(/:/g, '').toLowerCase();
  return { certificate, key, pin };
}

function cleanPort(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

/** Shape what the form sent into a stored tunnel, keeping secrets from `existing`. */
function normalize(body, existing) {
  const host = String(body.host ?? existing?.host ?? '').trim().replace(/^\[|\]$/g, '');
  if (!HOST_RE.test(host)) throw new Error('the foreign server address does not look right');
  const sni = String(body.sni ?? existing?.sni ?? SNI_CHOICES[0]).trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(sni)) throw new Error('the disguise site must be a domain name, like www.speedtest.net');
  const ports = {};
  for (const k of KINDS) ports[k] = cleanPort(body.ports?.[k], existing?.ports?.[k] ?? DEFAULT_PORTS[k]);
  if (ports.xhttp === ports.vision) throw new Error('REALITY + XHTTP and REALITY + TCP need different TCP ports');
  const kinds = Array.isArray(body.kinds) ? body.kinds.filter(k => KINDS.includes(k)) : (existing?.kinds || KINDS.slice());
  if (!kinds.length) throw new Error('keep at least one disguise on');

  const t = Object.assign({}, existing || {}, {
    id: existing?.id || crypto.randomUUID(),
    name: String(body.name ?? existing?.name ?? '').trim().slice(0, 40) || host,
    host, sni, ports, kinds,
    enable: body.enable ?? existing?.enable ?? true,
    all: !!(body.all ?? existing?.all ?? true),
    inboundIds: Array.isArray(body.inboundIds) ? body.inboundIds.map(String) : (existing?.inboundIds || [])
  });
  /* a new disguise site needs a certificate in its name; everything else is
     kept, so a server already installed does not have to be set up again */
  t.uuid = t.uuid || crypto.randomUUID();
  if (!t.reality) t.reality = { ...realityPair(), shortId: crypto.randomBytes(8).toString('hex') };
  t.xhttpPath = t.xhttpPath || `/${b64url(crypto.randomBytes(9))}`;
  /* copies, not the stored objects: the old tunnel has to stay as it was to
     tell whether the far server needs setting up again */
  t.hy2 = t.hy2 ? { ...t.hy2 } : { auth: b64url(crypto.randomBytes(18)), obfs: b64url(crypto.randomBytes(18)) };
  if (!t.hy2.pin || t.hy2.sni !== sni) Object.assign(t.hy2, selfCert(sni), { sni });
  if (existing && JSON.stringify(farConfig(existing)) !== JSON.stringify(farConfig(t))) t.installedAt = null;
  return t;
}

function tag(t, kind) { return `tunnel-${t.id.slice(0, 8)}-${kind}`; }
function balancerTag(t) { return `tunnel-${t.id.slice(0, 8)}`; }

function realityServer(t) {
  return { target: `${t.sni}:443`, serverNames: [t.sni], privateKey: t.reality.privateKey, shortIds: [t.reality.shortId] };
}

/** The whole config of the far server's Xray. */
function farConfig(t) {
  const inbounds = [];
  if (t.kinds.includes('xhttp')) inbounds.push({
    tag: 'xhttp', port: t.ports.xhttp, protocol: 'vless',
    settings: { clients: [{ id: t.uuid }], decryption: 'none' },
    streamSettings: { network: 'xhttp', xhttpSettings: { path: t.xhttpPath, mode: 'auto' }, security: 'reality', realitySettings: realityServer(t) }
  });
  if (t.kinds.includes('vision')) inbounds.push({
    tag: 'vision', port: t.ports.vision, protocol: 'vless',
    settings: { clients: [{ id: t.uuid, flow: 'xtls-rprx-vision' }], decryption: 'none' },
    streamSettings: { network: 'raw', security: 'reality', realitySettings: realityServer(t) }
  });
  if (t.kinds.includes('hy2')) inbounds.push({
    tag: 'hy2', port: t.ports.hy2, protocol: 'hysteria',
    settings: { version: 2, clients: [{ auth: t.hy2.auth }] },
    streamSettings: {
      network: 'hysteria', hysteriaSettings: { version: 2 },
      security: 'tls', tlsSettings: { alpn: ['h3'], certificates: [{ certificate: t.hy2.certificate, key: t.hy2.key }] },
      finalmask: { udp: [{ type: 'salamander', settings: { password: t.hy2.obfs } }] }
    }
  });
  return {
    log: { loglevel: 'warning' },
    inbounds,
    outbounds: [{ tag: 'out', protocol: 'freedom', settings: { domainStrategy: 'UseIP' } }, { tag: 'block', protocol: 'blackhole' }],
    // the far server's own network is nobody's business from the tunnel
    routing: { rules: [{ type: 'field', ip: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', 'fc00::/7', '::1/128'], outboundTag: 'block' }] }
  };
}

/** This side's outbound for one door. */
function outboundFor(t, kind, tagName = tag(t, kind)) {
  const host = t.host;
  const reality = { serverName: t.sni, publicKey: t.reality.publicKey, shortId: t.reality.shortId, fingerprint: 'chrome' };
  if (kind === 'xhttp') return {
    tag: tagName, protocol: 'vless',
    settings: { address: host, port: t.ports.xhttp, id: t.uuid, encryption: 'none' },
    streamSettings: { network: 'xhttp', xhttpSettings: { path: t.xhttpPath, mode: 'auto' }, security: 'reality', realitySettings: reality }
  };
  if (kind === 'vision') return {
    tag: tagName, protocol: 'vless',
    settings: { address: host, port: t.ports.vision, id: t.uuid, flow: 'xtls-rprx-vision', encryption: 'none' },
    streamSettings: { network: 'raw', security: 'reality', realitySettings: reality }
  };
  return {
    tag: tagName, protocol: 'hysteria',
    settings: { version: 2, address: host, port: t.ports.hy2 },
    streamSettings: {
      network: 'hysteria', hysteriaSettings: { version: 2, auth: t.hy2.auth },
      security: 'tls', tlsSettings: { serverName: t.sni, alpn: ['h3'], pinnedPeerCertSha256: t.hy2.pin },
      finalmask: { udp: [{ type: 'salamander', settings: { password: t.hy2.obfs } }] }
    }
  };
}

/**
 * What the tunnels add to this panel's Xray config: outbounds, one balancer
 * per tunnel, the probes that drive them, and the rules that send inbounds in.
 */
function contribute(d, inbounds) {
  const out = { outbounds: [], balancers: [], subjects: [], rules: [] };
  const known = new Map(inbounds.map(i => [i.id, i.tag]));
  for (const t of d.tunnels || []) {
    if (t.enable === false || !t.kinds?.length) continue;
    const tags = t.kinds.map(k => tag(t, k));
    t.kinds.forEach(k => out.outbounds.push(outboundFor(t, k)));
    out.balancers.push({ tag: balancerTag(t), selector: tags, strategy: { type: 'leastPing' }, fallbackTag: tags[0] });
    out.subjects.push(...tags);
    const inboundTag = t.all
      ? inbounds.map(i => i.tag).filter(Boolean)
      : (t.inboundIds || []).map(id => known.get(id)).filter(Boolean);
    if (inboundTag.length) out.rules.push({ type: 'field', inboundTag, balancerTag: balancerTag(t) });
  }
  return out;
}

/** The bash that sets up the far server: Xray in a folder of its own, one service, the ports opened. */
function installScript(t) {
  const config = Buffer.from(JSON.stringify(farConfig(t), null, 1)).toString('base64');
  const tcp = [...new Set(t.kinds.filter(k => k !== 'hy2').map(k => t.ports[k]))];
  const udp = t.kinds.includes('hy2') ? [t.ports.hy2] : [];
  return `#!/bin/bash
# NexV tunnel - far end. Safe to run again; it replaces its own files only.
set -e
say() { echo "NEXV_TUNNEL: $*"; }
fail() { echo "NEXV_TUNNEL_ERROR=$*"; exit 1; }
[ "$(id -u)" = 0 ] || fail "run this as root"
DIR=/usr/local/share/${SERVICE}
mkdir -p "$DIR"
case "$(uname -m)" in
  x86_64|amd64) A=64 ;; aarch64|arm64) A=arm64-v8a ;; armv7*) A=arm32-v7a ;; *) fail "unsupported CPU $(uname -m)" ;;
esac
if ! "$DIR/xray" version 2>/dev/null | grep -q '^Xray 2[6-9]'; then
  say "downloading Xray"
  command -v curl >/dev/null || { (apt-get update -qq && apt-get install -y -qq curl) >/dev/null 2>&1 || yum install -y -q curl >/dev/null 2>&1 || fail "install curl first"; }
  curl -fsSL --retry 3 -o "$DIR/xray.zip" "https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-$A.zip" || fail "could not download Xray from GitHub"
  if command -v unzip >/dev/null; then unzip -oq "$DIR/xray.zip" xray -d "$DIR"
  elif command -v python3 >/dev/null; then python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extract('xray', sys.argv[2])" "$DIR/xray.zip" "$DIR"
  else (apt-get install -y -qq unzip || yum install -y -q unzip) >/dev/null 2>&1 && unzip -oq "$DIR/xray.zip" xray -d "$DIR" || fail "install unzip first"; fi
  chmod +x "$DIR/xray"; rm -f "$DIR/xray.zip"
fi
echo '${config}' | base64 -d > "$DIR/config.json"
chmod 600 "$DIR/config.json"
"$DIR/xray" run -test -c "$DIR/config.json" >/dev/null 2>&1 || fail "$("$DIR/xray" run -test -c "$DIR/config.json" 2>&1 | tail -1)"
cat > /etc/systemd/system/${SERVICE}.service <<UNIT
[Unit]
Description=NexV tunnel (far end)
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=$DIR/xray run -c $DIR/config.json
Restart=always
RestartSec=3
LimitNOFILE=1048576
[Install]
WantedBy=multi-user.target
UNIT
systemctl stop ${SERVICE} 2>/dev/null || true
for p in ${tcp.join(' ')}; do [ -z "$(ss -Htln "sport = :$p" 2>/dev/null)" ] || fail "TCP port $p is already used by another program on this server - pick another port in the panel"; done
for p in ${udp.join(' ')}; do [ -z "$(ss -Hnlu "sport = :$p" 2>/dev/null)" ] || fail "UDP port $p is already used by another program on this server - pick another port in the panel"; done
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
  ${tcp.map(p => `ufw allow ${p}/tcp >/dev/null;`).join(' ')} ${udp.map(p => `ufw allow ${p}/udp >/dev/null;`).join(' ')} true
fi
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  for spec in ${[...tcp.map(p => `${p}/tcp`), ...udp.map(p => `${p}/udp`)].join(' ')}; do
    firewall-cmd -q --permanent --add-port="$spec"
    firewall-cmd -q --add-port="$spec"
  done
fi
systemctl daemon-reload
systemctl enable -q ${SERVICE}
systemctl restart ${SERVICE}
sleep 2
systemctl is-active -q ${SERVICE} || fail "$(journalctl -u ${SERVICE} -n 3 --no-pager 2>/dev/null | tail -1)"
echo "NEXV_TUNNEL_OK"
`;
}

/** One line to paste on the far server as root. */
function installCommand(t) {
  return `echo '${Buffer.from(installScript(t)).toString('base64')}' | base64 -d | bash`;
}

/** Run the installer over SSH with a password, the way nodes are added. */
function installOverSsh(t, { port, user, password }, { timeout = 5 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    port = Number(port) || 22;
    user = String(user || 'root').trim() || 'root';
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(user)) return reject(new Error('that username does not look right'));
    if (!(port > 0 && port < 65536)) return reject(new Error('the SSH port is a number from 1 to 65535'));
    if (!password) return reject(new Error('the password is empty'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-tun-'));
    const helper = path.join(dir, 'pass');
    fs.writeFileSync(helper, '#!/bin/sh\nprintf \'%s\\n\' "$NEXV_SSH_PASS"\n', { mode: 0o700 });
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* gone */ } };
    const remote = user === 'root' ? 'bash -s' : "sudo -S -p '' bash -c 'exec bash -s'";
    const child = spawn('ssh', [
      '-p', String(port), '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15',
      '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '-o', 'NumberOfPasswordPrompts=1', `${user}@${t.host}`, remote
    ], {
      detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { SSH_ASKPASS: helper, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || ':0', NEXV_SSH_PASS: password })
    });
    let out = '';
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { child.kill('SIGKILL'); } }, timeout);
    child.stdout.on('data', b => { out += b; });
    child.stderr.on('data', b => { out += b; });
    child.on('error', e => { clearTimeout(timer); cleanup(); reject(new Error(`could not run ssh: ${e.message}`)); });
    child.on('close', code => {
      clearTimeout(timer); cleanup();
      if (/NEXV_TUNNEL_OK/.test(out)) return resolve();
      const said = /NEXV_TUNNEL_ERROR=(.+)/.exec(out);
      if (said) return reject(new Error(said[1].trim()));
      if (/Permission denied|Authentication failed/i.test(out)) return reject(new Error('wrong username or password (or this server does not allow password login)'));
      if (/Connection refused/i.test(out)) return reject(new Error('SSH is not open on that port'));
      if (/timed out|No route to host/i.test(out)) return reject(new Error('the server did not answer on that port'));
      reject(new Error((out.trim().split('\n').pop() || `ssh exited with ${code}`).slice(0, 300)));
    });
    if (user !== 'root') child.stdin.write(`${password}\n`);
    child.stdin.end(installScript(t));
  });
}

/** What the page may see: no private keys, no certificate key. */
function view(t, health) {
  return {
    id: t.id, name: t.name, host: t.host, sni: t.sni, ports: t.ports, kinds: t.kinds,
    enable: t.enable !== false, all: t.all, inboundIds: t.inboundIds, installedAt: t.installedAt || null,
    balancer: balancerTag(t), health: health || null
  };
}

module.exports = {
  KINDS, SNI_CHOICES, DEFAULT_PORTS, PROBE_URL,
  normalize, farConfig, outboundFor, contribute, installScript, installCommand, installOverSsh, view, tag, balancerTag
};
