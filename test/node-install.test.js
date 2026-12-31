'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const script = fs.readFileSync(path.join(__dirname, '../scripts/node-install.sh'), 'utf8');
const helpers = script.slice(script.indexOf('node_recovery()'), script.indexOf('\nnode_recovery\n'));
function check(t, body) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'node-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = spawnSync('bash', ['-c', `set -euo pipefail
    DIR=$1
    CONF="$DIR/agent.json"
    RESET=0
    say() { :; }
    die() { exit 42; }
    systemctl() { return 3; }
    ${helpers}
    ${body}`, 'test', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}
test('incomplete config backed up, unrelated file retained', t => check(t, `
  echo '{' > "$CONF"
  touch "$DIR/other"
  node_recovery
  test -s "$DIR"/recovery.*/agent.json
  test ! -f "$CONF"
  test -f "$DIR/other"
  a=$(free_port)
  b=$(free_port "$a")
  test "$a" -ne "$b"
`));
test('paired and running nodes protected from cleanup', t => check(t, `
  echo '{' > "$CONF"
  echo paired > "$DIR/code"
  (node_recovery) && exit 1 || test $? = 42
  : > "$DIR/code"
  systemctl() { return 0; }
  (node_recovery) && exit 1 || test $? = 42
  test -s "$CONF"
`));
test('valid settings retained', t => check(t, `
  echo '{"port":22222,"ssPort":22223,"token":"test","ssPassword":"test"}' > "$CONF"
  node_recovery
  test -s "$CONF"
`));
