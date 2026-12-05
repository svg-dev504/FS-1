// Hand-written SVG charts for the dashboard: reading trace, block dwell strip,
// horizontal bars, grouped bars and a sparkline. Colours come from CSS roles
// (--series-1 text, --series-2 visual, --seq-* for magnitude) so dark mode
// swaps in one place. Every chart has a hover tooltip.

const NS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, ...kids) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) n.setAttribute(k, v);
  kids.flat().forEach((c) => c && n.append(c instanceof Node ? c : document.createTextNode(String(c))));
  return n;
}
export const fmtDur = (ms) => {
  if (ms == null) return '–';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(sec % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};

let tip;
function tooltip() {
  if (!tip) { tip = document.createElement('div'); tip.className = 'viz-tip'; tip.hidden = true; document.body.append(tip); }
  return tip;
}
export function showTip(evt, html) {
  const t = tooltip(); t.innerHTML = html; t.hidden = false;
  const w = t.offsetWidth, h = t.offsetHeight;
  let x = evt.clientX + 14, y = evt.clientY + 14;
  if (x + w > innerWidth - 8) x = evt.clientX - w - 14;
  if (y + h > innerHeight - 8) y = evt.clientY - h - 14;
  t.style.left = `${Math.max(8, x)}px`; t.style.top = `${Math.max(8, y)}px`;
}
export function hideTip() { if (tip) tip.hidden = true; }

function ticks(max, n = 5) {
  if (max <= 0) return [0];
  const raw = max / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw);
  const out = []; for (let v = 0; v <= max + 1e-9; v += step) out.push(+v.toFixed(6)); return out;
}

