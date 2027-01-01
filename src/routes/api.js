'use strict';
const crypto = require('crypto');
const fs = require('fs');
const express = require('express');
const QRCode = require('qrcode');

const peers = require('../peer-config');
const ssKeys = require('../ss-keys');
const db = require('../db');
const auth = require('../auth');
const xray = require('../xray');
const sharedport = require('../sharedport');
const links = require('../links');
const transfer = require('../transfer');
const version = require('../version');
const netfilter = require('../netfilter');
const update = require('../update');
const telegram = require('../telegram');
const online = require('../online');
const sitekind = require('../sitekind');
const parselink = require('../parselink');
const resellers = require('../reseller');
const probe = require('../probe');
const tunnel = require('../tunnel');
const rathole = require('../rathole');
const exitEngines = require('../exit-engines');
const botai = require('../botai');
const system = require('../system');
const membership = require('../membership');
const firewall = require('../firewall');
const backup = require('../backup');
const { prepareRestore, replaceHost } = require('../restore-address');
const paygate = require('../paygate');
const nowpay = require('../nowpay');
const chainpay = require('../chainpay');
const payapi = require('../payapi');
const rootpw = require('../rootpw');
const sshlogin = require('../sshlogin');
const mtproto = require('../mtproto');
const guard = require('../guard');
const leftovers = require('../leftovers');
const lighten = require('../lighten');

const router = express.Router();

/*
 * Express 4 does not catch a rejected promise from an async handler: the
 * request simply hangs and the browser waits forever. A failing disk write
 * used to look like "the panel ignored me", so every handler is wrapped and
 * every failure is answered.
 */
for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
  const original = router[method].bind(router);
  router[method] = (path, ...handlers) => original(path, ...handlers.map((handler) => (
    handler.length >= 4 ? handler : (req, res, next) => {
      try { return Promise.resolve(handler(req, res, next)).catch(next); } catch (err) { return next(err); }
    }
  )));
}

function bad(res, message, code = 400) { return res.status(code).json({ error: message }); }
function randomPass(bytes = 16) { return crypto.randomBytes(bytes).toString('base64url'); }

/** Shadowsocks-2022 needs a standard-base64 PSK whose length matches the cipher. */
function ssKey(method) {
  return crypto.randomBytes(ssKeys.keySize(method)).toString('base64');
}
function isSS2022(method) { return String(method || '').startsWith('2022-'); }

function logEvent(type, message) {
  const d = db.data;
  d.logs.unshift({ at: Date.now(), type, message });
  if (d.logs.length > 500) d.logs.length = 500;
  db.save();
}

/* ------------------------------- auth ---------------------------------- */

router.post('/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return bad(res, 'username and password are required');
  const ip = netfilter.clientIp(req);
  const result = await auth.login(username, password, ip, auth.deviceOf(req));
  if (!result) {
    logEvent('auth', `failed login for "${username}" from ${ip}`);
    return bad(res, 'invalid credentials', 401);
  }
  res.cookie(auth.COOKIE, result.token, auth.cookieOptions(req));
  const mine = resellers.forUser(result.user);
  if (mine) {
    mine.lastLoginAt = Date.now();
    db.saveNow();
  }
  logEvent('auth', `login: ${result.user.username} from ${ip}`);
  res.json({ ok: true, user: { username: result.user.username, role: result.user.role } });
});

/**
 * A reseller making their own account, once.
 *
 * The leader hands over an address and nothing else; whoever opens it first
 * chooses the username and password. The address is the secret, so this works
 * exactly once per panel - after that the form is a sign-in like any other.
 */
router.post('/register', async (req, res) => {
  const { slug, username, password } = req.body || {};
  const reseller = resellers.bySlug(slug);
  if (!reseller || reseller.enable === false) return bad(res, 'this address is not open', 404);
  if (reseller.userId) return bad(res, 'this panel already has an account - sign in instead');

  const name = String(username || '').trim();
  if (name.length < 3) return bad(res, 'pick a username of at least three characters');
  if (String(password || '').length < 8) return bad(res, 'pick a password of at least eight characters');
  if (db.data.users.some((u) => u.username === name)) return bad(res, 'that username is taken');

  const user = await auth.createUser(name, String(password), 'reseller');
  user.resellerId = reseller.id;
  reseller.userId = user.id;
  db.saveNow();

  const ip = netfilter.clientIp(req);
  const result = await auth.login(name, String(password), ip, auth.deviceOf(req));
  if (result) res.cookie(auth.COOKIE, result.token, auth.cookieOptions(req));
  logEvent('admin', `"${reseller.name}" opened their panel and made an account`);
  res.json({ ok: true, user: { username: name, role: 'reseller' } });
});

router.post('/logout', (req, res) => {
  auth.logout(req);
  res.clearCookie(auth.COOKIE, { path: '/' });
  res.json({ ok: true });
});

function meView(req) {
  const user = auth.currentUser(req);
  if (!user) return null;

  /* a reseller's panel is drawn from this: what they may see, what they may
     spend, and what they have already sold */
  const mine = resellers.forUser(user);
  if (mine) {
    const view = resellers.summary(mine);
    return {
      username: user.username,
      role: 'reseller',
      reseller: {
        name: view.name,
        balance: view.balance,
        spent: view.spent,
        pricePerGB: view.pricePerGB,
        clients: view.clients,
        active: view.active,
        soldGB: view.soldGB,
        usedBytes: view.usedBytes,
        enable: view.enable,
        allowUnlimited: view.allowUnlimited,
        unlimitedBalance: view.unlimitedBalance,
        hasBot: view.hasBot,
        ledger: (mine.ledger || []).slice(0, 20)
      }
    };
  }
  return { username: user.username, role: user.role || 'admin' };
}

router.get('/me', (req, res) => {
  const me = meView(req);
  if (!me) return bad(res, 'unauthorized', 401);
  res.json(me);
});

/** Unauthenticated liveness probe, used by the nexv CLI to report panel state. */
router.get('/health', (req, res) => res.json({
  ok: true,
  uptime: Math.floor(process.uptime()),
  version: require('../../package.json').version
}));

// everything below requires a session
router.use(auth.requireAuth);

/*
 * What a reseller may touch.
 *
 * Deny by default, and list what is allowed rather than what is not: a route
 * added next month is then closed to them until somebody decides otherwise,
 * which is the way round that fails safely. Their own clients, their own bot,
 * their own wallet, and nothing that belongs to the server itself - no
 * inbounds, no outbounds, no routing, no settings, no backup, no Xray
 * controls, and not the pages showing which sites another person visited.
 */
const RESELLER_ALLOWS = [
  [/^\/me$/, ['GET']],
  [/^\/logout$/, ['POST']],
  [/^\/account$/, ['POST']],
  [/^\/status$/, ['GET']],
  [/^\/protocols$/, ['GET']],
  /* the list is filtered to the ones the leader gave them, with their own
     clients' counts - which is how they choose between them for a client */
  [/^\/inbounds$/, ['GET']],
  [/^\/clients$/, ['GET', 'POST']],
  [/^\/clients\/[^/]+$/, ['PUT', 'DELETE']],
  [/^\/clients\/[^/]+\/(toggle|reset-traffic|forget-ips)$/, ['POST']],
  /* their own client's addresses: seeing who is connected and freeing a seat
     is part of running the account, and owns() still gates the client itself */
  [/^\/clients\/[^/]+\/ips$/, ['GET']],
  [/^\/clients\/[^/]+\/ips\/[^/]+$/, ['DELETE']],
  [/^\/clients\/[^/]+\/(qrcode|sub)$/, ['GET']],
  [/^\/wallet\/redeem$/, ['POST']],
  [/^\/reseller\/bot$/, ['GET', 'PUT']]
];

router.use((req, res, next) => {
  req.reseller = resellers.forUser(req.user);
  if (!req.reseller) return next();
  if (req.reseller.enable === false) {
    return bad(res, 'this panel has been suspended - talk to whoever sold it to you', 403);
  }
  const path = req.path.replace(/\/+$/, '') || '/';
  const allowed = RESELLER_ALLOWS.some(([re, methods]) => re.test(path) && methods.includes(req.method));
  if (!allowed) return bad(res, 'not available on this panel', 403);
  next();
});

router.post('/account', async (req, res) => {
  const { username, password, currentPassword } = req.body || {};
  const bcrypt = require('bcryptjs');
  if (!currentPassword || !(await bcrypt.compare(String(currentPassword), req.user.password))) {
    return bad(res, 'current password is incorrect', 403);
  }
  try {
    if (username && username !== req.user.username) {
      if (db.data.users.some((u) => u.username === username)) return bad(res, 'username already taken');
      req.user.username = String(username).trim();
      db.saveNow();
    }
    if (password) await auth.setPassword(req.user.id, password);
  } catch (err) {
    // an unwritable data directory is the usual cause, and silence looked like
    // the panel ignoring the change
    return bad(res, `could not save the account: ${err.message}`, 500);
  }
  logEvent('auth', `account updated for ${req.user.username}`);
  res.json({ ok: true });
});


/* ------------------------------- the bot -------------------------------- */

/** The bot's own settings, without handing the token back out in full. */
/*
 * A number as somebody typed it, whatever digits their keyboard produces.
 *
 * Persian and Arabic-Indic digits, and a thousands comma, all read as NaN and
 * were quietly stored as zero - so a price set on a Persian keyboard was saved
 * as nothing. Normalised here as well as in the page, so it holds for anything
 * that talks to this API.
 */
function num(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback === undefined ? 0 : fallback;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : (fallback === undefined ? 0 : fallback);
  const text = String(raw)
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[^\d.-]/g, '');
  const n = Number(text);
  return Number.isFinite(n) ? n : (fallback === undefined ? 0 : fallback);
}

/**
 * The payment settings as the panel may see them.
 *
 * The API key and the webhook key never come back out. A key that is shown
 * once is a key the admin can copy out of a browser tab, a screenshot or a
 * support chat, and neither of these two is ever needed again once it is in.
 */
/**
 * The field names the admin corrected by hand.
 *
 * Reading a gateway's description cannot be perfect - two providers can
 * describe the same thing in words with nothing in common - so every mapping
 * is editable. Only the names are: the addresses and the method come from the
 * imported file and a request body cannot move them, or an admin account
 * would be a way to point the shop's money at somebody else's server.
 */
function applyMapping(profile, mapping) {
  const text = (value, fallback) => {
    const out = String(value === undefined || value === null ? '' : value).trim().slice(0, 60);
    return out || fallback || '';
  };
  if (mapping.create && profile.create) {
    for (const key of ['amount', 'orderId', 'callback', 'webhook', 'description']) {
      if (mapping.create[key] !== undefined) {
        profile.create.send[key] = text(mapping.create[key], '');
      }
    }
    for (const key of ['token', 'payUrl', 'botPayUrl', 'payable', 'expiresAt']) {
      if (mapping.create[key] !== undefined) {
        profile.create.receive[key] = text(mapping.create[key], '');
      }
    }
  }
  if (mapping.verify && profile.verify) {
    for (const key of ['status', 'orderId', 'amount', 'paidAmount']) {
      if (mapping.verify[key] !== undefined) profile.verify.receive[key] = text(mapping.verify[key], '');
    }
    if (Array.isArray(mapping.verify.paidValues)) {
      const values = mapping.verify.paidValues.map((v) => text(v, '')).filter(Boolean);
      if (values.length) profile.verify.paidValues = values;
    }
  }
  if (mapping.webhook && profile.webhook) {
    for (const key of ['signatureHeader', 'orderField', 'statusField', 'amountField']) {
      if (mapping.webhook[key] !== undefined) profile.webhook[key] = text(mapping.webhook[key], '');
    }
  }
}

function payView(b) {
  const pay = Object.assign({}, telegram.defaults().pay, b.pay || {});
  const g = Object.assign(paygate.blank(), pay.gateway || {});
  pay.gateway = {
    enable: !!g.enable,
    label: g.label || '',
    openIn: g.openIn === 'telegram' ? 'telegram' : 'page',
    callbackUrl: g.callbackUrl || '',
    webhookUrl: g.webhookUrl || '',
    multiplier: Number(g.multiplier) || 10,
    commission: Number(g.commission) || 0,
    hasKey: !!g.apiKey,
    keyHint: g.apiKey ? `${String(g.apiKey).slice(0, 8)}…${String(g.apiKey).slice(-4)}` : '',
    /* how long the stored key is, so a paste that lost its tail - the usual
       reason a gateway says the key is invalid - can be spotted against what
       the gateway's own panel shows, without the key itself ever coming back */
    keyLength: String(g.apiKey || '').length,
    hasWebhookSecret: !!g.webhookSecret,
    webhookReady: !!g.webhookReady,
    webhookNote: g.webhookNote || '',
    lastError: g.lastError || '',
    lastOkAt: Number(g.lastOkAt) || 0,
    profile: g.profile ? summariseProfile(g.profile) : null,
    // the one line that says whether a buyer would actually be offered this
    blockedBy: paygate.blockedReason()
  };
  const n = Object.assign(nowpay.blank(), pay.nowpay || {});
  /* the three secrets never come back: only whether each is there */
  pay.nowpay = {
    enable: !!n.enable,
    label: n.label || '',
    rate: Number(n.rate) || 0,
    commission: Number(n.commission) || 0,
    payCurrency: n.payCurrency || '',
    sandbox: !!n.sandbox,
    returnUrl: n.returnUrl || '',
    ipnUrl: n.ipnUrl || '',
    email: n.email || '',
    hasKey: !!n.apiKey,
    keyHint: n.apiKey ? `${String(n.apiKey).slice(0, 4)}…${String(n.apiKey).slice(-4)}` : '',
    hasIpnSecret: !!n.ipnSecret,
    hasPassword: !!n.password,
    lastError: n.lastError || '',
    lastOkAt: Number(n.lastOkAt) || 0,
    suggestedIpnUrl: suggestedNowpayIpn(),
    suggestedReturnUrl: suggestedCallback(),
    blockedBy: nowpay.blockedReason()
  };
  const c = Object.assign(chainpay.blank(), pay.chain || {});
  /* the scanner's own bookkeeping stays on the server; the admin sees what
     it last said and the transfers it could not put a name to */
  pay.chain = {
    enable: !!c.enable,
    label: c.label || '',
    address: c.address || '',
    rate: Number(c.rate) || 0,
    commission: Number(c.commission) || 0,
    rpcs: [].concat(c.rpcs || []),
    confirmations: Number(c.confirmations) || 0,
    windowMinutes: Number(c.windowMinutes) || 60,
    note: c.note || '',
    lastError: c.lastError || '',
    lastOkAt: Number(c.lastOkAt) || 0,
    unmatched: [].concat(c.unmatched || []).slice(-10).reverse(),
    defaultRpcs: chainpay.DEFAULT_RPCS,
    blockedBy: chainpay.blockedReason()
  };
  return pay;
}

/** The imported description, in the shape the Payment tab draws and edits. */
function summariseProfile(p) {
  return {
    title: p.title || '',
    version: p.version || '',
    baseUrl: p.baseUrl || '',
    servers: p.servers || [],
    importedAt: p.importedAt || 0,
    problems: p.problems || [],
    auth: p.auth || {},
    webhook: p.webhook || {},
    create: p.create || null,
    verify: p.verify || null,
    status: p.status || null
  };
}

function botView() {
  /* the per-plan discount moved onto the plan; carry any old one across
     before the page is drawn, so the box under the plan is not empty while
     the discount is still being applied from the old map */
  try { telegram.migratePlanDiscounts(); } catch (_) { /* nothing to carry */ }
  const b = telegram.bot();
  return {
    enabled: !!b.enabled,
    hasToken: !!b.token,
    tokenHint: b.token ? `${b.token.slice(0, 8)}…${b.token.slice(-4)}` : '',
    adminId: b.adminId || '',
    adminLinked: !!b.adminChatId,
    /* the last time a message to the admin really failed, so the page can say
       it out loud instead of leaving a support inbox quietly going nowhere */
    adminError: telegram.status().adminError || '',
    audience: telegram.audienceCounts(),
    brand: b.brand || 'NexV',
    currency: b.currency || 'Toman',
    screens: b.screens || [],
    // the catalogue the panel edits; one-off custom purchases are not part of it
    plans: (b.plans || []).filter((p) => !p.custom),
    pricePerGB: Number(b.pricePerGB) || 0,
    trial: b.trial || telegram.defaults().trial,
    trialsTaken: telegram.trialsTaken(),
    offer: Object.assign({ enable: false, percent: 0, plans: {}, custom: true, customPercent: 0, label: '' }, b.offer || {}),
    reward: Object.assign({}, telegram.defaults().reward, b.reward || {}, {
      /* the ledgers live in the same object and are not settings - the page
         gets the figures it needs through `rewardStats` instead */
      people: undefined, codes: undefined
    }),
    rewardStats: telegram.rewardStats(),
    custom: Object.assign({}, telegram.defaults().custom, b.custom || {},
      { terms: telegram.customTerms() }),
    adminSale: Object.assign(telegram.adminSaleSettings(), {
      /* what the plans may be opened on: the inbounds that take clients */
      inbounds: (db.data.inbounds || []).filter((i) => xray.CLIENT_PROTOCOLS.includes(i.protocol)).map((i) => ({ id: i.id, label: `${i.remark || i.tag} · ${i.protocol}:${i.port}` }))
    }),
    miniapp: Object.assign(telegram.miniSettings(), {
      /* where Telegram will open it, and why it cannot be opened when it cannot */
      url: require('../miniapp').url(),
      problem: !db.settings.domain ? 'A Mini App needs a domain with a certificate (https) - set one in Settings.' : ''
    }),
    startOnFirstUse: b.startOnFirstUse === true,
    buttonStyle: b.buttonStyle === undefined ? 'success' : b.buttonStyle,
    viaOutbound: b.viaOutbound || '',
    /* what the bot's own traffic may be sent through: the server itself, or
       any outbound that is switched on */
    outbounds: [{ tag: '', label: 'The server itself (direct)' }].concat(
      (db.data.outbounds || [])
        .filter((o) => o.enable !== false && o.tag)
        .map((o) => ({ tag: o.tag, label: `${o.tag} \u00b7 ${o.protocol}` }))
    ),
    access: b.access || telegram.defaults().access,
    backup: telegram.backupStatus(),
    orders: (b.orders || []).slice(0, 60),
    pay: payView(b),
    payWays: telegram.payWays(),
    channel: telegram.channel(),
    /* the keys the last message went out with, so the Message tab can offer
       them back rather than make the admin type the same three again */
    lastKeys: telegram.lastKeys(),
    /* hand over on receipt, or wait for approve - and the code that skips
       the wait for one order */
    delivery: telegram.deliverySettings(),
    ai: {
      hasKey: !!(b.ai && b.ai.apiKey),
      provider: (b.ai && b.ai.provider) || 'anthropic',
      model: (b.ai && b.ai.model) || '',
      baseUrl: (b.ai && b.ai.baseUrl) || ''
    },
    providers: Object.entries(botai.PROVIDERS).map(([value, meta]) => ({
      value, label: meta.label, model: meta.model, needsUrl: !!meta.needsUrl
    })),
    status: telegram.status()
  };
}

router.get('/bot', (req, res) => res.json(botView()));

/**
 * Can the bot reach the admin at all? Asked on demand from the Bot page,
 * because the answer is a round trip to Telegram and the page is opened far
 * more often than the admin id is changed.
 */
router.get('/bot/admin-check', async (req, res) => {
  try {
    res.json(await telegram.checkAdmin());
  } catch (err) {
    res.json({ ok: false, why: err.message });
  }
});

