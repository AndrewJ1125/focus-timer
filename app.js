'use strict';
/*
 * Work vs Break Timer — renderer.
 * Plain JS, no framework. Data lives in `state`; after every change call commit()
 * (= save() then renderAll()). Durations are always computed from timestamps.
 *
 * Views: Focus (timer), Calendar (week grid of time blocks), To-do (checklist).
 */
(() => {
  const STORAGE_KEY = 'work-break-timer:v1'; // localStorage key for the browser fallback
  const SEC = 1000, MIN = 60 * SEC, DAY = 24 * 60 * MIN;
  const HOUR_PX = 48;        // calendar: pixel height of one hour
  const SNAP_MIN = 15;       // calendar: blocks snap to 15 minutes
  const DEFAULT_BLOCK_MIN = 60;
  const $ = (id) => document.getElementById(id);

  /**
   * segments: finished stretches, sorted by start. todoId tags work time to a task.
   * current:  running stretch, or null when paused.
   * history:  one entry per ended day.
   * todos:    checklist. spent = work ms from ended days (today's comes from segments).
   * blocks:   calendar time blocks for a todo. title is kept in case the todo is deleted.
   * focusTodoId: the task new work time is tagged to.
   * Google sync fields: block.gId (Google event id), block.gUpdated (event's `updated` at last sync),
   * block.dirty (>0 = local change not yet uploaded); gDeleted = event ids still to delete in Google.
   */
  const emptyState = () => ({ segments: [], current: null, history: [], todos: [], blocks: [], focusTodoId: null, gDeleted: [] });
  let state = emptyState();

  // ---------- data ----------
  const isMode = (m) => m === 'work' || m === 'break';
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const isId = (v) => typeof v === 'string' && v.length > 0;
  const pctOf = (w, b) => (w + b > 0 ? Math.round((w / (w + b)) * 100) : 0);
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  /** Turn anything (old files, pasted JSON) into a valid state. Update this if the shape changes. */
  function normalize(raw) {
    const out = emptyState();
    if (!raw || typeof raw !== 'object') return out;
    if (Array.isArray(raw.todos)) {
      const seen = new Set();
      out.todos = raw.todos
        .filter((t) => t && isId(t.id) && typeof t.text === 'string' && !seen.has(t.id) && seen.add(t.id))
        .map((t) => ({
          id: t.id,
          text: t.text.slice(0, 500),
          done: !!t.done,
          created: isNum(t.created) ? t.created : Date.now(),
          spent: isNum(t.spent) && t.spent > 0 ? t.spent : 0,
          prio: !t.done && isNum(t.prio) ? t.prio : null, // place in Today's priorities; null = in the bank
        }));
    }
    const todoIds = new Set(out.todos.map((t) => t.id));
    const tid = (v) => (isId(v) ? v : null); // keep ids of deleted todos on segments; harmless
    if (Array.isArray(raw.segments)) {
      out.segments = raw.segments
        .filter((s) => s && isMode(s.mode) && isNum(s.start) && isNum(s.end) && s.end > s.start)
        .map((s) => ({ mode: s.mode, start: s.start, end: s.end, todoId: s.mode === 'work' ? tid(s.todoId) : null }))
        .sort((a, b) => a.start - b.start);
    }
    if (raw.current && isMode(raw.current.mode) && isNum(raw.current.start)) {
      out.current = {
        mode: raw.current.mode,
        start: Math.min(raw.current.start, Date.now()),
        todoId: raw.current.mode === 'work' ? tid(raw.current.todoId) : null,
      };
    }
    if (Array.isArray(raw.history)) {
      out.history = raw.history
        .map((h) => {
          if (!h) return null;
          // Accept both {w,b,pct} and the long names {workMs,breakMs,workPct}.
          const w = isNum(h.w) ? h.w : h.workMs;
          const b = isNum(h.b) ? h.b : h.breakMs;
          const p = isNum(h.pct) ? h.pct : h.workPct;
          if (!isNum(h.date) || !isNum(w) || !isNum(b)) return null;
          return { date: h.date, w, b, pct: isNum(p) ? p : pctOf(w, b) };
        })
        .filter(Boolean)
        .sort((a, b) => a.date - b.date);
    }
    if (Array.isArray(raw.blocks)) {
      out.blocks = raw.blocks
        .filter((b) => b && isId(b.id) && isNum(b.start) && isNum(b.end) && b.end > b.start)
        .map((b) => {
          const out = {
            id: b.id,
            todoId: isId(b.todoId) && todoIds.has(b.todoId) ? b.todoId : null,
            title: typeof b.title === 'string' ? b.title.slice(0, 500) : '',
            start: b.start,
            end: b.end,
          };
          if (isId(b.gId)) out.gId = b.gId;
          if (typeof b.gUpdated === 'string') out.gUpdated = b.gUpdated;
          if (isNum(b.dirty) && b.dirty > 0) out.dirty = b.dirty;
          return out;
        });
    }
    if (Array.isArray(raw.gDeleted)) out.gDeleted = [...new Set(raw.gDeleted.filter(isId))];
    out.focusTodoId = isId(raw.focusTodoId) && todoIds.has(raw.focusTodoId) ? raw.focusTodoId : null;
    return out;
  }

  async function load() {
    try {
      const text = window.store ? await window.store.load() : localStorage.getItem(STORAGE_KEY);
      state = normalize(text ? JSON.parse(text) : null);
    } catch (e) {
      console.error('load failed', e);
      state = normalize(null);
    }
  }

  function save() {
    if (!cloud.applying) scheduleCloud();
    const text = JSON.stringify(state);
    try {
      if (window.store) {
        Promise.resolve(window.store.save(text)).catch((e) => {
          console.error('save failed', e);
          toast('Could not save data');
        });
      } else {
        localStorage.setItem(STORAGE_KEY, text);
      }
    } catch (e) {
      console.error('save failed', e);
      toast('Could not save data');
    }
  }

  function commit() {
    save();
    renderAll();
  }

  // ---------- timer state changes ----------
  function addSegment(seg) {
    if (seg.end - seg.start < SEC) return;
    state.segments.push({ todoId: null, ...seg });
    state.segments.sort((a, b) => a.start - b.start);
  }

  /** Finish the running segment at `at`. */
  function endCurrent(at) {
    const c = state.current;
    if (!c) return;
    addSegment({ mode: c.mode, start: c.start, end: Math.max(at, c.start), todoId: c.todoId || null });
    state.current = null;
  }

  function toggle() {
    const now = Date.now();
    const c = state.current;
    const next = c && c.mode === 'work' ? 'break' : 'work';
    endCurrent(now);
    state.current = { mode: next, start: now, todoId: next === 'work' ? state.focusTodoId : null };
    commit();
  }

  function pause() {
    if (!state.current) return;
    endCurrent(Date.now());
    commit();
  }

  /**
   * Change the task being focused on. If work is running, the time from now on goes to the
   * new task (the stretch so far stays with the old one; under a minute is just re-tagged).
   */
  function setFocus(id) {
    if (id && !todoById(id)) id = null;
    id = id || null;
    const now = Date.now();
    const c = state.current;
    if (c && c.mode === 'work' && (c.todoId || null) !== id) {
      if (now - c.start < MIN) {
        c.todoId = id;
      } else {
        endCurrent(now);
        state.current = { mode: 'work', start: now, todoId: id };
      }
    }
    state.focusTodoId = id;
  }

  /** Remove logged time inside [a, b) from finished segments, trimming or splitting as needed. */
  function clearRange(a, b) {
    const out = [];
    for (const s of state.segments) {
      if (s.end <= a || s.start >= b) { out.push(s); continue; }
      if (s.start < a) out.push({ ...s, end: a });
      if (s.end > b) out.push({ ...s, start: b });
    }
    state.segments = out.filter((s) => s.end > s.start).sort((x, y) => x.start - y.start);
  }

  function totals(now = Date.now()) {
    let w = 0, b = 0;
    for (const s of state.segments) {
      if (s.mode === 'work') w += s.end - s.start; else b += s.end - s.start;
    }
    if (state.current) {
      const d = Math.max(0, now - state.current.start);
      if (state.current.mode === 'work') w += d; else b += d;
    }
    return { w, b, t: w + b };
  }

  /** Today's work ms per todoId (from the log, including the running stretch). */
  function todayByTask(now = Date.now()) {
    const m = new Map();
    const add = (id, ms) => { if (id) m.set(id, (m.get(id) || 0) + ms); };
    for (const s of state.segments) if (s.mode === 'work') add(s.todoId, s.end - s.start);
    const c = state.current;
    if (c && c.mode === 'work') add(c.todoId, Math.max(0, now - c.start));
    return m;
  }

  // ---------- todos ----------
  const todoById = (id) => (id ? state.todos.find((t) => t.id === id) || null : null);
  const taskName = (id) => { const t = todoById(id); return t ? t.text : null; };
  const openTodos = () => state.todos.filter((t) => !t.done);
  /** Today's priorities, in order. */
  const prioTodos = () => openTodos().filter((t) => t.prio !== null).sort((a, b) => a.prio - b.prio || a.created - b.created);
  const bankTodos = () => openTodos().filter((t) => t.prio === null);
  /** Put `id` at `index` of Today's priorities (index null = take it out, back to the bank). */
  function placeTodo(id, index) {
    const t = todoById(id);
    if (!t || t.done) return;
    const list = prioTodos().filter((x) => x.id !== id);
    if (index === null) t.prio = null;
    else list.splice(Math.max(0, Math.min(index, list.length)), 0, t);
    list.forEach((x, i) => { x.prio = i + 1; });
  }
  function renumberPrio() { prioTodos().forEach((x, i) => { x.prio = i + 1; }); }
  const blockTitle = (b) => taskName(b.todoId) || b.title || 'Untitled';

  /** All-time work ms on a task: ended days + today. */
  function taskSpent(id, byTask) {
    const t = todoById(id);
    return (t ? t.spent : 0) + (byTask.get(id) || 0);
  }

  /** Next calendar block for a task that hasn't ended yet. */
  function nextBlock(id, now) {
    let best = null;
    for (const b of state.blocks) {
      if (b.todoId === id && b.end > now && (!best || b.start < best.start)) best = b;
    }
    return best;
  }

  /** The block covering `now` for an open task, if any (earliest start wins). */
  function scheduledNow(now) {
    let best = null;
    for (const b of state.blocks) {
      const t = todoById(b.todoId);
      if (t && !t.done && b.start <= now && b.end > now && (!best || b.start < best.start)) best = b;
    }
    return best;
  }

  function addTodo(text) {
    text = text.trim().slice(0, 200);
    if (!text) return;
    state.todos.push({ id: uid(), text, done: false, created: Date.now(), spent: 0, prio: null });
    commit();
  }

  function setTodoDone(id, done) {
    const t = todoById(id);
    if (!t) return;
    t.done = done;
    if (done) { t.prio = null; renumberPrio(); }
    if (done && state.focusTodoId === id) setFocus(null);
    commit();
  }

  function renameTodo(id, text) {
    const t = todoById(id);
    text = (text || '').trim().slice(0, 200);
    if (!t || !text || text === t.text) return;
    t.text = text;
    // Calendar blocks take the task's name, so their Google events need the new title.
    for (const b of state.blocks) if (b.todoId === id) { b.title = text; markBlockChanged(b); }
    scheduleSync();
  }

  function deleteTodo(id) {
    if (state.focusTodoId === id) setFocus(null);
    state.todos = state.todos.filter((t) => t.id !== id);
    for (const b of state.blocks) if (b.todoId === id) tombstone(b);
    state.blocks = state.blocks.filter((b) => b.todoId !== id);
    scheduleSync();
  }

  // ---------- formatting ----------
  const pad = (n) => String(n).padStart(2, '0');
  function fmtClock(ms) {
    const s = Math.floor(Math.max(0, ms) / SEC);
    return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
  }
  /** Short total: "2h 05m", "12m", "0m". */
  function fmtTotal(ms) {
    const m = Math.floor(Math.max(0, ms) / MIN);
    const h = Math.floor(m / 60);
    return h ? `${h}h ${pad(m % 60)}m` : `${m}m`;
  }
  /** Log duration with seconds: "1h 05m", "12m 30s", "40s". */
  function fmtDur(ms) {
    const s = Math.floor(Math.max(0, ms) / SEC);
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    if (h) return `${h}h ${pad(m)}m`;
    if (m) return `${m}m ${pad(s % 60)}s`;
    return `${s}s`;
  }
  const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
  const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  function fmtTime(ms) {
    const t = clockTime(ms);
    if (sameDay(ms, Date.now())) return t;
    return `${new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${t}`;
  }
  /** "Today 2:00 PM", "Tomorrow 9:00 AM", "Wed, Dec 9 2:00 PM". */
  function fmtWhen(ms) {
    const now = Date.now();
    if (sameDay(ms, now)) return `Today ${clockTime(ms)}`;
    if (sameDay(ms, now + DAY)) return `Tomorrow ${clockTime(ms)}`;
    return `${new Date(ms).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} ${clockTime(ms)}`;
  }
  /** History date: "11/23/26 Mon". */
  function fmtDate(ms) {
    const d = new Date(ms);
    const wd = d.toLocaleDateString('en-US', { weekday: 'short' });
    return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(-2)} ${wd}`;
  }
  const modeLabel = (m) => (m === 'work' ? 'Work' : 'Break');
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- rendering: focus view ----------
  function renderHero(now) {
    const c = state.current;
    const hero = $('hero'), pill = $('pill'), btn = $('toggle');
    hero.className = 'hero' + (c ? ' ' + c.mode : '');
    pill.className = 'pill ' + (c ? c.mode : 'idle');

    if (c) {
      $('clock').textContent = fmtClock(now - c.start);
      $('since').textContent = `Since ${fmtTime(c.start)}`;
      pill.textContent = c.mode === 'work' ? 'Working' : 'On break';
    } else {
      $('clock').textContent = fmtClock(0);
      const started = state.segments.length > 0;
      $('since').textContent = started ? 'Paused — not counting' : 'Press Start to begin tracking';
      pill.textContent = started ? 'Paused' : 'Not started';
    }

    const focus = taskName(state.focusTodoId);
    $('focusTask').innerHTML = focus ? `Focusing on <b>${esc(focus)}</b>` : '';
    renderHeroNext(now);

    let label;
    if (!c) label = state.segments.length ? 'Resume working' : 'Start working';
    else label = c.mode === 'work' ? 'Take a break' : 'Back to work';
    btn.textContent = label;
    btn.classList.toggle('to-break', !!c && c.mode === 'work');
    $('pause').disabled = !c;
  }

  function renderTotals(now) {
    const { w, b, t } = totals(now);
    const wp = pctOf(w, b), bp = t ? 100 - wp : 0;
    $('workTotal').textContent = fmtTotal(w);
    $('breakTotal').textContent = fmtTotal(b);
    $('grandTotal').textContent = fmtTotal(t);
    $('workPct').textContent = `${wp}% of tracked`;
    $('breakPct').textContent = `${bp}% of tracked`;
    $('barWork').style.width = (t ? (w / t) * 100 : 0) + '%';
    $('barBreak').style.width = (t ? (b / t) * 100 : 0) + '%';

    let ratio;
    if (!t) ratio = 'No time tracked yet';
    else if (b < MIN) ratio = w >= MIN ? 'No breaks yet' : 'Just getting started';
    else ratio = `≈ ${(w / b).toFixed(1)} min of work per minute of break`;
    $('ratio').textContent = ratio;

    const c = state.current;
    const icon = !c ? '⏸' : c.mode === 'work' ? '🟢' : '🟠';
    const status = !c ? (state.segments.length ? 'Paused' : 'Work vs Break') : c.mode === 'work' ? 'Working' : 'On break';
    document.title = t ? `${icon} ${status} · ${fmtTotal(w)} work` : 'Work vs Break Timer';
  }

  /** "Now: X until 11:00 · Next: Y at 2:00 PM" under the clock (calendar blocks and Google events). */
  function renderHeroNext(now) {
    const { nowItem, next } = scheduleNowNext(now);
    const parts = [];
    if (nowItem) parts.push(`<span class="hn-k now">Now</span> <b>${esc(nowItem.title)}</b> <span class="muted">until ${esc(clockTime(nowItem.end))}</span>`);
    if (next) parts.push(`<span class="hn-k">Next</span> <b>${esc(next.title)}</b> <span class="muted">${esc(sameDay(next.start, now) ? clockTime(next.start) : fmtWhen(next.start))}</span>`);
    const html = parts.join('<span class="hn-sep"></span>');
    const el = $('heroNext');
    if (el.__html !== html) { el.__html = html; el.innerHTML = html; }
  }

  /** Small timer readout in the tab bar, visible from every view. */
  function renderMiniStatus(now) {
    const c = state.current, el = $('miniStatus');
    el.className = 'mini-status' + (c ? ' ' + c.mode : '');
    const task = c && c.mode === 'work' ? taskName(c.todoId) : null;
    if (c) {
      el.innerHTML = `${c.mode === 'work' ? 'Working' : 'On break'} <span class="mono">${fmtClock(now - c.start)}</span>${task ? ' · ' + esc(task) : ''}`;
    } else {
      el.textContent = state.segments.length ? 'Paused' : 'Not tracking';
    }
  }

  function delButton(key) {
    const isArmed = armed.key === key;
    return `<button class="del${isArmed ? ' armed' : ''}" data-del="${esc(key)}" title="Delete">${isArmed ? 'Delete?' : '✕'}</button>`;
  }

  function renderLog(now) {
    const rows = state.segments.map((s) => ({ ...s, key: `seg:${s.start}:${s.end}` }));
    if (state.current) rows.push({ ...state.current, end: null, key: 'cur' });
    rows.reverse(); // newest first
    $('log').innerHTML = rows.map((r) => {
      const live = r.end === null;
      const end = live ? now : r.end;
      const task = r.mode === 'work' ? taskName(r.todoId) : null;
      return `<li class="${live ? 'live ' + r.mode : ''}" data-seg="${esc(r.key)}" title="Click to change the times">
        <span class="tag ${r.mode}">${modeLabel(r.mode)}</span>
        <span class="range">${esc(fmtTime(r.start))} – <span>${live ? 'now' : esc(fmtTime(end))}</span>${task ? ` · <span class="task">${esc(task)}</span>` : ''}</span>
        <span class="dur mono" ${live ? 'id="liveDur"' : ''}>${fmtDur(end - r.start)}</span>
        ${delButton(r.key)}
      </li>`;
    }).join('');
    $('logEmpty').hidden = rows.length > 0;
  }

  function renderHistory() {
    const h = state.history;
    const rows = h.map((d, i) => ({ ...d, key: `hist:${i}:${d.date}` })).reverse();
    $('history').innerHTML = rows.map((d) => `<li>
        <span class="date">${esc(fmtDate(d.date))}</span>
        <div class="mini" title="${d.pct}% work"><div style="width:${Math.max(0, Math.min(100, d.pct))}%"></div></div>
        <span class="pct">${Math.round(d.pct)}%</span>
        <span class="wt mono">${fmtTotal(d.w)}</span>
        ${delButton(d.key)}
      </li>`).join('');
    $('historyEmpty').hidden = h.length > 0;

    if (h.length) {
      const avg = Math.round(h.reduce((s, d) => s + d.pct, 0) / h.length);
      $('avgFocus').textContent = `${avg}%`;
      $('avgDays').textContent = `over ${h.length} day${h.length === 1 ? '' : 's'}`;
    } else {
      $('avgFocus').textContent = '–';
      $('avgDays').textContent = 'no days saved';
    }
  }

  /**
   * "Focus on" list: open tasks, ordered by what the calendar says —
   * scheduled now, then today's priorities (in order), then later today, then later dates,
   * then the rest (in list order).
   */
  function suggestions(now) {
    const tomorrow = new Date(now); tomorrow.setHours(24, 0, 0, 0);
    return openTodos().map((t, i) => {
      const b = nextBlock(t.id, now);
      let rank = 3, when = '';
      if (b && b.start <= now) { rank = 0; when = `Now · until ${clockTime(b.end)}`; }
      else if (b && b.start < tomorrow.getTime()) { rank = 1; when = `${clockTime(b.start)} – ${clockTime(b.end)}`; }
      else if (b) { rank = 2; when = fmtWhen(b.start); }
      const prio = t.prio !== null ? t.prio : Infinity;
      if (rank > 0 && prio !== Infinity) rank = 0.5;
      return { t, rank, when, prio, key: b ? b.start : Infinity, i };
    }).sort((a, b) => a.rank - b.rank || a.prio - b.prio || a.key - b.key || a.i - b.i);
  }

  function renderFocusPanel(now) {
    const byTask = todayByTask(now);
    const list = suggestions(now);
    const prioIds = prioTodos().map((t) => t.id);
    $('suggest').innerHTML = list.map(({ t, rank, when }) => {
      const spent = taskSpent(t.id, byTask);
      return `<li><button class="sg${state.focusTodoId === t.id ? ' on' : ''}" data-focus="${esc(t.id)}">
        <span class="dot"></span>
        <span class="name">${t.prio !== null ? `<span class="prio-num">#${prioIds.indexOf(t.id) + 1}</span>` : ''}${esc(t.text)}</span>
        ${when ? `<span class="when${rank === 0 ? ' now' : ''}">${esc(when)}</span>` : ''}
        ${spent >= MIN ? `<span class="spent">${fmtTotal(spent)}</span>` : ''}
      </button></li>`;
    }).join('');
    $('suggestEmpty').hidden = list.length > 0;

    // Nudge when the calendar says you should be on something else.
    const sched = scheduledNow(now);
    const hint = $('focusHint');
    if (sched && sched.todoId !== state.focusTodoId) {
      hint.hidden = false;
      hint.innerHTML = `<span>📅 Scheduled now: <b>${esc(blockTitle(sched))}</b></span>
        <button class="btn" data-focus="${esc(sched.todoId)}" data-focus-only="1">Focus on it</button>`;
    } else {
      hint.hidden = true;
      hint.innerHTML = '';
    }
  }

  /** Task picker in "Add missed time". Keeps the current choice when re-rendered. */
  function renderMissedTasks() {
    const sel = $('mTask');
    const keep = sel.value;
    const open = openTodos();
    sel.innerHTML = '<option value="">No task</option>' +
      open.map((t) => `<option value="${esc(t.id)}">${esc(t.text)}</option>`).join('');
    sel.value = open.some((t) => t.id === keep) ? keep : '';
    const isWork = document.querySelector('input[name=mmode]:checked').value === 'work';
    $('mTaskWrap').hidden = !isWork || open.length === 0;
  }

  // ---------- rendering: to-do view ----------
  let editingId = null;

  function todoRow(t, byTask, now) {
    const spent = taskSpent(t.id, byTask);
    const nb = t.done ? null : nextBlock(t.id, now);
    const badges = [];
    if (nb) badges.push(`<span class="badge cal">📅 ${esc(nb.start <= now ? 'Now' : fmtWhen(nb.start))}</span>`);
    if (spent >= MIN) badges.push(`<span class="badge">${fmtTotal(spent)} tracked</span>`);
    const text = editingId === t.id
      ? `<input type="text" class="todo-edit" data-edit-input="${esc(t.id)}" value="${esc(t.text)}" maxlength="200">`
      : `<span class="todo-text${state.focusTodoId === t.id ? ' focused' : ''}" data-edit="${esc(t.id)}">${esc(t.text)}</span>`;
    if (t.done) {
      return `<li class="done">
      <input type="checkbox" data-check="${esc(t.id)}" checked aria-label="Done">
      ${text}
      <span class="badges">${badges.join('')}</span>
      ${delButton('todo:' + t.id)}
    </li>`;
    }
    const inPrio = t.prio !== null;
    return `<li class="movable" data-tid="${esc(t.id)}">
      <span class="drag" data-drag="${esc(t.id)}" title="Drag to reorder or move" aria-hidden="true">⠿</span>
      <input type="checkbox" data-check="${esc(t.id)}" aria-label="Done">
      <span class="todo-main">${inPrio ? `<span class="prio-num">${prioTodos().indexOf(t) + 1}</span>` : ''}${text}</span>
      <span class="badges">${badges.join('')}</span>
      <button class="star" data-star="${esc(t.id)}" title="${inPrio ? 'Back to the bank' : "Add to today's priorities"}">${inPrio ? '★' : '☆'}</button>
      ${delButton('todo:' + t.id)}
    </li>`;
  }

  function renderTodos(now) {
    if (todoDrag) return; // don't pull the rows out from under a drag
    const byTask = todayByTask(now);
    const open = openTodos();
    const prio = prioTodos(), bank = bankTodos();
    const done = state.todos.filter((t) => t.done);
    $('prioList').innerHTML = prio.map((t) => todoRow(t, byTask, now)).join('');
    $('prioEmpty').hidden = prio.length > 0;
    $('todoList').innerHTML = bank.map((t) => todoRow(t, byTask, now)).join('');
    $('todoEmpty').hidden = bank.length > 0;
    $('todoEmpty').textContent = open.length ? "Everything is in today's priorities." : 'No tasks yet. Add one above.';
    $('doneList').innerHTML = done.map((t) => todoRow(t, byTask, now)).join('');
    $('doneWrap').hidden = done.length === 0;
    $('doneSummary').textContent = `Completed (${done.length})`;
    $('todoCount').textContent = `${open.length} open`;
    if (editingId) {
      const inp = document.querySelector(`[data-edit-input="${CSS.escape(editingId)}"]`);
      if (inp && document.activeElement !== inp) { inp.focus(); inp.select(); }
    }
  }

  // ---------- drag tasks between Today's priorities and the bank (pointer events) ----------
  let todoDrag = null;
  function startTodoDrag(e, handle) {
    if (e.button !== undefined && e.button !== 0) return;
    const li = handle.closest('li');
    e.preventDefault();
    const r = li.getBoundingClientRect();
    const ghost = li.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.style.width = r.width + 'px';
    ghost.style.left = r.left + 'px';
    ghost.style.top = r.top + 'px';
    li.parentNode.appendChild(ghost); // inside the list so it keeps the row styles
    li.classList.add('drag-slot');
    document.body.classList.add('dragging');
    todoDrag = { id: handle.dataset.drag, li, ghost, dy: e.clientY - r.top, pid: e.pointerId, moved: false };
  }
  function dropZoneAt(x, y) {
    for (const id of ['prioWrap', 'bankWrap']) {
      const r = $(id).getBoundingClientRect();
      if (y >= r.top - 24 && y <= r.bottom + 24 && x >= r.left - 40 && x <= r.right + 40) return id === 'prioWrap' ? 'prio' : 'bank';
    }
    return null;
  }
  function moveTodoDrag(e) {
    const d = todoDrag;
    if (!d || e.pointerId !== d.pid) return;
    d.moved = true;
    d.ghost.style.top = (e.clientY - d.dy) + 'px';
    const zone = dropZoneAt(e.clientX, e.clientY);
    $('prioWrap').classList.toggle('drop-on', zone === 'prio');
    $('bankWrap').classList.toggle('drop-on', zone === 'bank');
    if (zone) {
      // Move the empty slot to where the task would land.
      const list = zone === 'prio' ? $('prioList') : $('todoList');
      const rows = [...list.children].filter((x) => x !== d.li && x !== d.ghost);
      const before = rows.find((x) => { const r = x.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
      if (before) { if (d.li.nextSibling !== before) list.insertBefore(d.li, before); }
      else if (d.li.parentNode !== list || d.li.nextElementSibling) list.appendChild(d.li);
      $('prioEmpty').hidden = [...$('prioList').children].some((x) => x !== d.ghost);
    }
    // Keep scrolling when dragging near the top or bottom edge.
    if (e.clientY < 70) $('view-todo').scrollBy(0, -12);
    else if (e.clientY > window.innerHeight - 110) $('view-todo').scrollBy(0, 12);
  }
  function endTodoDrag(e, cancel) {
    const d = todoDrag;
    if (!d || (e && e.pointerId !== d.pid)) return;
    todoDrag = null;
    d.ghost.remove();
    document.body.classList.remove('dragging');
    $('prioWrap').classList.remove('drop-on');
    $('bankWrap').classList.remove('drop-on');
    if (!cancel && d.moved) {
      if (d.li.parentNode === $('prioList')) placeTodo(d.id, [...$('prioList').children].indexOf(d.li));
      else placeTodo(d.id, null);
      commit();
    } else {
      renderAll();
    }
  }

  function finishEdit(saveIt) {
    if (!editingId) return;
    const inp = document.querySelector(`[data-edit-input="${CSS.escape(editingId)}"]`);
    const id = editingId;
    editingId = null;
    if (saveIt && inp) renameTodo(id, inp.value);
    commit();
  }

  // ---------- rendering: calendar view ----------
  // Calendar view mode: 'day' | 'week' | 'month'. A display preference, so it isn't part of the data file.
  const CAL_MODE_KEY = 'work-break-timer:calMode';
  let calMode = (() => { try { const m = localStorage.getItem(CAL_MODE_KEY); return ['day', 'week', 'month'].includes(m) ? m : window.innerWidth < 600 ? 'day' : 'week'; } catch (_) { return 'week'; } })();
  let calCursor = Date.now(); // any moment inside the shown day / week / month
  let calFrom = weekStart(calCursor); // midnight of the first column of the time grid
  let calDays = 7;                    // columns in the time grid (1 in day view)
  let calScrolled = false;

  function weekStart(ms) {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // back to Monday
    return d.getTime();
  }
  /** Midnight of the i-th column of the shown time grid (DST-safe). */
  function dayStart(i) {
    const d = new Date(calFrom);
    d.setDate(d.getDate() + i);
    return d.getTime();
  }
  /** Timestamp for `min` minutes after midnight of the day starting at `dayMs`. */
  function atMinute(dayMs, min) {
    const d = new Date(dayMs);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, min).getTime();
  }
  function minuteOfDay(ms, dayMs) {
    if (ms >= atMinute(dayMs, 24 * 60)) return 24 * 60;
    const d = new Date(ms);
    return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
  }
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  /** Side-by-side lanes for overlapping blocks within one day. */
  function layoutLanes(blocks) {
    const out = new Map();
    let cluster = [], lanesEnd = [], clusterEnd = -Infinity;
    const flush = () => {
      for (const [b, lane] of cluster) out.set(b.id, { lane, lanes: lanesEnd.length });
      cluster = []; lanesEnd = []; clusterEnd = -Infinity;
    };
    for (const b of blocks) {
      if (b.start >= clusterEnd) flush();
      let lane = lanesEnd.findIndex((e) => e <= b.start);
      if (lane < 0) { lane = lanesEnd.length; lanesEnd.push(b.end); } else lanesEnd[lane] = b.end;
      cluster.push([b, lane]);
      clusterEnd = Math.max(clusterEnd, b.end);
    }
    flush();
    return out;
  }

  function blockHtml(b, dayMs, lay) {
    const t = todoById(b.todoId);
    const { h, css } = boxStyle(b.start, b.end, dayMs, lay);
    const cls = ['cal-block'];
    if (!t) cls.push('orphan');
    else if (t.done) cls.push('done');
    if (t && state.focusTodoId === t.id) cls.push('focused');
    if (h < 34) cls.push('short');
    const synced = gsync.connected ? (b.gId && !b.dirty ? ' · synced to Google' : ' · waiting to sync') : '';
    return `<div class="${cls.join(' ')}" data-block="${esc(b.id)}" style="${css}"
        title="${esc(blockTitle(b))} · ${esc(clockTime(b.start))} – ${esc(clockTime(b.end))}${synced}">
      <div class="cb-title">${esc(blockTitle(b))}</div>
      <div class="cb-time">${esc(clockTime(b.start))} – ${esc(clockTime(b.end))}</div>
      ${delButton('blk:' + b.id)}
      <div class="rz" data-resize="1"></div>
    </div>`;
  }

  /** Position style shared by blocks and Google events. */
  function boxStyle(start, end, dayMs, lay) {
    const top = (minuteOfDay(start, dayMs) / 60) * HOUR_PX;
    const bottom = (minuteOfDay(Math.min(end, atMinute(dayMs, 24 * 60)), dayMs) / 60) * HOUR_PX;
    const h = Math.max(12, bottom - top - 1);
    const { lane, lanes, inset = 0 } = lay || { lane: 0, lanes: 1 };
    // inset: a task block lying over a Google event leaves the event's left edge showing.
    return { h, css: `top:${top}px;height:${h}px;left:calc(${inset * 100 + (lane / lanes) * 100 * (1 - inset)}% + 2px);width:calc(${(100 / lanes) * (1 - inset)}% - 4px)` };
  }

  /** A Google Calendar event. Click to edit; drag to move; drag the bottom edge to resize. */
  function gEventHtml(g, dayMs, lay) {
    const { h, css } = boxStyle(g.start, g.end, dayMs, lay);
    const time = `${clockTime(g.start)} – ${clockTime(g.end)}`;
    const recur = g.recurringEventId ? '<span class="recur-ico" title="Repeats">↻</span>' : '';
    return `<div class="cal-block gcal${g.editable ? ' editable' : ''}${h < 34 ? ' short' : ''}${g.free ? ' free' : ''}" data-gevent="${esc(g.id)}" style="${css}"
        title="${esc(g.title)} · ${esc(time)}${g.recurringEventId ? ' · repeats' : ''}${g.editable ? '' : ' (view only)'}">
      <div class="cb-title">${esc(g.title)}${recur}</div><div class="cb-time">${esc(time)}</div>
      ${g.editable ? '<div class="rz" data-resize="1"></div>' : ''}</div>`;
  }

  function renderCalendar(now) {
    renderGoogleStatus();
    if (drag) return; // never rebuild under the user's pointer
    document.querySelectorAll('[data-calmode]').forEach((b) => b.classList.toggle('on', b.dataset.calmode === calMode));
    const titles = { day: ['Previous day', 'Next day'], week: ['Previous week', 'Next week'], month: ['Previous month', 'Next month'] }[calMode];
    $('calPrev').title = titles[0];
    $('calNext').title = titles[1];
    const isMonth = calMode === 'month';
    $('calHead').hidden = isMonth;
    $('calScroll').hidden = isMonth;
    $('calMonth').hidden = !isMonth;
    renderCalTasks();
    if (isMonth) { renderMonth(now); return; }

    calDays = calMode === 'day' ? 1 : 7;
    calFrom = calMode === 'day' ? dayOf(calCursor) : weekStart(calCursor);
    $('calHead').classList.toggle('one-day', calDays === 1);
    $('calGrid').classList.toggle('one-day', calDays === 1);
    const today = new Date(now).toDateString();
    const days = [...Array(calDays)].map((_, i) => dayStart(i));
    const weekEnd = dayStart(calDays);
    const lastI = calDays - 1;

    const first = new Date(days[0]), last = new Date(days[lastI]);
    const sameMonth = first.getMonth() === last.getMonth();
    $('calRange').textContent = calDays === 1
      ? first.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
      : sameMonth
        ? `${first.toLocaleDateString([], { month: 'long' })} ${first.getDate()} – ${last.getDate()}, ${last.getFullYear()}`
        : `${first.toLocaleDateString([], { month: 'short', day: 'numeric' })} – ${last.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${last.getFullYear()}`;

    $('calHead').innerHTML = '<div></div>' + days.map((d, i) => {
      const dt = new Date(d);
      const next = i < lastI ? days[i + 1] : weekEnd;
      const allDay = googleEvents.filter((g) => g.allDay && g.start < next && g.end > d);
      return `<div class="cal-dh${dt.toDateString() === today ? ' today' : ''}">
        ${esc(dt.toLocaleDateString([], { weekday: 'short' }))}<b>${dt.getDate()}</b>
        ${allDay.map((g) => `<span class="cal-allday" data-gevent="${esc(g.id)}" title="${esc(g.title)}">${esc(g.title)}${g.recurringEventId ? ' ↻' : ''}</span>`).join('')}</div>`;
    }).join('');

    const gridH = 24 * HOUR_PX;
    const hours = [...Array(24)].map((_, h) => h === 0 ? '' :
      `<span style="top:${h * HOUR_PX}px">${esc(new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' }))}</span>`).join('');

    const inWeek = state.blocks.filter((b) => b.start < weekEnd && b.end > days[0]);
    const gInWeek = googleEvents.filter((g) => !g.allDay && g.start < weekEnd && g.end > days[0]);
    const cols = days.map((d, i) => {
      const next = i < lastI ? days[i + 1] : weekEnd;
      const mine = inWeek.filter((b) => b.start >= d && b.start < next);
      const gMine = gInWeek.filter((g) => g.start >= d && g.start < next);
      // Google events and task blocks each get their own lanes. Task blocks lie on top of the events
      // (so a long "Work 8–5" stays full width underneath the tasks planned inside it).
      const order = (a, b) => a.start - b.start || b.end - a.end;
      const lay = layoutLanes(gMine.map((g) => ({ id: 'g:' + g.id, start: g.start, end: g.end })).sort(order));
      const bLay = layoutLanes(mine.map((b) => ({ id: b.id, start: b.start, end: b.end })).sort(order));
      for (const b of mine) {
        const l = bLay.get(b.id);
        if (l && gMine.some((g) => g.start < b.end && g.end > b.start)) l.inset = 0.12;
        lay.set(b.id, l);
      }
      const isToday = new Date(d).toDateString() === today;
      const nowLine = isToday ? `<div class="now-line" style="top:${(minuteOfDay(now, d) / 60) * HOUR_PX}px"></div>` : '';
      const wd = new Date(d).getDay();
      return `<div class="cal-day${isToday ? ' today' : ''}${wd === 0 || wd === 6 ? ' weekend' : ''}" data-day="${i}" style="height:${gridH}px">
        ${gMine.map((g) => gEventHtml(g, d, lay.get('g:' + g.id))).join('')}
        ${mine.map((b) => blockHtml(b, d, lay.get(b.id))).join('')}${nowLine}</div>`;
    }).join('');
    $('calGrid').innerHTML = `<div class="cal-gutter" style="height:${gridH}px">${hours}</div>${cols}`;
  }

  function renderCalTasks() {
    // Today's priorities first (numbered in the corner), then the bank.
    const prio = prioTodos();
    const open = [...prio, ...bankTodos()];
    $('calTasks').innerHTML = open.map((t, i) =>
      `<div class="cal-chip${state.focusTodoId === t.id ? ' focused' : ''}${i < prio.length ? ' prio' : ''}" data-chip="${esc(t.id)}">${
        i < prio.length ? `<span class="chip-num" title="Priority ${i + 1}">${i + 1}</span>` : ''}${esc(t.text)}</div>`).join('');
    $('calTasksEmpty').hidden = open.length > 0;
  }

  /** Month grid: Monday-first weeks covering the month. Click a date for its day view, an event to edit it. */
  const MONTH_ITEMS = 3; // items shown per cell before "+N more"
  function renderMonth(now) {
    const c = new Date(calCursor);
    const monthStart = new Date(c.getFullYear(), c.getMonth(), 1).getTime();
    const nextMonth = new Date(c.getFullYear(), c.getMonth() + 1, 1).getTime();
    const gridStart = weekStart(monthStart);
    const weeks = Math.ceil(daysBetween(gridStart, nextMonth) / 7);
    $('calRange').textContent = new Date(monthStart).toLocaleDateString([], { month: 'long', year: 'numeric' });
    const today = new Date(now).toDateString();

    const head = [...Array(7)].map((_, i) => `<div class="cm-wd">${esc(new Date(addDays(gridStart, i)).toLocaleDateString([], { weekday: 'short' }))}</div>`).join('');
    const cells = [];
    for (let i = 0; i < weeks * 7; i++) {
      const d = addDays(gridStart, i), next = addDays(d, 1);
      const dt = new Date(d);
      const items = [
        ...googleEvents.filter((g) => g.allDay && g.start < next && g.end > d).map((g) => ({ g, allDay: true, start: g.start })),
        ...googleEvents.filter((g) => !g.allDay && g.start >= d && g.start < next).map((g) => ({ g, start: g.start })),
        ...state.blocks.filter((b) => b.start >= d && b.start < next).map((b) => ({ b, start: b.start })),
      ].sort((x, y) => (y.allDay ? 1 : 0) - (x.allDay ? 1 : 0) || x.start - y.start);
      const shown = items.length > MONTH_ITEMS + 1 ? items.slice(0, MONTH_ITEMS) : items;
      const more = items.length - shown.length;
      const html = shown.map((it) => {
        if (it.b) {
          const t = todoById(it.b.todoId);
          return `<div class="cm-item blk${t && t.done ? ' done' : ''}" data-mday="${d}" title="${esc(blockTitle(it.b))} · ${esc(clockTime(it.b.start))} – ${esc(clockTime(it.b.end))}"><span class="cm-dot"></span><span class="cm-t">${esc(clockTime(it.b.start))}</span> ${esc(blockTitle(it.b))}</div>`;
        }
        const g = it.g;
        if (it.allDay) return `<div class="cm-item gall" data-gevent="${esc(g.id)}" title="${esc(g.title)}">${esc(g.title)}${g.recurringEventId ? ' ↻' : ''}</div>`;
        return `<div class="cm-item g" data-gevent="${esc(g.id)}" title="${esc(g.title)} · ${esc(clockTime(g.start))} – ${esc(clockTime(g.end))}"><span class="cm-dot"></span><span class="cm-t">${esc(clockTime(g.start))}</span> ${esc(g.title)}${g.recurringEventId ? ' ↻' : ''}</div>`;
      }).join('');
      const out = d < monthStart || d >= nextMonth;
      const wd = dt.getDay();
      cells.push(`<div class="cm-cell${out ? ' out' : ''}${dt.toDateString() === today ? ' today' : ''}${wd === 0 || wd === 6 ? ' weekend' : ''}" data-mcell="${d}">
        <button class="cm-date" data-mday="${d}" title="Open this day">${dt.getDate() === 1 ? esc(dt.toLocaleDateString([], { month: 'short' })) + ' ' : ''}${dt.getDate()}</button>
        ${html}${more ? `<button class="cm-more" data-mday="${d}">+${more} more</button>` : ''}</div>`);
    }
    $('calMonth').innerHTML = `<div class="cm-head">${head}</div><div class="cm-grid" style="grid-template-rows:repeat(${weeks}, minmax(92px, 1fr))">${cells.join('')}</div>`;
  }

  function setCalMode(mode) {
    if (!['day', 'week', 'month'].includes(mode)) return;
    calMode = mode;
    try { localStorage.setItem(CAL_MODE_KEY, mode); } catch (_) { /* ignore */ }
    renderCalendar(Date.now());
    if (mode !== 'month') scrollCalToNow();
  }

  /** Step back or forward one day, week or month. */
  function calStep(dir) {
    if (calMode === 'day') calCursor = addDays(dayOf(calCursor), dir);
    else if (calMode === 'week') calCursor = addDays(weekStart(calCursor), 7 * dir);
    else { const c = new Date(calCursor); calCursor = new Date(c.getFullYear(), c.getMonth() + dir, 1).getTime(); }
    renderCalendar(Date.now());
  }

  /** Scroll the time grid to around now (at most from 8 AM). */
  function scrollCalToNow() {
    const h = new Date().getHours();
    $('calScroll').scrollTop = Math.max(0, Math.min(h - 2, 8)) * HOUR_PX;
  }

  /** Clicks in the month grid: a date or "+N more" opens that day; an empty spot starts an all-day event. */
  function onMonthClick(e) {
    const dayBtn = e.target.closest('[data-mday]');
    if (dayBtn) {
      calCursor = Number(dayBtn.dataset.mday);
      setCalMode('day');
      return;
    }
    if (e.target.closest('[data-gevent]')) return; // handled by the pointer code (opens the editor)
    const cell = e.target.closest('[data-mcell]');
    if (cell) {
      const d = Number(cell.dataset.mcell);
      openEventEditor(null, { start: d, end: addDays(d, 1), allDay: true });
    }
  }

  // ---------- calendar drag & drop (pointer events) ----------
  /**
   * drag = { kind: 'new'|'move'|'resize', todoId?, id?, el?, dur (min), offset (min),
   *          x0, y0, moved, target: {day, startMin} | {endMin} }
   */
  let drag = null;
  let ghost = null, preview = null;

  function dayAtPoint(x) {
    for (const el of document.querySelectorAll('#calGrid .cal-day')) {
      const r = el.getBoundingClientRect();
      if (x >= r.left && x < r.right) return { el, r, day: Number(el.dataset.day) };
    }
    return null;
  }
  const snap = (min) => Math.round(min / SNAP_MIN) * SNAP_MIN;
  const minuteAtY = (r, y) => ((y - r.top) / HOUR_PX) * 60;

  function insideScroll(y) {
    const r = $('calScroll').getBoundingClientRect();
    return y >= r.top && y <= r.bottom;
  }

  /** Scroll the grid when dragging near its top/bottom edge (only while over the grid itself). */
  function autoScroll(x, y) {
    const sc = $('calScroll'), r = sc.getBoundingClientRect();
    if (x < r.left || x > r.right) return;
    if (y < r.top + 36) sc.scrollTop -= 14;
    else if (y > r.bottom - 36) sc.scrollTop += 14;
  }

  function onCalPointerDown(e) {
    if (e.button !== 0) return;
    const chip = e.target.closest('[data-chip]');
    const blockEl = e.target.closest('[data-block]');
    const gEl = e.target.closest('[data-gevent]');
    const emptyDay = !chip && !blockEl && !gEl && e.target.closest('#calGrid .cal-day');
    if (chip) {
      drag = { kind: 'new', todoId: chip.dataset.chip, dur: DEFAULT_BLOCK_MIN, offset: 0 };
    } else if (gEl) {
      const g = googleEvents.find((x) => x.id === gEl.dataset.gevent);
      if (!g) return;
      if (g.allDay || !g.editable || !gEl.classList.contains('cal-block')) {
        drag = { kind: 'gclick', g }; // all-day chips and view-only events: click to open
      } else {
        const dayEl = gEl.parentElement;
        const dayMs = dayStart(Number(dayEl.dataset.day));
        const startMin = minuteOfDay(g.start, dayMs);
        const dur = Math.max(SNAP_MIN, Math.round((g.end - g.start) / MIN));
        drag = e.target.closest('[data-resize]')
          ? { kind: 'resize', g, el: gEl, startMin, dayMs }
          : { kind: 'move', g, el: gEl, dur, offset: minuteAtY(dayEl.getBoundingClientRect(), e.clientY) - startMin };
      }
    } else if (emptyDay) {
      // Drag down an empty column to pick a time range for a new event (a click picks one hour).
      const r = emptyDay.getBoundingClientRect();
      const anchor = clamp(Math.floor(minuteAtY(r, e.clientY) / SNAP_MIN) * SNAP_MIN, 0, 24 * 60 - SNAP_MIN);
      drag = { kind: 'create', dayEl: emptyDay, day: Number(emptyDay.dataset.day), anchor };
    } else if (blockEl && !e.target.closest('.del')) {
      const b = state.blocks.find((x) => x.id === blockEl.dataset.block);
      if (!b) return;
      const dayEl = blockEl.parentElement;
      const dayMs = dayStart(Number(dayEl.dataset.day));
      const startMin = minuteOfDay(b.start, dayMs);
      const dur = Math.max(SNAP_MIN, Math.round((b.end - b.start) / MIN));
      if (e.target.closest('[data-resize]')) {
        drag = { kind: 'resize', id: b.id, el: blockEl, startMin, dayMs };
      } else {
        drag = { kind: 'move', id: b.id, el: blockEl, dur, offset: minuteAtY(dayEl.getBoundingClientRect(), e.clientY) - startMin };
      }
    } else {
      return;
    }
    e.preventDefault();
    Object.assign(drag, { x0: e.clientX, y0: e.clientY, moved: false, target: null });
    window.addEventListener('pointermove', onDragMove);
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', cancelDrag);
  }

  function onDragMove(e) {
    if (!drag) return;
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 4) return;
      drag.moved = true;
      disarm();
      document.body.classList.add('dragging-any');
      if (drag.kind === 'new') {
        ghost = document.createElement('div');
        ghost.className = 'drag-ghost';
        ghost.textContent = taskName(drag.todoId) || '';
        document.body.appendChild(ghost);
      } else if (drag.el) {
        drag.el.classList.add('dragging');
      }
    }
    if (drag.kind === 'gclick') return;
    autoScroll(e.clientX, e.clientY);

    if (drag.kind === 'create') {
      const r = drag.dayEl.getBoundingClientRect();
      const cur = clamp(Math.floor(minuteAtY(r, e.clientY) / SNAP_MIN) * SNAP_MIN, 0, 24 * 60 - SNAP_MIN);
      const s = Math.min(drag.anchor, cur), en = Math.max(drag.anchor, cur) + SNAP_MIN;
      if (!preview) {
        preview = document.createElement('div');
        preview.className = 'cal-block preview new-event';
        drag.dayEl.appendChild(preview);
      }
      const dayMs = dayStart(drag.day);
      Object.assign(preview.style, { top: (s / 60) * HOUR_PX + 'px', height: ((en - s) / 60) * HOUR_PX - 1 + 'px', left: '2px', width: 'calc(100% - 4px)' });
      preview.innerHTML = `<div class="cb-title">New event</div><div class="cb-time">${esc(clockTime(atMinute(dayMs, s)))} – ${esc(clockTime(atMinute(dayMs, en)))}</div>`;
      drag.target = { s, e: en };
    } else if (drag.kind === 'new') {
      ghost.style.left = e.clientX + 12 + 'px';
      ghost.style.top = e.clientY + 12 + 'px';
      const hit = insideScroll(e.clientY) ? dayAtPoint(e.clientX) : null;
      if (!hit) { removePreview(); drag.target = null; return; }
      const startMin = clamp(snap(minuteAtY(hit.r, e.clientY)), 0, 24 * 60 - drag.dur);
      if (!preview) {
        preview = document.createElement('div');
        preview.className = 'cal-block preview';
      }
      if (preview.parentElement !== hit.el) hit.el.appendChild(preview);
      const s = atMinute(dayStart(hit.day), startMin), en = atMinute(dayStart(hit.day), startMin + drag.dur);
      Object.assign(preview.style, { top: (startMin / 60) * HOUR_PX + 'px', height: (drag.dur / 60) * HOUR_PX - 1 + 'px', left: '2px', width: 'calc(100% - 4px)' });
      preview.innerHTML = `<div class="cb-title">${esc(taskName(drag.todoId) || '')}</div><div class="cb-time">${esc(clockTime(s))} – ${esc(clockTime(en))}</div>`;
      drag.target = { day: hit.day, startMin };
    } else if (drag.kind === 'move') {
      const hit = dayAtPoint(e.clientX);
      if (!hit) return;
      const startMin = clamp(snap(minuteAtY(hit.r, e.clientY) - drag.offset), 0, 24 * 60 - drag.dur);
      if (drag.el.parentElement !== hit.el) hit.el.appendChild(drag.el);
      Object.assign(drag.el.style, { top: (startMin / 60) * HOUR_PX + 'px', left: '2px', width: 'calc(100% - 4px)' });
      const s = atMinute(dayStart(hit.day), startMin);
      const t = drag.el.querySelector('.cb-time');
      if (t) t.textContent = `${clockTime(s)} – ${clockTime(s + drag.dur * MIN)}`;
      drag.target = { day: hit.day, startMin };
    } else if (drag.kind === 'resize') {
      const r = drag.el.parentElement.getBoundingClientRect();
      const endMin = clamp(snap(minuteAtY(r, e.clientY)), drag.startMin + SNAP_MIN, 24 * 60);
      drag.el.style.height = ((endMin - drag.startMin) / 60) * HOUR_PX - 1 + 'px';
      drag.el.classList.toggle('short', ((endMin - drag.startMin) / 60) * HOUR_PX < 34);
      const t = drag.el.querySelector('.cb-time');
      if (t) t.textContent = `${clockTime(atMinute(drag.dayMs, drag.startMin))} – ${clockTime(atMinute(drag.dayMs, endMin))}`;
      drag.target = { endMin };
    }
  }

  function onDragEnd() {
    const d = drag;
    cancelDrag();
    if (!d) return;
    // Google events: a click opens the editor, a drag moves or resizes.
    if (d.g) {
      if (!d.moved || !d.target || d.kind === 'gclick') { renderCalendar(Date.now()); openEventEditor(d.g); return; }
      let start = d.g.start, end = d.g.end;
      if (d.kind === 'move') {
        start = atMinute(dayStart(d.target.day), d.target.startMin);
        end = start + d.dur * MIN;
      } else {
        end = atMinute(d.dayMs, d.target.endMin);
      }
      moveGEvent(d.g, start, end);
      return;
    }
    if (d.kind === 'create') {
      const dayMs = dayStart(d.day);
      const s = d.moved && d.target ? d.target.s : d.anchor;
      const en = d.moved && d.target ? d.target.e : Math.min(d.anchor + 60, 24 * 60);
      renderCalendar(Date.now());
      openEventEditor(null, { start: atMinute(dayMs, s), end: atMinute(dayMs, en) });
      return;
    }
    if (!d.moved || !d.target) { renderCalendar(Date.now()); return; }
    if (d.kind === 'new') {
      const t = todoById(d.todoId);
      if (!t) return renderCalendar(Date.now());
      const start = atMinute(dayStart(d.target.day), d.target.startMin);
      state.blocks.push({ id: uid(), todoId: t.id, title: t.text, start, end: atMinute(dayStart(d.target.day), d.target.startMin + d.dur) });
    } else {
      const b = state.blocks.find((x) => x.id === d.id);
      if (!b) return renderCalendar(Date.now());
      if (d.kind === 'move') {
        const dayMs = dayStart(d.target.day);
        b.start = atMinute(dayMs, d.target.startMin);
        b.end = atMinute(dayMs, d.target.startMin + d.dur);
      } else {
        b.end = atMinute(d.dayMs, d.target.endMin);
      }
      markBlockChanged(b);
    }
    commit();
    scheduleSync();
  }

  /** Stop dragging. Called with the event on pointercancel, which also restores the grid. */
  function cancelDrag(e) {
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', cancelDrag);
    document.body.classList.remove('dragging-any');
    if (ghost) { ghost.remove(); ghost = null; }
    removePreview();
    drag = null;
    if (e && e.type === 'pointercancel') renderCalendar(Date.now());
  }
  function removePreview() {
    if (preview) { preview.remove(); preview = null; }
  }

  // ---------- Google Calendar two-way sync ----------
  /*
   * Order of one sync:
   *  1. delete in Google what was deleted here (state.gDeleted)
   *  2. list Google events in [now-30d, now+120d]
   *  3. adopt: a block without gId whose event already exists (matched by wbtBlockId) takes that id
   *  4. pull: for synced, unchanged blocks apply Google's times, or delete the block if its event is gone
   *  5. push: insert new blocks, patch changed ones (local changes win over Google's)
   *  6. everything else in the list is shown as a read-only Google event
   * block.dirty is a counter, so an edit made while a request is in flight is not lost.
   */
  const G_PAST = 30 * DAY, G_FUTURE = 120 * DAY, G_INTERVAL = 5 * MIN;
  const gsync = { available: false, connected: false, clientId: '', busy: false, again: false, last: 0, error: '', timer: null };
  let googleEvents = []; // { id, title, start, end, allDay, free }

  async function gcall(fn, ...args) {
    const r = await window.gcal[fn](...args);
    if (!r || !r.ok) {
      const e = new Error((r && r.message) || 'Google request failed');
      e.code = r && r.code;
      e.status = r && r.status;
      throw e;
    }
    return r.data;
  }
  function markBlockChanged(b) { b.dirty = (b.dirty || 0) + 1; }
  function tombstone(b) { if (b.gId && !state.gDeleted.includes(b.gId)) state.gDeleted.push(b.gId); }
  function scheduleSync(delay = 1500) {
    if (!gsync.connected) return;
    clearTimeout(gsync.timer);
    gsync.timer = setTimeout(googleSync, delay);
  }
  const eventFor = (b) => ({ summary: blockTitle(b), start: b.start, end: b.end, blockId: b.id });
  /** 'YYYY-MM-DD' (all-day) → local midnight. */
  function parseDay(s) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d).getTime();
  }
  function toGEvent(ev) {
    const s = ev.start || {}, e = ev.end || {};
    const base = {
      id: ev.id,
      title: ev.summary || '(No title)',
      summary: ev.summary || '',
      description: ev.description || '',
      location: ev.location || '',
      free: ev.transparent,
      editable: ev.editable !== false,
      recurringEventId: ev.recurringEventId || null,
      originalStart: ev.originalStartTime || null,
      blockId: ev.blockId || null,
    };
    if (s.dateTime && e.dateTime) return { ...base, start: Date.parse(s.dateTime), end: Date.parse(e.dateTime), allDay: false };
    if (s.date && e.date) return { ...base, start: parseDay(s.date), end: parseDay(e.date), allDay: true };
    return null;
  }

  async function googleSync() {
    if (!gsync.connected) return;
    if (gsync.busy) { gsync.again = true; return; }
    clearTimeout(gsync.timer);
    gsync.busy = true;
    gsync.error = '';
    renderGoogleStatus();
    try {
      // 1. Deletions made here.
      for (const id of [...state.gDeleted]) {
        await gcall('remove', id);
        state.gDeleted = state.gDeleted.filter((x) => x !== id);
      }

      // 2. What's in Google now.
      const now = Date.now();
      const tMin = now - G_PAST, tMax = now + G_FUTURE;
      const events = await gcall('list', new Date(tMin).toISOString(), new Date(tMax).toISOString());
      const byId = new Map(events.map((ev) => [ev.id, ev]));
      const byBlock = new Map(events.filter((ev) => ev.blockId).map((ev) => [ev.blockId, ev]));

      // 3. Adopt events this app already created (e.g. after reconnecting) instead of duplicating them.
      for (const b of state.blocks) {
        const ev = !b.gId && byBlock.get(b.id);
        if (ev) { b.gId = ev.id; b.gUpdated = ev.updated; markBlockChanged(b); }
      }
      // Two devices that uploaded the same block at the same moment leave a second event behind:
      // keep the one the block points at and delete the other.
      const blockById = new Map(state.blocks.map((b) => [b.id, b]));
      for (const ev of events) {
        const b = ev.blockId && blockById.get(ev.blockId);
        if (b && b.gId && b.gId !== ev.id && byId.has(b.gId) && !state.gDeleted.includes(ev.id)) {
          state.gDeleted.push(ev.id);
          byId.delete(ev.id);
          scheduleSync(500);
        }
      }

      // 4. Pull changes made in Google to blocks that weren't changed here.
      for (const b of [...state.blocks]) {
        if (!b.gId || b.dirty) continue;
        const ev = byId.get(b.gId);
        if (!ev) {
          // Deleted in Google → delete here (only if it's inside the range we listed).
          if (b.end > tMin && b.start < tMax) state.blocks = state.blocks.filter((x) => x !== b);
          continue;
        }
        if (ev.updated !== b.gUpdated && ev.start.dateTime && ev.end.dateTime) {
          b.start = Date.parse(ev.start.dateTime);
          b.end = Date.parse(ev.end.dateTime);
          b.gUpdated = ev.updated;
        }
      }

      // 5. Push new and changed blocks.
      for (const b of [...state.blocks]) {
        if (b.end < tMin) continue;
        if (b.gId && !b.dirty) continue;
        const rev = b.dirty || 0;
        let ev = null;
        if (b.gId) {
          try {
            ev = await gcall('patch', b.gId, eventFor(b));
          } catch (e) {
            if (e.status !== 404 && e.status !== 410) throw e;
            ev = null; // its event was deleted in Google while we also changed it here: re-create it
          }
        }
        if (!ev) ev = await gcall('insert', eventFor(b));
        if (!state.blocks.includes(b)) { // deleted here while uploading
          state.gDeleted.push(ev.id);
          continue;
        }
        b.gId = ev.id;
        b.gUpdated = ev.updated;
        if ((b.dirty || 0) === rev) delete b.dirty;
      }

      // 6. Everyone else's events, shown read-only.
      const mine = new Set(state.blocks.map((b) => b.gId).filter(Boolean));
      googleEvents = events
        .filter((ev) => !mine.has(ev.id) && ev.status !== 'cancelled')
        .map(toGEvent)
        .filter(Boolean);
      gsync.last = Date.now();
    } catch (e) {
      console.error('Google sync failed', e);
      gsync.error = e.message || 'Sync failed';
      if (e.code === 'reauth' || e.code === 'not_connected') gsync.connected = false;
    } finally {
      gsync.busy = false;
      save();
      renderAll();
      if (gsync.again) { gsync.again = false; scheduleSync(300); }
    }
  }

  function renderGoogleStatus() {
    const btn = $('gBtn'), st = $('gStatus'), sync = $('gSyncBtn');
    if (!gsync.available) { btn.hidden = st.hidden = sync.hidden = true; return; }
    btn.hidden = false;
    btn.textContent = gsync.connected ? 'Google Calendar' : (gsync.error ? 'Reconnect Google' : 'Connect Google Calendar');
    btn.classList.toggle('connected', gsync.connected);
    sync.hidden = !gsync.connected;
    sync.disabled = gsync.busy;
    sync.classList.toggle('spinning', gsync.busy);
    st.hidden = false;
    st.className = 'g-status' + (gsync.error ? ' err' : '');
    st.title = gsync.error || '';
    st.textContent = gsync.busy ? 'Syncing…'
      : gsync.error ? '⚠ ' + gsync.error
      : gsync.connected && gsync.last ? `Synced ${clockTime(gsync.last)}` : '';
  }

  function openGoogle() {
    if (window.gcal && window.gcal.web) { openSync(); return; } // phone: Google goes through the sync script
    $('gSetup').hidden = gsync.connected;
    $('gConnected').hidden = !gsync.connected;
    // The secret field is kept between attempts (in this window only, never saved until sign-in succeeds).
    if (!$('gClientId').value) $('gClientId').value = gsync.clientId || '';
    setMsg($('gMsg'), gsync.error && !gsync.connected ? gsync.error : '', gsync.error ? 'err' : '');
    openModal('googleModal');
  }

  let gAttempt = 0;
  async function connectGoogle() {
    const clientId = $('gClientId').value.trim(), clientSecret = $('gClientSecret').value.trim();
    if (!clientId || !clientSecret) return setMsg($('gMsg'), 'Paste both the Client ID and the Client secret.', 'err');
    // Clicking Connect again always starts a fresh sign-in (the old one is cancelled).
    const attempt = ++gAttempt;
    setMsg($('gMsg'), 'A Google sign-in page opened in your browser. Finish there, then come back. (Closed it by mistake? Click Connect again.)', '');
    $('gConnect').textContent = 'Connect again';
    try {
      const s = await gcall('connect', { clientId, clientSecret });
      if (attempt !== gAttempt) return;
      gsync.connected = s.connected;
      gsync.clientId = s.clientId;
      gsync.error = '';
      $('gClientSecret').value = '';
      closeModal();
      toast('Connected to Google Calendar');
      googleSync();
    } catch (e) {
      if (attempt !== gAttempt || e.code === 'cancelled') return; // superseded by a newer attempt
      setMsg($('gMsg'), e.message, 'err');
    } finally {
      if (attempt === gAttempt) $('gConnect').textContent = 'Connect';
    }
  }

  /** Closing the window gives up on a sign-in still waiting in the browser. */
  function cancelGoogleSignIn() {
    if (!gsync.available || gsync.connected) return;
    gAttempt++;
    $('gConnect').textContent = 'Connect';
    window.gcal.cancel();
  }

  async function disconnectGoogle() {
    try { await gcall('disconnect'); } catch (e) { console.error(e); }
    clearTimeout(gsync.timer);
    gsync.connected = false;
    gsync.error = '';
    googleEvents = [];
    // Forget the links so a later connection (maybe another account) never deletes blocks here.
    // Reconnecting the same account re-links them by wbtBlockId instead of duplicating.
    for (const b of state.blocks) { delete b.gId; delete b.gUpdated; delete b.dirty; }
    state.gDeleted = [];
    closeModal();
    commit();
    toast('Disconnected from Google Calendar');
  }

  async function initGoogle() {
    gsync.available = !!window.gcal;
    if (!gsync.available) return renderGoogleStatus();
    try {
      const s = await gcall('status');
      gsync.connected = s.connected;
      gsync.clientId = s.clientId;
      if (s.lost) gsync.error = 'Saved Google sign-in could not be read. Connect again.';
    } catch (e) {
      gsync.error = e.message;
    }
    renderGoogleStatus();
    if (gsync.connected) googleSync();
    setInterval(() => scheduleSync(0), G_INTERVAL);
  }

  // ---------- phone sync: a shared copy in your Google Drive, through your sync script ----------
  /*
   * Every device keeps the copy it last agreed on (CloudApi.base) and merges three ways
   * (SyncMerge.merge): edits made on different devices all survive; the same record edited on
   * two devices keeps the edit of whichever synced last. The script only saves when nobody else
   * saved in between (version check), otherwise we merge with the newer copy and try again.
   */
  const CLOUD_INTERVAL = 30 * SEC;
  const Cloud = window.CloudApi || null, Merge = window.SyncMerge || null;
  const cloud = { busy: false, again: false, timer: null, last: 0, error: '', applying: false };
  const cloudOn = () => !!(Cloud && Merge && Cloud.configured());

  function scheduleCloud(delay = 1500) {
    if (!cloudOn() || cloud.applying) return;
    clearTimeout(cloud.timer);
    cloud.timer = setTimeout(cloudSync, delay);
  }

  /** Take in what other devices changed, without triggering another upload for it. */
  function applyMerged(merged) {
    cloud.applying = true;
    try {
      state = merged;
      // A block that just arrived may already be in the Google list as a plain event: show it once.
      const gIds = new Set(state.blocks.map((b) => b.gId).filter(Boolean));
      const ids = new Set(state.blocks.map((b) => b.id));
      googleEvents = googleEvents.filter((g) => !gIds.has(g.id) && !(g.blockId && ids.has(g.blockId)));
      save();
      renderAll();
    } finally {
      cloud.applying = false;
    }
    scheduleSync(2000); // new or moved blocks may need to go to Google
  }

  async function cloudSync() {
    if (!cloudOn()) return;
    if (cloud.busy) { cloud.again = true; return; }
    clearTimeout(cloud.timer);
    cloud.busy = true;
    renderSyncStatus();
    try {
      const base = Cloud.base();
      let r = await Cloud.call('pull', { have: base ? base.version : null });
      for (let tries = 0; ; tries++) {
        if (tries > 4) throw new Error('Sync kept colliding with another device. It will try again shortly.');
        const remote = r.same ? base.state : r.state;
        const merged = normalize(Merge.merge(base && base.state, state, remote));
        if (!Merge.sameShared(merged, state)) applyMerged(merged);
        const mine = Merge.shared(state);
        if (remote && Merge.sameShared(mine, remote)) {
          Cloud.setBase({ version: r.version, state: mine });
          break;
        }
        const res = await Cloud.call('push', { state: mine, base: r.version });
        if (!res.conflict) {
          Cloud.setBase({ version: res.version, state: mine });
          break;
        }
        r = res; // another device saved in between: merge with its copy and try again
      }
      cloud.last = Date.now();
      cloud.error = '';
    } catch (e) {
      console.error('Phone sync failed', e);
      cloud.error = e.message || 'Sync failed';
    } finally {
      cloud.busy = false;
      renderSyncStatus();
      if (cloud.again) { cloud.again = false; scheduleCloud(300); }
    }
  }

  function renderSyncStatus() {
    const btn = $('syncBtn');
    if (!btn) return;
    btn.hidden = !Cloud;
    btn.classList.toggle('err', !!cloud.error);
    btn.textContent = !cloudOn() ? 'Phone sync'
      : cloud.busy ? 'Syncing…'
      : cloud.error ? '⚠ Phone sync'
      : cloud.last ? `Synced ${clockTime(cloud.last)}` : 'Phone sync';
    btn.title = cloud.error || (cloudOn() ? 'Synced with your other devices through your Google Drive' : 'Use this timer on your phone too');
  }

  function openSync() {
    const s = Cloud.settings();
    $('syncUrl').value = s.url;
    $('syncKey').value = s.key;
    $('syncOff').hidden = !cloudOn();
    $('syncSave').textContent = cloudOn() ? 'Save & sync now' : 'Save & sync';
    setMsg($('syncMsg'), cloud.error ? cloud.error : cloudOn() && cloud.last ? `Last synced ${clockTime(cloud.last)}.` : '', cloud.error ? 'err' : '');
    openModal('syncModal');
  }

  async function saveSync() {
    try {
      Cloud.save({ url: $('syncUrl').value, key: $('syncKey').value });
    } catch (e) {
      return setMsg($('syncMsg'), e.message, 'err');
    }
    setMsg($('syncMsg'), 'Checking…', '');
    $('syncSave').disabled = true;
    try {
      await Cloud.call('ping');
    } catch (e) {
      $('syncSave').disabled = false;
      return setMsg($('syncMsg'), e.code === 'auth' ? "The script answered, but the sync key doesn't match. Copy it again from the script log." : e.message, 'err');
    }
    $('syncSave').disabled = false;
    closeModal();
    toast('Phone sync is on');
    await cloudSync();
    if (window.gcal && window.gcal.web) { // on the phone this also connects Google Calendar
      gsync.connected = true;
      gsync.error = '';
      googleSync();
    }
    renderSyncStatus();
  }

  function turnOffSync() {
    Cloud.clear();
    clearTimeout(cloud.timer);
    cloud.error = '';
    cloud.last = 0;
    if (window.gcal && window.gcal.web) { gsync.connected = false; googleEvents = []; }
    closeModal();
    renderAll();
    renderSyncStatus();
    toast('Phone sync is off on this device');
  }

  function initCloud() {
    renderSyncStatus();
    if (!Cloud) return;
    if (cloudOn()) cloudSync();
    // The desktop keeps syncing while hidden (its compact widget shows the data); a phone only while open.
    setInterval(() => { if (window.store || !document.hidden) scheduleCloud(0); }, CLOUD_INTERVAL);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleCloud(0); });
  }

  // ---------- Google events: create / edit / move / delete, with recurrence ----------
  /*
   * Google is the source of truth for these events; every change goes straight to the API and then
   * googleSync() refreshes the grid. Recurring events follow Google's model:
   *   this       → PATCH/DELETE the occurrence's own id (Google keeps it as an exception)
   *   all        → PATCH/DELETE the series' master (recurringEventId); time changes shift the master
   *   following  → end the old series the moment before this occurrence (RRULE UNTIL) and
   *                insert a new series starting here
   */
  const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
  const ymd = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const dayOf = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const addDays = (ms, n) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };
  const daysBetween = (a, b) => Math.round((dayOf(b) - dayOf(a)) / DAY);
  const gStartMs = (o) => (o && o.dateTime ? Date.parse(o.dateTime) : o && o.date ? parseDay(o.date) : NaN);
  const utcStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); // 20261206T045959Z
  const isRRule = (l) => /^RRULE[:;]/i.test(l);

  function ruleParts(line) {
    const i = line.indexOf(':');
    const m = new Map(line.slice(i + 1).split(';').filter(Boolean).map((p) => {
      const j = p.indexOf('=');
      return [p.slice(0, j).toUpperCase(), p.slice(j + 1)];
    }));
    return { head: line.slice(0, i), m };
  }
  const ruleJoin = ({ head, m }) => `${head}:${[...m].map(([k, v]) => `${k}=${v}`).join(';')}`;
  const mapRRule = (rules, fn) => (rules || []).map((l) => (isRRule(l) ? ruleJoin(fn(ruleParts(l))) : l));
  /** End a series just before `ms` (an occurrence's original start). */
  function setUntil(rules, ms, allDay) {
    const until = allDay ? ymd(addDays(ms, -1)).replace(/-/g, '') : utcStamp(ms - SEC);
    return mapRRule(rules, (r) => { r.m.delete('COUNT'); r.m.set('UNTIL', until); return r; });
  }
  const dropCount = (rules) => mapRRule(rules, (r) => { r.m.delete('COUNT'); return r; });
  /** Moving a series by some days moves its weekdays too (weekly on Sunday → weekly on Monday). */
  function shiftByDay(rules, dd) {
    const n = ((dd % 7) + 7) % 7;
    if (!n) return rules;
    return mapRRule(rules, (r) => {
      const by = r.m.get('BYDAY');
      if (by) {
        r.m.set('BYDAY', by.split(',').map((x) => {
          const mm = x.match(/^([+-]?\d*)(SU|MO|TU|WE|TH|FR|SA)$/i);
          return mm ? mm[1] + WD[(WD.indexOf(mm[2].toUpperCase()) + n) % 7] : x;
        }).join(','));
      }
      return r;
    });
  }
  /** Swap the RRULE line(s) for a new one, keeping EXDATEs; null makes the event single. */
  const replaceRRule = (rules, rule) => (rule ? [rule, ...(rules || []).filter((l) => !isRRule(l))] : []);

  // ----- repeat options shown in the editor -----
  function repeatOptions(dayMs) {
    const d = new Date(dayMs);
    const wd = WD[d.getDay()];
    const name = d.toLocaleDateString('en-US', { weekday: 'long' });
    const nth = Math.ceil(d.getDate() / 7);
    const isLast = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7).getMonth() !== d.getMonth();
    const ord = ['first', 'second', 'third', 'fourth', 'fifth'][nth - 1];
    const opts = [
      ['none', 'Does not repeat', null, ''],
      ['daily', 'Daily', 'FREQ=DAILY', 'day'],
      ['weekly', `Weekly on ${name}`, `FREQ=WEEKLY;BYDAY=${wd}`, 'week'],
      ['weekdays', 'Every weekday (Monday to Friday)', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'week'],
      ['monthly', `Monthly on day ${d.getDate()}`, `FREQ=MONTHLY;BYMONTHDAY=${d.getDate()}`, 'month'],
      ['monthlyNth', `Monthly on the ${ord} ${name}`, `FREQ=MONTHLY;BYDAY=${nth}${wd}`, 'month'],
    ];
    if (isLast) opts.push(['monthlyLast', `Monthly on the last ${name}`, `FREQ=MONTHLY;BYDAY=-1${wd}`, 'month']);
    opts.push(['yearly', `Annually on ${d.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}`, 'FREQ=YEARLY', 'year']);
    return opts;
  }
  /** Compare the "shape" of a rule (ignoring how long it runs and how often). */
  const ruleCore = (body) => body.split(';').filter((p) => p && !/^(UNTIL|COUNT|INTERVAL|WKST)=/i.test(p)).map((p) => p.toUpperCase()).sort().join(';');

  /** editing = { g, isNew, readOnly, master, origRRule, repeatTouched, dayMs } */
  let editing = null;

  function fillRepeatSelect(dayMs, keepKey) {
    const sel = $('evRepeat');
    const opts = repeatOptions(dayMs);
    let html = opts.map(([k, label]) => `<option value="${k}">${esc(label)}</option>`).join('');
    if (editing && editing.customRule) html += `<option value="custom">Custom (keep current rule)</option>`;
    sel.innerHTML = html;
    sel.value = keepKey && [...sel.options].some((o) => o.value === keepKey) ? keepKey : 'none';
    syncRepeatMore();
  }

  function syncRepeatMore() {
    const key = $('evRepeat').value;
    const opt = repeatOptions(editing ? editing.dayMs : Date.now()).find((o) => o[0] === key);
    $('evRepeatMore').hidden = key === 'none' || key === 'custom';
    $('evUnit').textContent = opt ? opt[3] + (Number($('evInterval').value) > 1 ? 's' : '') : '';
    const ends = $('evEnds').value;
    $('evUntil').hidden = ends !== 'on';
    $('evCount').hidden = $('evCountLbl').hidden = ends !== 'after';
  }

  /** Put an existing RRULE into the editor controls. */
  function loadRule(rule, dayMs) {
    editing.customRule = null;
    $('evInterval').value = 1;
    $('evEnds').value = 'never';
    if (!rule) { fillRepeatSelect(dayMs, 'none'); return; }
    const { m } = ruleParts(rule);
    const body = rule.slice(rule.indexOf(':') + 1);
    const core = ruleCore(body);
    let key = repeatOptions(dayMs).find(([, , r]) => r && ruleCore(r) === core);
    if (!key && core === 'FREQ=MONTHLY') key = ['monthly'];
    if (!key && core === 'FREQ=WEEKLY') key = ['weekly'];
    if (!key) {
      editing.customRule = rule;
      fillRepeatSelect(dayMs, 'custom');
      return;
    }
    $('evInterval').value = Number(m.get('INTERVAL')) || 1;
    if (m.has('COUNT')) { $('evEnds').value = 'after'; $('evCount').value = m.get('COUNT'); }
    else if (m.has('UNTIL')) {
      const u = m.get('UNTIL');
      $('evEnds').value = 'on';
      $('evUntil').value = `${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}`;
    }
    fillRepeatSelect(dayMs, key[0]);
  }

  /** The RRULE line for the editor's current choice, or null for "does not repeat". */
  function buildRule(dayMs, allDay) {
    const key = $('evRepeat').value;
    if (key === 'none') return null;
    if (key === 'custom') return editing.customRule;
    const opt = repeatOptions(dayMs).find((o) => o[0] === key);
    if (!opt) return null;
    let rule = 'RRULE:' + opt[2];
    const interval = clamp(Math.round(Number($('evInterval').value) || 1), 1, 99);
    if (interval > 1) rule += ';INTERVAL=' + interval;
    const ends = $('evEnds').value;
    if (ends === 'on' && $('evUntil').value) {
      const u = parseDay($('evUntil').value);
      rule += ';UNTIL=' + (allDay ? $('evUntil').value.replace(/-/g, '') : utcStamp(addDays(u, 1) - SEC));
    } else if (ends === 'after') {
      rule += ';COUNT=' + clamp(Math.round(Number($('evCount').value) || 1), 1, 999);
    }
    return rule;
  }

  function syncAllDayFields() {
    const allDay = $('evAllDay').checked;
    $('evStart').hidden = $('evEnd').hidden = allDay;
    $('evEndDate').hidden = !allDay;
  }

  /** Open the editor for an existing Google event `g`, or for a new event in `range`. */
  async function openEventEditor(g, range) {
    if (!gsync.connected) {
      toast('Connect Google Calendar to create and edit events');
      openGoogle();
      return;
    }
    const isNew = !g;
    const start = g ? g.start : range.start, end = g ? g.end : range.end;
    const allDay = g ? g.allDay : !!(range && range.allDay);
    editing = { g, isNew, readOnly: !!g && !g.editable, master: null, origRRule: null, customRule: null, repeatTouched: false, dayMs: dayOf(start) };

    $('evTitle').value = g ? g.summary : '';
    $('evLocation').value = g ? g.location : '';
    $('evDesc').value = g ? g.description : '';
    $('evAllDay').checked = allDay;
    $('evDate').value = ymd(start);
    // A new all-day event still gets sensible times in case "All day" is unticked.
    $('evStart').value = allDay && isNew ? '09:00' : toTimeInput(start);
    $('evEnd').value = allDay && isNew ? '10:00' : toTimeInput(end);
    $('evEndDate').value = ymd(allDay ? addDays(end, -1) : end);
    $('evUntil').value = ymd(addDays(start, 90));
    syncAllDayFields();
    setMsg($('evMsg'), editing.readOnly ? "You're a guest on this event, so you can only view it." : '', '');
    $('evDelete').hidden = isNew || editing.readOnly;
    $('evDelete').textContent = 'Delete';
    $('evDelete').classList.remove('armed');
    $('evSave').hidden = editing.readOnly;
    for (const id of ['evTitle', 'evDate', 'evStart', 'evEnd', 'evEndDate', 'evAllDay', 'evRepeat', 'evInterval', 'evEnds', 'evUntil', 'evCount', 'evLocation', 'evDesc']) {
      $(id).disabled = editing.readOnly;
    }
    loadRule(null, editing.dayMs);
    openModal('eventModal');
    if (!editing.readOnly) setTimeout(() => $('evTitle').focus(), 0);

    // A repeating event's rule lives on its series; fetch it to show "Weekly on Sunday" etc.
    if (g && g.recurringEventId) {
      const mine = editing;
      $('evRepeat').disabled = true;
      $('evSave').disabled = true;
      try {
        const master = await gcall('get', g.recurringEventId);
        if (editing !== mine) return;
        mine.master = master;
        mine.origRRule = (master.recurrence || []).find(isRRule) || null;
        loadRule(mine.origRRule, mine.dayMs);
      } catch (e) {
        if (editing === mine) setMsg($('evMsg'), "Couldn't load this event's repeat rule: " + e.message, 'err');
      } finally {
        if (editing === mine) { $('evRepeat').disabled = mine.readOnly; $('evSave').disabled = false; }
      }
    }
  }

  /** Read the editor. Returns { change, ruleChanged } or { error }. */
  function readEditor() {
    const allDay = $('evAllDay').checked;
    const dateStr = $('evDate').value;
    if (!dateStr) return { error: 'Pick a date.' };
    const dayMs = parseDay(dateStr);
    const change = { summary: $('evTitle').value.trim(), description: $('evDesc').value, location: $('evLocation').value.trim(), allDay };
    if (allDay) {
      const endDay = $('evEndDate').value ? parseDay($('evEndDate').value) : dayMs;
      if (endDay < dayMs) return { error: 'The end date must be on or after the start date.' };
      change.startDate = ymd(dayMs);
      change.endDate = ymd(addDays(endDay, 1)); // Google's all-day end is exclusive
    } else {
      if (!$('evStart').value || !$('evEnd').value) return { error: 'Pick a start and end time.' };
      change.start = atTime($('evStart').value, dayMs);
      change.end = atTime($('evEnd').value, dayMs);
      if (change.end <= change.start) change.end = addDays(change.end, 1); // e.g. 11 PM – 1 AM
      if (change.end - change.start > 7 * DAY) return { error: 'That event is too long.' };
    }
    // Unchanged times aren't sent, so e.g. renaming "all events" never shifts the series.
    const g0 = editing.g;
    if (g0 && g0.allDay === allDay && (allDay
      ? change.startDate === ymd(g0.start) && change.endDate === ymd(g0.end)
      : change.start === g0.start && change.end === g0.end)) {
      delete change.allDay; delete change.start; delete change.end; delete change.startDate; delete change.endDate;
    }
    const rule = buildRule(dayMs, allDay);
    const isRecurring = !!(editing.g && editing.g.recurringEventId);
    const ruleChanged = isRecurring ? editing.repeatTouched && rule !== editing.origRRule : !!rule;
    if (ruleChanged || editing.isNew) change.rule = rule;
    return { change, ruleChanged };
  }

  /** Times from a change, or the event's own times when the change has none. */
  function timesOf(change, g) {
    if (change && change.allDay) return { allDay: true, startDate: change.startDate, endDate: change.endDate };
    if (change && 'start' in change) return { allDay: false, start: change.start, end: change.end, timeZone: TZ };
    if (g.allDay) return { allDay: true, startDate: ymd(g.start), endDate: ymd(g.end) };
    return { allDay: false, start: g.start, end: g.end, timeZone: TZ };
  }
  const textOf = (change) => {
    const out = {};
    for (const k of ['summary', 'description', 'location']) if (change && k in change) out[k] = change[k];
    return out;
  };
  const hasTimes = (change) => !!change && (change.allDay !== undefined) && ('start' in change || 'startDate' in change);

  /**
   * Apply an edit to a Google event. `change` holds only what changed:
   * { summary?, description?, location?, allDay, start?/end? | startDate?/endDate?, rule? (string|null) }
   */
  async function applyEventChange(g, change, scope) {
    const text = textOf(change);
    const timesChanged = hasTimes(change);
    if (!g) {
      return gcall('insert', { ...text, ...timesOf(change), ...(change.rule ? { recurrence: [change.rule] } : {}) });
    }
    if (!g.recurringEventId) {
      const body = { ...text, ...(timesChanged || change.rule ? timesOf(change, g) : {}) };
      if (change.rule !== undefined && change.rule) body.recurrence = [change.rule];
      return gcall('patch', g.id, body);
    }
    if (scope === 'this') return gcall('patch', g.id, { ...text, ...(timesChanged ? timesOf(change, g) : {}) });

    const master = (editing && editing.g === g && editing.master) || await gcall('get', g.recurringEventId);
    const origStart = gStartMs(g.originalStart) || g.start;
    const masterStart = gStartMs(master.start);
    const newTimes = timesOf(timesChanged ? change : null, g);
    const newStartMs = newTimes.allDay ? parseDay(newTimes.startDate) : newTimes.start;
    const dayDelta = timesChanged ? daysBetween(origStart, newStartMs) : 0;

    if (scope === 'following' && origStart > masterStart) {
      // End the old series just before this one, then start a new series here.
      await gcall('patch', master.id, { recurrence: setUntil(master.recurrence, origStart, !!(g.originalStart && g.originalStart.date)) });
      const rules = change.rule !== undefined ? replaceRRule(master.recurrence, change.rule).filter(isRRule)
        : shiftByDay(dropCount(master.recurrence), dayDelta).filter(isRRule);
      return gcall('insert', {
        summary: master.summary, description: master.description, location: master.location,
        ...text, ...newTimes, ...(rules.length ? { recurrence: rules } : {}),
      });
    }

    // All events (or "following" from the very first one): edit the series itself.
    const body = { ...text };
    if (timesChanged) {
      const newMasterDay = addDays(dayOf(masterStart), dayDelta);
      if (newTimes.allDay) {
        const span = Math.max(1, daysBetween(parseDay(newTimes.startDate), parseDay(newTimes.endDate)));
        Object.assign(body, { allDay: true, startDate: ymd(newMasterDay), endDate: ymd(addDays(newMasterDay, span)) });
      } else {
        const s = atMinute(newMasterDay, Math.round(minuteOfDay(newTimes.start, dayOf(newTimes.start))));
        Object.assign(body, { allDay: false, start: s, end: s + (newTimes.end - newTimes.start), timeZone: TZ });
      }
    }
    if (change.rule !== undefined) {
      body.recurrence = replaceRRule(master.recurrence, change.rule);
      if (!timesChanged) Object.assign(body, timesOf(null, toGEvent(master) || g)); // timeZone is needed with recurrence
    } else if (dayDelta % 7) {
      body.recurrence = shiftByDay(master.recurrence, dayDelta);
    }
    return gcall('patch', master.id, body);
  }

  async function deleteGEvent(g, scope) {
    if (!g.recurringEventId || scope === 'this') return gcall('remove', g.id);
    if (scope === 'all') return gcall('remove', g.recurringEventId);
    const master = await gcall('get', g.recurringEventId);
    const origStart = gStartMs(g.originalStart) || g.start;
    if (origStart <= gStartMs(master.start)) return gcall('remove', master.id);
    return gcall('patch', master.id, { recurrence: setUntil(master.recurrence, origStart, !!(g.originalStart && g.originalStart.date)) });
  }

  /** Run a Google change, report it, then refresh from Google. */
  async function runEventOp(fn, okMsg) {
    toast('Saving to Google Calendar…');
    try {
      await fn();
      toast(okMsg);
    } catch (e) {
      console.error(e);
      toast('Google Calendar: ' + e.message);
    }
    await googleSync();
  }

  // ----- "This event / This and following / All events" -----
  let scopeResolve = null;
  function askScope(title, allowThis) {
    return new Promise((resolve) => {
      scopeResolve = resolve;
      $('scopeTitle').textContent = title;
      $('scopeThis').hidden = !allowThis;
      document.querySelector(`input[name=scope][value=${allowThis ? 'this' : 'following'}]`).checked = true;
      openModal('scopeModal');
      $('scopeOk').focus();
    });
  }
  function finishScope(value) {
    const r = scopeResolve;
    scopeResolve = null;
    if (r) r(value);
  }

  async function saveEditor() {
    if (!editing || editing.readOnly) return;
    const res = readEditor();
    if (res.error) return setMsg($('evMsg'), res.error, 'err');
    const g = editing.g;
    let scope = null;
    closeModal();
    if (g && g.recurringEventId) {
      // Changing the repeat rule can't apply to a single occurrence, just like in Google.
      scope = await askScope('Edit recurring event', !res.ruleChanged);
      if (!scope) { openModal('eventModal'); return; }
    }
    await runEventOp(() => applyEventChange(g, res.change, scope), g ? 'Event saved' : 'Event created');
  }

  async function deleteFromEditor() {
    const g = editing && editing.g;
    if (!g || editing.readOnly) return;
    if (g.recurringEventId) {
      closeModal();
      const scope = await askScope('Delete recurring event', true);
      if (!scope) { openModal('eventModal'); return; }
      await runEventOp(() => deleteGEvent(g, scope), 'Event deleted');
      return;
    }
    const btn = $('evDelete');
    if (!btn.classList.contains('armed')) { btn.classList.add('armed'); btn.textContent = 'Delete?'; return; }
    closeModal();
    googleEvents = googleEvents.filter((x) => x !== g);
    renderCalendar(Date.now());
    await runEventOp(() => deleteGEvent(g, null), 'Event deleted');
  }

  /** After dragging a Google event to a new time. */
  async function moveGEvent(g, start, end) {
    let scope = null;
    if (g.recurringEventId) {
      scope = await askScope('Change recurring event', true);
      if (!scope) { renderCalendar(Date.now()); return; }
    }
    if (!g.recurringEventId || scope === 'this') { g.start = start; g.end = end; renderCalendar(Date.now()); }
    await runEventOp(() => applyEventChange(g, { allDay: false, start, end }, scope), 'Event moved');
  }

  // ---------- compact mode ----------
  // "Shrink" hides this window and shows a small always-on-top widget in a screen corner.
  // While compact, the widget shows a snapshot of this page's state; its buttons come back as commands.
  const widgetHost = window.widget || null;
  let widgetOpen = false;

  /** What's on the calendar now and next (to-do blocks and timed Google events). */
  function scheduleNowNext(now) {
    const items = state.blocks.map((b) => ({ title: blockTitle(b), start: b.start, end: b.end, todoId: b.todoId || null, open: !!(todoById(b.todoId) && !todoById(b.todoId).done) }));
    for (const g of googleEvents) if (!g.allDay) items.push({ title: g.title, start: g.start, end: g.end, todoId: null, google: true });
    // Now: a block for an open task first (like the "Scheduled now" nudge), then whatever started first.
    const cur = items.filter((i) => i.start <= now && i.end > now).sort((a, b) => (b.open - a.open) || a.start - b.start)[0] || null;
    const next = items.filter((i) => i.start > now && i.start < now + DAY).sort((a, b) => a.start - b.start)[0] || null;
    const pick = (i) => (i ? { title: i.title, start: i.start, end: i.end, todoId: i.open ? i.todoId : null, google: !!i.google } : null);
    return { nowItem: pick(cur), next: pick(next) };
  }

  function widgetSnapshot(now) {
    const { w, b } = totals(now);
    const c = state.current;
    const focus = todoById(state.focusTodoId);
    return {
      at: now,
      current: c ? { mode: c.mode, start: c.start } : null,
      started: state.segments.length > 0,
      w, b,
      focus: focus ? { id: focus.id, text: focus.text } : null,
      tasks: suggestions(now).slice(0, 8).map(({ t, rank, when }) => ({ id: t.id, text: t.text, when, now: rank === 0 })),
      ...scheduleNowNext(now),
    };
  }

  function pushWidget(now = Date.now()) {
    if (widgetHost && widgetOpen) widgetHost.push(widgetSnapshot(now));
  }

  function onWidgetCommand(cmd) {
    if (!cmd) return;
    if (cmd.type === 'toggle') toggle();
    else if (cmd.type === 'pause') pause();
    else if (cmd.type === 'focus') { setFocus(cmd.id || null); commit(); }
  }

  function renderWidgetButton() {
    $('widgetBtn').hidden = !widgetHost;
  }

  async function initWidget() {
    renderWidgetButton();
    if (!widgetHost) return;
    widgetHost.onCommand(onWidgetCommand);
    widgetHost.onOpen((open) => { widgetOpen = open; renderWidgetButton(); pushWidget(); });
    try { widgetOpen = !!(await widgetHost.isOpen()); } catch (_) { /* ignore */ }
    renderWidgetButton();
    pushWidget();
  }

  // ---------- render all ----------
  function renderAll() {
    const now = Date.now();
    renderHero(now);
    renderTotals(now);
    renderMiniStatus(now);
    renderLog(now);
    renderHistory();
    renderFocusPanel(now);
    renderMissedTasks();
    if (!editingId) renderTodos(now);
    renderCalendar(now);
    pushWidget(now);
  }

  /** Per-second update: only the parts that change with time. */
  function renderLive() {
    const now = Date.now();
    renderHero(now);
    renderTotals(now);
    renderMiniStatus(now);
    const d = $('liveDur');
    if (d && state.current) d.textContent = fmtDur(now - state.current.start);
  }

  // ---------- tabs ----------
  let tab = 'focus';
  function showTab(name) {
    tab = name;
    disarm();
    for (const v of ['focus', 'calendar', 'todo']) $('view-' + v).hidden = v !== name;
    document.querySelectorAll('.tab').forEach((b) => {
      const on = b.dataset.tab === name;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    });
    if (name === 'calendar') {
      if (gsync.connected && Date.now() - gsync.last > MIN) scheduleSync(0);
      renderCalendar(Date.now());
      if (!calScrolled) {
        calScrolled = true;
        scrollCalToNow();
      }
    }
    if (name === 'todo' && !isPhone()) setTimeout(() => $('todoInput').focus(), 0);
    syncWakeLock();
  }

  // ---------- phone: sideways clock + home-screen app ----------
  // A phone turned sideways shows just the big timer (styles.css). While it's like that on the
  // Focus tab, the screen stays on, like a bedside / desk clock.
  const isPhone = () => !window.store && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
  const sideways = window.matchMedia('(orientation: landscape) and (max-height: 520px)');
  let wakeLock = null;
  async function syncWakeLock() {
    const want = !window.store && 'wakeLock' in navigator && sideways.matches && tab === 'focus' && !document.hidden;
    if (want && !wakeLock) {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } catch (_) { /* not allowed right now (e.g. low power mode) */ }
    } else if (!want && wakeLock) {
      const w = wakeLock;
      wakeLock = null;
      w.release().catch(() => {});
    }
  }
  function initPhone() {
    if (window.store) return; // desktop app
    if (sideways.addEventListener) sideways.addEventListener('change', syncWakeLock);
    document.addEventListener('visibilitychange', syncWakeLock);
    // Offline support and "Add to Home Screen" (only on https; not in the desktop app).
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker', e));
    }
  }

  // ---------- two-click delete ----------
  const armed = { key: null, timer: null };

  function disarm() {
    clearTimeout(armed.timer);
    armed.key = null;
    document.querySelectorAll('.del.armed').forEach((b) => { b.classList.remove('armed'); b.textContent = '✕'; });
  }

  function onDeleteClick(btn) {
    const key = btn.dataset.del;
    if (armed.key !== key) {
      disarm();
      armed.key = key;
      btn.classList.add('armed');
      btn.textContent = 'Delete?';
      armed.timer = setTimeout(disarm, 3000);
      return;
    }
    disarm();
    if (key === 'cur') {
      state.current = null; // deleting the running segment stops the timer
    } else if (key.startsWith('seg:')) {
      const [, start, end] = key.split(':').map(Number);
      const i = state.segments.findIndex((s) => s.start === start && s.end === end);
      if (i >= 0) state.segments.splice(i, 1);
    } else if (key.startsWith('hist:')) {
      const [, idx, date] = key.split(':').map(Number);
      if (state.history[idx] && state.history[idx].date === date) state.history.splice(idx, 1);
    } else if (key.startsWith('todo:')) {
      deleteTodo(key.slice(5));
    } else if (key.startsWith('blk:')) {
      const id = key.slice(4);
      for (const b of state.blocks) if (b.id === id) tombstone(b);
      state.blocks = state.blocks.filter((b) => b.id !== id);
      scheduleSync();
    }
    commit();
  }

  // ---------- add missed time ----------
  function toTimeInput(ms) {
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  /** Timestamp for HH:MM on the same calendar day as `base`. */
  function atTime(hhmm, base) {
    const [h, m] = hhmm.split(':').map(Number);
    const d = new Date(base);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  }

  function setMsg(el, text, kind) {
    el.textContent = text;
    el.className = 'form-msg' + (kind ? ' ' + kind : '');
  }

  function addMissed(e) {
    e.preventDefault();
    const msg = $('mMsg');
    const mode = document.querySelector('input[name=mmode]:checked').value;
    const todoId = mode === 'work' && todoById($('mTask').value) ? $('mTask').value : null;
    const startStr = $('mStart').value;
    const ongoing = $('mOngoing').checked;
    const endStr = $('mEnd').value;
    if (!startStr) return setMsg(msg, 'Enter when you started.', 'err');
    if (!ongoing && !endStr) return setMsg(msg, 'Enter an end time, or tick "Still going now".', 'err');

    const now = Date.now();
    let start = atTime(startStr, now);
    if (start > now) start -= DAY; // a start later than now means yesterday
    let end = null;
    if (!ongoing) {
      end = atTime(endStr, start);
      if (end <= start) end += DAY; // crosses midnight
    }
    const err = checkEntry(start, end, now);
    if (err) return setMsg(msg, err, 'err');
    putEntry({ mode, start, end, todoId }, now);
    setMsg(msg, end === null ? `${modeLabel(mode)} running since ${fmtTime(start)}.`
      : `Added ${modeLabel(mode).toLowerCase()} ${fmtTime(start)} – ${fmtTime(end)}.`, 'ok');
    commit();
  }

  /** Why an entry from `start` to `end` (null = still going) can't be saved, or ''. */
  function checkEntry(start, end, now) {
    if (start > now) return "The start time can't be in the future.";
    if (end === null) return now - start < MIN ? 'An entry must be at least 1 minute long.' : '';
    if (end > now) return "The end time can't be in the future.";
    if (end - start < MIN) return 'An entry must be at least 1 minute long.';
    return '';
  }

  /** Put an entry into the log, replacing whatever it overlaps. `end: null` makes it the running one. */
  function putEntry({ mode, start, end, todoId }, now) {
    if (end === null) {
      clearRange(start, now);
      const c = state.current;
      // The running segment ends at the entered start time (if it began earlier).
      if (c && c.start < start) addSegment({ mode: c.mode, start: c.start, end: start, todoId: c.todoId || null });
      state.current = { mode, start, todoId };
      if (mode === 'work') state.focusTodoId = todoId;
    } else {
      clearRange(start, end);
      const c = state.current;
      if (c && c.start < end) {
        // Overlaps the running segment: keep any part before the block, restart it after.
        if (c.start < start) addSegment({ mode: c.mode, start: c.start, end: start, todoId: c.todoId || null });
        c.start = end;
      }
      addSegment({ mode, start, end, todoId });
    }
  }

  // ---------- edit a log entry ----------
  let segEdit = null; // { key, base } while the editor is open
  function findEntry(key) {
    if (key === 'cur') return state.current ? { ...state.current, end: null } : null;
    const [, start, end] = key.split(':').map(Number);
    return state.segments.find((s) => s.start === start && s.end === end) || null;
  }
  function parseDur(str) {
    const s = String(str).trim().toLowerCase();
    let m = /^(\d+):(\d{1,2})$/.exec(s);
    if (m) return (Number(m[1]) * 60 + Number(m[2])) * MIN;
    m = /^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+)\s*m?)?$/.exec(s);
    if (m && (m[1] || m[2])) return Math.round((Number(m[1] || 0) * 60 + Number(m[2] || 0)) * MIN);
    return null;
  }
  const durInput = (ms) => { const m = Math.round(ms / MIN); return `${Math.floor(m / 60)}:${pad(m % 60)}`; };

  function openSegEditor(key) {
    const r = findEntry(key);
    if (!r) return;
    segEdit = { key, base: r.start };
    document.querySelector(`input[name=smode][value=${r.mode}]`).checked = true;
    $('sStart').value = toTimeInput(r.start);
    $('sOngoing').checked = r.end === null;
    $('sEnd').value = toTimeInput(r.end === null ? Date.now() : r.end);
    renderSegTasks(r.todoId);
    segTimesChanged();
    setMsg($('sMsg'), '');
    openModal('segModal');
    $('sStart').focus();
  }
  function renderSegTasks(keep) {
    const sel = $('sTask');
    const open = openTodos();
    const cur = keep && !open.some((t) => t.id === keep) ? todoById(keep) : null; // a done task stays selectable
    sel.innerHTML = '<option value="">No task</option>' +
      [...(cur ? [cur] : []), ...open].map((t) => `<option value="${esc(t.id)}">${esc(t.text)}</option>`).join('');
    sel.value = keep && todoById(keep) ? keep : '';
    const isWork = document.querySelector('input[name=smode]:checked').value === 'work';
    $('sTaskWrap').hidden = !isWork || sel.options.length < 2;
  }
  /** The times in the editor as timestamps: { start, end } (end null = still going). */
  function segTimes() {
    const now = Date.now();
    if (!$('sStart').value) return null;
    let start = atTime($('sStart').value, segEdit.base);
    if (start > now) start -= DAY; // later than now means the day before
    if ($('sOngoing').checked) return { start, end: null };
    if (!$('sEnd').value) return null;
    let end = atTime($('sEnd').value, start);
    if (end <= start) end += DAY; // crosses midnight
    return { start, end };
  }
  /** Start or end changed: show the duration. */
  function segTimesChanged() {
    $('sEnd').disabled = $('sOngoing').checked;
    const t = segTimes();
    if (t && document.activeElement !== $('sDur')) $('sDur').value = durInput((t.end === null ? Date.now() : t.end) - t.start);
  }
  /** Duration typed: move the end (or, while still going, the start). */
  function segDurChanged() {
    const ms = parseDur($('sDur').value);
    const t = segTimes();
    if (ms === null || !t) return;
    if (t.end === null) $('sStart').value = toTimeInput(Date.now() - ms);
    else $('sEnd').value = toTimeInput(t.start + ms);
  }
  function saveSegEdit(e) {
    e.preventDefault();
    if (!segEdit) return;
    const msg = $('sMsg');
    const r = findEntry(segEdit.key);
    if (!r) { closeModal(); return; }
    if (document.activeElement === $('sDur')) segDurChanged();
    const t = segTimes();
    if (!t) return setMsg(msg, 'Enter the start and end times.', 'err');
    const now = Date.now();
    const err = checkEntry(t.start, t.end, now);
    if (err) return setMsg(msg, err, 'err');
    const mode = document.querySelector('input[name=smode]:checked').value;
    const todoId = mode === 'work' && todoById($('sTask').value) ? $('sTask').value : null;
    // Take the old entry out, then put the edited one in its place (trimming anything it now overlaps).
    if (segEdit.key === 'cur') state.current = null;
    else state.segments = state.segments.filter((s) => s !== r);
    putEntry({ mode, start: t.start, end: t.end, todoId }, now);
    segEdit = null;
    closeModal();
    commit();
    toast(t.end === null && r.end !== null ? `${modeLabel(mode)} running since ${fmtTime(t.start)}` : 'Time updated');
  }

  function syncMissedForm() {
    $('mEnd').disabled = $('mOngoing').checked;
    if (!$('mOngoing').checked && !$('mEnd').value) $('mEnd').value = toTimeInput(Date.now());
    renderMissedTasks();
  }

  // ---------- end day ----------
  function openEndDay() {
    const { w, b, t } = totals();
    $('endSummary').innerHTML = t
      ? `Today: <strong>${fmtTotal(w)}</strong> work, <strong>${fmtTotal(b)}</strong> break — <strong>${pctOf(w, b)}%</strong> focus.`
      : 'Nothing was tracked today, so nothing will be added to history.';
    openModal('endModal');
  }

  function endDay() {
    const now = Date.now();
    endCurrent(now);
    const { w, b, t } = totals(now);
    if (t > 0) state.history.push({ date: now, w, b, pct: pctOf(w, b) });
    // Carry today's per-task work into each task's running total before clearing the log.
    for (const [id, ms] of todayByTask(now)) {
      const todo = todoById(id);
      if (todo) todo.spent += ms;
    }
    state.segments = [];
    state.current = null;
    closeModal();
    commit();
    toast(t > 0 ? `Saved: ${pctOf(w, b)}% focus` : 'Day reset');
  }

  // ---------- copy / export / import ----------
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
      ta.remove();
      return ok;
    }
  }

  async function copySummary() {
    const now = Date.now();
    const { w, b, t } = totals(now);
    const wp = pctOf(w, b);
    const lines = [
      `Work vs Break — ${new Date().toLocaleDateString()}`,
      `Work:  ${fmtTotal(w)} (${wp}%)`,
      `Break: ${fmtTotal(b)} (${t ? 100 - wp : 0}%)`,
      `Total: ${fmtTotal(t)}`,
    ];
    const tasks = [...todayByTask(now)].filter(([id, ms]) => ms >= MIN && taskName(id)).sort((x, y) => y[1] - x[1]);
    if (tasks.length) {
      lines.push('', 'Tasks:');
      for (const [id, ms] of tasks) lines.push(`  • ${taskName(id)}: ${fmtTotal(ms)}`);
    }
    toast((await copyText(lines.join('\n'))) ? 'Summary copied' : 'Could not copy');
  }

  async function exportData() {
    const text = JSON.stringify(state, null, 2);
    if (window.store) {
      try {
        const path = await window.store.exportFile(text);
        if (path) toast('Exported to ' + path);
      } catch (e) {
        console.error(e);
        toast('Export failed');
      }
    } else {
      toast((await copyText(text)) ? 'Data copied — paste it into the desktop app under Import data' : 'Could not copy');
    }
  }

  function openImport() {
    $('importText').value = '';
    setMsg($('importMsg'), '');
    openModal('importModal');
    $('importText').focus();
  }

  async function chooseImportFile() {
    if (window.store) {
      try {
        const text = await window.store.importFile();
        if (text != null) $('importText').value = text;
      } catch (e) {
        setMsg($('importMsg'), 'Could not read that file.', 'err');
      }
    } else {
      $('importFileInput').click();
    }
  }

  function confirmImport() {
    const msg = $('importMsg');
    let raw;
    try {
      raw = JSON.parse($('importText').value);
    } catch (_) {
      return setMsg(msg, "That isn't valid JSON.", 'err');
    }
    if (!raw || typeof raw !== 'object' || !['segments', 'history', 'current', 'todos', 'blocks'].some((k) => k in raw)) {
      return setMsg(msg, "That doesn't look like timer data.", 'err');
    }
    state = normalize(raw);
    closeModal();
    commit();
    toast(`Imported ${state.segments.length} log entries, ${state.history.length} days, ${state.todos.length} tasks`);
  }

  // ---------- modals & toast ----------
  let openModalEl = null;
  function openModal(id) {
    disarm();
    openModalEl = $(id);
    openModalEl.hidden = false;
    const primary = openModalEl.querySelector('[data-close]');
    if (primary && id !== 'importModal') primary.focus();
  }
  function closeModal() {
    if (!openModalEl) return;
    if (openModalEl.id === 'googleModal') cancelGoogleSignIn();
    if (openModalEl.id === 'scopeModal') setTimeout(() => finishScope(null), 0); // closed without OK = cancel
    openModalEl.hidden = true;
    openModalEl = null;
  }

  let toastTimer = null;
  function toast(text) {
    const el = $('toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  // ---------- wiring ----------
  function bind() {
    $('toggle').addEventListener('click', toggle);
    $('pause').addEventListener('click', pause);
    $('copy').addEventListener('click', copySummary);
    $('endDay').addEventListener('click', openEndDay);
    $('endConfirm').addEventListener('click', endDay);
    $('exportBtn').addEventListener('click', exportData);
    $('importBtn').addEventListener('click', openImport);
    $('importChoose').addEventListener('click', chooseImportFile);
    $('importConfirm').addEventListener('click', confirmImport);
    $('importFileInput').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = () => { $('importText').value = String(r.result); };
      r.readAsText(f);
      e.target.value = '';
    });

    $('missedForm').addEventListener('submit', addMissed);
    $('log').addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const li = e.target.closest('li[data-seg]');
      if (li) openSegEditor(li.dataset.seg);
    });
    $('segForm').addEventListener('submit', saveSegEdit);
    for (const id of ['sStart', 'sEnd']) $(id).addEventListener('input', segTimesChanged);
    $('sOngoing').addEventListener('change', segTimesChanged);
    $('sDur').addEventListener('change', () => { segDurChanged(); segTimesChanged(); });
    document.querySelectorAll('input[name=smode]').forEach((r) => r.addEventListener('change', () => renderSegTasks($('sTask').value)));
    $('mOngoing').addEventListener('change', syncMissedForm);
    document.querySelectorAll('input[name=mmode]').forEach((r) => r.addEventListener('change', renderMissedTasks));
    $('missed').addEventListener('toggle', () => {
      if ($('missed').open && !$('mStart').value) $('mStart').value = toTimeInput(Date.now() - 30 * MIN);
      if ($('missed').open && !$('mTask').value && state.focusTodoId) {
        renderMissedTasks();
        $('mTask').value = state.focusTodoId;
      }
      setMsg($('mMsg'), '');
    });

    // Tabs
    document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

    // Delete buttons anywhere (log, history, todos, calendar blocks)
    document.addEventListener('click', (e) => {
      const del = e.target.closest('button[data-del]');
      if (del) { onDeleteClick(del); return; }
      const f = e.target.closest('[data-focus]');
      if (f) {
        const id = f.dataset.focus;
        // Clicking the selected task again clears it; the calendar nudge always selects.
        setFocus(state.focusTodoId === id && !f.dataset.focusOnly ? null : id);
        commit();
      }
    });

    // To-do
    $('todoForm').addEventListener('submit', (e) => {
      e.preventDefault();
      addTodo($('todoInput').value);
      $('todoInput').value = '';
      $('todoInput').focus();
    });
    const todoLists = [$('prioList'), $('todoList'), $('doneList')];
    $('view-todo').addEventListener('pointerdown', (e) => {
      const h = e.target.closest('[data-drag]');
      if (h) startTodoDrag(e, h);
    });
    window.addEventListener('pointermove', moveTodoDrag);
    window.addEventListener('pointerup', (e) => endTodoDrag(e, false));
    window.addEventListener('pointercancel', (e) => endTodoDrag(e, true));
    $('view-todo').addEventListener('click', (e) => {
      const s = e.target.closest('[data-star]');
      if (!s) return;
      const t = todoById(s.dataset.star);
      if (!t) return;
      placeTodo(t.id, t.prio === null ? Infinity : null);
      commit();
    });
    for (const ul of todoLists) {
      ul.addEventListener('change', (e) => {
        const cb = e.target.closest('[data-check]');
        if (cb) setTodoDone(cb.dataset.check, cb.checked);
      });
      ul.addEventListener('dblclick', (e) => {
        const span = e.target.closest('[data-edit]');
        if (!span) return;
        editingId = span.dataset.edit;
        renderTodos(Date.now());
      });
      ul.addEventListener('keydown', (e) => {
        if (!e.target.matches('[data-edit-input]')) return;
        if (e.key === 'Enter') { e.preventDefault(); finishEdit(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finishEdit(false); }
      });
      ul.addEventListener('focusout', (e) => {
        if (e.target.matches('[data-edit-input]')) finishEdit(true);
      });
    }

    // Calendar
    $('calPrev').addEventListener('click', () => calStep(-1));
    $('calNext').addEventListener('click', () => calStep(1));
    $('calToday').addEventListener('click', () => { calCursor = Date.now(); renderCalendar(Date.now()); if (calMode !== 'month') scrollCalToNow(); });
    document.querySelectorAll('[data-calmode]').forEach((b) => b.addEventListener('click', () => setCalMode(b.dataset.calmode)));
    $('calMonth').addEventListener('click', onMonthClick);
    $('view-calendar').addEventListener('pointerdown', onCalPointerDown);
    // Event editor
    $('evSave').addEventListener('click', saveEditor);
    $('evDelete').addEventListener('click', deleteFromEditor);
    $('evAllDay').addEventListener('change', syncAllDayFields);
    $('evDate').addEventListener('change', () => {
      if (!editing || !$('evDate').value) return;
      editing.dayMs = parseDay($('evDate').value);
      fillRepeatSelect(editing.dayMs, $('evRepeat').value); // "Weekly on Monday" follows the date
    });
    for (const id of ['evRepeat', 'evInterval', 'evEnds', 'evUntil', 'evCount']) {
      $(id).addEventListener('input', () => { if (editing) editing.repeatTouched = true; syncRepeatMore(); });
      $(id).addEventListener('change', () => { if (editing) editing.repeatTouched = true; syncRepeatMore(); });
    }
    $('eventModal').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.target.matches('textarea, button, select')) { e.preventDefault(); saveEditor(); }
    });
    $('scopeOk').addEventListener('click', () => {
      const v = document.querySelector('input[name=scope]:checked').value;
      const r = scopeResolve;
      scopeResolve = null;
      closeModal();
      if (r) r(v);
    });
    $('widgetBtn').addEventListener('click', () => { if (widgetHost) widgetHost.set(true); });
    $('gBtn').addEventListener('click', openGoogle);
    $('syncBtn').addEventListener('click', openSync);
    $('syncSave').addEventListener('click', saveSync);
    $('syncOff').addEventListener('click', turnOffSync);
    $('syncModal').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveSync(); } });
    $('gSyncBtn').addEventListener('click', () => googleSync());
    $('gConnect').addEventListener('click', connectGoogle);
    $('gDisconnect').addEventListener('click', disconnectGoogle);
    $('calScroll').addEventListener('scroll', () => { $('calHead').scrollLeft = $('calScroll').scrollLeft; });

    document.querySelectorAll('.modal').forEach((m) => {
      m.addEventListener('click', (e) => {
        if (e.target === m || e.target.closest('[data-close]')) closeModal();
      });
    });

    document.addEventListener('keydown', (e) => {
      if (openModalEl) {
        if (e.key === 'Escape') closeModal();
        return;
      }
      if (drag) {
        if (e.key === 'Escape') { cancelDrag(); renderCalendar(Date.now()); }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]')) return;
      // e.code is layout-independent, so P works with a Korean (or any) IME active.
      if (e.code === 'Space') {
        e.preventDefault();
        // Blur focused buttons so Space doesn't also "click" them on keyup.
        if (t && t !== document.body && t.blur) t.blur();
        if (!e.repeat) toggle();
      } else if (e.code === 'KeyP') {
        e.preventDefault();
        if (!e.repeat) pause();
      }
    });

    // Recompute right away when the window comes back (after sleep, minimise, etc.).
    document.addEventListener('visibilitychange', () => { if (!document.hidden) renderAll(); });
    window.addEventListener('focus', renderAll);
  }

  // Full re-render once a minute (calendar now-line, "scheduled now", day change); light update each second.
  let lastMinute = Math.floor(Date.now() / MIN);
  function tick() {
    const m = Math.floor(Date.now() / MIN);
    if (m !== lastMinute) { lastMinute = m; renderAll(); } else renderLive();
  }

  async function init() {
    await load();
    bind();
    renderAll();
    setInterval(tick, 1000);
    // Links like …/#calendar (from the iPhone widgets) open that tab.
    const fromHash = () => { const t = location.hash.slice(1); if (['focus', 'calendar', 'todo'].includes(t)) showTab(t); };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    initWidget();
    initPhone();
    initCloud();
    initGoogle();
  }

  // Exposed for debugging / tests only.
  window.__timer = {
    get state() { return state; }, normalize, clearRange, totals, setFocus, showTab,
    gsync, googleSync, initGoogle, get googleEvents() { return googleEvents; },
  };

  init();
})();
