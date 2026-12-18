'use strict';

/**
 * The Telegram Mini App: the bot's shop as a page inside Telegram.
 *
 * It is served on the same public address as the subscription pages - the
 * panel's own login lives behind a secret path, and a buyer opening a Mini App
 * must never be handed that path - at /miniapp. The page is the panel's own
 * stylesheet, so every look the panel has is a look the Mini App has, chosen
 * in the Bot page.
 *
 * Who is asking is never taken on the page's word. Telegram signs the
 * launch data with a key made from the bot's token; every call here checks
 * that signature and how fresh it is, and the account it names is the only one
 * that is ever read or acted for. Buying does not happen in the page at all:
 * a tap asks the bot to carry on in the chat, with its own payment screens.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const db = require('./db');

const WEB = path.join(__dirname, '..', 'web');
const router = express.Router();

const telegram = () => require('./telegram');

/** The address Telegram opens, or '' when it cannot be one (it must be https). */
function url() {
  const s = db.settings;
  if (!s.domain) return '';
  /* the subscription port when there is one, else the panel's own - both
     answer at /miniapp */
  const want = Number(s.subPort) || Number(s.panelPort) || 443;
  const port = want === 443 ? '' : `:${want}`;
  return `https://${s.domain}${port}/miniapp/`;
}

/** Is this launch data really Telegram's, for this bot, and recent? */
function verify(raw) {
  const token = telegram().bot().token;
  if (!token || !raw || typeof raw !== 'string' || raw.length > 4096) return null;
  const params = new URLSearchParams(raw);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const calc = crypto.createHmac('sha256', secret).update(check).digest('hex');
  const a = Buffer.from(calc);
  const b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const age = Date.now() / 1000 - Number(params.get('auth_date'));
  if (!(age > -300 && age < 86400)) return null;
  try {
    const user = JSON.parse(params.get('user'));
    return user && Number.isInteger(user.id) ? user : null;
  } catch (_) { return null; }
}

/* ------------------------------- the files ------------------------------- */

const cache = new Map();
function asset(file) {
  const full = path.join(WEB, file);
  const stat = fs.statSync(full);
  const held = cache.get(full);
  if (held && held.mtime === stat.mtimeMs) return held;
  const raw = fs.readFileSync(full);
  const entry = { mtime: stat.mtimeMs, raw, gzip: zlib.gzipSync(raw, { level: 9 }) };
  cache.set(full, entry);
  return entry;
}

function sendFile(req, res, file, type, age) {
  let entry;
  try { entry = asset(file); } catch (_) { return res.status(404).type('text/plain').send('not found'); }
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', `public, max-age=${age}`);
  res.setHeader('Vary', 'Accept-Encoding');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '') && type !== 'font/woff2') {
    res.setHeader('Content-Encoding', 'gzip');
    return res.end(entry.gzip);
  }
  return res.end(entry.raw);
}

const VERSION = require('../package.json').version;

router.get('/style.css', (req, res) => sendFile(req, res, 'style.css', 'text/css; charset=utf-8', 3600));
router.get('/mini.css', (req, res) => sendFile(req, res, 'miniapp.css', 'text/css; charset=utf-8', 3600));
router.get('/app.js', (req, res) => sendFile(req, res, 'miniapp.js', 'application/javascript; charset=utf-8', 3600));
/**
 * The panel's dock lens - the drop of liquid that follows a finger - cut out
 * of the panel's own script, so the Mini App's bar is the same code and moves
 * the same way, and cannot drift from the panel's as that one is improved.
 */
let lensHeld = null;
function lensCode() {
  const file = path.join(WEB, 'app.js');
  const stat = fs.statSync(file);
  if (lensHeld && lensHeld.mtime === stat.mtimeMs) return lensHeld.entry;
  const text = fs.readFileSync(file, 'utf8');
  const a = text.indexOf('\nfunction liquidLens(');
  const b = a < 0 ? -1 : text.indexOf('\n}\n', a);
  let entry = null;
  if (a >= 0 && b >= 0) {
    const raw = Buffer.from(`/* the panel's own dock lens, cut from app.js */\nwindow.__nexvLens = (function () {${text.slice(a, b + 3)}\nreturn liquidLens;\n})();\n`);
    entry = { raw, gzip: zlib.gzipSync(raw, { level: 9 }) };
  }
  lensHeld = { mtime: stat.mtimeMs, entry };
  return entry;
}

router.get('/lens.js', (req, res) => {
  let entry = null;
  try { entry = lensCode(); } catch (_) { /* below */ }
  // without it the page still works - the bar just does not drag
  if (!entry) return res.type('application/javascript').send('/* the lens could not be read */');
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('Vary', 'Accept-Encoding');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.setHeader('Content-Encoding', 'gzip'); return res.end(entry.gzip); }
  return res.end(entry.raw);
});

