// The raw spool: one or more gzip files per half hour of receive time.
//
//   20261222-0930.1797931234567.a.jsonl.gz.open   being written by collector "a"
//   20261222-0930.1797931234567.a.jsonl.gz        complete, ready to pack
//
// Several collectors can share the directory: each has its own name and touches only its own files.
// Every batch is its own gzip member and is synced to disk before `write` returns, so a crash
// can only tear the last member, whose messages were never acknowledged.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const PERIOD = 30 * 60e3;
export const slotOf = (ms) => Math.floor(ms / PERIOD);
export const stamp = (slot) => new Date(slot * PERIOD).toISOString().slice(0, 16).replace(/-|:/g, '').replace('T', '-');
export const slotOfStamp = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(9, 11), +s.slice(11, 13)) / PERIOD;
const NAME = /^(\d{8}-\d{4})\.\d+\.\w+\.jsonl\.gz(\.open)?$/;

const syncDir = (dir) => { const d = fs.openSync(dir, 'r'); fs.fsyncSync(d); fs.closeSync(d); };

export class Spool {
  constructor(dir, who = 'a') { this.dir = dir; this.end = `.${who}.jsonl.gz.open`; this.cur = null; fs.mkdirSync(dir, { recursive: true }); }

  /** Append lines received during `slot` and sync them to disk. */
  write(slot, lines) {
    if (this.cur?.slot !== slot) {
      this.close();
      const file = path.join(this.dir, `${stamp(slot)}.${Date.now()}${this.end}`);
      this.cur = { slot, file, fd: fs.openSync(file, 'wx') };
      syncDir(this.dir);
    }
    const buf = zlib.gzipSync(lines.join(''), { level: 6 });
    for (let at = 0; at < buf.length;) at += fs.writeSync(this.cur.fd, buf, at);
    fs.fdatasyncSync(this.cur.fd);
  }

  close() {
    if (!this.cur) return;
    fs.fsyncSync(this.cur.fd);
    fs.closeSync(this.cur.fd);
    fs.renameSync(this.cur.file, this.cur.file.slice(0, -5));
    syncDir(this.dir);
    this.cur = null;
  }

  /** Finish files left open by a crash: keep every complete line, drop a torn end. Call it before
      the first write; it lists the files at once, so writing can start while it runs. */
  async recover() {
    for (const n of fs.readdirSync(this.dir)) {
      if (n.endsWith(this.end + '.tmp')) fs.rmSync(path.join(this.dir, n), { force: true });
      if (!n.endsWith(this.end)) continue;
      const file = path.join(this.dir, n), tmp = file + '.tmp', out = fs.openSync(tmp, 'w');
      let rest = Buffer.alloc(0), kept = 0;
      try {
        for await (const c of fs.createReadStream(file).pipe(zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }))) {
          const b = Buffer.concat([rest, c]), e = b.lastIndexOf(10) + 1;
          if (e) { fs.writeSync(out, zlib.gzipSync(b.subarray(0, e))); kept += e; }
          rest = b.subarray(e);
        }
      } catch (er) { console.warn(`[spool] ${n}: torn end (${er.code || er.message})`); }
      fs.fsyncSync(out); fs.closeSync(out);
      if (kept) fs.renameSync(tmp, file.slice(0, -5)); else fs.unlinkSync(tmp);
      fs.unlinkSync(file);
      syncDir(this.dir);
      console.log(`[spool] recovered ${n}: ${kept} bytes`);
    }
  }
}

/** Finished half hours, oldest first: [{ stamp, files }]. A half hour with an open file is left out. */
export function ready(dir, now = Date.now()) {
  const slots = new Map(), open = new Set();
  for (const n of fs.readdirSync(dir).sort()) {
    const m = NAME.exec(n);
    if (!m) continue;
    if (m[2]) open.add(m[1]);
    else slots.set(m[1], [...(slots.get(m[1]) || []), path.join(dir, n)]);
  }
  return [...slots].filter(([s]) => !open.has(s) && (slotOfStamp(s) + 1) * PERIOD + 5000 < now).map(([stamp, files]) => ({ stamp, files }));
}
