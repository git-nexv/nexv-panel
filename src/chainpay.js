'use strict';
/**
 * USDT on BNB Smart Chain (BEP20), straight to the shop's own wallet.
 *
 * There is no gateway in the middle: no account, no identity check, no fee.
 * The panel reads the chain itself. Every order is given an amount nobody
 * else is being asked for at the same time - the dollar price to the cent,
 * plus a tail in the third and fourth decimals - and the panel asks a public
 * BSC node for the USDT transfers into the wallet. A transfer of exactly that
 * amount, made after the order was opened and buried under a few blocks, is
 * that order's payment.
 *
 * Only reading is ever done, so the panel holds no key and can move no money.
 * A transfer is used once: its hash and log index are remembered, so neither
 * a second order with the same amount nor a buyer pasting someone else's hash
 * can claim it again.
 */
const https = require('https');
const http = require('http');
const { URL } = require('url');

const db = require('./db');

const TIMEOUT = 15000;
/* Binance-Peg BSC-USD, the USDT everyone means on BSC. 18 decimals, not 6. */
const USDT = '0x55d398326f99059ff775485246999027b3197955';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const UNIT4 = 10n ** 14n; // one ten-thousandth of a dollar, in the token's smallest unit
/* BSC makes a block about every 0.75 s. Used only to guess where to start
   reading, with a margin, so being a little off costs a few extra blocks */
const BLOCK_MS = 750;
/* an amount stays reserved for its order this long, even after the payment
   window, so a late payment is never mistaken for a newer order's */
const RESERVE_MS = 48 * 3600 * 1000;
const DEFAULT_RPCS = [
  'https://bsc-rpc.publicnode.com',
  'https://1rpc.io/bnb',
  'https://bsc.drpc.org'
];

function blank() {
  return {
    enable: false,
    label: '💎 تتر BEP20 (تایید خودکار)',
    /* the shop's own wallet on BSC - only its address, never a key */
    address: '',
    /* how many of the shop's own units one dollar is: Toman per USD */
    rate: 0,
    commission: 0,
    rpcs: DEFAULT_RPCS.slice(),
    confirmations: 3,
    windowMinutes: 60,
    note: '',
    /* the scanner's own bookkeeping */
    cursor: 0,
    seen: [],
    unmatched: [],
    lastError: '',
    lastOkAt: 0
  };
}

function settings() {
  const d = db.data;
  if (!d.bot || typeof d.bot !== 'object') d.bot = {};
  if (!d.bot.pay || typeof d.bot.pay !== 'object') d.bot.pay = {};
  const p = d.bot.pay;
  if (!p.chain || typeof p.chain !== 'object') p.chain = blank();
  const g = p.chain;
  for (const [k, v] of Object.entries(blank())) if (g[k] === undefined) g[k] = v;
  if (!Array.isArray(g.seen)) g.seen = [];
  if (!Array.isArray(g.unmatched)) g.unmatched = [];
  return g;
}

function validAddress(a) { return /^0x[0-9a-fA-F]{40}$/.test(String(a || '').trim()); }

function rpcList() {
  if (process.env.NEXV_CHAIN_RPC) return process.env.NEXV_CHAIN_RPC.split(',').map((s) => s.trim()).filter(Boolean);
  const list = [].concat(settings().rpcs || []).map((s) => String(s || '').trim()).filter((s) => /^https?:\/\//i.test(s));
  return list.length ? list : DEFAULT_RPCS.slice();
}

function confirmations() {
  const n = Math.floor(Number(settings().confirmations));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 50) : 3;
}

function windowMs() {
  const n = Number(settings().windowMinutes);
  return (Number.isFinite(n) && n >= 10 ? Math.min(n, 24 * 60) : 60) * 60 * 1000;
}

function blockedReason() {
  const g = settings();
  if (!g.enable) return 'BEP20 payment is switched off';
  if (!validAddress(g.address)) return 'no valid BSC wallet address has been set';
  if (!(Number(g.rate) > 0)) return 'no dollar rate has been set';
  return '';
}

