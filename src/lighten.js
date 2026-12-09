'use strict';
/**
 * What is using this server, and what it could do without.
 *
 * A VPN server needs very little: the kernel, systemd, sshd, Xray and this
 * panel. A stock Ubuntu image arrives with a good deal more - snapd and its
 * squashfs mounts, unattended upgrades, packagekit, multipathd, a modem
 * manager on a machine with no modem - each holding memory and waking the
 * processor for a job nobody asked it to do here. And a server that is "doing
 * nothing" yet sits at full memory and half its processor is often running
 * something that should not be there at all.
 *
 * So this does three things, all of them named in advance:
 *
 *  - it lists the processes that are actually using the processor and the
 *    memory, measured over a second, and says what each one is: the panel,
 *    Xray, part of the system, one of the services below, or something it
 *    does not recognise - which is the one worth reading about;
 *  - it offers to turn off the services in SERVICES, and only those. Turning
 *    one off is `systemctl disable --now`, and turning it back on is the same
 *    in reverse; nothing is uninstalled or deleted;
 *  - it shrinks the two logs that grow without bound on a busy server.
 *
 * It never decides by elimination what to switch off, for the same reason
 * leftovers.js never decides what to delete that way: "everything the panel
 * does not use" includes the things that keep the server reachable.
 */
const fs = require('fs');
const os = require('os');
const { execFile, execFileSync } = require('child_process');

const ACCESS_LOG = process.env.NEXV_XRAY_ACCESS_LOG || '/var/log/xray/access.log';
const ERROR_LOG = process.env.NEXV_XRAY_ERROR_LOG || '/var/log/xray/error.log';
const PAGE = 4096;

/*
 * Services a server that only runs a VPN does not need, each with what it is
 * for in words a person can weigh. Units only - no globs, nothing computed -
 * so what can be switched off is readable here in full.
 */
const SERVICES = [
  { id: 'snapd', name: 'Snap packages', units: ['snapd.service', 'snapd.socket', 'snapd.seeded.service', 'snapd.apparmor.service'],
    about: 'Installs and updates snap packages in the background. Heavy on memory, and nothing the panel or Xray uses.' },
  { id: 'unattended', name: 'Automatic upgrades', units: ['unattended-upgrades.service', 'apt-daily.timer', 'apt-daily-upgrade.timer'],
    about: 'Downloads and installs updates by itself, at times it picks, which can pin the processor for minutes. Update by hand instead.' },
  { id: 'packagekit', name: 'PackageKit', units: ['packagekit.service'],
    about: 'A software-centre helper for desktops. Nothing on a server talks to it.' },
  { id: 'multipathd', name: 'Multipath storage', units: ['multipathd.service', 'multipathd.socket'],
    about: 'Manages disks reached over several paths in a storage network. A rented server has one virtual disk.' },
  { id: 'modemmanager', name: 'Modem manager', units: ['ModemManager.service'],
    about: 'Looks after mobile-broadband modems. There is no modem in a data centre.' },
  { id: 'udisks', name: 'Disk automounter', units: ['udisks2.service'],
    about: 'Mounts USB sticks and other removable disks for a desktop session.' },
  { id: 'fwupd', name: 'Firmware updater', units: ['fwupd.service', 'fwupd-refresh.timer'],
    about: 'Updates hardware firmware. A virtual server has none it can update.' },
  { id: 'apport', name: 'Crash reporting', units: ['apport.service', 'whoopsie.service', 'apport-autoreport.timer'],
    about: 'Collects crash reports to send to Ubuntu. Writes large dumps when anything crashes.' },
  { id: 'cups', name: 'Printing', units: ['cups.service', 'cups.socket', 'cups-browsed.service'],
    about: 'The print server. Nothing prints from here.' },
  { id: 'avahi', name: 'Local network discovery', units: ['avahi-daemon.service', 'avahi-daemon.socket'],
    about: 'Announces the machine to printers and laptops on a home network (Bonjour). Useless on the internet.' },
  { id: 'bluetooth', name: 'Bluetooth', units: ['bluetooth.service'],
    about: 'There is no Bluetooth in a data centre.' },
  { id: 'upower', name: 'Battery monitor', units: ['upower.service'],
    about: 'Watches batteries and power supplies for a desktop.' },
  { id: 'housekeeping', name: 'Daily housekeeping timers', units: ['man-db.timer', 'motd-news.timer', 'update-notifier-download.timer', 'update-notifier-motd.timer'],
    about: 'Rebuilds the manual index and fetches the news shown at login, once a day. Harmless, but each run is a burst of work for nothing.' }
];