// Reading trace: x = minutes since first event, y = block index (top = start of
// the paper). Each visit is a horizontal segment, connected by thin vertical
// moves. Text visits blue, visual visits orange; pauses shaded.
export function traceChart(root, { visits, pauses = [], blocks, sections, episodes = [], annotations = [] }, { height = 360 } = {}) {
  root.replaceChildren();
  if (!visits.length) { root.append(Object.assign(document.createElement('p'), { className: 'muted small', textContent: 'No reading data yet.' })); return; }
  const W = root.clientWidth || 800, H = height, m = { l: 46, r: 12, t: 10, b: 30 };
  // Breaks longer than 5 min (between sittings) are collapsed to 30 s and
  // marked, so one long break does not squash the reading into a corner.
  const BREAK = 5 * 60000, KEEP = 30000;
  const cuts = [];   // [realStart, realEnd, removed]
  for (let k = 1; k < visits.length; k++) {
    const gap = visits[k].start - visits[k - 1].end;
    if (gap > BREAK) cuts.push([visits[k - 1].end, visits[k].start, gap - KEEP]);
  }
  const warp = (t) => { let w = t; for (const [a, b, r] of cuts) { if (t >= b) w -= r; else if (t > a) w -= Math.min(r, t - a); } return w; };
  const t0 = visits[0].start, t1 = Math.max(...visits.map((v) => v.end));
  const span = Math.max(60000, warp(t1) - warp(t0));
  const n = blocks.length;
  const x = (t) => m.l + ((warp(t) - warp(t0)) / span) * (W - m.l - m.r);
  const y = (i) => m.t + (i / Math.max(1, n - 1)) * (H - m.t - m.b);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'viz' });
  // section bands
  const secFirst = sections.map((sec) => ({ sec, i: blocks.findIndex((b) => b.section === sec.id) })).filter((o) => o.i >= 0 && o.sec.level === 1);
  let lastLabelY = -99;
  secFirst.forEach(({ sec, i }, k) => {
    const next = secFirst[k + 1] ? secFirst[k + 1].i : n;
    if (k % 2 === 0) svg.append(s('rect', { x: m.l, y: y(i) - 2, width: W - m.l - m.r, height: Math.max(1, y(next) - y(i)), class: 'band' }));
    if (y(i) - lastLabelY >= 12) {
      svg.append(s('text', { x: m.l - 6, y: y(i) + 4, class: 'axis-label', 'text-anchor': 'end' }, (sec.title.match(/^[\dA-Z.]+/) || [''])[0] || sec.title.slice(0, 4)));
      lastLabelY = y(i);
    }
  });
  cuts.forEach(([a, b, r]) => {
    const cx = (x(a) + x(b)) / 2;
    svg.append(s('line', { x1: cx, x2: cx, y1: m.t, y2: H - m.b, class: 'break' }));
    svg.append(s('text', { x: cx + 3, y: m.t + 10, class: 'axis-label' }, `break ${fmtDur(r + KEEP)}`));
  });
  // pauses
  pauses.forEach((p) => svg.append(s('rect', { x: x(p.start), y: m.t, width: Math.max(1, x(p.end) - x(p.start)), height: H - m.t - m.b, class: 'pause' })));
  // x axis
  const mins = span / 60000;
  const xw = (wm) => m.l + (wm * 60000 / span) * (W - m.l - m.r);
  ticks(mins, Math.max(3, Math.floor(W / 120))).forEach((v) => {
    svg.append(s('line', { x1: xw(v), x2: xw(v), y1: m.t, y2: H - m.b, class: 'grid' }));
    svg.append(s('text', { x: xw(v), y: H - 10, class: 'axis-label', 'text-anchor': 'middle' }, `${v}m`));
  });
  // moves
  let path = '';
  visits.forEach((v, k) => { path += `${k ? 'L' : 'M'}${x(v.start)},${y(v.index)} L${x(v.end)},${y(v.index)} `; });
  svg.append(s('path', { d: path, class: 'trace-move' }));
  // visit segments
  visits.forEach((v) => {
    const seg = s('line', { x1: x(v.start), x2: Math.max(x(v.start) + 2, x(v.end)), y1: y(v.index), y2: y(v.index), class: `trace-seg ${v.kind === 'visual' ? 'vis' : 'txt'}` });
    svg.append(seg);
  });
  // annotation ticks on the right edge
  annotations.forEach((a) => { if (a.block_index != null) svg.append(s('circle', { cx: W - m.r + 4, cy: y(a.block_index), r: 3, fill: a.label_color || '#777' })); });
  // episode highlight layer
  const hl = s('g', { class: 'hl' }); svg.append(hl);
  // hover
  const cross = s('line', { y1: m.t, y2: H - m.b, class: 'cross', visibility: 'hidden' });
  svg.append(cross);
  const hit = s('rect', { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: 'transparent' });
  svg.append(hit);
  hit.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    const px = (e.clientX - r.left) * (W / r.width);
    const v = visits.find((q) => x(q.start) <= px && px <= Math.max(x(q.end), x(q.start) + 2)) || visits.reduce((a, q) => (Math.abs(x(q.start) - px) < Math.abs(x(a.start) - px) ? q : a));
    cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
    const b = blocks[v.index];
    const sec = sections.find((q) => q.id === b.section);
    showTip(e, `<b>${b.label || b.type} · ${b.id}</b><br>${esc(sec ? sec.title : '')}<br>at ${fmtDur(warp(v.start) - warp(t0))} of reading · held ${fmtDur(v.active_ms)}${v.viewer_ms ? ` · viewer ${fmtDur(v.viewer_ms)}` : ''}<br><span class="muted">via ${v.method || '–'}</span><div class="tip-prev">${esc(b.preview || '')}</div>`);
  });
  hit.addEventListener('mouseleave', () => { hideTip(); cross.setAttribute('visibility', 'hidden'); });

  root.append(svg);
  return {
    highlight(ep) {
      hl.replaceChildren();
      if (!ep || ep.start == null) return;
      hl.append(s('rect', { x: x(ep.start), y: m.t, width: Math.max(3, x(ep.end ?? ep.start) - x(ep.start)), height: H - m.t - m.b, class: 'ep-hl' }));
    },
  };
}

