// Page cleaning for scripts/fidelity.mjs: keeps a crawled WordPress page's rendered
// HTML (theme, page-builder layout, animations) but removes everything that needed
// WordPress (trackers, popups, cookie plugin, WP endpoints) and rewires forms.
import { parse } from 'node-html-parser';

const DROP_SCRIPT_SRC = /googletagmanager|connect\.facebook|facebook_signal|adsbygoogle|googlesyndication|googlesitekit|google-site-kit|sign-in-with-google|accounts\.google\.com\/gsi|recaptcha|wp-consent-api|complianz|popup-maker|\/pum\/|wp-ulike|optinmonster|omappapi|frontend-gtag|\/wpforms|jquery\.validate|mailcheck|punycode|contact-form-7|\/swv\/|ocwdc_front|wp-emoji|monsterinsights|popup-builder|comment-reply/i;
const DROP_INLINE = /gtag\(|fbq\(|googletag|adsbygoogle|_wpemojiSettings|cmplz|complianz|pum_vars|popmake|wpcf7|wpforms|wp_ulike|ulike|googlesitekit|_googlesitekit|GTM-|ocwdc_|sgpb|wpConsent|OptinMonster|omapi|monsterinsights|clarity/i;
const DROP_SELECTORS = [
  '.pum', '.pum-overlay', '[id^="popmake-"]', '#cmplz-cookiebanner-container', '.cmplz-cookiebanner', '#cmplz-manage-consent',
  '.cmplz-manage-consent', '[class*="sgpb-"]', '.wpulike', '[class*="wp_ulike"]', '[id^="om-"]', '.wp-call-button',
  '.wpforms-recaptcha-container', '#wpadminbar',
];
const DROP_LINK = (rel, href, type) =>
  /api\.w\.org|EditURI|pingback|wlwmanifest|shortlink/i.test(rel) ||
  (/alternate/i.test(rel) && /oembed|wp-json/i.test(href + type)) ||
  (/dns-prefetch|preconnect/i.test(rel) && /s\.w\.org|googletagmanager|facebook/i.test(href)) ||
  (/stylesheet/i.test(rel) && /popup-maker|\/pum\/|complianz|wp-ulike|cookieblocker/i.test(href));
// SEO tags keep their absolute URLs.
const KEEP_ABSOLUTE = (el) =>
  el.tagName === 'META' ||
  (el.tagName === 'SCRIPT' && el.getAttribute('type') === 'application/ld+json') ||
  (el.tagName === 'LINK' && /canonical|alternate|shortlink|next|prev/i.test(el.getAttribute('rel') || ''));

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Matches the site host as written in HTML, CSS and JSON-escaped JS (https:\/\/host).
export const hostRegex = (origin) => new RegExp(`(?:https?:)?(?:\\\\?\\/){2}(?:www\\.)?${escRe(new URL(origin).hostname.replace(/^www\./, ''))}`, 'gi');

const noWpEndpoints = (s) => s
  .replace(/(\\?\/)wp-admin\1admin-ajax\.php/g, '$1api$1ajax')
  .replace(/(\\?\/)wp-json\1/g, '$1api$1')
  .replace(/(\\?\/)xmlrpc\.php/g, '$1api$1xmlrpc');
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const ICON_PHONE = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z"/></svg>';
const ICON_MSG = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="M12 2C6.4 2 2 6.1 2 11.3c0 2.9 1.4 5.5 3.7 7.2V22l3.4-1.9c.9.3 1.9.4 2.9.4 5.6 0 10-4.1 10-9.3S17.6 2 12 2zm1 12.5-2.6-2.7-5 2.7 5.5-5.8 2.6 2.7 5-2.7-5.5 5.8z"/></svg>';

// Floating chat/call buttons (replaces chat and call-button plugins). contact: { label, messenger, phone, phoneLabel }.
function contactHtml(c) {
  if (!c?.messenger && !c?.phone) return '';
  const msg = c.messenger ? `<a href="${escAttr(c.messenger)}" target="_blank" rel="noopener" aria-label="Chat with us on Messenger" title="Chat on Messenger">${ICON_MSG}</a>` : '';
  const tel = c.phone ? `<a href="tel:${escAttr(c.phone)}" aria-label="Call us on ${escAttr(c.phoneLabel || c.phone)}" title="Call ${escAttr(c.phoneLabel || c.phone)}">${ICON_PHONE}</a>` : '';
  return `
<div id="wx-contact" aria-label="${escAttr(c.label || 'Contact us')}">
  ${msg}
  ${tel}
</div>
<style>
#wx-contact{position:fixed;right:16px;bottom:16px;z-index:9990;display:flex;flex-direction:column;gap:10px}
#wx-contact a{display:flex;align-items:center;justify-content:center;width:52px;height:52px;border-radius:50%;color:#fff;background:#0b57d0;box-shadow:0 4px 14px rgba(0,0,0,.25);transition:transform .15s}
#wx-contact a[href^="tel:"]{background:#1f9d55}
#wx-contact a:hover,#wx-contact a:focus-visible{transform:scale(1.08)}
@media (prefers-reduced-motion:reduce){#wx-contact a{transition:none}}
</style>`;
}

// Returns clean(html, path) -> { html, domainForm }.
// opts: { origin, formspreeId, contact, domainRegisterUrl, scripts: ['/consent.js', ...] }
export function makeCleaner({ origin, formspreeId, contact, domainRegisterUrl, scripts = [] }) {
  const HOST = hostRegex(origin);
  const host = new URL(origin).hostname.replace(/^www\./, '');
  const touchy = new RegExp(`${escRe(host)}|wp-admin|wp-json|xmlrpc`);
  const relative = (s) => s.replace(HOST, '');
  const formspree = `https://formspree.io/f/${formspreeId || 'FORMSPREE_FORM_ID'}`;
  const additions = contactHtml(contact) + '\n' + scripts.map((s) => `<script src="${escAttr(s)}" defer></script>`).join('\n') + '\n';

  return function clean(html, path) {
    const doc = parse(html, { comment: false, blockTextElements: { script: true, noscript: true, style: true, pre: true } });
    let domainForm = false;
    const droppedIds = new Set();
    for (const s of doc.querySelectorAll('script')) {
      const src = s.getAttribute('src') || s.getAttribute('data-cmplz-src') || '';
      const type = s.getAttribute('type') || '';
      if (type === 'application/ld+json') continue;
      const id = (s.getAttribute('id') || '').replace(/-js(-extra|-before|-after|-translations)?$/, '');
      // speculationrules: WordPress prefetch hints that list /wp-admin/ paths.
      if ((src && DROP_SCRIPT_SRC.test(src)) || (!src && DROP_INLINE.test(s.text)) || type === 'text/plain' || type === 'speculationrules' || s.hasAttribute('data-category')) {
        if (id) droppedIds.add(id);
        s.remove();
      }
    }
    // A dropped plugin script's -extra/-before/-after companions go with it.
    for (const s of doc.querySelectorAll('script[id]')) {
      if (droppedIds.has(s.getAttribute('id').replace(/-js(-extra|-before|-after|-translations)?$/, ''))) s.remove();
    }
    for (const n of doc.querySelectorAll('noscript')) if (/googletagmanager|facebook\.com\/tr/.test(n.innerHTML)) n.remove();
    for (const l of doc.querySelectorAll('link')) {
      if (DROP_LINK(l.getAttribute('rel') || '', l.getAttribute('href') || '', l.getAttribute('type') || '')) l.remove();
    }
    for (const sel of DROP_SELECTORS) for (const el of doc.querySelectorAll(sel)) el.remove();
    for (const i of doc.querySelectorAll('iframe[src*="googletagmanager"]')) i.remove();

    // Embeds that Complianz had blocked behind a placeholder: restore the real source.
    for (const el of doc.querySelectorAll('[data-src-cmplz]')) {
      el.setAttribute('src', el.getAttribute('data-src-cmplz'));
      el.removeAttribute('data-src-cmplz');
      el.classList.remove('cmplz-iframe');
    }
    for (const el of doc.querySelectorAll('.cmplz-placeholder-element')) el.classList.remove('cmplz-placeholder-element');
    for (const el of doc.querySelectorAll('.cmplz-blocked-content-container, .cmplz-blocked-content-notice')) {
      if (el.classList.contains('cmplz-blocked-content-notice')) el.remove();
      else el.classList.remove('cmplz-blocked-content-container');
    }

    for (const f of doc.querySelectorAll('form')) {
      const id = f.getAttribute('id') || '';
      const action = f.getAttribute('action') || '';
      if (id === 'ocwdc-domain-form') {
        domainForm = true;
        f.setAttribute('action', '/api/domain-check');
        f.setAttribute('method', 'get');
        f.setAttribute('data-domain-check', '');
        if (domainRegisterUrl) f.setAttribute('data-register-url', domainRegisterUrl);
      } else if (f.querySelector('input[name="s"]') && !f.classList.contains('wpforms-form')) {
        f.setAttribute('action', '/search_gcse/');
        f.setAttribute('method', 'get');
        f.setAttribute('role', 'search');
        f.querySelector('input[name="s"]').setAttribute('name', 'q');
        for (const h of f.querySelectorAll('input[type="hidden"]')) h.remove();
      } else if (f.classList.contains('wpforms-form') || id === 'commentform' || /wp-comments-post|wpcf7/.test(action + f.classNames)) {
        const kind = id === 'commentform' ? `Blog comment on ${path}` : `Website form ${id.replace('wpforms-form-', '#')} on ${path}`;
        f.setAttribute('action', formspree);
        f.setAttribute('method', 'post');
        f.removeAttribute('data-token');
        f.removeAttribute('novalidate');
        for (const inp of f.querySelectorAll('input,textarea,select')) {
          const name = inp.getAttribute('name') || '';
          if (/^wpforms\[(id|author|post_id|token|nonce|time_token)\]|^_wp|^comment_post_ID|^comment_parent|^akismet|^ak_/.test(name)) { inp.remove(); continue; }
          if (inp.closest?.('.wpforms-field-hp') || /hp|honeypot/i.test(inp.getAttribute('class') || '')) { inp.setAttribute('name', '_gotcha'); continue; }
          const m = name.match(/^wpforms\[fields\]\[(\d+)\](?:\[(\w+)\])?/);
          if (m) {
            const label = norm((inp.closest('.wpforms-field')?.querySelector('.wpforms-field-label')?.text || '').replace('*', ''));
            inp.setAttribute('name', `${label || 'Field ' + m[1]}${m[2] ? ` (${m[2]})` : ''}${name.endsWith('[]') ? '[]' : ''}`);
          }
        }
        f.insertAdjacentHTML('afterbegin', `<input type="hidden" name="_subject" value="${escAttr(kind)}">`);
      }
    }

    // Absolute same-site URLs -> root-relative, WP endpoints -> /api/.
    for (const el of doc.querySelectorAll('*')) {
      if (KEEP_ABSOLUTE(el)) continue;
      for (const [k, v] of Object.entries(el.attributes)) {
        if (typeof v === 'string' && touchy.test(v)) el.setAttribute(k, noWpEndpoints(relative(v)));
      }
    }
    for (const s of doc.querySelectorAll('script, style')) {
      if (s.getAttribute('type') === 'application/ld+json') continue;
      const t = s.innerHTML;
      if (touchy.test(t)) s.set_content(noWpEndpoints(relative(t)));
    }

    // Links that only worked through WordPress JavaScript (Elementor popups, "#" buttons) go
    // nowhere on the static copy; they are counted so the owner can wire them up.
    const deadLinks = doc.querySelectorAll('a').filter((a) => {
      const h = (a.getAttribute('href') ?? '#').trim();
      return h === '' || h === '#' || h.startsWith('#elementor-action');
    }).length;

    doc.querySelector('body')?.insertAdjacentHTML('beforeend', additions);
    let out = doc.toString();
    if (!/^<!doctype/i.test(out.trimStart())) out = '<!DOCTYPE html>\n' + out;
    return { html: out, domainForm, deadLinks };
  };
}

const ASSET_RE = /(?:\\?\/)wp-(?:content|includes)(?:\\?\/)[^"'\s)<>,]+?\.(?:css|js|mjs|png|jpe?g|webp|gif|svg|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|json)(?=[?#"'\s)<>,\\]|$)/gi;
// /wp-content and /wp-includes files a page uses (also JSON-escaped ones in inline JS).
export function assetPaths(text) {
  const out = new Set();
  for (const m of text.matchAll(ASSET_RE)) out.add(m[0].replace(/\\\//g, '/'));
  return out;
}

// Same-site files a stylesheet pulls in through url() and @import.
export function cssRefs(css, cssPath, origin) {
  const host = new URL(origin).hostname.replace(/^www\./, '');
  const refs = new Set();
  const add = (u) => {
    u = u.trim().replace(/^['"]|['"]$/g, '');
    if (!u || /^(data:|#|about:)/.test(u)) return;
    let url;
    try { url = new URL(u, origin + cssPath); } catch { return; }
    if (url.hostname.replace(/^www\./, '') !== host) return;
    if (url.pathname.endsWith('/')) return; // url(#id) points into the document, not at a file
    refs.add(decodeURIComponent(url.pathname));
  };
  for (const m of css.matchAll(/url\(([^)]+)\)/g)) add(m[1]);
  for (const m of css.matchAll(/@import\s+['"]([^'"]+)['"]/g)) add(m[1]);
  return refs;
}
