// ---------------------------------------------------------------------------
// Festivus: a day-long shootout that people dip in and out of.
//
// A shootout tournament (format.kind 'shootout') with format.festivus on. The
// day is a list of SLOTS. In each slot a few packets run at once — usually
// two — and a packet can run in more than one room when enough people want
// it. Everyone plays for themselves, as in any shootout.
//
// Two kinds of packet:
//   * text: a round read in MODAQ like any shootout packet. A room's shootout
//     session is built here from the slots it is in, in slot order, so its
//     moderator opens MODAQ and reads; there is nothing to set up. The day
//     can name a text packet before its file exists (an imported schedule
//     does): rooms get it once the director, or a moderator, uploads it.
//   * audio / visual: played somewhere else (a stream, a slideshow). Klaxon
//     has no file for it, only a name, and the moderator marks points on a
//     grid (/r/CODE/grid): one row per player, one column per question, as
//     many questions as the moderator says. The grid is filed as a game.
//
// Stats are kept per packet (every room that read it, together) and for the
// day (every packet a player played). A player is their name, as everywhere
// in a shootout: the same name in two rooms is the same person.
//
// Kept in t.festivusData, saved with the tournament:
//   slots:   [{ id, name, startsAt: ms | null, packets: [{ round, rooms: [CODE] }],
//              mods: { CODE: 'who reads there' } }]
//            startsAt is a moment, not a clock time: an online day has players
//            in several time zones, and each page shows it in the viewer's own.
//   media:   round -> { kind: 'audio' | 'visual' } (older days also have
//            `questions`, which a new grid starts with)
//   current: slot id | null — what is on now, for the players' "now playing"
//   scoring: round -> point values, when a packet isn't scored the
//            tournament's way ("20/10/-5"). A text packet takes one of the
//            schemes MODAQ reads (a get is 10 there); an audio or visual one
//            any values, since the grid is all it has.
//   shared:  round -> { room: CODE, at } — the shelf: packets a moderator
//            shared, which any room's moderator can take and read.
//   extra:   CODE -> [round] — packets a room reads beyond its slots: taken
//            from the shelf, or its moderator's own upload.
// Grids are the room's: room.grids, round -> { players, cells, final,
// questions, at }.
// ---------------------------------------------------------------------------

export const KINDS = ['text', 'audio', 'visual'];

/**
 * The name a packet's file is stored under (artifacts.safeName): a round
 * called "Jet Lag: The Game" is the file "Jet Lag_ The Game". The day keeps
 * a packet's real title; two names are the same packet when their keys match.
 */
export const fileKey = (round) => String(round ?? '').trim().replace(/[^A-Za-z0-9 _.-]/g, '_').replace(/\.+/g, '.')
  .replace(/^[._]+|[._]+$/g, '').slice(0, 60) || 'round';
const sameFile = (a, b) => fileKey(a) === fileKey(b);
// The schemes MODAQ can score a text packet with (see store.TOSSUP_SCHEMES).
export const TEXT_SCHEMES = ['15/10/-5', '20/15/10/-5', '20/10/0', '10/-5'];

/**
 * Point values for a grid: "20/10/-5", "10", "15/10/-5"... Whole numbers,
 * biggest first, zeros dropped (a 0 is just an empty box), at least one get.
 * Null when it can't be read.
 */
export function parseValues(text) {
  const parts = String(text ?? '').split(/[\s/,]+/).filter(Boolean);
  if (!parts.length || parts.length > 5) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || Math.abs(n) > 100)) return null;
  const vals = [...new Set(nums.filter((n) => n !== 0))].sort((a, b) => b - a);
  return vals.some((n) => n > 0) ? vals : null;
}
export const valuesText = (vals) => vals.join('/');
const MAX_SLOTS = 40;
const MAX_PACKETS_PER_SLOT = 12;
const MAX_QUESTIONS = 100;
const MAX_GRID_PLAYERS = 200;

const line = (v, cap) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, cap);
// A player across rooms and packets (see shootout.board's key).
export const playerKey = (name) => line(name, 40).toLowerCase();

export const on = (t) => t?.format?.kind === 'shootout' && t.format?.festivus === true;

