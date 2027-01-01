'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'restore-'));
process.env.NEXV_DATA_DIR = dir;
const db = require('../src/db');
const api = require('../src/routes/api');
const xray = require('../src/xray');
const firewall = require('../src/firewall');
const links = require('../src/links');
const old = 'old.example.org';
const domain = 'new.example.org';
const client = {id:'one',email:'user@old.example.org',uuid:'123',subId:'same',inboundId:'in'};
function backup() {
  return {settings:{domain:old,subPort:2096,subPath:'/old/',certFile:'old.pem',keyFile:'old.key'},
    inbounds:[{id:'in',protocol:'vless',port:443,address:old,sni:old,wsHost:old,security:'tls',network:'xhttp',
      externalProxy:[{dest:old},{dest:'cdn.old.example.org'}]},
      {id:'other',security:'reality',sni:old,address:'other.example.org'}],
    clients:[{...client}],outbounds:[{address:old}]};
}
async function request(route,body,query={}) {
  const handler=api.stack.find(layer => layer.route?.path===route && layer.route.methods[route==='/restore'?'post':'put']).route.stack.at(-1).handle;
  const res={status(code){this.code=code;return this;},json(data){this.body=data;}};
  await handler({body,query},res);
  return res;
}
test.beforeEach(t=>{
  Object.assign(db.data,backup());
  t.mock.method(xray,'apply',async()=>({ok:true}));
  t.mock.method(firewall,'sync',async()=>({ok:true}));
});
test.after(()=>{db.saveNow();fs.rmSync(dir,{recursive:true,force:true});});
function verify() {
  const [first,other]=db.data.inbounds;
  const url = new URL(links.buildLink(first,db.data.clients[0]));
  assert.equal(url.hostname,domain);
  assert.equal(url.searchParams.get('sni'),domain);
  assert.equal(url.searchParams.get('host'),domain);
  assert.equal(first.address,domain);
  assert.equal(first.externalProxy[1].dest,'cdn.old.example.org');
  assert.equal(other.sni,old);
  assert.equal(db.data.outbounds[0].address,old);
  assert.deepEqual(db.data.clients[0],client);
}
test('restore keeps destination subscription and remaps matching hosts',async()=>{
  Object.assign(db.settings,{domain,subPort:443,subPath:'/new/',certFile:'new.pem',keyFile:'new.key'});
  const res=await request('/restore',backup());
  assert.equal(res.body.ok,true);
  assert.equal(db.settings.certFile,'new.pem');
  assert.equal(api.subUrl('same'),'https://new.example.org/new/same');
  verify();
});
test('explicit full restore keeps backup domain',async()=>{
  db.settings.domain=domain;
  await request('/restore',backup(),{takeAddress:'1'});
  assert.equal(api.subUrl('same'),'https://old.example.org:2096/old/same');
});
test('manual repair updates restored config without restoring clients',async()=>{
  await request('/settings',{previousDomain:old,domain});
  verify();
});
test('invalid name or rejected config preserves previous addresses',async()=>{
  assert.equal((await request('/settings',{previousDomain:old,domain:'https://invalid'})).code,400);
  xray.apply.mock.mockImplementation(async()=>({ok:false,error:'failed'}));
  assert.equal((await request('/settings',{previousDomain:old,domain})).code,400);
  assert.equal(db.settings.domain,old);
  assert.equal(db.data.inbounds[0].address,old);
});
test('subscription hostname survives restore without changing client identity', async () => {
  await request('/settings', { subDomain: 'sub.example.org' });
  const incoming = backup();
  incoming.settings.subDomain = 'legacy.example.org';
  await request('/restore', incoming);
  assert.equal(api.subUrl('same'), 'https://sub.example.org:2096/old/same');
  assert.equal(db.settings.domain, old);
  assert.deepEqual(db.data.clients[0], client);
  assert.equal((await request('/settings', { subDomain: 'https://invalid/path' })).code, 400);
  await request('/settings', { subDomain: '' });
  assert.equal(api.subUrl('same'), 'https://old.example.org:2096/old/same');
});

test('restored TLS defaults follow the migrated domain while custom certificates stay intact', () => {
  const data = backup();
  const i = data.inbounds[0];
  i.certFile = '/etc/letsencrypt/live/' + old + '/fullchain.pem';
  i.keyFile = '/etc/letsencrypt/live/' + old + '/privkey.pem';
  data.inbounds.push({ ...i, certFile: 'custom.pem', keyFile: 'custom.key' });
  require('../src/restore-address').prepareRestore(data, { domain, certFile: 'new.pem', keyFile: 'new.key' });
  assert.equal(i.certFile, '');
  assert.equal(i.keyFile, '');
  assert.equal(data.inbounds[2].certFile, 'custom.pem');
});
