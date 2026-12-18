// A festivus day from a spreadsheet: the schedule grid organisers already keep
// (a row per start time, a column per room, "Title (Author)" in each box, and
// often the moderators in a second set of room columns), read straight from
// the .xlsx. No library: an .xlsx is a zip of XML, the browser can inflate,
// and a schedule's XML is simple enough to read with patterns.
//
// Works in the browser and in Node 18+ (both have DecompressionStream).

// --- the file ------------------------------------------------------------------

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The files in a zip: name -> () => Promise<Uint8Array>. */
function unzip(buf) {
  const bytes = new Uint8Array(buf);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error('not_xlsx');
  const count = dv.getUint16(end + 10, true);
  let at = dv.getUint32(end + 16, true);
  const files = new Map();
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(at, true) !== 0x02014b50) throw new Error('not_xlsx');
    const method = dv.getUint16(at + 10, true);
    const size = dv.getUint32(at + 20, true);
    const nameLen = dv.getUint16(at + 28, true);
    const extraLen = dv.getUint16(at + 30, true);
    const commentLen = dv.getUint16(at + 32, true);
    const local = dv.getUint32(at + 42, true);
    const name = dec.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    files.set(name, async () => {
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const data = bytes.subarray(start, start + size);
      if (method === 0) return data;
      if (method === 8) return inflateRaw(data);
      throw new Error('not_xlsx');
    });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  return ENTITIES[e] ?? m;
});
const attr = (attrs, name) => (attrs.match(new RegExp(`\\b${name}="([^"]*)"`)) || [])[1];
// The text of an <si> or <is>: every <t>, runs and all (phonetic hints aside).
const textOf = (xml) => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
  .map((m) => unescapeXml(m[1])).join('');
const colIndex = (ref) => {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

/**
 * Every sheet's cells as rows of values: strings, numbers (a time is a
 * fraction of a day, as the spreadsheet stores it) or null. A formula gives
 * the value the spreadsheet last worked out.
 */
export async function readXlsx(buf) {
  const files = unzip(buf);
  const text = async (name) => {
    const get = files.get(name);
    return get ? new TextDecoder().decode(await get()) : null;
  };
  const shared = [];
  const ss = await text('xl/sharedStrings.xml');
  if (ss) for (const m of ss.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]));
  const wb = await text('xl/workbook.xml');
  if (!wb) throw new Error('not_xlsx');
  const rels = (await text('xl/_rels/workbook.xml.rels')) || '';
  const target = {};
  for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) target[attr(m[1], 'Id')] = attr(m[1], 'Target');
  const sheets = [];
  for (const m of wb.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = unescapeXml(attr(m[1], 'name') || '');
    let path = target[attr(m[1], 'r:id')] || '';
    path = path.startsWith('/') ? path.slice(1) : `xl/${path}`;
    const xml = await text(path);
    if (!xml) continue;
    const rows = [];
    for (const r of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
      const at = Number(attr(r[1], 'r')) - 1;
      const row = [];
      for (const c of r[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attr(c[1], 'r');
        const type = attr(c[1], 't');
        const body = c[2] || '';
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        let value = null;
        if (type === 's') value = v != null ? shared[Number(v)] ?? null : null;
        else if (type === 'inlineStr') value = textOf(body);
        else if (type === 'str' || type === 'e') value = v != null ? unescapeXml(v) : null;
        else if (type === 'b') value = v === '1';
        else if (v != null && v !== '') value = Number(v);
        if (value === '' ) value = null;
        if (ref) row[colIndex(ref)] = value;
      }
      rows[at >= 0 ? at : rows.length] = row;
    }
    sheets.push({ name, rows: Array.from(rows, (r) => r || []) });
  }
  return sheets;
}

// --- the schedule ------------------------------------------------------------------

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const SKIP = /\b(break|lunch|dinner|end time|estimated end|cancel+ed)\b/i;
const ROOM = /^\s*room\b/i;
const NOBODY = /^(tbd|tba|none|n\/?a|-+|\?+)$/i;

// "9:30 AM", "21:00", or a fraction of a day: minutes after midnight.
export function minutesOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const frac = v - Math.floor(v);
    return Math.round(frac * 24 * 60) % (24 * 60);
  }
  const m = clean(v).match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m?\.?$/i) || clean(v).match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  if (m[3]) { h %= 12; if (/p/i.test(m[3])) h += 12; }
  return h < 24 && min < 60 ? h * 60 + min : null;
}

// The zone a sheet's times are in, when its headings say ("Time Slot (ET)").
const ZONES = [
  [/\b(ET|EST|EDT|eastern)\b/i, 'America/New_York'],
  [/\b(CT|CST|CDT|central)\b/i, 'America/Chicago'],
  [/\b(MT|MST|MDT|mountain)\b/i, 'America/Denver'],
  [/\b(PT|PST|PDT|pacific)\b/i, 'America/Los_Angeles'],
  [/\b(UK|BST|GMT)\b/i, 'Europe/London'],
  [/\b(UTC)\b/i, 'UTC'],
];

/** "Title (Author)" -> { title, author }; the last bracket is the author. */
export function splitTitle(text) {
  const t = clean(text);
  const m = t.match(/^([\s\S]*\S)\s*\(([^()]+)\)$/);
  return m ? { title: clean(m[1]), author: clean(m[2]) } : { title: t, author: '' };
}

const words = (s) => new Set(clean(s).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N} ]/gu, ' ').split(' ').filter((w) => w.length > 2));
const person = (s) => clean(s).toLowerCase().normalize('NFKD').replace(/[^\p{L}]/gu, '');
const overlap = (a, b) => {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return 0;
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / Math.min(x.size, y.size);
};