// Page path: x = reading time (breaks between sittings collapsed and marked),
// y = page (page 1 at the top). Each page visit is a horizontal segment, joined
// by thin vertical moves; pages with a figure or table are shaded; flips
// shorter than the settle time are drawn faint.
export function pageChart(root, { visits, nPages, figurePages = new Set(), pauses = [], settleMs = 1500 }, { height = 300 } = {}) {
  root.replaceChildren();
  if (!visits.length) { root.append(Object.assign(document.createElement('p'), { className: 'muted small', textContent: 'No reading data yet.' })); return { highlight() {} }; }
  const W = root.clientWidth || 800, H = height, m = { l: 46, r: 12, t: 10, b: 30 };
  const BREAK = 5 * 60000, KEEP = 30000;
  const cuts = [];
  for (let k = 1; k < visits.length; k++) {
    const gap = visits[k].start - visits[k - 1].end;
    if (gap > BREAK) cuts.push([visits[k - 1].end, visits[k].start, gap - KEEP]);
  }
  const warp = (t) => { let w = t; for (const [a, b, r] of cuts) { if (t >= b) w -= r; else if (t > a) w -= Math.min(r, t - a); } return w; };
  const t0 = visits[0].start, t1 = Math.max(...visits.map((v) => v.end));
  const span = Math.max(60000, warp(t1) - warp(t0));
  const n = Math.max(nPages || 1, ...visits.map((v) => v.page));
  const x = (t) => m.l + ((warp(t) - warp(t0)) / span) * (W - m.l - m.r);
  const rowH = (H - m.t - m.b) / n;
  const y = (pg) => m.t + (pg - 0.5) * rowH;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'viz' });
  for (let pg = 1; pg <= n; pg++) {
    if (figurePages.has(pg)) svg.append(s('rect', { x: m.l, y: m.t + (pg - 1) * rowH, width: W - m.l - m.r, height: rowH, class: 'band fig-band' }));
    if (n <= 24 || pg === 1 || pg % 5 === 0 || pg === n) svg.append(s('text', { x: m.l - 6, y: y(pg) + 4, class: 'axis-label', 'text-anchor': 'end' }, `p${pg}`));
  }
  cuts.forEach(([a, b, r]) => {
    const cx = (x(a) + x(b)) / 2;
    svg.append(s('line', { x1: cx, x2: cx, y1: m.t, y2: H - m.b, class: 'break' }));
    svg.append(s('text', { x: cx + 3, y: m.t + 10, class: 'axis-label' }, `closed ${fmtDur(r + KEEP)}`));
  });
  pauses.forEach((p) => svg.append(s('rect', { x: x(p.start), y: m.t, width: Math.max(1, x(p.end) - x(p.start)), height: H - m.t - m.b, class: 'pause' })));
  const mins = span / 60000;
  const xw = (wm) => m.l + (wm * 60000 / span) * (W - m.l - m.r);
  ticks(mins, Math.max(3, Math.floor(W / 120))).forEach((v) => {
    svg.append(s('line', { x1: xw(v), x2: xw(v), y1: m.t, y2: H - m.b, class: 'grid' }));
    svg.append(s('text', { x: xw(v), y: H - 10, class: 'axis-label', 'text-anchor': 'middle' }, `${v}m`));
  });
  let path = '';
  visits.forEach((v, k) => { path += `${k ? 'L' : 'M'}${x(v.start)},${y(v.page)} L${x(v.end)},${y(v.page)} `; });
  svg.append(s('path', { d: path, class: 'trace-move' }));
  visits.forEach((v) => {
    svg.append(s('line', { x1: x(v.start), x2: Math.max(x(v.start) + 2, x(v.end)), y1: y(v.page), y2: y(v.page),
      class: `trace-seg ${figurePages.has(v.page) ? 'vis' : 'txt'}`, opacity: v.active_ms < settleMs ? 0.35 : 1 }));
  });
  const hl = s('g', { class: 'hl' }); svg.append(hl);
  const cross = s('line', { y1: m.t, y2: H - m.b, class: 'cross', visibility: 'hidden' });
  svg.append(cross);
  const hit = s('rect', { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: 'transparent' });
  svg.append(hit);
  hit.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    const px = (e.clientX - r.left) * (W / r.width);
    const v = visits.find((q) => x(q.start) <= px && px <= Math.max(x(q.end), x(q.start) + 2)) || visits.reduce((a, q) => (Math.abs(x(q.start) - px) < Math.abs(x(a.start) - px) ? q : a));
    cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
    showTip(e, `<b>Page ${v.page}</b>${figurePages.has(v.page) ? ' · has a figure/table' : ''}<br>at ${fmtDur(warp(v.start) - warp(t0))} of reading · ${fmtDur(v.active_ms)} on the page<br><span class="muted">${v.method ? `via ${esc(v.method)}` : ''}</span>`);
  });
  hit.addEventListener('mouseleave', () => { hideTip(); cross.setAttribute('visibility', 'hidden'); });
  root.append(svg);
  return {
    highlight(ep) {
      hl.replaceChildren();
      if (!ep || ep.start == null) return;
      hl.append(s('rect', { x: x(ep.start), y: m.t, width: Math.max(3, x(ep.end ?? ep.start) - x(ep.start)), height: H - m.t - m.b, class: 'ep-hl' }));
    },
  };
}

