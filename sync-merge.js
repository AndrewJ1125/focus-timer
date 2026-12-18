/*
 * Three-way merge of the timer data, for syncing the PC, the phone and any other copy.
 *
 * Each device keeps `base`: the copy it last agreed on with the shared file. For every record
 * (to-do, calendar block, log entry, history day) and every setting (running timer, focus task):
 *   - changed only here    -> keep ours
 *   - changed only there   -> take theirs (including a deletion)
 *   - changed on both      -> keep ours (a deletion loses to an edit)
 * so nothing needs timestamps on every change, and two devices that edited different things
 * both keep their edits.
 *
 * Records are matched by: todos/blocks `id`, segments `mode|start`, history `date`.
 * block.dirty is device-local (not yet uploaded to Google) and is never compared or shared.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SyncMerge = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FIELDS = {
    todos: ['id', 'text', 'done', 'created', 'spent', 'prio'],
    segments: ['mode', 'start', 'end', 'todoId'],
    history: ['date', 'w', 'b', 'pct'],
    blocks: ['id', 'todoId', 'title', 'start', 'end', 'gId', 'gUpdated'],
  };
  const KEY = {
    todos: (t) => t.id,
    segments: (s) => `${s.mode}|${s.start}`,
    history: (h) => String(h.date),
    blocks: (b) => b.id,
  };
  const CURRENT_FIELDS = ['mode', 'start', 'todoId'];

  const pick = (o, fields) => {
    if (!o) return undefined;
    const out = {};
    for (const f of fields) out[f] = o[f] === undefined ? null : o[f];
    return out;
  };
  const same = (a, b, fields) => {
    if (a === undefined || a === null || b === undefined || b === null) return (a === undefined || a === null) && (b === undefined || b === null);
    for (const f of fields) {
      const x = a[f] === undefined ? null : a[f], y = b[f] === undefined ? null : b[f];
      if (x !== y) return false;
    }
    return true;
  };
  const byKey = (list, key) => {
    const m = new Map();
    for (const x of list || []) m.set(key(x), x);
    return m;
  };
  /** Three-way choice for one record or setting. */
  function choose(b, l, r, fields) {
    const lc = !same(l, b, fields), rc = !same(r, b, fields);
    if (!lc) return r;
    if (!rc) return l;
    return l !== undefined && l !== null ? l : r;
  }

  function mergeList(name, base, local, remote) {
    const key = KEY[name], fields = FIELDS[name];
    const B = byKey(base, key), L = byKey(local, key), R = byKey(remote, key);
    const out = [];
    for (const k of new Set([...L.keys(), ...R.keys()])) {
      const l = L.get(k), r = R.get(k);
      const pickd = choose(B.get(k), l, r, fields);
      if (!pickd) continue;
      if (name === 'blocks') {
        // Keep this device's upload counter; a block that arrived from elsewhere starts clean.
        const merged = Object.assign({}, pickd);
        delete merged.dirty;
        if (l && l.dirty > 0) merged.dirty = l.dirty;
        out.push(merged);
      } else {
        out.push(pickd);
      }
    }
    return out;
  }

  function mergeSet(base, local, remote) {
    const b = new Set(base || []), l = new Set(local || []), r = new Set(remote || []);
    const out = [];
    for (const x of new Set([...l, ...r])) {
      if ((l.has(x) && r.has(x)) || (l.has(x) && !b.has(x)) || (r.has(x) && !b.has(x))) out.push(x);
    }
    return out;
  }

  // One fixed order for every list, so copies that hold the same records compare equal.
  const cmpId = (x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  function sortAll(s) {
    s.todos.sort((a, b) => (a.created || 0) - (b.created || 0) || cmpId(a, b));
    s.blocks.sort((a, b) => a.start - b.start || cmpId(a, b));
    s.segments.sort((a, b) => a.start - b.start || (a.mode < b.mode ? -1 : 1));
    s.history.sort((a, b) => a.date - b.date);
    return s;
  }

  /** merge(base, local, remote) -> new state. base and remote may be null (never synced / empty). */
  function merge(base, local, remote) {
    base = base || {};
    remote = remote || {};
    local = local || {};
    const out = Object.assign({}, local);
    for (const name of Object.keys(FIELDS)) out[name] = mergeList(name, base[name], local[name], remote[name]);
    sortAll(out);
    const cur = choose(base.current || null, local.current || null, remote.current || null, CURRENT_FIELDS);
    out.current = cur ? Object.assign({}, cur) : null;
    const f = choose(
      { v: base.focusTodoId || null }, { v: local.focusTodoId || null }, { v: remote.focusTodoId || null }, ['v']);
    out.focusTodoId = f ? f.v : null;
    out.gDeleted = mergeSet(base.gDeleted, local.gDeleted, remote.gDeleted);
    return out;
  }

  /** The shared form of a state: only synced fields, stable key order (also used to compare). */
  function shared(s) {
    s = s || {};
    const list = (name) => (s[name] || []).map((x) => {
      const o = pick(x, FIELDS[name]);
      if (name === 'blocks') { if (!o.gId) delete o.gId; if (!o.gUpdated) delete o.gUpdated; }
      return o;
    });
    return {
      ...sortAll({ todos: list('todos'), segments: list('segments'), history: list('history'), blocks: list('blocks') }),
      current: s.current ? pick(s.current, CURRENT_FIELDS) : null,
      focusTodoId: s.focusTodoId || null,
      gDeleted: (s.gDeleted || []).slice().sort(),
    };
  }
  const sameShared = (a, b) => JSON.stringify(shared(a)) === JSON.stringify(shared(b));

  return { merge, shared, sameShared };
}));
