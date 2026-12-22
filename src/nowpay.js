'use strict';
/**
 * Taking USDT (or any coin NOWPayments carries) through nowpayments.io.
 *
 * It is its own module rather than a profile for paygate.js because nothing
 * about it fits that mould: the price is in dollars, not Rial; its callback is
 * signed with HMAC-SHA512 over the body with its keys sorted, not "t=,v1=";
 * and the bill it makes (an invoice) is not the thing that gets paid (a
 * payment under it), so there is no single token to ask about. It also sits
 * beside the Rial gateway rather than replacing it - a shop that takes cards
 * through one wants crypto through the other, both offered at once.
 *
 * The rule from paygate.js holds here too: an order is delivered only on what
 * NOWPayments' own API says about a payment, checked against the order id,
 * the invoice and the amount. The signed callback is a hint where to look,
 * never the evidence itself.
 */
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');

const db = require('./db');

const TIMEOUT = 20000;
const LIVE = 'https://api.nowpayments.io/v1';
const SANDBOX = 'https://api-sandbox.nowpayments.io/v1';
/* the states in which the coins are confirmed on the chain. "confirmed" and
   "sending" come before "finished" only by the time it takes NOWPayments to
   pass the money on to the shop's own wallet, so the buyer is not kept
   waiting for that */
const PAID = ['confirmed', 'sending', 'finished'];

function blank() {
  return {
    enable: false,
    label: '💎 پرداخت با تتر (USDT)',
    apiKey: '',
    /* the IPN secret from NOWPayments' dashboard: what its callbacks are signed with */
    ipnSecret: '',
    ipnUrl: '',
    /* optional: the NOWPayments login, which lets the panel find a payment
       by its invoice when the callback cannot reach it */
    email: '',
    password: '',
    /* how many of the shop's own units one dollar is: Toman per USD */
    rate: 0,
    commission: 0,
    /* the coin the invoice asks for; empty lets the buyer pick on the page */
    payCurrency: 'usdttrc20',
    sandbox: false,
    returnUrl: '',
    lastError: '',
    lastOkAt: 0
  };
}

function settings() {
  const d = db.data;
  if (!d.bot || typeof d.bot !== 'object') d.bot = {};
  if (!d.bot.pay || typeof d.bot.pay !== 'object') d.bot.pay = {};
  const p = d.bot.pay;
  if (!p.nowpay || typeof p.nowpay !== 'object') p.nowpay = blank();
  const g = p.nowpay;
  for (const [k, v] of Object.entries(blank())) if (g[k] === undefined) g[k] = v;
  return g;
}

function base() {
  if (process.env.NEXV_NOWPAY_BASE) return process.env.NEXV_NOWPAY_BASE.replace(/\/+$/, '');
  return settings().sandbox ? SANDBOX : LIVE;
}

function cleanKey(raw) {
  return String(raw === undefined || raw === null ? '' : raw).replace(/[\s​-‏﻿]/g, '');
}

/** Can the panel find out a payment landed at all? Through the callback, or through the login. */
function canConfirm(g) {
  return !!((g.ipnSecret && g.ipnUrl) || (g.email && g.password));
}

function blockedReason() {
  const g = settings();
  if (!g.enable) return 'NOWPayments is switched off';
  if (!g.apiKey) return 'no API key has been set';
  if (!(Number(g.rate) > 0)) return 'no dollar rate has been set';
  if (!canConfirm(g)) return 'neither the IPN secret and address nor the NOWPayments login are set, so a payment could never be confirmed';
  return '';
}

function ready() { return !blockedReason(); }

/* ------------------------------ the transport ---------------------------- */

