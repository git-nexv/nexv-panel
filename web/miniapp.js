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
    var done = function () { toast('کپی شد ✅'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else fallback();
    function fallback() {
      var ta = h('textarea', { style: 'position:fixed;opacity:0' });
      ta.value = text; document.body.append(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('کپی نشد', true); }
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

  function demo() {
    return {
      brand: M.brand || 'فروشگاه', welcome: 'اشتراک‌های پرسرعت، با پشتیبانی هر روز هفته.', currency: 'تومان',
      user: { name: 'کاربر' },
      trial: { mb: 100, days: 1 },
      configs: [
        { id: 'a', name: 'گوشی-من', plan: 'یک ماهه ۵۰ گیگ', trial: false, used: 19 * 1024 ** 3, quota: 50 * 1024 ** 3, left: '18 روز و 4 ساعت', state: 'on', link: 'https://example.com/sub/demo' },
        { id: 'b', name: 'لپ‌تاپ', plan: 'سه ماهه ۱۰۰ گیگ', trial: false, used: 99 * 1024 ** 3, quota: 100 * 1024 ** 3, left: '2 روز و 9 ساعت', state: 'on', link: 'https://example.com/sub/demo2' },
        { id: 'c', name: 'قدیمی', plan: 'یک ماهه', trial: false, used: 12 * 1024 ** 3, quota: 20 * 1024 ** 3, left: 'منقضی شده', state: 'expired', link: 'https://example.com/sub/demo3' }
      ],
      plans: [
        { id: 'p1', name: 'یک ماهه ۳۰ گیگ', gb: 30, days: 30, price: 120000, was: 0, percent: 0 },
        { id: 'p2', name: 'سه ماهه ۱۰۰ گیگ', gb: 100, days: 90, price: 315000, was: 350000, percent: 10 },
        { id: 'p3', name: 'شش ماهه ۲۰۰ گیگ', gb: 200, days: 180, price: 540000, was: 0, percent: 0 }
      ],
      custom: { per: 4000, minGB: 1 }
    };
  }

  function api(path, body) {
    return fetch('/miniapp/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tg-Init': INIT },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || 'انجام نشد');
        return j;
      });
    });
  }

  function act(action, extra) {
    if (PREVIEW) return toast('این فقط پیش‌نمایش است');
    api('do', Object.assign({ action: action }, extra || {})).then(function (out) {
      if (!out.ok) return toast(out.error || 'انجام نشد', true);
      toast(out.gated ? 'اول در کانال عضو شوید؛ توضیح در چت ربات است 👇' : 'ادامه در چت ربات 👇');
      setTimeout(function () { tgEvent('web_app_close'); }, 1000);
    }).catch(function (e) { toast(e.message, true); });
  }

  /* ---- drawing ---- */
  var STATES = {
    on: ['ok', 'فعال'], off: ['', 'غیرفعال'], expired: ['danger', 'منقضی'], depleted: ['danger', 'حجم تمام شد']
  };

  function configCard(c) {
    var pct = c.quota ? Math.min(100, (c.used / c.quota) * 100) : 0;
    var st = STATES[c.state] || STATES.on;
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
        h('span', {}, ['مصرف ', h('b', { text: bytes(c.used) }), c.quota ? ' از ' + bytes(c.quota) : ' · نامحدود']),
        h('span', {}, ['⏳ ', h('b', { text: c.left })])
      ]),
      h('div', { class: 'mini-actions' }, [
        h('button', { class: 'btn primary', text: 'کپی لینک اشتراک', onclick: function () { copy(c.link); } }),
        h('button', { class: 'btn', text: 'صفحهٔ اشتراک', onclick: function () { openLink(c.link); } }),
        c.trial ? null : h('button', { class: 'btn' + (dead ? ' primary' : ''), text: 'تمدید', onclick: function () { renew = c; tab = 'shop'; draw(); window.scrollTo(0, 0); } })
      ])
    ]);
  }

  function planCard(p) {
    return h('section', { class: 'card' }, [
      h('div', { class: 'mini-name', text: p.name }),
      h('div', { class: 'mini-facts' }, [
        p.gb ? h('span', { class: 'chip', text: p.gb + ' گیگ' }) : h('span', { class: 'chip', text: 'نامحدود' }),
        p.days ? h('span', { class: 'chip', text: p.days + ' روز' }) : null,
        p.percent ? h('span', { class: 'chip warn', text: '🔥 ' + p.percent + '٪ تخفیف' }) : null
      ]),
      h('div', { class: 'mini-row', style: 'margin-top:14px' }, [
        h('div', { class: 'mini-price' }, [
          p.price ? h('b', { text: money(p.price) }) : h('b', { text: 'رایگان' }),
          p.price ? h('span', { class: 'faint', text: data.currency }) : null,
          p.was ? h('s', { text: money(p.was) }) : null
        ]),
        h('button', {
          class: 'btn primary', text: renew ? 'تمدید با این' : 'خرید',
          onclick: function () { act('buy', { planId: p.id, renewId: renew ? renew.id : undefined }); }
        })
      ])
    ]);
  }

  function home() {
    var kids = [];
    kids.push(h('section', { class: 'card mini-hero' }, [
      h('h1', { text: data.brand }),
      h('div', { class: 'hint', text: (data.user && data.user.name ? 'سلام ' + data.user.name + ' 👋' : 'سلام 👋') }),
      data.welcome ? h('div', { class: 'hint', text: data.welcome }) : null
    ]));
    if (data.trial) {
      kids.push(h('section', { class: 'card' }, [h('div', { class: 'mini-row' }, [
        h('div', {}, [h('div', { class: 'mini-name', text: '🎁 کانفیگ تست رایگان' }), h('div', { class: 'faint', text: data.trial.mb + ' مگابایت · ' + data.trial.days + ' روز' })]),
        h('button', { class: 'btn primary', text: 'دریافت', onclick: function () { act('trial'); } })
      ])]));
    }
    kids.push(h('h2', { text: 'اشتراک‌های من' }));
    if (data.configs.length) data.configs.forEach(function (c) { kids.push(configCard(c)); });
    else {
      kids.push(h('section', { class: 'card mini-empty' }, [
        h('div', { text: 'هنوز اشتراکی ندارید.' }),
        data.plans.length ? h('button', { class: 'btn primary', text: 'دیدن اشتراک‌ها', onclick: function () { tab = 'shop'; draw(); } }) : null
      ]));
    }
    return kids;
  }

  function shop() {
    var kids = [];
    if (renew) {
      kids.push(h('section', { class: 'card mini-banner' }, [
        h('div', {}, ['تمدید ', h('b', { text: renew.name }), h('div', { class: 'faint', text: 'یکی از اشتراک‌ها را انتخاب کنید؛ روی همین کانفیگ اعمال می‌شود.' })]),
        h('button', { class: 'btn ghost', text: 'انصراف', onclick: function () { renew = null; draw(); } })
      ]));
    }
    kids.push(h('h2', { text: 'اشتراک‌ها' }));
    if (data.plans.length) data.plans.forEach(function (p) { kids.push(planCard(p)); });
    else kids.push(h('section', { class: 'card mini-empty', text: 'فعلاً اشتراکی برای فروش نیست.' }));
    if (data.custom) {
      kids.push(h('section', { class: 'card' }, [h('div', { class: 'mini-row' }, [
        h('div', {}, [h('div', { class: 'mini-name', text: '🎚 حجم و زمان دلخواه' }), h('div', { class: 'faint', text: 'هر گیگ ' + money(data.custom.per) + ' ' + data.currency })]),
        h('button', { class: 'btn', text: 'انتخاب', onclick: function () { act('custom', { renewId: renew ? renew.id : undefined }); } })
      ])]));
    }
    return kids;
  }

  function nav() {
    function item(id, label) {
      return h('button', { class: tab === id ? 'on' : '', text: label, onclick: function () { if (tab !== id) { tab = id; if (id === 'home') renew = renew; draw(); window.scrollTo(0, 0); } } });
    }
    return h('nav', { class: 'mini-nav' }, [item('home', 'خانه'), item('shop', 'خرید')]);
  }

  function draw() {
    document.querySelectorAll('.mini-nav').forEach(function (n) { n.remove(); });
    root.innerHTML = '';
    (tab === 'shop' ? shop() : home()).forEach(function (n) { root.append(n); });
    document.body.append(nav());
  }

  function note(text, retry) {
    root.innerHTML = '';
    root.append(h('section', { class: 'card mini-note' }, [
      h('div', { text: text }),
      retry ? h('button', { class: 'btn primary', style: 'margin-top:14px', text: 'دوباره', onclick: retry }) : null
    ]));
  }

  function load() {
    root.innerHTML = '';
    root.append(h('div', { class: 'mini-wait' }, [h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' })]));
    api('me').then(function (d) { data = d; draw(); }).catch(function (e) {
      note(e.message || 'باز نشد', IN_TELEGRAM ? load : null);
    });
  }

  /* ---- start ---- */
  paintChrome();
  if (PREVIEW) {
    data = demo();
    draw();
    window.addEventListener('message', function (e) {
      if (e.origin !== location.origin || !e.data || !e.data.mini) return;
      var h2 = document.documentElement;
      if (e.data.skin) h2.dataset.skin = e.data.skin;
      if (e.data.glass) h2.dataset.glass = e.data.glass;
      if (e.data.theme) h2.dataset.theme = e.data.theme === 'auto' ? 'dark' : e.data.theme;
      if (e.data.brand) { data.brand = e.data.brand; draw(); }
    });
  } else if (!M.enable) {
    note('این فروشگاه فعلاً در دسترس نیست.');
  } else if (!IN_TELEGRAM) {
    note('این صفحه را از داخل ربات تلگرام باز کنید.');
  } else {
    load();
  }
})();