export function data(t) {
  const d = (t.festivusData && typeof t.festivusData === 'object') ? t.festivusData : (t.festivusData = {});
  if (!Array.isArray(d.slots)) d.slots = [];
  if (!d.media || typeof d.media !== 'object') d.media = {};
  if (d.current === undefined) d.current = null;
  if (!d.scoring || typeof d.scoring !== 'object') d.scoring = {};
  if (!d.shared || typeof d.shared !== 'object') d.shared = {};
  if (!d.extra || typeof d.extra !== 'object') d.extra = {};
  return d;
}

// A grid starts with this many questions; the moderator says how many.
export const DEFAULT_GRID_QUESTIONS = 20;

/** Put a packet on a room's list (taken from the shelf, or its own upload). */
export function addExtra(t, roomCode, round) {
  const d = data(t);
  const code = String(roomCode || '').toUpperCase();
  const r = line(round, 60);
  if (!r || roomPlan(t, code).some((p) => sameFile(p.round, r))) return false;
  (d.extra[code] ||= []).push(r);
  return true;
}

/** Share a packet (or stop): `on` false takes it off the shelf. */
export function setShared(t, roomCode, round, on) {
  const d = data(t);
  const r = line(round, 60);
  if (!r) return false;
  if (on) d.shared[r] = { room: String(roomCode || '').toUpperCase(), at: Date.now() };
  else delete d.shared[r];
  return true;
}

/**
 * A packet's id in a room's shootout session, from its round: the same one
 * MODAQ's TournamentShootoutSetup makes (FNV-1a), so a session built here and
 * one a moderator built there file their games under the same name.
 */
export function packetIdForRound(round) {
  let h = 0x811c9dc5;
  const s = String(round);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'pt' + h.toString(36);
}

export const kindOf = (t, round) => data(t).media[round]?.kind || 'text';
// A packet's points: its own, else the tournament's.
export const schemeFor = (t, round) => data(t).scoring[round] || t.format?.tossupScheme || '15/10/-5';
export const isMedia = (t, round) => kindOf(t, round) !== 'text';

/**
 * The day as the director sent it, cleaned. `textRounds`: the tournament's
 * uploaded rounds; `roomCodes`: its rooms. A packet that isn't audio or
 * visual is a text packet, uploaded or not yet; an audio or visual one must
 * NOT be an uploaded round (it has no file, and a name that is also a round
 * would be two different packets under one name).
 */