// Dwell strip: one cell per block in paper order, shade = active time
// (sequential blue), visual blocks outlined in orange below the strip.
export function dwellStrip(root, { blocks, dwell, sections }) {
  root.replaceChildren();
  const W = root.clientWidth || 800, H = 70, m = { l: 0, r: 0, t: 4, b: 22 };
  const n = blocks.length; const cw = (W - m.l - m.r) / n;
  const max = Math.max(1, ...blocks.map((b) => dwell[b.id] || 0));
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'viz' });
  const steps = ['var(--seq-0)', 'var(--seq-1)', 'var(--seq-2)', 'var(--seq-3)', 'var(--seq-4)', 'var(--seq-5)'];
  blocks.forEach((b, i) => {
    const v = dwell[b.id] || 0;
    const k = v <= 0 ? 0 : Math.min(5, 1 + Math.floor((Math.sqrt(v / max)) * 4.999));
    const r = s('rect', { x: m.l + i * cw + 0.5, y: m.t, width: Math.max(1, cw - 1), height: 34, fill: steps[k], rx: 1.5 });
    if (['figure', 'table', 'algorithm'].includes(b.type)) svg.append(s('rect', { x: m.l + i * cw + 0.5, y: m.t + 37, width: Math.max(1, cw - 1), height: 5, class: 'vis-mark', rx: 1 }));
    r.addEventListener('mousemove', (e) => {
      const sec = sections.find((q) => q.id === b.section);
      showTip(e, `<b>${b.label || b.type} · ${b.id}</b><br>${esc(sec ? sec.title : '')}<br>active time ${fmtDur(v)}<div class="tip-prev">${esc(b.preview || '')}</div>`);
    });
    r.addEventListener('mouseleave', hideTip);
    svg.append(r);
  });
  const l1 = sections.filter((q) => q.level === 1);
  l1.forEach((sec) => {
    const i = blocks.findIndex((b) => b.section === sec.id || sections.find((z) => z.id === b.section)?.parent === sec.id);
    if (i < 0) return;
    svg.append(s('line', { x1: m.l + i * cw, x2: m.l + i * cw, y1: m.t + 44, y2: H - 4, class: 'grid' }));
    svg.append(s('text', { x: m.l + i * cw + 2, y: H - 6, class: 'axis-label' }, (sec.title.match(/^[\dA-Z.]+/) || [''])[0] || sec.title.slice(0, 3)));
  });
  root.append(svg);
}

