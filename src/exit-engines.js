'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const exec = require('node:util').promisify(require('node:child_process').execFile);

const engines = ['rathole', 'backhaul', 'backhaul-mux', 'frp', 'kcp', 'gost', 'wireguard', 'ssh'];
const forward = engine => engine === 'gost' || engine === 'wireguard';
const releases = {
  backhaul: ['Musixal/Backhaul', '0.7.2',
    '57bf95c2eabeddb1152d2e94ac42f4310883ce0fb909ee2a57bd53503b2dabbc',
    '9a424c97ff16fc3f682e8314c418790d2b5bf3136e008edbb6cd402ea00999f6'],
  frp: ['fatedier/frp', '0.73.0',
    '9fdf16309634dcee8ef9158de71384a923b7d0ddaa9a20bce86bcbab4d79a32e',
    'c90ec4f6d315ec016f238b30057bf1040346b3d6105ac1e09e4ac350a9cd2efa'],
  gost: ['go-gost/gost', '3.3.3',
    'f4c1255dc892a7014c0ad6e5f1c3573108f7bea4403f04f21873406ab58aa666',
    '4c704c92df6eeea8a3b08d0de4fd3c44343095a20136b3b6cf334f98d2f174ab']
};

function asset(engine, arch, remote) {
  const kind = engine === 'backhaul-mux' ? 'backhaul' : engine === 'kcp' ? 'frp' : engine;
  if (!Object.hasOwn(releases, kind)) return null;
  if (!['x86_64', 'aarch64'].includes(arch)) throw new Error('This engine requires Linux amd64 or arm64');
  const [repo, version, amd, arm] = releases[kind];
  const cpu = arch === 'x86_64' ? 'amd64' : 'arm64';
  const name = kind + (kind === 'backhaul' ? '' : '_' + version) + '_linux_' + cpu;
  return { url: 'https://github.com/' + repo + '/releases/download/v' + version + '/' + name + '.tar.gz',
    hash: cpu === 'amd64' ? amd : arm, member: kind === 'frp' ? name + (remote ? '/frpc' : '/frps') : kind };
}

