// ---------------------------------------------------------------------------
// Gameday: team phones for in-person tournaments.
//
// Teams play on a physical buzzer system, and one player per team leaves a
// phone face up on the table (/tp/CODE/gameday). During the team's match it
// shows the score, the note to players and the questions so far, and lodges
// protests. Between matches it shows where the team plays next, its schedule,
// the standings, its players' stats and what the director has posted.
//
// A team phone is not a player. It has no seat and no buzzer, and it isn't a
// member of the room: it speaks for a TEAM, follows that team from room to
// room, and is let in by the tournament's player key. One phone per team; a
// second one can take over (a flat battery), and the first is told.
//
// Off unless the director turns it on (t.gameday). What this module keeps is
// in t.gamedayData, saved with the tournament:
//   phones:   team key -> the phone's id (secret to that browser)
//   here:     team key -> { room, round, at, team }: "We're in the room"
//   messages: [{ id, text, at }], the director's updates for the teams
//   times:    round -> { at: 'HH:MM', was?: 'HH:MM' } (was: before a push-back)
//   places:   room code -> how to find it ("Second floor, by the stairs")
//   moves:    round + teams -> the room the game was moved out of
// ---------------------------------------------------------------------------
import * as store from './store.js';
import * as protests from './protests.js';
import { stageRank } from './stats.js';

const MAX_MESSAGES = 30;
// A match with no update for this long isn't being played any more, whatever
// it says. Longer than any halftime.
const MATCH_QUIET_MS = 45 * 60 * 1000;
// How long "We're in the room" stands if no game is ever filed there.
const HERE_MS = 4 * 60 * 60 * 1000;

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const line = (v, cap) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, cap);
export const teamKey = norm;

export const on = (t) => t?.gameday === true && t.format?.kind !== 'shootout';

export function data(t) {
  const d = (t.gamedayData && typeof t.gamedayData === 'object') ? t.gamedayData : (t.gamedayData = {});
  d.phones ||= {}; d.here ||= {}; d.messages ||= []; d.times ||= {}; d.places ||= {}; d.moves ||= {};
  return d;
}
const save = (t) => store.persistTournamentRecord(t);

// --- rounds ------------------------------------------------------------------
// The schedule says "3" where the game's round is its packet's name, often
// "Round 3" or "PARAGONE Round 3". "Playoff 1" is not round 1.
export function roundKey(label) {
  const s = String(label ?? '').trim().toLowerCase();
  const m = /\bround\s*0*(\d+)\b/.exec(s) || /^0*(\d+)$/.exec(s);
  return m ? m[1] : s;
}
export function roundOrder(a, b) {
  const na = Number(roundKey(a)), nb = Number(roundKey(b));
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  if (Number.isFinite(na) !== Number.isFinite(nb)) return Number.isFinite(na) ? -1 : 1;
  // Named rounds, after the numbered ones: the knockout in the order it is played.
  return stageRank(a) - stageRank(b) || String(a).localeCompare(String(b), undefined, { numeric: true });
}
const gameKey = (round, teams) => `${roundKey(round)}|${teams.map(norm).sort().join('|')}`;

// --- the teams ---------------------------------------------------------------
// The roster's teams, then any only the schedule knows.
export function teamList(t, rosterTeams) {
  const out = [], seen = new Set();
  for (const n of [...rosterTeams.map((x) => x.name), ...(t.schedule || []).flatMap((r) => r.teams)]) {
    const k = norm(n);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(n);
  }
  return out.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}
export const findTeam = (teams, name) => teams.find((n) => norm(n) === norm(name)) || null;

