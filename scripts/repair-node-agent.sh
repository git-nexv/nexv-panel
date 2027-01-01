#!/usr/bin/env bash
# Repair an existing managed agent without reinstalling Xray or rotating credentials.
set -euo pipefail
cd /opt/nexv-node
[[ $EUID == 0 && -f agent.py && ! -L agent.py && -f /etc/nexv-node/agent.json ]] || exit 1
exec 9>.repair.lock
flock -n 9
stage=$(mktemp -d .repair.XXXXXXXX)
trap 'rm -f "$stage/new.py" "$stage/previous.py"; rmdir "$stage"' EXIT
curl --proto '=https' --proto-redir '=https' -fsSL --max-time 45 --retry 2 \
  https://raw.githubusercontent.com/git-nexv/nexv-panel/f10836dfc26bae954bdc212a1c111cf1c1390fc1/scripts/node-agent.py -o "$stage/new.py"
echo "762d00ddff19a3877d3c7828ea0afe963b44a601efdbadcfd66527ae54c7bffe  $stage/new.py" | sha256sum -c -
python3 - "$stage/new.py" <<'PY'
import pathlib, re, sys
def version(path):
    code = pathlib.Path(path).read_bytes()
    compile(code, path, 'exec')
    return tuple(map(int, re.search(rb"^VERSION = '([0-9.]+)'", code, re.M)[1].split(b'.')))
if version('agent.py') > version(sys.argv[1]):
    sys.exit('Refusing to downgrade a newer agent')
PY
cp -p agent.py "$stage/previous.py"
chmod 644 "$stage/new.py"
mv "$stage/new.py" agent.py
if systemctl restart nexv-node && sleep 2 && systemctl is-active --quiet nexv-node; then
  echo 'NexV agent 1.4.0 active'
else
  mv "$stage/previous.py" agent.py
  echo 'Restored the previous agent' >&2
  systemctl restart nexv-node
  exit 1
fi