/*
 * Programs that are the system itself. They are never offered to be stopped,
 * however much they use - stopping sshd or systemd ends with a server nobody
 * can reach.
 */
const ESSENTIAL = new Set([
  'systemd', 'init', 'sshd', 'ssh', 'systemd-journal', 'systemd-journald', 'systemd-logind',
  'systemd-udevd', 'systemd-network', 'systemd-networkd', 'systemd-resolve', 'systemd-resolved',
  'systemd-timesyn', 'systemd-timesyncd', 'dbus-daemon', 'dbus-broker', 'agetty', 'cron', 'crond',
  'rsyslogd', 'polkitd', 'qemu-ga', 'chronyd', 'dhclient', 'nginx', 'haproxy', 'caddy', 'mtg', 'sudo', 'su', 'bash', 'sh'
]);

function run(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || '').trim() });
    });
  });
}

function systemd() {
  return fs.existsSync(process.env.NEXV_SYSTEMD_DIR || '/run/systemd/system');
}

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; } };

/* ------------------------------ processes ------------------------------ */

/* the processor time a process has had so far, in clock ticks */
function ticksOf(pid) {
  const stat = read(`/proc/${pid}/stat`);
  if (!stat) return null;
  // the name sits in brackets and may itself hold spaces or brackets
  const close = stat.lastIndexOf(')');
  const rest = stat.slice(close + 2).split(' ');
  return { ppid: Number(rest[1]), ticks: Number(rest[11]) + Number(rest[12]), rss: Number(rest[21]) * PAGE };
}

function totalTicks() {
  const line = read('/proc/stat').split('\n')[0] || '';
  return line.split(/\s+/).slice(1).reduce((a, n) => a + (Number(n) || 0), 0);
}

let users = null;
function userOf(uid) {
  if (!users) {
    users = new Map();
    for (const line of read('/etc/passwd').split('\n')) {
      const parts = line.split(':');
      if (parts.length > 2) users.set(Number(parts[2]), parts[0]);
    }
  }
  return users.get(uid) || String(uid);
}

/* the systemd unit a process runs under, read from its control group */
function unitOf(pid) {
  const cg = read(`/proc/${pid}/cgroup`);
  const m = /\/([^/\n]+\.(?:service|scope))\s*$/m.exec(cg);
  return m ? m[1] : '';
}

function pids() {
  try { return fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number); } catch (_) { return []; }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The processes using the processor and the memory, measured over a second.
 *
 * Percentages are of the whole machine, the way the dashboard shows the
 * processor, so the list adds up to the figure at the top of the page.
 */
async function processes() {
  const before = new Map();
  for (const pid of pids()) {
    const t = ticksOf(pid);
    if (t) before.set(pid, t.ticks);
  }
  const t0 = totalTicks();
  await sleep(1000);
  const t1 = totalTicks();
  const span = Math.max(1, t1 - t0);

  const out = [];
  for (const pid of pids()) {
    const t = ticksOf(pid);
    if (!t) continue;
    // kernel threads: no command line and a parent of kthreadd
    const cmd = read(`/proc/${pid}/cmdline`).split('\0').filter(Boolean).join(' ');
    if (!cmd && (t.ppid === 2 || pid === 2)) continue;
    const prev = before.get(pid);
    const cpu = prev === undefined ? 0 : ((t.ticks - prev) / span) * 100;
    out.push({ pid, ppid: t.ppid, cpu, rss: t.rss, cmd });
  }

  const totalMem = os.totalmem();
  const heavy = out
    .filter((p) => p.cpu >= 0.5 || p.rss >= 40 * 1024 * 1024)
    .sort((a, b) => (b.cpu * totalMem / 100 + b.rss) - (a.cpu * totalMem / 100 + a.rss))
    .slice(0, 14);

  return heavy.map((p) => describe(p));
}

