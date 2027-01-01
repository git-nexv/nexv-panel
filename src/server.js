'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const QRCode = require('qrcode');

const db = require('./db');
const auth = require('./auth');
const resellers = require('./reseller');
const xray = require('./xray');
const links = require('./links');
const membership = require('./membership');
const system = require('./system');
const api = require('./routes/api');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

/* ------------------------- the payment gateway's word -------------------- */
/**
 * The signed result of an online payment, straight from the gateway.
 *
 * It sits here, above everything: before the JSON parser, because the
 * signature is over the bytes exactly as they arrived and re-encoding the
 * parsed object would change a space or a key order and fail every time;
 * before the secret web path, because a gateway is given one address and
 * cannot be asked to guess a path the panel invented for itself; and before
 * the session check, because the gateway has no session - the signature is
 * what proves who it is, and nothing is believed without one.
 *
 * It answers 200 to anything it has already handled or cannot act on, and
 * only refuses an unsigned one, so a gateway is never left retrying a message
 * the panel has in fact dealt with.
 */
app.post('/pay/webhook', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
  try {
    const out = await require('./routes/api').payWebhook(req);
    res.status(out.status).json(out.body);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* NOWPayments' signed callback, beside the other gateway's and for the same reasons */
app.post('/pay/nowpayments', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
  try {
    const out = await require('./routes/api').nowpayWebhook(req);
    res.status(out.status).json(out.body);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * Where a buyer lands when the return address is this server's website.
 *
 * Nothing is decided here - the gateway's own verify is what delivers an
 * order, and it has usually already run by the time anybody reads this. It
 * exists so the last thing a person sees after paying is not a 404, which is
 * what a return address pointing at the panel used to give them.
 */
app.get('/pay/done', (req, res) => {
  const b = (db.data.bot || {});
  const bot = require('./telegram').status();
  const back = bot && bot.username ? `https://t.me/${bot.username}` : '';
  res.status(200).type('html').send(`<!doctype html>
<html lang="fa" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(b.brand || 'NexV')}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px;
         color:#f4f6fa; font:16px/1.7 Tahoma,"Segoe UI","Noto Naskh Arabic","Noto Sans Arabic",sans-serif;
         background:
           radial-gradient(900px 520px at 12% -8%, rgba(214,186,164,.28), transparent 58%),
           radial-gradient(820px 480px at 100% 0%, rgba(186,198,224,.24), transparent 55%),
           #12141c; }
  .box { max-width:420px; width:100%; padding:32px 26px; text-align:center;
         background:linear-gradient(180deg, rgba(255,255,255,.16), transparent 42%), rgba(28,32,42,.86);
         border:1px solid rgba(255,255,255,.16); border-radius:22px;
         box-shadow:0 24px 60px -28px rgba(0,0,0,.75), inset 0 1px 0 rgba(255,255,255,.28);
         backdrop-filter:blur(18px); }
  .tick { font-size:40px; }
  h1 { margin:8px 0 0; font-size:22px; letter-spacing:-.02em; }
  a { display:inline-block; margin-top:18px; padding:11px 22px; border-radius:999px;
      background:linear-gradient(180deg, rgba(255,255,255,.28), transparent 48%), linear-gradient(145deg,#e6eaf3,#a7afbf);
      color:#12141c; text-decoration:none; font-weight:700;
      box-shadow:inset 0 1px 0 rgba(255,255,255,.5); }
  p { color:#c4c8d2; }
</style></head>
<body><div class="box">
  <div class="tick">✅</div>
  <h1>پرداخت شما ثبت شد</h1>
  <p>نتیجه را در همان ربات تلگرام می‌بینید. اگر کانفیگ هنوز نرسیده، چند لحظه صبر کنید — خودکار بررسی می‌شود.</p>
  ${back ? `<a href="${escapeHtml(back)}">بازگشت به ربات</a>` : ''}
</div></body></html>`);
});

/** The few characters that must not escape into that page. */
function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: false }));

/*
 * Remember what each address's software says it is.
 *
 * Kept in memory and bounded, and only ever written down for an address the
 * flood guard has caught - where it is the one piece of evidence that names
 * a device and an operating system version, because the sender completed a
 * real connection to send it.
 */
app.use((req, res, next) => {
  try {
    require('./evidence').noteWeb(require('./netfilter').clientIp(req), req.headers['user-agent'], req.path);
  } catch (_) { /* never in the way of a request */ }
  next();
});

/**
 * Compress buffered responses. The panel is mostly text - 74 KB of HTML, CSS
 * and JS uncompressed, under 20 KB gzipped - and it is usually reached over a
 * phone connection, where that difference is most of the load time.
 * Responses below a KB cost more in headers than they save.
 */
/*
 * Brotli where the browser takes it, gzip otherwise. Every browser made in the
 * last eight years asks for brotli over TLS, and on this panel's own files it
 * is a fifth smaller than gzip - twenty kilobytes off the first load, which on
 * a filtered mobile link is a second of staring at nothing.
 */
function squeeze(req) {
  const accepts = req.headers['accept-encoding'] || '';
  if (/\bbr\b/.test(accepts)) return 'br';
  if (/\bgzip\b/.test(accepts)) return 'gzip';
  return '';
}

function pack(buf, how, hard) {
  if (how === 'br') {
    return zlib.brotliCompressSync(buf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: hard ? 11 : 5,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length
      }
    });
  }
  return zlib.gzipSync(buf, { level: hard ? 9 : 6 });
}

