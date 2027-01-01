#!/usr/bin/env python3
"""
NexV node agent.

The small program that lets a NexV panel look after a server it does not run
on. It answers the panel - and nobody else - over TLS on one port: what the
server is doing (processor, memory, disk, traffic, Xray), and a short list of
things the panel may ask it to do (restart Xray, clean up, update Xray,
reboot, remove itself).

Nothing here is reachable without the key the install printed in the connect
code, and the panel pins this server's certificate from the same code, so a
stranger can neither ask it anything nor pretend to be it. Standard library
only: it has to run on whatever Python the server already has.
"""

import hmac
import json
import os
import shutil
import socket
import ssl
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONF_PATH = os.environ.get('NEXV_NODE_CONF', '/etc/nexv-node/agent.json')
VERSION = '1.1.0'
STARTED = time.time()


def load_conf():
    with open(CONF_PATH, encoding='utf-8') as fh:
        return json.load(fh)


CONF = load_conf()
TOKEN = str(CONF['token']).encode()
XRAY_UNIT = CONF.get('xrayUnit', 'xray')
XRAY_BIN = CONF.get('xrayBin', '/usr/local/bin/xray')
XRAY_LOG_DIR = CONF.get('xrayLogDir', '/var/log/xray')

_fails = {}
_fails_lock = threading.Lock()


def run(cmd, timeout=20):
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return out.returncode, (out.stdout or '') + (out.stderr or '')
    except Exception as exc:  # a missing tool is an answer, not a crash
        return 127, str(exc)


def later(cmd, delay=1.5):
    """Run something after the answer has gone out (reboot, uninstall)."""
    def go():
        time.sleep(delay)
        try:
            subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True)
        except Exception:
            pass
    threading.Thread(target=go, daemon=True).start()


# ----------------------------------------------------------------- figures --

def cpu_times():
    with open('/proc/stat') as fh:
        parts = [float(x) for x in fh.readline().split()[1:]]
    idle = parts[3] + (parts[4] if len(parts) > 4 else 0)
    return sum(parts), idle


def cpu_percent(sample=0.4):
    t1, i1 = cpu_times()
    time.sleep(sample)
    t2, i2 = cpu_times()
    total = t2 - t1
    return round(100.0 * (1 - (i2 - i1) / total), 1) if total > 0 else 0.0


def memory():
    info = {}
    with open('/proc/meminfo') as fh:
        for line in fh:
            key, _, rest = line.partition(':')
            info[key] = int(rest.strip().split()[0]) * 1024
    total = info.get('MemTotal', 0)
    avail = info.get('MemAvailable', info.get('MemFree', 0))
    return {
        'total': total, 'used': max(0, total - avail),
        'swapTotal': info.get('SwapTotal', 0),
        'swapUsed': max(0, info.get('SwapTotal', 0) - info.get('SwapFree', 0)),
    }


def disk():
    st = os.statvfs('/')
    total = st.f_blocks * st.f_frsize
    free = st.f_bavail * st.f_frsize
    return {'total': total, 'used': max(0, total - free)}


def network():
    rx = tx = 0
    try:
        with open('/proc/net/dev') as fh:
            for line in fh.readlines()[2:]:
                name, _, rest = line.partition(':')
                name = name.strip()
                if name == 'lo' or name.startswith(('docker', 'veth', 'br-')):
                    continue
                cols = rest.split()
                rx += int(cols[0])
                tx += int(cols[8])
    except OSError:
        pass
    return {'rx': rx, 'tx': tx}


def uptime():
    try:
        with open('/proc/uptime') as fh:
            return int(float(fh.read().split()[0]))
    except OSError:
        return 0


_xver = {'at': 0, 'text': ''}


def xray_version():
    if time.time() - _xver['at'] < 600 and _xver['text']:
        return _xver['text']
    code, out = run([XRAY_BIN, 'version'], timeout=10)
    first = out.strip().splitlines()[0] if out.strip() else ''
    # "Xray 26.11.9 (Xray, Penetrates Everything.) ..." -> "26.11.9"
    words = first.split()
    _xver['text'] = words[1] if code == 0 and len(words) > 1 else ''
    _xver['at'] = time.time()
    return _xver['text']


def xray_active():
    code, out = run(['systemctl', 'is-active', XRAY_UNIT], timeout=5)
    return out.strip() == 'active'


