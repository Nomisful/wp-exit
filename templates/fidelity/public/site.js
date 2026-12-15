// Small replacements for WordPress plugins (no jQuery needed):
// - domain checker form (was web-domain-checker) -> /api/domain-check
// - site search forms -> /search_gcse/?q=... (Google Programmable Search page)
// - forms posted to Formspree get an inline thank-you instead of a page change
(() => {
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  function domainChecker(form) {
    const out = form.parentElement.querySelector('#ocwdc-results') || form.appendChild(document.createElement('div'));
    const loading = form.querySelector('#ocwdc-loading');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const domain = (form.querySelector('input[type="text"]')?.value || '').trim();
      if (!domain) { out.innerHTML = '<p class="ocwdc-error">Please enter domain name.</p>'; return; }
      if (loading) loading.style.display = 'block';
      out.textContent = '';
      try {
        const res = await fetch(`/api/domain-check?domain=${encodeURIComponent(domain)}`);
        const body = await res.json();
        if (body.error) out.innerHTML = `<p class="ocwdc-error">${esc(body.error)}</p>`;
        else if (body.available) out.innerHTML = `<p class="ocwdc-available">✔ <strong>${esc(body.domain)}</strong> is available.${form.dataset.registerUrl ? ` <a href="${esc(form.dataset.registerUrl)}">Register it with us</a>.` : ''}</p>`;
        else out.innerHTML = `<p class="ocwdc-taken">✖ <strong>${esc(body.domain)}</strong> is already registered.</p>`;
      } catch {
        out.innerHTML = '<p class="ocwdc-error">The check failed; please try again.</p>';
      } finally {
        if (loading) loading.style.display = 'none';
      }
    });
  }

  function formspree(form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('[type="submit"]');
      if (btn) btn.disabled = true;
      try {
        const res = await fetch(form.action, { method: 'POST', body: new FormData(form), headers: { accept: 'application/json' } });
        form.innerHTML = res.ok
          ? '<p class="wx-form-ok" role="status">Thank you, your message has been sent.</p>'
          : '<p class="wx-form-error" role="alert">Sorry, the message could not be sent. Please email or call us.</p>';
      } catch {
        if (btn) btn.disabled = false;
        form.insertAdjacentHTML('beforeend', '<p class="wx-form-error" role="alert">Network error; please try again.</p>');
      }
    });
  }

  function start() {
    document.querySelectorAll('form[data-domain-check]').forEach(domainChecker);
    document.querySelectorAll('form[action*="formspree.io/f/"]').forEach(formspree);
  }
  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', start) : start();
})();