app.use((req, res, next) => {
  const how = squeeze(req);
  if (!how) return next();
  const send = res.send.bind(res);
  res.send = (body) => {
    const buf = Buffer.isBuffer(body) ? body : (typeof body === 'string' ? Buffer.from(body) : null);
    if (!buf || buf.length < 1024 || res.getHeader('Content-Encoding')) return send(body);
    res.setHeader('Content-Encoding', how);
    res.setHeader('Vary', 'Accept-Encoding');
    return send(pack(buf, how, false));
  };
  next();
});

/* --- minimal cookie helper so we don't pull in cookie-parser --- */
app.use((req, res, next) => {
  res.cookie = (name, value, opts = {}) => {
    const parts = [`${name}=${encodeURIComponent(value)}`];
    if (opts.maxAge) parts.push(`Max-Age=${Math.floor(opts.maxAge / 1000)}`);
    parts.push(`Path=${opts.path || '/'}`);
    if (opts.httpOnly) parts.push('HttpOnly');
    if (opts.secure) parts.push('Secure');
    parts.push(`SameSite=${opts.sameSite || 'Lax'}`);
    const prev = res.getHeader('Set-Cookie');
    const list = prev ? [].concat(prev) : [];
    list.push(parts.join('; '));
    res.setHeader('Set-Cookie', list);
    return res;
  };
  res.clearCookie = (name, opts = {}) => res.cookie(name, '', Object.assign({}, opts, { maxAge: 0 }));
  next();
});

// a request that takes this long is the difference between "the panel is slow"
// and "the panel is broken"; without it a stall leaves no trace anywhere
app.use((req, res, next) => {
  const startedAt = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - startedAt;
    if (ms >= 1000) console.warn(`[http] slow ${req.method} ${req.path} -> ${res.statusCode} in ${ms}ms`);
  });
  next();
});

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

/* ------------------------------ subscription ---------------------------- */
/** The admin's alert for every subscription, or '' when it is off or empty. */
function subAlertText() {
  const a = db.settings.subAlert;
  return a && a.enable && a.text ? String(a.text) : '';
}

/** Public endpoint: clients fetch their config list here, no auth. */
function serveSubscription(req, res) {
  const configured = db.settings.subPath || '/sub/';
  const prefix = configured.endsWith('/') ? configured : `${configured}/`;
  if (!req.path.startsWith(prefix)) return res.status(404).send('not found');

  const subId = req.path.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(subId)) return res.status(404).send('not found');

  const list = links.subscriptionFor(subId);
  if (!list.length) return res.status(404).send('not found');

  /* this fetch is the config being added to an app, which is the first use a
     config sold "days start on first use" has been waiting for - so its date
     exists before the answer below is built, rather than a poll later */
  if (xray.startClockOnImport(subId)) db.save();

  const clients = db.data.clients.filter((c) => c.subId === subId);
  const totalGB = clients.reduce((a, c) => a + (c.totalGB || 0), 0);
  const expiry = clients.reduce((a, c) => Math.max(a, c.expiryTime || 0), 0);

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Profile-Update-Interval', '12');
  res.setHeader('Subscription-Userinfo',
    `upload=${clients.reduce((a, c) => a + (c.up || 0), 0)}; ` +
    `download=${clients.reduce((a, c) => a + (c.down || 0), 0)}; ` +
    `total=${totalGB * 1024 ** 3}; expire=${expiry ? Math.floor(expiry / 1000) : 0}`);
  /*
   * The name the client app files this subscription under. It was sent as bare
   * base64, which is not a form any client reads: the convention is plain text
   * or the string prefixed with "base64:", and without the prefix v2rayNG and
   * the rest either ignore the header or show the encoded gibberish. This is
   * why the subscription title never appeared on anybody's configs.
   */
  const title = db.settings.subTitle || 'NexV';
  res.setHeader('Profile-Title', `base64:${Buffer.from(title, 'utf8').toString('base64')}`);
  /*
   * The alert, for the apps that show one above a subscription (V2Box, Happ,
   * v2RayTun and others draw it as a highlighted line). Same form as the
   * title: "base64:" and the text, since a header cannot carry Persian as is.
   * An app that does not know the header ignores it.
   */
  const alert = subAlertText();
  if (alert) res.setHeader('Announce', `base64:${Buffer.from(alert, 'utf8').toString('base64')}`);

  const body = list.join('\n');
  // most clients expect the base64 form; ?plain=1 returns the raw links
  res.send(req.query.plain === '1' ? body : Buffer.from(body, 'utf8').toString('base64'));
}

