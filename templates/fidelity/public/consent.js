// Cookie consent + trackers (replaces Complianz, Site Kit, MonsterInsights, the
// Meta Pixel plugin and the AdSense tag). No tracker loads until the visitor accepts.
// Written by wp-exit scripts/fidelity.mjs from the site config's "trackers"; a tracker
// left out of the config is never loaded.
(() => {
  const KEY = 'wx-consent-v1';
  const TRACKERS = __TRACKERS__;
  const POLICY = __POLICY__;

  const add = (src, attrs = {}) => {
    const s = document.createElement('script');
    s.async = true;
    s.src = src;
    for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
    document.head.appendChild(s);
  };

  function loadTrackers() {
    if (window.__wxTrackers) return;
    window.__wxTrackers = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function gtag() { window.dataLayer.push(arguments); };
    const tags = [TRACKERS.ga4, TRACKERS.googleTag].filter(Boolean);
    if (tags.length) {
      window.gtag('js', new Date());
      for (const id of tags) window.gtag('config', id);
      add(`https://www.googletagmanager.com/gtag/js?id=${tags[0]}`);
    }
    if (TRACKERS.gtm) {
      window.dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' });
      add(`https://www.googletagmanager.com/gtm.js?id=${TRACKERS.gtm}`);
    }
    /* Meta Pixel base code */
    if (TRACKERS.metaPixel && !window.fbq) {
      const n = (window.fbq = function fbq() { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); });
      window._fbq = n; n.push = n; n.loaded = true; n.version = '2.0'; n.queue = [];
      add('https://connect.facebook.net/en_US/fbevents.js');
      window.fbq('init', TRACKERS.metaPixel);
      window.fbq('track', 'PageView');
    }
    /* Microsoft Clarity */
    if (TRACKERS.clarity) {
      window.clarity = window.clarity || function clarity() { (window.clarity.q = window.clarity.q || []).push(arguments); };
      add(`https://www.clarity.ms/tag/${TRACKERS.clarity}`);
    }
    if (TRACKERS.adsense) add(`https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${TRACKERS.adsense}`, { crossorigin: 'anonymous' });
  }

  const style = `
    #wx-consent{position:fixed;left:16px;right:16px;bottom:16px;z-index:99999;max-width:560px;margin:0 auto;background:#fff;color:#1d1d1f;
      border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.18);padding:18px 20px;font:15px/1.5 "Work Sans",system-ui,sans-serif}
    #wx-consent p{margin:0 0 12px}
    #wx-consent a{color:inherit;text-decoration:underline}
    #wx-consent .wx-row{display:flex;gap:10px;flex-wrap:wrap;justify-content:flex-end}
    #wx-consent button{font:inherit;border-radius:6px;padding:8px 16px;cursor:pointer;border:1px solid #1d1d1f;background:#fff;color:#1d1d1f}
    #wx-consent button.wx-yes{background:#1d1d1f;color:#fff}
    #wx-cookie-settings{position:fixed;left:12px;bottom:12px;z-index:99998;font:13px "Work Sans",system-ui,sans-serif;background:#fff;
      border:1px solid #ddd;border-radius:16px;padding:4px 10px;cursor:pointer;opacity:.85}`;

  function banner() {
    document.getElementById('wx-cookie-settings')?.remove();
    if (document.getElementById('wx-consent')) return;
    const box = document.createElement('div');
    box.id = 'wx-consent';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Cookie consent');
    box.innerHTML = `<p>We use cookies for analytics and advertising. They only load if you accept.${POLICY ? ` See our <a href="${POLICY}">cookie policy</a>.` : ''}</p>
      <div class="wx-row"><button type="button" class="wx-no">Decline</button><button type="button" class="wx-yes">Accept</button></div>`;
    box.querySelector('.wx-yes').onclick = () => choose('granted');
    box.querySelector('.wx-no').onclick = () => choose('denied');
    document.body.appendChild(box);
    box.querySelector('.wx-yes').focus();
  }

  function settingsButton() {
    if (document.getElementById('wx-cookie-settings')) return;
    const b = document.createElement('button');
    b.id = 'wx-cookie-settings';
    b.type = 'button';
    b.textContent = 'Cookie settings';
    b.onclick = banner;
    document.body.appendChild(b);
  }

  function choose(value) {
    try { localStorage.setItem(KEY, value); } catch { /* private mode: ask again next visit */ }
    document.getElementById('wx-consent')?.remove();
    if (value === 'granted') loadTrackers();
    else if (window.__wxTrackers) location.reload(); // withdrawing consent: reload so loaded trackers are gone
    settingsButton();
  }

  function start() {
    const s = document.createElement('style');
    s.textContent = style;
    document.head.appendChild(s);
    let saved = null;
    try { saved = localStorage.getItem(KEY); } catch { /* ignore */ }
    if (saved === 'granted') { loadTrackers(); settingsButton(); }
    else if (saved === 'denied') settingsButton();
    else banner();
  }

  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', start) : start();
})();