function describe(p) {
  const name = (read(`/proc/${p.pid}/comm`) || '').trim() || p.cmd.split(' ')[0] || '?';
  const status = read(`/proc/${p.pid}/status`);
  const uid = Number((/^Uid:\s+(\d+)/m.exec(status) || [])[1]);
  let exe = '';
  try { exe = fs.readlinkSync(`/proc/${p.pid}/exe`); } catch (_) { /* not ours to read */ }
  const unit = unitOf(p.pid);
  const service = SERVICES.find((s) => s.units.includes(unit));

  let kind = 'other';
  if (p.pid === process.pid || unit === 'nexv.service') kind = 'panel';
  else if (name === 'xray' || unit === 'xray.service') kind = 'xray';
  else if (service) kind = 'service';
  else if (ESSENTIAL.has(name) || p.pid === 1) kind = 'system';

  return {
    pid: p.pid,
    name,
    cmd: p.cmd.slice(0, 300),
    exe: exe.replace(/ \(deleted\)$/, ''),
    deleted: / \(deleted\)$/.test(exe),
    user: Number.isFinite(uid) ? userOf(uid) : '',
    unit,
    service: service ? service.id : '',
    kind,
    cpu: Number(p.cpu.toFixed(1)),
    rss: p.rss,
    stoppable: kind === 'other' || kind === 'service'
  };
}

/* ------------------------------- memory -------------------------------- */

function memory() {
  const info = {};
  for (const line of read('/proc/meminfo').split('\n')) {
    const m = /^(\w+):\s+(\d+)/.exec(line);
    if (m) info[m[1]] = Number(m[2]) * 1024;
  }
  const total = info.MemTotal || os.totalmem();
  const available = info.MemAvailable !== undefined ? info.MemAvailable : os.freemem();
  return {
    total,
    used: total - available,
    available,
    cache: (info.Cached || 0) + (info.Buffers || 0),
    swapTotal: info.SwapTotal || 0,
    swapUsed: (info.SwapTotal || 0) - (info.SwapFree || 0)
  };
}

/* ------------------------------- services ------------------------------ */

async function unitState(unit) {
  const active = await run('systemctl', ['is-active', unit]);
  const enabled = await run('systemctl', ['is-enabled', unit]);
  const text = `${enabled.out} ${enabled.err}`;
  if (/not-found|no such file|could not be found/i.test(text) && active.out !== 'active') return null;
  if (!enabled.out && !active.ok && active.out !== 'active') return null;
  return { unit, active: active.out === 'active', enabled: /^enabled/.test(enabled.out) };
}

/*
 * The snap applications installed, beyond the plumbing every snap system has.
 * On many Ubuntu servers certbot itself is a snap, and turning snapd off
 * would quietly stop its renewals - and with them the panel's HTTPS - so
 * while any of these exist, snapd is never switched off by Clear.
 */
const SNAP_PLUMBING = /^(core\d*|snapd|bare|gtk-common-themes|gnome-[\w-]+|kde-frameworks-[\w-]+|mesa-[\w-]+)$/;
async function snapApps() {
  const r = await run('snap', ['list'], 10000);
  if (!r.ok) return [];
  return r.out.split('\n').slice(1).map((l) => l.split(/\s+/)[0]).filter((n) => n && !SNAP_PLUMBING.test(n));
}

/** The services from SERVICES that are on this server, and what each holds. */
async function services(procs) {
  if (!systemd()) return [];
  const found = [];
  for (const s of SERVICES) {
    const units = [];
    for (const u of s.units) {
      const st = await unitState(u);
      if (st) units.push(st);
    }
    if (!units.length) continue;
    const rss = (procs || []).filter((p) => p.service === s.id).reduce((a, p) => a + p.rss, 0);
    const inUse = s.id === 'snapd' ? await snapApps() : [];
    found.push({
      inUse,
      id: s.id,
      name: s.name,
      about: s.about,
      units,
      on: units.some((u) => u.active || u.enabled),
      rss
    });
  }
  return found;
}