async function binary(engine, arch, cache) {
  if (engine === 'ssh') return '/usr/sbin/sshd';
  if (engine === 'wireguard') return process.env.NEXV_XRAY_BIN || '/usr/local/bin/xray';
  const a = asset(engine, arch, false);
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  const file = path.join(cache, a.hash);
  if (fs.existsSync(file)) return file;
  const tmp = fs.mkdtempSync(path.join(cache, 'download-'));
  try {
    const archive = path.join(tmp, 'archive');
    await exec('curl', ['-fsSL', '--max-time', '120', '--retry', '2', '-o', archive, a.url]);
    if (crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex') !== a.hash) throw new Error('Archive checksum mismatch');
    await exec('tar', ['-xzf', archive, '-C', tmp, a.member]);
    fs.chmodSync(path.join(tmp, a.member), 0o700);
    fs.renameSync(path.join(tmp, a.member), file);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  return file;
}

function config(t, remote, dir) {
  const { engine, tunnelPort: port, loopPort: local, exitPort: target, panelHost: host, token } = t;
  const loop = '127.0.0.1';
  if (engine === 'backhaul' || engine === 'backhaul-mux') {
    const transport = engine === 'backhaul-mux' ? 'tcpmux' : 'tcp';
    return remote
    ? `[client]
remote_addr = "${host}:${port}"
transport = "${transport}"
token = "${token}"
connection_pool = 4
retry_interval = 3
nodelay = true
`
    : `[server]
bind_addr = "0.0.0.0:${port}"
transport = "${transport}"
token = "${token}"
nodelay = true
ports = ["${loop}:${local}=${loop}:${target}"]
`;
  }
  if (engine === 'frp' || engine === 'kcp') {
    const auth = `auth.method = "token"\nauth.token = "${token}"\n`;
    return remote ? auth + `serverAddr = "${host}"
serverPort = ${port}
transport.protocol = "${engine === 'kcp' ? 'kcp' : 'tcp'}"
transport.tls.enable = true
loginFailExit = false
` + ['tcp', 'udp'].map(type => `[[proxies]]
name = "exit-${type}"
type = "${type}"
localIP = "127.0.0.1"
localPort = ${target}
remotePort = ${local}
`).join('') : auth + `bindPort = ${port}
${engine === 'kcp' ? 'kcpBindPort = ' + port : ''}
proxyBindAddr = "127.0.0.1"
transport.tls.force = true
allowPorts = [{ single = ${local} }]
`;
  }
  if (engine === 'gost') {
    const peer = t.iranHost + ':' + port;
    const service = { name: 'exit', addr: remote ? ':' + port : loop + ':' + local,
      handler: { type: remote ? 'forward' : 'tcp' }, listener: { type: remote ? 'wss' : 'tcp' },
      forwarder: { nodes: [{ name: 'node', addr: remote ? loop + ':' + target : peer }] } };
    if (remote) return JSON.stringify({ services: [service] });
    service.handler.chain = 'exit';
    return JSON.stringify({ services: [service], chains: [{ name: 'exit', hops: [{ name: 'hop',
      nodes: [{ name: 'node', addr: peer, connector: { type: 'forward' }, dialer: { type: 'wss' } }] }] }] });
  }
  if (engine === 'wireguard') {
    const settings = { secretKey: remote ? t.peer.privateKey : t.noise.privateKey,
      noKernelTun: true, mtu: 1280, peers: [remote ? { publicKey: t.noise.publicKey, allowedIPs: ['10.71.0.2/32'] }
        : { publicKey: t.peer.publicKey, endpoint: t.iranHost + ':' + port, allowedIPs: ['0.0.0.0/0'] }] };
    if (!remote) settings.address = ['10.71.0.2/32'];
    return JSON.stringify(remote ? {
      inbounds: [{ port, protocol: 'wireguard', settings }],
      outbounds: [{ protocol: 'freedom', tag: 'internet' }, { protocol: 'blackhole', tag: 'deny' }],
      routing: { domainStrategy: 'IPOnDemand', rules: [{ type: 'field', ip: ['127.0.0.0/8','10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','169.254.0.0/16','::1/128','fc00::/7','fe80::/10'], outboundTag: 'deny' }] }
    } : { inbounds: [{ listen: loop, port: local, protocol: 'socks', settings: { udp: true } }],
      outbounds: [{ protocol: 'wireguard', settings }] });
  }
  if (engine === 'ssh') return remote ? `Host exit
  HostName ${host}
  User root
  Port ${port}
  IdentityFile ${dir}/exit_key
  UserKnownHostsFile ${dir}/exit_hosts
  StrictHostKeyChecking yes
  IdentitiesOnly yes
  BatchMode yes
  ConnectionAttempts 15
  ConnectTimeout 8
  ServerAliveInterval 20
  ServerAliveCountMax 3
  ExitOnForwardFailure yes
  RemoteForward 127.0.0.1:${local} 127.0.0.1:${target}
` : `Port ${port}
HostKey ${dir}/host_key
PidFile ${dir}/sshd.pid
AuthorizedKeysFile ${dir}/allowed
UsePAM yes
AllowUsers root
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
AllowTcpForwarding remote
AllowStreamLocalForwarding no
GatewayPorts no
PermitListen 127.0.0.1:${local}
MaxSessions 0
PermitTunnel no
X11Forwarding no
AllowAgentForwarding no
ClientAliveInterval 20
ClientAliveCountMax 3
`;
  throw new Error('Unknown tunnel engine');
}

function args(engine, file, remote) {
  if (engine === 'ssh') return remote ? ['-NT', '-F', file, 'exit'] : ['-D', '-e', '-f', file];
  if (engine === 'wireguard') return ['run', '-format', 'json', '-config', file];
  return [engine === 'gost' ? '-C' : '-c', file];
}


// All remote commands operate on this tunnel's service and private directory.
function remoteInstall(t, dir) {
  const engine = t.engine;
  const file = dir + (engine === 'gost' || engine === 'wireguard' ? '/config.json' : '/config.toml');
  const steps = ['umask 077'];
  let bin = dir + '/engine';
  if (engine === 'ssh') {
    bin = '/usr/bin/ssh';
    const hosts = '[' + t.panelHost + ']:' + t.tunnelPort + ' ' + t.hostKey.publicKey;
    for (const [key, data] of [['exit_key', t.dialKey.privateKey], ['exit_hosts', hosts + '\n']]) {
      steps.push(`echo '${Buffer.from(data).toString('base64')}' | base64 -d > "$DIR/${key}" || fail "Key installation failed"`);
    }
  } else if (engine === 'wireguard') bin = '/usr/local/bin/xray';
  else {
    steps.push('case "$ARCH" in');
    for (const arch of ['x86_64', 'aarch64']) {
      const a = asset(engine, arch, true);
      steps.push(`  ${arch}) URL=${a.url}; HASH=${a.hash}; MEMBER=${a.member} ;;`);
    }
    steps.push(`  *) fail "Unsupported CPU" ;;
esac
curl -fsSL --max-time 120 --retry 2 -o "$DIR/package" "$URL" || fail "Node could not download ${engine}"
echo "$HASH  $DIR/package" | sha256sum -c - >/dev/null || fail "Archive checksum mismatch"
tar -xOzf "$DIR/package" "$MEMBER" > "$DIR/engine.new" || fail "Cannot extract ${engine}"
chmod 700 "$DIR/engine.new" && mv "$DIR/engine.new" "$DIR/engine" || fail "Cannot install ${engine}"
rm -f "$DIR/package"`);
  }
  if (file.endsWith('.json')) steps.push('ln -sfn config.toml "$DIR/config.json"');
  if (forward(engine)) {
    const proto = engine === 'wireguard' ? 'udp' : 'tcp';
    steps.push(`if ! systemctl is-active --quiet "$SERVICE" && command -v ss >/dev/null && ss -H -ln${proto === 'udp' ? 'u' : 't'} 'sport = :${t.tunnelPort}' | grep -q .; then
  fail "Tunnel port already in use on node"
fi
if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then ufw allow ${t.tunnelPort}/${proto} || fail "Firewall rejected port"; fi
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  firewall-cmd --add-port=${t.tunnelPort}/${proto} && firewall-cmd --permanent --add-port=${t.tunnelPort}/${proto} || fail "Firewall rejected port"
fi`);
  }
  steps.push(`[ -x "${bin}" ] || fail "Missing ${bin}"`);
  return { setup: steps.join('\n'), command: [bin, ...args(engine, file, true)].join(' ') };
}
module.exports = { engines, forward, asset, binary, config, args, remoteInstall };
