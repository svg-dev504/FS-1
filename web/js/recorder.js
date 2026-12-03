// Short recordings of the reader for the researcher: about a minute each, a
// few per sitting, spread out (the first soon after the paper opens, the next
// ones some minutes apart). A sitting that ends early simply has fewer.
//
// rrweb records the page itself — its content, scrolling, pointer and clicks —
// so nothing outside the study page is captured and the browser asks nothing.
// A recording that is cut short by leaving the tab is saved if it is long
// enough; the next one is then scheduled as usual. Each recording is gzipped
// JSON in the private "recordings" bucket under <participant>/<session>/.
import { CONFIG, sb } from './sb.js';

const LIB = 'https://cdn.jsdelivr.net/npm/rrweb@2.3.1/+esm';
const rand = ([lo, hi]) => (lo + Math.random() * (hi - lo)) * 1000;

export class Recorder {
  constructor({ sessionId, userId }) {
    this.cfg = { enabled: true, count: 3, seconds: 50, first_after_s: [15, 40], gap_s: [180, 360], min_seconds: 12, ...(CONFIG.recordings || {}) };
    if (!this.cfg.enabled || typeof CompressionStream === 'undefined') return;
    Object.assign(this, { sessionId, userId, k: 0, stop: null, events: [], t0: 0, timer: null, failures: 0 });
    this.schedule(rand(this.cfg.first_after_s));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.stop) this.finish();        // save what there is before the tab goes away
    });
    addEventListener('pagehide', () => { if (this.stop) this.finish(); });
  }

  schedule(ms) {
    clearTimeout(this.timer);
    if (this.k >= this.cfg.count || this.failures >= 3) return;
    this.timer = setTimeout(() => this.begin(), ms);
  }

  async begin() {
    if (document.hidden) { this.schedule(5000); return; }   // wait until they are back
    let rrweb;
    try { rrweb = await import(LIB); } catch (_) { this.failures += 1; this.schedule(60000); return; }
    this.events = [];
    this.t0 = Date.now();
    this.block = document.querySelector('#doc .blk.focus')?.dataset.id || null;
    this.stop = rrweb.record({
      emit: (e) => this.events.push(e),
      blockClass: 'rr-block',
      inlineStylesheet: true,
      maskAllInputs: false,
      recordCanvas: false,
      collectFonts: false,
      sampling: { mousemove: 60, scroll: 120, media: 800, input: 'last' },
    });
    this.timer = setTimeout(() => this.finish(), this.cfg.seconds * 1000);
  }

  async finish() {
    if (!this.stop) return;
    clearTimeout(this.timer);
    try { this.stop(); } catch (_) {}
    this.stop = null;
    const events = this.events; this.events = [];
    const t1 = Date.now();
    if (t1 - this.t0 < this.cfg.min_seconds * 1000 || events.length < 3) { this.schedule(rand([20, 60])); return; }
    this.k += 1;
    const k = this.k;
    this.schedule(rand(this.cfg.gap_s));
    try {
      const gz = await new Response(new Blob([JSON.stringify(events)]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
      const path = `${this.userId}/${this.sessionId}/${k}-${this.t0}.json.gz`;
      const up = await sb.storage.from('recordings').upload(path, new Blob([gz], { type: 'application/gzip' }), { contentType: 'application/gzip', upsert: false });
      if (up.error) throw up.error;
      const { error } = await sb.from('recordings').insert({ session_id: this.sessionId, k, t_start: this.t0, t_end: t1,
        n_events: events.length, bytes: gz.size, block_id: this.block, path });
      if (error) throw error;
    } catch (x) {
      this.failures += 1;
      console.warn('recording not saved:', x?.message || x);
    }
  }
}
