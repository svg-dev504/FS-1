// Reading a stored file that is about to be changed. For up to a minute after
// a file is saved, the storage may still hand out the copy from before; a
// change made to that copy would undo the last one. So the file is asked for
// under a new address each time, and taken only if it is as recent as the
// database says the last save is.

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// savedAt(): when the file was last saved (a date, or null if not known);
// get(): the file, a fetch Response asked for afresh (or null).
export async function readCurrent({ savedAt, get, tries = 8, wait = () => pause(3000) }) {
  const due = Date.parse(await savedAt() || '');
  for (let k = 1; ; k++) {
    const res = await get();
    if (!res || !res.ok) throw new Error('The paper could not be read.');
    const at = Date.parse(res.headers.get('last-modified') || '');
    if (!(at < due - 999)) return res.text();          // times are kept in whole seconds
    if (k === tries) throw Object.assign(new Error('The last change to this paper is still being saved. Nothing was changed; try again in a minute.'), { stale: true });
    await wait();
  }
}

// Changes to one paper wait for each other: each reads it, works for some
// seconds and writes it back, so two at once would undo one another.
const last = new Map();
export function inTurn(id, work) {
  const mine = (last.get(id) || Promise.resolve()).then(work, work);
  last.set(id, mine);
  return mine;
}

// A signed link with an address of its own.
export const newAddress = (url) => `${url}${url.includes('?') ? '&' : '?'}fresh=${crypto.randomUUID()}`;
