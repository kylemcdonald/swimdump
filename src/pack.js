// Turns finished half hours of the spool into archive files: compress, decompress again and
// compare, upload, and only then delete the raw files.
//   node src/pack.js          run for ever
//   node src/pack.js --once   pack what is ready and exit
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { PERIOD, ready, slotOfStamp } from './spool.js';

const SWIMPACK = process.env.SWIMPACK || 'swimpack';
const GAP_MS = 10e3; // the feed never pauses this long by itself

export const keyOf = (s) => `${s.slice(0, 4)}/${s.slice(4, 6)}/${s.slice(6, 8)}/${s}.swimpack`;

/** Counts lines, finds silences, and hashes, as the data passes. */
class Meter {
  constructor(from) { this.sha = crypto.createHash('sha256'); this.bytes = 0; this.messages = 0; this.first = null; this.last = from; this.gaps = []; this.head = ''; this.inHead = true; }
  time(t) {
    if (t - this.last > GAP_MS) this.gaps.push([this.last, t]);
    this.last = Math.max(this.last, t);
  }
  add(b) {
    this.sha.update(b); this.bytes += b.length;
    for (let i = 0; i < b.length;) {
      if (this.inHead) { // the receive time: "[1797831298152,"
        const c = b.indexOf(44, i), e = c < 0 ? b.length : c;
        this.head += b.toString('latin1', i, e);
        if (c < 0) return;
        const t = +this.head.slice(1);
        this.first ??= t; this.time(t);
        this.head = ''; this.inHead = false; i = e;
      }
      const n = b.indexOf(10, i);
      if (n < 0) return;
      this.messages++; this.inHead = true; i = n + 1;
    }
  }
}

async function run(args, feed, onData) {
  const p = spawn(SWIMPACK, args, { stdio: [feed ? 'pipe' : 'ignore', onData ? 'pipe' : 'ignore', 'inherit'] });
  const end = once(p, 'close');
  end.catch(() => {});
  const reading = onData && (async () => { for await (const b of p.stdout) onData(b); })();
  if (feed) {
    let broken = null;
    p.stdin.on('error', (e) => { broken = e; });
    for await (const b of feed) {
      if (broken) break;
      if (!p.stdin.write(b)) await Promise.race([once(p.stdin, 'drain'), end]);
    }
    p.stdin.end();
  }
  await reading;
  const [code] = await end;
  if (code !== 0) throw new Error(`swimpack ${args[0]} failed (${code})`);
}

/** The lines of one spool file as [receive time, line]. */
async function* linesOf(file) {
  let rest = Buffer.alloc(0);
  for await (const c of fs.createReadStream(file).pipe(zlib.createGunzip())) {
    const b = rest.length ? Buffer.concat([rest, c]) : c;
    let i = 0;
    for (let n; (n = b.indexOf(10, i)) >= 0; i = n + 1) yield [+b.toString('latin1', i + 1, b.indexOf(44, i)), b.subarray(i, n + 1)];
    rest = b.subarray(i);
  }
  if (rest.length) throw new Error(`${path.basename(file)} ends inside a line`);
}

/** All lines of `files` in order of receive time, in blocks. */
export async function* merged(files) {
  const heads = [];
  for (const f of files) { const it = linesOf(f), r = await it.next(); if (!r.done) heads.push({ it, v: r.value }); }
  let out = [], size = 0;
  while (heads.length) {
    let k = 0;
    for (let i = 1; i < heads.length; i++) if (heads[i].v[0] < heads[k].v[0]) k = i;
    const h = heads[k];
    out.push(h.v[1]); size += h.v[1].length;
    if (size > 1 << 20) { yield Buffer.concat(out); out = []; size = 0; }
    const r = await h.it.next();
    if (r.done) heads.splice(k, 1); else h.v = r.value;
  }
  if (size) yield Buffer.concat(out);
}

/** Compress `files` (gzipped JSON lines) into `out` and prove that it restores exactly. */
export async function pack(stamp, files, out) {
  const from = slotOfStamp(stamp) * PERIOD, m = new Meter(from);
  await run(['c', '-', out], (async function* () {
    for await (const b of merged(files)) { m.add(b); yield b; }
  })());
  const last = m.last;
  m.time(from + PERIOD);
  const raw = m.sha.digest('hex'), back = crypto.createHash('sha256');
  await run(['d', out, '-'], null, (b) => back.update(b));
  if (back.digest('hex') !== raw) throw new Error(`${stamp}: the compressed file does not restore the original`);
  const packed = fs.readFileSync(out);
  return { packed, meta: { messages: m.messages, first: m.first, last, rawBytes: m.bytes, rawSha256: raw, sha256: crypto.createHash('sha256').update(packed).digest('hex'), gaps: m.gaps } };
}

export async function upload(key, packed, meta) {
  const r = await fetch(`${process.env.UPLOAD_URL}/${key}`, {
    method: 'PUT', body: packed, signal: AbortSignal.timeout(300e3),
    headers: { authorization: `Bearer ${process.env.UPLOAD_SECRET}`, 'content-type': 'application/octet-stream', 'x-meta': JSON.stringify(meta) },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`upload of ${key}: ${r.status} ${text.slice(0, 200)}`);
  const got = JSON.parse(text);
  if (got.size !== packed.length || got.sha256 !== meta.sha256) throw new Error(`upload of ${key}: stored object differs`);
}

async function packReady(dir, tmp) {
  let failed = 0;
  for (const { stamp, files } of ready(dir)) {
    const out = path.join(tmp, `${stamp}.swimpack`), t = Date.now();
    try {
      const { packed, meta } = await pack(stamp, files, out);
      await upload(keyOf(stamp), packed, meta);
      for (const f of files) fs.unlinkSync(f);
      console.log(`[pack] ${stamp}: ${meta.messages} messages, ${(meta.rawBytes / 1e6).toFixed(0)} MB -> ${(packed.length / 1e6).toFixed(2)} MB, ${meta.gaps.length} gaps, ${((Date.now() - t) / 1000).toFixed(0)} s`);
    } catch (e) {
      failed++;
      console.error(`[pack] ${stamp}: ${e.message}${e.cause ? ` (${e.cause.message || e.cause})` : ''}; raw files kept, will retry`);
    } finally { fs.rmSync(out, { force: true }); }
  }
  return failed;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const k of ['UPLOAD_URL', 'UPLOAD_SECRET']) if (!process.env[k]) { console.error(`missing ${k}`); process.exit(2); }
  const dir = process.env.SPOOL_DIR || 'data/raw', tmp = process.env.TMP_DIR || 'data/tmp';
  fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(tmp, { recursive: true });
  if (process.argv.includes('--once')) process.exit(await packReady(dir, tmp) ? 1 : 0);
  for (;;) {
    const failed = await packReady(dir, tmp);
    await new Promise((r) => setTimeout(r, failed ? 120e3 : 15e3));
  }
}
