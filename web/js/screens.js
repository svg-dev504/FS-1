// Screenshots of the reader, for the researcher to see what a participant saw.
//
// Only the study page is drawn (by html-to-image, from the page itself): never
// the rest of the screen, other tabs or other programs, and the browser asks
// nothing. A picture is taken shortly after each notable interaction and at
// random moments, never closer together than min_gap_s, and not while the tab
// is hidden. Each one is uploaded to the private "screens" bucket under
// <participant>/<session>/ and recorded in the screenshots table with the
// number of the event it follows, so the dashboard can place it on the timeline.
//
// To keep the reader smooth, the picture is made from a copy of what is on
// screen (the top bar, the current page and any open panel); pictures on
// other pages are left out of the copy so they are not loaded again.
import { CONFIG, sb } from './sb.js';

const LIB = 'https://cdn.jsdelivr.net/npm/html-to-image@1.11.11/+esm';
const OVERLAYS = ['marks', 'viewer', 'modal', 'mark-pop', 'help', 'conn-warn'];
let lib = null;

// Which logged events are worth a picture, and under what name.
function triggerFor(e) {
  const d = e.data || {};
  switch (e.type) {
    case 'ref_click': return 'ref_click';
    case 'figure_open': return 'figure_open';
    case 'zoom': return 'zoom';
    case 'search_query': return 'search';
    case 'annotation_create': case 'annotation_update': return 'annotation';
    case 'idle_end': return 'resume';
    case 'visibility': return d.state === 'visible' ? 'resume' : null;
    case 'focus': return d.dir === 'backward' && d.via !== 'page' ? 'look_back' : null;   // going back to re-read
    case 'page':
      if (d.method === 'start' || d.method === 'restore') return 'start';
      if (d.method === 'layout') return null;
      if (d.method === 'search') return 'search';
      if ((d.distance ?? 0) <= -2) return 'look_back';
      if (Math.abs(d.distance ?? 0) >= 2) return 'jump';
      return 'page';
    default: return null;
  }
}

export class Screens {
  constructor({ logger, sessionId, userId }) {
    this.cfg = { enabled: true, min_gap_s: 10, random_s: [40, 100], max_per_session: 300, max_width: 1280, quality: 0.6, ...(CONFIG.screenshots || {}) };
    if (!this.cfg.enabled || !logger?.listeners) return;
    Object.assign(this, { logger, sessionId, userId, n: 0, last: 0, busy: false, timer: null, failures: 0 });
    logger.listeners.push((e) => { const t = triggerFor(e); if (t) this.request(t, e); });
    this.scheduleRandom();
  }

  scheduleRandom() {
    const [lo, hi] = this.cfg.random_s;
    setTimeout(() => { this.request('random', null); this.scheduleRandom(); }, (lo + Math.random() * (hi - lo)) * 1000);
  }

  // Wait a moment so the picture shows the result of the action (the jump done,
  // the figure open, the zoom settled); a later request in that moment replaces
  // an earlier one.
  request(trigger, event) {
    if (this.n >= this.cfg.max_per_session || this.failures >= 5) return;
    clearTimeout(this.timer);
    const wait = trigger === 'zoom' ? 900 : trigger === 'random' ? 0 : 600;
    this.timer = setTimeout(() => this.capture(trigger, event), wait);
  }

  async capture(trigger, event) {
    const now = Date.now();
    if (this.busy || document.hidden) return;
    if (trigger !== 'start' && now - this.last < this.cfg.min_gap_s * 1000) return;
    this.busy = true; this.last = now;
    let scene = null;
    try {
      lib = lib || await import(LIB);
      scene = buildScene();
      const W = innerWidth, H = innerHeight;
      const canvas = await lib.toCanvas(scene, {
        width: W, height: H, pixelRatio: Math.min(1, this.cfg.max_width / W),
        skipFonts: true, cacheBust: false, backgroundColor: getComputedStyle(document.body).backgroundColor,
      });
      scene.remove(); scene = null;
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', this.cfg.quality));
      if (!blob) throw new Error('no image');
      const seq = event?.seq ?? this.logger.seq;
      const path = `${this.userId}/${this.sessionId}/${String(seq).padStart(5, '0')}-${trigger}-${now}.jpg`;
      const up = await sb.storage.from('screens').upload(path, blob, { contentType: 'image/jpeg', upsert: false });
      if (up.error) throw up.error;
      const { error } = await sb.from('screenshots').insert({
        session_id: this.sessionId, seq, t_client: now, trigger, block_id: event?.block_id ?? currentBlock(),
        path, width: canvas.width, height: canvas.height, bytes: blob.size,
      });
      if (error) throw error;
      this.n += 1; this.failures = 0;
    } catch (x) {
      this.failures += 1;
      console.warn('screenshot not saved:', x?.message || x);
    } finally {
      scene?.remove();
      this.busy = false;
    }
  }
}

function currentBlock() { return document.body.dataset.block || null; }

// A copy of what is on screen, placed off-screen at the same size: the top bar
// (with the page number), the current page at its scroll position and any open panel.
function buildScene() {
  const W = innerWidth, H = innerHeight;
  const scene = document.createElement('div');
  scene.setAttribute('aria-hidden', 'true');
  scene.className = 'rr-block';   // not part of the page recordings
  scene.style.cssText = `position:fixed;left:${-W - 100}px;top:0;width:${W}px;height:${H}px;overflow:hidden;`
    + 'transform:translateZ(0);pointer-events:none;background:var(--bg);';
  const bar = document.querySelector('header.bar');
  if (bar) { const bc = bar.cloneNode(true); bc.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id')); scene.append(bc); }
  const doc = document.getElementById('doc');
  if (doc) {
    const page = Number(document.body.dataset.page || 1) - 1;
    const dc = doc.cloneNode(true);
    dc.removeAttribute('id');
    dc.querySelectorAll('.turn').forEach((n) => n.remove());
    // Same size boxes, no picture: images outside the current page are not drawn.
    const clip = doc.querySelector('.page .clip')?.getBoundingClientRect();
    const src = [...doc.querySelectorAll('.page .blk')];
    dc.querySelectorAll('.page .blk').forEach((c, i) => {
      const b = src[i];
      if (!b) return;
      const onPage = !clip || [...b.getClientRects()].some((r) => r.right > clip.left && r.left < clip.right);
      if (onPage) return;
      c.querySelectorAll('img').forEach((im, k) => {
        const o = b.querySelectorAll('img')[k];
        im.removeAttribute('src'); im.removeAttribute('srcset');
        if (o) { im.style.width = `${o.offsetWidth}px`; im.style.height = `${o.offsetHeight}px`; }
      });
    });
    dc.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    dc.style.overflow = 'hidden';
    const wrap = dc.querySelector('.sheet-wrap');
    if (wrap) wrap.style.marginTop = `${-doc.scrollTop}px`;
    dc.dataset.page = String(page + 1);
    scene.append(dc);
  }
  for (const id of OVERLAYS) {
    const n = document.getElementById(id);
    if (!n || n.hidden || getComputedStyle(n).display === 'none') continue;
    const c = n.cloneNode(true);
    const src = n.querySelectorAll('input, textarea'), dst = c.querySelectorAll('input, textarea');
    src.forEach((s, i) => { if (s.type === 'radio' || s.type === 'checkbox') dst[i].toggleAttribute('checked', s.checked); else dst[i].setAttribute('value', s.value); });
    scene.append(c);
  }
  document.body.append(scene);
  return scene;
}