router.put('/bot', async (req, res) => {
  const b = telegram.bot();
  const body = req.body || {};
  /* a wallet address that is not one is refused before anything is changed */
  const chainWant = body.pay && body.pay.chain && body.pay.chain.address;
  if (chainWant && !chainpay.validAddress(String(chainWant).trim())) return bad(res, 'آدرس کیف پول BSC باید با 0x شروع شود و ۴۲ کاراکتر باشد.');
  const wasVia = String(b.viaOutbound || '');
  // an empty token field means "leave the one you have"
  if (typeof body.token === 'string' && body.token.trim()) b.token = body.token.trim();
  if (body.token === null) b.token = '';
  if (body.adminId !== undefined) b.adminId = String(body.adminId).trim();
  if (body.brand !== undefined) b.brand = String(body.brand).slice(0, 40);
  if (body.currency !== undefined) b.currency = String(body.currency).slice(0, 16);
  if (body.viaOutbound !== undefined) {
    /*
     * Only a tag that is really there. A rule pointing at an outbound that has
     * since been deleted makes Xray refuse the whole config, which would take
     * every client offline over a bot setting.
     */
    const want = String(body.viaOutbound || '').trim();
    const real = want === 'direct' || (db.data.outbounds || [])
      .some((o) => o.tag === want && o.enable !== false);
    if (want && !real) return bad(res, `there is no outbound called "${want}"`);
    b.viaOutbound = want;
  }
  if (body.buttonStyle !== undefined) {
    // Telegram's own three, or nothing at all for the app's own colours
    const want = String(body.buttonStyle);
    b.buttonStyle = ['success', 'primary', 'danger', 'neutral'].includes(want) ? want : '';
  }
  if (Array.isArray(body.screens)) b.screens = botai.sanitise({ screens: body.screens });
  if (body.delivery && typeof body.delivery === 'object') {
    const code = String(body.delivery.code || '').trim();
    /* no spaces inside it: the code is recognised as "code, space, name",
       so a code with a space in it could never be told apart from a name */
    if (/\s/.test(code)) return bad(res, 'the instant-delivery code cannot contain a space');
    b.delivery = { instant: body.delivery.instant !== false, code: code.slice(0, 16) };
  }
  if (Array.isArray(body.plans)) {
    /*
     * A custom-volume purchase invents a plan for one buyer and live orders
     * point at it by id, so it is not in the list the panel edits - and
     * replacing the list wholesale would delete it out from under an order
     * that has not been approved yet. Those are carried across untouched.
     */
    const oneOffs = (b.plans || []).filter((p) => p.custom);
    b.plans = body.plans.filter((p) => !p.custom).map((p) => ({
      id: p.id || db.id(),
      name: String(p.name || 'Plan').slice(0, 40),
      gb: num(p.gb),
      days: num(p.days, 30) || 30,
      price: String(p.price || '0').slice(0, 20),
      /* The plan's own discount, beside its own price. Nothing rewrites the
         price: this is applied wherever money is shown or taken, so clearing
         the box puts the plan back to full price with nothing to undo. */
      discount: Math.min(95, Math.max(0, Math.round(num(p.discount)))),
      /* and the colour of its key in the bot. Telegram takes exactly these
         three and refuses the rest, so anything else means the app's own. */
      style: ['success', 'primary', 'danger', 'neutral'].includes(String(p.style)) ? String(p.style) : '',
      /* no inboundId: a sale goes out on every inbound that is switched on */
      enable: p.enable !== false
    })).concat(oneOffs);
  }

  if (body.pricePerGB !== undefined) b.pricePerGB = Math.max(0, num(body.pricePerGB));
  if (body.trial && typeof body.trial === 'object') {
    /*
     * Written over the block that is already there, not in place of it.
     *
     * The record of who has already had a trial lives in this same object,
     * beside the settings - and replacing the object wholesale threw it away.
     * So pressing Save on the Bot page, even without changing anything about
     * the trial, handed every person who had ever taken one the right to take
     * another. The ledger is the whole point of the feature: a trial is a
     * hundred megabytes for a day, so the config itself is gone within hours
     * and the record is all that is left to go on.
     */
    b.trial = Object.assign({}, b.trial, {
      enable: body.trial.enable !== false,
      mb: Math.max(1, num(body.trial.mb, 100)),
      days: Math.max(1, num(body.trial.days, 1)),
      oncePerUser: body.trial.oncePerUser !== false
    });
  }
  if (body.reward && typeof body.reward === 'object') {
    /*
     * Written over what is there, like the trial, and for the same reason:
     * everybody's invite code and everybody's count live in this object. A
     * save that replaced it would wipe every link already handed out and
     * every arrival they have earned.
     */
    b.reward = Object.assign({}, b.reward, {
      enable: !!body.reward.enable,
      need: Math.max(1, Math.min(1000, num(body.reward.need, 5))),
      planId: String(body.reward.planId || ''),
      label: String(body.reward.label || '').slice(0, 40) || '🎁 اشتراک رایگان',
      text: String(body.reward.text || '').slice(0, 400)
    });
  }
  if (body.offer && typeof body.offer === 'object') {
    const perPlan = {};
    if (body.offer.plans && typeof body.offer.plans === 'object') {
      for (const [id, value] of Object.entries(body.offer.plans)) {
        const pc = Math.round(num(value));
        /* zero is "no discount on this one", which is said by leaving it out
           rather than by storing a row that means nothing */
        if (pc > 0) perPlan[String(id)] = Math.min(95, pc);
      }
    }
    b.offer = {
      enable: !!body.offer.enable,
      percent: Math.min(95, Math.max(0, Math.round(num(body.offer.percent)))),
      plans: perPlan,
      custom: body.offer.custom !== false,
      /* the per-gigabyte figure, set on the Manual plan tab */
      customPercent: Math.min(95, Math.max(0, Math.round(num(body.offer.customPercent)))),
      label: String(body.offer.label || '').slice(0, 80)
    };
  }
  if (body.custom && typeof body.custom === 'object') {
    b.custom = {
      enable: !!body.custom.enable,
      minGB: Math.max(1, num(body.custom.minGB, 1)),
      maxGB: Math.max(0, num(body.custom.maxGB)),
      days: Math.max(1, num(body.custom.days, 30)),
      inboundId: body.custom.inboundId || '',
      /* how long it may be bought for, and what each length adds on top of
         the volume. Anything unreadable falls back to what the panel ships. */
      terms: Array.isArray(body.custom.terms) && body.custom.terms.length
        ? body.custom.terms
          .map((t) => ({
            months: Math.max(1, Math.round(num(t.months))),
            enable: t.enable !== false,
            extra: Math.max(0, Math.round(num(t.extra))),
            percent: Math.min(1000, Math.max(0, Math.round(num(t.percent) * 100) / 100))
          }))
          .filter((t) => t.months > 0)
          .sort((a, c) => a.months - c.months)
        : telegram.defaults().custom.terms
    };
  }
  let miniChanged = false;
  if (body.miniapp && typeof body.miniapp === 'object') {
    const w = body.miniapp;
    const cur = telegram.miniSettings();
    const next = {
      enable: w.enable !== undefined ? !!w.enable : cur.enable,
      inline: w.inline !== undefined ? !!w.inline : cur.inline,
      title: w.title !== undefined ? String(w.title).replace(/[\u0000-\u001f<>]/g, '').slice(0, 40) : cur.title,
      welcome: w.welcome !== undefined ? String(w.welcome).replace(/[\u0000-\u001f<>]/g, ' ').slice(0, 240) : cur.welcome,
      button: w.button !== undefined ? String(w.button).replace(/[\u0000-\u001f<>]/g, '').slice(0, 24) : cur.button,
      skin: telegram.MINI_SKINS.includes(w.skin) ? w.skin : cur.skin,
      theme: ['auto', 'dark', 'light'].includes(w.theme) ? w.theme : cur.theme,
      glass: ['clear', 'frosted', 'matte'].includes(w.glass) ? w.glass : cur.glass,
      plans: w.plans !== undefined ? !!w.plans : cur.plans,
      trial: w.trial !== undefined ? !!w.trial : cur.trial
    };
    miniChanged = JSON.stringify(next) !== JSON.stringify(cur);
    b.miniapp = next;
  }
  if (body.adminSale && typeof body.adminSale === 'object') {
    const w = body.adminSale;
    const cur = telegram.adminSaleSettings();
    const live = new Set((db.data.inbounds || []).map((i) => i.id));
    const plans = Array.isArray(w.plans)
      ? w.plans.slice(0, 30).map((p) => ({
        id: String(p.id || '').slice(0, 64) || db.id(),
        name: String(p.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60),
        price: String(p.price == null ? '' : p.price).replace(/[^\d.]/g, '').slice(0, 14),
        balance: Math.max(0, num(p.balance)),
        pricePerGB: Math.max(0, num(p.pricePerGB)),
        allowUnlimited: p.allowUnlimited === true,
        unlimitedBalance: p.unlimitedBalance === true,
        inboundIds: Array.isArray(p.inboundIds) ? p.inboundIds.map(String).filter((id) => live.has(id)) : [],
        manual: p.manual === true,
        gbPrice: Math.max(0, num(p.gbPrice)),
        enable: p.enable !== false
      })).filter((p) => p.name)
      : cur.plans;
    b.adminSale = {
      enable: w.enable !== undefined ? !!w.enable : cur.enable,
      inBot: w.inBot !== undefined ? !!w.inBot : cur.inBot,
      inMini: w.inMini !== undefined ? !!w.inMini : cur.inMini,
      label: w.label !== undefined ? String(w.label).replace(/[\u0000-\u001f<>]/g, '').slice(0, 30) || cur.label : cur.label,
      text: w.text !== undefined ? String(w.text).replace(/[\u0000-\u001f<>]/g, ' ').slice(0, 400) : cur.text,
      charge: w.charge !== undefined ? w.charge === true : cur.charge,
      chargePerGB: w.chargePerGB !== undefined ? Math.max(0, num(w.chargePerGB)) : cur.chargePerGB,
      minGB: w.minGB !== undefined ? Math.max(1, Math.floor(num(w.minGB)) || 1) : cur.minGB,
      maxGB: w.maxGB !== undefined ? Math.max(0, Math.floor(num(w.maxGB))) : cur.maxGB,
      plans
    };
  }
  if (body.startOnFirstUse !== undefined) b.startOnFirstUse = body.startOnFirstUse === true;
  if (body.access && typeof body.access === 'object') {
    b.access = { chooseName: body.access.chooseName !== false };
  }
  if (body.pay && typeof body.pay === 'object') {
    const pay = b.pay || telegram.defaults().pay;
    if (body.pay.card) {
      pay.card = {
        enable: body.pay.card.enable !== false,
        number: String(body.pay.card.number || '').slice(0, 40),
        holder: String(body.pay.card.holder || '').slice(0, 60),
        note: String(body.pay.card.note || '').slice(0, 300)
      };
    }
    if (body.pay.crypto) {
      pay.crypto = {
        enable: body.pay.crypto.enable !== false,
        note: String(body.pay.crypto.note || '').slice(0, 300),
        wallets: (Array.isArray(body.pay.crypto.wallets) ? body.pay.crypto.wallets : [])
          .map((w) => ({
            asset: String(w.asset || 'USDT').slice(0, 20),
            network: String(w.network || '').slice(0, 30),
            address: String(w.address || '').slice(0, 120)
          }))
          .filter((w) => w.address)
      };
    }
    if (body.pay.gateway && typeof body.pay.gateway === 'object') {
      const want = body.pay.gateway;
      const g = Object.assign(paygate.blank(), pay.gateway || {});
      if (want.enable !== undefined) g.enable = !!want.enable;
      if (want.label !== undefined) g.label = String(want.label).slice(0, 40);
      if (want.openIn !== undefined) g.openIn = want.openIn === 'telegram' ? 'telegram' : 'page';
      // an empty key field means "keep the one you have"; null means forget it
      if (typeof want.apiKey === 'string' && want.apiKey.trim()) g.apiKey = want.apiKey.trim();
      if (want.apiKey === null) g.apiKey = '';
      if (want.callbackUrl !== undefined) g.callbackUrl = String(want.callbackUrl).trim().slice(0, 2000);
      if (want.webhookUrl !== undefined) g.webhookUrl = String(want.webhookUrl).trim().slice(0, 2000);
      if (want.commission !== undefined) {
        /* a percentage added to what the buyer pays: 0 is none, and more than
           a hundred is certainly a typo */
        g.commission = Math.min(100, Math.max(0, num(want.commission)));
      }
      if (want.multiplier !== undefined) {
        /* the Toman-to-Rial factor. Zero or a negative would bill nothing or
           less than nothing, so the field simply refuses them. */
        const m = num(want.multiplier);
        if (m > 0) g.multiplier = m;
      }
      /* the mapping the admin corrected by hand, if they did: only the parts
         of the profile that name fields, never the whole object - a profile
         replaced from the request body would be a profile anyone with the
         panel could point at a server of their own */
      if (want.mapping && typeof want.mapping === 'object' && g.profile) {
        applyMapping(g.profile, want.mapping);
      }
      pay.gateway = g;
    }
    if (body.pay.nowpay && typeof body.pay.nowpay === 'object') {
      const want = body.pay.nowpay;
      const n = Object.assign(nowpay.blank(), pay.nowpay || {});
      if (want.enable !== undefined) n.enable = !!want.enable;
      if (want.label !== undefined) n.label = String(want.label).slice(0, 40);
      if (want.sandbox !== undefined) n.sandbox = !!want.sandbox;
      if (want.payCurrency !== undefined) n.payCurrency = String(want.payCurrency).trim().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20);
      if (want.returnUrl !== undefined) n.returnUrl = String(want.returnUrl).trim().slice(0, 2000);
      if (want.ipnUrl !== undefined) n.ipnUrl = String(want.ipnUrl).trim().slice(0, 2000);
      if (want.email !== undefined) n.email = String(want.email).trim().slice(0, 200);
      if (want.rate !== undefined) { const r = num(want.rate); if (r >= 0) n.rate = r; }
      if (want.commission !== undefined) n.commission = Math.min(100, Math.max(0, num(want.commission)));
      /* the secrets: an empty field keeps what is stored, null forgets it */
      for (const key of ['apiKey', 'ipnSecret', 'password']) {
        if (typeof want[key] === 'string' && want[key].trim()) n[key] = want[key].trim().slice(0, 500);
        if (want[key] === null) n[key] = '';
      }
      if (n.enable && !n.ipnUrl && n.ipnSecret) n.ipnUrl = suggestedNowpayIpn();
      if (n.enable && !n.returnUrl) n.returnUrl = suggestedCallback();
      pay.nowpay = n;
    }
    if (body.pay.chain && typeof body.pay.chain === 'object') {
      const want = body.pay.chain;
      const c = Object.assign(chainpay.blank(), pay.chain || {});
      if (want.enable !== undefined) c.enable = !!want.enable;
      if (want.label !== undefined) c.label = String(want.label).slice(0, 40);
      if (want.address !== undefined) {
        const a = String(want.address).trim();
        /* another wallet starts its own reading from now */
        if (a.toLowerCase() !== String(c.address || '').toLowerCase()) c.cursor = 0;
        c.address = a;
      }
      if (want.rate !== undefined) { const r = num(want.rate); if (r >= 0) c.rate = r; }
      if (want.commission !== undefined) c.commission = Math.min(100, Math.max(0, num(want.commission)));
      if (want.confirmations !== undefined) c.confirmations = Math.min(50, Math.max(0, Math.floor(num(want.confirmations))));
      if (want.windowMinutes !== undefined) c.windowMinutes = Math.min(1440, Math.max(10, Math.floor(num(want.windowMinutes)) || 60));
      if (want.note !== undefined) c.note = String(want.note).slice(0, 300);
      if (want.rpcs !== undefined) {
        const list = [].concat(want.rpcs || []).map((u) => String(u || '').trim()).filter((u) => /^https?:\/\/\S+$/i.test(u)).slice(0, 8);
        c.rpcs = list.length ? list : chainpay.DEFAULT_RPCS.slice();
      }
      pay.chain = c;
    }
    b.pay = pay;
  }
  if (body.channel && typeof body.channel === 'object') {
    const c = telegram.channel();
    if (body.channel.enable !== undefined) c.enable = !!body.channel.enable;
    if (body.channel.id !== undefined) c.id = String(body.channel.id).trim().slice(0, 80);
    if (body.channel.link !== undefined) c.link = String(body.channel.link).trim().slice(0, 200);
    if (body.channel.text !== undefined) c.text = String(body.channel.text).slice(0, 1000);
  }
  if (body.backup && typeof body.backup === 'object') {
    const bk = telegram.backupSettings();
    if (body.backup.enable !== undefined) bk.enable = !!body.backup.enable;
    if (body.backup.onChange !== undefined) {
      const want = !!body.backup.onChange;
      /* switching it on starts from where things stand now, so turning it on
         does not immediately send one for everything that came before */
      if (want && !bk.onChange) { bk.changeFp = ''; bk.changedAt = 0; }
      bk.onChange = want;
    }
    if (body.backup.tzOffset !== undefined) {
      // -720..+840 covers every real zone, and nothing else is a zone
      const off = num(body.backup.tzOffset);
      if (off >= -720 && off <= 840) bk.tzOffset = off;
    }
    if (Array.isArray(body.backup.times)) {
      /* keep only what is actually a time of day - a row left blank in the
         panel is a row the admin has not filled in yet, not an error */
      const seen = new Set();
      bk.times = body.backup.times
        .map((t) => String(t).trim())
        .filter((t) => telegram.minutesOf(t) >= 0)
        .map((t) => {
          const m = telegram.minutesOf(t);
          return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        })
        .filter((t) => !seen.has(t) && seen.add(t))
        .sort()
        .slice(0, 12);
    }
  }
  if (body.ai && typeof body.ai === 'object') {
    b.ai = b.ai || {};
    if (typeof body.ai.apiKey === 'string' && body.ai.apiKey.trim()) b.ai.apiKey = body.ai.apiKey.trim();
    if (body.ai.apiKey === null) b.ai.apiKey = '';
    if (body.ai.provider !== undefined && botai.PROVIDERS[body.ai.provider]) b.ai.provider = body.ai.provider;
    if (body.ai.model !== undefined) b.ai.model = String(body.ai.model).slice(0, 60);
    if (body.ai.baseUrl !== undefined) b.ai.baseUrl = String(body.ai.baseUrl).slice(0, 200);
  }
  db.saveNow();
  /*
   * The door the bot speaks through lives in Xray's config, so changing which
   * outbound it takes - or taking it back to direct - means rewriting that
   * config and reloading. Done after the save, and never allowed to fail the
   * save: a box with no Xray on it can still set up its bot.
   */
  if (body.viaOutbound !== undefined && String(body.viaOutbound || '') !== wasVia) {
    try { await xray.apply(); } catch (_) { /* reported by the Xray page */ }
    if (telegram.status().running) {
      try { await telegram.stop(); await telegram.start(); } catch (_) { /* its own page says why */ }
    }
  }
  logEvent('bot', 'bot settings saved');
  /* whatever the bot was holding from before this change goes, so the next
     tap in Telegram is built from what was just saved */
  try { await telegram.refresh({ light: true }); } catch (_) { /* never fails a save */ }
  /* the menu button follows the switch: a look change needs nothing from
     Telegram (the page reads it fresh), but on/off, the address and the label
     do. What Telegram said goes back with the page, so a refusal is not silent. */
  let mini = null;
  if (miniChanged && telegram.status().running) {
    mini = await telegram.syncMiniApp();
    logEvent('bot', `Mini App ${telegram.miniSettings().enable ? 'switched on' : 'switched off'}${mini.ok ? '' : ` - Telegram said: ${mini.why}`}`);
  }
  res.json(Object.assign(botView(), mini ? { miniSync: mini } : {}));
});

/**
 * Send a backup through the bot right now.
 *
 * The same file the schedule sends, so the admin can prove the whole path
 * works - token, admin chat, upload - without waiting until three in the
 * morning to find out it does not.
 */
router.post('/bot/backup/send', async (req, res) => {
  try {
    const out = await telegram.sendBackup('دستی از پنل');
    logEvent('bot', 'a backup was sent to the admin chat');
    res.json(Object.assign({ ok: true }, out, { backup: telegram.backupStatus() }));
  } catch (err) { bad(res, err.message); }
});

/* ---------------------------- payment gateway ---------------------------- */

/**
 * Import a gateway's own API description.
 *
 * This is the point of the whole thing: the admin hands over the provider's
 * OpenAPI file and the panel works out from it where to send a payment, how
 * to sign the request and what every field is called. A new file replaces the
 * old mapping; the key, the return address and the switch are kept, because
 * re-importing a newer edition of the same gateway's document should not log
 * the shop out of it.
 */
router.post('/bot/gateway/import', (req, res) => {
  const body = req.body || {};
  let doc = body.spec;
  if (typeof doc === 'string') {
    try { doc = JSON.parse(doc); } catch (_) { return bad(res, 'that text is not valid JSON'); }
  }
  if (!doc || typeof doc !== 'object') return bad(res, 'send the API description as JSON');

  let profile;
  try {
    profile = payapi.parse(doc, { baseUrl: body.baseUrl });
  } catch (err) {
    return bad(res, err.message);
  }

  const g = paygate.settings();
  g.profile = profile;
  g.lastError = '';
  /* the return address, when the file leaves us able to guess a sane one and
     the admin has not set one yet - they can always change it */
  if (!g.callbackUrl) g.callbackUrl = suggestedCallback();
  if (!g.webhookUrl) g.webhookUrl = suggestedWebhook();
  db.saveNow();

  logEvent('bot', `imported the ${profile.title} payment description`);
  res.json({
    ok: true,
    profile: summariseProfile(profile),
    usable: payapi.usable(profile),
    blockedBy: paygate.blockedReason(),
    pay: payView(telegram.bot())
  });
});

/** Where the buyer comes back to, as far as this panel can tell. */
function suggestedCallback() {
  const s = db.settings;
  const bot = telegram.status();
  /* a Telegram shop's buyer belongs back in the bot, not on a web page - and
     the bare link is right, because which order they are coming back from is
     appended to it per payment */
  if (bot && bot.username) return `https://t.me/${bot.username}`;
  return s.domain ? `https://${s.domain}/pay/done` : '';
}

function suggestedNowpayIpn() {
  const s = db.settings;
  return s.domain ? `https://${s.domain}/pay/nowpayments` : '';
}

function suggestedWebhook() {
  const s = db.settings;
  return s.domain ? `https://${s.domain}/pay/webhook` : '';
}

/**
 * A key for the signed webhook, shown once.
 *
 * Generated here rather than taken from the admin so it is long and random;
 * they paste it into the gateway's own panel. It is never shown again - what
 * comes back afterwards only says whether one exists.
 */
router.post('/bot/gateway/secret', (req, res) => {
  const g = paygate.settings();
  const given = String((req.body || {}).secret || '').trim();

  /*
   * The gateway's key, pasted - or one made here when the gateway lets you
   * choose it.
   *
   * It generated one unconditionally before, which is wrong for any gateway
   * that makes its own: we would have been checking signatures against a key
   * nobody else had, and - worse - the panel then started handing the gateway
   * a webhook address it had no key for, which made it refuse every payment
   * outright. Pasting is the normal path now; generating is the exception.
   */
  if (given) {
    if (given.length < 16) return bad(res, 'that key looks too short to be the gateway’s');
    g.webhookSecret = given;
  } else {
    g.webhookSecret = paygate.newSecret();
  }
  if (!g.webhookUrl) g.webhookUrl = suggestedWebhook();
  /* set up at the gateway's end as well - which only the admin can know, and
     which is what decides whether the address is offered with a payment */
  g.webhookReady = !!(req.body || {}).ready && !!g.webhookSecret && !!g.webhookUrl;
  g.webhookNote = '';
  db.saveNow();
  logEvent('bot', given ? 'the payment webhook key was set' : 'a payment webhook key was generated');
  res.json({
    ok: true,
    // only a key we made is worth showing back; a pasted one they already have
    secret: given ? '' : g.webhookSecret,
    webhookUrl: g.webhookUrl,
    ready: g.webhookReady
  });
});

/**
 * Prove the whole path works, with a real payment of the smallest amount.
 *
 * Nothing is delivered and no order is created: a link is asked for and
 * thrown away. That is enough to tell the key, the address, the mapping and
 * the gateway's own state apart, which is everything that can be wrong before
 * the first buyer meets it.
 */
router.post('/bot/gateway/test', async (req, res) => {
  const blocked = paygate.blockedReason();
  if (blocked) return bad(res, blocked);
  const amount = num((req.body || {}).amount) || 1000;
  try {
    const link = await paygate.createLink({
      id: `test-${Date.now().toString(36)}`,
      price: amount,
      planName: 'NexV test'
    });
    res.json({
      ok: true,
      token: link.token,
      url: link.url,
      botUrl: link.botUrl,
      charged: link.payable,
      expiresAt: link.expiresAt
    });
  } catch (err) { bad(res, err.message); }
});

/**
 * NOWPayments, tried for real: an invoice is made for the amount asked and
 * thrown away. Nothing is charged; an unpaid invoice simply expires.
 */
router.post('/bot/nowpay/test', async (req, res) => {
  const blocked = nowpay.blockedReason();
  if (blocked) return bad(res, blocked);
  const amount = num((req.body || {}).amount) || Math.round(Number(nowpay.settings().rate) * 20);
  try {
    const link = await nowpay.createLink({ id: `test-${Date.now().toString(36)}`, price: amount, planName: 'NexV test' });
    res.json({ ok: true, token: link.token, url: link.url, usd: link.usd });
  } catch (err) { bad(res, err.message); }
});

/** BEP20: can the nodes be reached, and can they read this wallet's USDT transfers? */
router.post('/bot/chain/test', async (req, res) => {
  const body = req.body || {};
  const rpcs = [].concat(body.rpcs || []).map((u) => String(u || '').trim()).filter((u) => /^https?:\/\/\S+$/i.test(u)).slice(0, 8);
  try {
    res.json(await chainpay.test(body.address, rpcs));
  } catch (err) { bad(res, err.message); }
});

/**
 * NOWPayments' signed callback (IPN).
 *
 * It says which payment, under which invoice and order, has changed state.
 * That is recorded on the order as a payment to ask about, and then the order
 * is settled the usual way - by asking NOWPayments' own API about that
 * payment, so the callback is never the evidence on its own.
 */
async function nowpayWebhook(req) {
  const n = nowpay.settings();
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''));
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); } catch (_) {
    return { status: 400, body: { ok: false, error: 'the body is not JSON' } };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 400, body: { ok: false, error: 'the body is not a JSON object' } };
  }
  const signed = nowpay.checkSignature(payload, req.headers['x-nowpayments-sig'], n.ipnSecret);
  if (!signed.ok) return { status: 401, body: { ok: false, error: signed.reason } };

  const ref = String(payload.order_id || '');
  const order = (telegram.bot().orders || []).find((o) => o.method === 'nowpay' && nowpay.orderRef(o) === ref);
  if (!order) return { status: 200, body: { ok: true, ignored: 'unknown order' } };
  if (payload.invoice_id && order.payToken && String(payload.invoice_id) !== String(order.payToken)) {
    return { status: 200, body: { ok: true, ignored: 'another invoice' } };
  }
  const id = String(payload.payment_id || '').replace(/[^0-9A-Za-z_-]/g, '').slice(0, 40);
  if (id) {
    order.npPayments = [...new Set([...(order.npPayments || []), id])].slice(-5);
    db.saveNow();
  }
  const out = await telegram.settleGateway(order, 'webhook');
  logEvent('bot', `NOWPayments callback for ${order.planName || 'an order'} (${payload.payment_status || '?'}): ${out.ok ? 'delivered' : (out.reason || 'not paid yet')}`);
  return { status: 200, body: { ok: true } };
}

/** Forget the imported description, and with it the gateway. */
router.post('/bot/gateway/forget', (req, res) => {
  const b = telegram.bot();
  b.pay = b.pay || {};
  b.pay.gateway = paygate.blank();
  db.saveNow();
  logEvent('bot', 'the payment gateway was removed');
  res.json({ ok: true, pay: payView(b) });
});

/**
 * The gateway's signed word that a payment landed.
 *
 * Mounted above everything in server.js, so this is a plain function rather
 * than a route: it needs the body exactly as it arrived, before any parser
 * has touched it.
 *
 * It is generous with 200s on purpose. A gateway that does not get one keeps
 * resending for four hours, so anything already handled, or about an order
 * this panel has never heard of, is acknowledged rather than retried. Only a
 * message that is not signed by us is refused.
 */
async function payWebhook(req) {
  const g = paygate.settings();
  const profile = g.profile || {};
  const hook = profile.webhook || {};
  const header = req.headers[String(hook.signatureHeader || 'x-signature').toLowerCase()];
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''));

  const signed = paygate.checkSignature(raw, header, g.webhookSecret);
  if (!signed.ok) return { status: 401, body: { ok: false, error: signed.reason } };

  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); } catch (_) {
    return { status: 400, body: { ok: false, error: 'the body is not JSON' } };
  }

  const ref = String(payload[hook.orderField || 'order_id'] || '');
  const order = (telegram.bot().orders || []).find((o) => paygate.orderRef(o) === ref);
  // not ours, or long since trimmed off the end of the list: acknowledged, so
  // the gateway stops resending something nobody here can act on
  if (!order) return { status: 200, body: { ok: true, ignored: 'unknown order' } };

  /*
   * The webhook says it is paid; the gateway's verify is still what decides.
   * The signature proves who sent it, and settling through the same path the
   * button and the sweep use means an order cannot be delivered twice by two
   * routes arriving at once.
   */
  const out = await telegram.settleGateway(order, 'webhook');
  logEvent('bot', `payment webhook for ${order.planName || 'an order'}: ${out.ok ? 'delivered' : (out.reason || 'not paid')}`);
  return { status: 200, body: { ok: true } };
}

/** Does this token belong to a real bot? Answers without starting anything. */
router.post('/bot/test', async (req, res) => {
  const token = (req.body && req.body.token) || telegram.bot().token;
  if (!token) return bad(res, 'no token to test');
  try {
    const me = await telegram.whoAmI(token);
    res.json({ ok: true, username: me.username, name: me.first_name });
  } catch (err) { bad(res, err.message); }
});

router.post('/bot/start', async (req, res) => {
  try {
    const status = await telegram.start();
    logEvent('bot', `bot started (@${status.username || 'unknown'})`);
    res.json(status);
  } catch (err) { bad(res, err.message); }
});

/*
 * Refresh: make the bot show the latest settings now, and send the admin a
 * fresh menu so the change can be seen in Telegram itself.
 */
router.post('/bot/refresh', async (req, res) => {
  try {
    const out = await telegram.refresh({ preview: (req.body || {}).preview !== false });
    logEvent('bot', 'refreshed the bot');
    res.json(Object.assign(out, { status: telegram.status() }));
  } catch (err) {
    bad(res, err.message);
  }
});

router.post('/bot/stop', (req, res) => {
  logEvent('bot', 'bot stopped');
  res.json(telegram.stop());
});

router.get('/bot/status', (req, res) => res.json(telegram.status()));

/** Throw the screens away and start from the Persian starter again. */
/* Let everybody have another trial. The configs already handed out stay. */
router.post('/bot/trial/reset', (req, res) => {
  const cleared = telegram.resetTrials();
  logEvent('bot', `test-config eligibility reset for ${cleared} people`);
  res.json({ ok: true, cleared });
});

/**
 * Let everybody earn the reward again.
 *
 * Both the taken mark and the arrivals are cleared - leaving the arrivals
 * would hand a second subscription to everybody who had already earned one,
 * the instant this ran, off invitations that were paid for once already. The
 * invite links people are holding keep working.
 */
router.post('/bot/reward/reset', (req, res) => {
  const out = telegram.resetRewards();
  logEvent('bot', `invite rewards reset for ${out.people} people`);
  res.json(Object.assign({ ok: true }, out, { stats: telegram.rewardStats() }));
});

/* ------------------------------ broadcasting ----------------------------- */

/** Who a broadcast would reach, and how the last one went. */
router.get('/bot/broadcast', (req, res) => {
  res.json(Object.assign({ stats: telegram.botStats() }, telegram.broadcastStatus()));
});

/**
 * Send a message to everybody, or to the buyers, or to the people who have
 * not bought anything yet.
 *
 * It answers as soon as the sending has started rather than when it has
 * finished: a thousand people at twenty-five a second is most of a minute,
 * and a request held open that long is a page that looks hung.
 */
router.post('/bot/broadcast', async (req, res) => {
  const body = req.body || {};
  try {
    const out = await telegram.startBroadcast(body.text, body.audience, {
      buttons: body.buttons, button: body.button, photo: body.photo
    });
    logEvent('bot', `broadcast started to ${out.audience} (${out.total} people)`);
    res.json(out);
  } catch (err) {
    bad(res, err.message);
  }
});

/**
 * Post the same kind of message in the channel instead.
 *
 * Deliberately not a flavour of the broadcast above. A broadcast is one
 * message per person, rate-limited, taking a minute, with an audience to
 * pick; this is a single message to a single chat that either works or does
 * not, so it answers with the result rather than with something to watch.
 *
 * And no audience reaches it. Who sees a channel post is decided by who is in
 * the channel - "everyone / buyers / not bought yet" is a question about the
 * bot's own users and has no meaning here, so it is not asked and not applied.
 */
router.post('/bot/channel-post', async (req, res) => {
  const body = req.body || {};
  try {
    const out = await telegram.postToChannel(body.text, { buttons: body.buttons, photo: body.photo });
    logEvent('bot', `posted a message in ${out.channel}`);
    res.json(out);
  } catch (err) {
    bad(res, err.message);
  }
});

/** Stop one part way through. What has gone out has gone out. */
router.delete('/bot/broadcast', (req, res) => {
  const out = telegram.stopBroadcast();
  if (out.sent) logEvent('bot', `broadcast stopped after ${out.sent} message(s)`);
  res.json(out);
});

/* ------------------------------- the guide ------------------------------- */

const HELP_SCREENS = [
  { key: 'help', label: 'Intro' },
  { key: 'help-android', label: 'Android' },
  { key: 'help-ios', label: 'iPhone' },
  { key: 'help-tv', label: 'TV' }
];

