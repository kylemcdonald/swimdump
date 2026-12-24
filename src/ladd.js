// Keeps aircraft on the FAA's LADD list (Limiting Aircraft Data Displayed) out of the public files.
//
// Lists live in one directory as YYYY-MM-DD.csv or .txt, named by the day the FAA published them.
// Keep the old ones: what was recorded while an aircraft was listed stays private after it leaves.
import fs from 'node:fs';
import path from 'node:path';

const DAY = 86400e3;
// A list comes on the first Thursday of the month (at most 35 days apart), and five business days
// are allowed to apply it. Past that nothing may be published.
export const MAX_AGE = 43 * DAY;

// Letters and digits, like N123AB. The other names (CGUWT, or 1001 for 10+01) are also names of
// fixes and airports, or plain numbers, so they count only where a message gives a call sign.
const mixed = (s) => s.length > 2 && /[A-Z]/.test(s) && /\d/.test(s);

/** The registrations and call signs in a list, whatever its columns are. */
export function parseList(text, min = 1000) {
  const names = new Set();
  const body = text.toUpperCase().replace(/^\uFEFF?[^\n]*\b(?:REGISTRATION|CALL ?SIGN|TAIL|AIRCRAFT)\b[^\n]*(?:\n|$)/, ''); // column names
  for (const cell of body.split(/[\s,;|"]+/)) {
    const s = cell.replace(/[-+]/g, '');
    if (/^[A-Z0-9]{2,8}$/.test(s)) names.add(s);
  }
  const n = [...names].filter(mixed).length; // a page of text has few of these
  if (n < min) throw new Error(`the LADD list has only ${n} names: is it the right file?`);
  return names;
}

export class Lists {
  constructor(dir, min) {
    this.lists = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => /^\d{4}-\d\d-\d\d\.(csv|txt)$/.test(n)).sort()
      .map((n) => ({ date: n.slice(0, 10), at: Date.parse(n.slice(0, 10)), names: parseList(fs.readFileSync(path.join(dir, n), 'utf8'), min) }));
  }
  /** Date of the newest list, or null when there is none that may still be used. */
  current(now = Date.now()) { const l = this.lists.at(-1); return l && now - l.at < MAX_AGE ? l.date : null; }
  /** Who to withhold from data received around `t`: everyone listed now, and everyone listed then. */
  names(t) {
    const then = this.lists.filter((l) => l.at <= t + DAY).slice(-2); // two, as a new list may be applied some days late
    return new Set([this.lists.at(-1), ...(then.length ? then : [this.lists[0]])].flatMap((l) => [...l.names]));
  }
}

// ---------- matching ----------

// The parts of a message that describe one flight each. They can be taken out on their own.
const UNIT = /<((?:\w+:)?(?:fltdMessage|flightData|slot|flightInfo))[\s\\/>]/g;
const ID = /(?:\bacid=\\"|<(?:\w+:)?(?:aircraftId|flightId)>)([^"\\<]*)/g;
const REF = /(?:\bflightRef=\\"|<(?:\w+:)?\w*[fF]lightReference>)(\d+)/g;
// Places where N90 is a facility and N503B an airway, not aircraft.
const PLACES = /<((?:\w+:)?(?:facility\w*|airway|fix|providerStatus|routeOfFlight|protectedSegment))(?:\s[^>]*)?>[^<]*<|\b(?:legacyFormat|sourceFacility)=\\"[^"\\]*/g;
const TOKEN = /[A-Za-z0-9]+/g;

const BITS = 22, MASK = (1 << BITS) - 1;
const step = (h, c) => Math.imul(h ^ c, 0x01000193);
const slotOf = (h) => (h ^ (h >>> 15)) & MASK;
// For each byte: 0 if it ends a word, else the upper-case character.
const UP = new Uint8Array(256);
for (let c = 0; c < 256; c++) UP[c] = c >= 48 && c <= 57 || c >= 65 && c <= 90 ? c : c >= 97 && c <= 122 ? c - 32 : 0;

export class Filter {
  /** `refs`: flight numbers (flightRef) already known to belong to withheld flights. */
  constructor(names, refs = []) {
    this.names = new Set(); this.refs = new Set(); this.table = new Uint8Array(1 << BITS);
    for (const n of names) {
      this.#add(n);
      const m = /^([A-Z]{3})0*(\d+)([A-Z]*)$/.exec(n); // IBE304, IBE0304
      if (m) for (let w = m[2].length; w <= 4; w++) this.#add(m[1] + m[2].padStart(w, '0') + m[3]);
    }
    for (const r of refs) this.addRef(r);
  }
  #mark(s) { let h = 0; for (let i = 0; i < s.length; i++) h = step(h, s.charCodeAt(i)); this.table[slotOf(h)] = 1; }
  #add(n) { this.names.add(n); this.#mark(n); }
  addRef(r) { if (!this.refs.has(r)) { this.refs.add(r); this.#mark(r); } }

  /** Is this call sign listed, as it is or with a prefix (LN123AB and TN123AB are N123AB)? */
  listed(s) {
    s = s.trim().toUpperCase().replace(/[-+]/g, '');
    return this.names.has(s) || this.#prefixed(s);
  }
  #prefixed(s) {
    // Two letters only before a longer one: LAN1 is an airline's flight, not N1.
    for (const k of [1, 2]) if (s[k] === 'N' && /^N\d/.test(s.slice(k)) && s.length > 2 * k && this.names.has(s.slice(k))) return true;
    return false;
  }
  /** Is this word from any other place a listed aircraft? */
  #named(w) { w = w.toUpperCase(); return mixed(w) && this.names.has(w) || this.#prefixed(w); }

  /** Quick look for words that may be listed. Calls `found` with the position of each. */
  #scan(b, found) {
    const T = this.table, n = b.length;
    let h0 = 0, h1 = 0, h2 = 0, len = 0;
    for (let i = 0; i <= n; i++) {
      const c = i < n ? UP[b[i]] : 0;
      if (c) { h0 = step(h0, c); if (len > 0) h1 = step(h1, c); if (len > 1) h2 = step(h2, c); len++; continue; }
      if (len > 1 && len < 12 && (T[slotOf(h0)] | T[slotOf(h1)] | T[slotOf(h2)])) {
        const w = b.latin1Slice(i - len, i);
        if (this.refs.has(w) || this.listed(w)) found(i - 1);
      }
      h0 = h1 = h2 = len = 0;
    }
  }

