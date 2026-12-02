// All study measures, computed from the raw events in the browser.
//
// A line-by-line port of app/analytics.py (the Python version stays for
// offline analysis of exports); tests/js/parity.mjs checks that both give the
// same numbers on the same events. Definitions are documented there.

export const VISUAL = new Set(['figure', 'table', 'algorithm']);
const NON_INTERACTION = new Set(['heartbeat', 'session_end', 'visibility', 'idle_start', 'window']);
export const DEFAULTS = { settle_ms: 1500, pause_s: 60, crossref_window_s: 300, lookback_min_blocks: 3 };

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

class Counter extends Map {
  get(k) { return super.get(k) || 0; }
  add(k, v = 1) { this.set(k, this.get(k) + v); }
}

function params(p) {
  const out = { ...DEFAULTS };
  for (const [k, v] of Object.entries(p || {})) if (k in out && v !== null && v !== undefined && v !== '') out[k] = Number(v);
  return out;
}

export function paperIndex(paper, overrides = {}) {
  const blocks = paper.blocks;
  const idx = new Map(blocks.map((b, i) => [b.id, i]));
  const sections = new Map(paper.sections.map((s) => [s.id, { ...s }]));
  for (const [sid, cat] of Object.entries(overrides || {})) if (sections.has(sid)) sections.get(sid).category = cat;
  const cites = new Map();
  for (const b of blocks) {
    for (const r of b.refs || []) {
      if (['figure', 'table', 'algorithm'].includes(r.kind)) {
        if (!cites.has(r.target)) cites.set(r.target, new Set());
        cites.get(r.target).add(b.id);
      }
    }
  }
  return { blocks, idx, byId: new Map(blocks.map((b) => [b.id, b])), sections, cites };
}

const kindOf = (b) => (b ? (VISUAL.has(b.type) ? 'visual' : 'text') : null);

export function buildVisits(events, pi) {
  const visits = [];
  let current = null, active = false, lastT = null, session = undefined, viewerOpen = null;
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
    if (typ === 'focus') {
      const to = e.block_id;
      if (current && current.block === to) continue;
      close(t);
      if (pi.idx.has(to)) current = { block: to, start: t, end: t, active_ms: 0, method: data.method ?? null, session, viewer_ms: 0, zooms: 0 };
      lastT = t;
    } else if (typ === 'idle_start' || (typ === 'visibility' && data.state === 'hidden')) {
      active = false;
    } else if (typ === 'idle_end' || (typ === 'visibility' && data.state === 'visible')) {
      active = true;
    } else if (typ === 'session_end') {
      close(t);
      active = false;
    } else if (typ === 'figure_open') {
      viewerOpen = t;
    } else if (typ === 'figure_close' && viewerOpen !== null) {
      if (current) current.viewer_ms += Math.max(0, t - viewerOpen);
      viewerOpen = null;
    } else if (typ === 'zoom' && current && data.target === 'figure') {
      current.zooms += 1;
    }
  }
  if (current) close(lastT);
  for (const v of visits) {
    const b = pi.byId.get(v.block);
    v.index = pi.idx.get(v.block);
    v.type = b ? b.type : null;
    v.kind = kindOf(b);
    v.section = b ? b.section : null;
  }
  return visits;
}

export function settle(visits, settleMs) {
  const out = [];
  for (const v of visits) {
    if (v.active_ms < settleMs && v.viewer_ms <= 0 && v.zooms === 0) continue;
    const prev = out[out.length - 1];
    if (prev && prev.block === v.block) {
      prev.active_ms += v.active_ms;
      prev.viewer_ms += v.viewer_ms;
      prev.end = v.end;
      continue;
    }
    out.push({ ...v });
  }
  return out;
}

function pausesOf(events, pauseMs) {
  const inter = events.filter((e) => !NON_INTERACTION.has(e.type));
  const out = [];
  for (let i = 1; i < inter.length; i++) {
    const a = inter[i - 1], b = inter[i];
    const gap = b.t_client - a.t_client;
    if (gap > pauseMs) out.push({ start: a.t_client, end: b.t_client, ms: gap, block: a.block_id ?? null, between_sessions: a.session_id !== b.session_id });
  }
  return out;
}

