// Setup page: copy buttons for the two scripts, and this app's address for the widgets.
(() => {
  'use strict';
  const app = new URL('../', location.href).href;
  document.getElementById('appUrl').textContent = app;
  const texts = {};
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    const file = btn.dataset.copy;
    // Fetch now so the click can copy right away (iOS only allows copying straight from a tap).
    fetch(file).then((r) => r.text()).then((t) => { texts[file] = t; }).catch(() => {});
    btn.addEventListener('click', async () => {
      const ok = btn.nextElementSibling;
      try {
        await navigator.clipboard.writeText(texts[file] || await (await fetch(file)).text());
        ok.textContent = 'Copied';
      } catch (e) {
        ok.textContent = 'Copy failed: open the file and copy it by hand';
        window.open(file, '_blank');
      }
      ok.hidden = false;
      setTimeout(() => { ok.hidden = true; }, 4000);
    });
  });
})();