/**
 * The same address, opened by a person.
 *
 * A VPN client asks for this URL with an Accept of any type and wants the
 * base64 list; a browser says text/html and gets the page instead. `?info=1`
 * and `?plain=1` force either side of that, so nothing is ever stuck with
 * the wrong one.
 */
function wantsPage(req) {
  if (req.query.info === '1') return true;
  if (req.query.plain === '1' || req.query.json === '1') return false;
  return String(req.headers.accept || '').includes('text/html');
}

/** Everything the page shows, for the small script inside it. */
async function subscriptionInfo(subId) {
  const d = db.data;
  const clients = d.clients.filter((c) => c.subId === subId);
  if (!clients.length) return null;

  const used = clients.reduce((a, c) => a + (c.up || 0) + (c.down || 0), 0);
  const totalGB = clients.reduce((a, c) => a + (c.totalGB || 0), 0);
  const expiry = clients.reduce((a, c) => Math.max(a, c.expiryTime || 0), 0);
  const url = require('./routes/api').subUrl(subId);

  const configs = [];
  for (const c of clients) {
    // a client on several inbounds has a config on each - the page lists them all
    for (const inb of membership.inboundsOf(c, d.inbounds)) {
      /* an inbound that is switched off is not offered: the apps are already
         not sent it, and a config on the page that cannot connect is only a
         way to waste somebody's time */
      if (inb.enable === false) continue;
      const link = links.buildLink(inb, c);
      if (!link) continue;
      configs.push({
        name: inb.remark || inb.protocol,
        protocol: inb.protocol,
        network: inb.network || 'tcp',
        security: inb.security || 'none',
        link,
        enabled: c.enable !== false && inb.enable !== false
      });
    }
  }

  // the codes come with the page, so it needs no QR library of its own; a
  // subscription with dozens of configs would be a heavy payload, hence the cap
  for (const config of configs.slice(0, 10)) {
    try {
      config.qr = await QRCode.toDataURL(config.link, { margin: 1, width: 420, errorCorrectionLevel: 'M' });
    } catch (_) { /* the link still copies */ }
  }

  let qr = '';
  try { qr = await QRCode.toDataURL(url, { margin: 1, width: 460, errorCorrectionLevel: 'M' }); } catch (_) { /* no QR then */ }

  return {
    title: db.settings.subTitle || 'NexV',
    alert: subAlertText(),
    name: clients[0].email,
    used,
    total: totalGB * 1024 ** 3,
    up: clients.reduce((a, c) => a + (c.up || 0), 0),
    down: clients.reduce((a, c) => a + (c.down || 0), 0),
    expiry,
    enabled: clients.some((c) => c.enable !== false),
    url,
    qr,
    configs
  };
}

/**
 * One entry point for both listeners: the panel's own port and the separate
 * subscription port serve the same three answers - the base64 list a client
 * app wants, the page a person wants, and the JSON behind that page.
 */
async function subscriptionRoute(req, res, next) {
  const prefix = db.settings.subPath || '/sub/';
  const full = prefix.endsWith('/') ? prefix : `${prefix}/`;
  if (!req.path.startsWith(full)) return next ? next() : res.status(404).send('not found');

  const subId = req.path.slice(full.length);
  const valid = /^[A-Za-z0-9_-]{4,64}$/.test(subId);
  if (valid && req.query.json === '1') {
    const info = await subscriptionInfo(subId);
    if (!info) return res.status(404).json({ error: 'not found' });
    return res.json(info);
  }
  if (valid && wantsPage(req)) return res.sendFile(path.join(WEB_DIR, 'sub.html'));
  return serveSubscription(req, res);
}

/* the bot's Mini App: public like the subscription pages, and for the same
   reason - a buyer must never be sent through the panel's secret path */
app.use('/miniapp', require('./miniapp').router);
/* the Iran end of a reverse tunnel fetches Rathole from here when GitHub is
   out of its reach; the token in the path is the tunnel's own */
app.get('/nexv-rathole/:token/:arch', async (req, res) => {
  try {
    const gz = await require('./rathole').download(req.params.token, req.params.arch);
    if (!gz) return res.status(404).send('not found');
    res.set('Content-Type', 'application/gzip');
    res.send(gz);
  } catch (err) { res.status(502).send(err.message); }
});
app.get(/.*/, subscriptionRoute);

/* ------------------------------- web path -------------------------------- */
/**
 * The panel lives under a secret, randomly generated prefix so it is not
 * discoverable by scanning the port. Requests outside it get a plain 404
 * rather than a redirect, which would leak that the panel is here.
 * Matched per request, so changing the path in settings applies immediately.
 */
