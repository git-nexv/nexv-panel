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
VERSION = '1.2.0'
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
