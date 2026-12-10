/*
 * Talks to your Focus Timer sync script (Google Apps Script web app, see cloud/Code.gs).
 * Settings (script URL + sync key) stay on this device in localStorage, never in the data file.
 *   CloudApi.configured()          -> bool
 *   CloudApi.settings() / save(s)  -> { url, key }
 *   CloudApi.call(action, fields)  -> the script's `data`, or throws Error with .code/.status
 *   CloudApi.base() / setBase(b)   -> { version, state }: the copy this device last agreed on
 */
(function () {
  'use strict';
  const SETTINGS_KEY = 'work-break-timer:cloud';
  const BASE_KEY = 'work-break-timer:syncBase';
  // Only ever send the key to an Apps Script web app address.
  const URL_RE = /^https:\/\/script\.google\.com\/macros\/(?:a\/[A-Za-z0-9.\-]+\/)?s\/[A-Za-z0-9_\-]{20,200}\/exec$/;
  const KEY_RE = /^[A-Za-z0-9_\-]{20,200}$/;
  const TIMEOUT = 30000;

  const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (_) { return null; } };
  const write = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* ignore */ } };

  function err(code, message, status) {
    const e = new Error(message);
    e.code = code;
    e.status = status || 0;
    return e;
  }

  function settings() {
    const s = read(SETTINGS_KEY);
    return s && typeof s.url === 'string' && typeof s.key === 'string' ? s : { url: '', key: '' };
  }
  const configured = () => { const s = settings(); return URL_RE.test(s.url) && KEY_RE.test(s.key); };

  /** Check and store the settings. Changing the script forgets the last synced copy. */
  function save(s) {
    const url = String(s.url || '').trim(), key = String(s.key || '').trim();
    if (!URL_RE.test(url)) throw err('input', 'The script URL should look like https://script.google.com/macros/s/…/exec');
    if (!KEY_RE.test(key)) throw err('input', 'The sync key looks wrong. Copy it again from the script log.');
    const old = settings();
    if (old.url !== url) write(BASE_KEY, null);
    write(SETTINGS_KEY, { url, key });
  }
  function clear() {
    write(SETTINGS_KEY, null);
    write(BASE_KEY, null);
  }

  async function call(action, fields) {
    if (!configured()) throw err('not_connected', 'Phone sync is not set up.');
    const { url, key } = settings();
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), TIMEOUT) : null;
    let res;
    try {
      // A plain-text POST is a "simple" request: no CORS preflight, which Apps Script can't answer.
      res = await fetch(url, { method: 'POST', body: JSON.stringify(Object.assign({ key, action }, fields || {})), redirect: 'follow', signal: ctl ? ctl.signal : undefined });
    } catch (e) {
      throw err('offline', "Couldn't reach the sync script. Check your internet connection.");
    } finally {
      if (timer) clearTimeout(timer);
    }
    let json = null;
    try { json = await res.json(); } catch (_) { /* not JSON: wrong URL or not deployed for "Anyone" */ }
    if (!json || typeof json.ok !== 'boolean') {
      throw err('http', `The sync script didn't answer (${res.status}). Check it's deployed as a web app with access for "Anyone".`, res.status);
    }
    if (!json.ok) throw err(json.code || 'error', json.message || 'Sync failed', json.status);
    return json.data;
  }

  const base = () => { const b = read(BASE_KEY); return b && typeof b.version === 'number' ? b : null; };
  const setBase = (b) => write(BASE_KEY, b);

  window.CloudApi = { configured, settings, save, clear, call, base, setBase };
})();
