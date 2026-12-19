// ---------------------------------------------------------------------------
// Live buzz rank: where a correct buzz stands among every room's correct
// buzzes on the same tossup, "2nd of 7 rooms". It moves as the other rooms get
// through that tossup, so it is worked out from all of the tournament's games,
// the live ones included, and sent to a room again when it changes.
//
// The same tossup is the same question_hash (the text as read), not the same
// number: MASSINGER games number their questions differently, and a tiebreaker
// can be read in any round.
//
// A room counts once it has finished the tossup. A tossup nobody got there
// counts as behind every correct buzz. A correct buzz whose word the moderator
// never marked has no place to compare, so it has no rank and isn't counted.
// ---------------------------------------------------------------------------
import * as store from './store.js';
import { readAllExports } from './artifacts.js';

const PUSH_MS = 1000;            // at most one round of updates per tournament in this time
const IDLE_MS = 60 * 60_000;     // a tournament nobody has asked about is dropped
const LIVE_KEEP_MS = 30_000;     // a live game newer than this beats the stored copy of it

const all = new Map();           // tournament code -> { games, byHash, out, loading, loaded, usedAt, timer }
const sent = new Map();          // room code -> the ranks it was last sent, as JSON
let send = () => {};
export const setSender = (fn) => { send = fn; };

const teamsOf = (qbj) => (qbj?.match_teams || []).map((mt) => mt?.team?.name ?? '').sort().join('|');
const gameKey = (room, round) => `${String(room).toUpperCase()}|${String(round ?? '')}`;

// One game cut down to what ranking needs: per question, which tossup it was,
// whether the room is through with it, and where the correct buzz came.
export function tossupsOf(qbj, { live = qbj?._inProgress === true, current = Number(qbj?._currentQuestion) || 0 } = {}) {
  if (!qbj || qbj._scoresheet === true || !Array.isArray(qbj.match_questions)) return [];
  const out = [];
  qbj.match_questions.forEach((q, i) => {
    const n = Number(q?.question_number) || i + 1;
    const hash = (q?.replacement_tossup_question ?? q?.tossup_question)?.question_hash;
    if (!hash) return;
    const right = (Array.isArray(q.buzzes) ? q.buzzes : []).find((b) => Number(b?.result?.value) > 0);
    if (right) {
      const at = right.buzz_position?.word_index;
      const placed = at != null && right.buzz_position.assumed !== true && Number.isFinite(Number(at));
      out.push({ n, hash, pos: placed ? Number(at) : null, dead: false });
    } else if (live ? n < current : n <= (Number(qbj.tossups_read) || 0)) {
      out.push({ n, hash, pos: null, dead: true });
    }
  });
  return out;
}

function put(x, key, game) {
  // Taken out of the stats by the director, and maybe still being read.
  const out = x.out.has(key) && x.out.get(key) === game.teams;
  for (const e of x.games.get(key)?.list || []) x.byHash.get(e.hash)?.delete(key);
  x.games.set(key, { ...game, out });
  if (out) return;
  for (const e of game.list) {
    if (!x.byHash.has(e.hash)) x.byHash.set(e.hash, new Map());
    x.byHash.get(e.hash).set(key, e);
  }
}

function load(code, x) {
  x.loading = readAllExports({ kind: 't', code }, { includeRemoved: true }).then((matches) => {
    const fresh = [...x.games].filter(([, g]) => g.live && Date.now() - g.at < LIVE_KEEP_MS);
    x.games = new Map();
    x.byHash = new Map();
    x.out = new Map(matches.filter((m) => m.removed).map(({ qbj }) => [gameKey(qbj._room, qbj._round), teamsOf(qbj)]));
    for (const { qbj } of matches) {
      put(x, gameKey(qbj._room, qbj._round), { list: tossupsOf(qbj), teams: teamsOf(qbj), live: qbj._inProgress === true, at: 0 });
    }
    for (const [key, g] of fresh) put(x, key, g);
    x.loaded = true;
  }).catch((e) => console.error('buzz ranks: could not read the games:', e.message))
    .finally(() => { x.loading = null; schedule(code, x); });
}

function of(code) {
  let x = all.get(code);
  if (!x) {
    const now = Date.now();
    for (const [c, y] of all) if (now - y.usedAt > IDLE_MS) { clearTimeout(y.timer); all.delete(c); }
    x = { games: new Map(), byHash: new Map(), out: new Map(), loading: null, loaded: false, usedAt: now, timer: null };
    all.set(code, x);
    load(code, x);
  }
  x.usedAt = Date.now();
  return x;
}

// A game changed: every save and live update of a tournament's game comes here.
export function noteGame(room, { round, qbj, inProgress, currentQuestion }) {
  if (!room.tournamentCode || room.correctionOf || !store.buzzRankSet(room.tournamentCode)) return;
  let match = qbj;
  if (typeof match === 'string') { try { match = JSON.parse(match); } catch { return; } }
  const x = of(room.tournamentCode);
  const key = gameKey(room.code, round);
  const live = inProgress === true;
  const list = tossupsOf(match, { live, current: Number(currentQuestion) || 0 });
  put(x, key, { list, teams: teamsOf(match), live, at: Date.now() });
  schedule(room.tournamentCode, x);
}

// A stored game changed some other way (corrected, imported, removed, put back).
export function reload(code) {
  const x = all.get(code);
  if (!x) return;
  if (x.loading) x.loading.then(() => load(code, x)); else load(code, x);
}

// question number -> { rank, of, tied }, for the game the room is showing. Only
// questions on its own scoresheet, so it says nothing about one still to come.
export function ranksFor(room) {
  if (!store.buzzRankOn(room) || !room.scoresheet) return null;
  const x = of(room.tournamentCode);
  if (!x.loaded) return null;
  const key = gameKey(room.code, room.liveGame?.round);
  const shown = new Set((room.scoresheet.rows || []).filter((r) => r.buzzes.some((b) => b.points > 0)).map((r) => r.n));
  const out = {};
  const mine = x.games.get(key);
  for (const e of (mine && !mine.out && mine.list) || []) {
    if (e.pos == null || !shown.has(e.n)) continue;
    let ahead = 0, level = 0, rooms = 0;
    for (const [k, other] of x.byHash.get(e.hash) || []) {
      if (other.pos == null && !other.dead) continue;
      rooms++;
      if (k === key || other.dead) continue;
      if (other.pos < e.pos) ahead++;
      else if (other.pos === e.pos) level++;
    }
    out[e.n] = { rank: ahead + 1, of: rooms, tied: level > 0 };
  }
  return out;
}

function schedule(code, x) {
  if (x.timer) return;
  x.timer = setTimeout(() => {
    x.timer = null;
    const t = store.getTournament(code);
    for (const rc of t?.roomCodes || []) {
      const room = store.getRoom(rc);
      const ranks = room && ranksFor(room);
      if (!ranks) continue;
      const json = JSON.stringify(ranks);
      if (sent.get(rc) === json) continue;
      sent.set(rc, json);
      send(rc, ranks);
    }
  }, PUSH_MS);
  x.timer.unref?.();
}