/** The four guide screens as the Bot page edits them. */
function helpView() {
  const b = telegram.bot();
  const start = (b.screens || []).find((screen) => screen.key === 'start');
  const onMenu = ((start || {}).buttons || [])
    .some((row) => row.some((x) => x.action === 'screen' && x.value === 'help'));
  return {
    onMenu,
    screens: HELP_SCREENS.map((wanted) => {
      const mine = (b.screens || []).find((screen) => screen.key === wanted.key);
      return {
        key: wanted.key,
        label: wanted.label,
        title: (mine && mine.title) || '',
        text: (mine && mine.text) || ''
      };
    })
  };
}

router.get('/bot/help', (req, res) => res.json(helpView()));

/**
 * Rewrite the guide, and put its button back on the menu when it is missing.
 *
 * The text belongs to the admin: these are their words to their buyers, and
 * the ones shipped are a starting point rather than something to be restored
 * over the top of what they wrote.
 */
router.put('/bot/help', (req, res) => {
  const b = telegram.bot();
  const body = req.body || {};
  b.screens = b.screens || [];

  for (const wanted of HELP_SCREENS) {
    const given = (body.screens || {})[wanted.key];
    if (!given || typeof given !== 'object') continue;
    let mine = b.screens.find((screen) => screen.key === wanted.key);
    if (!mine) {
      const fresh = telegram.starterScreens().find((screen) => screen.key === wanted.key);
      mine = JSON.parse(JSON.stringify(fresh || { key: wanted.key, buttons: [] }));
      b.screens.push(mine);
    }
    if (given.title !== undefined) mine.title = String(given.title).slice(0, 60);
    if (given.text !== undefined) mine.text = String(given.text).slice(0, 4000);
  }

  // the switch that puts it in front of a buyer at all
  if (body.onMenu !== undefined) setHelpOnMenu(!!body.onMenu);

  db.saveNow();
  logEvent('bot', 'the guide was edited');
  res.json(helpView());
});

/** Put the guide's button on the start menu, or take it off. */
function setHelpOnMenu(on) {
  const b = telegram.bot();
  const start = (b.screens || []).find((screen) => screen.key === 'start');
  if (!start) return;
  start.buttons = (start.buttons || [])
    .map((row) => row.filter((x) => !(x.action === 'screen' && x.value === 'help')))
    .filter((row) => row.length);
  if (on) telegram.migrateHelp();
}

/** Put the shipped wording back, for one screen or for all four. */
router.post('/bot/help/reset', (req, res) => {
  const b = telegram.bot();
  const only = String((req.body || {}).key || '');
  const starter = telegram.starterScreens();
  for (const wanted of HELP_SCREENS) {
    if (only && only !== wanted.key) continue;
    const fresh = starter.find((screen) => screen.key === wanted.key);
    if (!fresh) continue;
    const at = (b.screens || []).findIndex((screen) => screen.key === wanted.key);
    if (at >= 0) b.screens[at] = JSON.parse(JSON.stringify(fresh));
    else b.screens.push(JSON.parse(JSON.stringify(fresh)));
  }
  db.saveNow();
  logEvent('bot', 'the guide was put back to the shipped wording');
  res.json(helpView());
});

router.post('/bot/reset-screens', (req, res) => {
  const b = telegram.bot();
  b.screens = telegram.starterScreens();
  db.saveNow();
  logEvent('bot', 'bot screens reset to the starter');
  res.json({ screens: b.screens });
});

/**
 * Prove the path a real sale takes.
 *
 * "Test the token" only proves Telegram knows the bot. The thing that silently
 * fails is the next step: the admin has never messaged the bot, so there is no
 * chat to send an order to, and the first anyone learns of it is a sale that
 * nobody was told about. This sends the admin the message a real receipt would
 * send, buttons and all - which also shows them what to expect.
 */
router.post('/bot/test-message', async (req, res) => {
  const b = telegram.bot();
  if (!b.token) return bad(res, 'set the bot token first');

  const chat = b.adminChatId || b.adminId;
  if (!chat) {
    return bad(res, 'no admin chat yet - open the bot in Telegram from your own account and send it /start, then try again');
  }

  try {
    await telegram.call('sendMessage', {
      chat_id: chat,
      parse_mode: 'HTML',
      text: [
        '<b>پیام آزمایشی</b>',
        '',
        'اگر این را می‌بینید، ربات می‌تواند به شما پیام بدهد و سفارش‌های واقعی هم به همین‌جا می‌آیند.',
        '',
        'یک سفارش واقعی این شکلی می‌رسد:',
        'اشتراک: نمونه · مبلغ: ۱۰۰٬۰۰۰ ' + telegram.escapeHtml(b.currency || ''),
        'خریدار: @example (۱۲۳۴۵۶۷۸۹)',
        '',
        'کانفیگ در همان لحظه به خریدار داده می‌شود؛ اگر رسید درست نبود «رد» را بزنید تا قطع شود.'
      ].join('\n'),
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ تایید (آزمایشی)', callback_data: 'b:noop:' },
          { text: '✖️ رد (آزمایشی)', callback_data: 'b:noop:' }
        ]]
      }
    });
  } catch (err) {
    return bad(res, `Telegram refused it: ${err.message}`);
  }

  logEvent('bot', 'sent a test message to the admin');
  res.json({ ok: true, chat: String(chat) });
});

/**
 * Is the gate actually going to work?
 *
 * Telegram only answers "is this user in that channel" for a bot that is an
 * administrator there, so a gate on a channel the bot cannot see would lock
 * every user out. This says which of the two is wrong before it can happen.
 */
router.post('/bot/channel/test', async (req, res) => {
  const c = telegram.channel();
  const id = String((req.body && req.body.id) || c.id || '').trim();
  if (!id) return bad(res, 'enter the channel id or @username first');
  if (!telegram.bot().token) return bad(res, 'set the bot token first');

  let chat;
  try {
    chat = await telegram.call('getChat', { chat_id: id });
  } catch (err) {
    return bad(res, `the bot cannot see that channel: ${err.message}. Add it to the channel as an administrator.`);
  }

  let me;
  try { me = await telegram.whoAmI(telegram.bot().token); } catch (err) { return bad(res, err.message); }

  let membership;
  try {
    membership = await telegram.call('getChatMember', { chat_id: id, user_id: me.id });
  } catch (err) {
    return bad(res, `the bot is not in that channel: ${err.message}`);
  }
  const isAdmin = ['administrator', 'creator'].includes(membership.status);

  res.json({
    ok: isAdmin,
    title: chat.title || '',
    username: chat.username ? `@${chat.username}` : '',
    link: chat.invite_link || (chat.username ? `https://t.me/${chat.username}` : ''),
    status: membership.status,
    message: isAdmin
      ? `The bot is an administrator of "${chat.title || id}" and can check members.`
      : `The bot is in "${chat.title || id}" but only as "${membership.status}". Make it an administrator, or membership cannot be checked.`
  });
});

router.post('/bot/ai', async (req, res) => {
  const b = telegram.bot();
  const ready = botai.ready(b.ai);
  if (!ready.ok) return bad(res, ready.reason, 409);
  const description = (req.body && req.body.description) || '';
  if (!description.trim()) return bad(res, 'describe the bot you want');
  try {
    const result = await botai.generate(b.ai, description, req.body.useCurrent ? b.screens : null);
    res.json(result);
  } catch (err) { bad(res, err.message, 502); }
});

/* --------------------------------- boot ---------------------------------- */

/**
 * Run a handler and keep what it would have sent, instead of sending it.
 *
 * The dashboard handler is three hundred lines of counting and it answers a
 * res, not a value. Rather than grow a second copy of it for /boot, it is
 * called with a res that writes into a variable.
 */
function captured(fn, req) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (body) => { if (!settled) { settled = true; resolve(body); } };
    const sink = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      setHeader() { return this; },
      json: finish,
      send: finish
    };
    Promise.resolve(fn(req, sink)).catch(() => finish(null));
  });
}

/**
 * Everything the first paint needs, in one request.
 *
 * Opening the panel used to be five round trips in a row before a single box
 * appeared: who am I, then the settings, then - once the dashboard started
 * drawing - the status, the version and the update log. On a link with half a
 * second of latency each way that is most of three seconds of waiting with
 * nothing on the screen, which is what "the panel takes forever to open" has
 * been. They are all answered here at once, and the browser holds onto them
 * for the few seconds the first paint takes.
 *
 * Nothing new is computed: each piece is the same handler the separate route
 * calls, so the two can never disagree.
 */
async function bootPayload(req) {
  const me = meView(req);
  if (!me) return null;
  // the page route has not been through the api router's middleware
  if (req.reseller === undefined) req.reseller = resellers.forUser(auth.currentUser(req));

  /*
   * Nothing here may touch the network. This payload is written into the
   * panel page itself, so anything slow in it is a page that does not arrive -
   * and on a filtered server the version check was exactly that.
   */
  const status = await captured(statusView, req).catch(() => null);
  const ver = version.peek();

  const ready = update.available();
  return {
    me,
    // a reseller has no panel settings to be told about
    settings: req.reseller ? null : settingsView(),
    status,
    version: ver
      ? Object.assign({}, ver, { canUpdate: ready.ok, updateBlockedBy: ready.reason })
      : { current: version.current, latest: version.current, updateAvailable: false, canUpdate: ready.ok },
    // an update that started before this page existed; asked for on every load
    updateLog: update.state()
  };
}

router.get('/boot', async (req, res) => {
  const payload = await bootPayload(req);
  if (!payload) return bad(res, 'unauthorized', 401);
  res.json(payload);
});

/* ------------------------------ dashboard ------------------------------- */

async function statusView(req, res) {
  const d = db.data;

  /*
   * A reseller is told about their own business and nothing about the machine
   * it runs on. Load, disk, the Xray version and how many other people are on
   * here are the leader's to know.
   */
  if (req.reseller) {
    const mine = resellers.clientsOf(req.reseller);
    return res.json({
      reseller: true,
      counts: {
        clients: mine.length,
        active: mine.filter((c) => c.enable !== false && !xray.isExpired(c) && !xray.isOverQuota(c)).length
      },
      balance: req.reseller.balance || 0,
      pricePerGB: resellers.priceFor(req.reseller),
      unlimitedBalance: resellers.isUnlimitedBalance(req.reseller),
      soldGB: mine.reduce((a, c) => a + (Number(c.totalGB) || 0), 0),
      traffic: mine.reduce((acc, c) => {
        acc.up += c.up || 0;
        acc.down += c.down || 0;
        return acc;
      }, { up: 0, down: 0 }),
      bot: { configured: !!resellers.readBot(req.reseller) }
    });
  }

  /*
   * The leader's own clients, with the reseller panels' counted separately.
   *
   * The figures here and the Clients page have to agree, and that page no
   * longer shows a reseller's customers - so a dashboard that counted them in
   * with everything else would be saying one number while the page under it
   * showed another. They are still reported, as their own figure, because the
   * server is carrying them either way and the leader should know.
   */
  const clients = d.clients.filter((c) => !c.resellerId);
  const resellerClients = d.clients.filter((c) => c.resellerId);
  const totals = d.clients.reduce((acc, c) => {
    acc.up += c.up || 0;
    acc.down += c.down || 0;
    return acc;
  }, { up: 0, down: 0 });

  res.json({
    system: await system.snapshot(),
    xray: await xray.serviceStatus(),
    counts: {
      inbounds: d.inbounds.length,
      inboundsEnabled: d.inbounds.filter((i) => i.enable !== false).length,
      clients: clients.length,
      clientsActive: clients.filter((c) => c.enable !== false && !xray.isExpired(c) && !xray.isOverQuota(c)).length,
      clientsExpired: clients.filter((c) => xray.isExpired(c)).length,
      clientsDepleted: clients.filter((c) => xray.isOverQuota(c)).length,
      outbounds: (d.outbounds || []).length,
      routingRules: (d.routing || []).length,
      /* on the reseller panels, and therefore not on the page above */
      resellerClients: resellerClients.length,
      resellerPanels: (d.resellers || []).length
    },
    traffic: totals,
    /* the bot's own figures, for the card on the dashboard. Cheap: all of it
       is counted out of the store, with nothing asked of Telegram */
    bot: telegram.botStats(),
    settings: { domain: d.settings.domain, subPath: d.settings.subPath, subPort: d.settings.subPort }
  });
}

router.get('/status', statusView);

router.get('/logs', (req, res) => res.json(db.data.logs.slice(0, 200)));

/* --------------------------------- sessions ------------------------------ */

/**
 * Every device signed in to this panel.
 *
 * The point of the page is one question - is any of these not mine - so it
 * answers it with the things that make a session recognisable: where it signed
 * in from, where it is being used from now, what the browser calls itself, and
 * when it was last active. The session's own id never leaves the server as
 * anything but a short handle, because it is the cookie value: printing it
 * would put a working key to the panel on the panel's own page.
 */
function sessionsView(req) {
  const d = db.data;
  const now = Date.now();
  const mine = auth.sessionFor(req);
  const users = new Map(d.users.map((u) => [u.id, u.username]));
  return (d.sessions || [])
    .filter((s) => Number(s.expiresAt || 0) > now)
    .sort((a, b) => Number(b.lastSeenAt || b.createdAt || 0) - Number(a.lastSeenAt || a.createdAt || 0))
    .map((s) => ({
      /* a handle, not the cookie: enough to name one for revoking, useless
         to anybody who reads it off the screen */
      ref: crypto.createHash('sha256').update(String(s.id)).digest('hex').slice(0, 16),
      username: users.get(s.userId) || 'gone',
      device: s.device || '',
      ip: s.ip || '',
      lastIp: s.lastIp || s.ip || '',
      moved: !!(s.lastIp && s.ip && s.lastIp !== s.ip),
      createdAt: Number(s.createdAt) || 0,
      lastSeenAt: Number(s.lastSeenAt) || Number(s.createdAt) || 0,
      expiresAt: Number(s.expiresAt) || 0,
      current: !!(mine && mine.id === s.id)
    }));
}

router.get('/sessions', (req, res) => res.json(sessionsView(req)));

/** Sign one device out. The current one is refused: use Sign out for that. */
router.delete('/sessions/:ref', (req, res) => {
  const ref = String(req.params.ref || '');
  const mine = auth.sessionFor(req);
  const d = db.data;
  const match = (d.sessions || []).find(
    (s) => crypto.createHash('sha256').update(String(s.id)).digest('hex').slice(0, 16) === ref
  );
  if (!match) return bad(res, 'that session is already gone', 404);
  if (mine && match.id === mine.id) return bad(res, 'that is this device - use Sign out');
  d.sessions = d.sessions.filter((s) => s.id !== match.id);
  db.saveNow();
  logEvent('auth', `signed out a session from ${match.lastIp || match.ip || 'an unknown address'}`);
  return res.json(sessionsView(req));
});

/** Sign out everything except this device. */
router.post('/sessions/revoke-others', (req, res) => {
  const mine = auth.sessionFor(req);
  const d = db.data;
  const before = (d.sessions || []).length;
  d.sessions = (d.sessions || []).filter((s) => mine && s.id === mine.id);
  db.saveNow();
  const gone = before - d.sessions.length;
  if (gone) logEvent('auth', `signed out ${gone} other device(s)`);
  return res.json(sessionsView(req));
});

/* ------------------------------ leftover files --------------------------- */

/**
 * What somebody else left on this server.
 *
 * Deliberately not a file browser with a delete key. The panel knows a list
 * of other Xray panels and exactly where each one installs itself, and this
 * reports which of them are really here. Nothing outside that list is ever
 * offered, because "everything the panel does not need" is most of an
 * operating system and there is no safe way to work it out by elimination.
 */
router.get('/files/scan', async (req, res) => {
  try {
    res.json(await leftovers.scan());
  } catch (err) {
    bad(res, err.message);
  }
});

/*
 * What is using the server, and what it could do without (lighten.js). Every
 * action takes ids or a pid and looks them up again on the server; none takes
 * a unit name or a path from the request.
 */
router.get('/load', async (req, res) => {
  try { res.json(await lighten.report()); } catch (err) { bad(res, err.message); }
});

router.post('/load/services', async (req, res) => {
  const ids = (Array.isArray((req.body || {}).ids) ? req.body.ids : [])
    .map(String).filter((id) => lighten.SERVICES.some((s) => s.id === id));
  if (!ids.length) return bad(res, 'nothing was selected');
  const on = !!(req.body || {}).on;
  try {
    const out = await lighten.setServices(ids, on);
    if (out.done.length) logEvent('system', `turned ${on ? 'on' : 'off'}: ${out.done.join(', ')}`);
    res.json(Object.assign(out, await lighten.report()));
  } catch (err) { bad(res, err.message); }
});

router.post('/load/logs', async (req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids : [];
  try {
    const out = await lighten.shrinkLogs(ids);
    if (out.done.length) logEvent('system', `shrank logs: ${out.done.join(', ')}`);
    res.json(Object.assign(out, await lighten.report()));
  } catch (err) { bad(res, err.message); }
});

router.post('/load/clear', async (req, res) => {
  const what = String((req.body || {}).what || '');
  if (!['cpu', 'memory', 'disk'].includes(what)) return bad(res, 'nothing to clear');
  try {
    const out = await lighten.clear(what);
    if (out.done.length) logEvent('system', `cleared ${what}: ${out.done.map((d) => d.step).join(', ')}`);
    res.json(Object.assign(out, await lighten.report()));
  } catch (err) { bad(res, err.message); }
});

router.post('/load/stop', async (req, res) => {
  try {
    const out = await lighten.stop((req.body || {}).pid);
    if (!out.ok) return bad(res, out.why || 'it could not be stopped');
    logEvent('system', `stopped process ${out.name} (${(req.body || {}).pid})${out.unit ? ` of ${out.unit}` : ''}`);
    res.json(Object.assign(out, await lighten.report()));
  } catch (err) { bad(res, err.message); }
});

/**
 * Remove the ones that were ticked.
 *
 * Only ids travel. The paths behind them come from the catalogue in the
 * module, so a request cannot name a path of its own and there is nothing to
 * traverse out of.
 */
router.post('/files/clean', async (req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids : [];
  if (!ids.length) return bad(res, 'nothing was selected');
  try {
    const out = await leftovers.clean(ids);
    if (out.removed.length) {
      logEvent('system', `removed ${out.removed.length} leftover file(s) from `
        + `${ids.join(', ')}, freeing ${Math.round(out.freed / 1048576)} MB`);
    }
    return res.json(Object.assign(out, await leftovers.scan()));
  } catch (err) {
    return bad(res, err.message);
  }
});

/* --------------------------- the server password ------------------------- */

router.get('/server/password', async (req, res) => {
  /* the port ssh really listens on, read once from sshd so the card is right
     on a server where it was moved by hand before the panel came along */
  const st = sshlogin.state();
  if (!st.sshPort && sshlogin.canManage().ok) {
    try { st.sshPort = await sshlogin.currentPort(); db.save(); } catch (_) { /* shown as 22 */ }
  }
  res.json(rootpw.status());
});

/** Set it to something chosen, or to something nobody has seen. */
router.post('/server/password', async (req, res) => {
  const body = req.body || {};
  try {
    const out = body.generate ? await rootpw.rotate() : await rootpw.setPassword(body.password);
    /* the password itself is never written to the log - the log is shown on a
       page, copied into messages and read by anybody who gets that far */
    logEvent('system', `the ${out.user} password was changed from the panel`);
    return res.json(rootpw.status());
  } catch (err) {
    return bad(res, err.message);
  }
});

router.put('/server/auto-rotate', async (req, res) => {
  const body = req.body || {};
  const on = !!body.on;
  if (on && !rootpw.canManage().ok) return bad(res, rootpw.canManage().why);
  const out = rootpw.setAutoRotate(on, body.everyHours);
  logEvent('system', on
    ? `the server password will now change itself every ${out.everyHours} hours`
    : 'the server password will no longer change itself');
  return res.json(rootpw.status());
});

/**
 * Have the bot send the new password to the admin, every time it changes.
 *
 * Only the one chat the bot calls its admin, and only when asked for: this is
 * the root password of the box going into a Telegram chat, which is the exact
 * thing the backup strips out before it leaves the machine.
 */
router.put('/server/notify-bot', async (req, res) => {
  const on = !!(req.body || {}).on;
  try {
    const out = await rootpw.setNotifyBot(on);
    logEvent('system', on
      ? 'the new server password will be sent to the bot admin each time it changes'
      : 'the server password will no longer be sent to the bot');
    return res.json(out);
  } catch (err) {
    return bad(res, err.message);
  }
});

/* ---------------------- the server's ssh port and name -------------------- */

/** Move ssh to a chosen port, or to a random free one. */
router.post('/server/ssh-port', async (req, res) => {
  const body = req.body || {};
  try {
    const out = await sshlogin.setPort(body.random ? 0 : body.port);
    if (out.changed) {
      logEvent('system', `ssh moved from port ${out.old} to ${out.port}`);
      await rootpw.announce('manual');
    }
    return res.json(rootpw.status());
  } catch (err) {
    return bad(res, err.message);
  }
});

/** Log in under another name (or a random one), or back as root. */
router.post('/server/ssh-user', async (req, res) => {
  const body = req.body || {};
  try {
    const s = rootpw.settings();
    let password = s.password;
    if (!password) {
      /* the new name needs a password the panel knows, or nobody does */
      password = rootpw.generate();
    }
    const out = body.root ? await sshlogin.backToRoot(password)
      : await sshlogin.setUser(body.random ? '' : body.user, password);
    if (out.changed) {
      s.password = password;
      s.setAt = Date.now();
      db.saveNow();
      logEvent('system', `ssh login name changed from ${out.previous || 'root'} to ${out.user}`);
      await rootpw.announce('manual');
    }
    return res.json(rootpw.status());
  } catch (err) {
    return bad(res, err.message);
  }
});

/** Whether the automatic change also moves the port and renames the login. */
router.put('/server/ssh-rotate', (req, res) => {
  const body = req.body || {};
  const st = sshlogin.state();
  if (body.port !== undefined) st.rotatePort = !!body.port;
  db.saveNow();
  return res.json(rootpw.status());
});

/* ----------------------------- Telegram proxy ---------------------------- */

/*
 * MTProto inbounds are inbounds: they are created, edited, switched on and
 * deleted through /inbounds like every other protocol, and applying the
 * configuration starts and stops their daemons. What is left here is the one
 * thing the inbound row cannot answer from the store - whether the daemon is
 * actually up - and the link to hand out.
 */
/* ------------------------------ flood guard ------------------------------ */
/*
 * Turn the flood guard on and off, tune it, and see who it has banned.
 *
 * Leader only: it is a firewall on the whole server, and a reseller switching
 * it to strict would be switching it for every other admin's customers too.
 */
const netfilterForGuard = require('../netfilter');

router.get('/guard', leaderOnly, async (req, res) => {
  try { res.json(await guard.status()); } catch (err) { bad(res, err.message); }
});

router.post('/guard/enable', leaderOnly, async (req, res) => {
  try {
    /* whoever pressed the button is never the one it locks out */
    const me = netfilterForGuard.clientIp(req);
    const out = await guard.enable(me);
    logEvent('system', `flood protection switched on (${out.level}), ${me} kept on the allowlist`);
    res.json(out);
  } catch (err) { bad(res, err.message); }
});

router.post('/guard/disable', leaderOnly, async (req, res) => {
  try {
    const out = await guard.disable();
    logEvent('system', 'flood protection switched off');
    res.json(out);
  } catch (err) { bad(res, err.message); }
});

router.put('/guard', leaderOnly, async (req, res) => {
  try {
    const out = await guard.configure(req.body || {});
    logEvent('system', `flood protection set to ${out.level}`);
    res.json(out);
  } catch (err) { bad(res, err.message); }
});

router.delete('/guard/ban/:ip', leaderOnly, async (req, res) => {
  try {
    await guard.unban(req.params.ip);
    logEvent('system', `unbanned ${req.params.ip}`);
    res.json(await guard.status());
  } catch (err) { bad(res, err.message); }
});

/*
 * The record of who attacked: a list, one address in full with who owns it,
 * and a plain-text report with a hash, to hand to an ISP or the police.
 */
const evidence = require('../evidence');

router.get('/guard/evidence', leaderOnly, async (req, res) => {
  try {
    await evidence.collect();
    res.json({ attackers: evidence.list().slice(0, 500) });
  } catch (err) { bad(res, err.message); }
});

router.get('/guard/evidence/:ip', leaderOnly, async (req, res) => {
  try {
    await evidence.collect();
    const got = await evidence.enrich(req.params.ip, req.query.refresh === '1');
    if (!got) return bad(res, 'nothing is recorded for that address', 404);
    res.json(evidence.one(req.params.ip));
  } catch (err) { bad(res, err.message); }
});

/* ?ip=1.2.3.4 for one, or every recorded address without it */
router.get('/guard/report', leaderOnly, async (req, res) => {
  try {
    await evidence.collect();
    const ips = req.query.ip ? [String(req.query.ip)] : evidence.list().slice(0, 200).map((e) => e.ip);
    /* who owns each address goes into the report, looked up now if not yet */
    for (const ip of ips) { try { await evidence.enrich(ip); } catch (_) { /* reported as unknown */ } }
    const text = evidence.report(ips);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const name = req.query.ip ? `attack-${String(req.query.ip).replace(/[^\w.-]/g, '_')}-${stamp}.txt` : `attack-report-${stamp}.txt`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    logEvent('system', `downloaded an attack report (${ips.length} address(es))`);
    res.send(text);
  } catch (err) { bad(res, err.message); }
});

router.delete('/guard/evidence/:ip', leaderOnly, (req, res) => {
  evidence.forget(req.params.ip);
  res.json({ ok: true });
});

router.delete('/guard/evidence', leaderOnly, (req, res) => {
  evidence.forget();
  logEvent('system', 'cleared the attack record');
  res.json({ ok: true });
});

router.delete('/guard/ban', leaderOnly, async (req, res) => {
  try {
    await guard.unbanAll();
    logEvent('system', 'cleared every flood ban');
    res.json(await guard.status());
  } catch (err) { bad(res, err.message); }
});

router.get('/mtproto', leaderOnly, async (req, res) => {
  try {
    const out = await mtproto.status();
    for (const one of out.inbounds) {
      /* the QR belongs with the link, and this is the one place in the panel
         that already has an encoder - the module has no business knowing */
      one.qr = '';
      if (one.links && one.links.https) {
        try {
          one.qr = await QRCode.toDataURL(one.links.https, { margin: 1, width: 380, errorCorrectionLevel: 'M' });
        } catch (_) { /* the link alone is still useful */ }
      }
    }
    return res.json(out);
  } catch (err) {
    return bad(res, err.message);
  }
});

/**
 * Why one Telegram proxy is not working.
 *
 * The inbound row could say "not running" and nothing more, which left the
 * admin with a switch that did nothing and no way to find out why. This runs
 * mtg's own check over the written configuration and reads back what the
 * daemon last said, and answers in a sentence.
 */
router.get('/mtproto/:id/why', leaderOnly, async (req, res) => {
  const inb = mtproto.byId(req.params.id);
  if (!inb) return bad(res, 'no such Telegram proxy', 404);
  try {
    return res.json(await mtproto.diagnose(inb));
  } catch (err) {
    return bad(res, err.message);
  }
});

