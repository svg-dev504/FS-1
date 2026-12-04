// A plain-language account of one sitting for the researcher: what the
// participant did, in order, with the time into the sitting, the sections they
// read in and names a person can follow ("Figure 2"). The reader scrolls, so
// there are no page turns: reading is told section by section, and a passage
// counts as read once it was in focus for the settle time (passing it while
// scrolling does not count), as in the analysis.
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
    out.set(b.id, { name, index: b.index ?? i, type: b.type, section: b.section, section_title: secs.get(b.section)?.title || null });
  });
  return out;
}

// One event, in words; null for events not worth a line (reading itself is
// told section by section by sessionTimeline).
export function describe(e, nameOf = (id) => id, labelOf = () => null) {
  const d = e.data || {};
  const nm = () => nameOf(e.block_id) || 'the paper';
  switch (e.type) {
    case 'session_start': return `Opened the paper${d.phase === 'annotation' ? ' to mark it' : d.phase && d.phase !== 'reading' ? ` (${d.phase} phase)` : ''}${d.w ? ` · browser page area ${d.w} × ${d.h} px${d.screen_w ? ` (screen ${d.screen_w} × ${d.screen_h})` : ''}` : ''}`;
    case 'session_end': return { close: 'Closed the paper, to continue later', finish: 'Closed the paper and said they had finished it',
      pagehide: 'Left the page (closed the tab or went elsewhere)', phase_change: 'Sitting ended: you changed their stage' }[d.reason] || `Sitting ended (${d.reason || 'unknown'})`;
    case 'paper_finish': return 'Said they had finished reading';
    case 'section_jump': return `Picked “${d.to_title || d.to_section || 'a section'}” in the list of sections${d.dir === 'backward' ? ' (back)' : d.dir === 'forward' ? ' (ahead)' : ''}`;
    case 'toc_open': return 'Opened the list of sections';
    case 'reached_end': return 'Reached the end of the paper';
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
  ref_click: 'jump', search_query: 'jump', section_jump: 'jump', toc_open: 'jump', reached_end: 'read',
  idle_start: 'break', idle_end: 'break', visibility: 'break',
  annotation_create: 'mark', annotation_update: 'mark', annotation_delete: 'mark',
};

// events: one sitting's events. names: blockNames(paper).
// Returns rows sorted by time: { t, dt, kind, text, section?, block_id, held_ms? }.
// kind: read | back | jump | figure | break | mark | session | other.
// One row for each stretch spent in a section, naming the passages read there
// (each in focus at least settleMs); stretches with none (scrolled past) are left out.
export function sessionTimeline(events, names, { settleMs = 1500, labelOf = () => null } = {}) {
  events = [...events].sort((a, b) => a.t_client - b.t_client || (a.seq || 0) - (b.seq || 0));
  const t0 = events[0]?.t_client ?? 0;
  const rows = [];
  const nameOf = (id) => names.get(id)?.name || id;
  const push = (t, kind, text, extra = {}) => rows.push({ t, dt: t - t0, kind, text, ...extra });
  let fseg = null;            // the unit in focus now: { block, t }
  let stretch = null;         // the section being read: { section, t, end, reads: [{ block, ms }], first }
  let furthest = -1;          // the furthest unit read so far (by its place in the paper)
  const closeFocus = (until) => {
    if (!fseg || !stretch) return;
    const last = stretch.reads[stretch.reads.length - 1];
    if (last && last.block === fseg.block) last.ms += until - fseg.t; else stretch.reads.push({ block: fseg.block, ms: until - fseg.t });
    stretch.end = until;
    fseg = { block: fseg.block, t: until };
  };
  const closeStretch = (until) => {
    if (!stretch) return;
    closeFocus(until);
    const read = stretch.reads.filter((x) => x.ms >= settleMs);
    if (read.length) {
      const first = names.get(read[0].block);
      const back = first && first.index < furthest;
      const title = first?.section_title || stretch.section || 'the paper';
      // Inside its own section a passage needs no section name: "¶2", not "1 Introduction ¶2".
      const pre = `${short(title)} `;
      const local = (id) => { const nm = nameOf(id); return nm.startsWith(pre) ? nm.slice(pre.length) : nm; };
      const words = read.map((x) => `${local(x.block)} (${dur(x.ms)})`);
      push(stretch.t, back ? 'back' : 'read', `${back ? 'Back in' : 'In'} ${title}: read ${words.join(', ')}`,
        { section: title, block_id: read[0].block, held_ms: stretch.end - stretch.t,
          figures: read.filter((x) => VISUAL.has(names.get(x.block)?.type)).map((x) => nameOf(x.block)), passages: words });
      for (const x of read) furthest = Math.max(furthest, names.get(x.block)?.index ?? -1);
    }
    stretch = null;
  };
  for (const e of events) {
    if (e.type === 'focus' && e.block_id) {
      if (fseg && fseg.block === e.block_id) continue;
      closeFocus(e.t_client);
      const sec = names.get(e.block_id)?.section ?? null;
      if (!stretch || stretch.section !== sec) { closeStretch(e.t_client); stretch = { section: sec, t: e.t_client, end: e.t_client, reads: [] }; }
      fseg = { block: e.block_id, t: e.t_client };
      continue;
    }
    if (e.type === 'session_end' || (e.type === 'visibility' && e.data?.state === 'hidden') || e.type === 'idle_start') {
      closeStretch(e.t_client); fseg = null;
    }
    const text = describe(e, nameOf, labelOf);
    if (text) push(e.t_client, KIND[e.type] || 'other', text, { block_id: e.block_id || null, type: e.type });
  }
  closeStretch(events.length ? events[events.length - 1].t_client : t0);
  return rows.sort((a, b) => a.t - b.t);
}

export function timelineCsvRows(rows, names) {
  return rows.map((r) => ({
    time_in_sitting: clock(r.dt), seconds: Math.round(r.dt / 100) / 10, clock_time: new Date(r.t).toISOString(),
    kind: r.kind, what: r.text, section: r.section ?? '', held_s: r.held_ms != null ? Math.round(r.held_ms / 100) / 10 : '',
    figures_read: (r.figures || []).join('; '), passages_read: (r.passages || []).join('; '),
    block_id: r.block_id || '', block: r.block_id ? names.get(r.block_id)?.name || '' : '',
  }));
}

// One line of a participant's activity log, in words (the Live page and the
// downloaded activity.csv use the same words); null when not worth a line.
// e.block_name: the name of the unit the event is about.
export function activityText(e, labelOf = () => null) {
  if (e.type?.startsWith('visit_')) return { visit_sign_in: 'signed in', visit_open_home: 'opened their paper list', visit_sign_out: 'signed out' }[e.type];
  if (e.type === 'page') return null;   // the reader scrolls: pages are not moves
  if (e.type === 'focus') {      // only moves back by scrolling: re-reading
    const d = e.data || {};
    return d.via !== 'list' && d.dir === 'backward' ? `went back to ${e.block_name || 'an earlier passage'}` : null;
  }
  const t = describe(e, () => e.block_name, labelOf);
  return t ? t.charAt(0).toLowerCase() + t.slice(1) : null;
}