/**
 * Turn the named services off, or back on.
 *
 * Only ids travel; the units behind them come from SERVICES. Off is
 * `disable --now` - stopped, and not started at the next boot - and on is the
 * same in reverse, so nothing here cannot be undone from this same card.
 */
async function setServices(ids, on) {
  const wanted = (Array.isArray(ids) ? ids : []).map(String);
  const done = [];
  const failed = [];
  if (!systemd()) return { done, failed: wanted.map((id) => ({ id, why: 'this server has no systemd' })) };
  for (const s of SERVICES) {
    if (!wanted.includes(s.id)) continue;
    let ok = false;
    for (const u of s.units) {
      if (!(await unitState(u))) continue;
      const r = await run('systemctl', [on ? 'enable' : 'disable', '--now', u], 60000);
      if (r.ok) ok = true;
      else if (!/not-found|does not exist/i.test(r.err)) failed.push({ id: s.id, unit: u, why: r.err.split('\n')[0] });
    }
    if (ok) done.push(s.id);
  }
  return { done, failed };
}

/* -------------------------------- logs --------------------------------- */

function sizeOf(file) {
  try { return fs.statSync(file).size; } catch (_) { return -1; }
}

async function logs() {
  const out = [];
  let journal = -1;
  if (systemd()) {
    const r = await run('journalctl', ['--disk-usage']);
    const m = /([\d.]+)\s*([KMGT])?B?/i.exec((r.out.match(/take up ([^ ]+)/) || [])[1] || '');
    if (m) {
      const unit = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[(m[2] || '').toUpperCase()] || 1;
      journal = Math.round(Number(m[1]) * unit);
    }
  }
  if (journal >= 0) {
    out.push({ id: 'journal', name: 'System journal', bytes: journal,
      about: 'Everything the system has logged. Shrinking it keeps the last 100 MB.' });
  }
  const access = sizeOf(ACCESS_LOG);
  if (access >= 0) {
    out.push({ id: 'access', name: 'Xray access log', bytes: access,
      about: 'One line per connection. Emptying it clears the panel\'s list of sites visited from before now; who is online keeps working.' });
  }
  const error = sizeOf(ERROR_LOG);
  if (error >= 0) out.push({ id: 'error', name: 'Xray error log', bytes: error, about: 'Xray\'s warnings and errors.' });
  return out;
}

async function shrinkLogs(ids) {
  const wanted = (Array.isArray(ids) ? ids : []).map(String);
  const done = [];
  if (wanted.includes('journal') && systemd()) {
    const r = await run('journalctl', ['--vacuum-size=100M'], 60000);
    if (r.ok) done.push('journal');
  }
  /* truncated, not deleted: Xray keeps the file open and goes on writing to it */
  for (const [id, file] of [['access', ACCESS_LOG], ['error', ERROR_LOG]]) {
    if (!wanted.includes(id) || sizeOf(file) < 0) continue;
    try { fs.truncateSync(file, 0); done.push(id); } catch (_) { /* left as it was */ }
  }
  return { done };
}

/* -------------------------------- clear -------------------------------- */

function diskFree() {
  try { const st = fs.statfsSync('/'); return st.bavail * st.bsize; } catch (_) { return 0; }
}

/* old rotated logs only: compressed or numbered copies the system has
   already set aside, never a log something is still writing to */
function oldLogs(dir, depth = 0, out = []) {
  if (depth > 3) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const full = `${dir}/${e.name}`;
    if (e.isDirectory()) { if (e.name !== 'journal') oldLogs(full, depth + 1, out); continue; }
    if (e.isFile() && /\.(gz|xz|bz2|old)$|\.\d+$/.test(e.name)) out.push(full);
  }
  return out;
}

/**
 * Clear: the one key on each of the three sheets.
 *
 * Every step is one that cannot touch the panel, Xray or a way into the
 * server - which is the whole point of having it run without being watched:
 *
 *  processor and memory - turn off the services in SERVICES that are on
 *    (snapd only when no snap application, certbot above all, needs it);
 *    for memory also hand the kernel's page cache back and, when there is
 *    room for it, bring what was pushed out to swap back into memory;
 *  disk - shrink the journal to 100 MB, empty Xray's logs, delete the
 *    rotated copies of old logs, the package cache and crash dumps.
 *
 * Programs it does not recognise are left running: one of them may be
 * something of the owner's, and only they can say. The answer says what was
 * done and how much was freed.
 */
