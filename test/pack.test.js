import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PERIOD, Spool, ready, slotOf, slotOfStamp, stamp } from '../src/spool.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'swimdump-'));
const SLOT = slotOf(Date.UTC(2026, 0, 1, 9, 30));
const line = (i, t) => JSON.stringify([t, { UUID: `u${i}` }, `<a b="${i}">é</a>`]) + '\n';
const make = (n, step = 1000) => Array.from({ length: n }, (_, i) => line(i, SLOT * PERIOD + i * step));

test('names and times', () => {
  assert.equal(stamp(SLOT), '20260101-0930');
  assert.equal(slotOfStamp('20260101-0930'), SLOT);
});

test('an open file is not ready, a closed one is, and the current half hour never is', () => {
  const d = tmp(), s = new Spool(d);
  s.write(SLOT, make(3));
  assert.equal(ready(d).length, 0);
  s.close();
  assert.deepEqual(ready(d).map((r) => r.stamp), ['20260101-0930']);
  assert.equal(ready(d, (SLOT + 1) * PERIOD).length, 0);
});

/** Runs the packer once against a server that stores uploads, or refuses them. */
async function packOnce(d, refuse = false, env = {}) {
  const got = [];
  const srv = http.createServer(async (req, res) => {
    const b = []; for await (const c of req) b.push(c);
    const body = Buffer.concat(b);
    if (refuse) { res.writeHead(503); return res.end('down'); }
    got.push({ url: req.url, auth: req.headers.authorization, meta: JSON.parse(req.headers['x-meta']), body });
    res.end(JSON.stringify({ size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') }));
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const p = spawn(process.execPath, ['src/pack.js', '--once'], { stdio: 'ignore', env: { ...process.env, SPOOL_DIR: d, TMP_DIR: tmp(), UPLOAD_URL: `http://127.0.0.1:${srv.address().port}/upload`, UPLOAD_SECRET: 's', LADD_DIR: '/nonexistent', ...env } });
  const [code] = await once(p, 'close');
  srv.close();
  return { code, got };
}

test('a crash loses nothing that was synced, and an outage keeps the raw files', async () => {
  const d = tmp(), a = make(1200), b = a.splice(600);
  const s = new Spool(d);
  s.write(SLOT, a.slice(0, 300)); s.write(SLOT, a.slice(300));
  fs.appendFileSync(s.cur.file, fs.readFileSync(s.cur.file).subarray(0, 40)); // torn last batch
  const again = new Spool(d);
  await again.recover();
  await new Promise((r) => setTimeout(r, 5)); // a new file name
  again.write(SLOT, b); again.close();
  assert.equal(ready(d)[0].files.length, 2);

  const down = await packOnce(d, true);
  assert.equal(down.code, 1);
  assert.equal(ready(d)[0].files.length, 2);

  const { code, got } = await packOnce(d);
  assert.equal(code, 0);
  assert.equal(ready(d).length, 0);
  const [u] = got, all = a.join('') + b.join('');
  assert.equal(u.url, '/upload/full/2026/01/01/20260101-0930.swimpack');
  assert.equal(u.auth, 'Bearer s');
  assert.equal(u.meta.messages, 1200);
  assert.equal(u.meta.rawBytes, Buffer.byteLength(all));
  assert.equal(u.meta.rawSha256, crypto.createHash('sha256').update(all).digest('hex'));
  assert.deepEqual(u.meta.gaps, [[SLOT * PERIOD + 1199e3, (SLOT + 1) * PERIOD]]);
});

test('two collectors share a spool: neither touches the other\'s files, and their lines are merged by time', async () => {
  const d = tmp(), all = make(1801, 999), a = new Spool(d, 'a'), b = new Spool(d, 'b');
  for (let i = 0; i < all.length; i += 100) {
    const part = all.slice(i, i + 100);
    a.write(SLOT, part.filter((_, k) => k % 3 === 0)); b.write(SLOT, part.filter((_, k) => k % 3));
  }
  a.close();
  await new Spool(d, 'a').recover();
  assert.equal(ready(d).length, 0); // b is still writing
  b.close();
  const { got } = await packOnce(d);
  assert.equal(got[0].meta.rawSha256, crypto.createHash('sha256').update(all.join('')).digest('hex'));
  assert.deepEqual(got[0].meta.gaps, []);
});

test('with a LADD list the half hour is split in two, and nothing listed is in the public part', async () => {
  const d = tmp(), ladd = tmp(), t = SLOT * PERIOD, today = new Date().toISOString().slice(0, 10);
  const names = Array.from({ length: 1000 }, (_, i) => `N${1000 + i}A`);
  fs.writeFileSync(`${ladd}/${today}.csv`, names.join('\n'));
  const l = (i, id) => JSON.stringify([t + i, {}, `<f:fltdMessage acid="${id}" flightRef="${i}"></f:fltdMessage>`]) + '\n';
  const s = new Spool(d);
  s.write(SLOT, [l(1, 'SWA1'), l(2, 'N1500A'), l(3, 'DAL2')]); s.close();
  const work = tmp(), { code, got } = await packOnce(d, false, { LADD_DIR: ladd, TMP_DIR: work });
  assert.equal(code, 0);
  const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
  assert.deepEqual(got.map((g) => [g.url, g.meta.messages, g.meta.rawSha256, g.meta.ladd]), [
    ['/upload/private/2026/01/01/20260101-0930.swimpack', 1, sha(l(2, 'N1500A')), today],
    ['/upload/2026/01/01/20260101-0930.swimpack', 2, sha(l(1, 'SWA1') + l(3, 'DAL2')), today],
  ]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(work + '/withheld.json'))), ['2']);
  assert.deepEqual(fs.readdirSync(work), ['withheld.json']);
});

test('silences are reported', async () => {
  const d = tmp(), s = new Spool(d), t = SLOT * PERIOD;
  s.write(SLOT, [line(0, t + 20e3), line(1, t + 25e3), line(2, t + 60e3), line(3, t + PERIOD - 1)].slice(0, 3));
  s.close();
  const { got } = await packOnce(d);
  assert.deepEqual(got[0].meta.gaps, [[t, t + 20e3], [t + 25e3, t + 60e3], [t + 60e3, t + PERIOD]]);
});
