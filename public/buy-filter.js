/* Umami data-before-send filter (2026-12-01): drops automated browsers and repeat buy clicks.
   Per session (30 min idle reset): one buy-intent event per product, at most 3; a 4th click sends one "buy-flood" marker.
   2026-12-13: every event also carries asset, channel and market in payload.data. channel is fixed on the
   landing page view (utm_source, else referrer host, else 'direct') and kept in sessionStorage for the visit.
   Query strings and 0x addresses are removed from url, referrer and title before anything is sent. */
(function () {
  var ASSET = 'x402-classifier';
  var BUY = /^(gumroad-click|tt-pro-click|pwyw-starter-click|starter-click|post-action-buy|mossdial-tip-click|usdc-buy-click)$/;
  var KEY = 'buy-filter', IDLE = 18e5, memory = null, product = '', productAt = 0;
  var ADDR = /0x[0-9a-fA-F]{40}/g;

  function token(v) {
    v = String(v || '').toLowerCase().replace(/^www\./, '').replace(/[^a-z0-9._-]/g, '').slice(0, 40);
    return /0x[0-9a-f]{6,}/.test(v) ? 'other' : v;
  }
  var CHANNEL = (function () {
    var c = '';
    try { c = sessionStorage.getItem('umami-channel') || ''; } catch (e) {}
    if (c) return c;
    try { c = token(new URLSearchParams(location.search).get('utm_source')); } catch (e) {}
    if (!c) {
      try {
        var h = document.referrer ? new URL(document.referrer).hostname : '';
        if (h && h !== location.hostname) c = token(h);
      } catch (e) {}
    }
    c = c || 'direct';
    try { sessionStorage.setItem('umami-channel', c); } catch (e) {}
    return c;
  })();
  var MARKET = (String(navigator.language || '').slice(0, 2).toLowerCase().match(/^[a-z]{2}$/) || ['xx'])[0];

  function bare(u) {
    if (!u) return u;
    var s = String(u).split('#')[0].split('?')[0];
    return /^\/seller\//.test(s.replace(/^https?:\/\/[^/]+/, '')) ? s : s.replace(ADDR, '0x');
  }
  function tag(p) {
    if (!p) return p;
    var out = {}, k;
    for (k in p) out[k] = p[k];
    if (out.url) out.url = bare(out.url);
    if (out.referrer) out.referrer = String(bare(out.referrer)).replace(ADDR, '0x');
    if (out.title) out.title = String(out.title).replace(ADDR, '0x');
    var d = {};
    for (k in out.data || {}) d[k] = out.data[k];
    d.asset = ASSET;
    d.channel = CHANNEL;
    d.market = MARKET;
    out.data = d;
    return out;
  }

  function automated() {
    return navigator.webdriver === true || /headless|phantomjs|puppeteer|playwright|selenium|bot\b|crawl|spider/i.test(navigator.userAgent);
  }
  // Our own checks (?src=internal, then the session cookie) send nothing.
  function internal() {
    return /(^|;\s*)ch_internal=1(;|$)/.test(document.cookie) || /[?&]src=internal(&|$)/i.test(location.search);
  }
  function load(now) {
    var s = memory;
    try { s = JSON.parse(localStorage.getItem(KEY)) || s; } catch (e) {}
    return s && now - s.t < IDLE ? s : { t: now, n: 0, sent: [], flood: 0, last: {} };
  }
  function save(s) {
    memory = s;
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {}
  }

  // remember which product link was clicked (runs before the tracker's own click listener)
  window.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    var m = a && /(?:gumroad\.com\/l\/|#)([\w-]+)/.exec(a.href);
    product = m ? m[1] : '';
    productAt = Date.now();
  }, true);

  function filter(type, payload) {
    if (automated() || internal()) return false;
    if (!payload || !BUY.test(payload.name || '')) return payload;
    var now = Date.now(), s = load(now);
    var key = (now - productAt < 2000 && product) || (payload.data && payload.data.product) || location.pathname;
    if (now - (s.last[key] || 0) < 1000) return false; // one click reported twice by the page
    s.last[key] = s.t = now;
    s.n += 1;
    var out = false;
    if (s.n >= 4) {
      if (!s.flood) {
        s.flood = 1;
        out = {};
        for (var k in payload) out[k] = payload[k];
        out.name = 'buy-flood';
        delete out.data;
      }
    } else if (s.sent.indexOf(key) < 0) {
      s.sent.push(key);
      out = payload;
    }
    save(s);
    return out;
  }

  window.buyIntentFilter = function (type, payload) {
    var out = filter(type, payload);
    return out ? tag(out) : out;
  };
})();