// The order the sections were read in: x = minutes of reading (time away from
// the paper left out, so a break between sittings does not stretch it),
// y = the paper's sections in order (top = start of the paper). Each stretch in
// a section is a bar on that section's row; the line between two stretches is
// coloured by the kind of change (in order, back, ahead, on again). A dashed
// line marks each new sitting. runs/changes: from the analysis (section_runs,
// section_moves); sections: [{id, title}] in the paper's order.
export const ORDER_KINDS = { next: 'in order', back: 'back', ahead: 'ahead, past sections not read', return: 'on again, to a section already read' };
export function pathChart(root, { runs, changes, sections }) {
  root.replaceChildren();
  if (!runs.length) { root.append(Object.assign(document.createElement('p'), { className: 'muted small', textContent: 'No section was read long enough yet.' })); return; }
  const row = sections.length > 30 ? 14 : 18;
  const W = root.clientWidth || 800, lw = Math.min(250, W * 0.34), m = { l: lw, r: 14, t: 8, b: 34 };
  const H = m.t + m.b + sections.length * row;
  const rowOf = new Map(sections.map((x, i) => [x.id, i]));
  const titleOf = new Map(sections.map((x) => [x.id, x.title || x.id]));
  const cum = []; let total = 0;
  for (const r of runs) { cum.push(total); total += r.active_ms; }
  const x = (ms) => m.l + (ms / Math.max(1, total)) * (W - m.l - m.r);
  const y = (sid) => m.t + (rowOf.get(sid) ?? 0) * row + row / 2;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'viz path' });
  sections.forEach((sec, i) => {
    if (i % 2 === 0) svg.append(s('rect', { x: m.l, y: m.t + i * row, width: W - m.l - m.r, height: row, class: 'band' }));
    const t = sec.title || sec.id;
    svg.append(s('text', { x: m.l - 8, y: m.t + i * row + row / 2 + 4, class: 'axis-label', 'text-anchor': 'end' }, t.length > 38 ? `${t.slice(0, 37)}…` : t));
  });
  const minutes = total / 60000;
  for (const v of ticks(minutes, 6)) {
    const xv = m.l + (v / Math.max(minutes, 1e-9)) * (W - m.l - m.r);
    svg.append(s('line', { x1: xv, x2: xv, y1: m.t, y2: H - m.b, class: 'grid' }));
    svg.append(s('text', { x: xv, y: H - m.b + 14, class: 'axis-label', 'text-anchor': 'middle' }, +v.toFixed(2)));
  }
  svg.append(s('text', { x: m.l + (W - m.l - m.r) / 2, y: H - 4, class: 'axis-label', 'text-anchor': 'middle' }, 'minutes of reading'));
  runs.forEach((r, k) => {
    if (k) {
      const c = changes[k - 1], a = runs[k - 1];
      if (r.sitting !== a.sitting) {
        svg.append(s('line', { x1: x(cum[k]), x2: x(cum[k]), y1: m.t, y2: H - m.b, class: 'break' }));
        svg.append(s('text', { x: x(cum[k]) + 3, y: m.t + 9, class: 'axis-label' }, `sitting ${r.sitting}`));
      }
      const line = s('line', { x1: x(cum[k]), x2: x(cum[k]), y1: y(a.section), y2: y(r.section), class: `path-move ${c.kind}` });
      line.addEventListener('mousemove', (e) => showTip(e, `<b>${esc(ORDER_KINDS[c.kind])}</b><br>${esc(titleOf.get(c.from))} → ${esc(titleOf.get(c.to))}${c.via === 'list' ? '<br>picked in the list of sections' : ''}`));
      line.addEventListener('mouseleave', hideTip);
      svg.append(line);
    }
    const seg = s('rect', { x: x(cum[k]), y: y(r.section) - 4, width: Math.max(2, x(cum[k] + r.active_ms) - x(cum[k])), height: 8, rx: 2, class: 'path-seg' });
    seg.addEventListener('mousemove', (e) => showTip(e, `<b>${esc(titleOf.get(r.section))}</b><br>${fmtDur(r.active_ms)} of reading${r.sitting ? ` · sitting ${r.sitting}` : ''}`));
    seg.addEventListener('mouseleave', hideTip);
    svg.append(seg);
  });
  root.append(svg);
  const legend = document.createElement('div');
  legend.className = 'legend small';
  legend.innerHTML = Object.entries(ORDER_KINDS).map(([k, t]) => `<span><i class="lg ${k}"></i>${esc(t)}</span>`).join('');
  root.append(legend);
}

