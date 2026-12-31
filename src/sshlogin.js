'use strict';
/**
 * The server's SSH port and login name, changed from the panel.
 *
 * Sits beside rootpw.js, which owns the password: the three together are what
 * somebody needs to log in, so they change together and are announced together.
 *
 * The port. sshd reads `Port` additively - every line it meets is one more
 * port to listen on - so a drop-in alone would leave 22 open as well. The
 * main file's own Port lines are commented out once (a copy of the original is
 * kept), and the port lives in one drop-in from then on. Ubuntu 22.10+ starts
 * ssh from ssh.socket, where the port is the socket's, not sshd's, so that
 * gets an override too. After the restart the new port has to be listening
 * within a few seconds, or everything is put back the way it was: a port
 * change that half-worked is how people lose their server.
 *
 * The name. root cannot be renamed, so "another login name" means a separate
 * user with sudo, given the panel's password, and root's own password login
 * switched off (key login for root is left alone - an admin with a key is not
 * locked out of anything). Changing the name again renames that user; going
 * back to root deletes it and turns root's password login back on.
 */
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { execFile } = require('child_process');
const db = require('./db');

const SSHD_CONFIG = process.env.NEXV_SSHD_CONFIG || '/etc/ssh/sshd_config';
const DROP_DIR = process.env.NEXV_SSHD_DROPIN || '/etc/ssh/sshd_config.d';
const PORT_FILE = `${DROP_DIR}/00-nexv-port.conf`;
const ROOT_FILE = `${DROP_DIR}/00-nexv-root.conf`;
const SOCKET_DIR = '/etc/systemd/system/ssh.socket.d';
const SOCKET_FILE = `${SOCKET_DIR}/00-nexv-port.conf`;
const BACKUP = `${SSHD_CONFIG}.nexv-original`;

const PORT_MIN = 1024;
const PORT_MAX = 65535;
const NAME_RE = /^[a-z_][a-z0-9_-]{2,31}$/;
/* names that already mean something on a Linux box */
const RESERVED = new Set(['root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news',
  'uucp', 'proxy', 'www-data', 'backup', 'list', 'irc', 'nobody', 'systemd-network', 'sshd', 'admin',
  'ubuntu', 'debian', 'syslog', 'messagebus', 'nexv']);

function run(cmd, args, input) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { encoding: 'utf8', timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', error: err ? err.message : '' });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function state() {
  const d = db.data;
  if (!d.server || typeof d.server !== 'object') d.server = {};
  const s = d.server;
  if (typeof s.rotatePort !== 'boolean') s.rotatePort = true;
  if (typeof s.rotateUser !== 'boolean') s.rotateUser = true;
  if (typeof s.managedUser !== 'boolean') s.managedUser = false;
  if (!(Number(s.sshPort) >= 0)) s.sshPort = 0;
  return s;
}

function canManage() {
  if (process.platform !== 'linux') return { ok: false, why: 'this is not a Linux server' };
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    return { ok: false, why: 'the panel is not running as root' };
  }
  if (!fs.existsSync(SSHD_CONFIG)) return { ok: false, why: 'OpenSSH server is not installed here' };
  return { ok: true };
}

/** What sshd is configured to listen on right now, from sshd itself. */
async function currentPort() {
  const out = await run('sshd', ['-T']);
  const m = /^port (\d+)$/m.exec(out.stdout);
  if (m) return Number(m[1]);
  return Number(state().sshPort) || 22;
}

function isListening(port) {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length > 3 && cols[3] === '0A' && cols[1].endsWith(`:${hex}`)) return true;
    }
  }
  return false;
}

function portFree(port) {
  if (isListening(port)) return Promise.resolve(false);
  return new Promise((ok) => {
    const s = net.createServer().once('error', () => ok(false)).listen(port, '0.0.0.0', () => s.close(() => ok(true)));
  });
}

/** Ports the panel itself has a use for - never handed to ssh. */
function takenByPanel(port) {
  const d = db.data;
  const st = d.settings || {};
  const mine = [st.panelPort, st.subPort, 80, 443, ...(d.inbounds || []).map((i) => i.port)];
  return mine.map(Number).includes(port);
}