export function normalizeDay(input, { textRounds = [], roomCodes = [] } = {}) {
  const rounds = new Set(textRounds.map(fileKey));
  const rooms = new Set(roomCodes.map((c) => String(c).toUpperCase()));
  const errors = [];

  const media = {};
  for (const [name, m] of Object.entries(input?.media || {})) {
    const round = line(name, 60);
    if (!round) continue;
    if (rounds.has(fileKey(round))) { errors.push(`“${round}” is an uploaded packet; give the audio/visual packet another name.`); continue; }
    const kind = m?.kind === 'visual' ? 'visual' : 'audio';
    media[round] = { kind };
  }

  const slots = [];
  const ids = new Set();
  for (const s of (Array.isArray(input?.slots) ? input.slots : []).slice(0, MAX_SLOTS)) {
    let id = line(s?.id, 20).replace(/[^A-Za-z0-9_-]/g, '');
    if (!id || ids.has(id)) id = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    ids.add(id);
    // A slot is known by its start time (each page shows it in the viewer's
    // zone); the name is the time as the director's console wrote it, for
    // the places that can't (the CSV, an error message).
    const name = line(s?.name, 60) || `Slot ${slots.length + 1}`;
    // Between 2020 and 2100: anything else is a typo, not a time.
    const when = Number(s?.startsAt);
    const startsAt = when > 1577836800000 && when < 4102444800000 ? Math.round(when) : null;
    const packets = [];
    const seen = new Set();
    for (const p of (Array.isArray(s?.packets) ? s.packets : []).slice(0, MAX_PACKETS_PER_SLOT)) {
      const round = line(p?.round, 60);
      if (!round || seen.has(fileKey(round))) continue;
      seen.add(fileKey(round));
      const pr = [...new Set((Array.isArray(p?.rooms) ? p.rooms : []).map((c) => String(c).toUpperCase()))]
        .filter((c) => rooms.has(c));
      packets.push({ round, rooms: pr });
    }
    // Who moderates each room in this slot, so the director can send links
    // and the players know who's reading. Only rooms the slot uses.
    const used = new Set(packets.flatMap((p) => p.rooms));
    const mods = {};
    for (const [c, who] of Object.entries(s?.mods || {})) {
      const n = line(who, 60);
      if (n && used.has(String(c).toUpperCase())) mods[String(c).toUpperCase()] = n;
    }
    slots.push({ id, name, startsAt, packets, mods });
  }

  // A room reads one packet at a time.
  for (const s of slots) {
    const used = new Map();
    for (const p of s.packets) {
      for (const c of p.rooms) {
        if (used.has(c)) errors.push(`${s.name}: room ${c} has both “${used.get(c)}” and “${p.round}”.`);
        else used.set(c, p.round);
      }
    }
  }
  // Each packet's points, where they differ from the tournament's.
  const scoring = {};
  for (const [name, v] of Object.entries(input?.scoring || {})) {
    const round = line(name, 60);
    if (!round || !String(v ?? '').trim()) continue;
    if (media[round]) {
      const vals = parseValues(v);
      if (!vals) { errors.push(`“${round}”: points like 10 or 20/10/-5.`); continue; }
      scoring[round] = valuesText(vals);
    } else {
      if (!TEXT_SCHEMES.includes(String(v))) { errors.push(`“${round}”: MODAQ scores ${TEXT_SCHEMES.join(', ')}.`); continue; }
      scoring[round] = String(v);
    }
  }
  const current = slots.some((s) => s.id === input?.current) ? input.current : null;
  // The shelf and each room's extras are the moderators', kept as they are.
  const shared = {};
  for (const [r, v] of Object.entries(input?.shared || {})) {
    const round = line(r, 60);
    if (round && v && typeof v === 'object') shared[round] = { room: String(v.room || '').toUpperCase(), at: Number(v.at) || 0 };
  }
  const extra = {};
  for (const [c, list] of Object.entries(input?.extra || {})) {
    const code = String(c).toUpperCase();
    if (!rooms.has(code) || !Array.isArray(list)) continue;
    const kept = [...new Set(list.map((r) => line(r, 60)).filter(Boolean))].slice(0, 50);
    if (kept.length) extra[code] = kept;
  }
  return { day: { slots, media, current, scoring, shared, extra }, errors };
}

/**
 * Every packet a room reads today: its slots' packets in slot order, then any
 * it took from the shelf or uploaded itself. [{ round, kind, slot, slotName }].
 */
export function roomPlan(t, roomCode) {
  const code = String(roomCode || '').toUpperCase();
  const d = data(t);
  const out = [];
  for (const s of d.slots) {
    for (const p of s.packets) {
      if (p.rooms.includes(code)) out.push({ round: p.round, kind: kindOf(t, p.round), slot: s.id, slotName: s.name, startsAt: s.startsAt ?? null });
    }
  }
  for (const r of d.extra[code] || []) {
    if (!out.some((p) => sameFile(p.round, r))) out.push({ round: r, kind: kindOf(t, r), slot: null, slotName: '', startsAt: null });
  }
  return out;
}

// May this room read this round? (A festivus room reads its own packets,
// whatever their release flag says: putting it on the day IS releasing it.
// A packet on the shelf is anyone's.)
export const roomHasRound = (t, roomCode, round) =>
  roomPlan(t, roomCode).some((p) => sameFile(p.round, round)) || Object.keys(data(t).shared).some((r) => sameFile(r, round));

export function currentSlot(t) {
  const d = data(t);
  return d.slots.find((s) => s.id === d.current) || null;
}

