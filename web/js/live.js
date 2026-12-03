// Live state for the dashboard: each participant's status, position and recent
// trace, built from their latest events and kept current through Supabase
// Realtime (every new event row reaches an admin's dashboard as it is saved).
// Alarms are raised here whenever a participant's status changes.
import { CONFIG, q, sb } from './sb.js';
import { loadPaper } from './paper.js';
import { blockNames } from './timeline.js';

export const ALARM_TEXT = {
  signed_in: 'signed in', opened_home: 'opened their paper list', signed_out: 'signed out',
  started: 'started reading', resumed: 'resumed reading', idle: 'has been idle', away: 'switched away from the reader',
  stalled: 'has gone silent (connection lost or tab closed?)', left: 'stopped reading', finished: 'finished reading a paper',
  annotation: 'added an annotation', phase: 'changed phase',
};

export class Live {
  constructor({ onState, onEvents, onAlarm }) {
    this.state = new Map();
    this.onState = onState; this.onEvents = onEvents; this.onAlarm = onAlarm;
    this.alarms = [];
    this.papers = new Map();
    this.chain = Promise.resolve();
  }

  async lookup(paperId) {
    if (!paperId) return () => null;
    if (!this.papers.has(paperId)) {
      try {
        const p = await loadPaper(paperId);
        const names = blockNames(p);
        this.papers.set(paperId, new Map(p.blocks.map((b) => [b.id, { ...b, name: names.get(b.id)?.name }])));
      }
      catch (_) { this.papers.set(paperId, new Map()); }
    }
    const m = this.papers.get(paperId);
    return (id) => m.get(id) || null;
  }

  base(p) {
    if (!this.state.has(p.user_id)) {
      this.state.set(p.user_id, { participant: p.user_id, code: p.code, phase: p.phase, alarm: p.alarm, status: 'offline',
        paper_id: null, page: null, n_pages: null, block: null, block_index: null, block_type: null, section: null, label: null, name: null, last_event_at: null, trace: [], shot: null });
    }
    const st = this.state.get(p.user_id);
    Object.assign(st, { code: p.code, phase: p.phase, alarm: p.alarm });
    return st;
  }