/**
 * Put one back up, after its settings have been fixed.
 *
 * sync() skips when nothing in the inbound list has moved, which is right for
 * the hundred times a day a client is saved and wrong when the admin has just
 * changed something outside the panel and wants to try again.
 */
router.post('/mtproto/:id/restart', leaderOnly, async (req, res) => {
  const inb = mtproto.byId(req.params.id);
  if (!inb) return bad(res, 'no such Telegram proxy', 404);
  try {
    await mtproto.startOne(inb);
    logEvent('inbound', `restarted the Telegram proxy "${inb.remark || inb.port}"`);
    return res.json(await mtproto.diagnose(inb));
  } catch (err) {
    return bad(res, err.message);
  }
});

/**
 * Fetch the proxy binary.
 *
 * Switching an MTProto inbound on does this by itself; this is for doing it
 * ahead of time, or again after a failure the admin has since fixed.
 */
router.post('/mtproto/install', leaderOnly, async (req, res) => {
  try {
    const out = await mtproto.install();
    logEvent('system', `installed the Telegram proxy (mtg ${out.version})`);
    await mtproto.sync(true);
    return res.json(await mtproto.status());
  } catch (err) {
    return bad(res, err.message);
  }
});

/** Whether a newer panel has been published. Never fails the page. */
router.get('/version', async (req, res) => {
  const ready = update.available();
  try {
    res.json({ ...await version.check(req.query.force === '1'), canUpdate: ready.ok, updateBlockedBy: ready.reason });
  } catch (_) {
    res.json({ current: version.current, latest: version.current, updateAvailable: false, canUpdate: ready.ok });
  }
});

/**
 * Update the panel in place. The updater runs in its own systemd unit and
 * restarts the panel when it is done, so this answers as soon as it is
 * started - the browser watches /health for the new version.
 */
router.post('/update', async (req, res) => {
  /* not force: the number is kept warm by a timer and the dialog has just read
     it, so forcing here only adds a curl - up to the full timeout on a filtered
     server - between pressing Update and anything happening */
  let info;
  try { info = await version.check(false); } catch (_) { info = { current: version.current, latest: null }; }
  if (!info.updateAvailable && req.body?.force !== true) return bad(res, 'the panel is already up to date');

  const ready = update.available();
  if (!ready.ok) return bad(res, ready.reason, 409);

  try {
    update.start({ from: info.current, to: info.latest });
  } catch (err) {
    return bad(res, `could not start the update: ${err.message}`, 500);
  }
  logEvent('panel', `update to ${info.latest} started from the panel`);
  res.json({ ok: true, from: info.current, to: info.latest });
});

/** Progress of the running - or last - update, for the dialog to show. */
router.get('/update/log', (req, res) => res.json(update.state()));

/**
 * The outcome, once, so the page that missed the restart can still say what
 * happened. Marking it read is a POST because it changes what the next page
 * load sees - otherwise "updated to 3.31.0" would greet you forever.
 */
router.post('/update/seen', (req, res) => {
  const settled = update.settle();
  res.json({ ok: true, state: settled.state || '', to: settled.to || '' });
});

/**
 * Ports the panel itself owns. An inbound on one of these passes `xray -test`
 * and then kills the service on start, because the address is already taken.
 */
function reservedPorts() {
  const s = db.settings;
  return [
    ...rathole.list().filter(t => t.exitNode).flatMap(t => [t.loopPort, t.tunnelPort].map(port => ({ port, what: 'reverse exit' }))),
    { port: Number(s.panelPort || 2087), what: 'the panel' },
    // NEXV_PORT overrides the stored setting at run time; reserve both, since a
    // restart can move the panel back onto the configured one
    { port: Number(process.env.NEXV_PORT || 0), what: 'the panel' },
    { port: Number(s.subPort || 0), what: 'the subscription server' },
    { port: xray.API_PORT, what: "Xray's own stats API" },
    { port: xray.BOT_PROXY_PORT, what: "the bot's way out through an outbound" }
  ].filter((entry) => entry.port > 0);
}

/**
 * Whether this inbound may have the port it asks for.
 *
 * Sharing a port with another inbound is allowed - that is how several
 * services live on 443 - but only when the two can be told apart once the
 * connection arrives, since one of them owns the listener and passes the
 * rest on by request path. sharedport.problem() holds those rules and the
 * words that say which setting to change.
 */
function portConflict(port, listen, selfId, mine) {
  const taken = reservedPorts().find((entry) => entry.port === Number(port));
  if (taken) return `port ${port} is used by ${taken.what}; pick another one`;
  const where = listen || '0.0.0.0';
  const others = db.data.inbounds.filter(
    (i) => i.id !== selfId && Number(i.port) === Number(port) && (i.listen || '0.0.0.0') === where
  );
  if (!others.length) return null;
  if (!mine) return `port ${port} is already used by inbound "${others[0].remark}"`;
  return sharedport.problem([...others, mine]) || null;
}

router.get('/protocols', (req, res) => res.json({
  inbound: xray.INBOUND_PROTOCOLS,
  outbound: xray.OUTBOUND_PROTOCOLS,
  withClients: xray.CLIENT_PROTOCOLS,
  withLinks: xray.LINK_PROTOCOLS
}));

/* ------------------------------- firewall ------------------------------- */

/**
 * One line about the firewall, for whoever just saved an inbound.
 *
 * Silence when there is nothing to say: no firewall running, or the port is
 * open and that is that. The admin only needs words when a port they are now
 * relying on could not be opened.
 */
function firewallNote(fw, port) {
  if (!fw || fw.skipped || fw.ok) return '';
  const mine = (fw.failed || []).find((f) => f.port === port) || (fw.failed || [])[0];
  if (!mine) return '';
  return `could not open port ${mine.port} in the firewall: ${mine.reason}`;
}

/**
 * What is open, what ought to be, and what is not.
 *
 * `shut` is the whole point of the page: a port an enabled inbound is
 * listening on that the firewall is dropping. That used to be invisible.
 */
router.get('/firewall', async (req, res) => {
  try {
    const out = await firewall.status(db);
    /*
     * What is sitting on each port, as well as what is allowed through it.
     * "443 is in use and I do not know by what" is the question people bring
     * to this page, and a list of rules does not answer it.
     */
    out.listening = firewall.listening();
    res.json(out);
  } catch (err) {
    bad(res, err.message || 'could not read the firewall');
  }
});

/** Open a port by hand. The thing the panel could not do at all before. */
router.post('/firewall/allow', async (req, res) => {
  const body = req.body || {};
  const port = num(body.port);
  const proto = ['tcp', 'udp', 'both'].includes(body.proto) ? body.proto : 'tcp';
  if (!port || port < 1 || port > 65535) return bad(res, 'port must be between 1 and 65535');
  const out = await firewall.allow(port, proto);
  if (!out.ok) return bad(res, out.reason || 'the firewall refused');
  if (!out.skipped) logEvent('firewall', `opened port ${port}/${proto}`);
  res.json(Object.assign({ ok: true }, out, await firewall.status(db)));
});

/** And close one again. */
router.post('/firewall/deny', async (req, res) => {
  const body = req.body || {};
  const port = num(body.port);
  const proto = ['tcp', 'udp', 'both'].includes(body.proto) ? body.proto : 'both';
  if (!port || port < 1 || port > 65535) return bad(res, 'port must be between 1 and 65535');
  /*
   * Refuse to shut the door the admin is standing in. Closing the panel's own
   * port from the panel locks everybody out of it, and the mistake is not
   * recoverable from anywhere but the server's console.
   */
  const panelPort = num(db.settings.panelPort) || 2087;
  if (port === panelPort) return bad(res, 'that is the port the panel itself answers on');
  const out = await firewall.deny(port, proto);
  if (!out.ok) return bad(res, out.reason || 'the firewall refused');
  if (!out.skipped) logEvent('firewall', `closed port ${port}/${proto}`);
  res.json(Object.assign({ ok: true }, out, await firewall.status(db)));
});

/**
 * Switch the firewall on, having opened what has to stay reachable first.
 *
 * The page could say the firewall was off and offer nothing to do about it
 * but go to the terminal, which is a long way round for one command that has
 * to be got right.
 */
router.post('/firewall/enable', async (req, res) => {
  firewall.forget();
  const out = await firewall.enable(db);
  if (!out.ok) return bad(res, out.reason || 'could not enable the firewall');
  logEvent('firewall', `firewall enabled${(out.opened || []).length ? ` (opened ${out.opened.join(', ')})` : ''}`);
  firewall.forget();
  res.json(Object.assign({ ok: true }, out, await firewall.status(db)));
});

/** Open everything the panel needs, in one go. */
router.post('/firewall/sync', async (req, res) => {
  firewall.forget();
  const out = await firewall.sync(db);
  if (out.opened && out.opened.length) {
    logEvent('firewall', `opened ${out.opened.join(', ')}`);
  }
  res.json(Object.assign({}, out, await firewall.status(db)));
});

/* ------------------------------- inbounds ------------------------------- */

/** Accept a list either as an array or as a comma-separated string. */
function toList(value, existingValue, fallback) {
  if (Array.isArray(value)) return value.filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((v) => v.trim()).filter(Boolean);
  if (Array.isArray(existingValue)) return existingValue;
  return fallback;
}

/**
 * What this inbound still needs before Xray will take it.
 *
 * Nothing is filled in silently: the form has a Generate button beside each of
 * these, so an empty one is a mistake worth naming rather than papering over
 * with a value the admin never saw. And naming it here matters more than it
 * looks - Xray does not refuse one bad inbound, it refuses the whole config,
 * so a missing key takes every other inbound on the server down with it.
 *
 * Returns the complaint, or '' when it is ready.
 */
/*
 * What REALITY will actually accept, established by asking Xray rather than by
 * reading the documentation:
 *
 *   private key  43 characters of base64url - one X25519 scalar
 *   short ID     hex, an EVEN number of digits, at most 16; empty is allowed
 *
 * Neither was checked beyond "is it blank". That mattered more than it looks:
 * Xray does not refuse the one inbound it cannot parse, it refuses to start at
 * all, and it exits 23 doing so - which the service file lists under
 * RestartPreventExitStatus, so systemd deliberately does not bring it back.
 * One mistyped character in either field therefore took the whole server down
 * and kept it down, which is what "Xray keeps disabling itself" was.
 */
const REALITY_KEY = /^[A-Za-z0-9_-]{43}$/;
const REALITY_SHORT_ID = /^[0-9a-fA-F]*$/;

function realityProblem(reality) {
  const r = reality || {};
  if (!r.privateKey) return 'REALITY needs a key pair - use Generate next to the private key';
  if (!REALITY_KEY.test(String(r.privateKey).trim())) {
    return 'that REALITY private key is not a valid key - press Generate to make a new pair';
  }
  for (const id of r.shortIds || []) {
    const short = String(id).trim();
    if (!short) continue;                        // an empty short ID is allowed
    if (!REALITY_SHORT_ID.test(short) || short.length > 16 || short.length % 2 !== 0) {
      return `"${short}" is not a usable REALITY short ID - it must be an even number of hex digits (0-9, a-f), up to 16`;
    }
  }
  return '';
}

// Stage credentials on copies so a failed apply can restore existing accounts.
function prepareMembers(inb, members, attach = false) {
  const originals = db.data.clients;
  const selected = new Set(members);
  const clients = originals.map(c => selected.has(c) ? { ...c } : c);
  for (let index = 0; index < clients.length; index++) {
    const c = clients[index];
    if (c === originals[index]) continue;
    if (attach && !membership.isOn(c, inb.id)) membership.addInbound(c, inb.id);
    if (inb.protocol === 'wireguard') peers.provision(c, clients);
    if (inb.protocol === 'shadowsocks') ssKeys.provision(c, [inb]);
  }
  const rollback = new Map();
  for (let index = 0; index < clients.length; index++) {
    if (clients[index] !== originals[index]) rollback.set(clients[index], originals[index]);
  }
  db.data.clients = clients;
  return () => {
    db.data.clients = db.data.clients.map(c => rollback.get(c) || c);
  };
}

function inboundMissing(inb, previous) {
  if (inb.protocol === 'shadowsocks' && inb.method === '2022-blake3-chacha20-poly1305') {
    return 'Multi-user Shadowsocks 2022 requires AES-128-GCM or AES-256-GCM';
  }
  if (inb.protocol === 'shadowsocks') {
    const changedSize = previous && previous.method !== inb.method &&
      inb.password === previous.password && isSS2022(inb.method) &&
      (!isSS2022(previous.method) || ssKeys.keySize(previous.method) !== ssKeys.keySize(inb.method));
    if (!inb.password || changedSize) inb.password = ssKey(inb.method);
    if (isSS2022(inb.method) && !ssKeys.validKey(inb.password, ssKeys.keySize(inb.method))) {
      return 'Invalid Shadowsocks server key for this cipher. Use Generate.';
    }
  }
  if (inb.protocol === 'wireguard' && !inb.wgPrivateKey) {
    inb.wgPrivateKey = crypto.randomBytes(32).toString('base64');
  }
  if (inb.security === 'reality' && !['wireguard', 'mtproto'].includes(inb.protocol)) return realityProblem(inb.reality);
  return '';
}

/**
 * Settle an MTProto inbound's disguise and key.
 *
 * Kept out of the big field list because it is the one field that is derived
 * rather than copied: the domain is encoded inside the secret, so the two
 * cannot be set independently, and a secret arriving from a form would be a
 * secret nobody had checked.
 */
function settleMtproto(inb, body) {
  if (inb.protocol !== 'mtproto') return '';
  const asked = String(body.mtDomain || inb.mtDomain || '').trim();
  const domain = mtproto.cleanDomain(asked || mtproto.DEFAULT_DOMAIN);
  if (!domain) return 'that is not a domain name for the Telegram proxy to imitate';
  inb.mtDomain = domain;

  /* mtg takes a literal address in bind-to and nothing else. Caught here so
     it is a message on the form rather than a proxy that quietly never runs. */
  try { mtproto.bindHost(inb); } catch (err) { return err.message; }

  const carried = mtproto.domainOf(inb.mtSecret);
  /* a new key when asked for, when there is none, or when the disguise moved -
     the domain is inside the key, so those are the same event */
  if (body.mtNewSecret || !inb.mtSecret || carried !== domain) {
    inb.mtSecret = mtproto.makeSecret(domain);
  }
  return '';
}

function normalizeInbound(body, existing) {
  const inb = Object.assign({}, existing || {}, {
    remark: transfer.clean(body.remark ?? existing?.remark) || 'inbound',
    protocol: body.protocol || existing?.protocol || 'vless',
    port: Number(body.port || existing?.port || 0),
    listen: body.listen ?? existing?.listen ?? '0.0.0.0',
    network: body.network || existing?.network || 'tcp',
    security: body.security || existing?.security || 'none',
    wsPath: body.wsPath ?? existing?.wsPath ?? '/',
    wsHost: body.wsHost ?? existing?.wsHost ?? '',
    grpcServiceName: body.grpcServiceName ?? existing?.grpcServiceName ?? '',
    grpcMultiMode: !!(body.grpcMultiMode ?? existing?.grpcMultiMode),
    xhttpMode: body.xhttpMode ?? existing?.xhttpMode ?? 'auto',
    sni: body.sni ?? existing?.sni ?? '',
    fingerprint: body.fingerprint ?? existing?.fingerprint ?? 'chrome',
    certFile: body.certFile ?? existing?.certFile ?? '',
    keyFile: body.keyFile ?? existing?.keyFile ?? '',
    method: body.method ?? existing?.method ?? '2022-blake3-aes-128-gcm',
    password: body.password ?? existing?.password ?? '',
    udp: body.udp ?? existing?.udp ?? true,
    kcpSeed: body.kcpSeed ?? existing?.kcpSeed ?? '',
    kcpHeader: body.kcpHeader ?? existing?.kcpHeader ?? 'none',
    targetAddress: body.targetAddress ?? existing?.targetAddress ?? '127.0.0.1',
    targetPort: Number(body.targetPort ?? existing?.targetPort ?? 0),
    targetNetwork: body.targetNetwork ?? existing?.targetNetwork ?? 'tcp,udp',
    followRedirect: body.followRedirect ?? existing?.followRedirect ?? false,
    wgPrivateKey: body.wgPrivateKey ?? existing?.wgPrivateKey ?? '',
    wgMtu: Number(body.wgMtu ?? existing?.wgMtu ?? 1420),
    xhttpMaxUploadSize: body.xhttpMaxUploadSize ?? existing?.xhttpMaxUploadSize ?? '',
    xhttpMaxBufferedUpload: body.xhttpMaxBufferedUpload ?? existing?.xhttpMaxBufferedUpload ?? '',
    xhttpMinUploadInterval: body.xhttpMinUploadInterval ?? existing?.xhttpMinUploadInterval ?? '',
    xhttpMaxHeaderBytes: body.xhttpMaxHeaderBytes ?? existing?.xhttpMaxHeaderBytes ?? '',
    tlsMinVersion: body.tlsMinVersion ?? existing?.tlsMinVersion ?? '1.2',
    tlsMaxVersion: body.tlsMaxVersion ?? existing?.tlsMaxVersion ?? '1.3',
    cipherSuites: body.cipherSuites ?? existing?.cipherSuites ?? '',
    rejectUnknownSni: body.rejectUnknownSni ?? existing?.rejectUnknownSni ?? false,
    alpn: toList(body.alpn, existing?.alpn, ['h2', 'http/1.1']),
    curvePreferences: toList(body.curvePreferences, existing?.curvePreferences, []),
    masterKeyLog: body.masterKeyLog ?? existing?.masterKeyLog ?? '',
    echServerKeys: body.echServerKeys ?? existing?.echServerKeys ?? '',
    echConfigList: body.echConfigList ?? existing?.echConfigList ?? '',
    certContent: body.certContent ?? existing?.certContent ?? '',
    keyContent: body.keyContent ?? existing?.keyContent ?? '',
    ocspStapling: Number(body.ocspStapling ?? existing?.ocspStapling ?? 0),
    certUsage: body.certUsage ?? existing?.certUsage ?? 'encipherment',
    certOneTimeLoading: body.certOneTimeLoading ?? existing?.certOneTimeLoading ?? false,
    /* ---- MTProto: the disguise, and the key that carries it ----
       The secret is not taken from the form as a free string: it is built
       from the domain, because the domain lives inside it. `mtNewSecret`
       asks for a fresh one; otherwise the existing key is kept, so editing
       the name or the port of an inbound does not invalidate every link
       already handed out. */
    mtDomain: body.mtDomain ?? existing?.mtDomain ?? '',
    mtSecret: existing?.mtSecret ?? '',
    /* ---- MTProto: the dials that decide whether it connects at all ----
       Every one of these is a real key in mtg's own configuration; what they
       mean and why the defaults are what they are is in src/mtproto.js. They
       are carried through as written and sanitised there, in one place, so
       the config file is never built from a number nobody checked. */
    mtPreferIP: body.mtPreferIP ?? existing?.mtPreferIP ?? '',
    mtConcurrency: body.mtConcurrency ?? existing?.mtConcurrency ?? '',
    mtSkew: body.mtSkew ?? existing?.mtSkew ?? '',
    mtFallbackDC: body.mtFallbackDC ?? existing?.mtFallbackDC ?? true,
    mtFrontPort: body.mtFrontPort ?? existing?.mtFrontPort ?? '',
    mtFrontHost: body.mtFrontHost ?? existing?.mtFrontHost ?? '',
    mtDns: body.mtDns ?? existing?.mtDns ?? '',
    mtUpstream: body.mtUpstream ?? existing?.mtUpstream ?? '',
    mtAntiReplay: body.mtAntiReplay ?? existing?.mtAntiReplay ?? true,
    mtBlocklist: body.mtBlocklist ?? existing?.mtBlocklist ?? false,
    mtDebug: body.mtDebug ?? existing?.mtDebug ?? false,

    /* ---- the inbound's own cap and expiry, like 3x-ui's ---- */
    totalGB: Number(body.totalGB ?? existing?.totalGB ?? 0),
    expiryTime: body.expiryTime !== undefined
      ? (Number(body.expiryTime) || 0)
      : (body.expiryDays !== undefined
        ? (Number(body.expiryDays) > 0 ? Date.now() + Number(body.expiryDays) * 86400000 : 0)
        : Number(existing?.expiryTime ?? 0)),

    /* ---- raw TCP: proxy protocol and the HTTP disguise ---- */
    tcpAcceptProxyProtocol: body.tcpAcceptProxyProtocol ?? existing?.tcpAcceptProxyProtocol ?? false,
    tcpType: body.tcpType ?? existing?.tcpType ?? 'none',
    tcpRequest: body.tcpRequest ?? existing?.tcpRequest ?? { version: '1.1', method: 'GET', path: ['/'], headers: [] },
    tcpResponse: body.tcpResponse ?? existing?.tcpResponse ?? { version: '1.1', status: '200', reason: 'OK', headers: [] },

    /* ---- mKCP beyond the seed ---- */
    kcpMtu: Number(body.kcpMtu ?? existing?.kcpMtu ?? 0),
    kcpTti: Number(body.kcpTti ?? existing?.kcpTti ?? 0),
    kcpUplink: Number(body.kcpUplink ?? existing?.kcpUplink ?? 0),
    kcpDownlink: Number(body.kcpDownlink ?? existing?.kcpDownlink ?? 0),
    kcpCongestion: body.kcpCongestion ?? existing?.kcpCongestion ?? false,
    kcpReadBuffer: Number(body.kcpReadBuffer ?? existing?.kcpReadBuffer ?? 0),
    kcpWriteBuffer: Number(body.kcpWriteBuffer ?? existing?.kcpWriteBuffer ?? 0),

    /* ---- websocket / httpupgrade / xhttp extras ---- */
    wsAcceptProxyProtocol: body.wsAcceptProxyProtocol ?? existing?.wsAcceptProxyProtocol ?? false,
    wsHeartbeatPeriod: Number(body.wsHeartbeatPeriod ?? existing?.wsHeartbeatPeriod ?? 0),
    wsHeaders: body.wsHeaders ?? existing?.wsHeaders ?? [],
    grpcAuthority: body.grpcAuthority ?? existing?.grpcAuthority ?? '',
    xhttpStreamUpServerSecs: body.xhttpStreamUpServerSecs ?? existing?.xhttpStreamUpServerSecs ?? '',
    xhttpPaddingBytes: body.xhttpPaddingBytes ?? existing?.xhttpPaddingBytes ?? '',
    xhttpNoSSEHeader: body.xhttpNoSSEHeader ?? existing?.xhttpNoSSEHeader ?? false,

    /* ---- socket options ---- */
    sockoptEnabled: body.sockoptEnabled ?? existing?.sockoptEnabled ?? false,
    sockopt: Object.assign({
      mark: 0, tcpKeepAliveInterval: 0, tcpKeepAliveIdle: 0, tcpMaxSeg: 0,
      tcpUserTimeout: 0, tcpWindowClamp: 0, acceptProxyProtocol: false,
      tcpFastOpen: false, tcpMptcp: false, penetrate: false, V6Only: false,
      domainStrategy: '', tcpcongestion: '', tproxy: 'off',
      dialerProxy: '', interfaceName: ''
    }, existing?.sockopt || {}, body.sockopt || {}),

    /* ---- TLS extras ---- */
    tlsAllowInsecure: body.tlsAllowInsecure ?? existing?.tlsAllowInsecure ?? false,
    disableSystemRoot: body.disableSystemRoot ?? existing?.disableSystemRoot ?? false,
    enableSessionResumption: body.enableSessionResumption ?? existing?.enableSessionResumption ?? false,
    verifyPeerCertInNames: body.verifyPeerCertInNames ?? existing?.verifyPeerCertInNames ?? '',
    certBuildChain: body.certBuildChain ?? existing?.certBuildChain ?? false,
    echForceQuery: body.echForceQuery ?? existing?.echForceQuery ?? '',

    /* ---- per-protocol extras ---- */
    ssNetwork: body.ssNetwork ?? existing?.ssNetwork ?? 'tcp,udp',
    ssIvCheck: body.ssIvCheck ?? existing?.ssIvCheck ?? false,
    allowTransparent: body.allowTransparent ?? existing?.allowTransparent ?? false,
    portMap: body.portMap ?? existing?.portMap ?? [],
    wgNoKernelTun: body.wgNoKernelTun ?? existing?.wgNoKernelTun ?? false,
    fallbacks: body.fallbacks ?? existing?.fallbacks ?? [],

    /* ---- where the share link should point, when it is not this server ---- */
    externalProxy: body.externalProxy ?? existing?.externalProxy ?? [],

    sniffDestOverride: toList(body.sniffDestOverride, existing?.sniffDestOverride, ['http', 'tls', 'quic']),
    sniffMetadataOnly: body.sniffMetadataOnly ?? existing?.sniffMetadataOnly ?? false,
    sniffRouteOnly: body.sniffRouteOnly ?? existing?.sniffRouteOnly ?? false,
    address: body.address ?? existing?.address ?? '',
    sniffing: body.sniffing ?? existing?.sniffing ?? true,
    enable: body.enable ?? existing?.enable ?? true,
    reality: Object.assign({
      dest: 'www.cloudflare.com:443',
      serverNames: ['www.cloudflare.com'],
      privateKey: '', publicKey: '', shortIds: [''], fingerprint: 'chrome',
      show: false, xver: 0, maxTimeDiff: 0,
      minClientVer: '', maxClientVer: '', spiderX: '',
      mldsa65Seed: '', mldsa65Verify: ''
    }, existing?.reality || {}, body.reality || {})
  });

  if (Array.isArray(inb.reality.serverNames) === false) {
    inb.reality.serverNames = String(inb.reality.serverNames || '').split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(inb.reality.shortIds) === false) {
    inb.reality.shortIds = String(inb.reality.shortIds || '').split(',').map((s) => s.trim());
  }
  return inb;
}

router.get('/inbounds', (req, res) => {
  const d = db.data;
  /*
   * A reseller is shown the inbounds the leader gave them and no others, with
   * the counts worked out over their own clients. They were being handed the
   * whole list - every inbound on the server, how many clients were on it and
   * how much traffic it had moved - which is the leader's business and not
   * theirs. It is also what the client form reads, so this is what makes
   * "which of my inbounds" a question they can answer.
   */
  const mine = req.reseller
    ? resellers.inboundsOf(req.reseller, d.inbounds)
    : d.inbounds;
  /* the leader counts their own, with the reseller panels' customers counted
     beside them rather than mixed in - the Clients page no longer shows those,
     and a count here that included them would disagree with it */
  const pool = req.reseller
    ? resellers.clientsOf(req.reseller)
    : d.clients.filter((c) => !c.resellerId);
  const theirs = req.reseller ? [] : d.clients.filter((c) => c.resellerId);
  res.json(mine.map((inb) => {
    const clients = membership.clientsOn(pool, inb.id);
    const sold = membership.clientsOn(theirs, inb.id);
    return Object.assign({}, inb, {
      clientCount: clients.length,
      resellerCount: sold.length,
      up: clients.reduce((a, c) => a + (c.up || 0), 0) + sold.reduce((a, c) => a + (c.up || 0), 0),
      down: clients.reduce((a, c) => a + (c.down || 0), 0) + sold.reduce((a, c) => a + (c.down || 0), 0)
    });
  }));
});