export const phoneOf = (t, team) => data(t).phones[norm(team)] || null;
// { ok, replaced } or { error: 'taken' }. A phone holds one team at a time.
export function claimPhone(t, team, phoneId, takeover = false) {
  const d = data(t), k = norm(team), id = line(phoneId, 80);
  if (!id) return { error: 'no_phone' };
  const held = d.phones[k];
  if (held && held !== id && !takeover) return { error: 'taken' };
  let changed = held !== id;
  for (const other of Object.keys(d.phones)) {
    if (other !== k && d.phones[other] === id) { delete d.phones[other]; changed = true; }
  }
  d.phones[k] = id;
  if (changed) save(t);
  return { ok: true, replaced: held && held !== id ? held : null };
}
export function releasePhone(t, team, phoneId) {
  const d = data(t), k = norm(team);
  if (d.phones[k] !== phoneId) return false;
  delete d.phones[k];
  save(t);
  return true;
}

// --- the match ---------------------------------------------------------------
const sheetTeam = (room, team) => (room.scoresheet?.teams || []).findIndex((x) => norm(x.name) === norm(team));
// Protests still being written up: the phone stays on the match for them even
// if the game has just been filed.
const protestsLeft = (room) => protests.publicProtests(room).some((p) => p.status === 'lodged' || p.status === 'open');

// The room this team is playing in now, or null.
export function matchRoom(t, team, now = Date.now()) {
  let best = null;
  for (const code of t.roomCodes) {
    const room = store.getRoom(code);
    const g = room?.liveGame;
    if (!g || room.correctionOf || now - g.at > MATCH_QUIET_MS || sheetTeam(room, team) < 0) continue;
    if (!g.inProgress && !protestsLeft(room)) continue;
    if (!best || g.at > best.liveGame.at) best = room;
  }
  return best;
}

// Who a protest from a team phone is from: the team. The team's name is the
// one the game uses, so it matches what MODAQ records.
const actorId = (team) => `table:${norm(team)}`;
export function actorFor(room, team) {
  const i = sheetTeam(room, team);
  return i < 0 ? null : { id: actorId(team), name: 'Team phone', team: room.scoresheet.teams[i].name };
}
// Taken back, while it is still only a note to the moderator (ACF H.2).
export function withdrawProtest(room, team, id) {
  const p = protests.find(room, id);
  if (!p || norm(p.byTeam) !== norm(team)) return { error: 'no_protest' };
  if (p.status !== 'lodged') return { error: 'not_lodged' };
  return protests.dismiss(room, id);
}

// The match as the team's phone shows it. Built from the players' scoresheet,
// which never holds anything the room hasn't heard (see buildPlayerScoresheet),
// and cut down again: no categories, answers or question text.
export function matchView(room, team) {
  const s = room.scoresheet, me = sheetTeam(room, team);
  if (!s || me < 0) return null;
  // The director may have turned the players' scoresheet off: then the phone
  // gives the score and which questions can be protested, not who got them.
  const sheet = store.playerScoresheetOn(room);
  const bonusTeam = store.bonusTeam(room);
  return {
    room: { code: room.code, name: room.name || room.code },
    round: room.liveGame?.round || '',
    current: s.current,
    total: s.packetTotal || Number(room.regulation) || 0,
    teams: s.teams.map((x) => x.name),
    me,
    scores: s.scores,
    bonusTeam: bonusTeam ? sheetTeam(room, bonusTeam) : -1,
    note: store.livePlayerNote(room)?.text || null,
    sheet,
    rows: sheet ? s.rows.map((r) => ({
      n: r.n,
      buzzes: r.buzzes.map((b) => ({ team: b.team, player: b.player, points: b.points })),
      bonus: r.bonus ? { team: r.bonus.team, total: r.bonus.total } : null,
      thrownOut: !!r.thrownOut,
      scores: r.scores
    })) : [],
    played: s.rows.filter((r) => !store.protestableCycle(room, r.n).error)
      .map((r) => ({ n: r.n, bonus: !!(s.hasBonuses && r.bonus) })),
    protests: protests.publicProtests(room).filter((p) => sheetTeam(room, p.byTeam) >= 0).map((p) => ({
      id: p.id, cycle: p.cycle, part: p.part, byTeam: p.byTeam, reason: p.reasonLabel, status: p.status,
      statements: p.statements.map((x) => ({
        team: x.team, name: x.name, side: x.side, text: x.text, mine: x.playerId === actorId(team)
      }))
    }))
  };
}