/** What this room is doing in the slot that's on, for its players and staff. */
export function roomNow(t, roomCode) {
  if (!on(t)) return null;
  const slot = currentSlot(t);
  const code = String(roomCode || '').toUpperCase();
  const p = slot?.packets.find((x) => x.rooms.includes(code));
  const plan = roomPlan(t, code);
  return {
    slot: slot ? { id: slot.id, name: slot.name, startsAt: slot.startsAt ?? null } : null,
    now: p ? { round: p.round, kind: kindOf(t, p.round) } : null,
    // The room's audio and visual packets, so the moderator page can offer the grid.
    media: plan.filter((x) => x.kind !== 'text').map((x) => x.round),
    // The shelf: packets moderators shared, for any room to take.
    shelf: Object.entries(data(t).shared)
      .sort((a, b) => a[1].at - b[1].at)
      .map(([round, v]) => ({ round, room: v.room, here: plan.some((x) => sameFile(x.round, round)) })),
    dayPath: `/t/${t.code}/day`
  };
}

/**
 * A room's shootout session packets from the day (text packets only; the
 * grid scores the rest). `info(round)` gives { tossups, bonuses } from the
 * packet file. Kept in slot order: "next packet" in MODAQ is the next slot.
 */
export async function sessionPackets(t, roomCode, info) {
  const out = [];
  for (const p of roomPlan(t, roomCode)) {
    if (p.kind !== 'text') continue;
    const counts = await info(p.round).catch(() => null);
    if (!counts) continue;
    out.push({ id: packetIdForRound(p.round), name: p.round, tossups: counts.tossups, bonuses: counts.bonuses, source: p.round,
      // MODAQ scores this packet with it (the moderator can change it there).
      scheme: schemeFor(t, p.round) });
  }
  return out;
}

// --- the grid (audio / visual packets) ------------------------------------------

// Point values the grid offers, from the tournament's tossup scheme: what a
// get is worth first (one click), then the rest.
export function gridValues(scheme) {
  const parts = String(scheme || '15/10/-5').split('/').map(Number).filter((n) => Number.isFinite(n));
  const positive = parts.filter((n) => n > 0);
  const base = positive.length ? Math.min(...positive) : 10;
  const rest = parts.filter((n) => n !== base && n !== 0);
  return [base, ...rest];
}

/** How many questions a grid has: the moderator's, else what it started with. */
export function gridQuestions(input, fallback = DEFAULT_GRID_QUESTIONS) {
  const n = Math.floor(Number(input?.questions));
  if (n >= 1 && n <= MAX_QUESTIONS) return n;
  const f = Math.floor(Number(fallback));
  return f >= 1 && f <= MAX_QUESTIONS ? f : DEFAULT_GRID_QUESTIONS;
}

/**
 * A grid as a moderator page sent it, cleaned. Its size is the moderator's
 * (`input.questions`); `fallback` is the size for a grid that doesn't say.
 * Marks past the last question are dropped.
 */
export function normalizeGrid(input, fallback) {
  const questions = gridQuestions(input, fallback);
  const players = [];
  const seen = new Set();
  for (const name of Array.isArray(input?.players) ? input.players : []) {
    const n = line(name, 40);
    if (!n || seen.has(playerKey(n))) continue;
    seen.add(playerKey(n));
    players.push(n);
    if (players.length >= MAX_GRID_PLAYERS) break;
  }
  const cells = {};
  for (const name of players) {
    const row = input?.cells?.[name];
    if (!row || typeof row !== 'object') continue;
    const kept = {};
    for (const [q, v] of Object.entries(row)) {
      const n = Math.floor(Number(q));
      const value = Math.round(Number(v));
      if (n >= 1 && n <= questions && Number.isFinite(value) && value !== 0 && Math.abs(value) <= 100) kept[n] = value;
    }
    if (Object.keys(kept).length) cells[name] = kept;
  }
  // The question being played, so the room can say "question 8 of 10".
  const current = Math.floor(Number(input?.current));
  // The points the moderator is marking with, when they set their own.
  const values = Array.isArray(input?.values) ? parseValues(input.values.join('/')) : null;
  return { players, cells, final: input?.final === true, questions, current: current >= 1 && current <= questions ? current : 1,
    ...(values ? { values } : {}), at: Date.now() };
}

export const gridScores = (grid) => Object.fromEntries(grid.players.map((name) =>
  [name, Object.values(grid.cells[name] || {}).reduce((a, b) => a + b, 0)]));