  // Rebuild every participant's last known position from the database.
  async start(participants) {
    // the latest screenshot of each participant
    const shots = await q(sb.from('screenshots').select('participant_id, session_id, paper_id, path, t_client, trigger, block_id')
      .order('id', { ascending: false }).limit(300)).catch(() => []);
    await Promise.all(participants.map(async (p) => {
      const st = this.base(p);
      st.shot = shots.find((x) => x.participant_id === p.user_id) || null;
      const [last, visit] = await Promise.all([
        q(sb.from('events').select('type, paper_id, t_server, data').eq('participant_id', p.user_id).order('id', { ascending: false }).limit(1)),
        q(sb.from('visits').select('kind, at').eq('participant_id', p.user_id).order('id', { ascending: false }).limit(1)),
      ]);
      const v = visit[0];
      const vAt = v ? Date.parse(v.at) / 1000 : 0;
      const eAt = last.length ? Date.parse(last[0].t_server) / 1000 : 0;
      st.last_visit = v ? { kind: v.kind, at: vAt } : null;
      if (v && vAt > eAt) {
        st.last_event_at = vAt;
        st.status = v.kind !== 'sign_out' && Date.now() / 1000 - vAt < 30 * 60 ? 'online' : 'offline';
      }
      if (!last.length) return;
      const e = last[0];
      st.paper_id = e.paper_id;
      st.last_event_at = Date.parse(e.t_server) / 1000;
      const age = Date.now() / 1000 - st.last_event_at;
      if (v && vAt > eAt) { /* status set from the sign-in above */ } else st.status = e.type === 'session_end' || age > 15 * 60 ? 'offline'
        : e.type === 'idle_start' ? 'idle' : e.type === 'visibility' && e.data?.state === 'hidden' ? 'away'
        : age > CONFIG.stallSeconds ? 'stalled' : 'reading';
      const pages = await q(sb.from('events').select('t_client, block_id, data').eq('participant_id', p.user_id).eq('paper_id', e.paper_id)
        .eq('type', 'page').order('id', { ascending: false }).limit(400));
      const look = await this.lookup(e.paper_id);
      st.trace = pages.reverse().map((f) => [f.t_client, f.data?.page ?? null]);
      if (pages.length) this.place(st, pages[pages.length - 1], look);
    }));
    this.channel = sb.channel('admin-live')
      // handle rows strictly in arrival order (onEvent awaits paper lookups)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'events' }, (msg) => { this.chain = this.chain.then(() => this.onEvent(msg.new)).catch(() => {}); })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'visits' }, (msg) => { this.chain = this.chain.then(() => this.onVisit(msg.new)).catch(() => {}); })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'screenshots' }, (msg) => {
        const st = this.state.get(msg.new.participant_id);
        if (st) { st.shot = msg.new; this.onShot?.(st); }
      })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'participants' }, (msg) => {
        const st = this.state.get(msg.new.user_id);
        if (st) { Object.assign(st, { phase: msg.new.phase, alarm: msg.new.alarm }); this.onState(st); }
      })
      .subscribe((status) => this.onConnection?.(status));
    this.timer = setInterval(() => this.watch(), 5000);
  }

  // Where they are: the page, and the passage in focus (page events carry it too).
  place(st, e, look) {
    const b = look(e.block_id);
    const d = e.data || {};
    const page = e.type === 'page' ? d.page ?? null : d.page ?? st.page ?? null;
    const nPages = e.type === 'page' ? d.n_pages ?? null : st.n_pages ?? null;
    Object.assign(st, { block: e.block_id, block_index: b?.index ?? null, block_type: b?.type ?? null, section: b?.section ?? null,
      label: b?.label ?? null, page, n_pages: nPages,
      name: [page ? `page ${page}${nPages ? ` of ${nPages}` : ''}` : null, b?.name ?? null].filter(Boolean).join(' · ') || e.block_id });
  }

  async onEvent(e) {
    let st = this.state.get(e.participant_id);
    if (!st) {
      const p = await q(sb.from('participants').select('*').eq('user_id', e.participant_id));
      if (!p.length) return;
      st = this.base(p[0]);
    }
    const look = await this.lookup(e.paper_id);
    e.block_name = look(e.block_id)?.name || e.block_id;
    const before = st.status;
    let status = ['offline', 'stalled'].includes(before) ? 'reading' : before;
    const alarms = [];
    const typ = e.type, data = e.data || {};
    st.paper_id = e.paper_id;
    if (typ === 'page' && Number.isInteger(data.page)) {
      this.place(st, e, look);
      st.trace.push([e.t_client, data.page]);
      if (st.trace.length > 400) st.trace.splice(0, st.trace.length - 400);
    } else if (typ === 'focus' && e.block_id) this.place(st, e, look);
    if (typ === 'session_start') { status = 'reading'; alarms.push('started'); }
    else if (typ === 'idle_start') status = 'idle';
    else if (typ === 'visibility' && data.state === 'hidden') status = 'away';
    else if (typ === 'idle_end' || (typ === 'visibility' && data.state === 'visible')) status = 'reading';
    else if (typ === 'session_end') { status = 'offline'; alarms.push('left'); }
    else if (typ === 'paper_finish') alarms.push('finished');
    else if (typ === 'annotation_create') alarms.push('annotation');
    else if (typ !== 'heartbeat' && ['idle', 'away'].includes(status)) status = 'reading';
    st.last_event_at = Date.now() / 1000;
    if (status !== before) {
      st.status = status;
      if (status === 'idle') alarms.push('idle');
      else if (status === 'away') alarms.push('away');
      else if (status === 'reading' && ['idle', 'away', 'stalled'].includes(before) && !alarms.includes('started')) alarms.push('resumed');
    }
    for (const k of alarms) this.alarm(st, k);
    this.onEvents(st, [e]);
    this.onState(st);
  }

  async onVisit(v) {
    let st = this.state.get(v.participant_id);
    if (!st) {
      const p = await q(sb.from('participants').select('*').eq('user_id', v.participant_id));
      if (!p.length) return;
      st = this.base(p[0]);
    }
    st.last_event_at = Date.now() / 1000;
    st.last_visit = { kind: v.kind, at: st.last_event_at };
    if (v.kind === 'sign_out') { st.status = 'offline'; this.alarm(st, 'signed_out'); }
    else {
      if (!['reading', 'idle', 'away'].includes(st.status)) st.status = 'online';
      this.alarm(st, v.kind === 'sign_in' ? 'signed_in' : 'opened_home');
    }
    this.onEvents(st, [{ type: `visit_${v.kind}`, t_client: Date.parse(v.at) || Date.now(), data: {} }]);
    this.onState(st);
  }

  alarm(st, kind) {
    const item = { participant: st.participant, code: st.code, kind, text: `${st.code} ${ALARM_TEXT[kind] || kind}`,
      paper_id: st.paper_id, at: Date.now() / 1000, notify: st.alarm };
    this.alarms.unshift(item);
    if (this.alarms.length > 300) this.alarms.length = 300;
    this.onAlarm(item);
  }

  watch() {
    const now = Date.now() / 1000;
    for (const st of this.state.values()) {
      if (st.status === 'online' && st.last_event_at && now - st.last_event_at > 30 * 60) {
        st.status = 'offline';
        this.onState(st);
      }
      if (['reading', 'idle'].includes(st.status) && st.last_event_at && now - st.last_event_at > CONFIG.stallSeconds) {
        st.status = 'stalled';
        this.alarm(st, 'stalled');
        this.onState(st);
      }
    }
  }
}
