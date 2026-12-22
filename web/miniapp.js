/*
 * The bot's shop, as a page inside Telegram.
 *
 * Who is looking is Telegram's word, not the page's: the launch data it hands
 * over is signed, and every call carries it for the server to check. Nothing
 * is bought here - a tap on "buy" asks the bot to carry on in the chat, with
 * the bot's own payment screens, and the page closes so the buyer lands there.
 *
 * Opened with ?preview=1 (as the panel's Bot page does) it draws made-up
 * configs and plans and never talks to the server, so an admin can see a look
 * before saving it. In that mode the panel can also change the look live by
 * posting {mini:true, skin, theme, glass}.
 */
(function () {
  'use strict';

  var M = window.__MINI__ || {};
  var q = new URLSearchParams(location.search);
  var PREVIEW = q.get('preview') === '1';
  var root = document.getElementById('root');
  var hashParams = new URLSearchParams(location.hash.slice(1));
  var INIT = hashParams.get('tgWebAppData') || (window.Telegram && Telegram.WebApp && Telegram.WebApp.initData) || '';
  var IN_TELEGRAM = !!INIT;

  /* ---- language: Persian, with English one tap away in the header ---- */
  var lang = 'fa';
  try { lang = localStorage.getItem('nexv-mini-lang') === 'en' ? 'en' : 'fa'; } catch (e) { /* private window */ }
  if (PREVIEW && q.get('lang') === 'en') lang = 'en';
  function tx(fa, en) { return lang === 'en' ? en : fa; }
  function applyLang() {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'en' ? 'ltr' : 'rtl';
    document.body.dir = lang === 'en' ? 'ltr' : 'rtl';
  }
  var ICONS = {"dashboard": "<path d=\"M3 13h8V3H3v10Zm0 8h8v-6H3v6Zm10 0h8V11h-8v10Zm0-18v6h8V3h-8Z\"/>", "clients": "<path d=\"M16 11a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm-8 1a3 3 0 1 0-3-3 3 3 0 0 0 3 3Zm0 2c-2.7 0-6 1.3-6 3.5V20h8v-2.5c0-1 .5-2 1.4-2.8A11 11 0 0 0 8 14Zm8 0c-3 0-8 1.5-8 4.2V20h16v-1.8C24 15.5 19 14 16 14Z\"/>", "wallet": "<path d=\"M3 6a3 3 0 0 1 3-3h11v2H6a1 1 0 0 0 0 2h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6Zm13 6a2 2 0 1 0 0 4h5v-4h-5Z\"/>", "admins": "<path d=\"M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm-7 8v-1c0-2.7 4.5-4 7-4s7 1.3 7 4v1H5Zm14.5-9.5 1.2 2.4 2.6.4-1.9 1.8.5 2.6-2.4-1.3-2.4 1.3.5-2.6-1.9-1.8 2.6-.4 1.2-2.4Z\"/>", "copy": "<path d=\"M8 4h10a2 2 0 0 1 2 2v10h-2V6H8V4ZM5 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z\"/>", "more": "<path d=\"M12 8a2 2 0 1 1 2-2 2 2 0 0 1-2 2Zm0 6a2 2 0 1 1 2-2 2 2 0 0 1-2 2Zm0 6a2 2 0 1 1 2-2 2 2 0 0 1-2 2Z\"/>", "sparkle": "<path d=\"M12 2.5 13.6 8 19 9.6 13.6 11.2 12 16.6 10.4 11.2 5 9.6 10.4 8 12 2.5ZM18.5 14l.8 2.7 2.7.8-2.7.8-.8 2.7-.8-2.7-2.7-.8 2.7-.8.8-2.7Z\"/>", "logs": "<path d=\"M4 4h16v2H4V4Zm0 5h16v2H4V9Zm0 5h11v2H4v-2Zm0 5h11v2H4v-2Z\"/>", "bot": "<path d=\"M12 2a1 1 0 0 1 1 1v2h3a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V9a4 4 0 0 1 4-4h3V3a1 1 0 0 1 1-1Zm-2.5 9A1.5 1.5 0 1 0 9.5 14a1.5 1.5 0 0 0 0-3Zm5 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM2 10h1.2v5H2a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Zm19 0a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1.2v-5H21Z\"/>", "power": "<path d=\"M11 3h2v10h-2V3Zm5.4 2.6 1.4-1.4A9 9 0 1 1 6.2 4.2l1.4 1.4a7 7 0 1 0 8.8 0Z\"/>", "edit": "<path d=\"m3 17.2 10.6-10.6 3.8 3.8L6.8 21H3v-3.8ZM20.7 6.3l-1.9 1.9-3.8-3.8 1.9-1.9a1 1 0 0 1 1.4 0l2.4 2.4a1 1 0 0 1 0 1.4Z\"/>", "trash": "<path d=\"M6 7h12l-1 14H7L6 7Zm3-4h6l1 2h4v2H4V5h4l1-2Z\"/>", "refresh": "<path d=\"M12 6V3L8 7l4 4V8a4 4 0 1 1-4 4H6a6 6 0 1 0 6-6Z\"/>"};
  function svg(name, size) {
    return '<svg viewBox="0 0 24 24" width="' + (size || 22) + '" height="' + (size || 22) + '" fill="currentColor" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
  }

  /* ---- the few things Telegram's own script would give, without loading it:
     that file lives on telegram.org, which is not reachable everywhere, and
     the page must open where the bot does. These are its documented events. */
  function tgEvent(name, data) {
    var body = JSON.stringify(data || {});
    try {
      if (window.TelegramWebviewProxy && TelegramWebviewProxy.postEvent) return TelegramWebviewProxy.postEvent(name, body);
      if (window.external && window.external.notify) return window.external.notify(JSON.stringify({ eventType: name, eventData: data || {} }));
      if (window.parent && window.parent !== window) window.parent.postMessage(JSON.stringify({ eventType: name, eventData: data || {} }), '*');
    } catch (e) { /* not inside Telegram */ }
    return null;
  }
  function paintChrome() {
    var bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    if (/^#[0-9a-f]{6}$/i.test(bg)) {
      tgEvent('web_app_set_header_color', { color: bg });
      tgEvent('web_app_set_background_color', { color: bg });
    }
  }
  if (!PREVIEW) { tgEvent('web_app_ready'); tgEvent('web_app_expand'); }

  /* ---- small helpers ---- */
  function h(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'html') n.innerHTML = v;   // only ever fixed strings from this file
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) { if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c))); });
    return n;
  }
  function bytes(n) {
    var u = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0; n = Number(n) || 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i += 1; }
    return (i > 1 ? n.toFixed(n >= 100 ? 0 : 1) : Math.round(n)) + ' ' + u[i];
  }
  function money(n) { return Number(n || 0).toLocaleString('en-US'); }
  var toastNode = null; var toastTimer = 0;
  function toast(text, bad) {
    if (!toastNode) { toastNode = h('div', { class: 'mini-toast', role: 'status' }); document.body.append(toastNode); }
    toastNode.textContent = text;
    toastNode.className = 'mini-toast on' + (bad ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastNode.classList.remove('on'); }, 3200);
  }
  function copy(text) {
    var done = function () { toast(tx('کپی شد ✅', 'Copied ✅')); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else fallback();
    function fallback() {
      var ta = h('textarea', { style: 'position:fixed;opacity:0' });
      ta.value = text; document.body.append(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast(tx('کپی نشد', 'Could not copy'), true); }
      ta.remove();
    }
  }
  function openLink(url) {
    if (IN_TELEGRAM) tgEvent('web_app_open_link', { url: url });
    else window.open(url, '_blank', 'noopener');
  }

  /* ---- the data ---- */
  var data = null;
  var tab = 'home';
  var renew = null;
  var lens = null;
  var dockHost = null;

  function demo() {
    var now = Date.now();
    return {
      brand: M.brand || tx('فروشگاه', 'Shop'),
      welcome: tx('اشتراک‌های پرسرعت، با پشتیبانی هر روز هفته.', 'Fast subscriptions, with support every day.'),
      currency: tx('تومان', 'Toman'),
      user: { name: tx('کاربر', 'Sara') },
      trial: { mb: 100, days: 1 },
      configs: [
        { id: 'a', name: tx('گوشی-من', 'my-phone'), plan: tx('یک ماهه ۵۰ گیگ', '1 month, 50 GB'), trial: false, used: 19 * 1024 ** 3, quota: 50 * 1024 ** 3, expiry: now + 18.2 * 86400000, waiting: 0, state: 'on', link: 'https://example.com/sub/demo' },
        { id: 'b', name: tx('لپ‌تاپ', 'laptop'), plan: tx('سه ماهه ۱۰۰ گیگ', '3 months, 100 GB'), trial: false, used: 99 * 1024 ** 3, quota: 100 * 1024 ** 3, expiry: now + 2.4 * 86400000, waiting: 0, state: 'on', link: 'https://example.com/sub/demo2' },
        { id: 'c', name: tx('قدیمی', 'old'), plan: tx('یک ماهه', '1 month'), trial: false, used: 12 * 1024 ** 3, quota: 20 * 1024 ** 3, expiry: now - 86400000, waiting: 0, state: 'expired', link: 'https://example.com/sub/demo3' }
      ],
      plans: [
        { id: 'p1', name: tx('یک ماهه ۳۰ گیگ', '1 month, 30 GB'), gb: 30, days: 30, price: 120000, was: 0, percent: 0 },
        { id: 'p2', name: tx('سه ماهه ۱۰۰ گیگ', '3 months, 100 GB'), gb: 100, days: 90, price: 315000, was: 350000, percent: 10 },
        { id: 'p3', name: tx('شش ماهه ۲۰۰ گیگ', '6 months, 200 GB'), gb: 200, days: 180, price: 540000, was: 0, percent: 0 }
      ],
      custom: { per: 4000, minGB: 1, maxGB: 0 },
      askName: true,
      reward: { label: tx('🎁 اشتراک رایگان', '🎁 Free subscription'), taken: false },
      support: true,
      screens: [{ key: 'help', title: tx('راهنما', 'Guide'), text: tx('برنامه را نصب کنید و لینک اشتراک را وارد کنید.', 'Install the app and paste your link.'), links: [] }],
      adminPanels: { label: tx('پنل ادمین', 'Admin panel'), text: tx('پنل فروش اختصاصی خودتان را داشته باشید.', 'Run a shop of your own.'), plans: [
        { id: 'a1', name: tx('پنل ادمین پایه', 'Starter admin panel'), price: 500000, balance: 300000, perGB: 3000, unlimited: false },
        { id: 'a2', name: tx('پنل ادمین حرفه‌ای', 'Pro admin panel'), price: 1500000, balance: 1200000, perGB: 2500, unlimited: true }
      ] }
    };
  }

  function api(path, body) {
    return fetch('/miniapp/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tg-Init': INIT },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || tx('انجام نشد', 'It did not work'));
        return j;
      });
    });
  }

  /* ---- buying, start to end, on these pages ---- */
  var flow = null;       // the purchase being made, or null
  var poller = 0;

  function stopPoll() { clearInterval(poller); poller = 0; }
  function leaveFlow() { stopPoll(); flow = null; }
  function busy(btn, on) { if (btn) { btn.disabled = !!on; btn.classList.toggle('loading', !!on); } }
  function call(path, body, btn) {
    if (PREVIEW) { toast(tx('این فقط پیش‌نمایش است', 'This is only a preview')); return Promise.reject(new Error('preview')); }
    busy(btn, true);
    return api(path, body).then(function (o) { busy(btn, false); if (o && o.ok === false) throw new Error(o.error || tx('انجام نشد', 'It did not work')); return o; },
      function (e) { busy(btn, false); throw e; });
  }
  function fail(e) { if (e && e.message !== 'preview') toast(e.message, true); }

  function startBuy(plan, kind) {
    flow = { screen: kind === 'admin' ? 'admin' : 'name', kind: kind || 'plan', plan: plan, renew: kind === 'admin' ? null : renew };
    draw(); window.scrollTo(0, 0);
  }

  function createOrder() {
    var f = flow;
    var body = f.kind === 'custom' ? { kind: 'custom', gb: f.gb, months: f.months }
      : f.kind === 'admin' ? { kind: 'admin', planId: f.plan.id, username: f.user, password: f.pass, gb: f.gb }
      : f.kind === 'charge' ? { kind: 'charge', panelId: f.panel.id, gb: f.gb }
      : { kind: 'plan', planId: f.plan.id };
    if (f.renew) body.renewId = f.renew.id;
    if (f.name) body.name = f.name;
    return call('order', body, f.btn).then(function (o) {
      f.order = o.order;
      if (o.submitted) { f.screen = 'wait'; f.held = true; return draw(); }
      if (o.order.ways.length === 1) return choosePay(o.order.ways[0].id);
      f.screen = 'method'; draw();
    }).catch(fail);
  }

  function choosePay(method) {
    var f = flow;
    return call('pay', { orderId: f.order.id, method: method }, f.btn).then(function (o) {
      f.order = o.order; f.pay = o;
      if (o.chain) { f.screen = 'chain'; startPoll(); } else if (o.gateway) { f.screen = 'gateway'; startPoll(); } else f.screen = method;
      draw(); window.scrollTo(0, 0);
    }).catch(fail);
  }

  function showDone(o) {
    stopPoll();
    flow.screen = 'done'; flow.result = o; draw(); window.scrollTo(0, 0);
  }

  function startPoll() {
    stopPoll();
    var f = flow;
    var look = function () {
      if (flow !== f) return stopPoll();
      api('status', { orderId: f.order.id }).then(function (o) {
        if (flow !== f || !o.order) return;
        f.order = o.order;
        if (o.order.status === 'delivered' || o.order.status === 'done') showDone(o);
        else if (o.order.status === 'rejected' || o.order.status === 'cancelled') { stopPoll(); toast(tx('این سفارش بسته شد', 'This order was closed'), true); leaveFlow(); draw(); }
      }).catch(function () { /* looked again shortly */ });
    };
    poller = setInterval(look, 3500);
  }

  /* a picture, made small enough to send: the phone's own is several
     megabytes and the receipt only has to be readable */
  function shrink(file, done) {
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () {
      var max = 1500; var k = Math.min(1, max / Math.max(img.width, img.height));
      var c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      var q = 0.85; var out = c.toDataURL('image/jpeg', q);
      while (out.length * 0.75 > 2.3 * 1024 * 1024 && q > 0.35) { q -= 0.15; out = c.toDataURL('image/jpeg', q); }
      done(out);
    };
    img.onerror = function () { URL.revokeObjectURL(url); toast(tx('این عکس باز نشد', 'That picture would not open'), true); };
    img.src = url;
  }

  /* how long is left, said in the chosen language */
  function leftText(c) {
    if (c.waiting) return tx(c.waiting + ' روز (از اولین اتصال)', c.waiting + ' days (from first use)');
    if (!c.expiry) return tx('بدون محدودیت زمانی', 'No time limit');
    var ms = c.expiry - Date.now();
    if (ms <= 0) return tx('منقضی شده', 'Expired');
    var d = Math.floor(ms / 86400000);
    var hr = Math.floor((ms % 86400000) / 3600000);
    if (d >= 1) return tx(d + ' روز و ' + hr + ' ساعت', d + ' d ' + hr + ' h');
    var mi = Math.floor((ms % 3600000) / 60000);
    return tx(hr + ' ساعت و ' + mi + ' دقیقه', hr + ' h ' + mi + ' min');
  }

  /* ---- drawing ---- */
  function states() {
    return {
      on: ['ok', tx('فعال', 'Active')], off: ['', tx('غیرفعال', 'Off')],
      expired: ['danger', tx('منقضی', 'Expired')], depleted: ['danger', tx('حجم تمام شد', 'Out of data')]
    };
  }

  /* ---- managing one of their own subscriptions, as the chat's keys do ---- */
  var sure = '';
  function manage(c, op, extra, btn, done) {
    call('config', Object.assign({ id: c.id, op: op }, extra || {}), btn).then(function () {
      return api('me').then(function (d) { data = d; });
    }).then(function () { if (done) done(); draw(); }).catch(fail);
  }
  function manageRow(c) {
    var off = c.state === 'off';
    var ask = sure === c.id;
    return h('div', { class: 'mini-actions mini-manage' }, [
      h('button', { class: 'btn ghost', html: svg('power', 16) + '<span>' + (off ? tx('روشن کردن', 'Turn on') : tx('خاموش کردن', 'Turn off')) + '</span>', onclick: function (e) { manage(c, 'power', null, e.currentTarget); } }),
      h('button', { class: 'btn ghost', html: svg('edit', 16) + '<span>' + tx('نام', 'Rename') + '</span>', onclick: function () {
        var v = prompt(tx('نام تازه', 'New name'), c.name);
        if (v && v.trim()) manage(c, 'rename', { name: v.trim() });
      } }),
      h('button', { class: 'btn ghost', html: svg('refresh', 16) + '<span>' + tx('لینک جدید', 'New link') + '</span>', onclick: function () {
        if (sure !== 'l' + c.id) { sure = 'l' + c.id; toast(tx('لینک قبلی از کار می‌افتد. دوباره بزنید.', 'The old link stops working. Tap again.')); return; }
        sure = ''; manage(c, 'newlink', null, null, function () { toast(tx('لینک تازه ساخته شد', 'New link made')); });
      } }),
      h('button', { class: 'btn ghost danger', html: svg('trash', 16) + '<span>' + (ask ? tx('مطمئنید؟', 'Sure?') : tx('حذف', 'Delete')) + '</span>', onclick: function () {
        if (!ask) { sure = c.id; draw(); return; }
        sure = ''; manage(c, 'delete');
      } })
    ]);
  }

  function configCard(c) {
    var pct = c.quota ? Math.min(100, (c.used / c.quota) * 100) : 0;
    var st = states()[c.state] || states().on;
    var dead = c.state === 'expired' || c.state === 'depleted';
    return h('section', { class: 'card' }, [
      h('div', { class: 'mini-row' }, [
        h('div', {}, [
          h('div', { class: 'mini-name', text: c.name }),
          c.plan ? h('div', { class: 'faint', text: c.plan }) : null
        ]),
        h('span', { class: 'chip ' + st[0], html: '<i></i>' + st[1] })
      ]),
      h('div', { class: 'bar ' + (pct > 90 ? 'danger' : pct > 70 ? 'warn' : '') }, [h('i', { style: 'width:' + Math.max(c.quota ? 2 : 100, pct) + '%' })]),
      h('div', { class: 'mini-figs' }, [
        h('span', {}, [tx('مصرف ', 'Used '), h('b', { dir: 'ltr', text: bytes(c.used) }), c.quota ? tx(' از ', ' of ') : tx(' · نامحدود', ' · unlimited'), c.quota ? h('span', { dir: 'ltr', text: bytes(c.quota) }) : null]),
        h('span', {}, ['⏳ ', h('b', { text: leftText(c) })])
      ]),
      h('div', { class: 'mini-actions' }, [
        h('button', { class: 'btn primary', text: tx('کپی لینک اشتراک', 'Copy subscription link'), onclick: function () { copy(c.link); } }),
        h('button', { class: 'btn', text: tx('صفحهٔ اشتراک', 'Subscription page'), onclick: function () { openLink(c.link); } }),
        c.trial ? null : h('button', { class: 'btn' + (dead ? ' primary' : ''), text: tx('تمدید', 'Renew'), onclick: function () { renew = c; go('shop'); } })
      ]),
      manageRow(c)
    ]);
  }

  function planCard(p) {
    return h('section', { class: 'card' }, [
      h('div', { class: 'mini-name', text: p.name }),
      h('div', { class: 'mini-facts' }, [
        p.gb ? h('span', { class: 'chip', text: p.gb + tx(' گیگ', ' GB') }) : h('span', { class: 'chip', text: tx('نامحدود', 'Unlimited') }),
        p.days ? h('span', { class: 'chip', text: p.days + tx(' روز', ' days') }) : null,
        p.percent ? h('span', { class: 'chip warn', text: '🔥 ' + p.percent + tx('٪ تخفیف', '% off') }) : null
      ]),
      h('div', { class: 'mini-row', style: 'margin-top:14px' }, [
        h('div', { class: 'mini-price' }, [
          p.price ? h('b', { dir: 'ltr', text: money(p.price) }) : h('b', { text: tx('رایگان', 'Free') }),
          p.price ? h('span', { class: 'faint', text: data.currency }) : null,
          p.was ? h('s', { dir: 'ltr', text: money(p.was) }) : null
        ]),
        h('button', {
          class: 'btn mute', text: renew ? tx('تمدید با این', 'Renew with this') : tx('خرید', 'Buy'),
          onclick: function () { startBuy(p, 'plan'); }
        })
      ])
    ]);
  }

  function pageHome() {
    var kids = [];
    kids.push(h('section', { class: 'card mini-hero' }, [
      h('h1', { text: data.brand }),
      h('div', { class: 'hint', text: (data.user && data.user.name ? tx('سلام ', 'Hello ') + data.user.name + ' 👋' : tx('سلام 👋', 'Hello 👋')) }),
      data.welcome ? h('div', { class: 'hint', text: data.welcome }) : null
    ]));
    var live = data.configs.filter(function (c) { return c.state === 'on'; }).length;
    var used = data.configs.reduce(function (a, c) { return a + c.used; }, 0);
    kids.push(h('div', { class: 'mini-stats' }, [
      h('button', { class: 'card stat', onclick: function () { go('subs'); } }, [h('span', { class: 'stat-num', text: String(live) }), h('span', { class: 'stat-label', text: tx('اشتراک فعال', 'Active') })]),
      h('div', { class: 'card stat' }, [h('span', { class: 'stat-num', dir: 'ltr', text: bytes(used) }), h('span', { class: 'stat-label', text: tx('مصرف کل', 'Total used') })])
    ]));
    if (data.trial) {
      kids.push(h('section', { class: 'card' }, [h('div', { class: 'mini-row' }, [
        h('div', {}, [h('div', { class: 'mini-name', text: tx('🎁 کانفیگ تست رایگان', '🎁 Free test config') }), h('div', { class: 'faint', text: data.trial.mb + tx(' مگابایت · ', ' MB · ') + data.trial.days + tx(' روز', ' day(s)') })]),
        h('button', { class: 'btn primary', text: tx('دریافت', 'Get it'), onclick: function () { flow = { screen: 'trial' }; draw(); window.scrollTo(0, 0); } })
      ])]));
    }
    if (data.plans.length) {
      kids.push(h('section', { class: 'card' }, [h('div', { class: 'mini-row' }, [
        h('div', {}, [h('div', { class: 'mini-name', text: tx('خرید یا تمدید', 'Buy or renew') }), h('div', { class: 'faint', text: tx('اشتراک‌ها را ببینید', 'See the plans') })]),
        h('button', { class: 'btn mute', text: tx('خرید', 'Buy'), onclick: function () { go('shop'); } })
      ])]));
    }
    if (data.reward && !data.reward.taken) {
      kids.push(h('section', { class: 'card' }, [h('div', { class: 'mini-row' }, [
        h('div', {}, [h('div', { class: 'mini-name', text: data.reward.label }), h('div', { class: 'faint', text: tx('دوستانتان را دعوت کنید', 'Invite friends') })]),
        h('button', { class: 'btn', text: tx('باز کردن', 'Open'), onclick: function () { go('reward'); } })
      ])]));
    }
    return kids;
  }

  function pageSubs() {
    var kids = [h('h2', { text: tx('اشتراک‌های من', 'My subscriptions') })];
    (data.panels || []).forEach(function (p) { kids.push(panelCard(p)); });
    if (data.configs.length) data.configs.forEach(function (c) { kids.push(configCard(c)); });
    else if (!(data.panels || []).length) {
      kids.push(h('section', { class: 'card mini-empty' }, [
        h('div', { text: tx('هنوز اشتراکی ندارید.', 'You have no subscription yet.') }),
        data.plans.length ? h('button', { class: 'btn primary', text: tx('دیدن اشتراک‌ها', 'See the plans'), onclick: function () { go('shop'); } }) : null
      ]));
    }
    return kids;
  }

  function pageShop() {
    var kids = [];
    if (renew) {
      kids.push(h('section', { class: 'card mini-banner' }, [
        h('div', {}, [tx('تمدید ', 'Renewing '), h('b', { text: renew.name }), h('div', { class: 'faint', text: tx('یکی از اشتراک‌ها را انتخاب کنید؛ روی همین کانفیگ اعمال می‌شود.', 'Pick a plan - it is applied to this config.') })]),
        h('button', { class: 'btn ghost', text: tx('انصراف', 'Cancel'), onclick: function () { renew = null; draw(); } })
      ]));
    }
    kids.push(h('h2', { text: tx('اشتراک‌ها', 'Plans') }));
    if (data.plans.length) data.plans.forEach(function (p) { kids.push(planCard(p)); });
    else kids.push(h('section', { class: 'card mini-empty', text: tx('فعلاً اشتراکی برای فروش نیست.', 'Nothing is for sale right now.') }));
    if (data.custom) {
      kids.push(h('section', { class: 'card' }, [h('div', { class: 'mini-row' }, [
        h('div', {}, [h('div', { class: 'mini-name', text: tx('🎚 حجم و زمان دلخواه', '🎚 Your own size and time') }), h('div', { class: 'faint', text: tx('هر گیگ ', 'Per GB ') + money(data.custom.per) + ' ' + data.currency })]),
        h('button', { class: 'btn', text: tx('انتخاب', 'Choose'), onclick: function () { flow = { screen: 'custom', kind: 'custom', renew: renew }; draw(); window.scrollTo(0, 0); } })
      ])]));
    }
    return kids;
  }


  /* ---- the purchase screens ---- */
  function backTo(label, fn) {
    return h('button', { class: 'btn ghost mini-back', text: '‹ ' + label, onclick: fn });
  }
  function leave() { leaveFlow(); draw(); window.scrollTo(0, 0); }
  function leaveAndCancel() {
    if (flow && flow.order && flow.order.status === 'awaiting' && !PREVIEW) api('cancel', { orderId: flow.order.id }).catch(function () {});
    leave();
  }
  function titleOf(f) { return f.kind === 'charge' ? tx('شارژ پنل', 'Charge the panel') : f.kind === 'custom' ? tx('حجم دلخواه', 'Custom size') : f.plan ? f.plan.name : ''; }
  function sumLine(f) {
    var o = f.order;
    return h('section', { class: 'card' }, [
      h('div', { class: 'mini-row' }, [
        h('div', { class: 'mini-name', text: (o && o.name) || titleOf(f) }),
        o ? h('div', { class: 'mini-price' }, [h('b', { dir: 'ltr', text: money(o.price) }), h('span', { class: 'faint', text: data.currency })]) : null
      ]),
      o && (o.method === 'gateway' || o.method === 'nowpay' || o.method === 'bsc') && o.commission ? h('div', { class: 'faint', style: 'margin-top:8px', text: tx('کارمزد درگاه ', 'Gateway fee ') + o.commission + '٪ · ' + tx('مبلغ قابل پرداخت ', 'To pay ') + money(o.payable) + ' ' + data.currency }) : null
    ]);
  }
  function copyRow(label, value) {
    return h('div', { class: 'mini-copy' }, [
      h('div', {}, [h('div', { class: 'faint', text: label }), h('div', { class: 'mono', dir: 'ltr', text: value })]),
      h('button', { class: 'btn icon ghost', title: tx('کپی', 'Copy'), html: svg('copy', 18), onclick: function () { copy(value); } })
    ]);
  }

  /* what to call it - asked here, on the page, when the shop asks it at all */
  function screenName(f) {
    var needs = f.kind === 'admin' || (data.askName && !f.renew);
    var input = h('input', { type: 'text', maxlength: 32, autocomplete: 'off', placeholder: f.kind === 'admin' ? tx('نام پنل (اختیاری)', 'Panel name (optional)') : tx('مثلاً گوشی علی', 'for example my-phone'), value: f.name || '' });
    input.addEventListener('input', function () { f.name = input.value; });
    var go = h('button', { class: 'btn primary', text: tx('ادامه', 'Continue'), onclick: function () { f.btn = go; createOrder(); } });
    f.btn = go;
    var kids = [backTo(tx('بازگشت', 'Back'), leave), sumLine(f)];
    if (needs) kids.push(h('section', { class: 'card mini-form' }, [h('label', { text: f.kind === 'admin' ? tx('اسم پنل', 'Panel name') : tx('یک نام برای کانفیگ', 'A name for your config') }), input, h('div', { class: 'hint', text: tx('فارسی یا انگلیسی، هرطور دوست دارید.', 'Persian or English, as you like.') })]));
    kids.push(go);
    if (!needs) setTimeout(function () { if (flow === f && f.screen === 'name' && !f.started) { f.started = true; createOrder(); } }, 0);
    return kids;
  }

  /* a volume of your own: type the gigabytes, then pick how long */
  function screenCustom(f) {
    var c = data.custom;
    var input = h('input', { type: 'number', inputmode: 'numeric', min: c.minGB || 1, placeholder: tx('چند گیگابایت؟', 'How many GB?'), value: f.gb || '' });
    var box = h('div', { class: 'mini-stack' });
    var timer = 0;
    var quote = function () {
      var n = Math.floor(Number(input.value));
      f.gb = n; box.innerHTML = '';
      if (!n) return;
      api('quote', { gb: n }).then(function (q) {
        if (flow !== f || Math.floor(Number(input.value)) !== n) return;
        box.innerHTML = '';
        if (q.ok === false) return box.append(h('div', { class: 'hint bad-text', text: q.error }));
        f.terms = q.terms;
        q.terms.forEach(function (t) {
          box.append(h('button', { class: 'card mini-term', onclick: function () { f.months = t.months; f.screen = 'name'; f.started = false; draw(); } }, [
            h('span', { class: 'mini-name', text: t.months === 1 ? tx('۱ ماهه', '1 month') : t.months + tx(' ماهه', ' months') }),
            h('span', { class: 'mini-price' }, [h('b', { dir: 'ltr', text: money(t.price) }), h('span', { class: 'faint', text: data.currency }), t.was ? h('s', { dir: 'ltr', text: money(t.was) }) : null])
          ]));
        });
      }).catch(function () { /* typed again */ });
    };
    input.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(quote, 280); });
    if (f.gb) setTimeout(quote, 0);
    return [backTo(tx('بازگشت', 'Back'), leave),
      h('section', { class: 'card mini-form' }, [
        h('div', { class: 'mini-name', text: tx('🎚 حجم و زمان دلخواه', '🎚 Your own size and time') }),
        h('div', { class: 'faint', text: tx('هر گیگ ', 'Per GB ') + money(c.per) + ' ' + data.currency + (c.minGB ? ' · ' + tx('حداقل ', 'min ') + c.minGB + tx(' گیگ', ' GB') : '') + (c.maxGB ? ' · ' + tx('حداکثر ', 'max ') + c.maxGB : '') }),
        input]),
      box];
  }

  function screenMethod(f) {
    var kids = [backTo(tx('انصراف', 'Cancel'), leaveAndCancel), sumLine(f), h('h2', { text: tx('پرداخت را چطور انجام می‌دهید؟', 'How would you like to pay?') })];
    f.order.ways.forEach(function (w) {
      kids.push(h('button', { class: 'card mini-term', onclick: function () { f.btn = null; choosePay(w.id); } }, [h('span', { class: 'mini-name', text: w.label })]));
    });
    return kids;
  }

  /* card or crypto: where to send it, then the receipt */
  function screenReceipt(f, method) {
    var kids = [backTo(tx('انصراف', 'Cancel'), leaveAndCancel), sumLine(f)];
    var pay = f.pay;
    if (method === 'card') {
      kids.push(h('section', { class: 'card mini-stack' }, [
        h('div', { class: 'mini-name', text: '💳 ' + tx('کارت به کارت', 'Card to card') }),
        copyRow(tx('شماره کارت', 'Card number'), pay.card.number),
        pay.card.holder ? h('div', {}, [h('span', { class: 'faint', text: tx('به نام ', 'Name ') }), h('b', { text: pay.card.holder })]) : null,
        pay.card.note ? h('div', { class: 'hint', text: pay.card.note }) : null
      ]));
    } else {
      kids.push(h('section', { class: 'card mini-stack' }, [h('div', { class: 'mini-name', text: '🪙 ' + tx('ارز دیجیتال', 'Crypto') })].concat(
        pay.crypto.wallets.map(function (w) { return copyRow(w.asset + (w.network ? ' · ' + w.network : ''), w.address); }),
        pay.crypto.note ? [h('div', { class: 'hint', text: pay.crypto.note })] : [])));
    }
    var picked = null;
    var preview = h('img', { class: 'mini-shot', alt: '' });
    preview.hidden = true;
    var file = h('input', { type: 'file', accept: 'image/*', hidden: true });
    var hash = method === 'crypto' ? h('input', { type: 'text', dir: 'ltr', placeholder: tx('یا هش تراکنش', 'or the transaction hash'), autocomplete: 'off' }) : null;
    var send = h('button', { class: 'btn primary', text: tx('ارسال رسید', 'Send the receipt') });
    file.addEventListener('change', function () {
      if (!file.files || !file.files[0]) return;
      shrink(file.files[0], function (dataUrl) { picked = dataUrl; preview.src = dataUrl; preview.hidden = false; });
    });
    send.addEventListener('click', function () {
      var body = { orderId: f.order.id };
      if (picked) body.photo = picked; else if (hash && hash.value.trim()) body.text = hash.value.trim();
      else return toast(method === 'card' ? tx('اول عکس رسید را انتخاب کنید', 'Choose the receipt picture first') : tx('عکس رسید یا هش تراکنش را بدهید', 'Add the receipt picture or the hash'), true);
      call('receipt', body, send).then(function (o) {
        f.order = o.order;
        if (o.config || o.panel) showDone(o); else { f.screen = 'wait'; f.held = true; draw(); window.scrollTo(0, 0); startPoll(); }
      }).catch(fail);
    });
    kids.push(h('section', { class: 'card mini-stack' }, [
      h('div', { class: 'mini-name', text: '📸 ' + tx('رسید پرداخت', 'Payment receipt') }),
      h('div', { class: 'hint', text: tx('بعد از واریز، عکس رسید را اینجا بفرستید تا بررسی شود.', 'After you have paid, send the receipt here to be checked.') }),
      h('button', { class: 'btn', text: tx('انتخاب عکس', 'Choose a picture'), onclick: function () { file.click(); } }),
      file, preview, hash, send
    ]));
    return kids;
  }

  function screenGateway(f) {
    return [backTo(tx('انصراف', 'Cancel'), leaveAndCancel), sumLine(f),
      h('section', { class: 'card mini-stack' }, [
        h('div', { class: 'mini-name', text: f.pay.gateway.label || ('🌐 ' + tx('پرداخت آنلاین', 'Online payment')) }),
        h('div', { class: 'hint', text: f.pay.gateway.usd
          ? tx('روی «پرداخت» بزنید؛ آدرس کیف پول و مبلغ دقیق تتر در صفحهٔ باز شده نشان داده می‌شود. همان مبلغ را روی همان شبکه بفرستید و برگردید اینجا؛ خودکار بررسی می‌شود.', 'Tap Pay; the page shows the wallet address and the exact USDT amount. Send exactly that on that network, then come back here - it is checked by itself.')
          : tx('روی «پرداخت» بزنید و در صفحهٔ درگاه پرداخت را انجام دهید. بعد برگردید اینجا؛ خودکار بررسی می‌شود.', 'Tap Pay, pay on the gateway page, then come back here - it is checked by itself.') }),
        h('button', { class: 'btn primary', text: tx('پرداخت', 'Pay') + ' · ' + (f.pay.gateway.usd ? f.pay.gateway.usd + ' USD' : money(f.order.payable) + ' ' + data.currency), onclick: function () { openLink(f.pay.gateway.url); } }),
        h('button', { class: 'btn', text: tx('پرداخت کردم', 'I have paid'), onclick: function (e) {
          var b2 = e.currentTarget; busy(b2, true);
          api('status', { orderId: f.order.id }).then(function (o) {
            busy(b2, false); if (flow !== f) return;
            f.order = o.order;
            if (o.order.status === 'delivered' || o.order.status === 'done') showDone(o);
            else toast(tx('هنوز پرداختی دیده نشده؛ چند لحظه بعد دوباره امتحان کنید.', 'No payment seen yet - try again in a moment.'));
          }).catch(function (er) { busy(b2, false); fail(er); });
        } }),
        h('div', { class: 'faint', text: tx('در حال بررسی خودکار…', 'Checking by itself…') })
      ])];
  }

  /* USDT BEP20 to the shop's own wallet: the exact amount, the address, and a hash box for when it is not found by itself */
  function screenChain(f) {
    var c = f.pay.chain || f.order.chain || {};
    var left = Math.max(1, Math.round(((c.until || 0) - Date.now()) / 60000));
    var hash = h('input', { type: 'text', dir: 'ltr', placeholder: '0x…', autocomplete: 'off' });
    var send = h('button', { class: 'btn', text: tx('بررسی هش تراکنش', 'Check the transaction hash') });
    send.addEventListener('click', function () {
      var v = hash.value.trim();
      if (!/^0x[0-9a-fA-F]{64}$/.test(v)) return toast(tx('هش تراکنش با 0x شروع می‌شود و ۶۶ کاراکتر است.', 'A transaction hash starts with 0x and is 66 characters long.'), true);
      call('receipt', { orderId: f.order.id, text: v }, send).then(function (o) {
        f.order = o.order;
        if (o.config || o.panel) showDone(o); else toast(tx('ثبت شد؛ در حال تحویل…', 'Recorded; delivering…'));
      }).catch(fail);
    });
    return [backTo(tx('انصراف', 'Cancel'), leaveAndCancel), sumLine(f),
      h('section', { class: 'card mini-stack' }, [
        h('div', { class: 'mini-name', text: f.pay.gateway && f.pay.gateway.label || '💎 USDT BEP20' }),
        copyRow(tx('مبلغ دقیق (USDT)', 'Exact amount (USDT)'), c.amount),
        copyRow(tx('آدرس کیف پول · BEP20 (BSC)', 'Wallet address · BEP20 (BSC)'), c.address),
        h('div', { class: 'hint', text: tx('دقیقاً همین مبلغ را با همهٔ رقم‌های اعشار و فقط روی شبکهٔ BEP20 (BSC) بفرستید؛ پرداخت شما با همین عدد شناخته می‌شود. اگر از صرافی برداشت می‌کنید، کارمزد را جدا حساب کنید.', 'Send exactly this amount, every decimal, on BEP20 (BSC) only - it is how your payment is recognised. Withdrawing from an exchange? Add its fee on top.') }),
        h('div', { class: 'faint', text: tx('رزرو تا ' + left + ' دقیقه · در حال بررسی خودکار…', 'Reserved for ' + left + ' min · checking by itself…') }),
        h('button', { class: 'btn primary', text: tx('پرداخت کردم', 'I have paid'), onclick: function (e) {
          var b2 = e.currentTarget; busy(b2, true);
          api('status', { orderId: f.order.id }).then(function (o) {
            busy(b2, false); if (flow !== f) return;
            f.order = o.order;
            if (o.order.status === 'delivered' || o.order.status === 'done') showDone(o);
            else toast(tx('هنوز واریزی دیده نشده؛ چند ثانیه بعد دوباره بزنید یا هش تراکنش را وارد کنید.', 'Nothing seen yet - try again in a few seconds, or enter the transaction hash.'));
          }).catch(function (er) { busy(b2, false); fail(er); });
        } })
      ]),
      h('section', { class: 'card mini-stack' }, [
        h('div', { class: 'hint', text: tx('خودکار پیدا نشد؟ هش تراکنش (TxID) را اینجا بدهید:', 'Not found by itself? Paste the transaction hash (TxID):') }),
        hash, send
      ])];
  }

  function screenWait(f) {
    return [h('section', { class: 'card mini-note' }, [
      h('div', { class: 'mini-big', text: '✅' }),
      h('div', { class: 'mini-name', text: tx('رسید شما دریافت شد', 'Your receipt was received') }),
      h('div', { class: 'hint', text: f.kind === 'admin' ? tx('بعد از تأیید، آدرس پنل شما همین‌جا نشان داده می‌شود.', 'Once it is approved, your panel address shows here.') : tx('بعد از تأیید، کانفیگ شما همین‌جا نشان داده می‌شود. این صفحه را باز نگه دارید یا بعداً به «اشتراک‌ها» بروید.', 'Once it is approved your config shows here. Keep this open, or find it later under Subscriptions.') }),
      h('button', { class: 'btn', style: 'margin-top:14px', text: tx('بازگشت به خانه', 'Back to Home'), onclick: function () { leave(); if (!PREVIEW) load(); go('home'); } })
    ])];
  }

  function configResult(c) {
    var pct = c.quota ? Math.min(100, (c.used / c.quota) * 100) : 0;
    return h('section', { class: 'card mini-stack' }, [
      h('div', { class: 'mini-name', text: c.name }),
      c.qr ? h('img', { class: 'mini-qr', src: c.qr, alt: 'QR' }) : null,
      h('div', { class: 'bar' }, [h('i', { style: 'width:' + Math.max(c.quota ? 2 : 100, pct) + '%' })]),
      h('div', { class: 'mini-figs' }, [h('span', {}, [c.quota ? [tx('حجم ', 'Data '), h('b', { dir: 'ltr', text: bytes(c.quota) })] : tx('نامحدود', 'Unlimited')].flat()), h('span', {}, ['⏳ ', h('b', { text: leftText(c) })])]),
      h('div', { class: 'mini-actions' }, [
        h('button', { class: 'btn primary', text: tx('کپی لینک اشتراک', 'Copy subscription link'), onclick: function () { copy(c.link); } }),
        h('button', { class: 'btn', text: tx('صفحهٔ اشتراک', 'Subscription page'), onclick: function () { openLink(c.link); } })
      ]),
      h('div', { class: 'hint', text: tx('این لینک را در برنامه‌تان به‌عنوان Subscription اضافه کنید.', 'Add this link to your app as a Subscription.') })
    ]);
  }

  function screenDone(f) {
    var r = f.result || {};
    var kids = [h('section', { class: 'card mini-note' }, [
      h('div', { class: 'mini-big', text: '🎉' }),
      h('div', { class: 'mini-name', text: r.topup ? tx('پنل شارژ شد', 'Your panel was charged') : r.panel ? tx('پنل ادمین شما آماده است', 'Your admin panel is ready') : tx('اشتراک شما آماده است', 'Your subscription is ready') })
    ])];
    if (r.config) kids.push(configResult(r.config));
    if (r.panel) {
      kids.push(h('section', { class: 'card mini-stack' }, [
        h('div', { class: 'mini-name', text: r.panel.name }),
        r.topup ? h('div', { class: 'faint', text: '+' + r.topup + ' GB' }) : null,
        r.panel.username ? h('div', {}, [h('span', { class: 'faint', text: tx('نام کاربری ', 'Username ') }), h('b', { dir: 'ltr', text: r.panel.username })]) : null,
        r.panel.balance ? h('div', { class: 'faint', text: tx('اعتبار ', 'Credit ') + money(r.panel.balance) + ' ' + data.currency }) : null,
        copyRow(tx('آدرس پنل', 'Panel address'), r.panel.url),
        h('div', { class: 'mini-actions' }, [h('button', { class: 'btn primary', text: tx('باز کردن پنل', 'Open the panel'), onclick: function () { openLink(r.panel.url); } })]),
        r.panel.username ? h('div', { class: 'hint', text: tx('با نام کاربری و رمزی که دادید وارد شوید. از «اشتراک‌ها» می‌توانید مدیریتشان کنید.', 'Sign in with the username and password you gave. Manage them under Subscriptions.') }) : h('div', { class: 'hint', text: tx('اولین نفری که این آدرس را باز کند، نام کاربری و رمز را می‌سازد؛ پس آن را به کسی ندهید.', 'Whoever opens this first makes the username and password - do not share it.') })
      ]));
    }
    kids.push(h('button', { class: 'btn', text: tx('بازگشت به خانه', 'Back to Home'), onclick: function () { leave(); if (!PREVIEW) load(); go('home'); } }));
    return kids;
  }

  function screenTrial(f) {
    var t = data.trial || { mb: 100, days: 1 };
    var input = h('input', { type: 'text', maxlength: 32, autocomplete: 'off', placeholder: tx('یک نام (اختیاری)', 'A name (optional)') });
    input.addEventListener('input', function () { f.name = input.value; });
    var go2 = h('button', { class: 'btn primary', text: tx('دریافت کانفیگ تست', 'Get the test config') });
    go2.addEventListener('click', function () {
      call('trial', { name: f.name || '' }, go2).then(function (o) { flow.screen = 'done'; flow.result = o; draw(); window.scrollTo(0, 0); }).catch(fail);
    });
    return [backTo(tx('بازگشت', 'Back'), leave), h('section', { class: 'card mini-form' }, [
      h('div', { class: 'mini-name', text: tx('🎁 کانفیگ تست رایگان', '🎁 Free test config') }),
      h('div', { class: 'faint', text: t.mb + tx(' مگابایت · ', ' MB · ') + t.days + tx(' روز', ' day(s)') }),
      data.askName ? input : null, go2])];
  }

  function renderFlow() {
    var f = flow;
    switch (f.screen) {
      case 'custom': return screenCustom(f);
      case 'name': return screenName(f);
      case 'admin': return screenAdmin(f);
      case 'method': return screenMethod(f);
      case 'card': return screenReceipt(f, 'card');
      case 'crypto': return screenReceipt(f, 'crypto');
      case 'gateway': return screenGateway(f);
      case 'chain': return screenChain(f);
      case 'wait': return screenWait(f);
      case 'done': return screenDone(f);
      case 'trial': return screenTrial(f);
      default: return [];
    }
  }

  /* buying an admin panel (account name, password, and GB when the plan is manual) or charging one */
  function screenAdmin(f) {
    var charge = f.kind === 'charge';
    var a = data.adminPanels || {};
    var plan = f.plan || {};
    var manual = charge || plan.manual;
    var per = charge ? f.panel.charge.perGB : plan.gbPrice;
    var lim = charge ? f.panel.charge : { min: plan.minGB || 1, max: plan.maxGB || 0 };
    var gb = h('input', { type: 'number', inputmode: 'numeric', min: lim.min, placeholder: tx('چند گیگابایت؟', 'How many GB?'), value: f.gb || '' });
    var total = h('div', { class: 'mini-price' });
    var upd = function () {
      f.gb = Math.floor(Number(gb.value)) || 0;
      total.innerHTML = '';
      if (f.gb) { total.append(h('b', { dir: 'ltr', text: money(f.gb * per) }), h('span', { class: 'faint', text: ' ' + data.currency })); }
    };
    gb.addEventListener('input', upd);
    var user = h('input', { type: 'text', dir: 'ltr', maxlength: 32, autocomplete: 'off', autocapitalize: 'none', placeholder: tx('نام کاربری', 'Username'), value: f.user || '' });
    var pass = h('input', { type: 'password', dir: 'ltr', maxlength: 128, autocomplete: 'new-password', placeholder: tx('رمز (دست‌کم ۸ نویسه)', 'Password (8+ characters)'), value: f.pass || '' });
    user.addEventListener('input', function () { f.user = user.value.trim(); });
    pass.addEventListener('input', function () { f.pass = pass.value; });
    var go = h('button', { class: 'btn primary', text: tx('ادامه', 'Continue') });
    go.addEventListener('click', function () {
      upd();
      if (manual && (!f.gb || f.gb < lim.min || (lim.max && f.gb > lim.max))) return toast(tx('مقدار گیگ درست نیست', 'Check the GB amount'), true);
      if (!charge && !/^[A-Za-z0-9_.-]{3,32}$/.test(f.user || '')) return toast(tx('نام کاربری: ۳ تا ۳۲ حرف انگلیسی، عدد یا . _ -', 'Username: 3-32 letters, digits or . _ -'), true);
      if (!charge && (f.pass || '').length < 8) return toast(tx('رمز دست‌کم ۸ نویسه باشد', 'The password needs 8+ characters'), true);
      f.btn = go; createOrder();
    });
    var kids = [backTo(tx('بازگشت', 'Back'), leave), h('section', { class: 'card' }, [h('div', { class: 'mini-row' }, [
      h('div', { class: 'mini-name', text: charge ? tx('شارژ ', 'Charge ') + f.panel.name : plan.name }),
      manual ? total : (plan.price ? h('div', { class: 'mini-price' }, [h('b', { dir: 'ltr', text: money(plan.price) }), h('span', { class: 'faint', text: ' ' + data.currency })]) : null)
    ])])];
    if (manual) {
      kids.push(h('section', { class: 'card mini-form' }, [
        h('label', { text: tx('حجم (گیگابایت)', 'Amount (GB)') }), gb,
        h('div', { class: 'hint', text: tx('هر گیگ ', 'Per GB ') + money(per) + ' ' + data.currency + (lim.max ? ' · ' + tx('تا ', 'up to ') + lim.max : '') })
      ]));
      upd();
    }
    if (!charge) {
      kids.push(h('section', { class: 'card mini-form' }, [
        h('label', { text: tx('نام کاربری و رمز پنل', 'Panel username and password') }), user, pass,
        h('div', { class: 'hint', text: tx('با همین‌ها وارد پنل می‌شوید؛ بعداً از «اشتراک‌ها» می‌توانید عوضشان کنید.', 'You sign in with these; change them later under Subscriptions.') })
      ]));
    }
    kids.push(go);
    return kids;
  }

  /* ---- an owned admin panel: details, change the account, charge ---- */
  var panelOpen = '';
  function panelCard(p) {
    var open = panelOpen === p.id;
    var kids = [
      h('div', { class: 'mini-row' }, [
        h('div', {}, [h('div', { class: 'mini-name', text: '🧑\u200d💼 ' + p.name }), h('div', { class: 'faint', text: tx('اعتبار ', 'Credit ') + (p.unlimited ? tx('نامحدود', 'Unlimited') : money(p.balance) + ' ' + data.currency) })]),
        h('button', { class: 'btn ghost', text: open ? tx('بستن', 'Close') : tx('مدیریت', 'Manage'), onclick: function () { panelOpen = open ? '' : p.id; draw(); } })
      ]),
      copyRow(tx('آدرس پنل', 'Panel address'), p.url),
      p.username ? h('div', {}, [h('span', { class: 'faint', text: tx('نام کاربری ', 'Username ') }), h('b', { dir: 'ltr', text: p.username })]) : null,
      h('div', { class: 'mini-actions' }, [
        h('button', { class: 'btn primary', text: tx('باز کردن پنل', 'Open the panel'), onclick: function () { openLink(p.url); } }),
        p.charge ? h('button', { class: 'btn', text: tx('درخواست شارژ', 'Charge'), onclick: function () { flow = { screen: 'admin', kind: 'charge', panel: p }; draw(); window.scrollTo(0, 0); } }) : null
      ])
    ];
    if (open) {
      var user = h('input', { type: 'text', dir: 'ltr', maxlength: 32, autocomplete: 'off', autocapitalize: 'none', placeholder: tx('نام کاربری تازه', 'New username'), value: p.username || '' });
      var pass = h('input', { type: 'password', dir: 'ltr', maxlength: 128, autocomplete: 'new-password', placeholder: tx('رمز تازه (خالی = بدون تغییر)', 'New password (empty = keep)') });
      var save = h('button', { class: 'btn primary', text: tx('ذخیره', 'Save') });
      save.addEventListener('click', function () {
        var body = { id: p.id };
        if (user.value.trim() && user.value.trim() !== p.username) body.username = user.value.trim();
        if (pass.value) body.password = pass.value;
        if (!body.username && !body.password) return toast(tx('چیزی عوض نشده', 'Nothing changed'));
        call('panel', body, save).then(function () { toast(tx('ذخیره شد', 'Saved')); panelOpen = ''; return api('me').then(function (d) { data = d; draw(); }); }).catch(fail);
      });
      kids.push(h('div', { class: 'mini-form mini-fold' }, [user, pass, h('div', { class: 'hint', text: tx('با عوض شدن رمز، نشست‌های باز پنل بسته می‌شوند.', 'Changing the password signs the panel out everywhere.') }), save]));
    }
    return h('section', { class: 'card mini-stack' }, kids);
  }

  /* ---- the admin-panel page ---- */
  function pageAdmin() {
    var a = data.adminPanels;
    var kids = [h('section', { class: 'card mini-hero' }, [h('h1', { text: a.label || tx('پنل ادمین', 'Admin panel') }), a.text ? h('div', { class: 'hint', text: a.text }) : null])];
    a.plans.forEach(function (p) {
      kids.push(h('section', { class: 'card' }, [
        h('div', { class: 'mini-name', text: p.name }),
        h('div', { class: 'mini-facts' }, [
          p.balance ? h('span', { class: 'chip', text: tx('اعتبار ', 'Credit ') + money(p.balance) }) : null,
          p.perGB ? h('span', { class: 'chip', text: tx('هر گیگ ', 'Per GB ') + money(p.perGB) }) : null,
          p.unlimited ? h('span', { class: 'chip ok', text: tx('حجم نامحدود', 'Unlimited clients') }) : null
        ]),
        h('div', { class: 'mini-row', style: 'margin-top:14px' }, [
          h('div', { class: 'mini-price' }, [p.price ? h('b', { dir: 'ltr', text: money(p.price) }) : h('b', { text: tx('رایگان', 'Free') }), p.price ? h('span', { class: 'faint', text: data.currency }) : null]),
          h('button', { class: 'btn mute', text: tx('خرید', 'Buy'), onclick: function () { startBuy(p, 'admin'); } })
        ])
      ]));
    });
    return kids;
  }

  /* ---- the rest of what the bot does ---- */
  var rewardInfo = null;
  var guideKey = '';
  function pageReward() {
    var box = h('section', { class: 'card mini-stack' }, [h('div', { class: 'skeleton', style: 'height:90px' })]);
    var fill = function (o) {
      box.innerHTML = '';
      var kids = [h('div', { class: 'mini-name', text: o.label }), h('div', { class: 'hint', text: o.text || '' })];
      if (o.taken) kids.push(h('div', { class: 'chip ok', html: '<i></i>' + tx('جایزه‌تان را گرفته‌اید', 'You have your reward') }));
      else {
        kids.push(h('div', { class: 'mini-figs' }, [h('span', {}, [tx('دعوت‌شده ', 'Invited '), h('b', { text: o.credited + ' / ' + o.need })]), h('span', {}, [tx('مانده ', 'Left '), h('b', { text: String(o.left) })])]));
        kids.push(h('div', { class: 'bar' }, [h('i', { style: 'width:' + Math.max(2, Math.min(100, o.need ? o.credited * 100 / o.need : 0)) + '%' })]));
        if (o.link) { kids.push(copyRow(tx('لینک شما', 'Your link'), o.link)); kids.push(h('button', { class: 'btn', text: tx('فرستادن برای دوستان', 'Share with friends'), onclick: function () { openLink(o.share); } })); }
        kids.push(h('button', { class: 'btn primary', text: tx('بررسی وضعیت', 'Check progress'), onclick: function (e) {
          call('claim', {}, e.currentTarget).then(function (r) {
            if (r.granted) { toast(tx('جایزه ساخته شد 🎁', 'Reward made 🎁')); return api('me').then(function (d) { data = d; go('subs'); }); }
            rewardInfo = r; fill(r);
          }).catch(fail);
        } }));
      }
      kids.forEach(function (k) { if (k) box.append(k); });
    };
    if (PREVIEW) fill({ label: data.reward.label, text: tx('با دعوت دوستانتان اشتراک رایگان بگیرید.', 'Invite friends, get a free plan.'), credited: 1, need: 3, left: 2, link: 'https://t.me/bot?start=ref_x', share: '' });
    else api('reward').then(function (o) { if (tab === 'reward') fill(o); }).catch(function (e) { box.innerHTML = ''; box.append(h('div', { class: 'faint', text: e.message })); });
    return [h('h2', { text: data.reward.label }), box];
  }

  function pageGuide() {
    var list = data.screens || [];
    var sc = list.find(function (x) { return x.key === guideKey; }) || list.find(function (x) { return x.key === 'help'; }) || list[0];
    if (!sc) return [h('section', { class: 'card mini-empty', text: tx('راهنمایی ثبت نشده.', 'No guide yet.') })];
    var kids = [h('h2', { text: sc.title })];
    if (sc.key !== 'help' && list.some(function (x) { return x.key === 'help'; })) kids.push(h('button', { class: 'btn ghost mini-back', text: '‹ ' + tx('راهنما', 'Guide'), onclick: function () { guideKey = 'help'; draw(); window.scrollTo(0, 0); } }));
    kids.push(h('section', { class: 'card mini-text', text: sc.text }));
    sc.links.forEach(function (l) {
      if (list.some(function (x) { return x.key === l.to; })) kids.push(h('button', { class: 'card mini-term', onclick: function () { guideKey = l.to; draw(); window.scrollTo(0, 0); } }, [h('span', { class: 'mini-name', text: l.label })]));
    });
    return kids;
  }

  function pageSupport() {
    var box = h('textarea', { rows: 6, maxlength: 2000, placeholder: tx('پیامتان را بنویسید…', 'Write your message…') });
    var send = h('button', { class: 'btn primary', text: tx('ارسال', 'Send') });
    send.addEventListener('click', function () {
      if (!box.value.trim()) return toast(tx('پیامتان را بنویسید', 'Write a message first'), true);
      call('support', { text: box.value }, send).then(function () { box.value = ''; toast(tx('پیام شما فرستاده شد ✅', 'Message sent ✅')); }).catch(fail);
    });
    return [h('h2', { text: tx('پشتیبانی', 'Support') }), h('section', { class: 'card mini-form' }, [h('div', { class: 'hint', text: tx('پیام شما به پشتیبانی می‌رسد و پاسخ در ربات می‌آید.', 'It goes to support; the answer comes in the bot chat.') }), box, send])];
  }

  /* ---- the header and the bar: the panel's own ---- */
  function drawBar() {
    var bar = document.getElementById('bar');
    var name = (data && data.brand) || M.brand || '';
    bar.innerHTML = '';
    bar.append(
      h('div', { class: 'brand-mark sm', text: (name || 'N').trim().charAt(0).toUpperCase() }),
      h('h1', { text: name }),
      h('div', { class: 'spacer' }),
      data && data.user && data.user.name ? h('span', { class: 'chip', html: '<i></i>' }, [h('span', { text: data.user.name })]) : null,
      h('button', {
        class: 'lang-key', type: 'button', title: tx('زبان', 'Language'), text: lang === 'fa' ? 'EN' : 'FA',
        onclick: function () {
          lang = lang === 'fa' ? 'en' : 'fa';
          try { localStorage.setItem('nexv-mini-lang', lang); } catch (e) { /* private window */ }
          applyLang(); drawBar(); buildDock(); draw();
        }
      })
    );
  }

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }

  /* a label without its emoji: pictographs, flags, keycaps and the joiners between them */
  function noEmoji(text) {
    return String(text || '')
      .replace(/[\u{1F1E6}-\u{1F1FF}]|\p{Extended_Pictographic}|[\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]|[\u{1F3FB}-\u{1F3FF}]/gu, '')
      .replace(/\s+/g, ' ').trim() || String(text || '').trim();
  }

  var BASE_TABS = [
    { id: 'home', icon: 'dashboard', fa: 'خانه', en: 'Home' },
    { id: 'subs', icon: 'clients', fa: 'اشتراک‌ها', en: 'Sub' },
    { id: 'shop', icon: 'wallet', fa: 'خرید', en: 'Buy' }
  ];
  function tabs() { return BASE_TABS; }
  /* everything else the bot does lives behind the three dots */
  function extras() {
    var out = [];
    if (data && data.adminPanels) out.push({ id: 'admin', icon: 'admins', fa: data.adminPanels.label || 'پنل ادمین', en: data.adminPanels.label || 'Admin panel' });
    if (data && data.reward && !data.reward.taken) out.push({ id: 'reward', icon: 'sparkle', fa: data.reward.label, en: data.reward.label });
    if (data && data.screens && data.screens.length) out.push({ id: 'guide', icon: 'logs', fa: 'راهنما', en: 'Guide' });
    if (data && data.support) out.push({ id: 'support', icon: 'bot', fa: 'پشتیبانی', en: 'Support' });
    return out;
  }
  function known(id) { return tabs().concat(extras()).some(function (t) { return t.id === id; }); }

  var moreSheet = null, moreLens = null, moreBtn = null, moreOpen = false;
  function closeMore() {
    if (!moreOpen) return;
    moreOpen = false;
    if (moreSheet) moreSheet.classList.remove('open');
    if (moreBtn) moreBtn.classList.remove('open', 'active');
  }
  function openMore() {
    moreOpen = true;
    var r = moreBtn.getBoundingClientRect();
    if (r.left + r.width / 2 < window.innerWidth / 2) { moreSheet.style.left = Math.round(r.left) + 'px'; moreSheet.style.right = 'auto'; }
    else { moreSheet.style.right = Math.round(window.innerWidth - r.right) + 'px'; moreSheet.style.left = 'auto'; }
    moreSheet.classList.add('open');
    moreBtn.classList.add('open', 'active');
    requestAnimationFrame(function () { if (moreLens) moreLens.select(tab, false); });
  }

  /* The same bar as the panel's - the capsule that rides under the current
     item, lifts into a lens on a press and follows a finger - because it is
     the panel's own lens code, served to this page. The three dots open the
     panel's own More sheet. */
  function buildDock() {
    if (dockHost) dockHost.remove();
    if (moreSheet) moreSheet.remove();
    moreOpen = false;
    var more = extras();
    var host = h('div', { class: 'dock' + (more.length ? '' : ' no-more') });
    var bar = h('div', { class: 'dock-bar glass' }, [h('span', { class: 'dock-thumb' })]);
    tabs().forEach(function (t) {
      bar.append(h('button', { class: 'dock-item', type: 'button', 'data-page': t.id, html: svg(t.icon, 22) + '<span>' + tx(t.fa, t.en) + '</span>' }));
    });
    host.append(bar);
    moreSheet = null; moreLens = null; moreBtn = null;
    if (more.length) {
      moreBtn = h('button', { class: 'dock-solo glass', type: 'button', title: tx('بیشتر', 'More'), html: svg('more', 22) });
      moreSheet = h('div', { class: 'dock-more glass' }, [h('span', { class: 'dock-thumb' })]);
      more.forEach(function (t) {
        // the row already has its icon; an emoji from the bot's label beside it knocks the rows out of line
        moreSheet.append(h('button', { class: 'dock-row', type: 'button', 'data-page': t.id, html: svg(t.icon, 20) + '<span>' + esc(noEmoji(tx(t.fa, t.en))) + '</span>' }));
      });
      host.append(moreBtn);
      moreBtn.addEventListener('click', function (e) { e.stopPropagation(); if (moreOpen) closeMore(); else openMore(); });
    }
    document.body.append(host);
    if (moreSheet) document.body.append(moreSheet);
    dockHost = host;
    lens = null;
    if (typeof window.__nexvLens === 'function') {
      lens = window.__nexvLens(bar, '.dock-item', 'x', function (item) { closeMore(); go(item.dataset.page); });
      if (moreSheet) moreLens = window.__nexvLens(moreSheet, '.dock-row', 'y', function (row) { closeMore(); go(row.dataset.page); });
    } else {
      bar.addEventListener('click', function (e) { var it = e.target.closest('.dock-item'); if (it) { closeMore(); go(it.dataset.page); } });
      if (moreSheet) moreSheet.addEventListener('click', function (e) { var it = e.target.closest('.dock-row'); if (it) { closeMore(); go(it.dataset.page); } });
    }
    requestAnimationFrame(function () { if (lens) lens.select(tab, false); if (moreLens) moreLens.select(tab, false); });
  }
  document.addEventListener('click', function (e) {
    if (moreOpen && !e.target.closest('.dock-more') && !e.target.closest('.dock-solo')) closeMore();
  });

  function go(id) {
    if (!known(id)) return;
    leaveFlow();
    var changed = id !== tab;
    tab = id;
    if (changed) window.scrollTo(0, 0);
    if (lens) lens.select(tab, true);
    if (moreLens) moreLens.select(tab, true);
    if (moreBtn) moreBtn.classList.toggle('active', moreOpen || !BASE_TABS.some(function (t) { return t.id === tab; }));
    draw();
  }

  function draw() {
    root.innerHTML = '';
    var kids = flow ? renderFlow() : tab === 'shop' ? pageShop() : tab === 'subs' ? pageSubs() : tab === 'admin' && data.adminPanels ? pageAdmin() : tab === 'reward' && data.reward ? pageReward() : tab === 'guide' ? pageGuide() : tab === 'support' ? pageSupport() : pageHome();
    kids.forEach(function (n) { root.append(n); });
  }

  function note(text, retry) {
    root.innerHTML = '';
    root.append(h('section', { class: 'card mini-note' }, [
      h('div', { text: text }),
      retry ? h('button', { class: 'btn primary', style: 'margin-top:14px', text: tx('دوباره', 'Try again'), onclick: retry }) : null
    ]));
  }

  function ready() { drawBar(); buildDock(); draw(); }

  function load() {
    root.innerHTML = '';
    root.append(h('div', { class: 'mini-wait' }, [h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })]));
    api('me').then(function (d) { data = d; ready(); }).catch(function (e) {
      drawBar();
      note(e.message || tx('باز نشد', 'Could not open'), IN_TELEGRAM ? load : null);
    });
  }

  /* the bar's capsule has to be re-seated once fonts and layout have settled */
  window.addEventListener('resize', function () { if (lens) lens.select(tab, false); });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { if (lens) lens.select(tab, false); });

  /* ---- start ---- */
  applyLang();
  paintChrome();
  if (PREVIEW) {
    data = demo();
    ready();
    window.addEventListener('message', function (e) {
      if (e.origin !== location.origin || !e.data || !e.data.mini) return;
      var h2 = document.documentElement;
      if (e.data.skin) h2.dataset.skin = e.data.skin;
      if (e.data.glass) h2.dataset.glass = e.data.glass;
      if (e.data.theme) h2.dataset.theme = e.data.theme === 'auto' ? 'dark' : e.data.theme;
      if (e.data.brand) { data.brand = e.data.brand; drawBar(); }
    });
  } else if (!M.enable) {
    drawBar();
    note(tx('این فروشگاه فعلاً در دسترس نیست.', 'This shop is not available right now.'));
  } else if (!IN_TELEGRAM) {
    drawBar();
    note(tx('این صفحه را از داخل ربات تلگرام باز کنید.', 'Open this page from inside the Telegram bot.'));
  } else {
    load();
  }
})();
