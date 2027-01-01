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
VERSION = '1.4.0'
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


# Keep the managed tunnel independent of the node's existing Xray listeners.
WG_FILE = os.path.join(os.path.dirname(CONF_PATH), 'wireguard.json')
wg_lock = threading.Lock()
wg_process = None


def start_wg():
    global wg_process
    if wg_process is None or wg_process.poll() is not None:
        wg_process = subprocess.Popen([XRAY_BIN, 'run', '-c', WG_FILE],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(0.4)
    return wg_process.poll() is None


def stop_wg(port):
    if wg_process is not None and wg_process.poll() is None:
        wg_process.terminate()
        wg_process.wait(timeout=5)
    if os.path.exists(WG_FILE + '.ufw'):
        if run(['ufw', 'delete', 'allow', str(port) + '/udp'])[0]:
            raise RuntimeError()
        os.unlink(WG_FILE + '.ufw')
    os.unlink(WG_FILE)


def wireguard(body):
    import base64
    secret, peer = body.get('secret'), body.get('peer')
    for value in (secret, peer):
        if not isinstance(value, str) or len(value) != 44 or len(base64.b64decode(value, validate=True)) != 32:
            raise ValueError()
    with wg_lock:
        if os.path.exists(WG_FILE):
            with open(WG_FILE, encoding='utf-8') as fh:
                inbound = json.load(fh)['inbounds'][0]
            settings = inbound['settings']
            if settings['peers'][0]['publicKey'] != peer or settings['secretKey'] != secret:
                return {'ok': False, 'error': 'A different WireGuard peer is already configured'}
            if body.get('remove'):
                stop_wg(inbound['port'])
                return {'ok': True}
            return {'ok': start_wg(), 'port': inbound['port']}
        if body.get('remove'):
            return {'ok': True}
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            preferred = body.get('port')
            try:
                sock.bind(('0.0.0.0', preferred if type(preferred) is int and 1024 <= preferred <= 65535 else 0))
            except OSError:
                sock.bind(('0.0.0.0', 0))
            port = sock.getsockname()[1]
        config = {'inbounds': [{'protocol': 'wireguard', 'listen': '0.0.0.0', 'port': port,
                  'settings': {'secretKey': secret, 'noKernelTun': True, 'mtu': 1280,
                               'peers': [{'publicKey': peer, 'allowedIPs': ['10.88.0.2/32']}]}}],
                  'outbounds': [{'protocol': 'freedom'}]}
        with os.fdopen(os.open(WG_FILE + '.new', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as fh:
            json.dump(config, fh)
        os.replace(WG_FILE + '.new', WG_FILE)
        try:
            if not start_wg():
                raise RuntimeError()
            if shutil.which('ufw') and 'Status: active' in run(['ufw', 'status'])[1]:
                code, output = run(['ufw', 'allow', str(port) + '/udp'])
                if code:
                    raise RuntimeError()
                if 'Skipping' not in output:
                    with open(WG_FILE + '.ufw', 'w') as fh:
                        fh.write(str(port))
        except Exception:
            stop_wg(port)
            raise
        return {'ok': True, 'port': port, 'created': True}


def supervise_wg():
    while True:
        with wg_lock:
            if os.path.exists(WG_FILE):
                try:
                    start_wg()
                except OSError:
                    pass
        time.sleep(10)


# Managed TCP listeners are independent so provisioning cannot restart a live exit.
PROFILE_DIR = os.path.join(os.path.dirname(CONF_PATH), 'profiles')
profile_lock = threading.Lock()
processes = {}


def start_profile(folder):
    proc = processes.get(folder)
    if proc is None or proc.poll() is not None:
        proc = subprocess.Popen([XRAY_BIN, 'run', '-c', os.path.join(folder, 'config.json')],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        processes[folder] = proc
        time.sleep(0.4)
    return proc.poll() is None


def remove_profile(folder):
    marker = os.path.join(folder, 'ufw')
    if os.path.isfile(marker):
        with open(marker) as fh:
            port = int(fh.read())
        if run(['ufw', 'delete', 'allow', str(port) + '/tcp'])[0]:
            raise RuntimeError()
        os.unlink(marker)
    proc = processes.pop(folder, None)
    if proc and proc.poll() is None:
        proc.terminate()
        proc.wait(timeout=5)
    shutil.rmtree(folder)


def build_profile(folder, protocol, network, security):
    import uuid
    with socket.socket() as sock:
        sock.bind(('0.0.0.0', 0))
        port = sock.getsockname()[1]
    user = {'password' if protocol == 'trojan' else 'id': str(uuid.uuid4())}
    settings = {'clients': [user]}
    if protocol == 'vless':
        settings['decryption'] = 'none'
    stream = {'network': network, 'security': security}
    path = '/' + uuid.uuid4().hex
    if network != 'tcp':
        stream[network + 'Settings'] = {'path': path}
    details = {'port': port, 'credential': next(iter(user.values())), 'path': path}
    if security == 'tls':
        cert = os.path.join(folder, 'cert.pem')
        key = os.path.join(folder, 'key.pem')
        if run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '825',
                '-subj', '/CN=nexv-node.internal', '-addext', 'subjectAltName=DNS:nexv-node.internal',
                '-keyout', key, '-out', cert])[0]:
            raise RuntimeError()
        stream['tlsSettings'] = {'certificates': [{'certificateFile': cert, 'keyFile': key}]}
        with open(cert) as fh:
            details['certificate'] = fh.read()
    inbound = {'listen': '0.0.0.0', 'port': port, 'protocol': protocol,
               'settings': settings, 'streamSettings': stream}
    with open(os.path.join(folder, 'config.json'), 'w') as fh:
        json.dump({'inbounds': [inbound], 'outbounds': [{'protocol': 'freedom'}]}, fh)
    if not start_profile(folder):
        raise RuntimeError()
    if shutil.which('ufw') and 'Status: active' in run(['ufw', 'status'])[1]:
        code, output = run(['ufw', 'allow', str(port) + '/tcp'])
        if code:
            raise RuntimeError()
        if 'Skipping' not in output:
            with open(os.path.join(folder, 'ufw'), 'w') as fh:
                fh.write(str(port))
    with open(os.path.join(folder, 'details.json'), 'w') as fh:
        json.dump(details, fh)
    return details


def profile(body):
    protocol, network, security = (body.get(k) for k in ('protocol', 'network', 'security'))
    if (protocol not in ('vless', 'vmess', 'trojan') or network not in ('tcp', 'ws', 'xhttp')
            or security not in ('tls', 'none') or (protocol == 'trojan' and security != 'tls')):
        return {'ok': False}
    folder = os.path.join(PROFILE_DIR, '-'.join((protocol, network, security)))
    with profile_lock:
        if os.path.isdir(folder):
            with open(os.path.join(folder, 'details.json')) as fh:
                details = json.load(fh)
            if body.get('remove'):
                if body.get('remove') != details['credential']:
                    return {'ok': False}
                remove_profile(folder)
                return {'ok': True}
            return dict(details, ok=start_profile(folder))
        if body.get('remove'):
            return {'ok': True}
        os.makedirs(folder, mode=0o700)
        try:
            return dict(build_profile(folder, protocol, network, security), ok=True, created=True)
        except Exception:
            remove_profile(folder)
            raise


def supervise_profiles():
    while True:
        with profile_lock:
            for folder, _, files in os.walk(PROFILE_DIR):
                if 'details.json' in files:
                    try:
                        start_profile(folder)
                    except OSError:
                        pass
        time.sleep(5)


def act(name, body=None):
    if name == 'profile':
        try:
            return profile(body or {})
        except Exception:
            return {'ok': False, 'error': 'Node listener setup failed'}
    if name == 'wireguard':
        try:
            return wireguard(body or {})
        except Exception:
            return {'ok': False, 'error': 'WireGuard startup failed on the node'}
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
        with profile_lock:
            for folder, _, files in os.walk(PROFILE_DIR, topdown=False):
                if 'details.json' in files:
                    remove_profile(folder)
        with wg_lock:
            if os.path.exists(WG_FILE):
                with open(WG_FILE, encoding='utf-8') as fh:
                    stop_wg(json.load(fh)['inbounds'][0]['port'])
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
    threading.Thread(target=supervise_wg, daemon=True).start()
    threading.Thread(target=supervise_profiles, daemon=True).start()
    httpd.serve_forever()


if __name__ == '__main__':
    main()
