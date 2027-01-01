'use strict';

/**
 * Servers this panel looks after without running on them.
 *
 * A node is another server with Xray and a small agent on it, put there by
 * scripts/node-install.sh - either run by hand, which prints a connect code to
 * paste here, or run by this panel over SSH, which reads the code itself. The
 * code carries everything needed: where the agent listens, the key it wants,
 * the fingerprint of its certificate, and the Shadowsocks settings of the
 * Xray on it, so the panel can dial the agent and build an outbound to it.
 *
 * Two promises are kept here:
 *   - the agent is only ever spoken to over TLS pinned to the certificate in
 *     its code, so the key is never handed to anybody pretending to be it;
 *   - an SSH password is used for the one install and then forgotten - it is
 *     never written to the store, a file, or a log.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const tls = require('tls');
const { spawn } = require('child_process');
const db = require('./db');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'node-install.sh');
const AGENT = path.join(__dirname, '..', 'scripts', 'node-agent.py');

function nodes() {
  if (!Array.isArray(db.data.nodes)) db.data.nodes = [];
  return db.data.nodes;
}

function byId(id) {
  return nodes().find((n) => n.id === id) || null;
}

/* ------------------------------------------------------------- the code -- */

/** Read a connect code, or say plainly what is wrong with it. */
function parseCode(raw) {
  const text = String(raw || '').replace(/\s+/g, '');
  const m = /^nexv-node:([A-Za-z0-9_-]+)$/.exec(text);
  if (!m) throw new Error('that is not a node code - it starts with "nexv-node:"');
  let body;
  try {
    body = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
  } catch (_) {
    throw new Error('the code is incomplete - copy the whole line again');
  }
  const port = (v) => Number.isInteger(v) && v > 0 && v < 65536;
  if (!body || body.v !== 1 || typeof body.h !== 'string' || !body.h
    || !port(body.p) || !/^[0-9a-f]{64}$/.test(String(body.k))
    || !/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(String(body.f))
    || !body.s || !port(body.s.p) || typeof body.s.m !== 'string' || typeof body.s.k !== 'string') {
    throw new Error('the code is incomplete - copy the whole line again');
  }
  return body;
}

/* ------------------------------------------------------- talking to it -- */

/**
 * One request to a node's agent, over TLS pinned to its certificate.
 *
 * The connection is made and checked before http gets it, so not even the
 * request line - let alone the key - leaves this server until the far end
 * has shown the certificate the code promised.
 */
function request(node, method, urlPath, { timeout = 12000, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = https.request({
      host: node.host,
      port: node.agentPort,
      method,
      path: urlPath,
      headers: Object.assign({ 'X-Nexv-Key': node.token, 'Content-Length': payload ? payload.length : 0 },
        payload ? { 'Content-Type': 'application/json' } : {}),
      timeout,
      createConnection: (opts, done) => {
        const socket = tls.connect({
          host: node.host,
          port: node.agentPort,
          servername: /^[\d.]+$|:/.test(node.host) ? undefined : node.host,
          rejectUnauthorized: false
        });
        socket.setTimeout(timeout, () => socket.destroy(new Error('the server did not answer')));
        const onError = err => done(err);
        socket.once('error', onError);
        socket.once('secureConnect', () => {
          socket.off('error', onError);
          const cert = socket.getPeerCertificate();
          if (!cert || cert.fingerprint256 !== node.fingerprint) {
            socket.destroy();
            return done(new Error('this server showed a different certificate than its code - not connecting'));
          }
          done(null, socket);
        });
      }
    }, (res) => {
      let body = '';
      res.on('error', () => reject(new Error('The node response was interrupted.')));
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; if (body.length > 1e6) req.destroy(); });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(body); } catch (_) { /* below */ }
        if (res.statusCode !== 200 || !data) {
          return reject(new Error(res.statusCode === 404 ? 'the server refused the key' : `the server answered ${res.statusCode}`));
        }
        resolve({ data, ms: Date.now() - started });
      });
    });
    req.on('timeout', () => req.destroy(new Error('the server did not answer')));
    req.on('error', (err) => reject(new Error(friendly(err))));
    req.end(payload || undefined);
  });
}

function friendly(err) {
  const code = err && err.code;
  if (code === 'ECONNREFUSED') return 'nothing is listening on the node\'s port - is nexv-node running there?';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'the server cannot be reached';
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET') return 'the server did not answer - a firewall in the way?';
  if (code === 'ENOTFOUND') return 'that address does not resolve';
  return (err && err.message) || 'could not reach the server';
}

