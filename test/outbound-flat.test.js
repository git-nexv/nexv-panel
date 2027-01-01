'use strict';
/*
 * Outbound settings follow the installed Xray: newer Xray refuses the nested
 * "vnext" / "servers" form ("settings.vnext has been removed and migrated to
 * flat settings"), older Xray only knows it. The panel's xray path is a link
 * here, pointed at a stand-in of each kind and, with NEXV_XRAY_BIN set, at the
 * real binary.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REAL = process.env.NEXV_XRAY_BIN;
const haveXray = !!(REAL && fs.existsSync(REAL));
const needXray = { skip: !haveXray && 'set NEXV_XRAY_BIN to run' };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexv-flat-'));
process.env.NEXV_DATA_DIR = dir;
const LINK = path.join(dir, 'xray');
process.env.NEXV_XRAY_BIN = LINK;

// refuses what the newest Xray refuses, in its words
const NEW = path.join(dir, 'xray-new');
fs.writeFileSync(NEW, `#!/bin/sh
c=$(cat)
case "$c" in *'"vnext"'*|*'"servers"'*) echo 'infra/conf: failed to build outbound handler > common/errors: The feature outbound "settings.vnext" has been removed and migrated to flat "settings"' >&2; exit 23 ;; esac
echo 'Configuration OK.'
`, { mode: 0o755 });
// accepts anything, as an Xray from before the move does with the nested form
const OLD = path.join(dir, 'xray-old');
fs.writeFileSync(OLD, '#!/bin/sh\ncat >/dev/null\necho "Configuration OK."\n', { mode: 0o755 });
function use(target) {
  try { fs.unlinkSync(LINK); } catch (_) {}
  fs.symlinkSync(target, LINK);
}
use(NEW);

const db = require('../src/db');
const xray = require('../src/xray');
const probe = require('../src/probe');
const { parseOutboundJson } = require('../src/parselink');

const U = '27848739-7e62-4138-9fd3-098a63964b6b';
const tls = { network: 'tcp', security: 'tls', sni: 'a.example' };
const STORED = [
  { id: 'o1', tag: 'vl-reality', protocol: 'vless', address: '192.0.2.1', port: 443, uuid: U, flow: 'xtls-rprx-vision', network: 'tcp', security: 'reality', sni: 'a.example', realityPublicKey: 'Z84J2IelR9ch3k8VtlVhhs5ycBUlXA7wHBWcBrjqnAw', realityShortId: '' },
  { id: 'o2', tag: 'vl-ws', protocol: 'vless', address: 'b.example', port: 443, uuid: U, network: 'ws', wsPath: '/p', security: 'tls', sni: 'b.example' },
  { id: 'o3', tag: 'vm', protocol: 'vmess', address: '192.0.2.2', port: 443, uuid: U, encryption: 'auto', ...tls },
  { id: 'o4', tag: 'tr', protocol: 'trojan', address: '192.0.2.3', port: 443, password: 'pw', ...tls },
  { id: 'o5', tag: 'ss', protocol: 'shadowsocks', address: '192.0.2.4', port: 8388, method: 'aes-256-gcm', password: 'pw' },
  { id: 'o6', tag: 'sk', protocol: 'socks', address: '192.0.2.5', port: 1080, username: 'u', password: 'p' },
  { id: 'o7', tag: 'ht', protocol: 'http', address: '192.0.2.6', port: 8080 }
];
const ROUTING = [
  { id: 'r1', outboundTag: 'vl-reality', domain: 'example.org' },
  { id: 'r2', outboundTag: 'tr', ip: ['198.51.100.0/24'] },
  { id: 'r3', outboundTag: 'vl-ws', domain: ['google.com'], backupTags: ['vm'] }
];
function setup() {
  db.data.inbounds = [];
  db.data.outbounds = JSON.parse(JSON.stringify(STORED));
  db.data.routing = JSON.parse(JSON.stringify(ROUTING));
  db.data.settings.defaultOutbound = 'vl-reality';
}
const nested = (o) => Boolean(o.settings && (o.settings.vnext || o.settings.servers));

test('a newer Xray gets VLESS as flat settings - the stored outbound kept whole', () => {
  use(NEW);
  const r = xray.outboundConfig(STORED[0]);
  assert.deepEqual(r.settings, { address: '192.0.2.1', port: 443, id: U, encryption: 'none', flow: 'xtls-rprx-vision' });
  assert.equal(r.streamSettings.security, 'reality');
  assert.equal(r.streamSettings.realitySettings.publicKey, STORED[0].realityPublicKey);
  assert.equal(xray.outboundConfig({ ...STORED[0], vlessEncryption: 'mlkem768x25519plus.native.0rtt.abc' }).settings.encryption, 'mlkem768x25519plus.native.0rtt.abc');
});

test('the config the panel writes has no nested outbound left, and every rule still points at its outbound', () => {
  use(NEW);
  setup();
  const before = JSON.stringify(db.data.outbounds) + JSON.stringify(db.data.routing);
  const cfg = xray.buildConfig();
  const mine = cfg.outbounds.filter((o) => STORED.some((s) => s.tag === o.tag));
  assert.equal(mine.length, STORED.length);
  assert.ok(!mine.some(nested), JSON.stringify(mine.filter(nested)));
  assert.equal(cfg.outbounds[0].tag, 'vl-reality', 'the default outbound stays first');
  assert.deepEqual(cfg.outbounds.find((o) => o.tag === 'vm').settings, { address: '192.0.2.2', port: 443, id: U, security: 'auto' });
  assert.deepEqual(cfg.outbounds.find((o) => o.tag === 'sk').settings, { address: '192.0.2.5', port: 1080, user: 'u', pass: 'p' });
  assert.deepEqual(cfg.outbounds.find((o) => o.tag === 'ht').settings, { address: '192.0.2.6', port: 8080 });
  const rules = cfg.routing.rules;
  assert.ok(rules.some((r) => r.outboundTag === 'vl-reality' && r.domain.includes('example.org')));
  assert.ok(rules.some((r) => r.outboundTag === 'tr' && r.ip.includes('198.51.100.0/24')));
  const bal = rules.find((r) => r.domain && r.domain.includes('google.com')).balancerTag;
  assert.deepEqual(cfg.routing.balancers.find((b) => b.tag === bal).selector, ['vl-ws', 'vm']);
  assert.equal(JSON.stringify(db.data.outbounds) + JSON.stringify(db.data.routing), before, 'nothing stored is rewritten');
});

test('an Xray from before the move keeps the nested settings it knows', () => {
  use(OLD);
  const r = xray.outboundConfig(STORED[0]);
  assert.deepEqual(r.settings, { vnext: [{ address: '192.0.2.1', port: 443, users: [{ id: U, encryption: 'none', flow: 'xtls-rprx-vision' }] }] });
  assert.deepEqual(xray.outboundConfig(STORED[5]).settings, { servers: [{ address: '192.0.2.5', port: 1080, users: [{ user: 'u', pass: 'p' }] }] });
  setup();
  assert.ok(xray.buildConfig().outbounds.filter((o) => STORED.some((s) => s.tag === o.tag)).every(nested));
});

test('an Xray updated in place is asked again', () => {
  use(OLD);
  assert.equal(xray.needsFlatSettings('vless'), false);
  use(NEW);
  assert.equal(xray.needsFlatSettings('vless'), true);
  assert.equal(xray.needsFlatSettings('freedom'), false, 'outbounds without a server have nothing to flatten');
});

test('an outbound JSON from another panel is read in either form', () => {
  const stream = { network: 'tcp', security: 'reality', realitySettings: { serverName: 'a.example', publicKey: 'k', shortId: '1a' } };
  const oldForm = parseOutboundJson(JSON.stringify({ protocol: 'vless', tag: 'x', settings: { vnext: [{ address: '192.0.2.9', port: 443, users: [{ id: U, encryption: 'none', flow: 'xtls-rprx-vision' }] }] }, streamSettings: stream }));
  const newForm = parseOutboundJson(JSON.stringify({ protocol: 'vless', tag: 'x', settings: { address: '192.0.2.9', port: 443, id: U, encryption: 'none', flow: 'xtls-rprx-vision' }, streamSettings: stream }));
  assert.deepEqual(newForm, oldForm);
  assert.equal(newForm.uuid, U);
  assert.equal(newForm.flow, 'xtls-rprx-vision');
  const socks = parseOutboundJson(JSON.stringify({ protocol: 'socks', settings: { address: '192.0.2.5', port: 1080, user: 'u', pass: 'p' } }));
  assert.equal(socks.username, 'u');
  assert.equal(socks.password, 'p');
  assert.equal(socks.port, 1080);
});

test('the installed Xray accepts the whole production config', needXray, () => {
  use(REAL);
  setup();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(xray.buildConfig()));
  try { execFileSync(REAL, ['run', '-test', '-c', file], { stdio: 'pipe' }); } catch (err) {
    assert.fail(String(err.stdout) + String(err.stderr));
  }
});

test('the connection test refuses a legacy outbound in Xray\'s own words instead of starting it', needXray, async () => {
  use(REAL);
  if (!xray.needsFlatSettings('vless')) return; // this Xray still takes vnext
  const legacy = { protocol: 'vless', settings: { vnext: [{ address: '127.0.0.1', port: 9, users: [{ id: U, encryption: 'none' }] }] } };
  const r = await probe.testOutbound(legacy);
  assert.equal(r.ok, false);
  assert.match(r.error, /xray refused the outbound - .*vnext.*migrated to flat/);
  // the same outbound as the panel renders it gets past the config test
  const rendered = xray.outboundConfig({ tag: 'x', protocol: 'vless', address: '127.0.0.1', port: 9, uuid: U });
  const again = await probe.testOutbound(rendered);
  assert.doesNotMatch(again.error || '', /refused the outbound/);
});