function ready() { return !blockedReason(); }

/* -------------------------------- the money ------------------------------ */

function commission() {
  const c = Number(settings().commission);
  return Number.isFinite(c) && c > 0 ? Math.min(100, c) : 0;
}

function chargeOf(price) {
  const p = Number(price);
  const c = commission();
  if (!c || !Number.isFinite(p)) return p;
  return Math.round(p * (1 + c / 100));
}

/** The price in dollars to the cent, as a count of cents. */
function centsFor(price) {
  const rate = Number(settings().rate);
  const n = Math.round((chargeOf(price) / rate) * 100);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function show4(units4) {
  const s = String(units4).padStart(5, '0');
  return `${s.slice(0, -4)}.${s.slice(-4)}`;
}

function isOpen(o) {
  return o && o.method === 'bsc' && o.chainAmount4
    && !['delivered', 'approved', 'cancelled', 'rejected', 'done'].includes(o.status);
}

/** The orders whose amount is still spoken for. */
function reserved() {
  const now = Date.now();
  return ((db.data.bot && db.data.bot.orders) || [])
    .filter((o) => isOpen(o) && !o.chainTx && now - (o.chainSince || 0) < RESERVE_MS);
}

/**
 * An amount no other open order has: the cents, plus a tail of one to
 * ninety-nine ten-thousandths, picked at random so the buyer cannot guess
 * what the next one will be.
 */
function uniqueAmount(cents, self) {
  const taken = new Set(reserved().filter((o) => o !== self).map((o) => Number(o.chainAmount4)));
  const base = cents * 100;
  const free = [];
  for (let t = 1; t <= 99; t++) if (!taken.has(base + t)) free.push(base + t);
  if (free.length) return free[Math.floor(Math.random() * free.length)];
  /* ninety-nine open orders at one price: go up a cent at a time */
  for (let c = 1; c < 100; c++) {
    for (let t = 1; t <= 99; t++) if (!taken.has(base + c * 100 + t)) return base + c * 100 + t;
  }
  throw new Error('too many open orders at this price');
}

/* ------------------------------ the transport ---------------------------- */

function post(url, body) {
  const target = new URL(url);
  const payload = Buffer.from(JSON.stringify(body));
  const driver = target.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = driver.request({
      protocol: target.protocol,
      host: target.hostname,
      port: target.port || (target.protocol === 'http:' ? 80 : 443),
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'content-length': payload.length },
      timeout: TIMEOUT
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch (_) { /* below */ }
        if (!parsed || typeof parsed !== 'object') return reject(new Error(`${target.hostname}: not a JSON-RPC answer (HTTP ${res.statusCode})`));
        resolve(parsed);
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${target.hostname}: no answer in time`)));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

let rpcId = 0;
async function call(url, method, params) {
  const out = await post(url, { jsonrpc: '2.0', id: ++rpcId, method, params: params || [] });
  if (out.error) {
    const err = new Error(`${new URL(url).hostname}: ${out.error.message || JSON.stringify(out.error)}`);
    err.rpc = out.error;
    throw err;
  }
  return out.result;
}

/* an error that says the range was too wide, rather than that the node is down */
function tooWide(err) {
  return /range|limit exceeded|max results|too many|exceed|blocks? (is|are) not supported|query returned more/i.test(String(err && err.message));
}

const hex = (n) => `0x${Number(n).toString(16)}`;
const pad32 = (addr) => `0x${'0'.repeat(24)}${String(addr).toLowerCase().replace(/^0x/, '')}`;

/* the widest range each node has taken, learned as it goes */
const span = new Map();
let preferred = 0;

/** Try each node in turn, starting with the last one that worked. */
async function anyNode(work) {
  const list = rpcList();
  let last;
  for (let i = 0; i < list.length; i++) {
    const at = (preferred + i) % list.length;
    try {
      const out = await work(list[at]);
      preferred = at;
      return out;
    } catch (err) { last = err; }
  }
  throw last || new Error('no BSC node is set');
}

const stamps = new Map();
async function stampOf(url, log) {
  if (log.blockTimestamp) return parseInt(log.blockTimestamp, 16) * 1000;
  const n = parseInt(log.blockNumber, 16);
  if (stamps.has(n)) return stamps.get(n);
  const block = await call(url, 'eth_getBlockByNumber', [hex(n), false]);
  const t = block && block.timestamp ? parseInt(block.timestamp, 16) * 1000 : 0;
  stamps.set(n, t);
  if (stamps.size > 500) stamps.delete(stamps.keys().next().value);
  return t;
}

/* -------------------------------- the reader ----------------------------- */

function usedKeys() {
  const keys = new Set(settings().seen);
  for (const o of (db.data.bot && db.data.bot.orders) || []) if (o.chainTx && o.chainTx.key) keys.add(o.chainTx.key);
  return keys;
}

function remember(g, key) {
  g.seen.push(key);
  if (g.seen.length > 2000) g.seen.splice(0, g.seen.length - 2000);
}

/** A transfer into the wallet: whose order is it, if anybody's? */
async function place(url, log, used) {
  const g = settings();
  const key = `${String(log.transactionHash).toLowerCase()}:${parseInt(log.logIndex, 16)}`;
  if (used.has(key)) return;
  let value;
  try { value = BigInt(log.data); } catch (_) { return; }
  const units4 = Number(value / UNIT4);
  const at = await stampOf(url, log);
  const from = `0x${String(log.topics[1] || '').slice(-40)}`;
  const order = reserved().find((o) => Number(o.chainAmount4) === units4
    && (!at || at >= (o.chainSince || 0) - 2 * 60 * 1000));
  if (!order) {
    /* not marked as used: the buyer it belongs to can still claim it with its hash */
    if (!g.unmatched.some((u) => u.key === key)) {
      g.unmatched.push({ key, hash: log.transactionHash, amount: show4(units4), from, at, block: parseInt(log.blockNumber, 16) });
      if (g.unmatched.length > 30) g.unmatched.splice(0, g.unmatched.length - 30);
    }
    return;
  }
  order.chainTx = {
    key, hash: log.transactionHash, from, amount: show4(units4),
    block: parseInt(log.blockNumber, 16), at, via: 'scan'
  };
  remember(g, key);
  used.add(key);
}

/** Read one node from `from` up to `to`, in ranges it will take. */
async function readWith(url, from, to, wallet, used) {
  const g = settings();
  let size = span.get(url) || 2000;
  let calls = 0;
  while (from <= to) {
    if (++calls > 60) break; // the rest on the next pass
    const end = Math.min(from + size - 1, to);
    let logs;
    try {
      logs = await call(url, 'eth_getLogs', [{
        fromBlock: hex(from), toBlock: hex(end), address: USDT, topics: [TRANSFER, null, pad32(wallet)]
      }]);
    } catch (err) {
      if (tooWide(err) && size > 10) {
        size = Math.max(10, Math.floor(size / 2));
        span.set(url, size);
        continue;
      }
      throw err;
    }
    for (const log of [].concat(logs || [])) {
      if (log.removed) continue;
      if (String(log.address).toLowerCase() !== USDT) continue;
      await place(url, log, used);
    }
    g.cursor = end;
    from = end + 1;
  }
}

let running = null;
let lastScan = 0;

/**
 * Read the chain from where the last read stopped, for the orders waiting.
 * Shared: however many orders ask at once, one read is made.
 */
function scan(force) {
  if (running) return running;
  if (!force && Date.now() - lastScan < 4000) return Promise.resolve({ skipped: true });
  running = (async () => {
    const g = settings();
    const now = Date.now();
    const waiting = reserved().filter((o) => now - (o.chainSince || 0) < windowMs() + 10 * 60 * 1000);
    if (!waiting.length || !validAddress(g.address)) return { idle: true };
    const used = usedKeys();
    try {
      await anyNode(async (url) => {
        const latest = parseInt(await call(url, 'eth_blockNumber', []), 16);
        if (!Number.isFinite(latest)) throw new Error(`${new URL(url).hostname}: no block number`);
        const safe = latest - confirmations();
        const oldest = Math.min(...waiting.map((o) => o.chainSince || now));
        const need = safe - Math.ceil((now - oldest) / BLOCK_MS) - 400;
        let from = Math.max((Number(g.cursor) || 0) + 1, need);
        /* a cursor ahead of the chain is from another chain or a bad node */
        if (g.cursor > latest) from = need;
        await readWith(url, from, safe, g.address.trim(), used);
      });
      g.lastError = '';
      g.lastOkAt = Date.now();
    } catch (err) {
      g.lastError = err.message;
    }
    db.save ? db.save() : db.saveNow();
    return { ok: !g.lastError };
  })().finally(() => { lastScan = Date.now(); running = null; });
  return running;
}

/* ------------------------------- the module ------------------------------ */

/** No link here: the order is given its own amount and the wallet address. */
async function createLink(order) {
  const g = settings();
  const blocked = blockedReason();
  if (blocked) throw new Error(blocked);
  const cents = centsFor(order.price);
  if (!cents) throw new Error('that order has no price to charge');
  const fresh = isOpen(order) && Date.now() - (order.chainSince || 0) < windowMs()
    && Math.floor(Number(order.chainAmount4) / 100) - cents < 100 && Math.floor(Number(order.chainAmount4) / 100) >= cents
    && order.chainAddress === g.address.trim();
  if (!fresh) {
    order.chainAmount4 = uniqueAmount(cents, order);
    order.chainSince = Date.now();
    if (!order.chainFirst) order.chainFirst = order.chainSince;
    order.chainAddress = g.address.trim();
  }
  const amount = show4(order.chainAmount4);
  order.payAmount = amount;
  return {
    token: `bsc-${order.chainAmount4}`,
    url: '',
    botUrl: '',
    payable: `${amount} USDT`,
    usd: amount,
    amount,
    address: order.chainAddress,
    network: 'BEP20 (BNB Smart Chain)',
    until: (order.chainSince || Date.now()) + windowMs(),
    ref: `bsc-${String(order.id).slice(0, 8)}`
  };
}

async function verify(order) {
  if (order.chainTx) return { ok: true, paid: true, state: 'paid', amount: order.chainTx.amount };
  if (!order.chainAmount4) throw new Error('that order has no amount to look for');
  await scan();
  if (order.chainTx) return { ok: true, paid: true, state: 'paid', amount: order.chainTx.amount };
  const g = settings();
  if (g.lastError) return { ok: false, paid: false, reason: g.lastError };
  if (Date.now() - (order.chainSince || 0) > windowMs()) return { ok: true, paid: false, state: 'expired' };
  return { ok: true, paid: false, state: 'waiting' };
}

async function look(order) {
  try { return { state: (await verify(order)).state || '' }; } catch (_) { return { state: '' }; }
}

function payUrlOf() { return ''; }

/**
 * A buyer's transaction hash: for a payment the scan could not match - sent
 * from an exchange that took its fee out of the amount, or after the window
 * closed. It must be a confirmed USDT transfer into the wallet, made after
 * the order was opened, not used for anything else, and worth at least the
 * order's price to the cent.
 */
async function claim(order, rawHash) {
  const g = settings();
  const hash = String(rawHash || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: 'هش تراکنش باید با 0x شروع شود و ۶۶ کاراکتر باشد.' };
  if (order.chainTx) return { ok: true, already: true };
  const used = usedKeys();
  const wallet = pad32(g.address.trim());
  let found;
  try {
    found = await anyNode(async (url) => {
      const receipt = await call(url, 'eth_getTransactionReceipt', [hash]);
      if (!receipt) return { reason: 'این تراکنش هنوز روی شبکه‌ی BSC پیدا نشد. اگر تازه فرستاده‌اید، یک دقیقه بعد دوباره بفرستید.' };
      if (receipt.status !== '0x1') return { reason: 'این تراکنش ناموفق بوده است.' };
      const latest = parseInt(await call(url, 'eth_blockNumber', []), 16);
      const block = parseInt(receipt.blockNumber, 16);
      if (latest - block < confirmations()) return { reason: 'تراکنش هنوز تایید کافی نگرفته؛ چند ثانیه بعد دوباره بفرستید.' };
      const mine = (receipt.logs || []).filter((l) => String(l.address).toLowerCase() === USDT
        && l.topics && l.topics[0] === TRANSFER && String(l.topics[2] || '').toLowerCase() === wallet);
      if (!mine.length) return { reason: 'در این تراکنش، تتر BEP20 به کیف پول فروشگاه واریز نشده است.' };
      const log = mine.find((l) => !used.has(`${hash}:${parseInt(l.logIndex, 16)}`));
      if (!log) return { reason: 'این تراکنش قبلاً برای سفارش دیگری استفاده شده است.' };
      const at = await stampOf(url, Object.assign({ blockNumber: receipt.blockNumber }, log));
      return { log, at, block };
    });
  } catch (err) {
    return { ok: false, reason: 'شبکه‌ی BSC الان جواب نمی‌دهد؛ کمی بعد دوباره بفرستید.', error: err.message };
  }
  if (found.reason) return { ok: false, reason: found.reason };
  const { log, at, block } = found;
  const opened = order.chainFirst || order.chainSince;
  if (at && opened && at < opened - 2 * 60 * 1000) {
    return { ok: false, reason: 'این تراکنش قبل از ثبت این سفارش انجام شده است.' };
  }
  const units4 = Number(BigInt(log.data) / UNIT4);
  const least = Math.floor(Number(order.chainAmount4) / 100) * 100 - 100; // the price to the cent, less one cent
  if (units4 < least) {
    return { ok: false, reason: `مبلغ این تراکنش ${show4(units4)} USDT است، کمتر از مبلغ سفارش (${show4(order.chainAmount4)} USDT).`, short: true, amount: show4(units4) };
  }
  const key = `${hash}:${parseInt(log.logIndex, 16)}`;
  order.chainTx = { key, hash, from: `0x${String(log.topics[1] || '').slice(-40)}`, amount: show4(units4), block, at, via: 'hash' };
  remember(g, key);
  g.unmatched = g.unmatched.filter((u) => String(u.hash).toLowerCase() !== hash);
  db.saveNow();
  return { ok: true };
}

/** For the admin's Test button: can each node read this wallet's transfers? */
async function test(address, rpcs) {
  const wallet = String(address || settings().address || '').trim();
  const list = (rpcs && rpcs.length ? rpcs : rpcList());
  const results = [];
  for (const url of list) {
    const started = Date.now();
    try {
      const latest = parseInt(await call(url, 'eth_blockNumber', []), 16);
      if (!Number.isFinite(latest)) throw new Error('no block number');
      let logs = null;
      if (validAddress(wallet)) {
        logs = await call(url, 'eth_getLogs', [{
          fromBlock: hex(latest - 20), toBlock: hex(latest), address: USDT, topics: [TRANSFER, null, pad32(wallet)]
        }]);
      }
      results.push({ url, ok: true, block: latest, logs: logs ? logs.length : null, ms: Date.now() - started });
    } catch (err) {
      results.push({ url, ok: false, error: err.message, ms: Date.now() - started });
    }
  }
  return { ok: results.some((r) => r.ok), address: validAddress(wallet), results };
}

module.exports = {
  blank, settings, ready, blockedReason, validAddress,
  createLink, verify, look, payUrlOf, claim, scan, test,
  commission, chargeOf, centsFor, show4, windowMs, confirmations,
  USDT, DEFAULT_RPCS,
  _reset() { span.clear(); stamps.clear(); preferred = 0; running = null; lastScan = 0; }
};
