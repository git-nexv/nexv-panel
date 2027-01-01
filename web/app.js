'use strict';
window.__nexvBooted = true;
/* NexV Panel — single-page frontend, no build step. */

/* The panel can live under a secret base path; the server injects it here.
   Every request and redirect is built from it, so nothing depends on how the
   current URL happens to be spelled. */
const BASE = window.__NEXV_BASE__ || './';
/*
 * Two budgets, because the two kinds of request are nothing alike.
 *
 * Reading is fast, and a short deadline is what tells somebody the panel is
 * unreachable instead of leaving a page spinning. Writing is not: anything
 * that changes the configuration ends in xray.apply(), which tests the config
 * by spawning a thirty-megabyte binary and then restarts the service - and the
 * server allows that restart thirty seconds, twice over if it has to put the
 * previous configuration back, plus a journal read. So the server's own worst
 * case is over a minute while the browser used to give up at twenty seconds,
 * on every single request.
 *
 * That is why an import "never worked": the import is simply the heaviest of
 * these, so it was the one that lost the race every time. The work carried on
 * and often finished - the browser had just stopped listening, and the retry
 * then collided with the clients the first attempt had already created.
 */
const REQUEST_TIMEOUT = 20000;
const WRITE_TIMEOUT = 120000;

/* localStorage throws outright when the browser blocks site data - Safari with
   "Block All Cookies", private windows, some in-app browsers. It only ever
   holds the theme preference, so every access degrades to a no-op. */
const store = {
  get(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch (_) { /* preference is not persisted */ }
  }
};

/* ------------------------------- helpers -------------------------------- */

/*
 * Answers the first paint already has.
 *
 * /boot hands back who you are, the settings, the dashboard status and the
 * version in one request, and the handful of seconds that follow are exactly
 * when the pages that need them are drawn. So they are parked here and the
 * GETs for them are answered without going back to the server - five round
 * trips on a slow link become one. Anything written clears the lot, so a save
 * is never followed by a stale read.
 */
const primed = new Map();
const PRIME_TTL = 6000;

function prime(path, value) {
  if (value === undefined || value === null) return;
  primed.set(path, { at: Date.now(), value });
}

function primedAnswer(path) {
  const hit = primed.get(path);
  if (!hit) return undefined;
  if (Date.now() - hit.at > PRIME_TTL) { primed.delete(path); return undefined; }
  // a fresh object each time: a caller that edits what it got must not edit
  // what the next caller gets
  return JSON.parse(JSON.stringify(hit.value));
}

const api = {
  async request(method, path, body, opts = {}) {
    if (method === 'GET') {
      const ready = primedAnswer(path);
      if (ready !== undefined) return ready;
    } else {
      primed.clear();
    }
    const abort = new AbortController();
    const budget = opts.timeout
      || (method === 'GET' ? REQUEST_TIMEOUT : WRITE_TIMEOUT);
    const timer = setTimeout(() => abort.abort(), budget);
    const send = () => fetch(`${BASE}api${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: abort.signal
    });
    /* a request that ran out of time may well have landed: saying otherwise
       invites a retry that collides with what the first attempt wrote */
    const tooSlow = () => new Error(method === 'GET'
      ? 'The server did not respond in time'
      : 'The server is taking too long. It may still be working - reload the page before trying again.');
    let res;
    try {
      try {
        res = await send();
      } catch (err) {
        if (err.name === 'AbortError') throw tooSlow();
        /*
         * One quiet second try, for GETs only.
         *
         * A GET that fails before it is answered has changed nothing, and the
         * usual reason is not a server that has gone away: it is a connection
         * that was closed between two requests and written to anyway. Asking
         * again turns what the panel used to report as "could not reach the
         * server" into a hiccup nobody sees. A write is never repeated, since
         * it may have been carried out before the connection broke.
         */
        if (method !== 'GET') throw new Error('Could not reach the server');
        await new Promise((r) => setTimeout(r, 150));
        try {
          res = await send();
        } catch (again) {
          throw again.name === 'AbortError' ? tooSlow() : new Error('Could not reach the server');
        }
      }
    } finally {
      clearTimeout(timer);
    }

    const serverDate = res.headers.get('date');
    if (serverDate) {
      const parsed = Date.parse(serverDate);
      if (Number.isFinite(parsed)) state.clockOffset = parsed - Date.now();
    }
    if (res.status === 401) { location.href = `${BASE}login`; throw new Error('unauthorized'); }
    const text = await res.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        throw new Error(`Unexpected reply from ${path} (HTTP ${res.status})`);
      }
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  },
  get: (p, opts) => api.request('GET', p, null, opts),
  post: (p, b, opts) => api.request('POST', p, b, opts),
  put: (p, b, opts) => api.request('PUT', p, b, opts),
  del: (p, opts) => api.request('DELETE', p, null, opts)
};

/*
 * Everything a person reads is set here, which is why the translation hooks in
 * here rather than at four hundred call sites: `text`, `title` and
 * `placeholder`, the strings passed as children, and the plain text inside an
 * `html` fragment. A string with no entry in the table comes back untouched.
 */
const t = (value) => (window.NEXV_I18N ? window.NEXV_I18N.t(value) : value);

/*
 * The words in a small markup fragment, leaving the tags alone. Text runs come
 * in three shapes and all three carry labels: before the first tag, between
 * two tags, and after the last one - `<i></i>Active` and `<svg…/> New client`
 * are both the third.
 */
const tHtml = (value) => String(value).replace(/(^|>)([^<>]+)(?=<|$)/g, (whole, lead, inner) => {
  const translated = t(inner);
  return translated === inner ? whole : lead + translated;
});

const TRANSLATED_ATTRS = ['title', 'placeholder', 'aria-label'];

/*
 * A button whose job takes a moment says so, and only does it once.
 *
 * Pressing Save used to leave the key looking exactly as it had before while
 * a request went off to the server. Over a slow link that reads as a key that
 * did nothing, so it gets pressed again, and again - and every one of those
 * presses really did fire, so the save ran eight times and the eighth one's
 * toast was the one that finally appeared. Now the first press takes the key
 * out of service until its work is finished, and the key shows it is working
 * while it waits.
 */
function guardAsync(node, handler) {
  let running = false;
  return async function (event) {
    if (running) { event.preventDefault(); return undefined; }
    let result;
    try {
      result = handler.call(this, event);
    } catch (err) {
      throw err;
    }
    // a handler that finishes there and then needs none of this
    if (!result || typeof result.then !== 'function') return result;
    running = true;
    node.classList.add('working');
    node.setAttribute('aria-busy', 'true');
    try {
      return await result;
    } finally {
      running = false;
      node.classList.remove('working');
      node.removeAttribute('aria-busy');
    }
  };
}

const el = (tag, attrs = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (key === 'html') node.innerHTML = tHtml(value);
    else if (key === 'text') node.textContent = t(value);
    else if (key === 'onclick' && typeof value === 'function' && tag === 'button') {
      node.addEventListener('click', guardAsync(node, value));
    }
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (value !== null && value !== undefined && value !== false) {
      node.setAttribute(key, TRANSLATED_ATTRS.includes(key) ? t(value) : value);
    }
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(t(String(child))));
  }
  return node;
};

/*
 * A quota, written the way somebody would say it. Whole gigabytes stay
 * gigabytes; a trial of a hundred megabytes is 0.09765625 of one, and printing
 * that is how a perfectly good number becomes unreadable.
 */
function quotaText(gb) {
  const n = Number(gb) || 0;
  if (!n) return 'Unlimited';
  return Number.isInteger(n) ? `${n} GB` : bytes(n * 1024 ** 3);
}

function bytes(n) {
  n = Number(n) || 0;
  // a per-second rate is rarely a whole number, and 833.3333333333334 B/s
  // is not something anyone wants to read; rounding first also stops 1023.7
  // printing as "1024 B" instead of tipping over into KB
  if (Math.round(n) < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return `${n.toFixed(n >= 100 ? 0 : 1)} ${units[i]}`;
}

/**
 * A span to the second, which is what "how long has this address been on"
 * wants. `duration()` above rounds to the nearest useful unit and drops the
 * seconds entirely - right for an uptime, useless for something that has been
 * connected for forty seconds.
 */
function exactSpan(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (d || h) parts.push(`${h}h`);
  parts.push(`${m}m`);
  parts.push(`${sec}s`);
  return parts.join(' ');
}

/**
 * How long ago, in the fewest words that are still true.
 *
 * "last seen 14 Sept 2026, 09:12" is the honest answer and the wrong one: what
 * anybody wants from this column is whether it was minutes or months, read at
 * a glance down a list. The exact moment goes in the tooltip.
 */
function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return 'just now';
  if (s < 90) return 'a minute ago';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? 'an hour ago' : `${h} hours ago`;
  const d = Math.round(h / 24);
  if (d < 30) return d === 1 ? 'yesterday' : `${d} days ago`;
  const mo = Math.round(d / 30);
  if (mo < 12) return mo === 1 ? 'a month ago' : `${mo} months ago`;
  const y = Math.round(mo / 12);
  return y === 1 ? 'a year ago' : `${y} years ago`;
}

/*
 * A number somebody typed, in whatever digits their keyboard produces.
 *
 * `<input type="number">` throws away anything it does not recognise, and what
 * it does not recognise includes Persian digits, Arabic-Indic digits and a
 * thousands comma - the value simply becomes empty and is read as zero. On a
 * Persian keyboard that means a price typed as ۱۰۰۰۰۰ was saved as nothing at
 * all, with the field looking like it had taken it. So money and counts are
 * text fields that are normalised here instead.
 */
function toNumber(raw) {
  const text = String(raw == null ? '' : raw)
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))   // ۰-۹
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))   // ٠-٩
    .replace(/[^\d.-]/g, '');                                                // commas, spaces, ریال
  const n = Number(text);
  return Number.isFinite(n) ? n : 0;
}

/**
 * A field for a number that accepts the digits of either keyboard. Text, not
 * number, so nothing is silently dropped on the way in; what it hands back is
 * always a number.
 */
function numField(value, opts = {}) {
  const input = el('input', {
    type: 'text', inputmode: 'numeric', autocomplete: 'off',
    value: value === undefined || value === null ? '' : String(value),
    placeholder: opts.placeholder || '0'
  });
  if (opts.disabled) input.disabled = true;
  input.addEventListener('input', () => { if (opts.onInput) opts.onInput(toNumber(input.value)); });
  return input;
}

function duration(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

/**
 * A date, in the calendar the reader actually uses.
 *
 * "14 Sept 2026" in the middle of a Persian page is not a translation problem
 * you can solve with a dictionary - the month names and the calendar itself are
 * wrong. Persian gets fa-IR, which is Jalali with Persian digits; everything
 * else keeps the unambiguous day-month-year it had.
 */
function fmtDate(ts) {
  if (!ts) return t('Never');
  const locale = (window.NEXV_I18N && window.NEXV_I18N.lang() === 'fa') ? 'fa-IR' : 'en-GB';
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ts));
  } catch (_) { return new Date(ts).toLocaleString(); }
}

/** The day alone - a list has no room for the minute, and the tooltip has it. */
function fmtDay(ts) {
  if (!ts) return t('Never');
  const locale = (window.NEXV_I18N && window.NEXV_I18N.lang() === 'fa') ? 'fa-IR' : 'en-GB';
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(ts));
  } catch (_) { return new Date(ts).toLocaleDateString(); }
}

/** Just the clock, to the second - "since 10:31:04", not a whole date. */
function fmtTime(ts) {
  if (!ts) return t('Never');
  const locale = (window.NEXV_I18N && window.NEXV_I18N.lang() === 'fa') ? 'fa-IR' : 'en-GB';
  try {
    return new Intl.DateTimeFormat(locale, { timeStyle: 'medium' }).format(new Date(ts));
  } catch (_) { return new Date(ts).toLocaleTimeString(); }
}

function serverNow() {
  return Date.now() + (state.clockOffset || 0);
}

function daysLeft(ts) {
  if (!ts) return null;
  return Math.ceil((ts - serverNow()) / 86400000);
}

/* an error is worth reading twice; a "Saved" is not */
const TOAST_LIFE = { ok: 3000, err: 5200 };
const TOAST_MAX = 4;

function toast(message, kind = 'ok') {
  const box = document.getElementById('toasts');
  const node = el('div', { class: `toast ${kind}`, role: 'status', title: 'Dismiss' }, [
    el('span', { text: message })
  ]);
  // newest on top, and a burst of them does not become a wall
  box.prepend(node);
  /* the ones already on their way out do not count, and must not be counted:
     dismissing takes a moment, so counting every child would spin forever */
  const live = [...box.children].filter((n) => !n.dataset.going);
  for (const extra of live.slice(TOAST_MAX)) dismissToast(extra);

  const timer = setTimeout(() => dismissToast(node), TOAST_LIFE[kind] || TOAST_LIFE.ok);
  node.addEventListener('click', () => { clearTimeout(timer); dismissToast(node); });
  return node;
}

function dismissToast(node) {
  if (!node || node.dataset.going) return;
  node.dataset.going = '1';
  node.style.animation = 'none';
  node.style.transition = 'opacity .2s var(--ease), transform .24s var(--ease)';
  node.style.opacity = '0';
  node.style.transform = 'translateY(10px) scale(.96)';
  setTimeout(() => node.remove(), 250);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied to clipboard');
  } catch (_) {
    const ta = el('textarea', { style: 'position:fixed;opacity:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('Copied to clipboard');
  }
}

/* -------------------------------- icons --------------------------------- */

const ICONS = {
  dashboard: '<path d="M3 13h8V3H3v10Zm0 8h8v-6H3v6Zm10 0h8V11h-8v10Zm0-18v6h8V3h-8Z"/>',
  inbounds: '<path d="M4 6h16M4 12h16M4 18h10" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/>',
  outbounds: '<path d="M13 3v2h4.6l-8.3 8.3 1.4 1.4L19 6.4V11h2V3h-8ZM5 5h6v2H7v10h10v-4h2v6H5V5Z"/>',
  routing: '<path d="M6 3a3 3 0 0 0-1 5.8V11a3 3 0 0 0 3 3h3v2.2a3 3 0 1 0 2 0V14h3a3 3 0 0 0 3-3V8.8A3 3 0 1 0 16 3a3 3 0 0 0-1 5.8V11a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V8.8A3 3 0 0 0 6 3Z"/>',
  clients: '<path d="M16 11a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm-8 1a3 3 0 1 0-3-3 3 3 0 0 0 3 3Zm0 2c-2.7 0-6 1.3-6 3.5V20h8v-2.5c0-1 .5-2 1.4-2.8A11 11 0 0 0 8 14Zm8 0c-3 0-8 1.5-8 4.2V20h16v-1.8C24 15.5 19 14 16 14Z"/>',
  settings: '<path d="M12 15.5A3.5 3.5 0 1 1 15.5 12 3.5 3.5 0 0 1 12 15.5Zm7.4-2.4.1-1.1-.1-1.1 2-1.5-2-3.4-2.3.9a7.6 7.6 0 0 0-1.9-1.1L14.8 3H9.2l-.4 2.4a7.6 7.6 0 0 0-1.9 1.1l-2.3-.9-2 3.4 2 1.5-.1 1.1.1 1.1-2 1.5 2 3.4 2.3-.9a7.6 7.6 0 0 0 1.9 1.1l.4 2.4h5.6l.4-2.4a7.6 7.6 0 0 0 1.9-1.1l2.3.9 2-3.4Z"/>',
  logs: '<path d="M4 4h16v2H4V4Zm0 5h16v2H4V9Zm0 5h11v2H4v-2Zm0 5h11v2H4v-2Z"/>',
  account: '<path d="M12 12a5 5 0 1 0-5-5 5 5 0 0 0 5 5Zm0 2c-4 0-9 2-9 5v3h18v-3c0-3-5-5-9-5Z"/>',
  logout: '<path d="M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h5v-2H5V5h5V3Zm7.3 4.3-1.4 1.4L18.2 11H9v2h9.2l-2.3 2.3 1.4 1.4L22 12l-4.7-4.7Z"/>',
  update: '<path d="M12 3 4.8 10.2l1.4 1.4L11 6.8V17h2V6.8l4.8 4.8 1.4-1.4L12 3ZM5 19h14v2H5v-2Z"/>',
  sun: '<path d="M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Zm0 2.5a1 1 0 0 1 1 1V22a1 1 0 1 1-2 0v-1.5a1 1 0 0 1 1-1Zm0-18a1 1 0 0 1 1 1V4a1 1 0 1 1-2 0V2.5a1 1 0 0 1 1-1ZM22 11a1 1 0 1 1 0 2h-1.5a1 1 0 1 1 0-2H22ZM3.5 11a1 1 0 1 1 0 2H2a1 1 0 1 1 0-2h1.5Zm15.4 6.5a1 1 0 0 1 1.4 1.4l-1 1a1 1 0 0 1-1.5-1.4l1.1-1Zm-14.9-13a1 1 0 0 1 1.4 0l1 1.1A1 1 0 0 1 5 7L3.9 6a1 1 0 0 1 0-1.4Zm14.9 0a1 1 0 0 1 1.4 1.4L19.3 7a1 1 0 0 1-1.5-1.4l1.1-1.1ZM5 17.5l1 1a1 1 0 0 1-1.4 1.4l-1-1A1 1 0 0 1 5 17.5Z"/>',
  bot: '<path d="M12 2a1 1 0 0 1 1 1v2h3a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V9a4 4 0 0 1 4-4h3V3a1 1 0 0 1 1-1Zm-2.5 9A1.5 1.5 0 1 0 9.5 14a1.5 1.5 0 0 0 0-3Zm5 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM2 10h1.2v5H2a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Zm19 0a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1.2v-5H21Z"/>',
  theme: '<path d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9Z"/>',
  menu: '<path d="M3 6h18v2H3V6Zm0 5h18v2H3v-2Zm0 5h18v2H3v-2Z"/>',
  refresh: '<path d="M12 6V3L8 7l4 4V8a4 4 0 1 1-4 4H6a6 6 0 1 0 6-6Z"/>',
  plus: '<path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6V5Z"/>',
  edit: '<path d="m3 17.2 10.6-10.6 3.8 3.8L6.8 21H3v-3.8ZM20.7 6.3l-1.9 1.9-3.8-3.8 1.9-1.9a1 1 0 0 1 1.4 0l2.4 2.4a1 1 0 0 1 0 1.4Z"/>',
  trash: '<path d="M6 7h12l-1 14H7L6 7Zm3-4h6l1 2h4v2H4V5h4l1-2Z"/>',
  qr: '<path d="M3 3h8v8H3V3Zm2 2v4h4V5H5Zm8-2h8v8h-8V3Zm2 2v4h4V5h-4ZM3 13h8v8H3v-8Zm2 2v4h4v-4H5Zm10 0h2v2h-2v-2Zm4-2h2v2h-2v-2Zm-4 4h2v2h-2v-2Zm2 2h2v2h-2v-2Zm2-2h2v4h-2v-4Z"/>',
  copy: '<path d="M8 4h10a2 2 0 0 1 2 2v10h-2V6H8V4ZM5 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z"/>',
  power: '<path d="M11 3h2v10h-2V3Zm5.4 2.6 1.4-1.4A9 9 0 1 1 6.2 4.2l1.4 1.4a7 7 0 1 0 8.8 0Z"/>',
  up: '<path d="m12 7 6 6-1.4 1.4L12 9.8l-4.6 4.6L6 13l6-6Z"/>',
  more: '<path d="M12 8a2 2 0 1 1 2-2 2 2 0 0 1-2 2Zm0 6a2 2 0 1 1 2-2 2 2 0 0 1-2 2Zm0 6a2 2 0 1 1 2-2 2 2 0 0 1-2 2Z"/>',
  download: '<path d="M11 3h2v9.2l3.3-3.3 1.4 1.4L12 16l-5.7-5.7 1.4-1.4L11 12.2V3ZM5 19h14v2H5v-2Z"/>',
  tunnel: '<path d="M12 4C7 4 3 8 3 13v7h4v-7a5 5 0 0 1 10 0v7h4v-7c0-5-4-9-9-9Zm0 6a3 3 0 0 0-3 3v7h6v-7a3 3 0 0 0-3-3Z"/>',
  server: '<path d="M4 4h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm1 2v3h14V6H5Zm-1 7h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Zm1 2v3h14v-3H5Zm2-7.5h2v1H7v-1Zm0 9h2v1H7v-1Z"/>',
  sparkle: '<path d="M12 2.5 13.6 8 19 9.6 13.6 11.2 12 16.6 10.4 11.2 5 9.6 10.4 8 12 2.5ZM18.5 14l.8 2.7 2.7.8-2.7.8-.8 2.7-.8-2.7-2.7-.8 2.7-.8.8-2.7Z"/>',
  upload: '<path d="M11 21h2v-9.2l3.3 3.3 1.4-1.4L12 8l-5.7 5.7 1.4 1.4L11 11.8V21ZM5 3h14v2H5V3Z"/>',
  down: '<path d="m12 17-6-6 1.4-1.4L12 14.2l4.6-4.6L18 11l-6 6Z"/>',
  search: '<path d="M10 3a7 7 0 1 1-4.2 12.6l-3.1 3.1-1.4-1.4 3.1-3.1A7 7 0 0 1 10 3Zm0 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z"/>',
  activity: '<path d="M4 13h3l2.5 6 5-14 2.5 8h3v2h-4.5L13 9.5 9.5 20 6 15H4v-2Z"/>',
  admins: '<path d="M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm-7 8v-1c0-2.7 4.5-4 7-4s7 1.3 7 4v1H5Zm14.5-9.5 1.2 2.4 2.6.4-1.9 1.8.5 2.6-2.4-1.3-2.4 1.3.5-2.6-1.9-1.8 2.6-.4 1.2-2.4Z"/>',
  wallet: '<path d="M3 6a3 3 0 0 1 3-3h11v2H6a1 1 0 0 0 0 2h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6Zm13 6a2 2 0 1 0 0 4h5v-4h-5Z"/>',
  key: '<path d="M14 2a8 8 0 1 0-7.5 10.6L3 16.1V21h5v-2h2v-2h2l1.6-1.6A8 8 0 0 0 14 2Zm2.5 6.5a2 2 0 1 1-2-2 2 2 0 0 1 2 2Z"/>',
  bell: '<path d="M12 22a2.5 2.5 0 0 0 2.4-2H9.6a2.5 2.5 0 0 0 2.4 2Zm7-6v-5a7 7 0 0 0-5.5-6.8V3.5a1.5 1.5 0 0 0-3 0v.7A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z"/>',
  empty: '<path d="M4 6h16v12H4V6Zm2 2v8h12V8H6Z" opacity=".7"/>'
};

function icon(name, size = 18) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true">${ICONS[name] || ''}</svg>`;
}

function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((node) => {
    node.innerHTML = icon(node.dataset.icon);
    delete node.dataset.icon;
  });
}

/* -------------------------------- modal --------------------------------- */

function modal({ title, subtitle, body, actions, width, onClose }) {
  const root = document.getElementById('modalRoot');
  const backdrop = el('div', { class: 'modal-backdrop' });
  const box = el('div', { class: 'modal', style: width ? `width:min(${width}px,100%)` : '' });

  /* onClose fires however the dialog goes away - a key, the backdrop, the
     Close button or an action that closed it - and fires once. A caller
     waiting on an answer needs to hear about the walking-away as much as
     about the answer, or it waits for ever. */
  let closed = false;
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
    if (closed) return;
    closed = true;
    if (typeof onClose === 'function') onClose();
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };

  box.append(el('h2', { text: t(title) }));
  if (subtitle) box.append(el('div', { class: 'modal-sub', text: t(subtitle) }));
  box.append(body);

  if (actions !== false) {
    const bar = el('div', { class: 'modal-actions' });
    for (const action of (actions || [])) {
      bar.append(el('button', {
        class: `btn ${action.kind || 'ghost'}`,
        text: action.label,
        /* returned, not dropped: el() watches for a promise here and holds the
           key out of service until the work behind it is done */
        onclick: () => action.onClick(close)
      }));
    }
    bar.append(el('button', { class: 'btn ghost', text: 'Close', onclick: close }));
    box.append(bar);
  }

  backdrop.append(box);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  document.addEventListener('keydown', onKey);
  root.append(backdrop);
  hydrateIcons(box);
  return { close, box };
}

function confirmDialog(message, onYes) {
  modal({
    title: 'Please confirm',
    body: el('p', { class: 'muted', text: message }),
    actions: [{ label: 'Yes, continue', kind: 'danger', onClick: (close) => { close(); onYes(); } }]
  });
}

/** Build one labelled form control and append it to a form grid. */
function formField(form, label, control, opts = {}) {
  const box = el('div', { class: `field ${opts.full ? 'full' : ''}` }, [el('label', { text: label }), control]);
  if (opts.hint) box.append(el('div', { class: 'hint', text: opts.hint }));
  form.append(box);
  return control;
}

function selectOf(options, value) {
  const control = el('select');
  for (const opt of options) {
    const o = typeof opt === 'string' ? { value: opt, label: opt } : opt;
    control.append(el('option', { value: o.value, selected: String(value ?? '') === String(o.value) }, [o.label]));
  }
  return control;
}

/* ------------------------------ page: shell ------------------------------ */

/*
 * Who is looking.
 *
 * A reseller's panel is the same application with most of it taken away: they
 * get their own clients, their own bot and a balance, and nothing about the
 * server it all runs on. The server enforces that - this only decides what is
 * worth drawing.
 */
const RESELLER_PAGES = ['dashboard', 'clients', 'bot', 'settings'];
const isReseller = () => state.role === 'reseller';

const PAGES = [
  { id: 'dashboard', label: 'Dashboard', icon: 'dashboard' },
  { id: 'inbounds', label: 'Inbounds', icon: 'inbounds' },
  { id: 'clients', label: 'Clients', icon: 'clients' },
  { id: 'outbounds', label: 'Outbounds', icon: 'outbounds' },
  { id: 'nodes', label: 'Servers', icon: 'server' },
  { id: 'tunnel', label: 'Tunnel', icon: 'tunnel' },
  { id: 'routing', label: 'Routing', icon: 'routing' },
  { id: 'bot', label: 'Bot', icon: 'bot' },
  { id: 'admins', label: 'Admins', icon: 'admins' },
  // settings sits at the end of the bar, the way a settings key usually does
  { id: 'settings', label: 'Settings', icon: 'settings' }
];

const state = {
  page: 'dashboard',
  role: 'admin', me: null,
  inbounds: [], clients: [], outbounds: [], routing: [], settings: {},
  protocols: null, timer: null, version: null
};

function navigate(page) {
  if (!visiblePages().some((p) => p.id === page)) page = 'dashboard';
  /* a new page starts at its top, not wherever the last one was left */
  if (page !== state.page) window.scrollTo(0, 0);
  state.page = page;
  location.hash = page;
  document.getElementById('pageTitle').textContent = t((PAGES.find((p) => p.id === page) || {}).label || '');
  syncDock(true);
  render();
}

function render() {
  const view = document.getElementById('view');
  view.innerHTML = '';
  clearInterval(state.timer);
  state.timer = null;
  const painter = {
    dashboard: renderDashboard,
    inbounds: renderInbounds,
    clients: renderClients,
    outbounds: renderOutbounds,
    nodes: renderNodes,
    tunnel: renderTunnels,
    routing: renderRouting,
    settings: renderSettings,
    bot: renderBot,
    admins: renderAdmins
  }[state.page] || renderDashboard;

  // shown until the painter settles, so a slow page is never a blank screen
  const loading = el('div', { class: 'card' }, [el('div', { class: 'skeleton', style: 'height:96px' })]);
  view.append(loading);

  // a page that throws must say so rather than leaving an empty screen behind
  Promise.resolve(painter(view))
    .then(() => loading.remove())
    .catch((err) => {
      view.innerHTML = '';
      view.append(el('div', { class: 'card empty' }, [
        el('div', { text: `Could not load this page: ${err.message}` }),
        el('button', { class: 'btn', style: 'margin-top:14px', text: 'Try again', onclick: render })
      ]));
    });
}

/* ----------------------------- page: dashboard --------------------------- */

/*
 * A stat card built once and then written to. The dashboard refreshes every
 * eight seconds and used to rebuild all ten cards each time, which reflowed
 * the page under the reader's cursor; now only the text that changed moves.
 */
function statCard(label, withRing) {
  const value = el('div', { class: 'value' });
  const sub = el('div', { class: 'sub' });
  const info = el('div', { class: 'stat-info' }, [
    el('div', { class: 'label', text: label }), value, sub
  ]);

  let ring = null;
  let ringFill = null;
  let ringText = null;
  const radius = 28;
  const circumference = 2 * Math.PI * radius;

  if (withRing) {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 72 72');
    svg.setAttribute('class', 'stat-ring-svg');

    const track = document.createElementNS(svgNS, 'circle');
    track.setAttribute('class', 'stat-ring-track');
    track.setAttribute('cx', '36');
    track.setAttribute('cy', '36');
    track.setAttribute('r', String(radius));

    ringFill = document.createElementNS(svgNS, 'circle');
    ringFill.setAttribute('class', 'stat-ring-fill');
    ringFill.setAttribute('cx', '36');
    ringFill.setAttribute('cy', '36');
    ringFill.setAttribute('r', String(radius));
    ringFill.style.strokeDasharray = `${circumference}`;
    ringFill.style.strokeDashoffset = `${circumference}`;

    svg.append(track, ringFill);
    ringText = el('span', { class: 'stat-ring-text num', text: '0%' });
    ring = el('div', { class: 'stat-ring' }, [svg, ringText]);
  }

  const node = el('div', { class: `card stat${withRing ? ' has-ring' : ''}` },
    ring ? [info, ring] : [info]
  );

  return {
    node,
    set(nextValue, nextSub, percent, kind) {
      // straight into the node, so this is the only place t() can be applied
      const shown = t(nextValue);
      if (value.textContent !== shown) value.textContent = shown;
      const subText = t(nextSub || '');
      if (sub.textContent !== subText) sub.textContent = subText;
      if (!ring) return;
      const pct = Math.max(0, Math.min(100, Number(percent) || 0));
      const offset = circumference - (pct / 100) * circumference;
      const cls = `stat-ring ${kind || ''}`.trim();
      if (ring.className !== cls) ring.className = cls;
      if (ringFill.style.strokeDashoffset !== `${offset}`) {
        ringFill.style.strokeDashoffset = `${offset}`;
      }
      const pctText = `${Math.round(pct)}%`;
      if (ringText.textContent !== pctText) ringText.textContent = pctText;
    }
  };
}

/**
 * A reseller's dashboard: their money, their people, their bot.
 *
 * Nothing about the machine. They are buying capacity on somebody else's
 * server and how hard its disk is working is not theirs to see.
 */
async function renderResellerDashboard(view) {
  /* one figure leads, the rest sit in a single quiet row, and the code
     box is a form under them — not four copies of the same card */
  const board = el('div', { class: 'board' });
  const hero = el('section', { class: 'hero hero-simple' });
  const ribbon = el('section', { class: 'ribbon' });
  const wallet = el('div', { class: 'card sheet' });
  view.append(board);
  board.append(hero, ribbon, wallet);

  const stats = {
    balance: statCard('Balance'),
    clients: statCard('My clients'),
    sold: statCard('Sold'),
    bot: statCard('Bot')
  };
  stats.balance.node.classList.add('hero-figure');
  stats.clients.node.classList.add('tick');
  stats.sold.node.classList.add('tick');
  stats.bot.node.classList.add('tick');
  hero.append(stats.balance.node);
  ribbon.append(stats.clients.node, stats.sold.node, stats.bot.node);

  const paint = async () => {
    const [status, me] = await Promise.all([api.get('/status'), api.get('/me')]);
    const r = me.reseller || {};
    if (status.unlimitedBalance) {
      /* not billed: there is no "GB left" to work out, and dividing by a price
         of zero would only invent one */
      stats.balance.set(t('Unlimited'), 'Your panel is not charged for the clients it makes');
    } else {
      stats.balance.set(`${(status.balance || 0).toLocaleString()}`, `at ${(status.pricePerGB || 0).toLocaleString()} per GB — about ${Math.floor((status.balance || 0) / (status.pricePerGB || 1))} GB left`);
    }
    stats.clients.set(String(status.counts.clients), `${status.counts.active} active`);
    stats.sold.set(`${status.soldGB || 0} GB`, `${bytes((status.traffic.up || 0) + (status.traffic.down || 0))} used`);
    stats.bot.set(status.bot.configured ? 'Set up' : 'Not set up', 'Your own bot settings');
    state.me = me;
    return r;
  };
  const r = await paint();

  /* the code box: this is how a reseller turns money into balance */
  const codeInput = el('input', { placeholder: 'ABCD-EFGH-JKLM', class: 'mono', style: 'text-transform:uppercase' });
  const note = el('div', { class: 'hint', style: 'margin-top:8px' });
  const redeem = el('button', {
    class: 'btn primary', text: 'Add to my balance',
    onclick: async () => {
      redeem.disabled = true;
      try {
        const result = await api.post('/wallet/redeem', { code: codeInput.value });
        note.className = 'hint ok-text';
        note.textContent = `Added ${result.amount.toLocaleString()} — your balance is now ${result.balance.toLocaleString()}.`;
        codeInput.value = '';
        await paint();
      } catch (err) {
        note.className = 'hint bad-text';
        note.textContent = err.message;
      }
      redeem.disabled = false;
    }
  });

  wallet.append(
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: 'Activation code' }),
      el('span', { class: 'chip brand', text: `${(r.pricePerGB || 0).toLocaleString()} / GB` })
    ]),
    el('div', { class: 'muted', style: 'margin-bottom:10px', text: 'Paid for a top-up? Type the code you were given here.' }),
    el('div', { class: 'input-row' }, [codeInput, redeem]),
    note
  );

  /* and what has gone in and out of the balance, so it is never a mystery */
  const ledger = (r.ledger || []);
  if (ledger.length) {
    const wrap = el('div', { class: 'table-wrap', style: 'margin-top:16px' });
    const table = el('table');
    table.innerHTML = '<thead><tr><th>When</th><th>Change</th><th>Why</th></tr></thead>';
    const tbody = el('tbody');
    for (const line of ledger) {
      tbody.append(el('tr', {}, [
        el('td', { class: 'muted mono', text: fmtDate(line.at) }),
        el('td', {}, [el('strong', {
          class: line.amount >= 0 ? 'ok-text' : 'bad-text',
          text: `${line.amount >= 0 ? '+' : ''}${line.amount.toLocaleString()}`
        })]),
        el('td', { class: 'muted', text: line.reason })
      ]));
    }
    table.append(tbody);
    mountTable(wrap, table);
    view.append(el('div', { class: 'section-title', text: 'Balance history' }), wrap);
  }
}

/**
 * The guide the bot gives buyers, in the admin's own words.
 *
 * It ships with wording that answers the questions that actually arrive -
 * which app, where do I paste this - but they are the admin's buyers and
 * their words, so all four screens are editable here and the shipped text is
 * a starting point that can be put back one screen at a time.
 */
async function renderBotHelp(panel) {
  panel.innerHTML = '';
  const card = el('div', { class: 'card' });
  panel.append(card);

  let data;
  try {
    data = await api.get('/bot/help');
  } catch (err) {
    card.append(el('div', { class: 'hint', text: err.message }));
    return;
  }

  const onMenu = el('input', { type: 'checkbox' });
  onMenu.checked = !!data.onMenu;

  const fields = {};
  const box = el('div', { class: 'col', style: 'gap:16px' });

  for (const screen of data.screens) {
    const title = el('input', { value: screen.title || '', placeholder: screen.label });
    const text = el('textarea', { style: 'min-height:200px' }, [screen.text || '']);
    fields[screen.key] = { title, text };

    box.append(el('div', { class: 'card' }, [
      el('div', { class: 'between', style: 'margin-bottom:12px' }, [
        el('strong', { text: screen.label }),
        el('button', {
          class: 'btn ghost', text: 'Put the original back',
          onclick: async () => {
            try {
              const out = await api.post('/bot/help/reset', { key: screen.key });
              const fresh = out.screens.find((x) => x.key === screen.key) || {};
              title.value = fresh.title || '';
              text.value = fresh.text || '';
              toast('The original wording is back');
            } catch (err) { toast(err.message, 'err'); }
          }
        })
      ]),
      el('div', { class: 'field' }, [el('label', { text: 'Title' }), title]),
      el('div', { class: 'field' }, [el('label', { text: 'What it says' }), text])
    ]));
  }

  const save = async () => {
    const screens = {};
    for (const [key, f] of Object.entries(fields)) {
      screens[key] = { title: f.title.value, text: f.text.value };
    }
    try {
      const out = await api.put('/bot/help', { screens, onMenu: onMenu.checked });
      onMenu.checked = !!out.onMenu;
      toast('The guide is saved');
    } catch (err) { toast(err.message, 'err'); }
  };

  card.append(
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('div', {}, [
        el('strong', { text: '❓ The guide' }),
        el('div', { class: 'muted', text: 'What the bot tells a buyer who does not know which app to install.' })
      ]),
      el('label', { class: 'switch' }, [onMenu, el('span', { class: 'track' }),
        el('span', { class: 'muted', text: t('On the start menu') })])
    ]),
    el('div', { class: 'hint', style: 'margin-bottom:14px', text: 'Four screens: the one that asks which device, and one each for Android, iPhone and TV. HTML works here the same as everywhere else in the bot — <b>bold</b> and <code>code</code>.' }),
    box,
    el('div', { class: 'row', style: 'margin-top:14px' }, [
      el('button', { class: 'btn primary', text: 'Save the guide', onclick: save })
    ])
  );
}

/**
 * The online payment gateway, built from the provider's own API description.
 *
 * The shop had two ways to be paid and both of them ended with a human
 * looking at a photo of a receipt. This is the third: the buyer pays on the
 * gateway's own page - where they can still choose card-to-card if the
 * gateway offers it - and the config is handed over the moment the gateway
 * confirms it, with nobody awake.
 *
 * What makes it worth the page it takes is that none of it is written for one
 * provider. The admin imports the gateway's OpenAPI file, the panel works out
 * the addresses and the field names from it, and shows what it found here so
 * it can be corrected. A new provider, or a new edition of the same one, is
 * another import rather than another release of the panel.
 */
function gatewayCard(draft, bind, toggleOf, redraw) {
  draft.pay.gateway = draft.pay.gateway || { enable: false, multiplier: 10 };
  const g = draft.pay.gateway;
  const profile = g.profile || null;

  const head = el('div', { class: 'between', style: 'margin-bottom:12px' }, [
    el('strong', { text: '🌐 Online payment gateway' }),
    toggleOf(g, 'Offer this method')
  ]);

  const body = el('div');
  const card = el('div', { class: 'card' }, [head, body]);

  /* ---- nothing imported yet: the only thing to show is the way in ---- */
  if (!profile) {
    body.append(
      el('div', { class: 'hint', style: 'margin-bottom:14px', text: 'Import the gateway’s API description (an OpenAPI .json file) and the panel works out from it where to send a payment, how to sign the request and what every field is called. Nothing here is written for one provider, so a different gateway is a different file.' }),
      importRow(g, redraw)
    );
    return card;
  }

  /* ---- what was read out of the file ---- */
  const fact = (label, value) => el('div', { class: 'field' }, [
    el('label', { text: label }),
    el('div', { class: 'mono', style: 'word-break:break-all', text: value || '—' })
  ]);

  const opLine = (name, op) => (op
    ? `${op.method} ${op.path}`
    : `${t('not found')}`);

  body.append(el('div', { class: 'form-grid' }, [
    fact('Gateway', `${profile.title}${profile.version ? ` · ${profile.version}` : ''}`),
    fact('Base address', profile.baseUrl),
    fact('Create a payment', opLine('create', profile.create)),
    fact('Confirm a payment', opLine('verify', profile.verify)),
    fact('Check a payment', opLine('status', profile.status)),
    fact('Signed with', profile.auth && profile.auth.kind === 'bearer'
      ? 'Authorization: Bearer <key>'
      : `${(profile.auth || {}).header || '?'}: <key>`)
  ]));

  if ((profile.problems || []).length) {
    body.append(el('div', { class: 'notice warn', style: 'margin:12px 0' }, [
      el('div', { text: 'The file was read, but some of it could not be worked out:' }),
      el('ul', { style: 'margin:8px 0 0;padding-inline-start:18px' },
        profile.problems.map((p) => el('li', { text: p })))
    ]));
  }
  if (g.blockedBy) {
    body.append(el('div', { class: 'notice danger', style: 'margin:12px 0' }, [
      `${t('Buyers are not being offered this yet')}: ${g.blockedBy}`
    ]));
  } else {
    body.append(el('div', { class: 'notice ok', style: 'margin:12px 0' }, [
      'Ready — buyers see this alongside your other payment methods.'
    ]));
  }
  if (g.lastError) {
    body.append(el('div', { class: 'notice warn', style: 'margin:12px 0' }, [
      `${t('The last call failed')}: ${g.lastError}`
    ]));
  }

  /* ---- the things only the admin can supply ---- */
  const keyField = el('input', {
    type: 'password', autocomplete: 'off',
    placeholder: g.hasKey ? `${g.keyHint} — ${t('leave empty to keep it')}` : 'tp_live_…'
  });
  keyField.addEventListener('input', () => { g.apiKey = keyField.value.trim(); });

  const grid = el('div', { class: 'form-grid' });
  grid.append(el('div', { class: 'field full' }, [
    el('label', { text: 'API key' }), keyField,
    el('div', { class: 'hint', text: (profile.auth && profile.auth.hint) || 'From the gateway’s own panel. It is stored on this server and never shown again.' }),
    /* the length, because a paste that lost its tail is the usual reason a
       gateway calls a key invalid, and it cannot be seen in a password box */
    g.hasKey ? el('div', { class: 'hint' }, [
      `${t('Stored key')}: ${g.keyHint} · ${g.keyLength} ${t('characters')}`
    ]) : null
  ]));

  formField(grid, 'Button label', bind(g, 'label', el('input', {
    value: g.label || '', placeholder: '🌐 پرداخت آنلاین'
  })), { hint: 'What the buyer sees on the button in the bot' });

  /* the short way or the scenic one. Going through the gateway's own Telegram
     bot keeps the buyer in the app, but it is a bot, a message and a page in
     front of the same choice the payment page opens on straight away */
  const openIn = selectOf([
    { value: 'page', label: t('Straight to the payment page') },
    { value: 'telegram', label: t('Through the gateway’s Telegram bot') }
  ], g.openIn || 'page');
  openIn.addEventListener('change', () => { g.openIn = openIn.value; });
  grid.append(el('div', { class: 'field' }, [
    el('label', { text: 'The pay button opens' }), openIn,
    el('div', { class: 'hint', text: 'The payment page is one tap from the bot to choosing how to pay. The gateway’s own Telegram bot keeps the buyer inside Telegram, but puts a bot, a message and a page in front of that same choice.' })
  ]));

  const factor = numField(g.multiplier ?? 10, { placeholder: '10' });
  factor.addEventListener('input', () => { g.multiplier = toNumber(factor.value); });
  grid.append(el('div', { class: 'field' }, [
    el('label', { text: 'Multiply the price by' }), factor,
    el('div', { class: 'hint', text: 'Your plans are priced in Toman and Iranian gateways charge in Rial, so this is 10. Set it to 1 if your prices are already in the gateway’s unit.' })
  ]));

  /* the gateway's cut, added to what the buyer pays: 10 percent turns 100,000
     into 110,000. The example under the box is worked out as it is typed. */
  const cutExample = el('div', { class: 'hint' });
  const sayCut = () => {
    const c = Math.min(100, Math.max(0, Number(g.commission) || 0));
    cutExample.textContent = c
      ? `${t('A plan of')} 100,000 ${t('is charged as')} ${Math.round(100000 * (1 + c / 100)).toLocaleString('en-US')}`
      : t('Off - the buyer pays the plain price.');
  };
  const cut = numField(g.commission ?? 0, { placeholder: '0' });
  cut.addEventListener('input', () => { g.commission = Math.min(100, Math.max(0, toNumber(cut.value))); sayCut(); });
  sayCut();
  grid.append(el('div', { class: 'field' }, [
    el('label', { text: 'Commission (%)' }), cut,
    el('div', { class: 'hint', text: 'A percentage added on top of the price for online payment. With 10 here, a plan of 100,000 is charged as 110,000, and the bot tells the buyer the total before they pay. Card and crypto payments are not affected.' }),
    cutExample
  ]));

  formField(grid, 'Return address', bind(g, 'callbackUrl', el('input', {
    value: g.callbackUrl || '', placeholder: 'https://t.me/yourbot?start=paid'
  })), { full: true, hint: 'Where the buyer is sent back to after paying. It must be an address the gateway has registered for you — your own site, or your bot. Nothing is delivered on the strength of this; it only brings them back.' });

  formField(grid, 'Webhook address', bind(g, 'webhookUrl', el('input', {
    value: g.webhookUrl || '', placeholder: 'https://panel.example.com/pay/webhook'
  })), { full: true, hint: 'Optional. Give the gateway this address and it tells the panel the moment a payment lands, even if the buyer never comes back. This panel answers signed webhooks at /pay/webhook.' });

  body.append(grid);

  /* ---- the mapping, for when the guess was wrong ---- */
  body.append(mappingBlock(g, profile));

  /* ---- what can be done with it ---- */
  const secretLine = el('div', { class: 'hint', style: 'margin-top:4px' }, [
    g.webhookReady ? t('The webhook is on.')
      : g.hasWebhookSecret ? t('A webhook key is set, but the gateway is not sending yet.')
        : t('No webhook — the buyer’s button and the regular check deliver the config.')
  ]);

  /* the gateway turned the webhook down and the panel carried on without it:
     worth saying, because the admin set it up expecting it to be used */
  if (g.webhookNote) {
    body.append(el('div', { class: 'notice warn', style: 'margin-top:12px' }, [
      el('div', {}, [t('The gateway refused the webhook address, so payments are being made without it:')]),
      el('div', { class: 'hint', style: 'margin-top:6px' }, [g.webhookNote])
    ]));
  }

  body.append(el('div', { class: 'row', style: 'margin-top:14px;flex-wrap:wrap' }, [
    el('button', {
      class: 'btn', text: 'Test it',
      onclick: async () => {
        try {
          const out = await api.post('/bot/gateway/test', { amount: 1000 });
          modal({
            title: t('The gateway answered'),
            subtitle: t('A real link was made for the smallest amount and thrown away. Nothing was charged.'),
            body: el('div', {}, [
              el('div', { class: 'field' }, [el('label', { text: t('Payment link') }), el('div', { class: 'link-box', text: out.url || '—' })]),
              out.botUrl ? el('div', { class: 'field' }, [el('label', { text: t('In Telegram') }), el('div', { class: 'link-box', text: out.botUrl })]) : null,
              el('div', { class: 'field' }, [el('label', { text: t('The buyer would be charged') }), el('div', { text: out.charged || '—' })])
            ]),
            width: 640
          });
        } catch (err) { toast(err.message, 'err'); }
      }
    }),
    el('button', {
      class: 'btn', text: g.hasWebhookSecret ? 'Change the webhook key' : 'Set up the webhook',
      onclick: () => webhookDialog(g, secretLine)
    }),
    importRow(g, redraw, true),
    el('button', {
      class: 'btn danger', text: 'Remove the gateway',
      onclick: () => modal({
        title: t('Remove the gateway?'),
        subtitle: t('The description, the key and the webhook key are all forgotten. Your other payment methods are untouched.'),
        actions: [{
          label: t('Remove'), kind: 'danger',
          onClick: async (close) => {
            try {
              await api.post('/bot/gateway/forget', {});
              close();
              toast(t('The gateway was removed'));
              render();
            } catch (err) { toast(err.message, 'err'); }
          }
        }]
      })
    })
  ]));
  body.append(secretLine);

  return card;
}

/**
 * NOWPayments: USDT (or another coin) paid on NOWPayments' own page, and the
 * config handed over the moment its API says the coins arrived.
 *
 * Beside the Rial gateway rather than instead of it, so a shop can take cards
 * through one and crypto through the other.
 */
function nowpayCard(draft, toggleOf) {
  draft.pay.nowpay = draft.pay.nowpay || { enable: false, payCurrency: 'usdttrc20' };
  const n = draft.pay.nowpay;
  const bind = (field, control) => { control.addEventListener('input', () => { n[field] = control.value.trim(); }); return control; };
  const secret = (field, has, placeholder) => {
    const input = el('input', { type: 'password', autocomplete: 'new-password', placeholder: has ? t('leave empty to keep it') : placeholder });
    input.addEventListener('input', () => { n[field] = input.value.trim(); });
    return input;
  };

  const body = el('div');
  const card = el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '💎 USDT through NOWPayments' }),
      toggleOf(n, 'Offer this method')
    ]),
    body
  ]);

  body.append(el('div', { class: 'hint', style: 'margin-bottom:12px', text: 'The buyer is sent to NOWPayments’ page, which shows the wallet address and the exact amount. The config is delivered by itself as soon as NOWPayments confirms the coins arrived. The money goes to the payout wallet you set in NOWPayments.' }));

  if (n.blockedBy && n.enable) {
    body.append(el('div', { class: 'notice danger', style: 'margin:12px 0' }, [`${t('Buyers are not being offered this yet')}: ${n.blockedBy}`]));
  } else if (n.enable && n.hasKey) {
    body.append(el('div', { class: 'notice ok', style: 'margin:12px 0' }, ['Ready — buyers see this alongside your other payment methods.']));
  }
  if (n.lastError) body.append(el('div', { class: 'notice warn', style: 'margin:12px 0' }, [`${t('The last call failed')}: ${n.lastError}`]));

  const grid = el('div', { class: 'form-grid' });
  formField(grid, 'API key', secret('apiKey', n.hasKey, 'XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX'), {
    full: true, hint: n.hasKey ? `${t('Stored key')}: ${n.keyHint}` : 'NOWPayments dashboard → Settings → Payments → API keys.'
  });
  formField(grid, 'IPN secret', secret('ipnSecret', n.hasIpnSecret, t('paste the IPN secret')), {
    full: true, hint: 'NOWPayments dashboard → Settings → Payments → Instant payment notifications. With it, a payment is delivered the moment it lands.'
  });
  formField(grid, 'IPN address', bind('ipnUrl', el('input', { value: n.ipnUrl || '', placeholder: n.suggestedIpnUrl || 'https://panel.example.com/pay/nowpayments' })), {
    full: true, hint: 'This panel’s address with /pay/nowpayments on the end. It must be reachable from the internet over HTTPS. It is sent with every invoice; nothing to set at NOWPayments.'
  });
  const rate = numField(n.rate || '', { placeholder: '100000' });
  rate.addEventListener('input', () => { n.rate = toNumber(rate.value); sayRate(); });
  const rateExample = el('div', { class: 'hint' });
  const sayRate = () => {
    const r = Number(n.rate) || 0;
    const c = Math.min(100, Math.max(0, Number(n.commission) || 0));
    rateExample.textContent = r
      ? `${t('A plan of')} 100,000 = ${(Math.round((100000 * (1 + c / 100) / r) * 100) / 100).toLocaleString('en-US')} USD`
      : t('Set it, or this method is not offered.');
  };
  grid.append(el('div', { class: 'field' }, [
    el('label', { text: 'One dollar is (in your currency)' }), rate,
    el('div', { class: 'hint', text: 'Your prices are divided by this to make the invoice in dollars. Update it when the dollar moves.' }),
    rateExample
  ]));
  const cut = numField(n.commission ?? 0, { placeholder: '0' });
  cut.addEventListener('input', () => { n.commission = Math.min(100, Math.max(0, toNumber(cut.value))); sayRate(); });
  grid.append(el('div', { class: 'field' }, [
    el('label', { text: 'Commission (%)' }), cut,
    el('div', { class: 'hint', text: 'Added on top of the price for this method only, to cover NOWPayments’ fee.' })
  ]));
  sayRate();
  const coin = selectOf([
    { value: 'usdttrc20', label: 'USDT · TRC20 (Tron)' },
    { value: 'usdtbsc', label: 'USDT · BEP20 (BSC)' },
    { value: 'usdterc20', label: 'USDT · ERC20 (Ethereum)' },
    { value: 'usdtton', label: 'USDT · TON' },
    { value: 'usdtsol', label: 'USDT · Solana' },
    { value: '', label: t('Let the buyer choose the coin') }
  ].concat(n.payCurrency && !['usdttrc20', 'usdtbsc', 'usdterc20', 'usdtton', 'usdtsol'].includes(n.payCurrency) ? [{ value: n.payCurrency, label: n.payCurrency }] : []), n.payCurrency ?? 'usdttrc20');
  coin.addEventListener('change', () => { n.payCurrency = coin.value; });
  grid.append(el('div', { class: 'field' }, [el('label', { text: 'Coin and network' }), coin]));
  grid.append(el('div', { class: 'field' }, [el('label', { text: 'Button label' }),
    bind('label', el('input', { value: n.label || '', placeholder: '💎 پرداخت با تتر (USDT)' }))]));
  formField(grid, 'Return address', bind('returnUrl', el('input', { value: n.returnUrl || '', placeholder: n.suggestedReturnUrl || 'https://t.me/yourbot' })), {
    full: true, hint: 'Where the buyer is sent back to after paying. Your bot’s t.me link brings them back to the bot, which checks the payment at once.'
  });
  formField(grid, 'NOWPayments email (optional)', bind('email', el('input', { value: n.email || '', autocomplete: 'off', placeholder: 'you@example.com' })), {
    hint: 'Only if the IPN address cannot be reached: with your login the panel finds the payment itself.'
  });
  formField(grid, 'NOWPayments password (optional)', secret('password', n.hasPassword, ''), {});
  const sandbox = el('input', { type: 'checkbox' });
  sandbox.checked = !!n.sandbox;
  sandbox.addEventListener('change', () => { n.sandbox = sandbox.checked; });
  grid.append(el('div', { class: 'field full' }, [el('label', { class: 'switch' }, [sandbox, el('span', { class: 'track' }),
    el('span', { class: 'muted', text: t('Sandbox (test account at sandbox.nowpayments.io, no real money)') })])]));
  body.append(grid);

  body.append(el('div', { class: 'row', style: 'margin-top:14px;flex-wrap:wrap' }, [
    el('button', {
      class: 'btn', text: 'Test it',
      onclick: async () => {
        try {
          const out = await api.post('/bot/nowpay/test', {});
          modal({
            title: t('NOWPayments answered'),
            subtitle: t('A real invoice was made and thrown away. Nothing was charged; it simply expires.'),
            body: el('div', {}, [
              el('div', { class: 'field' }, [el('label', { text: t('Payment link') }), el('div', { class: 'link-box', text: out.url || '—' })]),
              el('div', { class: 'field' }, [el('label', { text: t('Amount') }), el('div', { text: `${out.usd} USD` })])
            ]),
            width: 640
          });
        } catch (err) { toast(err.message, 'err'); }
      }
    })
  ]));
  body.append(el('div', { class: 'hint', style: 'margin-top:8px', text: 'Save first, then test.' }));
  return card;
}

/**
 * USDT BEP20 straight to the shop's own wallet. No gateway: the panel reads
 * the chain and matches each order by the unique amount it was given.
 */
function chainCard(draft, toggleOf) {
  draft.pay.chain = draft.pay.chain || { enable: false, rpcs: [], confirmations: 3, windowMinutes: 60 };
  const c = draft.pay.chain;
  const bind = (field, control) => { control.addEventListener('input', () => { c[field] = control.value.trim(); }); return control; };

  const body = el('div');
  const card = el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '💎 USDT BEP20 to your own wallet' }),
      toggleOf(c, 'Offer this method')
    ]),
    body
  ]);
  body.append(el('div', { class: 'hint', style: 'margin-bottom:12px', text: 'No gateway, no sign-up, no fee. Each order is given its own exact amount (for example 3.2417 USDT); the panel reads your wallet’s incoming USDT on BNB Smart Chain and delivers the config by itself when that amount arrives. Only the address is needed — never a private key or seed phrase.' }));

  if (c.blockedBy && c.enable) {
    body.append(el('div', { class: 'notice danger', style: 'margin:12px 0' }, [`${t('Buyers are not being offered this yet')}: ${c.blockedBy}`]));
  } else if (c.enable && c.address) {
    body.append(el('div', { class: 'notice ok', style: 'margin:12px 0' }, ['Ready — buyers see this alongside your other payment methods.']));
  }
  if (c.lastError) body.append(el('div', { class: 'notice warn', style: 'margin:12px 0' }, [`${t('The last call failed')}: ${c.lastError}`]));

  const grid = el('div', { class: 'form-grid' });
  formField(grid, 'Wallet address (BEP20 / BSC)', bind('address', el('input', { value: c.address || '', dir: 'ltr', autocomplete: 'off', placeholder: '0x…' })), {
    full: true, hint: 'Your USDT receiving address on BNB Smart Chain, starting with 0x. Use a wallet of your own (Trust Wallet, MetaMask, SafePal…); an exchange deposit address works too, but a personal wallet is safer.'
  });
  const rate = numField(c.rate || '', { placeholder: '100000' });
  rate.addEventListener('input', () => { c.rate = toNumber(rate.value); sayRate(); });
  const rateExample = el('div', { class: 'hint' });
  const sayRate = () => {
    const r = Number(c.rate) || 0;
    const k = Math.min(100, Math.max(0, Number(c.commission) || 0));
    rateExample.textContent = r
      ? `${t('A plan of')} 100,000 ≈ ${(Math.round((100000 * (1 + k / 100) / r) * 100) / 100).toLocaleString('en-US')} USDT`
      : t('Set it, or this method is not offered.');
  };
  grid.append(el('div', { class: 'field' }, [
    el('label', { text: 'One dollar is (in your currency)' }), rate,
    el('div', { class: 'hint', text: 'Your prices are divided by this to get the amount in USDT. Update it when the dollar moves.' }),
    rateExample
  ]));
  const cut = numField(c.commission ?? 0, { placeholder: '0' });
  cut.addEventListener('input', () => { c.commission = Math.min(100, Math.max(0, toNumber(cut.value))); sayRate(); });
  grid.append(el('div', { class: 'field' }, [
    el('label', { text: 'Commission (%)' }), cut,
    el('div', { class: 'hint', text: 'Added on top of the price for this method only. Usually 0.' })
  ]));
  sayRate();
  const win = numField(c.windowMinutes || 60, { placeholder: '60' });
  win.addEventListener('input', () => { c.windowMinutes = toNumber(win.value); });
  grid.append(el('div', { class: 'field' }, [el('label', { text: 'Amount reserved for (minutes)' }), win,
    el('div', { class: 'hint', text: 'How long the buyer has to pay the amount they were given.' })]));
  const conf = numField(c.confirmations ?? 3, { placeholder: '3' });
  conf.addEventListener('input', () => { c.confirmations = toNumber(conf.value); });
  grid.append(el('div', { class: 'field' }, [el('label', { text: 'Confirmations' }), conf,
    el('div', { class: 'hint', text: 'Blocks to wait after the transfer. BSC makes a block every second or so; 3 is plenty.' })]));
  grid.append(el('div', { class: 'field' }, [el('label', { text: 'Button label' }),
    bind('label', el('input', { value: c.label || '', placeholder: '💎 تتر BEP20 (تایید خودکار)' }))]));
  formField(grid, 'Note for the buyer (optional)', bind('note', el('input', { value: c.note || '' })), {});
  const rpcs = el('textarea', { rows: 3, dir: 'ltr', placeholder: (c.defaultRpcs || []).join('\n') });
  rpcs.value = (c.rpcs || []).join('\n');
  rpcs.addEventListener('input', () => { c.rpcs = rpcs.value.split(/\s+/).map((x) => x.trim()).filter(Boolean); });
  formField(grid, 'BSC nodes (RPC)', rpcs, {
    full: true, hint: 'One address per line, tried in order. The free public ones are filled in; an address from your own account (Ankr, QuickNode, NodeReal, Alchemy…) is steadier.'
  });
  body.append(grid);

  if ((c.unmatched || []).length) {
    body.append(el('div', { class: 'field', style: 'margin-top:12px' }, [
      el('label', { text: 'Recent transfers that matched no order' }),
      el('div', { class: 'hint', text: 'A buyer who sent a different amount shows up here. Check it and approve their order by hand.' }),
      el('div', { class: 'mono', dir: 'ltr', style: 'font-size:12px;line-height:1.8;white-space:pre-wrap' }, [
        c.unmatched.map((u) => `${u.amount} USDT · ${u.at ? new Date(u.at).toLocaleString() : ''} · ${String(u.hash).slice(0, 18)}…`).join('\n')
      ])
    ]));
  }

  body.append(el('div', { class: 'row', style: 'margin-top:14px;flex-wrap:wrap' }, [
    el('button', {
      class: 'btn', text: 'Test it',
      onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const out = await api.post('/bot/chain/test', { address: c.address, rpcs: c.rpcs });
          modal({
            title: t('BSC nodes'),
            subtitle: out.address ? t('Each node was asked for the latest block and for this wallet’s USDT transfers.') : t('The wallet address is not valid; only the nodes were tried.'),
            body: el('div', {}, out.results.map((r) => el('div', { class: `notice ${r.ok ? 'ok' : 'danger'}`, style: 'margin:6px 0', dir: 'ltr' }, [
              `${r.ok ? '✓' : '✗'} ${r.url} — ${r.ok ? `block ${r.block}${r.logs === null ? '' : ' · logs ok'} · ${r.ms} ms` : r.error}`
            ]))),
            width: 640
          });
        } catch (err) { toast(err.message, 'err'); }
        btn.disabled = false;
      }
    })
  ]));
  return card;
}

/**
 * Setting up the signed webhook, which is the gateway's to switch on.
 *
 * The first version of this made a key here and handed it over, which is
 * backwards for any gateway that issues its own: we would check signatures
 * against a key nobody else held. Worse, having a key made the panel start
 * sending the gateway a webhook address - and a gateway with no webhook key
 * of its own refuses the whole payment over it, so every sale failed with
 * WEBHOOK_NOT_CONFIGURED until the switch below was turned off again.
 *
 * So: paste the key the gateway showed you, and say whether it is actually
 * set up there. Until it is, the address is never offered with a payment.
 */
function webhookDialog(g, secretLine) {
  const key = el('input', {
    type: 'password', autocomplete: 'off',
    placeholder: g.hasWebhookSecret ? t('leave empty to keep the one you have') : t('paste the key from the gateway')
  });
  const ready = el('input', { type: 'checkbox' });
  ready.checked = !!g.webhookReady;

  modal({
    title: t('The signed webhook'),
    subtitle: t('Optional. It lets the gateway tell the panel the moment a payment lands.'),
    width: 640,
    body: el('div', { class: 'col', style: 'gap:14px' }, [
      el('ol', { style: 'margin:0;padding-inline-start:20px;line-height:1.9;font-size:13px' }, [
        el('li', {}, [t('In the gateway’s own panel, open the gateway’s settings and make a webhook key. It is shown once.')]),
        el('li', {}, [`${t('Register this address there')}: `, el('code', { text: g.webhookUrl || '/pay/webhook' })]),
        el('li', {}, [t('Paste that key here and tick the box.')])
      ]),
      el('div', { class: 'field' }, [el('label', { text: t('Webhook key from the gateway') }), key]),
      el('label', { class: 'switch' }, [ready, el('span', { class: 'track' }),
        el('span', { class: 'muted', text: t('The gateway is set up to send webhooks') })]),
      el('div', { class: 'hint' }, [
        t('Leave this off until it really is. A gateway handed an address it has no key for refuses the payment itself, and the buyer sees nothing but an error.')
      ]),
      el('div', { class: 'hint' }, [
        t('Without a webhook everything still works — the buyer’s own button and a check every few minutes both deliver the config.')
      ])
    ]),
    actions: [{
      label: t('Save'), kind: 'primary',
      onClick: async (close) => {
        try {
          const out = await api.post('/bot/gateway/secret', {
            secret: key.value.trim(),
            ready: ready.checked
          });
          g.hasWebhookSecret = true;
          g.webhookReady = !!out.ready;
          if (secretLine) {
            secretLine.textContent = out.ready
              ? t('The webhook is on.')
              : t('A webhook key is set, but the gateway is not sending yet.');
          }
          close();
          /* a key we generated is the one case worth showing back, because
             the admin has to carry it to the gateway */
          if (out.secret) {
            modal({
              title: t('Your webhook key'),
              subtitle: t('Copy it into the gateway’s panel now — it is not shown again.'),
              body: el('div', {}, [
                el('div', { class: 'link-box', text: out.secret }),
                el('div', { class: 'hint', style: 'margin-top:10px' }, [`${t('Webhook address')}: ${out.webhookUrl || '/pay/webhook'}`])
              ]),
              width: 640
            });
          } else {
            toast(t('Webhook saved'));
          }
        } catch (err) { toast(err.message, 'err'); }
      }
    }]
  });
}

/** The key, or the button, that takes an OpenAPI file in. */
function importRow(g, redraw, compact) {
  const take = async (text) => {
    try {
      const out = await api.post('/bot/gateway/import', { spec: text });
      toast(`${t('Imported')}: ${out.profile.title}`);
      render();
    } catch (err) { toast(err.message, 'err'); }
  };

  const pick = () => {
    const picker = el('input', { type: 'file', accept: 'application/json,.json', class: 'hidden' });
    picker.addEventListener('change', async () => {
      const file = picker.files[0];
      if (!file) return;
      await take(await file.text());
    });
    document.body.append(picker);
    picker.click();
    setTimeout(() => picker.remove(), 60000);
  };

  const paste = () => {
    const area = el('textarea', { style: 'min-height:240px', placeholder: '{ "openapi": "3.1.0", … }' });
    modal({
      title: t('Paste the API description'),
      subtitle: t('The gateway’s OpenAPI file, as JSON.'),
      body: area,
      width: 760,
      actions: [{
        label: t('Import'), kind: 'primary',
        onClick: async (close) => {
          if (!area.value.trim()) return toast(t('Paste the file first'), 'err');
          await take(area.value);
          close();
        }
      }]
    });
  };

  if (compact) {
    return el('button', { class: 'btn', text: 'Import a new description', onclick: pick });
  }
  return el('div', { class: 'row', style: 'flex-wrap:wrap' }, [
    el('button', { class: 'btn primary', text: 'Import a .json file', onclick: pick }),
    el('button', { class: 'btn', text: 'Paste it instead', onclick: paste })
  ]);
}

/**
 * The field names the panel read out of the file, open to correction.
 *
 * Folded away, because when the guess is right - and for a well-written file
 * it is - nobody needs to look at it. When it is wrong, this is the
 * difference between a gateway that works and one that needs a new release.
 */
function mappingBlock(g, profile) {
  g.mapping = g.mapping || {};
  const map = g.mapping;
  map.create = map.create || {};
  map.verify = map.verify || {};

  const row = (grid, label, group, key, value, hint) => {
    const input = el('input', { value: value || '', placeholder: t('not used') });
    input.addEventListener('input', () => { map[group][key] = input.value.trim(); });
    formField(grid, label, input, hint ? { hint } : undefined);
  };

  const sendGrid = el('div', { class: 'form-grid' });
  const send = (profile.create || {}).send || {};
  row(sendGrid, 'Amount field', 'create', 'amount', send.amount);
  row(sendGrid, 'Order id field', 'create', 'orderId', send.orderId);
  row(sendGrid, 'Return address field', 'create', 'callback', send.callback);
  row(sendGrid, 'Webhook address field', 'create', 'webhook', send.webhook);
  row(sendGrid, 'Description field', 'create', 'description', send.description);

  const backGrid = el('div', { class: 'form-grid' });
  const back = (profile.create || {}).receive || {};
  row(backGrid, 'Token in the reply', 'create', 'token', back.token);
  row(backGrid, 'Payment link in the reply', 'create', 'payUrl', back.payUrl);
  row(backGrid, 'Telegram link in the reply', 'create', 'botPayUrl', back.botPayUrl,
    'Optional. When the gateway has a page inside Telegram, the buyer is sent there instead and never leaves the app.');

  const okGrid = el('div', { class: 'form-grid' });
  const verify = (profile.verify || {}).receive || {};
  row(okGrid, 'Status field', 'verify', 'status', verify.status);
  row(okGrid, 'Order id field', 'verify', 'orderId', verify.orderId);
  row(okGrid, 'Amount field', 'verify', 'amount', verify.amount);
  row(okGrid, 'Amount actually paid', 'verify', 'paidAmount', verify.paidAmount);

  const paid = el('input', {
    value: ((profile.verify || {}).paidValues || []).join(', '),
    placeholder: 'paid, success'
  });
  paid.addEventListener('input', () => {
    map.verify.paidValues = paid.value.split(',').map((v) => v.trim()).filter(Boolean);
  });
  okGrid.append(el('div', { class: 'field full' }, [
    el('label', { text: 'Which status means paid' }), paid,
    el('div', { class: 'hint', text: 'Separated by commas. Only these hand a config over.' })
  ]));

  const inner = el('div', { style: 'padding-top:10px' }, [
    el('div', { class: 'hint', style: 'margin-bottom:10px', text: 'These were read out of the file. Correct any that are wrong, then save.' }),
    el('div', { class: 'section-title', text: 'What the panel sends to make a payment' }), sendGrid,
    el('div', { class: 'section-title', text: 'What it reads back' }), backGrid,
    el('div', { class: 'section-title', text: 'What it reads when confirming' }), okGrid
  ]);

  return el('details', { style: 'margin-top:14px' }, [
    el('summary', { style: 'cursor:pointer;font-weight:600;font-size:13px' }, [t('Field names read from the file')]),
    inner
  ]);
}

/**
 * What a restore actually did, said out loud.
 *
 * This used to be a one-word toast, and a one-word toast is why a restore
 * that worked gets reported as one that did not: the accounts come out of the
 * file, so the next page asks you to sign in, and from there it looks as
 * though everything was lost. Counting what landed answers that before it is
 * asked - and the sign-in moving is the one thing nobody guesses.
 */
function afterRestore(out) {
  const r = (out && out.restored) || {};
  const line = (label, value) => el('div', { class: 'row', style: 'justify-content:space-between;gap:16px' }, [
    el('span', { class: 'muted', text: label }),
    el('strong', { text: String(value) })
  ]);
  const yes = (v) => (v ? t('yes') : t('no'));

  modal({
    title: 'Restored',
    subtitle: 'Here is what came out of the file.',
    width: 560,
    body: el('div', { class: 'col', style: 'gap:8px' }, [
      line(t('Inbounds'), r.inbounds ?? 0),
      line(t('Clients'), r.clients ?? 0),
      line(t('Bot plans'), r.plans ?? 0),
      line(t('Bot token'), yes(r.botToken)),
      line(t('Bot admin'), yes(r.botAdmin)),
      line(t('Payment gateway key'), yes(r.gateway)),
      line(t('Reseller panels'), r.resellers ?? 0),

      out && out.accountsChanged ? el('div', { class: 'notice warn', style: 'margin-top:12px' }, [
        el('strong', { text: t('Sign in with the other server’s password from now on.') }),
        el('div', { style: 'margin-top:6px' }, [
          t('The admin accounts came out of the backup too, so this panel now wants whatever username and password the server you took it from used.')
        ])
      ]) : null,

      (out && (out.keptOurAddress || []).length) ? el('div', { class: 'notice', style: 'margin-top:12px' }, [
        el('div', {}, [t('This server kept its own address, so the link you are on still works:')]),
        el('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' },
          out.keptOurAddress.map((k) => el('span', { class: 'chip', text: k }))),
        el('div', { class: 'hint', style: 'margin-top:8px' }, [
          t('The backup carried the other server’s port and secret path. Taking those would have moved the panel out from under you.')
        ])
      ]) : null
    ]),
    actions: [{
      label: t('Reload the panel'), kind: 'primary',
      onClick: () => { location.reload(); }
    }]
  });
}

/** The "no HTTPS, and here is why" banner, wherever it is wanted. */
async function drawCertWarning(host) {
  let s = state.settings;
  if (!s || s.certError === undefined) {
    try { s = await api.get('/settings'); } catch (_) { return; }
  }
  host.innerHTML = '';
  if (!s.certError) return;
  host.append(el('div', { class: 'notice danger', style: 'margin-bottom:16px' }, [
    el('div', {}, [el('strong', { text: `${t('No HTTPS')}: ` }), s.certError]),
    el('div', { class: 'row', style: 'margin-top:10px;flex-wrap:wrap' }, [
      el('span', { class: 'hint', text: 'Sort it out, then run this on the server: nexv cert <domain>' }),
      el('button', {
        class: 'btn ghost', text: 'Dismiss',
        onclick: async () => {
          try {
            await api.put('/settings', { certError: '' });
            if (state.settings) state.settings.certError = '';
            host.innerHTML = '';
          } catch (err) { toast(err.message, 'err'); }
        }
      })
    ])
  ]));
}

/**
 * Who is signed in to this panel, and from where.
 *
 * One question, really: is any of these not mine. So each row carries the
 * things that answer it - the address it signed in from, the address it is
 * being used from now when that has changed, what the browser calls itself,
 * and when it was last active - and a key to end any of them on the spot.
 *
 * The browser string is printed as the browser sent it rather than tidied
 * into "Chrome on Android". A guess reads better and is worth less: the raw
 * string is the evidence, and the admin comparing it against their own
 * devices is the one who can tell.
 */
function sessionsCard() {
  const card = el('div', { class: 'card', style: 'grid-column:1/-1' });
  const list = el('div', { class: 'stack', style: 'margin-top:12px' });
  const summary = el('div', { class: 'muted' });
  const othersBtn = el('button', { class: 'btn', text: 'Sign out every other device' });
  let rows = [];

  const paint = () => {
    list.innerHTML = '';
    const others = rows.filter((r) => !r.current).length;
    othersBtn.disabled = !others;
    summary.textContent = rows.length === 1
      ? t('Only this device is signed in.')
      : `${rows.length} ${t('devices signed in')} · ${others} ${t('besides this one')}`;

    for (const r of rows) {
      const bin = el('button', { class: 'btn ghost', text: r.current ? t('This device') : t('Sign out') });
      bin.disabled = r.current;
      if (!r.current) {
        bin.onclick = () => confirmDialog(
          `${t('Sign this device out?')} ${r.lastIp}`,
          async () => {
            try {
              rows = await api.del(`/sessions/${r.ref}`);
              paint();
              toast(t('That device was signed out'));
            } catch (err) { toast(err.message, 'err'); }
          }
        );
      }
      list.append(el('div', { class: `notice ${r.moved ? 'warn' : ''}` }, [
        el('div', { class: 'between' }, [
          el('div', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, [
            el('strong', { text: r.lastIp || t('address unknown') }),
            r.current ? el('span', { class: 'chip ok', html: '<i></i>' + t('now') }) : null
          ]),
          bin
        ]),
        el('div', { class: 'hint', style: 'margin-top:6px' , text:
          `${t('Signed in as')} ${r.username} · ${t('last used')} ${ago(r.lastSeenAt)} · ${t('since')} ${ago(r.createdAt)}` }),
        r.moved
          ? el('div', { class: 'hint', style: 'margin-top:4px', text:
            `⚠️ ${t('Signed in from')} ${r.ip} ${t('but is being used from')} ${r.lastIp}` })
          : null,
        el('div', { class: 'hint', style: 'margin-top:4px;word-break:break-all', text: r.device || t('no browser name') })
      ]));
    }
  };

  const load = async () => {
    try { rows = await api.get('/sessions'); paint(); } catch (err) { summary.textContent = err.message; }
  };

  othersBtn.onclick = () => confirmDialog(
    t('Sign out every device except this one? They will each have to sign in again.'),
    async () => {
      try {
        rows = await api.post('/sessions/revoke-others', {});
        paint();
        toast(t('Every other device was signed out'));
      } catch (err) { toast(err.message, 'err'); }
    }
  );

  card.append(
    el('div', { class: 'between', style: 'margin-bottom:4px' }, [
      el('strong', { text: 'Sessions' }), othersBtn
    ]),
    summary,
    list
  );
  load();
  return card;
}

/**
 * A card that shows only its heading until it is opened.
 *
 * The dashboard had grown a stack of long cards - the bot's figures, the
 * server password, the sessions - that are wanted now and then, not every
 * time the page opens. Folded, each is one line with whatever its heading
 * already carries (the bot's state, the password's switch); a tap on the
 * heading opens it. A switch or key inside the heading still does its own
 * job instead of folding the card.
 */
function foldCard(card) {
  const head = card.firstElementChild;
  if (!head) return card;
  card.classList.add('fold');
  head.classList.add('fold-head');
  head.setAttribute('role', 'button');
  head.setAttribute('tabindex', '0');
  head.setAttribute('aria-expanded', 'false');
  head.append(el('span', { class: 'fold-mark', 'aria-hidden': 'true' }));
  const toggle = () => {
    const open = card.classList.toggle('open');
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  head.addEventListener('click', (event) => {
    if (event.target.closest('button, a, input, label, select')) return;
    toggle();
  });
  head.addEventListener('keydown', (event) => {
    if (event.target !== head || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    toggle();
  });
  return card;
}

/**
 * Fold every card directly inside `box` to its heading. `memory` is a Set of
 * positions that were open, so a page that redraws its cards (the payment
 * settings do) puts back the ones somebody had opened rather than folding
 * everything again under their hands.
 */
function foldCards(box, memory) {
  const keep = memory || new Set();
  [...box.children].filter((c) => c.classList.contains('card') && !c.classList.contains('empty')).forEach((card, i) => {
    foldCard(card);
    const head = card.firstElementChild;
    if (!head || !head.classList.contains('fold-head')) return;
    if (keep.has(i)) { card.classList.add('open'); head.setAttribute('aria-expanded', 'true'); }
    const note = () => { if (card.classList.contains('open')) keep.add(i); else keep.delete(i); };
    head.addEventListener('click', note);
    head.addEventListener('keydown', note);
  });
}

/** Fold a card that has no heading of its own, giving it one first. */
function foldTitled(card, title) {
  if (!card || card.classList.contains('fold')) return card;
  card.prepend(el('div', { class: 'between' }, [el('strong', { text: t(title) })]));
  return foldCard(card);
}

/** Fold every card in `box` that has no heading, titled in order. */
function foldUntitled(box, titles) {
  [...box.children].filter((c) => c.classList.contains('card') && !c.classList.contains('fold')).forEach((c, i) => {
    foldTitled(c, titles[Math.min(i, titles.length - 1)]);
  });
}

/**
 * What is using the server, and what it could do without.
 *
 * Asked for as "remove whatever we do not use so the server is fast". The
 * card answers it in the order that is safe: first it shows what is actually
 * holding the processor and the memory - which on a server that should be
 * idle is the real question - then it offers to turn off only services from a
 * fixed list that a VPN server has no use for, each of which can be turned
 * back on here, and to shrink the logs. Nothing is uninstalled, and nothing
 * it does not recognise is switched off for you.
 */
const LOAD_KINDS = {
  panel: { label: 'Panel', class: 'chip brand' },
  xray: { label: 'Xray', class: 'chip brand' },
  system: { label: 'System', class: 'chip' },
  service: { label: 'Not needed', class: 'chip warn' },
  other: { label: 'Unknown', class: 'chip danger' }
};

/** What a Clear did, in a sentence or two. */
function clearReport(out) {
  const names = { snapd: 'Snap packages', unattended: 'Automatic upgrades', packagekit: 'PackageKit', multipathd: 'Multipath storage',
    modemmanager: 'Modem manager', udisks: 'Disk automounter', fwupd: 'Firmware updater', apport: 'Crash reporting', cups: 'Printing',
    avahi: 'Local network discovery', bluetooth: 'Bluetooth', upower: 'Battery monitor', housekeeping: 'Daily housekeeping timers' };
  const lines = [];
  for (const d of out.done) {
    if (d.step === 'services') lines.push(`${t('Turned off')}: ${d.items.map((id) => t(names[id] || id)).join('، ')}`);
    if (d.step === 'snap-kept') lines.push(`${t('Snap was left on because these need it')}: ${d.items.join(', ')}`);
    if (d.step === 'cache') lines.push(t('The system cache was handed back'));
    if (d.step === 'swap') lines.push(t('Swapped memory was brought back'));
    if (d.step === 'logs') lines.push(t('Logs shrunk'));
    if (d.step === 'old-logs') lines.push(`${t('Old logs deleted')}: ${d.count}`);
    if (d.step === 'apt') lines.push(t('Package cache emptied'));
    if (d.step === 'crash') lines.push(`${t('Crash dumps deleted')}: ${d.count}`);
  }
  if (!lines.length) lines.push(t('Nothing needed clearing'));
  const freed = (out.freedMemory || 0) + (out.freedDisk || 0);
  if (freed > 1024 * 1024) lines.push(`${t('Freed')}: ${bytes(freed)}`);
  return lines.map((line) => el('div', { text: line }));
}

function serverLoadCard(opts = {}) {
  /* `sort` orders the programs by processor ('cpu') or memory ('rss');
     `show` picks the parts; `bare` is for a sheet, where it is no card */
  const sort = opts.sort || 'cpu';
  const show = opts.show || ['procs', 'services', 'logs'];
  const card = opts.bare
    ? el('div', { class: 'load-card load-bare' })
    : el('div', { class: 'card load-card', style: 'grid-column:1/-1' });
  const summary = el('div', { class: 'muted' });
  const warn = el('div');
  const procs = el('div', { class: 'stack load-list' });
  const svcs = el('div', { class: 'stack load-list' });
  const logBox = el('div', { class: 'stack load-list' });
  const offBtn = el('button', { class: 'btn danger', text: 'Turn off the selected' });
  const shrinkBtn = el('button', { class: 'btn', text: 'Shrink the selected' });
  const rescan = el('button', { class: 'btn ghost', text: 'Check again' });
  /* Clear: everything on this sheet that is safe to do without looking */
  const CLEAR_SAYS = {
    cpu: 'Turns off the services listed below that this server does not need. Nothing of the panel or Xray is touched, and programs it does not recognise are left running.',
    memory: 'Turns off the services listed below that this server does not need, hands the system\'s cache back and, when there is room, brings swapped memory back. Nothing of the panel or Xray is touched.',
    disk: 'Shrinks the system journal to 100 MB, empties Xray\'s logs and deletes old rotated logs, the package cache and crash dumps. Nothing of the panel, its database or its settings is touched.'
  };
  const result = el('div');
  const clearBtn = opts.clear ? el('button', {
    class: 'btn primary', html: `${icon('sparkle')} ${t('Clean up')}`,
    onclick: () => confirmDialog(t(CLEAR_SAYS[opts.clear]), async () => {
      clearBtn.classList.add('working');
      clearBtn.disabled = true;
      try {
        const out = await api.post('/load/clear', { what: opts.clear });
        data = out;
        paint();
        result.innerHTML = '';
        result.append(el('div', { class: 'notice ok', style: 'margin-top:12px' }, clearReport(out)));
        toast(out.done.length ? 'Cleared' : 'Nothing needed clearing');
      } catch (err) { toast(err.message, 'err'); }
      clearBtn.classList.remove('working');
      clearBtn.disabled = false;
    })
  }) : null;
  const pickedSvc = new Set();
  const pickedLog = new Set();
  let data = null;

  const head = (title) => el('div', { class: 'section-title', text: title });

  const paint = () => {
    const m = data.memory;
    const pct = m.total ? Math.round((m.used / m.total) * 100) : 0;
    summary.textContent = `${t('Memory')} ${bytes(m.used)} ${t('of')} ${bytes(m.total)} (${pct}%)`
      + (m.swapTotal ? ` · ${t('swap')} ${bytes(m.swapUsed)} ${t('of')} ${bytes(m.swapTotal)}` : '')
      + ` · ${t('load')} ${data.load[0].toFixed(2)} ${t('on')} ${data.cores} ${t('cores')}`;

    warn.innerHTML = '';
    const unknown = data.processes.filter((p) => p.kind === 'other' && (p.cpu >= 10 || p.rss >= 300 * 1024 ** 2));
    if (unknown.some((p) => p.deleted)) {
      warn.append(el('div', { class: 'notice danger', style: 'margin-top:12px', text:
        'A program below is running from a file that has been deleted from the disk. That is what malware does to hide. Stop it, then change the server password.' }));
    } else if (unknown.length) {
      warn.append(el('div', { class: 'notice warn', style: 'margin-top:12px', text:
        'Something the panel does not recognise is using a lot of the server. If you did not install it, look it up before trusting it: a stranger holding the processor around the clock is how a crypto miner hides.' }));
    } else if (pct >= 90) {
      warn.append(el('div', { class: 'notice warn', style: 'margin-top:12px', text:
        'Memory is almost full. Turning off the services below that this server does not need is the safe first step.' }));
    }

    procs.innerHTML = '';
    if (!data.processes.length) procs.append(el('div', { class: 'hint', text: 'Nothing is using a noticeable share of the server.' }));
    const ordered = [...data.processes].sort((a, b) => (sort === 'rss' ? b.rss - a.rss : b.cpu - a.cpu || b.rss - a.rss));
    for (const p of ordered) {
      const kind = LOAD_KINDS[p.kind] || LOAD_KINDS.other;
      const where = [p.exe || p.cmd, p.unit, p.user].filter(Boolean).join(' · ');
      procs.append(el('div', { class: `load-row ${p.kind}` }, [
        el('div', { class: 'load-main' }, [
          el('div', { class: 'row load-name' }, [
            el('strong', { class: 'user-text', text: p.name }),
            el('span', { class: kind.class, text: kind.label })
          ]),
          el('div', { class: 'hint load-where', dir: 'ltr', text: where })
        ]),
        el('div', { class: 'load-figs' }, [
          el('b', { class: 'num', text: `${p.cpu}%` }),
          el('span', { class: 'faint num', text: bytes(p.rss) })
        ]),
        p.stoppable ? el('button', {
          class: 'btn danger load-stop', text: 'Stop',
          onclick: () => confirmDialog(
            `${t('Stop')} ${p.name} (${p.pid})? ${p.unit ? t('Its service may start it again; turn the service off to keep it stopped.') : ''}`,
            async () => {
              try {
                data = await api.post('/load/stop', { pid: p.pid });
                toast(`${p.name} ${t('stopped')}`);
                paint();
              } catch (err) { toast(err.message, 'err'); }
            })
        }) : null
      ]));
    }

    svcs.innerHTML = '';
    for (const id of [...pickedSvc]) if (!data.services.some((x) => x.id === id && x.on)) pickedSvc.delete(id);
    offBtn.disabled = !pickedSvc.size;
    const present = data.services;
    if (!present.length) svcs.append(el('div', { class: 'hint', text: 'None of the services a VPN server can do without are on this server.' }));
    for (const svc of present) {
      const box = el('input', { type: 'checkbox' });
      box.checked = pickedSvc.has(svc.id);
      box.disabled = !svc.on;
      box.addEventListener('change', () => {
        if (box.checked) pickedSvc.add(svc.id); else pickedSvc.delete(svc.id);
        offBtn.disabled = !pickedSvc.size;
      });
      svcs.append(el('div', { class: 'load-row' }, [
        el('label', { class: 'load-main load-pick' }, [
          box,
          el('div', {}, [
            el('div', { class: 'row load-name' }, [
              el('strong', { text: svc.name }),
              el('span', { class: svc.on ? 'chip ok' : 'chip', html: `<i></i>${t(svc.on ? 'On' : 'Off')}` }),
              svc.rss ? el('span', { class: 'faint num', text: bytes(svc.rss) }) : null
            ]),
            el('div', { class: 'hint', text: svc.about }),
            svc.inUse && svc.inUse.length ? el('div', { class: 'hint warn-text', text:
              `${t('In use by')}: ${svc.inUse.join(', ')} — ${t('Clear leaves it on, and turning it off would stop these.')}` }) : null
          ])
        ]),
        svc.on ? null : el('button', {
          class: 'btn ghost', text: 'Turn back on',
          onclick: async () => {
            try {
              data = await api.post('/load/services', { ids: [svc.id], on: true });
              toast(`${t(svc.name)} ${t('is on again')}`);
              paint();
            } catch (err) { toast(err.message, 'err'); }
          }
        })
      ]));
    }

    logBox.innerHTML = '';
    for (const id of [...pickedLog]) if (!data.logs.some((x) => x.id === id)) pickedLog.delete(id);
    shrinkBtn.disabled = !pickedLog.size;
    if (!data.logs.length) logBox.append(el('div', { class: 'hint', text: 'No logs to shrink.' }));
    for (const log of data.logs) {
      const box = el('input', { type: 'checkbox' });
      box.checked = pickedLog.has(log.id);
      box.addEventListener('change', () => {
        if (box.checked) pickedLog.add(log.id); else pickedLog.delete(log.id);
        shrinkBtn.disabled = !pickedLog.size;
      });
      logBox.append(el('div', { class: 'load-row' }, [
        el('label', { class: 'load-main load-pick' }, [
          box,
          el('div', {}, [
            el('div', { class: 'row load-name' }, [el('strong', { text: log.name }), el('span', { class: 'faint num', text: bytes(log.bytes) })]),
            el('div', { class: 'hint', text: log.about })
          ])
        ])
      ]));
    }
  };

  const load = async () => {
    summary.textContent = t('Measuring…');
    try {
      data = await api.get('/load');
      paint();
    } catch (err) { summary.textContent = err.message; }
  };

  rescan.onclick = load;
  offBtn.onclick = () => {
    const names = data.services.filter((x) => pickedSvc.has(x.id)).map((x) => t(x.name)).join('، ');
    confirmDialog(`${t('Turn off')} ${names}? ${t('They stop now and stay off after a restart. Each can be turned back on from this card.')}`, async () => {
      try {
        const out = await api.post('/load/services', { ids: [...pickedSvc], on: false });
        data = out;
        pickedSvc.clear();
        toast(out.failed && out.failed.length ? `${t('Some could not be turned off')}: ${out.failed[0].why}` : t('Turned off'), out.failed && out.failed.length ? 'err' : 'ok');
        paint();
      } catch (err) { toast(err.message, 'err'); }
    });
  };
  shrinkBtn.onclick = async () => {
    try {
      data = await api.post('/load/logs', { ids: [...pickedLog] });
      pickedLog.clear();
      toast(t('Logs shrunk'));
      paint();
    } catch (err) { toast(err.message, 'err'); }
  };

  card.append(
    el('div', { class: 'between', style: 'margin-bottom:4px' }, [
      opts.bare ? el('span') : el('strong', { text: 'Server load' }),
      el('div', { class: 'row', style: 'gap:8px' }, [rescan, clearBtn])
    ]),
    result,
    show.includes('procs') ? summary : '',
    show.includes('procs') ? warn : '',
    ...(show.includes('procs') ? [head(sort === 'rss' ? 'What is using the memory' : 'What is using the processor'), procs] : []),
    ...(show.includes('services') ? [el('div', { class: 'between load-head' }, [head('Not needed on a VPN server'), offBtn]), svcs] : []),
    ...(show.includes('logs') ? [el('div', { class: 'between load-head' }, [head('Log files'), shrinkBtn]), logBox] : [])
  );
  load();
  return card;
}

/**
 * What somebody else left on this server.
 *
 * The ask behind this card was "show me every file that is not the panel and
 * let me delete it". That button cannot exist: on a Linux server everything
 * the panel does not need is most of an operating system - libc, systemd,
 * sshd and its host keys - and a sweep by elimination ends with a box that
 * does not boot. So the question is turned round. The panel knows where a
 * list of other Xray panels install themselves, reports the ones really here,
 * and removes only those. Nothing it has not been taught to recognise is ever
 * offered, which is why the card says what it looked for when it finds none.
 */
function leftoverFilesCard(opts = {}) {
  const card = opts.bare
    ? el('div', { class: 'load-bare' })
    : el('div', { class: 'card', style: 'grid-column:1/-1' });
  const list = el('div', { class: 'stack', style: 'margin-top:12px' });
  const summary = el('div', { class: 'muted' });
  const cleanBtn = el('button', { class: 'btn danger', text: 'Clean the selected' });
  const rescan = el('button', { class: 'btn ghost', text: 'Scan again' });
  const picked = new Set();
  let found = [];

  const paint = () => {
    list.innerHTML = '';
    cleanBtn.disabled = !picked.size;
    if (!found.length) {
      summary.textContent = t('Nothing left behind by anybody else.');
      list.append(el('div', { class: 'hint', text:
        t('Checked the places 3x-ui, s-ui, v2-ui, Marzban, Marzneshin, Hiddify, x-ui and v2rayA install themselves. Only those are ever removed — the panel never deletes a file it does not recognise.') }));
      return;
    }
    const total = found.reduce((n, f) => n + f.bytes, 0);
    summary.textContent = `${found.length} ${t('other panel(s) found on this server')} · ${bytes(total)}`;
    for (const f of found) {
      const box = el('input', { type: 'checkbox' });
      box.checked = picked.has(f.id);
      box.addEventListener('change', () => {
        if (box.checked) picked.add(f.id); else picked.delete(f.id);
        cleanBtn.disabled = !picked.size;
      });
      list.append(el('div', { class: 'notice' }, [
        el('div', { class: 'between' }, [
          el('label', { class: 'row', style: 'gap:10px;cursor:pointer;flex-wrap:nowrap' }, [
            box, el('strong', { text: f.name })
          ]),
          el('span', { class: 'muted', text: bytes(f.bytes) + (f.capped ? '+' : '') })
        ]),
        el('div', { class: 'hint', style: 'margin-top:6px', text: f.about }),
        f.running
          ? el('div', { class: 'hint', style: 'margin-top:6px', text:
            `⚠️ ${t('Its service is running right now — somebody may still be using it. It will be stopped first.')}` })
          : null,
        // one path per line; a joined string would run them together
        el('div', { class: 'hint', style: 'margin-top:6px;white-space:pre-line', text:
          f.items.map((i) => i.path).join('\n') })
      ]));
    }
  };

  const load = async () => {
    try {
      found = (await api.get('/files/scan')).found || [];
      for (const id of [...picked]) if (!found.some((f) => f.id === id)) picked.delete(id);
      paint();
    } catch (err) { summary.textContent = err.message; }
  };

  rescan.onclick = async () => { summary.textContent = t('Looking…'); await load(); };
  cleanBtn.onclick = () => {
    const names = found.filter((f) => picked.has(f.id)).map((f) => f.name).join(', ');
    confirmDialog(
      `${t('Remove')} ${names}? ${t('Their files and services go for good. Nothing else on the server is touched.')}`,
      async () => {
        try {
          const out = await api.post('/files/clean', { ids: [...picked] });
          found = out.found || [];
          picked.clear();
          paint();
          toast(`${t('Removed')} ${out.removed.length} ${t('item(s)')}, ${bytes(out.freed)} ${t('freed')}`);
        } catch (err) { toast(err.message, 'err'); }
      }
    );
  };

  card.append(
    el('div', { class: 'between', style: 'margin-bottom:4px' }, [
      el('strong', { text: 'Files' }),
      el('div', { class: 'row', style: 'gap:8px' }, [rescan, cleanBtn])
    ]),
    summary,
    list
  );
  load();
  return card;
}

/**
 * The server's own login password.
 *
 * The honest part of this card is what it says when it has nothing to show.
 * Linux keeps a one-way hash of a password, never the password, so a panel
 * cannot read back the one the server already has - it can only show one it
 * set itself. Rather than show a blank box that looks broken, it says that
 * outright and offers the thing that does work: set a new one.
 */
function serverPasswordCard() {
  return passwordCard('/server');
}

/**
 * The password card itself, for whichever server `base` names: '/server' for
 * this one, '/nodes/<id>' for one of the Servers. Both answer at the same
 * addresses with the same fields, so the card is the same card - the password
 * shown, set or made at random, changed by itself every N hours, the SSH port
 * moved, and the new login sent to the bot. The login name is not changed:
 * only the password and the port.
 */
function passwordCard(base) {
  /* across both columns, so it reads as part of the server section above it
     rather than as a neighbour of the Xray card, and so the form has room */
  const card = el('div', { class: 'card pass-card', style: 'grid-column:1/-1' });
  const whoLine = el('div', { class: 'muted' });
  const shown = el('code', { style: 'word-break:break-all' });
  const whenLine = el('div', { class: 'hint' });
  const reveal = el('input', { type: 'checkbox' });
  const copyBtn = el('button', { class: 'btn ghost', text: 'Copy' });
  const secretRow = el('div', { class: 'row', style: 'flex-wrap:wrap;gap:10px' }, [
    shown, copyBtn,
    el('label', { class: 'switch' }, [reveal, el('span', { class: 'track' }),
      el('span', { class: 'muted', text: t('Show it') })])
  ]);

  const field = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '…' });
  const saveBtn = el('button', { class: 'btn primary', text: 'Set it' });
  const randomBtn = el('button', { class: 'btn', text: 'Random one' });
  const auto = el('input', { type: 'checkbox' });
  const autoLabel = el('span', { class: 'muted', text: t('Change it by itself every hour') });

  /* shown only while the panel has no password to show, which is the state
     somebody who has forgotten theirs arrives in */
  const lostLine = el('div', { class: 'notice hidden', style: 'margin-top:10px' });

  /*
   * Have the bot send the new password over, every time it changes.
   *
   * A password that changes itself every few hours is no use if the only
   * place to read it is a panel nobody can reach without it, which is the
   * lockout this card already talks about. The bot is the way back in.
   */
  const notify = el('input', { type: 'checkbox' });
  const notifyNote = el('div', { class: 'hint' });
  const notifyRow = el('div', { style: 'margin-top:12px' }, [
    el('label', { class: 'switch' }, [notify, el('span', { class: 'track' }),
      el('span', { class: 'muted', text: t('Send the new password to the bot admin') })]),
    notifyNote
  ]);

  /* how often it changes itself; the switch above turns it on and off */
  const hours = el('input', { type: 'number', min: '1', max: '720', style: 'max-width:110px' });
  const hoursSave = el('button', { class: 'btn', text: 'Save' });
  const hoursRow = el('div', { class: 'row', style: 'margin-top:12px;flex-wrap:wrap;gap:10px' }, [
    hours, el('span', { class: 'muted', text: t('hours between changes') }), hoursSave
  ]);

  /* the ssh port, beside the password it goes with */
  const portField = el('input', { type: 'number', min: '1024', max: '65535', placeholder: '22', style: 'max-width:130px' });
  const portSave = el('button', { class: 'btn', text: 'Change port' });
  const portRandom = el('button', { class: 'btn', text: 'Random port' });
  const autoPort = el('input', { type: 'checkbox' });
  const sshNote = el('div', { class: 'hint' });
  const sshRows = el('div', { style: 'margin-top:14px' }, [
    el('div', { class: 'section-title', text: 'SSH port' }),
    el('div', { class: 'row', style: 'flex-wrap:wrap;gap:10px;margin-top:8px' }, [portField, portSave, portRandom]),
    el('div', { class: 'row', style: 'flex-wrap:wrap;gap:16px;margin-top:10px' }, [
      el('label', { class: 'switch' }, [autoPort, el('span', { class: 'track' }),
        el('span', { class: 'muted', text: t('Change the port too on each automatic change') })])
    ]),
    sshNote
  ]);

  let state_ = null;

  const paint = () => {
    const s = state_;
    if (!s) return;
    whoLine.textContent = `${t('Server login')}: ${s.user} · ${t('SSH port')}: ${s.sshPort || 22}${s.host ? ` · ${s.host}` : ''}`;
    for (const node of [portField, portSave, portRandom, autoPort]) node.disabled = !s.manageable;
    if (document.activeElement !== portField) portField.value = s.sshPort || 22;
    autoPort.checked = !!s.rotatePort;
    sshNote.className = `hint${s.sshError ? ' danger' : ''}`;
    sshNote.textContent = s.sshError
      ? `${t('Last change')}: ${t(s.sshError)}`
      : t('A new port is opened in the firewall first, and if ssh does not come up on it everything is put back. With "Send the new password to the bot admin" on, the bot gets the user, password and port every time.');
    const can = s.manageable;
    for (const node of [field, saveBtn, randomBtn, auto, hours, hoursSave, notify]) node.disabled = !can;
    // not while it is being typed in, or the cursor jumps on every refresh
    if (document.activeElement !== hours) hours.value = s.everyHours;
    autoLabel.textContent = `${t('Change it by itself every')} ${s.everyHours} ${t('hours')}`;

    if (s.known) {
      secretRow.classList.remove('hidden');
      shown.textContent = reveal.checked ? s.password : '•'.repeat(Math.min(24, s.password.length));
      const when = s.setAtText || new Date(s.setAt).toLocaleString();
      whenLine.textContent = s.autoRotate && s.nextAt
        ? `${t('Set')} ${when} · ${t('next change')} ${s.nextAtText || new Date(s.nextAt).toLocaleString()}`
        : `${t('Set')} ${when}`;
    } else {
      secretRow.classList.add('hidden');
      whenLine.textContent = can ? '' : `${t('Cannot be changed from here')}: ${s.why}`;
    }
    /*
     * The forgotten-password case, which is most of the reason anybody opens
     * this card. Leading with what cannot be done reads as a dead end, and
     * the admin goes away still locked out - when the way back in is one key
     * away and does not need the old password at all.
     */
    lostLine.classList.toggle('hidden', s.known || !can);
    if (!s.known && can) {
      lostLine.textContent = t('Forgotten it? You are not locked out. Press "Random one" and the server gets a new password straight away — the old one is not needed. It will be shown here from then on. (Nothing can read the password the server has now: Linux keeps only a one-way hash of it.)');
    }
    // the way out of a lockout is the obvious key while there is nothing to show
    randomBtn.className = `btn ${s.known ? '' : 'primary'}`;
    saveBtn.className = `btn ${s.known ? 'primary' : ''}`;
    auto.checked = !!s.autoRotate;
    notify.checked = !!s.notifyBot;
    /* the failure this has is always the same one and is worth naming: a bot
       cannot open a conversation, so the admin has to have pressed Start */
    notifyNote.textContent = s.notifyError
      ? `${t('The bot could not send it')}: ${s.notifyError}`
      : (s.notifyBot
        ? t('Each new password is sent to the bot admin. That message holds your server password — delete it once you have it.')
        : t('Off. Turn it on and every new password is sent to the bot admin, which is the way back in if the automatic change locks you out.'));
    notifyNote.className = `hint${s.notifyError ? ' danger' : ''}`;
  };

  const load = async () => {
    try { state_ = await api.get(`${base}/password`); paint(); } catch (_) { /* the page says enough */ }
  };

  reveal.addEventListener('change', paint);
  copyBtn.onclick = () => { if (state_ && state_.password) copy(state_.password); };

  const change = async (payload) => {
    try {
      state_ = await api.post(`${base}/password`, payload);
      reveal.checked = true;
      paint();
      field.value = '';
      toast(t('The server password was changed'));
    } catch (err) { toast(err.message, 'err'); }
  };

  saveBtn.onclick = () => {
    if (!field.value) return toast(t('Type the new password first'), 'err');
    return change({ password: field.value });
  };
  randomBtn.onclick = () => change({ generate: true });

  /** Both the switch and the hours box save through the same call. */
  const saveSchedule = async (on, everyHours) => {
    try {
      state_ = await api.put(`${base}/auto-rotate`, { on, everyHours });
      paint();
      toast(state_.autoRotate
        ? `${t('It will change itself every')} ${state_.everyHours} ${t('hours')}`
        : t('It will no longer change itself'));
    } catch (err) {
      auto.checked = !on;
      toast(err.message, 'err');
    }
  };

  const sshCall = async (path, payload, done) => {
    try {
      state_ = await api.post(path, payload);
      paint();
      toast(done(state_));
    } catch (err) { toast(err.message, 'err'); }
  };
  const sure = (msg, go) => confirmDialog(msg, go);
  portSave.onclick = () => {
    const p = Number(portField.value);
    if (!p) return toast(t('Type the port first'), 'err');
    return sure(t('Move SSH to this port? Keep this session open until you have logged in on the new port.'),
      () => sshCall(`${base}/ssh-port`, { port: p }, (st) => `${t('SSH is now on port')} ${st.sshPort}`));
  };
  portRandom.onclick = () => sure(t('Move SSH to a random port? Keep this session open until you have logged in on the new port.'),
    () => sshCall(`${base}/ssh-port`, { random: true }, (st) => `${t('SSH is now on port')} ${st.sshPort}`));
  const saveSshRotate = async (payload, box) => {
    try {
      state_ = await api.put(`${base}/ssh-rotate`, payload);
      paint();
      toast(t('Saved'));
    } catch (err) { box.checked = !box.checked; toast(err.message, 'err'); }
  };
  autoPort.addEventListener('change', () => saveSshRotate({ port: autoPort.checked }, autoPort));

  notify.addEventListener('change', async () => {
    const on = notify.checked;
    try {
      state_ = await api.put(`${base}/notify-bot`, { on });
      paint();
      if (!on) return toast(t('The password will no longer be sent to the bot'));
      /* switching it on sends the one it has now, so the admin finds out here
         and not when they are locked out */
      return toast(state_.notifyError
        ? `${t('Switched on, but the bot could not send it')}: ${state_.notifyError}`
        : t('Switched on — check the bot, the password is there now'),
      state_.notifyError ? 'err' : 'ok');
    } catch (err) {
      notify.checked = !on;
      return toast(err.message, 'err');
    }
  });

  auto.addEventListener('change', () => saveSchedule(auto.checked, hours.value));
  hoursSave.onclick = () => saveSchedule(auto.checked, hours.value);
  // Enter in the box is the same as pressing Save beside it
  hours.addEventListener('keydown', (e) => { if (e.key === 'Enter') hoursSave.click(); });

  card.append(
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: 'Server password' }),
      el('label', { class: 'switch' }, [auto, el('span', { class: 'track' }), autoLabel])
    ]),
    whoLine,
    lostLine,
    el('div', { style: 'margin-top:10px' }, [secretRow]),
    whenLine,
    el('div', { class: 'row', style: 'margin-top:14px;flex-wrap:wrap;gap:10px' }, [field, saveBtn, randomBtn]),
    hoursRow,
    sshRows,
    notifyRow,
    el('div', { class: 'hint', style: 'margin-top:10px' }, [
      el('span', { text: t('This is the password you log in to the server with over SSH. If you turn on the automatic change, set up an SSH key first — otherwise the only way back in is this page.') })
    ])
  );

  load();
  return card;
}

async function renderDashboard(view) {
  if (isReseller()) return renderResellerDashboard(view);
  /*
   * Why there is no HTTPS, when there is a reason.
   *
   * A domain that was rate-limited or pointed somewhere else failed its
   * certificate at install time, the panel fell back to plain HTTP, and the
   * only trace of it scrolled past in the installer. The reason is written
   * into the settings now, and this is where somebody actually sees it.
   */
  const certWarn = el('div', { class: 'board-alert' });
  const board = el('div', { class: 'board' });
  view.append(certWarn, board);
  drawCertWarning(certWarn);

  const stats = {
    cpu: statCard('CPU', true),
    memory: statCard('Memory', true),
    disk: statCard('Disk', true),
    network: statCard('Network'),
    active: statCard('Active clients'),
    inbounds: statCard('Inbounds'),
    traffic: statCard('Total traffic'),
    uptime: statCard('Uptime')
  };
  stats.cpu.node.classList.add('gauge');
  stats.memory.node.classList.add('gauge');
  stats.disk.node.classList.add('gauge');
  stats.network.node.classList.add('tick');
  stats.active.node.classList.add('tick');
  stats.inbounds.node.classList.add('tick');
  stats.traffic.node.classList.add('tick');
  stats.uptime.node.classList.add('hero-figure');

  const xrayState = el('span', { class: 'chip' });
  const xrayVersion = el('div', { class: 'muted' });
  const restart = el('button', { class: 'btn', html: `${icon('refresh')} Restart` });
  restart.onclick = () => xrayAction('restart', restart);
  const stop = el('button', { class: 'btn', html: `${icon('power')} Stop` });
  stop.onclick = () => xrayAction('stop', stop);
  const start = el('button', { class: 'btn', html: `${icon('power')} Start` });
  start.onclick = () => xrayAction('start', start);

  const serverLines = ['hostname', 'domain', 'load', 'counts', 'clients'].reduce((acc, key) => {
    acc[key] = el('div');
    return acc;
  }, {});

  /*
   * The bot, on the dashboard.
   *
   * "How many clicks has the bot had" is three numbers, not one: how many
   * times Start has been pressed, how many separate people that was, and how
   * many of them bought something. A bot with four hundred starts from forty
   * people is a different bot from one with four hundred people, and one
   * figure cannot tell you which you have.
   */
  const botState = el('span', { class: 'chip' });
  const botLines = ['people', 'starts', 'buyers', 'money', 'extra', 'warn'].reduce((acc, key) => {
    acc[key] = el('div');
    return acc;
  }, {});
  botLines.warn.className = 'hint';

  /*
   * The board is four different instruments, not a grid of the same card.
   * Xray and uptime share one stage. The three loads are dials. The four
   * counts share one row. Server and the bot are the only two written panels.
   */
  const hero = el('section', { class: 'hero' });
  const meters = el('section', { class: 'meters' });
  const ribbon = el('section', { class: 'ribbon' });
  const split = el('div', { class: 'split' });

  hero.append(
    el('div', { class: 'hero-main' }, [
      el('div', { class: 'kicker', text: 'Xray-core' }),
      el('div', { class: 'hero-status' }, [xrayState]),
      xrayVersion,
      el('div', { class: 'row hero-actions' }, [restart, stop, start])
    ]),
    el('div', { class: 'hero-side' }, [stats.uptime.node])
  );
  meters.append(stats.cpu.node, stats.memory.node, stats.disk.node);
  ribbon.append(stats.network.node, stats.active.node, stats.inbounds.node, stats.traffic.node);
  split.append(
    el('div', { class: 'card sheet' }, [
      el('div', { class: 'kicker', text: 'Server' }),
      el('div', { class: 'muted server-lines' }, Object.values(serverLines))
    ]),
    el('div', { class: 'card sheet bot-fold' }, [
      el('div', { class: 'between' }, [
        el('strong', { text: '🤖 Telegram bot' }), botState
      ]),
      el('div', { class: 'muted server-lines' }, Object.values(botLines)),
      el('div', { class: 'row', style: 'margin-top:14px;gap:10px' }, [
        el('button', { class: 'btn', text: 'Open the bot page', onclick: () => navigate('bot') })
      ])
    ])
  );
  /*
   * The three dials open what is behind them: the processor and the memory
   * the programs using each, with the services this server can do without;
   * the disk the logs and the files other panels left behind.
   */
  const sheet = (title, parts) => () => modal({ title, width: 680, body: el('div', { class: 'stack' }, parts()) });
  const dial = (node, title, parts) => {
    node.classList.add('tappable');
    node.setAttribute('role', 'button');
    node.setAttribute('tabindex', '0');
    node.title = t('Show what is using it');
    const open = sheet(title, parts);
    node.addEventListener('click', open);
    node.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  };
  dial(stats.cpu.node, 'Processor', () => [serverLoadCard({ bare: true, sort: 'cpu', show: ['procs', 'services'], clear: 'cpu' })]);
  dial(stats.memory.node, 'Memory', () => [serverLoadCard({ bare: true, sort: 'rss', show: ['procs', 'services'], clear: 'memory' })]);
  dial(stats.disk.node, 'Disk', () => [
    serverLoadCard({ bare: true, show: ['logs'], clear: 'disk' }),
    el('div', { class: 'section-title', text: 'Left behind by other panels' }),
    leftoverFilesCard({ bare: true })
  ]);

  foldCard(split.querySelector('.bot-fold'));
  board.append(hero, meters, ribbon, split, foldCard(serverPasswordCard()), foldCard(sessionsCard()));

  const write = (node, text) => {
    const shown = t(text);
    if (node.textContent !== shown) node.textContent = shown;
  };

  let refreshing = false;
  const paint = async () => {
    if (refreshing) return;
    refreshing = true;
    let status;
    try { status = await api.get('/status'); } catch (_) { return; }
    finally { refreshing = false; }
    const s = status.system;

    stats.cpu.set(`${s.cpu.percent}%`, `${s.cpu.cores} cores`, s.cpu.percent,
      s.cpu.percent > 85 ? 'danger' : s.cpu.percent > 60 ? 'warn' : '');
    stats.memory.set(`${s.memory.percent}%`, `${bytes(s.memory.used)} of ${bytes(s.memory.total)}`,
      s.memory.percent, s.memory.percent > 85 ? 'danger' : s.memory.percent > 60 ? 'warn' : '');
    stats.disk.set(`${s.disk.percent}%`, `${bytes(s.disk.used)} of ${bytes(s.disk.total)}`,
      s.disk.percent, s.disk.percent > 85 ? 'danger' : '');
    stats.network.set(`${bytes(s.network.speed.rx)}/s \u2193`, `${bytes(s.network.speed.tx)}/s \u2191`);
    stats.active.set(String(status.counts.clientsActive), `of ${status.counts.clients} total`);
    stats.inbounds.set(String(status.counts.inboundsEnabled), `of ${status.counts.inbounds} total`);
    stats.traffic.set(bytes(status.traffic.up + status.traffic.down),
      `${bytes(status.traffic.down)} \u2193 \u00b7 ${bytes(status.traffic.up)} \u2191`);
    stats.uptime.set(duration(s.uptime), s.platform);

    const running = status.xray.running;
    const stateClass = `chip ${running ? 'ok' : 'danger'}`;
    if (xrayState.className !== stateClass) xrayState.className = stateClass;
    const stateHtml = `<i></i>${t(running ? 'Running' : 'Stopped')}`;
    if (xrayState.innerHTML !== stateHtml) xrayState.innerHTML = stateHtml;
    write(xrayVersion, status.xray.version || 'version unknown');

    write(serverLines.hostname, `Hostname: ${s.hostname}`);
    write(serverLines.domain, `Panel domain: ${status.settings.domain || t('not set')}`);
    write(serverLines.load, `Load average: ${s.loadavg.map((n) => n.toFixed(2)).join(' / ')}`);
    write(serverLines.counts, `Outbounds: ${status.counts.outbounds} \u00b7 Routing rules: ${status.counts.routingRules}`);
    write(serverLines.clients, `Expired: ${status.counts.clientsExpired} \u00b7 Out of quota: ${status.counts.clientsDepleted}`);

    const b = status.bot || {};
    botState.className = `chip ${b.running ? 'ok' : ''}`;
    botState.innerHTML = `<i></i>${t(b.running ? 'Running' : 'Stopped')}`;
    write(botLines.people, `${t('People who have used it')}: ${b.people || 0}`
      + (b.newThisWeek ? ` (${b.newThisWeek} ${t('this week')})` : ''));
    write(botLines.starts, `${t('Start pressed')}: ${b.starts || 0}`
      + (b.startsToday ? ` · ${b.startsToday} ${t('today')}` : ''));
    write(botLines.buyers, `${t('Buyers')}: ${b.buyers || 0} · ${t('Orders')}: ${b.orders || 0}`
      + (b.trials ? ` · ${t('Test configs')}: ${b.trials}` : ''));
    write(botLines.money, `${t('Sold')}: ${(b.revenue || 0).toLocaleString('en-US')} ${b.currency || ''}`.trim());
    write(botLines.extra, [
      b.username ? `@${b.username}` : '',
      b.rewardsGiven ? `${t('Rewards given')}: ${b.rewardsGiven}` : '',
      b.blocked ? `${t('Blocked the bot')}: ${b.blocked}` : ''
    ].filter(Boolean).join(' · '));
    botLines.warn.className = b.adminLinked ? 'hint' : 'notice danger';
    write(botLines.warn, b.adminLinked
      ? ''
      : t('The bot cannot message you — send /start to it from the admin account once.'));

    paintXrayChip(status.xray);
  };

  await paint();
  // a hidden tab must not keep polling: it wakes the server for nothing
  const link = navigator.connection;
  const slow = link?.saveData || ['slow-2g', '2g', '3g'].includes(link?.effectiveType);
  state.timer = setInterval(() => { if (!document.hidden) paint(); }, slow ? 30000 : 8000);
}

/**
 * The header chip, from a status payload the caller already has.
 *
 * When it is down the chip becomes a button: "Xray down" on its own is the one
 * thing the panel says about the most important process on the machine, and it
 * never said why. The reason comes from the journal, so pressing it shows the
 * line that actually explains it rather than sending somebody to a terminal.
 */
function paintXrayChip(xray) {
  const chip = document.getElementById('xrayChip');
  if (!chip) return;
  const down = !xray.running;
  const cls = `chip ${down ? 'danger' : 'ok'}${down && xray.reason ? ' chip-why' : ''}`;
  if (chip.className !== cls) chip.className = cls;
  const html = tHtml(`<i></i><span>Xray ${down ? 'down' : 'up'}</span>`);
  if (chip.innerHTML !== html) chip.innerHTML = html;
  chip.title = down && xray.reason
    ? xray.reason
    : (xray.version || '').split('(')[0].trim() || t('Xray-core');

  chip.onclick = down ? () => xrayDownDialog(xray) : null;
  chip.style.cursor = down ? 'pointer' : '';
}

/** Why Xray is down, and the two things worth trying about it. */
function xrayDownDialog(xray) {
  const body = el('div', {}, [
    el('p', { class: 'muted', text: xray.reason
      ? 'Xray is not running. The server says:'
      : 'Xray is not running, and the journal does not say why. Try starting it and watch what happens.' }),
    xray.reason ? el('div', { class: 'link-box', style: 'margin-top:10px', text: xray.reason }) : null,
    el('div', { class: 'hint', style: 'margin-top:12px', text:
      'A config Xray refuses makes it stop and stay stopped on purpose, so it is usually a port already in use, a key it will not parse, or a certificate it cannot read.' })
  ]);
  modal({
    title: 'Xray is down',
    subtitle: xray.state ? `The service is ${xray.state}.` : '',
    body,
    width: 520,
    actions: [{
      label: 'Try to start it',
      kind: 'primary',
      onClick: async (close) => {
        close();
        try {
          await api.post('/xray/start');
          toast('Xray started');
        } catch (err) { toast(err.message, 'err'); }
        refreshXrayChip();
      }
    }]
  });
}

/** Re-read the Xray state for the header, after an action changed it. */
async function refreshXrayChip() {
  try { paintXrayChip((await api.get('/status')).xray); } catch (_) { /* leave the chip as it is */ }
}

const XRAY_DONE = { restart: 'Xray restarted', stop: 'Xray stopped', start: 'Xray started' };

/**
 * Restarting takes a moment and used to give no sign it was working, which
 * read as a dead button: the icon spins while it runs and the header chip is
 * re-read straight afterwards, so the result is visible without a reload.
 */
async function xrayAction(action, button) {
  const mark = button && button.querySelector('svg');
  if (button) button.disabled = true;
  if (mark) mark.classList.add('spin');
  try {
    await api.post(`/xray/${action}`);
    toast(XRAY_DONE[action] || 'Done');
  } catch (err) {
    toast(err.message, 'err');
  }
  await refreshXrayChip();
  if (mark) mark.classList.remove('spin');
  if (button) button.disabled = false;
}

/** Shared table scaffolding: header row, loading state, empty state. */
function tableShell(view, { intro, addLabel, onAdd }) {
  view.append(pageHead(intro, [
    onAdd ? el('button', { class: 'btn primary', html: `${icon('plus')} ${addLabel}`, onclick: onAdd }) : null
  ]));
  const wrap = el('div', { class: 'table-wrap', style: 'margin-bottom:16px' });
  wrap.innerHTML = '<div class="empty"><div class="skeleton" style="height:120px"></div></div>';
  view.append(wrap);
  return wrap;
}

/*
 * Phones get one card per row instead of a table you have to drag sideways.
 * The layout is CSS, but it needs every cell to carry its column name, which
 * only the header row knows.
 */
function mountTable(wrap, table) {
  /* a table's header is written as one lump of markup rather than through el(),
     so this is where its column names are translated - once for the header
     itself, and again as the label each cell carries on a phone */
  const slugs = [];
  const heads = [...table.querySelectorAll('thead th')].map((th) => {
    const source = th.textContent.trim();
    /*
     * The column's English name, punched down to a slug, is what the stylesheet
     * addresses a column by - `Used` and `مصرف‌شده` are the same column and must
     * line up the same way, so the slug is taken before the label is translated.
     */
    slugs.push(source.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
    th.dataset.col = slugs[slugs.length - 1];
    const name = t(source);
    if (name !== source) th.textContent = name;
    return name;
  });
  /*
   * Each cell carries its column's name, which is what the card layout on a
   * phone reads out beside the value. A table that fills itself in as it goes
   * adds rows after this has run, so the labelling is handed back as well as
   * done here - a row made later is labelled the same way the first ones were.
   */
  const label = (tr) => {
    [...tr.children].forEach((td, i) => {
      if (slugs[i]) td.dataset.col = slugs[i];
      if (!heads[i]) td.classList.add('cell-actions');
      else {
        td.setAttribute('data-label', heads[i]);
        /* by slug, not by label: in Persian the header reads وضعیت and the
           comparison against 'Status' never matched, so the chip dropped out of
           the card's heading and cost a whole row of its own */
        if (slugs[i] === 'status') td.classList.add('cell-status');
      }
    });
    // the row's own name heads its card; a table without one (the log) gets no heading
    const title = [...tr.children].find((td) => td.querySelector('strong'));
    if (title) title.classList.add('cell-title');
  };
  for (const tr of table.querySelectorAll('tbody tr')) label(tr);
  wrap.innerHTML = '';
  wrap.append(table);
  return label;
}

function emptyState(wrap, message) {
  wrap.innerHTML = `<div class="empty">${icon('empty', 42)}<div>${t(message)}</div></div>`;
}

/* ----------------------------- page: inbounds ---------------------------- */

/**
 * A "..." button with a drop-down of actions, the way 3x-ui presents them.
 * Items are {label, onClick, danger} or the string 'sep'.
 */
function popupMenu(items, opts = {}) {
  const wrap = el('div', { class: 'menu-wrap' });
  const panel = el('div', { class: 'popup', hidden: 'hidden' });

  for (const item of items) {
    if (item === 'sep') { panel.append(el('div', { class: 'sep' })); continue; }
    if (!item) continue;
    panel.append(el('button', {
      type: 'button',
      class: item.danger ? 'danger' : '',
      text: item.label,
      onclick: (event) => { event.stopPropagation(); close(); item.onClick(); }
    }));
  }

  const close = () => {
    panel.hidden = true;
    panel.remove();
    document.removeEventListener('click', onOutside, true);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
  };
  const onOutside = (event) => {
    if (!wrap.contains(event.target) && !panel.contains(event.target)) close();
  };
  const onKey = (event) => { if (event.key === 'Escape') close(); };

  /*
   * The menu lives on <body>, not next to its button: a row menu sits inside
   * the table's horizontal scroller, which would clip it to a sliver.
   */
  /* Re-anchor rather than close: on a phone the button often has to be
     scrolled into view, and a menu that shuts on every scroll cannot be used. */
  const place = () => {
    const box = button.getBoundingClientRect();
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const margin = 8;
    let left = box.right - width;
    let top = box.bottom + 6;
    left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
    if (top + height > window.innerHeight - margin) top = Math.max(margin, box.top - height - 6);
    panel.style.position = 'fixed';
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.insetInlineEnd = 'auto';
  };

  const open = () => {
    document.querySelectorAll('.popup').forEach((p) => p.remove());
    document.body.append(panel);
    panel.hidden = false;
    place();
    document.addEventListener('click', onOutside, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
  };

  const button = el('button', {
    class: opts.class || 'btn icon ghost',
    title: opts.title || 'More actions',
    html: opts.html || icon('more'),
    onclick: (event) => {
      event.stopPropagation();
      if (panel.isConnected && !panel.hidden) close();
      else open();
    }
  });

  wrap.append(button);
  return wrap;
}

/** Show text in a dialog the admin can copy or save. */
function textDialog(title, subtitle, text) {
  const area = el('textarea', { readonly: 'readonly', style: 'min-height:280px' }, [text]);
  const body = el('div', {}, [
    area,
    el('div', { class: 'row', style: 'margin-top:12px' }, [
      el('button', { class: 'btn', html: `${icon('copy')} Copy all`, onclick: () => copy(text) }),
      el('button', {
        class: 'btn ghost', text: 'Select all',
        onclick: () => { area.focus(); area.select(); }
      })
    ])
  ]);
  modal({ title, subtitle, body, width: 720 });
}

async function fetchText(path) {
  const res = await fetch(`${BASE}api${path}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function loadProtocols() {
  if (!state.protocols) state.protocols = await api.get('/protocols');
  return state.protocols;
}

/** Read a .json file the admin picks, and hand back the parsed contents. */
function pickJsonFile() {
  return new Promise((resolve) => {
    const picker = el('input', { type: 'file', accept: 'application/json,.json', class: 'hidden' });
    picker.addEventListener('change', async () => {
      const file = picker.files[0];
      picker.remove();
      if (!file) return resolve(null);
      try {
        resolve(JSON.parse(await file.text()));
      } catch (_) {
        toast('That file is not valid JSON', 'err');
        resolve(null);
      }
    });
    document.body.append(picker);
    picker.click();
  });
}

/**
 * Paste an inbound in, as text. The export from this panel and the one 3x-ui
 * produces are the same shape, so either can be pasted here - clients, quotas
 * and subIds included, which is what keeps everyone's subscription working.
 */
function importInboundText() {
  const area = el('textarea', {
    style: 'min-height:260px',
    placeholder: 'Paste the inbound JSON here, clients and all'
  });
  const replace = el('input', { type: 'checkbox' });
  const status = el('div', { class: 'hint', style: 'margin-top:10px' });

  const body = el('div', {}, [
    area,
    el('label', { class: 'switch', style: 'margin-top:12px' }, [
      replace, el('span', { class: 'track' }),
      el('span', { class: 'muted', text: 'Take over clients whose names already exist' })
    ]),
    status
  ]);

  const go = async (close) => {
    const text = area.value.trim();
    if (!text) return toast('Paste the inbound first', 'err');
    status.textContent = 'Importing\u2026';
    try {
      const result = await api.post('/inbounds/import', { text, replace: replace.checked });
      let note = `Imported with ${result.clients} client(s)`;
      if (result.replaced) note += `, ${result.replaced} taken over`;
      toast(note);
      if (result.movedAddress) {
        toast(`This server cannot bind ${result.movedAddress}, so it is the share address now`);
      }
      close();
      render();
    } catch (err) {
      status.textContent = err.message;
      toast(err.message, 'err');
    }
  };

  modal({
    title: 'Import an inbound',
    subtitle: 'From this panel or from 3x-ui.',
    body,
    width: 720,
    actions: [{ label: 'Import', kind: 'primary', onClick: go }]
  });

  // the clipboard is where it almost always comes from
  if (navigator.clipboard && navigator.clipboard.readText) {
    navigator.clipboard.readText()
      .then((text) => { if (!area.value && /"protocol"/.test(text)) area.value = text; })
      .catch(() => { /* the browser said no, so they will paste it themselves */ });
  }
}

async function exportInboundText(inb) {
  let result;
  try { result = await api.get(`/inbounds/${inb.id}/export`); } catch (err) { return toast(err.message, 'err'); }

  const area = el('textarea', { readonly: 'readonly', style: 'min-height:300px' }, [result.panel]);
  const note = el('div', { class: 'hint', style: 'margin-top:10px' });
  const shapes = {
    Panel: {
      text: result.panel,
      hint: 'Exactly what 3x-ui\u2019s own "Export Inbound" prints, field for field. Paste it into this panel, or keep it as your copy of the inbound.'
    },
    API: {
      text: result.api,
      hint: 'The same inbound with settings, streamSettings and sniffing encoded as strings \u2014 the shape 3x-ui\u2019s API needs when you POST an inbound to it.'
    }
  };

  const pick = segmented(
    [{ value: 'Panel', label: 'Panel format' }, { value: 'API', label: 'API format' }],
    'Panel',
    (name) => {
      area.value = shapes[name].text;
      note.textContent = shapes[name].hint;
    }
  );
  note.textContent = shapes.Panel.hint;

  modal({
    title: `Export "${inb.remark}"`,
    subtitle: `${result.clients} client(s) included, with their subIds.`,
    body: el('div', {}, [
      el('div', { class: 'row', style: 'margin-bottom:12px' }, [pick]),
      area,
      note,
      el('div', { class: 'row', style: 'margin-top:12px' }, [
        el('button', { class: 'btn', html: `${icon('copy')} Copy all`, onclick: () => copy(area.value) }),
        el('button', { class: 'btn ghost', text: 'Select all', onclick: () => { area.focus(); area.select(); } })
      ])
    ]),
    width: 760
  });
}

/**
 * Pick who sits on this inbound.
 *
 * A client can be on several inbounds at once, so ticking adds this one to
 * whatever they already had instead of taking the others away. No subId is
 * touched, so nobody loses a link either way.
 */
async function attachClients(inb) {
  /* the leader's own clients one by one, and each admin panel as a whole:
     an admin's clients are always on the inbounds picked for that admin */
  let everyone;
  let adminData;
  try {
    [everyone, adminData] = await Promise.all([
      api.get('/clients?all=1'),
      api.get('/admins').catch(() => null)
    ]);
  } catch (err) { return toast(err.message, 'err'); }
  const clients = everyone.filter((c) => !c.resellerId);
  const admins = (adminData && adminData.admins) || [];
  if (!clients.length && !admins.length) return toast('There are no clients yet');

  const boxes = new Map();
  const list = el('div', { class: 'attach-list' });
  for (const client of clients) {
    const here = (client.inboundIds || []).includes(inb.id);
    const box = el('input', { type: 'checkbox' });
    box.checked = here;
    boxes.set(client.id, box);
    // what else carries them, so taking this one off is an informed choice
    const others = (client.inbounds || []).filter((i) => i.id !== inb.id).map((i) => i.remark);
    const note = here
      ? (others.length ? `already here, also on ${others.join(', ')}` : 'already here')
      : (others.length ? `on ${others.join(', ')}` : 'not attached');
    list.append(el('label', { class: 'attach-row' }, [
      box,
      el('div', {}, [
        el('strong', { class: 'user-text', text: client.email }),
        el('div', { class: 'faint', style: 'font-size:11px', text: note })
      ])
    ]));
  }
  if (!clients.length) list.append(el('div', { class: 'faint', style: 'padding:8px 4px', text: 'No clients of your own yet.' }));

  /*
   * One row per admin panel, closed. The box puts this inbound on that admin
   * - and so on every client they have, now and later - or takes it off; the
   * row opens to show who that is.
   */
  const adminBoxes = new Map();
  const adminList = el('div', { class: 'attach-admins' });
  for (const a of admins) {
    const theirs = everyone.filter((c) => c.resellerId === a.id);
    const had = (a.inboundIds || []).includes(inb.id);
    const box = el('input', { type: 'checkbox', 'aria-label': a.name });
    box.checked = had;
    adminBoxes.set(a.id, { box, had, ids: a.inboundIds || [] });
    const names = el('div', { class: 'attach-admin-clients' }, theirs.length
      ? theirs.map((c) => el('span', { class: 'chip user-text', text: c.email }))
      : [el('span', { class: 'faint', text: 'No clients yet.' })]);
    adminList.append(foldCard(el('div', { class: 'attach-admin' }, [
      el('div', { class: 'attach-admin-head' }, [
        box,
        el('div', { class: 'attach-admin-name' }, [
          el('strong', { class: 'user-text', text: a.name }),
          el('div', { class: 'faint', style: 'font-size:11px', text: `${theirs.length} ${t('clients')} · ${t(had ? 'on this inbound' : 'not on this inbound')}` })
        ])
      ]),
      names
    ])));
  }

  const setAll = (on) => {
    for (const box of boxes.values()) box.checked = on;
    for (const entry of adminBoxes.values()) entry.box.checked = on;
  };
  const body = el('div', {}, [
    el('div', { class: 'row', style: 'margin-bottom:12px' }, [
      el('button', { class: 'btn', text: 'Select all', onclick: () => setAll(true) }),
      el('button', { class: 'btn ghost', text: 'Select none', onclick: () => setAll(false) })
    ]),
    list,
    admins.length ? el('div', { class: 'attach-section' }, [
      el('h4', { text: t('Admins\' clients') }),
      el('div', { class: 'hint', style: 'margin-bottom:8px', text: 'Ticking an admin puts this inbound on all of their clients. Tap the name to see who they are.' }),
      adminList
    ]) : null
  ]);

  modal({
    title: `Clients on "${inb.remark}"`,
    subtitle: 'Ticked clients are carried by this inbound as well as by any others they are on. Unticking takes only this one off.',
    body,
    width: 560,
    actions: [{
      label: 'Apply',
      kind: 'primary',
      onClick: async (close) => {
        const attach = [];
        const detach = [];
        for (const [id, box] of boxes) {
          const client = clients.find((c) => c.id === id);
          const here = (client.inboundIds || []).includes(inb.id);
          if (box.checked && !here) attach.push(id);
          if (!box.checked && here) detach.push(id);
        }
        const adminChanges = [];
        for (const [id, entry] of adminBoxes) {
          if (entry.box.checked === entry.had) continue;
          adminChanges.push([id, entry.box.checked
            ? [...entry.ids, inb.id]
            : entry.ids.filter((x) => x !== inb.id)]);
        }
        if (!attach.length && !detach.length && !adminChanges.length) { close(); return toast('Nothing changed'); }
        try {
          if (detach.length) await api.post(`/inbounds/${inb.id}/detach`, { clientIds: detach });
          if (attach.length) await api.post(`/inbounds/${inb.id}/attach`, { clientIds: attach });
          let moved = 0;
          for (const [id, ids] of adminChanges) {
            const saved = await api.put(`/admins/${id}`, { inboundIds: ids });
            moved += (saved && saved.moved) || 0;
          }
          toast(adminChanges.length
            ? t(`${attach.length} attached, ${detach.length} detached, ${moved} admin clients updated`)
            : `${attach.length} attached, ${detach.length} detached`);
          close();
          render();
        } catch (err) { toast(err.message, 'err'); }
      }
    }]
  });
}

async function showUrls(kind, inboundId) {
  const query = inboundId ? `?inboundId=${encodeURIComponent(inboundId)}` : '';
  try {
    const text = await fetchText(`/${kind === 'sub' ? 'sub-urls' : 'urls'}${query}`);
    if (!text.trim()) return toast('Nothing to export yet');
    textDialog(
      kind === 'sub' ? 'Subscription URLs' : 'Share links',
      kind === 'sub'
        ? 'One per client. The same links keep working after an import, as long as the domain matches.'
        : 'One per client, ready to paste into a client app.',
      text
    );
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function resetTraffic(inboundId, label) {
  confirmDialog(`Reset the traffic counters for ${label}?`, async () => {
    try {
      const result = await api.post('/inbounds/reset-traffic', inboundId ? { inboundId } : {});
      toast(`Traffic reset for ${result.count} client(s)`);
      render();
    } catch (err) { toast(err.message, 'err'); }
  });
}

/**
 * Deleting an inbound asks what should happen to the people on it. Keeping them
 * is the safe answer and stays the default: they keep their quota and their
 * subId, so a replacement inbound can adopt them and nobody's subscription link
 * breaks. Ticking the switch is the admin saying they are done with them too.
 */
function deleteInbound(inb) {
  const count = inb.clientCount || 0;

  const run = async (withClients) => {
    try {
      const result = await api.del(`/inbounds/${inb.id}${withClients ? '?withClients=1' : ''}`);
      toast(result.deleted
        ? `Inbound and ${result.deleted} client(s) deleted`
        : result.detached ? `Inbound deleted - ${result.detached} client(s) kept` : 'Inbound deleted');
      render();
    } catch (err) { toast(err.message, 'err'); }
  };

  if (!count) return confirmDialog(`Delete inbound "${inb.remark}"?`, () => run(false));

  const alsoClients = el('input', { type: 'checkbox' });
  const note = el('div', { class: 'hint', style: 'margin-top:8px' });
  const describe = () => {
    note.textContent = alsoClients.checked
      ? `The ${count} client(s) go with it. Their configs and subscription links stop working.`
      : `The ${count} client(s) are kept and become unattached, so another inbound can take them over.`;
  };
  alsoClients.addEventListener('change', describe);
  describe();

  modal({
    title: 'Please confirm',
    body: el('div', {}, [
      el('p', { class: 'muted', text: `Delete inbound "${inb.remark}"?` }),
      el('label', { class: 'switch', style: 'margin-top:12px' }, [
        alsoClients, el('span', { class: 'track' }),
        el('span', { class: 'muted', text: `Delete its ${count} client(s) as well` })
      ]),
      note
    ]),
    actions: [{
      label: 'Yes, continue',
      kind: 'danger',
      onClick: (close) => { close(); run(alsoClients.checked); }
    }]
  });
}

/**
 * The info line's switch, and what it currently says.
 *
 * It is not an inbound and must not look like one in the table - nothing
 * listens for it and nobody can edit its port - so it gets a card of its own
 * above the list. What it says is set on Settings → Config names, because
 * that is where every other name in the subscription is set.
 */
function infoRowCard() {
  const card = el('div', { class: 'card info-card' });
  const box = el('input', { type: 'checkbox' });
  const sample = el('div', { class: 'link-box', style: 'margin-top:10px' });
  const note = el('div', { class: 'hint', style: 'margin-top:8px' });

  const paint = (on) => {
    sample.style.display = on ? '' : 'none';
    note.textContent = on
      ? t('Set what it says on Settings → Config names. With this on, your configs can be named after the inbound alone.')
      : t('Off: every entry in the subscription is a config, named by the template on Settings → Config names.');
  };

  box.addEventListener('change', async () => {
    box.disabled = true;
    try {
      await api.put('/settings', { infoRow: { enable: box.checked } });
      paint(box.checked);
      toast(box.checked ? 'The info line is on' : 'The info line is off');
    } catch (err) {
      box.checked = !box.checked;
      toast(err.message, 'err');
    }
    box.disabled = false;
  });

  card.append(
    el('div', { class: 'info-head' }, [
      el('span', { class: 'info-icon', html: icon('logs', 18) }),
      el('div', { class: 'info-text' }, [
        el('strong', { text: 'Info line' }),
        el('div', { class: 'muted', text: 'An entry at the top of every subscription that is read, not connected to.' })
      ]),
      el('label', { class: 'switch', title: t('Show it') }, [box, el('span', { class: 'track' })])
    ]),
    sample,
    note
  );

  /* the settings arrive after the page is drawn, so the card fills itself in */
  (async () => {
    let s = state.settings;
    if (!s || s.infoRow === undefined) {
      try { s = await api.get('/settings'); state.settings = s; } catch (_) { return; }
    }
    box.checked = !!(s.infoRow && s.infoRow.enable);
    paint(box.checked);
    try {
      const out = await api.post('/settings/remark-preview', { template: s.infoTemplate || '' });
      sample.textContent = out.preview || '(empty)';
    } catch (_) { sample.textContent = s.infoTemplate || ''; }
  })();

  return card;
}

/**
 * The alert: a line of the admin's own words above every subscription.
 *
 * Client apps that know the `Announce` header (V2Box, Happ, v2RayTun and
 * others) show it as a highlighted line over the configs, and the page a
 * subscription link opens in a browser shows it too. It sits here with the
 * info line because both are about what a subscription carries. The switch
 * saves at once; the words are saved with their own key, so half a sentence
 * is never sent out while it is being typed.
 */
function alertCard() {
  const LIMIT = 200;
  const card = el('div', { class: 'card info-card alert-card' });
  const box = el('input', { type: 'checkbox' });
  const text = el('input', {
    type: 'text', maxlength: String(LIMIT), dir: 'auto',
    placeholder: 'For example: the server is moving on Friday night'
  });
  const count = el('span', { class: 'faint num alert-count' });
  const save = el('button', { class: 'btn primary', text: 'Save', onclick: () => saveAlert().catch(() => {}) });
  const preview = el('div', { class: 'alert-preview', dir: 'auto' });
  const body = el('div', { class: 'alert-body' }, [
    el('div', { class: 'input-row' }, [text, save]),
    el('div', { class: 'between alert-foot' }, [
      el('div', { class: 'hint', text: 'One line. Apps cut it at about 200 characters, and it reaches each person the next time their app refreshes the subscription.' }),
      count
    ]),
    preview
  ]);

  let saved = '';
  const paint = () => {
    const length = [...text.value].length;
    count.textContent = `${length}/${LIMIT}`;
    preview.textContent = text.value.trim();
    preview.hidden = !text.value.trim();
    body.hidden = !box.checked;
    save.disabled = text.value.trim() === saved;
  };

  async function saveAlert(patch) {
    const send = Object.assign({ enable: box.checked, text: text.value }, patch);
    try {
      await api.put('/settings', { subAlert: send });
      saved = send.text.replace(/\s+/g, ' ').trim();
      if (state.settings) state.settings.subAlert = { enable: send.enable, text: saved };
      toast(send.enable ? (saved ? 'The alert is on' : 'The alert is on, but it has no text yet') : 'The alert is off');
    } catch (err) {
      toast(err.message, 'err');
      throw err;
    }
    paint();
  }

  box.addEventListener('change', async () => {
    box.disabled = true;
    try { await saveAlert(); } catch (_) { box.checked = !box.checked; }
    box.disabled = false;
    paint();
    if (box.checked && !text.value) text.focus();
  });
  text.addEventListener('input', paint);
  text.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !save.disabled) { event.preventDefault(); save.click(); }
  });

  card.append(
    el('div', { class: 'info-head' }, [
      el('span', { class: 'info-icon', html: icon('bell', 18) }),
      el('div', { class: 'info-text' }, [
        el('strong', { text: 'Alert' }),
        el('div', { class: 'muted', text: 'A notice shown above every subscription, in the apps that show one and on the subscription page.' })
      ]),
      el('label', { class: 'switch', title: t('Show it') }, [box, el('span', { class: 'track' })])
    ]),
    body
  );
  paint();

  /* the settings arrive after the page is drawn, so the card fills itself in */
  (async () => {
    let s = state.settings;
    if (!s || s.subAlert === undefined) {
      try { s = await api.get('/settings'); state.settings = s; } catch (_) { return; }
    }
    const a = s.subAlert || {};
    box.checked = !!a.enable;
    saved = a.text || '';
    text.value = saved;
    paint();
  })();

  return card;
}

/** The tg:// link for one MTProto inbound, with its QR. */
function showProxyLink(inb, proxy) {
  if (!proxy || !proxy.links || !proxy.links.https) {
    return toast(proxy && !proxy.host
      ? 'The panel does not know this server\u2019s address yet, so there is no link to show'
      : 'This proxy has no link yet', 'err');
  }
  return modal({
    title: inb.remark || 'Telegram proxy',
    subtitle: `Pretends to be ${proxy.domain} · port ${proxy.port}`,
    body: el('div', { style: 'text-align:center' }, [
      proxy.qr ? el('img', { src: proxy.qr, alt: 'QR code', style: 'width:300px;max-width:100%;border-radius:12px' }) : null,
      el('div', { class: 'link-box', style: 'margin-top:12px', text: proxy.links.https }),
      el('div', { class: 'hint', style: 'margin-top:8px',
        text: 'Whoever opens it is asked to add the proxy. Changing the domain or making a new key stops this link working.' })
    ]),
    width: 420,
    actions: [{ label: 'Copy', kind: 'primary', onClick: (close) => { copy(proxy.links.https); close(); } }]
  });
}

/**
 * Why a Telegram proxy is not working, in a sentence.
 *
 * The row could say "not running" and that was the end of the conversation:
 * no log, no reason, and a switch that appeared to do nothing. This asks the
 * server, which runs mtg's own check over the written configuration and reads
 * back the last thing the daemon said, and offers to try again.
 */
async function showProxyHealth(inb) {
  const dlg = modal({
    title: inb.remark || 'Telegram proxy',
    subtitle: 'Checking…',
    body: el('div', { class: 'muted', text: 'Asking the proxy what is wrong. This takes a few seconds.' }),
    width: 480
  });
  let why;
  try {
    why = await api.get(`/mtproto/${inb.id}/why`);
  } catch (err) {
    why = { running: false, reason: err.message || 'the panel could not check', detail: '' };
  }
  dlg.close();

  const body = el('div', {}, [
    el('div', { class: why.running && !why.reason ? 'chip ok' : 'chip danger',
      text: why.running ? (why.reason ? 'Running, with a problem' : 'Running') : 'Not running' }),
    why.reason ? el('p', { style: 'margin:12px 0 0', text: why.reason }) : null,
    !why.reason && why.running
      ? el('p', { style: 'margin:12px 0 0', text: 'The proxy is up and mtg is happy with its settings. '
        + 'If clients still cannot connect, the port is most likely blocked between here and them — '
        + 'try another port, or a different disguise domain.' })
      : null,
    why.detail ? el('div', { class: 'link-box', style: 'margin-top:12px;white-space:pre-wrap;text-align:left;direction:ltr',
      text: why.detail }) : null
  ]);

  return modal({
    title: inb.remark || 'Telegram proxy',
    subtitle: `port ${inb.port}`,
    body,
    width: 480,
    actions: [
      { label: 'Edit settings', onClick: (close) => { close(); inboundForm(inb); } },
      { label: 'Start it again', kind: 'primary', onClick: async (close) => {
        try {
          await api.post(`/mtproto/${inb.id}/restart`);
          toast('Started', 'ok');
        } catch (err) {
          toast(err.message || 'It would not start', 'err');
        }
        close();
        render();
      } }
    ]
  });
}

/* two letters for each protocol, on a tile of its own colour */
const PROTOCOL_MARKS = {
  vless: 'VL', vmess: 'VM', trojan: 'TR', shadowsocks: 'SS', socks: 'S5', http: 'HT',
  'dokodemo-door': 'DD', wireguard: 'WG', mtproto: 'TG', hysteria2: 'HY', tun: 'TN'
};

async function renderInbounds(view) {
  view.append(pageHead('Each inbound is one port and one protocol that clients connect to.', [
    popupMenu([
      { label: 'Import an inbound', onClick: importInboundText },
      'sep',
      { label: 'Export all URLs', onClick: () => showUrls('links', null) },
      { label: 'Export all URLs — subscription', onClick: () => showUrls('sub', null) },
      'sep',
      { label: 'Reset traffic for all inbounds', danger: true, onClick: () => resetTraffic(null, 'every inbound') }
    ], { class: 'btn icon ghost', html: icon('menu'), title: 'Inbound actions' }),
    el('button', { class: 'btn primary', html: `${icon('plus')} New inbound`, onclick: () => inboundForm(null) })
  ]));

  const list = el('div', { class: 'ilist' });
  list.innerHTML = '<div class="list-wait"><div class="skeleton"></div><div class="skeleton"></div></div>';
  view.append(el('div', { class: 'list-panel' }, [list]));

  /*
   * The info line sits under the inbounds because that is what it looks like
   * to whoever receives it - one more entry in their server list - while not
   * being an inbound at all: nothing listens for it, it is one of the real
   * ones wearing a different name.
   */
  view.append(foldTitled(infoRowCard(), 'Info line'), foldTitled(alertCard(), 'Alert'));

  await loadProtocols();
  state.inbounds = await api.get('/inbounds');
  if (!state.inbounds.length) {
    return emptyState(list, 'No inbounds yet. Create one to start accepting connections.');
  }

  /*
   * MTProto inbounds are served by a daemon of their own rather than by Xray,
   * so whether one is actually up is a different question from whether the
   * row says Enabled - and the link to hand out lives there too. Asked for
   * once, and only when there is one.
   */
  let mt = { inbounds: [] };
  if (state.inbounds.some((i) => i.protocol === 'mtproto')) {
    mt = await api.get('/mtproto').catch(() => ({ inbounds: [] }));
  }
  const mtFor = (id) => (mt.inbounds || []).find((x) => x.id === id) || null;

  list.innerHTML = '';
  list.append(el('div', { class: 'list-head', 'aria-hidden': 'true' },
    ['Inbound', 'Clients', 'Traffic', 'Status', ''].map((name) => el('span', { text: name }))));

  for (const inb of state.inbounds) {
    const proxy = inb.protocol === 'mtproto' ? mtFor(inb.id) : null;
    const off = inb.enable === false;
    /* for a proxy the question is whether its daemon is up, which "Enabled"
       does not answer: an inbound switched on whose service died reads wrong
       every other way of putting it */
    const statusChip = proxy
      ? (off
        ? el('span', { class: 'chip', html: '<i></i>Disabled' })
        : el('span', {
          class: `chip ${proxy.running ? 'ok' : 'danger'}`,
          html: `<i></i>${proxy.running ? 'Running' : (proxy.installed ? 'Stopped' : 'Installing…')}`
        }))
      : el('span', { class: `chip ${off ? '' : 'ok'}`, html: `<i></i>${off ? 'Disabled' : 'Enabled'}` });

    const transport = proxy
      ? `FakeTLS · ${proxy.domain || '—'}`
      : `${inb.network}${inb.security && inb.security !== 'none' ? ` · ${inb.security}` : ''}`;
    const clients = proxy ? null : (inb.resellerCount
      ? `${inb.clientCount} + ${inb.resellerCount}`
      : String(inb.clientCount));

    list.append(el('div', { class: `irow ${off ? 'is-off' : ''}`, 'data-proto': inb.protocol }, [
      el('div', { class: 'i-who' }, [
        el('span', { class: 'i-badge', 'aria-hidden': 'true', text: PROTOCOL_MARKS[inb.protocol] || String(inb.protocol || '?').slice(0, 2).toUpperCase() }),
        el('div', { class: 'i-id' }, [
          el('strong', { class: 'i-name user-text', text: inb.remark, title: inb.remark }),
          el('span', { class: 'i-sub' }, [
            el('span', { class: 'i-proto', text: inb.protocol }),
            el('span', { text: transport }),
            el('span', { class: 'i-port', dir: 'ltr', text: `:${inb.port}` })
          ])
        ])
      ]),
      el('div', { class: 'i-stat' }, [statusChip]),
      el('div', { class: 'i-foot' }, [
      el('div', { class: 'i-cli', title: inb.resellerCount ? t(`${inb.resellerCount} belong to admin panels`) : '' }, clients === null
        ? [el('span', { class: 'faint', text: '—' })]
        : [el('span', { class: 'i-ic', html: icon('clients', 15) }), el('b', { class: 'num', text: clients }), el('span', { class: 'i-unit', text: 'clients' })]),
      el('div', { class: 'i-traffic' }, proxy
        ? [el('span', { class: 'faint', text: '—' })]
        : [el('span', { class: 'i-ic', html: icon('activity', 15) }), el('b', { class: 'num', text: bytes(inb.up + inb.down) })]),
      el('div', { class: 'i-act' }, [
        proxy ? iconKey('qr', 'Telegram link and QR', () => showProxyLink(inb, proxy)) : null,
        /* only when it is not up: a healthy proxy does not need explaining,
           and a row of buttons that are never pressed is a row nobody reads */
        proxy && !proxy.running && !off ? iconKey('activity', 'Why is it not running?', () => showProxyHealth(inb)) : null,
        iconKey('edit', 'Edit', () => inboundForm(inb)),
        onOffSwitch(!off, async (on, revert) => {
          try {
            const out = await api.post(`/inbounds/${inb.id}/toggle`);
            if (out && out.proxyDown) toast(`${t('The Telegram proxy did not start')}: ${out.proxyDown}`, 'err');
            else toast(on ? 'Inbound enabled' : 'Inbound disabled');
            render();
          } catch (err) {
            revert();
            toast(err.message, 'err');
          }
        }, 'Enable / disable'),
        /* a proxy has no clients to attach, no URLs to export and no traffic
           to reset - every one of those is an Xray idea */
        popupMenu(proxy ? [
          { label: 'Edit', onClick: () => inboundForm(inb) },
          { label: 'Telegram link', onClick: () => showProxyLink(inb, proxy) },
          { label: 'Check it / why is it down', onClick: () => showProxyHealth(inb) },
          'sep',
          { label: 'Delete', danger: true, onClick: () => deleteInbound(inb) }
        ] : [
          { label: 'Edit', onClick: () => inboundForm(inb) },
          { label: 'Export inbound', onClick: () => exportInboundText(inb) },
          { label: 'Export all URLs', onClick: () => showUrls('links', inb.id) },
          { label: 'Export all URLs — subscription', onClick: () => showUrls('sub', inb.id) },
          'sep',
          { label: 'Attach clients…', onClick: () => attachClients(inb) },
          { label: 'Reset traffic', onClick: () => resetTraffic(inb.id, `"${inb.remark}"`) },
          'sep',
          { label: 'Delete', danger: true, onClick: () => deleteInbound(inb) }
        ], { class: 'btn icon ghost', title: 'More actions' })
      ])])
    ]));
  }
}

/** Does this protocol have per-client accounts at all? */
function canCarryClients(protocol) {
  const list = (state.protocols && state.protocols.withClients) || null;
  if (list) return list.includes(protocol);
  // before /protocols has arrived, the one that certainly does not
  return protocol !== 'mtproto';
}

const PROTOCOL_LABELS = {
  vless: 'VLESS', vmess: 'VMess', trojan: 'Trojan', shadowsocks: 'Shadowsocks',
  socks: 'SOCKS5', http: 'HTTP', 'dokodemo-door': 'Dokodemo-door', wireguard: 'WireGuard',
  mtproto: 'MTProto (Telegram proxy)',
  freedom: 'Freedom (direct)', blackhole: 'Blackhole (block)', dns: 'DNS'
};

const SS_METHODS = [
  '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm',
  'aes-128-gcm', 'aes-256-gcm', 'chacha20-ietf-poly1305'
];

/** A tabbed dialog body: returns the wrapper plus one form grid per tab. */
/**
 * A text input with a Generate button beside it. Nothing is ever filled in
 * behind the admin's back: an empty field stays empty until this is pressed.
 */
function generatedField(value, kind, opts = {}) {
  const input = el('input', { type: 'text', value: value ?? '', placeholder: opts.placeholder || '' });
  const button = el('button', {
    class: 'btn ghost',
    type: 'button',
    text: 'Generate',
    onclick: async () => {
      button.disabled = true;
      const label = button.textContent;
      button.textContent = '...';
      try {
        const query = opts.query ? `?${opts.query()}` : '';
        const result = await api.get(`/generate/${kind}${query}`);
        input.value = result.value ?? result.privateKey ?? '';
        if (opts.onResult) opts.onResult(result);
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        button.textContent = label;
        button.disabled = false;
      }
    }
  });
  const row = el('div', { class: 'input-row' }, [input, button]);
  row.input = input;
  return row;
}

/** A text field with a labelled action button beside it. */
function actionField(value, label, onClick, opts = {}) {
  const input = opts.multiline
    ? el('textarea', { placeholder: opts.placeholder || '', style: 'min-height:90px' }, [value || ''])
    : el('input', { type: 'text', value: value ?? '', placeholder: opts.placeholder || '' });
  const button = el('button', {
    class: 'btn ghost', type: 'button', text: label,
    onclick: async () => {
      button.disabled = true;
      const original = button.textContent;
      button.textContent = '...';
      try { await onClick(input); } catch (err) { toast(err.message, 'err'); }
      button.textContent = original;
      button.disabled = false;
    }
  });
  const row = el('div', { class: 'input-row' }, [input, button]);
  row.input = input;
  return row;
}

/**
 * The bot's backup, in Settings beside the panel backup it belongs with: the
 * schedule, the time zone, "also when something changes", and "Send one now".
 * It used to be a tab of the Bot page; it loads and saves on its own, so it
 * needs nothing from that page.
 */
function botBackupSection(target) {
  const card = el('div', { class: 'card' }, [el('div', { class: 'skeleton', style: 'height:90px' })]);
  target.append(card);
  const switchFor = (obj, field, label) => {
    const box = el('input', { type: 'checkbox' });
    box.checked = !!obj[field];
    box.addEventListener('change', () => { obj[field] = box.checked; });
    return el('label', { class: 'switch' }, [box, el('span', { class: 'track' }), el('span', { class: 'muted', text: label })]);
  };
  api.get('/bot').then((data) => {
    const saveSchedule = async () => {
      try {
        await api.put('/bot', { backup: draft.backup });
        toast('Saved');
      } catch (err) { toast(err.message, 'err'); }
    };
    const draft = {};
    const backup = draft.backup = Object.assign(
      { enable: false, times: ['03:00'], tzOffset: 210 }, data.backup || {}
    );
    backup.times = Array.isArray(backup.times) && backup.times.length ? backup.times.slice() : ['03:00'];

    const timesBox = el('div', { class: 'col', style: 'gap:8px' });
    const drawTimes = () => {
      timesBox.innerHTML = '';
      backup.times.forEach((value, i) => {
        const field = el('input', { type: 'time', value, style: 'max-width:160px' });
        field.addEventListener('input', () => { backup.times[i] = field.value; });
        timesBox.append(el('div', { class: 'row', style: 'gap:8px;align-items:center' }, [
          field,
          el('button', {
            class: 'btn ghost', text: 'Remove',
            onclick: () => { backup.times.splice(i, 1); if (!backup.times.length) backup.times.push('03:00'); drawTimes(); }
          })
        ]));
      });
      timesBox.append(el('div', { class: 'row', style: 'margin-top:4px' }, [
        el('button', {
          class: 'btn', text: 'Add a time',
          // twelve is more than anybody wants and the server stops there too
          onclick: () => { if (backup.times.length < 12) { backup.times.push('03:00'); drawTimes(); } }
        })
      ]));
    };
    drawTimes();

    /*
     * The offset, not a zone name. A list of four hundred zones to scroll is
     * worse than a number, and the only thing the schedule needs is how far the
     * admin's clock is from the server's.
     */
    const zones = [
      { value: '210', label: 'Tehran (+3:30)' },
      { value: '0', label: 'UTC' },
      { value: '240', label: 'Dubai (+4:00)' },
      { value: '180', label: 'Moscow, Istanbul (+3:00)' },
      { value: '330', label: 'India (+5:30)' },
      { value: '120', label: 'Berlin, Paris in summer (+2:00)' },
      { value: '60', label: 'Berlin, Paris in winter (+1:00)' },
      { value: '-300', label: 'New York in winter (-5:00)' }
    ];
    if (!zones.some((z) => Number(z.value) === Number(backup.tzOffset))) {
      zones.unshift({ value: String(backup.tzOffset), label: `${backup.tzOffset} minutes from UTC` });
    }
    const zoneSel = selectOf(zones, String(backup.tzOffset));
    zoneSel.addEventListener('change', () => { backup.tzOffset = Number(zoneSel.value); });

    const lastLine = el('div', { class: 'hint' });
    const paintLast = (info) => {
      if (!info) return;
      if (info.lastError) {
        lastLine.className = 'hint';
        lastLine.textContent = `${t('The last one did not go through:')} ${info.lastError}`;
        return;
      }
      lastLine.className = 'hint';
      lastLine.textContent = info.lastAt
        ? `${t('Last sent')}: ${fmtDate(info.lastAt)}`
        : t('Nothing has been sent yet.');
    };
    paintLast(data.backup);

    card.replaceChildren(...[
      el('div', { class: 'between', style: 'margin-bottom:12px' }, [
        el('strong', { text: '💾 Send the panel backup to your chat' }),
        switchFor(backup, 'enable', 'On a schedule')
      ]),
      el('div', { class: 'hint', style: 'margin-bottom:14px', text: 'A backup that only exists on this server goes down with it. At each of the times below the bot sends you the whole panel as a .json file — inbounds, clients, plans, the bot’s own settings — in the chat you already have on your phone. Restore it from Settings → Backup.' }),
      data.backup && data.backup.botRunning ? null : el('div', { class: 'notice warn', style: 'margin-bottom:14px' }, [
        'The bot is not running, and the schedule only runs while it does. Start it on the Setup tab.'
      ]),
      data.backup && data.backup.chatLinked ? null : el('div', { class: 'notice warn', style: 'margin-bottom:14px' }, [
        'Nobody is linked as the admin yet, so there is nowhere to send it. Press Start in the bot from your own Telegram account first.'
      ]),
      el('div', { class: 'form-grid' }, [
        el('div', { class: 'field' }, [el('label', { text: 'Your time zone' }), zoneSel,
          el('div', { class: 'hint', text: 'The times below are read in this zone, not the server’s.' })]),
        el('div', { class: 'field' }, [el('label', { text: 'Times of day' }), timesBox])
      ]),
      /* the other way to get one: whenever anything is actually changed */
      el('div', { class: 'field full', style: 'margin-top:4px' }, [
        switchFor(backup, 'onChange', 'Also send one whenever something changes'),
        el('div', { class: 'hint', text: 'Anything an admin or a buyer does — a new client, an edited plan, a sale through the bot, a settings change. Traffic counters and people coming online do not count, or there would be a file every half minute. A burst of edits arrives as one file about a minute after you stop, and never more often than one every five minutes.' })
      ]),
      lastLine,
      el('div', { class: 'row', style: 'margin-top:12px' }, [
        el('button', { class: 'btn primary', text: 'Save', onclick: saveSchedule }),
        el('button', {
          class: 'btn', text: 'Send one now',
          onclick: async () => {
            try {
              const out = await api.post('/bot/backup/send', {});
              paintLast(out.backup);
              toast('Backup sent to your chat');
            } catch (err) { toast(err.message, 'err'); }
          }
        })
      ])
    ]);
    hydrateIcons(card);
  }).catch((err) => { card.textContent = err.message; });
}

function tabbed(names, loaders = {}) {
  const wrap = el('div');
  const bar = el('div', { class: 'tabs' });
  const panels = {};
  const tabs = [];

  names.forEach((name, index) => {
    const panel = el('div', { class: 'tab-panel form-grid' });
    if (index > 0) panel.hidden = true;
    panels[name] = panel;

    const tab = el('div', {
      class: `tab ${index === 0 ? 'active' : ''}`,
      text: name,
      onclick: () => {
        tabs.forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        for (const [key, node] of Object.entries(panels)) node.hidden = key !== name;
        revealTab(bar, tab);
        const load = loaders[name];
        if (!load) return;
        delete loaders[name];
        const waiting = el('div', { class: 'skeleton', style: 'height:70px' });
        panel.append(waiting);
        Promise.resolve().then(() => load(panel)).catch(err => {
          loaders[name] = load;
          waiting.replaceWith(el('div', { class: 'notice warn', text: err.message }));
        }).finally(() => waiting.remove());
      }
    });
    tabs.push(tab);
    bar.append(tab);
  });

  /* the strip scrolls sideways; say so only while something is still off it */
  const markOverflow = () => {
    const room = bar.scrollWidth - bar.clientWidth;
    const atEnd = Math.abs(bar.scrollLeft) >= room - 2;
    bar.classList.toggle('more-after', room > 4 && !atEnd);
  };
  bar.addEventListener('scroll', markOverflow, { passive: true });
  // after layout, when the widths are real
  requestAnimationFrame(markOverflow);
  window.addEventListener('resize', markOverflow, { passive: true });

  wrap.append(bar, ...Object.values(panels));

  /*
   * A protocol can have nothing at all on a tab - MTProto has no Xray
   * transport, no TLS of its own and nothing to sniff - and a tab that opens
   * on an empty panel reads as a page that failed to load. Hiding one moves
   * off it first if it was the one showing.
   */
  const showTab = (name, on) => {
    const index = names.indexOf(name);
    if (index < 0) return;
    tabs[index].classList.toggle('hidden', !on);
    if (!on && !panels[name].hidden) tabs[names.findIndex((n) => !tabs[names.indexOf(n)].classList.contains('hidden'))].click();
  };

  return { wrap, panels, showTab };
}

/*
 * Bring a picked tab fully into its strip, centred where the strip allows.
 *
 * Settings and the bot have more tabs than a phone is wide, and tapping one
 * that sat half off the edge left it half off the edge - picked, but reading
 * as if it had not been. Rects and scrollBy are both physical, so the same
 * sum is right whichever way the strip reads; scrollIntoView would also have
 * scrolled the page itself.
 */
function revealTab(bar, tab) {
  if (!bar || !tab || bar.scrollWidth - bar.clientWidth <= 1) return;
  const strip = bar.getBoundingClientRect();
  const box = tab.getBoundingClientRect();
  const offset = (box.left + box.width / 2) - (strip.left + strip.width / 2);
  if (Math.abs(offset) < 2) return;
  const still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  bar.scrollBy({ left: offset, behavior: still ? 'auto' : 'smooth' });
}

/** Segmented control, the way 3x-ui presents Security and certificate source. */
function segmented(options, value, onChange) {
  const box = el('div', { class: 'seg' });
  const buttons = [];
  for (const opt of options) {
    const button = el('button', {
      type: 'button',
      class: value === opt.value ? 'active' : '',
      text: opt.label,
      onclick: () => {
        buttons.forEach((b) => b.classList.remove('active'));
        button.classList.add('active');
        box.dataset.value = opt.value;
        onChange(opt.value);
      }
    });
    buttons.push(button);
    box.append(button);
  }
  box.dataset.value = value;
  return box;
}

/** Multi-select as a row of chips (ALPN, sniffing targets). */
/**
 * A list of rows you can add to and take from - headers, port maps, fallbacks,
 * the external proxies. 3x-ui has four of these and they are all the same
 * shape: a plus button, then a row of inputs per entry with a minus on the end.
 *
 * `columns` describes each input: {key, placeholder, type, width, options}.
 * The control answers `.rows()` with the current values, so the form reads it
 * the way it reads any other field.
 */
function rowList(initial, columns, opts = {}) {
  const box = el('div', { class: 'row-list' });
  const body = el('div');
  const state = (Array.isArray(initial) ? initial : []).map((r) => Object.assign({}, r));

  const draw = () => {
    body.innerHTML = '';
    state.forEach((row, index) => {
      const line = el('div', { class: 'row', style: 'gap:6px; margin-bottom:6px; align-items:center' });
      for (const col of columns) {
        const control = col.options
          ? selectOf(col.options, row[col.key] ?? col.value ?? '')
          : el('input', {
            type: col.type || 'text',
            value: row[col.key] ?? col.value ?? '',
            placeholder: col.placeholder || col.key
          });
        control.style.flex = col.width || '1';
        control.style.minWidth = '0';
        /* a select that is never touched still has a value, and it is the one
           the row should carry - otherwise the default silently saves as '' */
        if (row[col.key] === undefined || row[col.key] === '') row[col.key] = control.value;
        control.addEventListener('input', () => { row[col.key] = control.value; });
        control.addEventListener('change', () => { row[col.key] = control.value; });
        line.append(control);
      }
      line.append(el('button', {
        class: 'btn icon ghost', type: 'button', title: 'Remove', html: icon('trash'),
        onclick: () => { state.splice(index, 1); draw(); }
      }));
      body.append(line);
    });
    hydrateIcons(body);
  };

  const addBtn = el('button', {
    class: 'btn', type: 'button', html: `${icon('plus')} ${opts.addLabel || 'Add'}`,
    onclick: () => {
      const fresh = {};
      for (const col of columns) fresh[col.key] = col.value ?? '';
      state.push(fresh);
      draw();
    }
  });
  box.append(body, el('div', { class: 'row' }, [addBtn]));
  draw();
  box.rows = () => state
    .map((r) => Object.assign({}, r))
    .filter((r) => columns.some((c) => String(r[c.key] ?? '').trim() !== ''));
  return box;
}

function chipSet(options, selected) {
  const box = el('div', { class: 'chips' });
  for (const opt of options) {
    const input = el('input', { type: 'checkbox', value: opt });
    input.checked = selected.includes(opt);
    box.append(el('label', {}, [input, opt]));
  }
  box.values = () => Array.from(box.querySelectorAll('input:checked')).map((i) => i.value);
  return box;
}

function toggle(checked) {
  const input = el('input', { type: 'checkbox' });
  input.checked = !!checked;
  return el('label', { class: 'switch' }, [input, el('span', { class: 'track' })]);
}
const toggleValue = (node) => node.querySelector('input').checked;

function inboundForm(existing) {
  const v = existing || {};
  const protocols = (state.protocols && state.protocols.inbound) || ['vless'];
  const { wrap, panels, showTab } = tabbed(['Basics', 'Protocol', 'Stream', 'Security', 'Sniffing']);

  /* one helper for every labelled control, so each tab reads as a list */
  const add = (tab, label, control, opts = {}) => formField(panels[tab], label, control, opts);
  const text = (value, opts = {}) => el('input', {
    type: opts.type || 'text', value: value ?? '', placeholder: opts.placeholder || ''
  });

  /* ------------------------------- Basics ------------------------------- */
  const remark = add('Basics', 'Remark', text(v.remark || 'inbound-1'));
  const port = add('Basics', 'Port', text(v.port || Math.floor(20000 + Math.random() * 40000), { type: 'number' }), {
    hint: 'Several inbounds may share one port, 443 included. Give each of them ws, '
      + 'httpupgrade or xhttp with a path of its own, and the same security, and the '
      + 'panel sorts the traffic out by path.'
  });
  const listen = add('Basics', 'Listen IP', text(v.listen || ''), { placeholder: '0.0.0.0', hint: 'Empty listens on every address' });
  const address = add('Basics', 'Connect address', text(v.address || ''), {
    full: true, hint: 'Used in share links. Defaults to the panel domain or server IP.'
  });
  const enable = add('Basics', 'Enabled', toggle(v.enable !== false));
  const totalGB = add('Basics', 'Total traffic (GB)', text(v.totalGB || 0, { type: 'number' }), {
    hint: '0 means no limit. The whole inbound stops when it is reached.'
  });
  const expiryDays = add('Basics', 'Expires in (days)', text(
    v.expiryTime ? Math.max(0, daysLeft(v.expiryTime)) : 0,
    { type: 'number' }
  ), { hint: '0 never expires. The whole inbound stops on the day.' });

  /* ------------------------------ Protocol ------------------------------ */
  const protocol = add('Protocol', 'Protocol', selectOf(
    protocols.map((p) => ({ value: p, label: PROTOCOL_LABELS[p] || p })), v.protocol || 'vless'
  ));
  const ssMethod = add('Protocol', 'Cipher', selectOf(SS_METHODS, v.method || '2022-blake3-aes-128-gcm'));
  const ssPasswordRow = generatedField(v.password || '', 'sskey', {
    query: () => `method=${encodeURIComponent(ssMethod.value)}`,
    placeholder: 'press Generate'
  });
  add('Protocol', 'Inbound password', ssPasswordRow, {
    full: true, hint: 'Must match the cipher; Generate makes a key of the right size'
  });
  const ssPassword = ssPasswordRow.input;
  const ssNetwork = add('Protocol', 'Network', selectOf(['tcp,udp', 'tcp', 'udp'], v.ssNetwork || 'tcp,udp'));
  const ssIvCheck = add('Protocol', 'ivCheck', toggle(v.ssIvCheck), {
    hint: 'Rejects a repeated initialisation vector - replay protection for the older ciphers.'
  });
  /*
   * MTProto, which is Telegram's own protocol and not one Xray speaks.
   *
   * Two fields, because there are only two things to decide: the port, which
   * is on Basics with every other inbound's, and the domain this pretends to
   * be. The key is not a field - the domain is encoded inside it, so it is
   * made from the domain and shown rather than typed. Changing the domain
   * makes a new key and invalidates the links already handed out, which is
   * said here rather than discovered.
   */
  const mtDomain = add('Protocol', 'Pretend to be', text(v.mtDomain || 'www.cloudflare.com'), {
    hint: 'A real, busy, unblocked site. Clients announce this name in a TLS handshake that '
      + 'is not really TLS, which is what makes the proxy look like ordinary browsing.'
  });
  const mtNewSecret = add('Protocol', 'Make a new key', toggle(false), {
    hint: 'Every link already handed out stops working. Changing the domain above does this too, '
      + 'because the domain is carried inside the key.'
  });
  const mtNote = el('div', { class: 'hint' });
  add('Protocol', 'Telegram link', mtNote, { full: true });

  /*
   * And the dials that decide whether it connects at all.
   *
   * There used to be two fields here, and a proxy that would not come up gave
   * the admin nothing to try. Each of these is a real setting in mtg's own
   * configuration, named for what it does rather than what the key is called,
   * and the defaults are the ones that survive a filtered link. The three
   * that matter when it is not working are the resolver, "connect to instead"
   * and the address family; the rest are here because tuning them is the
   * difference between a proxy that lasts and one that gets found.
   */
  const mtPreferIP = add('Protocol', 'Reach Telegram over', selectOf([
    { value: 'prefer-ipv4', label: 'IPv4 first' },
    { value: 'prefer-ipv6', label: 'IPv6 first' },
    { value: 'only-ipv4', label: 'IPv4 only' },
    { value: 'only-ipv6', label: 'IPv6 only' }
  ], v.mtPreferIP || 'prefer-ipv4'), {
    hint: 'A server whose IPv6 is configured but dead fails every connection while looking fine. '
      + 'IPv4 first is the safe answer; pick only-IPv4 to rule it out completely.'
  });
  const mtDns = add('Protocol', 'DNS resolver', text(v.mtDns || 'system'), {
    full: true,
    placeholder: 'system',
    hint: 'The proxy ignores the system resolver by default and asks Cloudflare over HTTPS, which '
      + 'is blocked or answers with a lie in most places this is wanted — and it fails at startup, '
      + 'so nothing connects. "system" hands DNS back to the server. Also takes https://… , tls://… '
      + 'or a plain address.'
  });
  const mtFrontHost = add('Protocol', 'Connect to instead', text(v.mtFrontHost || ''), {
    placeholder: 'leave empty',
    hint: 'When the disguise domain cannot be resolved or reached from this server, put its IP here. '
      + 'The name is still what clients announce; only the address dialled changes.'
  });
  const mtFrontPort = add('Protocol', 'Disguise port', text(v.mtFrontPort || 443, { type: 'number' }), {
    hint: 'The port the disguise site is reached on. 443 unless it is behind something unusual.'
  });
  const mtSkew = add('Protocol', 'Clock tolerance', text(v.mtSkew || '5s'), {
    hint: 'Every connection carries a timestamp and one outside this window is refused. A server '
      + 'whose clock has drifted rejects everybody while looking perfectly healthy. Raise it if '
      + 'nothing connects and nothing is logged.'
  });
  const mtFallbackDC = add('Protocol', 'Accept any datacentre', toggle(v.mtFallbackDC !== false), {
    hint: 'Telegram sometimes asks for a datacentre the proxy has not heard of. Off, the connection '
      + 'is refused; on, it is served by another one a little more slowly.'
  });
  const mtConcurrency = add('Protocol', 'Max connections', text(v.mtConcurrency || 8192, { type: 'number' }), {
    hint: 'Connections at once before new ones are dropped.'
  });
  const mtAntiReplay = add('Protocol', 'Anti-probe cache', toggle(v.mtAntiReplay !== false), {
    hint: 'Remembers how each connection opened, so a censor replaying one is not answered. '
      + 'Worth leaving on.'
  });
  const mtBlocklist = add('Protocol', 'IP blocklist', toggle(!!v.mtBlocklist), {
    hint: 'Downloads the FireHOL list and refuses the addresses on it. Off by default: the download '
      + 'is unreachable from most servers this runs on, and the default list contains the private '
      + 'ranges, so it rejects anyone testing from the same network.'
  });
  const mtUpstream = el('textarea', {
    style: 'min-height:70px', placeholder: 'socks5://user:password@host:port'
  }, [v.mtUpstream || '']);
  add('Protocol', 'Through a SOCKS5 proxy', mtUpstream, {
    full: true,
    hint: 'For a server that cannot reach Telegram directly. One per line; with more than one the '
      + 'proxy balances between them. Empty means connect directly.'
  });
  const mtDebug = add('Protocol', 'Verbose logging', toggle(!!v.mtDebug), {
    hint: 'Turn on while working out why a proxy will not start, then off again.'
  });

  const udp = add('Protocol', 'UDP relay', toggle(v.udp !== false));
  const allowTransparent = add('Protocol', 'Allow transparent', toggle(v.allowTransparent));
  const targetAddress = add('Protocol', 'Forward to address', text(v.targetAddress || '127.0.0.1'));
  const targetPort = add('Protocol', 'Forward to port', text(v.targetPort || 0, { type: 'number' }));
  const targetNetwork = add('Protocol', 'Forwarded networks', selectOf(['tcp,udp', 'tcp', 'udp'], v.targetNetwork || 'tcp,udp'));
  const followRedirect = add('Protocol', 'Follow redirect', toggle(v.followRedirect));
  const portMap = rowList(v.portMap || [], [
    { key: 'name', placeholder: 'port', width: '1' },
    { key: 'value', placeholder: 'address:port', width: '2' }
  ], { addLabel: 'Add a mapping' });
  add('Protocol', 'Port mapping', portMap, {
    full: true, hint: 'Send one incoming port somewhere different from the address above.'
  });
  const wgPrivateKeyRow = generatedField(v.wgPrivateKey || '', 'wireguard', { placeholder: 'press Generate' });
  add('Protocol', 'WireGuard private key', wgPrivateKeyRow, { full: true });
  const wgPrivateKey = wgPrivateKeyRow.input;
  const wgMtu = add('Protocol', 'MTU', text(v.wgMtu || 1420, { type: 'number' }));
  const wgNoKernelTun = add('Protocol', 'No kernel tun', toggle(v.wgNoKernelTun), {
    hint: 'Use the userspace implementation even where the kernel one is available.'
  });

  /* fallbacks: where a connection goes when it does not look like this protocol */
  const fallbacks = rowList(v.fallbacks || [], [
    { key: 'name', placeholder: 'SNI', width: '1' },
    { key: 'alpn', placeholder: 'ALPN', width: '1' },
    { key: 'path', placeholder: 'Path', width: '1' },
    { key: 'dest', placeholder: 'Dest', width: '1' },
    { key: 'xver', placeholder: 'xVer', type: 'number', width: '0.6', value: 0 }
  ], { addLabel: 'Add a fallback' });
  add('Protocol', 'Fallbacks', fallbacks, {
    full: true, hint: 'Traffic that does not match is handed to the first fallback that fits.'
  });

  /* ------------------------------- Stream ------------------------------- */
  const network = add('Stream', 'Transmission', selectOf([
    { value: 'tcp', label: 'TCP' }, { value: 'ws', label: 'WebSocket' },
    { value: 'grpc', label: 'gRPC' }, { value: 'httpupgrade', label: 'HTTPUpgrade' },
    { value: 'xhttp', label: 'XHTTP' }, { value: 'kcp', label: 'mKCP' }
  ], v.network || 'tcp'));
  /* raw TCP: the proxy-protocol switch and the HTTP disguise */
  const tcpAcceptProxyProtocol = add('Stream', 'Proxy protocol', toggle(v.tcpAcceptProxyProtocol), {
    hint: 'Read the real client address from a PROXY-protocol header in front.'
  });
  const tcpCamouflage = add('Stream', 'HTTP camouflage', toggle(v.tcpType === 'http'), {
    hint: 'Wrap the stream in something that reads like an ordinary HTTP exchange.'
  });
  const tcpReqVersion = add('Stream', 'Request version', text((v.tcpRequest && v.tcpRequest.version) || '1.1'));
  const tcpReqMethod = add('Stream', 'Request method', text((v.tcpRequest && v.tcpRequest.method) || 'GET'));
  const tcpReqPath = add('Stream', 'Request path', text(((v.tcpRequest && v.tcpRequest.path) || ['/']).join(',')), {
    full: true, hint: 'One or more, separated by commas.'
  });
  const tcpReqHeaders = rowList((v.tcpRequest && v.tcpRequest.headers) || [], [
    { key: 'name', placeholder: 'name', width: '1' },
    { key: 'value', placeholder: 'value', width: '2' }
  ], { addLabel: 'Add a header' });
  add('Stream', 'Request headers', tcpReqHeaders, { full: true });
  const tcpResVersion = add('Stream', 'Response version', text((v.tcpResponse && v.tcpResponse.version) || '1.1'));
  const tcpResStatus = add('Stream', 'Response status', text((v.tcpResponse && v.tcpResponse.status) || '200'));
  const tcpResReason = add('Stream', 'Status text', text((v.tcpResponse && v.tcpResponse.reason) || 'OK'));
  const tcpResHeaders = rowList((v.tcpResponse && v.tcpResponse.headers) || [], [
    { key: 'name', placeholder: 'name', width: '1' },
    { key: 'value', placeholder: 'value', width: '2' }
  ], { addLabel: 'Add a header' });
  add('Stream', 'Response headers', tcpResHeaders, { full: true });

  const wsHost = add('Stream', 'Host', text(v.wsHost || ''));
  const wsPath = add('Stream', 'Path', text(v.wsPath || '/'));
  const wsAcceptProxyProtocol = add('Stream', 'Accept proxy protocol', toggle(v.wsAcceptProxyProtocol));
  const wsHeartbeatPeriod = add('Stream', 'Heartbeat period', text(v.wsHeartbeatPeriod || '', { type: 'number' }), {
    placeholder: 'off', hint: 'Seconds between pings that keep a quiet connection open.'
  });
  const wsHeaders = rowList(v.wsHeaders || [], [
    { key: 'name', placeholder: 'name', width: '1' },
    { key: 'value', placeholder: 'value', width: '2' }
  ], { addLabel: 'Add a header' });
  add('Stream', 'Headers', wsHeaders, { full: true });
  const xhttpMode = add('Stream', 'Mode', selectOf(['auto', 'packet-up', 'stream-up', 'stream-one'], v.xhttpMode || 'auto'));
  const xhttpMaxUploadSize = add('Stream', 'Max upload size (bytes)', text(v.xhttpMaxUploadSize || ''), { placeholder: 'xray default' });
  const xhttpMaxBufferedUpload = add('Stream', 'Max buffered upload', text(v.xhttpMaxBufferedUpload || '', { type: 'number' }), { placeholder: '30' });
  const xhttpMinUploadInterval = add('Stream', 'Min upload interval (ms)', text(v.xhttpMinUploadInterval || ''), { placeholder: 'e.g. 50-150' });
  const xhttpMaxHeaderBytes = add('Stream', 'Server max header bytes', text(v.xhttpMaxHeaderBytes || '', { type: 'number' }), { placeholder: 'xray default' });
  const xhttpStreamUpServerSecs = add('Stream', 'Stream-up server', text(v.xhttpStreamUpServerSecs || ''), { placeholder: 'e.g. 20-80' });
  const xhttpPaddingBytes = add('Stream', 'Padding bytes', text(v.xhttpPaddingBytes || ''), { placeholder: 'e.g. 100-1000' });
  const xhttpNoSSEHeader = add('Stream', 'No SSE header', toggle(v.xhttpNoSSEHeader));
  const grpcService = add('Stream', 'gRPC service name', text(v.grpcServiceName || 'nexv-grpc'));
  const grpcAuthority = add('Stream', 'gRPC authority', text(v.grpcAuthority || ''), { placeholder: 'optional' });
  const grpcMultiMode = add('Stream', 'Multi mode', toggle(v.grpcMultiMode));
  const kcpSeed = add('Stream', 'mKCP seed', text(v.kcpSeed || ''));
  const kcpHeader = add('Stream', 'mKCP header', selectOf(['none', 'srtp', 'utp', 'wechat-video', 'dtls', 'wireguard'], v.kcpHeader || 'none'));
  const kcpMtu = add('Stream', 'mKCP MTU', text(v.kcpMtu || '', { type: 'number' }), { placeholder: '1350' });
  const kcpTti = add('Stream', 'TTI (ms)', text(v.kcpTti || '', { type: 'number' }), { placeholder: '50' });
  const kcpUplink = add('Stream', 'Uplink (MB/s)', text(v.kcpUplink || '', { type: 'number' }), { placeholder: '5' });
  const kcpDownlink = add('Stream', 'Downlink (MB/s)', text(v.kcpDownlink || '', { type: 'number' }), { placeholder: '20' });
  const kcpCongestion = add('Stream', 'Congestion', toggle(v.kcpCongestion));
  const kcpReadBuffer = add('Stream', 'Read buffer (MB)', text(v.kcpReadBuffer || '', { type: 'number' }), { placeholder: '2' });
  const kcpWriteBuffer = add('Stream', 'Write buffer (MB)', text(v.kcpWriteBuffer || '', { type: 'number' }), { placeholder: '2' });

  /* ---- socket options: set on the listening socket, not the protocol ---- */
  const sockoptEnabled = add('Stream', 'Sockopt', toggle(v.sockoptEnabled), {
    full: true, hint: 'Low-level socket settings. Leave off unless you know you need them.'
  });
  const so = v.sockopt || {};
  const soMark = add('Stream', 'Route mark', text(so.mark || '', { type: 'number' }));
  const soKeepInterval = add('Stream', 'TCP keep-alive interval', text(so.tcpKeepAliveInterval || '', { type: 'number' }));
  const soKeepIdle = add('Stream', 'TCP keep-alive idle', text(so.tcpKeepAliveIdle || '', { type: 'number' }));
  const soMaxSeg = add('Stream', 'TCP max segment', text(so.tcpMaxSeg || '', { type: 'number' }));
  const soUserTimeout = add('Stream', 'TCP user timeout', text(so.tcpUserTimeout || '', { type: 'number' }));
  const soWindowClamp = add('Stream', 'TCP window clamp', text(so.tcpWindowClamp || '', { type: 'number' }));
  const soProxyProtocol = add('Stream', 'Sockopt proxy protocol', toggle(so.acceptProxyProtocol));
  const soFastOpen = add('Stream', 'TCP fast open', toggle(so.tcpFastOpen));
  const soMptcp = add('Stream', 'Multipath TCP', toggle(so.tcpMptcp));
  const soPenetrate = add('Stream', 'Penetrate', toggle(so.penetrate));
  const soV6Only = add('Stream', 'IPv6 only', toggle(so.V6Only));
  const soDomainStrategy = add('Stream', 'Sockopt domain strategy', selectOf(
    ['', 'AsIs', 'UseIP', 'UseIPv4', 'UseIPv6', 'ForceIP', 'ForceIPv4', 'ForceIPv6'], so.domainStrategy || ''
  ));
  const soCongestion = add('Stream', 'TCP congestion', selectOf(['', 'bbr', 'cubic', 'reno'], so.tcpcongestion || ''));
  const soTproxy = add('Stream', 'TProxy', selectOf(['off', 'redirect', 'tproxy'], so.tproxy || 'off'));
  const soDialerProxy = add('Stream', 'Dialer proxy', text(so.dialerProxy || ''), { placeholder: 'an outbound tag' });
  const soInterface = add('Stream', 'Interface name', text(so.interfaceName || ''), { placeholder: 'eth0' });

  /* ---- external proxy: where the share link should point instead ---- */
  const externalProxy = rowList(v.externalProxy || [], [
    { key: 'forceTls', options: [{ value: 'same', label: 'Same' }, { value: 'none', label: 'None' }, { value: 'tls', label: 'TLS' }], width: '1' },
    { key: 'dest', placeholder: 'host', width: '1.6' },
    { key: 'port', placeholder: 'port', type: 'number', width: '0.8', value: 443 },
    { key: 'remark', placeholder: 'remark', width: '1.2' }
  ], { addLabel: 'Add an address' });
  add('Stream', 'External proxy', externalProxy, {
    full: true,
    hint: 'Hand out links that point somewhere else - a CDN or a relay in front of this server.'
  });

  /* ------------------------------ Security ------------------------------ */
  let security = v.security || 'none';
  const securitySeg = segmented(
    [{ value: 'none', label: 'None' }, { value: 'tls', label: 'TLS' }, { value: 'reality', label: 'Reality' }],
    security,
    (value) => { security = value; sync(); }
  );
  add('Security', 'Security', securitySeg, { full: true });

  const sni = add('Security', 'SNI', text(v.sni || ''), { placeholder: 'Server Name Indication' });
  const cipherSuites = add('Security', 'Cipher suites', text(v.cipherSuites || ''), { placeholder: 'Auto' });
  const tlsMinVersion = add('Security', 'Min version', selectOf(['1.0', '1.1', '1.2', '1.3'], v.tlsMinVersion || '1.2'));
  const tlsMaxVersion = add('Security', 'Max version', selectOf(['1.0', '1.1', '1.2', '1.3'], v.tlsMaxVersion || '1.3'));
  const fingerprint = add('Security', 'uTLS', selectOf(
    ['', 'chrome', 'firefox', 'safari', 'ios', 'android', 'edge', 'random', 'randomized'], v.fingerprint || 'chrome'
  ));
  const alpn = add('Security', 'ALPN', chipSet(['h2', 'http/1.1', 'h3'], v.alpn || ['h2', 'http/1.1']), { full: true });
  const curvePreferences = add('Security', 'Curve preferences', text((v.curvePreferences || []).join(',')), {
    full: true, placeholder: 'X25519,P-256'
  });
  const rejectUnknownSni = add('Security', 'Reject unknown SNI', toggle(v.rejectUnknownSni));
  const tlsAllowInsecure = add('Security', 'Allow insecure', toggle(v.tlsAllowInsecure), {
    hint: 'Accept a certificate that does not verify. For testing only.'
  });
  const disableSystemRoot = add('Security', 'Disable system root', toggle(v.disableSystemRoot));
  const enableSessionResumption = add('Security', 'Session resumption', toggle(v.enableSessionResumption));
  const verifyPeerCertInNames = add('Security', 'Verify peer cert in names', text(v.verifyPeerCertInNames || ''), {
    full: true, placeholder: 'example.com, www.example.com'
  });

  let certSource = (v.certContent && v.keyContent) ? 'content' : 'path';
  const certSeg = segmented(
    [{ value: 'path', label: 'File path' }, { value: 'content', label: 'File content' }],
    certSource,
    (value) => { certSource = value; sync(); }
  );
  add('Security', 'Digital certificate', certSeg, { full: true });

  const certFile = add('Security', 'Certificate path', text(v.certFile || ''), {
    full: true, placeholder: '/etc/letsencrypt/live/example.com/fullchain.pem'
  });
  const keyFile = add('Security', 'Private key path', text(v.keyFile || ''), {
    full: true, placeholder: '/etc/letsencrypt/live/example.com/privkey.pem'
  });
  const setCertBtn = el('button', {
    class: 'btn', type: 'button', text: 'Set cert from panel',
    onclick: async () => {
      try {
        const settings = await api.get('/settings');
        if (!settings.certFile || !settings.keyFile) {
          return toast('The panel has no certificate yet. Run: nexv cert <domain>', 'err');
        }
        certFile.value = settings.certFile;
        keyFile.value = settings.keyFile;
        if (!sni.value && settings.domain) sni.value = settings.domain;
        toast('Filled in from the panel certificate');
      } catch (err) { toast(err.message, 'err'); }
    }
  });
  add('Security', ' ', el('div', { class: 'row' }, [setCertBtn]), { full: true });
  const certContent = add('Security', 'Certificate', el('textarea', {}, [v.certContent || '']), {
    full: true, placeholder: '-----BEGIN CERTIFICATE-----'
  });
  const keyContent = add('Security', 'Private key', el('textarea', {}, [v.keyContent || '']), { full: true });
  const ocspStapling = add('Security', 'OCSP stapling (s)', text(v.ocspStapling || 0, { type: 'number' }));
  const certOneTimeLoading = add('Security', 'One time loading', toggle(v.certOneTimeLoading));
  const certUsage = add('Security', 'Usage option', selectOf(['encipherment', 'verify', 'issue'], v.certUsage || 'encipherment'));
  const certBuildChain = add('Security', 'Build chain', toggle(v.certBuildChain), {
    hint: 'Only when the usage above is "issue".'
  });
  const masterKeyLog = add('Security', 'Master key log', text(v.masterKeyLog || ''), { full: true, placeholder: '/path/to/sslkeylog.txt' });

  const echKeysRow = actionField(v.echServerKeys || '', 'Get new ECH cert', async (input) => {
    if (!sni.value.trim()) return toast('Fill in the SNI first', 'err');
    const result = await api.get(`/generate/ech?sni=${encodeURIComponent(sni.value.trim())}`);
    input.value = result.echServerKeys || '';
    echConfig.value = result.echConfigList || '';
    toast('ECH keys generated');
  }, { multiline: true, placeholder: 'press Get new ECH cert' });
  add('Security', 'ECH key', echKeysRow, { full: true, hint: 'Server-side keys. Needs an SNI.' });
  const echKeys = echKeysRow.input;
  const echConfig = add('Security', 'ECH config', el('textarea', { style: 'min-height:90px' }, [v.echConfigList || '']), {
    full: true, hint: 'Handed to clients; filled in by the button above.'
  });
  const echForceQuery = add('Security', 'ECH force query', selectOf(['', 'none', 'half', 'full'], v.echForceQuery || ''));

  const rDest = add('Security', 'REALITY dest', text((v.reality && v.reality.dest) || 'www.cloudflare.com:443'));
  const rNames = add('Security', 'REALITY server names', text((v.reality && (v.reality.serverNames || []).join(',')) || 'www.cloudflare.com'));
  const rPrivRow = generatedField((v.reality && v.reality.privateKey) || '', 'reality', {
    placeholder: 'press Generate',
    onResult: (keys) => { rPub.value = keys.publicKey || ''; }
  });
  add('Security', 'REALITY private key', rPrivRow, { full: true, hint: 'Generate fills the public key too' });
  const rPriv = rPrivRow.input;
  const rPub = add('Security', 'REALITY public key', text((v.reality && v.reality.publicKey) || ''), { full: true });
  const rShortRow = generatedField((v.reality && (v.reality.shortIds || []).join(',')) || '', 'shortid');
  add('Security', 'REALITY short IDs', rShortRow);
  const rShort = rShortRow.input;
  const rSpiderX = add('Security', 'SpiderX', text((v.reality && v.reality.spiderX) || ''), { placeholder: '/' });
  const rShow = add('Security', 'Show', toggle(v.reality && v.reality.show), {
    hint: 'Log the REALITY handshake. Noisy; for working out why a client will not connect.'
  });
  const rXver = add('Security', 'Xver', text((v.reality && v.reality.xver) || 0, { type: 'number' }));
  const rMaxTimeDiff = add('Security', 'Max time difference (ms)', text((v.reality && v.reality.maxTimeDiff) || 0, { type: 'number' }));
  const rMinClientVer = add('Security', 'Min client version', text((v.reality && v.reality.minClientVer) || ''), { placeholder: '1.8.0' });
  const rMaxClientVer = add('Security', 'Max client version', text((v.reality && v.reality.maxClientVer) || ''), { placeholder: 'any' });
  const rMldsaSeed = add('Security', 'mldsa65 seed', text((v.reality && v.reality.mldsa65Seed) || ''), { full: true });
  const rMldsaVerify = add('Security', 'mldsa65 verify', text((v.reality && v.reality.mldsa65Verify) || ''), { full: true });

  /* ------------------------------ Sniffing ------------------------------ */
  const sniffing = add('Sniffing', 'Sniffing', toggle(v.sniffing !== false));
  const sniffDestOverride = add('Sniffing', 'Destination override',
    chipSet(['http', 'tls', 'quic', 'fakedns'], v.sniffDestOverride || ['http', 'tls', 'quic']), { full: true });
  const sniffMetadataOnly = add('Sniffing', 'Metadata only', toggle(v.sniffMetadataOnly));
  const sniffRouteOnly = add('Sniffing', 'Route only', toggle(v.sniffRouteOnly));

  /* --------------------------- field visibility -------------------------- */
  const fieldOf = (control) => control.closest('.field');
  const show = (nodes, on) => [].concat(nodes).forEach((n) => n.classList.toggle('hidden', !on));

  function sync() {
    const proto = protocol.value;
    const net = network.value;
    /* wireguard and dokodemo-door carry no xray transport of their own, and
       MTProto is not Xray's at all: its disguise is inside its own key, so
       there is no transport, no TLS and nothing to sniff on it either */
    const isMt = proto === 'mtproto';
    const hasStream = !isMt && proto !== 'wireguard' && proto !== 'dokodemo-door';

    show([fieldOf(mtDomain), fieldOf(mtNewSecret), fieldOf(mtNote),
      fieldOf(mtPreferIP), fieldOf(mtDns), fieldOf(mtFrontHost), fieldOf(mtFrontPort),
      fieldOf(mtSkew), fieldOf(mtFallbackDC), fieldOf(mtConcurrency), fieldOf(mtAntiReplay),
      fieldOf(mtBlocklist), fieldOf(mtUpstream), fieldOf(mtDebug)], isMt);
    showTab('Stream', !isMt);
    showTab('Security', !isMt);
    showTab('Sniffing', !isMt);
    /* an inbound cap and an expiry date are Xray counting bytes for a tag it
       owns; nothing counts for a daemon that is not Xray */
    show([fieldOf(totalGB), fieldOf(expiryDays)], !isMt);
    if (isMt) {
      mtNote.textContent = existing
        ? 'Saved. The link and its QR are on the inbound\u2019s row in the list.'
        : 'The link appears on this inbound\u2019s row once it is saved.';
    }

    show([fieldOf(ssMethod), fieldOf(ssPassword), fieldOf(ssNetwork), fieldOf(ssIvCheck)], proto === 'shadowsocks');
    show(fieldOf(udp), proto === 'socks');
    show(fieldOf(allowTransparent), proto === 'http');
    show([fieldOf(targetAddress), fieldOf(targetPort), fieldOf(targetNetwork),
      fieldOf(followRedirect), fieldOf(portMap)], proto === 'dokodemo-door');
    show([fieldOf(wgPrivateKey), fieldOf(wgMtu), fieldOf(wgNoKernelTun)], proto === 'wireguard');
    // fallbacks are a VLESS and Trojan idea; nothing else reads them
    show(fieldOf(fallbacks), proto === 'vless' || proto === 'trojan');

    show(fieldOf(network), hasStream);
    const rawTcp = hasStream && net === 'tcp';
    show([fieldOf(tcpAcceptProxyProtocol), fieldOf(tcpCamouflage)], rawTcp);
    const disguised = rawTcp && toggleValue(tcpCamouflage);
    show([fieldOf(tcpReqVersion), fieldOf(tcpReqMethod), fieldOf(tcpReqPath), fieldOf(tcpReqHeaders),
      fieldOf(tcpResVersion), fieldOf(tcpResStatus), fieldOf(tcpResReason), fieldOf(tcpResHeaders)], disguised);

    const webish = hasStream && ['ws', 'httpupgrade', 'xhttp'].includes(net);
    show([fieldOf(wsHost), fieldOf(wsPath), fieldOf(wsHeaders)], webish);
    show(fieldOf(wsAcceptProxyProtocol), hasStream && (net === 'ws' || net === 'httpupgrade'));
    show(fieldOf(wsHeartbeatPeriod), hasStream && net === 'ws');
    show([fieldOf(xhttpMode), fieldOf(xhttpMaxHeaderBytes),
      fieldOf(xhttpPaddingBytes), fieldOf(xhttpNoSSEHeader)], hasStream && net === 'xhttp');
    // these three only mean anything in the mode that uses them
    show([fieldOf(xhttpMaxUploadSize), fieldOf(xhttpMaxBufferedUpload), fieldOf(xhttpMinUploadInterval)],
      hasStream && net === 'xhttp' && xhttpMode.value === 'packet-up');
    show(fieldOf(xhttpStreamUpServerSecs), hasStream && net === 'xhttp' && xhttpMode.value === 'stream-up');
    show([fieldOf(grpcService), fieldOf(grpcAuthority), fieldOf(grpcMultiMode)], hasStream && net === 'grpc');
    show([fieldOf(kcpSeed), fieldOf(kcpHeader), fieldOf(kcpMtu), fieldOf(kcpTti),
      fieldOf(kcpUplink), fieldOf(kcpDownlink), fieldOf(kcpCongestion),
      fieldOf(kcpReadBuffer), fieldOf(kcpWriteBuffer)], hasStream && net === 'kcp');

    show(fieldOf(sockoptEnabled), hasStream);
    const sockopt = hasStream && toggleValue(sockoptEnabled);
    show([fieldOf(soMark), fieldOf(soKeepInterval), fieldOf(soKeepIdle), fieldOf(soMaxSeg),
      fieldOf(soUserTimeout), fieldOf(soWindowClamp), fieldOf(soProxyProtocol), fieldOf(soFastOpen),
      fieldOf(soMptcp), fieldOf(soPenetrate), fieldOf(soV6Only), fieldOf(soDomainStrategy),
      fieldOf(soCongestion), fieldOf(soTproxy), fieldOf(soDialerProxy), fieldOf(soInterface)], sockopt);
    show(fieldOf(externalProxy), hasStream);

    const tls = hasStream && security === 'tls';
    const reality = hasStream && security === 'reality';
    show(fieldOf(securitySeg), hasStream);
    show([fieldOf(sni), fieldOf(cipherSuites), fieldOf(tlsMinVersion), fieldOf(tlsMaxVersion),
      fieldOf(fingerprint), fieldOf(alpn), fieldOf(curvePreferences), fieldOf(rejectUnknownSni),
      fieldOf(tlsAllowInsecure), fieldOf(disableSystemRoot), fieldOf(enableSessionResumption),
      fieldOf(verifyPeerCertInNames),
      fieldOf(certSeg), fieldOf(ocspStapling), fieldOf(certOneTimeLoading), fieldOf(certUsage),
      fieldOf(masterKeyLog), fieldOf(echKeys), fieldOf(echConfig), fieldOf(echForceQuery),
      setCertBtn.closest('.field')], tls);
    show([fieldOf(certFile), fieldOf(keyFile)], tls && certSource === 'path');
    show([fieldOf(certContent), fieldOf(keyContent)], tls && certSource === 'content');
    show(fieldOf(certBuildChain), tls && certUsage.value === 'issue');
    show([fieldOf(rDest), fieldOf(rNames), fieldOf(rPriv), fieldOf(rPub), fieldOf(rShort),
      fieldOf(rSpiderX), fieldOf(rShow), fieldOf(rXver), fieldOf(rMaxTimeDiff),
      fieldOf(rMinClientVer), fieldOf(rMaxClientVer), fieldOf(rMldsaSeed), fieldOf(rMldsaVerify)], reality);

    // REALITY only works over raw TCP or gRPC/xhttp; keep the pairing sane
    if (reality && (net === 'ws' || net === 'httpupgrade')) {
      security = 'none';
      securitySeg.querySelectorAll('button').forEach((b, i) => b.classList.toggle('active', i === 0));
      toast('REALITY cannot be combined with WebSocket', 'err');
      sync();
    }
  }
  /* anything that opens or closes a group of fields redraws the form */
  [protocol, network, xhttpMode, certUsage].forEach((c) => c.addEventListener('change', sync));
  [tcpCamouflage, sockoptEnabled].forEach((c) => c.addEventListener('click', () => setTimeout(sync, 0)));
  sync();

  modal({
    title: existing ? 'Edit inbound' : 'Add inbound',
    subtitle: 'Saving writes the Xray config and restarts the service.',
    body: wrap,
    width: 720,
    actions: [{
      label: existing ? 'Save changes' : 'Create',
      kind: 'primary',
      onClick: async (close) => {
        const payload = {
          remark: remark.value,
          port: Number(port.value),
          listen: listen.value.trim(),
          address: address.value,
          enable: toggleValue(enable),
          protocol: protocol.value,
          /* the key is made from the domain on the server, never sent from
             here - a secret that arrived from a form is one nobody checked */
          mtDomain: mtDomain.value.trim(),
          mtNewSecret: toggleValue(mtNewSecret),
          mtPreferIP: mtPreferIP.value,
          mtDns: mtDns.value.trim(),
          mtFrontHost: mtFrontHost.value.trim(),
          mtFrontPort: Number(mtFrontPort.value) || 443,
          mtSkew: mtSkew.value.trim(),
          mtFallbackDC: toggleValue(mtFallbackDC),
          mtConcurrency: Number(mtConcurrency.value) || 8192,
          mtAntiReplay: toggleValue(mtAntiReplay),
          mtBlocklist: toggleValue(mtBlocklist),
          mtUpstream: mtUpstream.value.trim(),
          mtDebug: toggleValue(mtDebug),
          method: ssMethod.value,
          password: ssPassword.value,
          udp: toggleValue(udp),
          targetAddress: targetAddress.value,
          targetPort: Number(targetPort.value),
          targetNetwork: targetNetwork.value,
          followRedirect: toggleValue(followRedirect),
          wgPrivateKey: wgPrivateKey.value.trim(),
          wgMtu: Number(wgMtu.value),
          network: network.value,
          wsHost: wsHost.value,
          wsPath: wsPath.value,
          xhttpMode: xhttpMode.value,
          xhttpMaxUploadSize: xhttpMaxUploadSize.value,
          xhttpMaxBufferedUpload: xhttpMaxBufferedUpload.value,
          xhttpMinUploadInterval: xhttpMinUploadInterval.value,
          xhttpMaxHeaderBytes: xhttpMaxHeaderBytes.value,
          grpcServiceName: grpcService.value,
          grpcAuthority: grpcAuthority.value.trim(),
          grpcMultiMode: toggleValue(grpcMultiMode),
          kcpSeed: kcpSeed.value,
          kcpHeader: kcpHeader.value,
          kcpMtu: Number(kcpMtu.value) || 0,
          kcpTti: Number(kcpTti.value) || 0,
          kcpUplink: Number(kcpUplink.value) || 0,
          kcpDownlink: Number(kcpDownlink.value) || 0,
          kcpCongestion: toggleValue(kcpCongestion),
          kcpReadBuffer: Number(kcpReadBuffer.value) || 0,
          kcpWriteBuffer: Number(kcpWriteBuffer.value) || 0,

          totalGB: Number(totalGB.value) || 0,
          expiryDays: Math.max(0, Number(expiryDays.value) || 0),

          tcpAcceptProxyProtocol: toggleValue(tcpAcceptProxyProtocol),
          tcpType: toggleValue(tcpCamouflage) ? 'http' : 'none',
          tcpRequest: {
            version: tcpReqVersion.value.trim() || '1.1',
            method: tcpReqMethod.value.trim() || 'GET',
            path: tcpReqPath.value.split(',').map((x) => x.trim()).filter(Boolean),
            headers: tcpReqHeaders.rows()
          },
          tcpResponse: {
            version: tcpResVersion.value.trim() || '1.1',
            status: tcpResStatus.value.trim() || '200',
            reason: tcpResReason.value.trim() || 'OK',
            headers: tcpResHeaders.rows()
          },

          wsAcceptProxyProtocol: toggleValue(wsAcceptProxyProtocol),
          wsHeartbeatPeriod: Number(wsHeartbeatPeriod.value) || 0,
          wsHeaders: wsHeaders.rows(),
          xhttpStreamUpServerSecs: xhttpStreamUpServerSecs.value.trim(),
          xhttpPaddingBytes: xhttpPaddingBytes.value.trim(),
          xhttpNoSSEHeader: toggleValue(xhttpNoSSEHeader),

          sockoptEnabled: toggleValue(sockoptEnabled),
          sockopt: {
            mark: Number(soMark.value) || 0,
            tcpKeepAliveInterval: Number(soKeepInterval.value) || 0,
            tcpKeepAliveIdle: Number(soKeepIdle.value) || 0,
            tcpMaxSeg: Number(soMaxSeg.value) || 0,
            tcpUserTimeout: Number(soUserTimeout.value) || 0,
            tcpWindowClamp: Number(soWindowClamp.value) || 0,
            acceptProxyProtocol: toggleValue(soProxyProtocol),
            tcpFastOpen: toggleValue(soFastOpen),
            tcpMptcp: toggleValue(soMptcp),
            penetrate: toggleValue(soPenetrate),
            V6Only: toggleValue(soV6Only),
            domainStrategy: soDomainStrategy.value,
            tcpcongestion: soCongestion.value,
            tproxy: soTproxy.value,
            dialerProxy: soDialerProxy.value.trim(),
            interfaceName: soInterface.value.trim()
          },
          externalProxy: externalProxy.rows().map((r) => Object.assign({}, r, { port: Number(r.port) || 443 })),

          ssNetwork: ssNetwork.value,
          ssIvCheck: toggleValue(ssIvCheck),
          allowTransparent: toggleValue(allowTransparent),
          portMap: portMap.rows(),
          wgNoKernelTun: toggleValue(wgNoKernelTun),
          fallbacks: fallbacks.rows().map((f) => Object.assign({}, f, { xver: Number(f.xver) || 0 })),

          security,
          sni: sni.value,
          cipherSuites: cipherSuites.value,
          tlsMinVersion: tlsMinVersion.value,
          tlsMaxVersion: tlsMaxVersion.value,
          fingerprint: fingerprint.value,
          alpn: alpn.values(),
          curvePreferences: curvePreferences.value,
          rejectUnknownSni: toggleValue(rejectUnknownSni),
          tlsAllowInsecure: toggleValue(tlsAllowInsecure),
          disableSystemRoot: toggleValue(disableSystemRoot),
          enableSessionResumption: toggleValue(enableSessionResumption),
          verifyPeerCertInNames: verifyPeerCertInNames.value.trim(),
          certBuildChain: toggleValue(certBuildChain),
          echForceQuery: echForceQuery.value,
          certFile: certSource === 'path' ? certFile.value : '',
          keyFile: certSource === 'path' ? keyFile.value : '',
          certContent: certSource === 'content' ? certContent.value : '',
          keyContent: certSource === 'content' ? keyContent.value : '',
          ocspStapling: Number(ocspStapling.value),
          certOneTimeLoading: toggleValue(certOneTimeLoading),
          certUsage: certUsage.value,
          masterKeyLog: masterKeyLog.value,
          echServerKeys: echKeys.value.trim(),
          echConfigList: echConfig.value.trim(),
          sniffing: toggleValue(sniffing),
          sniffDestOverride: sniffDestOverride.values(),
          sniffMetadataOnly: toggleValue(sniffMetadataOnly),
          sniffRouteOnly: toggleValue(sniffRouteOnly),
          reality: {
            dest: rDest.value,
            serverNames: rNames.value.split(',').map((x) => x.trim()).filter(Boolean),
            privateKey: rPriv.value,
            publicKey: rPub.value,
            shortIds: rShort.value.split(',').map((x) => x.trim()).filter(Boolean),
            spiderX: rSpiderX.value.trim(),
            show: toggleValue(rShow),
            xver: Number(rXver.value) || 0,
            maxTimeDiff: Number(rMaxTimeDiff.value) || 0,
            minClientVer: rMinClientVer.value.trim(),
            maxClientVer: rMaxClientVer.value.trim(),
            mldsa65Seed: rMldsaSeed.value.trim(),
            mldsa65Verify: rMldsaVerify.value.trim()
          }
        };
        if (payload.protocol === 'shadowsocks' && v.protocol !== 'shadowsocks' &&
            (payload.network !== 'tcp' || payload.security !== 'none' || payload.tcpType !== 'none')) {
          if (!window.confirm('Standard Shadowsocks links require plain transport. Switch to TCP without TLS, REALITY or HTTP camouflage? Shadowsocks encryption stays enabled. Clients must refresh their subscription.')) return;
          Object.assign(payload, { network: 'tcp', security: 'none', tcpType: 'none' });
        }
        try {
          const saved = existing
            ? await api.put(`/inbounds/${existing.id}`, payload)
            : await api.post('/inbounds', payload);
          close();
          /* a port the firewall would not open is worth saying out loud: the
             inbound reads Enabled either way and nothing could reach it */
          if (saved && saved.firewall) toast(`Inbound saved, but ${saved.firewall}`, 'err');
          else toast('Inbound saved');
          render();
        } catch (err) {
          toast(err.message, 'err');
        }
      }
    }]
  });
}

/**
 * What to ask before deleting a client.
 *
 * On a reseller's panel the unused quota comes back, and how much is the thing
 * they actually want to know before pressing yes - it is the difference between
 * deleting a dead config and throwing money away.
 */
function deleteClientAsk(c) {
  const plain = `Delete client "${c.email}"?`;
  if (!isReseller() || !c.cost) return plain;
  const total = Number(c.totalGB) || 0;
  if (total <= 0) return plain;
  const leftGB = Math.max(0, total - ((c.up || 0) + (c.down || 0)) / 1024 ** 3);
  const back = Math.min(c.cost, Math.round(c.cost * (leftGB / total)));
  if (back <= 0) return `Delete client "${c.email}"? Its quota is spent, so nothing comes back.`;
  return `Delete client "${c.email}"? ${leftGB.toFixed(1)} GB of it was never used, so ${back.toLocaleString()} goes back to your balance.`;
}

/* ------------------------------ page: clients ---------------------------- */

/** Sold with the clock unwound, and not yet used. */
const waitingToStart = (c) => !!c.startAfterFirstUse && !c.expiryTime && (c.expiryDays || 0) > 0;

/*
 * One word for where a client stands, for the chip at the end of its row. Only
 * one can be shown, so the order decides: a client the admin switched off reads
 * as Disabled even when its time also ran out.
 */
/**
 * A client is running out.
 *
 * Not a state of its own - it is still working, and treating it as a problem
 * would put it in the same box as one that has stopped. It is a warning, and
 * the point of it is that somebody can be told before the config dies rather
 * than after. The thresholds come from Settings; zero turns each one off.
 */
function endingSoon(c) {
  if (c.enable === false || c.expired || c.depleted) return false;
  const s = state.settings || {};
  const days = Number(s.expireWarnDays) || 0;
  const gb = Number(s.trafficWarnGB) || 0;

  if (days > 0 && c.expiryTime) {
    const left = Math.ceil((c.expiryTime - serverNow()) / 86400000);
    if (left >= 0 && left <= days) return true;
  }
  if (gb > 0 && Number(c.totalGB) > 0) {
    const leftGB = c.totalGB - ((c.up || 0) + (c.down || 0)) / 1024 ** 3;
    if (leftGB >= 0 && leftGB <= gb) return true;
  }
  return false;
}

function clientState(c) {
  if (c.enable === false) return 'disabled';
  if (c.expired) return 'expired';
  if (c.depleted) return 'depleted';
  if (c.overIps) return 'overIps';
  if (endingSoon(c)) return 'soon';
  return 'active';
}

/*
 * The boxes across the top of the list, each also the filter for what it counts.
 * They deliberately overlap - a client switched off after its time ran out is
 * both disabled and expired - so that the box, the filter and the bulk delete
 * of the same name always cover exactly the same people.
 */
const CLIENT_STATES = [
  { id: 'all', label: 'Total', tone: '', match: () => true },
  { id: 'active', label: 'Active', tone: 'ok', match: (c) => clientState(c) === 'active' },
  { id: 'soon', label: 'Running out', tone: 'warn', match: (c) => clientState(c) === 'soon' },
  { id: 'disabled', label: 'Disabled', tone: 'off', match: (c) => c.enable === false },
  { id: 'expired', label: 'Expired', tone: 'bad', match: (c) => !!c.expired },
  { id: 'depleted', label: 'Out of quota', tone: 'bad', match: (c) => !!c.depleted },
  { id: 'overIps', label: 'Too many IPs', tone: 'bad', match: (c) => !!c.overIps }
];

/** What each bulk action sweeps up, matching the server's own scopes. */
const PURGE_SCOPES = {
  expired: { one: 'expired client', many: 'expired clients', match: (c) => c.expired },
  depleted: { one: 'client out of quota', many: 'clients out of quota', match: (c) => c.depleted },
  finished: {
    one: 'expired or out-of-quota client', many: 'expired and out-of-quota clients',
    match: (c) => c.expired || c.depleted
  },
  disabled: { one: 'disabled client', many: 'disabled clients', match: (c) => c.enable === false },
  all: { one: 'client', many: 'clients', match: () => true }
};

/** The chip at the end of a row, one per state clientState can return. */
const CLIENT_CHIPS = {
  disabled: { class: 'chip', label: 'Disabled' },
  expired: { class: 'chip danger', label: 'Expired' },
  depleted: { class: 'chip danger', label: 'Out of quota' },
  overIps: { class: 'chip warn', label: 'Too many IPs' },
  soon: { class: 'chip warn', label: 'Running out' },
  active: { class: 'chip ok', label: 'Active' }
};

/**
 * One cell naming every inbound this client is on.
 *
 * A client can be carried by several at once, so the cell is a list and not a
 * name: one line each, the first being the primary - the inbound a single
 * pasted link points at. An inbound that is switched off is said to be, since
 * that is the difference between "you have three ways in" and "you have two".
 */
function inboundCell(c) {
  const mine = c.inbounds || (c.inboundRemark ? [{ remark: c.inboundRemark, protocol: c.protocol, enable: true }] : []);
  if (!mine.length) return el('span', { class: 'faint', text: 'not attached' });
  return el('div', { class: 'cell-stack' }, mine.map((inb, i) => el('div', {
    class: i ? 'faint sub' : '',
    title: `${inb.protocol || ''}${inb.port ? `:${inb.port}` : ''}`,
    text: inb.enable === false ? `${inb.remark} (off)` : inb.remark
  })));
}

/**
 * Delete everyone a scope matches, after saying out loud how many that is and
 * naming a few of them - "delete all clients" is not a button anybody should be
 * able to press without seeing whose configs are about to stop working.
 */
function purgeClients(scope) {
  const spec = PURGE_SCOPES[scope];
  const doomed = (state.clients || []).filter(spec.match);
  if (!doomed.length) return toast(`No ${spec.many} to delete`);
  const label = doomed.length === 1 ? spec.one : spec.many;

  const names = doomed.map((c) => c.email);
  const shown = names.slice(0, 6).join(', ') + (names.length > 6 ? `, and ${names.length - 6} more` : '');

  modal({
    title: 'Please confirm',
    body: el('div', {}, [
      el('p', { class: 'muted', text: `Delete ${doomed.length} ${label}?` }),
      el('div', { class: 'hint', style: 'margin-top:8px', text: shown }),
      el('div', { class: 'hint', style: 'margin-top:8px', text: 'Their configs and subscription links stop working at once. This cannot be undone.' })
    ]),
    actions: [{
      label: `Delete ${doomed.length}`,
      kind: 'danger',
      onClick: async (close) => {
        close();
        try {
          const result = await api.post('/clients/purge', { scope });
          toast(result.deleted
            ? (result.refunded
              ? `Deleted ${result.deleted} client(s) — ${result.refunded.toLocaleString()} returned`
              : `Deleted ${result.deleted} client(s)`)
            : 'Nothing matched');
          render();
        } catch (err) { toast(err.message, 'err'); }
      }
    }]
  });
}

/*
 * The heading every list page opens with: one line saying what the page is
 * for, and the keys that act on the whole list beside it.
 */
function pageHead(intro, actions) {
  return el('div', { class: 'page-head' }, [
    el('div', { class: 'page-intro', text: intro }),
    el('div', { class: 'page-actions' }, actions)
  ]);
}

/* the first letter of a name, for the round badge in front of it - the first
   letter a reader would say, so a leading digit or symbol is skipped */
function initialOf(name) {
  const chars = [...String(name || '').trim()];
  const letter = chars.find((ch) => /\p{L}/u.test(ch)) || chars[0] || '?';
  return letter.toLocaleUpperCase();
}

/** A round icon key, the shape every row action takes. */
function iconKey(name, title, onClick, extra = '') {
  return el('button', { class: `btn icon ghost ${extra}`.trim(), type: 'button', title, html: icon(name), onclick: onClick });
}

/**
 * The client list.
 *
 * One row per client, built as a row rather than a table so the same element
 * can be two things: on a phone a card, read top to bottom - who, how much is
 * left, when it ends, whether it is on right now - and on a wide screen a
 * line in a table whose columns are drawn by the stylesheet. The width of the
 * list decides which, not the width of the window, so a desktop with the
 * sidebar open and a tablet both get whichever actually fits.
 */
async function renderClients(view) {
  view.append(pageHead('Clients of each inbound, with their quota and expiry.', [
    isReseller() ? null : popupMenu([
      { label: 'Delete expired clients', danger: true, onClick: () => purgeClients('expired') },
      { label: 'Delete clients out of quota', danger: true, onClick: () => purgeClients('depleted') },
      { label: 'Delete expired and out of quota', danger: true, onClick: () => purgeClients('finished') },
      { label: 'Delete disabled clients', danger: true, onClick: () => purgeClients('disabled') },
      'sep',
      { label: 'Delete every client', danger: true, onClick: () => purgeClients('all') }
    ], { class: 'btn icon ghost', html: icon('menu'), title: 'Client actions' }),
    el('button', { class: 'btn primary', html: `${icon('plus')} New client`, onclick: () => clientForm(null) })
  ]));

  const stats = el('div', { class: 'stat-strip' });
  const search = el('input', {
    type: 'search', class: 'search-input', placeholder: 'Search clients by name…',
    autocomplete: 'off', spellcheck: 'false'
  });
  const tools = el('div', { class: 'list-tools', hidden: 'hidden' }, [
    el('div', { class: 'search-box' }, [el('span', { class: 'search-icon', html: icon('search', 16) }), search]),
    stats
  ]);
  view.append(tools);

  const list = el('div', { class: 'clist' });
  const panel = el('div', { class: 'list-panel' }, [list]);
  list.innerHTML = '<div class="list-wait"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>';
  view.append(panel);

  await loadProtocols();
  /* a reseller reads the inbound list too now: it comes back as the ones the
     leader gave them and nothing else, and it is what lets them put a client
     on two of their inbounds instead of being stuck with one */
  /*
   * The leader is sent everyone on the server and splits it here: their own
   * clients make the list as before, and each admin panel's clients go in a
   * closed group of their own under it, opened by tapping the admin's name.
   */
  const [inbounds, everyone, me, adminData] = await Promise.all([
    api.get('/inbounds').catch(() => []),
    api.get(isReseller() ? '/clients' : '/clients?all=1'),
    isReseller() ? api.get('/me').catch(() => null) : Promise.resolve(null),
    isReseller() ? Promise.resolve(null) : api.get('/admins').catch(() => null)
  ]);
  const clients = isReseller() ? everyone : everyone.filter((c) => !c.resellerId);
  const adminClients = isReseller() ? [] : everyone.filter((c) => c.resellerId);
  state.inbounds = inbounds;
  state.clients = clients;
  if (me) state.me = me;
  if (adminData) state.admins = adminData;
  const adminNames = new Map(((adminData && adminData.admins) || []).map((a) => [a.id, a.name]));

  if (!isReseller() && !inbounds.length) return emptyState(list, 'Create an inbound first, then add clients to it.');
  if (!clients.length && !adminClients.length) {
    tools.hidden = true;
    return emptyState(list, isReseller() ? 'No clients yet. Make your first one.' : 'No clients yet.');
  }

  /* the summary boxes, which double as the filters */
  let picked = CLIENT_STATES.some((s) => s.id === state.clientFilter) ? state.clientFilter : 'all';
  const buttons = new Map();
  for (const spec of CLIENT_STATES) {
    const count = clients.filter(spec.match).length;
    if (spec.id !== 'all' && !count) continue;   // no empty boxes to read past
    const button = el('button', {
      type: 'button', class: `stat ${spec.tone}`,
      title: spec.id === 'all' ? 'Show everyone' : `Show only the ${spec.label.toLowerCase()} ones`,
      onclick: () => { picked = picked === spec.id ? 'all' : spec.id; state.clientFilter = picked; applyFilter(); }
    }, [
      el('span', { class: 'stat-num', text: String(count) }),
      el('span', { class: 'stat-label', text: spec.label })
    ]);
    buttons.set(spec.id, button);
    stats.append(button);
  }
  tools.hidden = false;

  const withLinks = (state.protocols && state.protocols.withLinks) || [];
  list.innerHTML = '';
  list.append(el('div', { class: 'list-head', 'aria-hidden': 'true' },
    ['Client', 'Inbounds', 'Now', 'Usage', 'Expires', 'Status', ''].map((name) => el('span', { text: name }))));

  /* how the row reads at a glance: the badge, the chip and the bar all say it */
  const paintState = (row, c, chipNode) => {
    const st = clientState(c);
    const chip = CLIENT_CHIPS[st];
    row.className = `crow s-${st}`;
    chipNode.className = chip.class;
    chipNode.innerHTML = `<i></i>${t(chip.label)}`;
  };

  const makeRow = (c) => {
    const used = (c.up || 0) + (c.down || 0);
    const quota = (c.totalGB || 0) * 1024 ** 3;
    const percent = quota ? (used / quota) * 100 : 0;
    const left = daysLeft(c.expiryTime);
    const shareable = (withLinks.includes(c.protocol) && !!c.link) || c.inbounds?.some(i => i.managedPeer || i.link);
    const statusChip = el('span');

    /* where it lives: the first inbound by name, and how many more there are */
    const mine = c.inbounds || (c.inboundRemark ? [{ remark: c.inboundRemark, protocol: c.protocol, enable: true }] : []);
    const where = mine.length
      ? [mine[0].enable === false ? `${mine[0].remark} (${t('off')})` : mine[0].remark,
        mine.length > 1 ? el('b', { class: 'c-more', text: `+${mine.length - 1}` }) : null]
      : [el('span', { class: 'faint', text: 'not attached' })];

    /* when it ends, said two ways: the date, and what that date means */
    let ends;
    let meaning = null;
    let tone = '';
    if (waitingToStart(c)) {
      ends = t('Not started');
      meaning = `${c.expiryDays} ${t('days on first use')}`;
    } else if (!c.expiryTime) {
      ends = t('Never');
    } else {
      ends = fmtDay(c.expiryTime);
      meaning = left > 0 ? `${left} days left` : 'past due';
      tone = left <= 0 ? 'bad-text' : (clientState(c) === 'soon' && left <= ((state.settings || {}).expireWarnDays || 0) ? 'warn-text' : '');
    }

    const row = el('div', {}, [
      el('div', { class: 'c-who' }, [
        el('span', { class: 'c-av', 'aria-hidden': 'true', text: initialOf(c.email) }),
        el('div', { class: 'c-id' }, [
          el('strong', { class: 'c-name user-text', text: c.email, title: c.email }),
          el('span', { class: 'c-sub' }, [el('span', { class: 'c-proto', text: c.protocol }), el('span', { class: 'c-where' }, where)])
        ])
      ]),
      el('div', { class: 'c-inb' }, [inboundCell(c)]),
      el('div', { class: 'c-use' }, [
        el('div', { class: 'c-use-text' }, [
          el('b', { class: 'num', text: bytes(used) }),
          /* the quota is its own left-to-right piece, so a Persian line reads
             «۱۲٫۴ GB از 50 GB» and never «GB 50 از» */
          el('span', { class: 'c-of' }, quota
            ? [t('of'), ' ', el('span', { class: 'num', text: quotaText(c.totalGB) })]
            : [t('no limit')])
        ]),
        el('div', {
          class: `bar ${quota ? '' : 'open'} ${percent > 90 ? 'danger' : percent > 70 ? 'warn' : ''}`,
          html: `<i style="width:${quota ? Math.max(2, Math.min(100, percent)) : 100}%"></i>`
        })
      ]),
      el('div', { class: `c-exp ${meaning ? 'has-left' : ''}`, title: c.expiryTime ? fmtDate(c.expiryTime) : '' }, [
        el('span', { class: 'c-date', text: ends }),
        meaning ? el('span', { class: `c-left ${tone}`, text: meaning }) : null
      ]),
      el('div', { class: 'c-stat' }, [statusChip]),
      /* on a card the line saying whether it is on right now and the keys
         share the foot of it; in the table each is a column of its own */
      el('div', { class: 'c-foot' }, [liveNow(c), el('div', { class: 'c-act' }, [
        shareable ? iconKey('qr', 'QR code and links', () => showClientLink(c)) : null,
        /* the subscription, not the raw config: it survives the config being
           changed, carries the quota and expiry back to the app, and is the one
           link worth giving anybody */
        mine.every(i => i.protocol === 'wireguard') ? null : iconKey('copy', 'Copy the subscription link', () => copy(c.subLink || c.link)),
        /* addresses yes, sites no: which apps somebody opened is the leader's
           to see, not the reseller's */
        isReseller() ? null : iconKey('activity', 'Where its traffic goes', () => showClientActivity(c), 'wide-only'),
        iconKey('edit', 'Edit', () => clientForm(c)),
        onOffSwitch(c.enable !== false, async (on, revert) => {
          try {
            await api.post(`/clients/${c.id}/toggle`);
            toast(on ? `${c.email} is on` : `${c.email} is off`);
            c.enable = on;
            paintState(row, c, statusChip);
            row.dataset.buckets = CLIENT_STATES.filter((spec) => spec.match(c)).map((spec) => spec.id).join(' ');
          } catch (err) {
            revert();
            toast(err.message, 'err');
          }
        }),
        popupMenu([
          isReseller() ? null : { label: 'Where its traffic goes', onClick: () => showClientActivity(c) },
          { label: 'Connected addresses', onClick: () => showClientActivity(c, 'Addresses') },
          shareable ? { label: 'QR code and links', onClick: () => showClientLink(c) } : null,
          'sep',
          {
            label: 'Delete', danger: true,
            onClick: () => confirmDialog(deleteClientAsk(c), async () => {
              try {
                const gone = await api.del(`/clients/${c.id}`);
                toast(gone && gone.refunded
                  ? `Client deleted — ${gone.refunded.toLocaleString()} back`
                  : 'Client deleted');
                render();
              } catch (err) { toast(err.message, 'err'); }
            })
          }
        ], { class: 'btn icon ghost', title: 'More actions' })
      ])])
    ]);
    paintState(row, c, statusChip);
    row.dataset.name = c.email.toLowerCase();
    row.dataset.buckets = CLIENT_STATES.filter((spec) => spec.match(c)).map((spec) => spec.id).join(' ');
    return row;
  };

  /*
   * Filtering hides rows rather than rebuilding the list: a rebuild on every
   * keystroke would cost a round of link building per client and throw away
   * the scroll position while the admin is still typing.
   */
  const nothing = el('div', { class: 'list-empty', hidden: 'hidden', text: 'No client matches that.' });

  const matches = (row, needle) => row.dataset.buckets.split(' ').includes(picked)
    && (!needle || row.dataset.name.includes(needle));

  function applyFilter() {
    const needle = search.value.trim().toLowerCase();
    let shown = 0;
    for (const row of list.querySelectorAll('.crow[data-name]')) {
      const ok = matches(row, needle);
      // only touching the rows that actually change: setting `hidden` to what
      // it already is still makes the browser work out the whole list again
      if (row.hidden === ok) row.hidden = !ok;
      if (ok) shown++;
    }
    nothing.hidden = shown > 0;
    for (const [id, button] of buttons) button.classList.toggle('on', id === picked);
  }

  /*
   * The rows are built a chunk at a time rather than all at once.
   *
   * Five hundred clients is twenty-odd thousand nodes, and building them in
   * one go left the page blank for about three seconds on a phone - the panel
   * looked frozen, because it was. The first chunk goes up straight away and
   * the rest arrive over the following frames, so the list is readable
   * immediately and the browser is free to answer a tap in between.
   */
  const FIRST = 30;    // enough to fill a screen, and no more
  const CHUNK = 120;   // then in blocks, with a frame between for anything waiting
  let cursor = 0;
  const buildChunk = () => {
    if (!list.isConnected && cursor) return;   // the page was left half-built
    const needle = search.value.trim().toLowerCase();
    const frag = document.createDocumentFragment();
    const limit = Math.min(clients.length, cursor + (cursor === 0 ? FIRST : CHUNK));
    for (; cursor < limit; cursor++) {
      const row = makeRow(clients[cursor]);
      // decided as it is made, so the first paint is already filtered
      if (!matches(row, needle)) row.hidden = true;
      frag.append(row);
    }
    list.insertBefore(frag, nothing.parentNode === list ? nothing : null);
    if (cursor < clients.length) requestAnimationFrame(buildChunk);
    else applyFilter();   // the counts under the boxes, once everyone is in
  };

  // a keystroke must not run the whole list on every letter
  let typing = null;
  search.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(applyFilter, 120);
  });
  list.append(nothing);
  if (clients.length) buildChunk();
  else list.prepend(el('div', { class: 'list-empty', text: 'No clients of your own yet.' }));
  hydrateIcons(list);
  applyFilter();

  /*
   * The admin panels' clients, one closed group per admin.
   *
   * Closed, because they are somebody else's customers and a long list of
   * them would bury the leader's own; one tap on the admin's name opens that
   * panel's clients with the same rows and keys as above. The rows are only
   * built the first time a group is opened.
   */
  if (adminClients.length) {
    const byAdmin = new Map();
    for (const c of adminClients) {
      if (!byAdmin.has(c.resellerId)) byAdmin.set(c.resellerId, []);
      byAdmin.get(c.resellerId).push(c);
    }
    const groups = el('div', { class: 'admin-groups' }, [
      el('h3', { class: 'admin-groups-title', text: t('Admins\' clients') })
    ]);
    for (const [id, theirs] of byAdmin) {
      const name = adminNames.get(id) || t('Deleted admin');
      const inner = el('div', { class: 'clist' });
      const head = el('div', { class: 'admin-group-head' }, [
        el('span', { class: 'c-av', 'aria-hidden': 'true', text: initialOf(name) }),
        el('strong', { class: 'user-text', text: name }),
        el('span', { class: 'chip', text: `${theirs.length} ${t('clients')}` })
      ]);
      const card = foldCard(el('section', { class: 'card admin-group' }, [
        head, el('div', { class: 'list-panel' }, [inner])
      ]));
      /* foldCard's own handlers run first and have already opened it */
      let built = false;
      const build = () => {
        if (built || !card.classList.contains('open')) return;
        built = true;
        const frag = document.createDocumentFragment();
        for (const c of theirs) frag.append(makeRow(c));
        inner.append(frag);
        hydrateIcons(inner);
      };
      head.addEventListener('click', build);
      head.addEventListener('keydown', build);
      groups.append(card);
    }
    view.append(groups);
  }
}

/**
 * Whether a client is on right now, and since when it has not been.
 *
 * The green dot 3x-ui shows, plus what it is actually doing: a client counts
 * as live while it is moving traffic or has opened a connection in the last
 * minute. Off, the same place says when it was last seen - "3 hours ago" is
 * what anybody wants from this at a glance; the exact moment is the tooltip.
 * The addresses it connects from sit behind the dot, and open the list.
 */
function liveNow(client) {
  const speed = (client.speed && (client.speed.up + client.speed.down)) || 0;
  const on = !!client.online;
  const said = on
    ? (speed ? `${bytes(speed)}/s` : 'idle')
    : (client.lastSeen ? ago(client.lastSeen) : 'never used');
  return el('div', {
    class: `c-live ${on ? 'on' : ''}`,
    title: client.lastSeen ? `${t('Last seen')}: ${fmtDate(client.lastSeen)}` : ''
  }, [
    el('span', { class: `live-dot ${on ? 'on' : ''}` }),
    el('span', { class: `live-rate ${on && speed ? 'num' : ''}`, text: said }),
    client.ipCount
      ? el('button', {
        class: `live-ips ${client.overIps ? 'over' : ''}`, type: 'button', dir: 'ltr',
        title: client.limitIp ? `${client.limitIp} allowed at once` : 'no limit set',
        text: client.limitIp
          ? `${client.ipCount}/${client.limitIp} IP`
          : `${client.ipCount} IP`,
        onclick: () => showClientActivity(client, 'Addresses')
      })
      : null
  ]);
}

/**
 * What one client has been up to: the addresses it connects from, and where
 * its traffic has been going.
 *
 * The Sites tab counts connections, not bytes, and says so plainly. Xray's
 * access log records that a connection to a host was accepted and never how
 * much passed through it, so no honest panel can put a gigabyte figure next to
 * a hostname - and a figure guessed from connection counts would be worse than
 * none, since one video stream is a single connection carrying gigabytes while
 * a page of adverts is two hundred carrying nothing.
 */
function showClientActivity(client, startOn) {
  const { wrap, panels } = tabbed(isReseller() ? ['Addresses'] : ['Sites', 'Addresses']);
  for (const panel of Object.values(panels)) panel.className = 'tab-panel';

  /* ---- Addresses ---- */
  const limit = Number(client.limitIp || 0);
  const list = el('div', { class: 'attach-list' });
  /*
   * Each address counts up while the dialog is open. The span is worked out
   * from the timestamps rather than stored as a number, so it stays right
   * however long the box is left sitting there, and the ticker only redraws
   * the one line that changes.
   */
  /* redrawn once a second while the dialog is up, and stopped when it closes */
  const tickers = [];
  for (const entry of (client.ips || [])) {
    const first = entry.first || entry.at || 0;
    /* not `.num`: that class holds a figure left-to-right so a size never reads
       backwards, and this is not a figure - in Persian it is "۵ دقیقه ۲۷ ثانیه",
       words and all, which the same rule then reversed */
    const span = el('span', { class: 'ip-span' });
    const under = el('div', { class: 'faint ip-sub' });
    const hosts = entry.hosts || [];

    const paint = () => {
      const quiet = Date.now() - (entry.at || 0);
      /* the log is only read every ten seconds, so the newest line for an
         address can legitimately be that old before anything is wrong */
      const live = quiet < 20000;
      /*
       * While it is in use the span runs to now, which is what somebody
       * watching expects to see climbing. Once it has gone quiet it stops at
       * the last line Xray wrote for it: counting on would be claiming a
       * connection that is not there any more.
       */
      span.textContent = t(exactSpan((live ? Date.now() : (entry.at || 0)) - first));
      under.textContent = [
        entry.hits ? t(entry.hits === 1 ? 'one connection' : `${entry.hits.toLocaleString()} connections`) : '',
        live ? t('in use now') : t(`nothing for ${exactSpan(quiet)}`),
        t(`since ${fmtTime(first)}`)
      ].filter(Boolean).join(' · ');
    };
    paint();
    tickers.push(paint);

    /*
     * Whether this address is being served or refused.
     *
     * The limit no longer disables the account - the devices that were here
     * first keep their seats and the extra ones are sent to the blackhole -
     * so "blocked" is a fact about this one address, and the admin needs to
     * see which one it is rather than a count that says somebody somewhere
     * is over.
     */
    const state = entry.exempt
      ? el('span', { class: 'chip', title: t('On the IP limit allowlist, so it never counts'), text: t('allowlisted') })
      : entry.blocked
        ? el('span', { class: 'chip danger', title: t('Over the limit, so this device is refused'), text: t('blocked') })
        : limit
          ? el('span', { class: 'chip ok', text: t('has a seat') })
          : null;

    list.append(el('div', { class: `attach-row ip-row ${entry.blocked ? 'is-blocked' : ''}` }, [
      el('div', { class: 'ip-main' }, [
        el('div', { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' }, [
          el('strong', { class: 'mono', text: entry.ip }),
          state,
          /*
           * And the way to free a seat by hand.
           *
           * An address holds its seat until that device really stops, which
           * is right for a customer who closed the app and wrong for one who
           * changed phone and is now locked out of their own subscription.
           * Removing it opens the seat immediately.
           */
          el('button', {
            class: 'btn icon ghost', title: t('Remove this address'), html: icon('trash'),
            onclick: async (event) => {
              try {
                await api.del(`/clients/${client.id}/ips/${encodeURIComponent(entry.ip)}`);
                toast(`${t('Removed')} ${entry.ip}`, 'ok');
                event.target.closest('.modal-backdrop').remove();
                render();
              } catch (err) { toast(err.message, 'err'); }
            }
          })
        ]),
        /* where this address actually went. The newest name first, because
           that is what it is doing right now rather than what it did most */
        hosts.length
          ? el('div', { class: 'ip-hosts' }, [
            el('span', { class: 'chip', text: hosts[0].host }),
            hosts.length > 1
              ? el('span', {
                class: 'faint ip-more',
                title: hosts.slice(1).map((h) => `${h.host} (${h.hits})`).join('\n'),
                text: `+${hosts.length - 1} more`
              })
              : null
          ])
          : el('div', { class: 'faint ip-hosts', text: 'No name recorded — sniffing is off on this inbound.' })
      ]),
      el('div', { class: 'ip-time' }, [
        el('div', { class: 'faint ip-label', text: 'connected for' }),
        span,
        under
      ])
    ]));
  }
  if (!(client.ips || []).length) list.append(el('div', { class: 'hint', text: 'No connection in the last five minutes.' }));

  panels.Addresses.append(
    el('div', { class: 'muted', style: 'margin-bottom:10px', text: limit
      ? `${t('Allowed at once')}: ${limit}. ${t('Seen in the last five minutes')}: ${(client.ips || []).length}.`
        + (client.overIps
          ? ` ${t('The ones marked blocked are being refused; the rest keep working.')}`
          : '')
      : `${t('Seen in the last five minutes')}: ${(client.ips || []).length}. ${t('No IP limit is set on this client.')}` }),
    list,
    el('div', { class: 'hint', style: 'margin-top:10px', text: limit
      ? 'Seats go to the addresses seen earliest, so the device that was connected first keeps working '
        + 'and the one opened afterwards is refused. Addresses are read from Xray’s access log and '
        + 'forgotten after five minutes of silence, so a seat frees itself when a device really stops — '
        + 'or at once if you remove it here.'
      : 'Addresses are read from Xray’s access log and forgotten after five minutes of silence.' }),
    el('div', { class: 'row', style: 'margin-top:12px' }, [
      el('button', {
        class: 'btn', text: 'Forget these addresses',
        onclick: async (event) => {
          try {
            const result = await api.post(`/clients/${client.id}/forget-ips`, {});
            toast(`Forgot ${result.cleared} address(es)`);
            event.target.closest('.modal-backdrop').remove();
            render();
          } catch (err) { toast(err.message, 'err'); }
        }
      })
    ])
  );

  /* ---- Sites ---- */
  const sites = el('div');
  if (panels.Sites) {
    sites.innerHTML = '<div class="empty"><div class="skeleton" style="height:120px"></div></div>';
    panels.Sites.append(sites);
  }

  const dialog = modal({
    title: `What ${client.email} is doing`,
    body: wrap,
    width: 660,
    actions: false
  });
  if (tickers.length) {
    const tick = setInterval(() => {
      // the dialog has been closed; there is nothing left to draw on
      if (!dialog.box.isConnected) return clearInterval(tick);
      for (const paint of tickers) paint();
    }, 1000);
  }
  if (startOn === 'Addresses' && panels.Sites) wrap.querySelector('.tab:nth-child(2)').click();

  if (panels.Sites) drawSites(client, sites);
}

/** Fill the Sites tab once the server answers. */
async function drawSites(client, into) {
  let data;
  try {
    data = await api.get(`/clients/${client.id}/sites`);
  } catch (err) {
    into.innerHTML = '';
    into.append(el('div', { class: 'hint', text: err.message }));
    return;
  }

  into.innerHTML = '';
  if (!data.hits) {
    into.append(
      el('div', { class: 'empty', html: `${icon('empty', 42)}<div>Nothing recorded yet.</div>` }),
      el('div', { class: 'hint', text: data.sniffing
        ? 'Destinations appear here as soon as this client connects to something.'
        : 'Sniffing is off on this client’s inbound, so Xray only ever learns the address it dialled — turn it on in the inbound’s Sniffing tab to see names here.' })
    );
    return;
  }

  const used = bytes(data.used || 0);
  into.append(el('div', { class: 'muted', style: 'margin-bottom:12px' }, [
    `${used} used in total, across ${data.hits.toLocaleString()} connections to ${(data.apps || []).length} apps and sites`,
    data.since ? el('div', { class: 'faint', style: 'font-size:11.5px', text: `since ${fmtDate(data.since)}` }) : null
  ]));

  /* the kinds, as one bar plus a legend */
  const bar = el('div', { class: 'kind-bar' });
  const legend = el('div', { class: 'kind-legend' });
  data.kinds.forEach((group, i) => {
    const tone = `k${i % 8}`;
    bar.append(el('i', { class: tone, style: `width:${group.share}%`, title: `${group.label}: ${group.share.toFixed(1)}%` }));
    legend.append(el('div', { class: 'kind-item' }, [
      el('span', { class: `kind-dot ${tone}` }),
      el('span', { text: group.label }),
      el('span', { class: 'faint', text: `${group.share.toFixed(share1(group.share))}%` })
    ]));
  });
  into.append(bar, legend);

  /*
   * Apps first, hostnames behind them. Forty googlevideo.com machines are one
   * thing to the person reading this, and that thing is YouTube; the raw hosts
   * are still a click away for anything the table does not recognise.
   */
  const wrap = el('div', { class: 'table-wrap', style: 'margin-top:14px' });
  const table = el('table');
  table.innerHTML = '<thead><tr><th>App or site</th><th>Kind</th><th>Connections</th><th>Share</th></tr></thead>';
  const tbody = el('tbody');
  for (const app of (data.apps || [])) {
    tbody.append(el('tr', {}, [
      el('td', {}, [
        el('strong', { class: app.known ? '' : 'mono', style: app.known ? '' : 'font-size:12px', text: app.app }),
        app.hosts > 1 ? el('div', { class: 'faint', style: 'font-size:11px', text: `${app.hosts} hosts` }) : null
      ]),
      el('td', { class: 'muted', text: app.kindLabel }),
      el('td', { class: 'num', text: app.hits.toLocaleString() }),
      el('td', { class: 'muted num', text: `${app.share.toFixed(share1(app.share))}%` })
    ]));
  }
  table.append(tbody);
  mountTable(wrap, table);
  into.append(wrap);

  /* the hostnames themselves, for when the app name is not enough */
  const hosts = el('div', { class: 'table-wrap', hidden: 'hidden', style: 'margin-top:10px' });
  const hostTable = el('table');
  hostTable.innerHTML = '<thead><tr><th>Host</th><th>App</th><th>Connections</th><th>Share</th></tr></thead>';
  const hostBody = el('tbody');
  for (const site of data.sites) {
    hostBody.append(el('tr', {}, [
      el('td', {}, [el('strong', { class: 'mono', style: 'font-size:12px', text: site.host })]),
      el('td', { class: 'muted', text: site.app || '—' }),
      el('td', { class: 'num', text: site.hits.toLocaleString() }),
      el('td', { class: 'muted num', text: `${site.share.toFixed(share1(site.share))}%` })
    ]));
  }
  hostTable.append(hostBody);
  mountTable(hosts, hostTable);

  const toggle = el('button', {
    class: 'btn ghost', type: 'button', style: 'margin-top:10px',
    text: `Show all ${data.hostCount} hostnames`,
    onclick: () => {
      hosts.hidden = !hosts.hidden;
      toggle.textContent = hosts.hidden ? `Show all ${data.hostCount} hostnames` : 'Hide hostnames';
    }
  });
  into.append(toggle, hosts);

  into.append(
    el('div', { class: 'hint', style: 'margin-top:12px', text: 'These are connection counts, not traffic. Xray records which host a connection went to but never how many bytes went through it, so there is no per-site figure to show — one video stream is a single connection carrying gigabytes, while a page of adverts is two hundred carrying almost nothing.' }),
    /* append() writes a null out as the word "null", so the missing line is an
       empty text node rather than nothing at all */
    data.sniffing ? '' : el('div', { class: 'hint', style: 'margin-top:6px', text: 'Sniffing is off on this inbound, so some destinations are addresses rather than names.' }),
    el('div', { class: 'row', style: 'margin-top:12px' }, [
      el('button', {
        class: 'btn', text: 'Clear this history',
        onclick: async () => {
          try {
            const result = await api.post(`/clients/${client.id}/forget-sites`, {});
            toast(`Cleared ${result.cleared} host(s)`);
            drawSites(client, into);
          } catch (err) { toast(err.message, 'err'); }
        }
      })
    ])
  );
}

/* a share under ten is worth a decimal; above it the decimal is noise */
const share1 = (value) => (value < 10 ? 1 : 0);

/**
 * The header's light/dark switch, reused wherever something is simply on or
 * off. It flips as soon as it is pressed and rolls back if the server refuses,
 * so it never shows a state the panel is not actually in.
 */
function onOffSwitch(on, apply, title) {
  const node = el('button', {
    class: `mini-switch ${on ? 'on' : ''}`, type: 'button', role: 'switch',
    title: title || 'On / off',
    'aria-checked': on ? 'true' : 'false',
    html: '<span class="mini-knob"></span>'
  });
  let state = on;
  const paint = () => {
    node.classList.toggle('on', state);
    node.setAttribute('aria-checked', state ? 'true' : 'false');
  };
  node.addEventListener('click', async () => {
    state = !state;
    paint();
    node.disabled = true;
    await apply(state, () => { state = !state; paint(); });
    node.disabled = false;
  });
  return node;
}

/**
 * The share dialog: one code, and a switch over it saying what the code is.
 *
 * Both links deserve a QR and the box only ever drew one of them. Which one
 * you want depends on the app in front of you - some take a config, some take
 * a subscription, and the subscription is the one worth giving anybody who
 * will still be a customer next month, because it survives the config being
 * changed. So both are fetched, the switch picks between them, and the code,
 * the text under it and the copy button all follow the switch together.
 */
async function showClientLink(client) {
  /*
   * One code per way in. A client on several inbounds has a config on each and
   * they are genuinely different configs, so the switch grows an entry per
   * inbound instead of showing the first one and calling it "the" config. The
   * subscription stays the first entry, because it is the one that carries all
   * of them at once.
   */
  const mine = (client.inbounds || []).filter((i) => i.link || i.managedPeer);
  const wanted = mine.length ? mine : [null];
  const peerOnly = wanted.every(i => i?.managedPeer);
  const [sub, subQr, ...codes] = await Promise.all([
    peerOnly ? null : api.get(`/clients/${client.id}/sub-url`),
    peerOnly ? null : api.get(`/clients/${client.id}/qrcode?sub=1`),
    ...wanted.map((inb) => api.get(`/clients/${client.id}/qrcode${inb ? `?inboundId=${encodeURIComponent(inb.id)}` : ''}`))
  ]);

  const views = peerOnly ? {} : {
    sub: {
      dataUrl: subQr.dataUrl,
      text: sub.url,
      copy: 'Copy subscription link',
      note: 'Updates by itself when you change the config, and carries the quota and expiry back to the app.'
    }
  };
  const tabs = peerOnly ? [] : [{ value: 'sub', label: 'Subscription' }];
  wanted.forEach((inb, i) => {
    const key = `config:${i}`;
    views[key] = {
      wireguard: !!inb?.managedPeer,
      dataUrl: codes[i].dataUrl,
      text: codes[i].content,
      copy: 'Copy config link',
      note: 'One config, exactly as it is now. An app given this will not follow later changes.'
    };
    tabs.push({ value: key, label: inb?.managedPeer ? (inb.remark || 'WireGuard') : wanted.length > 1 ? (inb.remark || `Config ${i + 1}`) : 'Config link' });
  });

  const image = el('img', { alt: 'QR code' });
  const text = el('div', { class: 'link-box' });
  const note = el('div', { class: 'hint', style: 'text-align:center' });
  const copyBtn = el('button', { class: 'btn primary' });
  let current = tabs[0].value;
  const download = el('a', { class: 'btn', download: 'nexv.conf', text: 'WireGuard .conf' });

  const show = (which) => {
    current = which;
    const view = views[which];
    image.src = view.dataUrl;
    text.textContent = view.text;
    download.style.display = view.wireguard ? '' : 'none';
    if (view.wireguard) download.href = 'data:text/plain;charset=utf-8,' + encodeURIComponent(view.text);
    else download.removeAttribute('href');
    note.textContent = view.wireguard ? 'WireGuard · QR / .conf · IPv4' : t(view.note);
    copyBtn.innerHTML = `${icon('copy')}<span>${t(view.wireguard ? 'Copy' : view.copy)}</span>`;
  };

  const body = el('div', { class: 'qr-box' }, [
    segmented(tabs, current, show),
    image,
    note,
    text,
    el('div', { class: 'row' }, [copyBtn, download])
  ]);
  copyBtn.addEventListener('click', () => copy(views[current].text));
  show(current);

  modal({
    title: `Config for ${client.email}`,
    subtitle: 'Scan the code or copy the link into your client app.',
    body,
    width: 440
  });
}

function clientForm(existing) {
  const v = existing || {};
  const form = el('div', { class: 'form-grid' });

  const email = formField(form, 'Client name', el('input', { value: v.email || '', placeholder: 'user-01' }));

  /*
   * As many inbounds as you like, not one. Every ticked inbound carries this
   * client, and the subscription hands the app a config for each of them - so
   * two inbounds is two ways in for the same person, and if one stops working
   * the other still does. The first ticked one leads: it is what a single
   * pasted link points at.
   */
  const already = Array.isArray(v.inboundIds) && v.inboundIds.length
    ? v.inboundIds
    : (v.inboundId ? [v.inboundId] : []);
  const inboundPick = el('div', { class: 'chips' });
  /* a Telegram proxy has no client list - it is one secret on one port, and
     everybody who has the link uses the same one - so it is not something a
     client can be put on, and offering it here would be offering nothing */
  const attachable = state.inbounds.filter((i) => canCarryClients(i.protocol));
  for (const inb of attachable) {
    const box = el('input', { type: 'checkbox', value: inb.id });
    /*
     * A new client starts on every inbound there is, and the admin unticks
     * what they do not want. The other way round - one ticked, the rest not -
     * meant the common case took as many taps as there were inbounds, and a
     * client quietly ended up with a single way in, so the day that inbound
     * was blocked they had none.
     */
    box.checked = existing ? already.includes(inb.id) : inb.enable !== false;
    inboundPick.append(el('label', { title: `${inb.protocol}:${inb.port}` },
      [box, `${inb.remark} · ${inb.protocol}:${inb.port}`]));
  }
  const pickedIds = () => Array.from(inboundPick.querySelectorAll('input:checked')).map((i) => i.value);
  /*
   * Only the leader sees this. A reseller's clients go on every inbound the
   * leader picked for that panel, and follow it when the leader changes it,
   * so there is nothing here for a reseller to choose.
   */
  /* an admin panel's client, opened by the leader: its inbounds are the ones
     picked for that admin, so the form says so instead of offering a choice
     that the next change to the admin would undo */
  const adminOwned = !isReseller() && !!(existing && v.resellerId);
  if (adminOwned) {
    const owner = ((state.admins && state.admins.admins) || []).find((a) => a.id === v.resellerId);
    formField(form, 'Inbounds', el('div', { class: 'hint', text: t('This client belongs to an admin panel; it is on the inbounds picked for that admin. Change them on the Admins page.') + (owner ? ` (${owner.name})` : '') }), { full: true });
  } else if (!isReseller()) {
    formField(form, 'Inbounds', attachable.length ? inboundPick : el('div', { class: 'hint', text: 'No inbounds that take clients yet.' }),
      { full: true, hint: 'Tick every inbound this client should be able to connect through. The subscription carries one config per inbound.' });
  }

  const uuidRow = generatedField(v.uuid || '', 'uuid', { placeholder: 'generated when you save' });
  const passwordRow = generatedField(v.password || '', 'password', { placeholder: 'generated when you save' });
  /* keys are made for them - a reseller has no reason to see or set one */
  if (!isReseller()) {
    formField(form, 'UUID', uuidRow, { full: true });
    formField(form, 'Password / key', passwordRow,
      { full: true, hint: 'Used by Trojan, Shadowsocks, SOCKS and HTTP inbounds' });
  }
  const uuid = uuidRow.input;
  const password = passwordRow.input;

  /* what this will cost, worked out as the quota is typed */
  const priceNote = el('div', { class: 'hint' });

  /* a new client arrives with its key and password already made: pressing
     Generate twice for every account is a chore, and the fields were never
     going to be filled in by hand anyway */
  if (!existing && !isReseller()) {
    api.get('/generate/uuid').then((r) => { if (!uuid.value) uuid.value = r.value; }).catch(() => {});
    api.get('/generate/password').then((r) => { if (!password.value) password.value = r.value; }).catch(() => {});
  }

  /* the leader may always sell an unlimited client; a reseller may do so only
     when Enable unlimited is turned on for their panel */
  const canUnlimited = !isReseller() || !!(state.me && state.me.reseller && state.me.reseller.allowUnlimited);
  const totalGB = formField(form, 'Quota (GB)', el('input', {
    type: 'number',
    min: canUnlimited ? '0' : '1',
    value: existing ? (v.totalGB ?? 0) : (isReseller() ? (canUnlimited ? '' : 10) : 0),
    placeholder: canUnlimited ? '0 (unlimited)' : ''
  }), {
    hint: isReseller()
      ? (canUnlimited
        ? 'What this client may use in total. Leave empty or 0 for unlimited.'
        : 'What this client may use in total. It is what you are charged for, and it cannot be unlimited.')
      : 'How much traffic this client may use in total. 0 means unlimited.'
  });

  if (isReseller()) {
    const rate = ((state.me && state.me.reseller) || {}).pricePerGB || 0;
    const balance = ((state.me && state.me.reseller) || {}).balance || 0;
    const was = Number(v.totalGB) || 0;
    const freePanel = !!((state.me && state.me.reseller) || {}).unlimitedBalance;
    const price = () => {
      const gb = Number(totalGB.value) || 0;
      if (freePanel) {
        priceNote.className = 'hint';
        priceNote.textContent = t('Unlimited balance — this client costs you nothing.');
        return;
      }
      if (canUnlimited && gb <= 0) {
        priceNote.className = 'hint';
        priceNote.textContent = t('Unlimited client — no balance charge.');
        return;
      }
      const chargeable = existing ? Math.max(0, gb - was) : gb;
      const cost = chargeable * rate;
      priceNote.className = cost > balance ? 'hint bad-text' : 'hint';
      priceNote.textContent = t(cost > balance
        ? `That costs ${cost.toLocaleString()} and your balance is ${balance.toLocaleString()}.`
        : `Costs ${cost.toLocaleString()} of your ${balance.toLocaleString()}.`);
    };
    totalGB.addEventListener('input', price);
    price();
    totalGB.closest('.field').append(priceNote);
    // nothing was paid for it, so there is nothing to promise back
    if (!freePanel) {
      totalGB.closest('.field').append(el('div', {
        class: 'hint',
        text: 'Whatever is left unused comes back to your balance if you delete this client.'
      }));
    }
  }

  const days = el('input', {
    type: 'number', min: '0',
    value: v.expiryTime ? Math.max(0, daysLeft(v.expiryTime)) : (v.expiryDays || 30)
  });
  formField(form, 'Valid for (days)', days, { hint: '0 means no expiry' });

  /*
   * Sold today, installed on Friday. Somebody who buys a month and does not
   * get round to adding the link for four days has paid for four days of
   * nothing, so the clock can be left unwound until the config is first used.
   */
  const startOnUse = el('input', { type: 'checkbox' });
  startOnUse.checked = !!v.startAfterFirstUse;
  const startedNote = el('div', { class: 'hint' });
  const paintStarted = () => {
    /* set straight onto the node, so it is translated here: nothing else
       passes a textContent through t() */
    startedNote.textContent = t(v.startedAt
      ? `First used ${fmtDate(v.startedAt)} — the clock is running.`
      : (startOnUse.checked
        ? 'The days begin the first time this config carries traffic, not now.'
        : 'The days begin as soon as you save.'));
  };
  startOnUse.addEventListener('change', paintStarted);
  paintStarted();
  formField(form, 'Start the clock', el('div', {}, [
    el('label', { class: 'switch' }, [
      startOnUse, el('span', { class: 'track' }),
      el('span', { class: 'muted', text: 'Only after the first use' })
    ]),
    startedNote
  ]), { full: true });

  const limitIp = formField(form, 'Devices allowed at once', el('input', { type: 'number', min: '0', value: v.limitIp || 0 }), {
    hint: 'How many addresses may use this config at the same time. The ones that connect first keep '
      + 'working; a device opened after the limit is reached gets nothing, and the account itself is '
      + 'never cut off. 0 means no limit.'
  });

  /*
   * And who is on it right now, under the box that limits them.
   *
   * The limit was a number the admin typed with nothing to judge it by: no
   * way to see who was connected, and no way to let a customer back in after
   * they changed phone. The list is here, in the place the question is asked,
   * and each address can be removed to free its seat at once.
   *
   * Only for a client that already exists - a form for a config nobody has
   * yet has nothing to show - and fetched rather than taken from the row, so
   * it is what is true now rather than what was true when the page loaded.
   */
  if (v && v.id) {
    const seatBox = el('div', { class: 'hint' });
    formField(form, 'Connected now', seatBox, { full: true });
    const drawSeats = async () => {
      seatBox.innerHTML = '';
      let out;
      try { out = await api.get(`/clients/${v.id}/ips`); } catch (_) { out = null; }
      if (!out) { seatBox.textContent = t('Could not read the addresses.'); return; }
      if (!out.ips.length) {
        seatBox.textContent = t('Nothing has connected in the last five minutes.');
        return;
      }
      const rows = el('div', { class: 'stack-list' });
      for (const entry of out.ips) {
        const blocked = out.blocked.includes(entry.ip);
        const exempt = out.exempt.includes(entry.ip);
        rows.append(el('div', { class: 'row seat-row', style: 'gap:8px;align-items:center;flex-wrap:wrap' }, [
          el('strong', { class: 'mono', text: entry.ip }),
          exempt ? el('span', { class: 'chip', text: t('allowlisted') })
            : blocked ? el('span', { class: 'chip danger', text: t('blocked') })
              : out.limit ? el('span', { class: 'chip ok', text: t('has a seat') }) : null,
          el('span', { class: 'faint', text: ago(entry.at || 0) }),
          el('button', {
            class: 'btn icon ghost', type: 'button', title: t('Remove this address'), html: icon('trash'),
            onclick: async () => {
              try {
                await api.del(`/clients/${v.id}/ips/${encodeURIComponent(entry.ip)}`);
                toast(`${t('Removed')} ${entry.ip}`, 'ok');
                await drawSeats();
              } catch (err) { toast(err.message, 'err'); }
            }
          })
        ]));
      }
      seatBox.append(rows);
      hydrateIcons(seatBox);
    };
    drawSeats();
  }
  const flowSel = selectOf([{ value: '', label: 'No flow' }, { value: 'xtls-rprx-vision', label: 'xtls-rprx-vision' }], v.flow || '');
  const wgPublicKey = el('input', { value: v.wgPublicKey || '', placeholder: 'Leave blank for automatic WireGuard QR and .conf' });
  const wgAllowedIPs = el('input', { value: (v.wgAllowedIPs || []).join(','), placeholder: '10.0.0.2/32' });
  const comment = el('input', { value: v.comment || '' });

  /*
   * Who this config belongs to on Telegram.
   *
   * The bot has always recorded the buyer's numeric id, because that is what
   * it needs to deliver a config - but a number is not something the admin can
   * open a chat with, so it was never shown. Both are here now: the @name,
   * which the bot keeps up to date on every message because people change it,
   * and the id behind it. Either may also be typed by hand, for a client sold
   * outside the bot.
   */
  const tgUsername = el('input', { value: v.tgUsername || '', placeholder: '@name' });
  const tgId = el('input', { value: v.tgId || '', placeholder: '123456789' });
  const openChat = el('a', { class: 'btn', target: '_blank', rel: 'noopener', text: 'Message them' });
  const paintChat = () => {
    const name = tgUsername.value.trim().replace(/^@+/, '');
    openChat.href = name ? `https://t.me/${encodeURIComponent(name)}` : '';
    openChat.classList.toggle('hidden', !name);
  };
  tgUsername.addEventListener('input', paintChat);
  paintChat();

  /*
   * A reseller sells a name, an amount and a length of time. Flow and the
   * WireGuard fields belong to how the leader set the inbound up, and putting
   * them in front of somebody who did not choose the inbound is asking them to
   * break their own clients.
   */
  if (!isReseller()) {
    formField(form, 'Flow (VLESS over TCP only)', flowSel);
    formField(form, 'WireGuard peer public key', wgPublicKey, { full: true });
    formField(form, 'WireGuard allowed IPs', wgAllowedIPs, { full: true });
  }
  formField(form, 'Telegram username', el('div', { class: 'row' }, [tgUsername, openChat]), {
    hint: 'Filled in by the bot when the config is sold, and kept current afterwards. Type it in for a client sold by hand.'
  });
  formField(form, 'Telegram ID', tgId, {
    hint: 'What the bot delivers to. Clearing it leaves the config in the panel but takes it out of that person\u2019s bot menu.'
  });
  formField(form, 'Note', comment, { full: true });

  // only show the WireGuard peer fields when the selected inbound needs them,
  // and not at all on a panel where they were never put on the form
  const syncProtocol = () => {
    const picked = pickedIds();
    const isWg = state.inbounds.some((i) => picked.includes(i.id) && i.protocol === 'wireguard');
    for (const control of [wgPublicKey, wgAllowedIPs]) {
      const field = control.closest('.field');
      if (field) field.classList.toggle('hidden', !isWg);
    }
  };
  inboundPick.addEventListener('change', syncProtocol);
  syncProtocol();

  modal({
    title: existing ? 'Edit client' : 'New client',
    body: form,
    width: 640,
    actions: [{
      label: 'Save',
      kind: 'primary',
      onClick: async (close) => {
        const dayCount = Number(days.value);
        // said here as well as by the server, so it is a sentence and not a round trip
        if (!canUnlimited && !(Number(totalGB.value) > 0)) {
          return toast('Set a quota — this panel cannot sell an unlimited client', 'err');
        }
        const chosenInbounds = pickedIds();
        /* the leader's form only: a reseller's inbounds are settled by the server */
        if (!chosenInbounds.length && !isReseller() && !adminOwned) {
          return toast('Tick at least one inbound — a client with none has no way in', 'err');
        }
        /* waiting for first use means no expiry is written yet - the days are
           kept to one side and become a date when traffic first moves */
        const waiting = startOnUse.checked && !v.startedAt;
        const payload = {
          email: email.value.trim(),
          inboundIds: adminOwned ? already : chosenInbounds,
          uuid: uuid.value.trim() || undefined,
          password: password.value.trim() || undefined,
          totalGB: Number(totalGB.value) || 0,
          startAfterFirstUse: startOnUse.checked,
          expiryDays: Math.max(0, dayCount),
          limitIp: Number(limitIp.value),
          flow: flowSel.value,
          wgPublicKey: wgPublicKey.value.trim(),
          wgAllowedIPs: wgAllowedIPs.value,
          tgUsername: tgUsername.value,
          tgId: tgId.value,
          comment: comment.value
        };
        try {
          if (existing) await api.put(`/clients/${existing.id}`, payload);
          else await api.post('/clients', payload);
          close();
          toast('Client saved');
          render();
        } catch (err) {
          toast(err.message, 'err');
        }
      }
    }]
  });
}

/* ----------------------------- page: outbounds --------------------------- */

/**
 * Try one saved outbound and say so on the key itself.
 *
 * The answer is the round trip of a real request made through it, so a green
 * number here means a chained server will work, not merely that the address
 * answers a ping.
 */
function testKeyFor(out) {
  const key = el('button', {
    class: 'btn icon ghost', type: 'button', title: 'Test this outbound', html: icon('refresh'),
    onclick: async () => {
      key.disabled = true;
      key.classList.remove('ok-key', 'bad-key');
      key.innerHTML = '…';
      try {
        const answer = await api.post('/outbounds/test', { id: out.id });
        if (answer.ok) {
          key.classList.add('ok-key');
          key.textContent = `${answer.ms}`;
          /* which site answered, and which did not: a reading taken through
             the second site because the first was unreachable from the exit
             is still a good reading, and saying so stops the next question */
          const skipped = (answer.tried || []).length;
          key.title = `${answer.ms} ms to ${answer.through}`
            + (skipped ? ` (${skipped} other test site${skipped > 1 ? 's' : ''} did not answer)` : '');
          toast(`${out.tag}: ${answer.ms} ms`);
        } else {
          key.classList.add('bad-key');
          key.innerHTML = icon('refresh');
          key.title = answer.error;
          toast(`${out.tag}: ${answer.error}`, 'err');
        }
      } catch (err) {
        key.innerHTML = icon('refresh');
        toast(err.message, 'err');
      } finally {
        key.disabled = false;
        hydrateIcons(key);
      }
    }
  });
  return key;
}

/**
 * Build an outbound from a config the other server handed out.
 *
 * Pointing this server at another one is the whole reason: paste the link that
 * server gives its clients and every field - address, id, transport, the
 * REALITY key and short id - is filled in from it.
 */
function importOutbound() {
  const area = el('textarea', {
    style: 'min-height:120px',
    placeholder: 'vless://… or vmess://… or trojan://… or ss://…, or an outbound in JSON'
  });
  const status = el('div', { class: 'hint', style: 'margin-top:10px' });

  modal({
    title: 'Add a server to chain to',
    subtitle: 'Paste a config from the other server. Its clients\u2019 links carry everything this end needs.',
    body: el('div', {}, [area, status]),
    width: 620,
    actions: [{
      label: 'Read it',
      kind: 'primary',
      onClick: async (close) => {
        try {
          const parsed = await api.post('/outbounds/import', { text: area.value });
          close();
          /* straight into the editor rather than saved behind their back: the
             tag and anything the link left out are theirs to look at first */
          outboundForm(Object.assign({ enable: true }, parsed));
          toast('Read the config — check it over and save');
        } catch (err) {
          status.className = 'hint bad-text';
          status.textContent = err.message;
        }
      }
    }]
  });
}

async function renderOutbounds(view) {
  view.append(el('div', { class: 'between', style: 'margin-bottom:16px' }, [
    el('div', { class: 'muted', text: 'Where traffic leaves the server. "direct" and "blocked" are always available.' }),
    el('div', { class: 'row' }, [
      el('button', { class: 'btn', html: `${icon('download')} Chain to another server`, onclick: importOutbound }),
      el('button', { class: 'btn primary', html: `${icon('plus')} New outbound`, onclick: () => outboundForm(null) })
    ])
  ]));
  const wrap = el('div', { class: 'table-wrap', style: 'margin-bottom:16px' });
  wrap.innerHTML = '<div class="empty"><div class="skeleton" style="height:120px"></div></div>';
  view.append(wrap);

  await loadProtocols();
  state.outbounds = await api.get('/outbounds');
  state.settings = await api.get('/settings');

  if (!state.outbounds.length) {
    return emptyState(wrap, 'No custom outbounds. Traffic leaves directly through the server.');
  }

  const table = el('table');
  table.innerHTML = `<thead><tr>
    <th>Tag</th><th>Protocol</th><th>Server</th><th>Transport</th><th>Status</th><th></th>
  </tr></thead>`;
  const tbody = el('tbody');

  for (const out of state.outbounds) {
    const isDefault = (state.settings.defaultOutbound || 'direct') === out.tag;
    tbody.append(el('tr', {}, [
      el('td', {}, [
        el('strong', { text: out.tag }),
        isDefault ? el('div', { class: 'faint', style: 'font-size:11px', text: 'default route' }) : null
      ]),
      el('td', {}, [el('span', { class: 'chip brand', text: out.protocol })]),
      el('td', { class: 'mono', text: out.address ? `${out.address}:${out.port}` : '—' }),
      el('td', { class: 'muted', text: `${out.network || 'tcp'}${out.security && out.security !== 'none' ? ` · ${out.security}` : ''}` }),
      el('td', {}, [el('span', {
        class: `chip ${out.enable === false ? '' : 'ok'}`,
        html: `<i></i>${out.enable === false ? 'Disabled' : 'Enabled'}`
      })]),
      el('td', {}, [el('div', { class: 'row-actions' }, [
        testKeyFor(out),
        el('button', { class: 'btn icon ghost', title: 'Edit', html: icon('edit'), onclick: () => outboundForm(out) }),
        el('button', {
          class: 'btn icon ghost', title: 'Enable / disable', html: icon('power'),
          onclick: async () => { await api.post(`/outbounds/${out.id}/toggle`); render(); }
        }),
        el('button', {
          class: 'btn icon danger', title: 'Delete', html: icon('trash'),
          onclick: () => confirmDialog(`Delete outbound "${out.tag}"?`, async () => {
            try {
              await api.del(`/outbounds/${out.id}`);
              toast('Outbound deleted');
              render();
            } catch (err) { toast(err.message, 'err'); }
          })
        })
      ])])
    ]));
  }
  table.append(tbody);
  mountTable(wrap, table);
}

/**
 * Servers: other machines used as exits, each with Xray and a small agent.
 *
 * Each one shows how it is doing - processor, memory, disk, traffic, Xray -
 * and has its keys right there: use it as an outbound (for one inbound, or
 * just as an outbound to route to), restart Xray, clean up, update, reboot,
 * remove. Adding one is either "give the panel SSH once and it does the rest"
 * or "run one line on the server and paste the code it prints".
 */
/** The Servers page: every node, its figures, its keys and its SSH login. */
/* -------------------------------- tunnels -------------------------------- */

/*
 * A tunnel from this server to one abroad. The far server gets one small
 * disguised Xray (a pasted command, or installed here over SSH) and this page
 * shows which of its three doors still gets through.
 */
const TUNNEL_KINDS = [
  { id: 'xhttp', label: 'REALITY + XHTTP', note: 'Looks like an ordinary HTTPS visit to the disguise site. The hardest to tell apart.', net: 'TCP' },
  { id: 'hy2', label: 'Hysteria2 + Salamander', note: 'Scrambled QUIC over UDP. Fast on a weak or lossy line.', net: 'UDP' },
  { id: 'vision', label: 'REALITY + TCP', note: 'The classic REALITY, as a spare door.', net: 'TCP' }
];
const tunnelHealth = new Map();   // tunnel id -> { at, results }

async function renderTunnels(view) {
  view.append(pageHead('Connect this server with another one: a reverse tunnel that makes a server in Iran the way in, or a tunnel out to a server abroad.', [
    el('button', { class: 'btn primary', html: `${icon('plus')} ${t('Reverse tunnel (Rathole)')}`, onclick: () => reverseDialog(null, rdata, paintReverse) }),
    el('button', { class: 'btn', html: `${icon('plus')} ${t('New tunnel')}`, onclick: () => tunnelDialog(null, data, paint) })
  ]));
  view.lastChild.classList.add('roomy');
  const rlist = el('div', { class: 'tunnel-list' }, [el('div', { class: 'skeleton', style: 'height:96px' })]);
  const rhow = el('section', { class: 'card tunnel-how' }, [
    el('strong', { text: 'Reverse tunnel: how it works' }),
    el('ol', {}, [
      el('li', { text: 'This panel runs on the server abroad. Make a reverse tunnel with the Iran server\'s IP and choose the inbounds.' }),
      el('li', { text: 'Give the Iran server\'s SSH password once. The panel installs Rathole there, opens the ports and connects to it from here - the connection starts abroad, which filtering bothers least.' }),
      el('li', { text: 'Users connect to the Iran server at the same ports, and their links change to the Iran address by themselves. Later changes to the inbounds reach the Iran server without a password.' })
    ])
  ]);
  const list = el('div', { class: 'tunnel-list' }, [el('div', { class: 'skeleton', style: 'height:96px' })]);
  const how = el('section', { class: 'card tunnel-how' }, [
    el('strong', { text: 'How it works' }),
    el('ol', {}, [
      el('li', { text: 'Make a tunnel with the foreign server\'s IP.' }),
      el('li', { text: 'Install its far end: over SSH from here, or paste one command on the foreign server as root. No panel goes there.' }),
      el('li', { text: 'Press Test. Every door that answers is used; if one gets blocked, traffic moves to another by itself within a minute.' })
    ]),
    el('div', { class: 'hint', text: 'When the country is cut off completely and only a whitelist is reachable, no protocol gets out; these doors are for filtering, not for a full shutdown.' })
  ]);
  view.append(
    el('div', { class: 'section-title', text: 'Reverse tunnel (Rathole)' }), rlist,
    el('div', { class: 'section-title', text: 'Tunnel to a server abroad' }), list, rhow, how
  );
  let data;
  let rdata;
  async function paintReverse() {
    try { rdata = await api.get('/reverse'); } catch (err) {
      rlist.innerHTML = '';
      rlist.append(el('div', { class: 'card faint', text: err.message }));
      return;
    }
    rlist.innerHTML = '';
    if (!rdata.tunnels.length) {
      rlist.append(el('div', { class: 'card empty' }, [
        el('div', { text: 'No reverse tunnel yet. With the panel abroad, a server in Iran can be the address users connect to.' }),
        el('button', { class: 'btn primary', style: 'margin-top:14px', html: `${icon('plus')} ${t('Reverse tunnel (Rathole)')}`, onclick: () => reverseDialog(null, rdata, paintReverse) })
      ]));
    }
    for (const tun of rdata.tunnels) rlist.append(reverseCard(tun, rdata, paintReverse));
    hydrateIcons(rlist);
  }
  async function paint() {
    try { data = await api.get('/tunnels'); } catch (err) {
      list.innerHTML = '';
      list.append(el('div', { class: 'card faint', text: err.message }));
      return;
    }
    list.innerHTML = '';
    if (!data.tunnels.length) {
      list.append(el('div', { class: 'card empty' }, [
        el('div', { text: 'No tunnel yet.' }),
        el('button', { class: 'btn primary', style: 'margin-top:14px', html: `${icon('plus')} ${t('New tunnel')}`, onclick: () => tunnelDialog(null, data, paint) })
      ]));
    }
    for (const tun of data.tunnels) list.append(tunnelCard(tun, data, paint));
    hydrateIcons(list);
  }
  await Promise.all([paintReverse(), paint()]);
}

async function checkDirectTunnel(id) {
  tunnelHealth.delete(id);
  const { results } = await api.post(`/tunnels/${id}/test`, {});
  tunnelHealth.set(id, { at: Date.now(), results });
  return Object.values(results).some(result => result.ok);
}

function tunnelCard(tun, data, refresh) {
  const card = el('section', { class: `card tunnel ${tun.enable ? '' : 'off'}` });
  const health = tunnelHealth.get(tun.id);
  const anyUp = health && Object.values(health.results).some((r) => r.ok);
  const state = !tun.enable ? ['', 'Off'] : !health ? (tun.installedAt ? ['', 'Not tested'] : ['warn', 'Far end not installed']) : anyUp ? ['ok', 'Connected'] : ['danger', 'Not getting through'];
  const toggle = el('input', { type: 'checkbox', checked: tun.enable });
  toggle.addEventListener('change', async () => {
    toggle.disabled = true;
    try {
      if (data.node && toggle.checked && !await checkDirectTunnel(tun.id)) {
        throw new Error(t('Tunnel test failed. Check the results before enabling it.'));
      }
      await api.put(`/tunnels/${tun.id}`, { enable: toggle.checked });
      toast(toggle.checked ? 'Tunnel on' : 'Tunnel off');
    } catch (err) {
      toggle.checked = tun.enable;
      toast(err.message, 'err');
    } finally {
      toggle.disabled = false;
      refresh();
    }
  });
  card.append(el('div', { class: 'tunnel-top' }, [
    el('span', { class: `live-dot ${state[0] === 'ok' ? 'on' : ''}` }),
    el('div', { class: 'tunnel-id' }, [
      el('strong', { class: 'user-text', text: tun.name }),
      el('span', { class: 'faint mono', dir: 'ltr', text: `${tun.host} · ${tun.sni}` })
    ]),
    el('span', { class: `chip ${state[0]}`, html: `<i></i>${t(state[1])}` }),
    el('label', { class: 'switch', title: t('On') }, [toggle, el('span', { class: 'track' })])
  ]));

  const doors = el('div', { class: 'tunnel-doors' });
  for (const kind of TUNNEL_KINDS.filter((k) => tun.kinds.includes(k.id))) {
    const r = health && health.results[kind.id];
    doors.append(el('div', { class: `tunnel-door ${r ? (r.ok ? 'ok' : 'bad') : ''}` }, [
      el('div', { class: 'tunnel-door-name' }, [el('b', { dir: 'ltr', text: kind.label }), el('span', { class: 'faint mono', dir: 'ltr', text: `${kind.net} ${tun.ports[kind.id]}` })]),
      el('div', { class: 'tunnel-door-state', dir: r && r.ok ? 'ltr' : null, text: r ? (r.ok ? `${r.ms} ms` : (r.error || t('No answer'))) : '—' })
    ]));
  }
  card.append(doors);

  const routed = !tun.enable ? t('Set up and test the tunnel before turning it on.') : tun.all ? t('All inbounds go out through this tunnel')
    : tun.inboundIds.length ? `${t('Through this tunnel')}: ${tun.inboundIds.map((id) => (data.inbounds.find((i) => i.id === id) || {}).remark).filter(Boolean).join('، ')}`
      : t('No inbound goes through it yet - edit it and choose some');
  card.append(el('div', { class: 'faint tunnel-routed', text: routed }));

  const test = el('button', { class: 'btn', html: `${icon('sparkle')} ${t('Test')}` });
  test.onclick = async () => {
    test.disabled = true;
    test.lastChild.textContent = ` ${t('Testing…')}`;
    try {
      await checkDirectTunnel(tun.id);
    } catch (err) { toast(err.message, 'err'); }
    refresh();
  };
  card.append(el('div', { class: 'tunnel-actions' }, [
    el('button', { class: `btn ${tun.installedAt ? 'ghost' : 'primary'}`, html: `${icon('server')} ${t('Set up the foreign server')}`, onclick: () => tunnelSetupDialog(tun, refresh, data.node) }),
    test,
    popupMenu([
      { label: 'Edit', onClick: () => tunnelDialog(tun, data, refresh) },
      'sep',
      { label: 'Delete', danger: true, onClick: () => confirmDialog(t('Delete this tunnel? Inbounds that went through it go out directly again. The far server keeps running until you remove it there.'), async () => {
        try { await api.del(`/tunnels/${tun.id}`); tunnelHealth.delete(tun.id); toast('Deleted'); refresh(); } catch (err) { toast(err.message, 'err'); }
      }) }
    ], { class: 'btn icon ghost', html: icon('menu'), title: 'More actions' })
  ]));
  return card;
}

function tunnelDialog(tun, data, refresh) {
  const form = el('div', { class: 'form-grid' });
  const name = formField(form, 'Name', el('input', { value: tun ? tun.name : (data.node?.name || ''), placeholder: t('for example Germany') }));
  const host = formField(form, 'Foreign server IP', el('input', { value: tun ? tun.host : (data.node?.host || ''), readOnly: !!data.node, placeholder: '203.0.113.7', dir: 'ltr', autocomplete: 'off' }));
  const sniList = data.sniChoices.includes(tun?.sni || data.sniChoices[0]) ? data.sniChoices : [...data.sniChoices, tun.sni];
  const sni = formField(form, 'Disguise site', selectOf([...sniList.map((s) => ({ value: s, label: s })), { value: '', label: t('Another site…') }], tun ? tun.sni : data.sniChoices[0]), {
    full: true, hint: 'To a censor the tunnel looks like a visit to this site. Pick one that is open in Iran.'
  });
  const custom = el('input', { placeholder: 'www.example.com', dir: 'ltr', hidden: true });
  sni.parentNode.insertBefore(custom, sni.nextSibling);
  sni.addEventListener('change', () => { custom.hidden = sni.value !== ''; });

  const ports = {};
  const kinds = {};
  const doorBox = el('div', { class: 'field full tunnel-pick' }, [el('label', { text: t('Doors') })]);
  for (const kind of TUNNEL_KINDS) {
    const on = el('input', { type: 'checkbox', checked: tun ? tun.kinds.includes(kind.id) : true });
    kinds[kind.id] = on;
    ports[kind.id] = el('input', { type: 'number', dir: 'ltr', class: 'tunnel-port', value: tun ? tun.ports[kind.id] : data.defaultPorts[kind.id], title: `${kind.net} ${t('port')}` });
    doorBox.append(el('div', { class: 'tunnel-pick-row' }, [
      el('label', { class: 'switch' }, [on, el('span', { class: 'track' }), el('span', {}, [el('b', { dir: 'ltr', text: kind.label }), el('div', { class: 'hint', text: kind.note })])]),
      el('span', { class: 'faint', dir: 'ltr', text: kind.net }), ports[kind.id]
    ]));
  }
  form.append(doorBox);

  const all = el('input', { type: 'checkbox', checked: tun ? tun.all : !data.node });
  const pickBox = el('div', { class: 'tunnel-inbounds' });
  const picks = {};
  for (const inb of data.inbounds) {
    const on = el('input', { type: 'checkbox', checked: tun ? tun.inboundIds.includes(inb.id) : false });
    picks[inb.id] = on;
    pickBox.append(el('label', { class: 'switch' }, [on, el('span', { class: 'track' }), el('span', { dir: 'auto', text: `${inb.remark} · ${inb.protocol}:${inb.port}` })]));
  }
  const sync = () => { pickBox.hidden = all.checked; };
  all.addEventListener('change', sync);
  sync();
  form.append(el('div', { class: 'field full tunnel-pick' }, [
    el('label', { text: t('Which inbounds go out through it') }),
    el('label', { class: 'switch' }, [all, el('span', { class: 'track' }), el('span', { text: t('All inbounds') })]),
    pickBox
  ]));

  modal({
    title: tun ? 'Edit tunnel' : 'New tunnel',
    subtitle: tun ? null : data.node ? 'Set up and test the tunnel before turning it on.' : 'After saving you get the command for the foreign server.',
    body: form,
    width: 620,
    actions: [{
      label: t('Save'), kind: 'primary',
      onClick: async (close) => {
        const body = {
          name: name.value.trim(), host: host.value.trim(), sni: sni.value || custom.value.trim(),
          kinds: TUNNEL_KINDS.map((k) => k.id).filter((id) => kinds[id].checked),
          ports: Object.fromEntries(Object.entries(ports).map(([k, v]) => [k, Number(v.value)])),
          all: all.checked, inboundIds: Object.keys(picks).filter((id) => picks[id].checked)
        };
        if (data.node && !body.all && !body.inboundIds.length) {
          return toast(t('Choose at least one inbound'), 'err');
        }
        if (data.node && !tun) body.enable = false;
        try {
          const saved = tun ? await api.put(`/tunnels/${tun.id}`, body) : await api.post('/tunnels', body);
          close();
          tunnelHealth.delete(saved.id);
          refresh();
          if (!tun || !saved.installedAt) {
            toast(tun ? 'Saved - the foreign server needs the new setup' : 'Tunnel made - now set up the foreign server');
            tunnelSetupDialog(saved, refresh, data.node);
          } else toast('Saved');
        } catch (err) { toast(err.message, 'err'); }
      }
    }]
  });
}

async function tunnelSetupDialog(tun, refresh, node) {
  let full;
  try { full = await api.get(`/tunnels/${tun.id}`); } catch (err) { return toast(err.message, 'err'); }
  const { wrap, panels } = tabbed([t('Automatic (SSH)'), t('With a command')]);
  const [sshPanel, cmdPanel] = Object.values(panels);

  formField(sshPanel, 'Server address', el('input', { value: full.host, dir: 'ltr', disabled: true }));
  const sshPort = formField(sshPanel, 'SSH port', el('input', { type: 'number', value: node?.ssh?.sshPort || 22, dir: 'ltr' }));
  const user = formField(sshPanel, 'Username', el('input', { value: 'root', dir: 'ltr', autocomplete: 'off' }));
  const pass = formField(sshPanel, 'Password', el('input', { type: 'password', dir: 'ltr', autocomplete: 'new-password' }), {
    hint: 'Used once to install, then forgotten - it is not saved anywhere.'
  });
  const note = el('div', { class: 'hint', style: 'grid-column:1/-1' });
  const go = el('button', {
    class: 'btn primary', style: 'grid-column:1/-1', text: t('Install on the foreign server'),
    onclick: async () => {
      if (!pass.value) return toast(t('Fill in the password'), 'err');
      go.disabled = true;
      note.textContent = t('Connecting…');
      let job;
      try {
        job = (await api.post(`/tunnels/${tun.id}/install`, { port: Number(sshPort.value) || 22, user: user.value.trim() || 'root', password: pass.value })).job;
      } catch (err) { go.disabled = false; note.textContent = err.message; return; }
      pass.value = '';
      const tick = async () => {
        let st;
        try { st = await api.get(`/tunnels/jobs/${job}`); } catch (err) { st = { state: 'failed', error: err.message }; }
        if (st.state === 'running') {
          note.textContent = `${t('Installing on the server…')} ${st.seconds || 0}s`;
          return setTimeout(tick, 2000);
        }
        go.disabled = false;
        if (st.state === 'done') {
          note.textContent = t('Installed. Testing the doors…');
          try {
            const ready = await checkDirectTunnel(tun.id);
            if (ready) toast('The foreign server is ready');
            else toast(t('Tunnel test failed. Check the results before enabling it.'), 'err');
          } catch (err) { toast(err.message, 'err'); }
          close();
          refresh();
          return;
        }
        note.textContent = st.error || t('It did not work');
      };
      tick();
    }
  });
  sshPanel.append(note, go);

  const cmd = el('textarea', { class: 'mono tunnel-cmd', dir: 'ltr', readonly: true, rows: 5 });
  cmd.value = full.command;
  cmdPanel.append(
    el('div', { class: 'field full' }, [
      el('label', { text: t('Run this on the foreign server as root') }),
      cmd,
      el('div', { class: 'hint', text: 'It downloads Xray from GitHub into a folder of its own, opens the ports and starts the nexv-tunnel service. Anything else on that server is left alone. When it prints NEXV_TUNNEL_OK, come back and press Test.' })
    ]),
    el('button', { class: 'btn primary', style: 'grid-column:1/-1', html: `${icon('copy')} ${t('Copy the command')}`, onclick: () => copy(full.command) })
  );
  const { close } = modal({ title: 'Set up the foreign server', subtitle: `${full.name} · ${full.host}`, body: wrap, width: 620 });
}

/* ---------------------------- reverse tunnels ---------------------------- */

/*
 * The panel abroad, a server in Iran in front of it: Rathole's server half on
 * the Iran server, its client here dialling out to it. Each card shows, port
 * by port, whether the Iran side is carrying it.
 */
const REVERSE_TRANSPORTS = [
  { value: 'noise', label: 'Noise (encrypted, recommended)' },
  { value: 'websocket', label: 'WebSocket' },
  { value: 'tcp', label: 'Plain TCP (no encryption of its own)' }
];
const reverseHealth = new Map();   // tunnel id -> { at, out }

function reverseState(tun) {
  const st = tun.status || {};
  if (!tun.enable) return ['', 'Off', ''];
  if (!tun.installedAt) return ['warn', 'Iran server not set up', ''];
  if (tun.push && !tun.push.ok) return ['danger', 'Changes not sent', tun.push.error];
  if (st.running && st.total && st.up === st.total) return ['ok', 'Connected', ''];
  if (st.up) return ['warn', `${st.up}/${st.total} ${t('connected')}`, st.error];
  if (st.running && !st.error && st.services.every((s) => s.state === 'waiting' || s.state === 'skipped')) return ['warn', 'Connecting…', ''];
  return ['danger', 'Not connected', st.error];
}

function reverseCard(tun, data, refresh) {
  if (tun.exitNode) return exitCard(tun, data, refresh);
  const card = el('section', { class: `card tunnel ${tun.enable ? '' : 'off'}` });
  const [tone, label, why] = reverseState(tun);
  const health = reverseHealth.get(tun.id);
  const toggle = el('input', { type: 'checkbox', checked: tun.enable });
  toggle.addEventListener('change', async () => {
    try { await api.put(`/reverse/${tun.id}`, { enable: toggle.checked }); toast(toggle.checked ? 'Tunnel on' : 'Tunnel off'); refresh(); } catch (err) { toggle.checked = !toggle.checked; toast(err.message, 'err'); }
  });
  const transport = (REVERSE_TRANSPORTS.find((x) => x.value === tun.transport) || {}).value || tun.transport;
  card.append(el('div', { class: 'tunnel-top' }, [
    el('span', { class: `live-dot ${tone === 'ok' ? 'on' : ''}` }),
    el('div', { class: 'tunnel-id' }, [
      el('strong', { class: 'user-text', text: tun.name }),
      el('span', { class: 'faint mono', dir: 'ltr', text: `${tun.iranHost}:${tun.tunnelPort} · rathole ${transport}` })
    ]),
    el('span', { class: `chip ${tone}`, html: `<i></i>${t(label)}` }),
    el('label', { class: 'switch', title: t('On') }, [toggle, el('span', { class: 'track' })])
  ]));
  if (why) card.append(el('div', { class: `reverse-why ${tone}`, text: t(why) }));

  const services = (tun.status && tun.status.services) || [];
  const tested = health ? new Map(health.out.results.map((r) => [r.inboundId, r])) : new Map();
  const doors = el('div', { class: 'tunnel-doors' });
  for (const s of services) {
    const r = tested.get(s.inboundId);
    const okNow = s.state === 'up' && (!r || r.ok);
    const bad = s.state === 'down' || s.state === 'skipped' || (r && !r.ok);
    const text = r && r.ok && r.ms ? `${t('Works')} · ${r.ms} ms`
      : r && !r.ok ? t(r.error || 'No answer')
        : s.state === 'up' ? t('Connected')
          : s.state === 'waiting' ? t('Connecting…')
            : s.state === 'off' ? '—' : t(s.error || 'Not connected');
    doors.append(el('div', { class: `tunnel-door ${okNow ? 'ok' : bad ? 'bad' : ''}` }, [
      el('div', { class: 'tunnel-door-name' }, [el('b', { class: 'user-text', dir: 'auto', text: s.remark }), el('span', { class: 'faint mono', dir: 'ltr', text: `${s.type.toUpperCase()} ${s.port}` })]),
      el('div', { class: 'tunnel-door-state', dir: r && r.ok ? 'ltr' : null, text })
    ]));
  }
  if (!services.length) doors.append(el('div', { class: 'faint', text: 'No inbound goes through it yet - edit it and choose some' }));
  card.append(doors);

  if (health && !health.out.door.ok) {
    card.append(el('div', { class: 'reverse-why danger', text: `${t('From here, port')} ${tun.tunnelPort} ${t('on the Iran server does not answer')}: ${t(health.out.door.error)}` }));
  }
  card.append(el('div', { class: 'faint tunnel-routed', text: tun.links === 'both'
    ? t('Links carry both addresses: through the Iran server, and this server directly')
    : t('Links for these inbounds name the Iran server') }));

  const test = el('button', { class: 'btn', html: `${icon('sparkle')} ${t('Test')}` });
  test.onclick = async () => {
    test.disabled = true;
    test.lastChild.textContent = ` ${t('Testing…')}`;
    try { reverseHealth.set(tun.id, { at: Date.now(), out: await api.post(`/reverse/${tun.id}/test`, {}) }); } catch (err) { toast(err.message, 'err'); }
    refresh();
  };
  const resend = async () => {
    try { await api.post(`/reverse/${tun.id}/push`, { origin: location.origin }); toast('Sent to the Iran server'); } catch (err) { toast(err.message, 'err'); }
    refresh();
  };
  card.append(el('div', { class: 'tunnel-actions' }, [
    el('button', { class: `btn ${tun.installedAt ? 'ghost' : 'primary'}`, html: `${icon('server')} ${t('Set up the Iran server')}`, onclick: () => reverseSetupDialog(tun, refresh) }),
    ...(tun.installedAt ? [test] : []),
    popupMenu([
      { label: 'Edit', onClick: () => reverseDialog(tun, data, refresh) },
      ...(tun.installedAt ? [{ label: 'Send the settings again', onClick: resend }] : []),
      'sep',
      { label: 'Delete', danger: true, onClick: () => confirmDialog(t('Delete this reverse tunnel? Rathole is removed from the Iran server too, and links point at this server again.'), async () => {
        try { await api.del(`/reverse/${tun.id}`); reverseHealth.delete(tun.id); toast('Deleted'); refresh(); } catch (err) { toast(err.message, 'err'); }
      }) }
    ], { class: 'btn icon ghost', html: icon('menu'), title: 'More actions' })
  ]));
  return card;
}

function reverseDialog(tun, data, refresh) {
  if (!data) return;
  const form = el('div', { class: 'form-grid' });
  const name = formField(form, 'Name', el('input', { value: tun ? tun.name : (data.node?.name || ''), placeholder: t('for example Tehran') }));
  const host = formField(form, 'Iran server IP', el('input', { value: tun ? tun.iranHost : (data.node?.host || ''), readOnly: !!data.node, placeholder: '185.0.0.10', dir: 'ltr', autocomplete: 'off' }));
  const port = formField(form, 'Tunnel port', el('input', { type: 'number', dir: 'ltr', value: tun && !tun.portAuto ? tun.tunnelPort : '', placeholder: t('automatic') }), {
    hint: 'The port on the Iran server that this server connects to. Left empty, the panel picks a free one there (443 first).'
  });
  const transport = formField(form, 'Transport', selectOf(REVERSE_TRANSPORTS.map((x) => ({ value: x.value, label: t(x.label) })), tun ? tun.transport : 'noise'));
  const linksMode = formField(form, 'Links', selectOf([
    { value: 'relay', label: t('Through the Iran server only') },
    { value: 'both', label: t('Both: through Iran and direct') }
  ], tun ? tun.links : 'relay'), { full: true, hint: 'What the share links and subscriptions of these inbounds point to once the tunnel is up.' });

  const all = el('input', { type: 'checkbox', checked: tun ? tun.all : !data.node });
  const pickBox = el('div', { class: 'tunnel-inbounds' });
  const picks = {};
  for (const inb of data.inbounds) {
    const on = el('input', { type: 'checkbox', checked: tun ? tun.inboundIds.includes(inb.id) : false });
    picks[inb.id] = on;
    pickBox.append(el('label', { class: 'switch' }, [on, el('span', { class: 'track' }), el('span', { dir: 'auto', text: `${inb.remark} · ${inb.protocol}:${inb.port} (${inb.types.join('+').toUpperCase()})` })]));
  }
  const sync = () => { pickBox.hidden = all.checked; };
  all.addEventListener('change', sync);
  sync();
  form.append(el('div', { class: 'field full tunnel-pick' }, [
    el('label', { text: t('Which inbounds the Iran server passes through') }),
    el('label', { class: 'switch' }, [all, el('span', { class: 'track' }), el('span', { text: t('All inbounds') })]),
    pickBox
  ]));

  modal({
    title: tun ? 'Edit reverse tunnel' : 'Reverse tunnel (Rathole)',
    subtitle: tun ? null : 'After saving, the panel sets up the Iran server for you.',
    body: form,
    width: 620,
    actions: [{
      label: t('Save'), kind: 'primary',
      onClick: async (close) => {
        const body = {
          name: name.value.trim(), iranHost: host.value.trim(), tunnelPort: port.value.trim() || 'auto',
          transport: transport.value, links: linksMode.value,
          all: all.checked, inboundIds: Object.keys(picks).filter((id) => picks[id].checked)
        };
        if (!tun && data.node?.ssh?.sshPort) body.sshPort = data.node.ssh.sshPort;
        if (data.node && !body.all && !body.inboundIds.length) {
          return toast(t('Choose at least one inbound'), 'err');
        }
        try {
          const saved = tun ? await api.put(`/reverse/${tun.id}`, body) : await api.post('/reverse', body);
          close();
          reverseHealth.delete(saved.id);
          refresh();
          if (!saved.installedAt) {
            toast(tun ? 'Saved - the Iran server needs setting up again' : 'Tunnel made - now set up the Iran server');
            reverseSetupDialog(saved, refresh);
          } else if (saved.push && !saved.push.ok) toast(saved.push.error, 'err');
          else toast('Saved');
        } catch (err) { toast(err.message, 'err'); }
      }
    }]
  });
}

const REVERSE_STEPS = {
  connecting: 'Connecting to the Iran server…',
  downloading: 'Getting Rathole…',
  installing: 'Installing on the Iran server…',
  'connecting-tunnel': 'Connecting the tunnel…'
};

function reverseDone(result) {
  const bits = [];
  if (result.total && result.up === result.total) bits.push(t('The tunnel is connected'));
  else if (result.up) bits.push(`${result.up}/${result.total} ${t('connected')}`);
  else bits.push(t('Installed, but the tunnel has not connected yet'));
  if (result.movedTo) bits.push(`${t('The tunnel port was taken, so it uses')} ${result.movedTo}`);
  if (result.skipped && result.skipped.length) bits.push(`${t('Taken on the Iran server, so not passed through')}: ${result.skipped.join(', ')}`);
  for (const w of result.warnings || []) bits.push(t(w));
  return bits.join(' · ');
}

async function reverseSetupDialog(tun, refresh) {
  let full;
  try { full = await api.get(`/reverse/${tun.id}?origin=${encodeURIComponent(location.origin)}`); } catch (err) { return toast(err.message, 'err'); }
  const { wrap, panels } = tabbed([t('Automatic (SSH)'), t('With a command')]);
  const [sshPanel, cmdPanel] = Object.values(panels);

  formField(sshPanel, 'Server address', el('input', { value: full.iranHost, dir: 'ltr', disabled: true }));
  const sshPort = formField(sshPanel, 'SSH port', el('input', { type: 'number', value: full.sshPort || 22, dir: 'ltr' }));
  const user = formField(sshPanel, 'Username', el('input', { value: full.sshUser || 'root', dir: 'ltr', autocomplete: 'off' }));
  const pass = formField(sshPanel, 'Password', el('input', { type: 'password', dir: 'ltr', autocomplete: 'new-password' }), {
    hint: full.exitNode ? 'Used once to install, then forgotten - it is not saved anywhere.' : 'Used once and not saved. Afterwards the panel uses a key of its own, which may run only this tunnel\'s settings script on the Iran server.'
  });
  const note = el('div', { class: 'hint', style: 'grid-column:1/-1' });
  let closeIt = () => {};
  const go = el('button', {
    class: 'btn primary', style: 'grid-column:1/-1', text: t('Install and connect'),
    onclick: async () => {
      if (!pass.value) return toast(t('Fill in the password'), 'err');
      go.disabled = true;
      note.classList.remove('danger-text');
      note.textContent = t('Connecting…');
      let job;
      try {
        job = (await api.post(`/reverse/${tun.id}/install`, { port: Number(sshPort.value) || 22, user: user.value.trim() || 'root', password: pass.value })).job;
      } catch (err) { go.disabled = false; note.textContent = err.message; return; }
      pass.value = '';
      const tick = async () => {
        let st;
        try { st = await api.get(`/reverse/jobs/${job}`); } catch (err) { st = { state: 'failed', error: err.message }; }
        if (st.state === 'running') {
          note.textContent = `${t(REVERSE_STEPS[st.step] || 'Working…')} ${st.seconds || 0}s`;
          return setTimeout(tick, 1500);
        }
        go.disabled = false;
        if (st.state === 'done') {
          closeIt();
          toast(reverseDone(st.result), st.result.up ? undefined : 'err');
          refresh();
          return;
        }
        note.classList.add('danger-text');
        note.textContent = t(st.error || 'It did not work');
      };
      tick();
    }
  });
  sshPanel.append(note, go);

  const cmd = el('textarea', { class: 'mono tunnel-cmd', dir: 'ltr', readonly: true, rows: 5 });
  cmd.value = full.command;
  const cmdPort = formField(cmdPanel, full.exitNode ? 'SSH port' : 'SSH port of the Iran server', el('input', { type: 'number', value: full.sshPort || 22, dir: 'ltr' }), {
    hint: 'The panel connects here afterwards, with its own key, to send changes.'
  });
  const cmdNote = el('div', { class: 'hint', style: 'grid-column:1/-1' });
  const check = el('button', {
    class: 'btn primary', style: 'grid-column:1/-1', text: t('I ran it - connect'),
    onclick: async () => {
      check.disabled = true;
      cmdNote.classList.remove('danger-text');
      cmdNote.textContent = t('Connecting the tunnel…');
      try {
        if (Number(cmdPort.value) !== full.sshPort) await api.put(`/reverse/${tun.id}`, { sshPort: Number(cmdPort.value) || 22 });
        const out = await api.post(`/reverse/${tun.id}/push`, { origin: location.origin });
        await new Promise((r) => setTimeout(r, 2500));
        const now = await api.get(`/reverse/${tun.id}`);
        closeIt();
        toast(reverseDone(Object.assign(out, { up: now.status.up, total: now.status.total })), now.status.up ? undefined : 'err');
        refresh();
      } catch (err) {
        cmdNote.classList.add('danger-text');
        cmdNote.textContent = t(err.message);
      }
      check.disabled = false;
    }
  });
  cmdPanel.append(
    el('div', { class: 'field full' }, [
      el('label', { text: t(full.exitNode ? 'Run this on the foreign server as root' : 'Run this on the Iran server as root') }),
      cmd,
      el('div', { class: 'hint', text: full.exitNode ? 'The foreign node connects to this address in Iran.' : 'It takes Rathole from this panel (or GitHub), checks its hash, installs it in a folder of its own with the nexv-rathole service, opens the ports and lets this panel\'s key run its settings script. When it prints NEXV_RATHOLE_OK, press the button below.' })
    ]),
    el('button', { class: 'btn', style: 'grid-column:1/-1', html: `${icon('copy')} ${t('Copy the command')}`, onclick: () => copy(full.command) }),
    cmdNote, check
  );
  const m = modal({ title: full.exitNode ? 'Set up the foreign server' : 'Set up the Iran server', subtitle: `${full.name} · ${full.iranHost}`, body: wrap, width: 620 });
  closeIt = m.close;
}

async function renderNodes(view) {
  const box = el('section', { class: 'card nodes-card' });
  view.append(box);
  await paintNodes(box);
}

async function paintNodes(box) {
  box.innerHTML = '';
  const head = el('div', { class: 'nodes-head' }, [
    el('div', {}, [
      el('h3', { text: t('Servers') }),
      el('div', { class: 'faint', text: t('Other servers this panel sends traffic out through. Nothing but Xray and a small agent goes on them.') })
    ]),
    el('button', { class: 'btn primary', html: `${icon('plus')} ${t('Add server')}`, onclick: () => addNodeDialog(data, () => paintNodes(box)) })
  ]);
  const list = el('div', { class: 'nodes-list' }, [el('div', { class: 'skeleton', style: 'height:90px' })]);
  box.append(head, list);
  let data;
  try { data = await api.get('/nodes'); } catch (err) {
    list.innerHTML = '';
    list.append(el('div', { class: 'faint', text: err.message }));
    return;
  }
  list.innerHTML = '';
  if (!data.nodes.length) {
    list.append(el('div', { class: 'nodes-empty faint', text: t('No servers yet. Add one and it becomes an outbound you can send any inbound through.') }));
    return;
  }
  for (const n of data.nodes) list.append(nodeCard(n, data, () => paintNodes(box)));
  hydrateIcons(list);
}

function nodeMeter(label, used, total, text) {
  const pct = total ? Math.min(100, (used / total) * 100) : 0;
  return el('div', { class: 'node-meter' }, [
    el('div', { class: 'node-meter-top' }, [el('span', { text: t(label) }), el('b', { class: 'num', text })]),
    el('div', { class: `bar ${pct > 90 ? 'danger' : pct > 70 ? 'warn' : ''}`, html: `<i style="width:${Math.max(2, pct)}%"></i>` })
  ]);
}

// The installers own one service per remote host. Reuse that host's card
// instead of offering a second install that would replace its configuration.
function exitDialog(tun, data, refresh) {
  const node = data.node;
  const form = el('div', { class: 'form-grid' });
  const ip = formField(form, 'Panel public IPv4', el('input', {
    value: tun?.panelHost || data.panelHost || '', dir: 'ltr', readOnly: !!tun
  }), { full: true, hint: 'The foreign node connects to this address in Iran.' });
  const picks = el('div', { class: 'field full tunnel-inbounds' });
  for (const i of data.inbounds.filter(i => i.protocol !== 'mtproto' && i.active !== false)) {
    const on = el('input', { type: 'checkbox', value: i.id, checked: tun?.inboundIds.includes(i.id) });
    picks.append(el('label', { class: 'switch' }, [on, el('span', { class: 'track' }),
      el('span', { text: `${i.remark} · ${i.protocol}:${i.port}`, dir: 'auto' })]));
  }
  form.append(picks);
  modal({ title: 'Reverse exit (Rathole)', body: form, subtitle: 'Test before routing. Existing subscription addresses stay unchanged.',
    actions: [{ label: t('Save'), kind: 'primary', onClick: async close => {
      const inboundIds = [...picks.querySelectorAll('input:checked')].map(c => c.value);
      if (!inboundIds.length) return toast(t('Choose at least one inbound'), 'err');
      try {
        const saved = tun ? await api.put(`/reverse/${tun.id}`, { inboundIds, routed: tun.routed })
          : await api.post('/reverse', { exitNode: node.id, panelHost: ip.value.trim(), inboundIds, sshPort: node.ssh?.sshPort });
        close();
        refresh();
        if (!tun) reverseSetupDialog(saved, refresh);
      } catch (err) { toast(err.message, 'err'); }
    } }]
  });
}

function exitCard(row, data, refresh) {
  const url = '/reverse/' + row.id;
  const result = el('div', { class: 'hint', role: 'status' });
  const actions = el('div', { class: 'tunnel-actions' });
  function button(label, run, style = '') {
    actions.append(el('button', { class: 'btn ' + style, text: label, onclick: async () => {
      try { await run(); } catch (err) { result.textContent = err.message; }
    } }));
  }
  button('Inbounds', () => exitDialog(row, data, refresh));
  if (!row.routed) button('Set up the foreign server', () => reverseSetupDialog(row, refresh));
  if (row.installedAt) {
    button('Test', async () => {
      result.textContent = t('Testing…');
      const out = await api.post(url + '/test', {});
      result.textContent = out.ok ? t('Works') + ' · ' + out.ms + ' ms' : out.error || t('No answer');
    });
    button(row.routed ? 'Disconnect route' : 'Test and route', async () => {
      await api.put(url, { routed: !row.routed });
      refresh();
    }, 'primary');
  }
  if (!row.routed) button('Delete', () => confirmDialog(t('Remove this reverse exit from both servers?'), async () => {
    try {
      const out = await api.del(url);
      if (!['removed', 'never installed'].includes(out.remote)) toast(out.remote, 'err');
      refresh();
    } catch (err) { toast(err.message, 'err'); }
  }));
  return el('section', { class: 'card tunnel' }, [
    el('strong', { text: t('Reverse exit (Rathole)') + ' · ' + row.name }),
    el('span', { class: 'mono faint', dir: 'ltr', text: `${row.iranHost} → ${row.panelHost}:${row.tunnelPort} · Noise / TCP` }),
    el('div', { text: t(row.routed ? 'Routing enabled' : 'Routing off') + ' · ' +
      data.inbounds.filter(i => row.inboundIds.includes(i.id)).map(i => i.remark).join(', ') }),
    actions, result
  ]);
}

function nodeTunnelDialog(node) {
  const body = el('div', { class: 'node-tunnels' });
  const hostKey = value => String(value).trim().toLowerCase().replace(/^\[|\]$/g, '');
  const modes = [
    { title: 'Direct tunnel', hint: 'Panel in Iran, selected server abroad', path: '/tunnels',
      field: 'host', card: tunnelCard, edit: tunnelDialog },
    { title: 'Reverse exit (Rathole)', hint: 'Panel in Iran, selected server abroad', path: '/reverse',
      exit: true, card: exitCard, edit: exitDialog },
    { title: 'Reverse tunnel (Rathole)', hint: 'Panel abroad, selected server in Iran', path: '/reverse',
      field: 'iranHost', card: reverseCard, edit: reverseDialog }
  ];
  modal({ title: t('Tunnel') + ' · ' + node.name, subtitle: node.host, body, width: 720 });
  const initial = new Map();
  for (const mode of modes) {
    const content = el('div', { class: 'node-tunnel-list' });
    body.append(el('section', {}, [
      el('strong', { text: t(mode.title) }),
      el('div', { class: 'hint', text: t(mode.hint) }), content
    ]));
    let revision = 0;
    async function refresh() {
      const current = ++revision;
      content.replaceChildren(el('span', { class: 'faint', text: t('Loading…') }));
      try {
        if (current === 1 && !initial.has(mode.path)) initial.set(mode.path, api.get(mode.path));
        const data = { ...await (current === 1 ? initial.get(mode.path) : api.get(mode.path)) };
        if (current !== revision || !body.isConnected) return;
        data.node = node;
        const list = data.tunnels.filter(row => mode.exit ? row.exitNode === node.id : !row.exitNode && hostKey(row[mode.field]) === hostKey(node.host));
        content.replaceChildren();
        if (!list.length) {
          content.append(el('button', { class: 'btn', text: t('New tunnel'),
            onclick: () => {
              if (mode.edit === reverseDialog) return confirmDialog(t('Only continue if the selected node is in Iran and your panel is abroad.'), () => mode.edit(null, data, refresh));
              mode.edit(null, data, refresh);
            } }));
        }
        for (const row of list) {
          const card = mode.card(row, data, refresh);
          if (!mode.exit) card.querySelector('.tunnel-actions').prepend(el('button', {
            class: 'btn', text: t('Inbounds'), onclick: () => mode.edit(row, data, refresh)
          }));
          content.append(card);
        }
        hydrateIcons(content);
      } catch (err) {
        if (current !== revision) return;
        content.replaceChildren(el('span', { class: 'danger', text: err.message }),
          el('button', { class: 'btn', text: t('Retry'), onclick: refresh }));
      }
    }
    refresh();
  }
}

function nodeCard(n, data, refresh) {
  const st = n.status;
  const live = n.online && st;
  const card = el('div', { class: `node ${live ? 'on' : 'off'}` });
  const facts = [n.host, n.hostname && n.hostname !== n.host ? n.hostname : null].filter(Boolean).join(' · ');
  card.append(el('div', { class: 'node-top' }, [
    el('span', { class: `live-dot ${live ? 'on' : ''}` }),
    el('div', { class: 'node-id' }, [
      el('strong', { class: 'user-text', text: n.name }),
      el('span', { class: 'faint mono', dir: 'ltr', text: facts })
    ]),
    live && n.ping != null ? el('span', { class: 'chip', dir: 'ltr', text: `${n.ping} ms` }) : null,
    el('span', { class: `chip ${live ? 'ok' : 'danger'}`, html: `<i></i>${t(live ? 'Online' : 'Not answering')}` })
  ]));

  if (live) {
    const m = st.memory || {};
    const dk = st.disk || {};
    card.append(el('div', { class: 'node-meters' }, [
      nodeMeter('Processor', st.cpu || 0, 100, `${Math.round(st.cpu || 0)}%`),
      nodeMeter('Memory', m.used || 0, m.total || 0, `${bytes(m.used || 0)} / ${bytes(m.total || 0)}`),
      nodeMeter('Disk', dk.used || 0, dk.total || 0, `${bytes(dk.used || 0)} / ${bytes(dk.total || 0)}`)
    ]));
    const xr = st.xray || {};
    card.append(el('div', { class: 'node-facts' }, [
      el('span', {}, [t('Xray'), ' ', el('b', { class: xr.active ? 'ok-text' : 'bad-text', text: xr.active ? (xr.version || t('running')) : t('stopped') })]),
      el('span', {}, [t('Traffic'), ' ', el('b', { class: 'num', dir: 'ltr', text: `↓ ${bytes((st.network || {}).rx || 0)}  ↑ ${bytes((st.network || {}).tx || 0)}` })]),
      el('span', {}, [t('Up for'), ' ', el('b', { text: duration(st.uptime || 0) })]),
      el('span', { class: 'faint', text: `${st.os || ''} · ${st.cores || 1} ${t('cores')}` })
    ]));
  } else {
    card.append(el('div', { class: 'node-down faint', text: n.lastSeen
      ? `${t('Last answered')} ${ago(n.lastSeen)}. ${t('Is the server on, and is nexv-node running there?')}`
      : t('It has not answered yet. Is the server on, and is nexv-node running there?') }));
  }

  if (n.agentOld) {
    card.append(el('div', { class: 'notice', text: t('This server has the first version of the agent. Run the install command on it once more (it keeps the same code) - after that the panel updates it by itself.') }));
  }
  card.append(nodePasswordCard(n));

  const act = (name, label, ask) => async () => {
    const go = async () => {
      try {
        const out = await api.post(`/nodes/${n.id}/action`, { action: name });
        toast(name === 'clean' && out.done ? `${t('Done')}: ${out.done.map((x) => t(x)).join('، ')}` : t('Done'));
        if (name !== 'reboot') refresh();
      } catch (err) { toast(err.message, 'err'); }
    };
    if (ask) return confirmDialog(t(ask), go);
    return go();
  };

  card.append(el('div', { class: 'node-actions' }, [
    el('button', {
      class: `btn ${n.hasOutbound ? '' : 'primary'}`,
      html: `${icon('outbounds')} ${t(n.hasOutbound ? 'Send an inbound through it' : 'Use as outbound')}`,
      onclick: () => nodeOutboundDialog(n, data, refresh)
    }),
    el('button', { class: 'btn', html: `${icon('tunnel')} ${t('Tunnel')}`, onclick: () => nodeTunnelDialog(n) }),
    live ? el('button', { class: 'btn ghost', html: `${icon('sparkle')} ${t('Clean up')}`, onclick: act('clean') }) : null,
    popupMenu([
      live ? { label: 'Restart Xray', onClick: act('restart-xray') } : null,
      live ? { label: 'Update Xray', onClick: act('update-xray', null, 'Download the latest Xray onto this server and restart it? Connections through it drop for a moment.') } : null,
      live ? { label: 'Reboot the server', onClick: act('reboot', null, 'Reboot this server? Everything going through it stops until it is back, usually a minute.') } : null,
      { label: 'Rename', onClick: () => renameNode(n, refresh) },
      'sep',
      { label: 'Remove', danger: true, onClick: () => removeNodeDialog(n, refresh) }
    ], { class: 'btn icon ghost', html: icon('menu'), title: 'More actions' })
  ]));
  return card;
}

/**
 * The dashboard's "Server password" card, for this server: the same card, at
 * this server's addresses. Folded like the one on the dashboard, and it stays
 * open across a redraw once opened.
 */
function nodePasswordCard(n) {
  const folded = foldCard(passwordCard(`/nodes/${n.id}`));
  const head = folded.firstElementChild;
  if (nodeSshOpen.has(n.id)) {
    folded.classList.add('open');
    head.setAttribute('aria-expanded', 'true');
  }
  const remember = () => {
    if (folded.classList.contains('open')) nodeSshOpen.add(n.id); else nodeSshOpen.delete(n.id);
  };
  head.addEventListener('click', remember);
  head.addEventListener('keydown', remember);
  return folded;
}
const nodeSshOpen = new Set();

function addNodeDialog(data, done) {
  const { wrap, panels } = tabbed([t('Automatic (SSH)'), t('With a code')]);
  const [sshPanel, codePanel] = Object.values(panels);

  /* -- over SSH -- */
  const sshName = formField(sshPanel, 'Name', el('input', { placeholder: t('for example France') }));
  const host = formField(sshPanel, 'Server address', el('input', { placeholder: '203.0.113.7', dir: 'ltr', autocomplete: 'off' }));
  const sshPort = formField(sshPanel, 'SSH port', el('input', { type: 'number', value: 22, dir: 'ltr' }));
  const user = formField(sshPanel, 'Username', el('input', { value: 'root', dir: 'ltr', autocomplete: 'off' }));
  const pass = formField(sshPanel, 'Password', el('input', { type: 'password', dir: 'ltr', autocomplete: 'new-password' }), {
    full: true, hint: 'Used once to install, then forgotten - it is not saved anywhere.'
  });
  const sshNote = el('div', { class: 'hint', style: 'grid-column:1/-1' });
  const sshGo = el('button', {
    class: 'btn primary', style: 'grid-column:1/-1', text: t('Install and connect'),
    onclick: async () => {
      if (!host.value.trim() || !pass.value) return toast(t('Fill in the address and the password'), 'err');
      sshGo.disabled = true;
      sshNote.className = 'hint';
      sshNote.textContent = t('Connecting…');
      let job;
      try {
        job = (await api.post('/nodes/ssh', {
          host: host.value.trim(), port: Number(sshPort.value) || 22, user: user.value.trim() || 'root',
          password: pass.value, name: sshName.value.trim()
        })).job;
      } catch (err) { sshGo.disabled = false; sshNote.textContent = err.message; return; }
      pass.value = '';
      const tick = async () => {
        let st;
        try { st = await api.get(`/nodes/jobs/${job}`); } catch (err) { st = { state: 'failed', error: err.message }; }
        if (st.state === 'running') {
          sshNote.textContent = `${t('Installing on the server…')} ${st.seconds || 0}s`;
          return setTimeout(tick, 2000);
        }
        sshGo.disabled = false;
        if (st.state === 'done') {
          close();
          toast(`${st.node.name}: ${t('connected')}`);
          done();
          return;
        }
        sshNote.className = 'hint bad-text';
        sshNote.textContent = st.error || t('It did not work');
      };
      tick();
    }
  });
  sshPanel.append(sshNote, sshGo);

  /* -- with a code -- */
  const cmd = data && data.installCommand;
  codePanel.append(
    el('div', { class: 'node-step', style: 'grid-column:1/-1' }, [
      el('b', { text: `1. ${t('On the new server, as root, run:')}` }),
      el('div', { class: 'node-cmd mono', dir: 'ltr', text: cmd }),
      el('button', { class: 'btn', html: `${icon('copy')} ${t('Copy')}`, onclick: () => copy(cmd) })
    ]),
    el('b', { style: 'grid-column:1/-1', text: `2. ${t('Paste the code it prints at the end:')}` })
  );
  const code = formField(codePanel, 'Connect code', el('textarea', { rows: 3, dir: 'ltr', placeholder: 'nexv-node:…', spellcheck: 'false' }), { full: true });
  const codeName = formField(codePanel, 'Name', el('input', { placeholder: t('for example France') }), { full: true });
  const codeGo = el('button', {
    class: 'btn primary', style: 'grid-column:1/-1', text: t('Connect'),
    onclick: async () => {
      try {
        const out = await api.post('/nodes', { code: code.value, name: codeName.value.trim() });
        close();
        toast(`${out.node.name}: ${t(out.again ? 'reconnected' : 'connected')}`);
        done();
      } catch (err) { toast(err.message, 'err'); }
    }
  });
  codePanel.append(codeGo);

  let close = () => {};
  const dialog = modal({
    title: 'Add server',
    subtitle: 'Xray and a small agent are installed on it; the panel then shows its figures and can use it as an outbound.',
    body: el('div', { class: 'node-add' }, [wrap]),
    width: 600,
    actions: [],
    onClose: () => { pass.value = ''; }
  });
  close = dialog.close;
}

function nodeOutboundDialog(n, data, refresh) {
  const options = [{ value: '', label: t('No inbound - just make the outbound (route to it yourself)') }]
    .concat((data.inbounds || []).map((i) => ({ value: i.id, label: i.label })));
  const pick = selectOf(options, '');
  const form = el('div', { class: 'form-grid' });
  formField(form, 'Send this inbound through it', pick, {
    full: true,
    hint: 'Everyone who connects to the chosen inbound goes out to the internet from this server. Rules that sent that inbound elsewhere are switched off, not deleted.'
  });
  modal({
    title: `${t('Use as outbound')}: ${n.name}`,
    body: form,
    width: 520,
    actions: [{
      label: 'Apply', kind: 'primary',
      onClick: async (close) => {
        try {
          const out = await api.post(`/nodes/${n.id}/outbound`, { inboundId: pick.value || undefined });
          close();
          toast(out.rule ? `${t('Done')}: ${out.rule.name}` : `${t('Outbound ready')}: ${out.outbound.tag}`);
          render();
        } catch (err) { toast(err.message, 'err'); }
      }
    }]
  });
}

function renameNode(n, refresh) {
  const input = el('input', { value: n.name });
  const form = el('div', { class: 'form-grid' });
  formField(form, 'Name', input, { full: true });
  modal({
    title: 'Rename', body: form, width: 420,
    actions: [{ label: 'Save', kind: 'primary', onClick: async (close) => {
      try { await api.put(`/nodes/${n.id}`, { name: input.value }); close(); refresh(); } catch (err) { toast(err.message, 'err'); }
    } }]
  });
}

function removeNodeDialog(n, refresh) {
  const wipe = el('input', { type: 'checkbox', checked: n.online ? 'checked' : undefined });
  const body = el('div', {}, [
    el('p', { class: 'muted', text: n.hasOutbound
      ? t('Its outbound and the routing rules that use it are removed too; those inbounds go straight out of this server again.')
      : t('The panel forgets this server.') }),
    el('label', { class: 'switch-row', style: 'display:flex;gap:10px;align-items:center;margin-top:10px' }, [
      wipe, el('span', { text: t('Also remove Xray and the agent from the server') })
    ])
  ]);
  modal({
    title: `${t('Remove')} ${n.name}?`, body, width: 480,
    actions: [{ label: 'Remove', kind: 'danger', onClick: async (close) => {
      try {
        const out = await api.del(`/nodes/${n.id}${wipe.checked ? '?uninstall=1' : ''}`);
        close();
        toast(wipe.checked && !out.uninstalled ? t('Removed here; the server could not be reached to clean it') : t('Removed'));
        render();
      } catch (err) { toast(err.message, 'err'); }
    } }]
  });
}

function outboundForm(existing) {
  const v = existing || {};
  const form = el('div', { class: 'form-grid' });
  const protocols = (state.protocols && state.protocols.outbound) || ['freedom'];

  const input = (label, value, opts = {}) => {
    const control = opts.options
      ? selectOf(opts.options, value)
      : el('input', { type: opts.type || 'text', value: value ?? '', placeholder: opts.placeholder || '' });
    return formField(form, label, control, opts);
  };

  const tag = input('Tag', v.tag || 'proxy', { hint: 'Referenced by routing rules' });
  const protocol = input('Protocol', v.protocol || 'freedom', {
    options: protocols.map((p) => ({ value: p, label: PROTOCOL_LABELS[p] || p }))
  });
  const address = input('Server address', v.address || '');
  const port = input('Server port', v.port || 443, { type: 'number' });
  const uuid = input('UUID', v.uuid || '', { full: true });
  const username = input('Username', v.username || '');
  const password = input('Password', v.password || '');
  /* every cipher Xray speaks, and whatever a pasted link named on top - a
     list that lacks it would quietly put the first one in its place */
  const ciphers = ['aes-128-gcm', 'aes-256-gcm', 'chacha20-ietf-poly1305', 'xchacha20-ietf-poly1305',
    '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305', 'none'];
  if (v.method && !ciphers.includes(v.method)) ciphers.push(v.method);
  const method = input('Cipher', v.method || 'aes-256-gcm', { options: ciphers });
  /* VLESS encryption: the far server's mlkem768x25519plus... string when it asks
     for one. Saying none to a server that wants it gets nothing back. */
  const vlessEncryption = input('VLESS encryption', v.vlessEncryption || '', {
    full: true, placeholder: 'none', hint: 'Leave empty for none; a pasted link fills it in'
  });
  const flow = input('Flow', v.flow || '', { options: [{ value: '', label: 'No flow' }, { value: 'xtls-rprx-vision', label: 'xtls-rprx-vision' }] });
  const network = input('Transport', v.network || 'tcp', {
    options: [
      { value: 'tcp', label: 'TCP' }, { value: 'ws', label: 'WebSocket' },
      { value: 'grpc', label: 'gRPC' }, { value: 'httpupgrade', label: 'HTTPUpgrade' },
      { value: 'xhttp', label: 'XHTTP' }, { value: 'kcp', label: 'mKCP' }
    ]
  });
  const security = input('Security', v.security || 'none', {
    options: [
      { value: 'none', label: 'None' }, { value: 'tls', label: 'TLS' },
      { value: 'reality', label: 'REALITY' }
    ]
  });
  const xhttpMode = input('XHTTP mode', v.xhttpMode || 'auto', {
    options: ['auto', 'packet-up', 'stream-up', 'stream-one']
  });
  const wsPath = input('Path', v.wsPath || '/');
  const wsHost = input('Host header', v.wsHost || '');
  const grpcService = input('gRPC service name', v.grpcServiceName || '');
  const sni = input('SNI', v.sni || '', { hint: 'The name to ask the far server for' });
  const fingerprint = input('Fingerprint', v.fingerprint || 'chrome', {
    options: ['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', 'random', 'randomized']
  });
  const alpn = input('ALPN', (v.alpn || []).join(','), { placeholder: 'h2,http/1.1' });
  const verifyName = input('Verify certificate by name', v.verifyPeerCertByName || '', {
    hint: 'When the certificate carries a name other than the SNI'
  });
  const pinnedCert = input('Pinned certificate SHA-256', (v.pinnedPeerCertSha256 || []).join(','), {
    full: true, hint: 'Hex hashes, comma separated'
  });
  const allowInsecure = el('input', { type: 'checkbox' });
  allowInsecure.checked = !!v.allowInsecure;
  formField(form, 'Certificate', el('label', { class: 'switch' }, [
    allowInsecure, el('span', { class: 'track' }),
    el('span', { class: 'muted', text: 'Accept one that does not verify' })
  ]));

  /* the far server's REALITY details: its public key and one of its short ids.
     The other server shows both on the inbound that this one dials. */
  const realityPublicKey = input('REALITY public key', v.realityPublicKey || '', {
    full: true, hint: 'From the other server\u2019s inbound - its public key, not the private one'
  });
  const realityShortId = input('REALITY short id', v.realityShortId || '');
  const realitySpiderX = input('SpiderX', v.realitySpiderX || '/');
  const domainStrategy = input('Domain strategy', v.domainStrategy || 'AsIs', {
    options: ['AsIs', 'UseIP', 'UseIPv4', 'UseIPv6']
  });
  const blackholeResponse = input('Blackhole response', v.blackholeResponse || 'none', {
    options: ['none', 'http']
  });
  const wgPrivateKey = input('WireGuard private key', v.wgPrivateKey || '', { full: true });
  const wgPeerPublicKey = input('Peer public key', v.wgPeerPublicKey || '', { full: true });
  const wgAddress = input('Local addresses', (v.wgAddress || ['10.0.0.2/32']).join(','), { full: true });
  const wgMtu = input('MTU', v.wgMtu || 1420, { type: 'number' });

  const fieldOf = (control) => control.closest('.field');
  const show = (nodes, on) => nodes.forEach((n) => n.classList.toggle('hidden', !on));
  const groups = {
    server: [fieldOf(address), fieldOf(port)],
    uuid: [fieldOf(uuid)],
    userpass: [fieldOf(username), fieldOf(password)],
    passwordOnly: [fieldOf(password)],
    ss: [fieldOf(method)],
    flow: [fieldOf(flow), fieldOf(vlessEncryption)],
    stream: [fieldOf(network), fieldOf(security)],
    ws: [fieldOf(wsPath), fieldOf(wsHost)],
    xhttp: [fieldOf(xhttpMode)],
    grpc: [fieldOf(grpcService)],
    tls: [fieldOf(sni), fieldOf(fingerprint), allowInsecure.closest('.field')],
    tlsOnly: [fieldOf(alpn), fieldOf(verifyName), fieldOf(pinnedCert)],
    reality: [fieldOf(realityPublicKey), fieldOf(realityShortId), fieldOf(realitySpiderX)],
    freedom: [fieldOf(domainStrategy)],
    blackhole: [fieldOf(blackholeResponse)],
    wg: [fieldOf(wgPrivateKey), fieldOf(wgPeerPublicKey), fieldOf(wgAddress), fieldOf(wgMtu)]
  };

  const sync = () => {
    const p = protocol.value;
    const proxyLike = ['vless', 'vmess', 'trojan', 'shadowsocks', 'socks', 'http'].includes(p);
    const net = network.value;

    show(groups.server, proxyLike || p === 'wireguard');
    show(groups.uuid, p === 'vless' || p === 'vmess');
    show(groups.userpass, p === 'socks' || p === 'http');
    show(groups.passwordOnly, p === 'trojan' || p === 'shadowsocks' || p === 'socks' || p === 'http');
    show(groups.ss, p === 'shadowsocks');
    show(groups.flow, p === 'vless');
    show(groups.stream, proxyLike);
    show(groups.ws, proxyLike && (net === 'ws' || net === 'httpupgrade' || net === 'xhttp'));
    show(groups.xhttp, proxyLike && net === 'xhttp');
    show(groups.grpc, proxyLike && net === 'grpc');
    show(groups.tls, proxyLike && (security.value === 'tls' || security.value === 'reality'));
    show(groups.reality, proxyLike && security.value === 'reality');
    // a certificate that does not verify is a TLS idea; REALITY has no such thing
    show([allowInsecure.closest('.field')], proxyLike && security.value === 'tls');
    show(groups.tlsOnly, proxyLike && security.value === 'tls');
    show(groups.freedom, p === 'freedom');
    show(groups.blackhole, p === 'blackhole');
    show(groups.wg, p === 'wireguard');
  };
  [protocol, network, security].forEach((c) => c.addEventListener('change', sync));
  sync();

  /* everything the form currently holds, whether or not it has been saved */
  const draft = () => ({
    tag: tag.value.trim() || 'probe',
    protocol: protocol.value,
    address: address.value.trim(),
    port: Number(port.value),
    uuid: uuid.value.trim(),
    username: username.value.trim(),
    password: password.value,
    method: method.value,
    flow: flow.value,
    network: network.value,
    security: security.value,
    wsPath: wsPath.value,
    wsHost: wsHost.value,
    grpcServiceName: grpcService.value,
    xhttpMode: xhttpMode.value,
    sni: sni.value,
    fingerprint: fingerprint.value,
    allowInsecure: allowInsecure.checked,
    alpn: alpn.value,
    verifyPeerCertByName: verifyName.value.trim(),
    pinnedPeerCertSha256: pinnedCert.value,
    vlessEncryption: vlessEncryption.value.trim() === 'none' ? '' : vlessEncryption.value.trim(),
    realityPublicKey: realityPublicKey.value.trim(),
    realityShortId: realityShortId.value.trim(),
    realitySpiderX: realitySpiderX.value.trim() || '/',
    domainStrategy: domainStrategy.value,
    blackholeResponse: blackholeResponse.value,
    wgPrivateKey: wgPrivateKey.value.trim(),
    wgPeerPublicKey: wgPeerPublicKey.value.trim(),
    wgAddress: wgAddress.value,
    wgMtu: Number(wgMtu.value)
  });

  /*
   * Try it for real before committing to it. The panel starts a throwaway Xray
   * carrying only this outbound and fetches one URL through it, so what comes
   * back is what a chained server would actually get - not a ping to an address
   * that answers whether or not the proxy behind it works.
   */
  const result = el('div', { class: 'hint', style: 'margin-top:2px' });
  const testKey = el('button', {
    class: 'btn', type: 'button', html: `${icon('refresh')} Test this outbound`,
    onclick: async () => {
      testKey.disabled = true;
      result.className = 'hint';
      result.textContent = 'Trying it…';
      try {
        const answer = await api.post('/outbounds/test', draft());
        if (answer.ok) {
          result.className = 'hint ok-text';
          result.textContent = `Works — ${answer.ms} ms to ${answer.through} (HTTP ${answer.status})`;
        } else {
          result.className = 'hint bad-text';
          result.textContent = answer.error;
        }
      } catch (err) {
        result.className = 'hint bad-text';
        result.textContent = err.message;
      } finally {
        testKey.disabled = false;
      }
    }
  });
  form.append(el('div', { class: 'field full' }, [
    el('div', { class: 'row' }, [testKey]),
    result
  ]));

  modal({
    title: existing ? 'Edit outbound' : 'New outbound',
    subtitle: 'Outbounds are selected by routing rules, by tag.',
    body: form,
    width: 680,
    actions: [{
      label: existing ? 'Save changes' : 'Create outbound',
      kind: 'primary',
      onClick: async (close) => {
        const payload = {
          tag: tag.value.trim(),
          protocol: protocol.value,
          address: address.value.trim(),
          port: Number(port.value),
          uuid: uuid.value.trim(),
          username: username.value.trim(),
          password: password.value,
          method: method.value,
          flow: flow.value,
          network: network.value,
          security: security.value,
          wsPath: wsPath.value,
          wsHost: wsHost.value,
          grpcServiceName: grpcService.value,
          xhttpMode: xhttpMode.value,
          sni: sni.value,
          fingerprint: fingerprint.value,
          allowInsecure: allowInsecure.checked,
          alpn: alpn.value,
          verifyPeerCertByName: verifyName.value.trim(),
          pinnedPeerCertSha256: pinnedCert.value,
          vlessEncryption: vlessEncryption.value.trim() === 'none' ? '' : vlessEncryption.value.trim(),
          realityPublicKey: realityPublicKey.value.trim(),
          realityShortId: realityShortId.value.trim(),
          realitySpiderX: realitySpiderX.value.trim() || '/',
          domainStrategy: domainStrategy.value,
          blackholeResponse: blackholeResponse.value,
          wgPrivateKey: wgPrivateKey.value.trim(),
          wgPeerPublicKey: wgPeerPublicKey.value.trim(),
          wgAddress: wgAddress.value,
          wgMtu: Number(wgMtu.value)
        };
        try {
          if (existing && existing.id) await api.put(`/outbounds/${existing.id}`, payload);
          else await api.post('/outbounds', payload);
          close();
          toast('Outbound saved');
          render();
        } catch (err) {
          toast(err.message, 'err');
        }
      }
    }]
  });
}

/* ------------------------------ page: routing ---------------------------- */

async function renderRouting(view) {
  const wrap = tableShell(view, {
    intro: 'Rules are evaluated top to bottom; the first match decides the outbound.',
    addLabel: 'New rule',
    onAdd: () => routingForm(null)
  });

  const data = await api.get('/routing');
  state.routing = data.rules;

  // default route / domain strategy sit above the rule list
  const defaultSel = selectOf(data.outboundTags, data.defaultOutbound);
  const strategySel = selectOf(['AsIs', 'IPIfNonMatch', 'IPOnDemand'], data.domainStrategy);
  const controls = el('div', { class: 'card' }, [
    el('div', { class: 'form-grid' }, [
      el('div', { class: 'field' }, [
        el('label', { text: 'Default outbound' }), defaultSel,
        el('div', { class: 'hint', text: 'Used when no rule matches' })
      ]),
      el('div', { class: 'field' }, [
        el('label', { text: 'Domain strategy' }), strategySel,
        el('div', { class: 'hint', text: 'How domains are resolved before matching IP rules' })
      ])
    ]),
    el('button', {
      class: 'btn primary', text: 'Save routing options',
      onclick: async () => {
        try {
          await api.put('/settings', { defaultOutbound: defaultSel.value, domainStrategy: strategySel.value });
          toast('Routing options saved');
          render();
        } catch (err) { toast(err.message, 'err'); }
      }
    })
  ]);
  view.insertBefore(controls, wrap);

  /* switching to a rule's backup outbounds when its own goes down. It takes
     effect as soon as it is flipped, the way a switch is expected to. */
  const failover = el('input', { type: 'checkbox' });
  failover.checked = data.failover !== false;
  failover.addEventListener('change', async () => {
    failover.disabled = true;
    try {
      await api.put('/settings', { routingFailover: failover.checked });
      toast(failover.checked ? 'Automatic switching is on' : 'Automatic switching is off');
    } catch (err) {
      failover.checked = !failover.checked;
      toast(err.message, 'err');
    } finally { failover.disabled = false; }
  });
  view.insertBefore(el('div', { class: 'card' }, [
    el('label', { class: 'switch' }, [
      failover, el('span', { class: 'track' }),
      el('span', { html: `<strong>${t('Switch outbounds automatically')}</strong>` })
    ]),
    el('div', { class: 'hint', style: 'margin-top:6px', text: 'A rule with backup outbounds moves its traffic to the quickest one that still answers when its own goes down, and back when it returns. Off: every rule uses its own outbound only.' })
  ]), wrap);
  view.insertBefore(el('div', { class: 'section-title', text: 'Rules' }), wrap);

  if (!state.routing.length) {
    return emptyState(wrap, 'No routing rules. Everything follows the default outbound.');
  }

  const move = async (index, delta) => {
    const order = state.routing.map((r) => r.id);
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    try {
      await api.post('/routing/reorder', { order });
      render();
    } catch (err) { toast(err.message, 'err'); }
  };

  const table = el('table');
  table.innerHTML = `<thead><tr>
    <th>#</th><th>Name</th><th>Match</th><th>Outbound</th><th>Status</th><th></th>
  </tr></thead>`;
  const tbody = el('tbody');

  state.routing.forEach((rule, index) => {
    const conditions = [
      rule.domain && `domain: ${rule.domain}`,
      rule.ip && `ip: ${rule.ip}`,
      rule.port && `port: ${rule.port}`,
      rule.source && `source: ${rule.source}`,
      rule.network && `network: ${rule.network}`,
      rule.protocol && `protocol: ${rule.protocol}`,
      rule.inboundTag && `inbound: ${rule.inboundTag}`,
      rule.user && `user: ${rule.user}`
    ].filter(Boolean);

    tbody.append(el('tr', {}, [
      el('td', { class: 'muted mono', text: String(index + 1) }),
      el('td', {}, [el('strong', { text: rule.name })]),
      el('td', { class: 'muted', style: 'max-width:320px' }, [
        el('div', { class: 'mono', style: 'white-space:normal', text: conditions.join('  ·  ') })
      ]),
      el('td', {}, [el('div', { class: 'row', style: 'gap:4px;flex-wrap:wrap' }, [
        el('span', { class: 'chip brand', text: rule.outboundTag }),
        ...(rule.backupTags || []).map((tag) => el('span', { class: 'chip', title: 'Backup', text: `\u21b3 ${tag}` }))
      ])]),
      el('td', {}, [el('span', {
        class: `chip ${rule.enable === false ? '' : 'ok'}`,
        html: `<i></i>${rule.enable === false ? 'Disabled' : 'Enabled'}`
      })]),
      el('td', {}, [el('div', { class: 'row-actions' }, [
        el('button', { class: 'btn icon ghost', title: 'Move up', html: icon('up'), onclick: () => move(index, -1) }),
        el('button', { class: 'btn icon ghost', title: 'Move down', html: icon('down'), onclick: () => move(index, 1) }),
        el('button', { class: 'btn icon ghost', title: 'Edit', html: icon('edit'), onclick: () => routingForm(rule, data.outboundTags, data.inboundTags) }),
        el('button', {
          class: 'btn icon ghost', title: 'Enable / disable', html: icon('power'),
          onclick: async () => { await api.post(`/routing/${rule.id}/toggle`); render(); }
        }),
        el('button', {
          class: 'btn icon danger', title: 'Delete', html: icon('trash'),
          onclick: () => confirmDialog(`Delete rule "${rule.name}"?`, async () => {
            try {
              await api.del(`/routing/${rule.id}`);
              toast('Rule deleted');
              render();
            } catch (err) { toast(err.message, 'err'); }
          })
        })
      ])])
    ]));
  });
  table.append(tbody);
  mountTable(wrap, table);
}

async function routingForm(existing, tags, inbounds) {
  const v = existing || {};
  let outboundTags = tags;
  let inboundTags = inbounds;
  if (!outboundTags || !inboundTags) {
    const data = await api.get('/routing');
    outboundTags = outboundTags || data.outboundTags;
    inboundTags = inboundTags || data.inboundTags;
  }
  const form = el('div', { class: 'form-grid' });

  const name = formField(form, 'Rule name', el('input', { value: v.name || 'rule-1' }));
  const outboundTag = formField(form, 'Send matching traffic to', selectOf(outboundTags, v.outboundTag || 'direct'));
  /*
   * The backups, in the order they were ticked. When the outbound above stops
   * answering the traffic moves to one of these on its own - as long as the
   * switch on the Routing page is on.
   */
  let backups = (v.backupTags || []).filter((tag) => outboundTags.includes(tag));
  const backupPick = el('div', { class: 'chips' });
  const drawBackups = () => {
    backups = backups.filter((tag) => tag !== outboundTag.value);
    backupPick.replaceChildren(...outboundTags.filter((tag) => tag !== outboundTag.value).map((tag) => {
      const box = el('input', { type: 'checkbox', value: tag });
      box.checked = backups.includes(tag);
      box.addEventListener('change', () => {
        backups = box.checked ? backups.concat(tag) : backups.filter((x) => x !== tag);
      });
      return el('label', {}, [box, tag]);
    }));
  };
  drawBackups();
  outboundTag.addEventListener('change', drawBackups);
  formField(form, 'If it goes down, switch to', backupPick, {
    full: true, hint: 'Optional. Tick one or more outbounds to fall back on.'
  });
  const domain = formField(form, 'Domains', el('input', { value: v.domain || '', placeholder: 'geosite:category-ads-all, example.com' }),
    { full: true, hint: 'Comma separated. Supports geosite:, domain:, full: and regexp: prefixes.' });
  const ip = formField(form, 'IP ranges', el('input', { value: v.ip || '', placeholder: 'geoip:ir, 1.1.1.1/32' }),
    { full: true, hint: 'Comma separated. Supports geoip: prefixes and CIDRs.' });
  const port = formField(form, 'Destination ports', el('input', { value: v.port || '', placeholder: '443 or 1000-2000' }));
  const sourcePort = formField(form, 'Source ports', el('input', { value: v.sourcePort || '' }));
  const network = formField(form, 'Network', selectOf([{ value: '', label: 'Any' }, 'tcp', 'udp', 'tcp,udp'], v.network || ''));
  const protocol = formField(form, 'Protocols', el('input', { value: v.protocol || '', placeholder: 'http, tls, bittorrent' }));
  const source = formField(form, 'Source IPs', el('input', { value: v.source || '' }), { full: true });
  /*
   * The inbounds themselves, not a tag to be remembered and retyped. A tag is
   * generated - inbound-2053-a1b2 - so typing it by hand is how a rule ends up
   * matching nothing at all with no sign of why.
   */
  const chosen = String(v.inboundTag || '').split(',').map((x) => x.trim()).filter(Boolean);
  const inboundPick = el('div', { class: 'chips' });
  for (const entry of (inboundTags || [])) {
    const box = el('input', { type: 'checkbox', value: entry.tag });
    box.checked = chosen.includes(entry.tag);
    inboundPick.append(el('label', { title: entry.tag }, [box, entry.label]));
  }
  const inboundTag = el('input', { value: v.inboundTag || '', placeholder: 'or type tags, comma separated' });
  inboundPick.addEventListener('change', () => {
    inboundTag.value = Array.from(inboundPick.querySelectorAll('input:checked')).map((i) => i.value).join(',');
  });
  formField(form, 'Only from these inbounds', el('div', {}, [
    (inboundTags || []).length ? inboundPick : el('div', { class: 'hint', text: 'No inbounds yet.' }),
    el('div', { style: 'margin-top:8px' }, [inboundTag])
  ]), { full: true, hint: 'Leave everything unticked to match traffic from any inbound.' });
  const user = formField(form, 'Users', el('input', { value: v.user || '' }), { full: true, hint: 'Client emails as shown in the Xray config' });

  modal({
    title: existing ? 'Edit rule' : 'New routing rule',
    subtitle: 'Fill in at least one condition. Empty fields are ignored.',
    body: form,
    width: 680,
    actions: [{
      label: existing ? 'Save changes' : 'Create rule',
      kind: 'primary',
      onClick: async (close) => {
        const payload = {
          name: name.value.trim(),
          outboundTag: outboundTag.value,
          backupTags: backups,
          domain: domain.value,
          ip: ip.value,
          port: port.value,
          sourcePort: sourcePort.value,
          network: network.value,
          protocol: protocol.value,
          source: source.value,
          inboundTag: inboundTag.value,
          user: user.value
        };
        try {
          if (existing) await api.put(`/routing/${existing.id}`, payload);
          else await api.post('/routing', payload);
          close();
          toast('Rule saved');
          render();
        } catch (err) {
          toast(err.message, 'err');
        }
      }
    }]
  });
}

/* ----------------------------- page: settings ---------------------------- */

/*
 * Settings used to be one column you scrolled: panel, TLS, backup, account and
 * the whole event log, one after the other. It is six short pages behind tabs
 * now, the way the Bot page is laid out, so nothing has to be scrolled past to
 * reach something else.
 */
const SETTINGS_TABS = ['General', 'Access', 'Limits', 'Config names', 'TLS', 'Firewall', 'DDoS', 'Theme', 'Backup', 'Account', 'Logs'];

/*
 * The flood guard: one switch, three levels, and who it has banned.
 *
 * Built for the moment somebody is flooding the server and every config has
 * gone dead - so the switch is the first thing on the tab, the levels have
 * names rather than numbers, and the banned list says how long each address
 * has left and can let one go.
 */
/**
 * Everything recorded about one attacking address, with who owns it.
 *
 * Says plainly which parts are the server's own observations, which come
 * from the internet registry, and which are an estimate - because this is
 * what somebody will hand to the police, and an overstated report is worse
 * than a short one.
 */
async function showAttacker(ip) {
  const dlg = modal({ title: ip, subtitle: t('Looking up who owns this address\u2026'),
    body: el('div', { class: 'skeleton', style: 'height:200px' }), width: 620 });
  let a;
  try { a = await api.get(`/guard/evidence/${encodeURIComponent(ip)}`); } catch (err) {
    dlg.close(); return toast(err.message, 'err');
  }
  dlg.close();
  const who = a.who || {};
  const reg = who.registry || {};
  const when = (x) => (x ? `${fmtDate(x)} \u00b7 ${new Date(x).toISOString().replace('T', ' ').slice(0, 19)} UTC` : '-');
  const row = (label, value, mono) => el('div', { class: 'kv-row' }, [
    el('div', { class: 'faint', text: t(label) }),
    el('div', { class: mono ? 'mono' : '', text: value || '-' })
  ]);
  const body = el('div', { class: 'kv-list' }, [
    el('div', { class: `notice ${a.verified ? 'ok' : 'warn'}`, style: 'margin-bottom:10px', text: a.verified
      ? `${t('Verified real address')}: ${a.verifiedBy || ''}`
      : t('Not verified: this address never completed a connection, so the attacker may have forged it. Report it, but say so.') }),
    el('div', { class: 'section-title', text: 'What the server saw' }),
    row('First seen', when(a.firstSeen)),
    row('Last seen', when(a.lastSeen)),
    row('Banned for flooding', String(a.events.ban || 0)),
    row('Packets while banned (sampled)', String(a.events.hit || 0)),
    row('UDP flood', a.events.udp ? t('yes') : t('no')),
    row('Too many connections at once', a.events.conn ? t('yes') : t('no')),
    row('Ports targeted', (a.topPorts || []).map((p) => `${p.port} (${p.n})`).join(', ')),
    row('Source ports', (a.srcPorts || []).join(', '), true),
    el('div', { class: 'section-title', text: 'Who owns the address' }),
    row('Internet provider / owner', reg.org || reg.network),
    row('Network name', reg.network),
    row('Address block', reg.cidr || reg.range || (who.asn && who.asn.prefix), true),
    row('Country', reg.country || (who.asn && who.asn.country)),
    row('AS number', who.asn ? `${who.asn.asn} ${who.asn.name}` : ''),
    row('Abuse contact', [reg.abuseEmail, reg.abusePhone].filter(Boolean).join('  \u00b7  '), true),
    row('Domain (reverse DNS)', (who.reverseDns || []).map((r) => `${r.name}${r.confirmed ? ' \u2713' : ''}`).join(', '), true),
    el('div', { class: 'section-title', text: 'Device and system' }),
    row('Operating system (estimate)', `${a.os.family}${a.os.hops ? ` \u00b7 ~${a.os.hops} ${t('hops away')}` : ''}`),
    row('Based on', a.os.basis),
    a.tcp ? row('TCP fingerprint', `window ${a.tcp.window}, MSS ${a.tcp.mss || '-'}, WS ${a.tcp.ws >= 0 ? a.tcp.ws : '-'}, ${a.tcp.order}`, true) : null,
    a.web ? row('Device', (a.ua && a.ua.device) || '') : null,
    a.web ? row('Operating system (stated)', a.ua ? `${a.ua.os} ${a.ua.osVersion}`.trim() : '') : null,
    a.web ? row('Browser / program', (a.ua && a.ua.browser) || '') : null,
    a.web ? row('User-Agent', a.web.ua, true) : null,
    a.web ? row('Requests to the panel', String(a.web.requests)) : null,
    !a.web ? el('div', { class: 'hint', text: t('No device model, OS version or session: this address only sent raw connection attempts and never a web request, so its software never said what it was. A flood carries none of that.') }) : null,
    el('div', { class: 'hint', style: 'margin-top:12px', text: t('To find the person: give the police this report. The provider above can identify which customer used this address at the UTC times shown - only it can, and normally only for the police.') })
  ]);
  return modal({
    title: ip,
    subtitle: reg.org || reg.network || '',
    body,
    width: 620,
    actions: [
      { label: t('Look up again'), onClick: (close) => { close(); api.get(`/guard/evidence/${encodeURIComponent(ip)}?refresh=1`).then(() => showAttacker(ip)).catch((e) => toast(e.message, 'err')); } },
      { label: t('Download report'), kind: 'primary', onClick: () => {
        const link = el('a', { href: `${BASE}api/guard/report?ip=${encodeURIComponent(ip)}`, download: '' });
        document.body.append(link); link.click(); link.remove();
      } }
    ]
  });
}

async function renderGuard(panel) {
  panel.innerHTML = '';
  let st;
  try { st = await api.get('/guard'); } catch (err) {
    panel.append(el('div', { class: 'notice warn', text: err.message }), el('button', { class: 'btn', text: 'Retry', onclick: () => renderGuard(panel) }));
    return;
  }

  const head = el('div', { class: 'between', style: 'margin-bottom:12px' });
  const onBox = el('input', { type: 'checkbox' });
  onBox.checked = !!st.enable;
  const sw = el('label', { class: 'switch' }, [onBox, el('span', { class: 'track' }),
    el('span', { class: 'muted', text: st.enable ? t('On') : t('Off') })]);
  onBox.addEventListener('change', async () => {
    onBox.disabled = true;
    try {
      await api.post(onBox.checked ? '/guard/enable' : '/guard/disable', {});
      toast(onBox.checked ? t('Flood protection is on') : t('Flood protection is off'), 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
    renderGuard(panel);
  });
  head.append(el('strong', { text: '\ud83d\udee1 Flood protection' }), sw);

  const state = st.enable
    ? (st.running
      ? el('div', { class: 'notice ok', text: t('Running. New connections are being checked; clients already connected are never touched.') })
      : el('div', { class: 'notice warn', text: t('Switched on, but the rules are not loaded. It retries every minute.') }))
    : el('div', { class: 'hint', text: t('Off. Switch it on when the server is being flooded, or leave it on all the time.') });

  /* the levels, with what each one actually means */
  const level = selectOf([
    { value: 'relaxed', label: t('Relaxed - many users behind one address') },
    { value: 'normal', label: t('Normal - the right choice for most servers') },
    { value: 'strict', label: t('Strict - during a heavy attack') },
    { value: 'custom', label: t('Custom numbers') }
  ], st.level || 'normal');
  const L = st.limits || {};
  const numbers = el('div', { class: 'hint', text:
    `${t('Per address')}: ${L.rate}/s ${t('new connections')} (${t('burst')} ${L.burst}), `
    + `${L.maxConn} ${t('at once')}, ${L.udpRate}/s UDP. `
    + `${t('Banned for')} ${L.banMinutes} ${t('minutes')}.` });

  const custom = Object.assign({}, (st.levels || {}).normal || {}, st.custom || {});
  const customGrid = el('div', { class: 'form-grid' });
  const num = (key, label, hint) => {
    const box = el('input', { type: 'number', min: '1', value: custom[key] ?? '' });
    box.addEventListener('input', () => { custom[key] = Number(box.value); });
    formField(customGrid, label, box, hint ? { hint } : {});
  };
  num('rate', 'New connections per second', 'Above this, after the burst, the address is banned.');
  num('burst', 'Burst', 'How many may arrive at once before the rate counts.');
  num('maxConn', 'Connections at once', 'Above this new ones are refused, but the address is not banned.');
  num('udpRate', 'New UDP flows per second');
  num('banMinutes', 'Ban for (minutes)');
  const showCustom = () => customGrid.classList.toggle('hidden', level.value !== 'custom');
  level.addEventListener('change', showCustom);
  showCustom();

  const tcp = el('input', { dir: 'ltr', value: st.tcpExceptions || '', placeholder: '8443, 9000' });
  const udp = el('input', { dir: 'ltr', value: st.udpExceptions || '', placeholder: '4000, 4001' });
  const allow = el('textarea', { rows: 3, placeholder: '1.2.3.4\n10.0.0.0/8' }, [st.allow || '']);

  const save = el('button', { class: 'btn primary', text: t('Save') });
  save.onclick = async () => {
    save.disabled = true;
    try {
      await api.put('/guard', { level: level.value, custom, allow: allow.value, tcpExceptions: tcp.value, udpExceptions: udp.value });
      toast(t('Saved'), 'ok');
      renderGuard(panel);
    } catch (err) { toast(err.message, 'err'); save.disabled = false; }
  };

  const grid = el('div', { class: 'form-grid' });
  formField(grid, 'Level', level, { full: true });
  grid.append(el('div', { class: 'field full' }, [numbers]));
  if (st.enable) grid.append(el('div', { class: 'field full hint', text: 'Saving resets temporary bans and counters.' }));
  formField(grid, 'TCP rate exceptions', tcp);
  formField(grid, 'UDP rate exceptions (KCP)', udp);
  grid.append(el('div', { class: 'field full hint', text: 'Separate ports with commas. Only listed ports skip flood limits. IP bans and firewall rules still apply. Clear to restore limits.' }));
  formField(grid, 'Never block these addresses', allow, {
    full: true,
    hint: 'One per line, addresses or ranges. Your own address is added when you switch it on, '
      + 'so the guard can never lock you out of the panel.'
  });

  /* what it has done */
  const c = st.counters || {};
  const stats = el('div', { class: 'row', style: 'flex-wrap:wrap;gap:8px;margin-top:6px' }, [
    el('span', { class: 'chip danger', text: `${t('Banned now')}: ${(st.banned || []).length}` }),
    el('span', { class: 'chip', text: `${t('Floods caught')}: ${(c.flood_ban || 0).toLocaleString()}` }),
    el('span', { class: 'chip', text: `${t('Packets dropped from banned')}: ${(c.banned_drop || 0).toLocaleString()}` }),
    el('span', { class: 'chip', text: `${t('Too many at once')}: ${(c.conn_reject || 0).toLocaleString()}` }),
    el('span', { class: 'chip', text: `${t('UDP dropped')}: ${(c.udp_drop || 0).toLocaleString()}` }),
    el('span', { class: `chip ${st.syncookies ? 'ok' : ''}`, text: `SYN cookies: ${st.syncookies ? t('on') : t('off')}` })
  ]);

  const list = el('div', { class: 'stack-list', style: 'margin-top:10px' });
  for (const b of (st.banned || []).slice(0, 200)) {
    list.append(el('div', { class: 'row seat-row', style: 'gap:8px;align-items:center' }, [
      el('strong', { class: 'mono', text: b.ip }),
      el('span', { class: 'faint', text: b.expires ? `${Math.ceil(b.expires / 60)} ${t('min left')}` : '' }),
      el('button', {
        class: 'btn icon ghost', title: t('Unban'), html: icon('trash'), style: 'margin-inline-start:auto',
        onclick: async () => {
          try { await api.del(`/guard/ban/${encodeURIComponent(b.ip)}`); renderGuard(panel); } catch (err) { toast(err.message, 'err'); }
        }
      })
    ]));
  }
  if (!(st.banned || []).length && st.running) list.append(el('div', { class: 'hint', text: t('Nobody is banned right now.') }));

  /*
   * Who attacked, kept as evidence.
   *
   * The bans above expire in minutes; this does not. Each address the guard
   * caught is listed with what the server saw of it, and can be opened for
   * who owns it and downloaded as a signed-off text report for the ISP's
   * abuse desk or the police.
   */
  const attackersBox = el('div', { style: 'margin-top:22px' });
  const drawAttackers = async () => {
    attackersBox.innerHTML = '';
    attackersBox.append(
      el('div', { class: 'between' }, [
        el('div', { class: 'section-title', text: 'Attackers - evidence' }),
        el('div', { class: 'row', style: 'gap:8px' }, [
          el('a', { class: 'btn', href: `${BASE}api/guard/report`, download: '', html: `${icon('download')} ${t('Download full report')}` })
        ])
      ]),
      el('div', { class: 'hint', style: 'margin-bottom:10px', text:
        'Every address the guard has caught, kept after its ban runs out. Open one to see who owns it '
        + '(the internet provider, its country and its abuse contact) and download it as a report.' })
    );
    let ev;
    try { ev = await api.get('/guard/evidence'); } catch (err) {
      attackersBox.append(el('div', { class: 'notice warn', text: err.message }));
      return;
    }
    const rows = el('div', { class: 'stack-list' });
    for (const a of (ev.attackers || []).slice(0, 300)) {
      rows.append(el('div', { class: 'row seat-row', style: 'gap:8px;align-items:center;flex-wrap:wrap' }, [
        el('strong', { class: 'mono', text: a.ip }),
        el('span', { class: `chip ${a.verified ? 'danger' : ''}`, text: a.verified ? t('verified') : t('may be forged') }),
        a.events.ban ? el('span', { class: 'chip', text: `${t('banned')} ×${a.events.ban}` }) : null,
        a.events.udp ? el('span', { class: 'chip', text: 'UDP' }) : null,
        a.events.conn ? el('span', { class: 'chip', text: t('too many at once') }) : null,
        el('span', { class: 'faint', text: ago(a.lastSeen) }),
        el('button', { class: 'btn', style: 'margin-inline-start:auto', text: t('Details'), onclick: () => showAttacker(a.ip) })
      ]));
    }
    if (!(ev.attackers || []).length) rows.append(el('div', { class: 'hint', text: t('No attacker recorded yet.') }));
    attackersBox.append(rows);
    if ((ev.attackers || []).length) {
      attackersBox.append(el('div', { class: 'row', style: 'margin-top:10px' }, [
        el('button', { class: 'btn ghost', text: t('Clear the record'), onclick: () => confirmDialog(
          t('This deletes every recorded attacker. Download the report first if you need it.'),
          async () => { await api.del('/guard/evidence'); drawAttackers(); }) })
      ]));
    }
    hydrateIcons(attackersBox);
  };
  drawAttackers();

  panel.append(el('div', { class: 'card' }, [
    head,
    state,
    !st.nft ? el('div', { class: 'notice warn', style: 'margin-top:10px', text: t('nftables is not installed on this server. Install it with: apt-get install -y nftables') }) : null,
    el('div', { style: 'margin-top:14px' }, [grid]),
    customGrid,
    el('div', { class: 'row', style: 'margin-top:12px' }, [save]),
    el('div', { class: 'section-title', style: 'margin-top:20px', text: 'What it has done' }),
    stats,
    list,
    (st.banned || []).length ? el('div', { class: 'row', style: 'margin-top:10px' }, [
      el('button', { class: 'btn', text: t('Unban everyone'), onclick: async () => {
        try { await api.del('/guard/ban'); renderGuard(panel); } catch (err) { toast(err.message, 'err'); }
      } })
    ]) : null,
    attackersBox,
    el('div', { class: 'hint', style: 'margin-top:14px', text:
      'How it works: only new connections are checked. An address opening connections faster than the '
      + 'limit is banned for a while, and keeps being banned for as long as it keeps trying. An address '
      + 'holding too many connections at once has new ones refused but is not banned, because in Iran one '
      + 'mobile address can be hundreds of real people. SYN cookies are switched on with it. A flood that '
      + 'fills your server\u2019s whole network link is beyond what any server can filter \u2014 that needs '
      + 'your provider or a CDN in front.' })
  ]));
  hydrateIcons(panel);
}

async function renderSettings(view) {
  /* a reseller has no panel settings to speak of - the leader holds all of
     them - but the look is their own browser's business, so that much of this
     page is theirs */
  if (isReseller()) {
    view.append(el('div', { class: 'between', style: 'margin-bottom:16px' }, [
      el('div', { class: 'muted', text: 'How the panel looks on this device.' })
    ]));
    view.append(el('div', { class: 'card' }, [skinPicker()]), glassPicker());
    return;
  }
  const s = await api.get('/settings');
  state.settings = s;

  const backupHost = el('div');
  const { wrap, panels } = tabbed(SETTINGS_TABS, {
    Backup: () => botBackupSection(backupHost),
    Firewall: renderFirewall, DDoS: renderGuard, Account: renderAccount, Logs: renderLogs
  });
  for (const panel of Object.values(panels)) panel.className = 'tab-panel';
  view.append(wrap);

  const inputs = {};
  /** One labelled text field, remembered so Save can collect it. */
  const add = (grid, key, label, value, opts = {}) => {
    const control = el('input', { type: opts.type || 'text', value: value ?? '', placeholder: opts.placeholder || '' });
    inputs[key] = control;
    grid.append(el('div', { class: `field ${opts.full ? 'full' : ''}` }, [
      el('label', { text: label }), control,
      opts.hint ? el('div', { class: 'hint', text: opts.hint }) : null
    ]));
    return control;
  };

  /* ---- General ---- */
  const general = el('div', { class: 'form-grid' });
  add(general, 'domain', 'Panel domain', s.domain, { hint: 'Used for share links and TLS' });
  add(general, 'previousDomain', 'Previous domain (optional)', '', {
    hint: 'Replace exact matches in inbound addresses, TLS SNI, Host and external proxies when saving. Leave blank to keep them.'
  });
  add(general, 'webBasePath', 'Secret web path', s.webBasePath || '',
    { hint: 'For example /myPanel. Empty means no secret path. You will be moved to the new URL after saving.' });
  add(general, 'panelPort', 'Panel port', s.panelPort, { type: 'number', hint: 'Changing this needs a panel restart (nexv restart)' });
  add(general, 'subDomain', 'Subscription domain', s.subDomain || '', { hint: 'Hostname only. Leave empty to use the panel domain.' });
  add(general, 'subPort', 'Subscription port', s.subPort, { type: 'number' });
  add(general, 'subPath', 'Subscription path', s.subPath);

  add(general, 'panelListen', 'Listen IP', s.panelListen || '', {
    placeholder: 'every address',
    hint: 'Which address the panel answers on. Empty means all of them.'
  });
  add(general, 'panelDomain', 'Listen domain', s.panelDomain || '', {
    placeholder: 'any name',
    hint: 'Set it and the panel answers to that name only - a request by IP, or by somebody else\u2019s name pointed here, gets nothing.'
  });

  const langSel = selectOf(
    (window.NEXV_I18N ? window.NEXV_I18N.LANGS : [{ code: 'en', label: 'English' }])
      .map((l) => ({ value: l.code, label: l.label })),
    window.NEXV_I18N ? window.NEXV_I18N.lang() : 'en'
  );
  langSel.addEventListener('change', () => applyLanguage(langSel.value));
  general.append(el('div', { class: 'field' }, [
    el('label', { text: 'Language' }), langSel,
    el('div', { class: 'hint', text: 'Takes effect at once, on this browser and on the sign-in page.' })
  ]));

  const logLevel = selectOf(['none', 'error', 'warning', 'info', 'debug'], s.xrayLogLevel || 'warning');
  general.append(el('div', { class: 'field' }, [el('label', { text: 'Xray log level' }), logLevel]));

  const torrent = el('input', { type: 'checkbox' });
  torrent.checked = !!s.blockTorrent;
  general.append(el('div', { class: 'field' }, [
    el('label', { text: 'BitTorrent' }),
    el('label', { class: 'switch' }, [torrent, el('span', { class: 'track' }), el('span', { class: 'muted', text: 'Block torrent traffic' })])
  ]));

  const trackIps = el('input', { type: 'checkbox' });
  trackIps.checked = s.trackIps !== false;
  general.append(el('div', { class: 'field' }, [
    el('label', { text: 'Client addresses' }),
    el('label', { class: 'switch' }, [
      trackIps, el('span', { class: 'track' }),
      el('span', { class: 'muted', text: 'Record which IPs each client connects from' })
    ]),
    el('div', { class: 'hint', text: 'Turns on Xray’s access log, which is where the Clients page reads them from.' })
  ]));

  const httpRedirect = el('input', { type: 'checkbox' });
  httpRedirect.checked = !!s.httpRedirect;
  general.append(el('div', { class: 'field' }, [
    el('label', { text: 'Redirect port 80' }),
    el('label', { class: 'switch' }, [
      httpRedirect, el('span', { class: 'track' }),
      el('span', { class: 'muted', text: 'Answer on port 80 and redirect here' })
    ]),
    el('div', { class: 'hint', text: 'Off by default. Ignored while an inbound uses port 80.' })
  ]));

  /* ---- Access ---- */
  const access = el('div', { class: 'form-grid' });
  add(access, 'sessionHours', 'Stay signed in for (hours)', s.sessionHours || '', {
    type: 'number', placeholder: '168',
    hint: 'How long a sign-in lasts. Empty keeps the default of a week.'
  });
  add(access, 'trustedProxies', 'Trusted proxies', s.trustedProxies ?? '', {
    full: true, placeholder: '127.0.0.1/32, ::1/128',
    hint: 'Only these may tell the panel who a visitor is. Anything else is believed to be exactly where it connected from - which is what stops a stranger writing your own address into the log. Leave it as the loopback pair unless the panel sits behind a proxy on another machine.'
  });
  add(access, 'ipLimitAllowlist', 'IP limit allowlist', s.ipLimitAllowlist || '', {
    full: true, placeholder: '203.0.113.10, 198.51.100.0/24',
    hint: 'Addresses the concurrent-IP limit never counts and never cuts off, so one shared office or campus address cannot use up a client\u2019s limit on its own.'
  });

  /* ---- Limits ---- */
  const limits = el('div', { class: 'form-grid' });
  add(limits, 'expireWarnDays', 'Warn this many days before expiry', s.expireWarnDays || '', {
    type: 'number', placeholder: 'off',
    hint: 'A client this close to its date is marked as running out - still working, but worth telling somebody about. 0 turns it off.'
  });
  add(limits, 'trafficWarnGB', 'Warn with this much left (GB)', s.trafficWarnGB || '', {
    type: 'number', placeholder: 'off',
    hint: 'The same, for quota rather than days.'
  });
  const restartOnDisable = toggle(!!s.restartXrayOnAutoDisable);
  limits.append(el('div', { class: 'field full' }, [
    el('label', { text: 'Restart Xray when a client is cut off' }),
    restartOnDisable,
    el('div', {
      class: 'hint',
      text: 'Rewriting the config stops a cut-off client being offered, but a connection it already holds stays up until Xray restarts. Off by default: a restart is a blip for everybody on the server to end one person\u2019s session early.'
    })
  ]));

  /* ---- Config names ---- */
  const naming = el('div', {});
  const template = el('input', {
    type: 'text', class: 'mono',
    value: s.remarkTemplate || '{{inbound}}-{{client}}',
    placeholder: '{{inbound}}-{{client}}'
  });
  inputs.remarkTemplate = template;

  const preview = el('div', { class: 'link-box', style: 'margin-top:10px' });
  const previewNote = el('div', { class: 'hint', style: 'margin-top:6px' });
  let previewTimer = null;
  const drawPreview = async () => {
    try {
      const result = await api.post('/settings/remark-preview', { template: template.value });
      preview.textContent = result.preview || '(empty)';
      previewNote.textContent = t(result.sample
        ? 'Made-up figures — there is no client to try it on yet.'
        : `As it would name ${result.from}’s config.`);
    } catch (err) { preview.textContent = err.message; }
  };
  template.addEventListener('input', () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(drawPreview, 220);
  });

  /* the tokens, as buttons that drop themselves in where the cursor is */
  const tokens = el('div', { class: 'chips token-chips' });
  for (const item of (s.remarkTokens || [])) {
    tokens.append(el('button', {
      type: 'button', class: 'token', title: item.about,
      text: `{{${item.token}}}`,
      onclick: () => {
        const at = template.selectionStart ?? template.value.length;
        const to = template.selectionEnd ?? at;
        const text = `{{${item.token}}}`;
        template.value = template.value.slice(0, at) + text + template.value.slice(to);
        template.focus();
        template.selectionStart = template.selectionEnd = at + text.length;
        drawPreview();
      }
    }));
  }

  const subTitle = el('input', { type: 'text', value: s.subTitle || 'NexV', placeholder: 'NexV' });
  inputs.subTitle = subTitle;

  /* the info line's own template, previewed the same way the config name is */
  const infoTemplate = el('input', {
    type: 'text', class: 'mono',
    value: s.infoTemplate || 'ℹ️ info | {{client}} | {{usage}} | {{days}}',
    placeholder: 'ℹ️ info | {{client}} | {{usage}} | {{days}}'
  });
  inputs.infoTemplate = infoTemplate;
  const infoPreview = el('div', { class: 'link-box', style: 'margin-top:10px' });
  let infoTimer = null;
  const drawInfoPreview = async () => {
    try {
      const result = await api.post('/settings/remark-preview', { template: infoTemplate.value });
      infoPreview.textContent = result.preview || '(empty)';
    } catch (err) { infoPreview.textContent = err.message; }
  };
  infoTemplate.addEventListener('input', () => {
    clearTimeout(infoTimer);
    infoTimer = setTimeout(drawInfoPreview, 220);
  });

  naming.append(
    el('div', { class: 'muted', style: 'margin-bottom:14px' }, [
      'What the client app calls things: the subscription itself, and each config inside it.'
    ]),
    el('div', { class: 'field full' }, [
      el('label', { text: 'Subscription title' }), subTitle,
      el('div', { class: 'hint', text: 'The name the whole subscription is filed under in the client app, and what {{panel}} stands for below. Apps only pick up a new title when they refresh the subscription.' })
    ]),
    el('div', { class: 'field full' }, [
      el('label', { text: 'Name template' }), template,
      el('div', { class: 'hint', text: 'For example:  {{inbound}} | {{client}} - {{usage}} - {{days}}' })
    ]),
    el('div', { class: 'field full' }, [
      el('label', { text: 'Available pieces' }), tokens,
      el('div', { class: 'hint', text: 'Click one to drop it in where the cursor is.' })
    ]),
    el('div', { class: 'field full' }, [
      el('label', { text: 'Preview' }), preview, previewNote
    ]),
    el('div', { class: 'hint', style: 'margin-top:4px' }, [
      'Names are built when a link is handed out, so changing this renames every config at once — people will see the new name after their app refreshes the subscription.'
    ]),

    /* the info line. Same tokens, same preview, but it names the one entry
       that is there to be read rather than connected to */
    el('div', { class: 'section-title', text: 'The info line' }),
    el('div', { class: 'hint', style: 'margin-bottom:12px' }, [
      'An extra entry at the top of the subscription whose only job is its name — whose config it is, how much is left, how long is left. Switch it on from the Inbounds page. With it on, the configs themselves can go back to being named after the inbound alone.'
    ]),
    el('div', { class: 'field full' }, [
      el('label', { text: 'Info line template' }), infoTemplate,
      el('div', { class: 'hint', text: 'The same pieces as above. For example:  ℹ️ info | {{client}} | {{usage}} | {{days}}' })
    ]),
    el('div', { class: 'field full' }, [
      el('label', { text: 'Preview' }), infoPreview
    ])
  );
  panels['Config names'].append(el('div', { class: 'card' }, [naming]));
  drawPreview();
  drawInfoPreview();

  /* ---- TLS ---- */
  const tls = el('div', { class: 'form-grid' });
  add(tls, 'certFile', 'Default TLS certificate (Xray inbounds)', s.certFile, { full: true, placeholder: '/etc/letsencrypt/live/example.com/fullchain.pem' });
  add(tls, 'keyFile', 'Default TLS private key (Xray inbounds)', s.keyFile, { full: true, placeholder: '/etc/letsencrypt/live/example.com/privkey.pem' });
  add(tls, 'panelCertFile', 'Panel TLS certificate', s.panelCertFile, {
    full: true,
    placeholder: 'leave empty to reuse the certificate above',
    hint: 'Set this to serve the panel itself over HTTPS. Restart the panel afterwards (nexv restart).'
  });
  add(tls, 'panelKeyFile', 'Panel TLS private key', s.panelKeyFile, {
    full: true, placeholder: 'leave empty to reuse the key above'
  });
  tls.append(el('div', { class: 'field full' }, [
    el('div', { class: 'hint', text: 'Xray runs as a different user than the panel, so it is handed a readable copy of whatever you name here. The files themselves are never moved or reopened to anyone else.' })
  ]));

  /*
   * One Save for every field on every tab - switching tabs hides fields, it
   * does not forget them - and a button of its own on each, because a Save
   * that lives on another tab is one nobody finds.
   */
  const saveAll = async () => {
    const payload = {
      xrayLogLevel: logLevel.value,
      blockTorrent: torrent.checked,
      trackIps: trackIps.checked,
      httpRedirect: httpRedirect.checked,
      restartXrayOnAutoDisable: toggleValue(restartOnDisable)
    };
    for (const [key, control] of Object.entries(inputs)) {
      payload[key] = control.type === 'number' ? Number(control.value) : control.value;
    }
    const oldPath = s.webBasePath || '';
    try {
      const result = await api.put('/settings', payload);
      inputs.previousDomain.value = '';
      const newPath = result.webBasePath || '';
      if (newPath !== oldPath) {
        // the current page lives under the old path; send the admin to the new one
        const url = `${location.origin}${newPath}/`;
        modal({
          title: 'The panel path changed',
          subtitle: 'Save the new address — the old one stops working.',
          body: el('div', {}, [el('div', { class: 'link-box', text: url })]),
          actions: [{ label: 'Go to the new address', kind: 'primary', onClick: () => { location.href = url; } }]
        });
        return;
      }
      toast(result.restartNeeded
        ? 'Saved — run "nexv restart" on the server to apply the port and TLS changes'
        : 'Settings saved');
    } catch (err) { toast(err.message, 'err'); }
  };
  const saveRow = () => el('div', { class: 'row', style: 'margin-top:8px' }, [
    el('button', { class: 'btn primary', text: 'Save settings', onclick: saveAll })
  ]);

  panels.General.append(el('div', { class: 'card' }, [general, saveRow()]));
  panels.Access.append(el('div', { class: 'card' }, [access, saveRow()]));
  panels.Limits.append(el('div', { class: 'card' }, [limits, saveRow()]));
  const tlsWarn = el('div');
  if (s.certError) drawCertWarning(tlsWarn);
  panels.TLS.append(tlsWarn, el('div', { class: 'card' }, [tls, saveRow()]));
  panels.Theme.append(el('div', { class: 'card' }, [skinPicker()]), glassPicker());
  naming.append(saveRow());

  /* ---- Backup ---- */
  panels.Backup.append(backupHost);
  panels.Backup.append(el('div', { class: 'card row' }, [
    el('button', {
      class: 'btn primary', text: 'Show backup as text',
      onclick: async () => {
        try {
          const dump = await api.get('/backup');
          textDialog(
            'Panel backup',
            'Everything: inbounds, clients, outbounds, routing, settings and the bot. Keep it somewhere safe.',
            JSON.stringify(dump, null, 2)
          );
        } catch (err) { toast(err.message, 'err'); }
      }
    }),
    el('button', {
      class: 'btn', text: 'Restore from text',
      onclick: () => {
        const area = el('textarea', { style: 'min-height:260px', placeholder: 'Paste a panel backup here' });
        modal({
          title: 'Restore the panel',
          subtitle: 'This replaces the inbounds, clients, outbounds and routing you have now.',
          body: area,
          width: 720,
          actions: [{
            label: 'Restore',
            kind: 'danger',
            onClick: async (close) => {
              let parsed;
              try { parsed = JSON.parse(area.value); } catch (_) { return toast('That is not valid JSON', 'err'); }
              try {
                const out = await api.post('/restore', parsed);
                close();
                afterRestore(out);
              } catch (err) { toast(err.message, 'err'); }
            }
          }]
        });
      }
    }),
    el('a', { class: 'btn ghost', href: `${BASE}api/backup`, download: '' }, ['Download as a file']),
    el('button', {
      class: 'btn ghost', text: 'Restore from a file',
      onclick: () => {
        const picker = el('input', { type: 'file', accept: 'application/json', class: 'hidden' });
        picker.addEventListener('change', async () => {
          const file = picker.files[0];
          if (!file) return;
          try {
            afterRestore(await api.post('/restore', JSON.parse(await file.text())));
          } catch (err) { toast(err.message, 'err'); }
        });
        document.body.append(picker);
        picker.click();
        setTimeout(() => picker.remove(), 60000);
      }
    }),
    el('button', {
      class: 'btn ghost', text: 'View config.json',
      onclick: async () => {
        const cfg = await api.get('/xray/config');
        modal({
          title: 'Current Xray configuration',
          body: el('textarea', { readonly: 'readonly', style: 'min-height:340px' }, [JSON.stringify(cfg, null, 2)]),
          width: 760
        });
      }
    })
  ]));

  for (const [tab, title] of [['General','General'],['Access','Access'],['Limits','Limits'],['Config names','Config names'],['TLS','TLS'],['Theme','Theme'],['Backup','Backup']]) foldUntitled(panels[tab], [title]);
}

/**
 * The host firewall, which the panel could not see or touch at all until now.
 *
 * Two things were wrong and both of them were silent. An inbound created in
 * the panel listened on a port the firewall was dropping, so the inbound read
 * Enabled and no client could connect; and there was no way to open a port by
 * hand short of ssh. So this page says which ports an enabled inbound needs,
 * which of them are actually open, and lets one be opened or closed outright.
 */
function renderFirewall(panel) {
  const head = el('div', { class: 'between', style: 'margin-bottom:12px' });
  const state = el('span', { class: 'chip', text: '…' });
  const body = el('div', {});
  const card = el('div', { class: 'card' }, [head, body]);
  panel.append(card);

  head.append(el('div', {}, [
    el('div', { style: 'font-weight:700;font-size:14px' }, ['Firewall']),
    el('div', { class: 'muted', text: 'Which ports the host lets through.' })
  ]), state);

  const portInput = numField('', { placeholder: '8443' });
  const protoSel = selectOf([
    { value: 'tcp', label: 'TCP' },
    { value: 'udp', label: 'UDP' },
    { value: 'both', label: 'TCP and UDP' }
  ], 'tcp');

  let busy = false;
  const draw = (info) => {
    body.innerHTML = '';
    if (!info) {
      body.append(el('div', { class: 'hint', text: 'Could not read the firewall.' }), el('button', { class: 'btn', text: 'Retry', onclick: load }));
      return;
    }
    state.className = info.running ? 'chip ok' : info.savedOnly ? 'chip warn' : 'chip';
    state.textContent = info.running ? info.firewall
      : info.savedOnly ? `${info.installed} — switched off` : 'not installed';

    /* installed but off is its own state, and saying "not running" about it
       made the rules below look like they had not been saved - which is how an
       admin who had just opened a port came to think the panel had ignored
       them */
    if (info.savedOnly) {
      body.append(el('div', { class: 'notice warn', style: 'margin-bottom:12px' }, [
        `${info.installed} is installed but switched off, so its saved rules are inactive. Other firewalls may still block traffic. The rules below are saved and start working the moment it is enabled:`,
        el('div', { class: 'row', style: 'margin-top:10px' }, [
          el('button', {
            class: 'btn', text: 'Enable the firewall',
            onclick: () => act(() => api.post('/firewall/enable', {}), 'Firewall enabled')
          })
        ])
      ]));
    } else if (!info.running) {
      body.append(el('div', { class: 'hint', style: 'margin-bottom:12px' }, [
        'No supported host firewall detected. Check the provider firewall and the listening service.'
      ]));
    }

    /* the point of the page: a port an inbound needs that is being dropped */
    if ((info.shut || []).length) {
      body.append(el('div', { class: 'notice danger', style: 'margin-bottom:12px' }, [
        el('div', { text: 'These ports are closed, so nothing can reach them:' }),
        el('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' },
          info.shut.map((n) => el('span', { class: 'chip danger', text: `${n.port} — ${t(n.what)}` }))),
        el('div', { class: 'row', style: 'margin-top:10px' }, [
          el('button', {
            class: 'btn primary', text: 'Open all of them',
            onclick: () => act(() => api.post('/firewall/sync', {}), 'Ports opened')
          })
        ])
      ]));
    } else if (info.running) {
      body.append(el('div', { class: 'notice ok', style: 'margin-bottom:12px' }, [
        'Every port the panel and its inbounds need is open.'
      ]));
    }

    const openList = el('div', { class: 'row', style: 'flex-wrap:wrap;gap:8px' });
    if ((info.open || []).length) {
      for (const port of info.open) {
        const wanted = (info.needed || []).find((n) => n.port === port);
        /* "the panel", "subscriptions" are the panel's own words and have a
           translation; an inbound's remark is the admin's and does not */
        openList.append(el('span', { class: `chip ${wanted ? 'ok' : ''}`, text: wanted ? `${port} — ${t(wanted.what)}` : String(port) }));
      }
    } else {
      openList.append(el('span', { class: 'muted', text: (info.running || info.savedOnly) ? 'Nothing is open.' : '—' }));
    }

    body.append(el('div', { class: 'field full' }, [
      el('label', { text: 'Open now' }), openList
    ]));

    /*
     * What is sitting on each port, which is a different question from what
     * the firewall allows through and the one people actually arrive with:
     * a port is "in use" and nothing on the page said by what. Every inbound
     * runs inside Xray, so a port held by anything else is the interesting
     * row - it is called out rather than left to be spotted.
     */
    const live = info.listening || [];
    const usedList = el('div', { class: 'stack', style: 'gap:6px' });
    if (live.length) {
      for (const l of live) {
        /* an inbound's own entry beats the generic certificate one on 80/443,
           because "Xray should be here" is the useful thing to say about it */
        const forPort = (info.needed || []).filter((n) => n.port === l.port);
        const wanted = forPort.find((n) => n.kind === 'inbound') || forPort[0];
        const name = l.name || l.cmd || '';
        /* the panel is node and an inbound is Xray; a certificate port can be
           either, so nothing is claimed about it */
        /* mtg holds an MTProto inbound's port, not Xray - it is an inbound on
           the page and a daemon of its own underneath */
        const expect = wanted && wanted.kind === 'inbound' ? /xray|mtg/i
          : wanted && wanted.kind === 'panel' ? /node|nexv/i : null;
        const wrong = !!(expect && name && !expect.test(name));
        usedList.append(el('div', { class: `notice ${wrong ? 'warn' : ''}`, style: 'padding:8px 10px' }, [
          el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, [
            el('strong', { text: String(l.port) }),
            el('span', { class: 'muted', text: name || t('could not tell which program') })
          ]),
          wrong
            ? el('div', { class: 'hint', style: 'margin-top:4px', text:
              `\u26a0\ufe0f ${t('This port is wanted for')} ${t(wanted.what)}, ${t('but something else is already on it.')}` })
            : null,
          l.cmd && l.cmd !== name
            ? el('div', { class: 'hint', style: 'margin-top:4px;word-break:break-all', text: l.cmd })
            : null
        ]));
      }
    } else {
      usedList.append(el('span', { class: 'muted', text: t('Nothing is listening.') }));
    }
    body.append(el('div', { class: 'field full' }, [
      el('label', { text: 'What is using each port' }),
      el('div', { class: 'hint', style: 'margin-bottom:8px', text: t('Open is what the firewall allows through. This is what is actually sitting on the port \u2014 which is what to look at when a port says it is already in use.') }),
      usedList
    ]));

    const row = el('div', { class: 'row', style: 'margin-top:14px;flex-wrap:wrap;align-items:flex-end;gap:10px' }, [
      el('div', { class: 'field', style: 'margin:0;min-width:120px' }, [el('label', { text: 'Port' }), portInput]),
      el('div', { class: 'field', style: 'margin:0;min-width:150px' }, [el('label', { text: 'Protocol' }), protoSel]),
      el('button', {
        class: 'btn primary', text: 'Open',
        onclick: () => {
          const port = toNumber(portInput.value);
          if (!port) return toast('Type a port number first', 'err');
          act(() => api.post('/firewall/allow', { port, proto: protoSel.value }), `${t('Port opened')} · ${port}`);
        }
      }),
      el('button', {
        class: 'btn danger', text: 'Close',
        onclick: () => {
          const port = toNumber(portInput.value);
          if (!port) return toast('Type a port number first', 'err');
          act(() => api.post('/firewall/deny', { port, proto: protoSel.value }), `${t('Port closed')} · ${port}`);
        }
      }),
      el('button', {
        class: 'btn ghost', text: 'Refresh',
        onclick: () => load()
      })
    ]);
    body.append(row);
    hydrateIcons(body);
  };

  /* every action answers with the new state, so the page never needs a reload */
  const act = async (fn, done) => {
    if (busy) return;
    busy = true;
    try {
      const result = await fn();
      draw(result);
      if (result.skipped) return toast('No supported host firewall detected.', 'err');
      if (result.savedOnly) return toast('Rule saved. Firewall is inactive.');
      toast(done);
    } catch (err) { toast(err.message, 'err'); }
    finally { busy = false; }
  };

  const load = async () => {
    try { draw(await api.get('/firewall')); } catch (_) { draw(null); }
  };
  load();
}

/* ------------------------------ page: admins ----------------------------- */
/**
 * The panels the leader has sold.
 *
 * Each row is somebody selling on this server: what they have left to spend,
 * what they have sold, when they last signed in, and the address they sign in
 * at. Everything the leader would otherwise have to ask them for.
 */
async function renderAdmins(view) {
  view.append(el('div', { class: 'between', style: 'margin-bottom:16px' }, [
    el('div', { class: 'muted', text: 'Panels you have sold. Each one signs in at its own address and spends a balance you credit.' }),
    el('div', { class: 'row' }, [
      el('button', { class: 'btn', html: `${icon('qr')} Make a code`, onclick: () => codeDialog(null) }),
      el('button', { class: 'btn primary', html: `${icon('plus')} New panel`, onclick: () => adminForm(null) })
    ])
  ]));

  const wrap = el('div', { class: 'table-wrap', style: 'margin-bottom:16px' });
  wrap.innerHTML = '<div class="empty"><div class="skeleton" style="height:120px"></div></div>';
  view.append(wrap);

  const data = await api.get('/admins');
  state.admins = data;

  /* the price everybody follows, where the people who follow it are listed */
  const price = el('input', { type: 'number', min: '0', value: data.defaultPricePerGB, style: 'max-width:140px' });
  const savePrice = el('button', {
    class: 'btn', text: 'Save',
    onclick: async () => {
      try {
        await api.put('/settings', { pricePerGB: Math.max(0, Number(price.value) || 0) });
        toast('Price saved');
        render();
      } catch (err) { toast(err.message, 'err'); }
    }
  });
  price.addEventListener('keydown', (e) => { if (e.key === 'Enter') savePrice.click(); });
  view.append(el('div', { class: 'card', style: 'margin-bottom:16px' }, [
    el('div', { class: 'field' }, [
      el('label', { text: 'Price per GB for every panel' }),
      el('div', { class: 'row', style: 'gap:8px;align-items:center' }, [price, savePrice]),
      el('div', {
        class: 'hint',
        text: 'What a gigabyte costs a reseller. Change it here and every panel follows, except any you have given a price of its own.'
      })
    ])
  ]));

  if (!data.admins.length) {
    emptyState(wrap, 'No reseller panels yet. Create one and hand over its address.');
  } else {
    const table = el('table');
    table.innerHTML = `<thead><tr>
      <th>Panel</th><th>Balance</th><th>Clients</th><th>Sold</th><th>Last seen</th><th>Status</th><th></th>
    </tr></thead>`;
    const tbody = el('tbody');

    for (const admin of data.admins) {
      const gbLeft = admin.pricePerGB ? Math.floor(admin.balance / admin.pricePerGB) : 0;
      tbody.append(el('tr', {}, [
        el('td', {}, [
          el('strong', { text: admin.name }),
          el('div', {
            class: 'faint', style: 'font-size:11px',
            text: admin.username ? `signs in as ${admin.username}` : 'no account yet'
          })
        ]),
        el('td', {}, [
          el('div', { class: 'num', text: admin.balance.toLocaleString() }),
          el('div', {
            class: 'faint', style: 'font-size:11px',
            text: admin.unlimitedBalance
              ? 'Free - never charged'
              : admin.priceOverride
                ? `about ${gbLeft} GB · own price ${admin.pricePerGB.toLocaleString()}`
                : `about ${gbLeft} GB`
          })
        ]),
        el('td', { class: 'num', text: `${admin.clients}` }),
        el('td', {}, [
          el('div', { class: 'num', text: `${admin.soldGB} GB` }),
          el('div', { class: 'faint', style: 'font-size:11px', text: bytes(admin.usedBytes) })
        ]),
        el('td', { class: 'muted', text: admin.lastLoginAt ? fmtDate(admin.lastLoginAt) : '—' }),
        el('td', {}, [
          el('span', {
            class: `chip ${admin.enable ? 'ok' : ''}`,
            html: `<i></i>${admin.enable ? 'Open' : 'Suspended'}`
          }),
          admin.allowUnlimited ? el('div', { class: 'faint', style: 'font-size:11px;margin-top:4px', text: 'May make unlimited-traffic clients' }) : null
        ]),
        el('td', {}, [el('div', { class: 'row-actions' }, [
          el('button', {
            class: 'btn icon ghost', title: 'Copy their sign-in address', html: icon('copy'),
            onclick: () => copy(`${location.origin}/${admin.slug}/`)
          }),
          el('button', { class: 'btn icon ghost', title: 'Open', html: icon('activity'), onclick: () => adminDetail(admin.id) }),
          el('button', { class: 'btn icon ghost', title: 'Edit', html: icon('edit'), onclick: () => adminForm(admin) }),
          el('button', {
            class: 'btn icon ghost', title: 'Username and password', html: icon('key'),
            onclick: () => credentialsDialog(admin)
          }),
          el('button', {
            class: 'btn icon ghost', title: 'Add or take back balance', html: icon('wallet'),
            onclick: () => balanceDialog(admin)
          }),
          el('button', {
            class: 'btn icon ghost', title: 'Suspend / re-open', html: icon('power'),
            onclick: async () => {
              try {
                await api.put(`/admins/${admin.id}`, { enable: !admin.enable });
                toast(admin.enable ? 'Suspended' : 'Re-opened');
                render();
              } catch (err) { toast(err.message, 'err'); }
            }
          }),
          el('button', {
            class: 'btn icon danger', title: 'Delete', html: icon('trash'),
            onclick: () => confirmDialog(`Delete the panel "${admin.name}"? Their sign-in stops working. The clients they sold are kept.`, async () => {
              try {
                await api.del(`/admins/${admin.id}`);
                toast('Panel deleted');
                render();
              } catch (err) { toast(err.message, 'err'); }
            })
          })
        ])])
      ]));
    }
    table.append(tbody);
    mountTable(wrap, table);
  }

  /* the codes, spent and unspent */
  const codes = data.codes || [];
  if (codes.length) {
    const cwrap = el('div', { class: 'table-wrap' });
    const ctable = el('table');
    ctable.innerHTML = '<thead><tr><th>Code</th><th>Worth</th><th>What it is</th><th>For</th><th>Used</th><th></th></tr></thead>';
    const cbody = el('tbody');
    for (const code of codes.slice(0, 60)) {
      const owner = data.admins.find((a) => a.id === code.resellerId);
      cbody.append(el('tr', {}, [
        el('td', {}, [el('strong', { class: 'mono', style: 'font-size:12px', text: code.code })]),
        el('td', { class: 'num', text: code.amount.toLocaleString() }),
        el('td', {}, [el('span', {
          class: `chip ${code.kind === 'gift' ? 'ok' : ''}`,
          html: `<i></i>${code.kind === 'gift' ? 'Gift' : 'Paid top-up'}`
        })]),
        el('td', { class: 'muted', text: owner ? owner.name : 'a deleted panel' }),
        el('td', { class: 'muted', text: code.usedAt ? fmtDate(code.usedAt) : 'not yet' }),
        el('td', {}, [el('div', { class: 'row-actions' }, [
          el('button', { class: 'btn icon ghost', title: 'Copy', html: icon('copy'), onclick: () => copy(code.code) }),
          code.usedAt ? null : el('button', {
            class: 'btn icon danger', title: 'Delete', html: icon('trash'),
            onclick: async () => {
              try { await api.del(`/admins/codes/${code.id}`); render(); } catch (err) { toast(err.message, 'err'); }
            }
          })
        ])])
      ]));
    }
    ctable.append(cbody);
    mountTable(cwrap, ctable);
    view.append(el('div', { class: 'section-title', style: 'margin-top:20px', text: 'Codes' }), cwrap);
  }
}

/** Make one, or change its name, price and inbound. */
function adminForm(existing) {
  const v = existing || {};
  const data = state.admins || { inbounds: [], defaultPricePerGB: 3000 };
  const form = el('div', { class: 'form-grid' });

  const name = formField(form, 'Panel name', el('input', { value: v.name || '', placeholder: 'reseller-1' }));
  /*
   * Which inbounds this panel may sell on - a list, not one.
   *
   * It was a single picker, which meant a leader with four inbounds could hand
   * over one of them, and every customer that reseller ever sold had a single
   * way in: the day that inbound was blocked, all of them went dark together.
   * Ticked here, the reseller chooses among these for each client and can
   * reach none of the others.
   */
  const theirs = Array.isArray(v.inboundIds) && v.inboundIds.length
    ? v.inboundIds
    : (v.inboundId ? [v.inboundId] : []);
  const inboundPick = el('div', { class: 'chips' });
  for (const i of data.inbounds) {
    const box = el('input', { type: 'checkbox', value: i.id });
    box.checked = existing ? theirs.includes(i.id) : false;
    inboundPick.append(el('label', {}, [box, i.label]));
  }
  const pickedInbounds = () => Array.from(inboundPick.querySelectorAll('input:checked')).map((b) => b.value);
  formField(form, 'Their inbounds', data.inbounds.length ? inboundPick : el('div', { class: 'hint', text: 'No inbounds yet.' }), {
    full: true,
    hint: 'Every client of this panel is on all the inbounds ticked here. Change them and all its clients follow at once; the admin cannot choose inbounds.'
  });
  const price = formField(form, 'Price per GB', el('input', {
    type: 'number', min: '0',
    value: v.priceOverride || '',
    placeholder: `${(data.defaultPricePerGB || 0).toLocaleString()} (the panel price)`
  }), {
    hint: 'Leave it empty and they pay the panel price, so changing that one number changes them too. Fill it in to give this panel a price of its own.'
  });
  /*
   * Unlimited balance, right under the price it replaces.
   *
   * On, this panel is not billed: a gigabyte costs it nothing and it can go on
   * making clients with a balance of zero. The price box is greyed out rather
   * than cleared, so switching this back off puts the panel on exactly the
   * price it had before.
   */
  const unlimitedBalance = el('input', { type: 'checkbox' });
  unlimitedBalance.checked = !!v.unlimitedBalance;
  const syncPrice = () => {
    price.disabled = unlimitedBalance.checked;
    price.style.opacity = unlimitedBalance.checked ? '.5' : '';
  };
  unlimitedBalance.addEventListener('change', syncPrice);
  syncPrice();
  /* the two switches read alike as "Unlimited" and are about different
     things - what the panel pays, and what its clients may use - so each is
     named for what it does and laid out the same way */
  formField(form, 'Billing', el('label', { class: 'switch' }, [
    unlimitedBalance,
    el('span', { class: 'track' }),
    el('span', { text: 'Free - never charged' })
  ]), {
    full: true,
    hint: 'On: the clients this panel makes cost it nothing. No price per GB is taken and the balance is never used, so it can keep making clients with a balance of zero.'
  });
  const balance = existing ? null : formField(form, 'Opening balance', el('input', { type: 'number', min: '0', value: 0 }));
  const allowUnlimited = el('input', { type: 'checkbox' });
  allowUnlimited.checked = !!v.allowUnlimited;
  formField(form, 'Client traffic', el('label', { class: 'switch' }, [
    allowUnlimited,
    el('span', { class: 'track' }),
    el('span', { text: 'May make unlimited-traffic clients' })
  ]), {
    full: true,
    hint: 'On: this panel can make clients with no data cap. Off: every client it makes needs a quota in GB.'
  });
  const note = formField(form, 'Note', el('input', { value: v.note || '', placeholder: 'who this is' }), { full: true });

  /* the sign-in, filled in here or left to them. On an existing panel it has a
     dialog of its own, because a password reset is not something to do by
     accident while changing a price */
  let username = null;
  let password = null;
  if (!existing) {
    form.append(el('div', { class: 'field full' }, [el('div', { class: 'section-title', text: 'Sign-in' })]));
    username = formField(form, 'Their username', el('input', { placeholder: 'reza', autocomplete: 'off' }));
    password = passwordField(form, '');
    form.append(el('div', { class: 'field full' }, [el('div', {
      class: 'hint',
      text: 'Fill these in to make the account yourself, or leave both blank and whoever opens the address chooses them.'
    })]));
  } else {
    form.append(el('div', { class: 'field full' }, [
      el('label', { text: 'Sign-in' }),
      el('div', { class: 'row', style: 'align-items:center;gap:10px' }, [
        el('div', { class: 'muted', text: v.username ? `signs in as ${v.username}` : 'no account yet' }),
        el('button', {
          class: 'btn', type: 'button', html: `${icon('key')} Username and password`,
          onclick: (event) => { event.target.closest('.modal-backdrop').remove(); credentialsDialog(v); }
        })
      ])
    ]));
  }

  modal({
    title: existing ? `Edit ${v.name}` : 'New reseller panel',
    subtitle: existing ? '' : 'A panel gets an address of its own. Hand that over; whoever opens it first makes the account.',
    body: form,
    width: 620,
    actions: [{
      label: existing ? 'Save changes' : 'Create the panel',
      kind: 'primary',
      onClick: async (close) => {
        const payload = {
          name: name.value.trim(),
          inboundIds: pickedInbounds(),
          // empty means "follow the panel price"; the server reads 0 that way
          pricePerGB: price.value.trim() === '' ? 0 : Number(price.value),
          allowUnlimited: allowUnlimited.checked,
          unlimitedBalance: unlimitedBalance.checked,
          note: note.value
        };
        if (balance) payload.balance = Number(balance.value);
        const typedPass = password ? password.value : '';
        if (username && (username.value.trim() || typedPass)) {
          payload.username = username.value.trim();
          payload.password = typedPass;
        }
        try {
          const saved = existing
            ? await api.put(`/admins/${existing.id}`, payload)
            : await api.post('/admins', payload);
          close();
          render();
          if (!existing) showAdminAddress(saved, typedPass);
          else toast(saved && saved.moved ? t(`Saved - ${saved.moved} of its clients moved to these inbounds`) : 'Saved');
        } catch (err) { toast(err.message, 'err'); }
      }
    }]
  });
}

/**
 * A password box you can read what you typed in, with a button that thinks of
 * one for you. The leader has to be able to read it: they are about to send it
 * to somebody, and it is the last moment it exists in readable form.
 */
function passwordField(form, value) {
  const input = el('input', { type: 'text', value: value || '', placeholder: 'at least eight characters', autocomplete: 'new-password' });
  const box = el('div', { class: 'field' }, [
    el('label', { text: 'Password' }),
    el('div', { class: 'row', style: 'gap:8px' }, [input]),
    el('div', { class: 'hint', text: 'Kept scrambled once saved — nobody can read it back, so copy it now if you need it.' })
  ]);
  input.style.flex = '1';
  box.querySelector('.row').append(el('button', {
    class: 'btn', type: 'button', title: 'Think of one', html: icon('sparkle'),
    onclick: () => { input.value = madePassword(); input.focus(); input.select(); }
  }));
  form.append(box);
  return input;
}

/** Readable at a glance and still not guessable: no l/I/1, no O/0. */
function madePassword() {
  const pool = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => pool[b % pool.length]).join('');
}

/**
 * What one reseller signs in with: make it, read the name back, change either
 * half, or throw the account away so the address makes a fresh one.
 */
function credentialsDialog(admin) {
  const form = el('div', { class: 'form-grid' });
  const username = formField(form, 'Username', el('input', {
    value: admin.username || '', placeholder: 'reza', autocomplete: 'off'
  }), { hint: admin.username ? 'Changing this does not sign them out.' : '' });
  const password = passwordField(form, '');
  if (admin.username) {
    form.append(el('div', { class: 'field full' }, [el('div', {
      class: 'hint',
      text: 'Leave the password blank to keep the one they have. Setting a new one signs them out everywhere.'
    })]));
  }

  const url = `${location.origin}/${admin.slug}/`;
  form.append(el('div', { class: 'field full' }, [
    el('label', { text: 'They sign in at' }),
    el('div', { class: 'link-box', text: url })
  ]));

  const actions = [{
    label: admin.username ? 'Save the sign-in' : 'Make the account',
    kind: 'primary',
    onClick: async (close) => {
      try {
        const typed = password.value;
        const result = await api.post(`/admins/${admin.id}/credentials`, {
          username: username.value.trim(),
          password: typed
        });
        close();
        render();
        if (typed) handOver(result.admin, typed);
        else toast('Saved');
      } catch (err) { toast(err.message, 'err'); }
    }
  }];
  if (admin.username) {
    actions.unshift({
      label: 'Remove the account',
      kind: 'danger',
      onClick: (close) => {
        close();
        confirmDialog(`Remove the account "${admin.username}"? They are signed out, and the next person to open their address chooses a new username and password. Their clients and balance are kept.`, async () => {
          try {
            await api.del(`/admins/${admin.id}/credentials`);
            toast('Account removed');
            render();
          } catch (err) { toast(err.message, 'err'); }
        });
      }
    });
  }

  modal({
    title: `Sign-in for ${admin.name}`,
    subtitle: admin.username ? '' : 'Fill this in and hand it over, instead of letting them choose it themselves.',
    body: form, width: 560, actions
  });
}

/** The three things a reseller needs, on one screen, once. */
function handOver(admin, password) {
  const url = `${location.origin}/${admin.slug}/`;
  const all = `${url}\n${admin.username}\n${password}`;
  modal({
    title: `${admin.name} can sign in now`,
    subtitle: 'This is the only time the password is readable. Send all three.',
    body: el('div', { class: 'form-grid' }, [
      el('div', { class: 'field full' }, [el('label', { text: 'Address' }), el('div', { class: 'link-box', text: url })]),
      el('div', { class: 'field' }, [el('label', { text: 'Username' }), el('div', { class: 'link-box', text: admin.username })]),
      el('div', { class: 'field' }, [el('label', { text: 'Password' }), el('div', { class: 'link-box', text: password })])
    ]),
    width: 560,
    actions: [{ label: 'Copy all three', kind: 'primary', onClick: () => copy(all) }]
  });
}

/** The one thing a new panel is worth nothing without. */
function showAdminAddress(admin, password) {
  if (admin.username && password) return handOver(admin, password);
  const url = `${location.origin}/${admin.slug}/`;
  modal({
    title: `${admin.name} is ready`,
    subtitle: 'Send them this address. Whoever opens it first chooses the username and password.',
    body: el('div', {}, [
      el('div', { class: 'link-box', text: url }),
      el('div', { class: 'hint', style: 'margin-top:10px', text: 'It is the only way in, and it is the only secret protecting it — send it to the right person.' })
    ]),
    width: 560,
    actions: [{ label: 'Copy the address', kind: 'primary', onClick: () => copy(url) }]
  });
}

/** Everything about one of them, and the keys to move their money. */
async function adminDetail(id) {
  const data = await api.get(`/admins/${id}`);
  const a = data.admin;
  const { wrap, panels } = tabbed(['Overview', 'Their clients', 'Balance']);
  for (const panel of Object.values(panels)) panel.className = 'tab-panel';

  const url = `${location.origin}${data.loginPath}`;
  panels.Overview.append(el('div', { class: 'form-grid' }, [
    el('div', { class: 'field full' }, [
      el('label', { text: 'Sign-in address' }),
      el('div', { class: 'link-box', text: url }),
      el('div', { class: 'row', style: 'margin-top:8px' }, [
        el('button', { class: 'btn', html: `${icon('copy')} Copy`, onclick: () => copy(url) })
      ])
    ]),
    el('div', { class: 'field' }, [el('label', { text: 'Balance' }), el('div', { class: 'value-lg', text: a.balance.toLocaleString() })]),
    el('div', { class: 'field' }, [el('label', { text: 'Spent so far' }), el('div', { class: 'value-lg', text: (a.spent || 0).toLocaleString() })]),
    el('div', { class: 'field' }, [el('label', { text: 'Clients' }), el('div', { class: 'value-lg', text: `${a.clients}` })]),
    el('div', { class: 'field' }, [el('label', { text: 'Sold' }), el('div', { class: 'value-lg', text: `${a.soldGB} GB` })]),
    el('div', { class: 'field' }, [
      el('label', { text: 'Price per GB' }),
      el('div', { class: 'value-lg', text: a.pricePerGB.toLocaleString() }),
      el('div', { class: 'faint', style: 'font-size:11px', text: a.priceOverride ? 'a price of its own' : 'the panel price' })
    ]),
    el('div', { class: 'field' }, [
      el('label', { text: 'Signs in as' }),
      el('div', { class: 'value-lg', text: a.username || '—' }),
      el('button', {
        class: 'btn', style: 'margin-top:8px',
        html: `${icon('key')} ${a.username ? 'Change it' : 'Make the account'}`,
        onclick: (event) => { event.target.closest('.modal-backdrop').remove(); credentialsDialog(a); }
      })
    ]),
    el('div', { class: 'field' }, [el('label', { text: 'Last signed in' }), el('div', { class: 'muted', text: a.lastLoginAt ? fmtDate(a.lastLoginAt) : 'never' })]),
    el('div', { class: 'field' }, [el('label', { text: 'Their bot' }), el('div', { class: 'muted', text: a.hasBot ? 'set up' : 'not set up' })])
  ]));

  /* their clients, read-only: the leader can see them on the Clients page */
  if (data.clients.length) {
    const cwrap = el('div', { class: 'table-wrap' });
    const table = el('table');
    table.innerHTML = '<thead><tr><th>Client</th><th>Quota</th><th>Used</th><th>Expires</th><th>Status</th></tr></thead>';
    const tbody = el('tbody');
    for (const c of data.clients) {
      tbody.append(el('tr', {}, [
        el('td', {}, [el('strong', { class: 'user-text', text: c.email })]),
        el('td', { class: 'muted num', text: quotaText(c.totalGB) }),
        el('td', { class: 'num', text: bytes(c.up + c.down) }),
        el('td', { class: 'muted', text: c.expiryTime ? fmtDate(c.expiryTime) : (c.startAfterFirstUse ? `${c.expiryDays}d on first use` : 'Never') }),
        el('td', {}, [el('span', { class: `chip ${c.enable ? 'ok' : ''}`, html: `<i></i>${c.enable ? 'Active' : 'Disabled'}` })])
      ]));
    }
    table.append(tbody);
    mountTable(cwrap, table);
    panels['Their clients'].append(cwrap);
  } else {
    panels['Their clients'].append(el('div', { class: 'hint', text: 'They have not sold anything yet.' }));
  }

  /* money: by hand, or as a code for them to redeem */
  panels.Balance.append(
    el('div', { class: 'form-grid' }, [
      el('div', { class: 'field' }, [
        el('label', { text: 'Balance now' }),
        el('div', { class: 'value-lg', text: a.balance.toLocaleString() })
      ]),
      el('div', { class: 'field' }, [
        el('label', { text: 'Spent so far' }),
        el('div', { class: 'value-lg', text: (a.spent || 0).toLocaleString() })
      ])
    ]),
    el('div', { class: 'row', style: 'margin-top:4px' }, [
      el('button', {
        class: 'btn primary', html: `${icon('wallet')} Add or take back`,
        onclick: (event) => { event.target.closest('.modal-backdrop').remove(); balanceDialog(a); }
      }),
      el('button', {
        class: 'btn', html: `${icon('qr')} Make a code for them`,
        onclick: (event) => { event.target.closest('.modal-backdrop').remove(); codeDialog(a); }
      })
    ]),
    data.ledger.length
      ? el('div', { class: 'section-title', text: 'History' })
      : ''   // append() would print a null as the word "null"
  );

  if (data.ledger.length) {
    const lwrap = el('div', { class: 'table-wrap' });
    const ltable = el('table');
    ltable.innerHTML = '<thead><tr><th>When</th><th>Change</th><th>Why</th></tr></thead>';
    const lbody = el('tbody');
    for (const line of data.ledger) {
      lbody.append(el('tr', {}, [
        el('td', { class: 'muted mono', text: fmtDate(line.at) }),
        el('td', {}, [el('strong', {
          class: line.amount >= 0 ? 'ok-text' : 'bad-text',
          text: `${line.amount >= 0 ? '+' : ''}${line.amount.toLocaleString()}`
        })]),
        el('td', { class: 'muted', text: line.reason })
      ]));
    }
    ltable.append(lbody);
    mountTable(lwrap, ltable);
    panels.Balance.append(lwrap);
  }

  modal({ title: a.name, body: wrap, width: 760, actions: false });
}

/**
 * Money in or out of one panel's balance.
 *
 * The same thing the Balance tab does, one key away from the list: crediting
 * somebody who paid, or taking back what was credited by mistake, is the thing
 * a leader does most and it should not need three clicks to find.
 */
function balanceDialog(admin) {
  let sign = 1;
  const amount = el('input', { type: 'number', min: '0', placeholder: '100000' });
  const reason = el('input', { placeholder: 'why' });
  const after = el('div', { class: 'hint' });

  const show = () => {
    const n = Math.round(Number(amount.value) || 0);
    after.textContent = n
      ? t(`Balance becomes ${(admin.balance + sign * n).toLocaleString()}`)
      : '';
  };
  amount.addEventListener('input', show);

  const pick = segmented(
    [{ value: 'add', label: 'Add' }, { value: 'take', label: 'Take back' }],
    'add',
    (value) => { sign = value === 'add' ? 1 : -1; show(); }
  );

  const form = el('div', { class: 'form-grid' }, [
    el('div', { class: 'field full' }, [
      el('label', { text: 'Balance now' }),
      el('div', { class: 'value-lg', text: admin.balance.toLocaleString() })
    ]),
    el('div', { class: 'field' }, [el('label', { text: 'Add or take back' }), pick]),
    el('div', { class: 'field' }, [el('label', { text: 'Amount' }), amount, after]),
    el('div', { class: 'field full' }, [
      el('label', { text: 'Note' }), reason,
      el('div', { class: 'hint', text: 'Shows in their balance history. Leave it blank if there is nothing to say.' })
    ])
  ]);

  modal({
    title: `Balance for ${admin.name}`,
    body: form,
    width: 560,
    actions: [{
      label: 'Apply',
      kind: 'primary',
      onClick: async (close) => {
        const n = Math.round(Number(amount.value) || 0);
        if (n <= 0) return toast('Type an amount first', 'err');
        try {
          const result = await api.post(`/admins/${admin.id}/balance`, {
            amount: sign * n,
            reason: reason.value.trim() || (sign > 0 ? 'added by the leader' : 'taken back by the leader')
          });
          close();
          toast(`Balance is now ${result.balance.toLocaleString()}`);
          render();
        } catch (err) { toast(err.message, 'err'); }
      }
    }]
  });
}

/**
 * A code worth money, for one panel.
 *
 * Always for one: a code anybody could redeem is a code the wrong person
 * redeems. The kind says whether it is balance they paid for or balance you
 * are giving them - it spends the same either way, and the difference shows up
 * in their history and in yours.
 */
function codeDialog(admin) {
  const data = state.admins || { admins: [] };
  const panels = data.admins || [];
  let kind = 'topup';

  const who = selectOf(
    [{ value: '', label: 'Pick a panel' }].concat(panels.map((a) => ({ value: a.id, label: a.name }))),
    admin ? admin.id : ''
  );
  const amount = el('input', { type: 'number', min: '0', placeholder: '1000000' });
  const pick = segmented(
    [{ value: 'topup', label: 'Paid top-up' }, { value: 'gift', label: 'Gift' }],
    'topup',
    (value) => { kind = value; }
  );
  const out = el('div', { class: 'hint', style: 'margin-top:12px' });

  modal({
    title: admin ? `A code for ${admin.name}` : 'Make a code',
    subtitle: 'Only the panel you choose can use it, and only once.',
    body: el('div', {}, [
      el('div', { class: 'form-grid' }, [
        el('div', { class: 'field full' }, [el('label', { text: 'For which panel' }), who]),
        el('div', { class: 'field' }, [el('label', { text: 'Worth' }), amount]),
        el('div', { class: 'field' }, [
          el('label', { text: 'What it is' }), pick,
          el('div', { class: 'hint', text: 'Balance they paid for, or balance you are giving them.' })
        ])
      ]),
      out
    ]),
    width: 560,
    actions: [{
      label: 'Make the code',
      kind: 'primary',
      onClick: async () => {
        try {
          const code = await api.post('/admins/codes', {
            amount: Number(amount.value),
            resellerId: who.value,
            kind
          });
          out.className = 'hint';
          out.innerHTML = '';
          out.append(
            el('div', { class: 'link-box', text: code.code }),
            el('div', { class: 'row', style: 'margin-top:8px' }, [
              el('button', { class: 'btn', html: `${icon('copy')} Copy the code`, onclick: () => copy(code.code) })
            ])
          );
          hydrateIcons(out);
          render();
        } catch (err) {
          out.className = 'hint bad-text';
          out.textContent = err.message;
        }
      }
    }]
  });
}

/* -------------------------------- page: bot ------------------------------ */

const BOT_ACTIONS = [
  { value: 'screen', label: 'Open a screen' },
  { value: 'plans', label: 'Show the plans' },
  { value: 'configs', label: 'Send their configs' },
  { value: 'trial', label: 'Give a test config' },
  { value: 'support', label: 'Support screen' },
  { value: 'url', label: 'Open a link' },
  { value: 'text', label: 'Show a message' }
];

/** What the user will actually see in Telegram, drawn from a screen. */
function botPreview(screen, brand) {
  const body = String(screen.text || '')
    .replace(/{name}/g, 'Ali')
    .replace(/{brand}/g, brand || 'NexV')
    .replace(/{admin}/g, '@admin');
  const bubble = el('div', { class: 'tg-bubble' });
  // the bot sends HTML, so show it as the user would read it
  bubble.innerHTML = body
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/&lt;(\/?)(b|i|code|u|s)&gt;/g, '<$1$2>')
    .replace(/\n/g, '<br>');
  const keys = el('div', { class: 'tg-keys' });
  for (const row of (screen.buttons || [])) {
    const line = el('div', { class: 'tg-row' });
    for (const btn of row) line.append(el('span', { class: 'tg-key', text: btn.label }));
    if (line.children.length) keys.append(line);
  }
  return el('div', { class: 'tg-preview' }, [bubble, keys]);
}

/** One screen's editor: its text, and rows of inline buttons under it. */
function botScreenCard(screen, ctx) {
  const card = el('div', { class: 'card bot-screen' });
  const redraw = () => { ctx.refresh(); };

  const key = el('input', { value: screen.key || '', placeholder: 'start' });
  key.addEventListener('input', () => { screen.key = key.value.toLowerCase().replace(/[^a-z0-9_]/g, ''); });
  const title = el('input', { value: screen.title || '', placeholder: 'Welcome' });
  title.addEventListener('input', () => { screen.title = title.value; });
  const text = el('textarea', { style: 'min-height:110px' }, [screen.text || '']);
  text.addEventListener('input', () => { screen.text = text.value; ctx.preview(); });

  const grid = el('div', { class: 'form-grid' });
  formField(grid, 'Screen key', key, { hint: 'start is the first screen' });
  formField(grid, 'Title', title);
  formField(grid, 'Message', text, { full: true, hint: 'Placeholders: {name} {brand} {admin} · HTML: <b> <i> <code>' });

  const rows = el('div', { class: 'bot-rows' });
  const drawRows = () => {
    rows.innerHTML = '';
    screen.buttons = screen.buttons || [];
    screen.buttons.forEach((row, rowIndex) => {
      const line = el('div', { class: 'bot-row' });
      row.forEach((btn, btnIndex) => {
        const label = el('input', { value: btn.label || '', placeholder: 'Button text' });
        label.addEventListener('input', () => { btn.label = label.value; ctx.preview(); });
        const action = selectOf(BOT_ACTIONS, btn.action || 'screen');
        const value = el('input', {
          value: btn.value || '',
          placeholder: btn.action === 'url' ? 'https://…' : 'screen key'
        });
        const needsValue = () => ['screen', 'url', 'text'].includes(action.value);
        value.hidden = !needsValue();
        action.addEventListener('change', () => {
          btn.action = action.value;
          value.hidden = !needsValue();
          value.placeholder = action.value === 'url' ? 'https://…' : action.value === 'text' ? 'message' : 'screen key';
          ctx.preview();
        });
        value.addEventListener('input', () => { btn.value = value.value; });
        line.append(el('div', { class: 'bot-btn' }, [
          label, action, value,
          el('button', {
            class: 'btn icon danger', title: 'Remove button', html: icon('trash'),
            onclick: () => { row.splice(btnIndex, 1); if (!row.length) screen.buttons.splice(rowIndex, 1); drawRows(); ctx.preview(); }
          })
        ]));
      });
      if (row.length < 2) {
        line.append(el('button', {
          class: 'btn ghost', text: '+ side by side',
          onclick: () => { row.push({ label: 'Button', action: 'screen', value: 'start' }); drawRows(); ctx.preview(); }
        }));
      }
      rows.append(line);
    });
    rows.append(el('button', {
      class: 'btn', html: `${icon('plus')} Add a button row`,
      onclick: () => { screen.buttons.push([{ label: 'Button', action: 'screen', value: 'start' }]); drawRows(); ctx.preview(); }
    }));
    hydrateIcons(rows);
  };
  drawRows();

  card.append(
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: screen.title || screen.key || 'Screen' }),
      el('button', {
        class: 'btn icon danger', title: 'Delete this screen', html: icon('trash'),
        onclick: () => { ctx.remove(screen); redraw(); }
      })
    ]),
    grid,
    el('div', { class: 'section-title', text: 'Inline buttons' }),
    rows
  );
  hydrateIcons(card);
  return card;
}

/**
 * A reseller's bot, kept in a file of its own.
 *
 * Not beside the leader's: the leader's bot is the one selling on this server
 * every day, and nothing a reseller types should be able to disturb it. One
 * file per panel also means a broken one is one broken file.
 */
async function renderResellerBot(view) {
  const data = await api.get('/reseller/bot');

  const token = el('input', { type: 'password', placeholder: data.hasToken ? 'a token is saved' : '123456:ABC-DEF…' });
  const brand = el('input', { value: data.brand || '' });
  const currency = el('input', { value: data.currency || 'تومان' });
  const adminId = el('input', { value: data.adminId || '', placeholder: '123456789' });

  const form = el('div', { class: 'form-grid' });
  formField(form, 'Bot token from @BotFather', token, {
    full: true,
    hint: data.hasToken ? 'A token is saved. Type a new one to replace it.' : 'Talk to @BotFather, send /newbot, and paste the token here.'
  });
  formField(form, 'Your Telegram id', adminId, { hint: 'Where your own orders arrive.' });
  formField(form, 'Brand name', brand);
  formField(form, 'Currency', currency);

  view.append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:14px' }, [
      el('strong', { text: 'Your bot' }),
      el('span', { class: `chip ${data.live ? 'ok' : 'warn'}`, html: `<i></i>${data.live ? 'Running' : 'Saved, not running yet'}` })
    ]),
    form,
    el('div', { class: 'row', style: 'margin-top:8px' }, [
      el('button', {
        class: 'btn primary', text: 'Save',
        onclick: async () => {
          try {
            await api.put('/reseller/bot', {
              token: token.value.trim() || undefined,
              brand: brand.value, currency: currency.value, adminId: adminId.value.trim()
            });
            toast('Saved');
            token.value = '';
          } catch (err) { toast(err.message, 'err'); }
        }
      })
    ]),
    /* said plainly rather than left to be discovered: settings that are stored
       but not yet running are a promise the panel has not kept */
    el('div', { class: 'hint', style: 'margin-top:12px', text: 'These are kept in your own file on the server, separate from anyone else\u2019s. Your bot starts serving once the panel owner switches reseller bots on — ask them if it has not.' })
  ]));
}

/*
 * A price somebody reads: 90,000 rather than 89,999.99.
 *
 * The same rounding the bot does when it works a discount out, so the figure
 * the panel promises under a plan is the figure the buyer is charged. Kept
 * here rather than in two places for exactly that reason.
 */
function tidyMoney(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v >= 10000) return Math.round(v / 1000) * 1000;
  if (v >= 1000) return Math.round(v / 100) * 100;
  return v;
}

async function renderBot(view) {
  if (isReseller()) return renderResellerBot(view);
  const data = await api.get('/bot');
  /* the inbound list used to be fetched here for the two pickers that have
     since gone: the trial and a custom sale both go on every inbound that is
     switched on, so there is nothing left on this page to choose between */
  const draft = {
    brand: data.brand,
    currency: data.currency,
    adminId: data.adminId,
    screens: JSON.parse(JSON.stringify(data.screens || [])),
    plans: JSON.parse(JSON.stringify(data.plans || [])),
    pay: JSON.parse(JSON.stringify(data.pay || { card: {}, crypto: { wallets: [] } })),
    channel: JSON.parse(JSON.stringify(data.channel || { enable: false, id: '', link: '', text: '' })),
    pricePerGB: Number(data.pricePerGB) || 0,
    trial: JSON.parse(JSON.stringify(data.trial || { enable: true, mb: 100, days: 1, inboundId: '', oncePerUser: true })),
    custom: JSON.parse(JSON.stringify(data.custom || { enable: false, minGB: 1, maxGB: 0, days: 30, inboundId: '' })),
    offer: JSON.parse(JSON.stringify(data.offer
      || { enable: false, percent: 0, plans: {}, custom: true, label: '' })),
    reward: JSON.parse(JSON.stringify(data.reward
      || { enable: false, need: 5, planId: '', label: '🎁 اشتراک رایگان', text: '' })),
    access: JSON.parse(JSON.stringify(data.access || { chooseName: true }))
  };

  /*
   * No Screens tab. The bot is meant to be a simple one - the menus it ships
   * with are the menus - and a page of free-text editing for them invited
   * breaking the thing rather than selling with it. The screens themselves are
   * untouched: they are still loaded, still saved, and still what the bot
   * shows; there is just no longer a tab for rewriting them.
   */
  const { wrap, panels: topPanels } = tabbed(['Setup', 'Mini app', 'Admin panels', 'Plans', 'Reward', 'Message', 'Access user', 'Payment', 'Help', 'Channel', 'Orders', 'AI']);
  /* everything to do with the plans is one tab with a strip of its own: the
     list itself, the sale, the test config and buying by the gigabyte */
  const planTabs = tabbed(['Plans', 'Offer', 'Test config', 'Manual plan']);
  const panels = Object.assign({}, topPanels, planTabs.panels);
  for (const panel of [...Object.values(topPanels), ...Object.values(planTabs.panels)]) panel.className = 'tab-panel';
  topPanels.Plans.append(planTabs.wrap);
  view.append(wrap);

  const save = async (extra) => {
    const payload = Object.assign({
      brand: draft.brand, currency: draft.currency, adminId: draft.adminId,
      screens: draft.screens, plans: draft.plans, pay: draft.pay, channel: draft.channel,
      pricePerGB: draft.pricePerGB, trial: draft.trial, custom: draft.custom,
      reward: draft.reward, offer: draft.offer,
      access: draft.access, startOnFirstUse: draft.startOnFirstUse,
      buttonStyle: draft.buttonStyle, viaOutbound: draft.viaOutbound,
      delivery: draft.delivery
    }, extra || {});
    try {
      await api.put('/bot', payload);
      toast('Bot saved');
    } catch (err) { toast(err.message, 'err'); }
  };

  /* ---- Setup ---- */
  const statusChip = el('span', { class: 'chip' });
  const paintStatus = (status) => {
    statusChip.className = `chip ${status.running ? 'ok' : ''}`;
    statusChip.innerHTML = `<i></i>${t(status.running
      ? `Running${status.username ? ` as @${status.username}` : ''}`
      : 'Stopped')}`;
  };
  paintStatus(data.status);

  const token = el('input', { type: 'password', placeholder: data.hasToken ? data.tokenHint : '123456:ABC-DEF…' });
  const admin = el('input', { value: data.adminId || '', placeholder: '123456789 or @username' });
  admin.addEventListener('input', () => { draft.adminId = admin.value.trim(); });
  const brand = el('input', { value: data.brand || 'NexV' });
  brand.addEventListener('input', () => { draft.brand = brand.value; });
  const currency = el('input', { value: data.currency || 'Toman' });
  currency.addEventListener('input', () => { draft.currency = currency.value; });

  const setupGrid = el('div', { class: 'form-grid' });
  formField(setupGrid, 'Bot token from @BotFather', token, {
    full: true,
    hint: data.hasToken ? `A token is saved (${data.tokenHint}). Type a new one to replace it.` : 'Talk to @BotFather, send /newbot, and paste the token here.'
  });
  /*
   * Whether the bot can actually write to that admin.
   *
   * Telegram will not let a bot open a chat with somebody who has never
   * pressed Start on it, so an id typed in here and never used is a support
   * inbox that silently goes nowhere. Asked on demand rather than on every
   * page load, since it is a round trip to Telegram.
   */
  const adminState = el('div', { class: 'hint', style: 'margin-top:6px' });
  const adminTest = el('button', { class: 'btn ghost', text: 'Can the bot reach you?' });
  adminTest.onclick = async () => {
    adminState.className = 'hint';
    adminState.textContent = t('Asking Telegram\u2026');
    try {
      const out = await api.get('/bot/admin-check');
      adminState.className = out.ok ? 'notice ok' : 'notice danger';
      adminState.style.marginTop = '8px';
      adminState.textContent = out.ok
        ? `${t('Yes \u2014 support messages will reach')} ${out.name}`
        : out.why;
    } catch (err) {
      adminState.className = 'notice danger';
      adminState.textContent = err.message;
    }
  };
  formField(setupGrid, 'Admin', el('div', { class: 'stack', style: 'gap:8px' }, [
    admin,
    el('div', { class: 'row' }, [adminTest]),
    adminState
  ]), {
    hint: 'Numeric id or @username. Send /id to your bot to learn your id. A bot cannot message an @username, and cannot message anybody who has never pressed Start on it \u2014 so open your bot as yourself and press Start, then test it here.'
  });
  formField(setupGrid, 'Brand name', brand, { hint: 'Used wherever {brand} appears' });
  formField(setupGrid, 'Currency', currency);

  /* set further down, once the Manual plan rows exist: changing the price per
     gigabyte changes what every length costs, including the ones with no box
     of their own to type in */
  let refreshTermSums = () => {};
  const perGB = numField(data.pricePerGB || 0, {
    onInput: (n) => { draft.pricePerGB = Math.max(0, n); refreshTermSums(); }
  });
  /* "Price" on its own is what a plan costs, which is on another tab entirely;
     this one is per gigabyte and the label has to say so */
  formField(setupGrid, 'Price per GB', perGB, {
    hint: 'What one gigabyte costs. Custom-volume buying uses this, and stays off until it is set.'
  });

  /*
   * When a sold config's days begin. Left on, the clock is unwound until the
   * first byte moves - kinder to a buyer who installs on Friday - but the
   * panel then shows no expiry date at all until they do, which reads as the
   * length you set having been ignored.
   */
  draft.startOnFirstUse = data.startOnFirstUse === true;
  /* the colour of the keys in the bot. Telegram draws these from 2026 on and
     an older app simply ignores the field, so there is nothing to lose */
  draft.buttonStyle = data.buttonStyle === undefined ? 'success' : data.buttonStyle;
  const btnStyle = selectOf([
    { value: 'success', label: t('Green') },
    { value: 'primary', label: t('Blue') },
    { value: 'danger', label: t('Red') },
    { value: 'neutral', label: t('Grey') },
    { value: '', label: t('Whatever the app uses') }
  ], draft.buttonStyle);
  btnStyle.addEventListener('change', () => { draft.buttonStyle = btnStyle.value; });
  formField(setupGrid, 'Button colour', btnStyle, {
    hint: 'The colour of the keys inside the bot. Delete and Cancel stay red whatever this says. Telegram apps older than February 2026 draw them their own way and ignore this.'
  });

  /*
   * Which way out the bot's own traffic takes.
   *
   * A server in Iran cannot reach Telegram at all, so the bot never starts on
   * one - while the same server is already selling a way abroad. Picking that
   * outbound here sends the bot through it too.
   */
  draft.viaOutbound = data.viaOutbound || '';
  const via = selectOf((data.outbounds || [{ tag: '', label: 'The server itself (direct)' }])
    .map((o) => ({ value: o.tag, label: t(o.label) })), draft.viaOutbound);
  via.addEventListener('change', () => { draft.viaOutbound = via.value; });
  formField(setupGrid, 'Bot connects through', via, {
    hint: 'Leave this on the server itself unless the server cannot reach Telegram. Where it cannot \u2014 an Iranian server, where the bot otherwise never starts \u2014 pick an outbound that can, and the bot goes out through it. Xray must be running for that.'
  });

  const clock = switchFor(draft, 'startOnFirstUse', 'Start the days on first use, not at the sale');
  setupGrid.append(el('div', { class: 'field full' }, [
    clock,
    el('div', { class: 'hint', text: 'Off (the default): the days start the moment it is sold, so a 60-day service expires 60 days from the sale and the date is on the panel straight away. On: the config shows "Not started" until the buyer first uses it — kinder to them, but it has no expiry date at all until they do, and none if they never do.' })
  ]));

  /*
   * Start, or stop - and which of the two it is kept in a variable.
   *
   * It used to be read back out of the key's own label, with
   * `textContent.includes('Stop')`. That label is translated, so on a Persian
   * panel it reads "توقف ربات", the test was false every time, and pressing
   * Stop called start instead - which, on a bot already running, returns its
   * status and changes nothing. The key simply did nothing, for ever, and the
   * only way out was the terminal. The label was also written back in English
   * afterwards, so a Persian panel ended up with an English key on it.
   */
  let botRunning = !!data.status.running;
  const paintStartBtn = () => {
    startBtn.innerHTML = tHtml(`${icon('power')} ${botRunning ? 'Stop the bot' : 'Start the bot'}`);
    hydrateIcons(startBtn);
  };
  const startBtn = el('button', {
    class: 'btn primary',
    onclick: async () => {
      startBtn.disabled = true;
      try {
        const status = await api.post(botRunning ? '/bot/stop' : '/bot/start', {});
        botRunning = !!status.running;
        paintStatus(status);
        paintStartBtn();
        toast(botRunning ? 'The bot is listening' : 'The bot is stopped');
      } catch (err) { toast(err.message, 'err'); }
      startBtn.disabled = false;
    }
  });
  paintStartBtn();

  panels.Setup.append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:14px' }, [
      el('strong', { text: 'Connection' }), statusChip
    ]),
    setupGrid,
    el('div', { class: 'row', style: 'margin-top:8px' }, [
      el('button', {
        class: 'btn primary', text: 'Save',
        onclick: () => save(token.value.trim() ? { token: token.value.trim() } : null)
      }),
      el('button', {
        class: 'btn', text: 'Test the token',
        onclick: async () => {
          try {
            const me = await api.post('/bot/test', token.value.trim() ? { token: token.value.trim() } : {});
            toast(`Token belongs to @${me.username}`);
          } catch (err) { toast(err.message, 'err'); }
        }
      }),
      /* the token being valid is not the same as the bot being able to reach
         you, and it is the second one that a sale depends on */
      el('button', {
        class: 'btn ghost', text: 'Send me a test order',
        title: 'Sends the message a real receipt would send, so you can see it arrive',
        onclick: async (event) => {
          const key = event.currentTarget;
          key.disabled = true;
          try {
            await api.post('/bot/test-message', {});
            toast('Sent — check Telegram');
          } catch (err) { toast(err.message, 'err'); }
          key.disabled = false;
        }
      }),
      startBtn,
      /*
       * Refresh: drop whatever the bot is holding from before the latest
       * change, re-read it from Telegram, and send the admin a fresh menu -
       * old messages keep the buttons they were sent with, so a new one is
       * how the change is seen in Telegram. A light version of this already
       * runs after every save; this is the manual, complete one.
       */
      el('button', {
        class: 'btn', html: `${icon('refresh')} ${t('Refresh the bot')}`,
        title: t('Applies every change now and sends you the fresh menu in Telegram'),
        onclick: async (event) => {
          const key = event.currentTarget;
          key.disabled = true;
          try {
            const out = await api.post('/bot/refresh', {});
            toast(out.preview ? t('Refreshed - the new menu is in your Telegram') : t('Refreshed'), 'ok');
            if (out.status) { paintStatus(out.status); }
          } catch (err) { toast(err.message, 'err'); }
          key.disabled = false;
        }
      }),
    ]),
    /*
     * Not linked is not a hint, it is a fault: every support message a
     * customer sends goes nowhere until the admin has pressed Start once, and
     * a grey line under a form is where that goes unread.
     */
    data.adminLinked
      ? el('div', { class: 'hint', style: 'margin-top:12px',
        text: 'The admin chat is linked, so orders, alerts and support messages reach you.' })
      : el('div', { class: 'notice danger', style: 'margin-top:12px' }, [
        el('div', { text: 'The bot cannot message you yet.' }),
        el('div', { class: 'hint', style: 'margin-top:6px' }, [
          'Telegram does not let a bot open a chat with somebody who has never pressed Start on it. '
          + 'Open your bot from the admin account and send /start once \u2014 until then, every support '
          + 'message a customer sends goes nowhere, and orders and backups cannot reach you either.'
        ])
      ]),
    data.adminError
      ? el('div', { class: 'notice warn', style: 'margin-top:10px' }, [
        `${t('The last message to you failed')}: ${data.adminError}`
      ])
      : null
  ]));

  /* ---- Plans ---- */
  /* a column with a gap: the cards used to be appended straight onto a bare
     div and sat flush against each other, so four plans read as one long
     form and it took a moment to see where one ended */
  const plansBox = el('div', { class: 'stack-list' });

  /*
   * Move a plan, and save the new order at once.
   *
   * The arrows used to change only the page: the bot kept its old order
   * until "Save plans" was pressed, and nothing said so - so the panel
   * showed one order and the bot another. A move is a deliberate act with
   * nothing to type, so it is saved the moment it happens.
   *
   * A plan added on this page has no id until the server gives it one, and
   * the server gives a new one on every save. Saving after each move would
   * then hand that plan a different id each time, so it gets one here first.
   */
  const ensureIds = () => {
    for (const p of draft.plans) {
      if (!p.id) p.id = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
        : `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    }
  };
  const movePlan = async (from, to) => {
    if (to < 0 || to >= draft.plans.length || from === to) return;
    const [p] = draft.plans.splice(from, 1);
    draft.plans.splice(to, 0, p);
    ensureIds();
    drawPlans();
    try {
      await api.put('/bot', { plans: draft.plans });
      toast(t('Order saved - the bot shows it now'), 'ok');
    } catch (err) { toast(err.message, 'err'); }
  };

  const drawPlans = () => {
    plansBox.innerHTML = '';
    draft.plans.forEach((plan, index) => {
      const grid = el('div', { class: 'form-grid' });
      const bind = (field, control, cast) => {
        control.addEventListener('input', () => { plan[field] = cast ? cast(control.value) : control.value; });
        return control;
      };
      formField(grid, 'Name', bind('name', el('input', { value: plan.name || '' })));
      formField(grid, 'Price', bind('price', el('input', { value: plan.price || '' })));
      formField(grid, 'Quota (GB)', bind('gb', el('input', { type: 'number', min: '0', value: plan.gb || 0 }), Number), { hint: '0 means unlimited' });
      formField(grid, 'Days', bind('days', el('input', { type: 'number', min: '1', value: plan.days || 30 }), Number));

      /*
       * The discount, under the price it comes off.
       *
       * It used to be a row in a table on the Offer tab, keyed by plan id -
       * the number on one tab and the plan it applied to on another, which
       * is a thing to keep in your head rather than a thing to read. Here it
       * is the next box along from the price, and what the buyer ends up
       * paying is worked out under it as the admin types, so nobody has to
       * do the arithmetic to find out what they just did.
       */
      const paid = el('div', { class: 'hint' });
      const discount = el('input', {
        type: 'number', min: '0', max: '95', value: plan.discount || '', placeholder: '0'
      });
      const sayPaid = () => {
        const was = Number(String(plan.price || '').replace(/[^\d.]/g, '')) || 0;
        const pc = Math.min(95, Math.max(0, Math.round(Number(plan.discount) || 0)));
        if (!was) { paid.textContent = t('Set a price first'); return; }
        if (!pc) { paid.textContent = `${t('They pay')} ${was.toLocaleString('en-US')}`; return; }
        const now = tidyMoney(was * (1 - pc / 100));
        paid.textContent = `${t('They pay')} ${now.toLocaleString('en-US')} `
          + `(${t('was')} ${was.toLocaleString('en-US')}, −${pc}%)`;
      };
      discount.addEventListener('input', () => {
        const n = Math.round(Number(discount.value) || 0);
        plan.discount = n > 0 ? Math.min(95, n) : 0;
        sayPaid();
      });
      grid.querySelectorAll('input')[1].addEventListener('input', sayPaid);
      formField(grid, 'Discount (%)', discount, {
        hint: 'Comes straight off this plan, on its own — no switch to turn on. '
          + 'The price above stays as you typed it, so clearing this box puts the plan back to full price.'
      });
      sayPaid();
      grid.append(el('div', { class: 'field full' }, [paid]));

      /*
       * And the colour of this plan's key in the bot.
       *
       * Telegram paints an inline key one of three colours and nothing else,
       * so these are the three it takes. It is for singling one plan out -
       * painting all of them is the same as painting none.
       */
      formField(grid, 'This plan\u2019s button colour', selectOf([
        { value: '', label: 'Default' },
        { value: 'success', label: '🟢 Green' },
        { value: 'primary', label: '🔵 Blue' },
        { value: 'danger', label: '🔴 Red' },
        { value: 'neutral', label: '⚪ Grey' }
      ], plan.style || ''), {
        hint: 'The colour of this plan\u2019s button in the bot. Colour one, not all of them — '
          + 'when every key is green none of them stands out.'
      });
      const colour = grid.querySelectorAll('select');
      colour[colour.length - 1].addEventListener('change', (ev) => { plan.style = ev.target.value; });

      /* no inbound picker: a sale goes out on every inbound that is switched
         on, so there is nothing here to choose and nothing to keep in step
         when an inbound is replaced */
      plansBox.append(el('div', { class: 'card' }, [
        el('div', { class: 'between', style: 'margin-bottom:12px' }, [
          el('strong', { class: 'user-text', text: `${index + 1}. ${plan.name || 'Plan'}` }),
          /*
           * The order here is the order of the buttons in the bot: the list
           * is saved as it stands and the bot reads it top to bottom. So
           * moving a plan is moving it in the array - to the top, one up or
           * one down - and Save carries it to the bot.
           */
          el('div', { class: 'row', style: 'gap:6px' }, [
            el('button', {
              class: 'btn icon ghost', title: 'Move to the top', text: '⤒',
              disabled: index === 0,
              onclick: () => movePlan(index, 0)
            }),
            el('button', {
              class: 'btn icon ghost', title: 'Move up', html: icon('up'),
              disabled: index === 0,
              onclick: () => movePlan(index, index - 1)
            }),
            el('button', {
              class: 'btn icon ghost', title: 'Move down', html: icon('down'),
              disabled: index === draft.plans.length - 1,
              onclick: () => movePlan(index, index + 1)
            }),
            el('button', {
              class: 'btn icon danger', title: 'Remove', html: icon('trash'),
              onclick: () => { draft.plans.splice(index, 1); drawPlans(); }
            })
          ])
        ]),
        grid
      ]));
    });
    plansBox.append(el('div', { class: 'row' }, [
      el('button', {
        class: 'btn', html: `${icon('plus')} Add a plan`,
        onclick: () => {
          draft.plans.push({ name: 'New plan', gb: 30, days: 30, price: '0', discount: 0, style: '', enable: true });
          drawPlans();
        }
      }),
      el('button', { class: 'btn primary', text: 'Save plans', onclick: () => save() })
    ]));

    hydrateIcons(plansBox);
  };
  drawPlans();
  panels.Plans.append(plansBox);

  /* ---- Test config: the free sample, on a tab of its own ---- */
  const bindTo = (obj, field, control, cast) => {
    control.addEventListener('input', () => { obj[field] = cast ? cast(control.value) : control.value; });
    return control;
  };
  /* a function rather than a const: the Setup tab above uses it too, and a
     const here would not exist yet by the time that code runs */
  function switchFor(obj, field, label, onDefault) {
    const box = el('input', { type: 'checkbox' });
    box.checked = onDefault ? obj[field] !== false : !!obj[field];
    box.addEventListener('change', () => { obj[field] = box.checked; });
    return el('label', { class: 'switch' }, [box, el('span', { class: 'track' }), el('span', { class: 'muted', text: label })]);
  }
  const trial = draft.trial = draft.trial || { enable: true, mb: 100, days: 1, inboundId: '', oncePerUser: true };
  const trialGrid = el('div', { class: 'form-grid' });
  formField(trialGrid, 'Quota (MB)', bindTo(trial, 'mb', el('input', { type: 'number', min: '1', value: trial.mb ?? 100 }), Number));
  formField(trialGrid, 'Days', bindTo(trial, 'days', el('input', { type: 'number', min: '1', value: trial.days ?? 1 }), Number));
  trialGrid.append(el('div', { class: 'field full' }, [switchFor(trial, 'oncePerUser', 'One per Telegram account', true)]));

  panels['Test config'].append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '🎁 Test config' }), switchFor(trial, 'enable', 'Offer it', true)
    ]),
    trialGrid,
    el('div', { class: 'hint', text: 'The bot asks the buyer for a name, then makes the config and sends the link. It goes on every inbound that is switched on, the same as a sale, so there is nothing to pick here. When the days start follows the setting on the Setup tab.' }),
    el('div', { class: 'row', style: 'margin-top:12px' }, [
      el('button', { class: 'btn primary', text: 'Save', onclick: () => save() })
    ])
  ]));

  /* ---- who has had one, and the way to start that over ---- */
  const takenLine = el('div', { class: 'muted' });
  const paintTaken = (n) => {
    takenLine.textContent = n
      ? t(`${n} people have taken a test config`)
      : t('Nobody has taken a test config yet');
  };
  paintTaken(Number(data.trialsTaken) || 0);

  const resetBtn = el('button', {
    class: 'btn', html: `${icon('update')} Let everyone take one again`,
    onclick: () => confirmDialog(
      'Everyone who has already taken a test config will be able to take one more. The configs they already have are not touched.',
      async () => {
        resetBtn.disabled = true;
        try {
          const out = await api.post('/bot/trial/reset', {});
          paintTaken(0);
          toast(out.cleared
            ? `${out.cleared} people can take one again`
            : 'Everyone can take one again');
        } catch (err) { toast(err.message, 'err'); }
        resetBtn.disabled = false;
      }
    )
  });

  panels['Test config'].append(el('div', { class: 'card', style: 'margin-top:16px' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: 'Who has had one' }), takenLine
    ]),
    el('div', { class: 'hint', style: 'margin-bottom:12px', text: 'One per Telegram account is remembered here, not read off the client list - a test config is small and short, so it expires and gets swept up, and that must not quietly hand everybody another one.' }),
    el('div', { class: 'row' }, [resetBtn])
  ]));
  hydrateIcons(panels['Test config']);

  /* ----------------------------- the reward ----------------------------- */
  /*
   * Bring people to the bot, get a subscription.
   *
   * The plan is picked from the ones already on the Plans tab rather than
   * typed as a quota and a number of months: a reward that is "10 GB for a
   * month" written out a second time is one more place for those two numbers
   * to drift apart from the plan everybody else is buying.
   */
  const reward = draft.reward = draft.reward
    || { enable: false, need: 5, planId: '', label: '🎁 اشتراک رایگان', text: '' };
  const rewardStats = data.rewardStats || { invited: 0, given: 0, people: [], known: 0 };

  const rewardGrid = el('div', { class: 'form-grid' });
  formField(rewardGrid, 'People needed', bindTo(reward, 'need',
    el('input', { type: 'number', min: '1', max: '1000', value: reward.need ?? 5 }), Number), {
    hint: 'How many new people have to start the bot through somebody\u2019s link before they get the plan.'
  });
  const planOptions = [{ value: '', label: 'Pick a plan' }]
    .concat((draft.plans || []).map((p) => ({ value: p.id, label: `${p.name} — ${p.gb || 0}GB · ${p.days || 0}d` })));
  const rewardPlan = selectOf(planOptions, reward.planId || '');
  rewardPlan.addEventListener('change', () => { reward.planId = rewardPlan.value; });
  formField(rewardGrid, 'What they get', rewardPlan, {
    hint: 'One of the plans above, handed over free. Without one the reward stays off, because there would be nothing to give.'
  });
  formField(rewardGrid, 'Button', bindTo(reward, 'label',
    el('input', { value: reward.label || '🎁 اشتراک رایگان', maxLength: 40 })), {
    hint: 'Appears on the bot\u2019s first screen while the reward is on.'
  });
  formField(rewardGrid, 'What the bot says', bindTo(reward, 'text',
    el('textarea', { rows: 3, value: reward.text || '' })), {
    full: true,
    hint: 'Left empty, the bot writes the sentence itself from the number and the plan.'
  });

  panels.Reward.append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '🎁 Invite reward' }), switchFor(reward, 'enable', 'Offer it')
    ]),
    rewardGrid,
    el('div', { class: 'hint' }, [
      'Everyone who taps the button gets a link to this bot with a code of their own. '
      + 'Only people who have never started the bot count \u2014 not the sender, not anybody '
      + 'who already has a config or has ordered before, and nobody twice. Extra arrivals '
      + 'carry over towards the next one.'
    ]),
    el('div', { class: 'row', style: 'margin-top:12px' }, [
      el('button', { class: 'btn primary', text: 'Save', onclick: () => save() })
    ])
  ]));

  /* ---- and who is actually bringing people in ---- */
  const rewardTable = el('div', { class: 'table-wrap' });
  if (!rewardStats.people.length) {
    rewardTable.append(el('div', { class: 'empty', text: t('Nobody has invited anybody yet.') }));
  } else {
    const table = el('table');
    table.innerHTML = `<thead><tr><th>Telegram</th><th>Brought in</th><th>Reward</th></tr></thead>`;
    const body = el('tbody');
    for (const row of rewardStats.people) {
      body.append(el('tr', {}, [
        el('td', {}, [el('div', { class: 'cell-stack' }, [
          el('strong', { text: row.username ? `@${row.username}` : row.userId }),
          row.username ? el('div', { class: 'faint mono sub', text: row.userId }) : null
        ])]),
        el('td', { class: 'num', text: `${row.invited} / ${rewardStats.need}` }),
        el('td', {}, [row.taken
          ? el('span', { class: 'chip ok', html: `<i></i>${t('Taken')}` })
          : el('span', { class: 'chip', text: row.left === 1
            ? t('1 more to go') : t(`${row.left} more to go`) })])
      ]));
    }
    table.append(body);
    rewardTable.append(table);
  }

  /* ---- and the way to open it again, the way the test config has one ---- */
  const rewardReset = el('button', {
    class: 'btn', html: `${icon('update')} Let everyone earn it again`,
    onclick: () => confirmDialog(
      'Everybody who has already taken the reward will be able to earn another one, '
      + 'and everybody\u2019s count starts again from zero. The configs they already have '
      + 'are not touched, and the links they have handed out keep working.',
      async () => {
        try {
          const out = await api.post('/bot/reward/reset', {});
          toast(out.people ? `Reset for ${out.people} people` : 'Nothing to reset');
          render();
        } catch (err) { toast(err.message, 'err'); }
      }
    )
  });

  panels.Reward.append(el('div', { class: 'card', style: 'margin-top:16px' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: 'Who is inviting' }),
      el('span', { class: 'muted', text: t(`${rewardStats.invited} brought in · ${rewardStats.given} rewards given`) })
    ]),
    rewardTable,
    el('div', { class: 'hint', style: 'margin-top:10px',
      text: t(`The bot has met ${rewardStats.known} people in all. Anybody already in that list cannot be counted as a new arrival.`) }),
    el('div', { class: 'row', style: 'margin-top:12px' }, [rewardReset]),
    el('div', { class: 'hint', style: 'margin-top:6px',
      text: t('Each account gets the reward once. This opens it for everybody again.') })
  ]));
  hydrateIcons(panels.Reward);

  /* ------------------------------- Offer -------------------------------- */
  /*
   * A sale, across the shop or one plan at a time.
   *
   * Both are things a shop wants to say: ten per cent off everything is a
   * sale, and ten off the small one with twenty off the big one is pushing
   * people up the list. So there is one figure for everything and a figure
   * per plan that overrides it, and the table shows what each plan will
   * actually cost so nobody has to do the arithmetic to find out.
   *
   * Nothing here rewrites a plan's price. The prices stay as they were typed
   * and the discount is worked out wherever money is shown or taken, so
   * ending the sale is this one switch rather than editing every plan back.
   */
  const offer = draft.offer = draft.offer
    || { enable: false, percent: 0, plans: {}, custom: true, label: '' };
  if (!offer.plans || typeof offer.plans !== 'object') offer.plans = {};

  const offerRows = el('div');
  const priceOf = (p) => Number(String(p.price || '').replace(/[^\d.]/g, '')) || 0;
  const tidy = tidyMoney;
  /* the plan's own figure wins, and it is the plan's own field now - the
     table here and the box under the plan on the Plans tab are two views of
     the same number, so they cannot disagree */
  const cut = (p) => {
    const own = Math.min(95, Math.max(0, Math.round(Number(p.discount) || 0)));
    if (own > 0) return own;
    return offer.enable ? (Number(offer.percent) || 0) : 0;
  };

  const drawOffer = () => {
    offerRows.innerHTML = '';
    const list = (draft.plans || []).filter((p) => !p.custom);
    if (!list.length) {
      offerRows.append(el('div', { class: 'empty', text: t('Add a plan first.') }));
      return;
    }
    const table = el('table');
    table.innerHTML = '<thead><tr><th>Plan</th><th>Price</th><th>Discount %</th><th>They pay</th></tr></thead>';
    const body = el('tbody');
    for (const plan of list) {
      const was = priceOf(plan);
      const nowCell = el('td', { class: 'num' });
      const box = el('input', {
        type: 'number', min: '0', max: '95', style: 'max-width:90px',
        value: plan.discount || '',
        placeholder: String(offer.percent || 0)
      });
      const paint = () => {
        const percent = cut(plan);
        const now = percent ? tidy(was * (1 - percent / 100)) : was;
        nowCell.innerHTML = '';
        if (percent && now < was) {
          nowCell.append(
            el('span', { class: 'muted', style: 'text-decoration:line-through', text: was.toLocaleString('en-US') }),
            el('span', { text: ` ${now.toLocaleString('en-US')}` }),
            el('span', { class: 'chip ok', style: 'margin-inline-start:8px', text: `${percent}%` })
          );
        } else {
          nowCell.textContent = was.toLocaleString('en-US');
        }
      };
      box.addEventListener('input', () => {
        const n = Math.round(Number(box.value) || 0);
        plan.discount = n > 0 ? Math.min(95, n) : 0;
        paint();
      });
      paint();
      body.append(el('tr', {}, [
        el('td', {}, [el('strong', { text: plan.name })]),
        el('td', { class: 'num muted', text: was.toLocaleString('en-US') }),
        el('td', {}, [box]),
        nowCell
      ]));
    }
    table.append(body);
    const wrapTable = el('div', { class: 'table-wrap' });
    wrapTable.append(table);
    offerRows.append(wrapTable);
  };

  const offerGrid = el('div', { class: 'form-grid' });
  const allPercent = bindTo(offer, 'percent',
    el('input', { type: 'number', min: '0', max: '95', value: offer.percent || 0 }), Number);
  allPercent.addEventListener('input', () => drawOffer());
  formField(offerGrid, 'Off everything (%)', allPercent, {
    hint: 'A sale across the shop, applied to every plan with no figure of its own. '
      + 'This one needs the switch above; a plan\u2019s own discount does not — that is part of the plan.'
  });
  formField(offerGrid, 'Banner', bindTo(offer, 'label',
    el('input', { value: offer.label || '', maxLength: 80, placeholder: 'تخفیف ویژه پاییز' })), {
    hint: 'The line above the plan list. Left empty, the bot writes it from the percentage.'
  });
  offerGrid.append(el('div', { class: 'field full' }, [
    switchFor(offer, 'custom', 'Also on per-gigabyte purchases', true)
  ]));

  const offerSwitch = switchFor(offer, 'enable', 'Offer it');
  offerSwitch.querySelector('input').addEventListener('change', () => drawOffer());

  panels.Offer.append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '🔥 Discount' }), offerSwitch
    ]),
    offerGrid,
    el('div', { class: 'section-title', style: 'margin-top:8px', text: 'Per plan' }),
    el('div', { class: 'hint', style: 'margin-bottom:10px' }, [
      'Leave a plan empty and it follows the figure above. Fill one in and that plan uses its own.'
    ]),
    offerRows,
    el('div', { class: 'hint', style: 'margin-top:10px' }, [
      'Plan prices are never rewritten \u2014 the discount is worked out when a price is shown or '
      + 'charged, so switching this off puts every price back exactly as it was.'
    ]),
    el('div', { class: 'row', style: 'margin-top:12px' }, [
      el('button', { class: 'btn primary', text: 'Save', onclick: () => save() })
    ])
  ]));
  drawOffer();
  hydrateIcons(panels.Offer);

  /* ------------------------------ Message ------------------------------- */
  /*
   * One message to everybody at once.
   *
   * The thing that makes this usable rather than frightening is saying how
   * many people it will reach before it is sent, and showing it going out
   * afterwards: a broadcast is the one action here that cannot be taken back,
   * and "send to 1,240 people" is a different decision from "send".
   */
  const audience = (data.audience || { all: 0, buyers: 0, nonbuyers: 0, blocked: 0 });
  const who = el('div', { class: 'seg' });
  let picked = 'all';
  const whoButtons = [];
  const whoOptions = [
    { value: 'all', label: `Everyone (${audience.all})` },
    { value: 'buyers', label: `Buyers (${audience.buyers})` },
    { value: 'nonbuyers', label: `Not bought yet (${audience.nonbuyers})` }
  ];
  for (const opt of whoOptions) {
    const b = el('button', {
      type: 'button', class: opt.value === picked ? 'active' : '', text: opt.label,
      onclick: () => { picked = opt.value; whoButtons.forEach((x) => x.classList.remove('active')); b.classList.add('active'); }
    });
    whoButtons.push(b);
    who.append(b);
  }

  const msgText = el('textarea', { rows: 7, placeholder: 'Write the message…' });

  /*
   * The keys that go under the message.
   *
   * There was one, with a text and a link and no say in how it looked. A post
   * worth writing usually wants two or three - buy, guide, support - so this
   * is a list, each with its own colour, and each able to sit beside the one
   * above it rather than under it. Telegram paints an inline key green, blue
   * or red and nothing else, which is why those are the choices.
   */
  const msgKeys = [];

  /*
   * The keys the last message went out with, offered back.
   *
   * A shop puts the same three under nearly every post - buy, guide,
   * support - and retyping them, links and colours and all, is the kind of
   * work a panel should not ask for. They are remembered on the server when
   * a message really goes out, so they are here from any device and after a
   * restart, and this is a suggestion rather than a default: it only appears
   * while nothing has been drawn yet, and pressing it is what fills them in.
   */
  const lastKeys = Array.isArray(data.lastKeys) ? data.lastKeys : [];
  const againBox = el('div');
  const drawAgain = () => {
    againBox.innerHTML = '';
    if (!lastKeys.length || msgKeys.length) return;
    againBox.append(el('div', { class: 'notice', style: 'margin-bottom:12px' }, [
      el('div', { class: 'row', style: 'flex-wrap:wrap;gap:8px;align-items:center' }, [
        el('span', { class: 'muted', text: `${t('Last time you used')}:` }),
        ...lastKeys.map((k) => el('span', {
          class: `chip${k.style === 'success' ? ' ok' : k.style === 'danger' ? ' danger' : ''}`,
          text: k.text
        })),
        el('button', {
          class: 'btn', style: 'margin-inline-start:auto', text: t('Use them again'),
          onclick: () => {
            /* a copy: editing the restored keys must not rewrite what is
               remembered, which is still whatever was last sent */
            for (const k of lastKeys) msgKeys.push(Object.assign({}, k));
            drawKeys();
          }
        })
      ])
    ]));
  };

  const keysBox = el('div', { class: 'stack-list' });
  const drawKeys = () => {
    drawAgain();
    keysBox.innerHTML = '';
    msgKeys.forEach((key, index) => {
      const grid = el('div', { class: 'form-grid' });
      const text = el('input', { value: key.text || '', placeholder: 'Buy a subscription' });
      text.addEventListener('input', () => { key.text = text.value; });
      const url = el('input', { value: key.url || '', placeholder: 'https://t.me/yourbot' });
      url.addEventListener('input', () => { key.url = url.value; });
      const colour = selectOf([
        { value: '', label: 'Default' },
        { value: 'success', label: '\ud83d\udfe2 Green' },
        { value: 'primary', label: '\ud83d\udd35 Blue' },
        { value: 'danger', label: '\ud83d\udd34 Red' },
        { value: 'neutral', label: '\u26aa Grey' }
      ], key.style || '');
      colour.addEventListener('change', () => { key.style = colour.value; });
      formField(grid, 'Button text', text);
      formField(grid, 'Button link', url, { hint: 'An https:// or tg:// link. Both boxes, or the button is left out.' });
      formField(grid, 'Colour', colour);
      /* the first key has nothing to sit beside, so it is not offered */
      if (index > 0) {
        const side = switchFor(key, 'row', 'Beside the one above', false);
        grid.append(el('div', { class: 'field' }, [side]));
      }
      keysBox.append(el('div', { class: 'card' }, [
        el('div', { class: 'between', style: 'margin-bottom:12px' }, [
          el('strong', { class: 'user-text', text: key.text || `Button ${index + 1}` }),
          el('button', {
            class: 'btn icon danger', title: 'Remove', html: icon('trash'),
            onclick: () => { msgKeys.splice(index, 1); drawKeys(); }
          })
        ]),
        grid
      ]));
    });
    keysBox.append(el('div', { class: 'row' }, [
      el('button', {
        class: 'btn', html: `${icon('plus')} Add a button`,
        onclick: () => {
          if (msgKeys.length >= 6) return toast(t('Six buttons is the most'), 'err');
          msgKeys.push({ text: '', url: '', style: '', row: false });
          drawKeys();
        }
      })
    ]));
    hydrateIcons(keysBox);
  };
  drawKeys();

  /** The keys as the server wants them, with the half-filled ones dropped. */
  const keysPayload = () => msgKeys
    .map((k) => ({ text: String(k.text || '').trim(), url: String(k.url || '').trim(), style: k.style || '', row: !!k.row }))
    .filter((k) => k.text && k.url);

  /* an optional picture: the text becomes its caption */
  let msgPhoto = null;
  const photoInput = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', class: 'hidden' });
  const photoPreview = el('div', { class: 'hint' });
  const photoBox = el('div', {}, [
    photoInput,
    el('div', { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' }, [
      el('button', { class: 'btn', type: 'button', text: '🖼 Add a picture', onclick: () => photoInput.click() }),
      photoPreview
    ])
  ]);
  const drawPhoto = () => {
    photoPreview.innerHTML = '';
    if (!msgPhoto) return;
    photoPreview.append(
      el('img', { src: msgPhoto.url, style: 'max-height:90px;max-width:160px;border-radius:8px;vertical-align:middle' }),
      el('span', { text: ` ${msgPhoto.name} ` }),
      el('button', { class: 'btn', type: 'button', text: 'Remove', onclick: () => { msgPhoto = null; photoInput.value = ''; drawPhoto(); } })
    );
  };
  photoInput.addEventListener('change', () => {
    const file = photoInput.files && photoInput.files[0];
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { photoInput.value = ''; return toast(t('The picture must be JPG, PNG or WebP'), 'err'); }
    if (file.size > 5 * 1024 * 1024) { photoInput.value = ''; return toast(t('The picture is over 5 MB'), 'err'); }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || '');
      msgPhoto = { url, name: file.name, type: file.type, data: url.split(',')[1] || '' };
      drawPhoto();
    };
    reader.readAsDataURL(file);
  });
  const photoPayload = () => (msgPhoto ? { type: msgPhoto.type, data: msgPhoto.data } : undefined);
  const textCheck = (text) => {
    if (!text && !msgPhoto) { toast(t('Write the message or add a picture first'), 'err'); return false; }
    if (msgPhoto && text.length > 1024) { toast(t('With a picture the text can be at most 1024 characters'), 'err'); return false; }
    return true;
  };

  const msgState = el('div', { class: 'hint', style: 'margin-top:10px' });
  const sendBtn = el('button', { class: 'btn primary', text: 'Send in the bot' });
  const channelBtn = el('button', { class: 'btn', text: 'Send to the channel' });
  const stopBtn = el('button', { class: 'btn danger hidden', text: 'Stop' });

  const paintBroadcast = (out) => {
    if (!out) return;
    if (out.running) {
      msgState.className = 'notice warn';
      msgState.textContent = `${t('Sending')}… ${out.sent} / ${out.total}`
        + (out.blocked ? ` · ${out.blocked} ${t('blocked the bot')}` : '')
        + (out.failed ? ` · ${out.failed} ${t('failed')}` : '');
      sendBtn.disabled = true;
      stopBtn.classList.remove('hidden');
      return;
    }
    sendBtn.disabled = false;
    stopBtn.classList.add('hidden');
    if (out.finishedAt) {
      msgState.className = out.failed ? 'notice warn' : 'notice ok';
      msgState.textContent = `${t('Done')} — ${out.sent} ${t('sent')}`
        + (out.blocked ? `, ${out.blocked} ${t('had blocked the bot')}` : '')
        + (out.failed ? `, ${out.failed} ${t('failed')}` : '')
        + (out.lastError ? ` (${out.lastError})` : '');
    } else {
      msgState.className = 'hint';
      msgState.textContent = audience.blocked
        ? t(`${audience.blocked} people have blocked the bot and are skipped.`)
        : '';
    }
  };

  let watcher = null;
  const watch = () => {
    clearInterval(watcher);
    watcher = setInterval(async () => {
      try {
        const out = await api.get('/bot/broadcast');
        paintBroadcast(out);
        if (!out.running) clearInterval(watcher);
      } catch (_) { clearInterval(watcher); }
    }, 1500);
  };

  sendBtn.onclick = () => {
    const text = msgText.value.trim();
    if (!textCheck(text)) return;
    const count = audience[picked] || 0;
    if (!count) return toast(t('There is nobody in that group yet'), 'err');
    return confirmDialog(
      `This goes to ${count} people on Telegram, one message each, and cannot be taken back.`,
      async () => {
        try {
          const keys = keysPayload();
          paintBroadcast(await api.post('/bot/broadcast', { text, audience: picked, buttons: keys, photo: photoPayload() }));
          /* the server has just written these down; keep the suggestion in
             step so it offers these rather than the set before them */
          if (keys.length) lastKeys.splice(0, lastKeys.length, ...keys);
          watch();
        } catch (err) { toast(err.message, 'err'); }
      }
    );
  };
  stopBtn.onclick = async () => {
    try { paintBroadcast(await api.del('/bot/broadcast')); } catch (err) { toast(err.message, 'err'); }
  };

  /*
   * And the same message in the channel instead.
   *
   * No audience is sent and none is applied: who reads a channel post is
   * whoever is in the channel, which includes people who have never opened
   * the bot. "Everyone / buyers / not bought yet" is a question about the
   * bot's own users, so it is asked beside the bot's own button and nowhere
   * near this one.
   *
   * It is also not a broadcast - one message to one chat, over in a moment -
   * so there is nothing to watch and nothing to stop; it says what happened
   * and links to it.
   */
  const channelId = String(((data.channel || {}).id) || '').trim();
  channelBtn.disabled = !channelId;
  channelBtn.title = channelId
    ? `${t('Posts once in')} ${channelId}`
    : t('Set the channel on the Channel tab first');
  channelBtn.onclick = () => {
    const text = msgText.value.trim();
    if (!textCheck(text)) return;
    return confirmDialog(
      `${t('This posts once in')} ${channelId}. ${t('Everybody in the channel sees it.')}`,
      async () => {
        channelBtn.disabled = true;
        try {
          const keys = keysPayload();
          const out = await api.post('/bot/channel-post', { text, buttons: keys, photo: photoPayload() });
          if (keys.length) lastKeys.splice(0, lastKeys.length, ...keys);
          msgState.className = 'notice ok';
          msgState.textContent = `${t('Posted in')} ${out.channel} `;
          if (out.link) {
            msgState.append(el('a', { href: out.link, target: '_blank', rel: 'noopener', text: t('Open it') }));
          }
          toast(t('Posted'), 'ok');
        } catch (err) {
          msgState.className = 'notice warn';
          msgState.textContent = err.message;
          toast(err.message, 'err');
        }
        channelBtn.disabled = false;
      }
    );
  };

  const msgGrid = el('div', { class: 'form-grid' });
  formField(msgGrid, 'Message', msgText, {
    full: true,
    hint: 'Plain text, or simple HTML: <b>bold</b>, <i>italic</i>, <a href="…">link</a>.'
  });
  formField(msgGrid, 'Picture (optional)', photoBox, {
    full: true,
    hint: 'JPG, PNG or WebP, up to 5 MB. The message above becomes its caption (at most 1024 characters).'
  });

  const whoBox = el('div');
  formField(whoBox, 'Who gets it', who, { full: true });

  panels.Message.append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '📣 Write a message' }),
      el('span', { class: 'muted', text: t(`${audience.all} people have used this bot`) })
    ]),
    msgGrid,
    el('div', { class: 'section-title', style: 'margin-top:18px', text: 'Buttons under it' }),
    el('div', { class: 'hint', style: 'margin-bottom:10px', text:
      'They go under the message, in the bot and in the channel alike. Telegram paints an inline '
      + 'button green, blue or red, and only a link button works in a channel \u2014 where most '
      + 'readers have never opened your bot, so a link to it is what brings them in.' }),
    againBox,
    keysBox,

    /*
     * Two sends, because they are two different things.
     *
     * One is a message per person, rate-limited, taking a minute, to a group
     * the admin picks. The other is one message in the channel, over in a
     * moment, read by whoever is in the channel. One button for both made the
     * audience picker look as though it governed the channel too, which it
     * never could.
     */
    el('div', { class: 'section-title', style: 'margin-top:18px', text: 'Send it' }),
    el('div', { class: 'send-ways' }, [
      el('div', { class: 'card soft' }, [
        el('strong', { text: '🤖 In the bot' }),
        el('div', { class: 'hint', style: 'margin:6px 0 10px', text:
          'One message each, to the group below. About twenty-five a second, which is the most '
          + 'Telegram allows \u2014 a thousand people take roughly a minute, and you can close '
          + 'this page while it goes.' }),
        whoBox,
        el('div', { class: 'row', style: 'margin-top:12px;gap:10px' }, [sendBtn, stopBtn])
      ]),
      el('div', { class: 'card soft' }, [
        el('strong', { text: '📢 In the channel' }),
        el('div', { class: 'hint', style: 'margin:6px 0 10px', text:
          'One post, which everybody in the channel sees \u2014 including people who have never '
          + 'opened the bot. Who reads it is who is in the channel, so the groups on the other '
          + 'side do not apply to it and are not asked for here.' }),
        el('div', { class: 'row', style: 'margin-top:12px' }, [channelBtn])
      ])
    ]),
    msgState
  ]));
  hydrateIcons(panels.Message);
  api.get('/bot/broadcast').then((out) => { paintBroadcast(out); if (out.running) watch(); }).catch(() => {});

  /* ---- Manual plan: buying by the gigabyte, on a tab of its own ---- */
  const custom = draft.custom = draft.custom || { enable: false, minGB: 1, maxGB: 0, days: 30, inboundId: '' };
  if (!Array.isArray(custom.terms) || !custom.terms.length) {
    custom.terms = [1, 3, 6, 12].map((months) => ({ months, enable: true, extra: 0, percent: 0 }));
  }
  const customGrid = el('div', { class: 'form-grid' });
  formField(customGrid, 'Minimum (GB)', bindTo(custom, 'minGB', el('input', { type: 'number', min: '1', value: custom.minGB ?? 1 }), Number), {
    hint: 'The smallest amount somebody may buy'
  });
  formField(customGrid, 'Maximum (GB)', bindTo(custom, 'maxGB', el('input', { type: 'number', min: '0', value: custom.maxGB ?? 0 }), Number), {
    hint: '0 means no ceiling'
  });

  /*
   * A discount of its own, for buying by the gigabyte.
   *
   * There was only a switch for this - take the shop-wide sale or do not -
   * which is no use to somebody who wants a quarter off custom volumes and
   * nothing off the fixed plans. It is a box now, and it sits here beside
   * the volume settings rather than on the Offer tab, because this is where
   * anybody pricing this is already looking. Empty means fall back to the
   * switch below it.
   */
  const customOffer = draft.offer = draft.offer
    || { enable: false, percent: 0, plans: {}, custom: true, customPercent: 0, label: '' };
  const customPaid = el('div', { class: 'hint' });
  const customCut = el('input', {
    type: 'number', min: '0', max: '95', value: customOffer.customPercent || '', placeholder: '0'
  });
  const sayCustomPaid = () => {
    const per = Number(draft.pricePerGB) || 0;
    const pc = Math.min(95, Math.max(0, Math.round(Number(customOffer.customPercent) || 0)));
    if (!per) { customPaid.textContent = t('Set the price per GB on the Setup tab first'); return; }
    const full = 10 * per;
    if (!pc) { customPaid.textContent = `${t('10 GB would cost')} ${full.toLocaleString('en-US')}`; return; }
    customPaid.textContent = `${t('10 GB would cost')} ${tidyMoney(full * (1 - pc / 100)).toLocaleString('en-US')} `
      + `(${t('was')} ${full.toLocaleString('en-US')}, −${pc}%)`;
  };
  customCut.addEventListener('input', () => {
    const n = Math.round(Number(customCut.value) || 0);
    customOffer.customPercent = n > 0 ? Math.min(95, n) : 0;
    sayCustomPaid();
  });
  sayCustomPaid();
  formField(customGrid, 'Discount (%)', customCut, {
    hint: 'Comes off every per-gigabyte purchase, on its own. Leave it empty to use the '
      + 'shop-wide sale from the Offer tab instead, if one is running.'
  });
  customGrid.append(el('div', { class: 'field full' }, [customPaid]));

  /*
   * How long they may buy it for.
   *
   * The shortest length on offer is the base: the volume's own price and
   * nothing added. Each of the others has a box for what it adds on top, so
   * six months at a discount or a premium is a number the admin writes rather
   * than a rule in the code. Switch one off and the bot does not offer it.
   */
  const termsBox = el('div', { class: 'term-list' });
  const drawTerms = () => {
    termsBox.innerHTML = '';
    const sums = [];
    refreshTermSums = () => { for (const f of sums) f(); };
    for (const term of custom.terms.slice().sort((a, b) => a.months - b.months)) {
      // one month is the volume's own price; every other length has a box
      const isBase = term.months <= 1;
      const worked = el('span', { class: 'faint term-sum' });
      const sayTotal = () => {
        const per = Number(draft.pricePerGB) || 0;
        if (!per) { worked.textContent = t('set the price per GB on the Setup tab'); return; }
        const sample = 10;
        const extra = isBase ? 0 : Math.round(sample * per * (Number(term.percent) || 0) / 100) + (Number(term.extra) || 0);
        worked.textContent = `${t('10 GB would cost')} ${(sample * per + extra).toLocaleString('en-US')}`;
      };
      const price = numField(isBase ? 0 : (term.extra ?? 0), {
        disabled: isBase,
        onInput: (n) => { term.extra = Math.max(0, n); refreshTermSums(); }
      });
      /* the same idea as a share of the volume price: 40 here makes this
         length cost the volume plus another 40 percent of it */
      const percent = numField(isBase ? 0 : (term.percent ?? 0), {
        disabled: isBase, placeholder: '%',
        onInput: (n) => { term.percent = Math.min(1000, Math.max(0, n)); refreshTermSums(); }
      });
      percent.classList.add('term-percent');
      percent.title = t('percent of the volume price');
      sums.push(sayTotal);
      sayTotal();
      const toggle = switchFor(term, 'enable', '', true);
      toggle.querySelector('input').addEventListener('change', () => {
        termsBox.querySelectorAll('.term-row').forEach((row, i) => {
          const t = custom.terms.slice().sort((a, b) => a.months - b.months)[i];
          row.classList.toggle('off', t.enable === false);
        });
      });
      termsBox.append(el('div', { class: `term-row ${term.enable === false ? 'off' : ''}` }, [
        el('div', { class: 'term-name', text: term.months === 1 ? '1 month' : `${term.months} months` }),
        el('div', { class: 'term-price' }, [
          price,
          isBase ? null : el('span', { class: 'term-plus faint', text: '+' }),
          isBase ? null : percent,
          isBase ? null : el('span', { class: 'term-plus faint', text: '%' }),
          el('div', { class: 'term-notes' }, [
            el('div', { class: 'faint', text: isBase ? 'the volume price on its own' : 'amount, and/or percent of the volume price, added on top' }),
            worked
          ])
        ]),
        toggle
      ]));
    }
  };
  drawTerms();

  panels['Manual plan'].append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '🎚 Buy by the gigabyte' }), switchFor(custom, 'enable', 'Show it in the bot')
    ]),
    el('div', { class: 'hint', style: 'margin-bottom:14px', text: 'When this is on, the bot puts a "custom volume" button at the bottom of the plan list, just above Back. The buyer taps it, types how many gigabytes they want, then picks how long for.' }),
    customGrid,
    el('div', { class: 'section-title', style: 'margin-top:18px', text: 'How long they may buy it for' }),
    el('div', { class: 'hint', style: 'margin-bottom:10px', text: 'The shortest length you leave on is the base — it costs the volume price and nothing more. Put against each of the others what it adds on top, and the buyer pays the volume plus that. Switch one off and the bot stops offering it.' }),
    termsBox,
    el('div', { class: 'hint', style: 'margin-top:10px', text: data.pricePerGB
      ? `Price per GB is ${data.pricePerGB}, set on the Setup tab.`
      : 'Price per GB is 0, set on the Setup tab — until it is set, this button stays hidden in the bot whatever this switch says.' }),
    el('div', { class: 'row', style: 'margin-top:12px' }, [
      el('button', { class: 'btn primary', text: 'Save', onclick: () => save() })
    ])
  ]));

  /* ---- Access user: what the buyer gets to decide for themselves ---- */
  const access = draft.access = draft.access || { chooseName: true };
  panels['Access user'].append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '✏️ Let the buyer name their own config' }),
      switchFor(access, 'chooseName', 'Ask for a name')
    ]),
    el('div', { class: 'hint', style: 'margin-bottom:14px', text: 'With this on, once a buyer has picked a plan or a volume the bot asks them what to call it, and that is the name the config is made under — so they recognise it in their app and you recognise it in the client list. With it off they are never asked and the name is generated.' }),
    el('div', { class: 'hint', style: 'margin-bottom:14px', text: 'A name is cleaned to letters, digits, dot, dash and underscore, and a number is added if somebody else already has it. Topping up an existing config never asks: it keeps the name it has.' }),
    el('div', { class: 'row' }, [
      el('button', { class: 'btn primary', text: 'Save', onclick: () => save() })
    ])
  ]));
  hydrateIcons(panels['Access user']);

  /* ---- Help: the guide the bot gives buyers ---- */
  renderBotHelp(panels.Help);


  /* ---- Payment ---- */
  const payBox = el('div', { class: 'stack' });
  draft.delivery = Object.assign({ instant: true, code: '' }, data.delivery || {});
  const drawPay = () => {
    payBox.innerHTML = '';

    /*
     * When a paid order is handed over - the first thing on this tab, because
     * it decides what every buyer experiences after paying.
     *
     * On: the config goes out the moment the receipt arrives and a rejected
     * receipt cuts it off afterwards. Off: the buyer is told to wait, and the
     * config is made when approve is pressed. The code is for the times the
     * admin is away from the phone - a buyer who starts the config's name
     * with it is served at once anyway.
     */
    const dv = draft.delivery;
    const instantBox = el('input', { type: 'checkbox' });
    instantBox.checked = dv.instant !== false;
    const codeRow = el('div');
    const codeInput = el('input', { value: dv.code || '', placeholder: '!vip', maxLength: 16 });
    codeInput.addEventListener('input', () => { dv.code = codeInput.value.replace(/\s+/g, ''); });
    const example = el('div', { class: 'hint' });
    const sayExample = () => {
      const c = (dv.code || '').trim();
      example.textContent = c
        ? `${t('A buyer who types')} "${c} ${t('Ali phone')}" ${t('as the config name gets it at once; the config is called')} "${t('Ali phone')}".`
        : t('Leave it empty and every order waits for your approval.');
    };
    codeInput.addEventListener('input', sayExample);
    sayExample();
    const grid = el('div', { class: 'form-grid' });
    formField(grid, 'Instant-delivery code', codeInput, {
      hint: 'Optional. Give it only to buyers you trust. It is cut off the name, so it never shows in the config.'
    });
    grid.append(el('div', { class: 'field full' }, [example]));
    codeRow.append(
      el('div', { class: 'notice', style: 'margin:10px 0', text: t('Buyers are told their receipt arrived and to wait. The config is made and sent when you press Approve on the receipt.') }),
      grid
    );
    const paint = () => codeRow.classList.toggle('hidden', instantBox.checked);
    instantBox.addEventListener('change', () => { dv.instant = instantBox.checked; paint(); });
    paint();
    payBox.append(el('div', { class: 'card' }, [
      el('div', { class: 'between', style: 'margin-bottom:8px' }, [
        el('strong', { text: '\u26a1 Send the config as soon as the receipt arrives' }),
        el('label', { class: 'switch' }, [instantBox, el('span', { class: 'track' })])
      ]),
      el('div', { class: 'hint', text: 'On: the buyer is connected in seconds and you check the receipt afterwards - rejecting it deletes the config. Off: nothing is sent until you approve.' }),
      codeRow,
      el('div', { class: 'hint', style: 'margin-top:8px', text: 'Online gateway payments are checked automatically and are always delivered at once.' })
    ]));
    const card = draft.pay.card = draft.pay.card || {};
    const crypto = draft.pay.crypto = draft.pay.crypto || {};
    crypto.wallets = crypto.wallets || [];

    const bind = (obj, field, control, cast) => {
      control.addEventListener('input', () => { obj[field] = cast ? cast(control.value) : control.value; });
      return control;
    };
    const toggleOf = (obj, label) => {
      const box = el('input', { type: 'checkbox' });
      box.checked = obj.enable !== false;
      box.addEventListener('change', () => { obj.enable = box.checked; });
      return el('label', { class: 'switch' }, [box, el('span', { class: 'track' }), el('span', { class: 'muted', text: label })]);
    };

    /* card to card */
    const cardGrid = el('div', { class: 'form-grid' });
    formField(cardGrid, 'Card number', bind(card, 'number', el('input', { value: card.number || '', placeholder: '6037 9975 0000 0000' })), {
      hint: 'Shown to the buyer as a copyable line'
    });
    formField(cardGrid, 'Card holder', bind(card, 'holder', el('input', { value: card.holder || '', placeholder: 'نام و نام خانوادگی' })));
    formField(cardGrid, 'Extra note', bind(card, 'note', el('input', { value: card.note || '', placeholder: 'optional line shown under the card' })), { full: true });

    payBox.append(el('div', { class: 'card' }, [
      el('div', { class: 'between', style: 'margin-bottom:12px' }, [
        el('strong', { text: '💳 Card to card' }), toggleOf(card, 'Offer this method')
      ]),
      cardGrid,
      el('div', { class: 'hint', text: 'After showing these, the bot asks the buyer for a photo of the receipt and forwards it to you with their username and numeric id.' })
    ]));

    /* crypto */
    const walletList = el('div', { class: 'bot-rows' });
    const drawWallets = () => {
      walletList.innerHTML = '';
      crypto.wallets.forEach((wallet, index) => {
        const grid = el('div', { class: 'form-grid' });
        formField(grid, 'Asset', bind(wallet, 'asset', el('input', { value: wallet.asset || 'USDT', placeholder: 'USDT' })));
        formField(grid, 'Network', bind(wallet, 'network', el('input', { value: wallet.network || '', placeholder: 'TRC20' })), {
          hint: 'Shown next to the address so nobody sends on the wrong chain'
        });
        formField(grid, 'Wallet address', bind(wallet, 'address', el('input', { value: wallet.address || '', placeholder: 'T…' })), { full: true });
        walletList.append(el('div', { class: 'card' }, [
          el('div', { class: 'between', style: 'margin-bottom:12px' }, [
            el('strong', { text: `${wallet.asset || 'USDT'} · ${wallet.network || 'network?'}` }),
            el('button', {
              class: 'btn icon danger', title: 'Remove', html: icon('trash'),
              onclick: () => { crypto.wallets.splice(index, 1); drawWallets(); }
            })
          ]),
          grid
        ]));
      });
      walletList.append(el('button', {
        class: 'btn', html: `${icon('plus')} Add a wallet`,
        onclick: () => { crypto.wallets.push({ asset: 'USDT', network: 'TRC20', address: '' }); drawWallets(); }
      }));
      hydrateIcons(walletList);
    };
    drawWallets();

    const cryptoNote = bind(crypto, 'note', el('input', { value: crypto.note || '', placeholder: 'optional line shown under the wallets' }));
    const cryptoGrid = el('div', { class: 'form-grid' });
    formField(cryptoGrid, 'Extra note', cryptoNote, { full: true });

    payBox.append(el('div', { class: 'card' }, [
      el('div', { class: 'between', style: 'margin-bottom:12px' }, [
        el('strong', { text: '🪙 Crypto' }), toggleOf(crypto, 'Offer this method')
      ]),
      cryptoGrid,
      el('div', { class: 'section-title', text: 'Wallets' }),
      walletList,
      el('div', { class: 'hint', style: 'margin-top:10px', text: 'The buyer can answer with a screenshot or paste the transaction hash; either one reaches you with their username and numeric id.' })
    ]));

    /* the online gateway */
    payBox.append(gatewayCard(draft, bind, toggleOf, drawPay));
    payBox.append(nowpayCard(draft, toggleOf));
    payBox.append(chainCard(draft, toggleOf));

    payBox.append(el('div', { class: 'row' }, [
      el('button', { class: 'btn primary', text: 'Save payment settings', onclick: () => save() })
    ]));
    foldCards(payBox, payOpen);
    hydrateIcons(payBox);
  };
  const payOpen = new Set();
  drawPay();
  panels.Payment.append(payBox);

  /* ---- Channel ---- */
  const chan = draft.channel;
  const chanGrid = el('div', { class: 'form-grid' });
  const chanId = el('input', { value: chan.id || '', placeholder: '@mychannel  or  -1001234567890' });
  chanId.addEventListener('input', () => { chan.id = chanId.value.trim(); });
  const chanLink = el('input', { value: chan.link || '', placeholder: 'https://t.me/… (only needed for a private channel)' });
  chanLink.addEventListener('input', () => { chan.link = chanLink.value.trim(); });
  const chanText = el('textarea', { style: 'min-height:110px' }, [chan.text || '']);
  chanText.addEventListener('input', () => { chan.text = chanText.value; });

  formField(chanGrid, 'Channel', chanId, {
    hint: 'A public channel by @name, or the numeric id of a private one'
  });
  formField(chanGrid, 'Join link', chanLink, { hint: 'Left empty, an @name builds its own' });
  formField(chanGrid, 'Message', chanText, {
    full: true,
    hint: 'Shown to anyone who has not joined. Placeholders: {name} {brand}'
  });

  const chanVerdict = el('div', { class: 'hint', style: 'margin-top:12px' });
  const chanSwitch = onOffSwitch(chan.enable === true, async (on) => {
    chan.enable = on;
    await save();
  }, 'Require joining the channel');

  panels.Channel.append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:14px' }, [
      el('strong', { text: '📢 Join the channel first' }), chanSwitch
    ]),
    el('div', { class: 'muted', style: 'margin-bottom:16px' }, [
      'While this is on, anyone who opens the bot sees your message with a Join button and a Check button, and gets no further until they have joined.'
    ]),
    chanGrid,
    el('div', { class: 'row', style: 'margin-top:8px' }, [
      el('button', { class: 'btn primary', text: 'Save', onclick: () => save() }),
      el('button', {
        class: 'btn', text: 'Test the channel',
        onclick: async function () {
          const button = this;
          button.disabled = true;
          chanVerdict.textContent = 'Asking Telegram…';
          try {
            const result = await api.post('/bot/channel/test', { id: chanId.value.trim() });
            chanVerdict.textContent = result.message;
            chanVerdict.style.color = result.ok ? 'var(--ok)' : 'var(--danger)';
            if (result.link && !chanLink.value) {
              chanLink.value = result.link;
              chan.link = result.link;
            }
            toast(result.ok ? 'The bot is an admin there' : 'The bot is not an admin there', result.ok ? '' : 'err');
          } catch (err) {
            chanVerdict.textContent = err.message;
            chanVerdict.style.color = 'var(--danger)';
            toast(err.message, 'err');
          }
          button.disabled = false;
        }
      })
    ]),
    chanVerdict,
    el('div', { class: 'hint', style: 'margin-top:14px' }, [
      'The bot must be an administrator of the channel — Telegram will not say who is a member otherwise. Add it in the channel’s Administrators list, then press Test.'
    ])
  ]));

  /* ---- Orders ---- */
  if (!data.orders.length) {
    panels.Orders.append(el('div', { class: 'card empty', html: `${icon('empty', 42)}<div>No orders yet.</div>` }));
  } else {
    const wrapOrders = el('div', { class: 'table-wrap' });
    const table = el('table');
    table.innerHTML = '<thead><tr><th>When</th><th>Buyer</th><th>Plan</th><th>Status</th></tr></thead>';
    const tbody = el('tbody');
    for (const order of data.orders) {
      tbody.append(el('tr', {}, [
        el('td', { class: 'muted mono', text: fmtDate(order.at) }),
        el('td', {}, [
          el('strong', { text: order.name || String(order.userId) }),
          el('div', { class: 'faint', style: 'font-size:11px', text: order.username ? `@${order.username}` : String(order.userId) })
        ]),
        el('td', { class: 'muted', text: order.planName || '' }),
        el('td', {}, [el('span', {
          class: `chip ${order.status === 'done' ? 'ok' : order.status === 'pending' ? '' : 'danger'}`,
          html: `<i></i>${order.status}`
        })])
      ]));
    }
    table.append(tbody);
    mountTable(wrapOrders, table);
    panels.Orders.append(wrapOrders);
  }

  /* ---- AI ---- */
  const providers = data.providers || [];
  const aiProvider = selectOf(providers.map((p) => ({ value: p.value, label: p.label })), data.ai.provider);
  const aiKey = el('input', { type: 'password', placeholder: data.ai.hasKey ? 'a key is saved' : 'paste your key' });
  const aiModel = el('input', { value: data.ai.model || '', placeholder: '' });
  const aiUrl = el('input', { value: data.ai.baseUrl || '', placeholder: 'https://api.groq.com/openai/v1/chat/completions' });
  const aiGrid = el('div', { class: 'form-grid' });

  const urlField = el('div', { class: 'field full' }, [
    el('label', { text: 'Endpoint URL' }), aiUrl,
    el('div', { class: 'hint', text: 'Any server that speaks the OpenAI chat-completions shape' })
  ]);
  const followProvider = () => {
    const meta = providers.find((p) => p.value === aiProvider.value) || {};
    urlField.hidden = !meta.needsUrl;
    aiModel.placeholder = meta.model || 'model name';
  };
  aiProvider.addEventListener('change', followProvider);

  formField(aiGrid, 'Provider', aiProvider, { full: true, hint: 'Use whichever you already pay for' });
  formField(aiGrid, 'API key', aiKey, {
    full: true,
    hint: 'Kept on your server and used only for this. Leave empty to keep the saved one.'
  });
  formField(aiGrid, 'Model', aiModel, { full: true, hint: 'Leave empty for the provider\u2019s default' });
  aiGrid.append(urlField);
  followProvider();

  const describe = el('textarea', {
    style: 'min-height:120px',
    placeholder: 'Describe the bot you want. For example: a sales bot in Persian with a welcome screen, a plans screen, a tutorial screen for iPhone and Android, and a support screen.'
  });
  const proposal = el('div');

  panels.AI.append(el('div', { class: 'card' }, [
    el('strong', { text: 'Build the bot for me' }),
    el('div', { class: 'muted', style: 'margin:6px 0 16px' }, ['Describe it in your own words and review what comes back before it replaces anything. The bot writes in Persian unless you ask for another language.']),
    aiGrid,
    el('div', { class: 'row', style: 'margin-bottom:14px' }, [
      el('button', {
        class: 'btn', text: 'Save the provider',
        onclick: () => save({
          ai: {
            provider: aiProvider.value,
            apiKey: aiKey.value.trim() || undefined,
            model: aiModel.value.trim(),
            baseUrl: aiUrl.value.trim()
          }
        })
      })
    ]),
    describe,
    el('div', { class: 'row', style: 'margin-top:12px' }, [
      el('button', {
        class: 'btn primary', html: `${icon('sparkle')} Design the bot`,
        onclick: async function () {
          const button = this;
          button.disabled = true;
          proposal.innerHTML = '<div class="skeleton" style="height:90px"></div>';
          try {
            const result = await api.post('/bot/ai', { description: describe.value, useCurrent: true });
            proposal.innerHTML = '';
            proposal.append(el('div', { class: 'section-title', text: `${result.screens.length} screens proposed` }));
            for (const screen of result.screens) {
              proposal.append(el('div', { class: 'muted', style: 'margin:12px 0 4px', text: `/${screen.key}` }));
              proposal.append(botPreview(screen, draft.brand));
            }
            proposal.append(el('div', { class: 'row', style: 'margin-top:16px' }, [
              el('button', {
                class: 'btn primary', text: 'Use these screens',
                onclick: async () => {
                  draft.screens = result.screens;
                  await save();
                  proposal.innerHTML = '';
                  toast('The bot was rebuilt');
                }
              }),
              el('button', { class: 'btn ghost', text: 'Discard', onclick: () => { proposal.innerHTML = ''; } })
            ]));
          } catch (err) {
            proposal.innerHTML = '';
            proposal.append(el('div', { class: 'card empty', text: err.message }));
          }
          button.disabled = false;
        }
      })
    ]),
    proposal
  ]));

  /* ---- Mini app: the shop as a page inside Telegram ---- */
  const mini = draft.miniapp = Object.assign(
    { enable: false, title: '', welcome: '', button: '🛍 فروشگاه', skin: 'glass', theme: 'auto', glass: 'frosted', plans: true, trial: true },
    data.miniapp || {}
  );
  const miniInfo = data.miniapp || {};

  /* what Telegram said, so a refusal is read here rather than discovered in
     the chat: the menu button is set when this is saved */
  const saveMini = async () => {
    try {
      const out = await api.put('/bot', { miniapp: mini });
      if (out.miniSync && !out.miniSync.ok) toast(`${t('Saved, but Telegram said')}: ${out.miniSync.why}`, 'err');
      else toast(mini.enable && out.miniSync && out.miniSync.linked ? 'Mini app saved - it is in the bot now' : 'Mini app saved');
    } catch (err) { toast(err.message, 'err'); }
  };

  const miniForm = el('div', { class: 'form-grid' });
  formField(miniForm, 'Menu button text', bindTo(mini, 'button', el('input', { value: mini.button, maxlength: 16 })), {
    hint: 'The label on the button beside the message box in the bot (up to 16 characters).'
  });
  formField(miniForm, 'Title', bindTo(mini, 'title', el('input', { value: mini.title, placeholder: data.brand || 'NexV' })), {
    hint: 'The name at the top. Empty uses the bot’s brand.'
  });
  formField(miniForm, 'Welcome line', bindTo(mini, 'welcome', el('input', { value: mini.welcome, maxlength: 240 })), { full: true, hint: 'Shown under the greeting. Optional.' });
  miniForm.append(el('div', { class: 'field full' }, [
    switchFor(mini, 'plans', 'Show the plans and let people buy'),
    switchFor(mini, 'trial', 'Offer the test config')
  ]));
  miniForm.append(el('div', { class: 'field full' }, [
    switchFor(mini, 'inline', 'Put the shop button among the bot’s inline buttons'),
    el('div', { class: 'hint', text: 'On: the first button on the bot’s start menu opens the shop. Off: that button is not there, and the shop is opened only from the menu button Telegram puts beside the message box.' })
  ]));

  const addressLine = miniInfo.url
    ? el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px' }, [
      el('span', { class: 'faint', text: t('Address') }),
      el('code', { class: 'mono', dir: 'ltr', style: 'word-break:break-all', text: miniInfo.url }),
      el('button', { class: 'btn icon ghost', title: 'Copy', html: icon('copy'), onclick: () => copy(miniInfo.url) })
    ])
    : null;

  panels['Mini app'].append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '🛍 Telegram Mini App' }), switchFor(mini, 'enable', 'On')
    ]),
    el('div', { class: 'hint', style: 'margin-bottom:14px', text: 'The shop as a page inside Telegram. With this on it is the bot’s menu button and the first button on the start menu: people see their configs and usage, copy their link, pick a plan - and a tap on buy carries on in the chat, with the bot’s own payment screens.' }),
    miniInfo.problem ? el('div', { class: 'notice warn', style: 'margin-bottom:14px', text: miniInfo.problem }) : null,
    data.status && data.status.running ? null : el('div', { class: 'notice warn', style: 'margin-bottom:14px', text: 'The bot is not running. Start it on the Setup tab - the menu button is set when it runs.' }),
    addressLine,
    miniForm,
    el('div', { class: 'row', style: 'margin-top:12px' }, [el('button', { class: 'btn primary', text: 'Save', onclick: saveMini })])
  ]));

  /* the look: every skin the panel has, chosen here, drawn live in a phone */
  const phone = el('iframe', { class: 'mini-phone-frame', title: 'Mini app preview', loading: 'lazy' });
  const previewQuery = () => `skin=${mini.skin}&theme=${mini.theme === 'auto' ? 'dark' : mini.theme}&glass=${mini.glass}`;
  phone.src = `/miniapp/?preview=1&${previewQuery()}`;
  const tellPreview = () => {
    try { phone.contentWindow.postMessage({ mini: true, skin: mini.skin, theme: mini.theme, glass: mini.glass, brand: mini.title || data.brand }, location.origin); } catch (_) { /* not loaded yet */ }
  };
  const skinGrid = el('div', { class: 'skin-grid' });
  const skinCards = [];
  for (const skin of SKINS) {
    const card = el('button', {
      type: 'button', class: `skin-card ${skin.id === mini.skin ? 'on' : ''}`, 'data-skin': skin.id,
      'aria-pressed': skin.id === mini.skin ? 'true' : 'false',
      onclick: () => {
        mini.skin = skin.id;
        for (const other of skinCards) {
          const on = other.dataset.skin === skin.id;
          other.classList.toggle('on', on);
          other.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
        tellPreview();
      }
    }, [
      el('span', { class: 'skin-preview' }, [
        el('span', { class: 'sp-dots' }), el('span', { class: 'sp-glow' }),
        el('span', { class: 'sp-pane sp-a' }), el('span', { class: 'sp-pane sp-b' }), el('span', { class: 'sp-pane sp-c' }),
        el('span', { class: 'sp-pill' })
      ]),
      el('span', { class: 'skin-meta' }, [
        el('span', { class: 'skin-name', text: skin.name }),
        el('span', { class: 'skin-note', text: skin.note })
      ])
    ]);
    skinCards.push(card);
    skinGrid.append(card);
  }
  const themeSeg = segmented([
    { value: 'auto', label: t('Follow Telegram') }, { value: 'dark', label: t('Dark') }, { value: 'light', label: t('Light') }
  ], mini.theme, (v) => { mini.theme = v; tellPreview(); });
  const glassSeg = segmented(GLASS_LEVELS.map((g) => ({ value: g.value, label: t(g.label) })), mini.glass, (v) => { mini.glass = v; tellPreview(); });
  phone.addEventListener('load', tellPreview);

  panels['Mini app'].append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [el('strong', { text: '🎨 Look of the Mini app' })]),
    el('div', { class: 'hint', style: 'margin-bottom:12px', text: 'The same looks as the panel. “Follow Telegram” opens it light or dark to match the person’s own Telegram.' }),
    skinGrid,
    el('div', { class: 'form-grid', style: 'margin-top:16px' }, [
      el('div', { class: 'field' }, [el('label', { text: 'Light or dark' }), themeSeg]),
      el('div', { class: 'field' }, [el('label', { text: 'Glass' }), glassSeg,
        el('div', { class: 'hint', text: 'Only the Liquid glass look is see-through. Matte has the highest contrast.' })])
    ]),
    el('div', { class: 'section-title', style: 'margin-top:18px', text: 'Preview' }),
    el('div', { class: 'mini-phone' }, [phone]),
    el('div', { class: 'row', style: 'margin-top:12px' }, [el('button', { class: 'btn primary', text: 'Save', onclick: saveMini })])
  ]));

  /* ---- Admin panels: selling reseller panels from the bot and the Mini app ---- */
  const sale = draft.adminSale = JSON.parse(JSON.stringify(Object.assign(
    { enable: false, inBot: false, inMini: true, label: '🧑‍💼 پنل ادمین', text: '', charge: false, chargePerGB: 0, minGB: 1, maxGB: 0, plans: [] }, data.adminSale || {}
  )));
  const saleInbounds = (data.adminSale && data.adminSale.inbounds) || [];
  const saveSale = async () => {
    try {
      const out = await api.put('/bot', { adminSale: { enable: sale.enable, inBot: sale.inBot, inMini: sale.inMini, label: sale.label, text: sale.text, charge: sale.charge, chargePerGB: sale.chargePerGB, minGB: sale.minGB, maxGB: sale.maxGB, plans: sale.plans } });
      if (out.adminSale) sale.plans = JSON.parse(JSON.stringify(out.adminSale.plans));
      drawSalePlans();
      toast('Saved');
    } catch (err) { toast(err.message, 'err'); }
  };

  const saleForm = el('div', { class: 'form-grid' });
  formField(saleForm, 'Button text', bindTo(sale, 'label', el('input', { value: sale.label, maxlength: 30 })), { hint: 'Used on the bot’s menu button and as the title of the Mini app page.' });
  formField(saleForm, 'Short description', bindTo(sale, 'text', el('input', { value: sale.text, maxlength: 400 })), { full: true, hint: 'Shown above the plans. Optional.' });
  saleForm.append(el('div', { class: 'field full' }, [
    switchFor(sale, 'inMini', 'Show it in the Mini app', true),
    switchFor(sale, 'inBot', 'Show it as a button on the bot’s start menu'),
    switchFor(sale, 'charge', 'Let owners charge their panel by the GB')
  ]));
  formField(saleForm, 'Charge price per GB', numField(sale.chargePerGB || 0, { onInput: (n) => { sale.chargePerGB = Math.max(0, n); } }), { hint: 'What an owner pays for each GB they add to their panel.' });
  formField(saleForm, 'Smallest amount (GB)', numField(sale.minGB || 1, { onInput: (n) => { sale.minGB = Math.max(1, n); } }));
  formField(saleForm, 'Largest amount (GB)', numField(sale.maxGB || 0, { onInput: (n) => { sale.maxGB = Math.max(0, n); } }), { hint: '0 means no limit. Also applies to manual plans.' });

  panels['Admin panels'].append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: '🧑‍💼 Sell admin panels' }), switchFor(sale, 'enable', 'On')
    ]),
    el('div', { class: 'hint', style: 'margin-bottom:14px', text: 'Let people buy a reseller panel of their own. They pay like any other order (card, crypto or the gateway); when you approve - or the gateway confirms - the panel is made and its address is sent to them, in the Mini app and in the chat. The buyer chooses their username and password when they buy, and can change them later from the bot or the Mini app.' }),
    saleForm,
    el('div', { class: 'row', style: 'margin-top:12px' }, [el('button', { class: 'btn primary', text: 'Save', onclick: saveSale })])
  ]));

  const salePlansBox = el('div', { class: 'stack' });
  const drawSalePlans = () => {
    salePlansBox.innerHTML = '';
    if (!sale.plans.length) salePlansBox.append(el('div', { class: 'hint', text: 'No admin-panel plans yet. Add one.' }));
    sale.plans.forEach((plan, index) => {
      const grid = el('div', { class: 'form-grid' });
      formField(grid, 'Name', bindTo(plan, 'name', el('input', { value: plan.name || '', maxlength: 60 })));
      formField(grid, 'Price', numField(plan.price || '', { onInput: (n) => { plan.price = String(n || ''); } }), { hint: 'What the buyer pays. 0 or empty is free.' });
      formField(grid, 'Starting credit', numField(plan.balance || 0, { onInput: (n) => { plan.balance = Math.max(0, n); } }), { hint: 'Credit the new panel starts with, spent as it sells.' });
      formField(grid, 'Price per GB for them', numField(plan.pricePerGB || 0, { onInput: (n) => { plan.pricePerGB = Math.max(0, n); } }), { hint: '0 follows the panel-wide price.' });
      formField(grid, 'Manual price per GB', numField(plan.gbPrice || 0, { onInput: (n) => { plan.gbPrice = Math.max(0, n); } }), { hint: 'Used when “Manual plan” is on: the buyer types the GB, pays this per GB and starts with that much credit.' });
      grid.append(el('div', { class: 'field full' }, [
        switchFor(plan, 'manual', 'Manual plan - the buyer chooses the GB'),
        switchFor(plan, 'allowUnlimited', 'May make unlimited-traffic clients'),
        switchFor(plan, 'unlimitedBalance', 'Free - never charged')
      ]));
      const chips = el('div', { class: 'chips' });
      for (const inb of saleInbounds) {
        const box = el('input', { type: 'checkbox', value: inb.id });
        box.checked = (plan.inboundIds || []).includes(inb.id);
        box.addEventListener('change', () => {
          const set = new Set(plan.inboundIds || []);
          if (box.checked) set.add(inb.id); else set.delete(inb.id);
          plan.inboundIds = [...set];
        });
        chips.append(el('label', {}, [box, inb.label]));
      }
      formField(grid, 'Inbounds', saleInbounds.length ? chips : el('div', { class: 'hint', text: 'No inbounds that take clients yet.' }), { full: true, hint: 'The inbounds every client of this panel goes on. None ticked means all of them.' });
      salePlansBox.append(el('div', { class: 'card soft' }, [
        el('div', { class: 'between', style: 'margin-bottom:10px' }, [
          el('strong', { text: plan.name || `Plan ${index + 1}` }),
          el('div', { class: 'row', style: 'gap:8px;align-items:center' }, [
            switchFor(plan, 'enable', 'On', true),
            el('button', { class: 'btn icon danger', title: 'Remove', html: icon('trash'), onclick: () => { sale.plans.splice(index, 1); drawSalePlans(); } })
          ])
        ]),
        grid
      ]));
    });
    hydrateIcons(salePlansBox);
  };
  drawSalePlans();
  panels['Admin panels'].append(el('div', { class: 'card' }, [
    el('div', { class: 'between', style: 'margin-bottom:12px' }, [
      el('strong', { text: 'Admin-panel plans' }),
      el('button', { class: 'btn', html: `${icon('plus')} ${t('Add a plan')}`, onclick: () => {
        sale.plans.push({ id: (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()), name: '', price: '', balance: 0, pricePerGB: 0, allowUnlimited: false, unlimitedBalance: false, manual: false, gbPrice: 0, inboundIds: [], enable: true });
        drawSalePlans();
      } })
    ]),
    salePlansBox,
    el('div', { class: 'row', style: 'margin-top:12px' }, [el('button', { class: 'btn primary', text: 'Save', onclick: saveSale })])
  ]));

  /* every option is closed until it is wanted, so the page is a list of
     headings rather than a wall of settings; tap one to open it */
  for (const [name, panel] of Object.entries(panels)) {
    if (name === 'Payment' || name === 'Orders') continue;   // payment folds itself on each redraw
    foldCards(panel);
  }

  hydrateIcons(view);
}

/* --------------------- settings section: the event log ------------------- */

async function renderLogs(view) {
  const logs = await api.get('/logs');
  if (!logs.length) {
    view.append(el('div', { class: 'card empty', html: `${icon('empty', 42)}<div>${t('Nothing logged yet.')}</div>` }));
    return;
  }
  const wrap = el('div', { class: 'table-wrap', style: 'margin-bottom:16px' });
  const table = el('table');
  table.innerHTML = '<thead><tr><th>Time</th><th>Type</th><th>Event</th></tr></thead>';
  const tbody = el('tbody');
  for (const log of logs) {
    tbody.append(el('tr', {}, [
      el('td', { class: 'muted mono', text: fmtDate(log.at) }),
      el('td', {}, [el('span', { class: 'chip', text: log.type })]),
      el('td', { text: log.message })
    ]));
  }
  table.append(tbody);
  mountTable(wrap, table);
  view.append(wrap);
}

/* ------------------------------ page: account ---------------------------- */

async function renderAccount(view) {
  const me = await api.get('/me');
  const form = el('div', { class: 'form-grid' });
  const username = el('input', { value: me.username });
  const current = el('input', { type: 'password', autocomplete: 'current-password' });
  const next = el('input', { type: 'password', autocomplete: 'new-password' });

  form.append(
    el('div', { class: 'field' }, [el('label', { text: 'Username' }), username]),
    el('div', { class: 'field' }, [el('label', { text: 'Current password' }), current]),
    el('div', { class: 'field full' }, [
      el('label', { text: 'New password' }), next,
      el('div', { class: 'hint', text: 'Leave empty to keep the current password' })
    ])
  );

  view.append(el('div', { class: 'card' }, [
    form,
    el('button', {
      class: 'btn primary', text: 'Save account',
      onclick: async () => {
        try {
          await api.post('/account', {
            username: username.value.trim(),
            password: next.value || undefined,
            currentPassword: current.value
          });
          toast('Account updated — please sign in again');
          setTimeout(() => { location.href = `${BASE}login`; }, 1200);
        } catch (err) { toast(err.message, 'err'); }
      }
    })
  ]));
}

/* ------------------------------ update chip ------------------------------ */
/**
 * Offer the update in place. The server hands the job to systemd and restarts
 * itself, so the browser watches /health until the new version answers.
 */
function updateDialog(info, resuming, opts = {}) {
  if (!info) return;
  // the dialog re-checks as it opens, so a stale chip is never acted on
  const fresh = !info.updateAvailable;
  const note = el('p', { class: 'muted' });
  const progress = el('div', { class: 'link-box', hidden: true, style: 'margin-top:12px; max-height:150px' });
  const body = el('div', {}, [note, progress]);
  const say = (text) => { progress.hidden = false; progress.textContent = t(text); };

  /*
   * An update is already under way. That comes first, before anything about
   * whether this panel could start one: it is running either way, and watching
   * it is the only thing this dialog is for right now.
   */
  if (resuming && resuming.running) {
    note.textContent = t('An update is already running. You can close this page; it carries on.');
    say(resuming.log || 'Working\u2026');
    watchUpdate(resuming.to, say, resuming.to === resuming.current);
    return modal({
      title: `Updating to ${resuming.to || info.latest}`,
      subtitle: `This panel is running ${resuming.current || info.current}.`,
      body,
      width: 460
    });
  }

  if (!info.canUpdate) {
    note.textContent = t(info.updateBlockedBy || 'Update from the server\u2019s terminal.');
    body.append(
      el('div', { class: 'link-box', style: 'margin-top:10px', text: 'nexv update' }),
      el('div', { class: 'row', style: 'margin-top:12px' }, [
        el('button', { class: 'btn', html: `${icon('copy')} Copy command`, onclick: () => copy('nexv update') })
      ])
    );
    return modal({
      title: fresh ? `You are on ${info.current}` : `Version ${info.latest} is available`,
      subtitle: fresh ? '' : `This panel is running ${info.current}.`,
      body,
      width: 460
    });
  }

  const describe = (version) => {
    if (!version) return t('Could not check the panel version.');
    if (version.checkFailed) return t('The server could not reach the repository.');
    if (!version.checkedAt) return t('Checking…');
    return t(version.updateAvailable
      ? 'Your inbounds, clients and settings are left alone.'
      : 'Nothing to install — this is the newest version.');
  };
  note.textContent = describe(info);

  const run = async () => {
    primary.disabled = true;
    recheck.disabled = true;
    say('Starting the update\u2026');
    try {
      await api.post('/update', {});
    } catch (err) {
      primary.disabled = false;
      recheck.disabled = false;
      return say(`Could not start: ${err.message}`);
    }
    say('Fetching the new version. The panel restarts on its own \u2014 keep this page open.');
    watchUpdate(info.latest, say, false);
  };

  // there is nothing to press when the panel is already current
  const primary = el('button', {
    class: 'btn primary', html: `${icon('update')} Update`, onclick: run
  });
  primary.disabled = fresh;

  /* one path for both the button and the check this dialog runs as it opens */
  const refreshNow = async (quiet) => {
    primary.disabled = recheck.disabled = true;
    if (!quiet) say('Checking…');
    const next = await checkForUpdate(true);
    recheck.disabled = false;
    note.textContent = describe(next);
    if (!next || next.checkFailed) {
      progress.hidden = true;
      return;
    }
    info = next;
    primary.disabled = !next.updateAvailable || !next.canUpdate;
    dialog.box.querySelector('h2').textContent = t(next.updateAvailable
      ? `Version ${next.latest} is available` : `You are on ${next.current}`);
    if (next.updateAvailable) say(`Version ${next.latest} is available. Press Update to install it.`);
    else progress.hidden = true;
  };

  const recheck = el('button', { class: 'btn', text: 'Check again', onclick: () => refreshNow(false) });
  body.insertBefore(el('div', { class: 'row', style: 'margin-top:14px' }, [primary, recheck]), progress);

  const dialog = modal({
    title: fresh ? `You are on ${info.current}` : `Version ${info.latest} is available`,
    subtitle: `This panel is running ${info.current}.`,
    body,
    width: 460
  });
  /* the dialog is up; now go and ask. Quietly - if there is nothing new there
     is nothing to say, and the box should not flicker at somebody reading it */
  if (opts.recheck) refreshNow(true);
  return dialog;
}

/** Poll until the restarted panel reports the new version, then reload. */
/**
 * Watch an update through to the other side.
 *
 * Twenty minutes rather than five: fetching from GitHub and installing on a
 * filtered link is slow, and giving up at five minutes was telling people it
 * had failed while it was still working. Losing the page no longer loses the
 * thread either - the panel knows an update is running and boot() picks this
 * back up, so closing the tab and coming back is a way of checking on it
 * rather than a way of starting again.
 */
async function watchUpdate(target, say, sameVersion) {
  const deadline = Date.now() + 20 * 60 * 1000;
  let wentDown = false;
  let wait = 800;
  while (Date.now() < deadline) {
    // look quickly at first, so the first line of the updater's output appears
    // while the person is still watching, then settle into a calm poll
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(1500, wait + 250);
    let health = null;
    // the panel is restarting for part of this, so a failed probe is expected
    try { health = await api.get('/health'); } catch (_) { wentDown = true; }
    // a reinstall comes back on the same version, so watch for the restart:
    // the panel is new when its uptime is shorter than this dialog has waited
    const restarted = health && (sameVersion ? (wentDown || health.uptime < 20) : health.version === target);
    if (restarted) {
      say(`Updated to ${health.version}. Reloading\u2026`);
      api.post('/update/seen', {}).catch(() => { /* the reload will ask again */ });
      // long enough to read, not long enough to sit through
      return setTimeout(() => location.reload(), 500);
    }
    let progress = null;
    try { progress = await api.get('/update/log'); } catch (_) { /* still down */ }
    if (progress && progress.state === 'failed') {
      /* translated in pieces: the sentence carries the updater's own output
         after it, and a multi-line blob matches no pattern in the dictionary */
      const why = t(progress.reason || 'see the output below');
      return say(`${t(`The update stopped: ${why}`)}\n\n${progress.log || ''}`.trim());
    }
    if (progress && progress.log) say(progress.log);
    else if (wentDown) say('The panel is restarting\u2026');
  }
  say('Still going after twenty minutes. Check the server with: nexv logs 50');
}

/**
 * An update is running, and this page was not the one that started it - or was,
 * and got reloaded. Either way it should say so rather than look idle.
 */
async function resumeUpdate() {
  if (isReseller()) return;
  let progress = null;
  try { progress = await api.get('/update/log'); } catch (_) { return; }
  if (!progress || !progress.startedAt) return;

  if (progress.running) {
    /* say so on the key too, and keep saying it: the version check runs on a
       timer and would otherwise paint "up to date" over the top of it */
    const paint = () => {
      const chip = document.getElementById('updateChip');
      if (!chip) return;
      chip.classList.add('ready');
      chip.title = t('An update is running');
      chip.innerHTML = `${icon('update', 15)}<span>${t('Updating\u2026')}</span>`;
    };
    paint();
    const keep = setInterval(paint, 2000);
    setTimeout(() => clearInterval(keep), 20 * 60 * 1000);
    return updateDialog(
      state.version || { current: progress.current, latest: progress.to, updateAvailable: true, canUpdate: true },
      progress
    );
  }
  /* it finished while nobody was looking: say so once, then forget it */
  if (progress.state === 'done' && !progress.announced) {
    toast(`Updated to ${progress.to}`);
    api.post('/update/seen', {}).catch(() => {});
  } else if (progress.state === 'failed' && !progress.announced) {
    toast(`The last update did not finish: ${progress.reason || 'see Logs'}`, 'err');
    api.post('/update/seen', {}).catch(() => {});
  }
}


async function checkForUpdate(force) {
  /* updating the server is the leader's business; a reseller is a tenant on it
     and the key would only ever show them a dash */
  if (isReseller()) {
    const chip = document.getElementById('updateChip');
    if (chip) chip.remove();
    return null;
  }
  let info;
  try { info = await api.get(`/version${force ? '?force=1' : ''}`); } catch (_) { return null; }
  state.version = info;

  const bar = document.querySelector('.topbar');
  if (!bar) return info;
  let chip = document.getElementById('updateChip');
  if (!chip) {
    // the key stays in the header whether or not there is an update: it is
    // where you go to update the panel, not just where a notice appears
    chip = el('button', {
      id: 'updateChip', class: 'update-chip', type: 'button',
      /*
       * Open on what is already known, and ask GitHub behind the dialog.
       *
       * This used to await a forced check first. A forced check goes out to
       * the network, and from a server behind a filter that is the full six
       * seconds of curl's patience - six seconds in which pressing the key
       * did nothing visible at all, which is most of what "the update is very
       * slow" meant. The answer is usually two minutes old anyway, the dialog
       * re-checks itself the moment it is up, and its own button re-checks on
       * demand. There was never anything to wait for.
       */
      onclick: () => updateDialog(state.version, null, { recheck: true })
    });
    bar.insertBefore(chip, document.getElementById('xrayChip'));
  }
  paintUpdateChip(info);
  return info;
}

/** What the update key says, in whatever language the panel is in. */
function paintUpdateChip(info) {
  const chip = document.getElementById('updateChip');
  if (!chip || !info) return;
  chip.classList.toggle('ready', !!info.updateAvailable);
  chip.title = info.checkFailed ? t("The server could not reach the repository.") : t(info.updateAvailable
    ? `Version ${info.latest} is available`
    : `Up to date · ${info.current}`);
  chip.innerHTML = `${icon('update', 15)}<span>${t(info.updateAvailable ? `Update ${info.latest}` : info.current)}</span>`;
}

/* --------------------------------- dock ---------------------------------- */

/** The four pages that earn a permanent spot; the rest live under More. */
const DOCK_PAGES = ['dashboard', 'inbounds', 'clients', 'tunnel', 'settings'];

/** The pages this session may actually open. */
function visiblePages() {
  return isReseller() ? PAGES.filter((p) => RESELLER_PAGES.includes(p.id)) : PAGES;
}

const dock = { bar: null, more: null, moreItem: null, moreOpen: false };

/** Wide enough to show every page at once? Then More is not needed. */
const WIDE = () => window.matchMedia('(min-width: 981px)').matches;

function buildDock() {
  /* a rebuild - the breakpoint moved, or the language changed - replaces what
     is there; two docks on the page is a bug you only see on a phone */
  if (dock.host) dock.host.remove();
  if (dock.more) dock.more.remove();

  const host = el('div', { class: 'dock' });
  const bar = el('div', { class: 'dock-bar glass' });
  bar.append(el('span', { class: 'dock-thumb' }));

  // on a wide screen every page fits in the bar, so nothing is hidden away
  const wide = WIDE();
  const pages = visiblePages();
  /* a reseller has three pages, so they all fit in the bar at any width and
     there is nothing left for a More sheet to hold but the way out */
  const entries = (wide || isReseller())
    ? pages
    : DOCK_PAGES.map((id) => pages.find((p) => p.id === id)).filter(Boolean);
  const rest = pages.filter((p) => !entries.includes(p));

  for (const page of entries) {
    bar.append(el('button', {
      class: 'dock-item', type: 'button', 'data-page': page.id,
      html: `${icon(page.icon, 22)}<span>${page.label}</span>`
    }));
  }

  const moreItem = el('button', {
    class: 'dock-solo glass', type: 'button', title: 'More', html: icon('more', 22)
  });

  /* the More sheet is the same bar, stood on end */
  const more = el('div', { class: 'dock-more glass' });
  more.append(el('span', { class: 'dock-thumb' }));

  const rows = [
    ...rest.map((page) => ({ page: page.id, icon: page.icon, label: page.label })),
    { icon: 'logout', label: 'Sign out', run: () => signOut() }
  ];
  for (const entry of rows) {
    const row = el('button', {
      class: 'dock-row', type: 'button', 'data-page': entry.page || '',
      html: `${icon(entry.icon, 20)}<span>${entry.label}</span>`
    });
    row.run = entry.run;
    more.append(row);
  }

  host.append(bar);
  if (!wide) host.append(moreItem);
  host.classList.toggle('no-more', wide);
  document.body.append(host, more);
  Object.assign(dock, { host, bar, more, moreItem, wide });

  moreItem.addEventListener('click', (event) => { event.stopPropagation(); toggleMore(); });

  dock.barLens = liquidLens(bar, '.dock-item', 'x', (item) => {
    closeMore();
    if (item.dataset.page !== state.page) navigate(item.dataset.page);
  });
  dock.moreLens = liquidLens(more, '.dock-row', 'y', (row) => {
    closeMore();
    if (typeof row.run === 'function') return row.run();
    if (row.dataset.page && row.dataset.page !== state.page) navigate(row.dataset.page);
  });

  if (!dock.wired) {
    dock.wired = true;
    document.addEventListener('click', (event) => {
      if (!dock.moreOpen) return;
      if (!dock.more.contains(event.target) && !dock.moreItem.contains(event.target)) closeMore();
    });
    window.addEventListener('resize', () => {
      // the set of items changes across the breakpoint, so rebuild rather than
      // leave pages stranded in a More button that is no longer shown
      if (WIDE() !== dock.wide) return rebuildDock();
      syncDock(false);
    });
  }
}

/** Build it again over the top of itself, and put the capsule back. */
function rebuildDock() {
  buildDock();
  syncDock(false);
}

function toggleMore() { dock.moreOpen ? closeMore() : openMore(); }

function openMore() {
  dock.moreOpen = true;
  /* the sheet hangs over the key from whichever side of the screen the key is
     on: the right in English, the left in Persian, where the dock is mirrored */
  const solo = dock.moreItem.getBoundingClientRect();
  if (solo.left + solo.width / 2 < window.innerWidth / 2) {
    dock.more.style.left = `${Math.round(solo.left)}px`;
    dock.more.style.right = 'auto';
  } else {
    dock.more.style.right = `${Math.round(window.innerWidth - solo.right)}px`;
    dock.more.style.left = 'auto';
  }
  dock.more.classList.add('open');
  dock.moreItem.classList.add('active', 'open');

  // bottom row first, so the sheet unrolls up out of the button
  const rows = Array.from(dock.more.querySelectorAll('.dock-row'));
  rows.forEach((row, i) => { row.style.animationDelay = `${(rows.length - 1 - i) * 14}ms`; });

  requestAnimationFrame(() => dock.moreLens.select(state.page, false));
}

function closeMore() {
  if (!dock.moreOpen) return;
  dock.moreOpen = false;
  dock.more.classList.remove('open');
  dock.moreItem.classList.remove('active', 'open');
}

/** Park both capsules on the current page. */
function syncDock(animate = true) {
  if (!dock.barLens) return;
  dock.barLens.select(state.page, animate);
  dock.moreLens.select(state.page, animate);
  if (dock.wide) return;
  const inBar = isReseller() || DOCK_PAGES.includes(state.page);
  dock.moreItem.classList.toggle('active', dock.moreOpen || !inBar);
}

/**
 * The drop of liquid that marks the current item and follows a finger.
 *
 * At rest it is a capsule under the current page. Press, and it lifts out of
 * the bar as a lens, wider than the item it sits on. Drag, and it is pulled
 * after the finger on a spring - so it trails a little, stretches along the
 * way it is travelling the faster it goes, thins as it stretches the way a
 * drop keeps its volume, and overshoots and wobbles when it lands.
 *
 * Every frame of that is worked out here rather than left to CSS transitions:
 * a transition cannot be re-aimed mid-flight without a jolt, and a finger
 * re-aims it sixty times a second. Coordinates come from layout offsets,
 * never from rects: the bar's padding and any in-flight transform both throw
 * a rect off.
 */
function liquidLens(container, selector, axis, onPick) {
  const vertical = axis === 'y';
  const thumb = container.querySelector('.dock-thumb');
  const items = () => Array.from(container.querySelectorAll(selector));

  const size = (el2) => (vertical ? el2.offsetHeight : el2.offsetWidth);
  const start = (el2) => (vertical ? el2.offsetTop : el2.offsetLeft);
  const centre = (el2) => start(el2) + size(el2) / 2;
  const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let activeIdx = -1;
  let pressing = false;
  let dragging = false;
  let pointerId = null;
  let startPos = 0;
  let lensSize = 0;
  let stuckTimer = 0;
  /*
   * Item positions cannot change while a finger is down, so they are measured
   * once on press. Reading offsetLeft inside the animation frame - right after
   * writing the thumb's transform - forced a synchronous layout of the whole
   * bar on every frame, which is what made dragging stutter on a desktop.
   */
  let held = null;

  /* ---- the drop itself: where it is, how wide, and how it is wobbling ---- */
  const drop = {
    pos: 0, vel: 0, target: 0,        // along the bar
    size: 0, vsize: 0, tsize: 0,      // its length along the bar
    jelly: 0, vjelly: 0,              // the wobble: + is long and thin, - short and fat
    placed: false, raf: 0, last: 0
  };

  const paint = () => {
    /* stretched by its speed, and thinned by the same amount it lengthens */
    const stretch = Math.min(0.28, Math.abs(drop.vel) * 0.00042);
    const along = (1 + stretch) * (1 + drop.jelly);
    const across = (1 - drop.jelly * 0.75) / Math.sqrt(1 + stretch);
    thumb.style.setProperty(vertical ? '--y' : '--x', `${drop.pos.toFixed(2)}px`);
    thumb.style.setProperty(vertical ? '--h' : '--w', `${Math.max(8, drop.size).toFixed(2)}px`);
    thumb.style.setProperty('--sx', (vertical ? across : along).toFixed(3));
    thumb.style.setProperty('--sy', (vertical ? along : across).toFixed(3));
  };

  const frame = (now) => {
    drop.raf = 0;
    const dt = Math.min(0.032, Math.max(0.001, (now - drop.last) / 1000));
    drop.last = now;
    /* held tighter while a finger leads it, looser when it is left to settle -
       loose enough to run past where it is going and come back */
    const k = dragging ? 560 : 400;
    const c = dragging ? 36 : 24;
    for (let i = 0; i < 2; i++) {
      const h = dt / 2;
      drop.vel += ((drop.target - drop.pos) * k - drop.vel * c) * h;
      drop.pos += drop.vel * h;
      drop.vsize += ((drop.tsize - drop.size) * k - drop.vsize * c) * h;
      drop.size += drop.vsize * h;
      drop.vjelly += (-drop.jelly * 320 - drop.vjelly * 13) * h;
      drop.jelly += drop.vjelly * h;
    }
    drop.jelly = Math.max(-0.22, Math.min(0.22, drop.jelly));

    const still = Math.abs(drop.target - drop.pos) < 0.05 && Math.abs(drop.vel) < 0.6
      && Math.abs(drop.tsize - drop.size) < 0.05 && Math.abs(drop.vsize) < 0.6
      && Math.abs(drop.jelly) < 0.002 && Math.abs(drop.vjelly) < 0.02;
    if (still) {
      drop.pos = drop.target; drop.size = drop.tsize;
      drop.vel = drop.vsize = drop.jelly = drop.vjelly = 0;
    }
    paint();
    if (!still) drop.raf = requestAnimationFrame(frame);
  };

  const run = () => {
    if (drop.raf) return;
    drop.last = performance.now();
    drop.raf = requestAnimationFrame(frame);
  };

  /** Send the drop somewhere; `animate` false (or nothing to come from) puts it there. */
  const moveTo = (pos, length, animate) => {
    drop.target = pos;
    drop.tsize = length;
    if (!animate || !drop.placed || calm()) {
      cancelAnimationFrame(drop.raf);
      drop.raf = 0;
      drop.pos = pos; drop.size = length;
      drop.vel = drop.vsize = drop.jelly = drop.vjelly = 0;
      drop.placed = true;
      paint();
      return;
    }
    run();
  };

  /** A kick to the wobble: + stretches it first, - squashes it first. */
  const wobble = (amount) => {
    if (calm()) return;
    drop.vjelly += amount;
    run();
  };

  const measure = () => items().map((item) => ({ item, start: start(item), size: size(item) }));

  /*
   * The lowest and highest item CENTRE on the axis. These cannot be read off
   * the ends of the list: in Persian the bar lays out right to left, so the
   * first item in the DOM is the one drawn furthest right and the naive
   * `list[0]` reading of the minimum comes out ABOVE the maximum - which made
   * every clamp collapse onto one point and the capsule sit still under a
   * moving finger. Geometry decides, not document order.
   */
  const extent = (list) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const entry of list) {
      const mid = entry.start + entry.size / 2;
      if (mid < lo) lo = mid;
      if (mid > hi) hi = mid;
    }
    return { lo, hi };
  };

  const nearest = (pos) => {
    const list = held || measure();
    let best = 0;
    let dist = Infinity;
    list.forEach((entry, i) => {
      const d = Math.abs(entry.start + entry.size / 2 - pos);
      if (d < dist) { dist = d; best = i; }
    });
    return best;
  };

  /*
   * The distance between the viewport and the origin offsetLeft/offsetTop are
   * measured from. Taken once on press - it cannot move while a finger is
   * down, and reading a rect on every pointermove is another forced layout.
   */
  let localOrigin = 0;
  const readOrigin = () => {
    const first = items()[0];
    if (!first) return 0;
    const box = first.getBoundingClientRect();
    return vertical ? box.top - first.offsetTop : box.left - first.offsetLeft;
  };
  const toLocal = (event) => (vertical ? event.clientY : event.clientX) - localOrigin;

  function select(pageId, animate = true) {
    const list = items();
    const idx = list.findIndex((item) => item.dataset.page === pageId);
    activeIdx = idx;
    list.forEach((item, i) => item.classList.toggle('active', i === idx));
    if (idx < 0) { thumb.classList.remove('on'); drop.placed = false; return; }
    moveTo(start(list[idx]), size(list[idx]), animate);
    thumb.classList.add('on');
  }

  container.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const item = event.target.closest(selector);
    if (!item) return;
    /*
     * A press left over from a gesture that never ended - the browser swallowed
     * the pointerup, the tab went to the background mid-drag, a second finger
     * landed - would otherwise sit here holding the bar hostage: every later
     * tap is read as part of it and nothing happens. Clear it and start fresh.
     */
    if (pressing) finish(null, true);
    const list = items();
    const i = list.indexOf(item);

    pressing = true;
    dragging = false;
    held = measure();
    pointerId = event.pointerId;
    try { container.setPointerCapture(event.pointerId); } catch (_) { /* older browsers */ }

    // the lens is wider than the item it sits on, the way iOS draws it
    localOrigin = readOrigin();
    lensSize = size(item) * (vertical ? 1.08 : 1.3);
    startPos = vertical ? event.clientY : event.clientX;

    clearTimeout(stuckTimer);
    // nobody holds a navigation key for six seconds; if it looks like they are,
    // the release was lost and the bar should let go of it
    stuckTimer = setTimeout(() => { if (pressing) finish(null, true); }, 6000);

    /* with no page of this bar current there is nowhere to fly in from */
    if (activeIdx < 0 || !drop.placed) moveTo(start(item), size(item), false);
    thumb.classList.add('on', 'lifted');
    container.classList.add('pressing');
    moveTo(centre(item) - lensSize / 2, lensSize, true);
    wobble(-2.4);     // it squashes a little as it is picked up
    list.forEach((other, k) => other.classList.toggle('under', k === i));
  });

  container.addEventListener('pointermove', (event) => {
    if (!pressing || event.pointerId !== pointerId) return;
    const pos = vertical ? event.clientY : event.clientX;
    if (!dragging && Math.abs(pos - startPos) > 6) dragging = true;
    if (!dragging) return;
    // clamp the lens CENTRE, not its edge: it is wider than an item, so
    // clamping the edge stops it short of the last one
    const list = held || measure();
    const { lo, hi } = extent(list);
    const at = Math.max(lo, Math.min(hi, toLocal(event)));
    drop.target = at - lensSize / 2;
    run();
    // the drop trails on purpose, the highlight must not: it has to name the
    // item a release would land on, which is the one under the finger
    const under = nearest(at);
    list.forEach((entry, i) => entry.item.classList.toggle('under', i === under));
    event.preventDefault();
  });

  function finish(event, cancelled) {
    if (!pressing || (event && event.pointerId !== pointerId)) return;
    pressing = false;
    clearTimeout(stuckTimer);
    try { if (pointerId !== null) container.releasePointerCapture(pointerId); } catch (_) { /* already gone */ }
    pointerId = null;

    const list = items();
    held = null;
    let idx;
    if (dragging) {
      /*
       * `target` is the finger, `pos` is the drop a few frames behind it. A
       * quick drag ends while the drop is still in transit, so landing on
       * `pos` picks whatever it happened to be passing - one item short of
       * where the finger actually was.
       */
      idx = nearest(drop.target + lensSize / 2);
    } else {
      const under = event && document.elementFromPoint(event.clientX, event.clientY);
      idx = list.indexOf((under && under.closest(selector)) || null);
    }

    const wasDrag = dragging;
    dragging = false;
    list.forEach((item) => item.classList.remove('under'));
    thumb.classList.remove('lifted');
    container.classList.remove('pressing');

    if (cancelled || idx < 0) {
      const currentId = list[activeIdx] && list[activeIdx].dataset.page;
      return select(currentId, true);
    }

    const picked = list[idx];
    activeIdx = idx;
    list.forEach((item, i) => item.classList.toggle('active', i === idx));
    moveTo(start(picked), size(picked), true);
    thumb.classList.add('on');
    wobble(wasDrag ? 3.4 : 2.6);   // and lands like a drop: long, fat, then still
    if (navigator.vibrate) { try { navigator.vibrate(8); } catch (_) { /* unsupported */ } }

    // let the drop land before the page changes under it
    setTimeout(() => {
      try { onPick(picked); } catch (err) { toast(err.message, 'err'); }
    }, wasDrag ? 140 : 90);
  }

  container.addEventListener('pointerup', (event) => finish(event, false));
  container.addEventListener('pointercancel', (event) => finish(event, true));
  container.addEventListener('lostpointercapture', (event) => { if (pressing) finish(event, false); });
  container.addEventListener('contextmenu', (event) => event.preventDefault());

  /*
   * The same press, ended from outside. Pointer capture usually brings the
   * release back to the bar, but not always: a gesture the browser takes over
   * for a scroll, a finger lifted over the address bar, an alert stealing the
   * page. Each of these leaves the bar looking dead until something else
   * resets it - which is what "I have to press More to get it back" was.
   */
  const bail = () => { if (pressing) finish(null, true); };
  window.addEventListener('pointerup', bail);
  window.addEventListener('pointercancel', bail);
  window.addEventListener('blur', bail);
  document.addEventListener('visibilitychange', () => { if (document.hidden) bail(); });

  // keyboard activation never produces a pointer event
  container.addEventListener('click', (event) => {
    if (event.detail !== 0) return;
    const item = event.target.closest(selector);
    if (item) onPick(item);
  });

  return { select };
}

/* --------------------------------- boot ---------------------------------- *//* --------------------------------- boot ---------------------------------- */

/*
 * The looks on offer. A skin changes the ground and the accent; light and dark
 * stay a separate switch, because somebody who wants the warm one wants it in
 * daylight too. The palettes live in style.css - this list is only the order
 * the picker shows them in and what each one is called.
 */
const SKINS = [
  { id: 'glass', name: 'Liquid glass', note: 'Layered glass over one drifting light.' },
  { id: 'flat', name: 'Simple', note: 'Solid panels, drawn borders, a background that holds still.' },
  { id: 'midnight', name: 'Midnight', note: 'Indigo ground with a violet accent.' },
  { id: 'aurora', name: 'Aurora', note: 'Deep teal ground with a mint accent.' },
  { id: 'sunset', name: 'Sunset', note: 'Warm clay ground with an amber accent.' },
  { id: 'mono', name: 'Mono', note: 'No colour at all, and the hairlines turned up.' }
];

function applySkin(skin) {
  const id = SKINS.some((s) => s.id === skin) ? skin : 'glass';
  document.documentElement.dataset.skin = id;
  store.set('nexv-skin', id);
  paintStatusBar();
  return id;
}

/** Keep the installed app's status bar the colour of the ground underneath it. */
function paintStatusBar() {
  if (typeof window.__NEXV_PAINT_BAR__ === 'function') {
    // a frame late, so the new skin's variables are the ones read
    requestAnimationFrame(window.__NEXV_PAINT_BAR__);
  }
}

/**
 * The grid of looks. Each card carries the skin it offers as `data-skin`, so
 * the swatch inside it is drawn with that skin's own variables - there is no
 * second copy of a palette anywhere to fall out of step with the first.
 */
function skinPicker() {
  const current = document.documentElement.dataset.skin || 'glass';
  const grid = el('div', { class: 'skin-grid' });
  const cards = [];
  for (const skin of SKINS) {
    const card = el('button', {
      type: 'button',
      class: `skin-card ${skin.id === current ? 'on' : ''}`,
      'data-skin': skin.id,
      'aria-pressed': skin.id === current ? 'true' : 'false',
      onclick: () => {
        applySkin(skin.id);
        for (const other of cards) {
          const on = other.dataset.skin === skin.id;
          other.classList.toggle('on', on);
          other.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
        toast('Look changed');
      }
    }, [
      el('span', { class: 'skin-preview' }, [
        el('span', { class: 'sp-dots' }),
        el('span', { class: 'sp-glow' }),
        el('span', { class: 'sp-pane sp-a' }),
        el('span', { class: 'sp-pane sp-b' }),
        el('span', { class: 'sp-pane sp-c' }),
        el('span', { class: 'sp-pill' })
      ]),
      el('span', { class: 'skin-meta' }, [
        el('span', { class: 'skin-name', text: skin.name }),
        el('span', { class: 'skin-note', text: skin.note })
      ])
    ]);
    cards.push(card);
    grid.append(card);
  }
  return el('div', {}, [
    el('div', { class: 'hint', style: 'margin-bottom:12px', text: 'The look is kept in this browser, so each person signing in can have their own. Light and dark stay on the switch up top.' }),
    grid
  ]);
}

/*
 * How see-through the glass is.
 *
 * One choice, three answers. The glass itself is the stylesheet's - a blur of
 * whatever passes behind a pane, a tint and a lit edge - and this only says
 * how thick the tint is: Clear shows the most of what is behind it, Matte the
 * least, and is the one to pick for the highest contrast.
 */
const GLASS_LEVELS = [
  { value: 'clear', label: 'Clear' },
  { value: 'frosted', label: 'Frosted' },
  { value: 'matte', label: 'Matte' }
];

function applyGlass(level) {
  const id = GLASS_LEVELS.some((g) => g.value === level) ? level : 'frosted';
  document.documentElement.dataset.glass = id;
  store.set('nexv-glass-level', id);
  return id;
}

function glassPicker() {
  const current = applyGlass(store.get('nexv-glass-level'));
  return el('div', { class: 'card glass-pick' }, [
    el('div', { class: 'glass-pick-text' }, [
      el('strong', { text: 'Glass' }),
      el('div', { class: 'hint', text: 'How see-through the panes are. Matte has the highest contrast.' })
    ]),
    segmented(GLASS_LEVELS, current, (value) => applyGlass(value))
  ]);
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  store.set('nexv-theme', theme);
  paintStatusBar();
  const face = document.querySelector('#themeToggle .ts-face');
  if (face) face.innerHTML = icon(theme === 'light' ? 'sun' : 'theme', 14);
  const toggle = document.getElementById('themeToggle');
  if (toggle) toggle.setAttribute('aria-checked', theme === 'light' ? 'false' : 'true');
}

/**
 * The header's light/dark switch. It flips on a tap, and the knob can also be
 * carried across with a finger: it follows, squashes with the speed it is
 * moving and settles on the nearer side, the way the dock's capsule does.
 */
function themeSwitch(node) {
  if (!node) return;
  const knob = node.querySelector('.ts-knob');
  const travel = () => node.clientWidth - knob.offsetWidth - 4;
  const isLight = () => document.documentElement.dataset.theme === 'light';

  let pressing = false;
  let pointerId = null;
  let dragging = false;
  let startX = 0;
  let startTx = 0;
  let tx = 0;
  let lastTx = 0;

  const put = (value) => {
    tx = Math.max(0, Math.min(travel(), value));
    node.style.setProperty('--tx', `${tx.toFixed(1)}px`);
    // the knob stretches the way it does in the dock, then rounds out again
    const stretch = Math.min(0.22, Math.abs(tx - lastTx) * 0.02);
    knob.style.setProperty('--sx', (1 + stretch).toFixed(3));
    knob.style.setProperty('--sy', (1 - stretch * 0.6).toFixed(3));
    lastTx = tx;
  };

  const settle = (light) => {
    node.style.removeProperty('--tx');
    knob.style.setProperty('--sx', 1);
    knob.style.setProperty('--sy', 1);
    node.classList.remove('dragging');
    applyTheme(light ? 'light' : 'dark');
  };

  node.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pressing = true;
    dragging = false;
    pointerId = event.pointerId;
    startX = event.clientX;
    startTx = isLight() ? 0 : travel();
    lastTx = startTx;
    try { node.setPointerCapture(event.pointerId); } catch (_) { /* older browsers */ }
  });

  node.addEventListener('pointermove', (event) => {
    if (!pressing || event.pointerId !== pointerId) return;
    if (!dragging && Math.abs(event.clientX - startX) > 4) {
      dragging = true;
      node.classList.add('dragging');
    }
    if (dragging) {
      put(startTx + (event.clientX - startX));
      event.preventDefault();
    }
  });

  const release = (event, cancelled) => {
    if (!pressing || (event && event.pointerId !== pointerId)) return;
    pressing = false;
    if (cancelled) return settle(isLight());
    // a tap flips it; a drag lands on whichever side the knob ended nearer
    settle(dragging ? tx < travel() / 2 : !isLight());
    dragging = false;
  };
  node.addEventListener('pointerup', (event) => release(event, false));
  node.addEventListener('pointercancel', (event) => release(event, true));
  node.addEventListener('keydown', (event) => {
    if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); settle(!isLight()); }
  });
}

/** Last resort: show what went wrong instead of an empty shell. */
function bootFailure(message) {
  const view = document.getElementById('view');
  if (!view) return;
  view.innerHTML = '';
  view.append(el('div', { class: 'card' }, [
    el('strong', { text: 'The panel could not start' }),
    el('p', { class: 'muted', text: message }),
    el('button', { class: 'btn primary', text: 'Reload', onclick: () => location.reload() })
  ]));
}

/*
 * Nothing drawn yet means the error is the page's only chance to say what
 * went wrong. "Nothing drawn" used to be an empty view - and then the view
 * started out holding a loading line, so it was never empty again, and every
 * error during start-up was swallowed: the loading line simply stayed up for
 * ever. The loading line counts as nothing drawn now, and the message says
 * where the error was, so a phone with no console can still report it.
 */
const stillBooting = (view) => !view.children.length || !!document.getElementById('bootWait');
const whereOf = (event) => {
  const file = String((event && event.filename) || '').split('/').pop().split('?')[0];
  return file ? ` (${file}:${event.lineno || 0}:${event.colno || 0})` : '';
};
window.addEventListener('error', (event) => {
  const view = document.getElementById('view');
  if (view && stillBooting(view)) bootFailure(`${event.message || 'unexpected script error'}${whereOf(event)}`);
});
window.addEventListener('unhandledrejection', (event) => {
  const view = document.getElementById('view');
  const why = event && event.reason;
  if (view && stillBooting(view)) bootFailure(`${(why && (why.stack || why.message)) || why || 'a promise failed'}`.slice(0, 500));
});

/*
 * The notice strip hangs below the header, and the header is not always the
 * same height - it grows a line on a narrow screen. One observer keeps its
 * bottom edge in a variable the stylesheet reads, so the two never drift.
 */
function trackTopbar() {
  const bar = document.querySelector('.topbar');
  if (!bar) return;
  const set = () => {
    const bottom = Math.round(bar.getBoundingClientRect().bottom);
    document.documentElement.style.setProperty('--topbar-b', `${bottom}px`);
    /* the notice strip sits above the navigation bar and needs its height,
       which is declared on .dock and so is not visible from :root */
    const dock = document.querySelector('.dock');
    if (dock) {
      const h = getComputedStyle(dock).getPropertyValue('--dock-h').trim();
      if (h) document.documentElement.style.setProperty('--dock-h', h);
    }
  };
  set();
  if (window.ResizeObserver) new ResizeObserver(set).observe(bar);
  window.addEventListener('resize', set);
}

/*
 * The language key in the header: two languages, so it is a toggle rather than
 * a menu. The choice is kept in the browser and saved to the panel, so a new
 * device gets the language this panel is run in rather than English.
 */
function languageKey() {
  const key = document.getElementById('langToggle');
  if (!key || !window.NEXV_I18N) return;
  key.textContent = window.NEXV_I18N.lang() === 'fa' ? 'FA' : 'EN';
  key.addEventListener('click', () => {
    applyLanguage(window.NEXV_I18N.lang() === 'fa' ? 'en' : 'fa');
  });
}

/**
 * Switching language, everywhere at once.
 *
 * The view is redrawn every time you move between pages, so it used to be the
 * only part that came back translated. The dock, the More sheet and the header
 * are built once at sign-in and then left alone - which is exactly why they
 * stayed in the language you started in. Each of them is dealt with here, and
 * nothing else may call setLang directly.
 */
function applyLanguage(code, quiet) {
  if (!window.NEXV_I18N) return;
  const next = window.NEXV_I18N.setLang(code);
  const key = document.getElementById('langToggle');
  if (key) key.textContent = next === 'fa' ? 'FA' : 'EN';

  translateChrome();
  rebuildDock();
  refreshXrayChip();
  if (state.version) paintUpdateChip(state.version);
  if (!quiet) api.put('/settings', { lang: next }).catch(() => { /* the browser remembers either way */ });
  /* through navigate, not render: the header's page title is written there
     and would otherwise keep the language you just left */
  navigate(state.page);
}

/**
 * The header is written in index.html, so its words never went through el()
 * and never got translated. The English is kept on the node the first time
 * round - translating a translation gives nothing back.
 */
function translateChrome() {
  const bar = document.querySelector('.topbar');
  if (!bar) return;
  for (const attr of TRANSLATED_ATTRS) {
    for (const node of bar.querySelectorAll(`[${attr}]`)) {
      const slot = `t${attr[0].toUpperCase()}${attr.slice(1).replace(/-(\w)/g, (_, c) => c.toUpperCase())}`;
      if (node.dataset[slot] === undefined) node.dataset[slot] = node.getAttribute(attr);
      node.setAttribute(attr, t(node.dataset[slot]));
    }
  }
}

/**
 * Leaving, on purpose.
 *
 * Signing out of a panel you are working in is a small disaster to do by
 * accident - the More sheet is a drag away from it - so it asks first, on both
 * the leader's panel and a reseller's.
 */
function signOut() {
  confirmDialog('Sign out of this panel?', async () => {
    try { await api.post('/logout'); } catch (_) { /* sign out locally anyway */ }
    location.href = `${BASE}login`;
  });
}

async function boot() {
  /* language before anything is drawn, so nothing is drawn twice */
  if (window.NEXV_I18N) {
    window.NEXV_I18N.setLang(window.NEXV_I18N.stored() || document.documentElement.dataset.lang || 'en');
    translateChrome();
  }

  /*
   * Who you are, the settings, the dashboard and the version - one request.
   *
   * These used to be asked for one after another, and the first box on the
   * screen waited on all of them in turn. The answers are parked so the
   * dashboard, the Clients page and the version key read them without asking
   * again, and if /boot is not there - an older server behind a browser that
   * kept this script - the old road is still open underneath.
   */
  try {
    /* the server writes this into the page when it serves it; only a shell
       that arrived without one has to ask */
    const first = window.__NEXV_BOOT__ || await api.get('/boot');
    state.me = first.me || null;
    state.role = (first.me && first.me.role) || 'admin';
    if (first.settings) state.settings = first.settings;
    prime('/me', first.me);
    prime('/settings', first.settings);
    prime('/status', first.status);
    prime('/version', first.version);
    prime('/update/log', first.updateLog);
  } catch (_) {
    try {
      const me = await api.get('/me');
      state.role = me.role || 'admin';
      state.me = me;
    } catch (__) { /* the shell still draws; the API will refuse what it must */ }
    if (state.role !== 'reseller') {
      try { state.settings = await api.get('/settings'); } catch (__) { /* defaults apply */ }
    }
  }
  themeSwitch(document.getElementById('themeToggle'));
  languageKey();
  trackTopbar();

  document.getElementById('logoutBtn').addEventListener('click', signOut);

  window.addEventListener('hashchange', () => {
    const page = location.hash.slice(1);
    if (page && page !== state.page) navigate(page);
  });

  applySkin(store.get('nexv-skin') || 'glass');
  applyGlass(store.get('nexv-glass-level'));
  /* what the WebGL glass of 5.19.20 and 5.20 kept; nothing reads it now */
  try { localStorage.removeItem('nexv-glass'); localStorage.removeItem('nexv-liquid'); } catch (_) { /* private window */ }
  applyTheme(store.get('nexv-theme') || 'dark');
  hydrateIcons();
  buildDock();
  navigate(location.hash.slice(1) || 'dashboard');
  /* an update started before this page existed, or before it was reloaded;
     after the version check, so the key it paints is not painted over */
  checkForUpdate().then(resumeUpdate, resumeUpdate);
  /* Asking is cheap - the server answers from a number it keeps warm itself,
     without touching the network - so ask often enough that a release shows up
     while you are looking at the panel rather than the next time you sign in. */
  setInterval(() => { if (!document.hidden) checkForUpdate(); }, 2 * 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });
  // the bar has just been laid out; park the capsule without a flight
  requestAnimationFrame(() => syncDock(false));
}

try {
  boot().catch((err) => bootFailure(err.message));
} catch (err) {
  // the navigation bar and icons are drawn by boot(); without this the page
  // would sit there as an empty shell with no hint of what happened
  bootFailure(err.message);
  throw err;
}
