#!/usr/bin/env bash
#
# NexV node: turn this server into an exit for a NexV panel - without a panel.
#
#   bash <(curl -fsSL https://raw.githubusercontent.com/git-nexv/nexv-panel/main/scripts/node-install.sh)
#
# It puts three things here and nothing else:
#   - Xray, run as its own service (nexv-node-xray) with its own config, so an
#     Xray that is already on this server is never touched;
#   - a small agent (nexv-node) that answers the panel, and only the panel,
#     over TLS with a key - for the server's figures and a few actions;
#   - the `nexv-node` command, to print the code again or remove all of it.
#
# At the end it prints a connect code. Paste that into the panel (Servers >
# Add server) and the panel takes it from there. Running this again
# keeps the same keys and prints the same code.
#
set -euo pipefail

BRANCH="${NEXV_BRANCH:-main}"
RAW="https://raw.githubusercontent.com/git-nexv/nexv-panel/${BRANCH}"
DIR=/etc/nexv-node
APP=/opt/nexv-node
CONF="$DIR/agent.json"
XRAY_BIN=/usr/local/bin/xray
QUIET=0
RESET=0
for arg in "$@"; do
  case "$arg" in
    --quiet) QUIET=1 ;;
    --reset) RESET=1 ;;
  esac
done

say()  { [[ $QUIET -eq 1 ]] || echo -e "\033[36m[*]\033[0m $*"; }
ok()   { [[ $QUIET -eq 1 ]] || echo -e "\033[32m[+]\033[0m $*"; }
die()  { echo -e "\033[31m[x]\033[0m $*" >&2; echo "NEXV_NODE_ERROR=$*"; exit 1; }

[[ $EUID -eq 0 ]] || die "Run this as root (sudo -i first)."
command -v systemctl >/dev/null 2>&1 || die "This server has no systemd; the node needs it."

