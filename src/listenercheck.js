'use strict';
const fs = require('fs');
const { protoOf } = require('./firewall');

// A local socket says nothing about external reachability or who owns it.
// Observe only. Never restart all clients on a missing socket.
module.exports = function listenerCheck(read = fs.readFileSync) {
  let previous = new Set();
  const warned = new Set();
  return (inbounds, report) => {
    const listening = new Set();
    try {
      for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
        let table;
        try { table = read(file, 'utf8'); }
        catch (e) {
          if (file.endsWith('6') && e.code === 'ENOENT') continue;
          throw e;
        }
        for (const line of table.split('\n')) {
          const fields = line.trim().split(/\s+/);
          if (fields[3] === '0A') listening.add(parseInt(fields[1].split(':')[1], 16));
        }
      }
    } catch { previous.clear(); return; }
    const wanted = new Set();
    for (const i of inbounds || []) {
      if (i.enable === false || protoOf(i) !== 'tcp') continue;
      if (i.protocol === 'shadowsocks' && i.ssNetwork === 'udp') continue;
      if (i.protocol === 'dokodemo-door' && i.targetNetwork === 'udp') continue;
      const port = Number(i.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) wanted.add(port);
    }
    const missing = new Set([...wanted].filter(p => !listening.has(p)));
    for (const p of warned) {
      if (missing.has(p)) continue;
      warned.delete(p);
      if (wanted.has(p)) report(`Local TCP listener restored on port ${p}`);
    }
    const fresh = [...missing].filter(p => previous.has(p) && !warned.has(p));
    previous = missing;
    if (fresh.length) {
      fresh.forEach(p => warned.add(p));
      report(`Xray active but no local TCP listener on port(s): ${fresh.join(', ')}`);
    }
  };
};
