// All study measures, computed from the raw events in the browser.
//
// A line-by-line port of app/analytics.py (the Python version stays for
// offline analysis of exports); tests/js/parity.mjs checks that both give the
// same numbers on the same events. Definitions are documented there.

// Figures are the visual units. A figure's caption is a unit of its own (type
// 'caption', right after the figure), so going between a figure and its caption
// is a move like any other. Tables and algorithms are read as text.
export const VISUAL = new Set(['figure']);
const NON_INTERACTION = new Set(['heartbeat', 'session_end', 'visibility', 'idle_start', 'window', 'resize', 'view']);
const NOT_A_START = new Set(['session_start', 'figure_close', 'familiarity', 'resize', 'window', 'help']);
export const AUTO = new Set(['start', 'restore', 'layout']);
export const DEFAULTS = { settle_ms: 1500, pause_s: 120, lookback_min_pages: 2 };
const DAY = 86400000;

// Python's round(): ties go to the even neighbour, so the dashboard and the
// offline analysis print the same numbers.
export function pyRound(x, n = 0) {
  if (!Number.isFinite(x)) return x;
  if (x < 0) return -pyRound(-x, n);
  // toFixed rounds the exact stored binary value (as Python does) but breaks
  // exact ties upwards; detect a true tie from the exact expansion.
  const exact = x.toFixed(Math.min(100, n + 60));
  const dot = exact.indexOf('.');
  const tail = exact.slice(dot + 1 + n);
  if (/^50*$/.test(tail)) {
    const kept = exact.slice(0, dot + 1 + n).replace(/\.$/, '');
    const last = Number(kept[kept.length - 1]);
    return last % 2 === 0 ? Number(kept) : Number(x.toFixed(n));
  }
  return Number(x.toFixed(n));
}
const r1 = (x) => pyRound(x, 1);
const r2 = (x) => pyRound(x, 2);
const r3 = (x) => pyRound(x, 3);
const isInt = (v) => Number.isInteger(v);

class Counter extends Map {
  get(k) { return super.get(k) || 0; }
  add(k, v = 1) { this.set(k, this.get(k) + v); }
}

function params(p) {
  const out = { ...DEFAULTS };
  for (const [k, v] of Object.entries(p || {})) if (k in out && v !== null && v !== undefined && v !== '') out[k] = Number(v);
  return out;
}

// The paper with each figure's caption as its own unit after the figure.
// Papers loaded by the website are split already (paper.js); this does the
// same from the stored caption text, and leaves split papers as they are.
export function splitCaptions(paper) {
  const blocks = paper.blocks || [];
  if (blocks.some((b) => b.type === 'caption')) return paper;
  const out = [];
  for (const b of blocks) {
    const cap = b.type === 'figure' ? (b.caption || '').trim() : '';
    if (!cap) { out.push(b); continue; }
    const words = cap.split(/\s+/).length;
    out.push({ ...b, words: Math.max(0, (b.words || 0) - words) });
    out.push({ id: `${b.id}:cap`, type: 'caption', of: b.id, section: b.section ?? null,
      label: b.label ? `${b.label} caption` : 'Caption', text: cap, caption: null, words, refs: [] });
  }
  return { ...paper, blocks: out.map((b, i) => ('index' in b ? { ...b, index: i } : b)) };
}

export function paperIndex(paper, overrides = {}) {
  paper = splitCaptions(paper);
  const blocks = paper.blocks;
  const idx = new Map(blocks.map((b, i) => [b.id, i]));
  const sections = new Map(paper.sections.map((s) => [s.id, { ...s }]));
  for (const [sid, cat] of Object.entries(overrides || {})) if (sections.has(sid)) sections.get(sid).category = cat;
  const cites = new Map();
  for (const b of blocks) {
    for (const r of b.refs || []) {
      if (VISUAL.has(r.kind)) {
        if (!cites.has(r.target)) cites.set(r.target, new Set());
        cites.get(r.target).add(b.id);
      }
    }
  }
  return { blocks, idx, byId: new Map(blocks.map((b) => [b.id, b])), sections, cites };
}

// What is on each page, from the block range logged with each page event.
const SEC_NUM = /^((?:[0-9]+|[A-Z])(?:\.[0-9]+)*)\.?\s/;
const MOVE_COUNTS = { next: 'moves_next', skip_ahead: 'moves_skip_ahead', back: 'moves_back', to_figure: 'moves_to_figure',
  to_text: 'moves_to_text', figure_caption: 'figure_caption_switches', figure_to_figure: 'moves_figure_to_figure' };

function short(t, n = 28) {
  t = String(t || '').split(/\s+/).filter(Boolean).join(' ');
  return t.length <= n ? t : t.slice(0, n - 1).trimEnd() + '…';
}

// Where each unit is, in the words a reader of the paper would use: '§3.2 ¶4'
// for text (tables, equations and lists are passages of their section), the
// figure's own label for a figure, '<figure> caption' for its caption.
// Unnumbered sections go by the nearest numbered one and their title.
export function unitNames(pi) {
  const secs = pi.sections;
  const num = (sid) => {
    const s = secs.get(sid);
    const mt = s ? SEC_NUM.exec(s.title || '') : null;
    return mt && ('0123456789'.includes(mt[1][0]) || s.category === 'appendix') ? mt[1] : null;
  };
  const secName = (sid) => {
    const s = secs.get(sid);
    if (s === undefined) return '';
    if (num(sid)) return '§' + num(sid);
    let up = s.parent; const seen = new Set();
    while (secs.has(up) && !seen.has(up)) {
      seen.add(up);
      if (num(up)) return `§${num(up)} · ${short(s.title)}`;
      up = secs.get(up).parent;
    }
    return short(s.title);
  };
  const count = new Counter(), out = new Map();
  let figs = 0;
  for (const b of pi.blocks) {
    const sid = b.section ?? null, t = b.type, label = (b.label || '').trim();
    const sn = secName(sid);
    let para = null, name, kind;
    if (t === 'figure') {
      figs += 1;
      const bare = !label || /^\(?[a-zA-Z0-9]\)?$/.test(label);
      name = bare ? `Unlabelled figure ${figs}` : label; kind = 'figure';
    } else if (t === 'caption') {
      const fig = out.get(b.of);
      name = fig ? `${fig.name} caption` : label || 'Caption'; kind = 'caption';
    } else {
      count.add(sid);
      para = count.get(sid);
      name = `${sn} ¶${para}`.trim(); kind = 'text';
      if ((t === 'table' || t === 'algorithm' || t === 'equation') && label) name += ` · ${label}`;
    }
    out.set(b.id, { name, kind, section: sid, para, of: b.of ?? null, index: pi.idx.get(b.id) });
  }
  let textN = 0;
  for (const b of pi.blocks) if (out.get(b.id).kind === 'text') out.get(b.id).text_n = ++textN;
  return out;
}