/* ------------------------------------------------------------- the list -- */

/** What the panel keeps about a node; the key and certificate stay server-side. */
function view(node) {
  return {
    id: node.id,
    name: node.name,
    host: node.host,
    agentPort: node.agentPort,
    hostname: node.hostname || '',
    outboundTag: node.outboundTag || '',
    hasOutbound: !!(node.outboundTag && (db.data.outbounds || []).some((o) =>
      o.tag === node.outboundTag && o.enable !== false && o.address === node.host)),
    createdAt: node.createdAt,
    lastSeen: node.lastSeen || 0,
    online: !!node.online,
    status: cache.get(node.id) ? cache.get(node.id).data : null,
    ping: cache.get(node.id) ? cache.get(node.id).ms : null,
    agentOld: !!node.agentOld
  };
}

function cleanName(name, fallback) {
  const text = String(name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
  return text || fallback;
}

/** Take a code, prove the server answers, and remember it. */
async function add({ code, name, host }) {
  const c = parseCode(code);
  const node = {
    id: db.id(),
    name: cleanName(name, c.n || c.h),
    host: String(host || c.h).trim(),
    agentPort: c.p,
    token: c.k,
    fingerprint: c.f,
    ss: { port: c.s.p, method: c.s.m, password: c.s.k },
    hostname: String(c.n || ''),
    outboundTag: '',
    createdAt: Date.now(),
    lastSeen: 0,
    online: false
  };
  const same = nodes().find((n) => n.host === node.host && n.agentPort === node.agentPort);
  if (same) {
    // the same server installed again: take the fresh keys, keep the rest
    Object.assign(same, { token: node.token, fingerprint: node.fingerprint, ss: node.ss, hostname: node.hostname });
    await refresh(same);
    db.saveNow();
    return { node: same, again: true };
  }
  await refresh(node, { mustAnswer: true });
  nodes().push(node);
  db.saveNow();
  return { node, again: false };
}

/* --------------------------------------------------------------- status -- */

const cache = new Map();   // id -> { at, data, ms }

/** Ask a node how it is. Kept a few seconds so two tabs do not ask twice. */
async function refresh(node, { mustAnswer = false, maxAge = 4000, timeout = 12000 } = {}) {
  const held = cache.get(node.id);
  if (held && Date.now() - held.at < maxAge) return held;
  try {
    const { data, ms } = await request(node, 'GET', '/status', { timeout });
    // the round trip without the moment the agent spent sampling the processor
    const entry = { at: Date.now(), data, ms: Math.max(1, ms - (Number(data.took) || 0)) };
    cache.set(node.id, entry);
    node.online = true;
    node.lastSeen = Date.now();
    node.failures = 0;
    node.agentOld = false;
    updateAgentIfOld(node, data.agent).catch(() => {});
    return entry;
  } catch (err) {
    node.online = false;
    node.failures = (node.failures || 0) + 1;
    cache.delete(node.id);
    if (mustAnswer) throw err;
    return { at: Date.now(), data: null, error: err.message };
  }
}

const ACTIONS = ['restart-xray', 'clean', 'update-xray', 'reboot', 'uninstall'];

async function action(node, name) {
  if (!ACTIONS.includes(name)) throw new Error('unknown action');
  const { data } = await request(node, 'POST', `/action/${name}`, { timeout: name === 'update-xray' ? 330000 : 90000 });
  cache.delete(node.id);
  if (!data.ok) throw new Error(data.error || 'the server could not do that');
  return data;
}

/** The outbound that dials this node's Xray. */
function outboundDraft(node, tag) {
  return {
    tag,
    protocol: 'shadowsocks',
    address: node.host,
    port: node.ss.port,
    method: node.ss.method,
    password: node.ss.password,
    network: 'tcp',
    security: 'none',
    enable: true
  };
}

function remove(id) {
  const list = nodes();
  const idx = list.findIndex((n) => n.id === id);
  if (idx < 0) return null;
  const [node] = list.splice(idx, 1);
  cache.delete(id);
  return node;
}

/* ------------------------------------------------------ install over SSH -- */

/**
 * Log in once with a password, run the installer, read back the code.
 *
 * OpenSSH is asked for the password through SSH_ASKPASS - a two-line script
 * that echoes it from its own environment - because ssh will not take one on
 * the command line, and sshpass is one more package to depend on. The child
 * is started in its own session with no terminal, which is what makes ssh use
 * the helper on versions that predate SSH_ASKPASS_REQUIRE. The helper is
 * deleted the moment ssh exits; the password lived only in that one child's
 * environment.
 *
 * The installer and the agent are sent from this panel's own copy, so the
 * node needs GitHub only for Xray itself.
 */
function installOverSsh({ host, port, user, password }, { timeout = 8 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    host = String(host || '').trim();
    port = Number(port) || 22;
    user = String(user || 'root').trim() || 'root';
    if (!/^[A-Za-z0-9.:_-]{1,253}$/.test(host)) return reject(new Error('that address does not look right'));
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(user)) return reject(new Error('that username does not look right'));
    if (!(port > 0 && port < 65536)) return reject(new Error('the SSH port is a number from 1 to 65535'));
    if (!password) return reject(new Error('the password is empty'));

    let script;
    let agent;
    try {
      script = fs.readFileSync(SCRIPT, 'utf8');
      agent = fs.readFileSync(AGENT).toString('base64');
    } catch (err) {
      return reject(new Error(`the installer is missing from this panel: ${err.message}`));
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-ssh-'));
    const helper = path.join(dir, 'pass');
    fs.writeFileSync(helper, '#!/bin/sh\nprintf \'%s\\n\' "$NEXV_SSH_PASS"\n', { mode: 0o700 });
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* gone */ } };

    // root needs no sudo; anyone else is asked to become root with the same password
    const remote = user === 'root'
      ? `NEXV_NODE_AGENT_B64='${agent}' bash -s -- --quiet`
      : `sudo -S -p '' env NEXV_NODE_AGENT_B64='${agent}' bash -c 'exec bash -s -- --quiet'`;

    const child = spawn('ssh', [
      '-p', String(port),
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'LogLevel=ERROR',
      '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=15',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '-o', 'NumberOfPasswordPrompts=1',
      `${user}@${host}`,
      remote
    ], {
      detached: true,   // its own session, no terminal: ssh then uses the helper
      stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, {
        SSH_ASKPASS: helper,
        SSH_ASKPASS_REQUIRE: 'force',
        DISPLAY: process.env.DISPLAY || ':0',
        NEXV_SSH_PASS: password
      })
    });

    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { child.kill('SIGKILL'); } }, timeout);
    child.stdout.on('data', (b) => { out += b; if (out.length > 2e6) out = out.slice(-1e6); });
    child.stderr.on('data', (b) => { err += b; if (err.length > 1e5) err = err.slice(-5e4); });
    child.on('error', (e) => { clearTimeout(timer); cleanup(); reject(new Error(`could not run ssh: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      cleanup();
      const got = /NEXV_NODE_CODE=(\S+)/.exec(out);
      if (got) return resolve(got[1]);
      const said = /NEXV_NODE_ERROR=(.+)/.exec(out);
      if (said) return reject(new Error(said[1].trim()));
      const text = `${err}\n${out}`;
      if (/Permission denied|Authentication failed/i.test(text)) return reject(new Error('wrong username or password (or this server does not allow password login)'));
      if (/Connection refused/i.test(text)) return reject(new Error('SSH is not open on that port'));
      if (/timed out|No route to host/i.test(text)) return reject(new Error('the server did not answer on that port'));
      if (/Could not resolve/i.test(text)) return reject(new Error('that address does not resolve'));
      if (/sudo/i.test(text) && user !== 'root') return reject(new Error(`${user} could not become root - use root`));
      const last = text.trim().split('\n').filter(Boolean).slice(-1)[0] || `ssh exited with ${code}`;
      reject(new Error(last.slice(0, 300)));
    });
    // a non-root login reads the password once more for sudo, then the script
    if (user !== 'root') child.stdin.write(`${password}\n`);
    child.stdin.end(script);
  });
}

function log(message) {
  const d = db.data;
  if (!Array.isArray(d.logs)) return;
  d.logs.unshift({ at: Date.now(), type: 'node', message });
  if (d.logs.length > 500) d.logs.length = 500;
}

/* ------------------------------------------------------ the agent itself -- */

/*
 * The agent this panel carries, and the newest it knows. A node that reports
 * an older one (and is new enough to take an update) is sent this copy - so a
 * panel update brings its nodes along without anybody logging in to them.
 */
function bundledAgent() {
  const code = fs.readFileSync(AGENT);
  const m = /^VERSION = '([\d.]+)'/m.exec(code.toString('utf8'));
  return { code, version: m ? m[1] : '0' };
}

function older(a, b) {
  const x = String(a || '0').split('.').map(Number);
  const y = String(b || '0').split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  }
  return false;
}

const updating = new Map();
const lastAttempt = new Map();
async function updateAgentIfOld(node, reported, manual = false) {
  const mine = bundledAgent();
  if (!reported || !older(reported, mine.version)) return;
  if (older(reported, '1.1.0')) { node.agentOld = true; return; }
  if (updating.has(node.id)) return updating.get(node.id);
  // Allow time for the scheduled restart, even when the user clicks again.
  if (Date.now() - (lastAttempt.get(node.id) || 0) < (manual ? 15000 : 3600000)) return;
  lastAttempt.set(node.id, Date.now());
  const body = { agent: mine.code.toString('base64'), sha256: crypto.createHash('sha256').update(mine.code).digest('hex') };
  const task = module.exports.request(node, 'POST', '/action/update-agent', { timeout: 30000, body })
    .then(({ data }) => {
      if (!data.ok) {
        const error = new Error('Agent update rejected');
        error.reason = data.error === 'the new agent did not arrive whole' ? 'integrity'
          : String(data.error).startsWith('the new agent does not compile') ? 'python' : 'rejected';
        throw error;
      }
      log(`node "${node.name}": agent update accepted ${reported} -> ${mine.version}`);
    }).catch(err => {
      lastAttempt.delete(node.id);
      log(`node "${node.name}": agent update failed`);
      throw err;
    }).finally(() => updating.delete(node.id));
  updating.set(node.id, task);
  return task;
}

async function ensureAgent(node, minimum = '1.3.0') {
  const ping = async () => {
    const { data } = await module.exports.request(node, 'GET', '/ping', { timeout: 3000 });
    return /^\d+\.\d+\.\d+$/.test(data.agent) ? data.agent : null;
  };
  const version = await ping();
  if (!version || older(version, '1.1.0')) return 'This node requires a manual agent upgrade.';
  if (!older(version, minimum)) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await updateAgentIfOld(node, version, true);
      break;
    } catch (err) {
      if (err.reason === 'python') return 'The node could not compile the new Python agent.';
      if (err.reason === 'rejected') return 'The node refused the agent update.';
      if (err.code === 'ENOENT' || err.code === 'EACCES') return 'The panel cannot read scripts/node-agent.py.';
      if (err.reason === 'integrity' && attempt) return 'The agent download failed its integrity check.';
      // The node may have installed the file before the response was lost.
      await new Promise(resolve => setTimeout(resolve, 3500));
      const active = await ping().catch(() => null);
      if (active && !older(active, minimum)) return null;
      if (attempt || !active || byId(node.id) !== node) {
        return 'Agent upload failed. Run the agent repair script on the node.';
      }
    }
  }
  // Accepting the update only schedules a restart. Verify the running process.
  for (let i = 0; i < 8; i++) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const active = await ping().catch(() => null);
    if (active && !older(active, minimum)) return null;
  }
  return 'The updated node agent did not start. Check the nexv-node service.';
}

/* ------------------------------------------------------------- watching -- */

/**
 * Look at every node every two minutes, and say when one goes away or comes
 * back - in the panel's log, and to the admin on Telegram if the bot is set
 * up. Twice in a row before calling it down, so one lost packet is not news.
 */
let watching = null;
function watch(tell) {
  if (watching) return;
  watching = setInterval(async () => {
    for (const node of nodes().slice()) {
      const was = node.reported || 'up';
      await refresh(node, { maxAge: 0 });
      let now = was;
      if (node.online) now = 'up';
      else if ((node.failures || 0) >= 2) now = 'down';
      if (now !== was) {
        node.reported = now;
        const msg = now === 'down'
          ? `node "${node.name}" (${node.host}) is not answering`
          : `node "${node.name}" (${node.host}) is back`;
        const d = db.data;
        if (Array.isArray(d.logs)) {
          d.logs.unshift({ at: Date.now(), type: 'node', message: msg });
          if (d.logs.length > 500) d.logs.length = 500;
        }
        db.save();
        if (tell) {
          tell(now === 'down'
            ? `⚠️ سرور «${node.name}» (${node.host}) جواب نمی‌دهد.`
            : `✅ سرور «${node.name}» (${node.host}) دوباره وصل شد.`).catch(() => {});
        }
      }
    }
  }, 2 * 60 * 1000);
  watching.unref?.();
}

module.exports = {
  nodes, byId, parseCode, request, view, add, refresh, action, outboundDraft, remove,
  installOverSsh, watch, ACTIONS, SCRIPT, AGENT,
  bundledAgent, older, ensureAgent
};