function normalizeBasePath(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === '/') return '';
  return `/${raw.replace(/^\/+|\/+$/g, '')}`;
}

/*
 * Two kinds of front door.
 *
 * The leader's panel answers under its own secret path. Each reseller has a
 * path of their own, unguessable in the same way and never the leader's - what
 * comes through it is the same application, told by /api/me that it is a
 * reseller and to draw three pages instead of seven.
 */
app.use((req, res, next) => {
  const base = normalizeBasePath(db.settings.webBasePath);
  const [pathname, query] = req.url.split('?');

  /* a panel told to answer on one domain answers on that domain only: a
     request that arrives by IP, or by somebody else's name pointed at this
     box, is not served the panel at all */
  const only = String(db.settings.panelDomain || '').trim().toLowerCase();
  if (only) {
    const asked = String(req.headers.host || '').split(':')[0].toLowerCase();
    if (asked && asked !== only) return res.status(404).end();
  }

  const first = pathname.split('/')[1] || '';
  const reseller = first ? resellers.bySlug(first) : null;
  if (reseller) {
    if (reseller.enable === false) {
      return res.status(403).type('text/plain').send('This panel has been suspended.');
    }
    req.resellerSlug = reseller.slug;
    const prefix = `/${reseller.slug}`;
    if (pathname === prefix) {
      return res.redirect(302, `${prefix}/${query ? `?${query}` : ''}`);
    }
    req.url = req.url.slice(prefix.length);
    return next();
  }

  if (!base) return next();
  if (pathname === base) {
    return res.redirect(302, `${base}/${query ? `?${query}` : ''}`);
  }
  if (pathname.startsWith(`${base}/`)) {
    req.url = req.url.slice(base.length);
    return next();
  }
  return res.status(404).type('text/plain').send('404 Not Found');
});

/* --------------------------------- api ---------------------------------- */
app.use('/api', api);

/* ---------------------------- static frontend --------------------------- */
const WEB_DIR = path.join(__dirname, '..', 'web');

/**
 * Script and stylesheet are served from a gzipped in-memory copy: they are the
 * two largest files by far, they never change while the process runs, and
 * express.static streams from disk without compressing. Their URLs carry the
 * panel version, so they can be cached hard.
 */
const assetCache = new Map();
const ASSET_TYPES = { '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

function buildAsset(file) {
  const stat = fs.statSync(file);
  const raw = fs.readFileSync(file);
  /*
   * Only the quick gzip is made here, on the spot. Brotli at its best setting
   * takes two seconds on app.js on a fast machine and five to ten on a small
   * shared VPS - and done here it held the whole event loop for that long:
   * the sign-in request, the panel page and every other visitor waited behind
   * a compressor after each restart, which is "the panel hangs on sign-in".
   * The brotli copy is made on the thread pool instead and swapped in when it
   * is ready; until then brotli-capable browsers are sent the gzip.
   */
  const entry = { mtime: stat.mtimeMs, raw, gzip: zlib.gzipSync(raw, { level: 6 }), br: null };
  assetCache.set(file, entry);
  zlib.brotliCompress(raw, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length
    }
  }, (err, br) => {
    if (!err && assetCache.get(file) === entry) entry.br = br;
  });
  zlib.gzip(raw, { level: 9 }, (err, gz) => {
    if (!err && assetCache.get(file) === entry) entry.gzip = gz;
  });
  return entry;
}

/*
 * Squeeze the big files before anybody asks for them, so the first visitor
 * after a restart is already sent the small copies. Nothing here blocks: the
 * heavy work is on the thread pool (see buildAsset).
 */
function warmAssets() {
  const queue = ['app.js', 'i18n.js', 'i18n-core.js', 'style.css']
    .map((name) => path.join(WEB_DIR, name))
    .filter((file) => fs.existsSync(file));
  const next = () => {
    const file = queue.shift();
    if (!file) return;
    try {
      if (!assetCache.has(file)) buildAsset(file);
    } catch (_) { /* a missing file is served cold */ }
    setTimeout(next, 0).unref();
  };
  setTimeout(next, 0).unref();
}

app.get(/^\/[\w.-]+\.(js|css)$/, (req, res, next) => {
  const file = path.join(WEB_DIR, path.basename(req.path));
  let entry = assetCache.get(file);
  try {
    const stat = fs.statSync(file);
    if (!entry || entry.mtime !== stat.mtimeMs) entry = buildAsset(file);
  } catch (_) {
    return next();
  }

  res.setHeader('Content-Type', ASSET_TYPES[path.extname(file)]);
  res.setHeader('Vary', 'Accept-Encoding');
  // versioned URLs, so a long cache never serves a stale build
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  let how = squeeze(req);
  // the brotli copy may still be on the thread pool; gzip is always there
  if (how === 'br' && !entry.br) how = /\bgzip\b/.test(req.headers['accept-encoding'] || '') ? 'gzip' : '';
  if (how) {
    res.setHeader('Content-Encoding', how);
    return res.end(how === 'br' ? entry.br : entry.gzip);
  }
  return res.end(entry.raw);
});