router.post('/inbounds', async (req, res) => {
  const body = req.body || {};
  const inb = normalizeInbound(body, null);
  const mtBad = settleMtproto(inb, body);
  if (mtBad) return bad(res, mtBad);
  if (!inb.port || inb.port < 1 || inb.port > 65535) return bad(res, 'port must be between 1 and 65535');
  const clash = portConflict(inb.port, inb.listen, null, inb);
  if (clash) return bad(res, clash);
  inb.id = db.id();
  inb.tag = `inbound-${inb.port}-${inb.id.slice(0, 4)}`;
  inb.createdAt = Date.now();

  const missing = inboundMissing(inb);
  if (missing) return bad(res, missing);

  db.data.inbounds.push(inb);
  db.saveNow();
  const applied = await xray.apply();
  if (!applied.ok) {
    db.data.inbounds = db.data.inbounds.filter((i) => i.id !== inb.id);
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('inbound', `created ${inb.protocol} inbound on port ${inb.port}`);
  /*
   * And open the port. Xray is listening on it either way, but a host with ufw
   * on drops everything that arrives for a port nobody allowed - which looked,
   * from the panel, like a perfectly healthy inbound that no client could
   * reach. Reported back rather than thrown: an inbound that exists and works
   * from inside the box is not a failed create.
   */
  const fw = await firewall.sync(db).catch(() => null);
  res.json(Object.assign({}, inb, { firewall: firewallNote(fw, inb.port) }));
});

router.put('/inbounds/:id', async (req, res) => {
  const d = db.data;
  const idx = d.inbounds.findIndex((i) => i.id === req.params.id);
  if (idx < 0) return bad(res, 'inbound not found', 404);
  const before = d.inbounds[idx];
  const updated = normalizeInbound(req.body || {}, before);
  updated.id = before.id;
  updated.tag = before.tag;
  const mtBad = settleMtproto(updated, req.body || {});
  if (mtBad) return bad(res, mtBad);
  const clash = portConflict(updated.port, updated.listen, updated.id, updated);
  if (clash) return bad(res, clash);
  /* the same rules as on create: xray would refuse the whole config over one of
     these, and its own message names none of them in words anybody can act on */
  const missing = inboundMissing(updated, before);
  if (missing) return bad(res, missing);
  let undo;
  try {
    if (['shadowsocks', 'wireguard'].includes(updated.protocol)) {
      undo = prepareMembers(updated, membership.clientsOn(d.clients, updated.id));
    }
  } catch (err) { return bad(res, err.message); }
  d.inbounds[idx] = updated;
  db.saveNow();
  const applied = await xray.apply();
  if (!applied.ok) {
    undo?.();
    d.inbounds[idx] = before;
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('inbound', `updated inbound ${updated.remark}`);
  // the port may have moved; the new one has to be opened too
  const fw = await firewall.sync(db).catch(() => null);
  res.json(Object.assign({}, updated, { firewall: firewallNote(fw, updated.port) }));
});

router.delete('/inbounds/:id', async (req, res) => {
  const d = db.data;
  const inb = d.inbounds.find((i) => i.id === req.params.id);
  if (!inb) return bad(res, 'inbound not found', 404);
  /*
   * By default the clients outlive it. Deleting an inbound used to delete
   * everybody on it, which is not what "delete this inbound" means to anyone:
   * the people, their quotas and - above all - their subId stay, so a new
   * inbound can take them over and every subscription link they hold keeps
   * working. ?withClients=1 is the admin saying otherwise, in so many words.
   */
  const withClients = ['1', 'true', 'yes'].includes(String(req.query.withClients || ''));
  d.inbounds = d.inbounds.filter((i) => i.id !== inb.id);

  let detached = 0;
  let deleted = 0;
  if (withClients) {
    /*
     * Only the people who had nowhere else to go. A client attached to this
     * inbound and to others is still a working client afterwards, so deleting
     * it along with the inbound would throw away a config that still has a way
     * in - it loses this one inbound and keeps the rest.
     */
    const doomed = membership.clientsOn(d.clients, inb.id)
      .filter((c) => membership.inboundIdsOf(c).length === 1);
    const doomedIds = new Set(doomed.map((c) => c.id));
    deleted = doomed.length;
    for (const c of doomed) online.forget(xray.clientTag(c));
    d.clients = d.clients.filter((c) => !doomedIds.has(c.id));
    detached = membership.forgetInbound(d.clients, inb.id);
  } else {
    detached = membership.forgetInbound(d.clients, inb.id);
  }

  /* off every reseller's pick as well; their clients just lost it above */
  for (const r of (d.resellers || [])) {
    const ids = resellers.inboundIdsOf(r);
    if (ids.includes(inb.id)) resellers.setInbounds(r, ids.filter((id) => id !== inb.id));
  }
  db.saveNow();
  await xray.apply();
  const parts = [];
  if (deleted) parts.push(`${deleted} client(s) deleted with it`);
  if (detached) parts.push(`${detached} client(s) kept, taken off this inbound`);
  const fate = parts.length ? ` - ${parts.join(', ')}` : '';
  logEvent('inbound', `deleted inbound ${inb.remark}${fate}`);
  res.json({ ok: true, detached, deleted });
});

/**
 * Put clients on this inbound, or take them off it.
 *
 * A client can sit on as many inbounds as you like, and every one of them
 * carries that client - so attaching adds this inbound to whatever the client
 * already had rather than moving it here. Nothing touches their subId, so a
 * subscription link that was working before keeps working afterwards, and it
 * simply grows a config for each inbound the client is now on.
 */
router.post('/inbounds/:id/attach', async (req, res) => {
  const d = db.data;
  const inb = d.inbounds.find((i) => i.id === req.params.id);
  if (!inb) return bad(res, 'inbound not found', 404);

  const body = req.body || {};
  const wanted = body.all
    ? d.clients
    : d.clients.filter((c) => (body.clientIds || []).includes(c.id));
  if (!wanted.length) return bad(res, 'no clients to attach');

  const moved = wanted.filter(c => !membership.isOn(c, inb.id)).length;
  let undo;
  try { undo = prepareMembers(inb, wanted, true); }
  catch (err) { return bad(res, err.message); }
  db.saveNow();
  const applied = await xray.apply();
  if (!applied.ok) {
    undo();
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('client', `attached ${moved} client(s) to ${inb.remark}`);
  res.json({ ok: true, moved });
});

router.post('/inbounds/:id/detach', async (req, res) => {
  const d = db.data;
  const inb = d.inbounds.find((i) => i.id === req.params.id);
  if (!inb) return bad(res, 'inbound not found', 404);

  const body = req.body || {};
  const mine = membership.clientsOn(d.clients, inb.id);
  const wanted = body.all ? mine : mine.filter((c) => (body.clientIds || []).includes(c.id));
  for (const client of wanted) membership.removeInbound(client, inb.id);
  db.saveNow();
  await xray.apply();
  logEvent('client', `detached ${wanted.length} client(s) from ${inb.remark}`);
  res.json({ ok: true, moved: wanted.length });
});

router.post('/inbounds/:id/toggle', async (req, res) => {
  const inb = db.data.inbounds.find((i) => i.id === req.params.id);
  if (!inb) return bad(res, 'inbound not found', 404);
  inb.enable = inb.enable === false;
  db.saveNow();
  await xray.apply();
  if (inb.enable !== false) await firewall.sync(db).catch(() => null);
  /* a Telegram proxy that was switched on and did not come up says why,
     here, rather than leaving the admin to press the switch again */
  if (inb.protocol === 'mtproto' && inb.enable !== false) {
    try {
      const why = await mtproto.diagnose(inb);
      if (!why.running) return res.json(Object.assign({}, inb, { proxyDown: why.reason || 'it did not start' }));
    } catch (_) { /* the row will show it */ }
  }
  res.json(inb);
});

/** Values the inbound form can generate on demand, one field at a time. */
router.get('/generate/:kind', async (req, res) => {
  const kind = req.params.kind;
  if (kind === 'uuid') return res.json({ value: crypto.randomUUID() });
  if (kind === 'password') return res.json({ value: randomPass() });
  if (kind === 'shortid') {
    // REALITY short IDs are hex, 0-8 bytes; 8 hex chars is the common choice
    return res.json({ value: crypto.randomBytes(4).toString('hex') });
  }
  if (kind === 'sskey') {
    return res.json({ value: ssKey(String(req.query.method || '')) });
  }
  if (kind === 'ech') {
    // a missing SNI is the caller's mistake, not the server's
    if (!String(req.query.sni || '').trim()) {
      return bad(res, 'fill in the SNI first, then generate the ECH keys');
    }
    try {
      return res.json(await xray.generateECH(req.query.sni));
    } catch (err) {
      return bad(res, err.message, 500);
    }
  }
  if (kind === 'reality') {
    try {
      const keys = await xray.generateReality();
      return res.json(keys);
    } catch (err) {
      return bad(res, `xray could not generate a key pair: ${err.message}`, 500);
    }
  }
  if (kind === 'wireguard') {
    // x25519 private key; the peer supplies its own public key
    return res.json({ value: crypto.randomBytes(32).toString('base64') });
  }
  return bad(res, `nothing to generate for "${kind}"`);
});

router.get('/reality-keys', async (req, res) => {
  try {
    res.json(await xray.generateReality());
  } catch (err) {
    bad(res, `xray binary unavailable: ${err.message}`, 500);
  }
});

/* ------------------------- import / export ------------------------------ */

/** Every share link for one inbound, newest client last. */
function inboundLinks(inb) {
  return membership.clientsOn(db.data.clients, inb.id)
    .map((c) => links.buildLink(inb, c))
    .filter(Boolean);
}

router.get('/inbounds/:id/export', (req, res) => {
  const inb = db.data.inbounds.find((i) => i.id === req.params.id);
  if (!inb) return bad(res, 'inbound not found', 404);
  const clients = membership.clientsOn(db.data.clients, inb.id);
  /*
   * Both shapes, because the two things you might do with it want different
   * ones: reading it, or pasting it where another panel's export would go,
   * wants the objects 3x-ui's own export prints; posting it to that panel's
   * API wants them encoded as strings, which is how its Go model is declared.
   */
  res.json({
    panel: JSON.stringify(transfer.exportInbound(inb, clients, { asObjects: true }), null, 2),
    api: JSON.stringify(transfer.exportInbound(inb, clients), null, 2),
    clients: clients.length
  });
});

router.post('/inbounds/import', async (req, res) => {
  const body = req.body || {};
  // the panel sends what was pasted into the box; an object still works
  let source = body;
  if (typeof body.text === 'string') {
    try { source = JSON.parse(body.text); } catch (_) { return bad(res, 'that is not valid JSON'); }
  }

  let parsed;
  try {
    parsed = transfer.importInbound(source);
  } catch (err) {
    return bad(res, err.message);
  }
  const { inbound, clients } = parsed;

  if (!inbound.port || inbound.port < 1 || inbound.port > 65535) {
    return bad(res, 'there is no usable port in that text');
  }
  const clash = portConflict(inbound.port, inbound.listen, null, inbound);
  if (clash) return bad(res, clash);

  /*
   * A client name is unique among one owner's clients. Renaming people silently
   * would break the links they already hold, so by default a clash stops the
   * import; `replace` is for the case the admin means - the same people, moved
   * here. An import is the leader's, so a reseller's client of the same name is
   * not in the way.
   */
  const taken = new Set(db.data.clients.filter((c) => !c.resellerId).map((c) => c.email));
  const collisions = clients.filter((c) => taken.has(c.email)).map((c) => c.email);
  if (collisions.length && !body.replace) {
    return bad(res, `these client names already exist: ${collisions.slice(0, 5).join(', ')}${collisions.length > 5 ? '…' : ''}. Tick "replace" to move them here.`);
  }
  if (collisions.length) {
    const names = new Set(collisions);
    db.data.clients = db.data.clients.filter((c) => c.resellerId || !names.has(c.email));
  }

  inbound.id = db.id();
  inbound.tag = `inbound-${inbound.port}-${inbound.id.slice(0, 4)}`;
  inbound.createdAt = Date.now();
  const stored = clients.map((c) => membership.setInbounds(Object.assign(c, {
    id: db.id(),
    createdAt: Date.now()
  }), [inbound.id]));

  db.data.inbounds.push(inbound);
  db.data.clients.push(...stored);
  db.saveNow();

  const applied = await xray.apply();
  if (!applied.ok) {
    db.data.inbounds = db.data.inbounds.filter((i) => i.id !== inbound.id);
    db.data.clients = db.data.clients.filter((c) => !membership.isOn(c, inbound.id));
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('inbound', `imported ${inbound.protocol} inbound on port ${inbound.port} with ${stored.length} client(s)`);
  const fw = await firewall.sync(db).catch(() => null);
  res.json({
    ok: true,
    inbound,
    firewall: firewallNote(fw, inbound.port),
    clients: stored.length,
    replaced: collisions.length,
    // worth saying out loud: their address was not one this machine can bind
    movedAddress: inbound.address || ''
  });
});

/** Share links as plain text, for one inbound or for all of them. */
router.get('/urls', (req, res) => {
  const wanted = req.query.inboundId;
  const list = db.data.inbounds
    .filter((inb) => !wanted || inb.id === wanted)
    .flatMap(inboundLinks);
  res.type('text/plain').send(list.join('\n'));
});

/** Subscription URLs, one per client. */
router.get('/sub-urls', (req, res) => {
  const wanted = req.query.inboundId;
  const seen = new Set();
  const list = [];
  for (const c of db.data.clients) {
    if (wanted && !membership.isOn(c, wanted)) continue;
    if (!c.subId || seen.has(c.subId)) continue;
    seen.add(c.subId);
    list.push(`${c.email}: ${subUrl(c.subId)}`);
  }
  res.type('text/plain').send(list.join('\n'));
});

/** Zero the counters of every client of an inbound, or of all inbounds. */
router.post('/inbounds/reset-traffic', async (req, res) => {
  const wanted = req.body && req.body.inboundId;
  let count = 0;
  for (const c of db.data.clients) {
    if (wanted && !membership.isOn(c, wanted)) continue;
    c.up = 0;
    c.down = 0;
    c.autoDisabled = false;
    count += 1;
  }
  db.saveNow();
  await xray.apply();
  logEvent('client', `reset traffic for ${count} client(s)`);
  res.json({ ok: true, count });
});

/* -------------------------------- clients ------------------------------- */

/*
 * Whose client is this? The leader owns everything; a reseller owns what they
 * sold. Answering "not found" rather than "not yours" keeps one reseller from
 * learning that another reseller's client exists by guessing at ids.
 */
function owns(req, client) {
  if (!req.reseller) return true;
  return client.resellerId === req.reseller.id;
}

/**
 * Is this client name free?
 *
 * A name belongs to whoever made it. The leader's "ali" and a reseller's "ali"
 * are two different people who have never met, and neither panel has any
 * business telling the other what to call its customers - so the check is
 * against the clients of the same owner and nobody else's.
 *
 * Xray is not the reason the rule existed: what goes into its config is
 * clientTag(), which carries the client's own id and so is unique whatever the
 * name. The one place a name really is an identifier is SOCKS and HTTP, where
 * it is the login the client types, and there it has to be free on that
 * inbound no matter who owns it.
 *
 * Returns the complaint, or '' when the name may be used.
 */
function nameTaken(client, inbound, ignoreId) {
  const name = client.email;
  const mine = String(client.resellerId || '');
  const others = db.data.clients.filter((c) => c.id !== ignoreId);

  if (others.some((c) => c.email === name && String(c.resellerId || '') === mine)) {
    return 'that client name is already in use';
  }
  const protocol = inbound && inbound.protocol;
  if ((protocol === 'socks' || protocol === 'http')
      && others.some((c) => c.email === name && membership.isOn(c, inbound.id))) {
    return 'on a SOCKS or HTTP inbound the name is the login, so it has to be free on that inbound';
  }
  return '';
}

/**
 * Which inbounds does this request want the client on?
 *
 * `inboundIds` is the whole list and replaces whatever the client had. A lone
 * `inboundId` - what the Telegram bot, the reseller panel and any older caller
 * of this API send - means that one inbound and nothing else. Neither given
 * leaves the client where it was. Ids of inbounds that no longer exist are
 * dropped here, so a stale form cannot attach anyone to a hole.
 */
function wantedInbounds(body, existing) {
  /*
   * Only inbounds that have client accounts at all.
   *
   * A Telegram proxy is one secret on one port that everybody shares - there
   * is no per-client anything to attach somebody to, and a client carrying it
   * would be a client with a way in that does not exist. The page does not
   * offer it; this is why it would not matter if it did.
   */
  const known = new Set(db.data.inbounds
    .filter((i) => xray.CLIENT_PROTOCOLS.includes(i.protocol))
    .map((i) => i.id));
  let ids;
  if (Array.isArray(body.inboundIds)) ids = body.inboundIds;
  else if (body.inboundId !== undefined) ids = [body.inboundId];
  else ids = membership.inboundIdsOf(existing);
  return ids.filter((id) => known.has(id));
}

/**
 * A Telegram id is digits. The admin may well paste "id123456", "#id123456"
 * or the whole line the bot printed, so the digits are taken out of whatever
 * arrives rather than the value being refused.
 */
function tgIdOf(raw) {
  const digits = String(raw == null ? '' : raw).replace(/\D/g, '');
  return digits.slice(0, 20);
}

/**
 * A Telegram username, without the @ and without the rest of a link, so that
 * pasting t.me/someone or @someone or someone all come to the same thing.
 */
function tgNameOf(raw) {
  return String(raw == null ? '' : raw)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^(t\.me|telegram\.me)\//i, '')
    .replace(/^@+/, '')
    .replace(/[^A-Za-z0-9_]/g, '')
    .slice(0, 32);
}

function normalizeClient(body, existing, inbound) {
  const startAfterFirstUse = !!(body.startAfterFirstUse ?? existing?.startAfterFirstUse ?? false);
  const expiryDays = Math.max(0, Number(body.expiryDays ?? existing?.expiryDays ?? 0) || 0);
  const waiting = startAfterFirstUse && !(existing && existing.startedAt);
  const expiryTime = body.expiryTime !== undefined
    ? (Number(body.expiryTime) || 0)
    : (body.expiryDays !== undefined
      ? (!waiting && expiryDays > 0 ? Date.now() + expiryDays * 86400000 : 0)
      : Number(existing?.expiryTime ?? 0));

  const c = Object.assign({}, existing || {}, {
    // a newline in a name makes the export unreadable to other panels
    email: transfer.clean(body.email ?? existing?.email),
    uuid: body.uuid || existing?.uuid || crypto.randomUUID(),
    password: body.password || existing?.password || randomPass(),
    flow: body.flow ?? existing?.flow ?? '',
    totalGB: Number(body.totalGB ?? existing?.totalGB ?? 0),
    expiryTime,
    /*
     * Sold but not started. Somebody who buys on Monday and installs on Friday
     * has lost four days of a month they paid for, so the clock can be left
     * unwound until the config is first used: expiryDays is held here and
     * turned into a real expiryTime the moment traffic first moves.
     */
    resellerId: body.resellerId ?? existing?.resellerId ?? '',
    /* what the reseller paid for this client, in money rather than gigabytes:
       it is what a refund is a share of, and it survives a price change */
    cost: Math.max(0, Math.round(Number(body.cost ?? existing?.cost ?? 0)) || 0),
    startAfterFirstUse,
    expiryDays,
    /* set when a sale was reversed; turning the client back on clears it */
    blockedReason: body.blockedReason ?? existing?.blockedReason ?? '',
    /* the free sample, marked so the bot can tell it has already given one -
       this list is explicit, so a flag that is not named here is dropped */
    isTrial: !!(body.isTrial ?? existing?.isTrial ?? false),
    limitIp: Number(body.limitIp ?? existing?.limitIp ?? 0),
    tgId: tgIdOf(body.tgId ?? existing?.tgId),
    /* the @name, kept beside the numeric id so the admin has something they
       can actually open a chat with; the id alone is not clickable anywhere */
    tgUsername: tgNameOf(body.tgUsername ?? existing?.tgUsername),
    comment: transfer.clean(body.comment ?? existing?.comment),
    wgPublicKey: body.wgPublicKey ?? existing?.wgPublicKey ?? '',
    wgAllowedIPs: Array.isArray(body.wgAllowedIPs)
      ? body.wgAllowedIPs
      : (body.wgAllowedIPs !== undefined
        ? String(body.wgAllowedIPs).split(',').map((s) => s.trim()).filter(Boolean)
        : (existing?.wgAllowedIPs ?? [])),
    enable: body.enable ?? existing?.enable ?? true,
    subId: body.subId || existing?.subId || randomPass(8)
  });
  /*
   * Every inbound this client is on. The inbound the request was made against
   * leads the list and so becomes the primary, which is the one the per-client
   * protocol rules below are decided by and the one a single link points at.
   *
   * And when the request names none at all, that inbound IS the list. Callers
   * that pass the inbound as an argument and nothing in the body - the bot
   * selling a plan, the bot handing out a test config - were getting a client
   * on no inbound whatever: Xray never heard of it, its subscription came back
   * empty, and what the buyer was sold would not import into anything.
   */
  const ids = wantedInbounds(body, existing);
  const lead = inbound && (ids.includes(inbound.id) || !ids.length) ? [inbound.id] : [];
  membership.setInbounds(c, [...lead, ...ids]);

  const assigned = membership.inboundsOf(c, db.data.inbounds);
  if (assigned.some(i => i.protocol === 'wireguard')) {
    peers.provision(c, db.data.clients);
  }
  // xtls-rprx-vision only makes sense on raw TCP with TLS or REALITY
  if (c.flow && !(inbound.protocol === 'vless' && (inbound.network || 'tcp') === 'tcp')) c.flow = '';
  // an ss-2022 user key must be base64 of the cipher's exact key size
  if (inbound.protocol === 'shadowsocks' && isSS2022(inbound.method) && !body.password && !existing?.password) {
    if (!existing || !existing.ssMethod || existing.ssMethod !== inbound.method) {
      c.password = ssKey(inbound.method);
      c.ssMethod = inbound.method;
    }
  }
  ssKeys.provision(c, assigned);
  return c;
}

/**
 * Whose clients these are.
 *
 * A reseller panel's customers belong to that panel, not to the leader's own
 * list. They were in it - every client anybody had ever sold was in one list -
 * so the leader's Clients page filled up with people they had never sold to,
 * cannot price, and have no business renaming or deleting. The reseller's own
 * page shows them, and so does the Their clients tab on the reseller's entry
 * in Admins, which is where somebody goes to deal with that panel.
 *
 * `?all=1` puts them back for a caller that really does want every client on
 * the server - nothing in the panel asks for it today, and the counts on the
 * dashboard say how many there are rather than hiding them.
 */
function visibleClients(req, list) {
  if (req.reseller) return list.filter((c) => c.resellerId === req.reseller.id);
  if (String(req.query.all || '') === '1') return list;
  return list.filter((c) => !c.resellerId);
}

router.get('/clients', (req, res) => {
  const d = db.data;
  let list = req.query.inboundId
    ? membership.clientsOn(d.clients, req.query.inboundId)
    : d.clients;
  list = visibleClients(req, list);
  res.json(list.map((c) => {
    const mine = membership.inboundsOf(c, d.inbounds);
    const inb = mine[0];
    const live = online.forTag(xray.clientTag(c));
    const seats = xray.ipSeats(c);
    const rate = xray.rateFor(c.id);
    const { wgSecret, ...summary } = c;
    return Object.assign({}, summary, {
      inboundIds: membership.inboundIdsOf(c),
      inboundRemark: inb ? inb.remark : 'not attached',
      /* one entry per inbound the client is on, each with its own link: the
         page draws them all, because every one of them is a way in */
      inbounds: mine.map((i) => ({
        id: i.id,
        remark: i.remark,
        protocol: i.protocol,
        port: i.port,
        enable: i.enable !== false,
        managedPeer: i.protocol === 'wireguard' && !!c.wgSecret,
        link: links.buildLink(i, c)
      })),
      protocol: inb ? inb.protocol : '',
      expired: xray.isExpired(c),
      depleted: xray.isOverQuota(c),
      overIps: seats.blocked.length > 0,
      link: inb ? links.buildLink(inb, c) : '',
      /* what the copy key hands over: a subscription link keeps working when
         the config behind it is changed, where a pasted vless:// does not */
      subLink: c.subId ? subUrl(c.subId) : '',
      // moving traffic right now counts as online even before a new connection
      // shows up in the access log, which is only read every ten seconds
      online: live.online || rate.up + rate.down > 0,
      /* when this client last had a connection accepted. Zero means the panel
         has never seen one - a config that was made and never used */
      lastSeen: live.lastSeen || 0,
      speed: { up: Math.round(rate.up), down: Math.round(rate.down) },
      /* each address marked with whether it holds a seat, so the panel can
         show what is being served and what is being refused rather than
         leaving the admin to work it out from a count */
      ips: live.ips.map((entry) => Object.assign({}, entry, {
        blocked: seats.blocked.includes(entry.ip),
        exempt: seats.exempt.includes(entry.ip)
      })),
      ipCount: live.ips.length,
      ipBlocked: seats.blocked.length
    });
  }));
});

/**
 * Add a client to an inbound and push the new Xray config, rolling the client
 * back if Xray refuses it. Shared with the Telegram bot, which sells the same
 * thing this route creates by hand.
 */
async function createClient(inbound, body) {
  const client = normalizeClient(body, null, inbound);
  if (!client.email) throw new Error('a client name (email) is required');
  const clash = nameTaken(client, inbound, null);
  if (clash) throw new Error(clash);
  client.id = db.id();
  client.up = 0;
  client.down = 0;
  client.createdAt = Date.now();
  db.data.clients.push(client);
  db.saveNow();

  const applied = await xray.apply();
  if (!applied.ok) {
    db.data.clients = db.data.clients.filter((c) => c.id !== client.id);
    db.saveNow();
    await xray.apply();
    throw new Error(applied.error);
  }
  logEvent('client', `added client ${client.email} to ${inbound.remark}`);
  return Object.assign({}, client, { link: links.buildLink(inbound, client) });
}

/** The inbounds a reseller's clients go on: the leader's pick that still exists and takes clients. */
function resellerInbounds(reseller) {
  const live = new Map(db.data.inbounds.map((i) => [i.id, i]));
  return resellers.inboundIdsOf(reseller)
    .filter((id) => live.has(id) && xray.CLIENT_PROTOCOLS.includes(live.get(id).protocol));
}

router.post('/clients', async (req, res) => {
  const body = req.body || {};
  /* what a client cost is decided here and nowhere else - a reseller who could
     set it in the form could name their own refund */
  delete body.cost;

  /*
   * A reseller does not choose an inbound and does not choose to pay nothing:
   * the inbound is the one the leader put them on, and the quota is what their
   * balance is spent on. Both are settled here rather than trusted from the
   * form, which is the only place it can be settled safely.
   */
  let charged = null;
  if (req.reseller) {
    const gb = Number(body.totalGB) || 0;
    if (gb <= 0 && !req.reseller.allowUnlimited) return bad(res, 'set a quota - an unlimited client cannot be sold from this panel');
    /*
     * A reseller sells on the inbounds the leader gave them - all of them,
     * for every client, and nothing they can change. The leader picks them
     * for the whole panel, and a change to that pick reaches every client the
     * panel has (resellers.syncClients). Whatever the form sent is ignored.
     */
    body.inboundIds = resellerInbounds(req.reseller);
    body.inboundId = body.inboundIds[0] || '';
    body.resellerId = req.reseller.id;
    const bill = resellers.charge(req.reseller, gb, `client ${body.email || ''}`.trim());
    if (!bill.ok) return bad(res, bill.error);
    charged = bill.cost;
    // kept on the client so deleting it can give back exactly the unused share
    body.cost = bill.cost;
  }

  const inb = db.data.inbounds.find((i) => i.id === wantedInbounds(body, null)[0]);
  if (!inb) {
    if (charged) resellers.adjust(req.reseller, charged, 'refund - inbound missing');
    return bad(res, req.reseller ? 'this panel has no inbounds set up yet - talk to whoever sold it to you' : 'inbound not found', 404);
  }

  try {
    const made = await createClient(inb, body);
    delete made.wgSecret;
    if (req.reseller) made.balance = req.reseller.balance;
    res.json(made);
  } catch (err) {
    // the money goes back if the client did not happen
    if (charged) resellers.adjust(req.reseller, charged, 'refund - client not created');
    bad(res, err.message);
  }
});

router.put('/clients/:id', async (req, res) => {
  const d = db.data;
  const idx = d.clients.findIndex((c) => c.id === req.params.id);
  if (idx < 0) return bad(res, 'client not found', 404);
  const before = d.clients[idx];
  if (!owns(req, before)) return bad(res, 'client not found', 404);
  // as on create: never from the form (normalizeClient keeps what is stored)
  if (req.body) delete req.body.cost;

  /* raising a quota costs the difference; lowering one gives it back, because
     otherwise a reseller who mistypes a number has simply lost the money */
  if (req.reseller) {
    const wasGB = Number(before.totalGB) || 0;
    const nowGB = Number(req.body.totalGB ?? wasGB) || 0;
    if (nowGB <= 0 && !req.reseller.allowUnlimited) return bad(res, 'set a quota - an unlimited client cannot be sold from this panel');
    if (nowGB > wasGB) {
      const bill = resellers.charge(req.reseller, nowGB - wasGB, `${before.email}: quota raised`);
      if (!bill.ok) return bad(res, bill.error);
      req.body.cost = Math.round((Number(before.cost) || 0) + bill.cost);
    } else if (nowGB <= 0 && wasGB > 0) {
      resellers.refundClient(before, `${before.email}: switched to unlimited`);
      req.body.cost = 0;
    } else if (nowGB < wasGB) {
      /* never more than was paid for it: a client made while the panel was
         not billed (an unlimited balance) cost nothing, and lowering its quota
         later must not hand back money that never went in */
      const paid = Math.max(0, Math.round(Number(before.cost) || 0));
      const back = Math.min(paid, resellers.costOf(wasGB - nowGB, req.reseller));
      if (back > 0) resellers.adjust(req.reseller, back, `${before.email}: quota lowered`);
      req.body.cost = Math.max(0, Math.round((Number(before.cost) || 0) - back));
    }
    /* the same on an edit: always the panel's inbounds, never the form's */
    req.body.inboundIds = resellerInbounds(req.reseller);
    req.body.inboundId = req.body.inboundIds[0] || '';
    req.body.resellerId = req.reseller.id;
  }
  /* the leader editing an admin panel's client: its inbounds stay the ones
     picked for that admin, whatever the form sent */
  if (!req.reseller && before.resellerId) {
    const owner = resellers.byId(before.resellerId);
    const theirs = owner ? resellerInbounds(owner) : [];
    if (theirs.length && req.body) {
      req.body.inboundIds = theirs;
      req.body.inboundId = theirs[0];
    }
  }
  const inb = d.inbounds.find((i) => i.id === wantedInbounds(req.body || {}, before)[0]);
  if (!inb) return bad(res, 'inbound not found', 404);
  let updated;
  try { updated = normalizeClient(req.body || {}, before, inb); }
  catch (err) { return bad(res, err.message); }
  updated.id = before.id;
  const clash = nameTaken(updated, inb, updated.id);
  if (clash) return bad(res, clash);
  d.clients[idx] = updated;
  db.saveNow();
  const applied = await xray.apply();
  if (!applied.ok) {
    if (req.reseller && req.body.cost !== undefined) {
      const delta = Number(req.body.cost) - (Number(before.cost) || 0);
      if (delta) resellers.adjust(req.reseller, delta, 'quota change rolled back');
    }
    d.clients[idx] = before;
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('client', `updated client ${updated.email}`);
  res.json(Object.assign({}, updated, { wgSecret: undefined, link: links.buildLink(inb, updated) }));
});

router.delete('/clients/:id', async (req, res) => {
  const d = db.data;
  const client = d.clients.find((c) => c.id === req.params.id);
  if (!client || !owns(req, client)) return bad(res, 'client not found', 404);

  /* quota nobody used goes back to whoever paid for it - including when it is
     the leader doing the deleting, because it is still the reseller's money */
  const back = resellers.refundClient(client, `${client.email}: deleted with quota left`);

  d.clients = d.clients.filter((c) => c.id !== client.id);
  online.forget(xray.clientTag(client));
  db.saveNow();
  await xray.apply();
  logEvent('client', back.amount
    ? `deleted client ${client.email} - ${back.amount} returned to ${back.reseller.name}`
    : `deleted client ${client.email}`);
  res.json({ ok: true, refunded: back.amount, refundedGB: Math.round(back.gb * 100) / 100, balance: back.balance });
});

/*
 * Clearing out the dead wood. Picking off finished clients one row at a time is
 * the chore this replaces, so each scope is deliberately narrow and the server
 * decides who matches - the browser's copy of the list can be minutes old.
 */
const PURGE_SCOPES = {
  expired: { label: 'expired', match: (c) => xray.isExpired(c) },
  depleted: { label: 'out of quota', match: (c) => xray.isOverQuota(c) },
  finished: { label: 'expired or out of quota', match: (c) => xray.isExpired(c) || xray.isOverQuota(c) },
  disabled: { label: 'disabled', match: (c) => c.enable === false },
  all: { label: '', match: () => true }
};

router.post('/clients/purge', async (req, res) => {
  const body = req.body || {};
  const scope = PURGE_SCOPES[body.scope];
  if (!scope) return bad(res, `unknown scope - use one of ${Object.keys(PURGE_SCOPES).join(', ')}`);

  const d = db.data;
  const scoped = body.inboundId
    ? membership.clientsOn(d.clients, body.inboundId)
    : d.clients;
  /* a tidy-up sweeps what the person can see and nothing else: "delete every
     expired client" from the leader's page must not reach into a reseller's
     customers, who are not on that page and are not theirs to delete */
  const doomed = visibleClients(req, scoped).filter(scope.match);
  if (!doomed.length) return res.json({ ok: true, deleted: 0, names: [] });

  const ids = new Set(doomed.map((c) => c.id));
  // the same rule one at a time: nobody loses balance to a tidy-up
  let refunded = 0;
  for (const c of doomed) refunded += resellers.refundClient(c, `${c.email}: deleted with quota left`).amount;
  for (const c of doomed) online.forget(xray.clientTag(c));
  d.clients = d.clients.filter((c) => !ids.has(c.id));
  db.saveNow();
  await xray.apply();

  const names = doomed.map((c) => c.email);
  const kind = scope.label ? `${scope.label} ` : '';
  logEvent('client', `deleted ${doomed.length} ${kind}client(s): ${names.slice(0, 8).join(', ')}${names.length > 8 ? '\u2026' : ''}`);
  res.json({ ok: true, deleted: doomed.length, names, refunded });
});

router.post('/clients/:id/toggle', async (req, res) => {
  const client = db.data.clients.find((c) => c.id === req.params.id);
  if (!client || !owns(req, client)) return bad(res, 'client not found', 404);
  client.enable = client.enable === false;
  // switching one back on is the admin overruling whatever cut it off
  if (client.enable) client.blockedReason = '';
  db.saveNow();
  await xray.apply();
  res.json(client);
});

router.post('/clients/:id/reset-traffic', async (req, res) => {
  const client = db.data.clients.find((c) => c.id === req.params.id);
  if (!client || !owns(req, client)) return bad(res, 'client not found', 404);
  client.up = 0;
  client.down = 0;
  client.autoDisabled = false;
  db.saveNow();
  await xray.apply();
  logEvent('client', `reset traffic for ${client.email}`);
  res.json(client);
});

/**
 * What this client's traffic has been going to.
 *
 * The honest shape of it: connection counts per host, grouped into kinds, with
 * a note about what is missing. Xray's access log never records how much went
 * through a connection, so there is no byte figure to show per site and none
 * is invented - the client's total is what the panel measures, and this is
 * what that total was spent on.
 */
router.get('/clients/:id/sites', (req, res) => {
  const d = db.data;
  const client = d.clients.find((c) => c.id === req.params.id);
  if (!client) return bad(res, 'client not found', 404);

  const raw = online.sitesFor(xray.clientTag(client));
  const labels = sitekind.labels();
  const byKind = new Map();
  const byApp = new Map();

  const sites = raw.sites.map((site) => {
    const kind = sitekind.kindOf(site.host);
    const app = sitekind.appOf(site.host);

    const group = byKind.get(kind.kind) || { kind: kind.kind, label: kind.label, hits: 0, hosts: 0 };
    group.hits += site.hits;
    group.hosts++;
    byKind.set(kind.kind, group);

    /* one row per app rather than per CDN hostname: forty googlevideo.com
       machines are one thing to a person, and that thing is YouTube */
    const name = app || site.host;
    const entry = byApp.get(name) || { app: name, known: !!app, kind: kind.kind, kindLabel: kind.label, hits: 0, hosts: 0, at: 0 };
    entry.hits += site.hits;
    entry.hosts++;
    entry.at = Math.max(entry.at, site.at);
    byApp.set(name, entry);

    return {
      host: site.host,
      app,
      kind: kind.kind,
      kindLabel: kind.label,
      hits: site.hits,
      share: raw.hits ? (site.hits / raw.hits) * 100 : 0,
      at: site.at
    };
  });

  const kinds = [...byKind.values()]
    .map((group) => Object.assign(group, { share: raw.hits ? (group.hits / raw.hits) * 100 : 0 }))
    .sort((a, b) => b.hits - a.hits);

  const apps = [...byApp.values()]
    .map((entry) => Object.assign(entry, { share: raw.hits ? (entry.hits / raw.hits) * 100 : 0 }))
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 60);

  /* names come from sniffing; without it the log holds addresses and nothing
     else, which is worth saying rather than leaving the admin to wonder */
  const inbound = d.inbounds.find((i) => i.id === client.inboundId);
  const sniffing = inbound ? inbound.sniffing !== false : true;

  res.json({
    apps,
    sites: sites.slice(0, 120),
    kinds,
    labels,
    hits: raw.hits,
    hostCount: raw.sites.length,
    since: raw.since,
    sniffing,
    used: (client.up || 0) + (client.down || 0)
  });
});

/** Start this client's site history over. */
router.post('/clients/:id/forget-sites', (req, res) => {
  const client = db.data.clients.find((c) => c.id === req.params.id);
  if (!client) return bad(res, 'client not found', 404);
  const cleared = online.forgetSites(xray.clientTag(client));
  logEvent('client', `cleared the site history for ${client.email} (${cleared} host(s))`);
  res.json({ ok: true, cleared });
});

/** Start this client's address list over, after the admin has seen it. */
router.post('/clients/:id/forget-ips', (req, res) => {
  const client = db.data.clients.find((c) => c.id === req.params.id);
  if (!client || !owns(req, client)) return bad(res, 'client not found', 404);
  const cleared = online.forget(xray.clientTag(client));
  logEvent('client', `cleared ${cleared} recorded address(es) for ${client.email}`);
  res.json({ ok: true, cleared });
});

/*
 * Free one seat, by forgetting one address.
 *
 * The IP limit hands its seats to the addresses seen earliest, so an address
 * that is squatting one keeps it until that device really stops. This is the
 * admin saying "that one is finished with" - the seat opens immediately and
 * whichever device was being refused is served on the next pass.
 *
 * The config is rewritten straight away rather than at the next sweep,
 * because the admin pressed a button and expects it to have happened.
 */
router.delete('/clients/:id/ips/:ip', async (req, res) => {
  const client = db.data.clients.find((c) => c.id === req.params.id);
  if (!client || !owns(req, client)) return bad(res, 'client not found', 404);
  const ip = String(req.params.ip || '').trim();
  if (!ip) return bad(res, 'which address?');
  const gone = online.forgetIp(xray.clientTag(client), ip);
  if (!gone) return bad(res, 'that address is not on this client any more', 404);
  logEvent('client', `removed ${ip} from ${client.email}`);
  try { await xray.apply(); } catch (err) { /* the seat is free either way */ }
  const seats = xray.ipSeats(client);
  res.json({ ok: true, ip, allowed: seats.allowed, blocked: seats.blocked });
});

/** The addresses on one client right now, and which of them hold a seat. */
router.get('/clients/:id/ips', (req, res) => {
  const client = db.data.clients.find((c) => c.id === req.params.id);
  if (!client || !owns(req, client)) return bad(res, 'client not found', 404);
  const live = online.forTag(xray.clientTag(client));
  const seats = xray.ipSeats(client);
  res.json({
    limit: Number(client.limitIp || 0),
    allowed: seats.allowed,
    blocked: seats.blocked,
    exempt: seats.exempt,
    ips: live.ips
  });
});

/** Is the address tracking actually working? The Clients page says so. */
router.get('/online/status', (req, res) => res.json(online.status()));

router.get('/clients/:id/qrcode', async (req, res) => {
  const d = db.data;
  const client = d.clients.find((c) => c.id === req.params.id);
  if (!client) return bad(res, 'client not found', 404);
  // a client on several inbounds has a config for each, so the caller may say which
  const mine = membership.inboundsOf(client, d.inbounds);
  const inb = mine.find((i) => i.id === req.query.inboundId) || mine[0];
  if (!inb) return bad(res, 'inbound not found', 404);
  if (!owns(req, client)) return bad(res, 'client not found', 404);
  if (inb.protocol === 'wireguard' && req.query.sub !== '1') {
    const content = peers.profile(inb, client, links.addressesFor(inb)[0]);
    if (!content) return bad(res, 'WireGuard needs a managed peer key and address');
    res.set('Cache-Control', 'no-store');
    return res.json({ content, dataUrl: await QRCode.toDataURL(content, { margin: 1, width: 380 }) });
  }
  const target = req.query.sub === '1' ? subUrl(client.subId) : links.buildLink(inb, client);
  const dataUrl = await QRCode.toDataURL(target, { margin: 1, width: 380, errorCorrectionLevel: 'M' });
  res.json({ dataUrl, content: target });
});

function subUrl(subId) {
  const s = db.settings;
  const domain = s.subDomain || s.domain;
  const host = domain || s.serverIP || 'YOUR-SERVER';
  const scheme = domain ? 'https' : 'http';
  const port = domain && Number(s.subPort) === 443 ? '' : `:${s.subPort}`;
  const path = s.subPath.endsWith('/') ? s.subPath : `${s.subPath}/`;
  return `${scheme}://${host}${port}${path}${subId}`;
}

router.get('/clients/:id/sub-url', (req, res) => {
  const client = db.data.clients.find((c) => c.id === req.params.id);
  if (!client) return bad(res, 'client not found', 404);
  res.json({ url: subUrl(client.subId) });
});

/* ------------------------------- outbounds ------------------------------ */

/** direct and blocked are generated by the panel and may not be redefined. */
const RESERVED_TAGS = ['api', 'direct', 'blocked'];

/* a list from an array or a comma separated string; the old value when absent */
function listOf(value, fallback) {
  if (Array.isArray(value)) return value.map((x) => String(x).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((x) => x.trim()).filter(Boolean);
  return fallback ?? [];
}

function normalizeOutbound(body, existing) {
  return Object.assign({}, existing || {}, {
    tag: String(body.tag ?? existing?.tag ?? '').trim(),
    protocol: body.protocol || existing?.protocol || 'freedom',
    address: body.address ?? existing?.address ?? '',
    port: Number(body.port ?? existing?.port ?? 0),
    uuid: body.uuid ?? existing?.uuid ?? '',
    password: body.password ?? existing?.password ?? '',
    username: body.username ?? existing?.username ?? '',
    method: body.method ?? existing?.method ?? 'aes-256-gcm',
    encryption: body.encryption ?? existing?.encryption ?? 'auto',
    flow: body.flow ?? existing?.flow ?? '',
    uot: body.uot ?? existing?.uot ?? false,
    domainStrategy: body.domainStrategy ?? existing?.domainStrategy ?? 'AsIs',
    redirect: body.redirect ?? existing?.redirect ?? '',
    blackholeResponse: body.blackholeResponse ?? existing?.blackholeResponse ?? 'none',
    network: body.network || existing?.network || 'tcp',
    security: body.security || existing?.security || 'none',
    wsPath: body.wsPath ?? existing?.wsPath ?? '/',
    wsHost: body.wsHost ?? existing?.wsHost ?? '',
    grpcServiceName: body.grpcServiceName ?? existing?.grpcServiceName ?? '',
    sni: body.sni ?? existing?.sni ?? '',
    fingerprint: body.fingerprint ?? existing?.fingerprint ?? 'chrome',
    allowInsecure: body.allowInsecure ?? existing?.allowInsecure ?? false,
    alpn: listOf(body.alpn, existing?.alpn),
    /* the certificate checks a fronted link asks for: hashes to pin, and the
       name to verify against when it differs from the SNI */
    pinnedPeerCertSha256: listOf(body.pinnedPeerCertSha256, existing?.pinnedPeerCertSha256),
    verifyPeerCertByName: String(body.verifyPeerCertByName ?? existing?.verifyPeerCertByName ?? '').trim(),
    /* VLESS encryption (mlkem768x25519plus...); 'none' when it is empty */
    vlessEncryption: String(body.vlessEncryption ?? existing?.vlessEncryption ?? '').trim(),
    xhttpMode: body.xhttpMode ?? existing?.xhttpMode ?? 'auto',
    grpcMultiMode: body.grpcMultiMode ?? existing?.grpcMultiMode ?? false,
    kcpSeed: body.kcpSeed ?? existing?.kcpSeed ?? '',
    kcpHeader: body.kcpHeader ?? existing?.kcpHeader ?? 'none',
    /* the peer's REALITY details - a public key and one short id, which is the
       client's half of what the inbound on the other server holds */
    realityPublicKey: body.realityPublicKey ?? existing?.realityPublicKey ?? '',
    realityShortId: body.realityShortId ?? existing?.realityShortId ?? '',
    realitySpiderX: body.realitySpiderX ?? existing?.realitySpiderX ?? '/',
    wgPrivateKey: body.wgPrivateKey ?? existing?.wgPrivateKey ?? '',
    wgPeerPublicKey: body.wgPeerPublicKey ?? existing?.wgPeerPublicKey ?? '',
    wgPreSharedKey: body.wgPreSharedKey ?? existing?.wgPreSharedKey ?? '',
    wgMtu: Number(body.wgMtu ?? existing?.wgMtu ?? 1420),
    wgAddress: Array.isArray(body.wgAddress)
      ? body.wgAddress
      : (body.wgAddress !== undefined
        ? String(body.wgAddress).split(',').map((s) => s.trim()).filter(Boolean)
        : (existing?.wgAddress ?? ['10.0.0.2/32'])),
    enable: body.enable ?? existing?.enable ?? true
  });
}

function validateOutbound(out, selfId) {
  if (!out.tag) return 'a tag is required';
  if (!/^[A-Za-z0-9_.-]{1,32}$/.test(out.tag)) {
    return 'the tag may contain only letters, digits, dots, dashes and underscores';
  }
  if (RESERVED_TAGS.includes(out.tag)) return `"${out.tag}" is a reserved tag`;
  if (db.data.outbounds.some((o) => o.id !== selfId && o.tag === out.tag)) {
    return `an outbound tagged "${out.tag}" already exists`;
  }
  if (!xray.OUTBOUND_PROTOCOLS.includes(out.protocol)) return `unsupported protocol "${out.protocol}"`;
  const needsServer = ['vless', 'vmess', 'trojan', 'shadowsocks', 'socks', 'http', 'wireguard'];
  if (needsServer.includes(out.protocol)) {
    if (!out.address) return 'a server address is required';
    if (!out.port || out.port < 1 || out.port > 65535) return 'port must be between 1 and 65535';
  }
  if ((out.protocol === 'vless' || out.protocol === 'vmess') && !out.uuid) return 'a UUID is required';
  if (out.protocol === 'trojan' && !out.password) return 'a password is required';
  return null;
}

router.get('/outbounds', (req, res) => res.json(db.data.outbounds));

/**
 * Read a config from the other server and turn it into an outbound here.
 *
 * Chaining two servers is the reason this exists: the far server hands out a
 * link for one of its clients, and that link carries every field this end
 * needs to dial it - including the REALITY public key and short id, which are
 * the two things nobody gets right by hand.
 */
router.post('/outbounds/import', (req, res) => {
  const text = String((req.body || {}).text || '');
  let parsed;
  try { parsed = parselink.parseShareLink(text); } catch (err) { return bad(res, err.message); }

  /* a tag from the link's own name, made safe and made unique */
  const base = (parsed.remark || `${parsed.protocol}-${parsed.address}`)
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'proxy';
  let tag = base;
  let n = 2;
  while (knownTags().includes(tag)) tag = `${base}-${n++}`;

  delete parsed.remark;
  res.json(Object.assign({ tag }, parsed));
});

/**
 * Try this outbound for real and say how long it took.
 *
 * The outbound is tested as it is stored, whether or not it has been saved,
 * so a chain can be proved before it is committed to.
 */
router.post('/outbounds/test', async (req, res) => {
  const body = req.body || {};
  const stored = body.id ? (db.data.outbounds || []).find((o) => o.id === body.id) : null;
  const draft = stored || normalizeOutbound(body, null);
  if (!draft.protocol) return bad(res, 'nothing to test');

  const rendered = xray.outboundConfig(draft);
  if (!rendered) return bad(res, `the panel cannot build a ${draft.protocol} outbound`);

  const result = await probe.testOutbound(rendered, { address: draft.address, port: draft.port });
  if (result.ok) logEvent('outbound', `tested ${draft.tag}: ${result.ms} ms`);
  res.json(result);
});

router.post('/outbounds', async (req, res) => {
  const out = normalizeOutbound(req.body || {}, null);
  const problem = validateOutbound(out, null);
  if (problem) return bad(res, problem);
  out.id = db.id();
  out.createdAt = Date.now();
  db.data.outbounds.push(out);
  db.saveNow();

  const applied = await xray.apply();
  if (!applied.ok) {
    db.data.outbounds = db.data.outbounds.filter((o) => o.id !== out.id);
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('outbound', `created ${out.protocol} outbound "${out.tag}"`);
  res.json(out);
});

router.put('/outbounds/:id', async (req, res) => {
  const d = db.data;
  const idx = d.outbounds.findIndex((o) => o.id === req.params.id);
  if (idx < 0) return bad(res, 'outbound not found', 404);
  const before = d.outbounds[idx];
  const updated = normalizeOutbound(req.body || {}, before);
  updated.id = before.id;
  const problem = validateOutbound(updated, before.id);
  if (problem) return bad(res, problem);

  d.outbounds[idx] = updated;
  db.saveNow();
  const applied = await xray.apply();
  if (!applied.ok) {
    d.outbounds[idx] = before;
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('outbound', `updated outbound "${updated.tag}"`);
  res.json(updated);
});

router.delete('/outbounds/:id', async (req, res) => {
  const d = db.data;
  const out = d.outbounds.find((o) => o.id === req.params.id);
  if (!out) return bad(res, 'outbound not found', 404);
  const used = d.routing.filter((r) => r.outboundTag === out.tag);
  if (used.length) {
    return bad(res, `"${out.tag}" is still used by ${used.length} routing rule(s)`);
  }
  // a backup is only a fallback, so it leaves the rules quietly
  for (const r of d.routing) {
    if (r.backupTags && r.backupTags.includes(out.tag)) r.backupTags = r.backupTags.filter((t) => t !== out.tag);
  }
  d.outbounds = d.outbounds.filter((o) => o.id !== out.id);
  if (d.settings.defaultOutbound === out.tag) d.settings.defaultOutbound = 'direct';
  db.saveNow();
  await xray.apply();
  logEvent('outbound', `deleted outbound "${out.tag}"`);
  res.json({ ok: true });
});

router.post('/outbounds/:id/toggle', async (req, res) => {
  const out = db.data.outbounds.find((o) => o.id === req.params.id);
  if (!out) return bad(res, 'outbound not found', 404);
  out.enable = out.enable === false;
  db.saveNow();
  await xray.apply();
  res.json(out);
});

/* -------------------------------- tunnels ------------------------------- */
/* this server to one abroad, through disguised doors; see src/tunnel.js */

function tunnelById(id) { return (db.data.tunnels || []).find((t) => t.id === id); }

function tunnelReply(t) {
  return Object.assign(tunnel.view(t), { command: tunnel.installCommand(t) });
}

/** Save, apply, and put things back if Xray refuses the result. */
async function applyTunnels(before) {
  db.saveNow();
  // Staging, editing or discarding an inactive tunnel cannot affect Xray.
  const enabled = list => list.filter(t => t.enable !== false);
  const previous = enabled(before);
  const next = enabled(db.data.tunnels);
  if (previous.length === next.length && previous.every((t, index) => t === next[index])) return null;
  const applied = await xray.apply();
  if (applied && applied.ok === false) {
    db.data.tunnels = before;
    db.saveNow();
    await xray.apply();
    return applied.error || 'Xray refused the new config';
  }
  return null;
}

router.get('/tunnels', leaderOnly, (req, res) => {
  res.json({
    tunnels: (db.data.tunnels || []).map((t) => tunnel.view(t)),
    sniChoices: tunnel.SNI_CHOICES,
    defaultPorts: tunnel.DEFAULT_PORTS,
    inbounds: db.data.inbounds.map((i) => ({ id: i.id, remark: i.remark || i.tag, protocol: i.protocol, port: i.port }))
  });
});

router.post('/tunnels', leaderOnly, async (req, res) => {
  let t;
  try { t = tunnel.normalize(req.body || {}, null); } catch (err) { return bad(res, err.message); }
  const before = (db.data.tunnels || []).slice();
  db.data.tunnels = [...before, t];
  const problem = await applyTunnels(before);
  if (problem) return bad(res, problem);
  logEvent('tunnel', `added tunnel ${t.name} to ${t.host}`);
  res.json(tunnelReply(t));
});

router.put('/tunnels/:id', leaderOnly, async (req, res) => {
  const old = tunnelById(req.params.id);
  if (!old) return bad(res, 'tunnel not found', 404);
  let t;
  try { t = tunnel.normalize(req.body || {}, old); } catch (err) { return bad(res, err.message); }
  const before = db.data.tunnels.slice();
  db.data.tunnels = before.map((x) => (x.id === old.id ? t : x));
  const problem = await applyTunnels(before);
  if (problem) return bad(res, problem);
  logEvent('tunnel', `updated tunnel ${t.name}`);
  res.json(tunnelReply(t));
});

router.delete('/tunnels/:id', leaderOnly, async (req, res) => {
  const t = tunnelById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  const before = db.data.tunnels.slice();
  db.data.tunnels = before.filter((x) => x.id !== t.id);
  const problem = await applyTunnels(before);
  if (problem) return bad(res, problem);
  logEvent('tunnel', `deleted tunnel ${t.name}`);
  res.json({ ok: true });
});

const tunnelJobs = new Map();   // id -> { at, state, error, tunnelId }

/* a download and a restart on the far server: minutes, so the page asks how it is going */
router.post('/tunnels/:id/install', leaderOnly, (req, res) => {
  const t = tunnelById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  const { port, user, password } = req.body || {};
  const id = db.id();
  const job = { at: Date.now(), state: 'running', error: '' };
  tunnelJobs.set(id, job);
  for (const [key, old] of tunnelJobs) if (Date.now() - old.at > 3600000) tunnelJobs.delete(key);
  tunnel.installOverSsh(t, { port, user, password })
    .then(() => {
      t.installedAt = Date.now();
      db.saveNow();
      job.state = 'done';
      logEvent('tunnel', `installed the far end of ${t.name} on ${t.host} over SSH`);
    })
    .catch((err) => {
      job.state = 'failed';
      job.error = err.message;
      logEvent('tunnel', `installing the far end of ${t.name} on ${t.host} failed: ${err.message}`);
    });
  // the password goes no further than the line above
  if (req.body) delete req.body.password;
  res.json({ job: id });
});

router.get('/tunnels/jobs/:job', leaderOnly, (req, res) => {
  const job = tunnelJobs.get(req.params.job);
  if (!job) return bad(res, 'not found', 404);
  res.json({ state: job.state, error: job.error, seconds: Math.round((Date.now() - job.at) / 1000) });
});

/* every door at once, so the page can say which of them the censor has closed */
router.post('/tunnels/:id/test', leaderOnly, async (req, res) => {
  const t = tunnelById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  const results = {};
  /* UDP cannot be knocked on first the way TCP can, so a dead Hysteria2 door
     would sit through every test site in turn; past this it counts as shut */
  const limit = 14000;
  await Promise.all(t.kinds.map(async (kind) => {
    const peer = kind === 'hy2' ? null : { address: t.host, port: t.ports[kind] };
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, error: 'no answer in time - the port may be closed or filtered' }), limit);
    });
    try {
      results[kind] = await Promise.race([probe.testOutbound(tunnel.outboundFor(t, kind, 'probe-out'), peer), late]);
    } catch (err) { results[kind] = { ok: false, error: err.message }; } finally { clearTimeout(timer); }
  }));
  if (Object.values(results).some((r) => r.ok) && !t.installedAt) { t.installedAt = Date.now(); db.saveNow(); }
  res.json({ results });
});

router.get('/tunnels/:id', leaderOnly, (req, res) => {
  const t = tunnelById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  res.set('Cache-Control', 'no-store');
  res.json(tunnelReply(t));
});

/* ---------------------------- reverse tunnels ---------------------------- */
/* a server in Iran as the front door, carried back here by Rathole; see src/rathole.js */

function reverseById(id) { return rathole.byId(id); }

/** The pasted command fetches its binary from here first; the page says where "here" is. */
function panelBase(req) {
  const o = String((req.body && req.body.origin) || req.query.origin || '').trim();
  return /^https?:\/\/[A-Za-z0-9.:\[\]-]+$/.test(o) ? o : '';
}

async function reverseReply(t, req) {
  return Object.assign(rathole.view(t, await rathole.statusOf(t)), { command: rathole.installCommand(t, panelBase(req)) });
}

async function prepareExit(body) {
  const engine = body.engine ?? 'rathole';
  if (!exitEngines.engines.includes(engine)) throw new Error('Unsupported tunnel engine');
  const node = nodesLib.byId(body.exitNode);
  if (!node?.ss?.password || !Number.isInteger(Number(node.ss.port)) || node.ss.port < 1 || node.ss.port > 65535) {
    throw new Error('A paired node with a Shadowsocks service is required');
  }
  const panelHost = String(body.panelHost || '').trim();
  if (!exitEngines.forward(engine) && (require('net').isIP(panelHost) !== 4 || panelHost === node.host)) throw new Error('Enter the public IPv4 of the panel server');
  const ids = exitMembers(body.inboundIds);
  const t = rathole.normalize({ name: node.name, iranHost: node.host, sshPort: body.sshPort,
    transport: 'noise', all: false, inboundIds: ids });
  const net = require('net');
  async function allocate(host) {
    for (let i = 0; i < 8; i++) {
      const port = await new Promise((resolve, reject) => {
        const listener = net.createServer(socket => socket.destroy());
        listener.once('error', reject);
        listener.listen(0, host, () => {
          const selected = listener.address().port;
          listener.close(() => resolve(selected));
        });
      });
      if (port !== t.tunnelPort && !portConflict(port, '0.0.0.0')) return port;
    }
    throw new Error('No free tunnel port');
  }
  t.tunnelPort = await allocate('0.0.0.0');
  t.loopPort = await allocate('127.0.0.1');
  if (rathole.list().some(x => x.exitNode === node.id && (x.engine || 'rathole') === engine)) {
    throw new Error('This tunnel already exists for the selected node');
  }
  if (engine !== 'rathole') t.engine = engine;
  if (engine === 'wireguard') t.peer = rathole.noiseKeys();
  if (engine === 'ssh') {
    t.hostKey = rathole.sshKeys('exit-host');
    t.dialKey = rathole.sshKeys('exit-client');
  }
  return Object.assign(t, { panelHost, exitNode: node.id, exitPort: Number(node.ss.port), portAuto: false, routed: false });
}

function exitMembers(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => !db.data.inbounds.some(i =>
    i.id === id && i.enable !== false && !xray.isForeign(i)))) throw new Error('Choose an active Xray inbound');
  return [...new Set(ids)];
}

