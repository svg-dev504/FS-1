// Stand-in for web/js/recorder.js: notes that recordings were switched on (tests only).
window.__media = window.__media || [];
export class Recorder { constructor() { window.__media.push('recorder'); } }
