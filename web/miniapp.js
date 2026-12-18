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
  var ICONS = {"dashboard": "<path d=\"M3 13h8V3H3v10Zm0 8h8v-6H3v6Zm10 0h8V11h-8v10Zm0-18v6h8V3h-8Z\"/>", "clients": "<path d=\"M16 11a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm-8 1a3 3 0 1 0-3-3 3 3 0 0 0 3 3Zm0 2c-2.7 0-6 1.3-6 3.5V20h8v-2.5c0-1 .5-2 1.4-2.8A11 11 0 0 0 8 14Zm8 0c-3 0-8 1.5-8 4.2V20h16v-1.8C24 15.5 19 14 16 14Z\"/>", "wallet": "<path d=\"M3 6a3 3 0 0 1 3-3h11v2H6a1 1 0 0 0 0 2h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6Zm13 6a2 2 0 1 0 0 4h5v-4h-5Z\"/>", "admins": "<path d=\"M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm-7 8v-1c0-2.7 4.5-4 7-4s7 1.3 7 4v1H5Zm14.5-9.5 1.2 2.4 2.6.4-1.9 1.8.5 2.6-2.4-1.3-2.4 1.3.5-2.6-1.9-1.8 2.6-.4 1.2-2.4Z\"/>", "copy": "<path d=\"M8 4h10a2 2 0 0 1 2 2v10h-2V6H8V4ZM5 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z\"/>"};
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
    flow = { screen: 'name', kind: kind || 'plan', plan: plan, renew: kind === 'admin' ? null : renew };
    draw(); window.scrollTo(0, 0);
  }

  function createOrder() {
    var f = flow;
    var body = f.kind === 'custom' ? { kind: 'custom', gb: f.gb, months: f.months } : f.kind === 'admin' ? { kind: 'admin', planId: f.plan.id } : { kind: 'plan', planId: f.plan.id };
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
      if (o.gateway) { f.screen = 'gateway'; startPoll(); } else f.screen = method;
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
      ])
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
          class: 'btn primary', text: renew ? tx('تمدید با این', 'Renew with this') : tx('خرید', 'Buy'),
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
        h('button', { class: 'btn', text: tx('خرید', 'Buy'), onclick: function () { go('shop'); } })
      ])]));
    }
    return kids;
  }

  function pageSubs() {
    var kids = [h('h2', { text: tx('اشتراک‌های من', 'My subscriptions') })];
    if (data.configs.length) data.configs.forEach(function (c) { kids.push(configCard(c)); });
    else {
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
  function titleOf(f) { return f.kind === 'custom' ? tx('حجم دلخواه', 'Custom size') : f.plan ? f.plan.name : ''; }
  function sumLine(f) {
    var o = f.order;
    return h('section', { class: 'card' }, [
      h('div', { class: 'mini-row' }, [
        h('div', { class: 'mini-name', text: (o && o.name) || titleOf(f) }),
        o ? h('div', { class: 'mini-price' }, [h('b', { dir: 'ltr', text: money(o.price) }), h('span', { class: 'faint', text: data.currency })]) : null
      ]),
      o && o.method === 'gateway' && o.commission ? h('div', { class: 'faint', style: 'margin-top:8px', text: tx('کارمزد درگاه ', 'Gateway fee ') + o.commission + '٪ · ' + tx('مبلغ قابل پرداخت ', 'To pay ') + money(o.payable) + ' ' + data.currency }) : null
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
        h('div', { class: 'mini-name', text: '🌐 ' + tx('پرداخت آنلاین', 'Online payment') }),
        h('div', { class: 'hint', text: tx('روی «پرداخت» بزنید و در صفحهٔ درگاه پرداخت را انجام دهید. بعد برگردید اینجا؛ خودکار بررسی می‌شود.', 'Tap Pay, pay on the gateway page, then come back here - it is checked by itself.') }),
        h('button', { class: 'btn primary', text: tx('پرداخت', 'Pay') + ' · ' + money(f.order.payable) + ' ' + data.currency, onclick: function () { openLink(f.pay.gateway.url); } }),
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
      h('div', { class: 'mini-name', text: r.panel ? tx('پنل ادمین شما آماده است', 'Your admin panel is ready') : tx('اشتراک شما آماده است', 'Your subscription is ready') })
    ])];
    if (r.config) kids.push(configResult(r.config));
    if (r.panel) {
      kids.push(h('section', { class: 'card mini-stack' }, [
        h('div', { class: 'mini-name', text: r.panel.name }),
        r.panel.balance ? h('div', { class: 'faint', text: tx('اعتبار اولیه ', 'Starting credit ') + money(r.panel.balance) + ' ' + data.currency }) : null,
        copyRow(tx('آدرس پنل', 'Panel address'), r.panel.url),
        h('div', { class: 'mini-actions' }, [h('button', { class: 'btn primary', text: tx('باز کردن پنل', 'Open the panel'), onclick: function () { openLink(r.panel.url); } })]),
        h('div', { class: 'hint', text: tx('اولین نفری که این آدرس را باز کند، نام کاربری و رمز را می‌سازد؛ پس آن را به کسی ندهید.', 'Whoever opens this first makes the username and password - do not share it.') })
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
      case 'method': return screenMethod(f);
      case 'card': return screenReceipt(f, 'card');
      case 'crypto': return screenReceipt(f, 'crypto');
      case 'gateway': return screenGateway(f);
      case 'wait': return screenWait(f);
      case 'done': return screenDone(f);
      case 'trial': return screenTrial(f);
      default: return [];
    }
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
          h('button', { class: 'btn primary', text: tx('خرید', 'Buy'), onclick: function () { startBuy(p, 'admin'); } })
        ])
      ]));
    });
    return kids;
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

  var BASE_TABS = [
    { id: 'home', icon: 'dashboard', fa: 'خانه', en: 'Home' },
    { id: 'subs', icon: 'clients', fa: 'اشتراک‌ها', en: 'Subscriptions' },
    { id: 'shop', icon: 'wallet', fa: 'خرید', en: 'Buy' }
  ];
  /* the admin-panel page is a tab only while the shop sells them */
  function tabs() {
    return data && data.adminPanels ? BASE_TABS.concat([{ id: 'admin', icon: 'admins', fa: 'پنل ادمین', en: 'Admin panel' }]) : BASE_TABS;
  }

  /* The same bar as the panel's - the capsule that rides under the current
     item, lifts into a lens on a press and follows a finger - because it is
     the panel's own lens code, served to this page. */
  function buildDock() {
    if (dockHost) dockHost.remove();
    var host = h('div', { class: 'dock no-more' });
    var bar = h('div', { class: 'dock-bar glass' }, [h('span', { class: 'dock-thumb' })]);
    tabs().forEach(function (t) {
      bar.append(h('button', { class: 'dock-item', type: 'button', 'data-page': t.id, html: svg(t.icon, 22) + '<span>' + tx(t.fa, t.en) + '</span>' }));
    });
    host.append(bar);
    document.body.append(host);
    dockHost = host;
    lens = null;
    if (typeof window.__nexvLens === 'function') {
      lens = window.__nexvLens(bar, '.dock-item', 'x', function (item) { go(item.dataset.page); });
    } else {
      bar.addEventListener('click', function (e) { var it = e.target.closest('.dock-item'); if (it) go(it.dataset.page); });
    }
    requestAnimationFrame(function () { if (lens) lens.select(tab, false); });
  }

  function go(id) {
    if (!tabs().some(function (t) { return t.id === id; })) return;
    leaveFlow();
    var changed = id !== tab;
    tab = id;
    if (changed) window.scrollTo(0, 0);
    if (lens) lens.select(tab, true);
    draw();
  }

  function draw() {
    root.innerHTML = '';
    var kids = flow ? renderFlow() : tab === 'shop' ? pageShop() : tab === 'subs' ? pageSubs() : tab === 'admin' && data.adminPanels ? pageAdmin() : pageHome();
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