// --- between matches ---------------------------------------------------------
const roomInfo = (t, code) => (code
  ? { code, name: store.describeRoom(code)?.name || code, place: data(t).places[code] || '' } : null);

// Every round as this team sees it: opponent, room, time and, once the game is
// final, the result. `stats` is computeStats' output (final games only).
// { rows, next }: `next` is the index of the round to go to, or -1.
export function teamRounds(t, team, stats) {
  const d = data(t), sched = t.schedule || [];
  const labels = [];
  for (const r of sched) if (!labels.some((x) => roundKey(x) === roundKey(r.round))) labels.push(r.round);
  const log = [...(stats?.teamsGlobal.find((x) => norm(x.name) === norm(team))?.gameLog || [])];
  const take = (fn) => { const i = log.findIndex(fn); return i < 0 ? null : log.splice(i, 1)[0]; };
  const result = (x) => ({ result: x.result, points: x.points, oppPoints: x.oppPoints });
  const rows = labels.map((round) => {
    const games = sched.filter((r) => roundKey(r.round) === roundKey(round));
    const g = games.find((r) => r.teams.some((n) => norm(n) === norm(team)));
    const time = Object.entries(d.times).find(([r]) => roundKey(r) === roundKey(round))?.[1] || null;
    const moved = g ? d.moves[gameKey(round, g.teams)] : null;
    return {
      round, bye: !g, games,
      opponent: g ? g.teams.filter((n) => norm(n) !== norm(team)).join(', ') : null,
      room: g?.room ? roomInfo(t, g.room) : null,
      movedFrom: moved && moved !== g.room ? roomInfo(t, moved).name : null,
      time: time?.at || null,
      timeWas: time?.was && time.was !== time.at ? time.was : null,
      result: null
    };
  });
  for (const row of rows) {
    const x = take((l) => roundKey(l.round) === roundKey(row.round));
    if (x) Object.assign(row, { result: result(x), bye: false, opponent: x.opponent });
  }
  // A game filed under a name the schedule doesn't use ("Packet 5"): the same opponent.
  for (const row of rows) {
    if (row.result || row.bye) continue;
    const x = take((l) => norm(l.opponent) === norm(row.opponent));
    if (x) row.result = result(x);
  }
  // Games the schedule never had (or all of them, with no schedule).
  for (const x of log) {
    rows.push({ round: x.round, bye: false, games: [], opponent: x.opponent, room: null, movedFrom: null, time: null, timeWas: null, result: result(x) });
  }
  rows.sort((a, b) => roundOrder(a.round, b.round));

  // Which round is next: the first this team hasn't played, unless play has
  // moved on without it (a forfeit, a bye that is over).
  const finals = new Map();
  for (const ph of stats?.scoreboard || []) {
    for (const r of ph.rounds) finals.set(roundKey(r.round), (finals.get(roundKey(r.round)) || 0) + r.games.length);
  }
  const over = (row) => row.games.length > 0 && (finals.get(roundKey(row.round)) || 0) >= row.games.length;
  const next = rows.findIndex((row, i) => !row.result && !over(row) && !rows.slice(i + 1).some((x) => x.result || over(x)));
  return { rows: rows.map(({ games: _games, ...row }) => row), next };
}

const record = (x) => `${x.wins}–${x.losses}${x.ties ? `–${x.ties}` : ''}`;
const pct = (x) => (x.wins + x.losses + x.ties ? (x.wins + x.ties / 2) / (x.wins + x.losses + x.ties) : 0);
const ppg = (x) => (x.games ? x.totalPoints / x.games : 0);

