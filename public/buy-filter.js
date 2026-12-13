/* Umami data-before-send filter (2026-12-01): drops automated browsers and repeat buy clicks.
   Per session (30 min idle reset): one buy-intent event per product, at most 3; a 4th click sends one "buy-flood" marker. */
(function () {
  var BUY = /^(gumroad-click|tt-pro-click|pwyw-starter-click|starter-click|post-action-buy|mossdial-tip-click|usdc-buy-click)$/;
  var KEY = 'buy-filter', IDLE = 18e5, memory = null, product = '', productAt = 0;

  function automated() {
    return navigator.webdriver === true || /headless|phantomjs|puppeteer|playwright|selenium|bot\b|crawl|spider/i.test(navigator.userAgent);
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

  window.buyIntentFilter = function (type, payload) {
    if (automated()) return false;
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
  };
})();