// Every settled move of the focus, in order, like the moves of a game: which
// unit, on which page, in which sitting, and what kind of move it was from the
// unit before (next, skip ahead, back, to a figure, back to the text, between a
// figure and its caption). A visit counts once it is held for settleMs; a new
// sitting always starts a new entry.
export function traversal(events, pi, pvisits, settleMs, sittingOf) {
  const names = unitNames(pi);
  const held = [];
  for (const v of pvisits) {
    if (v.active_ms < settleMs || !names.has(v.block)) continue;
    const last = held[held.length - 1];
    if (last && last.block === v.block && last.session === v.session) { last.active_ms += v.active_ms; last.end = v.end; continue; }
    held.push({ ...v });
  }
  const pages = events.filter((e) => e.type === 'page' && isInt((e.data || {}).page)).map((e) => [e.t_client, e.session_id, e.data.page]);
  const lastPage = new Map();
  let j = 0, prev = null, lastTextSec;
  let hasText = false;
  const out = [];
  for (const v of held) {
    while (j < pages.length && pages[j][0] <= v.start) { lastPage.set(pages[j][1], pages[j][2]); j++; }
    const u = names.get(v.block);
    const page = lastPage.has(v.session) ? lastPage.get(v.session) : null;
    const x = { n: out.length + 1, start: v.start, end: v.end, active_ms: pyRound(v.active_ms),
      sitting: sittingOf.has(v.session) ? sittingOf.get(v.session) : null, page, block: v.block, unit: u.name,
      kind: u.kind, section: u.section, move: 'start', dir: null, distance: null, section_change: false, page_change: false, mentioned: null, figure: null,
      via: v.method === 'list' ? 'list' : null };
    if (prev !== null) {
      const pu = names.get(prev.block);
      x.distance = u.index - pu.index;
      x.dir = x.distance > 0 ? 'forward' : 'back';
      x.page_change = page !== prev.page;
      const pair = new Set([pu.kind, u.kind]);
      if (x.sitting !== prev.sitting) x.move = 'resume';
      else if (pair.size === 2 && pair.has('figure') && pair.has('caption') && (u.of === prev.block || pu.of === v.block)) x.move = 'figure_caption';
      else if (pu.kind === 'text' && u.kind !== 'text') x.move = 'to_figure';
      else if (pu.kind !== 'text' && u.kind === 'text') x.move = 'to_text';
      else if (pu.kind !== 'text') x.move = 'figure_to_figure';
      else {
        const step = u.text_n - pu.text_n;
        x.move = step === 1 ? 'next' : step > 1 ? 'skip_ahead' : 'back';
      }
      // between text and a figure: does the passage mention that figure?
      if (x.move === 'to_figure' || x.move === 'to_text') {
        const [textB, figU, figB] = x.move === 'to_figure' ? [prev.block, u, v.block] : [v.block, pu, prev.block];
        const fig = figU.kind === 'caption' ? figU.of : figB;
        x.mentioned = (pi.byId.get(textB)?.refs || []).some((r) => r.target === fig);
        x.figure = fig;
      }
    }
    if (u.kind === 'text') {
      x.section_change = hasText && u.section !== lastTextSec;
      lastTextSec = u.section; hasText = true;
    }
    out.push(x);
    prev = x;
  }
  return out;
}

// The moves as one line: units joined by arrows, [p.N] where a new page
// starts, [sitting N] where the paper was opened again, [list] where the
// reader got there by picking a section in the list of sections.
// The figure with the highest count in field (the first in the paper on a
// tie), as { key: its name, key_n: the count, key_tied: how many figures share
// that count }; null when every count is 0.
function topFigure(figures, names, field, key) {
  let best = null;
  for (const f of figures) if (f[field] && (best === null || f[field] > best[field])) best = f;
  const tied = best ? figures.filter((f) => f[field] === best[field]).length : 0;
  return { [key]: best ? names.get(best.block).name : null, [`${key}_n`]: best ? best[field] : 0, [`${key}_tied`]: tied };
}

export function traversalText(moves) {
  return moves.map((x) => {
    const marks = [];
    if (x.move === 'resume') marks.push(`[sitting ${x.sitting}]`);
    if (x.page !== null && (x.move === 'start' || x.move === 'resume' || x.page_change)) marks.push(`[p.${x.page}]`);
    if (x.via === 'list') marks.push('[list]');
    return [...marks, x.unit].join(' ');
  }).join(' → ');
}

export function pageInfo(events, pi) {
  const ranges = new Map();
  let nPages = 0;
  for (const e of events) {
    const d = e.data || {};
    if ((e.type === 'session_start' || e.type === 'page') && isInt(d.n_pages)) nPages = Math.max(nPages, d.n_pages);
    if (e.type !== 'page' || !isInt(d.page)) continue;
    if (Array.isArray(d.range) && d.range.length === 2 && isInt(d.range[0]) && isInt(d.range[1])) ranges.set(d.page, d.range);
    else if (!ranges.has(d.page)) ranges.set(d.page, null);
  }
  const info = new Map();
  for (const [p, rg] of ranges) {
    const figures = [], cites = new Set();
    if (rg) {
      for (let i = Math.max(0, rg[0]); i <= Math.min(rg[1], pi.blocks.length - 1); i++) {
        const b = pi.blocks[i];
        if (VISUAL.has(b.type)) figures.push(b.id);
        for (const r of b.refs || []) if (VISUAL.has(r.kind)) cites.add(r.target);
      }
    }
    info.set(p, { range: rg, figures, cites });
  }
  for (const p of ranges.keys()) nPages = Math.max(nPages, p);
  return { info, nPages };
}

const pageKey = (e, d) => (e.type === 'page' && isInt(d.page) ? d.page : null);
const focusKey = (e) => (e.type === 'focus' && e.block_id ? e.block_id : null);
export function buildVisits(events) { return visitsBy(events, pageKey, 'page'); }
export function buildPassageVisits(events) { return visitsBy(events, focusKey, 'block'); }