async function randomPort() {
  for (let i = 0; i < 80; i += 1) {
    const p = 20000 + crypto.randomInt(40000);
    if (!takenByPanel(p) && await portFree(p)) return p;
  }
  throw new Error('could not find a free port for ssh');
}

function randomName() {
  const abc = 'abcdefghijkmnpqrstuvwxyz';
  const all = `${abc}23456789`;
  let out = abc[crypto.randomInt(abc.length)];
  for (let i = 0; i < 7; i += 1) out += all[crypto.randomInt(all.length)];
  return out;
}

/** The main file read by sshd, with its own Port lines off and the drop-ins included. */
function prepareMainConfig() {
  const text = fs.readFileSync(SSHD_CONFIG, 'utf8');
  if (!fs.existsSync(BACKUP)) fs.writeFileSync(BACKUP, text, { mode: 0o600 });
  let next = text.replace(/^(\s*Port\s+\d+.*)$/gim, '# $1  # moved to sshd_config.d/00-nexv-port.conf by nexv');
  if (!/^\s*Include\s+\/etc\/ssh\/sshd_config\.d\/\*\.conf/im.test(next)) {
    next = `Include ${DROP_DIR}/*.conf\n${next}`;
  }
  if (next !== text) fs.writeFileSync(SSHD_CONFIG, next);
  fs.mkdirSync(DROP_DIR, { recursive: true });
}

async function socketActivated() {
  const r = await run('systemctl', ['is-active', 'ssh.socket']);
  return r.stdout.trim() === 'active';
}

async function restartSsh() {
  if (await socketActivated()) {
    await run('systemctl', ['daemon-reload']);
    await run('systemctl', ['restart', 'ssh.socket']);
    return run('systemctl', ['restart', 'ssh']);
  }
  const a = await run('systemctl', ['restart', 'ssh']);
  if (a.ok) return a;
  return run('systemctl', ['restart', 'sshd']);
}

async function reloadSsh() {
  const a = await run('systemctl', ['reload', 'ssh']);
  if (a.ok) return a;
  const b = await run('systemctl', ['reload', 'sshd']);
  if (b.ok) return b;
  return restartSsh();
}

function readOr(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
}
function putBack(file, text) {
  if (text === null) { try { fs.unlinkSync(file); } catch (_) { /* was not there */ } } else fs.writeFileSync(file, text);
}

/**
 * Move ssh to another port. Undone in full if sshd will not take the config
 * or is not listening on the new port a few seconds after the restart.
 */
async function setPort(wanted) {
  const can = canManage();
  if (!can.ok) throw new Error(can.why);
  const s = state();
  const port = wanted ? Math.round(Number(wanted)) : await randomPort();
  if (!(port === 22 || (port >= PORT_MIN && port <= PORT_MAX))) {
    throw new Error(`the ssh port must be 22 or between ${PORT_MIN} and ${PORT_MAX}`);
  }
  const old = await currentPort();
  if (port === old) return { port, old, changed: false };
  if (takenByPanel(port)) throw new Error(`port ${port} is used by the panel or an inbound`);
  if (!(await portFree(port))) throw new Error(`port ${port} is already in use on this server`);

  const firewall = require('./firewall');
  /* open first: a port that sshd listens on behind a closed firewall is a lockout */
  const opened = await firewall.allow(port, 'tcp');
  if (!opened.ok) throw new Error(opened.reason || 'Firewall refused the SSH port');

  const saved = { main: readOr(SSHD_CONFIG), drop: readOr(PORT_FILE), sock: readOr(SOCKET_FILE) };
  const undo = async (why) => {
    putBack(SSHD_CONFIG, saved.main);
    putBack(PORT_FILE, saved.drop);
    putBack(SOCKET_FILE, saved.sock);
    await restartSsh();
    throw new Error(why);
  };

  prepareMainConfig();
  fs.writeFileSync(PORT_FILE, `# written by the nexv panel\nPort ${port}\n`);
  const test = await run('sshd', ['-t']);
  if (!test.ok) return undo(`sshd refused the new config: ${(test.stderr || test.error).split('\n')[0]}`);

  if (await socketActivated()) {
    fs.mkdirSync(SOCKET_DIR, { recursive: true });
    fs.writeFileSync(SOCKET_FILE, `# written by the nexv panel\n[Socket]\nListenStream=\nListenStream=${port}\n`);
  }
  await restartSsh();

  let up = false;
  for (let i = 0; i < 20 && !up; i += 1) {
    up = isListening(port);
    if (!up) await new Promise((r) => setTimeout(r, 500));
  }
  if (!up) return undo(`ssh did not start listening on ${port}, so it was put back on ${old}`);

  /* the old rule goes only if it was one the panel opened for ssh, never 22 */
  if (s.sshPort && s.sshPort !== 22 && s.sshPort === old) await firewall.deny(old, 'tcp').catch(() => {});
  s.sshPort = port;
  db.saveNow();
  return { port, old, changed: true };
}