/**
 * The grid as a game, in the same shape MODAQ files one: a one-player team per
 * competitor, answer counts per player, and a buzz per marked cell. Stats,
 * downloads and the game archive then take it like any other game.
 * `_scoresheet` keeps it out of buzzpoint exports: a grid has no buzz points.
 */
export function gridToQbj(grid, { round, questions }) {
  const match_questions = [];
  for (let q = 1; q <= questions; q++) {
    const buzzes = [];
    for (const name of grid.players) {
      const value = grid.cells[name]?.[q];
      if (value) buzzes.push({ player: { name }, team: { name }, buzz_position: { word_index: 0 }, result: { value } });
    }
    match_questions.push({ question_number: q, tossup_question: { question_number: q, type: 'tossup', parts: 1 }, buzzes });
  }
  return {
    tossups_read: questions,
    match_teams: grid.players.map((name) => {
      const counts = new Map();
      for (const v of Object.values(grid.cells[name] || {})) counts.set(v, (counts.get(v) || 0) + 1);
      return {
        team: { name, players: [{ name }] },
        bonus_points: 0,
        match_players: [{
          player: { name },
          tossups_heard: questions,
          answer_counts: [...counts].map(([value, number]) => ({ answer: { value }, number }))
        }]
      };
    }),
    match_questions,
    packets: round,
    _scoresheet: true,
    _festivusRound: round,
    _festivusKind: 'grid'
  };
}

// --- stats ---------------------------------------------------------------------

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * The day's stats from every game the tournament has filed. `matches` is
 * artifacts.readAllExports. Games are tied to their packet by
 * `_festivusRound` (a grid) or by the session id their round was filed under
 * (MODAQ: packetIdForRound). A game of a packet that is no longer on the day
 * still counts, under its own name: the director taking a packet off the plan
 * afterwards shouldn't take points away from the people who played it.
 *
 * { packets: [{ round, kind, slot, rooms, live, values, rows }],
 *   overall: [{ name, points, packets, tuh, counts, pp20 }], values }
 * where counts is { value: how many } and rows are sorted by points.
 */