function visitsBy(events, keyOf, field) {
  const visits = [];
  let current = null, active = false, lastT = null, session = undefined;
  const close = (t) => {
    if (current) {
      if (active && lastT !== null) current.active_ms += Math.max(0, t - lastT);
      current.end = t;
      visits.push(current);
      current = null;
    }
  };
  const tick = (t) => {
    if (current && active && lastT !== null) current.active_ms += Math.max(0, t - lastT);
    lastT = t;
  };
  for (const e of events) {
    const t = e.t_client, typ = e.type, data = e.data || {};
    if (e.session_id !== session) {
      if (current) close(lastT !== null ? lastT : t);
      session = e.session_id;
      active = true;
      lastT = t;
    }
    tick(t);
    const key = keyOf(e, data);
    if (key !== null) {
      if (current && current[field] === key) continue;
      close(t);
      current = { [field]: key, start: t, end: t, active_ms: 0, method: data.method ?? null, session };
      lastT = t;
    } else if (typ === 'idle_start' || (typ === 'visibility' && data.state === 'hidden')) {
      active = false;
    } else if (typ === 'idle_end' || (typ === 'visibility' && data.state === 'visible')) {
      active = true;
    } else if (typ === 'session_end') {
      close(t);
      active = false;
    }
  }
  if (current) close(lastT);
  return visits;
}

export function settle(visits, settleMs, field = 'page') {
  const out = [];
  for (const v of visits) {
    if (v.active_ms < settleMs) continue;
    const prev = out[out.length - 1];
    if (prev && prev[field] === v[field]) {
      prev.active_ms += v.active_ms;
      prev.end = v.end;
      continue;
    }
    out.push({ ...v });
  }
  return out;
}

// What was on screen ('view' events, logged each time the screen stops
// moving; in two columns the only record of where they read, since there is no
// card). A screen is a view held at least settle_ms of active time. A unit is
// *on* a screen when at least half of it is visible or it fills at least 40% of
// the screen's height. y, h: where the screen is in the paper and how much of
// it it shows (fractions of the paper's length).
export const ON_SCREEN = { unit_share: 0.5, screen_share: 0.4 };
const viewNo = () => { let k = 0; return (e) => (e.type === 'view' ? ++k : null); };
export function buildViewVisits(events) { return visitsBy(events, viewNo(), 'n'); }

export function screensOf(events, pi, settleMs, sittingOf) {
  const views = events.filter((e) => e.type === 'view');
  const vvisits = buildViewVisits(events);
  const typeOf = new Map(pi.blocks.map((b) => [b.id, b.type]));
  const secOf = new Map(pi.blocks.map((b) => [b.id, b.section ?? null]));
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const screens = [];
  for (const v of vvisits) {
    if (v.active_ms < settleMs) continue;
    const e = views[v.n - 1], d = e.data || {};
    if (!num(d.y) || !num(d.h) || d.h <= 0) continue;
    const units = (Array.isArray(d.units) ? d.units : []).filter((u) => Array.isArray(u) && u.length >= 3 && typeOf.has(u[0]) && num(u[1]) && num(u[2]));
    if (!units.length) continue;
    const on = units.filter((u) => u[1] >= ON_SCREEN.unit_share || u[2] >= ON_SCREEN.screen_share).map((u) => u[0]);
    const top = typeOf.has(e.block_id) ? e.block_id : units[0][0];
    screens.push({ start: v.start, end: v.end, active_ms: v.active_ms, session: v.session, sitting: sittingOf.get(v.session) ?? null,
      y: d.y, h: d.h, top, section: secOf.get(top) ?? null, units: on,
      figures: on.filter((id) => VISUAL.has(typeOf.get(id))), tables: on.filter((id) => typeOf.get(id) === 'table'),
      weights: units.map((u) => [u[0], u[2]]) });
  }
  // moves of the screen, and moves back up the paper (by more than a quarter of a screen)
  let moves = 0, back = 0;
  for (let i = 1; i < screens.length; i++) {
    const a = screens[i - 1], b = screens[i];
    if (a.session !== b.session) continue;
    moves += 1;
    if (a.y - b.y > 0.25 * b.h) back += 1;
  }
  // going back: to a part of the paper entirely above the furthest screen read
  // so far, until they come back to it (or the sitting ends). What it brings on
  // screen that was not on the furthest screen is what they went back to.
  const goBacks = [];
  let frontier = null, front = null, ep = null;
  for (const s of screens) {
    if (ep && (s.session !== ep.session || s.y + s.h >= ep.frontier)) {
      ep.returned = s.session === ep.session;
      goBacks.push(ep); ep = null;
    }
    if (!ep && frontier !== null && s.y + s.h < frontier) {
      ep = { kind: 'go_back', session: s.session, frontier, from_block: front.top, from_section: front.section, to_block: s.top, to_section: s.section,
        start: s.start, end: s.end, ms: 0, screens: 0, screens_back: 0, figures: [], tables: [], returned: false };
    }
    if (ep) {
      ep.end = s.end; ep.ms += s.active_ms; ep.screens += 1;
      ep.screens_back = Math.max(ep.screens_back, (ep.frontier - s.y) / s.h);
      for (const f of s.figures) if (!front.figures.includes(f) && !ep.figures.includes(f)) ep.figures.push(f);
      for (const t of s.tables) if (!front.tables.includes(t) && !ep.tables.includes(t)) ep.tables.push(t);
    }
    if (frontier === null || s.y > frontier) { frontier = s.y; front = s; }
  }
  if (ep) goBacks.push(ep);
  for (const g of goBacks) { g.screens_back = r1(g.screens_back); delete g.frontier; delete g.session; }
  // each figure and table: time on screen, coming back on screen, gone back to
  const onScreen = (id, field) => {
    let ms = 0, appear = 0, was = false;
    for (const s of screens) { const is = s[field].includes(id); if (is) ms += s.active_ms; if (is && !was) appear += 1; was = is; }
    return { view_ms: ms, view_returns: Math.max(0, appear - 1), go_backs: goBacks.filter((g) => g[field].includes(id)).length };
  };
  // time per section: each screen's time shared among the sections on it, by the height they take
  const secMs = new Counter();
  for (const s of screens) {
    const total = s.weights.reduce((t, w) => t + w[1], 0);
    if (total <= 0) continue;
    for (const [id, w] of s.weights) secMs.add(secOf.get(id) ?? null, (s.active_ms * w) / total);
  }
  const seen = new Set(screens.flatMap((s) => s.units));
  return { vvisits, screens, moves, back, goBacks, onScreen, secMs, seen };
}