function userExists(name) {
  const text = readOr('/etc/passwd') || '';
  return text.split('\n').some((l) => l.split(':')[0] === name);
}

/** sudo on Debian and Ubuntu, wheel on the Red Hat family. */
function adminGroup() {
  const text = readOr('/etc/group') || '';
  const names = text.split('\n').map((l) => l.split(':')[0]);
  return names.includes('sudo') ? 'sudo' : names.includes('wheel') ? 'wheel' : '';
}

/**
 * Log in as someone other than root. The password given is what the new
 * name logs in with; root keeps key login but loses password login over ssh.
 */
async function setUser(wanted, password) {
  const can = canManage();
  if (!can.ok) throw new Error(can.why);
  const s = state();
  const name = String(wanted || randomName()).trim().toLowerCase();
  if (name === 'root') return backToRoot(password);
  if (!NAME_RE.test(name)) throw new Error('a login name of 3-32 characters: small English letters, digits, - and _, starting with a letter');
  if (RESERVED.has(name)) throw new Error(`"${name}" is already a system name - choose another`);
  if (!password) throw new Error('set a password first');

  const prev = s.managedUser && s.user && s.user !== 'root' && userExists(s.user) ? s.user : '';
  if (name === prev) return { user: name, changed: false };
  if (userExists(name)) throw new Error(`a user called "${name}" already exists on this server`);

  if (prev) {
    const r = await run('usermod', ['-l', name, '-d', `/home/${name}`, '-m', prev]);
    if (!r.ok) throw new Error(`could not rename ${prev}: ${(r.stderr || r.error).split('\n')[0]}`);
    await run('groupmod', ['-n', name, prev]);
  } else {
    const group = adminGroup();
    const args = ['-m', '-s', '/bin/bash'];
    if (group) args.push('-G', group);
    const r = await run('useradd', [...args, name]);
    if (!r.ok) throw new Error(`could not create ${name}: ${(r.stderr || r.error).split('\n')[0]}`);
  }
  const pw = await run('chpasswd', [], `${name}:${password}\n`);
  if (!pw.ok) throw new Error('could not set the password for the new name');

  prepareMainConfig();
  fs.writeFileSync(ROOT_FILE, '# written by the nexv panel: root logs in with a key only\nPermitRootLogin prohibit-password\n');
  const test = await run('sshd', ['-t']);
  if (!test.ok) {
    try { fs.unlinkSync(ROOT_FILE); } catch (_) { /* nothing */ }
  } else {
    await reloadSsh();
  }

  s.user = name;
  s.managedUser = true;
  db.saveNow();
  return { user: name, previous: prev || 'root', changed: true };
}

/** Back to logging in as root, with the panel's password; the extra user goes. */
async function backToRoot(password) {
  const s = state();
  const prev = s.managedUser && s.user && s.user !== 'root' ? s.user : '';
  if (password) {
    const pw = await run('chpasswd', [], `root:${password}\n`);
    if (!pw.ok) throw new Error('could not set the root password');
  }
  try { fs.unlinkSync(ROOT_FILE); } catch (_) { /* was not there */ }
  await reloadSsh();
  if (prev && userExists(prev)) await run('userdel', ['-r', prev]);
  s.user = 'root';
  s.managedUser = false;
  db.saveNow();
  return { user: 'root', previous: prev, changed: !!prev };
}

module.exports = {
  state, currentPort, setPort, setUser, backToRoot, randomPort, randomName, canManage, isListening
};
