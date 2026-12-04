// Stand-in for web/js/live.js on the dashboard test page: nobody is online.
export const ALARM_TEXT = {};
export class Live {
  constructor(opts = {}) { Object.assign(this, opts); this.state = new Map(); }
  async start() { this.onConnection?.('SUBSCRIBED'); }
  async load() { return []; }
}
