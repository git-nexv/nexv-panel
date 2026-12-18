'use strict';
/**
 * Reseller panels.
 *
 * The person who runs this server - the leader - can hand out panels of their
 * own to people who sell on their behalf. A reseller signs in at their own
 * address, sees three pages and nothing else, and spends a balance the leader
 * credits. Every gigabyte they hand out costs them, so the leader is selling
 * capacity rather than trust.
 *
 * A reseller is an ordinary user with role 'reseller' plus a record here: that
 * way sessions, password hashing and sign-out are the ones already in use and
 * not a second implementation with its own holes.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');

const DATA_DIR = process.env.NEXV_DATA_DIR || '/etc/nexv/data';
const BOT_DIR = path.join(DATA_DIR, 'bots');

/** What a gigabyte costs when nobody has said otherwise anywhere. */
const DEFAULT_PRICE_PER_GB = 3000;

/**
 * The price one reseller pays per gigabyte.
 *
 * One number is set for the whole panel and every reseller follows it, so
 * raising the price is one edit rather than one per person. A reseller with a
 * number of their own overrides it - that is what `pricePerGB` on the record
 * means, and zero (or missing) means "whatever the panel says today".
 *
 * A panel with an unlimited balance pays nothing at all: its price is zero
 * whatever either number says.
 */
function priceFor(reseller) {
  if (isUnlimitedBalance(reseller)) return 0;
  const own = Number(reseller && reseller.pricePerGB) || 0;
  if (own > 0) return own;
  return defaultPrice();
}

/**
 * A panel the leader does not bill.
 *
 * Switched on by the leader for one reseller: every gigabyte costs them
 * nothing, so they can go on making clients with a balance of zero. It is a
 * different thing from `allowUnlimited`, which is about a client having no
 * quota - this one is about the panel having no bill.
 */
function isUnlimitedBalance(reseller) {
  return !!(reseller && reseller.unlimitedBalance);
}

function defaultPrice() {
  const set = Number(db.settings.pricePerGB) || 0;
  return set > 0 ? set : DEFAULT_PRICE_PER_GB;
}

function all() {
  const d = db.data;
  if (!Array.isArray(d.resellers)) d.resellers = [];
  return d.resellers;
}

function codes() {
  const d = db.data;
  if (!Array.isArray(d.codes)) d.codes = [];
  return d.codes;
}

function byId(id) {
  return all().find((r) => r.id === id) || null;
}