// The order the sections were read in. A step is a stretch spent in one
// section: with the card, the passages held in focus at least settle_ms; with
// no card (two columns), the screens held at least settle_ms, each counted for
// the section that takes most of the screen's height. Steps in a row in the
// same section are one. Only sections with passages of their own count.
// Every change of section is one of:
//   next    on to a section not read yet, passing over no section left unread
//           (reading in order)
//   ahead   on to a section not read yet, passing over sections not read yet
//   back    to an earlier section (read_before: it had been read already)
//   return  on again to a later section that had been read already
// A section is read once a step was spent in it (in two columns: once it was
// on a screen held at least settle_ms). via: 'list' when a section was picked
// in the list of sections between the two steps (from 1.5 s before the first
// ends to 1 s after the second starts), otherwise 'scroll'.
export function sectionOrder(events, pi, moves, screens) {
  const order = new Map();
  for (const b of pi.blocks) { const sid = b.section ?? null; if (sid !== null && !order.has(sid)) order.set(sid, order.size); }
  const list = [...order.keys()];
  const secOf = new Map(pi.blocks.map((b) => [b.id, b.section ?? null]));
  const basis = moves.length ? 'card' : screens.length ? 'screen' : null;
  const steps = [];
  if (basis === 'card') {
    for (const x of moves) steps.push({ section: x.section ?? null, start: x.start, end: x.end, active_ms: x.active_ms, sitting: x.sitting, seen: [x.section ?? null] });
  } else if (basis === 'screen') {
    for (const sc of screens) {
      const by = new Map();
      for (const [id, w] of sc.weights) { const sid = secOf.get(id) ?? null; if (order.has(sid)) by.set(sid, (by.get(sid) || 0) + w); }
      let top = null;
      for (const [sid, w] of by) if (top === null || w > by.get(top)) top = sid;
      steps.push({ section: top, start: sc.start, end: sc.end, active_ms: sc.active_ms, sitting: sc.sitting, seen: sc.units.map((id) => secOf.get(id) ?? null) });
    }
  }
  const picks = events.filter((e) => e.type === 'section_jump').map((e) => e.t_client);
  const seen = new Set(), runs = [], changes = [];
  for (const st of steps) {
    if (!order.has(st.section)) continue;
    const last = runs[runs.length - 1];
    if (last && last.section === st.section) {
      last.end = st.end; last.active_ms += st.active_ms;
    } else {
      if (last) {
        const oa = order.get(last.section), ob = order.get(st.section), before = seen.has(st.section);
        let kind, skipped = 0;
        if (ob < oa) kind = 'back';
        else if (before) kind = 'return';
        else {
          for (let k = oa + 1; k < ob; k++) if (!seen.has(list[k])) skipped += 1;
          kind = skipped ? 'ahead' : 'next';
        }
        const via = picks.some((t) => t >= last.end - 1500 && t <= st.start + 1000) ? 'list' : 'scroll';
        changes.push({ t: st.start, sitting: st.sitting, from: last.section, to: st.section, kind, read_before: before, skipped, via });
      }
      runs.push({ section: st.section, start: st.start, end: st.end, active_ms: st.active_ms, sitting: st.sitting });
    }
    for (const sid of st.seen) if (order.has(sid)) seen.add(sid);
  }
  for (const r of runs) r.active_ms = pyRound(r.active_ms);
  return { basis, runs, changes, n_sections: order.size };
}

const isInteraction = (e) => !NON_INTERACTION.has(e.type) && e.type !== 'session_start'
  && !(e.type === 'page' && AUTO.has((e.data || {}).method));

// One sitting = one session: from opening the paper to closing it (or leaving the page).
function sittingsOf(events, pvisits) {
  const by = new Map();
  let page = null;
  for (const e of events) {
    const t = e.t_client, d = e.data || {};
    if (!by.has(e.session_id)) {
      by.set(e.session_id, { session: e.session_id, start: t, end: t, tz: 0, first_page: null, last_page: null, turns: 0, active_ms: 0, end_reason: null });
      page = null;
    }
    const s = by.get(e.session_id);
    s.end = t;
    if (e.type === 'session_start' && Number.isFinite(d.tz)) s.tz = d.tz;
    if (e.type === 'page' && isInt(d.page)) {
      if (s.first_page === null) s.first_page = d.page;
      if (!AUTO.has(d.method) && d.page !== page) s.turns += 1;
      s.last_page = d.page;
      page = d.page;
    }
    if (e.type === 'session_end') s.end_reason = d.reason ?? null;
  }
  for (const v of pvisits) if (by.has(v.session)) by.get(v.session).active_ms += v.active_ms;
  const out = [...by.values()];
  out.forEach((s, k) => {
    s.n = k + 1;
    s.day = Math.floor((s.start + s.tz * 60000) / DAY);
    s.date = new Date(s.day * DAY).toISOString().slice(0, 10);
    s.break_before_ms = k ? Math.max(0, s.start - out[k - 1].end) : null;
  });
  return out;
}

function pausesOf(events, pauseMs) {
  const out = [];
  let prev = null, page = null;
  for (const e of events) {
    const d = e.data || {};
    if (e.type === 'page' && isInt(d.page)) page = d.page;
    if (!isInteraction(e)) continue;
    if (prev && prev.session_id === e.session_id && e.t_client - prev.t_client > pauseMs) {
      out.push({ start: prev.t_client, end: e.t_client, ms: e.t_client - prev.t_client, page: prev.page });
    }
    prev = { session_id: e.session_id, t_client: e.t_client, page };
  }
  return out;
}

// Time from opening the paper again (a new sitting) or coming back to the tab,
// to the first action. The very first opening is not a resumption.
function resumptionsOf(events) {
  const backTimes = events.filter((e) => (e.type === 'page' || e.type === 'section_jump') && !AUTO.has((e.data || {}).method) && (e.data || {}).dir === 'backward').map((e) => e.t_client);
  const out = [];
  let pending = null, first = true, page = null;
  for (const e of events) {
    const typ = e.type, data = e.data || {};
    if (typ === 'page' && isInt(data.page)) page = data.page;
    if (typ === 'session_start' || (typ === 'visibility' && data.state === 'visible')) {
      if (typ === 'session_start' && first) { first = false; pending = null; continue; }
      pending = { at: e.t_client, why: typ === 'session_start' ? 'sitting' : 'return', page };
      continue;
    }
    if (pending && isInteraction(e) && !NOT_A_START.has(typ)) {
      const back = backTimes.some((t) => t >= pending.at && t <= pending.at + 60000);
      out.push({ ...pending, page: pending.why === 'sitting' ? page : pending.page, latency_ms: e.t_client - pending.at, went_back_60s: back });
      pending = null;
    }
  }
  return out;
}

