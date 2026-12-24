import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sync } from '../src/source.js';

const list = (from, to) => Array.from({ length: to - from }, (_, i) => `N${from + i}A`).join('\r\n');
const now = Date.parse('2026-12-24');
/** `commits`: [date, sha, text], newest first, as GitHub gives them. */
const web = (commits, asked = []) => ({ now, min: 10, asked, fetchText: async (u) => {
  asked.push(u);
  if (u.includes('/commits?')) return JSON.stringify(commits.map(([d, sha]) => ({ sha, commit: { author: { date: `${d}T00:00:00Z` } } })));
  return commits.find(([, sha]) => u.includes(`/${sha}/`))[2];
} });
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'swimdump-'));
const files = (d) => fs.readdirSync(d).filter((f) => f.endsWith('.txt'));

test('new lists are saved once, a corrected one replaces the first, and a date in the future is ignored', async () => {
  const d = dir(), c = [['2027-06-01', 'f', list(100, 900)], ['2026-12-22', 'b', list(105, 310)], ['2026-12-15', 'a', list(100, 300)]];
  assert.deepEqual(await sync(d, web(c)), ['2026-12-15', '2026-12-22']);
  const again = web(c);
  assert.deepEqual(await sync(d, again), []);
  assert.equal(again.asked.length, 1);
  assert.deepEqual(await sync(d, web([['2026-12-22', 'c', list(103, 310)], ...c])), ['2026-12-22']);
  assert.equal(fs.readFileSync(`${d}/2026-12-22.txt`, 'utf8'), list(103, 310));
  assert.deepEqual(files(d), ['2026-12-15.txt', '2026-12-22.txt']);
});

test('a list with many names missing, or a page that is no list, is refused until it is corrected', async () => {
  const d = dir(), a = ['2026-12-15', 'a', list(100, 300)];
  await sync(d, web([a]));
  await assert.rejects(sync(d, web([['2026-12-22', 'b', list(150, 300)], a])), /50 of 200 names are missing/);
  await assert.rejects(sync(d, web([['2026-12-22', 'b', '<html>Not found</html>'], a])), /right file/);
  assert.deepEqual(files(d), ['2026-12-15.txt']);
  assert.deepEqual(await sync(d, web([['2026-12-22', 'c', list(101, 301)], ['2026-12-22', 'b', list(150, 300)], a])), ['2026-12-22']);
});