/*
 * The fonts are the largest thing the panel sends - a hundred and thirty
 * kilobytes of them - and they have never changed. An hour's cache meant a
 * browser that came back the next morning fetched them all over again, which
 * on a filtered link is most of the wait before anything is readable. They
 * are content-addressed by name here: a different font is a different file.
 */
app.use('/fonts', express.static(path.join(WEB_DIR, 'fonts'), {
  index: false,
  immutable: true,
  maxAge: '365d'
}));

app.use(express.static(WEB_DIR, { index: false, maxAge: '1h' }));

/**
 * Pages are served with the panel's base path baked in.
 *
 * Without this the frontend has to guess its own prefix from the current URL,
 * and a single trailing slash makes every relative fetch resolve one level too
 * deep - where the catch-all would answer with index.html instead of JSON, so
 * the page waits forever on a request that can never succeed.
 */
const pageCache = new Map();
const ASSET_VERSION = require('../package.json').version;

function renderPage(file, base) {
  // the language is baked into the page, so a change to it must miss the cache
  const key = `${file}|${base}|${db.settings.lang || 'en'}`;
  const cached = pageCache.get(key);
  const stat = fs.statSync(path.join(WEB_DIR, file));
  if (cached && cached.mtime === stat.mtimeMs) return cached.html;

  const prefix = `${base}/`;
  const html = fs.readFileSync(path.join(WEB_DIR, file), 'utf8')
    // static assets are cached for an hour, so an update has to change the URL
    // or browsers keep running the previous panel against the new server
    .replace(/(href|src)="(app\.js|style\.css|i18n\.js|i18n-core\.js)"/g, `$1="$2?v=${ASSET_VERSION}"`)
    .replace(
      '</head>',
      `<base href="${prefix}">\n<script>window.__NEXV_BASE__=${JSON.stringify(prefix)};</script>\n</head>`
    )
    /* the language this panel is run in, so a browser that has never been here
       starts in it rather than in English */
    .replace('<html lang="en"', `<html lang="en" data-lang="${db.settings.lang === 'fa' ? 'fa' : 'en'}"`);
  pageCache.set(key, { mtime: stat.mtimeMs, html });
  return html;
}

async function sendPage(res, file, base, req) {
  res.setHeader('Cache-Control', 'no-store');
  let html = renderPage(file, base);

  /*
   * The panel's opening answers, baked into the page that asks for them.
   *
   * Even gathered into one call, /boot is still a round trip the page has to
   * make after it has loaded a script that it had to wait for the page to
   * arrive to know about. On a link with half a second each way that is a
   * second of blank screen for an answer the server already had in its hand
   * while it was writing the page. So it is written in. The browser still has
   * the /boot route to fall back on, and uses it on every later reload of the
   * shell.
   */
  if (file === 'index.html') {
    try {
      /*
       * It is a shortcut, and a shortcut is never allowed to become the long
       * way round. If gathering it takes more than a moment the page goes out
       * without it and the browser asks for /boot itself, exactly as it does
       * on a reload - a second of waiting is the most this can ever cost, and
       * the panel still opens if it costs that.
       *
       * This guard is here because the first version of it did hold the page:
       * the payload called the update check, which waited on a fetch to
       * GitHub that a filtered server can never complete, so signing in sat
       * there until the sign-in page gave up and said the panel had not
       * loaded. That particular call does not touch the network any more, and
       * this makes sure the next one that does cannot do the same damage.
       */
      const payload = await Promise.race([
        require('./routes/api').bootPayload(req),
        new Promise((resolve) => setTimeout(() => resolve(null), 1000))
      ]);
      if (payload) {
        html = html.replace('</head>',
          `<script>window.__NEXV_BOOT__=${JSON.stringify(payload).replace(/</g, '\\u003c')};</script>\n</head>`);
      }
    } catch (_) { /* the page still works; it will ask for itself */ }
  }
  /* the sign-in page of a panel whose owner has not made an account yet offers
     to make one; every other door gets the ordinary form */
  if (req && req.resellerSlug) {
    const mine = resellers.bySlug(req.resellerSlug);
    const needsAccount = mine && !mine.userId;
    html = html.replace('</head>',
      `<script>window.__NEXV_RESELLER__=${JSON.stringify({ slug: mine.slug, name: mine.name, register: !!needsAccount })};</script>\n</head>`);
  }
  res.type('html').send(html);
}

/** Whichever door this request came through. */
function baseFor(req) {
  return req.resellerSlug ? `/${req.resellerSlug}` : normalizeBasePath(db.settings.webBasePath);
}

