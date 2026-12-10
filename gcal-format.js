/*
 * Google Calendar event formatting, shared by the desktop main process (google.js, via require)
 * and the phone web app (web-gcal.js, as window.GcalFormat).
 *   eventBody(ev, partial): the page's plain fields -> a Calendar API body (throws on bad input)
 *   slim(ev): a Calendar API event -> the small shape the page uses
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GcalFormat = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const EVENT_DESCRIPTION = 'Focus block from Work vs Break Timer.';
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const TZ_RE = /^[A-Za-z0-9_+\-/]{1,64}$/;
  const RULE_RE = /^(RRULE|EXRULE|RDATE|EXDATE)[:;][A-Za-z0-9=;,:\-+_/]{1,2000}$/;
  const ID_RE = /^[A-Za-z0-9_\-@.]+$/;
  const isStr = (v, max = 2048) => typeof v === 'string' && v.length > 0 && v.length <= max;
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

  function gError(code, message, status) {
    const e = new Error(message);
    e.code = code;
    e.status = status || 0;
    return e;
  }

  /** Validate an event id and encode it for a URL path. */
  function eventId(id) {
    if (!isStr(id, 1024) || !ID_RE.test(id)) throw gError('input', 'Bad event id');
    return encodeURIComponent(id);
  }

  /**
   * Build a Calendar API event body from plain fields. Only the fields present are included,
   * so `partial` (PATCH) bodies change just what was edited.
   *   { summary?, description?, location?, allDay?, start?, end? (ms), startDate?, endDate? ('YYYY-MM-DD',
   *     end exclusive), timeZone?, recurrence? (['RRULE:…', 'EXDATE…']), blockId? }
   */
  function eventBody(ev, partial) {
    if (!ev || typeof ev !== 'object') throw gError('input', 'Bad event');
    const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
    const body = {};
    if ('summary' in ev) body.summary = text(ev.summary, 1024);
    if ('description' in ev) body.description = text(ev.description, 8000);
    if ('location' in ev) body.location = text(ev.location, 1024);
    const tz = TZ_RE.test(ev.timeZone || '') ? ev.timeZone : null;
    if (ev.allDay) {
      if (!DATE_RE.test(ev.startDate || '') || !DATE_RE.test(ev.endDate || '') || ev.endDate <= ev.startDate) throw gError('input', 'Bad all-day dates');
      body.start = Object.assign({ date: ev.startDate }, partial ? { dateTime: null, timeZone: null } : {});
      body.end = Object.assign({ date: ev.endDate }, partial ? { dateTime: null, timeZone: null } : {});
    } else if ('start' in ev || 'end' in ev) {
      if (!isNum(ev.start) || !isNum(ev.end) || ev.end <= ev.start) throw gError('input', 'The end time must be after the start time.');
      // timeZone is required for recurring events and harmless for single ones.
      body.start = Object.assign({ dateTime: new Date(ev.start).toISOString() }, tz ? { timeZone: tz } : {}, partial ? { date: null } : {});
      body.end = Object.assign({ dateTime: new Date(ev.end).toISOString() }, tz ? { timeZone: tz } : {}, partial ? { date: null } : {});
    }
    if ('recurrence' in ev) {
      if (!Array.isArray(ev.recurrence) || ev.recurrence.length > 30 || !ev.recurrence.every((r) => typeof r === 'string' && RULE_RE.test(r))) {
        throw gError('input', 'Bad repeat rule');
      }
      body.recurrence = ev.recurrence;
    }
    if (isStr(ev.blockId, 64)) {
      if (!('description' in ev)) body.description = EVENT_DESCRIPTION;
      body.extendedProperties = { private: { wbtBlockId: ev.blockId } };
    }
    if (!partial && !body.start) throw gError('input', 'Bad event times');
    return body;
  }

  function slim(ev) {
    return {
      id: ev.id,
      summary: ev.summary || '',
      description: ev.description || '',
      location: ev.location || '',
      updated: ev.updated || '',
      status: ev.status || '',
      start: ev.start || {},
      end: ev.end || {},
      recurrence: Array.isArray(ev.recurrence) ? ev.recurrence : null,     // only on a series' master event
      recurringEventId: ev.recurringEventId || null,                         // set on each occurrence
      originalStartTime: ev.originalStartTime || null,                       // the occurrence's slot in the series
      blockId: (ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.wbtBlockId) || null,
      transparent: ev.transparency === 'transparent',
      // Guests can only change their own copy of someone else's event unless the organizer allows it.
      editable: !ev.locked && ev.eventType !== 'birthday' && ev.eventType !== 'fromGmail' &&
        (!ev.organizer || ev.organizer.self === true || ev.guestsCanModify === true),
    };
  }

  return { eventBody, slim, eventId, gError, isStr };
}));
