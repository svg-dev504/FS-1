// Stand-in for web/js/logger.js: keeps the events in window.__events (tests only).
window.__events = [];
export class Logger {
  constructor(sessionId, { keep = null } = {}) { this.sessionId = sessionId; this.seq = 0; this.listeners = []; this.keep = keep; }
  log(type, block = null, data = {}) {
    const e = { session_id: this.sessionId, seq: ++this.seq, t_client: Date.now(), type, block_id: block, data };
    if (!this.keep || this.keep.has(type)) window.__events.push(e);
    for (const f of this.listeners) { try { f(e); } catch (_) {} }
    return e;
  }
  // Kept in sessionStorage too, so a test can read them after the page has left.
  async flush() { sessionStorage.setItem('__events', JSON.stringify(window.__events)); }
  close() {}
}
