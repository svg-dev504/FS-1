// A plain-language account of one sitting for the researcher: what the
// participant did, in order, with the time into the sitting, the page numbers
// and names a person can follow ("Figure 2"). Flipping quickly through pages (shown for less than the
// settle time) is folded into the next real stop, as the analysis does.
// No page access here, so it also runs in tests and in the export.

const VISUAL = new Set(['figure', 'table', 'algorithm']);

export function clock(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}
const dur = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};
const short = (t, n = 34) => (t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t);

// id -> { name, index, type, section } for every block of a paper.
export function blockNames(paper) {
  const secs = new Map((paper.sections || []).map((s) => [s.id, s]));
  const count = new Map();
  const out = new Map();
  (paper.blocks || []).forEach((b, i) => {
    const title = short(secs.get(b.section)?.title || '');
    const key = `${b.section}|${b.type}`;
    const k = (count.get(key) || 0) + 1;
    count.set(key, k);
    let name;
    const bare = !b.label || /^\(?[a-z0-9]\)?$/i.test(b.label.trim());
    if (b.label && !bare) name = b.label;
    else if (b.type === 'paragraph') name = title ? `${title} ¶${k}` : `¶${k}`;
    else name = `${b.type}${b.label ? ' ' + b.label : ' ' + k}${title ? ' in ' + title : ''}`;
    out.set(b.id, { name, index: b.index ?? i, type: b.type, section: b.section });
  });
  return out;
}

const HOW = {
  start: 'Opened the paper on', restore: 'Opened the paper again on', search: 'Jumped with a search result to',
  marks: 'Jumped from their list of marks to', ref: 'Followed a link to',
};

// One event other than a page turn, in words; null for events not worth a line.
export function describe(e, nameOf = (id) => id, labelOf = () => null) {
  const d = e.data || {};
  const nm = () => nameOf(e.block_id) || 'the paper';
  switch (e.type) {
    case 'session_start': return `Opened the paper${d.phase === 'annotation' ? ' to mark it' : d.phase && d.phase !== 'reading' ? ` (${d.phase} phase)` : ''}${d.w ? ` · browser page area ${d.w} × ${d.h} px${d.screen_w ? ` (screen ${d.screen_w} × ${d.screen_h})` : ''}` : ''}`;
    case 'session_end': return { close: 'Closed the paper, to continue later', finish: 'Closed the paper and said they had finished it',
      pagehide: 'Left the page (closed the tab or went elsewhere)', phase_change: 'Sitting ended: you changed their stage' }[d.reason] || `Sitting ended (${d.reason || 'unknown'})`;
    case 'paper_finish': return 'Said they had finished reading';
    case 'zoom': return d.target === 'page' ? `Zoomed the page to ${Math.round((d.to || 1) * 100)}%`
      : d.target === 'text' ? `Changed the text size to ${Math.round((d.to || 1) * 100)}%`
      : `Zoomed ${nm()} from ${Math.round((d.from || 1) * 100)}% to ${Math.round((d.to || 1) * 100)}%`;
    case 'figure_open': return `Opened ${nm()} in the large viewer`;
    case 'figure_close': return `Closed the large viewer after ${dur(d.ms)}`;
    case 'ref_click': return `Clicked the link “${d.text || ''}”`;
    case 'search_query': return `Searched for “${d.q || ''}” (${d.n ?? 0} match${d.n === 1 ? '' : 'es'})`;
    case 'idle_start': return `Stopped interacting (no input for ${dur(d.after_ms)})`;
    case 'idle_end': return `Active again after ${dur(d.idle_ms)} without input`;
    case 'visibility': return d.state === 'hidden' ? 'Left the reader (switched tab or window)' : 'Came back to the reader';
    case 'annotation_create': { const l = labelOf(d.label_id); return `Marked ${nm()}${l ? ` as “${l}”` : d.custom ? ' in their own words' : ''}`; }
    case 'annotation_update': return `Changed a mark on ${nm()}`;
    case 'annotation_delete': return `Deleted a mark on ${nm()}`;
    case 'selection': return `Selected text in ${nm()} (${d.len ?? 0} characters)`;
    case 'copy': return 'Copied text';
    case 'link_out': return 'Opened a link outside the study';
    case 'help': return d.theme ? `Switched to ${d.theme === 'dark' ? 'night' : 'light'} mode` : 'Opened the help';
    case 'familiarity': return 'Rated how familiar the paper and topic are';
    default: return null;   // heartbeat, scroll, pan, window, resize, closes: shown in the raw log only
  }
}

const KIND = {
  session_start: 'session', session_end: 'session', paper_finish: 'session', zoom: 'figure', figure_open: 'figure', figure_close: 'figure',
  ref_click: 'jump', search_query: 'jump', idle_start: 'break', idle_end: 'break', visibility: 'break',
  annotation_create: 'mark', annotation_update: 'mark', annotation_delete: 'mark',
};