  #byId(s) {
    for (const m of s.matchAll(ID)) if (this.listed(m[1])) return true;
    for (const m of s.matchAll(REF)) if (this.refs.has(m[1])) return true;
    return false;
  }
  #hit(s) {
    if (this.#byId(s)) return true;
    for (const [w] of s.replace(PLACES, '<').matchAll(TOKEN)) if (w.length < 12 && this.#named(w)) return true;
    return false;
  }

  /** The line without withheld flights; null when nothing of it may be shown. `hits` are the
      places found by the quick look: parts without one need no closer look. */
  clean(s, hits) {
    const near = (from, to) => !hits || hits.some((i) => i >= from && i < to);
    let out = '', at = 0, kept = 0, cut = 0, inside = 0;
    UNIT.lastIndex = 0;
    for (let m; (m = UNIT.exec(s));) {
      const open = s.indexOf('>', m.index), close = `</${m[1]}>`;
      if (open < 0) return this.#hit(s) ? null : s;
      let end = open + 1;
      if (s[open - 1] !== '/') { end = s.indexOf(close, open); if (end < 0) return this.#hit(s) ? null : s; end += close.length; }
      if (hits) inside += hits.filter((i) => i >= m.index && i < end).length;
      if (near(m.index, end) && this.#hit(s.slice(m.index, end))) { out += s.slice(at, m.index); at = end; cut++; } else kept++;
      UNIT.lastIndex = end;
    }
    if (cut && !kept) return null;
    // What is left can still name a flight, as in the filter of a reroute or in the text of an advisory.
    out += s.slice(at);
    return (!hits || hits.length > inside) && this.#hit(out) ? null : out;
  }

  // Calls `fn(start, end, hits)` for each line of the block that needs a closer look.
  #lines(b, fn) {
    let start = 0, end = 0, hits = [];
    this.#scan(b, (i) => {
      if (i >= end) {
        if (hits.length) fn(start, end, hits);
        start = b.lastIndexOf(10, i) + 1; hits = [];
        const e = b.indexOf(10, i); end = e < 0 ? b.length : e + 1;
      }
      hits.push(i - start);
    });
    if (hits.length) fn(start, end, hits);
  }

  /** First pass: note the flight numbers of listed flights, as a flight can change its call sign. */
  learn(b) {
    this.#lines(b, (from, to) => {
      const s = b.latin1Slice(from, to);
      UNIT.lastIndex = 0;
      for (let m; (m = UNIT.exec(s));) {
        const close = `</${m[1]}>`, e = s.indexOf(close, m.index), u = s.slice(m.index, e < 0 ? s.length : e);
        for (const i of u.matchAll(ID)) if (this.listed(i[1])) { for (const r of u.matchAll(REF)) this.addRef(r[1]); break; }
        UNIT.lastIndex = m.index + u.length;
      }
    });
  }

  /** Second pass over a block of whole lines: { open, closed }, what may be shown, and the
      untouched original of every line that had something withheld. */
  split(b) {
    const open = [], closed = []; let at = 0;
    this.#lines(b, (from, to, hits) => {
      const s = b.latin1Slice(from, to), c = this.clean(s, hits);
      if (c === s) return;
      if (from > at) open.push(b.subarray(at, from));
      if (c) open.push(Buffer.from(c, 'latin1'));
      closed.push(b.subarray(from, to)); at = to;
    });
    if (!closed.length) return { open: b, closed: null };
    if (at < b.length) open.push(b.subarray(at));
    return { open: Buffer.concat(open), closed: Buffer.concat(closed) };
  }
}

/** Separate check of finished public data, written without the code above: throws on a listed call sign. */
export class Guard {
  constructor(names) { this.names = names; this.rest = ''; }
  add(b) {
    const s = this.rest + b.toString('latin1');
    // Only whole call signs: one that is cut at the end of a block is seen again with the next.
    for (const m of s.matchAll(/(?:acid=\\"|aircraftId>|flightId>)\s*([A-Za-z0-9-]+)(?=[^A-Za-z0-9-])/g)) {
      const id = m[1].toUpperCase().replaceAll('-', ''), n = /N[1-9]\d{0,4}[A-Z]{0,2}$/.exec(id);
      if (this.names.has(id) || n && id.length - n[0].length < (n[0].length > 2 ? 3 : 2) && this.names.has(n[0])) throw new Error('a listed aircraft is still in the public data');
    }
    this.rest = s.slice(-64);
  }
}