app.get('/login', (req, res, next) => {
  const base = baseFor(req);
  const user = auth.currentUser(req);
  /* somebody signed in as the leader who opens a reseller's address is not
     signed in *there*, and the other way round: each door has its own panel */
  if (user && !mismatched(req, user)) return res.redirect(`${base}/`);
  sendPage(res, 'login.html', base, req).catch(next);
});

app.get('/', (req, res, next) => {
  const base = baseFor(req);
  const user = auth.currentUser(req);
  if (!user || mismatched(req, user)) return res.redirect(`${base}/login`);
  sendPage(res, 'index.html', base, req).catch(next);
});

/** Is this session for a different panel than the door it arrived at? */
function mismatched(req, user) {
  const mine = resellers.forUser(user);
  if (req.resellerSlug) return !mine || mine.slug !== req.resellerSlug;
  return !!mine;
}

// anything else under the base path is a genuine 404. Serving index.html here
// would hand HTML to fetches that expect JSON.
app.use((req, res) => res.status(404).type('text/plain').send('404 Not Found'));

app.use((err, req, res, next) => {
  console.error('[http]', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'internal error' });
});

/* ------------------------------ background ------------------------------ */
function startJobs() {
  /* the other servers this panel uses as exits: watched every two minutes,
     and the admin is told on Telegram when one stops answering */
  require('./nodes').watch((text) => require('./telegram').tellAdmin(text));

  // traffic accounting every 30s, limit enforcement right after
  setInterval(async () => {
    try {
      await xray.collectTraffic();
      await xray.enforceLimits();
    } catch (err) {
      console.error('[jobs] traffic:', err.message);
    }
  }, 30000).unref?.();

  /*
   * The server's own password, when the admin has asked for it to change
   * itself. Looked at every minute rather than set on a five-hour timer: a
   * long interval starts again from zero on every panel restart, so on a box
   * that restarts at all often it would never come round. The due time is
   * stored, so this does not care how often the panel stops.
   *
   * Every minute rather than every five because of the authenticator style,
   * where the password has to change as the window turns: whatever this
   * interval is, is how long the phone can be showing a code the server has
   * not caught up with. A tick that finds nothing due costs a comparison.
   */
  setInterval(async () => {
    try {
      const out = await require('./rootpw').rotateIfDue();
      if (out.rotated) console.log('[server] the login password was changed on schedule');
    } catch (err) {
      console.error('[server] could not change the login password:', err.message);
    }
    /* and the other servers' logins, each on its own schedule */
    try { await require('./nodes').rotateDue(); } catch (err) { console.error('[nodes] login change:', err.message); }
  }, 60000).unref?.();

  // keep a cached public IP for link building when no domain is set
  const refreshIP = async () => {
    try {
      const ip = await system.publicIP();
      if (ip && ip !== db.settings.serverIP) {
        db.settings.serverIP = ip;
        db.save();
      }
    } catch (_) { /* offline is fine */ }
  };
  refreshIP();
  setInterval(refreshIP, 6 * 60 * 60 * 1000).unref?.();
}

