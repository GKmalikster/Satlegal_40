/**
 * staging-banner.js — shows a STAGING ribbon and blocks indexing on any host
 * that is not the production domain. No effect on satlegal.in.
 */
(function () {
  var PROD = ['satlegal.in', 'www.satlegal.in'];
  var h = location.hostname;
  if (PROD.indexOf(h) !== -1) return;
  if (h === 'localhost' || h === '127.0.0.1') { /* still show banner locally */ }

  // Keep search engines out
  var m = document.createElement('meta');
  m.name = 'robots'; m.content = 'noindex, nofollow';
  document.head.appendChild(m);

  function mount() {
    var b = document.createElement('div');
    b.id = 'slStagingBanner';
    b.textContent = '⚠ STAGING / TEST ENVIRONMENT — not the live site. Data here is test data.';
    b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:#b91c1c;color:#fff;' +
      'font:700 12px/1.4 system-ui,sans-serif;text-align:center;padding:6px 10px;pointer-events:none;letter-spacing:.3px';
    document.body.appendChild(b);
    document.title = '[STAGING] ' + document.title;
  }
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
})();