async function clear(what) {
  const done = [];
  const before = { mem: memory().available, disk: diskFree() };

  if (what === 'cpu' || what === 'memory') {
    const present = await services([]);
    const ids = present.filter((s) => s.on && !(s.id === 'snapd' && s.inUse.length)).map((s) => s.id);
    if (ids.length) {
      const r = await setServices(ids, false);
      if (r.done.length) done.push({ step: 'services', items: r.done });
    }
    const skipped = present.find((s) => s.id === 'snapd' && s.on && s.inUse.length);
    if (skipped) done.push({ step: 'snap-kept', items: skipped.inUse });
  }

  if (what === 'memory') {
    try {
      execFileSync('sync');
      fs.writeFileSync('/proc/sys/vm/drop_caches', '1');
      done.push({ step: 'cache' });
    } catch (_) { /* not allowed here */ }
    const m = memory();
    /* swapoff pulls everything back into memory; with too little room it
       would fail half way, so it is only tried with plenty to spare */
    if (m.swapUsed > 32 * 1024 * 1024 && m.available > m.swapUsed * 1.5) {
      const off = await run('swapoff', ['-a'], 180000);
      await run('swapon', ['-a'], 30000);
      if (off.ok) done.push({ step: 'swap' });
    }
  }

  if (what === 'disk') {
    const logsDone = await shrinkLogs(['journal', 'access', 'error']);
    if (logsDone.done.length) done.push({ step: 'logs', items: logsDone.done });
    let removed = 0;
    for (const file of oldLogs('/var/log')) {
      try { fs.unlinkSync(file); removed++; } catch (_) { /* in use or not ours to remove */ }
    }
    if (removed) done.push({ step: 'old-logs', count: removed });
    if ((await run('apt-get', ['clean'], 60000)).ok) done.push({ step: 'apt' });
    let dumps = 0;
    try {
      for (const f of fs.readdirSync('/var/crash')) {
        try { fs.rmSync(`/var/crash/${f}`, { force: true, recursive: true }); dumps++; } catch (_) { /* left */ }
      }
    } catch (_) { /* no crash directory */ }
    if (dumps) done.push({ step: 'crash', count: dumps });
  }

  const after = { mem: memory().available, disk: diskFree() };
  return {
    done,
    freedMemory: Math.max(0, after.mem - before.mem),
    freedDisk: Math.max(0, after.disk - before.disk)
  };
}

/* ------------------------------ stopping ------------------------------- */

/**
 * Stop one process the list called "other" or a service from SERVICES.
 *
 * Asked again here rather than trusted from the page: the process is looked
 * up afresh, and the panel, Xray and the system's own programs are refused
 * whatever the request says. TERM first, KILL if it is still there after
 * three seconds. A process started by a service comes back when the service
 * restarts it, which is why the reply carries the unit.
 */
async function stop(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return { ok: false, why: 'not a process that can be stopped' };
  const t = ticksOf(n);
  if (!t) return { ok: false, why: 'that process has already gone' };
  const info = describe({ pid: n, ppid: t.ppid, cpu: 0, rss: t.rss, cmd: read(`/proc/${n}/cmdline`).split('\0').filter(Boolean).join(' ') });
  if (!info.stoppable) return { ok: false, why: `${info.name} is part of the server and is not stopped from here` };
  try { process.kill(n, 'SIGTERM'); } catch (err) { return { ok: false, why: err.message }; }
  await sleep(3000);
  if (ticksOf(n)) { try { process.kill(n, 'SIGKILL'); } catch (_) { /* gone meanwhile */ } }
  await sleep(300);
  return { ok: !ticksOf(n), name: info.name, unit: info.unit };
}

/* -------------------------------- report ------------------------------- */

async function report() {
  const procs = await processes();
  return {
    memory: memory(),
    cores: os.cpus().length,
    load: os.loadavg(),
    processes: procs,
    services: await services(procs),
    logs: await logs(),
    at: Date.now()
  };
}

module.exports = { report, setServices, shrinkLogs, stop, clear, SERVICES, ESSENTIAL };