// Horizontal bars, one series. items: [{label, value, title?}]
export function hbars(root, items, { format = (v) => v, height = 22 } = {}) {
  root.replaceChildren();
  if (!items.length) { root.append(Object.assign(document.createElement('p'), { className: 'muted small', textContent: 'No data.' })); return; }
  const W = root.clientWidth || 500, lw = Math.min(220, W * 0.42), H = items.length * height + 6;
  const max = Math.max(1e-9, ...items.map((d) => d.value));
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'viz' });
  items.forEach((d, i) => {
    const y = 3 + i * height;
    const w = Math.max(d.value > 0 ? 2 : 0, ((W - lw - 70) * d.value) / max);
    svg.append(s('text', { x: lw - 8, y: y + height / 2 + 4, class: 'bar-label', 'text-anchor': 'end' }, d.label.length > 34 ? d.label.slice(0, 33) + '…' : d.label));
    const bar = s('rect', { x: lw, y: y + 4, width: w, height: height - 8, rx: 3, class: d.cls || 'bar' });
    bar.addEventListener('mousemove', (e) => showTip(e, `<b>${esc(d.title || d.label)}</b><br>${format(d.value)}`));
    bar.addEventListener('mouseleave', hideTip);
    svg.append(bar);
    svg.append(s('text', { x: lw + w + 6, y: y + height / 2 + 4, class: 'bar-value' }, format(d.value)));
  });
  root.append(svg);
}

// Grouped vertical bars: groups (participants) x series (conditions A, B).
export function groupedBars(root, { groups, series, value, title, format = (v) => v }) {
  root.replaceChildren();
  const W = root.clientWidth || 360, H = 190, m = { l: 36, r: 8, t: 22, b: 26 };
  const vals = groups.flatMap((g) => series.map((sr) => value(g, sr.key) ?? 0));
  const max = Math.max(1e-9, ...vals);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'viz' });
  svg.append(s('text', { x: 0, y: 13, class: 'chart-title' }, title));
  const tk = ticks(max, 3);
  const yv = (v) => H - m.b - (v / Math.max(max, tk[tk.length - 1])) * (H - m.t - m.b);
  tk.forEach((v) => { svg.append(s('line', { x1: m.l, x2: W - m.r, y1: yv(v), y2: yv(v), class: 'grid' })); svg.append(s('text', { x: m.l - 4, y: yv(v) + 3, class: 'axis-label', 'text-anchor': 'end' }, +v.toFixed(2))); });
  const gw = (W - m.l - m.r) / Math.max(1, groups.length);
  const bw = Math.min(22, (gw - 8) / series.length - 2);
  groups.forEach((g, gi) => {
    const gx = m.l + gi * gw + (gw - (bw + 2) * series.length) / 2;
    series.forEach((sr, si) => {
      const v = value(g, sr.key);
      if (v == null) return;
      const top = yv(v);
      const r = s('rect', { x: gx + si * (bw + 2), y: top, width: bw, height: Math.max(0, H - m.b - top), rx: 3, class: `bar ${sr.cls}` });
      r.addEventListener('mousemove', (e) => showTip(e, `<b>${esc(g.label)} · ${esc(sr.label)}</b><br>${esc(title)}: ${format(v)}`));
      r.addEventListener('mouseleave', hideTip);
      svg.append(r);
    });
    svg.append(s('text', { x: m.l + gi * gw + gw / 2, y: H - 8, class: 'axis-label', 'text-anchor': 'middle' }, g.label));
  });
  root.append(svg);
}

export function sparkline(root, trace, { width = 220, height = 40 } = {}) {
  root.replaceChildren();
  const pts = trace.filter((p) => p[1] != null);
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, width, height, class: 'viz spark' });
  if (pts.length > 1) {
    const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
    const maxI = Math.max(1, ...pts.map((p) => p[1]));
    const x = (t) => 2 + ((t - t0) / Math.max(1, t1 - t0)) * (width - 4);
    const y = (i) => 3 + (i / maxI) * (height - 6);
    let d = ''; pts.forEach((p, k) => { d += `${k ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)} `; if (k < pts.length - 1) d += `L${x(pts[k + 1][0]).toFixed(1)},${y(p[1]).toFixed(1)} `; });
    svg.append(s('path', { d, class: 'spark-line' }));
    const last = pts[pts.length - 1];
    svg.append(s('circle', { cx: x(last[0]), cy: y(last[1]), r: 3, class: 'spark-dot' }));
  }
  root.append(svg);
}

function esc(t) { return String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