router.get('/fonts/:name', (req, res) => {
  if (!['figtree.woff2', 'vazirmatn.woff2'].includes(req.params.name)) return res.status(404).end();
  return sendFile(req, res, `fonts/${req.params.name}`, 'font/woff2', 31536000);
});

/**
 * The page. The settings that decide its look are written into it, so the
 * first paint is already in the chosen skin and there is no flash of another.
 */
router.get(['/', ''], (req, res) => {
  const m = telegram().miniSettings();
  const b = telegram().bot();
  let html;
  try { html = fs.readFileSync(path.join(WEB, 'miniapp.html'), 'utf8'); } catch (_) { return res.status(404).end(); }
  const boot = {
    enable: m.enable, skin: m.skin, theme: m.theme, glass: m.glass,
    brand: m.title || b.brand || 'NexV', version: VERSION
  };
  /* the settings go in first, so the page's own first script can read them */
  html = html.replace(/(href|src)="(\/miniapp\/(?:style\.css|mini\.css|app\.js|lens\.js))"/g, `$1="$2?v=${VERSION}"`)
    .replace('<head>', `<head>\n<script>window.__MINI__=${JSON.stringify(boot).replace(/</g, '\\u003c')};</script>`);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  /* Telegram Web frames this page from its own address, which the panel's
     blanket SAMEORIGIN would refuse; the policy below replaces it, and says
     exactly who may */
  res.removeHeader('X-Frame-Options');
  // inside Telegram's own frame, and in the panel's preview; nowhere else
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.send(html);
});

/* --------------------------------- the API -------------------------------- */

const hits = new Map();
function limited(req) {
  const key = req.ip || 'x';
  const now = Date.now();
  const rec = hits.get(key) || { n: 0, at: now };
  if (now - rec.at > 60000) { rec.n = 0; rec.at = now; }
  rec.n += 1;
  hits.set(key, rec);
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.at > 60000) hits.delete(k);
  return rec.n > 240;
}

/*
 * In this order, and for a reason: the cheap checks come first and the body is
 * only read - up to three megabytes, for a receipt picture - once the caller
 * has proved who they are, so an unsigned request costs nothing to refuse.
 */
router.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (limited(req)) return res.status(429).json({ error: 'کمی بعد دوباره امتحان کنید.' });
  if (!telegram().miniSettings().enable) return res.status(403).json({ error: 'این بخش فعلاً غیرفعال است.' });
  const user = verify(req.headers['x-tg-init']);
  if (!user) return res.status(401).json({ error: 'برای دیدن این صفحه، آن را از داخل ربات باز کنید.' });
  req.tgUser = user;
  return next();
}, express.json({ limit: '3.5mb' }));

const answer = (fn) => async (req, res) => {
  try {
    res.json(await fn(req.body || {}, req.tgUser));
  } catch (err) {
    console.error('[miniapp]', err.message);
    res.status(500).json({ ok: false, error: 'انجام نشد، دوباره امتحان کنید.' });
  }
};

router.post('/api/me', (req, res) => {
  try {
    res.json(Object.assign({ user: { name: req.tgUser.first_name || req.tgUser.username || '' } }, telegram().miniView(req.tgUser.id)));
  } catch (err) {
    res.status(500).json({ error: 'خطا در دریافت اطلاعات' });
  }
});

/* the whole shop, as calls: nothing here sends the buyer back to the chat */
router.post('/api/quote', answer((b) => telegram().miniQuote(b.gb)));
router.post('/api/order', answer((b, u) => telegram().miniOrder(u, b)));
router.post('/api/pay', answer((b, u) => telegram().miniPay(u, String(b.orderId || ''), String(b.method || ''))));
router.post('/api/receipt', answer((b, u) => telegram().miniReceipt(u, String(b.orderId || ''), b)));
router.post('/api/status', answer((b, u) => telegram().miniStatus(u, String(b.orderId || ''))));
router.post('/api/cancel', answer((b, u) => telegram().miniCancel(u, String(b.orderId || ''))));
router.post('/api/reward', answer((b, u) => telegram().miniReward(u)));
router.post('/api/claim', answer((b, u) => telegram().miniRewardClaim(u)));
router.post('/api/config', answer((b, u) => telegram().miniConfig(u, String(b.id || ''), String(b.op || ''), String(b.name || ''))));
router.post('/api/support', answer((b, u) => telegram().miniSupport(u, b.text)));
router.post('/api/panel', answer((b, u) => telegram().miniPanel(u, b)));
router.post('/api/trial', answer((b, u) => telegram().miniTrial(u, String(b.name || ''))));

module.exports = { router, url, verify };