def os_name():
    try:
        with open('/etc/os-release') as fh:
            for line in fh:
                if line.startswith('PRETTY_NAME='):
                    return line.split('=', 1)[1].strip().strip('"')
    except OSError:
        pass
    return os.uname().sysname


def status():
    return {
        'ok': True,
        'agent': VERSION,
        'hostname': socket.gethostname(),
        'os': os_name(),
        'cores': os.cpu_count() or 1,
        'cpu': cpu_percent(),
        'load': list(os.getloadavg()),
        'memory': memory(),
        'disk': disk(),
        'network': network(),
        'uptime': uptime(),
        'xray': {'active': xray_active(), 'version': xray_version()},
        'agentUptime': int(time.time() - STARTED),
    }


# ----------------------------------------------------------------- actions --

def clean():
    """The same tidy-up the panel does at home: nothing Xray or SSH needs."""
    done = []
    run(['sync'])
    try:
        with open('/proc/sys/vm/drop_caches', 'w') as fh:
            fh.write('3')
        done.append('memory caches dropped')
    except OSError:
        pass
    if shutil.which('journalctl'):
        run(['journalctl', '--vacuum-size=100M'], timeout=60)
        done.append('system journal trimmed to 100 MB')
    for name in ('access.log', 'error.log'):
        path = os.path.join(XRAY_LOG_DIR, name)
        if os.path.isfile(path):
            try:
                open(path, 'w').close()
                done.append('Xray ' + name + ' emptied')
            except OSError:
                pass
    if shutil.which('apt-get'):
        run(['apt-get', 'clean'], timeout=120)
        done.append('package cache cleared')
    elif shutil.which('dnf'):
        run(['dnf', 'clean', 'all'], timeout=120)
        done.append('package cache cleared')
    return {'ok': True, 'done': done}


# --------------------------------------------------------- the SSH login --
#
# The panel's "server password" option, for a server with no panel on it: the
# panel picks a new password (and, if asked, a new login name and port), this
# applies them here, and the panel sends them to the admin's Telegram bot.
#
# Done with the same care as the panel does at home, because a half-applied
# change is how people lose a server: the firewall is opened before sshd
# moves, sshd checks the config before it is restarted, and if it is not
# listening on the new port a few seconds later every file is put back and
# the old port stands. The agent itself never depends on SSH, so the panel can
# always reach the server to try again.

SSHD_CONFIG = os.environ.get('NEXV_NODE_SSHD_CONFIG', '/etc/ssh/sshd_config')
DROP_DIR = os.environ.get('NEXV_NODE_SSHD_DROPIN', '/etc/ssh/sshd_config.d')
PORT_FILE = os.path.join(DROP_DIR, '00-nexv-port.conf')
ROOT_FILE = os.path.join(DROP_DIR, '00-nexv-root.conf')
SOCKET_DIR = os.environ.get('NEXV_NODE_SSH_SOCKET_DIR', '/etc/systemd/system/ssh.socket.d')
SOCKET_FILE = os.path.join(SOCKET_DIR, '00-nexv-port.conf')
SSH_STATE = os.path.join(os.path.dirname(CONF_PATH), 'ssh.json')
NAME_OK = __import__('re').compile(r'^[a-z_][a-z0-9_-]{2,31}$')
RESERVED = {'root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp',
            'proxy', 'www-data', 'backup', 'list', 'irc', 'nobody', 'systemd-network', 'sshd',
            'admin', 'ubuntu', 'debian', 'syslog', 'messagebus', 'nexv'}


def read_or(path):
    try:
        with open(path, encoding='utf-8') as fh:
            return fh.read()
    except OSError:
        return None


def put_back(path, text):
    if text is None:
        try:
            os.unlink(path)
        except OSError:
            pass
    else:
        with open(path, 'w', encoding='utf-8') as fh:
            fh.write(text)


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write(text)


def ssh_state():
    try:
        with open(SSH_STATE, encoding='utf-8') as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {}


def save_ssh_state(st):
    with open(SSH_STATE, 'w', encoding='utf-8') as fh:
        json.dump(st, fh)
    os.chmod(SSH_STATE, 0o600)


def listening(port):
    hexport = '%04X' % port
    for path in ('/proc/net/tcp', '/proc/net/tcp6'):
        text = read_or(path) or ''
        for line in text.splitlines()[1:]:
            cols = line.split()
            if len(cols) > 3 and cols[3] == '0A' and cols[1].endswith(':' + hexport):
                return True
    return False