/** Audio or visual, from a format note or a description; else text. */
export function kindFrom(...texts) {
  for (const t of texts) {
    const s = clean(t);
    if (/\baudio\b/i.test(s)) return 'audio';
    if (/\bvisual\b/i.test(s)) return 'visual';
  }
  return 'text';
}

// A list of the packets with their details (an "events" sheet): title,
// author, format notes, description, start time.
function readEvents(sheet) {
  for (let h = 0; h < Math.min(sheet.rows.length, 10); h++) {
    const head = sheet.rows[h].map((c) => clean(c).toLowerCase());
    const col = (re) => head.findIndex((c) => re.test(c));
    const title = col(/\btitle\b/), author = col(/\bauthor/);
    if (title < 0 || author < 0) continue;
    const format = col(/format|#|tossups|questions/), desc = col(/descr/), start = col(/start|time/);
    return sheet.rows.slice(h + 1).filter((r) => clean(r[title])).map((r) => ({
      title: clean(r[title]), author: clean(r[author]),
      kind: kindFrom(format >= 0 ? r[format] : '', desc >= 0 ? r[desc] : ''),
      // Only a format note or the description saying so counts: "VFA" is not "visual".
      minutes: start >= 0 ? minutesOf(r[start]) : null,
    }));
  }
  return null;
}

/**
 * The day in a workbook. Finds the sheet whose heading row names rooms
 * ("Room 1", "Room 2"...): its first set of room columns holds the packets,
 * a second set with the same names (if any) the moderators. Rows are start
 * times. Another sheet listing the packets by title and author (an events
 * list) says which are audio or visual.
 *
 * { rooms: [name], zone: IANA zone | null, slots: [{ minutes, packets:
 *   [{ round, title, author, kind, rooms: [room index] }], mods: { room index: name } }],
 *   media: { round: kind }, skipped: [text] }
 */
export function parseSchedule(sheets) {
  let grid = null;
  for (const sheet of sheets) {
    for (let h = 0; h < Math.min(sheet.rows.length, 15); h++) {
      const row = sheet.rows[h];
      const rooms = row.map((c, i) => [clean(c), i]).filter(([c]) => ROOM.test(c));
      if (rooms.length >= 2) { grid = { sheet, h, rooms }; break; }
    }
    if (grid) break;
  }
  if (!grid) throw new Error('no_grid');
  const { sheet, h } = grid;
  const head = sheet.rows[h];
  // Room columns: the first time each name appears is its packets, the second its moderator.
  const rooms = [];
  const packetCol = [], modCol = [];
  for (const [name, i] of grid.rooms) {
    const at = rooms.findIndex((r) => r.toLowerCase() === name.toLowerCase());
    if (at < 0) { rooms.push(name); packetCol.push(i); }
    else if (modCol[at] == null) modCol[at] = i;
  }
  let timeCol = head.findIndex((c) => /time/i.test(clean(c)));
  if (timeCol < 0 || timeCol > packetCol[0]) timeCol = 0;

  let zone = null;
  const heading = sheet.rows.slice(0, h + 1).flat().map(clean).join(' ');
  for (const [re, z] of ZONES) if (re.test(heading)) { zone = z; break; }

  const events = sheets.filter((s) => s !== sheet).map(readEvents).find(Boolean) || [];
  const media = {};
  const slots = [];
  const skipped = [];
  const names = new Map();   // title|author -> round
  for (const row of sheet.rows.slice(h + 1)) {
    const minutes = minutesOf(row[timeCol]);
    if (minutes == null) continue;
    const slot = { minutes, packets: [], mods: {} };
    packetCol.forEach((col, ri) => {
      const text = clean(row[col]);
      if (!text) return;
      if (SKIP.test(text)) { if (ri === 0) skipped.push(text); return; }
      const { title, author } = splitTitle(text);
      const key = `${title.toLowerCase()}|${person(author)}`;
      let round = names.get(key);
      if (!round) {
        round = title;
        // Two packets with one title: the author tells them apart.
        if ([...names.values()].includes(round)) round = `${title} (${author || 'another'})`;
        names.set(key, round);
        // Audio or visual: the events list says, matched on author (and time,
        // for an author with two packets), else on the title.
        const scored = events.map((e) => ({ e, s: (author && person(e.author) === person(author) ? 2 : 0)
          + (e.minutes === minutes ? 1 : 0) + overlap(e.title, title) * 2 }))
          .filter((x) => x.s >= 2).sort((a, b) => b.s - a.s);
        const kind = scored[0]?.e.kind || kindFrom(title);
        if (kind !== 'text') media[round] = kind;
      }
      const p = slot.packets.find((x) => x.round === round);
      if (p) p.rooms.push(ri);
      else slot.packets.push({ round, title, author, kind: media[round] || 'text', rooms: [ri] });
      const who = clean(modCol[ri] != null ? row[modCol[ri]] : '').replace(/\?+$/, '').trim();
      if (who && !NOBODY.test(who) && !SKIP.test(who)) slot.mods[ri] = who;
    });
    if (slot.packets.length) slots.push(slot);
  }
  if (!slots.length) throw new Error('no_slots');
  return { rooms, zone, slots, media, skipped };
}

// --- times ----------------------------------------------------------------------

function zoneOffset(zone, utcMs) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - utcMs;
}

/** A clock time on a date ("2026-12-20", 570) in a zone, as a moment (ms). */
export function zonedTime(date, minutes, zone) {
  const [y, m, d] = String(date).split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, minutes);
  if (!zone) return new Date(y, m - 1, d, 0, minutes).getTime();
  let t = guess - zoneOffset(zone, guess);
  t = guess - zoneOffset(zone, t);
  return t;
}
