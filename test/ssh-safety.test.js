'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nexv-ssh-'));
process.env.NEXV_DATA_DIR = dir;
const legacy = { autoRotate: true, rotateUser: true, rotatePort: true, notifyBot: true,
  sshPort: 27184, user: 'existing', password: 'fixture' };
const file = path.join(dir, 'db.json');
fs.writeFileSync(file, JSON.stringify({ server: legacy, nodes: [{id:'de', ssh: legacy}] }));
const db = require('../src/db');
const nodes = require('../src/nodes');
const router = require('../src/routes/api');
test.after(() => { db.saveNow(); fs.rmSync(dir, {recursive:true,force:true}); });

test('old schedules are disabled without changing recovery credentials', () => {
  const server = db.data.server;
  db.saveNow();
  const saved = JSON.parse(fs.readFileSync(file));
  for (const login of [server, saved.server, saved.nodes[0].ssh]) {
    assert.deepEqual(login, {...legacy, autoRotate:false, rotatePort:false, rotateUser:false, notifyBot:false});
  }
  assert.ok(!('ssh' in nodes.view(db.data.nodes[0])));
  const backup = require('../src/backup').dump();
  assert.ok(!backup.server.password && !backup.nodes[0].ssh.password);
});
test('SSH install remains available but login management is absent', () => {
  const paths = router.stack.filter(layer => layer.route).map(layer => layer.route.path);
  assert.ok(paths.includes('/nodes/ssh'));
  for (const base of ['/server','/nodes/:id']) {
    for (const action of ['password','ssh-port','ssh-user','auto-rotate','ssh-rotate','notify-bot']) {
      assert.ok(!paths.includes(base + '/' + action));
    }
  }
  assert.equal(nodes.rotateDue, undefined);
  assert.ok(!nodes.ACTIONS.includes('ssh'));
});
test('updated Python agent rejects legacy SSH actions', () => {
  const conf = path.join(dir, 'agent.json');
  fs.writeFileSync(conf, JSON.stringify({token:'fixture'}));
  const result = execFileSync('python3', ['-c', `
import json, runpy, sys
agent = runpy.run_path(sys.argv[1])
print(json.dumps(agent['act']('ssh', {})))
`, nodes.AGENT], { env: {...process.env, NEXV_NODE_CONF:conf} });
  assert.deepEqual(JSON.parse(result), {ok:false,error:'unknown action'});
});
