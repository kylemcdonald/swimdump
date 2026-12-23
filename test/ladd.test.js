import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Filter, Guard, Lists, parseList } from '../src/ladd.js';

const LIST = new Set(['N123AB', 'EJA581', 'IBE304', 'N90', 'N503B']);
const flt = (id, ref = 1, more = '') => `<fdm:fltdMessage acid="${id}" depArpt="KDEN" flightRef="${ref}"><nxce:aircraftId>${id}</nxce:aircraftId>${more}</fdm:fltdMessage>`;
const tmi = (id, ref = 1) => `<ns12:flightData>\n<ns7:aircraftId>${id}</ns7:aircraftId><ns9:flightReference>${ref}</ns9:flightReference></ns12:flightData>`;
const line = (xml, t = 1) => JSON.stringify([t, { UUID: 'u' }, `<?xml version="1.0"?><o:out>é${xml}</o:out>`]) + '\n';
const split = (lines, refs) => {
  const f = new Filter(LIST, refs), b = Buffer.from(lines.join(''));
  f.learn(b);
  const r = f.split(b);
  new Guard(LIST).add(r.open);
  return { open: r.open.toString(), closed: r.closed?.toString() ?? '' };
};

test('a listed flight is cut out of a message, the others stay as they were, and the original is kept', () => {
  const l = line(flt('SWA1') + flt('N123AB', 2) + flt('N9XY', 3)), other = line(flt('DAL5'));
  assert.deepEqual(split([other, l, other]), { open: other + line(flt('SWA1') + flt('N9XY', 3)) + other, closed: l });
});

test('a message about listed flights only is withheld whole', () => {
  const l = line(flt('N123AB'));
  assert.deepEqual(split([l]), { open: '', closed: l });
});

test('flow messages: flight lists, slots, and flights named in a ground stop', () => {
  for (const u of [tmi, (i) => `<ns9:slot><ns9:aircraftId>${i}</ns9:aircraftId></ns9:slot>`, (i) => `<fcm:flightInfo><fce:flightId>${i}</fce:flightId></fcm:flightInfo>`]) {
    assert.equal(split([line(u('UAL9', 5) + u('N123AB', 6))]).open, line(u('UAL9', 5)));
  }
});

test('prefixes, small letters, hyphens and padded numbers are recognized', () => {
  for (const id of ['LN123AB', 'TN123AB', 'n123ab', ' N123AB ', 'N-123AB', 'IBE0304', 'IBE304']) assert.equal(new Filter(LIST).listed(id), true, id);
  for (const id of ['N123A', 'N123ABC', 'AN12', 'EJA58', 'EJA5811', 'IBE3040', '']) assert.equal(new Filter(LIST).listed(id), false, id);
  for (const id of ['LN123AB', 'n123ab', 'IBE0304']) assert.equal(split([line(flt(id))]).open, '', id);
});

test('a flight stays withheld when it changes its call sign, before and after, and in the next file', () => {
  const l = [line(flt('AVIA', 147522877)), line(flt('N123AB', 147522877)), line(tmi('AVIA', 147522877)), line(flt('AVIA', 147522878))];
  assert.equal(split(l).open, l[3]);
  assert.equal(split([l[0]], ['147522877']).open, '');
});

test('a listed aircraft in free text or in a filter withholds the message', () => {
  for (const x of ['<a:advisoryText>MEDEVAC N123AB\nTO BOS</a:advisoryText>', '<f:aircraftIdAny><f:aircraftId>N123AB</f:aircraftId></f:aircraftIdAny>', flt('SWA1', 1, '<x:remarks>WITH N123AB</x:remarks>')]) {
    assert.equal(split([line(x)]).open, '', x);
  }
});

test('facilities, airways and routes that look like a registration are left alone', () => {
  const l = line('<fcm:facility>N90</fcm:facility><fcm:providerStatus>N90/7</fcm:providerStatus>' + flt('SWA1', 1, '<nxce:airway>N503B</nxce:airway><nxcm:routeOfFlight legacyFormat="A.N503B.C">A.N503B.C</nxcm:routeOfFlight>'));
  assert.deepEqual(split([l]), { open: l, closed: '' });
});

test('the guard notices a listed call sign, also across two blocks', () => {
  const b = Buffer.from(line(flt('LN123AB'))), at = b.indexOf('123AB');
  assert.throws(() => new Guard(LIST).add(b));
  const g = new Guard(LIST);
  assert.throws(() => { g.add(b.subarray(0, at)); g.add(b.subarray(at)); });
});

test('lists: age, removed aircraft, and files that are not a list', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'swimdump-')), day = Date.parse;
  assert.equal(new Lists(d).current(), null);
  assert.equal(new Lists(d + '/none').current(), null);
  fs.writeFileSync(d + '/2026-11-05.csv', 'Registration,Call Sign\nN1AA,\nN2BB,EJA1\n');
  fs.writeFileSync(d + '/2026-12-03.csv', '"N2BB","EJA1"\r\n"N3CC",""\r\n');
  const l = new Lists(d, 1), at = (t) => [...l.names(day(t))].sort();
  assert.equal(l.current(day('2027-01-14')), '2026-12-03');
  assert.equal(l.current(day('2027-01-16')), null);
  assert.deepEqual(at('2026-11-20'), ['EJA1', 'N1AA', 'N2BB', 'N3CC']); // listed then, or now
  assert.deepEqual(at('2026-10-01'), ['EJA1', 'N1AA', 'N2BB', 'N3CC']);
  fs.writeFileSync(d + '/2027-01-07.csv', 'N3CC EJA1');
  assert.deepEqual([...new Lists(d, 1).names(day('2027-02-20'))].sort(), ['EJA1', 'N2BB', 'N3CC']);
  assert.throws(() => parseList('<html>Please sign in</html>'), /right file/);
});