async function activateReverseService(t) {
  const result = await rathole.sync({ force: true });
  if (!t.exitNode) return xray.apply().catch(() => null);
  if (result?.error) throw new Error(result.error);
  const failed = result?.failed?.find(item => item.id === t.id);
  if (failed) throw new Error(failed.error);
  await firewall.sync(db);
}

async function probeExit(t) {
  const draft = rathole.exitDraft(t);
  return probe.testOutbound(xray.outboundConfig(draft), draft);
}

async function updateExit(old, body) {
  const routed = body.routed === undefined ? old.routed : body.routed === true;
  // Disconnection must still work after a previously selected inbound was deleted.
  const inboundIds = body.inboundIds || routed ? exitMembers(body.inboundIds ?? old.inboundIds) : old.inboundIds;
  const updated = { ...old, inboundIds, routed };
  if (updated.routed) {
    if (!old.installedAt || !old.enable) throw new Error('Install the node tunnel first');
    const test = await probeExit(old);
    if (!test.ok) throw new Error(test.error || 'Reverse exit test failed');
    if (rathole.list().some(t => t !== old && t.exitNode && t.routed && t.inboundIds.some(id => updated.inboundIds.includes(id)))) {
      throw new Error('Another reverse exit already routes this inbound');
    }
  }
  const list = rathole.list();
  const index = list.indexOf(old);
  if (index < 0) throw new Error('Tunnel changed. Refresh and try again.');
  list[index] = updated;
  db.saveNow();
  if (old.routed || updated.routed) {
    try {
      const result = await xray.apply();
      if (!result.ok) throw new Error(result.error || 'Xray rejected this route');
    } catch (err) {
      list[index] = old;
      db.saveNow();
      await xray.apply();
      throw err;
    }
  }
  return updated;
}