function resumptionsOf(events) {
  const backTimes = events.filter((e) => e.type === 'focus' && (e.data || {}).dir === 'backward').map((e) => e.t_client);
  const out = [];
  let pending = null;
  for (const e of events) {
    const typ = e.type, data = e.data || {};
    if (typ === 'session_start' || (typ === 'visibility' && data.state === 'visible')) {
      pending = { at: e.t_client, why: typ === 'session_start' ? 'session' : 'return', block: e.block_id ?? null };
      continue;
    }
    const automatic = typ === 'focus' && ['start', 'restore'].includes(data.method);
    if (pending && !automatic && !NON_INTERACTION.has(typ) && !['session_start', 'figure_close', 'familiarity', 'resize', 'window'].includes(typ)) {
      const back = backTimes.some((t) => t >= pending.at && t <= pending.at + 60000);
      out.push({ ...pending, latency_ms: e.t_client - pending.at, went_back_60s: back });
      pending = null;
    }
  }
  return out;
}

function crossrefEpisodes(settled, pi, windowMs) {
  const episodes = [];
  const byFig = new Map();
  settled.forEach((v, i) => { if (v.kind === 'visual') { if (!byFig.has(v.block)) byFig.set(v.block, []); byFig.get(v.block).push(i); } });
  for (const [fig, positions] of byFig) {
    let chain = [positions[0]];
    for (const p of positions.slice(1)) {
      const prev = chain[chain.length - 1];
      const between = settled.slice(prev + 1, p);
      if (between.length && between.some((x) => x.kind === 'text') && settled[p].start - settled[prev].end <= windowMs) chain.push(p);
      else { if (chain.length > 1) episodes.push(episode(fig, chain, settled, pi)); chain = [p]; }
    }
    if (chain.length > 1) episodes.push(episode(fig, chain, settled, pi));
  }
  return episodes;
}

function episode(fig, chain, settled, pi) {
  let texts = [];
  for (let k = 1; k < chain.length; k++) texts.push(...settled.slice(chain[k - 1] + 1, chain[k]).filter((x) => x.kind === 'text').map((x) => x.block));
  texts = [...new Set(texts)];
  const citing = pi.cites.get(fig) || new Set();
  return {
    kind: 'cross_reference', figure: fig, label: pi.byId.get(fig).label ?? null, returns: chain.length - 1,
    text_blocks: texts, text_cites_figure: texts.filter((t) => citing.has(t)),
    start: settled[chain[0]].start, end: settled[chain[chain.length - 1]].end,
    figure_ms: chain.reduce((s, i) => s + settled[i].active_ms, 0),
  };
}

function lookbacks(settled, pi, minBlocks) {
  const out = [];
  for (let i = 1; i < settled.length; i++) {
    const a = settled[i - 1], b = settled[i];
    if (a.index - b.index >= minBlocks) {
      const returned = settled.slice(i + 1, i + 4).some((x) => Math.abs(x.index - a.index) <= 1);
      out.push({ kind: 'look_back', from: a.block, to: b.block, distance: a.index - b.index, to_kind: b.kind, returned,
        start: b.start, end: b.end, cited: pi.cites.has(b.block) && pi.cites.get(b.block).has(a.block) });
    }
  }
  return out;
}

const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  if (!v.length) return null;
  const n = v.length;
  return r1(n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2);
};

