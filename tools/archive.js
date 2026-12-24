// Applies the newest LADD list to files that are already stored. Run it on a trusted computer with
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID set, never on the collecting server.
//   node tools/archive.js [--dry-run] [--jobs 4] [--dir data]
//
// - Half hours that were held back whole (full/ in the private bucket) are split and published.
// - Public files made with an older list are put together with their private part again and split
//   by the newest list, as aircraft that join the list must also disappear from older data.
// The lists are kept in <dir>/ladd and brought up to date first. Everything can be interrupted and started again.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { Filter, Lists } from '../src/ladd.js';
import { packSplit } from '../src/pack.js';
import { sync } from '../src/source.js';
import { PERIOD, slotOfStamp } from '../src/spool.js';
import { bucket } from './r2.js';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i < 0 ? d : process.argv[i + 1]; };
const dir = arg('--dir', 'data'), jobs = +arg('--jobs', 4), dry = process.argv.includes('--dry-run');
const open = bucket(process.env.PUBLIC_BUCKET || 'swimdump'), closed = bucket(process.env.PRIVATE_BUCKET || 'swimdump-private');
if (isMainThread) await sync(path.join(dir, 'ladd'));
const lists = new Lists(path.join(dir, 'ladd')), tmp = path.join(dir, 'tmp', 'archive'), current = lists.current();
if (!current) { console.error(`There is no current LADD list in ${dir}/ladd.`); process.exit(1); }
fs.mkdirSync(tmp, { recursive: true });

const stampOf = (key) => key.slice(-22, -9), isFile = (k) => k.endsWith('.swimpack');
const each = async (items, fn) => { const q = [...items]; await Promise.all(Array.from({ length: jobs }, async () => { while (q.length) await fn(q.shift()); })); };

/** The lines of a packed file, in blocks. */
async function* blocks(file) {
  const p = spawn(process.env.SWIMPACK || 'swimpack', ['d', file, '-'], { stdio: ['ignore', 'pipe', 'inherit'] }), end = once(p, 'close');
  let rest = [];
  try {
    for await (const c of p.stdout) {
      const e = c.lastIndexOf(10) + 1;
      if (e) { yield Buffer.concat([...rest, c.subarray(0, e)]); rest = []; }
      if (e < c.length) rest.push(c.subarray(e));
    }
    if ((await end)[0] !== 0 || rest.length) throw new Error(`${file} cannot be read`);
  } finally { p.kill(); }
}
async function* lines(file) {
  for await (const b of blocks(file)) for (let i = 0, n; (n = b.indexOf(10, i)) >= 0; i = n + 1) yield b.subarray(i, n + 1);
}
const timeOf = (l) => +l.latin1Slice(1, l.indexOf(44));
const idOf = (l) => `${timeOf(l)} ${/"MessageUUID":"([^"]*)/.exec(l.latin1Slice(0, 1500))?.[1] ?? l.latin1Slice(0, 1500)}`;

/** Public and private part as one again: an original takes the place of its trimmed line. */
async function* joined(a, b) {
  const orig = []; for await (const l of lines(b)) orig.push([timeOf(l), l]);
  const ids = new Set(orig.map(([, l]) => idOf(l)));
  let k = 0;
  for await (const l of lines(a)) {
    const t = timeOf(l);
    while (k < orig.length && orig[k][0] <= t) yield orig[k++][1];
    if (!ids.has(idOf(l))) yield l;
  }
  while (k < orig.length) yield orig[k++][1];
}

async function fetchTo(b, key, name) {
  const o = await b.get(key), file = path.join(tmp, name);
  if (!o) return null;
  fs.writeFileSync(file, o.body, { mode: 0o600 });
  return file;
}

// ---------- one half hour, in a worker thread ----------

const partsOf = (w) => ['a', 'b'].map((x) => path.join(tmp, `${stampOf(w.key)}.${x}`));
const sourceOf = (w) => { const [a, b] = partsOf(w); return () => (fs.existsSync(b) ? joined(a, b) : blocks(a)); };

/** Fetch a half hour and return the flight numbers of its withheld flights. */
async function learn(w) {
  const s = stampOf(w.key);
  for (const f of partsOf(w)) fs.rmSync(f, { force: true });
  if (!await fetchTo(w.full ? closed : open, (w.full ? 'full/' : '') + w.key, `${s}.a`)) throw new Error('it is gone');
  if (!w.full) await fetchTo(closed, `private/${w.key}`, `${s}.b`);
  const f = new Filter(lists.names(slotOfStamp(s) * PERIOD));
  for await (const b of sourceOf(w)()) f.learn(b);
  return [...f.refs];
}
/** Split it and store both parts. The held file goes last, when both are known to be stored. */
async function split(w, refs) {
  const r = await packSplit(stampOf(w.key), sourceOf(w), lists, new Set(refs), tmp);
  if (r.closed) await closed.put(`private/${w.key}`, r.closed.packed, r.closed.meta);
  await open.put(w.key, r.open.packed, r.open.meta, 'public, max-age=3600');
  if (w.full) await closed.delete(`full/${w.key}`);
  return `${r.open.meta.messages} public, ${r.closed?.meta.messages ?? 0} withheld or trimmed`;
}

if (!isMainThread) {
  parentPort.on('message', async (w) => {
    try { parentPort.postMessage({ ok: await (workerData ? split(w, workerData) : learn(w)) }); } catch (e) { parentPort.postMessage({ error: e.message }); }
  });
  await new Promise(() => {}); // until the main thread ends it
}

// ---------- all of them ----------

const work = (await closed.list('full/')).filter(isFile).map((k) => ({ key: k.slice(5), full: true }));
const held = new Set(work.map((w) => w.key));
await each((await open.list()).filter((k) => isFile(k) && !held.has(k)), async (key) => {
  if (((await open.head(key)).meta.ladd ?? '') < current) work.push({ key, full: false });
});
work.sort((a, b) => (a.key < b.key ? -1 : 1));
console.log(`${work.filter((w) => w.full).length} held half hours to split, ${work.filter((w) => !w.full).length} files to filter again with the list of ${current}`);
if (dry || !work.length) process.exit(0);

/** Give each item to one of `jobs` threads; `done(item, result, error)` gets what comes back. */
async function threads(items, data, done) {
  const q = [...items];
  await Promise.all(Array.from({ length: Math.min(jobs, q.length) }, async () => {
    const t = new Worker(new URL(import.meta.url), { argv: process.argv.slice(2), workerData: data });
    try { while (q.length) { const w = q.shift(); t.postMessage(w); const [m] = await once(t, 'message'); done(w, m.ok, m.error); } } finally { await t.terminate(); }
  }));
}

// First collect the flight numbers of withheld flights from all files, then split.
const refs = new Set(), months = new Set(); let failed = 0;
await threads(work, null, (w, r, error) => {
  if (error) throw new Error(`${w.key}: ${error}`); // without all flight numbers nothing is split
  for (const x of r) refs.add(x);
});
console.log(`${refs.size} flights to withhold`);
await threads(work, [...refs], (w, r, error) => {
  if (error) { failed++; console.error(`${w.key}: ${error}; left as it was`); } else { months.add(w.key.slice(0, 7)); console.log(`${w.key}: ${r}`); }
  for (const f of partsOf(w)) fs.rmSync(f, { force: true });
});
// The Worker rebuilds the lists of these months within 15 minutes.
for (const m of months) await closed.put(`reindex/${m}`, Buffer.from('{}'));
process.exit(failed ? 1 : 0);