router.get('/reverse', leaderOnly, async (req, res) => {
  const list = [];
  for (const t of rathole.list()) list.push(rathole.view(t, await rathole.statusOf(t)));
  res.json({
    tunnels: list,
    panelHost: db.settings.serverIP, transports: rathole.TRANSPORTS,
    inbounds: db.data.inbounds.map((i) => ({ id: i.id, remark: i.remark || i.tag, protocol: i.protocol, port: i.port, active: i.enable !== false, types: rathole.typesOf(i) }))
  });
});

router.post('/reverse', leaderOnly, async (req, res) => {
  let t;
  try { t = req.body?.exitNode ? await prepareExit(req.body) : rathole.normalize(req.body || {}, null); } catch (err) { return bad(res, err.message); }
  rathole.list().push(t);
  db.saveNow();
  logEvent('tunnel', `added reverse tunnel ${t.name} to ${t.iranHost}`);
  res.json(await reverseReply(t, req));
});

router.put('/reverse/:id', leaderOnly, async (req, res) => {
  const old = reverseById(req.params.id);
  if (!old) return bad(res, 'tunnel not found', 404);
  if (old.exitNode) {
    try { return res.json(await reverseReply(await updateExit(old, req.body || {}), req)); }
    catch (err) { return bad(res, err.message); }
  }
  let t;
  try { t = rathole.normalize(req.body || {}, old); } catch (err) { return bad(res, err.message); }
  db.data.reverseTunnels = rathole.list().map((x) => (x.id === old.id ? t : x));
  db.saveNow();
  /* the Iran server gets the change now, so the page can say whether it took */
  await rathole.sync({ force: true });
  await xray.apply().catch(() => null);   // links may now name the Iran server, or stop naming it
  logEvent('tunnel', `updated reverse tunnel ${t.name}`);
  res.json(await reverseReply(t, req));
});

router.delete('/reverse/:id', leaderOnly, async (req, res) => {
  const t = reverseById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  if (t.exitNode && t.routed) return bad(res, 'Disconnect the reverse exit before deleting it');
  db.data.reverseTunnels = rathole.list().filter((x) => x.id !== t.id);
  db.saveNow();
  const remote = await rathole.remove(t);
  logEvent('tunnel', `deleted reverse tunnel ${t.name}`);
  res.json({ ok: true, remote: remote === true ? 'removed' : (remote || 'never installed') });
});

const reverseJobs = new Map();   // id -> { at, state, step, error, result }

/* two SSH logins and a 1.7 MB upload: the page asks how it is going */
router.post('/reverse/:id/install', leaderOnly, (req, res) => {
  const t = reverseById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  if (t.exitNode && t.routed) return bad(res, 'Disconnect this route before reinstalling');
  const { port, user, password } = req.body || {};
  const id = db.id();
  const job = { at: Date.now(), state: 'running', step: 'connecting', error: '', result: null };
  reverseJobs.set(id, job);
  for (const [key, old] of reverseJobs) if (Date.now() - old.at > 3600000) reverseJobs.delete(key);
  (async () => {
    const result = await rathole.installOverSsh(t, { port, user, password }, (step) => { job.step = step; });
    db.saveNow();
    job.step = 'connecting-tunnel';
    await activateReverseService(t);
    /* the control channel takes a moment: wait for it rather than report "waiting" */
    let status = null;
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      status = await rathole.statusOf(t);
      if (status.total && status.up === status.total) break;
    }
    job.result = Object.assign(result, { up: status.up, total: status.total, error: status.error });
    job.state = 'done';
    logEvent('tunnel', `installed reverse tunnel ${t.name} on ${t.iranHost} over SSH`);
  })().catch((err) => {
    job.state = 'failed';
    job.error = err.message;
    db.saveNow();
    logEvent('tunnel', `installing reverse tunnel ${t.name} on ${t.iranHost} failed: ${err.message}`);
  });
  if (req.body) delete req.body.password;
  res.json({ job: id });
});

router.get('/reverse/jobs/:job', leaderOnly, (req, res) => {
  const job = reverseJobs.get(req.params.job);
  if (!job) return bad(res, 'not found', 404);
  res.json({ state: job.state, step: job.step, error: job.error, result: job.result, seconds: Math.round((Date.now() - job.at) / 1000) });
});

/* after the pasted command, or whenever the page says "send again": the panel's key does it */
router.post('/reverse/:id/push', leaderOnly, async (req, res) => {
  const t = reverseById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  try {
    const out = await rathole.push(t);
    await activateReverseService(t);
    res.json(Object.assign(out, { tunnel: await reverseReply(t, req) }));
  } catch (err) {
    bad(res, err.message);
  }
});

/**
 * Through the Iran server and back, the way a user's app would go: the first
 * client's own link with the Iran host in it, dialled for real. Ports that
 * are not a proxy a link can describe get a knock (TCP) or the log (UDP).
 */
router.post('/reverse/:id/test', leaderOnly, async (req, res) => {
  const t = reverseById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  if (t.exitNode) {
    try { return res.json(await probeExit(t)); } catch (err) { return bad(res, err.message); }
  }
  const door = await rathole.reach(t.iranHost, t.tunnelPort);
  const status = await rathole.statusOf(t);
  const byInbound = new Map();
  for (const s of status.services) {
    if (!byInbound.has(s.inboundId)) byInbound.set(s.inboundId, []);
    byInbound.get(s.inboundId).push(s);
  }
  const results = await Promise.all([...byInbound.entries()].map(async ([inboundId, rows]) => {
    const inb = db.data.inbounds.find((i) => i.id === inboundId);
    const base = { inboundId, remark: rows[0].remark, port: rows[0].port, states: rows.map((r) => ({ type: r.type, state: r.state, error: r.error })) };
    if (!inb || rows.every((r) => r.state === 'skipped')) return Object.assign(base, { ok: false, error: rows[0].error || 'not carried' });
    const client = membership.clientsOn(db.data.clients, inb.id).find((c) => c.enable !== false);
    if (client && ['vless', 'vmess', 'trojan', 'shadowsocks'].includes(inb.protocol)) {
      try {
        const link = links.buildLink(inb, client, { host: t.iranHost, port: Number(inb.port), security: null, remark: '' });
        const parsed = parselink.parseShareLink(link);
        delete parsed.remark;
        // the link's fields, rendered the way the installed Xray reads them
        const outbound = xray.outboundConfig(Object.assign(parsed, { tag: 'probe-out' }));
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, error: 'no answer in time' }), 14000); });
        const r = await Promise.race([probe.testOutbound(outbound, { address: t.iranHost, port: Number(inb.port) }), late]);
        clearTimeout(timer);
        return Object.assign(base, r, { how: 'proxy' });
      } catch (err) { return Object.assign(base, { ok: false, error: err.message, how: 'proxy' }); }
    }
    if (rows.some((r) => r.type === 'tcp' && r.state !== 'skipped')) {
      const r = await rathole.reach(t.iranHost, Number(inb.port));
      return Object.assign(base, { ok: r.ok, ms: r.ms, error: r.ok ? '' : r.error, how: 'port' });
    }
    const up = rows.some((r) => r.state === 'up');
    return Object.assign(base, { ok: up, error: up ? '' : (rows[0].error || 'the tunnel for this port is not up'), how: 'log' });
  }));
  res.json({ door, running: status.running, error: status.error, results });
});

router.get('/reverse/:id/remote', leaderOnly, async (req, res) => {
  const t = reverseById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  try { res.json(await rathole.remoteStatus(t)); } catch (err) { bad(res, err.message); }
});

router.get('/reverse/:id', leaderOnly, async (req, res) => {
  const t = reverseById(req.params.id);
  if (!t) return bad(res, 'tunnel not found', 404);
  res.set('Cache-Control', 'no-store');
  res.json(await reverseReply(t, req));
});

/* -------------------------------- routing ------------------------------- */

function normalizeRule(body, existing) {
  const text = (value, fallback) => (value === undefined ? fallback : String(value).trim());
  return Object.assign({}, existing || {}, {
    name: text(body.name, existing?.name ?? 'rule'),
    outboundTag: text(body.outboundTag, existing?.outboundTag ?? 'direct'),
    /* where the traffic goes instead when the outbound above stops answering,
       in the order they are tried; the primary itself is never listed twice */
    backupTags: (body.backupTags === undefined
      ? (existing?.backupTags || [])
      : listOf(body.backupTags, []))
      .filter((t, i, all) => all.indexOf(t) === i)
      .filter((t) => t !== text(body.outboundTag, existing?.outboundTag ?? 'direct')),
    domain: text(body.domain, existing?.domain ?? ''),
    ip: text(body.ip, existing?.ip ?? ''),
    port: text(body.port, existing?.port ?? ''),
    sourcePort: text(body.sourcePort, existing?.sourcePort ?? ''),
    network: text(body.network, existing?.network ?? ''),
    protocol: text(body.protocol, existing?.protocol ?? ''),
    source: text(body.source, existing?.source ?? ''),
    user: text(body.user, existing?.user ?? ''),
    inboundTag: text(body.inboundTag, existing?.inboundTag ?? ''),
    enable: body.enable ?? existing?.enable ?? true
  });
}

function knownTags() {
  return ['direct', 'blocked'].concat(db.data.outbounds.map((o) => o.tag));
}

function validateRule(rule) {
  if (!knownTags().includes(rule.outboundTag)) {
    return `unknown outbound "${rule.outboundTag}"`;
  }
  const stray = (rule.backupTags || []).find((t) => !knownTags().includes(t));
  if (stray) return `unknown outbound "${stray}"`;
  const conditions = ['domain', 'ip', 'port', 'sourcePort', 'network', 'protocol', 'source', 'user', 'inboundTag'];
  if (!conditions.some((key) => rule[key])) {
    return 'a rule needs at least one condition, otherwise it would match every connection';
  }
  return null;
}

router.get('/routing', (req, res) => res.json({
  rules: db.data.routing,
  outboundTags: knownTags(),
  /* the rule editor offers these rather than asking the admin to remember and
     retype a tag that is generated - getting one character wrong there made a
     rule that silently never matched */
  inboundTags: (db.data.inbounds || []).map((i) => ({
    tag: i.tag,
    label: `${i.remark || i.tag} · ${i.protocol}:${i.port}`
  })),
  defaultOutbound: db.settings.defaultOutbound || 'direct',
  domainStrategy: db.settings.domainStrategy || 'AsIs',
  // switching to a backup outbound when one goes down; on unless turned off
  failover: db.settings.routingFailover !== false
}));

