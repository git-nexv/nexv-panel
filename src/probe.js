'use strict';
// Run an isolated Xray process. Probe the exit first, then (when supported)
// send the same request through a private copy of the selected inbound.
const fs = require('fs');
const os = require('os');
const net = require('net');
const tls = require('node:tls');
const path = require('path');
const { spawn } = require('child_process');

const XRAY_BIN = process.env.NEXV_XRAY_BIN || '/usr/local/bin/xray';

// Prefer a verified HTTPS response. Plain HTTP fallbacks must also
// include the expected connectivity marker, not a captive portal page.
const TARGETS = process.env.NEXV_PROBE_HOST
  ? [{
    host: process.env.NEXV_PROBE_HOST,
    path: process.env.NEXV_PROBE_PATH || '/generate_204',
    tls: process.env.NEXV_PROBE_TLS === '1',
    port: Number(process.env.NEXV_PROBE_PORT || (process.env.NEXV_PROBE_TLS === '1' ? 443 : 80))
  }]
  : [
    { host: 'cp.cloudflare.com', path: '/generate_204', port: 443, tls: true, expected: 204 },
    { host: 'connectivitycheck.gstatic.com', path: '/generate_204', port: 443, tls: true, expected: 204 },
    { host: 'www.msftconnecttest.com', path: '/connecttest.txt', port: 80, expected: 200, marker: 'Microsoft Connect Test' },
    { host: 'detectportal.firefox.com', path: '/success.txt', port: 80, expected: 200, marker: 'success' }
  ];

const BOOT_TIMEOUT = 20000;
const TEST_TIMEOUT = 8000;
const RETRY_TIMEOUT = 5000;

/** A loopback port nobody is listening on. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Wait until something is accepting connections there, or give up. */
function waitForPort(port, deadline, stopped) {
  return new Promise((resolve) => {
    const tryOnce = () => {
      if (stopped() || Date.now() > deadline) return resolve(false);
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.on('error', () => {
        socket.destroy();
        setTimeout(tryOnce, 120);
      });
    };
    tryOnce();
  });
}

function throughSocks(port, target, timeout) {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535 ||
        !target.host || Buffer.byteLength(target.host) > 255 || /[\s\0]/.test(target.host + target.path)) {
      return reject(new Error('invalid probe target'));
    }
    const socket = net.connect({ host: '127.0.0.1', port });
    let stream = socket;
    let stage = 'greeting';
    let buffer = Buffer.alloc(0);
    let done = false;
    const finish = (error, code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.destroy();
      if (error) reject(new Error(error));
      else resolve(code);
    };
    const timer = setTimeout(() => finish('request timed out'), timeout);
    function watch(s) {
      s.on('error', () => finish(stage + ' connection failed'));
      s.on('close', () => finish(stage + ' connection closed'));
    }
    function http() {
      stage = 'HTTP';
      stream.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf('\r\n');
        if (end < 0 && buffer.length < 4096) return;
        const match = end >= 0 && /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(buffer.toString('ascii', 0, end));
        if (!match) return finish('invalid HTTP response');
        const code = Number(match[1]);
        if (target.marker && code === target.expected) {
          const start = buffer.indexOf('\r\n\r\n');
          if (start < 0 || !buffer.includes(target.marker, start + 4)) {
            if (buffer.length > 16384) finish('unexpected connectivity page');
            return;
          }
        }
        finish(null, code);
      });
      const authority = [80, 443].includes(target.port) ? target.host : target.host + ':' + target.port;
      stream.write(`GET ${target.path} HTTP/1.1\r\nHost: ${authority}\r\nUser-Agent: nexv-probe\r\nConnection: close\r\n\r\n`);
    }
    function handshake(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 2) return;
      if (buffer[0] !== 5 || buffer[1] !== 0) return finish('SOCKS negotiation failed');
      if (stage === 'greeting') {
        stage = 'SOCKS';
        buffer = Buffer.alloc(0);
        const name = Buffer.from(target.host);
        const tail = Buffer.alloc(2);
        tail.writeUInt16BE(target.port);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, tail]));
        return;
      }
      if (buffer.length < 5) return;
      const size = { 1: 10, 3: 7 + buffer[4], 4: 22 }[buffer[3]];
      if (!size) return finish('invalid SOCKS address');
      if (buffer.length < size) return;
      socket.off('data', handshake);
      buffer = Buffer.alloc(0);
      if (!target.tls) return http();
      stage = 'TLS';
      stream = tls.connect({ socket, servername: target.host, rejectUnauthorized: true }, http);
      watch(stream);
    }
    watch(socket);
    socket.on('connect', () => socket.write(Buffer.from([5, 1, 0])));
    socket.on('data', handshake);
  });
}

