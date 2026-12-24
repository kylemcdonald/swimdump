// Gets the LADD lists from https://github.com/Jxck-S/FAA-LADD-Archive, which commits each list the
// FAA sends out, dated by its day. They are saved in one directory as YYYY-MM-DD.txt, for ladd.js.
import fs from 'node:fs';
import path from 'node:path';
import { parseList } from './ladd.js';

const REPO = process.env.LADD_REPO || 'Jxck-S/FAA-LADD-Archive', FILE = 'industry_filter.txt', DAY = 86400e3;
const SPAN = 70 * DAY; // how far back to look: past the age at which a list is no longer used
// A list normally loses well under 1% of its names. An incomplete one (2026-06-30 first came with a
// quarter of the names missing) would make listed aircraft public, so it is refused.
const MAX_LOSS = 0.05;

async function get(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(60e3) });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.text();
}

/** Save the lists that are new or corrected in `dir`. Returns their dates; throws after saving the
    good ones when a list was refused. */
export async function sync(dir, { fetchText = get, now = Date.now(), min } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const state = path.join(dir, 'source.json'), have = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : {};
  const save = (file, text) => { fs.writeFileSync(file + '.new', text, { mode: 0o640 }); fs.renameSync(file + '.new', file); };
  const fileOf = (d) => path.join(dir, `${d}.txt`), stored = (d) => fs.existsSync(fileOf(d));
  const wanted = new Map(); // date -> commit; the newest commit comes first, and is the corrected one
  for (const c of JSON.parse(await fetchText(`https://api.github.com/repos/${REPO}/commits?path=${FILE}&per_page=100&since=${new Date(now - SPAN).toISOString()}`))) {
    const date = c.commit.author.date.slice(0, 10);
    if (Date.parse(date) < now + DAY && !wanted.has(date)) wanted.set(date, c.sha);
  }
  const added = [], refused = [];
  for (const [date, sha] of [...wanted].sort()) {
    if (have[date] === sha && stored(date)) continue;
    const text = await fetchText(`https://raw.githubusercontent.com/${REPO}/${sha}/${FILE}`);
    try {
      const names = parseList(text, min);
      const before = fs.readdirSync(dir).filter((n) => /^\d{4}-\d\d-\d\d\.(csv|txt)$/.test(n) && n.slice(0, 10) < date).sort().at(-1);
      if (before) {
        const old = parseList(fs.readFileSync(path.join(dir, before), 'utf8'), min), lost = [...old].filter((n) => !names.has(n)).length;
        if (lost > old.size * MAX_LOSS) throw new Error(`${lost} of ${old.size} names are missing since ${before.slice(0, 10)}`);
      }
    } catch (e) { refused.push(`${date}: ${e.message}`); continue; }
    save(fileOf(date), text); have[date] = sha; save(state, JSON.stringify(have)); added.push(date);
  }
  if (refused.length) throw Object.assign(new Error(`list refused, the one before stays in use: ${refused.join('; ')}`), { added });
  return added;
}