async function bootstrap() {
  const d = db.data;
  if (!d.users.length) {
    const username = process.env.NEXV_ADMIN_USER || 'admin';
    /* 24 characters from the system's own randomness. This was twelve, which
       is the password on something reachable from the whole internet with root
       behind it - and the one place it is printed is a console somebody is
       already looking at, so length costs nothing here */
    const password = process.env.NEXV_ADMIN_PASS || require('./rootpw').generate(24);
    await auth.createUser(username, password);
    console.log('==================================================');
    console.log(' NexV Panel first run — admin account created');
    console.log(` username: ${username}`);
    console.log(` password: ${password}`);
    console.log('==================================================');
  }
  if (!d.settings.webBasePath) {
    d.settings.webBasePath = `/${require('crypto').randomBytes(9).toString('base64url')}`;
    db.saveNow();
  }
  /*
   * Every reseller's clients on exactly the inbounds the leader picked for
   * that reseller. Kept in step whenever the leader changes the pick; done
   * here too so a panel updated from a build where resellers chose their own
   * inbounds per client catches up on its first start.
   */
  let resynced = 0;
  try { resynced = resellers.syncAllClients(); } catch (err) { console.error('[nexv] reseller inbounds:', err.message); }
  if (resynced) {
    db.saveNow();
    console.log(`[nexv] ${resynced} reseller client(s) put on their panel's inbounds`);
  }
  try { xray.writeConfig(); } catch (err) { console.error('[xray] cannot write config:', err.message); }
  /*
   * And bring it up if it is down. A fresh install used to leave the service
   * enabled but stopped, so the first thing anybody saw after installing was
   * a panel reporting "Xray down" that they had to start by hand. A running
   * service is never touched, so a panel restart does not cut anybody off.
   */
  xray.ensureRunning().then((result) => {
    // already running on the old config: have it read the new one
    if (result.already && resynced) xray.apply().catch(() => null);
    if (result.already) return;
    if (result.ok) console.log('[xray] started');
    else if (result.reason) console.log(`[xray] not started: ${result.reason}`);
  }).catch((err) => console.error('[xray] could not be started:', err.message));
  // a bot that was running before the restart starts polling again on its own
  try { require('./telegram').resume(); } catch (err) { console.error('[bot] could not resume:', err.message); }
  /* MTProto inbounds: their own units should have brought them back, and this
     covers the ones that did not - and moves an install made before MTProto
     was a protocol onto an inbound of its own */
  /* the flood guard goes back up before anything starts listening, and is
     watched from here on in case something else flushes nftables */
  require('./guard').resume()
    .then((r) => { if (r && r.running) console.log('[guard] flood protection is on'); else if (r && r.error) console.error('[guard]', r.error); })
    .catch((err) => console.error('[guard] could not start:', err.message));
  require('./guard').watch();
  require('./evidence').watch();

  /* reverse tunnels: the Rathole clients here, and anything the Iran servers
     missed while the panel was down */
  Promise.resolve(require('./rathole').resume())
    .catch((err) => console.error('[rathole] could not start the reverse tunnels:', err.message));
  require('./mtproto').resume()
    .then((r) => { if (r && r.started) console.log(`[mtproto] started ${r.started} Telegram proxy(s)`); })
    .catch((err) => console.error('[mtproto] could not start the Telegram proxies:', err.message));
  /*
   * Deadlines written by another panel, in seconds or as a negative duration.
   * Read as milliseconds a second-timestamp is a date in 1970, so the client
   * showed up as Expired with nothing on the page to explain why.
   */
  try {
    const fixed = require('./xray').repairClocks(require('./db'));
    if (fixed.seconds || fixed.durations) {
      console.log(`[panel] fixed ${fixed.seconds + fixed.durations} expiry date(s) in another `
        + "panel's format");
    }
  } catch (err) { console.error('[panel] could not check the expiry dates:', err.message); }
  /*
   * Configs the bot sold while they were coming out attached to no inbound at
   * all. They do not work and cannot be imported, so they are put back on the
   * inbound their plan names. Does nothing once there are none left.
   */
  require('./telegram').repairOrphanClients()
    .then((r) => { if (r && r.fixed) console.log(`[bot] put ${r.fixed} config(s) back on an inbound`); })
    .catch((err) => console.error('[bot] could not repair sold configs:', err.message));
  /* and configs sold with a length but no date, which therefore never expired */
  require('./telegram').dateUndatedClients()
    .then((r) => {
      if (r && r.dated) console.log(`[bot] gave ${r.dated} config(s) an expiry date`);
      if (r && r.rebuilt) {
        console.log(`[bot] ${r.rebuilt} config(s) had no time limit at all - their term was read `
          + 'back from the orders that sold them');
      }
      if (r && r.noted) {
        console.log(`[bot] ${r.noted} config(s) were sold with no time limit and their term has `
          + 'already run out - left running, see the log on the panel');
      }
    })
    .catch((err) => console.error('[bot] could not date sold configs:', err.message));
  /*
   * Every port the panel needs, opened once on the way up. Inbounds created
   * before the panel knew how to do this have been listening behind a closed
   * firewall ever since, and nothing on any page said so.
   */
  require('./firewall').sync(require('./db'))
    .then((r) => {
      if (!r || r.skipped) return;
      if (r.opened && r.opened.length) console.log(`[firewall] opened ${r.opened.join(', ')}`);
      for (const f of (r.failed || [])) console.warn(`[firewall] could not open ${f.port}: ${f.reason}`);
    })
    .catch((err) => console.error('[firewall] could not be checked:', err.message));

  // and from here on xray gets itself picked up when it falls over
  try { require('./watchdog').start(); } catch (err) { console.error('[watchdog] could not start:', err.message); }

  /* keep the "is there a newer panel" answer warm, so the header key lights up
     on its own rather than only when somebody clicks it */
  try { require('./version').watch(); } catch (err) { console.error('[version] could not start:', err.message); }

  /*
   * A config written before this panel knew to hand it over is still sitting
   * there 0600 and owned by root, which the service user cannot open - so it
   * is repaired on the way up rather than waiting for the next change to be
   * saved. On an install that was already correct this does nothing.
   */
  try { xray.handOverConfig(); } catch (err) { console.error('[xray] config permissions:', err.message); }

  // the access log is what tells the panel who is connected and from where
  try {
    await xray.ensureAccessLog();
    require('./online').start();
  } catch (err) { console.error('[online] could not start:', err.message); }
}

/**
 * TLS material for the panel's own listener.
 *
 * Falls back to the certificate configured for Xray inbounds, which is what a
 * Let's Encrypt run leaves behind, so a panel on a domain is served over HTTPS
 * without a second copy of the same paths. A missing or unreadable file is a
 * warning, never a failure to start: an unreachable panel is worse than one
 * served over plain HTTP.
 */