export function analyse(events, paper, p = null, overrides = {}, annotations = []) {
  const P = params(p);
  const pi = paperIndex(paper, overrides);
  events = [...events].sort((a, b) => a.t_client - b.t_client || (a.seq || 0) - (b.seq || 0));
  const visits = buildVisits(events, pi);
  const settled = settle(visits, P.settle_ms);
  const m = new Counter();

  const nav = events.filter((e) => e.type === 'focus' && (e.data || {}).method && !['start', 'restore'].includes(e.data.method));
  m.set('focus_changes', nav.length);
  for (const e of nav) {
    const d = e.data || {};
    if (d.dir === 'backward') m.add('focus_backward');
    if (d.dir === 'forward') m.add('focus_forward');
    m.add(`via_${d.method || 'other'}`);
  }
  for (let i = 1; i < settled.length; i++) {
    const d = settled[i].index - settled[i - 1].index;
    m.add('settled_transitions');
    if (d > 0) m.add('settled_forward');
    if (d < 0) m.add('settled_backward');
    if (Math.abs(d) > 1) m.add('settled_jumps');
  }
  const seen = new Set(), figSeen = new Set();
  for (const v of settled) {
    if (seen.has(v.block)) { m.add('revisits'); if (v.kind === 'visual') m.add('figure_revisits'); }
    seen.add(v.block);
    if (v.kind === 'visual') figSeen.add(v.block);
  }
  const citedBy = (fig, t) => (pi.cites.get(fig) || new Set()).has(t);
  for (let i = 1; i < settled.length; i++) {
    const a = settled[i - 1], b = settled[i];
    if (a.kind === 'text' && b.kind === 'visual') {
      m.add('text_to_figure');
      if (citedBy(b.block, a.block)) m.add('text_to_figure_cited');
      else if (a.section === b.section) m.add('text_to_figure_same_section');
    } else if (a.kind === 'visual' && b.kind === 'text') {
      m.add('figure_to_text');
      if (citedBy(a.block, b.block)) m.add('figure_to_text_cited');
    }
  }
  const zooms = [];
  for (const e of events) {
    const d = e.data || {};
    if (e.type === 'scroll') { m.add('scroll_px', Math.abs(d.dy || 0)); m.add('scroll_inner_px', Math.abs(d.inner || 0)); }
    else if (e.type === 'zoom') {
      const frm = d.from || 1, to = d.to || 1;
      const mag = frm > 0 && to > 0 ? Math.abs(Math.log2(to / frm)) : 0;
      const target = d.target || 'figure';
      m.add(`zoom_ops_${target}`); m.add(`zoom_magnitude_${target}`, mag);
      zooms.push({ t: e.t_client, block: e.block_id ?? null, target, from: frm, to });
    } else if (e.type === 'search_query') m.add('searches');
    else if (e.type === 'ref_click') { m.add('ref_clicks'); m.add(`ref_clicks_${d.kind || 'other'}`); }
    else if (e.type === 'figure_open') m.add('figure_viewer_opens');
    else if (e.type === 'selection') m.add('text_selections');
  }
  const dwellBlock = new Counter(), viewerBlock = new Counter();
  for (const v of visits) { dwellBlock.add(v.block, v.active_ms); viewerBlock.add(v.block, v.viewer_ms); }
  const dwellSection = new Counter(), dwellCategory = new Counter(), dwellType = new Counter();
  for (const [bid, ms] of dwellBlock) {
    const b = pi.byId.get(bid);
    dwellSection.add(b.section, ms);
    dwellCategory.add((pi.sections.get(b.section) || {}).category || 'other', ms);
    dwellType.add(VISUAL.has(b.type) ? 'visual' : 'text', ms);
  }
  const activeMs = [...dwellBlock.values()].reduce((a, b) => a + b, 0);
  const pauses = pausesOf(events, P.pause_s * 1000);
  const resumptions = resumptionsOf(events);
  const sessions = new Set(events.map((e) => e.session_id));
  const spanMs = events.length ? events[events.length - 1].t_client - events[0].t_client : 0;

  const crossrefs = crossrefEpisodes(settled, pi, P.crossref_window_s * 1000);
  const lbs = lookbacks(settled, pi, P.lookback_min_blocks);
  const visitCount = new Counter();
  settled.forEach((v) => visitCount.add(v.block));
  const rereads = [...visitCount].filter(([, n]) => n >= 3).map(([b, n]) => ({ kind: 're_reading', block: b, visits: n, dwell_ms: dwellBlock.get(b) }));
  const longPauses = pauses.map((x) => ({ kind: 'pause', ...x }));
  const figures = [];
  for (const b of pi.blocks) {
    if (!VISUAL.has(b.type)) continue;
    const vs = settled.filter((v) => v.block === b.id);
    const cited = [...(pi.cites.get(b.id) || [])].sort((x, y) => pi.idx.get(x) - pi.idx.get(y));
    const firstCite = settled.find((v) => cited.includes(v.block));
    figures.push({ block: b.id, label: b.label ?? null, type: b.type, visits: vs.length, dwell_ms: dwellBlock.get(b.id),
      viewer_ms: viewerBlock.get(b.id), zoom_ops: zooms.filter((z) => z.block === b.id && z.target === 'figure').length,
      cited_by: cited, first_visit_before_citing_text: vs.length && firstCite ? vs[0].start < firstCite.start : null });
  }
  const wordRate = [];
  for (const v of settled) {
    const b = pi.byId.get(v.block);
    if (b.type === 'paragraph' && v.active_ms > 0 && b.words) wordRate.push(b.words / (v.active_ms / 60000));
  }
  const nBlocks = pi.blocks.length;
  const nVisual = pi.blocks.filter((b) => VISUAL.has(b.type)).length;
  const trans = Math.max(1, m.get('settled_transitions'));
  const noBetween = pauses.filter((x) => !x.between_sessions);
  const summary = {
    block_transitions: m.get('focus_changes'), backward_transitions: m.get('focus_backward'),
    settled_transitions: m.get('settled_transitions'), settled_backward: m.get('settled_backward'), settled_jumps: m.get('settled_jumps'),
    linearity: m.get('settled_transitions') ? r3(1 - (m.get('settled_backward') + m.get('settled_jumps')) / trans) : null,
    revisits: m.get('revisits'), coverage: nBlocks ? r3(new Set(settled.map((v) => v.block)).size / nBlocks) : 0,
    scroll_px: pyRound(m.get('scroll_px')), scroll_inner_px: pyRound(m.get('scroll_inner_px')),
    zoom_ops_text: m.get('zoom_ops_text'), zoom_ops_figure: m.get('zoom_ops_figure'),
    zoom_magnitude_text: r2(m.get('zoom_magnitude_text')), zoom_magnitude_figure: r2(m.get('zoom_magnitude_figure')),
    nav_wheel: m.get('via_wheel'), nav_key: m.get('via_key'), nav_click: m.get('via_click'), nav_outline: m.get('via_outline'),
    nav_search: m.get('via_search'), nav_ref: m.get('via_ref'), nav_back: m.get('via_back'), nav_touch: m.get('via_touch'),
    searches: m.get('searches'), ref_clicks: m.get('ref_clicks'),
    figures_visited: figSeen.size, figures_total: nVisual, figure_revisits: m.get('figure_revisits'),
    text_to_figure: m.get('text_to_figure'), text_to_figure_cited: m.get('text_to_figure_cited'),
    figure_to_text: m.get('figure_to_text'), figure_to_text_cited: m.get('figure_to_text_cited'),
    crossref_episodes: crossrefs.length, crossref_returns: crossrefs.reduce((s, c) => s + c.returns, 0),
    figure_dwell_s: r1(dwellType.get('visual') / 1000), figure_viewer_opens: m.get('figure_viewer_opens'),
    figure_share: activeMs ? r3(dwellType.get('visual') / activeMs) : null,
    sessions: sessions.size, span_min: r1(spanMs / 60000), active_min: r1(activeMs / 60000),
    pauses: noBetween.length, pause_total_min: r1(noBetween.reduce((s, x) => s + x.ms, 0) / 60000),
    median_resumption_s: median(resumptions.map((r) => r.latency_ms / 1000)),
    resumptions_with_lookback: resumptions.filter((r) => r.went_back_60s).length,
    median_words_per_min: median(wordRate), annotations: (annotations || []).length,
  };
  const round = (c) => Object.fromEntries([...c].map(([k, v]) => [k, pyRound(v)]));
  const episodes = [...crossrefs, ...lbs, ...rereads, ...longPauses].sort((a, b) => (a.start || 0) - (b.start || 0));
  episodes.forEach((e, i) => { e.id = `E${i + 1}`; });
  const pick = (v, keys) => Object.fromEntries(keys.map((k) => [k, v[k]]));
  return {
    params: P, summary,
    dwell: { block: round(dwellBlock), section: round(dwellSection), category: round(dwellCategory) },
    figures,
    visits: visits.map((v) => pick(v, ['block', 'index', 'type', 'kind', 'start', 'end', 'active_ms', 'method', 'section', 'viewer_ms'])),
    settled: settled.map((v) => pick(v, ['block', 'index', 'kind', 'start', 'end', 'active_ms'])),
    pauses, resumptions, zooms, episodes,
  };
}
