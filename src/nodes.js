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
        socket.once('secureConnect', () => {
          const cert = socket.getPeerCertificate();
          if (!cert || cert.fingerprint256 !== node.fingerprint) {
            socket.destroy();
            return done(new Error('this server showed a different certificate than its code - not connecting'));
          }
          done(null, socket);
        });
        socket.once('error', (err) => done(err));
      }
    }, (res) => {
      let body = '';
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
    hasOutbound: !!(node.outboundTag && (db.data.outbounds || []).some((o) => o.tag === node.outboundTag)),
    createdAt: node.createdAt,
    lastSeen: node.lastSeen || 0,
    online: !!node.online,
    status: cache.get(node.id) ? cache.get(node.id).data : null,
    ping: cache.get(node.id) ? cache.get(node.id).ms : null,
    ssh: sshView(node),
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

/* ----------------------------------------------------- the SSH login -- */

/*
 * The main server's "server password" card, for each node, with the same
 * shape of answers so the panel draws both with one card: a password (set or
 * random), changed by itself every N hours, the SSH port moved now or on each
 * automatic change, and the new login sent to the bot. The login name is not
 * changed - only the password and the port - and a name an earlier build made
 * goes back to root on the next change.
 *
 * Everything the panel last set is kept here, so when a node stops answering
 * its last password and port are still on the card.
 */
const OLD_AGENT = 'this server has the first version of the agent, which cannot do this. Run the install command on it once more (it keeps the same code), then try again';

function sshOf(node) {
  if (!node.ssh || typeof node.ssh !== 'object') node.ssh = {};
  const s = node.ssh;
  if (typeof s.autoRotate !== 'boolean') s.autoRotate = false;
  if (!(Number(s.everyHours) > 0)) s.everyHours = 1;
  if (typeof s.rotatePort !== 'boolean') s.rotatePort = true;
  if (typeof s.notifyBot !== 'boolean') s.notifyBot = true;
  delete s.rotateUser;
  return s;
}

function sshNext(node) {
  const s = sshOf(node);
  if (!s.autoRotate) return 0;
  return (Number(s.setAt) || Date.now()) + require('./rootpw').hoursOf(s.everyHours) * 3600000;
}

/** The same fields /server/password answers with. */
function sshStatus(node) {
  const s = sshOf(node);
  const rootpw = require('./rootpw');
  const next = sshNext(node);
  return {
    user: s.user || 'root',
    manageable: true,
    why: '',
    known: !!s.password,
    password: s.password || '',
    setAt: Number(s.setAt) || 0,
    setAtText: rootpw.tehranStamp(Number(s.setAt) || 0),
    autoRotate: s.autoRotate,
    everyHours: rootpw.hoursOf(s.everyHours),
    nextAt: next,
    nextAtText: next ? rootpw.tehranStamp(next) : '',
    notifyBot: s.notifyBot,
    notifyError: s.notifyError || '',
    sshPort: Number(s.port) || 22,
    rotatePort: s.rotatePort,
    sshError: s.error || '',
    host: node.host,
    online: !!node.online
  };
}
const sshView = sshStatus;

/** One change on the node: a password, a port, or both. */
async function sshApply(node, body) {
  const s = sshOf(node);
  if (s.user && s.user !== 'root' && body.password) body.user = 'root';
  let data;
  try {
    ({ data } = await request(node, 'POST', '/action/ssh', { timeout: 60000, body }));
  } catch (err) {
    throw new Error(`${err.message} - the last password and port are still shown here`);
  }
  if (!data.ok) throw new Error(data.error === 'unknown action' ? OLD_AGENT : (data.error || 'the server could not change it'));
  if (body.password) {
    s.password = body.password;
    s.setAt = Date.now();
  }
  s.user = data.user || 'root';
  if (data.port) s.port = Number(data.port);
  s.error = (data.errors || []).join('; ');
  db.saveNow();
  return data;
}

async function setPassword(node, { password, generate } = {}) {
  const rootpw = require('./rootpw');
  const want = generate ? rootpw.generate(20) : String(password || '');
  if (want.length < rootpw.MIN_LENGTH) throw new Error(`a password of at least ${rootpw.MIN_LENGTH} characters, please`);
  if (/[\s:]/.test(want)) throw new Error('no spaces or colons: chpasswd reads a colon as the end of the name');
  await sshApply(node, { password: want });
  await announceSsh(node, 'manual');
  return sshStatus(node);
}

async function setPort(node, { port, random } = {}) {
  const want = random ? 0 : Math.round(Number(port));
  if (!random && !(want === 22 || (want >= 1024 && want <= 65535))) throw new Error('the ssh port must be 22 or between 1024 and 65535');
  const before = Number(sshOf(node).port) || 22;
  await sshApply(node, { port: want });
  const s = sshOf(node);
  if (s.error) throw new Error(s.error.replace(/^port: /, ''));
  if ((Number(s.port) || 22) !== before) await announceSsh(node, 'manual');
  return sshStatus(node);
}

function setAutoRotate(node, on, everyHours) {
  const s = sshOf(node);
  s.autoRotate = !!on;
  if (everyHours !== undefined && everyHours !== null && everyHours !== '') s.everyHours = require('./rootpw').hoursOf(everyHours);
  if (s.autoRotate && !s.setAt) s.setAt = Date.now();
  db.saveNow();
  return sshStatus(node);
}

function setRotatePort(node, on) {
  sshOf(node).rotatePort = !!on;
  db.saveNow();
  return sshStatus(node);
}

/* switching it on sends the one it has now, as on the main server */
async function setNotify(node, on) {
  const s = sshOf(node);
  s.notifyBot = !!on;
  s.notifyError = '';
  db.saveNow();
  if (s.notifyBot && s.password) await announceSsh(node, 'manual');
  return sshStatus(node);
}

/** The automatic change: a new password, and a new port when switched on. */
async function rotateSsh(node, { reason = 'auto' } = {}) {
  const s = sshOf(node);
  const body = { password: require('./rootpw').generate(20) };
  if (reason === 'auto' && s.rotatePort) body.port = 0;
  await sshApply(node, body);
  await announceSsh(node, reason);
  return sshStatus(node);
}

/** The new login to the admin's bot - only there, and only when switched on. */
async function announceSsh(node, reason) {
  const s = sshOf(node);
  if (!s.notifyBot || !s.password) return { sent: false };
  let telegram;
  try { telegram = require('./telegram'); } catch (_) { return { sent: false }; }
  const chat = telegram.adminChat();
  if (!chat) {
    s.notifyError = 'the bot does not know the admin chat yet - press Start in the bot once';
    db.save();
    return { sent: false };
  }
  const e = telegram.escapeHtml;
  const port = Number(s.port) || 22;
  const user = s.user || 'root';
  const lines = [
    `🔐 <b>اطلاعات ورود سرور «${e(node.name)}»</b>`,
    '',
    `آدرس: <code>${e(node.host)}</code>`,
    `کاربر: <code>${e(user)}</code>`,
    `رمز: <code>${e(s.password)}</code>`,
    `پورت: <code>${port}</code>`,
    `دستور ورود: <code>${e(`ssh -p ${port} ${user}@${node.host}`)}</code>`,
    ...(s.error ? [`⚠️ ${e(s.error)}`] : []),
    `زمان: ${e(require('./rootpw').tehranStamp(s.setAt))} (به وقت ایران)`,
    '',
    reason === 'auto' ? 'این تغییر خودکار بود.' : 'این تغییر از داخل پنل انجام شد.',
    '',
    '⚠️ این پیام رمز سرور شما را دارد. بعد از ذخیره‌کردنش پاکش کنید.'
  ];
  try {
    await telegram.call('sendMessage', { chat_id: chat, text: lines.join('\n'), parse_mode: 'HTML', disable_web_page_preview: true });
    s.notifyError = '';
    db.save();
    return { sent: true };
  } catch (err) {
    s.notifyError = err.message;
    db.save();
    return { sent: false };
  }
}

/** Every node whose automatic change is due; called once a minute. */
async function rotateDue() {
  for (const node of nodes().slice()) {
    if (require('./rootpw').rotationPaused()) break;
    const next = sshNext(node);
    if (!next || Date.now() < next) continue;
    try {
      await rotateSsh(node, { reason: 'auto' });
      log(`the SSH password of node "${node.name}" was changed automatically`);
    } catch (err) {
      /* tried again ten minutes on, not every minute: a node that is down
         would otherwise be asked sixty times an hour */
      const s = sshOf(node);
      s.setAt = Date.now() - require('./rootpw').hoursOf(s.everyHours) * 3600000 + 10 * 60000;
      s.error = err.message;
      db.save();
      log(`changing the SSH password of node "${node.name}" failed: ${err.message}`);
    }
  }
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

const updating = new Map();   // id -> last try
async function updateAgentIfOld(node, reported) {
  let mine;
  try { mine = bundledAgent(); } catch (_) { return; }
  if (!reported || !older(reported, mine.version)) return;
  if (older(reported, '1.1.0')) { node.agentOld = true; return; }   // cannot take one: reinstall
  if (Date.now() - (updating.get(node.id) || 0) < 3600000) return;
  updating.set(node.id, Date.now());
  try {
    const body = { agent: mine.code.toString('base64'), sha256: crypto.createHash('sha256').update(mine.code).digest('hex') };
    const { data } = await request(node, 'POST', '/action/update-agent', { timeout: 30000, body });
    if (data.ok) log(`node "${node.name}": agent updated ${reported} -> ${mine.version}`);
  } catch (_) { /* tried again in an hour */ }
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
  rotateSsh, rotateDue, sshView, sshStatus, setPassword, setPort, setAutoRotate, setRotatePort, setNotify,
  bundledAgent, older
};
