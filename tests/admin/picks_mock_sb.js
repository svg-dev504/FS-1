// Stand-in for web/js/sb.js on picks_test.html and pdf_figures_test.html: a
// tiny in-memory database with just the queries those use (select, eq,
// insert, update, count), and file storage (upload, download).
export const CONFIG = {};
export const tables = { assignments: [], reading_sessions: [], events: [], annotations: [], papers: [] };
export const files = new Map();     // storage path -> Blob
let nextId = 1;
export const q = async (x) => { const r = await x; if (r.error) throw r.error; return r.data ?? []; };
export async function rpc() { return null; }
function chain(t) {
  const st = { filters: [], op: 'select', head: false, fields: null, row: null };
  const rows = () => tables[t].filter((r) => st.filters.every(([k, v]) => r[k] === v));
  const c = {
    select(_cols, opts = {}) { if (st.op === 'select') st.head = !!opts.head; return c; },
    eq(k, v) { st.filters.push([k, v]); return c; },
    order() { return c; },
    insert(row) { st.op = 'insert'; st.row = row; return c; },
    update(fields) { st.op = 'update'; st.fields = fields; return c; },
    then(ok, bad) {
      let out;
      if (st.op === 'insert') { const r = { id: nextId++, status: 'not_started', ...st.row }; tables[t].push(r); out = { data: [r], error: null }; }
      else if (st.op === 'update') { const rs = rows(); rs.forEach((r) => Object.assign(r, st.fields)); out = { data: rs, error: null }; }
      else { const rs = rows(); out = st.head ? { data: null, count: rs.length, error: null } : { data: rs.map((r) => ({ ...r })), count: rs.length, error: null }; }
      return Promise.resolve(out).then(ok, bad);
    },
  };
  return c;
}
const storage = {
  async upload(path, blob) { files.set(path, blob); return { error: null }; },
  async download(path) { return files.has(path) ? { data: files.get(path), error: null } : { data: null, error: { message: 'not found' } }; },
  // '#': what is added to the address after it is not part of a blob's address
  async createSignedUrl(path) { return files.has(path) ? { data: { signedUrl: `${URL.createObjectURL(files.get(path))}#` }, error: null } : { data: null, error: { message: 'not found' } }; },
  async list() { return { data: [], error: null }; },
};
export const sb = { from: (t) => chain(t), storage: { from: () => storage } };