// The latest phase this team has played in, and its own bracket there.
export function standings(team, stats) {
  const groups = (stats?.phases || []).flatMap((ph) => ph.groups.map((g) => ({ ph, g }))).filter(({ g }) => g.teams.length);
  const mine = groups.filter(({ g }) => g.teams.some((x) => norm(x.name) === norm(team))).at(-1) || groups[0];
  if (!mine) return null;
  return {
    title: [stats.phases.length > 1 ? mine.ph.name : '', mine.g.division || ''].filter(Boolean).join(', '),
    teams: [...mine.g.teams].sort((a, b) => pct(b) - pct(a) || ppg(b) - ppg(a) || a.name.localeCompare(b.name))
      .map((x) => ({ name: x.name, record: record(x), ppg: Math.round(ppg(x) * 10) / 10, me: norm(x.name) === norm(team) }))
  };
}

// `protestRows`: stats.js's rows for the games on file.
export function betweenView(t, team, stats, protestRows) {
  const { rows, next } = teamRounds(t, team, stats);
  const last = [...rows].reverse().find((r) => r.result) || null;
  const rec = (name) => { const x = stats?.teamsGlobal.find((y) => norm(y.name) === norm(name)); return x ? record(x) : null; };
  const nx = next >= 0 ? rows[next] : null;
  const here = data(t).here[norm(team)];
  const values = stats?.answerValues || [];
  return {
    team, name: t.name, record: rec(team) || '0–0',
    rounds: rows, next,
    oppRecord: nx?.opponent ? rec(nx.opponent) : null,
    here: !!(nx?.room && here && here.room === nx.room.code && roundKey(here.round) === roundKey(nx.round)),
    messages: data(t).messages.slice(-5).reverse(),
    last,
    protests: last ? protestRows
      .filter((p) => !p.live && roundKey(p.round) === roundKey(last.round) && p.teams.some((x) => norm(x.name) === norm(team)))
      .map((p) => ({ type: p.type, question: p.question, team: p.team, mine: norm(p.team) === norm(team), status: p.status })) : [],
    standings: standings(team, stats),
    values,
    players: (stats?.playersGlobal || []).filter((p) => norm(p.team) === norm(team))
      .map((p) => ({ name: p.name, gp: p.gp, counts: values.map((v) => p.ac.get(v) || 0), points: p.points }))
      .sort((a, b) => b.points - a.points)
  };
}

// --- "We're in the room" -----------------------------------------------------
// Returns the rooms whose moderators should hear of it.
export function setHere(t, team, row, isHere) {
  const d = data(t), k = norm(team);
  const was = d.here[k]?.room || null;
  if (!was && !isHere) return [];
  if (isHere && row?.room) d.here[k] = { room: row.room.code, round: row.round, at: Date.now(), team };
  else delete d.here[k];
  save(t);
  return [...new Set([was, d.here[k]?.room].filter(Boolean))];
}
// For the moderator's setup screen (publicState's teamsHere).
store.setTeamsHereSource((room) => {
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  if (!on(t)) return [];
  return Object.values(data(t).here).filter((h) => h.room === room.code && Date.now() - h.at < HERE_MS).map((h) => h.team);
});
// A game filed in a room ends "We're in the room" for the teams that said it
// for that round (the next round's may have arrived already).
export function clearHere(t, code, round) {
  const d = data(t);
  let n = 0;
  for (const k of Object.keys(d.here)) {
    if (d.here[k].room === code && roundKey(d.here[k].round) === roundKey(round)) { delete d.here[k]; n++; }
  }
  if (n) save(t);
}

// --- the director ------------------------------------------------------------
export function setOn(t, enabled) {
  t.gameday = enabled === true;
  save(t);
  return t.gameday;
}

export function addMessage(t, text) {
  const said = line(text, 300);
  if (!said) return { error: 'empty_message' };
  const d = data(t);
  d.messages = [...d.messages, { id: Math.random().toString(36).slice(2, 9), text: said, at: Date.now() }].slice(-MAX_MESSAGES);
  save(t);
  return { ok: true };
}
export function deleteMessage(t, id) {
  const d = data(t);
  d.messages = d.messages.filter((m) => m.id !== id);
  save(t);
}