const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  if (!v.length) return null;
  const n = v.length;
  return n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2;
};

export function analyse(events, paper, p = null, overrides = {}, annotations = []) {
  const P = params(p);
  const pi = paperIndex(paper, overrides);
  events = [...events].sort((a, b) => a.t_client - b.t_client || (a.seq || 0) - (b.seq || 0));
  const { info, nPages } = pageInfo(events, pi);
  const on = (page) => info.get(page) || { range: null, figures: [], cites: new Set() };
  const visits = buildVisits(events);
  const settled = settle(visits, P.settle_ms);
  const m = new Counter();

  // A. page turns: every turn the reader made (quick flips included)
  for (const e of events) {
    const d = e.data || {};
    if (e.type !== 'page' || !isInt(d.page) || AUTO.has(d.method) || !isInt(d.from) || d.from === d.page) continue;
    const dist = d.page - d.from;
    m.add('page_turns');
    m.add(dist > 0 ? 'forward_turns' : 'backward_turns');
    if (Math.abs(dist) > 1) m.add('page_jumps');
    m.add(`via_${d.method || 'other'}`);
  }
  // ... and settled moves: between pages held at least settle_ms
  for (let i = 1; i < settled.length; i++) {
    const d = settled[i].page - settled[i - 1].page;
    m.add('settled_turns');
    if (d < 0) m.add('settled_backward');
  }
  const seen = new Set();
  for (const v of settled) {
    if (seen.has(v.page) && v.method !== 'restore') m.add('page_revisits');
    seen.add(v.page);
  }

  // B. text and figures, between settled pages
  const pairs = new Map();          // `${figure}|${text page}` -> moves to the figure from that text page
  for (let i = 1; i < settled.length; i++) {
    const a = settled[i - 1], b = settled[i];
    const A = on(a.page), B = on(b.page);
    let toFig = false, toText = false;
    for (const f of B.figures) {
      if (!A.figures.includes(f) && A.cites.has(f)) {
        toFig = true;
        const key = `${f}|${a.page}`;
        if (!pairs.has(key)) pairs.set(key, { figure: f, text_page: a.page, figure_page: b.page, moves: [] });
        pairs.get(key).moves.push(b);
      }
    }
    for (const f of A.figures) if (!B.figures.includes(f) && B.cites.has(f)) toText = true;
    if (toFig) m.add('text_to_figure');
    if (toText) m.add('figure_to_text');
  }
  const crossrefs = [];
  for (const x of pairs.values()) {
    if (x.moves.length < 2) continue;
    const b = pi.byId.get(x.figure);
    crossrefs.push({ kind: 'cross_reference', figure: x.figure, label: b ? (b.label ?? null) : null, text_page: x.text_page, figure_page: x.figure_page,
      returns: x.moves.length - 1, start: x.moves[0].start, end: x.moves[x.moves.length - 1].end });
  }

  const zooms = [];
  const viewer = new Counter(), opens = new Counter(), figZooms = new Counter(), zoomIns = new Counter();
  let open = null;
  for (const e of events) {
    const d = e.data || {};
    if (e.type === 'scroll') {
      m.add('scroll_px', Number.isFinite(d.dist) ? Math.abs(d.dist) : Math.abs(d.dy || 0));
      m.add('wheel_px', Number.isFinite(d.wheel_dy) ? Math.abs(d.wheel_dy) : 0);
    }
    else if (e.type === 'zoom') {
      const frm = d.from || 1, to = d.to || 1;
      const mag = frm > 0 && to > 0 ? Math.abs(Math.log2(to / frm)) : 0;
      // zooming the whole page, or a figure or a table in the viewer
      const target = d.target === 'figure' || d.target === 'table' ? d.target : 'page';
      m.add(`zoom_ops_${target}`); m.add(`zoom_magnitude_${target}`, mag);
      if (target !== 'page') figZooms.add(e.block_id);
      if (target !== 'page' && Number.isFinite(d.from) && Number.isFinite(d.to) && d.to > d.from) { m.add(`zoom_in_${target}`); zoomIns.add(e.block_id); }
      zooms.push({ t: e.t_client, block: e.block_id ?? null, target, from: frm, to });
    } else if (e.type === 'search_query') m.add('searches');
    else if (e.type === 'ref_click') m.add('ref_clicks');
    else if (e.type === 'figure_open') { m.add(d.type === 'table' ? 'table_viewer_opens' : 'figure_viewer_opens'); opens.add(e.block_id); open = { block: e.block_id, t: e.t_client }; }
    else if (e.type === 'figure_close' && open) { viewer.add(open.block, Math.max(0, e.t_client - open.t)); open = null; }
    else if (e.type === 'session_end') open = null;
  }

  const dwellPage = new Counter();
  for (const v of visits) dwellPage.add(v.page, v.active_ms);
  // Reading time: while a passage is in focus (and the paper is in view and in use).
  const pvisits = buildPassageVisits(events);
  // (two columns have no card: reading time is then the time a screen was held)
  const timeVisits = pvisits.length ? pvisits : buildViewVisits(events);
  const activeMs = timeVisits.reduce((a, v) => a + v.active_ms, 0);
  // Only the two-column layout (and the earlier page reader) has pages.
  const paged = visits.length > 0;
  const ifPaged = (v) => (paged ? v : null);

  // A. the list of sections: every jump to a section picked there
  const jumps = [];
  for (const e of events) {
    if (e.type !== 'section_jump') continue;
    const d = e.data || {};
    m.add('section_jumps');
    if (d.dir === 'backward') m.add('section_jumps_back');
    else if (d.dir === 'forward') m.add('section_jumps_ahead');
    jumps.push({ t: e.t_client, block: e.block_id ?? null, from_section: d.from_section ?? null, to_section: d.to_section ?? null,
      to_title: d.to_title ?? null, dir: d.dir ?? null, distance: isInt(d.distance) ? d.distance : null });
  }
  const jumpTo = new Counter();
  for (const j of jumps) if (j.to_section !== null) jumpTo.add(j.to_section);
  let topJump = null;
  for (const [sid, k] of jumpTo) if (topJump === null || k > topJump[1]) topJump = [sid, k];

  // A. passages: moves of the focus, time on each passage, passages read again
  for (const e of events) {
    const d = e.data || {};
    if (e.type !== 'focus' || !e.block_id || AUTO.has(d.method) || !d.from || d.from === e.block_id) continue;
    m.add('passage_moves');
    if (d.dir === 'backward') m.add('passage_back');
    if (d.via !== 'page' && d.via !== 'list' && d.method !== 'list') m.add('within_page_moves');
  }
  const psettled = settle(pvisits, P.settle_ms, 'block');
  const dwellBlock = new Counter();
  for (const v of pvisits) dwellBlock.add(v.block, v.active_ms);
  const readCount = new Counter(), rereadCount = new Counter();
  for (const v of psettled) {
    if (readCount.get(v.block) && v.method !== 'restore') { m.add('passage_rereads'); rereadCount.add(v.block); }
    readCount.add(v.block);
  }
  const pageOf = new Map();
  for (const pg of [...info.keys()].sort((x, y) => x - y)) {
    const rg = on(pg).range;
    if (!rg) continue;
    for (let i = Math.max(0, rg[0]); i <= Math.min(rg[1], pi.blocks.length - 1); i++) if (!pageOf.has(pi.blocks[i].id)) pageOf.set(pi.blocks[i].id, pg);
  }
  const secOf = new Map(pi.blocks.map((b) => [b.id, b.section ?? null]));
  const sittingList = sittingsOf(events, timeVisits);
  const S = screensOf(events, pi, P.settle_ms, new Map(sittingList.map((s) => [s.session, s.n])));
  const moves = traversal(events, pi, pvisits, P.settle_ms, new Map(sittingList.map((s) => [s.session, s.n])));
  const SO = sectionOrder(events, pi, moves, S.screens);
  const names = unitNames(pi);
  for (const x of moves) {
    if (MOVE_COUNTS[x.move]) m.add(MOVE_COUNTS[x.move]);
    if (x.move !== 'start' && x.move !== 'resume') m.add('moves');
    if (x.section_change) m.add('section_changes');
    if (x.mentioned) m.add(`${MOVE_COUNTS[x.move]}_mentioned`);
  }
  const captionOf = new Map(pi.blocks.filter((b) => b.type === 'caption' && b.of).map((b) => [b.of, b.id]));
  const switches = new Counter();
  for (const x of moves) if (x.move === 'figure_caption') switches.add(x.kind === 'figure' ? x.block : names.get(x.block).of);
  const passages = pi.blocks.filter((b) => dwellBlock.get(b.id) || readCount.get(b.id)).map((b) => ({
    block: b.id, unit: names.get(b.id).name, type: b.type, section: b.section ?? null, page: pageOf.has(b.id) ? pageOf.get(b.id) : null,
    active_ms: pyRound(dwellBlock.get(b.id)), visits: readCount.get(b.id), rereads: rereadCount.get(b.id) }));
  const secTotal = new Counter(), secDwell = new Counter(), secVisits = new Counter(), secRereads = new Counter(), secRead = new Counter();
  for (const b of pi.blocks) {
    const sid = b.section ?? null;
    secTotal.add(sid); secDwell.add(sid, dwellBlock.get(b.id)); secVisits.add(sid, readCount.get(b.id)); secRereads.add(sid, rereadCount.get(b.id));
    if (readCount.get(b.id)) secRead.add(sid);
  }
  const sections = [...pi.sections.entries()].filter(([sid]) => secTotal.get(sid)).map(([sid, sec]) => ({
    section: sid, title: sec.title ?? null, level: sec.level ?? null, active_ms: pyRound(secDwell.get(sid)),
    passages: secTotal.get(sid), passages_read: secRead.get(sid), visits: secVisits.get(sid), rereads: secRereads.get(sid), screen_ms: pyRound(S.secMs.get(sid)) }));
  let top = null;
  for (const x of sections) if (x.active_ms > 0 && (top === null || x.active_ms > top.active_ms)) top = x;

  const mentionMoves = new Counter();
  for (const x of moves) if (x.mentioned) mentionMoves.add(x.figure);
  const figures = [];
  for (const b of pi.blocks) {
    if (!VISUAL.has(b.type)) continue;
    const pages = [...info.keys()].filter((pg) => on(pg).figures.includes(b.id)).sort((x, y) => x - y);
    const citedOn = [...info.keys()].filter((pg) => on(pg).cites.has(b.id) && !on(pg).figures.includes(b.id)).sort((x, y) => x - y);
    const vs = settled.filter((v) => pages.includes(v.page));
    const screen = visits.filter((v) => pages.includes(v.page)).reduce((s, v) => s + v.active_ms, 0);
    const firstCite = settled.find((v) => citedOn.includes(v.page));
    figures.push({ block: b.id, label: b.label ?? null, type: b.type, pages, cited_on: citedOn, visits: vs.length, revisits: Math.max(0, vs.length - 1),
      screen_ms: screen, viewer_ms: viewer.get(b.id), viewer_opens: opens.get(b.id), zoom_ops: figZooms.get(b.id), zoom_ins: zoomIns.get(b.id),
      focus_ms: pyRound(dwellBlock.get(b.id)), caption: captionOf.get(b.id) ?? null,
      caption_ms: captionOf.has(b.id) ? pyRound(dwellBlock.get(captionOf.get(b.id))) : null, caption_switches: switches.get(b.id),
      focus_returns: rereadCount.get(b.id), mentioned_moves: mentionMoves.get(b.id),
      first_seen_before_citing_text: vs.length && firstCite ? vs[0].start < firstCite.start : null, ...S.onScreen(b.id, 'figures') });
  }

  // B. tables: in focus, enlarged in the viewer, zoomed there
  const tables = pi.blocks.filter((b) => b.type === 'table').map((b) => ({ block: b.id, label: b.label ?? null,
    focus_ms: pyRound(dwellBlock.get(b.id)), focus_returns: rereadCount.get(b.id),
    viewer_opens: opens.get(b.id), viewer_ms: viewer.get(b.id), zoom_ops: figZooms.get(b.id), zoom_ins: zoomIns.get(b.id), ...S.onScreen(b.id, 'tables') }));

  // B. repeated cross-referencing: the same passage and figure, moved between
  // (either way, one straight after the other) at least twice
  const xref = new Map();
  for (let i = 1; i < moves.length; i++) {
    const x = moves[i];
    if (x.move !== 'to_figure' && x.move !== 'to_text') continue;
    const text = x.move === 'to_figure' ? moves[i - 1].block : x.block;
    const key = `${text}|${x.figure}`;
    if (!xref.has(key)) xref.set(key, { kind: 'cross_reference_passage', text, figure: x.figure, moves: 0, mentioned: x.mentioned, start: x.start, end: x.end });
    const c = xref.get(key);
    c.moves += 1; c.end = x.end;
  }
  const crossPassage = [...xref.values()].filter((c) => c.moves >= 2);

  // C. sittings, breaks between them, pauses within them, resuming
  const sittings = sittingList;
  const days = new Set(sittings.map((s) => s.day));
  const breaks = sittings.slice(1).map((s) => s.break_before_ms);
  const pauses = pausesOf(events, P.pause_s * 1000);
  const resumptions = resumptionsOf(events);
  const lastPage = settled.length ? settled[settled.length - 1].page : null;

  const lbs = [];
  for (let i = 1; i < settled.length; i++) {
    const a = settled[i - 1], b = settled[i];
    if (a.page - b.page >= P.lookback_min_pages) {
      const returned = settled.slice(i + 1, i + 4).some((x) => Math.abs(x.page - a.page) <= 1);
      lbs.push({ kind: 'look_back', from_page: a.page, to_page: b.page, distance: a.page - b.page, returned, start: b.start, end: b.end,
        figure_page: on(b.page).figures.length > 0 && on(a.page).figures.every((f) => !on(b.page).figures.includes(f)) });
    }
  }
  const visitCount = new Counter();
  settled.forEach((v) => visitCount.add(v.page));
  const rereads = [...visitCount].filter(([, n]) => n >= 3).map(([pg, n]) => {
    const first = settled.find((v) => v.page === pg);
    return { kind: 're_reading', page: pg, visits: n, dwell_ms: dwellPage.get(pg), start: first.start, end: first.end };
  });
  for (const [blk, n] of readCount) {
    if (n < 3) continue;
    const first = psettled.find((v) => v.block === blk);
    rereads.push({ kind: 're_reading_passage', block: blk, section: secOf.has(blk) ? secOf.get(blk) : null, page: pageOf.has(blk) ? pageOf.get(blk) : null,
      visits: n, dwell_ms: dwellBlock.get(blk), start: first.start, end: first.end });
  }
  const brks = sittings.slice(1).map((s, k) => {
    const prev = sittings[k];
    const r = resumptions.find((x) => x.why === 'sitting' && x.at >= s.start && x.at <= s.end);
    return { kind: 'break', ms: s.break_before_ms, start: prev.end, end: s.start, from_page: prev.last_page, to_page: s.first_page,
      same_day: prev.day === s.day, resume_latency_ms: r ? r.latency_ms : null };
  });
  const longPauses = pauses.map((x) => ({ kind: 'pause', ...x }));

  const nVisual = pi.blocks.filter((b) => VISUAL.has(b.type)).length;
  const finished = events.some((e) => e.type === 'paper_finish');
  const nonzero = [...dwellPage.values()].filter((v) => v > 0);
  const med = (xs) => { const v = median(xs); return v === null ? null : r1(v); };
  const summary = {
    layout: events.some((e) => e.type === 'session_start' && (e.data || {}).layout === 'two') ? 'two' : paged ? 'pages' : 'one',
    n_pages: ifPaged(nPages), pages_seen: ifPaged(seen.size), coverage: nPages ? r3(seen.size / nPages) : null,
    page_turns: ifPaged(m.get('page_turns')), forward_turns: ifPaged(m.get('forward_turns')), backward_turns: ifPaged(m.get('backward_turns')),
    page_jumps: ifPaged(m.get('page_jumps')), turns_per_min: paged && activeMs ? r1(m.get('page_turns') / (activeMs / 60000)) : null,
    settled_turns: ifPaged(m.get('settled_turns')), settled_backward: ifPaged(m.get('settled_backward')), page_revisits: ifPaged(m.get('page_revisits')),
    section_jumps: m.get('section_jumps'), section_jumps_back: m.get('section_jumps_back'), section_jumps_ahead: m.get('section_jumps_ahead'),
    sections_jumped_to: jumpTo.size, most_jumped_section: topJump ? (pi.sections.get(topJump[0])?.title ?? topJump[0]) : null, most_jumped_section_n: topJump ? topJump[1] : 0,
    median_page_s: med(nonzero.map((v) => v / 1000)), scroll_px: pyRound(m.get('scroll_px')), wheel_px: pyRound(m.get('wheel_px')),
    passages_total: pi.blocks.length, passages_read: readCount.size,
    passage_moves: m.get('passage_moves'), passage_back: m.get('passage_back'), within_page_moves: m.get('within_page_moves'),
    passage_rereads: m.get('passage_rereads'), passages_reread: rereadCount.size,
    median_passage_s: med([...dwellBlock.values()].filter((v) => v > 0).map((v) => v / 1000)),
    top_section: top ? top.title : null,
    zoom_ops_page: m.get('zoom_ops_page'), zoom_magnitude_page: r2(m.get('zoom_magnitude_page')),
    nav_button: m.get('via_button'), nav_key: m.get('via_key'), nav_wheel: m.get('via_wheel'), nav_swipe: m.get('via_swipe'),
    nav_search: m.get('via_search'), nav_marks: m.get('via_marks'), searches: m.get('searches'), ref_clicks: m.get('ref_clicks'),
    figures_total: nVisual, figures_seen: figures.filter((f) => f.visits || f.viewer_opens || f.focus_ms || f.view_ms).length,
    figure_revisits: ifPaged(figures.reduce((s, f) => s + f.revisits, 0)),
    ...topFigure(figures, names, 'viewer_opens', 'most_enlarged'),
    ...topFigure(figures, names, 'focus_returns', 'most_returned'),
    ...topFigure(figures, names, 'mentioned_moves', 'most_crossref'),
    text_to_figure: ifPaged(m.get('text_to_figure')), figure_to_text: ifPaged(m.get('figure_to_text')),
    crossref_pairs: ifPaged(crossrefs.length), crossref_returns: ifPaged(crossrefs.reduce((s, c) => s + c.returns, 0)),
    figure_screen_s: ifPaged(r1(figures.reduce((s, f) => s + f.screen_ms, 0) / 1000)), figure_enlarged_s: r1(figures.reduce((s, f) => s + f.viewer_ms, 0) / 1000),
    figure_viewer_opens: m.get('figure_viewer_opens'), zoom_ops_figure: m.get('zoom_ops_figure'), zoom_magnitude_figure: r2(m.get('zoom_magnitude_figure')),
    figures_enlarged: figures.filter((f) => f.viewer_opens).length,
    figure_returns: figures.reduce((s, f) => s + f.focus_returns, 0), figure_focus_s: r1(figures.reduce((s, f) => s + f.focus_ms, 0) / 1000),
    moves_per_min: activeMs ? r1(m.get('moves') / (activeMs / 60000)) : null,
    tables_total: tables.length, tables_enlarged: tables.filter((t) => t.viewer_opens).length, table_viewer_opens: m.get('table_viewer_opens'),
    table_enlarged_s: r1(tables.reduce((s, t) => s + t.viewer_ms, 0) / 1000), zoom_ops_table: m.get('zoom_ops_table'), zoom_magnitude_table: r2(m.get('zoom_magnitude_table')),
    repeated_crossrefs: crossPassage.length, repeated_crossref_moves: crossPassage.reduce((s, c) => s + c.moves, 0),
    sittings: sittings.length, days: days.size, same_day: days.size <= 1,
    active_min: r1(activeMs / 60000), sittings_min: r1(sittings.reduce((s, x) => s + (x.end - x.start), 0) / 60000),
    span_h: sittings.length ? r1((sittings[sittings.length - 1].end - sittings[0].start) / 3600000) : 0,
    breaks: breaks.length, break_total_min: r1(breaks.reduce((s, x) => s + x, 0) / 60000), median_break_min: med(breaks.map((x) => x / 60000)),
    pauses: pauses.length, pause_total_min: r1(pauses.reduce((s, x) => s + x.ms, 0) / 60000),
    median_resumption_s: med(resumptions.map((r) => r.latency_ms / 1000)),
    resumptions_with_lookback: resumptions.filter((r) => r.went_back_60s).length,
    last_page: lastPage, finished, annotations: (annotations || []).length,
    page_sequence: settled.map((v) => v.page).join(' '),
    moves: m.get('moves'), moves_next: m.get('moves_next'), moves_skip_ahead: m.get('moves_skip_ahead'), moves_back: m.get('moves_back'),
    section_changes: m.get('section_changes'), moves_to_figure: m.get('moves_to_figure'), moves_to_text: m.get('moves_to_text'),
    moves_figure_to_figure: m.get('moves_figure_to_figure'), figure_caption_switches: m.get('figure_caption_switches'),
    moves_to_figure_mentioned: m.get('moves_to_figure_mentioned'), moves_to_text_mentioned: m.get('moves_to_text_mentioned'),
    traversal: traversalText(moves),
    screens: S.screens.length, screen_moves: S.moves, screen_moves_back: S.back,
    screen_moves_per_min: activeMs ? r1(S.moves / (activeMs / 60000)) : null, passages_seen: S.seen.size,
    go_backs: S.goBacks.length, go_back_s: r1(S.goBacks.reduce((t, g) => t + g.ms, 0) / 1000), go_backs_returned: S.goBacks.filter((g) => g.returned).length,
    go_backs_to_figure: S.goBacks.filter((g) => g.figures.length).length,
    figures_gone_back_to: figures.filter((f) => f.go_backs).length, repeated_figure_go_backs: figures.filter((f) => f.go_backs >= 2).length,
    figure_view_s: r1(figures.reduce((t, f) => t + f.view_ms, 0) / 1000), figure_view_returns: figures.reduce((t, f) => t + f.view_returns, 0),
    ...orderSummary(SO), avg_sitting_min: sittings.length ? r1(activeMs / sittings.length / 60000) : null,
    figure_zoom_ins: m.get('zoom_in_figure'), table_zoom_ins: m.get('zoom_in_table'),
    figure_enlarge_zoom: m.get('figure_viewer_opens') + m.get('zoom_in_figure'), table_enlarge_zoom: m.get('table_viewer_opens') + m.get('zoom_in_table'),
  };
  const round = (c) => Object.fromEntries([...c].map(([k, v]) => [String(k), pyRound(v)]));
  const episodes = [...crossrefs, ...crossPassage.map((c) => ({ ...c })), ...S.goBacks.map((g) => ({ ...g })), ...lbs, ...rereads, ...brks, ...longPauses].sort((a, b) => (a.start || 0) - (b.start || 0));
  episodes.forEach((e, i) => { e.id = `E${i + 1}`; });
  const pick = (v, keys) => Object.fromEntries(keys.map((k) => [k, v[k]]));
  return {
    params: P, summary,
    dwell: { page: round(dwellPage), block: round(dwellBlock), section: Object.fromEntries(sections.map((x) => [x.section, x.active_ms])) },
    pages: [...info.keys()].sort((x, y) => x - y).map((pg) => ({ page: pg, range: on(pg).range, figures: on(pg).figures, active_ms: pyRound(dwellPage.get(pg)) })),
    figures, tables, passages, sections, cross_references: crossPassage.map((c) => ({ ...c })),
    passage_visits: psettled.map((v) => pick(v, ['block', 'start', 'end', 'active_ms', 'method'])),
    sittings: sittings.map((s) => pick(s, ['n', 'session', 'start', 'end', 'date', 'first_page', 'last_page', 'turns', 'active_ms', 'end_reason', 'break_before_ms'])),
    visits: visits.map((v) => pick(v, ['page', 'start', 'end', 'active_ms', 'method', 'session'])),
    settled: settled.map((v) => pick(v, ['page', 'start', 'end', 'active_ms', 'method'])),
    pauses, resumptions, zooms, episodes, moves, jumps,
    screens: S.screens.map((s) => pick(s, ['start', 'end', 'active_ms', 'sitting', 'y', 'h', 'top', 'section', 'units', 'figures', 'tables'])),
    go_backs: S.goBacks.map((g) => ({ ...g })),
    section_runs: SO.runs, section_moves: SO.changes,
  };
}

// The order measures, from sectionOrder.
function orderSummary(SO) {
  const ch = SO.changes, jumps = ch.filter((c) => c.kind !== 'next');
  const n = (f) => ch.filter(f).length;
  const inOrder = n((c) => c.kind === 'next');
  return {
    reading_basis: SO.basis, sections_total: SO.n_sections, sections_read: new Set(SO.runs.map((r) => r.section)).size,
    section_moves: ch.length, in_order_moves: inOrder, in_order_share: ch.length ? r3(inOrder / ch.length) : null,
    read_in_order: ch.length ? inOrder === ch.length : null,
    jumps: jumps.length, jumps_back: n((c) => c.kind === 'back'), jumps_ahead: n((c) => c.kind === 'ahead'), jumps_return: n((c) => c.kind === 'return'),
    jumps_list: jumps.filter((c) => c.via === 'list').length, jumps_scroll: jumps.filter((c) => c.via === 'scroll').length,
    back_to_read: n((c) => c.kind === 'back' && c.read_before),
    back_to_read_scroll: n((c) => c.kind === 'back' && c.read_before && c.via === 'scroll'),
    back_to_read_list: n((c) => c.kind === 'back' && c.read_before && c.via === 'list'),
  };
}