/** The address a reseller signs in at: their slug, nothing else in it. */
function bySlug(slug) {
  const clean = String(slug || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return null;
  return all().find((r) => r.slug === clean) || null;
}

function forUser(user) {
  if (!user || user.role !== 'reseller' || !user.resellerId) return null;
  return byId(user.resellerId);
}

/**
 * A slug nobody can guess, and which cannot collide with the leader's own
 * path - somebody who reached the leader's panel through a reseller's link
 * would be a hole with no bottom.
 */
function freeSlug() {
  for (let i = 0; i < 50; i++) {
    const slug = `r-${crypto.randomBytes(7).toString('base64url')}`;
    const leader = String(db.settings.webBasePath || '').replace(/^\/+|\/+$/g, '');
    if (slug !== leader && !bySlug(slug)) return slug;
  }
  throw new Error('could not find a free address');
}

/**
 * Which inbounds a reseller may sell on.
 *
 * It used to be one, a single `inboundId`, and that was the wrong shape twice
 * over: a leader with four inbounds could only hand over one of them, and the
 * reseller's customers each got a single way in - so the day that inbound was
 * blocked, every client that panel had ever sold went dark at once. The list
 * is what is stored now, and the single id is kept in step with its first
 * entry so that an older build, and the leader's own summary line, still read
 * something sensible.
 *
 * Order matters: the first is the primary, the one a single pasted link points
 * at, exactly as it is for a client.
 */
function inboundIdsOf(reseller) {
  if (!reseller) return [];
  const list = Array.isArray(reseller.inboundIds) ? reseller.inboundIds : [];
  const clean = [];
  for (const id of list) {
    const key = String(id || '').trim();
    if (key && !clean.includes(key)) clean.push(key);
  }
  // nothing in the list: a panel made before this, which has the one field
  if (!clean.length && reseller.inboundId) clean.push(String(reseller.inboundId));
  return clean;
}

/** Write the list, keeping the legacy single field pointing at its first. */
function setInbounds(reseller, ids) {
  const clean = [];
  for (const id of (Array.isArray(ids) ? ids : [ids])) {
    const key = String(id || '').trim();
    if (key && !clean.includes(key)) clean.push(key);
  }
  reseller.inboundIds = clean;
  reseller.inboundId = clean[0] || '';
  return clean;
}

/** The ones that are both theirs and still exist, in the leader's order. */
function inboundsOf(reseller, inbounds) {
  const mine = new Set(inboundIdsOf(reseller));
  return (inbounds || []).filter((i) => mine.has(i.id));
}

function create({ name, inboundId, inboundIds, balance, pricePerGB, allowUnlimited, unlimitedBalance, note }) {
  const reseller = {
    id: db.id(),
    name: String(name || '').trim() || 'reseller',
    slug: freeSlug(),
    userId: '',                       // set when they register
    balance: Number(balance) || 0,
    // 0 means "follow the panel-wide price", which is what most should do
    pricePerGB: Number(pricePerGB) > 0 ? Number(pricePerGB) : 0,
    allowUnlimited: Boolean(allowUnlimited),
    // true means this panel is never billed: see isUnlimitedBalance()
    unlimitedBalance: Boolean(unlimitedBalance),
    inboundId: '',
    inboundIds: [],
    enable: true,
    note: String(note || ''),
    spent: 0,
    createdAt: Date.now(),
    lastLoginAt: 0
  };
  setInbounds(reseller, Array.isArray(inboundIds) && inboundIds.length ? inboundIds : [inboundId]);
  all().push(reseller);
  db.saveNow();
  return reseller;
}

function remove(id) {
  const reseller = byId(id);
  if (!reseller) return null;
  db.data.resellers = all().filter((r) => r.id !== id);
  // their sign-in stops working, and so does any session they hold
  if (reseller.userId) {
    db.data.users = db.data.users.filter((u) => u.id !== reseller.userId);
    db.data.sessions = db.data.sessions.filter((s) => s.userId !== reseller.userId);
  }
  db.data.codes = codes().filter((c) => c.resellerId !== id);
  db.saveNow();
  return reseller;
}

/* ------------------------------- the wallet ------------------------------ */

/**
 * What a client costs its reseller. Priced on the quota, because that is the
 * thing being sold; a client with no quota cannot be priced at all and so is
 * not something a reseller may make.
 */
function costOf(totalGB, reseller) {
  const gb = Number(totalGB) || 0;
  return Math.round(gb * priceFor(reseller));
}

function adjust(reseller, amount, reason) {
  reseller.balance = Math.round((Number(reseller.balance) || 0) + Number(amount));
  logLine(reseller, amount, reason);
  db.saveNow();
  return reseller.balance;
}

/** Every movement of money, kept on the reseller so the leader can read it. */
function logLine(reseller, amount, reason) {
  if (!Array.isArray(reseller.ledger)) reseller.ledger = [];
  reseller.ledger.unshift({ at: Date.now(), amount: Number(amount), reason: String(reason || '') });
  if (reseller.ledger.length > 200) reseller.ledger.length = 200;
}

/**
 * Take the cost of a client, or say why it cannot be taken.
 *
 * A quota of zero means unlimited, and unlimited cannot be priced - so on a
 * reseller's account it is not a cheap client, it is not a client at all. The
 * refusal lives here rather than only in the route that happens to call it:
 * this is the one place a reseller's balance is spent, so anything that sells
 * on their behalf - the form today, their own bot later - is covered by it
 * without having to remember.
 */
function charge(reseller, totalGB, label) {
  const gb = Number(totalGB) || 0;
  if (gb <= 0) {
    if (reseller && reseller.allowUnlimited) return { ok: true, cost: 0 };
    return { ok: false, cost: 0, error: 'set a quota - an unlimited client cannot be sold from this panel' };
  }
  /* a panel with an unlimited balance is not billed: nothing leaves the
     balance, so there is nothing to check it against and nothing to log */
  if (isUnlimitedBalance(reseller)) return { ok: true, cost: 0 };
  const cost = costOf(gb, reseller);
  if (cost <= 0) {
    /* Unreachable as things stand - for a panel that is billed, priceFor()
       never returns zero, because a cleared setting falls back to
       DEFAULT_PRICE_PER_GB. It stays as a
       backstop at the one place money is taken: selling capacity for nothing
       is the failure that leaves no trace of itself. */
    return { ok: false, cost: 0, error: 'no price is set per gigabyte, so nothing can be sold yet' };
  }
  if ((reseller.balance || 0) < cost) {
    return {
      ok: false,
      cost,
      error: `not enough balance: this needs ${cost.toLocaleString()} and you have ${(reseller.balance || 0).toLocaleString()}`
    };
  }
  reseller.balance -= cost;
  reseller.spent = (reseller.spent || 0) + cost;
  logLine(reseller, -cost, label || 'client created');
  db.saveNow();
  return { ok: true, cost };
}

/* ------------------------ giving back what is unused --------------------- */

/**
 * What a client is worth back.
 *
 * A reseller buys capacity, not a subscription: a client they delete with most
 * of its quota untouched is stock they never handed out, and it belongs back in
 * their balance. The refund is the share of what they actually paid that was
 * never used - `cost` is kept on the client for exactly this, so a price change
 * between the sale and the deletion cannot make the refund wrong.
 *
 * Only the volume counts. Days are not refunded: time was available whether or
 * not anybody took it.
 */
function refundValue(client) {
  const totalGB = Number(client.totalGB) || 0;
  const paid = Math.round(Number(client.cost) || 0);
  if (totalGB <= 0 || paid <= 0) return { gb: 0, amount: 0 };

  const usedGB = ((Number(client.up) || 0) + (Number(client.down) || 0)) / 1024 ** 3;
  const leftGB = Math.max(0, totalGB - usedGB);
  return {
    gb: leftGB,
    amount: Math.min(paid, Math.round(paid * (leftGB / totalGB)))
  };
}

/** Hand it back, and say how much. Safe to call for a client nobody paid for. */
function refundClient(client, why) {
  const owner = client && client.resellerId ? byId(client.resellerId) : null;
  if (!owner) return { amount: 0, gb: 0 };
  const { gb, amount } = refundValue(client);
  if (amount <= 0) return { amount: 0, gb };
  adjust(owner, amount, why || `${client.email}: unused quota returned`);
  /*
   * Nothing more is owed on this client: the unused share has gone back and the
   * rest was consumed. Subtracting the refund instead of clearing it would let
   * a second call hand back a share of the remainder - which cannot happen
   * through the API, since the client is deleted in the same breath, but a
   * function that pays twice when called twice is a trap to leave lying around.
   */
  client.cost = 0;
  return { amount, gb, balance: owner.balance, reseller: owner };
}

/* ------------------------------ charge codes ----------------------------- */

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no O/0, no I/1

function makeCode(length = 16) {
  const size = Math.min(24, Math.max(12, Number(length) || 16));
  let out = '';
  const bytes = crypto.randomBytes(size);
  for (let i = 0; i < size; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/** What a code is for. Only ever one of these two. */
const KINDS = ['topup', 'gift'];
function kindOf(value) { return KINDS.includes(value) ? value : 'topup'; }

/**
 * A code worth money, made out to one reseller.
 *
 * Tied to a panel rather than loose: a code that anybody could redeem is a code
 * that the wrong person redeems, and the leader always knows who they are
 * topping up. The kind - money they paid for, or money given - changes nothing
 * about how it is spent; it is there so the ledger says which it was.
 */
function issueCode({ amount, resellerId, kind, note, length }) {
  const code = {
    id: db.id(),
    code: makeCode(length),
    amount: Math.round(Number(amount) || 0),
    resellerId: resellerId || '',
    kind: kindOf(kind),
    note: String(note || ''),
    createdAt: Date.now(),
    usedAt: 0,
    usedBy: ''
  };
  codes().unshift(code);
  db.saveNow();
  return code;
}

/**
 * Spend a code. Wrong code, spent code, and somebody else's code all give the
 * same answer on purpose: a reseller poking at codes learns nothing from it.
 */
function redeem(reseller, typed) {
  const wanted = String(typed || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!wanted) return { ok: false, error: 'enter a code' };

  const entry = codes().find((c) => c.code === wanted);
  const usable = entry
    && !entry.usedAt
    && (!entry.resellerId || entry.resellerId === reseller.id);
  if (!usable) return { ok: false, error: 'that code is not valid' };

  entry.usedAt = Date.now();
  entry.usedBy = reseller.id;
  adjust(reseller, entry.amount, `${kindOf(entry.kind) === 'gift' ? 'gift' : 'top-up'} code ${entry.code}`);
  return { ok: true, amount: entry.amount, balance: reseller.balance };
}

/* ---------------------------- their own bot ------------------------------ */

/**
 * Each reseller's bot lives in a file of its own.
 *
 * Not in db.json beside the leader's: the leader's bot is the one selling on
 * this server every day, and a reseller editing screens, plans and a token has
 * no business sharing a record with it. One file per reseller also means a
 * broken one is one broken file.
 */
function botFile(reseller) {
  return path.join(BOT_DIR, `${reseller.id}.json`);
}

function readBot(reseller) {
  try {
    return JSON.parse(fs.readFileSync(botFile(reseller), 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeBot(reseller, value) {
  fs.mkdirSync(BOT_DIR, { recursive: true, mode: 0o750 });
  fs.writeFileSync(botFile(reseller), JSON.stringify(value, null, 2), { mode: 0o600 });
  return value;
}

/* --------------------------- their sign-in ------------------------------- */

/**
 * A reseller signs in as an ordinary user, so their account is one of
 * db.data.users with role 'reseller' pointing back here. Two ways one comes
 * into being: the leader fills it in from the Admins page, or - when the
 * leader leaves it blank - whoever opens the address first chooses it.
 */
function userOf(reseller) {
  if (!reseller || !reseller.userId) return null;
  return (db.data.users || []).find((u) => u.id === reseller.userId) || null;
}

function usernameOf(reseller) {
  const user = userOf(reseller);
  return user ? user.username : '';
}

/** Free for this reseller to take: not in use by anybody but themselves. */
function usernameTaken(name, reseller) {
  const wanted = String(name || '').trim();
  return (db.data.users || []).some(
    (u) => u.username === wanted && u.id !== (reseller && reseller.userId)
  );
}

/**
 * Set or change what a reseller signs in with.
 *
 * The password is only ever kept as a bcrypt hash, here as everywhere else, so
 * there is nothing to read back later - the leader sees the username and sets
 * a new password when they need one. Changing the password drops that person's
 * sessions, which is the whole point of changing it.
 */
async function setCredentials(reseller, { username, password, hash }) {
  const name = username === undefined ? usernameOf(reseller) : String(username || '').trim();
  const pass = password === undefined || password === null ? '' : String(password);
  const existing = userOf(reseller);

  if (name.length < 3) return { ok: false, error: 'pick a username of at least three characters' };
  if (usernameTaken(name, reseller)) return { ok: false, error: 'that username is taken' };
  if (pass && pass.length < 8) return { ok: false, error: 'pick a password of at least eight characters' };
  if (!existing && !pass && !hash) return { ok: false, error: 'a new account needs a password' };

  if (!existing) {
    const user = await auth.createUser(name, pass || 'x'.repeat(24), 'reseller');
    if (hash) user.password = String(hash);       // chosen at purchase, kept only as a hash
    user.resellerId = reseller.id;
    reseller.userId = user.id;
    db.saveNow();
    return { ok: true, created: true, username: name };
  }

  const renamed = existing.username !== name;
  existing.username = name;
  existing.resellerId = reseller.id;              // repairs a half-made link
  db.saveNow();
  if (pass) await auth.setPassword(existing.id, pass);   // also ends their sessions
  return { ok: true, created: false, renamed, passwordChanged: !!pass, username: name };
}

/**
 * Throw the account away and put the panel back to how it started: the address
 * offers to make an account again. For when the leader hands a panel to
 * somebody else.
 */
function clearCredentials(reseller) {
  const user = userOf(reseller);
  if (!user) return false;
  db.data.users = db.data.users.filter((u) => u.id !== user.id);
  db.data.sessions = db.data.sessions.filter((s) => s.userId !== user.id);
  reseller.userId = '';
  db.saveNow();
  return true;
}

/** Something readable to hand over, when the leader cannot think of one. */
/*
 * A password to hand to a reseller.
 *
 * Twenty characters, and drawn with randomInt rather than a byte modulo the
 * alphabet length: 256 does not divide 56, so a modulo makes the first eight
 * letters of the pool fractionally likelier than the rest. It is a small bias
 * and it is a silly one to carry in something whose only job is to be
 * unguessable.
 */
function suggestPassword() {
  const pool = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 20; i++) out += pool[crypto.randomInt(pool.length)];
  return out;
}

/* ------------------------------ what they see ---------------------------- */

/**
 * The inbounds the leader picked for this panel, put on every one of its
 * clients.
 *
 * A reseller does not choose inbounds: the leader does, once, for the whole
 * panel, and every client that panel has ever sold follows that choice. So
 * ticking a new inbound for a reseller hands it to all their customers at
 * once, and unticking one takes it off all of them. Only inbounds that still
 * exist and carry clients count; a panel left with none of those keeps its
 * clients where they are rather than leaving them with no way in at all.
 *
 * Returns how many clients changed.
 */
function syncClients(reseller) {
  const { CLIENT_PROTOCOLS } = require('./xray');
  const membership = require('./membership');
  const live = new Map((db.data.inbounds || []).map((i) => [i.id, i]));
  const ids = inboundIdsOf(reseller)
    .filter((id) => live.has(id) && CLIENT_PROTOCOLS.includes(live.get(id).protocol));
  if (!ids.length) return 0;
  let changed = 0;
  for (const c of clientsOf(reseller)) {
    const now = membership.inboundIdsOf(c);
    if (now.length === ids.length && now.every((id, n) => id === ids[n])) continue;
    membership.setInbounds(c, ids);
    changed++;
  }
  return changed;
}

/** Every reseller panel at once; how many clients changed. */
function syncAllClients() {
  let changed = 0;
  for (const r of (db.data.resellers || [])) changed += syncClients(r);
  return changed;
}

/** Their own clients, and nobody else's. */
function clientsOf(reseller) {
  return (db.data.clients || []).filter((c) => c.resellerId === reseller.id);
}

/** The figures the leader wants in front of them for one reseller. */
function summary(reseller) {
  const clients = clientsOf(reseller);
  const used = clients.reduce((a, c) => a + (c.up || 0) + (c.down || 0), 0);
  const sold = clients.reduce((a, c) => a + (Number(c.totalGB) || 0), 0);
  return {
    id: reseller.id,
    name: reseller.name,
    slug: reseller.slug,
    enable: reseller.enable !== false,
    registered: !!reseller.userId,
    username: usernameOf(reseller),
    balance: reseller.balance || 0,
    spent: reseller.spent || 0,
    pricePerGB: priceFor(reseller),
    // what is stored rather than what it works out to: 0 means "follow the panel"
    priceOverride: Number(reseller.pricePerGB) || 0,
    allowUnlimited: !!reseller.allowUnlimited,
    unlimitedBalance: isUnlimitedBalance(reseller),
    inboundId: reseller.inboundId || '',
    inboundIds: inboundIdsOf(reseller),
    note: reseller.note || '',
    createdAt: reseller.createdAt,
    lastLoginAt: reseller.lastLoginAt || 0,
    clients: clients.length,
    active: clients.filter((c) => c.enable !== false).length,
    soldGB: sold,
    usedBytes: used,
    hasBot: !!readBot(reseller)
  };
}

module.exports = {
  DEFAULT_PRICE_PER_GB, BOT_DIR,
  all, codes, byId, bySlug, forUser, create, remove,
  costOf, charge, adjust, issueCode, redeem, makeCode, KINDS, kindOf,
  priceFor, defaultPrice, isUnlimitedBalance, refundValue, refundClient,
  readBot, writeBot, botFile, clientsOf, summary, syncClients, syncAllClients,
  inboundIdsOf, setInbounds, inboundsOf,
  userOf, usernameOf, usernameTaken, setCredentials, clearCredentials, suggestPassword
};