export function dayStats(t, matches, { allRounds = [] } = {}) {
  const d = data(t);
  const byId = new Map();
  // The day's own names win: a packet's games filed under its stored file
  // name ("Jet Lag_ The Game") are the day's "Jet Lag: The Game".
  const named = [...d.slots.flatMap((s) => s.packets.map((p) => p.round)), ...Object.values(d.extra).flat(), ...Object.keys(d.shared)];
  for (const r of allRounds) byId.set(packetIdForRound(r), named.find((n) => sameFile(n, r)) ?? String(r));
  for (const r of [...named, ...Object.keys(d.media)]) byId.set(packetIdForRound(r), String(r));
  const slotOf = new Map();
  d.slots.forEach((s, i) => s.packets.forEach((p) => { if (!slotOf.has(p.round)) slotOf.set(p.round, { slot: s, i }); }));

  const packets = new Map();   // round -> { round, rooms:Set, live, players: Map(key -> row) }
  const overall = new Map();   // key -> row
  const allValues = new Set();

  for (const { qbj } of matches) {
    if (!qbj || !Array.isArray(qbj.match_teams)) continue;
    const round = qbj._festivusRound ? String(qbj._festivusRound) : byId.get(String(qbj._round ?? ''));
    if (!round) continue;
    let pk = packets.get(round);
    if (!pk) packets.set(round, pk = { round, rooms: new Set(), live: false, players: new Map() });
    if (qbj._room) pk.rooms.add(String(qbj._room).toUpperCase());
    if (qbj._inProgress === true) pk.live = true;
    for (const mt of qbj.match_teams) {
      const players = Array.isArray(mt?.match_players) && mt.match_players.length
        ? mt.match_players : [{ player: { name: mt?.team?.name }, tossups_heard: qbj.tossups_read, answer_counts: [] }];
      for (const mp of players) {
        const name = line(mp?.player?.name || mt?.team?.name, 40);
        if (!name) continue;
        const key = playerKey(name);
        const counts = {};
        let points = 0;
        for (const ac of mp?.answer_counts || []) {
          const v = num(ac?.answer?.value), n = num(ac?.number);
          if (!n || !v) continue;
          counts[v] = (counts[v] || 0) + n;
          points += v * n;
          allValues.add(v);
        }
        const tuh = num(mp?.tossups_heard);
        // A shootout lists everyone who was in the room; someone who heard
        // nothing and scored nothing didn't play this packet.
        if (!tuh && !points && !Object.keys(counts).length) continue;
        const add = (row) => {
          row.name = name;
          row.points += points;
          row.tuh += tuh;
          for (const [v, n] of Object.entries(counts)) row.counts[v] = (row.counts[v] || 0) + n;
        };
        let pr = pk.players.get(key);
        if (!pr) pk.players.set(key, pr = { name, points: 0, tuh: 0, counts: {} });
        add(pr);
        let or = overall.get(key);
        if (!or) overall.set(key, or = { name, points: 0, tuh: 0, counts: {}, rounds: new Set() });
        add(or);
        or.rounds.add(round);
      }
    }
  }

  const values = [...allValues].sort((a, b) => b - a);
  const pp20 = (r) => (r.tuh > 0 ? Math.round((r.points * 20 / r.tuh) * 100) / 100 : null);
  const byPoints = (a, b) => b.points - a.points || (pp20(b) ?? 0) - (pp20(a) ?? 0) || a.name.localeCompare(b.name);

  const order = (round) => slotOf.has(round) ? slotOf.get(round).i : Infinity;
  const packetList = [...packets.values()]
    .sort((a, b) => order(a.round) - order(b.round) || a.round.localeCompare(b.round, undefined, { numeric: true }))
    .map((pk) => {
      const s = slotOf.get(pk.round)?.slot;
      return {
        round: pk.round,
        kind: kindOf(t, pk.round),
        slot: s ? { id: s.id, name: s.name, startsAt: s.startsAt ?? null } : null,
        rooms: [...pk.rooms].sort(),
        live: pk.live,
        rows: [...pk.players.values()].map((r) => ({ ...r, pp20: pp20(r) })).sort(byPoints)
      };
    });
  const overallRows = [...overall.values()]
    .map((r) => ({ name: r.name, points: r.points, tuh: r.tuh, counts: r.counts, packets: r.rounds.size, pp20: pp20(r) }))
    .sort(byPoints);
  return { packets: packetList, overall: overallRows, values };
}

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The day as one spreadsheet: the standings, then each packet's table. */
export function statsCsv(stats, name = 'Festivus') {
  const vals = stats.values;
  const tail = ['Points', 'TUH', 'PP20TUH'];
  const nums = (r) => [...vals.map((v) => r.counts[v] || 0), r.points, r.tuh, r.pp20 ?? ''];
  const out = [[`${name} — day standings`], ['Rank', 'Player', 'Packets', ...vals.map(String), ...tail]];
  stats.overall.forEach((r, i) => out.push([i + 1, r.name, r.packets, ...nums(r)]));
  for (const p of stats.packets) {
    out.push([], [`${p.round}${p.kind !== 'text' ? ` (${p.kind})` : ''}${p.slot ? ` — ${p.slot.name}` : ''}${p.rooms.length ? ` — rooms ${p.rooms.join(' ')}` : ''}`]);
    out.push(['Rank', 'Player', ...vals.map(String), ...tail]);
    p.rows.forEach((r, i) => out.push([i + 1, r.name, ...nums(r)]));
  }
  return out.map((cells) => cells.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** The plan as the public sees it: slots with their packets and rooms. */
export function publicDay(t, describeRoom) {
  const d = data(t);
  return {
    current: d.current,
    slots: d.slots.map((s) => ({
      id: s.id, name: s.name, startsAt: s.startsAt ?? null,
      packets: s.packets.map((p) => ({
        round: p.round,
        kind: kindOf(t, p.round),
        rooms: p.rooms.map((c) => ({ code: c, name: describeRoom(c)?.name || '', moderator: s.mods?.[c] || '' }))
      }))
    }))
  };
}