function request(method, url, body, headers) {
  const target = new URL(url);
  const payload = body === undefined || body === null ? null : Buffer.from(JSON.stringify(body));
  const driver = target.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = driver.request({
      protocol: target.protocol,
      host: target.hostname,
      port: target.port || (target.protocol === 'http:' ? 80 : 443),
      path: `${target.pathname}${target.search}`,
      method,
      headers: Object.assign({ accept: 'application/json' },
        payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
        headers || {}),
      timeout: TIMEOUT
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : {}; } catch (_) { parsed = null; }
        if (parsed === null) return reject(new Error(`NOWPayments answered with something that is not JSON (HTTP ${res.statusCode})`));
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('NOWPayments did not answer in time')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function keyHeaders() {
  return { 'x-api-key': cleanKey(settings().apiKey) };
}

function errorText(res) {
  const body = res.body || {};
  const said = body.message || body.code || `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403 || /INVALID_API_KEY/i.test(String(body.code || ''))) {
    return `${said} — کلید API را در پنل NOWPayments (Settings ← API keys) بسازید یا دوباره کپی کنید.`;
  }
  return String(said);
}

/* -------------------------------- the money ------------------------------ */

function commission() {
  const c = Number(settings().commission);
  return Number.isFinite(c) && c > 0 ? Math.min(100, c) : 0;
}

/** What the buyer pays, in the shop's own money, with the commission on. */
function chargeOf(price) {
  const p = Number(price);
  const c = commission();
  if (!c || !Number.isFinite(p)) return p;
  return Math.round(p * (1 + c / 100));
}

/** The same, in dollars to the cent: what the invoice is made out for. */
function usdFor(price) {
  const rate = Number(settings().rate);
  const n = Math.round((chargeOf(price) / rate) * 100) / 100;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function orderRef(order) {
  return `nexv-${String(order.id).replace(/[^A-Za-z0-9_.:-]/g, '-')}`.slice(0, 64);
}

function startPayload(order) {
  return `paid-${orderRef(order)}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
}

function returnFor(g, order) {
  const base = String(g.returnUrl || '');
  if (!order || !order.id || !/^https:\/\/t\.me\//i.test(base)) return base;
  return `${base.split('?')[0]}?start=${startPayload(order)}`;
}

/* ------------------------------- the calls ------------------------------- */

/** An invoice: NOWPayments' own page, where the buyer is shown the address and the amount. */
async function createLink(order) {
  const g = settings();
  const blocked = blockedReason();
  if (blocked) throw new Error(blocked);
  const usd = usdFor(order.price);
  if (!usd) throw new Error('that order has no price to charge');
  order.payAmount = String(usd);

  const body = {
    price_amount: usd,
    price_currency: 'usd',
    order_id: orderRef(order),
    order_description: String(order.planName || 'NexV').slice(0, 200)
  };
  if (g.payCurrency) body.pay_currency = String(g.payCurrency).toLowerCase();
  if (g.ipnUrl && g.ipnSecret) body.ipn_callback_url = g.ipnUrl;
  const back = returnFor(g, order);
  if (back) { body.success_url = back; body.cancel_url = back; }

  const res = await request('POST', `${base()}/invoice`, body, keyHeaders());
  if (res.status >= 400 || !res.body.id) {
    g.lastError = res.status >= 400 ? errorText(res) : 'NOWPayments did not return an invoice';
    db.saveNow();
    throw new Error(g.lastError);
  }
  g.lastError = '';
  g.lastOkAt = Date.now();
  db.saveNow();
  return {
    token: String(res.body.id),
    url: String(res.body.invoice_url || ''),
    botUrl: '',
    payable: `${usd} USD`,
    usd,
    expiresAt: '',
    amount: String(usd),
    ref: body.order_id
  };
}

let jwt = { token: '', at: 0 };

/** A login token, for the one call that needs it. Kept for four minutes; it lasts five. */
async function login() {
  const g = settings();
  if (jwt.token && Date.now() - jwt.at < 4 * 60 * 1000) return jwt.token;
  const res = await request('POST', `${base()}/auth`, { email: g.email, password: g.password });
  if (res.status >= 400 || !res.body.token) throw new Error(`NOWPayments login failed: ${errorText(res)}`);
  jwt = { token: String(res.body.token), at: Date.now() };
  return jwt.token;
}

/** The payments made under this order's invoice, as far as the panel can learn them. */
async function paymentIds(order) {
  const g = settings();
  const ids = new Set((order.npPayments || []).map(String));
  if (g.email && g.password && order.payToken) {
    try {
      const token = await login();
      const res = await request('GET',
        `${base()}/payment/?invoiceId=${encodeURIComponent(order.payToken)}&limit=10&page=0`,
        undefined, Object.assign({ authorization: `Bearer ${token}` }, keyHeaders()));
      if (res.status < 400) {
        for (const p of [].concat(res.body.data || [])) if (p && p.payment_id) ids.add(String(p.payment_id));
      } else if (res.status === 401) {
        jwt = { token: '', at: 0 };
      }
    } catch (_) { /* the callback may still have told us */ }
  }
  return [...ids].slice(-5);
}

/** The only answer an order may be delivered on: NOWPayments' own record of the payment. */
async function verify(order) {
  const blocked = blockedReason();
  if (blocked) throw new Error(blocked);
  if (!order.payToken) throw new Error('that order has no invoice to confirm');

  const ids = await paymentIds(order);
  if (!ids.length) return { ok: true, paid: false, state: 'waiting' };

  let last = { ok: true, paid: false, state: 'waiting' };
  for (const id of ids) {
    const res = await request('GET', `${base()}/payment/${encodeURIComponent(id)}`, undefined, keyHeaders());
    if (res.status >= 400) { last = { ok: false, paid: false, reason: errorText(res) }; continue; }
    const p = res.body || {};
    if (String(p.order_id || '') !== orderRef(order)) { last = { ok: false, paid: false, reason: 'NOWPayments answered about a different order' }; continue; }
    if (p.invoice_id && String(p.invoice_id) !== String(order.payToken)) { last = { ok: false, paid: false, reason: 'that payment belongs to another invoice' }; continue; }
    const state = String(p.payment_status || '').toLowerCase();
    if (!PAID.includes(state)) {
      last = state === 'partially_paid'
        ? { ok: true, paid: false, state, reason: `only ${p.actually_paid} of ${p.pay_amount} ${String(p.pay_currency || '').toUpperCase()} was paid` }
        : { ok: true, paid: false, state };
      continue;
    }
    const wanted = Number(order.payAmount);
    const billed = Number(p.price_amount);
    if (String(p.price_currency || 'usd').toLowerCase() !== 'usd'
      || (Number.isFinite(wanted) && Number.isFinite(billed) && billed + 0.01 < wanted)) {
      last = { ok: false, paid: false, reason: `the payment was for ${p.price_amount} ${p.price_currency}, not ${order.payAmount} USD` };
      continue;
    }
    return { ok: true, paid: true, state, amount: billed, raw: p };
  }
  return last;
}

async function look(order) {
  try {
    const out = await verify(order);
    return { state: out.state || '' };
  } catch (_) { return { state: '' }; }
}

function payUrlOf(link) { return link.url; }

/* ------------------------------- the callback ---------------------------- */

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.keys(value).sort().reduce((out, key) => { out[key] = sortKeys(value[key]); return out; }, {});
}

/**
 * Is this callback really from NOWPayments?
 *
 * Their signature is HMAC-SHA512, with the IPN secret, over the JSON of the
 * body with its keys sorted - so it is the parsed body that is re-encoded
 * here, which is what their own examples do. Compared in constant time.
 */
function checkSignature(payload, header, secret) {
  if (!secret) return { ok: false, reason: 'no IPN secret has been set' };
  const given = String(header || '').trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(given)) return { ok: false, reason: 'the signature header is missing or malformed' };
  const mine = crypto.createHmac('sha512', String(secret).trim())
    .update(JSON.stringify(sortKeys(payload)))
    .digest('hex');
  const a = Buffer.from(mine, 'utf8');
  const b = Buffer.from(given, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'the signature does not match' };
  return { ok: true };
}

module.exports = {
  blank, settings, ready, blockedReason, canConfirm,
  createLink, verify, look, payUrlOf,
  commission, chargeOf, usdFor, orderRef, startPayload, checkSignature, sortKeys,
  _reset() { jwt = { token: '', at: 0 }; }
};
