// Event logger: numbered events per session, saved to Supabase in batches.
// The database ignores a (session, seq) it already has, so anything not yet
// confirmed is simply sent again; on leaving the page the rest goes out in a
// keepalive request.
// keep: if given, only these event types are saved; the others still reach the
// listeners (so a mark can still trigger a screenshot) but are not stored.
// Marking uses this: nothing the reader does there is logged.
import { CONFIG, accessToken, friendly, sb } from './sb.js';

export class Logger {
  constructor(sessionId, { onStatus, keep = null } = {}) {
    this.sessionId = sessionId;
    this.keep = keep;
    this.seq = 0;
    this.queue = [];
    this.busy = false;
    this.failures = 0;
    this.onStatus = onStatus;
    this.listeners = [];          // called with every event as it is logged (screenshots use this)
    this.timer = setInterval(() => this.flush(), 1500);
  }

  log(type, block = null, data = {}) {
    const e = { session_id: this.sessionId, seq: ++this.seq, t_client: Date.now(), type, block_id: block, data };
    if (!this.keep || this.keep.has(type)) this.queue.push(e);
    if (this.queue.length > 20000) this.queue.splice(0, this.queue.length - 20000);
    for (const f of this.listeners) { try { f(e); } catch (_) { /* a listener never breaks logging */ } }
    return e;
  }

  async flush() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    const batch = this.queue.slice(0, 300);
    try {
      const { error } = await sb.from('events').upsert(batch, { onConflict: 'session_id,seq', ignoreDuplicates: true });
      if (error) throw error;
      const upto = batch[batch.length - 1].seq;
      this.queue = this.queue.filter((e) => e.seq > upto);
      if (this.failures) this.onStatus?.(true);
      this.failures = 0;
    } catch (error) {
      this.failures += 1;
      if (this.failures >= 3) this.onStatus?.(false, friendly(error).message, this.queue.length);
    } finally {
      this.busy = false;
    }
  }

  beacon() {
    if (!this.queue.length || !accessToken) return;
    try {
      fetch(`${CONFIG.supabaseUrl}/rest/v1/events?on_conflict=session_id,seq`, {
        method: 'POST', keepalive: true,
        headers: { apikey: CONFIG.supabaseAnonKey, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json',
                   Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify(this.queue.slice(0, 120)),     // keepalive bodies are limited to 64 KB
      }).catch(() => {});
    } catch (_) {}
  }

  close() {
    this.beacon();
    clearInterval(this.timer);
  }
}