const clock = (v) => {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(v ?? '').trim());
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
};
export function setTimes(t, times) {
  // Only the rounds sent change (a blank takes the time off). A round is the
  // same one under another label ("1", "Round 1").
  const sent = Object.entries(times || {}).slice(0, 100);
  const keys = new Set(sent.map(([r]) => roundKey(r)));
  const d = data(t), out = Object.fromEntries(Object.entries(d.times).filter(([r]) => !keys.has(roundKey(r))));
  for (const [r, v] of sent) {
    const at = clock(v);
    if (!at) continue;
    const k = String(r).slice(0, 40), had = Object.entries(d.times).find(([x]) => roundKey(x) === roundKey(r))?.[1];
    out[k] = had && had.at === at ? had : { at };
  }
  d.times = out;
  save(t);
}
// This round and every later one start `minutes` later (or earlier).
export function pushTimes(t, round, minutes) {
  const d = data(t), by = Math.round(Number(minutes));
  if (!Number.isFinite(by) || by === 0 || Math.abs(by) > 600) return { error: 'bad_minutes' };
  let n = 0;
  for (const [r, v] of Object.entries(d.times)) {
    if (roundOrder(r, round) < 0) continue;
    const [h, m] = v.at.split(':').map(Number);
    const mins = Math.max(0, Math.min(1439, h * 60 + m + by));
    const at = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
    const was = v.was || v.at;
    d.times[r] = was === at ? { at } : { at, was };
    n++;
  }
  if (!n) return { error: 'no_times' };
  save(t);
  return { ok: true, rounds: n };
}

export function setPlaces(t, places) {
  const d = data(t), out = {};
  for (const [code, v] of Object.entries(places || {})) {
    const c = String(code).toUpperCase();
    if (t.roomCodes.has(c) && line(v, 80)) out[c] = line(v, 80);
  }
  d.places = out;
  save(t);
}

// Move one scheduled game to another room. Unlike saving the whole schedule
// (which may only be fixing a typo), this is announced on the teams' phones.
export function moveGame(t, round, teams, room) {
  const to = String(room ?? '').toUpperCase();
  if (!t.roomCodes.has(to)) return { error: 'bad_room' };
  const key = gameKey(round, Array.isArray(teams) ? teams : []);
  const row = (t.schedule || []).find((r) => gameKey(r.round, r.teams) === key);
  if (!row) return { error: 'no_game' };
  if (row.room === to) return { ok: true, rooms: [] };
  if (t.schedule.some((r) => r !== row && roundKey(r.round) === roundKey(round) && r.room === to)) return { error: 'room_in_use' };
  const from = row.room, d = data(t);
  if (from) d.moves[key] ||= from;
  if (d.moves[key] === to) delete d.moves[key];   // back where it was
  row.room = to;
  // A Swiss round keeps its own copy of the pairings.
  const pub = t.swiss?.published?.[row.round]?.pairings?.find((p) => gameKey(row.round, p.teams) === key);
  if (pub) pub.room = to;
  // Teams that said they were in the old room aren't in the right one now.
  for (const n of row.teams) {
    const h = d.here[norm(n)];
    if (h && roundKey(h.round) === roundKey(round)) delete d.here[norm(n)];
  }
  save(t);
  return { ok: true, rooms: [from, to].filter(Boolean) };
}

// `connected`: team keys of the phones with the page open now.
export function adminView(t, teams, connected) {
  const d = data(t);
  return {
    swiss: t.format?.swiss === true,
    schedule: [...(t.schedule || [])].sort((a, b) => roundOrder(a.round, b.round)),
    rooms: [...t.roomCodes].map((c) => roomInfo(t, c)),
    times: d.times,
    messages: [...d.messages].reverse(),
    teams: teams.map((name) => ({
      name, claimed: !!d.phones[norm(name)], connected: connected.has(norm(name)),
      here: d.here[norm(name)]?.room || null
    }))
  };
}