def current_port():
    code, out = run(['sshd', '-T'], timeout=10)
    for line in out.splitlines():
        if line.startswith('port '):
            try:
                return int(line.split()[1])
            except ValueError:
                pass
    return int(ssh_state().get('port') or 22)


def free_port():
    import random
    mine = {int(CONF['port']), int(CONF.get('ssPort') or 0), 80, 443}
    for _ in range(80):
        p = random.randint(20000, 59999)
        if p not in mine and not listening(p):
            return p
    raise RuntimeError('could not find a free port for ssh')


def prepare_main():
    import re
    text = read_or(SSHD_CONFIG) or ''
    backup = SSHD_CONFIG + '.nexv-original'
    if not os.path.exists(backup):
        put_back(backup, text)
    new = re.sub(r'(?im)^(\s*Port\s+\d+.*)$', r'# \1  # moved to sshd_config.d/00-nexv-port.conf by nexv', text)
    if not re.search(r'(?im)^\s*Include\s+' + re.escape(DROP_DIR) + r'/\*\.conf', new):
        new = 'Include ' + DROP_DIR + '/*.conf\n' + new
    if new != text:
        put_back(SSHD_CONFIG, new)
    os.makedirs(DROP_DIR, exist_ok=True)


def socket_activated():
    code, out = run(['systemctl', 'is-active', 'ssh.socket'], timeout=10)
    return out.strip() == 'active'


def restart_ssh():
    if socket_activated():
        run(['systemctl', 'daemon-reload'])
        run(['systemctl', 'restart', 'ssh.socket'])
        return run(['systemctl', 'restart', 'ssh'])
    code, out = run(['systemctl', 'restart', 'ssh'])
    if code == 0:
        return code, out
    return run(['systemctl', 'restart', 'sshd'])


def reload_ssh():
    for unit in ('ssh', 'sshd'):
        code, out = run(['systemctl', 'reload', unit])
        if code == 0:
            return code, out
    return restart_ssh()


def open_port(port):
    """Opened before sshd moves: a port behind a closed firewall is a lockout."""
    if shutil.which('ufw'):
        code, out = run(['ufw', 'status'])
        if 'Status: active' in out:
            run(['ufw', 'allow', '%d/tcp' % port])
    if shutil.which('firewall-cmd'):
        code, _ = run(['firewall-cmd', '--state'])
        if code == 0:
            run(['firewall-cmd', '-q', '--permanent', '--add-port=%d/tcp' % port])
            run(['firewall-cmd', '-q', '--add-port=%d/tcp' % port])


def set_port(wanted):
    old = current_port()
    port = int(wanted) if wanted else free_port()
    if not (port == 22 or 1024 <= port <= 65535):
        raise RuntimeError('the ssh port must be 22 or between 1024 and 65535')
    if port == old:
        return port
    if port in (int(CONF['port']), int(CONF.get('ssPort') or 0)):
        raise RuntimeError('port %d is used by the node itself' % port)
    if listening(port):
        raise RuntimeError('port %d is already in use on this server' % port)
    open_port(port)
    saved = (read_or(SSHD_CONFIG), read_or(PORT_FILE), read_or(SOCKET_FILE))

    def undo(why):
        put_back(SSHD_CONFIG, saved[0])
        put_back(PORT_FILE, saved[1])
        put_back(SOCKET_FILE, saved[2])
        restart_ssh()
        raise RuntimeError(why)

    prepare_main()
    write(PORT_FILE, '# written by nexv-node for the panel\nPort %d\n' % port)
    code, out = run(['sshd', '-t'], timeout=15)
    if code != 0:
        undo('sshd refused the new config: ' + (out.strip().splitlines() or [''])[0])
    if socket_activated():
        write(SOCKET_FILE, '# written by nexv-node for the panel\n[Socket]\nListenStream=\nListenStream=%d\n' % port)
    restart_ssh()
    for _ in range(20):
        if listening(port):
            break
        time.sleep(0.5)
    else:
        undo('ssh did not start listening on %d, so it was put back on %d' % (port, old))
    st = ssh_state()
    st['port'] = port
    save_ssh_state(st)
    return port


def user_exists(name):
    text = read_or('/etc/passwd') or ''
    return any(line.split(':')[0] == name for line in text.splitlines())