// events: one sitting's events. names: blockNames(paper).
// Returns rows sorted by time: { t, dt, kind, text, page?, block_id, held_ms? }.
// kind: read | back | jump | figure | break | mark | session | other.
export function sessionTimeline(events, names, { settleMs = 1500, labelOf = () => null } = {}) {
  events = [...events].sort((a, b) => a.t_client - b.t_client || (a.seq || 0) - (b.seq || 0));
  const t0 = events[0]?.t_client ?? 0;
  const rows = [];
  const nameOf = (id) => names.get(id)?.name || id;
  const byIndex = new Map([...names].map(([id, n]) => [n.index, id]));
  const figuresOn = (range) => {
    if (!Array.isArray(range)) return [];
    const out = [];
    for (let i = range[0]; i <= range[1]; i++) { const id = byIndex.get(i); if (id && VISUAL.has(names.get(id).type)) out.push(nameOf(id)); }
    return out;
  };
  const push = (t, kind, text, extra = {}) => rows.push({ t, dt: t - t0, kind, text, ...extra });
  let open = null;            // the page shown: { e, t, next }
  let lastStop = null;        // the last page shown at least settleMs
  let passed = [], chainStart = null;
  // Passages in focus while the page was shown (reading phase): { block, ms }.
  let fseg = null, reads = [];
  const closeFocus = (until) => {
    if (!fseg) return;
    const last = reads[reads.length - 1];
    if (last && last.block === fseg.block) last.ms += until - fseg.t; else reads.push({ block: fseg.block, ms: until - fseg.t });
    fseg = { block: fseg.block, t: until };
  };
  const settlePage = (until) => {
    if (!open) return;
    closeFocus(until);
    const held = until - open.t;
    const pg = open.e.data?.page;
    if (held < settleMs && open.next) {
      passed.push(pg);
      chainStart = chainStart || open.e;
      reads = [];
      return;
    }
    const how = (chainStart || open.e).data?.method || open.e.data?.method;
    const d = lastStop != null ? pg - lastStop : 0;
    let text, kind = 'read';
    if (HOW[how]) { text = `${HOW[how]} page ${pg}`; kind = ['start', 'restore'].includes(how) ? 'session' : 'jump'; }
    else if (d === 1) text = `Turned to page ${pg}`;
    else if (d > 1) { text = `Skipped ahead ${d} pages to page ${pg}`; kind = 'jump'; }
    else if (d === -1) { text = `Turned back to page ${pg}`; kind = 'back'; }
    else if (d < -1) { text = `Went back ${-d} pages to page ${pg}`; kind = 'back'; }
    else text = `Page ${pg}`;
    if (passed.length) text += ` (flipping through ${passed.length === 1 ? 'page' : 'pages'} ${passed.join(', ')})`;
    const read = reads.filter((x) => x.ms >= settleMs).map((x) => `${nameOf(x.block)} (${dur(x.ms)})`);
    if (read.length) text += ` — read ${read.join(', ')}`;
    const figs = figuresOn(open.e.data?.range);
    push(open.t, kind, text, { page: pg, block_id: open.e.block_id, held_ms: held, method: how || null, figures: figs, passages: read });
    lastStop = pg;
    passed = []; chainStart = null; reads = [];
  };
  for (const e of events) {
    if (e.type === 'focus' && e.block_id) {
      if (!fseg || fseg.block !== e.block_id) { closeFocus(e.t_client); fseg = { block: e.block_id, t: e.t_client }; }
      continue;
    }
    if (e.type === 'page' && Number.isInteger(e.data?.page)) {
      if (open && open.e.data.page === e.data.page) continue;
      if (open && e.data.method === 'layout') { open.e = { ...open.e, data: { ...open.e.data, page: e.data.page, range: e.data.range } }; continue; }
      if (open) { open.next = true; settlePage(e.t_client); }
      open = { e, t: e.t_client };
      continue;
    }
    if (e.type === 'session_end' && open) { settlePage(e.t_client); open = null; fseg = null; reads = []; }
    const text = describe(e, nameOf, labelOf);
    if (text) push(e.t_client, KIND[e.type] || 'other', text, { block_id: e.block_id || null, type: e.type, page: e.data?.page ?? null });
  }
  if (open) settlePage(events.length ? events[events.length - 1].t_client : open.t);
  return rows.sort((a, b) => a.t - b.t);
}

export function timelineCsvRows(rows, names) {
  return rows.map((r) => ({
    time_in_sitting: clock(r.dt), seconds: Math.round(r.dt / 100) / 10, clock_time: new Date(r.t).toISOString(),
    kind: r.kind, what: r.text, page: r.page ?? '', held_s: r.held_ms != null ? Math.round(r.held_ms / 100) / 10 : '',
    figures_on_page: (r.figures || []).join('; '), passages_read: (r.passages || []).join('; '),
    block_id: r.block_id || '', block: r.block_id ? names.get(r.block_id)?.name || '' : '',
  }));
}

// One line of a participant's activity log, in words (the Live page and the
// downloaded activity.csv use the same words); null when not worth a line.
// e.block_name: the name of the unit the event is about.
export function activityText(e, labelOf = () => null) {
  if (e.type?.startsWith('visit_')) return { visit_sign_in: 'signed in', visit_open_home: 'opened their paper list', visit_sign_out: 'signed out' }[e.type];
  if (e.type === 'page') {
    const d = e.data || {};
    if (d.method === 'start') return `opened the paper on page ${d.page}`;
    if (d.method === 'restore') return `opened the paper again on page ${d.page}`;
    if (d.method === 'search') return `jumped to page ${d.page} from a search`;
    if ((d.distance ?? 0) < 0) return `turned back to page ${d.page}`;
    if ((d.distance ?? 0) > 1) return `skipped ahead to page ${d.page}`;
    return null;
  }
  if (e.type === 'focus') {      // only moves back within a page: re-reading
    const d = e.data || {};
    return d.via !== 'page' && d.dir === 'backward' ? `went back to ${e.block_name || 'an earlier passage'}` : null;
  }
  const t = describe(e, () => e.block_name, labelOf);
  return t ? t.charAt(0).toLowerCase() + t.slice(1) : null;
}
