/*
 * Google Calendar for the phone / browser version. The desktop app gets window.gcal from its
 * preload (its own Google sign-in); here the same calls go through your sync script (CloudApi),
 * which runs in your Google account, so the phone never has to keep a Google sign-in alive.
 * Same shapes as the desktop: every call resolves to { ok, data } or { ok: false, code, status, message }.
 */
(function () {
  'use strict';
  if (window.gcal) return; // desktop app: keep the real one
  const F = window.GcalFormat, C = window.CloudApi;
  const EVENTS = '/calendars/primary/events';

  const wrap = (fn) => async (...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      return { ok: false, code: e.code || 'error', status: e.status || 0, message: e.message || 'Google request failed' };
    }
  };
  const cal = (method, path, query, body) => C.call('cal', { method, path, query, body });

  async function list(timeMin, timeMax) {
    if (!F.isStr(timeMin, 40) || !F.isStr(timeMax, 40)) throw F.gError('input', 'Bad time range');
    const out = [];
    let pageToken = null;
    do {
      const q = { timeMin, timeMax, singleEvents: 'true', showDeleted: 'false', maxResults: '2500' };
      if (pageToken) q.pageToken = pageToken;
      const r = await cal('GET', EVENTS, q);
      for (const ev of (r && r.items) || []) out.push(F.slim(ev));
      pageToken = r && r.nextPageToken;
    } while (pageToken && out.length < 10000);
    return out;
  }
  async function remove(id) {
    try {
      await cal('DELETE', `${EVENTS}/${F.eventId(id)}`);
    } catch (e) {
      if (e.status !== 404 && e.status !== 410) throw e; // already gone is fine
    }
    return true;
  }

  window.gcal = {
    web: true, // the page uses the sync settings instead of the desktop Google sign-in
    status: wrap(async () => ({ configured: C.configured(), connected: C.configured(), clientId: '' })),
    connect: wrap(async () => { throw F.gError('input', 'Set up phone sync first.'); }),
    cancel: wrap(async () => true),
    disconnect: wrap(async () => true),
    list: wrap(list),
    insert: wrap(async (ev) => F.slim(await cal('POST', EVENTS, null, F.eventBody(ev)))),
    patch: wrap(async (id, ev) => F.slim(await cal('PATCH', `${EVENTS}/${F.eventId(id)}`, null, F.eventBody(ev, true)))),
    get: wrap(async (id) => F.slim(await cal('GET', `${EVENTS}/${F.eventId(id)}`))),
    remove: wrap(remove),
  };
})();