def chpasswd(name, password):
    try:
        out = subprocess.run(['chpasswd'], input='%s:%s\n' % (name, password), capture_output=True,
                             text=True, timeout=15)
    except Exception as exc:
        raise RuntimeError('chpasswd could not run: %s' % exc)
    if out.returncode != 0:
        why = (out.stderr or 'chpasswd refused it').strip().splitlines()[0].replace(password, '***')
        raise RuntimeError(why)


def set_user(name, password):
    st = ssh_state()
    prev = st.get('user') if st.get('managed') and st.get('user') and user_exists(st.get('user')) else ''
    if name == 'root':
        chpasswd('root', password)
        put_back(ROOT_FILE, None)
        reload_ssh()
        if prev:
            run(['userdel', '-r', prev])
        st.update({'user': 'root', 'managed': False})
        save_ssh_state(st)
        return 'root'
    if not NAME_OK.match(name) or name in RESERVED:
        raise RuntimeError('"%s" cannot be used as a login name' % name)
    if name != prev:
        if user_exists(name):
            raise RuntimeError('a user called "%s" already exists on this server' % name)
        if prev:
            code, out = run(['usermod', '-l', name, '-d', '/home/' + name, '-m', prev])
            if code != 0:
                raise RuntimeError('could not rename %s: %s' % (prev, out.strip()[:200]))
            run(['groupmod', '-n', name, prev])
        else:
            groups = [line.split(':')[0] for line in (read_or('/etc/group') or '').splitlines()]
            group = 'sudo' if 'sudo' in groups else ('wheel' if 'wheel' in groups else '')
            cmd = ['useradd', '-m', '-s', '/bin/bash'] + (['-G', group] if group else []) + [name]
            code, out = run(cmd)
            if code != 0:
                raise RuntimeError('could not create %s: %s' % (name, out.strip()[:200]))
    chpasswd(name, password)
    # root keeps key login, loses password login; the new name is the way in
    prepare_main()
    write(ROOT_FILE, '# written by nexv-node: root logs in with a key only\nPermitRootLogin prohibit-password\n')
    code, _ = run(['sshd', '-t'], timeout=15)
    if code != 0:
        put_back(ROOT_FILE, None)
    else:
        reload_ssh()
    st.update({'user': name, 'managed': True})
    save_ssh_state(st)
    return name


def ssh_change(body):
    """Password always; the login name and the port when asked. Each reported."""
    password = str(body.get('password') or '')
    if not password and body.get('port') is None:
        return {'ok': False, 'error': 'nothing to change'}
    if password and (len(password) < 8 or any(c in password for c in ' :\n\t')):
        return {'ok': False, 'error': 'the password must be 8+ characters with no spaces or colons'}
    if not os.path.exists(SSHD_CONFIG):
        return {'ok': False, 'error': 'OpenSSH server is not installed here'}
    errors = []
    st = ssh_state()
    user = st.get('user') or 'root'
    wanted_user = str(body.get('user') or '').strip().lower()
    # the login name is not changed any more: a name an earlier version made
    # goes, and root takes the new password
    if password and not wanted_user and st.get('managed'):
        wanted_user = 'root'
    if password:
        try:
            if wanted_user:
                user = set_user(wanted_user, password)
            else:
                chpasswd(user, password)
        except RuntimeError as exc:
            if not wanted_user:
                return {'ok': False, 'error': str(exc)}
            # the name could not change: the password still must, on the old name
            errors.append('name: %s' % exc)
            try:
                chpasswd(user, password)
            except RuntimeError as exc2:
                return {'ok': False, 'error': str(exc2)}
    port = None
    if body.get('port') is not None:
        try:
            port = set_port(body.get('port'))
        except Exception as exc:
            errors.append('port: %s' % exc)
    if port is None:
        try:
            port = current_port()
        except Exception:
            port = 22
    return {'ok': True, 'user': user, 'port': port, 'errors': errors}