async function checkTargets(port, targets) {
  const tried = [];
  for (const target of targets) {
    const started = Date.now();
    try {
      const status = await throughSocks(port, target, tried.length ? RETRY_TIMEOUT : TEST_TIMEOUT);
      if (target.expected ? status !== target.expected : status < 200 || status >= 300) {
        tried.push(`${target.host}: HTTP ${status}`);
        continue;
      }
      return { ok: true, ms: Date.now() - started, status, through: target.host + target.path, tried };
    } catch (err) {
      tried.push(`${target.host}: ${err.message}`);
    }
  }
  return { ok: false, stage: 'exit', error: 'Exit connectivity check failed. ' + tried.join(' · '), tried };
}

/** Is anything at all listening there? Answers the commonest typo on its own. */
function reachable(host, port, timeout = 4000) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return resolve(false);
    const socket = net.connect({ host, port });
    const done = (answer) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(timeout, () => done(false));
    socket.on('connect', () => done(true));
    socket.on('error', () => done(false));
  });
}

async function testOutbound(outbound, peer, inbound) {
  if (!fs.existsSync(XRAY_BIN)) {
    return { ok: false, error: 'xray is not installed on this server' };
  }

  /*
   * SOCKS answers "connected" before the far server has been dialled, so a
   * wrong port and a wrong id look identical by the time the request fails.
   * One TCP connection first tells the two apart, and a wrong port is the
   * mistake people actually make.
   */
  if (outbound.protocol !== 'wireguard' && outbound.streamSettings?.network !== 'kcp' && peer && peer.address && peer.port) {
    if (!(await reachable(peer.address, Number(peer.port)))) {
      return { ok: false, error: `Cannot reach the node on TCP port ${peer.port}. Check its listener and provider firewall.` };
    }
  }

  const socks = (tag, port) => ({
    tag, port, listen: '127.0.0.1', protocol: 'socks', settings: { auth: 'noauth', udp: false }
  });
  const used = new Set();
  const nextPort = async () => {
    let candidate;
    do { candidate = await freePort(); } while (used.has(candidate));
    used.add(candidate);
    return candidate;
  };
  const port = await nextPort();
  const config = {
    log: { loglevel: 'warning' },
    inbounds: [socks('probe-in', port)],
    outbounds: [{ ...outbound, tag: 'probe-out' }]
  };
  let routePort;
  if (inbound) {
    let entry;
    try {
      entry = require('./node-route').localEntry(inbound, await nextPort());
    } catch {
      return { ok: false, stage: 'inbound', error: 'Could not build the local inbound test. Check the certificate and transport settings.' };
    }
    if (entry) {
      routePort = await nextPort();
      config.inbounds.push(socks('probe-route', routePort), entry.incoming);
      config.outbounds.push(entry.outgoing);
      config.routing = { rules: [
        { type: 'field', inboundTag: ['probe-route'], outboundTag: 'probe-client' },
        { type: 'field', inboundTag: ['probe-entry'], outboundTag: 'probe-out' }
      ] };
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-probe-'));
  const file = path.join(dir, 'config.json');
  let child;
  try {
    fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    child = spawn(XRAY_BIN, ['run', '-c', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    // keep Xray's own words: "could not start" alone hides which setting it refused
    let said = '';
    const hear = chunk => { if (said.length < 8192) said += chunk; };
    child.stdout.on('data', hear);
    child.stderr.on('data', hear);
    let exited = false;
    child.once('error', () => { exited = true; });
    child.once('exit', () => { exited = true; });
    const up = await waitForPort(port, Date.now() + BOOT_TIMEOUT, () => exited);
    if (!up || exited) {
      if (exited) await new Promise(r => setTimeout(r, 50));
      const reason = (said.match(/Failed to start:.*/) || [])[0];
      const detail = reason ? ' ' + reason.replace(/^.*> /, '').slice(0, 300) : '';
      return { ok: false, stage: 'startup',
        error: (exited ? 'Xray could not start the test configuration.' : 'Xray test startup timed out.') + detail };
    }
    const result = await checkTargets(port, TARGETS);
    if (!result.ok || !routePort) return result;
    const routed = await checkTargets(routePort, TARGETS.filter(t => t.host + t.path === result.through));
    if (!routed.ok) return { ok: false, stage: 'inbound', error: 'The exit answered, but the local inbound test failed. Check TLS, SNI and transport settings.' };
    return { ...routed, inboundTested: true };
  } finally {
    if (child?.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function listenerReady(entry) {
  if (!entry || !['vless', 'trojan', 'vmess'].includes(entry.protocol) ||
      !['tcp', 'ws', 'xhttp', 'httpupgrade'].includes(entry.network || 'tcp')) return true;
  const listen = entry.listen || '0.0.0.0';
  if (!['0.0.0.0', '::', '127.0.0.1', '::1'].includes(listen)) return true;
  return reachable(listen.includes(':') ? '::1' : '127.0.0.1', Number(entry.port), 1500);
}

module.exports = { testOutbound, listenerReady };