router.post('/routing', async (req, res) => {
  const rule = normalizeRule(req.body || {}, null);
  const problem = validateRule(rule);
  if (problem) return bad(res, problem);
  rule.id = db.id();
  rule.createdAt = Date.now();
  db.data.routing.push(rule);
  db.saveNow();

  const applied = await xray.apply();
  if (!applied.ok) {
    db.data.routing = db.data.routing.filter((r) => r.id !== rule.id);
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('routing', `added rule "${rule.name}" to ${rule.outboundTag}`);
  res.json(rule);
});

router.put('/routing/:id', async (req, res) => {
  const d = db.data;
  const idx = d.routing.findIndex((r) => r.id === req.params.id);
  if (idx < 0) return bad(res, 'rule not found', 404);
  const before = d.routing[idx];
  const updated = normalizeRule(req.body || {}, before);
  updated.id = before.id;
  const problem = validateRule(updated);
  if (problem) return bad(res, problem);

  d.routing[idx] = updated;
  db.saveNow();
  const applied = await xray.apply();
  if (!applied.ok) {
    d.routing[idx] = before;
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('routing', `updated rule "${updated.name}"`);
  res.json(updated);
});

router.delete('/routing/:id', async (req, res) => {
  const d = db.data;
  const rule = d.routing.find((r) => r.id === req.params.id);
  if (!rule) return bad(res, 'rule not found', 404);
  d.routing = d.routing.filter((r) => r.id !== rule.id);
  db.saveNow();
  await xray.apply();
  logEvent('routing', `deleted rule "${rule.name}"`);
  res.json({ ok: true });
});

router.post('/routing/:id/toggle', async (req, res) => {
  const rule = db.data.routing.find((r) => r.id === req.params.id);
  if (!rule) return bad(res, 'rule not found', 404);
  rule.enable = rule.enable === false;
  db.saveNow();
  await xray.apply();
  res.json(rule);
});

/** Rules are evaluated top to bottom, so their order is part of the config. */
router.post('/routing/reorder', async (req, res) => {
  const order = Array.isArray(req.body?.order) ? req.body.order : null;
  if (!order) return bad(res, 'an array of rule ids is required');
  const d = db.data;
  const byId = new Map(d.routing.map((r) => [r.id, r]));
  const reordered = order.map((id) => byId.get(id)).filter(Boolean);
  if (reordered.length !== d.routing.length) return bad(res, 'the list must contain every rule exactly once');
  d.routing = reordered;
  db.saveNow();
  await xray.apply();
  res.json({ ok: true });
});

/* ------------------------------- settings ------------------------------- */

function settingsView() {
  const s = Object.assign({}, db.settings);
  delete s.sessionSecret;
  s.remarkTemplate = s.remarkTemplate || links.DEFAULT_REMARK;
  s.infoTemplate = s.infoTemplate || links.DEFAULT_INFO;
  s.infoRow = s.infoRow || { enable: false };
  s.subAlert = Object.assign({ enable: false, text: '' }, s.subAlert);
  s.remarkTokens = links.REMARK_TOKENS;
  return s;
}

router.get('/settings', (req, res) => res.json(settingsView()));

/*
 * What a template would actually name things, run against a real client so the
 * admin sees their own data rather than a made-up example. The rendering lives
 * on the server because the links do: a preview drawn in the browser would be
 * a second implementation, free to drift from the one that counts.
 */
router.post('/settings/remark-preview', (req, res) => {
  const template = String((req.body || {}).template || '');
  const d = db.data;

  const client = d.clients.find((c) => c.inboundId && d.inbounds.some((i) => i.id === c.inboundId))
    || d.clients[0];
  const inbound = (client && d.inbounds.find((i) => i.id === client.inboundId)) || d.inbounds[0];

  /* nothing to draw on yet: show the shape with a stand-in */
  const sampleInbound = inbound || { remark: 'Main', protocol: 'vless', port: 443 };
  const sampleClient = client || {
    email: 'sample', up: 700 * 1024 ** 2, down: 800 * 1024 ** 2,
    totalGB: 10, expiryTime: Date.now() + 30 * 86400000
  };

  res.json({
    preview: links.remarkFor(sampleInbound, sampleClient, template),
    from: client ? client.email : '',
    sample: !client
  });
});

router.put('/settings', async (req, res) => {
  const allowed = ['panelPort', 'webBasePath', 'domain', 'subDomain', 'subPort', 'subPath',
    'tgBotToken', 'tgAdminId', 'theme', 'lang', 'certFile', 'keyFile', 'xrayLogLevel',
    'blockTorrent', 'serverIP', 'trafficResetDay', 'defaultOutbound', 'domainStrategy', 'trackIps', 'routingFailover',
    'subTitle', 'panelCertFile', 'panelKeyFile', 'httpRedirect', 'remarkTemplate', 'infoTemplate', 'pricePerGB',
    'panelListen', 'panelDomain', 'sessionHours', 'trustedProxies', 'ipLimitAllowlist',
    'pageSize', 'restartXrayOnAutoDisable', 'expireWarnDays', 'trafficWarnGB',
    // written by the installer and the terminal when a certificate is refused;
    // the panel only ever clears it
    'certError'];
  // TLS material is read once when the listener is created
  const restartKeys = ['panelPort', 'panelCertFile', 'panelKeyFile', 'certFile', 'keyFile', 'httpRedirect',
    'panelListen', 'panelDomain'];
  const s = db.settings;
  const previous = String(req.body.previousDomain || '').trim();
  const destination = String(req.body.domain ?? s.domain ?? '').trim();
  const valid = value => value.length <= 253 && value.split('.').every(part =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
  if (req.body.subDomain !== undefined) {
    const name = String(req.body.subDomain).trim().toLowerCase();
    if (name && !valid(name)) return bad(res, 'Enter a subscription hostname without a scheme, port or path');
    req.body.subDomain = name;
  }
  if (previous) {
    if (!valid(previous) || !valid(destination)) return bad(res, 'Enter hostnames without a scheme, port or path');
    req.body.domain = destination;
  }
  const original = previous ? { ...s } : null;
  let restartNeeded = false;

  if (req.body.webBasePath !== undefined) {
    const clean = String(req.body.webBasePath).trim().replace(/^\/+|\/+$/g, '');
    if (clean && !/^[A-Za-z0-9_\-/]{1,64}$/.test(clean)) {
      return bad(res, 'the panel path may contain only letters, digits, dashes, underscores and slashes');
    }
    const reserved = ['api', 'sub', 'login', 'assets'];
    if (reserved.includes(clean.split('/')[0])) {
      return bad(res, `"${clean}" is a reserved path; choose another one`);
    }
    req.body.webBasePath = clean ? `/${clean}` : '';
  }

  for (const key of allowed) {
    if (req.body[key] === undefined) continue;
    if (restartKeys.includes(key) && String(req.body[key]) !== String(s[key] ?? '')) restartNeeded = true;
    s[key] = req.body[key];
  }
  /* the info line's switch, which lives on the Inbounds page rather than in
     Settings - it is about what a subscription carries, not about the panel */
  if (req.body.infoRow && typeof req.body.infoRow === 'object') {
    s.infoRow = Object.assign({}, s.infoRow, { enable: !!req.body.infoRow.enable });
  }
  /*
   * The alert: a line of the admin's own words that client apps show above the
   * subscription. It travels in an HTTP header, so it is one line and short -
   * the apps that show it cut it at about two hundred characters anyway.
   */
  if (req.body.subAlert && typeof req.body.subAlert === 'object') {
    const next = Object.assign({ enable: false, text: '' }, s.subAlert);
    if (req.body.subAlert.enable !== undefined) next.enable = !!req.body.subAlert.enable;
    if (req.body.subAlert.text !== undefined) {
      next.text = [...String(req.body.subAlert.text).replace(/\s+/g, ' ').trim()].slice(0, 200).join('');
    }
    s.subAlert = next;
  }
  if (s.subPath && !s.subPath.startsWith('/')) s.subPath = `/${s.subPath}`;
  if (previous) {
    const rows = db.data.inbounds;
    const migrated = JSON.parse(JSON.stringify(rows));
    replaceHost(migrated, previous, destination);
    db.data.inbounds = migrated;
    try {
      const result = await xray.apply();
      if (!result.ok) throw new Error(result.error || 'Xray refused the new address');
    } catch (err) {
      db.data.inbounds = rows;
      db.data.settings = original;
      db.saveNow();
      return bad(res, err.message);
    }
  }
  db.saveNow();
  if (!previous) await xray.apply();
  const webBasePath = s.webBasePath || '';
  /*
   * A new panel port or subscription port is no use behind a closed firewall,
   * and the restart that follows would leave the admin locked out of the thing
   * they just moved. Open it before the restart, not after.
   */
  await firewall.sync(db).catch(() => null);
  logEvent('settings', 'panel settings updated');
  res.json({ ok: true, restartNeeded, webBasePath });
});

/* ---------------------------- reseller panels ---------------------------- */

/** Only the leader may look at any of this. */
function leaderOnly(req, res, next) {
  if (req.reseller) return bad(res, 'not available on this panel', 403);
  next();
}

router.get('/admins', leaderOnly, (req, res) => {
  res.json({
    admins: resellers.all().map(resellers.summary),
    codes: resellers.codes().slice(0, 200),
    defaultPricePerGB: resellers.defaultPrice(),
    inbounds: db.data.inbounds.map((i) => ({ id: i.id, label: `${i.remark} · ${i.protocol}:${i.port}` }))
  });
});

/** A password the leader can hand over without inventing one. */
router.get('/admins/suggest-password', leaderOnly, (req, res) => {
  res.json({ password: resellers.suggestPassword() });
});

/** Everything the leader could want about one of their people. */
router.get('/admins/:id', leaderOnly, (req, res) => {
  const reseller = resellers.byId(req.params.id);
  if (!reseller) return bad(res, 'not found', 404);
  const clients = resellers.clientsOf(reseller);
  res.json({
    admin: resellers.summary(reseller),
    loginPath: `/${reseller.slug}/`,
    ledger: (reseller.ledger || []).slice(0, 100),
    codes: resellers.codes().filter((c) => c.resellerId === reseller.id),
    clients: clients.map((c) => ({
      id: c.id, email: c.email, totalGB: c.totalGB || 0,
      up: c.up || 0, down: c.down || 0,
      expiryTime: c.expiryTime || 0, expiryDays: c.expiryDays || 0,
      startAfterFirstUse: !!c.startAfterFirstUse,
      enable: c.enable !== false, createdAt: c.createdAt || 0
    }))
  });
});

router.post('/admins', leaderOnly, async (req, res) => {
  const body = req.body || {};
  if (!String(body.name || '').trim()) return bad(res, 'give this panel a name');
  const reseller = resellers.create(body);

  /* the leader may set the sign-in here and hand over a username and password
     instead of an address that makes its own account */
  if (String(body.username || '').trim() || body.password) {
    const made = await resellers.setCredentials(reseller, {
      username: body.username, password: body.password
    });
    if (!made.ok) {
      resellers.remove(reseller.id);           // no half-made panel left behind
      return bad(res, made.error);
    }
  }
  logEvent('admin', `created the reseller panel "${reseller.name}"`);
  res.json(resellers.summary(reseller));
});

/**
 * The leader setting, renaming or resetting what a reseller signs in with.
 *
 * There is no reading a password back - it is a bcrypt hash and nothing else -
 * so this is how a forgotten one is dealt with: set a new one and hand it over.
 */
router.post('/admins/:id/credentials', leaderOnly, async (req, res) => {
  const reseller = resellers.byId(req.params.id);
  if (!reseller) return bad(res, 'not found', 404);
  const body = req.body || {};
  const result = await resellers.setCredentials(reseller, {
    username: body.username, password: body.password
  });
  if (!result.ok) return bad(res, result.error);

  const what = result.created ? 'made the account for'
    : result.passwordChanged ? 'set a new password for' : 'renamed the account of';
  logEvent('admin', `${what} the reseller panel "${reseller.name}"`);
  res.json({ ok: true, ...result, admin: resellers.summary(reseller) });
});

/** Throw the account away: the address goes back to making its own. */
router.delete('/admins/:id/credentials', leaderOnly, (req, res) => {
  const reseller = resellers.byId(req.params.id);
  if (!reseller) return bad(res, 'not found', 404);
  if (!resellers.clearCredentials(reseller)) return bad(res, 'this panel has no account yet');
  logEvent('admin', `removed the account of "${reseller.name}" - the address will make a new one`);
  res.json({ ok: true, admin: resellers.summary(reseller) });
});


router.put('/admins/:id', leaderOnly, async (req, res) => {
  const reseller = resellers.byId(req.params.id);
  if (!reseller) return bad(res, 'not found', 404);
  const body = req.body || {};
  if (body.name !== undefined) reseller.name = String(body.name).trim() || reseller.name;
  if (body.note !== undefined) reseller.note = String(body.note);
  if (Array.isArray(body.inboundIds)) resellers.setInbounds(reseller, body.inboundIds);
  else if (body.inboundId !== undefined) resellers.setInbounds(reseller, [body.inboundId]);
  // 0 or blank is not "free", it is "follow the panel-wide price"
  if (body.pricePerGB !== undefined) reseller.pricePerGB = Math.max(0, Number(body.pricePerGB) || 0);
  if (body.allowUnlimited !== undefined) reseller.allowUnlimited = !!body.allowUnlimited;
  if (body.unlimitedBalance !== undefined) reseller.unlimitedBalance = !!body.unlimitedBalance;
  if (body.enable !== undefined) reseller.enable = !!body.enable;
  /* the inbounds picked here are every one of their clients' inbounds:
     a change reaches all of them now, not just the clients made from here on */
  const moved = resellers.syncClients(reseller);
  db.saveNow();
  if (moved) await xray.apply();
  logEvent('admin', `updated the reseller panel "${reseller.name}"${moved ? ` - ${moved} of its client(s) moved to its inbounds` : ''}`);
  res.json(Object.assign(resellers.summary(reseller), { moved }));
});

router.delete('/admins/:id', leaderOnly, (req, res) => {
  const reseller = resellers.remove(req.params.id);
  if (!reseller) return bad(res, 'not found', 404);
  logEvent('admin', `deleted the reseller panel "${reseller.name}" - their clients are kept`);
  res.json({ ok: true });
});

/** Money in or out by hand, for when somebody paid outside the codes. */
router.post('/admins/:id/balance', leaderOnly, (req, res) => {
  const reseller = resellers.byId(req.params.id);
  if (!reseller) return bad(res, 'not found', 404);
  const amount = Math.round(Number((req.body || {}).amount) || 0);
  if (!amount) return bad(res, 'give an amount - a positive one to add, a negative one to take back');
  const balance = resellers.adjust(reseller, amount, String((req.body || {}).reason || 'adjusted by the leader'));
  logEvent('admin', `${amount > 0 ? 'credited' : 'debited'} ${Math.abs(amount)} to ${reseller.name}`);
  res.json({ ok: true, balance });
});

/** A code worth money, made out to one panel and no other. */
router.post('/admins/codes', leaderOnly, (req, res) => {
  const body = req.body || {};
  const amount = Math.round(Number(body.amount) || 0);
  if (amount <= 0) return bad(res, 'a code has to be worth something');
  const owner = resellers.byId(body.resellerId);
  if (!owner) return bad(res, 'choose which panel this code is for');
  const code = resellers.issueCode(body);
  logEvent('admin', `issued a ${code.kind === 'gift' ? 'gift' : 'top-up'} code worth ${amount} for ${owner.name}`);
  res.json(code);
});

router.delete('/admins/codes/:id', leaderOnly, (req, res) => {
  const before = resellers.codes().length;
  db.data.codes = resellers.codes().filter((c) => c.id !== req.params.id);
  if (db.data.codes.length === before) return bad(res, 'not found', 404);
  db.saveNow();
  res.json({ ok: true });
});

/** The reseller's own end of it: type the code in, get the balance. */
router.post('/wallet/redeem', (req, res) => {
  if (!req.reseller) return bad(res, 'not available on this panel', 403);
  const result = resellers.redeem(req.reseller, (req.body || {}).code);
  if (!result.ok) return bad(res, result.error);
  logEvent('admin', `${req.reseller.name} redeemed a code worth ${result.amount}`);
  res.json(result);
});

/** Their bot, in their own file, never the leader's. */
router.get('/reseller/bot', (req, res) => {
  if (!req.reseller) return bad(res, 'not available on this panel', 403);
  const stored = resellers.readBot(req.reseller) || {};
  res.json({
    brand: stored.brand || req.reseller.name,
    currency: stored.currency || 'تومان',
    adminId: stored.adminId || '',
    hasToken: !!stored.token,
    plans: stored.plans || [],
    live: false
  });
});

router.put('/reseller/bot', (req, res) => {
  if (!req.reseller) return bad(res, 'not available on this panel', 403);
  const body = req.body || {};
  const stored = resellers.readBot(req.reseller) || {};
  if (typeof body.token === 'string' && body.token.trim()) stored.token = body.token.trim();
  if (body.brand !== undefined) stored.brand = String(body.brand).slice(0, 40);
  if (body.currency !== undefined) stored.currency = String(body.currency).slice(0, 16);
  if (body.adminId !== undefined) stored.adminId = String(body.adminId).trim();
  if (Array.isArray(body.plans)) stored.plans = body.plans;
  stored.updatedAt = Date.now();
  resellers.writeBot(req.reseller, stored);
  res.json({ ok: true });
});

/* ------------------------------ xray control ---------------------------- */

router.get('/xray/config', (req, res) => res.json(xray.buildConfig()));

router.post('/xray/:action', async (req, res) => {
  const action = req.params.action;
  if (action === 'restart') {
    const result = await xray.apply();
    if (result.ok) {
      logEvent('xray', 'restart: ok');
      return res.json({ ok: true });
    }
    const why = await xray.whyDown(result.error);
    logEvent('xray', `restart: ${why || result.error}`);
    return bad(res, why || result.error);
  }
  if (action === 'start' || action === 'stop') {
    const result = await xray[action]();
    if (result.ok) {
      logEvent('xray', `${action}: ok`);
      return res.json({ ok: true });
    }
    /*
     * systemctl's own stderr is the same sentence for every failure - the job
     * failed, see systemctl status - and it was all the panel ever showed. The
     * reason is Xray's to give, so it is asked for it.
     */
    const why = action === 'start'
      ? await xray.whyDown(result.stderr)
      : (result.stderr || '').trim();
    logEvent('xray', `${action}: ${why || 'failed'}`);
    return bad(res, why || `${action} failed`);
  }
  return bad(res, 'unknown action');
});

/* --------------------------- backup / restore --------------------------- */

router.get('/backup', (req, res) => {
  // the same bytes the bot sends, so the two can never drift apart
  res.setHeader('Content-Disposition', `attachment; filename="${backup.filename()}"`);
  res.setHeader('Content-Type', 'application/json');
  res.send(backup.text());
});

router.post('/restore', async (req, res) => {
  const incoming = req.body || {};
  if (!Array.isArray(incoming.inbounds) || !Array.isArray(incoming.clients)) {
    return bad(res, 'that file is not a NexV backup');
  }
  const d = db.data;
  const keepSecret = d.settings.sessionSecret;
  // a snapshot, not a reference: d.settings is about to be replaced wholesale
  const keepSettings = Object.assign({}, d.settings);
  const keepUsers = d.users;
  const keepSessions = d.sessions;
  const hadBotToken = (d.bot || {}).token || '';

  /*
   * Everything in the file comes back, not a hand-written list of six keys.
   *
   * The backup has always held the whole store - the bot's token, its admin,
   * its plans and payment details, the reseller panels, the traffic history -
   * and the restore put back inbounds, clients, outbounds, routing, settings
   * and users, and silently dropped the rest. So restoring a backup wiped the
   * bot: the token gone, the plans gone, and nothing said. Copying every key
   * the file carries also means a key added later is restored without this
   * having to be edited again.
   *
   * Two things are deliberately not taken from the file. The session secret
   * stays this server's own, or every cookie it has ever issued would be
   * forgeable from a backup; and the sessions stay this server's own, or the
   * admin doing the restore is signed out by it.
   */
  const KEEP_OURS = new Set(['sessions']);
  /*
   * This machine's own login password, which no backup carries and no backup
   * may replace. It is stripped on the way out, so the file has a `server`
   * block with an empty password in it - copying that over would throw away
   * the one this box is actually using and leave the dashboard claiming it
   * knows nothing. Whose server it is does not change with a restore.
   */
  const keepServerPassword = String((d.server || {}).password || '');
  for (const [key, value] of Object.entries(incoming)) {
    if (KEEP_OURS.has(key)) continue;
    d[key] = value;
  }
  if (keepServerPassword) {
    if (!d.server || typeof d.server !== 'object') d.server = {};
    d.server.password = keepServerPassword;
  }

  const takeAddress = ['1', 'true', 'yes'].includes(String(req.query.takeAddress || ''));
  const kept = takeAddress ? [] : prepareRestore(incoming, keepSettings);
  // Never overwrite the files backing the destination's active TLS settings.
  const certsBack = backup.restoreCerts(incoming, takeAddress ? {} : keepSettings);
  d.settings = { ...incoming.settings, sessionSecret: keepSecret };
  for (const { key, path: where } of certsBack) d.settings[key] = where;
  delete d.files;

  d.users = (Array.isArray(incoming.users) && incoming.users.length) ? incoming.users : keepUsers;
  /*
   * Whoever signs in next does so with the accounts out of the file, which is
   * the whole point of moving - but nobody guesses it, so it is said out loud.
   *
   * By the stored password and not by the name: both servers call their admin
   * "admin", so comparing names says nothing changed while the password that
   * actually opens the panel has just been replaced.
   */
  const asLogins = (users) => JSON.stringify(
    (users || []).map((u) => [u.username, u.password || u.hash || '']).sort()
  );
  const accountsChanged = Array.isArray(incoming.users) && incoming.users.length
    && asLogins(incoming.users) !== asLogins(keepUsers);
  // keep only sessions whose admin survived the restore, so the caller is not
  // signed out by restoring a backup that still contains their own account
  const userIds = new Set(d.users.map((u) => u.id));
  d.sessions = keepSessions.filter((session) => userIds.has(session.userId));
  db.saveNow();
  await xray.apply();

  /*
   * The bot is a running process holding the old token. If the file carried a
   * different one it has to be picked up, or the panel shows one bot's
   * settings while another one answers.
   */
  let botNote = '';
  const nowToken = (d.bot || {}).token || '';
  if (nowToken !== hadBotToken) {
    try {
      telegram.stop();
      if (d.bot && d.bot.enabled && nowToken) await telegram.start();
      botNote = nowToken ? ' the bot was restarted on the restored token' : ' the bot was stopped';
    } catch (err) {
      botNote = ` the bot could not be restarted: ${err.message}`;
    }
  }
  logEvent('settings', `configuration restored from backup -${botNote || ' everything in the file was put back'}`);

  /*
   * What came back, in enough detail to be believed.
   *
   * "Configuration restored" on its own is why a good restore gets reported
   * as a failed one: the admin opens the Bot page, is asked to sign in again
   * because the accounts came out of the file, and concludes the bot settings
   * were lost. Counting what landed, and saying plainly that the sign-in has
   * moved, is the difference.
   */
  res.json({
    ok: true,
    bot: !!(d.bot && d.bot.token),
    restarted: !!botNote,
    accountsChanged: !!accountsChanged,
    keptOurAddress: kept,
    certsRestored: certsBack.length,
    restored: {
      inbounds: (d.inbounds || []).length,
      clients: (d.clients || []).length,
      plans: ((d.bot || {}).plans || []).length,
      botToken: !!(d.bot || {}).token,
      botAdmin: !!(d.bot || {}).adminId,
      gateway: !!(((d.bot || {}).pay || {}).gateway || {}).apiKey,
      resellers: (d.resellers || []).length
    }
  });
});

/* ------------------------------------------------------------- nodes ---- */

/*
 * Other servers this panel uses as exits, each with Xray and a small agent on
 * it (src/nodes.js). Added with the code the node's installer prints, or by
 * the panel installing it over SSH; then watched, driven, and turned into an
 * outbound - with a routing rule for an inbound, if asked - in one step.
 */
const nodesLib = require('../nodes');
const nodeJobs = new Map();   // id -> { at, state, error, node }

router.get('/nodes', leaderOnly, async (req, res) => {
  const list = nodesLib.nodes();
  await Promise.all(list.map((n) => nodesLib.refresh(n, { timeout: 6000 })));
  res.json({
    nodes: list.map(nodesLib.view),
    tunnelHosts: [...new Set([...(db.data.tunnels || []).map(t => t.host),
      ...rathole.list().filter(t => !t.exitNode).map(t => t.iranHost)])].filter(host =>
      host && !list.some(n => n.host.toLowerCase() === host.toLowerCase())),
    inbounds: (db.data.inbounds || []).map((i) => ({ id: i.id, tag: i.tag, label: `${i.remark || i.tag} · ${i.protocol}:${i.port}` })),
    installCommand: 'bash <(curl -fsSL https://raw.githubusercontent.com/git-nexv/nexv-panel/main/scripts/node-install.sh)'
  });
});

router.post('/nodes', leaderOnly, async (req, res) => {
  const body = req.body || {};
  try {
    const { node, again } = await nodesLib.add({ code: body.code, name: body.name });
    logEvent('node', `${again ? 'reconnected' : 'added'} node "${node.name}" (${node.host})`);
    res.json({ node: nodesLib.view(node), again });
  } catch (err) {
    bad(res, err.message);
  }
});

/* minutes of work, so it runs on its own and the page asks how it is going */
router.post('/nodes/ssh', leaderOnly, (req, res) => {
  const body = req.body || {};
  const id = db.id();
  const job = { at: Date.now(), state: 'running', error: '', node: null };
  nodeJobs.set(id, job);
  for (const [key, old] of nodeJobs) if (Date.now() - old.at > 3600000) nodeJobs.delete(key);
  const host = String(body.host || '').trim();
  nodesLib.installOverSsh({ host, port: body.port, user: body.user, password: body.password })
    .then((code) => nodesLib.add({ code, name: body.name, host }))
    .then(({ node, again }) => {
      job.state = 'done';
      job.node = nodesLib.view(node);
      logEvent('node', `${again ? 'reinstalled' : 'installed'} node "${node.name}" (${node.host}) over SSH`);
    })
    .catch((err) => {
      job.state = 'failed';
      job.error = err.message;
      logEvent('node', `installing a node on ${host} failed: ${err.message}`);
    });
  // the password goes no further than the line above
  if (req.body) delete req.body.password;
  res.json({ job: id });
});

router.get('/nodes/jobs/:id', leaderOnly, (req, res) => {
  const job = nodeJobs.get(req.params.id);
  if (!job) return bad(res, 'not found', 404);
  res.json({ state: job.state, error: job.error, node: job.node, seconds: Math.round((Date.now() - job.at) / 1000) });
});

router.get('/nodes/:id', leaderOnly, async (req, res) => {
  const node = nodesLib.byId(req.params.id);
  if (!node) return bad(res, 'not found', 404);
  const got = await nodesLib.refresh(node, { maxAge: 0 });
  res.json(Object.assign(nodesLib.view(node), { error: got.error || '' }));
});

router.put('/nodes/:id', leaderOnly, (req, res) => {
  const node = nodesLib.byId(req.params.id);
  if (!node) return bad(res, 'not found', 404);
  const name = String((req.body || {}).name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
  if (name) node.name = name;
  db.saveNow();
  res.json(nodesLib.view(node));
});

router.post('/nodes/:id/action', leaderOnly, async (req, res) => {
  const node = nodesLib.byId(req.params.id);
  if (!node) return bad(res, 'not found', 404);
  const what = String((req.body || {}).action || '');
  if (!nodesLib.ACTIONS.includes(what) || what === 'uninstall') return bad(res, 'unknown action');
  try {
    const out = await nodesLib.action(node, what);
    logEvent('node', `${what} on node "${node.name}"`);
    res.json(out);
  } catch (err) {
    bad(res, err.message);
  }
});

/*
 * An outbound to this node, and - when an inbound is named - a rule sending
 * that inbound's traffic out through it. Done again it adds only what is
 * missing, so it is also how a second inbound is pointed at the same node.
 */
router.post('/nodes/:id/outbound', leaderOnly, async (req, res) => {
  const d = db.data;
  const node = nodesLib.byId(req.params.id);
  if (!node) return bad(res, 'not found', 404);
  const inb = req.body && req.body.inboundId ? d.inbounds.find((i) => i.id === req.body.inboundId) : null;
  if (req.body && req.body.inboundId && !inb) return bad(res, 'inbound not found', 404);

  const before = { outbounds: d.outbounds.slice(), routing: d.routing.slice(), tag: node.outboundTag };
  let out = node.outboundTag ? d.outbounds.find((o) => o.tag === node.outboundTag) : null;
  let made = false;
  if (!out) {
    const base = `node-${node.name}`.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26) || 'node';
    let tag = /^node-?$/.test(base) ? `node-${node.host.replace(/[^A-Za-z0-9]+/g, '-')}`.slice(0, 26) : base;
    const stem = tag;
    let n = 2;
    while (knownTags().includes(tag)) tag = `${stem}-${n++}`;
    out = normalizeOutbound(nodesLib.outboundDraft(node, tag), null);
    const problem = validateOutbound(out, null);
    if (problem) return bad(res, problem);
    out.id = db.id();
    out.createdAt = Date.now();
    d.outbounds.push(out);
    node.outboundTag = tag;
    made = true;
  }
  let rule = null;
  if (inb) {
    rule = d.routing.find((r) => r.inboundTag === inb.tag && r.outboundTag === out.tag) || null;
    if (!rule) {
      /* any rule that already sent this inbound somewhere else is switched
         off, not deleted: the inbound now goes through this node, and the
         old rule is still there to turn back on */
      for (const r of d.routing) {
        if (r.inboundTag === inb.tag && r.enable !== false && !r.domain && !r.ip && !r.port && !r.protocol) r.enable = false;
      }
      rule = normalizeRule({ name: `${inb.remark || inb.tag} → ${node.name}`, outboundTag: out.tag, inboundTag: inb.tag, enable: true }, null);
      rule.id = db.id();
      rule.createdAt = Date.now();
      d.routing.push(rule);
    }
  }
  db.saveNow();
  const applied = await xray.apply();
  if (!applied.ok) {
    d.outbounds = before.outbounds;
    d.routing = before.routing;
    node.outboundTag = before.tag;
    db.saveNow();
    await xray.apply();
    return bad(res, applied.error);
  }
  logEvent('node', `node "${node.name}": ${made ? `outbound "${out.tag}" made` : `outbound "${out.tag}" kept`}${inb ? `, ${inb.remark || inb.tag} goes through it` : ''}`);
  res.json({ outbound: out, rule, made });
});

/*
 * A node's SSH login, at the same addresses and with the same answers as the
 * main server's /server/password and friends - one card draws both.
 */
const nodeOr404 = (req, res) => {
  const node = nodesLib.byId(req.params.id);
  if (!node) bad(res, 'not found', 404);
  return node;
};

router.get('/nodes/:id/password', leaderOnly, (req, res) => {
  const node = nodeOr404(req, res);
  if (node) res.json(nodesLib.sshStatus(node));
});

router.post('/nodes/:id/password', leaderOnly, async (req, res) => {
  const node = nodeOr404(req, res);
  if (!node) return;
  try {
    const out = await nodesLib.setPassword(node, req.body || {});
    logEvent('node', `the SSH password of node "${node.name}" was changed from the panel`);
    res.json(out);
  } catch (err) { bad(res, err.message); }
});

router.put('/nodes/:id/auto-rotate', leaderOnly, (req, res) => {
  const node = nodeOr404(req, res);
  if (!node) return;
  const body = req.body || {};
  const out = nodesLib.setAutoRotate(node, body.on, body.everyHours);
  logEvent('node', body.on
    ? `the SSH password of node "${node.name}" will change itself every ${out.everyHours} hours`
    : `the SSH password of node "${node.name}" will no longer change itself`);
  res.json(out);
});

router.put('/nodes/:id/notify-bot', leaderOnly, async (req, res) => {
  const node = nodeOr404(req, res);
  if (!node) return;
  try { res.json(await nodesLib.setNotify(node, !!(req.body || {}).on)); } catch (err) { bad(res, err.message); }
});

router.post('/nodes/:id/ssh-port', leaderOnly, async (req, res) => {
  const node = nodeOr404(req, res);
  if (!node) return;
  try {
    const out = await nodesLib.setPort(node, req.body || {});
    logEvent('node', `ssh on node "${node.name}" moved to port ${out.sshPort}`);
    res.json(out);
  } catch (err) { bad(res, err.message); }
});

router.put('/nodes/:id/ssh-rotate', leaderOnly, (req, res) => {
  const node = nodeOr404(req, res);
  if (!node) return;
  const body = req.body || {};
  res.json(body.port !== undefined ? nodesLib.setRotatePort(node, body.port) : nodesLib.sshStatus(node));
});

/* forgotten here, and - when asked - everything removed from the server too */
router.delete('/nodes/:id', leaderOnly, async (req, res) => {
  if (rathole.list().some(t => t.exitNode === req.params.id)) return bad(res, 'Remove the reverse exit first');
  const d = db.data;
  const node = nodesLib.byId(req.params.id);
  if (!node) return bad(res, 'not found', 404);
  let uninstalled = false;
  if (String(req.query.uninstall || '') === '1') {
    try { await nodesLib.action(node, 'uninstall'); uninstalled = true; } catch (_) { /* gone already, or unreachable */ }
  }
  const tag = node.outboundTag;
  let rules = 0;
  if (tag) {
    rules = d.routing.filter((r) => r.outboundTag === tag).length;
    d.routing = d.routing.filter((r) => r.outboundTag !== tag);
    for (const r of d.routing) {
      if (r.backupTags && r.backupTags.includes(tag)) r.backupTags = r.backupTags.filter((t) => t !== tag);
    }
    d.outbounds = d.outbounds.filter((o) => o.tag !== tag);
    if (db.settings.defaultOutbound === tag) db.settings.defaultOutbound = 'direct';
  }
  nodesLib.remove(node.id);
  db.saveNow();
  if (tag) await xray.apply();
  logEvent('node', `removed node "${node.name}"${uninstalled ? ' and uninstalled it' : ''}${tag ? `, with outbound "${tag}" and ${rules} rule(s)` : ''}`);
  res.json({ ok: true, uninstalled, rules });
});

// eslint-disable-next-line no-unused-vars -- express needs the 4-argument shape
router.use((err, req, res, next) => {
  console.error(`[api] ${req.method} ${req.originalUrl} failed:`, err.message);
  if (res.headersSent) return;
  res.status(500).json({ error: err.message || 'the panel hit an unexpected error' });
});

module.exports = router;
module.exports.subUrl = subUrl;
module.exports.createClient = createClient;

module.exports.bootPayload = bootPayload;
module.exports.payWebhook = payWebhook;
module.exports.nowpayWebhook = nowpayWebhook;