def update_agent(body):
    """A newer agent, sent by the panel: checked, written in place, restarted."""
    import base64
    import hashlib
    try:
        code = base64.b64decode(str(body.get('agent') or ''), validate=True)
    except Exception:
        return {'ok': False, 'error': 'the new agent did not arrive whole'}
    if not code or hashlib.sha256(code).hexdigest() != str(body.get('sha256') or ''):
        return {'ok': False, 'error': 'the new agent did not arrive whole'}
    try:
        compile(code, 'agent.py', 'exec')
    except SyntaxError as exc:
        return {'ok': False, 'error': 'the new agent does not compile: %s' % exc}
    here = os.path.abspath(__file__)
    tmp = here + '.new'
    with open(tmp, 'wb') as fh:
        fh.write(code)
    os.chmod(tmp, 0o644)
    os.replace(tmp, here)
    # restarted from outside this service, after the answer has gone out
    later(['systemd-run', '--on-active=2', '--collect', 'systemctl', 'restart', 'nexv-node'], delay=0.5)
    return {'ok': True}


def act(name, body=None):
    if name == 'ssh':
        return ssh_change(body or {})
    if name == 'update-agent':
        return update_agent(body or {})
    if name == 'restart-xray':
        code, out = run(['systemctl', 'restart', XRAY_UNIT], timeout=40)
        return {'ok': code == 0, 'error': out.strip()[-300:] if code else ''}
    if name == 'clean':
        return clean()
    if name == 'update-xray':
        code, out = run(['/usr/local/bin/nexv-node', 'update-xray'], timeout=320)
        _xver['at'] = 0
        return {'ok': code == 0, 'version': xray_version(), 'error': out.strip()[-300:] if code else ''}
    if name == 'reboot':
        later(['systemctl', 'reboot'])
        return {'ok': True}
    if name == 'uninstall':
        # in a unit of its own: stopping this service would otherwise kill
        # the uninstall halfway, since it runs in this service's cgroup
        later(['systemd-run', '--unit', 'nexv-node-uninstall', '--collect',
               '/usr/local/bin/nexv-node', 'uninstall', '--yes'])
        return {'ok': True}
    return {'ok': False, 'error': 'unknown action'}


# ------------------------------------------------------------------ server --

class Handler(BaseHTTPRequestHandler):
    server_version = 'nexv-node'
    sys_version = ''
    timeout = 20

    def setup(self):
        # the handshake runs here, on this connection's own thread, so one
        # slow or silent client cannot hold up everybody else's accept
        self.request.settimeout(self.timeout)
        self.request.do_handshake()
        super().setup()

    def log_message(self, fmt, *args):  # the journal does not need every poll
        pass

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorised(self):
        ip = self.client_address[0]
        with _fails_lock:
            count, since = _fails.get(ip, (0, 0))
            if count >= 10 and time.time() - since < 600:
                return False
        given = (self.headers.get('X-Nexv-Key') or '').encode()
        if given and hmac.compare_digest(given, TOKEN):
            with _fails_lock:
                _fails.pop(ip, None)
            return True
        with _fails_lock:
            count, since = _fails.get(ip, (0, time.time()))
            _fails[ip] = (count + 1, since if count else time.time())
        time.sleep(1)  # a wrong key costs a second, every time
        return False

    def do_GET(self):
        if not self.authorised():
            return self.reply(404, {'error': 'not found'})
        if self.path == '/status':
            began = time.time()
            body = status()
            # what the figures themselves took (the processor is sampled for
            # a moment), so the panel can tell that apart from the network
            body['took'] = int((time.time() - began) * 1000)
            return self.reply(200, body)
        if self.path == '/ping':
            return self.reply(200, {'ok': True, 'agent': VERSION})
        return self.reply(404, {'error': 'not found'})

    def do_POST(self):
        if not self.authorised():
            return self.reply(404, {'error': 'not found'})
        if self.path.startswith('/action/'):
            body = {}
            size = int(self.headers.get('Content-Length') or 0)
            if 0 < size <= 2 * 1024 * 1024:
                try:
                    body = json.loads(self.rfile.read(size).decode('utf-8'))
                except ValueError:
                    return self.reply(400, {'error': 'bad body'})
            return self.reply(200, act(self.path[len('/action/'):], body if isinstance(body, dict) else {}))
        return self.reply(404, {'error': 'not found'})


def main():
    host = CONF.get('listen', '0.0.0.0')
    port = int(CONF['port'])
    family = socket.AF_INET6 if ':' in host else socket.AF_INET

    class Server(ThreadingHTTPServer):
        address_family = family
        daemon_threads = True

        def handle_error(self, request, client_address):
            pass  # a scanner hanging up mid-handshake is not news

    httpd = Server((host, port), Handler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(CONF['cert'], CONF['key'])
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True, do_handshake_on_connect=False)
    httpd.serve_forever()


if __name__ == '__main__':
    main()