# ------------------------------------------------------------------ tools --
need=()
for tool in curl openssl python3 unzip; do command -v "$tool" >/dev/null 2>&1 || need+=("$tool"); done
if ((${#need[@]})); then
  say "Installing ${need[*]}"
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq >/dev/null 2>&1 || true
    apt-get install -y -qq "${need[@]}" >/dev/null 2>&1 || die "could not install ${need[*]}"
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q "${need[@]}" >/dev/null 2>&1 || die "could not install ${need[*]}"
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q "${need[@]}" >/dev/null 2>&1 || die "could not install ${need[*]}"
  else
    die "install ${need[*]} first, then run this again"
  fi
fi
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)' || die "Python 3.7 or newer is needed."

mkdir -p "$DIR" "$APP"
chmod 700 "$DIR"

# --------------------------------------------------------- the command ----
cat > /usr/local/bin/nexv-node <<'CLI'
#!/usr/bin/env bash
# nexv-node: this server's side of a NexV panel.
set -uo pipefail
DIR=/etc/nexv-node
case "${1:-help}" in
  code)
    [[ -f $DIR/code ]] && cat "$DIR/code" || { echo "not installed"; exit 1; } ;;
  status)
    systemctl --no-pager status nexv-node nexv-node-xray | sed -n '1,4p;12,16p' ;;
  update-xray)
    case "$(uname -m)" in
      x86_64|amd64) A=64 ;;
      aarch64|arm64) A=arm64-v8a ;;
      armv7l|armv7) A=arm32-v7a ;;
      i386|i686) A=32 ;;
      s390x) A=s390x ;;
      *) echo "unsupported processor: $(uname -m)"; exit 1 ;;
    esac
    T=$(mktemp -d)
    trap 'rm -rf "$T"' EXIT
    curl -fsSL --connect-timeout 15 --max-time 300 -o "$T/x.zip" \
      "https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-$A.zip" \
      || { echo "could not download Xray from GitHub"; exit 1; }
    unzip -qo "$T/x.zip" xray -d "$T" || { echo "the Xray download was damaged"; exit 1; }
    install -m 755 "$T/xray" /usr/local/bin/xray.new && mv -f /usr/local/bin/xray.new /usr/local/bin/xray
    systemctl restart nexv-node-xray 2>/dev/null || true
    /usr/local/bin/xray version | head -1 ;;
  uninstall)
    if [[ "${2:-}" != "--yes" ]]; then
      read -rp "Remove the NexV node from this server? [y/N]: " yn
      [[ $yn =~ ^[Yy]$ ]] || exit 0
    fi
    P=$(python3 -c "import json;c=json.load(open('$DIR/agent.json'));print(c['port'],c['ssPort'])" 2>/dev/null || true)
    systemctl disable --now nexv-node nexv-node-xray >/dev/null 2>&1 || true
    rm -f /etc/systemd/system/nexv-node.service /etc/systemd/system/nexv-node-xray.service
    systemctl daemon-reload
    if command -v ufw >/dev/null 2>&1; then for p in $P; do ufw delete allow "$p" >/dev/null 2>&1 || true; done; fi
    if [[ -f $DIR/wireguard.json.ufw ]] && command -v ufw >/dev/null 2>&1; then
      wg_port=$(cat "$DIR/wireguard.json.ufw")
      if [[ $wg_port =~ ^[0-9]+$ ]]; then ufw delete allow "$wg_port/udp" || true; fi
    fi
    if command -v ufw >/dev/null 2>&1; then
      for marker in "$DIR"/profiles/*/ufw; do
        [[ -f $marker ]] || continue
        tcp_port=$(cat "$marker")
        if [[ $tcp_port =~ ^[0-9]+$ ]]; then ufw delete allow "$tcp_port/tcp" || true; fi
      done
    fi
    # Xray itself stays if something else on this server uses it
    if [[ -f $DIR/installed-xray ]] && ! systemctl is-active --quiet xray 2>/dev/null; then rm -f /usr/local/bin/xray; fi
    rm -rf "$DIR" /opt/nexv-node /usr/local/bin/nexv-node
    echo "NexV node removed." ;;
  *)
    echo "nexv-node code         print the connect code again"
    echo "nexv-node status       is it running"
    echo "nexv-node update-xray  get the latest Xray"
    echo "nexv-node uninstall    remove everything this installed" ;;
esac
CLI
chmod 755 /usr/local/bin/nexv-node

# ------------------------------------------------------------------ Xray --
if [[ ! -x $XRAY_BIN ]]; then
  say "Downloading Xray"
  /usr/local/bin/nexv-node update-xray >/dev/null || die "could not download Xray from GitHub - this server needs to reach github.com"
  touch "$DIR/installed-xray"
fi
"$XRAY_BIN" version >/dev/null 2>&1 || die "Xray is on this server but does not run"
ok "Xray $("$XRAY_BIN" version | head -1 | awk '{print $2}')"

# ------------------------------------------------------------------ agent --
stage=$(mktemp -d "$APP/.install.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if [[ -n ${NEXV_NODE_AGENT_B64:-} ]]; then
  # the panel brought it along (an install over SSH): nothing to download
  echo "$NEXV_NODE_AGENT_B64" | base64 -d > "$stage/agent.py"
else
  curl -fsSL --connect-timeout 15 --max-time 60 -o "$stage/agent.py" "$RAW/scripts/node-agent.py" \
    || die "could not download the agent from GitHub"
fi
python3 -m py_compile "$stage/agent.py" 2>/dev/null || die "the agent did not download correctly"
mv -f "$stage/agent.py" "$APP/agent.py"

# ------------------------------------------------------------------- keys --
# A broken first installation can leave a truncated agent.json. Never
# replace saved credentials on a live or previously paired node.
node_recovery() {
  [[ -f $CONF && $RESET -eq 0 ]] || return 0
  local result file
  result=$(python3 - "$CONF" <<'PY'
import json, sys
with open(sys.argv[1]) as f:
    try:
        c = json.load(f)
    except (ValueError, UnicodeError):
        c = {}
valid = (isinstance(c, dict)
         and all(type(c.get(k)) is int and 0 < c[k] < 65536 for k in ('port', 'ssPort'))
         and c['port'] != c['ssPort']
         and all(isinstance(c.get(k), str) and c[k] for k in ('token', 'ssPassword')))
print('valid' if valid else 'invalid')
PY
  ) || die "Could not read the node configuration"
  [[ $result == invalid ]] || return 0
  if [[ -s $DIR/code ]] || systemctl is-active --quiet nexv-node || systemctl is-active --quiet nexv-node-xray; then
    die "Invalid agent.json on an existing node. Restore its backup before reinstalling."
  fi
  local backup
  backup=$(mktemp -d "$DIR/recovery.XXXXXXXX")
  for file in agent.json key.pem cert.pem xray.json; do
    if [[ -f $DIR/$file ]]; then mv -- "$DIR/$file" "$backup/"; fi
  done
  say "Saved incomplete node files in $backup"
}

free_port() {
  python3 - "${1:-0}" <<'PY'
import secrets, socket, sys
for _ in range(100):
    port = 20000 + secrets.randbelow(40000)
    if port == int(sys.argv[1]):
        continue
    try:
        with socket.socket() as tcp, socket.socket(type=socket.SOCK_DGRAM) as udp:
            tcp.bind(('0.0.0.0', port))
            udp.bind(('0.0.0.0', port))
    except OSError:
        continue
    print(port)
    break
else:
    sys.exit(1)
PY
}

node_recovery
if [[ -f $CONF && $RESET -eq 0 ]]; then
  say "Keeping the keys from the last install"
  read -r PORT TOKEN SS_PORT SS_PASS < <(python3 -c "import json;c=json.load(open('$CONF'));print(c['port'],c['token'],c['ssPort'],c['ssPassword'])")
else
  PORT=$(free_port) || die "No free agent port"
  SS_PORT=$(free_port "$PORT") || die "No free Xray port"
  TOKEN=$(openssl rand -hex 32)
  SS_PASS=$(openssl rand -base64 16)
  rm -f "$DIR/cert.pem" "$DIR/key.pem"
fi
SS_METHOD=2022-blake3-aes-128-gcm

if [[ ! -s $DIR/cert.pem || ! -s $DIR/key.pem ]]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
    -subj "/CN=nexv-node" -keyout "$DIR/key.pem" -out "$DIR/cert.pem" >/dev/null 2>&1 \
    || die "could not make the agent's certificate"
  chmod 600 "$DIR/key.pem"
fi
FP=$(openssl x509 -in "$DIR/cert.pem" -noout -fingerprint -sha256 | cut -d= -f2)

cat > "$CONF" <<JSON
{
  "port": $PORT,
  "token": "$TOKEN",
  "cert": "$DIR/cert.pem",
  "key": "$DIR/key.pem",
  "ssPort": $SS_PORT,
  "ssMethod": "$SS_METHOD",
  "ssPassword": "$SS_PASS",
  "xrayUnit": "nexv-node-xray",
  "xrayBin": "$XRAY_BIN",
  "xrayLogDir": "$DIR/log"
}
JSON
chmod 600 "$CONF"
mkdir -p "$DIR/log"

cat > "$DIR/xray.json" <<JSON
{
  "log": { "loglevel": "warning", "error": "$DIR/log/error.log" },
  "inbounds": [{
    "tag": "nexv-panel",
    "listen": "0.0.0.0",
    "port": $SS_PORT,
    "protocol": "shadowsocks",
    "settings": { "method": "$SS_METHOD", "password": "$SS_PASS", "network": "tcp,udp" }
  }],
  "outbounds": [{ "protocol": "freedom", "tag": "direct" }]
}
JSON
chmod 600 "$DIR/xray.json"
"$XRAY_BIN" run -test -config "$DIR/xray.json" >/dev/null 2>&1 || die "Xray refused the node config"

# --------------------------------------------------------------- services --
cat > /etc/systemd/system/nexv-node-xray.service <<UNIT
[Unit]
Description=NexV node - Xray
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$XRAY_BIN run -config $DIR/xray.json
Restart=always
RestartSec=3
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/nexv-node.service <<UNIT
[Unit]
Description=NexV node - agent for the panel
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/env python3 $APP/agent.py
Environment=NEXV_NODE_CONF=$CONF
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable nexv-node-xray nexv-node >/dev/null 2>&1
systemctl restart nexv-node-xray nexv-node
sleep 1
systemctl is-active --quiet nexv-node-xray || die "Xray did not start: $(journalctl -u nexv-node-xray -n 3 --no-pager 2>/dev/null | tail -1)"
systemctl is-active --quiet nexv-node || die "the agent did not start: $(journalctl -u nexv-node -n 3 --no-pager 2>/dev/null | tail -1)"
ok "Services running"

# --------------------------------------------------------------- firewall --
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow "$PORT"/tcp >/dev/null 2>&1 || die "UFW refused agent port $PORT/tcp"
  ufw allow "$SS_PORT" >/dev/null 2>&1 || die "UFW refused Xray port $SS_PORT"
  ok "Opened $PORT and $SS_PORT in ufw"
elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  rules=("--add-port=$PORT/tcp" "--add-port=$SS_PORT/tcp" "--add-port=$SS_PORT/udp")
  for rule in "${rules[@]}"; do
    firewall-cmd -q --permanent "$rule" && firewall-cmd -q "$rule" || die "firewalld refused $rule"
  done
  ok "Opened $PORT and $SS_PORT in firewalld"
fi

# ------------------------------------------------------------------- code --
IP=""
for url in https://api.ipify.org https://ifconfig.me/ip https://icanhazip.com; do
  IP=$(curl -4 -fsS --max-time 6 "$url" 2>/dev/null | tr -d '[:space:]') || true
  [[ $IP =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && break
  IP=""
done
[[ -n $IP ]] || IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')
[[ -n $IP ]] || die "could not work out this server's public address"

CODE="nexv-node:$(python3 - "$IP" "$PORT" "$TOKEN" "$FP" "$SS_PORT" "$SS_METHOD" "$SS_PASS" "$(hostname)" <<'PY'
import base64, json, sys
a = sys.argv[1:]
body = {'v': 1, 'h': a[0], 'p': int(a[1]), 'k': a[2], 'f': a[3],
        's': {'p': int(a[4]), 'm': a[5], 'k': a[6]}, 'n': a[7]}
print(base64.urlsafe_b64encode(json.dumps(body, separators=(',', ':')).encode()).decode().rstrip('='))
PY
)"
echo "$CODE" > "$DIR/code"
chmod 600 "$DIR/code"

if [[ $QUIET -eq 1 ]]; then
  echo "NEXV_NODE_CODE=$CODE"
else
  echo
  echo -e "\033[1mThis server is ready. Its connect code:\033[0m"
  echo
  echo "$CODE"
  echo
  echo "In the panel: Servers > Add server > With a code > paste this code."
  echo "Show it again any time with:  nexv-node code"
fi
