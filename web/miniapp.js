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
  var ICONS = {"dashboard": "<path d=\"M3 13h8V3H3v10Zm0 8h8v-6H3v6Zm10 0h8V11h-8v10Zm0-18v6h8V3h-8Z\"/>", "clients": "<path d=\"M16 11a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm-8 1a3 3 0 1 0-3-3 3 3 0 0 0 3 3Zm0 2c-2.7 0-6 1.3-6 3.5V20h8v-2.5c0-1 .5-2 1.4-2.8A11 11 0 0 0 8 14Zm8 0c-3 0-8 1.5-8 4.2V20h16v-1.8C24 15.5 19 14 16 14Z\"/>", "wallet": "<path d=\"M3 6a3 3 0 0 1 3-3h11v2H6a1 1 0 0 0 0 2h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6Zm13 6a2 2 0 1 0 0 4h5v-4h-5Z\"/>"};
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
        if (!r.ok) throw new Error(j.error || tx('انجام نشد', 'It did not work'));
        return j;
      });
    });
  }

  function act(action, extra) {
    if (PREVIEW) return toast(tx('این فقط پیش‌نمایش است', 'This is only a preview'));
    api('do', Object.assign({ action: action }, extra || {})).then(function (out) {
      if (!out.ok) return toast(out.error || tx('انجام نشد', 'It did not work'), true);
      toast(out.gated
        ? tx('اول در کانال عضو شوید؛ توضیح در چت ربات است 👇', 'Join the channel first - the details are in the bot chat 👇')
        : tx('ادامه در چت ربات 👇', 'Carry on in the bot chat 👇'));
      setTimeout(function () { tgEvent('web_app_close'); }, 1000);
    }).catch(function (e) { toast(e.message, true); });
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
          onclick: function () { act('buy', { planId: p.id, renewId: renew ? renew.id : undefined }); }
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
        h('button', { class: 'btn primary', text: tx('دریافت', 'Get it'), onclick: function () { act('trial'); } })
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
        h('button', { class: 'btn', text: tx('انتخاب', 'Choose'), onclick: function () { act('custom', { renewId: renew ? renew.id : undefined }); } })
      ])]));
    }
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

  var TABS = [
    { id: 'home', icon: 'dashboard', fa: 'خانه', en: 'Home' },
    { id: 'subs', icon: 'clients', fa: 'اشتراک‌ها', en: 'Subscriptions' },
    { id: 'shop', icon: 'wallet', fa: 'خرید', en: 'Buy' }
  ];

  /* The same bar as the panel's - the capsule that rides under the current
     item, lifts into a lens on a press and follows a finger - because it is
     the panel's own lens code, served to this page. */
  function buildDock() {
    if (dockHost) dockHost.remove();
    var host = h('div', { class: 'dock no-more' });
    var bar = h('div', { class: 'dock-bar glass' }, [h('span', { class: 'dock-thumb' })]);
    TABS.forEach(function (t) {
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
    if (id !== 'shop' && id !== 'home' && id !== 'subs') return;
    var changed = id !== tab;
    tab = id;
    if (changed) window.scrollTo(0, 0);
    if (lens) lens.select(tab, true);
    draw();
  }

  function draw() {
    root.innerHTML = '';
    var kids = tab === 'shop' ? pageShop() : tab === 'subs' ? pageSubs() : pageHome();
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