function tlsOptions() {
  const s = db.settings;
  const certFile = s.panelCertFile || s.certFile || '';
  const keyFile = s.panelKeyFile || s.keyFile || '';
  if (!certFile || !keyFile) return null;
  try {
    return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
  } catch (err) {
    console.warn(`[nexv] TLS disabled, cannot read certificate: ${err.message}`);
    return null;
  }
}

/*
 * Node lets go of an idle connection after five seconds. The dashboard asks for
 * its figures every eight, so every single poll arrived at a socket the server
 * had already closed and had to build a new one - a fresh TCP handshake, and a
 * TLS handshake on top of it, several times a minute for a payload of a few
 * hundred bytes. Worse, a request written just as the close is travelling the
 * other way is simply lost, and that is what "could not reach the server" was:
 * not the server being down, but the connection having been thrown away under
 * the panel's feet.
 *
 * So the idle window is made longer than any polling the panel does. The
 * headers timeout has to stay above it, or Node closes a connection it is in
 * the middle of reading a request on.
 */
const KEEP_ALIVE_MS = 75000;

function tuneTimeouts(server) {
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = KEEP_ALIVE_MS + 5000;
  return server;
}

function createServer(handler, tls) {
  return tuneTimeouts(tls
    ? require('https').createServer(tls, handler)
    : require('http').createServer(handler));
}

if (require.main === module) {
  bootstrap().then(() => {
    const port = Number(process.env.NEXV_PORT || db.settings.panelPort || 2087);
    /* the address the panel answers on. Empty means every address, which is
       the only sane default on a box you have just installed on; naming one
       is how you keep the panel off the public interface entirely. */
    const host = process.env.NEXV_HOST || db.settings.panelListen || '0.0.0.0';
    const tls = process.env.NEXV_NO_TLS ? null : tlsOptions();
    const scheme = tls ? 'https' : 'http';

    createServer(app, tls)
      .listen(port, host, () => {
        const base = normalizeBasePath(db.settings.webBasePath);
        console.log(`[nexv] panel listening on ${scheme}://${host}:${port}${base}/`);
        // printed every start: without the path the panel cannot be reached
        console.log(`[nexv] web path: ${base || '/'}`);
        if (!tls) console.log('[nexv] TLS is off - set a certificate in Settings, or run: nexv cert <domain>');
        // compress the big files now, so the first visitor does not wait for it
        warmAssets();
        startJobs();
      })
      .on('error', (err) => {
        // systemd restarts us every few seconds; without naming the cause the
        // journal fills with stack traces that say nothing about the port
        if (err.code === 'EADDRINUSE') {
          console.error(`[nexv] port ${port} is already in use by another process.`);
          console.error('[nexv] free it, or pick another port with: nexv port <number>');
        } else if (err.code === 'EACCES') {
          console.error(`[nexv] not allowed to bind port ${port}. Ports below 1024 need root.`);
        } else {
          console.error(`[nexv] cannot listen on port ${port}: ${err.message}`);
        }
        process.exit(1);
      });

    /*
     * Optional redirect from port 80, off unless the admin turns it on.
     *
     * With TLS on, a bookmarked http:// address hits a socket that only speaks
     * TLS and fails to connect, so a redirect is useful - but binding a port
     * nobody asked for is not something a panel should do on its own, and port
     * 80 is usually wanted by an inbound.
     */
    const inboundOn80 = db.data.inbounds.some((i) => i.enable !== false && Number(i.port) === 80);
    const wantsRedirect = db.settings.httpRedirect === true;
    if (wantsRedirect && inboundOn80) {
      console.log('[nexv] port 80 is used by an inbound; http redirect not started');
    }

    if (tls && port !== 80 && wantsRedirect && !inboundOn80) {
      tuneTimeouts(require('http')
        .createServer((req, res) => {
          const host = (req.headers.host || '').split(':')[0];
          const target = `https://${host}${port === 443 ? '' : `:${port}`}${req.url}`;
          res.writeHead(301, { Location: target });
          res.end();
        }))
        .listen(80, host, () => console.log(`[nexv] redirecting http://${host}:80 to the panel`))
        .on('error', (err) => console.warn(`[nexv] no http redirect on port 80: ${err.message}`));
    }

    // subscription links advertise their own port, so serve them there too
    const subPort = Number(db.settings.subPort || 0);
    if (subPort && subPort !== port) {
      const subApp = express();
      subApp.disable('x-powered-by');
      subApp.set('trust proxy', true);
      subApp.use('/miniapp', require('./miniapp').router);
      subApp.get(/.*/, subscriptionRoute);
      createServer(subApp, tls)
        .listen(subPort, host, () => console.log(`[nexv] subscriptions listening on ${scheme}://${host}:${subPort}`))
        .on('error', (err) => console.error(`[nexv] subscription port ${subPort} unavailable:`, err.message));
    }
  });
}

module.exports = app;
module.exports.normalizeBasePath = normalizeBasePath;
