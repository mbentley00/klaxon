import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from './config.js';
import { DATA_DIR } from './artifacts.js';
import { roomCode, secretToken, uuid } from './ids.js';
import * as protests from './protests.js';
import { DEFAULT_SCHEME, normalizeScheme } from '../public/js/scoring.js';
import * as answers from './answers.js';
import * as playtest from './playtest.js';
import * as shootout from './shootout.js';

// ---------------------------------------------------------------------------
// In-memory authoritative store.
//
// EVERYTHING that decides scores, buzz order and lockouts lives here on the
// server. Clients are never trusted to assert "I buzzed first" or "I scored":
// they send raw intents (a press, a judgment request) and the server alone
// mutates state. That is the foundation of the anti-cheat model.
//
// The store is intentionally pure data + small methods, with no socket
// knowledge, so the buzz logic can be unit-reasoned about independently.
// ---------------------------------------------------------------------------

const rooms = new Map();        // code -> room
const tournaments = new Map();  // code -> tournament

// --- persistence -----------------------------------------------------------
// Tournament records and room IDENTITIES (codes, tokens, settings — not live
// buzz state) must survive restarts/deploys, or every director console link
// and reader link dies with the process. index.js injects the actual disk
// writers (artifacts.js) at boot; this module stays fs-free.
let persistence = null; // { tournament(record), room(record), loadRoom(code) -> record | null }

export function setPersistence(p) {
  persistence = p;
}

const serializeTournament = (t) => ({ ...t, roomCodes: [...t.roomCodes] });
const serializeRoom = (r) => ({
  code: r.code,
  name: r.name,
  tournamentCode: r.tournamentCode,
  createdAt: r.createdAt,
  lastActiveAt: r.lastActiveAt || null,
  readerToken: r.readerToken,
  coReaderToken: r.coReaderToken,
  settings: r.settings,
  // The loaded buzzer roster survives a restart; the per-buzzer assignments
  // don't, because members are runtime state (see hydrate).
  roster: r.roster,
  rosterTeams: r.rosterTeams,
  // The player-facing scoresheet of the game being read (already sanitized),
  // and — in a shootout — which packet that game is.
  scoresheet: r.scoresheet || null,
  scoresheetPacket: r.scoresheetPacket || null,
  // Which game of the room is being read (Next game counts up).
  gameNumber: r.gameNumber || 1,
  // Which game-archive entry the game on screen is filed under, so a restart
  // mid-game keeps filing into the same one.
  archive: r.archive || null,
  // A director's correction room: the tournament game it writes back to.
  correctionOf: r.correctionOf || null,
  // Every buzz attempt, for the full-buzz export (buzz-point tracking).
  buzzLog: r.buzzLog || [],
  // What the room DID: clears, withdrawals, who joined, options changed. The
  // companion to buzzLog, and the thing you read when a buzz went missing.
  log: r.log || [],
  // The host said the game was over (see endGame). Persisted, or a restart
  // would quietly reopen a room the host had closed.
  ended: r.ended || null,
  // Where the room's MODAQ game is (see noteLiveGame): the room lists show it.
  liveGame: r.liveGame || null,
  // The Klaxon scoresheet's game as it is being scored (see setSheet): a
  // reload, or a second scorekeeper's device, picks it up from here.
  sheet: r.sheet || null,
  // Read-only game data access (see setApiAccess): non-tournament rooms only.
  api: r.api || null,
  // What an upheld protest left to be played here (see createReplayRoom).
  replay: r.replay || null,
  // Protests the teams lodged (see protests.js). Durable: a protest outlives
  // the game it was raised in — the director rules on it afterwards.
  protests: r.protests || [],
  // What the room thought of the questions (see playtest.js). The reason the
  // playtest happened, so it had better survive a restart.
  playtestFeedback: r.playtestFeedback || [],
  // A shootout's running leaderboard and its chat (see shootout.js). Both last
  // the evening, so both outlive a restart.
  shootout: r.shootout || null,
  // ...and what the host set up for it: packets, notes, withdraw rule.
  shootoutSession: r.shootoutSession || null,
  // The games already read tonight, for the evening's totals (see
  // recordEveningGame).
  evening: r.evening || null,
  eveningSheet: r.eveningSheet || null,
  // Who is in the game being read (see "seats"): kept, so a restart mid-game
  // doesn't open the buzzers of players who aren't in it.
  gameTeamsSet: r.gameTeamsSet === true,
  lineupActive: r.lineupActive || null,
  sitOut: r.sitOut || [],
  // Which browsers are one person's, and whose each name on a shootout's board
  // is (see "one name, one person").
  sameDevices: r.sameDevices || null,
  nameOwners: r.nameOwners || null,
  chat: r.chat || [],
  // A festivus room's audio/visual packets as scored (see festivus.js).
  grids: r.grids || null
});

const persistTournament = (t) => persistence?.tournament(serializeTournament(t));

// Each room is its own record (r/CODE/room.json), written only when THAT room
// changed. It used to be one file holding every room ever made; by 2026-11-14
// that was 10.7 MB, re-serialized within 1.5 s of any buzz anywhere, which
// spent the machine's CPU credit in two hours of one tournament and froze the
// server. A record carries the live scoresheet and the full buzz log, so
// writes are still coalesced: mark the room dirty, flush shortly after.
// Anything whose loss would be unrecoverable — a freshly minted room and its
// tokens — asks for an immediate flush.
const ROOM_PERSIST_MS = 1500;
const dirtyRooms = new Set();   // codes changed since the last flush
let roomsTimer = null;

function flushRooms() {
  if (roomsTimer) { clearTimeout(roomsTimer); roomsTimer = null; }
  if (!persistence) return;
  for (const code of dirtyRooms) {
    const room = rooms.get(code);
    if (room) persistence.room(serializeRoom(room));
  }
  dirtyRooms.clear();
}

function persistRooms(room, immediate = false) {
  if (!persistence || !room?.code) return;
  room.lastActiveAt = Date.now();
  dirtyRooms.add(room.code);
  if (immediate) return flushRooms();
  scheduleRoomFlush();
}

function scheduleRoomFlush() {
  if (roomsTimer) return;
  roomsTimer = setTimeout(flushRooms, ROOM_PERSIST_MS);
  roomsTimer.unref?.();   // never hold the process open for a pending write
}

// Mark a room changed by code outside the store (a protest, playtest
// feedback, the game archive): it is written with the next flush.
export function touchRoom(room) {
  persistRooms(room);
}

// A room nobody has touched for this long is not kept in memory: its record
// stays on disk and getRoom reads it back the first time anyone asks for it.
// Tournament rooms live as long as their tournament, so without this every
// room of every past event sat in memory for good.
export const DORMANT_MS = 3 * 24 * 60 * 60 * 1000;

// When the room last changed. Records written before lastActiveAt existed
// fall back to the newest thing in them.
function lastActive(r) {
  const tail = (a) => (Array.isArray(a) && a.length ? Number(a[a.length - 1]?.at ?? a[a.length - 1]?.t) || 0 : 0);
  return Math.max(Number(r.lastActiveAt) || 0, Number(r.createdAt) || 0, tail(r.log), tail(r.buzzLog), tail(r.chat));
}
export const roomLastActive = lastActive;

// In memory, or with a change not yet written: never one to delete from disk.
export function roomInUse(code) {
  const c = String(code || '').toUpperCase();
  return rooms.has(c) || dirtyRooms.has(c);
}

// Drop idle rooms from memory (see DORMANT_MS). Never one with someone in it,
// or one with a change still waiting to be written.
export function evictDormantRooms(now = Date.now()) {
  let evicted = 0;
  for (const [code, room] of rooms) {
    if (dirtyRooms.has(code) || now - lastActive(room) < DORMANT_MS) continue;
    if ([...room.members.values()].some((m) => m.connected)) continue;
    rooms.delete(code);
    evicted++;
  }
  return evicted;
}

// Reload persisted records at boot (before setPersistence, so hydration never
// triggers writes). Rooms come back with fresh runtime state: an interrupted
// buzz cycle doesn't survive a restart, but the links and settings do.
export function hydrate({ tournaments: tournamentRecords = [], rooms: roomRecords = [] } = {}) {
  for (const t of tournamentRecords) {
    if (!t?.code || !t.directorToken) continue;
    tournaments.set(t.code, {
      ...t,
      roomCodes: new Set(Array.isArray(t.roomCodes) ? t.roomCodes : []),
      roomDefaults: normalizeRoomDefaults(t.roomDefaults),
      format: normalizeFormat(t.format),
      schedule: normalizeSchedule(t.schedule),
      links: normalizeLinks(t.links),
      autoRelease: t.autoRelease === true,
      playerScoresheet: t.playerScoresheet !== false,
      scoresheetCategories: t.scoresheetCategories === true,
      buzzPoints: t.buzzPoints === true,
      playtest: t.playtest === true,
      showQuestions: t.showQuestions === true,
      playerErrata: t.playerErrata === true,
      playerNotes: t.playerNotes === true,
      playerIdentifiers: t.playerIdentifiers === true,
      powerMargin: t.powerMargin === true,
      buzzRank: t.buzzRank === true,
      gameday: t.gameday === true,
      questionLag: clampNum(t.questionLag, 0, 20, DEFAULT_QUESTION_LAG)
    });
  }
  // Idle rooms stay on disk until someone asks for one (see DORMANT_MS).
  const now = Date.now();
  for (const r of roomRecords) {
    if (r && now - lastActive(r) >= DORMANT_MS) continue;
    hydrateRoom(r);
  }
}

function hydrateRoom(r) {
  if (!r?.code || !r.readerToken) return null;
  const room = {
    ...r,
    coReaderToken: r.coReaderToken || secretToken(),
    // playerAlerts defaults ON, so rooms persisted before it existed get it.
    settings: { ...(r.settings || {}), playerAlerts: r.settings?.playerAlerts !== false },
    roster: normalizeRoster(r.roster),
    rosterTeams: Array.isArray(r.rosterTeams) ? r.rosterTeams.map(String) : [],
    phase: 'open',
    cycleNo: 1,
    cycle: freshCycle(1),
    lastBuzzAt: null,
    queue: [],
    members: new Map(),
    log: Array.isArray(r.log) ? r.log : []
  };
  rooms.set(room.code, room);
  // A token minted just now has to be kept, or the next load mints another.
  // (Written without touching lastActiveAt: loading a room isn't using it.)
  if (!r.coReaderToken) { dirtyRooms.add(room.code); scheduleRoomFlush(); }
  return room;
}

function freshCycle(cycleNo) {
  return {
    cycleNo,
    collected: [],        // buzz records currently being reconciled
    order: [],            // resolved buzz order (first to buzz, in order)
    windowOpenedAt: null  // server time the reconcile window started
  };
}

export function createRoom({ name, tournamentCode = null, settings = {} }) {
  // Never a code with files on disk: a room that aged out leaves its shared
  // MODAQ game (the packet) and its filed games under r/CODE, and a new room
  // dealt the same code would read them as its own.
  let code;
  do { code = roomCode(); } while (rooms.has(code) || existsSync(path.join(DATA_DIR, 'r', code)));

  // A room created inside a tournament inherits that tournament's defaults;
  // anything passed explicitly to createRoom still wins over them.
  const tournament = tournamentCode ? tournaments.get(tournamentCode) : null;
  const eff = { ...(tournament?.roomDefaults || {}), ...settings };

  const room = {
    code,
    name: (name || `Room ${code}`).slice(0, 60),
    tournamentCode,
    createdAt: Date.now(),
    readerToken: secretToken(),     // full control
    coReaderToken: secretToken(),   // co-reader / statkeeper (buzzer + scores)
    settings: {
      reconcileWindowMs: clampNum(eff.reconcileWindowMs, 50, 1000, DEFAULTS.reconcileWindowMs),
      queueMode: !!eff.queueMode,        // accumulate a buzz queue vs lock to first
      allowWithdraw: !!eff.allowWithdraw, // (queue mode) players may remove themselves
      // Questions a free withdrawal costs you before the next one is free too
      // (the shootout's rationed mode). 0 = every withdrawal is free.
      withdrawCooldown: clampNum(eff.withdrawCooldown, 0, 40, 0),
      autoClear: !!eff.autoClear,         // auto-reset the buzzer a few seconds after a buzz
      // Players must supply a team name to join — never in a shootout, where
      // a competitor is their own team and the roster is built from who is in
      // the room (see shootout.js). Asking would be asking the wrong question.
      requireTeam: !!eff.requireTeam && eff.shootout !== true,
      // Players pick their team (and name) from the roster instead of typing.
      rosterJoin: eff.rosterJoin === true,
      playerAlerts: eff.playerAlerts !== false, // players may flag a stuck buzzer (on by default)
      modaqMode: !!eff.modaqMode,         // reader gets the embedded MODAQ reader + buzz panel
      modaqLite: !!eff.modaqLite,         // lightweight MODAQ: reader + buzzer only, no tournament artifacts
      // Staff score on Klaxon's own scoresheet (/r/CODE/score) instead of
      // reading in MODAQ. The game it files is the same as MODAQ's, so the
      // room otherwise behaves as a MODAQ room (modaqMode stays on).
      scoreSheet: eff.scoreSheet === true,
      // --- typed answers (see answers.js), all off unless asked for -------
      // The player with the floor types their answer instead of saying it.
      typedAnswers: eff.typedAnswers === true,
      // ...and everyone else in the queue commits one in secret first.
      lockedAnswers: eff.lockedAnswers === true,
      answerSeconds: clampNum(eff.answerSeconds, 1, 60, DEFAULTS.answerSeconds),
      answerGraceSeconds: clampNum(eff.answerGraceSeconds, 0, 10, DEFAULTS.answerGraceSeconds),
      // Every connected buzzer is its own scored individual rather than part of
      // a team — a Discord shootout, where usernames are the players.
      shootout: eff.shootout === true,
      // In a shootout, whether the score carries from packet to packet (a
      // shootout tournament's evening) or each packet is its own game (a room).
      shootoutCarry: eff.shootoutCarry === true,
      // Players who join mid-packet are added to MODAQ's game as they arrive.
      shootoutAutoAdd: eff.shootoutAutoAdd !== false,
      // A practice evening: players see a running total across the packets
      // read in this room (see eveningSummary). Off unless asked for.
      eveningTotals: eff.eveningTotals === true,
      // Players see a tossup's note to players, once the moderator shows it.
      // A tournament's rooms follow the tournament instead (see playerNotesOn).
      playerNotes: eff.playerNotes === true,
      // ...and what a tossup asks for ("This poet"). Same rule.
      playerIdentifiers: eff.playerIdentifiers === true,
      // A correct answer pops up with how far out of power it was. Same rule.
      powerMargin: eff.powerMargin === true,
      // The room has a chat. Its own choice now (off unless asked for); a
      // caller that doesn't say gets what a shootout always had.
      chat: typeof eff.chat === 'boolean' ? eff.chat : eff.shootout === true,
      // Anyone may find this game from the home page and join it (see
      // listPublicRooms). Off unless the host asks for it: a room's code is
      // the only thing keeping strangers out of it.
      listed: eff.listed === true
    },
    // Roster loaded from a QBJ registration file, so buzzers can be labelled
    // with the real player who is sitting behind them (see setRoster).
    roster: null,           // { name, teams: [{ name, players: [..] }] }
    rosterTeams: [],        // team names actually playing in this room
    phase: 'open',          // open | locked  — buzzers are live by default
    cycleNo: 1,
    cycle: freshCycle(1),
    lastBuzzAt: null,        // server time the current queue's first buzz resolved
    queue: [],               // [{ playerId, name, t, marginMs }] in buzz order
    members: new Map(),      // playerId -> member
    log: []                 // recent events for late joiners / audit
  };
  rooms.set(code, room);

  if (tournamentCode && tournaments.has(tournamentCode)) {
    tournaments.get(tournamentCode).roomCodes.add(code);
    persistTournament(tournaments.get(tournamentCode));
  }
  persistRooms(room, true);
  return room;
}

// The one way in to a room by code: a dormant room (see DORMANT_MS) is read
// back from disk here, so nothing else needs to know rooms can be unloaded.
export function getRoom(code) {
  const c = String(code || '').toUpperCase();
  const room = rooms.get(c);
  if (room || !persistence?.loadRoom || !/^[A-Z0-9]{3,8}$/.test(c)) return room;
  // A code that isn't on disk is remembered for a minute, so a stream of
  // made-up codes (or a stale link polling) costs a lookup, not a disk read.
  const missAt = roomMisses.get(c);
  if (missAt && Date.now() - missAt < 60_000) return undefined;
  let record = null;
  try { record = persistence.loadRoom(c); } catch { /* unreadable: no such room */ }
  const loaded = record?.code === c ? hydrateRoom(record) : null;
  if (loaded) { roomMisses.delete(c); return loaded; }
  if (roomMisses.size > 5000) roomMisses.clear();
  roomMisses.set(c, Date.now());
  return undefined;
}
const roomMisses = new Map();   // code -> when it was last not found

// A room's record without loading it into memory: for a sweep over many old
// codes (the game archive at boot), which only reads tokens and dates.
export function peekRoom(code) {
  const c = String(code || '').toUpperCase();
  if (rooms.has(c)) return rooms.get(c);
  if (!persistence?.loadRoom || !/^[A-Z0-9]{3,8}$/.test(c)) return undefined;
  try { return persistence.loadRoom(c) ?? undefined; } catch { return undefined; }
}

export function allRooms() {
  return rooms.values();
}

// Which artifact bucket a room's MODAQ files live in: the tournament's, if the
// room belongs to one (so a whole tournament shares rosters/packets/exports),
// otherwise the room's own bucket (a standalone MODAQ room still works).
export function bucketForRoom(room) {
  if (room?.tournamentCode && tournaments.has(room.tournamentCode)) {
    return { kind: 't', code: room.tournamentCode };
  }
  return { kind: 'r', code: room.code };
}

export function createTournament({ name, schedule = [], defaults = {}, format = {}, requireReaderAccounts = false, date = '', listed = false, playerScoresheet = true, scoresheetCategories = false, buzzPoints = false, playtest = false,
  showQuestions = false, questionLag = DEFAULT_QUESTION_LAG, playerErrata = false, playerNotes = false, playerIdentifiers = false, powerMargin = false, buzzRank = false, gameday = false }) {
  let code;
  do { code = roomCode(5); } while (tournaments.has(code));
  const t = {
    code,
    name: (name || `Tournament ${code}`).slice(0, 80),
    createdAt: Date.now(),
    // Tournament date (YYYY-MM-DD, as supplied by the client).
    date: String(date || '').slice(0, 10),
    // If true, appears in the public tournament directory so moderators can find
    // it and request to join.
    listed: !!listed,
    directorToken: secretToken(),
    roomCodes: new Set(),
    // Settings every room created in this tournament starts with (see createRoom).
    roomDefaults: normalizeRoomDefaults(defaults),
    // Scoring format the moderators read with (tossup point scheme + bonuses).
    format: normalizeFormat(format),
    // If true, readers must have a director-approved account to access the
    // tournament's centralized packets.
    requireReaderAccounts: !!requireReaderAccounts,
    schedule: normalizeSchedule(schedule),
    // Player-facing links the director can set (shown in every room's
    // tournament strip): the tournament schedule and its Discord server.
    links: normalizeLinks(),
    // When true, the next hidden packet is released automatically as soon as
    // every expected room's game in the current round goes final.
    autoRelease: false,
    // Players in MODAQ-mode rooms see a live scoresheet of the game (built
    // server-side from the reader's game, see playerScoresheet). Default on.
    playerScoresheet: playerScoresheet !== false,
    // Put each tossup's category on that scoresheet, once the room is safely
    // past the cycle (see the category gate below). Default OFF: a category is
    // a hint, so a director opts into it.
    scoresheetCategories: scoresheetCategories === true,
    // Collect every room's full buzz log centrally, so the director can pull
    // the whole tournament's buzz points including the buzzes that never got
    // the floor. Default OFF: it's a decision a director makes before the
    // tournament, and it records the timing of every player in every room.
    buzzPoints: buzzPoints === true,
    // A playtest, not a tournament: the room is reading these questions to
    // find out what is wrong with them. Players get the answer line once a
    // cycle is over and can say what they thought of the question. Off by
    // default, because in a real tournament showing the answer line to the
    // room mid-match would be a disaster.
    playtest: playtest === true,
    // Show players the full text of a question once the room is done with it.
    // Off by default, and held back further by questionLag below.
    showQuestions: showQuestions === true,
    // Players can flag a question for errata and write it up (see
    // playerErrataOn). Off by default.
    playerErrata: playerErrata === true,
    // Players see a tossup's note to players while it's read, once the
    // moderator shows it (see playerNotesOn). Off by default.
    playerNotes: playerNotes === true,
    // Players see what a tossup asks for ("This poet") while it's read, once
    // the moderator shows it (see playerIdentifiersOn). Off by default.
    playerIdentifiers: playerIdentifiers === true,
    // A correct answer's pop-up says how many words out of power (or
    // superpower) the buzz was (see powerMarginOn). Off by default.
    powerMargin: powerMargin === true,
    // Where each correct buzz stands among every room's on that tossup, live
    // (see buzzRank.js). Off by default.
    buzzRank: buzzRank === true,
    // Team phones on the tables at an in-person tournament (see gameday.js).
    // Off by default.
    gameday: gameday === true,
    // How many questions BEHIND the room the text runs. The reveal gate
    // already refuses to release a cycle the room hasn't finished; the lag is
    // a second margin on top, for the room where someone is a question behind
    // — a phone that lagged, a player who stepped out. Two costs nothing and
    // removes the whole class of problem, so that is the default.
    questionLag: clampNum(questionLag, 0, 20, DEFAULT_QUESTION_LAG)
  };
  tournaments.set(code, t);
  persistTournament(t);
  return t;
}

// A director changing settings after creation (the settings page). Each field
// is optional. The kind (teams or shootout) is kept whatever is sent: the
// rooms, packets and stats already made were made for it. Defaults merge over
// the old ones, so a field this page doesn't show (a shootout's typed-answer
// window, say) survives the save.
export function updateTournament(t, { name, date, listed, requireReaderAccounts, format, defaults } = {}) {
  if (typeof name === 'string' && name.trim()) t.name = name.trim().slice(0, 80);
  if (typeof date === 'string') t.date = date.slice(0, 10);
  if (typeof listed === 'boolean') t.listed = listed;
  if (typeof requireReaderAccounts === 'boolean') t.requireReaderAccounts = requireReaderAccounts;
  if (format && typeof format === 'object') {
    t.format = normalizeFormat({ ...t.format, ...format, kind: t.format?.kind });
  }
  if (defaults && typeof defaults === 'object') {
    const merged = normalizeRoomDefaults({ ...t.roomDefaults, ...defaults });
    // A shootout's rooms are always shootout rooms.
    if (t.format?.kind === 'shootout') merged.shootout = true;
    t.roomDefaults = merged;
  }
  persistTournament(t);
  return t;
}

// Who may make a MASSINGER pick (see massingerCanPick). 'random': nobody —
// the bans are drawn at random when the board starts, with no protects.
export const MASSINGER_CONTROLS = ['moderator', 'captain', 'anyone', 'random'];
function normalizeFormat(f = {}) {
  return {
    // 'teams' (scheduled team games) or 'shootout' (Discord shootouts:
    // everyone for themselves, one or more shootout rooms).
    kind: f.kind === 'shootout' ? 'shootout' : 'teams',
    // A festivus day (see festivus.js): slots of packets running side by
    // side, audio/visual packets scored on a grid, stats for the day.
    festivus: f.kind === 'shootout' && f.festivus === true,
    // A shootout tournament's notes for the players, shown in every room.
    notes: String(f.notes ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim().slice(0, 2000),
    hasBonuses: f.hasBonuses !== false, // default: bonuses on
    // What a tossup is worth: any scheme scoring.js can read ("20/15/10/0").
    tossupScheme: normalizeScheme(f.tossupScheme) || DEFAULT_SCHEME,
    // A missed bonus part goes to the other team (MODAQ only).
    bouncebacks: f.bouncebacks === true,
    // Ties: tossups played before the score is checked again, and whether
    // they come with bonuses.
    overtimeTossups: Math.round(clampNum(f.overtimeTossups, 1, 20, 1)),
    overtimeBonuses: f.overtimeBonuses === true,
    // Tossups in regulation (team games; a shootout reads its whole packet).
    // A pick/ban game is always cut to 20, the rest kept for a tie.
    tossupsPerGame: f.massinger === true ? 20 : Math.round(clampNum(f.tossupsPerGame, 1, 100, 20)),
    // MASSINGER pick/ban: before each game, teams alternate protecting and
    // banning subcategories until `massingerTarget` tossups remain.
    massinger: f.massinger === true,
    massingerTimerSec: clampNum(f.massingerTimerSec, 0, 300, 30),
    // Who makes the picks by default: 'moderator' | 'captain' | 'anyone' |
    // 'random' (random bans, no picks at all).
    massingerControl: MASSINGER_CONTROLS.includes(f.massingerControl) ? f.massingerControl : 'anyone',
    // Swiss pairing (see swiss.js): off unless the director turns it on. The
    // director pairs each round from the standings on the console's Schedule
    // tab; the top `playoffSize` teams (0 = no bracket) then play a bracket.
    swiss: f.swiss === true,
    swissRounds: Math.round(clampNum(f.swissRounds, 1, 20, 5)),
    playoffSize: [0, 2, 4, 8, 16].includes(Number(f.playoffSize)) ? Number(f.playoffSize) : 0,
    // The playoffs after the Swiss rounds: 'roundrobin' (tiers by standing,
    // each a round robin: the usual quizbowl shape), 'single' (single
    // elimination among the top playoffSize), or 'none'.
    playoffFormat: ['none', 'roundrobin', 'single'].includes(f.playoffFormat) ? f.playoffFormat
      : (Number(f.playoffSize) > 0 ? 'single' : 'none'),
    playoffTier: [4, 5, 6, 7, 8].includes(Number(f.playoffTier)) ? Number(f.playoffTier) : 6,
    // Swiss games between tiermates count in the round robin, not replayed.
    playoffCarryover: f.playoffCarryover !== false,
    // After a round robin: 'none', 'single' (top two play once), or
    // 'advantaged' (ACF: tied → one game; a game ahead → the challenger must
    // win twice; two ahead → champion, no final).
    championship: ['none', 'single', 'advantaged'].includes(f.championship) ? f.championship : 'none',
    swissRound1: f.swissRound1 === 'random' ? 'random' : 'seeded'
  };
}

// Whitelist + coerce the per-room defaults a tournament director can set.
function normalizeRoomDefaults(d = {}) {
  const out = {};
  if (typeof d.queueMode === 'boolean') out.queueMode = d.queueMode;
  if (typeof d.allowWithdraw === 'boolean') out.allowWithdraw = d.allowWithdraw;
  if (typeof d.autoClear === 'boolean') out.autoClear = d.autoClear;
  if (typeof d.requireTeam === 'boolean') out.requireTeam = d.requireTeam;
  if (typeof d.rosterJoin === 'boolean') out.rosterJoin = d.rosterJoin;
  if (typeof d.playerAlerts === 'boolean') out.playerAlerts = d.playerAlerts;
  if (typeof d.modaqMode === 'boolean') out.modaqMode = d.modaqMode;
  if (typeof d.modaqLite === 'boolean') out.modaqLite = d.modaqLite;
  if (typeof d.scoreSheet === 'boolean') out.scoreSheet = d.scoreSheet;
  if (typeof d.typedAnswers === 'boolean') out.typedAnswers = d.typedAnswers;
  if (typeof d.lockedAnswers === 'boolean') out.lockedAnswers = d.lockedAnswers;
  if (d.withdrawCooldown != null) out.withdrawCooldown = clampNum(d.withdrawCooldown, 0, 40, 0);
  if (typeof d.shootout === 'boolean') out.shootout = d.shootout;
  if (typeof d.shootoutCarry === 'boolean') out.shootoutCarry = d.shootoutCarry;
  if (typeof d.shootoutAutoAdd === 'boolean') out.shootoutAutoAdd = d.shootoutAutoAdd;
  if (typeof d.chat === 'boolean') out.chat = d.chat;
  if (d.answerSeconds != null) out.answerSeconds = clampNum(d.answerSeconds, 1, 60, DEFAULTS.answerSeconds);
  if (d.answerGraceSeconds != null) out.answerGraceSeconds = clampNum(d.answerGraceSeconds, 0, 10, DEFAULTS.answerGraceSeconds);
  return out;
}

export function getTournament(code) {
  return tournaments.get((code || '').toUpperCase());
}

// Public directory of tournaments the director opted to list. Sorted by date
// (soonest first), then name.
export function listTournaments() {
  return [...tournaments.values()]
    .filter((t) => t.listed)
    .map((t) => ({
      code: t.code, name: t.name, date: t.date || '',
      requireReaderAccounts: !!t.requireReaderAccounts
    }))
    .sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || a.name.localeCompare(b.name));
}

/**
 * Games the host has put on the home page — mostly Discord readings, where the
 * point is that anybody can wander in.
 *
 * Listing is a claim that the game is happening NOW, so an empty room is not
 * listed however its checkbox is set: a host who closed the laptop without
 * unticking it would otherwise leave a dead room on the front page all week.
 * Somebody has to be connected — the host counts, since a room waiting for its
 * first player is exactly the one worth advertising.
 */
export function listPublicRooms(limit = 12) {
  const out = [];
  for (const room of rooms.values()) {
    if (!room.settings?.listed || room.ended) continue;
    const members = [...room.members.values()];
    const players = members.filter((m) => m.role === 'player' && m.connected).length;
    const host = members.some((m) => (m.role === 'reader' || m.role === 'co-reader') && m.connected);
    if (!host && !players) continue;
    const session = room.shootoutSession;
    const packets = session?.packets ?? [];
    const at = packets.findIndex((p) => p.id === session?.current);
    out.push({
      code: room.code,
      name: session?.name || room.name || 'Klaxon room',
      shootout: !!room.settings.shootout,
      players,
      host,
      // Where the reading has got to, when there is one.
      packet: at >= 0 ? { at: at + 1, of: packets.length, name: packets[at].name } : null,
      startedAt: room.createdAt || null
    });
  }
  // The busiest first, then the ones with a host waiting, then the newest: a
  // player scanning this list wants a game in progress.
  out.sort((a, b) => b.players - a.players || Number(b.host) - Number(a.host) || (b.startedAt || 0) - (a.startedAt || 0));
  return out.slice(0, limit);
}

/**
 * The host says the game is over.
 *
 * Not a deletion: the scoresheet, the chat and the log are the record of what
 * happened, and they are wanted most right after the end. It closes the room to
 * players — they are sent home, and nobody new gets in — takes it off the home
 * page, and can be undone, because "End the game" is one click next to several
 * others and a host who hits it by mistake should not lose the room.
 */
export function endGame(room, ended, by = null) {
  room.ended = ended ? { at: Date.now(), by } : null;
  if (ended) room.settings.listed = false;
  pushLog(room, { type: ended ? 'end_game' : 'reopen_game', by });
  persistRooms(room, true);
  return room.ended;
}

/**
 * The reader moves the room on to its next game (outside a tournament, a room
 * holds one game at a time). The game just read has already been filed and its
 * stats handed to the reader; here the room lets go of it: the roster,
 * scoresheet and teams-playing lock built from the old game go.
 *
 * keepPlayers is the practice evening — the same people reading packet after
 * packet. Everyone stays, each on the team they ended the game on (or the one
 * they asked to switch to), so the next packet's teams fill themselves in.
 * Without it the room clears: every player is out and rejoins from the same
 * link, for a new group's teams. Returns the ids of the players removed, for
 * the caller to disconnect.
 */
export function nextGame(room, by = null, { keepPlayers = false } = {}) {
  recordEveningGame(room);
  const removed = keepPlayers ? [] : removeAllPlayers(room);
  if (keepPlayers) {
    for (const m of room.members.values()) {
      if (m.role !== 'player') continue;
      // The name MODAQ knew them by, so the next game (and the evening's
      // totals) lines them up with the same player (see displayName).
      if (m.rosterPlayer) m.knownAs = m.rosterPlayer;
      m.team = m.pendingTeam || effectiveTeam(m) || null;
      m.pendingTeam = null;
      m.assignedTeam = null;
      m.rosterTeam = null;
      m.rosterPlayer = null;
      m.lastRosterTeam = null;
    }
    room.queue = [];
  }
  room.roster = null;
  room.rosterTeams = [];
  room.gameTeamsSet = false;
  room.lineupActive = null;
  room.sitOut = [];
  room.scoresheet = null;
  room.scoresheetPacket = null;
  room.catGate = null;
  // The next game is its own entry in the reader's games, with its own buzz log.
  room.archive = null;
  room.buzzLog = [];
  room.buzzLogRev = (room.buzzLogRev || 0) + 1;
  room.gameNumber = (room.gameNumber || 1) + 1;
  // A shootout room's leaderboard is this game's, not the evening's.
  if (room.settings.shootout) shootout.reset(room);
  pushLog(room, { type: 'next_game', game: room.gameNumber, removed: removed.length, kept: !!keepPlayers, by });
  persistRooms(room, true);
  return { removed, gameNumber: room.gameNumber };
}

// --- the evening's totals -----------------------------------------------------
// A practice room reads packet after packet to the same people. With the
// room's eveningTotals option on, players see a running total for the evening
// alongside each game's scoresheet. It is kept per PLAYER, not per team:
// players swap sides between packets, and a total that followed the team would
// credit their points to whoever sat in their seat. Each finished game is
// filed here when the room moves on (recorded whether or not the option is on,
// so turning it on mid-evening still counts the packets already read); the
// game being read is added live. Built from the sanitized player scoresheet,
// so it can never say more than the room has already heard.
const EVENING_MAX_GAMES = 40;
const playerKey = (name) => String(name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

function gameSummary(sheet, n) {
  if (!sheet || !Array.isArray(sheet.rows) || !Array.isArray(sheet.teams)) return null;
  const players = new Map();
  let buzzes = 0;
  // What a plain correct answer is worth here: anything above it is a power.
  const get = Math.min(...(sheet.values || [10]).filter((v) => v > 0));
  for (const row of sheet.rows) {
    for (const b of row.buzzes || []) {
      const team = sheet.teams[b.team]?.name || '';
      const name = String(b.player || '').trim();
      if (!name) continue;
      buzzes++;
      const p = players.get(playerKey(name)) || { name, team, points: 0, powers: 0, tens: 0, negs: 0 };
      p.points += b.points;
      if (b.points > get) p.powers++;
      else if (b.points > 0) p.tens++;
      else if (b.points < 0) p.negs++;
      players.set(playerKey(name), p);
    }
  }
  // Players who were in the game but never buzzed still played it.
  sheet.teams.forEach((t) => {
    for (const name of t.players || []) {
      const key = playerKey(name);
      if (key && !players.has(key)) players.set(key, { name, team: t.name, points: 0, powers: 0, tens: 0, negs: 0 });
    }
  });
  if (!buzzes) return null;
  return {
    n,
    teams: sheet.teams.map((t, i) => ({ name: t.name, score: Number(sheet.scores?.[i]) || 0 })),
    players: [...players.values()]
  };
}

function recordEveningGame(room) {
  const game = gameSummary(room.scoresheet || room.eveningSheet, room.gameNumber || 1);
  room.eveningSheet = null;
  if (!game) return;
  const games = (room.evening ||= { games: [] }).games;
  games.push(game);
  if (games.length > EVENING_MAX_GAMES) games.shift();
}

/** The reader starts the evening's totals again (the packets stay in Previous games). */
export function resetEvening(room, by = null) {
  room.evening = { games: [], since: room.gameNumber || 1 };
  pushLog(room, { type: 'reset_evening', by });
  persistRooms(room);
}

// What players see: one row per player across every game tonight, the teams
// they played for in order, and each game's final score. Null when the option
// is off, in a tournament (the director's stats are the record there) or in a
// shootout (whose own leaderboard carries, see shootoutCarry).
export function eveningSummary(room) {
  if (!room.settings.eveningTotals || room.tournamentCode || room.settings.shootout) return null;
  const games = [...(room.evening?.games || [])];
  const live = gameSummary(room.scoresheet, room.gameNumber || 1);
  if (live) games.push({ ...live, live: true });
  const players = new Map();
  for (const g of games) {
    for (const p of g.players) {
      const key = playerKey(p.name);
      const t = players.get(key) || { name: p.name, teams: [], games: 0, points: 0, powers: 0, tens: 0, negs: 0 };
      if (p.team && !t.teams.includes(p.team)) t.teams.push(p.team);
      t.games++;
      t.points += p.points;
      t.powers += p.powers;
      t.tens += p.tens;
      t.negs += p.negs;
      players.set(key, t);
    }
  }
  return {
    games: games.map((g) => ({ n: g.n, live: g.live === true, teams: g.teams })),
    players: [...players.values()].sort((a, b) => b.points - a.points || a.name.localeCompare(b.name))
  };
}

/**
 * A player moves to another team, from their own page — a practice evening
 * reshuffles sides between packets. Outside tournaments (where the roster says
 * who plays for whom), shootouts (no teams) and roster-join rooms (where the
 * team comes with the name picked). Mid-game, a player MODAQ already has on a
 * team stays there until the next packet (the game can't change its lineups
 * underneath the reader); otherwise the move is immediate.
 */
const TEAM_SWITCH_GAP_MS = 10 * 1000;
const TEAM_SWITCH_MAX = 5;
const TEAM_SWITCH_WINDOW_MS = 10 * 60 * 1000;

export function setOwnTeam(room, playerId, team) {
  const member = room.members.get(playerId);
  if (!member || member.role !== 'player') return { error: 'no_member' };
  if (room.tournamentCode || room.settings.shootout || room.settings.rosterJoin) return { error: 'not_allowed' };
  const name = String(team ?? '').trim().slice(0, 100);
  if (!name && room.settings.requireTeam) return { error: 'team_required' };
  // Each switch goes to the whole room and into the log: one every
  // TEAM_SWITCH_GAP_MS, and TEAM_SWITCH_MAX in TEAM_SWITCH_WINDOW_MS.
  const now = Date.now();
  const recent = (member.teamSwitches || []).filter((t) => now - t < TEAM_SWITCH_WINDOW_MS);
  if (recent.length && now - recent[recent.length - 1] < TEAM_SWITCH_GAP_MS) return { error: 'too_fast' };
  if (recent.length >= TEAM_SWITCH_MAX) return { error: 'too_many' };
  member.teamSwitches = [...recent, now];
  const norm = normTeam;
  if (norm(effectiveTeam(member)) !== norm(name)) member.isCaptain = false;
  if (member.rosterTeam && norm(member.rosterTeam) !== norm(name)) {
    member.pendingTeam = name || null;
  } else {
    member.team = name || null;
    member.assignedTeam = null;
    member.pendingTeam = null;
  }
  refreshQueueNames(room);
  pushLog(room, { type: 'set_own_team', playerId, team: name || null, pending: !!member.pendingTeam });
  persistRooms(room);
  return { ok: true, pending: member.pendingTeam || null };
}

// schedule: [{ round, room, teams:[..] }] -> we keep it loose on purpose so a
// TD can paste in whatever their bracket software exports.
function normalizeSchedule(schedule) {
  if (!Array.isArray(schedule)) return [];
  return schedule
    .filter((s) => s && (s.round != null))
    .map((s) => ({
      round: String(s.round),
      room: String(s.room || '').toUpperCase(),
      teams: Array.isArray(s.teams) ? s.teams.map(String) : []
    }));
}

export function setSchedule(tournament, schedule) {
  tournament.schedule = normalizeSchedule(schedule);
  persistTournament(tournament);
  return tournament.schedule;
}

// Only http(s) URLs make it through — these render as links for players.
function normalizeLinks(l = {}) {
  const clean = (u) => {
    const s = String(u || '').trim().slice(0, 400);
    return /^https?:\/\//i.test(s) ? s : '';
  };
  return { schedule: clean(l.schedule), discord: clean(l.discord) };
}

export function setLinks(tournament, links) {
  tournament.links = normalizeLinks(links);
  persistTournament(tournament);
  return tournament.links;
}

// Every tournament (for share-token resolution) and an explicit persist hook
// for records the routes mutate in place (share links).
export function allTournaments() {
  return tournaments.values();
}
export function persistTournamentRecord(tournament) {
  persistTournament(tournament);
}

export function setAutoRelease(tournament, enabled) {
  tournament.autoRelease = enabled === true;
  persistTournament(tournament);
  return tournament.autoRelease;
}

// Players flag questions for errata from their own page: a tournament-level
// choice, off by default, and never outside a tournament (errata are kept
// with the tournament, for its director).
export function setPlayerErrata(tournament, enabled) {
  tournament.playerErrata = enabled === true;
  persistTournament(tournament);
  return tournament.playerErrata;
}
// --- notes to players -------------------------------------------------------
// "Description acceptable.", "Two answers required.": the note at the start of
// a tossup, kept on the players' screens while that tossup is read. MODAQ's
// page finds it (src/parser/PlayerNote.ts there) and the moderator presses
// Show on each one; nothing reaches players before that. The tournament's
// choice in its rooms, the room's own elsewhere. Off by default.
export function setPlayerNotes(tournament, enabled) {
  tournament.playerNotes = enabled === true;
  persistTournament(tournament);
  return tournament.playerNotes;
}
export function playerNotesOn(room) {
  if (!room?.settings.modaqMode || room.settings.scoreSheet) return false;
  const t = room.tournamentCode ? tournaments.get(room.tournamentCode) : null;
  return t ? t.playerNotes === true : room.settings.playerNotes === true;
}
// The page never offers a note from a question that has a note to the
// moderator. Refused here too, whatever sent it.
const MODERATOR_NOTE = /\bmoderators?\b|\bnotes?\s*(?:to|for)\b[^.:]{0,60}\b(?:mods?|readers?|quiz ?masters?|hosts?|staff)\b|\b(?:mod|reader)(?:['’]?s)?\s+notes?\b/i;
export function showPlayerNote(room, question, text) {
  if (!playerNotesOn(room)) return { error: 'disabled' };
  const n = Math.floor(Number(question));
  const note = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!(n >= 1) || !note || note.length > 240) return { error: 'bad_note' };
  if (MODERATOR_NOTE.test(note)) return { error: 'moderator_note' };
  room.playerNote = { question: n, text: note };
  return { ok: true };
}
export function hidePlayerNote(room) {
  room.playerNote = null;
}
// --- what a tossup asks for --------------------------------------------------
// "This poet", "These particles": the first identifier in the tossup, kept on
// the players' screens while it's read. MODAQ's page finds it (src/parser/
// TossupIdentifier.ts there), never from a note or past the opening, and the
// moderator presses Show on each one. Same rules as the notes otherwise.
export function setPlayerIdentifiers(tournament, enabled) {
  tournament.playerIdentifiers = enabled === true;
  persistTournament(tournament);
  return tournament.playerIdentifiers;
}
export function playerIdentifiersOn(room) {
  if (!room?.settings.modaqMode || room.settings.scoreSheet) return false;
  const t = room.tournamentCode ? tournaments.get(room.tournamentCode) : null;
  return t ? t.playerIdentifiers === true : room.settings.playerIdentifiers === true;
}
// "This" or "These" and a few words, nothing more: whatever sent it, a clue
// or a note can't go out under this name.
const IDENTIFIER = /^(?:This|These) [\p{L}\p{N}][\p{L}\p{N}\-.'’ ]{0,58}$/u;
export function showPlayerIdentifier(room, question, text) {
  if (!playerIdentifiersOn(room)) return { error: 'disabled' };
  const n = Math.floor(Number(question));
  const said = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!(n >= 1) || !IDENTIFIER.test(said) || said.split(' ').length > 6) return { error: 'bad_identifier' };
  if (MODERATOR_NOTE.test(said) || /\bnotes?\b/i.test(said)) return { error: 'moderator_note' };
  room.playerIdentifier = { question: n, text: said };
  return { ok: true };
}
export function hidePlayerIdentifier(room) {
  room.playerIdentifier = null;
}
export function livePlayerIdentifier(room) {
  const shown = room.playerIdentifier;
  if (!shown || !playerIdentifiersOn(room)) return null;
  if (shown.question !== (room.modaqQuestion || 0) || room.tossupOver || bonusTeam(room)) return null;
  return { question: shown.question, text: shown.text };
}

// MODAQ's game, on every update: a note goes with its question, and a tossup
// that was answered, or that every team missed, is over. (An undo brings the
// note back.)
export function playerNoteFromGame(room, match) {
  const question = room.modaqQuestion || 0;
  if (room.playerNote && room.playerNote.question !== question) room.playerNote = null;
  if (room.playerIdentifier && room.playerIdentifier.question !== question) room.playerIdentifier = null;
  const q = Array.isArray(match?.match_questions)
    ? match.match_questions.find((x) => Number(x?.question_number) === question) : null;
  const got = (Array.isArray(q?.buzzes) ? q.buzzes : []).some((b) => Number(b?.result?.value) > 0);
  const teams = Array.isArray(match?.match_teams) ? match.match_teams.length : 0;
  room.tossupOver = got || (teams > 0 && (room.teamLockout?.teams.length || 0) >= teams);
}
// What's on the players' screens now. Held back until MODAQ's update says the
// room is on that question (the moderator can press Show just before it lands).
export function livePlayerNote(room) {
  const note = room.playerNote;
  if (!note || !playerNotesOn(room)) return null;
  if (note.question !== (room.modaqQuestion || 0) || room.tossupOver || bonusTeam(room)) return null;
  return { question: note.question, text: note.text };
}

// --- words out of power ------------------------------------------------------
// "6 words out of power", or "3 words still in power", under a correct answer's
// pop-up on the players' pages. MODAQ's page counts them (Tossup.getMissedPower
// and getPowerLeft there); the tournament's
// choice in its rooms, the room's own elsewhere.
export function setPowerMargin(tournament, enabled) {
  tournament.powerMargin = enabled === true;
  persistTournament(tournament);
  return tournament.powerMargin;
}
export function powerMarginOn(room) {
  if (!room?.settings.modaqMode || room.settings.scoreSheet) return false;
  const t = room.tournamentCode ? tournaments.get(room.tournamentCode) : null;
  return t ? t.powerMargin === true : room.settings.powerMargin === true;
}
// Onto every correct buzz of the game: the pop-up shows the latest, and the
// players' scoresheet keeps them all.
export function addPowerMargins(room, missedPowers) {
  const sheet = room.scoresheet;
  if (!sheet || !Array.isArray(missedPowers) || !powerMarginOn(room)) return;
  for (const row of sheet.rows) {
    const missed = missedPowers.find((m) => Number(m?.cycle) === row.n);
    const buzz = row.buzzes.find((b) => b.points > 0);
    if (!buzz || !missed) continue;
    const count = (m, least) => {
      const words = m?.words == null ? NaN : Math.floor(Number(m.words));
      return words >= least && words < 1000 ? { tier: m.tier === 'superpower' ? 'superpower' : 'power', words } : null;
    };
    const out = count(missed, 1), left = count(missed.left, 0);
    if (out) buzz.missed = out;
    if (left) buzz.left = left;   // 0: the last word before the mark
  }
}

// --- live buzz rank ----------------------------------------------------------
// Drawn on the players' scoresheet, so not without it; and only MODAQ's team
// games say which word a buzz came on.
export function setBuzzRank(tournament, enabled) {
  tournament.buzzRank = enabled === true;
  persistTournament(tournament);
  return tournament.buzzRank;
}
export const buzzRankSet = (code) => tournaments.get(code)?.buzzRank === true;
export function buzzRankOn(room) {
  return !!room?.tournamentCode && buzzRankSet(room.tournamentCode) && !!room.settings.modaqMode
    && !room.settings.scoreSheet && !room.settings.shootout && !room.correctionOf && playerScoresheetOn(room);
}
let buzzRanks = () => null;
export const setBuzzRankSource = (fn) => { buzzRanks = fn; };   // buzzRank.js reads rooms from here

export function playerErrataOn(room) {
  const t = room?.tournamentCode ? tournaments.get(room.tournamentCode) : null;
  return !!t && t.playerErrata === true && !room.settings.shootout;
}
// What a player's page needs to flag the question being read: the round, the
// question's number and whether its bonus is being read, and whether the game
// is over (when the page asks for the write-up).
function playerErrataInfo(room) {
  const status = roomStatus(room);
  return {
    round: String(room.liveGame?.round ?? ''),
    q: room.modaqQuestion || 0,
    bonus: !!bonusTeam(room),
    finished: status.state === 'finished'
  };
}
// The answer line of a tossup a player is writing an erratum for: only for a
// question the room has finished (the gate that releases categories, see
// revealCeiling), or any question read once the game is over.
export function errataAnswer(room, round, questionNumber) {
  if (String(round ?? '') !== String(room.liveGame?.round ?? '')) return null;
  const n = Math.floor(Number(questionNumber));
  const current = room.modaqQuestion || 0;
  // (Once the game is filed the moderator's page clears its game, and the
  // room's question number with it: the last one the live game reached stands.)
  const ceiling = roomStatus(room).state === 'finished'
    ? Math.max(current, Number(room.liveGame?.reached) || 0)
    : Math.min(Number(room.catGate?.played) || 0, current - 1);
  if (!(n >= 1 && n <= ceiling)) return null;
  const line = room.packetLists?.answers?.[n - 1];
  return typeof line === 'string' ? answerLine(line.replace(/<[^>]*>/g, '')) : null;
}

export function setPlayerScoresheet(tournament, enabled) {
  tournament.playerScoresheet = enabled !== false;
  persistTournament(tournament);
  return tournament.playerScoresheet;
}

export function setBuzzPoints(tournament, enabled) {
  tournament.buzzPoints = enabled === true;
  persistTournament(tournament);
  return tournament.buzzPoints;
}

// Is this room's buzz log collected for its tournament? A room outside any
// tournament keeps its log for the moderator's own download, but has nowhere
// central to send it.
export function buzzPointsOn(room) {
  const t = room?.tournamentCode ? tournaments.get(room.tournamentCode) : null;
  return t?.buzzPoints === true;
}

export function setShowQuestions(tournament, enabled, lag) {
  tournament.showQuestions = enabled === true;
  if (lag != null) tournament.questionLag = clampNum(lag, 0, 20, DEFAULT_QUESTION_LAG);
  persistTournament(tournament);
  return { showQuestions: tournament.showQuestions, questionLag: tournament.questionLag };
}

// Does this room show the questions it has finished, and how far behind?
export function questionRevealFor(room) {
  const t = room?.tournamentCode ? tournaments.get(room.tournamentCode) : null;
  if (t?.showQuestions !== true) return null;
  return { lag: clampNum(t.questionLag, 0, 20, DEFAULT_QUESTION_LAG) };
}

export function setPlaytest(tournament, enabled) {
  tournament.playtest = enabled === true;
  persistTournament(tournament);
  return tournament.playtest;
}

// Is this room part of a playtest? Answer lines and question feedback hang off
// this. A room outside any tournament is never one.
export function playtestOn(room) {
  const t = room?.tournamentCode ? tournaments.get(room.tournamentCode) : null;
  return t?.playtest === true;
}

export function setScoresheetCategories(tournament, enabled) {
  tournament.scoresheetCategories = enabled === true;
  persistTournament(tournament);
  return tournament.scoresheetCategories;
}

// Do this room's players get the live scoresheet? A tournament-level choice
// (default on); a room outside any tournament (MODAQ lite) always shows it.
export function playerScoresheetOn(room) {
  const t = room?.tournamentCode ? tournaments.get(room.tournamentCode) : null;
  return !t || t.playerScoresheet !== false;
}

// Does that scoresheet name each tossup's category? Off unless the director
// turned it on, so a room outside any tournament (MODAQ lite) never shows one.
export function scoresheetCategoriesOn(room) {
  const t = room?.tournamentCode ? tournaments.get(room.tournamentCode) : null;
  return t?.scoresheetCategories === true;
}

// Secret key for the player landing page (/tp/CODE?key=...): shareable by the
// director, not guessable from the tournament code. Minted on first use so
// tournaments created before this feature get one too.
export function ensurePlayerKey(tournament) {
  if (!tournament.playerKey) {
    tournament.playerKey = roomCode(12);
    persistTournament(tournament);
  }
  return tournament.playerKey;
}

// --- membership -----------------------------------------------------------

// 'pending': asked to join a tournament room under a name its roster doesn't
// have. They watch, unable to buzz, until a moderator adds them (approveJoin)
// or turns them away (denyJoin). Nobody outside the roster plays.
const ROLES = new Set(['reader', 'co-reader', 'spectator', 'player', 'pending']);

// Players connected at once. Disconnected ones don't count, so a player who
// dropped can always come back.
export const MAX_PLAYERS = 50;
export function roomIsFull(room) {
  let n = 0;
  for (const m of room.members.values()) if (m.role === 'player' && m.connected) n++;
  return n >= MAX_PLAYERS;
}

// `role` here is already validated/authorized by the server (see index.js).
export function joinRoom(room, { playerId, name, role, team, rosterTeam, rosterPlayer }) {
  const id = playerId || uuid();
  const normRole = ROLES.has(role) ? role : 'player';
  const existing = room.members.get(id);
  const wasConnected = existing?.connected === true;
  const member = existing || {
    id,
    name: (name || 'Player').slice(0, 40),
    role: normRole,
    team: team ? String(team).slice(0, 100) : null,
    // Set by the reader from the loaded roster (see assignRosterPlayer).
    rosterTeam: null,
    rosterPlayer: null,
    // A team the MODERATOR put this buzzer on (see setMemberTeam). Distinct
    // from `team`, which is whatever the player typed on the join gate and
    // which nobody has vouched for.
    assignedTeam: null,
    // Their team's captain, when the pick/ban is captain-controlled.
    isCaptain: false,
    connected: true,
    joinedAt: Date.now()
  };
  if (existing) {
    if (name && name.slice(0, 40) !== member.name) {
      member.name = name.slice(0, 40);
      member.knownAs = null;      // a new name of their own beats the old game's
      // ...and a link to someone else's: a player who became Tai stayed "Yuri".
      if (member.rosterPlayer && !rosterPlayer && normTeam(member.rosterPlayer) !== normTeam(name)) {
        member.rosterTeam = member.rosterPlayer = null;
      }
    }
    if (team !== undefined) member.team = team ? String(team).slice(0, 100) : null;
    member.role = normRole; // reflect (re)authorized role on reconnect
    member.connected = true;
  }
  // Coming and going is half of what the activity log is for: a buzz that
  // never arrived and a player who was reconnecting at the time are the same
  // story. A reconnect is only worth a line when they had actually dropped.
  if (!existing) {
    pushLog(room, { type: 'join', playerId: id, name: member.name, role: normRole });
  } else if (!wasConnected) {
    pushLog(room, { type: 'rejoin', playerId: id, name: member.name, role: normRole });
  }
  room.members.set(id, member);

  // A player who picked themselves out of the roster is linked right away, and
  // their buzzes carry the roster name. An unknown name in a room that HAS a
  // roster is flagged so the director hears about it (see index.js).
  member.offRoster = false;
  if (role === 'player' && room.roster) {
    const wanted = String(rosterPlayer ?? '').trim();
    const wantedTeam = String(rosterTeam ?? '').trim();
    if (wanted && wantedTeam) {
      if (!assignRosterPlayer(room, id, wantedTeam, wanted)) {
        member.offRoster = true;      // asked for someone who isn't there
      }
    } else if (!member.rosterPlayer) {
      member.offRoster = true;
    }
  }
  return member;
}

/**
 * Who is actually here, counted by live sockets rather than by the last event
 * that happened to arrive.
 *
 * A member is one person across every tab and every reconnect (the id is
 * theirs, not the socket's), so "disconnected" has to mean "no socket left" —
 * not "a socket closed". A reload opens the new connection BEFORE the old one's
 * close reaches us, and a second tab closing is not a departure at all; either
 * one, handled as a bare flag, marked a player who was sitting right there,
 * buzzing, as OFFLINE, with nothing to set it back.
 */
export function attachSocket(room, playerId, socketId, deviceId = null) {
  const m = room.members.get(playerId);
  if (!m) return;
  if (!m.sockets) m.sockets = new Set();   // runtime only; members aren't persisted
  m.sockets.add(socketId);
  // Which browser each socket is: a player on a laptop and a phone is one
  // member with two devices (see "seats").
  if (!m.socketDevice) m.socketDevice = new Map();
  m.socketDevice.set(socketId, deviceId || playerId);
  m.connected = true;
}

// How many browsers this member is connected on.
export const deviceCount = (m) => new Set(m?.socketDevice?.values() || []).size;

// Returns whether this actually took them offline (their last socket went).
export function detachSocket(room, playerId, socketId) {
  const m = room.members.get(playerId);
  if (!m) return false;
  m.sockets?.delete(socketId);
  m.socketDevice?.delete(socketId);
  const wasConnected = m.connected;
  m.connected = (m.sockets?.size ?? 0) > 0;
  const left = wasConnected && !m.connected;
  if (left) pushLog(room, { type: 'offline', playerId, name: m.name });
  return left;
}

export function setConnected(room, playerId, connected) {
  const m = room.members.get(playerId);
  if (!m) return;
  m.connected = connected;
  if (!connected) { m.sockets?.clear(); m.socketDevice?.clear(); }
}

// Reader removes a single player (staff can't be removed this way).
// What the room is doing, for the players' room lists: one short state per
// room, from memory (never the stored game files, which every player's page
// would otherwise read on each poll).
const LIVE_GAME_QUIET_MS = 10 * 60 * 1000;
export function noteLiveGame(room, { round, inProgress, currentQuestion }) {
  const label = String(round ?? '').slice(0, 40);
  const q = Number(currentQuestion) || 0;
  room.liveGame = {
    round: label,
    inProgress: inProgress === true,
    q,
    // The furthest question this round's game got to (the final save says 0).
    reached: Math.max(q, room.liveGame?.round === label ? Number(room.liveGame.reached) || 0 : 0),
    at: Date.now()
  };
  persistRooms(room);
}
// { state, round, q, of }: state is one of
//   'setup' (the moderator is setting up the teams), 'pickban', 'playing',
//   'overtime', 'idle' (no update for 10 minutes), 'finished', 'none'.
export function roomStatus(room, now = Date.now()) {
  const m = room.massinger;
  if (m && m.status === 'active') return { state: 'pickban', round: String(m.round ?? '') };
  const lobby = room.massingerLobby;
  if (lobby && now - lobby.at < MASSINGER_LOBBY_TTL && (!m || String(m.round ?? '') !== lobby.round)
      && String(room.liveGame?.round ?? '') !== lobby.round) {
    return { state: 'setup', round: lobby.round };
  }
  const g = room.liveGame;
  if (room.ended) return { state: 'finished', round: g?.round || '' };
  if (!g) return { state: 'none', round: '' };
  if (!g.inProgress) return { state: 'finished', round: g.round };
  const of = Number(room.regulation) || 0;
  if (now - g.at >= LIVE_GAME_QUIET_MS) return { state: 'idle', round: g.round, q: g.q, of };
  if (of && g.q > of) return { state: 'overtime', round: g.round, q: g.q, of };
  return { state: 'playing', round: g.round, q: g.q, of };
}

// A player who has gone on to another room and dropped out of this one has
// left it, unless this room's game is theirs and still going.
export function leftForAnotherRoom(room, member) {
  if (!member || member.role !== 'player' || member.connected) return false;
  const st = roomStatus(room).state;
  if (st === 'finished' || st === 'none') return true;
  const teams = new Set([...(playingTeamNames(room) || []), ...(room.massinger?.teams || [])].map(normTeam));
  const team = effectiveTeam(member);
  return !team || !teams.has(normTeam(team));
}

// A moderator adds someone who asked to join off the roster. `team` and
// `name` are the roster's spelling (index.js has already put the name on the
// tournament roster, or found it there). In the game being read, they are on
// its roster too and linked at once, so their first buzz is theirs.
export function approveJoin(room, playerId, team, name, by) {
  const m = room.members.get(playerId);
  if (!m || m.role !== 'pending') return { error: 'no_request' };
  m.role = 'player';
  m.name = String(name).slice(0, 40);
  m.knownAs = null;
  m.team = team;
  m.claim = { team, player: name };
  m.approvedBy = by || null;
  delete m.requestedAt;
  const tt = (room.tournamentTeams || []).find((t) => t.name === team);
  if (tt && !tt.players.includes(name)) tt.players.push(name);
  const rt = room.roster?.teams.find((t) => t.name === team);
  if (rt && !rt.players.includes(name)) rt.players.push(name);
  const playing = !!rt && room.rosterTeams.includes(team);
  if (playing) assignRosterPlayer(room, playerId, team, name);
  refreshWaiting(room);
  pushLog(room, { type: 'approve_join', playerId, name, team, by: by || null });
  persistRooms(room);
  return { ok: true, playing };
}

export function denyJoin(room, playerId, by) {
  const m = room.members.get(playerId);
  if (!m || m.role !== 'pending') return false;
  room.members.delete(playerId);
  pushLog(room, { type: 'deny_join', playerId, name: m.name, team: m.team || null, by: by || null });
  return true;
}

export function removePlayer(room, playerId) {
  const m = room.members.get(playerId);
  if (!m || m.role !== 'player') return false;
  room.members.delete(playerId);
  room.queue = room.queue.filter((q) => q.playerId !== playerId);
  syncPhase(room);
  pushLog(room, { type: 'remove_player', playerId, name: m.name });
  return true;
}

// Reader clears out players who joined before the cutoff — leftovers from an
// earlier game who never left. Returns the removed ids.
export function removeStalePlayers(room, minutes) {
  const mins = clampNum(minutes, 1, 24 * 60, 15);
  const cutoff = Date.now() - mins * 60000;
  const ids = [...room.members.values()]
    .filter((m) => m.role === 'player' && (m.joinedAt || 0) < cutoff)
    .map((m) => m.id);
  for (const id of ids) removePlayer(room, id);
  return ids;
}

// Reader clears every player out of the room. Returns the removed ids.
export function removeAllPlayers(room) {
  const ids = [...room.members.values()].filter((m) => m.role === 'player').map((m) => m.id);
  for (const id of ids) room.members.delete(id);
  room.queue = [];
  syncPhase(room);
  if (ids.length) pushLog(room, { type: 'remove_all_players', count: ids.length });
  return ids;
}

// --- roster: which real player is behind each buzzer ----------------------
// A reader loads a QBJ registration file (parsed to { name, teams } by
// server/qbjroster.js), picks the teams playing in this room, then attaches a
// roster player to each connected buzzer. From then on that player's name is
// what the buzz queue reports — including to the MODAQ buzz panel, which reads
// the same public state.

// A room may only have a handful of teams at the buzzers; the cap keeps the
// per-buzzer picker (and the state we broadcast) small.
const MAX_ACTIVE_TEAMS = 8;
// Except in a shootout, where every competitor is a one-player team: there a
// cap of 8 left everyone after the eighth unlinked — their buzzes still named
// them, but the panel showed them as not in MODAQ.
const activeTeamCap = (room) => (room.settings?.shootout ? Infinity : MAX_ACTIVE_TEAMS);

function normalizeRoster(roster) {
  const teams = (Array.isArray(roster?.teams) ? roster.teams : [])
    .map((t) => ({
      name: String(t?.name ?? '').slice(0, 100),
      players: (Array.isArray(t?.players) ? t.players : []).map((p) => String(p ?? '').slice(0, 60))
    }))
    .filter((t) => t.name && t.players.length);
  if (!teams.length) return null;
  return { name: String(roster?.name ?? '').slice(0, 80), teams };
}

const teamNames = (room) => (room.roster?.teams || []).map((t) => t.name);

// Drop any per-buzzer assignment the roster no longer backs (team removed from
// the room, roster replaced, player gone). Called after every roster change so
// a stale assignment can never keep announcing a name that isn't in play.
function pruneAssignments(room) {
  const active = new Map(
    (room.roster?.teams || [])
      .filter((t) => room.rosterTeams.includes(t.name))
      .map((t) => [t.name, new Set(t.players)])
  );
  for (const m of room.members.values()) {
    if (!m.rosterTeam) continue;
    if (!active.get(m.rosterTeam)?.has(m.rosterPlayer)) {
      // Kept, so a player whose game just ended is known to be on that team
      // (see refreshWaiting): they wait for their next game like anyone else.
      m.lastRosterTeam = m.rosterTeam;
      m.rosterTeam = null;
      m.rosterPlayer = null;
    }
  }
  refreshQueueNames(room);
}

// An already-resolved queue carries the name it was resolved under; relabel it
// so a buzz that is still waiting on the reader picks up a just-made assignment.
function refreshQueueNames(room) {
  for (const q of room.queue) q.name = displayName(room.members.get(q.playerId));
}

// Load (or replace) the room's roster. Small rosters — a normal two-team room —
// start with every team active so the reader can assign buzzers immediately;
// for a whole-tournament roster file they pick the teams playing here first.
export function setRoster(room, roster) {
  room.roster = normalizeRoster(roster);
  room.rosterTeams = room.roster && room.roster.teams.length <= activeTeamCap(room)
    ? teamNames(room)
    : [];
  pruneAssignments(room);
  pushLog(room, { type: 'set_roster', teams: room.roster?.teams.length || 0 });
  persistRooms(room);
  return room.roster;
}

export function clearRoster(room) {
  room.roster = null;
  room.rosterTeams = [];
  pruneAssignments(room);
  pushLog(room, { type: 'clear_roster' });
  persistRooms(room);
}

// Build the room's roster straight from the teams a moderator entered in
// MODAQ's New Game dialog, then link the buzzers to those players by name.
// This is what ties a buzz to a real MODAQ player in every mode: the reader no
// longer has to load a roster file for the names to line up.
export function setRosterFromGameTeams(room, teams) {
  const clean = [];
  for (const team of Array.isArray(teams) ? teams : []) {
    const name = String(team?.name ?? '').trim().slice(0, 100);
    const players = (Array.isArray(team?.players) ? team.players : [])
      .map((p) => String(p ?? '').trim().slice(0, 60))
      .filter(Boolean);
    if (name && players.length && !clean.some((t) => t.name === name)) {
      clean.push({ name, players });
    }
  }
  if (clean.length === 0) return { error: 'no_teams' };
  setRoster(room, { name: 'MODAQ game', teams: clean });
  setRosterTeams(room, clean.map((t) => t.name));
  // From here the room knows which teams are playing, so anyone on another
  // team is waiting for their own game (see waitingForNextGame).
  room.gameTeamsSet = true;
  const linked = autoLinkRosterPlayers(room);
  refreshWaiting(room);
  seatPlayers(room);
  return { ok: true, teams: clean.length, linked };
}

// --- waiting for the next game ----------------------------------------------
// In a tournament room players arrive for the NEXT game while this one is
// still being read. Someone positively on another team of the tournament (they
// picked it, typed it, or played for it in the last game) is "waiting": their
// buzzer is off and their screen says why, until a New Game brings their team
// in. Only a positive match counts — a player of THIS game who typed their
// team a little differently is never locked out.
// Letters of any script: with only a-z kept, every name written in Chinese
// came to '' and two players on a team were one seat. Accents don't count.
export const normTeam = (s) => {
  const v = String(s ?? '').normalize('NFKD').replace(/[\u{300}-\u{36f}]/gu, '').toLowerCase();
  return v.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim() || v.trim();
};

// The tournament's teams, as index.js last read them (see tournamentTeamsFor).
export function setTournamentTeams(room, teams) {
  room.tournamentTeams = Array.isArray(teams) ? teams : [];
}

// The teams in this room's game: while the moderator is setting the next
// game up, the two they've picked (the lobby); otherwise the game's roster.
export function playingTeamNames(room) {
  const lobby = room.massingerLobby?.teams;
  return Array.isArray(lobby) && lobby.length ? lobby : room.rosterTeams || [];
}

function playingTeamKeys(room) {
  return new Set(playingTeamNames(room).map(normTeam));
}

// Which tournament team this member says they are on, if it isn't one of the
// teams playing now. Recomputed on join and whenever the game's teams change.
function nextTeamOf(room, m) {
  if (m.role !== 'player' || m.rosterTeam) return null;
  const known = room.tournamentTeams || [];
  const playing = playingTeamKeys(room);
  for (const claim of [m.assignedTeam, m.team, m.lastRosterTeam]) {
    const key = normTeam(claim);
    if (!key) continue;
    const hit = known.find((t) => normTeam(t.name) === key);
    if (hit) return playing.has(key) ? null : hit.name;
  }
  return null;
}

export function refreshWaiting(room) {
  for (const m of room.members.values()) {
    m.nextTeam = nextTeamOf(room, m);
    // On the tournament roster, just not playing yet: not news for the director.
    if (m.nextTeam) m.offRoster = false;
  }
}

export function waitingForNextGame(room, m) {
  if (!m || m.role !== 'player' || !m.nextTeam || m.rosterTeam) return false;
  if (!room.tournamentCode || room.settings.shootout || !room.gameTeamsSet) return false;
  const playing = playingTeamKeys(room);
  return playing.size > 0 && !playing.has(normTeam(m.nextTeam));
}

// --- seats --------------------------------------------------------------------
// In a tournament room a player is a SEAT: one roster player on one team,
// however many browsers they have open. Devices share the seat's member, so a
// laptop and a phone are one buzzer, one name in the queue and one MODAQ
// player; a reconnect on another device is the same player coming back.
//
// And a seat's buzzer is on only when MODAQ's game has that player in its
// lineup (lineupFromGame reads it from every update of the game). Everyone
// else on a playing team is on the way in ('joining': the moderator page enters
// them, from the tossup they arrived on), sat out by the moderator ('out'), or
// not placed on a team yet ('unplaced'). Nobody can buzz and be missing from
// MODAQ.
const seatKey = (team, player) => `${normTeam(team)}\u0000${normTeam(player)}`;

// The member a browser plays as: its own, or the seat it shares.
export function deviceSeatId(room, deviceId) {
  const to = deviceId ? room.deviceSeat?.get(deviceId) : null;
  if (!to) return deviceId;
  if (room.members.get(to)?.role === 'player') return to;
  room.deviceSeat.delete(deviceId);
  return deviceId;
}

export function shareSeat(room, deviceId, memberId) {
  if (!deviceId || deviceId === memberId) return;
  (room.deviceSeat ||= new Map()).set(deviceId, memberId);
}

export function leaveSeat(room, deviceId) {
  room.deviceSeat?.delete(deviceId);
}

// Whoever already is this roster player here: linked to it, or having said so.
export function seatHolder(room, claim) {
  if (!claim?.team || !claim?.player) return null;
  const players = [...room.members.values()].filter((m) => m.role === 'player');
  return players.find((m) => m.rosterTeam === claim.team && m.rosterPlayer === claim.player)
    || players.find((m) => m.claim?.team === claim.team && m.claim?.player === claim.player)
    || null;
}

// --- one name, one person -----------------------------------------------------
// Two people must never be the same player: their buzzes and points would be
// one person's. Asking for a name someone else has here is refused, and a
// second device gets in as that player only when it is known to be theirs: the
// same account, or the player (on the first device) or the moderator said so.

// Which browsers have been vouched for as one person's. Kept with the
// tournament, so it holds in all its rooms, and after a restart.
const personHome = (room) => (room.tournamentCode && tournaments.get(room.tournamentCode)) || room;
export function samePerson(room, a, b) {
  if (!a || !b) return false;
  const same = personHome(room).sameDevices || {};
  return a === b || (Object.hasOwn(same, a) ? same[a] : a) === (Object.hasOwn(same, b) ? same[b] : b);
}
export function markSamePerson(room, a, b) {
  if (!a || !b || samePerson(room, a, b)) return;
  const home = personHome(room);
  const same = (home.sameDevices ||= {});
  const to = Object.hasOwn(same, a) ? same[a] : a, from = Object.hasOwn(same, b) ? same[b] : b;
  for (const id of Object.keys(same)) if (same[id] === from) same[id] = to;
  same[a] = same[b] = same[from] = to;
  if (home === room) persistRooms(room); else persistTournament(home);
}

// Who already has the name this browser wants, if it's anyone but itself:
// { holder, id, accountId }. `holder` is null when they aren't in the room but
// a shootout's board has points under the name that are theirs.
export function nameTaken(room, { deviceId, memberId, name, team, claim }) {
  const n = normTeam(claim?.player || name);
  if (!n || n === 'player') return null;   // "Player": no name given
  const others = [...room.members.values()].filter((m) => m.role === 'player' && m.id !== memberId);
  let holder = null;
  if (claim) {
    holder = others.find((m) => m.rosterTeam === claim.team && m.rosterPlayer === claim.player)
      || others.find((m) => m.claim?.team === claim.team && m.claim?.player === claim.player) || null;
  }
  if (!holder) {
    const t = normTeam(claim?.team || team);
    holder = others.find((m) => {
      if (!room.settings.shootout) {
        const theirs = normTeam(effectiveTeam(m));
        if (t && theirs && t !== theirs) return false;   // a namesake on another team
      }
      // A link guessed from a first name doesn't hold the full name against
      // the person whose name it is (see releaseGuess).
      return normTeam(m.name) === n || (!m.linkGuess && normTeam(displayName(m)) === n);
    }) || null;
  }
  if (holder) return { holder, id: holder.id, accountId: holder.accountId || null };
  const owner = room.settings.shootout && room.nameOwners && Object.hasOwn(room.nameOwners, n) ? room.nameOwners[n] : null;
  return owner && owner.id !== deviceId && owner.id !== memberId
    ? { holder: null, id: owner.id, accountId: owner.accountId || null } : null;
}

// "Matt" was taken for the roster's Matt Smith, and here is Matt Smith.
export function releaseGuess(room, name) {
  const n = normTeam(name);
  for (const m of room.members.values()) {
    if (!m.linkGuess || !n || normTeam(m.rosterPlayer) !== n || normTeam(m.name) === n) continue;
    m.rosterTeam = m.rosterPlayer = null;
    m.linkGuess = false;
  }
  refreshQueueNames(room);
}

// A shootout's points are kept by name, so the name stays with whoever took
// it, gone from the room or not (until the leaderboard is reset).
export function ownName(room, m) {
  if (!room.settings.shootout) return;
  const n = normTeam(displayName(m));
  if (!n || n === 'player') return;
  const owners = (room.nameOwners ||= {});
  const was = Object.hasOwn(owners, n) ? owners[n] : null;
  if (was?.id === m.id && was.accountId === (m.accountId || null)) return;
  // A name they had before is free again, unless points may be under it.
  if (!namesFixed(room)) for (const k of Object.keys(owners)) if (k !== n && owners[k].id === m.id) delete owners[k];
  owners[n] = { id: m.id, accountId: m.accountId || null };
  persistRooms(room);
}

// Points are being kept under the names people have: nobody changes theirs.
export const namesFixed = (room) => !!room.settings.shootout && (!!room.scoresheet
  || Object.keys(room.shootout?.banked || {}).length > 0
  || Object.keys(room.shootout?.byPacket || {}).length > 0);

// The two devices are one person's. (The page of the one asking joins again
// when told, and is let in as the player.) Returns who they are.
export function confirmSamePerson(room, m) {
  const wants = m?.role === 'pending' ? m.wants : null;
  if (!wants) return null;
  markSamePerson(room, wants.id, m.id);
  return { player: wants.name, team: wants.claim?.team || m.team || null, claim: wants.claim || null };
}

// A browser's own member, given up for the seat it now shares. A buzz it made
// goes with it to that seat (`heir`): it is the same person's.
export function dropMember(room, playerId, heir = null) {
  if (!room.members.delete(playerId)) return false;
  if (heir) {
    for (const b of room.cycle.collected) if (b.playerId === playerId) b.playerId = heir;
    const mine = room.queue.find((q) => q.playerId === playerId);
    if (mine && !room.queue.some((q) => q.playerId === heir)) {
      mine.playerId = heir;
      mine.name = displayName(room.members.get(heir));
    }
  }
  room.queue = room.queue.filter((q) => q.playerId !== playerId);
  syncPhase(room);
  return true;
}

// Whether this room holds its buzzers to MODAQ's lineup: a tournament game
// that is being read (not while the next one is being set up, when players
// try their buzzers, and not before MODAQ has said who is in it).
export function seatGateOn(room) {
  return !!room.tournamentCode && !room.settings.shootout && !room.correctionOf
    && room.gameTeamsSet === true && Array.isArray(room.lineupActive) && !settingUp(room);
}
// The next game is being set up: the lobby is open and MODAQ hasn't sent a
// game since it opened. (A lobby left open in a closed tab doesn't count once
// a game is being read again.)
const settingUp = (room) => !!room.massingerLobby && !((room.lineupAt || 0) > room.massingerLobby.at);

// A new game's roll call: who the moderator sat out. Everything the last game
// knew about who was in it is dropped.
export function startSeats(room, teams) {
  const out = [];
  for (const t of Array.isArray(teams) ? teams : []) {
    for (const p of Array.isArray(t?.sitOut) ? t.sitOut : []) out.push(seatKey(t?.name, p));
  }
  room.sitOut = out;
  room.lineupActive = null;
  room.modaqQuestion = 0;
  room.playerNote = null;
  room.playerIdentifier = null;
  for (const m of room.members.values()) { delete m.enterFrom; delete m.arrivedQ; }
  // Browsers whose shared player has left the room.
  for (const [device, id] of room.deviceSeat || []) if (!room.members.has(id)) room.deviceSeat.delete(device);
  persistRooms(room);
}

// MODAQ's game, on every update: the players in its latest lineup are the
// ones playing. Someone who was in it and no longer is was taken out by the
// moderator, and stays out until the moderator puts them back.
export function lineupFromGame(room, match) {
  // Only where the gate can apply: a shootout's lineup changes with every
  // arrival, and nothing reads it.
  if (!room.tournamentCode || room.settings.shootout || room.correctionOf) return;
  if (!match || !Array.isArray(match.match_teams)) {
    room.lineupActive = null;
    return;
  }
  const active = new Set();
  for (const mt of match.match_teams) {
    const team = mt?.team?.name;
    const lineups = (Array.isArray(mt?.lineups) ? mt.lineups : [])
      .slice().sort((a, b) => (Number(a?.first_question) || 1) - (Number(b?.first_question) || 1));
    const last = lineups[lineups.length - 1];
    const names = last
      ? (last.players || []).map((p) => p?.name)
      : (mt?.match_players || []).map((mp) => mp?.player?.name);
    for (const n of names) if (team && n) active.add(seatKey(team, n));
  }
  room.lineupAt = Date.now();
  const out = new Set(room.sitOut || []);
  for (const k of room.lineupActive || []) if (!active.has(k)) out.add(k);
  for (const k of active) out.delete(k);
  const next = [...active];
  const changed = JSON.stringify(next) !== JSON.stringify(room.lineupActive || null)
    || out.size !== (room.sitOut || []).length;
  room.sitOut = [...out];
  room.lineupActive = next;
  if (changed) persistRooms(room);
}

// The tossup someone arriving now comes in on: the one being read, or the
// next one once this one has been answered and its bonus is being read.
export function arrivalQuestion(room) {
  return Math.max(1, (room.modaqQuestion || 1) + (bonusTeam(room) ? 1 : 0));
}

// null where the gate doesn't apply (and for a player waiting for a later
// game, who has a state of their own).
export function seatState(room, m) {
  if (!m || m.role !== 'player' || !seatGateOn(room)) return null;
  if (waitingForNextGame(room, m)) return null;
  if (!m.rosterTeam || !m.rosterPlayer) return 'unplaced';
  const key = seatKey(m.rosterTeam, m.rosterPlayer);
  if (room.lineupActive.includes(key)) return 'playing';
  return (room.sitOut || []).includes(key) ? 'out' : 'joining';
}

// Every player's seat state, worked out once for a broadcast (null where the
// gate is off), stamping the tossup each player on the way in arrived on.
function seatStates(room) {
  if (!seatGateOn(room)) return null;
  const active = new Set(room.lineupActive), out = new Set(room.sitOut || []);
  const states = new Map();
  for (const m of room.members.values()) {
    if (m.role !== 'player' || waitingForNextGame(room, m)) continue;
    let s = 'unplaced';
    if (m.rosterTeam && m.rosterPlayer) {
      const key = seatKey(m.rosterTeam, m.rosterPlayer);
      s = active.has(key) ? 'playing' : out.has(key) ? 'out' : 'joining';
    }
    states.set(m.id, s);
    // (Arriving is connecting: someone on the roster who isn't here hasn't.)
    if (s === 'joining' && m.connected) {
      if (!m.enterFrom) m.enterFrom = m.arrivedQ || arrivalQuestion(room);
    } else if (m.enterFrom) {
      delete m.enterFrom;
      delete m.arrivedQ;
    }
  }
  return states;
}

// Every player on a playing team gets a seat in the game's roster: linked to
// their roster name, which is added to the game's team if MODAQ's teams didn't
// have it (a player added to the tournament after the game was set up, or a
// typed name in a tournament without a roster).
export function seatPlayers(room) {
  if (!room.tournamentCode || room.settings.shootout || !room.gameTeamsSet || !room.roster) return 0;
  let seated = 0;
  for (const m of room.members.values()) {
    if (m.role !== 'player' || m.rosterPlayer) continue;
    const teamName = normTeam(m.claim?.team || effectiveTeam(m));
    const t = teamName && room.roster.teams.find((x) => room.rosterTeams.includes(x.name) && normTeam(x.name) === teamName);
    if (!t) continue;
    const name = String(m.claim?.player || m.knownAs || m.name || '').trim().slice(0, 60);
    if (!name || name === 'Player') continue;
    let player = t.players.find((p) => normTeam(p) === normTeam(name));
    if (!player) { t.players.push(name); player = name; }
    const taken = [...room.members.values()].some((o) => o !== m && o.rosterTeam === t.name && o.rosterPlayer === player);
    if (!taken && assignRosterPlayer(room, m.id, t.name, player)) seated++;
  }
  if (seated) { refreshWaiting(room); persistRooms(room); }
  return seated;
}

// Attach every unassigned buzzer to the roster player whose name matches what
// that person typed on the join gate (case- and punctuation-insensitive, and
// also matching on first name when that's unambiguous and nothing says it's
// someone else: another surname, or another team). Names nobody matches
// are left for the moderator to assign by hand — a guess that pins the wrong
// name to a buzzer would be worse than leaving it blank.
export function autoLinkRosterPlayers(room) {
  if (!room.roster) return 0;
  const norm = normTeam;
  const taken = new Set();
  for (const m of room.members.values()) {
    if (m.rosterTeam && m.rosterPlayer) taken.add(`${m.rosterTeam}\u0000${m.rosterPlayer}`);
  }

  // Candidate pool: every player on a team playing in this room.
  const pool = [];
  for (const team of room.roster.teams) {
    if (!room.rosterTeams.includes(team.name)) continue;
    for (const player of team.players) {
      if (!taken.has(`${team.name}\u0000${player}`)) pool.push({ team: team.name, player });
    }
  }

  let linked = 0;
  // First, who they said they are (a roster pick, theirs or their account's):
  // that beats any guess from a name, so it goes before the guessing.
  for (const member of room.members.values()) {
    if (member.role !== 'player' || member.rosterPlayer || !member.claim) continue;
    const c = pool.find((x) => x.team === member.claim.team && x.player === member.claim.player);
    if (c && assignRosterPlayer(room, member.id, c.team, c.player)) {
      pool.splice(pool.indexOf(c), 1);
      linked++;
    }
  }
  // Whole names before guesses from a first name, whoever arrived first.
  for (const guessing of [false, true]) for (const member of room.members.values()) {
    // (Someone who picked themselves off the roster is that player or nobody
    // here: between rounds the room still has the last game's teams, and Darren
    // Kellis, early for the next game, was linked to its Darren Petrosino.)
    if (member.role !== 'player' || member.rosterPlayer || member.claim) continue;
    // The name the last game knew them by first (see nextGame), else their own.
    const typed = norm(member.knownAs || member.name);
    if (!typed) continue;
    const memberTeam = norm(member.team);
    // Prefer an exact full-name match, and prefer one on the team they typed.
    let matches = pool.filter((c) => norm(c.player) === typed);
    const guess = matches.length === 0;
    if (guess && !guessing) continue;
    if (guess) {
      const first = typed.split(' ')[0];
      const last = typed.split(' ').slice(1).pop() || '';
      matches = pool.filter((c) => {
        const [cFirst, ...rest] = norm(c.player).split(' ');
        const cLast = rest.pop() || '';
        // "Darren" or "Darren K" may be Darren Kellis; "Darren Petrosino" isn't.
        return cFirst === first && (!last || !cLast || cLast.startsWith(last) || last.startsWith(cLast));
      });
      // A tournament's teams are picked from its list, so another team is another person.
      if (room.tournamentCode && memberTeam) matches = matches.filter((c) => norm(c.team) === memberTeam);
    }
    if (matches.length > 1 && memberTeam) {
      const onTeam = matches.filter((c) => norm(c.team) === memberTeam);
      if (onTeam.length) matches = onTeam;
    }
    if (matches.length !== 1) continue;   // ambiguous: leave it to the moderator
    const match = matches[0];
    if (assignRosterPlayer(room, member.id, match.team, match.player)) {
      member.linkGuess = guess;
      pool.splice(pool.indexOf(match), 1);
      linked++;
    }
  }
  if (linked) persistRooms(room);
  return linked;
}

// The team a buzzer counts as being on, most-vouched-for first: the roster
// player they're linked to, then a team the moderator put them on, and only
// then whatever they typed on the join gate.
export const effectiveTeam = (member) =>
  member?.rosterTeam || member?.assignedTeam || member?.team || '';

// The moderator puts a connected buzzer on a team by hand — for a player whose
// name didn't match the roster, a sub, or anyone who typed the wrong thing.
// Passing an empty team clears it (back to whatever they typed).
export function setMemberTeam(room, playerId, team) {
  const member = room.members.get(playerId);
  if (!member || member.role !== 'player') return { error: 'no_member' };
  const name = String(team ?? '').trim().slice(0, 100);
  if (name === '') {
    member.assignedTeam = null;
    member.isCaptain = false;         // a captain has to be on a team
  } else {
    const norm = normTeam;
    // Compare against the team they COUNT as being on, not just a previous
    // assignment: confirming what they already were keeps them captain.
    if (norm(effectiveTeam(member)) !== norm(name)) member.isCaptain = false;
    member.assignedTeam = name;
    // The moderator's word beats a link to a player on another team.
    if (member.rosterTeam && norm(member.rosterTeam) !== norm(name)) {
      member.rosterTeam = member.rosterPlayer = null;
    }
  }
  refreshQueueNames(room);
  pushLog(room, { type: 'set_member_team', playerId, team: member.assignedTeam });
  persistRooms(room);
  return { ok: true };
}

// One captain per team: naming a new one stands the old one down.
export function setCaptain(room, playerId, isCaptain) {
  const member = room.members.get(playerId);
  if (!member || member.role !== 'player') return { error: 'no_member' };
  if (!isCaptain) {
    member.isCaptain = false;
    persistRooms(room);
    return { ok: true };
  }
  const norm = normTeam;
  const team = norm(effectiveTeam(member));
  if (team === '') return { error: 'no_team' };
  for (const other of room.members.values()) {
    if (other !== member && norm(effectiveTeam(other)) === team) other.isCaptain = false;
  }
  member.isCaptain = true;
  pushLog(room, { type: 'set_captain', playerId, team: effectiveTeam(member) });
  persistRooms(room);
  return { ok: true };
}

// Is there a captain for this team? (The pick/ban warns when there isn't.)
export function captainFor(room, teamName) {
  const norm = normTeam;
  const want = norm(teamName);
  for (const member of room.members.values()) {
    if (member.isCaptain && norm(effectiveTeam(member)) === want) return member;
  }
  return null;
}

// The teams actually playing in this room — the pool the per-buzzer picker
// offers. Unknown names are ignored, so a client can't invent teams.
export function setRosterTeams(room, names) {
  const known = new Set(teamNames(room));
  const picked = [];
  for (const n of Array.isArray(names) ? names : []) {
    const name = String(n ?? '');
    if (known.has(name) && !picked.includes(name)) picked.push(name);
    if (picked.length >= activeTeamCap(room)) break;
  }
  room.rosterTeams = picked;
  pruneAssignments(room);
  persistRooms(room);
  return room.rosterTeams;
}

// Attach a roster player to one buzzer (or clear it with a null player). The
// pairing is exclusive: handing a name to a second device takes it off the
// first, so two buzzers can never both claim to be the same player.
export function assignRosterPlayer(room, playerId, team, player) {
  const member = room.members.get(playerId);
  if (!member || member.role !== 'player') return false;
  if (!team || !player) {
    member.rosterTeam = null;
    member.rosterPlayer = null;
    refreshQueueNames(room);
    return true;
  }
  const t = (room.roster?.teams || []).find((x) => x.name === team);
  if (!t || !room.rosterTeams.includes(t.name) || !t.players.includes(player)) return false;
  for (const other of room.members.values()) {
    if (other !== member && other.rosterTeam === t.name && other.rosterPlayer === player) {
      other.rosterTeam = null;
      other.rosterPlayer = null;
    }
    // ...or go on being shown as them from their own pick.
    if (other !== member && other.claim?.team === t.name && other.claim?.player === player) other.claim = null;
  }
  member.rosterTeam = t.name;
  member.rosterPlayer = player;
  member.linkGuess = false;
  refreshQueueNames(room);
  pushLog(room, { type: 'assign_roster_player', playerId, team: t.name, player });
  return true;
}

// What everyone should be shown (and told) when this buzzer goes off: the
// roster player once assigned, otherwise whatever they typed on the join gate.
// (A roster player whose team isn't in this game yet has only the claim.)
export const displayName = (member) => member?.rosterPlayer || member?.claim?.player || member?.knownAs || member?.name || '?';

// A room as the stats pages name it: its friendly name and the people reading
// in it (connected ones first; if nobody is connected, whoever last was).
// For the watchdog's report: how much is going on.
export function activity() {
  let live = 0, members = 0;
  for (const room of rooms.values()) {
    const connected = [...room.members.values()].filter((m) => m.connected).length;
    if (connected) live++;
    members += connected;
  }
  return { rooms: rooms.size, roomsWithSomeoneIn: live, connectedMembers: members };
}

// The director renames a room (blank: no name, so its code shows).
export function setRoomName(room, name) {
  const next = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (next === (room.name || '')) return false;
  room.name = next;
  persistRooms(room);
  return true;
}

export function describeRoom(code) {
  const room = getRoom(code);
  if (!room) return null;
  const staff = [...room.members.values()].filter((m) => m.role === 'reader' || m.role === 'co-reader');
  const live = staff.filter((m) => m.connected);
  const readers = [...new Set((live.length ? live : staff).map((m) => m.name).filter(Boolean))];
  return { name: room.name || '', readers };
}

// --- buzz cycle state machine --------------------------------------------
// A room holds an ordered `queue` of who has buzzed.
//  - Default mode: the first wave of buzzes fills the queue, then phase locks
//    ('open' -> 'locked') so no one else can buzz until a staff reset.
//  - Queue mode: phase stays 'open' so buzzes keep accumulating; staff pop the
//    head ("next") or clear the whole queue, and players may withdraw.

// The one rule between the two: outside queue mode the buzzers are locked while
// a buzz is waiting on the moderator, and only then. Called wherever a buzz can
// leave the queue, and again before anyone reads the phase, so the players can
// never be told LOCKED in a room the moderator sees as clear.
export function syncPhase(room) {
  if (!room.queue.length) room.lastBuzzAt = null;
  room.phase = !room.settings.queueMode && room.queue.length ? 'locked' : 'open';
  return room.phase;
}

// Manual "reset the buzzer" / "clear queue": empty it and reopen buzzers.
//
// `by` and `judged` are recorded because this is the one action that destroys
// evidence: the queue it emptied is gone afterwards, and the difference between
// "the moderator scored that buzz" and "the moderator cleared it" exists
// nowhere else. Whoever it was and whoever they dropped goes in the log, which
// is what the activity log is read for (see activityLog).
export function resetBuzzer(room, { by = null, judged = false } = {}) {
  const dropped = room.queue.map((q) => q.name);
  // The queue itself, not just the names, so a clear made by mistake can be
  // undone (see restoreCleared) — and the question it was on, because putting
  // a buzz back is only right while that question is still being read.
  const droppedQueue = room.queue.map((q) => ({ ...q }));
  const question = room.scoresheet?.current ?? null;
  room.cycleNo += 1;
  room.cycle = freshCycle(room.cycleNo);
  room.queue = [];
  room.lastBuzzAt = null;
  room.phase = 'open';
  pushLog(room, {
    type: 'reset_buzzer', id: nextLogId(), cycleNo: room.cycleNo, by, judged, dropped, droppedQueue, question
  });
  persistRooms(room);
}

// Names one clear, so an Undo pressed on a list that has since moved on can't
// undo a different one. Random rather than counted: the log outlives restarts.
const nextLogId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// The clear that can still be undone, if there is one: the latest clear, only
// if it dropped somebody, hasn't been undone already, and the room is still on
// the question it was made on. Anything older has been overtaken — later
// buzzes were ruled on against the queue as it stood after it.
function restorableClear(room) {
  for (let i = (room.log?.length || 0) - 1; i >= 0; i--) {
    const e = room.log[i];
    if (e.type !== 'reset_buzzer' && e.type !== 'accidental') continue;
    if (e.restored || !e.droppedQueue?.length) return null;
    if ((room.scoresheet?.current ?? null) !== (e.question ?? null)) return null;
    return e;
  }
  return null;
}

/**
 * Undo a clear: the buzzes it dropped go back in the queue, in the order they
 * were pressed — ahead of anybody who buzzed after the clear, since they
 * buzzed first. For the moderator who hit Accidental buzz or Clear queue on
 * the wrong buzz, or whose MODAQ ruling cleared a queue it shouldn't have.
 *
 * Players who have since left the room don't come back. A buzz the clear had
 * marked accidental is unmarked: the room has just said it wasn't.
 */
export function restoreCleared(room, id, { by = null } = {}) {
  const e = restorableClear(room);
  if (!e || (id != null && e.id !== id)) return { error: 'not_restorable' };
  const queued = new Set(room.queue.map((q) => q.playerId));
  const back = e.droppedQueue.filter((q) => !queued.has(q.playerId) && room.members.has(q.playerId));
  if (!back.length) return { error: 'nobody_to_restore' };

  room.queue = [...back, ...room.queue].sort((a, b) => a.t - b.t);
  const head = room.queue[0].t;
  for (const q of room.queue) q.marginMs = Math.round(q.t - head);
  if (!room.settings.queueMode) room.phase = 'locked';
  if (room.lastBuzzAt == null) room.lastBuzzAt = Date.now();

  // One buzz taken back (accidentalBuzz) didn't end the cycle; a clear did.
  const cycleWas = e.type === 'accidental' ? e.cycleNo : e.cycleNo - 1;
  // Typed answers belong to the cycle the clear ended. If nobody has opened a
  // window since, the old one comes back with them — what they had typed, and
  // what was already said — rather than leaving them to start again.
  if (room.answers?.cycleNo === cycleWas) room.answers.cycleNo = room.cycleNo;
  if (e.said?.length && answers.state(room)) {
    room.answers.spoken = [...room.answers.spoken, ...e.said].sort((a, b) => a.at - b.at);
  }

  const ids = new Set(back.map((q) => q.playerId));
  for (const b of room.buzzLog || []) {
    if (b.cycleNo === cycleWas && ids.has(b.playerId)) delete b.accidental;
  }
  e.restored = true;
  pushLog(room, { type: 'restore_buzzes', by, restored: back.map((q) => q.name), clearId: e.id });
  persistRooms(room);
  return { ok: true, restored: back.length };
}

// Queue mode: drop the current head so the next buzzer is "on the buzz".
export function nextBuzz(room, { by = null } = {}) {
  const done = room.queue[0]?.name || null;
  room.queue.shift();
  if (!room.queue.length) room.lastBuzzAt = null;
  if (!room.settings.queueMode) room.phase = room.queue.length ? 'locked' : 'open';
  pushLog(room, {
    type: 'next_buzz', by, done,
    head: room.queue[0]?.playerId || null, headName: room.queue[0]?.name || null
  });
}

// Queue mode: a player removes themselves (only if the room allows it).
// A player takes their buzz back. In a room with locked answers this also says
// whether it was free (see answers.withdrawal): a reaction buzz withdrawn
// before anything was said costs nothing, and neither does one whose committed
// answer has already been given by somebody else. The server does not apply a
// penalty — what a neg is worth is MODAQ's business — it reports which kind of
// withdrawal the moderator just saw.
/**
 * `byPlayer` is the player taking their own buzz back. The head of the queue
 * cannot: they have the floor. The room has stopped for them, the moderator is
 * listening to them, and at that point letting go of the buzz is a ruling — an
 * accidental buzz, or the reader moving on — not something the player decides
 * on their own while everyone waits. Free withdrawals are for the people
 * BEHIND the buzzer, who buzzed on reflex and have not been asked anything.
 *
 * The moderator can still take it off them (Accidental buzz / Next buzzer /
 * the buzz menu's Withdrew), which is the same action with the authority it
 * needs.
 */
/**
 * A free withdrawal, and then a wait.
 *
 * In the rationed mode a withdrawal costs nothing, but not twice in a row: the
 * next few questions are yours to answer. It is a ration rather than a
 * penalty, so the rule is about WHEN the last free one was taken, counted in
 * questions the room has read — not in seconds, and not in buzzes, both of
 * which would turn on how fast the reader is going.
 */
export function withdrawFreeAgainAt(room, playerId) {
  const wait = Number(room.settings.withdrawCooldown) || 0;
  if (wait <= 0) return null;
  const used = room.withdrawUsed?.[playerId];
  return used == null ? null : used + wait;
}

function withdrawWaits(room) {
  const wait = Number(room.settings.withdrawCooldown) || 0;
  if (wait <= 0) return null;
  const question = Number(room.scoresheet?.current) || 0;
  const out = {};
  if (question <= 0) return out;
  for (const [playerId, used] of Object.entries(room.withdrawUsed || {})) {
    const left = Number(used) + wait - question;
    if (left > 0) out[playerId] = left;
  }
  return out;
}

export function withdraw(room, playerId, { byPlayer = false, by = null } = {}) {
  if (!room.settings.allowWithdraw) return { ok: false };
  if (byPlayer && room.queue[0]?.playerId === playerId) return { ok: false, reason: 'has_floor' };
  const before = room.queue.length;

  const wait = Number(room.settings.withdrawCooldown) || 0;
  const question = Number(room.scoresheet?.current) || 0;
  let verdict;
  if (room.settings.lockedAnswers) {
    verdict = answers.withdrawal(room, playerId);
  } else if (wait > 0) {
    const freeAgainAt = withdrawFreeAgainAt(room, playerId);
    const free = freeAgainAt == null || question <= 0 || question >= freeAgainAt;
    verdict = free
      ? { free: true, reason: 'rationed' }
      : { free: false, reason: 'too_soon', freeAgainAt, questionsLeft: Math.max(0, freeAgainAt - question) };
  } else {
    verdict = { free: true, reason: 'no_answers' };
  }

  room.queue = room.queue.filter((q) => q.playerId !== playerId);
  if (room.queue.length === before) return { ok: false };
  syncPhase(room);

  // Only a FREE one starts the wait; one they were charged for doesn't buy
  // them another ration.
  if (wait > 0 && verdict.free && question > 0) {
    if (!room.withdrawUsed) room.withdrawUsed = {};
    room.withdrawUsed[playerId] = question;
  }
  pushLog(room, {
    type: 'withdraw', playerId, name: memberName(room, playerId),
    free: verdict.free, reason: verdict.reason, byPlayer, by
  });
  return { ok: true, ...verdict, freeAgainAt: withdrawFreeAgainAt(room, playerId) };
}

// Record an incoming buzz intent. Returns { accepted, reason, firstOfWindow }.
// `clampedTime` is the server-time the buzz is CREDITED at (see index.js for
// how it is computed and clamped). Ordering later uses this value.
// Every buzz ATTEMPT — including ones that lost to the lock or arrived after
// the window — goes into the room's full buzz log, stamped with the MODAQ
// question being read. Exported later for buzz-point tracking, so a player who
// buzzed second still shows up even without queue mode.
const FULL_BUZZ_CAP = 5000;
function logBuzzAttempt(room, member, { clampedTime, arrival, accepted, reason }) {
  if (!room.buzzLog) room.buzzLog = [];
  // One line per player per buzz (a cycle runs from one buzzer reset to the
  // next). Pressing again after losing the race, or while waiting in the
  // queue, adds nothing: the first press is the one that says when they knew.
  if (room.buzzLogged?.cycleNo !== room.cycleNo) room.buzzLogged = { cycleNo: room.cycleNo, ids: new Set() };
  if (!accepted && room.buzzLogged.ids.has(member.id)) return;
  room.buzzLogged.ids.add(member.id);
  room.buzzLog.push({
    at: arrival,
    t: clampedTime,
    cycleNo: room.cycleNo,
    playerId: member.id,
    name: displayName(member),
    team: effectiveTeam(member) || null,
    modaqPlayer: member.rosterPlayer || null,
    round: roundNow(room),
    question: room.scoresheet?.current ?? null,
    accepted,
    reason: reason || null
  });
  if (room.buzzLog.length > FULL_BUZZ_CAP) room.buzzLog.splice(0, room.buzzLog.length - FULL_BUZZ_CAP);
  // Bumped on every change to the log (runtime only), so a copy of it knows
  // when it is out of date (see flushBuzzPoints).
  room.buzzLogRev = (room.buzzLogRev || 0) + 1;
}

export function recordBuzz(room, { playerId, clampedTime, arrival }) {
  const member = room.members.get(playerId);
  if (!member || member.role !== 'player') return { accepted: false, reason: 'not_player' };
  // Every attempt below is logged, whatever became of it. A buzz that lost to
  // the lock is the one that matters most for buzz points — it's a player who
  // knew the answer and was beaten to it, and it exists nowhere else: MODAQ
  // only ever hears about the buzz that got the floor.
  const rejected = (reason) => {
    logBuzzAttempt(room, member, { clampedTime, arrival, accepted: false, reason });
    return { accepted: false, reason };
  };
  if (syncPhase(room) !== 'open') {
    // Locked to an earlier buzz: still worth remembering that they tried.
    logBuzzAttempt(room, member, { clampedTime, arrival, accepted: false, reason: 'locked' });
    return { accepted: false, reason: 'not_open' };
  }
  // Already waiting in the queue, or out of attempts for this cycle. Neither
  // reaches the floor, and both say something about how the room was buzzing.
  if (room.queue.some((q) => q.playerId === playerId)) return rejected('queued');

  const already = room.cycle.collected.filter((b) => b.playerId === playerId).length;
  if (already >= DEFAULTS.maxBuzzAttemptsPerCycle) return rejected('duplicate');

  const firstOfWindow = room.cycle.collected.length === 0;
  if (firstOfWindow) room.cycle.windowOpenedAt = arrival;
  room.cycle.collected.push({ playerId, clampedTime, arrival });
  logBuzzAttempt(room, member, { clampedTime, arrival, accepted: true });
  return { accepted: true, firstOfWindow };
}

// The buzz the room is currently held on was cleared. `judged` is true when
// the clear came from a MODAQ ruling (the moderator scored it) and false when
// the moderator simply cleared the buzzer — which is the room's way of saying
// the buzz was accidental: a knocked buzzer, a misfire, nobody answering.
//
// Marked on the buzz log rather than inferred later, because after the reset
// there is nothing left to tell the two apart. An accidental buzz is not a
// buzz point, and the ACF rules make it the one ruling that is never
// protestable (H.6), so it is worth knowing which ones they were.
export function markAccidentalBuzz(room, judged) {
  if (judged || !room.queue.length) return 0;
  const held = new Set(room.queue.map((q) => q.playerId));
  let marked = 0;
  // Only this cycle's accepted buzzes, and only the ones still unresolved.
  for (let i = room.buzzLog?.length ? room.buzzLog.length - 1 : 0; i >= 0; i--) {
    const b = room.buzzLog[i];
    if (b.cycleNo !== room.cycleNo) break;
    if (b.accepted && held.has(b.playerId) && !b.accidental) { b.accidental = true; marked++; }
  }
  if (marked) room.buzzLogRev = (room.buzzLogRev || 0) + 1;
  return marked;
}

/**
 * The moderator clears one buzz without scoring it: a knocked key, a misclick. It comes
 * out of the queue with nothing charged — no neg (it never reaches the game),
 * no withdrawal used up — and the player can buzz again on the same question.
 * Marked on the buzz log, like a bare clear, so it isn't counted as a buzz
 * point. `playerId` defaults to whoever buzzed in first.
 */
export function accidentalBuzz(room, playerId = null, { by = null } = {}) {
  const id = playerId || room.queue[0]?.playerId;
  const entry = id && room.queue.find((q) => q.playerId === id);
  if (!entry) return { error: 'not_queued' };
  for (let i = (room.buzzLog?.length || 0) - 1; i >= 0; i--) {
    const b = room.buzzLog[i];
    if (b.cycleNo !== room.cycleNo) break;
    if (b.accepted && b.playerId === id && !b.accidental) { b.accidental = true; room.buzzLogRev = (room.buzzLogRev || 0) + 1; break; }
  }
  room.queue = room.queue.filter((q) => q.playerId !== id);
  if (!room.queue.length) room.lastBuzzAt = null;
  if (!room.settings.queueMode) room.phase = room.queue.length ? 'locked' : 'open';
  // What they had answered goes with the buzz, off the moderator's screen.
  const window = answers.state(room);
  const said = window ? window.spoken.filter((s) => s.playerId === id) : [];
  if (said.length) window.spoken = window.spoken.filter((s) => s.playerId !== id);
  // Kept like a clear, so it can be undone the same way (see restoreCleared).
  pushLog(room, {
    type: 'accidental', id: nextLogId(), cycleNo: room.cycleNo, playerId: id, name: entry.name, by,
    droppedQueue: [{ ...entry }], said, question: room.scoresheet?.current ?? null
  });
  persistRooms(room);
  return { ok: true, playerId: id, name: entry.name };
}

// The room's buzz attempts with per-cycle ordering, ready to download.
export function fullBuzzExport(room) {
  const byCycle = new Map();
  for (const b of room.buzzLog || []) {
    if (!byCycle.has(b.cycleNo)) byCycle.set(b.cycleNo, []);
    byCycle.get(b.cycleNo).push(b);
  }
  const buzzes = [];
  for (const list of byCycle.values()) {
    const accepted = list.filter((b) => b.accepted).sort((a, b) => a.t - b.t);
    const first = accepted[0];
    for (const b of list) {
      const order = b.accepted ? accepted.indexOf(b) + 1 : null;
      buzzes.push({ ...b, order, msAfterFirst: first ? Math.max(0, Math.round(b.t - first.t)) : null });
    }
  }
  buzzes.sort((a, b) => a.at - b.at);
  return {
    format: 'klaxon-fullbuzz-1',
    room: room.code,
    name: room.name,
    exportedAt: Date.now(),
    buzzes
  };
}

// Close the reconcile window: rank this wave fairly and append to the queue.
// In default mode that also locks the room. Returns the full current queue.
export function resolveWindow(room) {
  const buzzes = [...room.cycle.collected].sort((a, b) => a.clampedTime - b.clampedTime);
  // How far behind the buzz that WON it — the one at the head of the queue —
  // not behind whoever happened to be first in this wave.
  //
  // A wave is the handful of presses inside one reconcile window. Someone who
  // buzzes four seconds later, after that wave is already resolved, opens a
  // wave of their own, and measuring them against it made them "+0ms": a
  // player who buzzed last read as having tied for first. The margin means one
  // thing on every row, so it is measured from one place: the head of the
  // queue, whose own margin is zero by definition.
  const head = room.queue.length ? room.queue[0].t : undefined;
  const base = head ?? (buzzes.length ? buzzes[0].clampedTime : 0);
  for (const b of buzzes) {
    if (room.queue.some((q) => q.playerId === b.playerId)) continue; // already queued
    if (!room.members.has(b.playerId)) continue;                     // left in the meantime
    room.queue.push({
      playerId: b.playerId,
      name: displayName(room.members.get(b.playerId)),
      // Kept so a later wave has something to measure itself against.
      t: b.clampedTime,
      marginMs: Math.round(b.clampedTime - base)
    });
  }
  room.cycle = freshCycle(room.cycleNo); // ready to collect the next wave
  persistRooms(room);                        // the full buzz log survives a restart
  // Stamped once per unresolved queue: the "is the buzzer stuck?" clock that
  // gates player alerts runs from the FIRST buzz still waiting on the reader.
  if (room.lastBuzzAt == null && room.queue.length) room.lastBuzzAt = Date.now();
  syncPhase(room);
  if (!room.queue.length) return room.queue;
  pushLog(room, { type: 'buzz', cycleNo: room.cycleNo, head: room.queue[0]?.playerId, size: room.queue.length });
  return room.queue;
}

// --- Swiss pairing: what has been published (see swiss.js, index.js) -------
// t.swiss = { published: { [round]: { pairings: [{ room, teams }], bye, at,
// notes } }, dropped: [team], seeds: [team] (the playoff bracket's) }. A
// published round's rows are also the schedule's rows for that round, which
// is what every room and page reads.
export function swissState(t) {
  if (!t.swiss || typeof t.swiss !== 'object') t.swiss = { published: {}, dropped: [], seeds: null };
  t.swiss.published ||= {};
  t.swiss.dropped ||= [];
  return t.swiss;
}
export function publishSwissRound(t, round, { pairings, bye = null, notes = [], seeds = null, playoff = null }) {
  const s = swissState(t);
  const r = String(round);
  s.published[r] = { pairings, bye, notes, at: Date.now() };
  if (seeds) s.seeds = seeds;
  if (playoff) s.playoff = playoff;
  t.schedule = [...(t.schedule || []).filter((row) => row.round !== r),
    ...pairings.map((p) => ({ round: r, room: p.room, teams: [...p.teams] }))];
  persistTournament(t);
  return s.published[r];
}
export function withdrawSwissRound(t, round) {
  const s = swissState(t);
  const r = String(round);
  delete s.published[r];
  t.schedule = (t.schedule || []).filter((row) => row.round !== r);
  if (!Object.keys(s.published).some((k) => Number(k) > (t.format?.swissRounds || 0))) { s.seeds = null; s.playoff = null; }
  persistTournament(t);
}
export function setSwissDropped(t, teams) {
  swissState(t).dropped = [...new Set((Array.isArray(teams) ? teams : []).map((x) => String(x).slice(0, 100)))];
  persistTournament(t);
  return t.swiss.dropped;
}

// --- read-only game data access (GET /api/rooms/:code/game?key=) ----------
// A tournament's director, or the moderator of a room outside a tournament,
// can hand out a key that reads the game and nothing else: for a stream
// overlay, a stats page, a script. `questions`: 'live' shows each question as
// it is read; 'after' holds the text back until the room has moved past it.
export const API_QUESTION_MODES = ['live', 'after'];
const apiKey = () => 'kx_' + crypto.randomBytes(18).toString('base64url');
// owner: a tournament or a room. action: enable | rotate | disable | set.
// A tournament can also hand out room-only keys (roomKeys: { ROOM: key }):
// each reads that one room and nothing else, for that room's own stream.
// They share the tournament key's question mode; turning the API off ends
// them too, and a new tournament key leaves them as they are.
export function setApiAccess(owner, { action, questions, room } = {}) {
  const mode = API_QUESTION_MODES.includes(questions) ? questions : null;
  if (action === 'disable') owner.api = null;
  else if (action === 'enable' || action === 'rotate') {
    owner.api = { key: apiKey(), questions: mode || owner.api?.questions || 'after', createdAt: Date.now(),
      roomKeys: action === 'rotate' ? owner.api?.roomKeys || {} : {} };
  } else if (action === 'room_key' || action === 'room_key_remove') {
    if (!owner.api) return { error: 'not_enabled' };
    if (!owner.roomCodes || !owner.roomCodes.has(String(room || '').toUpperCase())) return { error: 'bad_room' };
    const rc = String(room).toUpperCase();
    owner.api.roomKeys ||= {};
    if (action === 'room_key') owner.api.roomKeys[rc] = apiKey();
    else delete owner.api.roomKeys[rc];
  } else if (action === 'set') {
    if (!owner.api) return { error: 'not_enabled' };
    if (mode) owner.api.questions = mode;
  } else if (action !== 'get') return { error: 'bad_action' };
  if (owner.roomCodes) persistTournament(owner); else persistRooms(owner, true);
  return { ok: true, api: apiAccessView(owner) };
}
export const apiAccessView = (owner) => (owner.api
  ? { enabled: true, key: owner.api.key, questions: owner.api.questions, createdAt: owner.api.createdAt,
      roomKeys: { ...(owner.api.roomKeys || {}) } }
  : { enabled: false });

// The scoresheet's working state (public/js/scoresheet-model.js), kept for
// whoever opens the sheet next. Staff only; never sent to players (the game
// they see comes from the QBJ the sheet sends, like MODAQ's). null clears it.
export const SHEET_MAX_BYTES = 200_000;
export function setSheet(room, sheet) {
  if (sheet == null) room.sheet = null;
  else {
    if (typeof sheet !== 'object' || Array.isArray(sheet)) return { error: 'bad_sheet' };
    if (JSON.stringify(sheet).length > SHEET_MAX_BYTES) return { error: 'too_big' };
    room.sheet = { ...sheet, savedAt: Date.now() };
  }
  persistRooms(room);
  return { ok: true };
}

// Live-update room options (staff only; validated in index.js).
export function setOptions(room, opts = {}) {
  if (typeof opts.queueMode === 'boolean') room.settings.queueMode = opts.queueMode;
  if (typeof opts.allowWithdraw === 'boolean') room.settings.allowWithdraw = opts.allowWithdraw;
  if (opts.withdrawCooldown != null) room.settings.withdrawCooldown = clampNum(opts.withdrawCooldown, 0, 40, 0);
  if (typeof opts.autoClear === 'boolean') room.settings.autoClear = opts.autoClear;
  if (typeof opts.requireTeam === 'boolean') room.settings.requireTeam = opts.requireTeam && !room.settings.shootout;
  if (typeof opts.playerAlerts === 'boolean') room.settings.playerAlerts = opts.playerAlerts;
  if (typeof opts.modaqMode === 'boolean') room.settings.modaqMode = opts.modaqMode;
  if (typeof opts.modaqLite === 'boolean') room.settings.modaqLite = opts.modaqLite;
  if (typeof opts.scoreSheet === 'boolean') room.settings.scoreSheet = opts.scoreSheet;
  if (typeof opts.typedAnswers === 'boolean') room.settings.typedAnswers = opts.typedAnswers;
  if (typeof opts.lockedAnswers === 'boolean') room.settings.lockedAnswers = opts.lockedAnswers;
  if (typeof opts.listed === 'boolean') room.settings.listed = opts.listed;
  if (typeof opts.shootoutCarry === 'boolean') room.settings.shootoutCarry = opts.shootoutCarry;
  if (typeof opts.shootoutAutoAdd === 'boolean') room.settings.shootoutAutoAdd = opts.shootoutAutoAdd;
  if (typeof opts.eveningTotals === 'boolean') room.settings.eveningTotals = opts.eveningTotals;
  if (typeof opts.playerNotes === 'boolean') room.settings.playerNotes = opts.playerNotes;
  if (typeof opts.playerIdentifiers === 'boolean') room.settings.playerIdentifiers = opts.playerIdentifiers;
  if (typeof opts.powerMargin === 'boolean') room.settings.powerMargin = opts.powerMargin;
  if (typeof opts.chat === 'boolean') room.settings.chat = opts.chat;
  if (typeof opts.shootout === 'boolean') {
    room.settings.shootout = opts.shootout;
    if (opts.shootout) room.settings.requireTeam = false;
  }
  if (opts.answerSeconds != null) room.settings.answerSeconds = clampNum(opts.answerSeconds, 1, 60, DEFAULTS.answerSeconds);
  if (opts.answerGraceSeconds != null) {
    room.settings.answerGraceSeconds = clampNum(opts.answerGraceSeconds, 0, 10, DEFAULTS.answerGraceSeconds);
  }
  // Leaving queue mode collapses any queue back to the standard locked state.
  syncPhase(room);
  pushLog(room, { type: 'set_options', settings: room.settings });
  persistRooms(room);
}

// --- "the buzzer isn't clear" alerts --------------------------------------
// A player whose buzz has sat unjudged can ping the moderator. Deliberately
// gated: only while a buzz is actually outstanding, only after the buzzer has
// been stuck for a while, and at most once per player per cooldown — so it
// can't be turned into a way to spam the reader mid-question.
export const STUCK_ALERT_DELAY_MS = 10000;
export const STUCK_ALERT_COOLDOWN_MS = 20000;

export function stuckAlertReady(room, now = Date.now()) {
  if (!room.settings.playerAlerts) return false;
  if (!room.queue.length || room.lastBuzzAt == null) return false;
  return now - room.lastBuzzAt >= STUCK_ALERT_DELAY_MS;
}

export function raiseStuckAlert(room, playerId) {
  const member = room.members.get(playerId);
  if (!member || member.role !== 'player') return { ok: false, reason: 'not_player' };
  if (!room.settings.playerAlerts) return { ok: false, reason: 'disabled' };
  const now = Date.now();
  if (!stuckAlertReady(room, now)) return { ok: false, reason: 'too_soon' };
  if (now - (member.lastAlertAt || 0) < STUCK_ALERT_COOLDOWN_MS) return { ok: false, reason: 'cooldown' };
  member.lastAlertAt = now;
  pushLog(room, { type: 'stuck_alert', playerId, name: member.name });
  return { ok: true, member };
}

// The room's activity log. Two hundred entries covered "what happened just
// now" and nothing else: by the end of an evening the clear you wanted to look
// at was long gone. It is a few hundred KB at worst, it is written to disk with
// the room, and it is the only record of a buzz that was cleared rather than
// scored — so it keeps the evening.
const LOG_CAP = 4000;

// The round the room is reading, as its game and its logs name it.
export const roundNow = (room) => room.modaqState?.round ?? room.sheet?.round ?? null;

function pushLog(room, entry) {
  if (!room.log) room.log = [];
  const round = roundNow(room);
  room.log.push({ ...(round != null ? { round } : {}), ...entry, at: Date.now() });
  if (room.log.length > LOG_CAP) room.log.splice(0, room.log.length - LOG_CAP);
}

// Serializable snapshot sent to clients. Never includes secret tokens.
// What the join gate needs before anyone has joined: the teams playing here
// and their players, so a player can pick themselves rather than type a name
// nobody can match. Only offered when the room asks players to join this way.
// Players pick themselves off the roster: when the room asks for it, and
// always in a tournament room (see rosterRequired in index.js), where a buzz
// has to belong to a player the tournament knows.
export function rosterJoinOn(room) {
  if (room.settings.shootout) return false;
  return room.settings.rosterJoin === true || (!!room.tournamentCode && !room.correctionOf);
}

export function joinRoster(room) {
  if (!rosterJoinOn(room)) return null;
  // Before the room's first game it has no roster of its own: offer the whole
  // tournament's, so an early player still picks their team and name instead
  // of typing them. index.js seats a pick like that on the team (it isn't
  // playing here yet), and the game's New Game links them to the roster.
  // While the moderator is setting up the next game, the teams they've picked
  // are the ones playing now (the room's roster is still the last game's).
  const lobbyTeams = room.massingerLobby?.teams?.length ? room.massingerLobby.teams : null;
  if (!room.roster || (lobbyTeams && !room.settings.shootout)) {
    const all = room.settings.shootout ? []
      : (room.tournamentTeams || []).length ? room.tournamentTeams
      : (room.roster?.teams || []);
    if (!all.length) return null;
    const here = new Set();
    for (const m of room.members.values()) {
      if (m.role !== 'player') continue;
      here.add(`${normTeam(m.team)}\u0000${normTeam(m.name)}`);
      if (m.rosterTeam && m.rosterPlayer) here.add(`${normTeam(m.rosterTeam)}\u0000${normTeam(m.rosterPlayer)}`);
    }
    const keys = lobbyTeams ? new Set(lobbyTeams.map(normTeam)) : null;
    const teams = all.map((t) => ({
      name: t.name,
      ...(keys && !keys.has(normTeam(t.name)) ? { later: true } : {}),
      players: t.players.map((name) => ({ name, taken: here.has(`${normTeam(t.name)}\u0000${normTeam(name)}`) }))
    }));
    return { teams: [...teams.filter((t) => !t.later), ...teams.filter((t) => t.later)] };
  }
  const active = room.rosterTeams.length ? room.rosterTeams : teamNames(room);
  const taken = new Set();
  for (const m of room.members.values()) {
    if (m.rosterTeam && m.rosterPlayer) taken.add(`${m.rosterTeam}\u0000${m.rosterPlayer}`);
  }
  const playing = room.roster.teams
    .filter((t) => active.includes(t.name))
    .map((t) => ({
      name: t.name,
      // Mark who is already on a buzzer so two people don't pick the same
      // player (the server would unseat the first one).
      players: t.players.map((name) => ({ name, taken: taken.has(`${t.name}\u0000${name}`) }))
    }));
  // Everyone else in the tournament, so a player here for the next game can
  // find their own team (and isn't reported as off the roster for it).
  const keys = new Set(playing.map((t) => normTeam(t.name)));
  const later = room.gameTeamsSet && !room.settings.shootout
    ? (room.tournamentTeams || []).filter((t) => !keys.has(normTeam(t.name)))
      .map((t) => ({ name: t.name, later: true, players: t.players.map((name) => ({ name, taken: false })) }))
    : [];
  return { teams: [...playing, ...later] };
}

// What the packet being read has scored so far. A sheet belonging to another
// packet contributes nothing: its score is filed under that packet instead.
function shootoutCurrentScores(room) {
  const session = room.shootoutSession;
  if (session && room.scoresheetPacket && room.scoresheetPacket !== session.current) {
    return {};
  }
  return shootout.currentScores(room.scoresheet);
}

// --- one answer per team per tossup -------------------------------------------
// In a team game a team gets one answer to a tossup: once one of its players
// has answered wrong, their teammates can't buzz on it again. MODAQ knows the
// game, so the room follows it: every update says which teams have a wrong
// buzz on the question being read (an undo there lifts the lock, the next
// question has none), and a wrong ruling locks the team at once, as it clears
// the buzzer, so nobody slips in during the moment before that update lands.
// Never in a shootout, where every player is a team of their own and the
// buzzer queue already says who has answered.
const teamKey = (name) => String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

export function teamLockoutFromGame(room, match, currentQuestion, hasBonuses = true) {
  const question = Math.floor(Number(currentQuestion)) || 0;
  room.modaqQuestion = question;
  room.modaqHasBonuses = !!match && hasBonuses;
  const teams = new Set();
  const q = Array.isArray(match?.match_questions)
    ? match.match_questions.find((x) => Number(x?.question_number) === question)
    : null;
  let got = null;
  for (const b of Array.isArray(q?.buzzes) ? q.buzzes : []) {
    if (Number(b?.result?.value) <= 0 && b?.team?.name) teams.add(teamKey(b.team.name));
    else if (Number(b?.result?.value) > 0 && b?.team?.name) got = label(b.team.name);
  }
  room.teamLockout = { question, teams: [...teams] };
  // A get on the question being read means its bonus is being read now, until
  // MODAQ moves to the next tossup.
  room.bonusControl = got && room.modaqHasBonuses ? { question, team: got } : null;
}

// The moderator just ruled the buzz at the head of the queue wrong.
export function lockTeamNow(room, playerId) {
  const team = teamKey(room.members.get(playerId)?.rosterTeam);
  if (!team || room.settings.shootout) return;
  const question = room.modaqQuestion || 0;
  if (room.teamLockout?.question !== question) room.teamLockout = { question, teams: [] };
  if (!room.teamLockout.teams.includes(team)) room.teamLockout.teams.push(team);
}

// --- the bonus --------------------------------------------------------------
// In a MODAQ team game with bonuses, a get hands the team its bonus, and the
// buzzer stays shut while it's read: a buzz then is never a tossup buzz. Set at
// once on the correct ruling (as it clears the buzzer, before MODAQ's update
// lands), and kept in step with MODAQ after that: an undo lifts it, the next
// tossup ends it.
export function bonusNow(room, playerId) {
  if (room.settings.shootout || !room.settings.modaqMode || !room.modaqHasBonuses) return;
  const m = room.members.get(playerId);
  const team = label(m?.rosterTeam || m?.team);
  if (team) room.bonusControl = { question: room.modaqQuestion || 0, team };
}

export function bonusTeam(room) {
  if (room.settings.shootout || !room.settings.modaqMode || !room.bonusControl) return null;
  if (room.bonusControl.question !== (room.modaqQuestion || 0)) return null;
  return room.bonusControl.team;
}

export function lockedTeams(room) {
  if (room.settings.shootout || !room.teamLockout) return [];
  if (room.teamLockout.question !== (room.modaqQuestion || 0)) return [];
  return room.teamLockout.teams;
}

export function teamLockedOut(room, member) {
  const team = teamKey(member?.rosterTeam);
  return !!team && lockedTeams(room).includes(team);
}

// Teams whose phones say they're in this room. gameday.js answers: it reads
// rooms from this file, so it can't be imported here.
let teamsHere = () => [];
export const setTeamsHereSource = (fn) => { teamsHere = fn; };
// What a festivus room is reading in the slot that's on (festivus.roomNow,
// set by index.js; null in any other room).
let festivusNow = () => null;
export const setFestivusSource = (fn) => { festivusNow = fn; };

export function publicState(room) {
  const seats = seatStates(room);
  // A festivus room: what's on in it now, and — when that is an audio or
  // visual packet — the grid's scores, which are the room's whole game.
  const fv = room.tournamentCode ? festivusNow(room) : null;
  const gridOn = fv?.now && fv.now.kind !== 'text';
  return {
    code: room.code,
    name: room.name,
    tournamentCode: room.tournamentCode,
    phase: syncPhase(room),
    cycleNo: room.cycleNo,
    gameNumber: room.gameNumber || 1,
    settings: room.settings,
    // Server time of the buzz the room is waiting on (null when clear) — the
    // player's "buzzer isn't clear" button counts down from it.
    lastBuzzAt: room.lastBuzzAt ?? null,
    // Teams that have already answered this tossup wrong (lower-cased names;
    // see teamLockedOut). Not a secret: the room heard the answer.
    lockedTeams: lockedTeams(room),
    // The team whose bonus is being read (see bonusTeam), or null.
    bonusTeam: bonusTeam(room),
    // MASSINGER pick/ban board (null outside the pick/ban phase). Fully
    // public: players watch the same board the moderator drives.
    massinger: room.massinger || null,
    // The moderator is setting up the teams for a MASSINGER round (before the
    // board exists): { round, at } or null. Players are told to wait for it.
    // (A finished board from an earlier round doesn't hide the next one's.)
    massingerLobby: room.massingerLobby && Date.now() - room.massingerLobby.at < MASSINGER_LOBBY_TTL
      && (!room.massinger || String(room.massinger.round ?? '') !== room.massingerLobby.round) ? room.massingerLobby : null,
    // Live scoresheet of the MODAQ game (null when there's no game, or the
    // tournament turned it off). Built by buildPlayerScoresheet(): only what the
    // players in the room have already heard.
    // (Not while a festivus room plays an audio or visual packet: the sheet
    // would be the last text packet's game.)
    scoresheet: playerScoresheetOn(room) && !gridOn ? room.scoresheet || null : null,
    // question -> how its correct buzz ranks against the other rooms' (or null).
    buzzRanks: buzzRanks(room),
    // Tonight's running totals, per player (see eveningSummary); null when off.
    evening: playerScoresheetOn(room) && !fv ? eveningSummary(room) : null,
    queue: room.queue,
    // When each player's next free withdrawal comes round, in the rationed
    // mode (see store.withdraw). Only people currently waiting are listed, and
    // a question number is not a secret — the room watched them withdraw.
    withdrawFreeAt: room.settings.withdrawCooldown > 0 ? { ...(room.withdrawUsed || {}) } : null,
    // The same, counted down: how many questions until each waiting player's
    // next free withdrawal (only players still waiting), worked out here so the
    // board, the moderator's standings and the player's own line all agree.
    withdrawWait: withdrawWaits(room),
    // A playtest room shows answer lines once a cycle is over and asks the
    // room what it thought (see playtest.js).
    playtest: playtestOn(room),
    // Which round it is reading: a player's feedback is kept round by round.
    round: roundNow(room) ?? room.liveGame?.round ?? null,
    // Why this room exists, when it exists to settle a protest.
    replay: room.replay || null,
    // A shootout's leaderboard across every packet of the session, and its
    // chat (see shootout.js). Null in a room that isn't one.
    // The host put this game on the home page, and/or called it over. Both are
    // the room's business, not a secret: the page says so on every screen.
    listed: room.settings.listed === true,
    ended: room.ended ? { at: room.ended.at, by: room.ended.by || null } : null,
    // A director's correction room: which tournament game it writes back to.
    correction: room.correctionOf
      ? { room: room.correctionOf.room, round: room.correctionOf.round, roomName: rooms.get(room.correctionOf.room)?.name || '' }
      : null,
    shootout: room.settings.shootout
      ? {
        // The game on screen counts as the current packet's only while it IS
        // that packet's: between moving to a packet and its first game update,
        // the sheet is still the packet just left — already filed under it.
        ...shootout.board(room, gridOn ? fv.now.scores || {} : shootoutCurrentScores(room), room.shootoutSession?.current ?? null,
          // Everyone in the room, so a late joiner is on the board at once.
          [...room.members.values()].filter((m) => m.role === 'player').map((m) => displayName(m)),
          { thisPacketOnly: !!fv }),
        // What's being played and what the host wants the room to know.
        session: shootout.publicSession(room.shootoutSession)
      }
      : null,
    // Players can flag questions for errata (null when the tournament hasn't
    // turned it on): see playerErrataInfo.
    errata: playerErrataOn(room) ? playerErrataInfo(room) : null,
    // Whether the room shows notes to players, and the one to show now.
    playerNotes: playerNotesOn(room),
    playerNote: livePlayerNote(room),
    // The same for what the tossup asks for ("This poet").
    playerIdentifiers: playerIdentifiersOn(room),
    playerIdentifier: livePlayerIdentifier(room),
    teamsHere: teamsHere(room),
    festivus: fv ? { ...fv, now: fv.now ? { ...fv.now, scores: undefined } : null } : null,
    // The tail of it: the whole log would ride in every broadcast, and a buzz
    // causes one. The moderator's export reads the rest (see chatTranscript).
    chat: chatOn(room) ? shootout.messages(room) : [],
    chatOn: chatOn(room),
    // The typed-answer window, when the room uses one (answers.js). Nobody's
    // committed answer is in here — a page knows its own because it typed it.
    answers: (room.settings.typedAnswers || room.settings.lockedAnswers)
      ? answers.publicWindow(room) : null,
    // Protests the teams lodged, as the whole room may see them (protests.js).
    // Which side a given viewer is on is worked out on their own page from the
    // team they're on — it isn't fanned out per socket.
    protests: protests.publicProtests(room),
    // Every team name (so the reader can pick who's playing here) but only the
    // active teams' player lists, which is all the per-buzzer picker needs and
    // keeps a whole-tournament roster out of every state broadcast.
    roster: room.roster && {
      name: room.roster.name,
      teamNames: teamNames(room),
      teams: room.roster.teams.filter((t) => room.rosterTeams.includes(t.name))
    },
    members: [...room.members.values()].map((m) => ({
      id: m.id, name: m.name, role: m.role, team: m.team, connected: m.connected, joinedAt: m.joinedAt,
      rosterTeam: m.rosterTeam || null, rosterPlayer: m.rosterPlayer || null,
      assignedTeam: m.assignedTeam || null, isCaptain: m.isCaptain === true,
      offRoster: m.offRoster === true,
      // Asked to join off the roster, waiting on a moderator (role 'pending').
      requestedAt: m.role === 'pending' ? m.requestedAt || m.joinedAt || null : undefined,
      // Says they are a player who is already here, on another device: `id` is
      // that player (who can confirm it, as the moderator can).
      sameAs: m.role === 'pending' && m.wants ? { id: m.wants.id, name: m.wants.name } : undefined,
      waiting: waitingForNextGame(room, m),
      // Where they stand in the game being read (see seatState), the tossup
      // someone on the way in arrived on, and how many browsers they're on.
      seat: seats?.get(m.id) || null,
      enterFrom: m.enterFrom || m.arrivedQ || null,
      devices: deviceCount(m),
      nextTeam: m.nextTeam || null,
      // A team they asked to move to, from the next packet (see setOwnTeam).
      pendingTeam: m.pendingTeam || null,
      effectiveTeam: effectiveTeam(m) || null,
      displayName: displayName(m)
    }))
  };
}

// --- protests ----------------------------------------------------------------
// protests.js decides the rules; this settles WHO is asking. The team a person
// counts as being on is the vouched-for one (see effectiveTeam), never what
// they typed on the join gate — a protest is lodged by a team, so it has to be
// a team somebody stood behind.
export function protestActor(room, playerId) {
  const member = room.members.get(playerId);
  if (!member || member.role !== 'player') return null;
  return { id: member.id, name: displayName(member), team: effectiveTeam(member) || null };
}

// A shootout's roster IS the room: everyone connected is a competitor of their
// own, named for themselves. Rebuilt whenever the room changes, so someone
// arriving at question 9 is simply in the next game the moderator starts.
export function refreshShootoutRoster(room) {
  if (!room.settings.shootout) return false;
  const next = shootout.roster([...room.members.values()], displayName);
  const before = JSON.stringify(room.roster?.teams ?? null);
  // Same teams AND all of them playing. A room capped at 8 before shootouts
  // were exempt has the right teams but not all of them active.
  const allActive = (next?.teams.length ?? 0) === (room.rosterTeams?.length ?? 0);
  if (JSON.stringify(next?.teams ?? null) === before && allActive) return false;
  room.roster = next;
  room.rosterTeams = next ? next.teams.map((t) => t.name) : [];
  persistRooms(room);
  return true;
}

/**
 * A room to play out what an upheld protest left owing (ACF H.12.1, H.12.2).
 *
 * A fresh room rather than the original: the match it came from is finished
 * and exported, its moderator has gone home, and what has to happen now is a
 * couple of questions read to the same two teams — not a resumption of the
 * game. It carries the plan so the reader knows what they are reading and why,
 * and the teams' names so the buzzers are labelled without anyone typing.
 */
export function createReplayRoom({ tournamentCode, round, teams, gameplay, protest }) {
  const room = createRoom({
    name: `Protest replay — round ${round}`,
    tournamentCode,
    settings: { modaqMode: true, queueMode: false }
  });
  room.replay = {
    round: String(round ?? '').slice(0, 40),
    protest: {
      type: protest?.type ?? null,
      question: Number(protest?.question) || null,
      part: Number(protest?.part) || null,
      team: String(protest?.team ?? '').slice(0, 100)
    },
    // What has to be played, in the order it has to be played (see
    // resolution.js) — a replacement tossup before the bonus that may follow.
    gameplay: (Array.isArray(gameplay) ? gameplay : []).map((g) => ({
      kind: g.kind, forTeams: g.forTeams || [], rule: g.rule || null,
      why: String(g.why ?? '').slice(0, 400), conditional: g.conditional === true
    })),
    createdAt: Date.now()
  };
  // The two sides are known, so the room already has its roster: nobody
  // reassembling a match at the end of a long day should have to type them.
  const clean = (Array.isArray(teams) ? teams : []).map((t) => String(t ?? '').trim()).filter(Boolean);
  if (clean.length) {
    room.roster = { name: 'Protest replay', teams: clean.map((t) => ({ name: t, players: [] })) };
    room.rosterTeams = clean;
  }
  persistRooms(room);
  return room;
}

// The host's plan for the evening (see shootout.normalizeSession). The way a
// withdrawn buzz is handled is a room setting, so it's applied here too.
export function setShootoutSession(room, input) {
  if (!room.settings.shootout) return { error: 'disabled' };
  const session = shootout.normalizeSession(input, room.shootoutSession);
  room.shootoutSession = session;
  Object.assign(room.settings, shootout.withdrawSettings(session.withdraw, session.withdrawCooldown));
  // A buzz can only be withdrawn from a queue.
  if (room.settings.allowWithdraw) room.settings.queueMode = true;
  persistRooms(room, true);
  return { ok: true, session: shootout.publicSession(session) };
}

// Which of the session's packets is being read. Moving off a packet files what
// it finished with under its own id, so the leaderboard keeps it while the
// room reads something else — and so going back to it later replaces that
// entry instead of counting the packet twice.
export function setShootoutCurrent(room, packetId) {
  const session = room.shootoutSession;
  if (!room.settings.shootout || !session) return { error: 'no_session' };
  if (!session.packets.some((p) => p.id === packetId)) return { error: 'no_packet' };
  // File the score on screen under the packet it was scored on. Reading that
  // off the sheet itself, rather than assuming it is the packet the session
  // last named, is what makes going BACK safe: a packet the room has only
  // opened, and never played, has no score to file.
  const scored = room.scoresheetPacket;
  if (scored && scored !== packetId) {
    shootout.bankPacket(room, scored, shootout.currentScores(room.scoresheet));
  }
  session.current = packetId;
  persistRooms(room);
  return { ok: true };
}

// The moderator wipes the leaderboard and starts the evening again.
export function resetShootout(room) {
  shootout.reset(room);
  // The names of people who have gone are free again.
  for (const [n, o] of Object.entries(room.nameOwners || {})) if (!room.members.has(o.id)) delete room.nameOwners[n];
  persistRooms(room);
  return shootout.board(room, shootout.currentScores(room.scoresheet), room.shootoutSession?.current ?? null,
    [...room.members.values()].filter((m) => m.role === 'player').map((m) => displayName(m)));
}

// Does this room have a chat? Its own setting; a room from before there was
// one has it exactly when it is a shootout.
export function chatOn(room) {
  return typeof room.settings.chat === 'boolean' ? room.settings.chat : room.settings.shootout === true;
}

export function chatSay(room, actor, text) {
  // Everyone who could be addressed: players by the name they are known by,
  // and staff, so the room can get the reader's attention.
  const people = [...room.members.values()].map((m) => ({ id: m.id, name: displayName(m) }));
  // "@moderator" reaches every member of staff: a player who wants the
  // reader's attention shouldn't have to know what name they joined under.
  for (const m of room.members.values()) {
    if (m.role === 'reader' || m.role === 'co-reader') people.push({ id: m.id, name: 'moderator' });
  }
  const res = shootout.say(room, actor, text, people);
  if (res.ok) persistRooms(room);
  return res;
}

/**
 * Has the room moved on to a question it has never been on before?
 *
 * The chat gets a line between questions so a conversation can be read back
 * against the game, but only for real progress. A moderator correcting a score
 * three questions back, or stepping to a question and returning, is not the
 * room moving on — and a divider for every one of those is worse than none,
 * because then the dividers mean nothing.
 *
 * So: a high-water mark, per GAME. Going back is silent, coming forward
 * again is silent until the room passes where it had already got to.
 *
 * A game is a packet, when the shootout has a list of them — and otherwise
 * there is no packet id at all, so a mark kept only per packet carried over
 * from one game into the next: the second game was silent until it passed
 * the question the first had ended on, which is to say all of it. A game on
 * its first question with nothing scored is a new game, and starts over.
 */
export function cycleDivider(room, match = null) {
  if (!chatOn(room)) return null;
  const n = Number(room.scoresheet?.current);
  if (!Number.isFinite(n) || n < 1) return null;
  const packet = room.scoresheetPacket ?? null;
  const mark = room.chatCycleMark;
  const scored = (match?.match_questions ?? []).some((q) => (q?.buzzes?.length ?? 0) > 0);
  const freshGame = n === 1 && !scored;
  // A different packet or a new game starts its own count; the first question
  // of a game needs no divider, there is nothing above it to divide from.
  if (!mark || mark.packet !== packet || freshGame) {
    room.chatCycleMark = { packet, n };
    return null;
  }
  if (n <= mark.n) return null;
  room.chatCycleMark = { packet, n };
  return `Question ${n}`;
}

// The whole conversation, as something to read afterwards.
export const chatTranscript = (room) => shootout.transcript(room, {
  name: room.shootoutSession?.name, code: room.code
});

// --- the activity log ------------------------------------------------------
/**
 * Everything the room did, in one list, in the order it happened: every buzz
 * attempt (the ones that lost the race included), every clear and who did it,
 * withdrawals, players arriving and dropping out, options changed, and the
 * chat alongside it.
 *
 * This exists for the question "what happened to that buzz?". Each of those
 * records already lived somewhere — the buzz log, the room log, the chat — but
 * separately, none of them readable. Apart they answer nothing; interleaved
 * they answer it at a glance, which is why the export merges rather than dumps.
 *
 * Plain text on purpose: it gets read, pasted into a message, and sent to
 * whoever is arguing about the tossup.
 */
const CLOCK = { hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 };
const stampOf = (at) => {
  try {
    return new Date(at).toLocaleTimeString('en-US', CLOCK);
  } catch {
    // fractionalSecondDigits is recent; a runtime without it still gets a log.
    return new Date(at).toLocaleTimeString('en-US');
  }
};

// Why a buzz didn't make it. The stored reasons are the server's words for it
// (see recordBuzz); these are the moderator's.
const BUZZ_REASONS = {
  locked: 'buzzer locked',
  queued: 'already queued',
  duplicate: 'out of tries',
  not_player: 'not a player',
  not_open: 'buzzer not open'
};

const OPTION_LABELS = {
  queueMode: 'buzzer queue', allowWithdraw: 'withdrawals', autoClear: 'auto-clear',
  typedAnswers: 'typed answers', lockedAnswers: 'committed answers',
  requireTeam: 'team required', playerAlerts: 'player alerts',
  playerNotes: 'notes to players', playerIdentifiers: 'what a tossup asks for', powerMargin: 'words in or out of power',
  modaqMode: 'MODAQ', modaqLite: 'MODAQ lite', shootout: 'shootout'
};

function optionSummary(settings = {}) {
  const on = [];
  for (const [key, label] of Object.entries(OPTION_LABELS)) {
    if (settings[key]) on.push(label);
  }
  const extra = [];
  if (settings.withdrawCooldown) extra.push(`withdraw cooldown ${settings.withdrawCooldown}`);
  if (settings.answerSeconds) extra.push(`${settings.answerSeconds}s to answer`);
  return (on.length ? on.join(', ') : 'nothing') + (extra.length ? ` \u00b7 ${extra.join(', ')}` : '');
}

// The room log's entries, one line each. Anything unrecognized still prints: a
// log that silently drops the event you were looking for is worse than one that
// prints it roughly.
function logLine(e, room) {
  const who = e.by ? `${e.by}` : 'A moderator';
  switch (e.type) {
    case 'reset_buzzer': {
      const dropped = (e.dropped || []).filter(Boolean);
      const what = e.judged === true
        ? 'cleared after scoring'
        : 'CLEARED without scoring (accidental buzz)';
      const lost = dropped.length ? `, dropped ${dropped.join(', ')}` : ', nobody on it';
      return ['CLEAR', `${who} ${what}${lost}`];
    }
    case 'accidental':
      return ['CLEAR', `${who} CLEARED ${e.name || e.playerId} without scoring (accidental buzz)`];
    case 'restore_buzzes':
      return ['UNDO', `${who} undid the clear (${(e.restored || []).join(', ')} back in)`];
    case 'next_buzz':
      return ['NEXT', `${who} moved past ${e.done || 'the buzz'}${e.headName ? `, now ${e.headName}` : ', queue empty'}`];
    case 'withdraw': {
      const by = e.byPlayer ? `${e.name || e.playerId} withdrew` : `${who} withdrew ${e.name || e.playerId}`;
      return ['WITHDRAW', `${by} (${e.free ? 'free' : 'not free'}: ${e.reason})`];
    }
    case 'buzz':
      return ['QUEUE', `buzz window resolved, ${e.size} waiting`];
    case 'join':
      return ['JOIN', `${e.name || e.playerId} joined as ${e.role || 'player'}`];
    case 'rejoin':
      return ['JOIN', `${e.name || e.playerId} reconnected`];
    case 'offline':
      return ['LEFT', `${e.name || e.playerId} went offline`];
    case 'remove_player':
      return ['PLAYERS', `${who} removed ${e.name || e.playerId}`];
    case 'remove_all_players':
      return ['PLAYERS', `${who} removed ${e.count} players`];
    case 'stuck_alert':
      return ['ALERT', `${e.name || e.playerId} says the buzzer is stuck`];
    case 'end_game':
      return ['END', `${who} ended the game`];
    case 'reopen_game':
      return ['END', `${who} reopened the game`];
    case 'set_options':
      return ['OPTIONS', `settings on: ${optionSummary(e.settings)}`];
    case 'set_roster':
      return ['ROSTER', `roster loaded (${e.teams} teams)`];
    case 'clear_roster':
      return ['ROSTER', 'roster cleared'];
    case 'set_member_team':
      return ['ROSTER', `${e.playerId} put on ${e.team || 'no team'}`];
    case 'set_captain':
      return ['ROSTER', `${e.playerId} made captain of ${e.team}`];
    case 'assign_roster_player':
      // In a shootout every player IS their own team, so this fires on every
      // join and says nothing: it would bury the events worth reading.
      if (room?.settings?.shootout) return null;
      return ['ROSTER', `${e.playerId} is ${e.player} (${e.team})`];
    default:
      return [String(e.type || 'event'), JSON.stringify({ ...e, type: undefined, at: undefined })];
  }
}

export function activityLog(room) {
  const rows = [];

  // Buzzes, with the margin measured the way the room measures it: behind the
  // buzz that won the question, not behind whoever this wave started with.
  const firstOf = new Map();
  for (const b of room.buzzLog || []) {
    if (!b.accepted) continue;
    const best = firstOf.get(b.cycleNo);
    if (best == null || b.t < best) firstOf.set(b.cycleNo, b.t);
  }
  for (const b of room.buzzLog || []) {
    const q = b.question ? ` [q${b.question}]` : '';
    if (b.accepted) {
      const base = firstOf.get(b.cycleNo);
      const ms = base == null ? 0 : Math.max(0, Math.round(b.t - base));
      const mark = b.accidental ? ', later cleared as accidental' : '';
      rows.push([b.at, 'BUZZ', `${b.name} buzzed${ms ? ` (+${ms}ms)` : ' (first)'}${mark}${q}`]);
    } else {
      rows.push([b.at, 'no buzz', `${b.name} did not get in (${BUZZ_REASONS[b.reason] || b.reason || 'turned away'})${q}`]);
    }
  }

  for (const e of room.log || []) {
    const line = logLine(e, room);
    if (line) rows.push([e.at, line[0], line[1]]);
  }

  for (const m of room.chat || []) {
    if (m.system === 'cycle') rows.push([m.at, '', `--- ${m.text} ---`]);
    else if (m.system === 'answer') rows.push([m.at, 'ANSWER', `${m.name}: ${m.text}`]);
    else rows.push([m.at, 'CHAT', `${m.name}${m.staff ? ' (moderator)' : ''}: ${String(m.text).split('\n').join(' / ')}`]);
  }

  rows.sort((a, b) => a[0] - b[0]);

  const when = (at) => new Date(at).toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
  });
  const head = [
    `Activity log \u00b7 ${room.shootoutSession?.name || room.name || 'Klaxon room'}`,
    `Room ${room.code} \u00b7 downloaded ${when(Date.now())}`,
    rows.length
      ? `${rows.length} events, ${when(rows[0][0])} to ${when(rows[rows.length - 1][0])}`
      : 'No activity yet.',
    '',
    'Times are the server\u2019s clock. +ms is how far behind the winning buzz.',
    'A CLEAR without scoring counts as an accidental buzz.',
    ''
  ];
  const body = rows.map(([at, kind, text]) =>
    `[${stampOf(at)}]  ${String(kind).padEnd(8)} ${text}`);
  return head.concat(body).join('\n') + '\n';
}

/**
 * The last few things that happened to the buzzer, newest first, for the
 * moderator's screen: who buzzed and how far behind, who pressed and didn't get
 * in, every clear (and whether it was scored first, and whom it dropped), next
 * buzzer, withdrawals, undos, stuck alerts. The activity log, cut down to what
 * a moderator needs mid-tossup — chiefly "did I just clear the wrong buzz?",
 * which is why the one clear that can still be undone says so.
 *
 * Staff only (it names who cleared what). Worded here, once, so the MODAQ
 * panel and the plain reader page say the same thing.
 */
const RECENT_LIMIT = 40;
const RECENT_MISS = {
  locked: 'too late',
  queued: 'already queued',
  duplicate: 'out of tries',
  not_open: 'buzzer not open'
};
export function recentActivity(room, limit = RECENT_LIMIT) {
  const items = [];
  const tail = (list) => (list || []).slice(-limit * 2);

  const buzzes = tail(room.buzzLog);
  // Margins against the buzz that won each question, as the activity log does.
  const firstOf = new Map();
  for (const b of room.buzzLog || []) {
    if (!b.accepted) continue;
    const best = firstOf.get(b.cycleNo);
    if (best == null || b.t < best) firstOf.set(b.cycleNo, b.t);
  }
  const pressed = new Set();
  for (const b of buzzes) {
    if (b.accepted) {
      const base = firstOf.get(b.cycleNo);
      const ms = base == null ? 0 : Math.max(0, Math.round(b.t - base));
      items.push({
        at: b.at, kind: 'buzz', question: b.question ?? null,
        text: `${b.name} buzzed${ms ? ` +${ms}ms` : ' first'}`,
        note: b.accidental ? 'cleared as accidental' : null
      });
    } else if (b.reason !== 'not_player') {
      // A locked buzzer gets hammered: one row per player per question says
      // they tried, without burying the clear the moderator is looking for.
      const key = `${b.cycleNo}:${b.playerId}`;
      if (pressed.has(key)) continue;
      pressed.add(key);
      items.push({
        at: b.at, kind: 'miss', question: b.question ?? null,
        text: `${b.name} pressed (${RECENT_MISS[b.reason] || 'did not get in'})`
      });
    }
  }

  const undo = restorableClear(room);
  for (const e of tail(room.log)) {
    const who = e.by || 'A moderator';
    const names = (list) => (list || []).filter(Boolean).join(', ');
    switch (e.type) {
      case 'reset_buzzer': {
        const dropped = names(e.dropped);
        if (!dropped && e.by === 'Auto-clear') break; // nothing happened
        const how = e.judged === true ? 'cleared after scoring' : 'cleared without scoring';
        items.push({
          at: e.at, kind: e.judged === true ? 'clear' : 'clear-accidental', question: e.question ?? null,
          text: `${who} ${how}${dropped ? `, dropped ${dropped}` : ', nobody on it'}`,
          note: e.restored ? 'undone' : null,
          undoId: undo && undo === e ? e.id : null
        });
        break;
      }
      // One buzz, the rest of the queue left as it was.
      case 'accidental':
        items.push({
          at: e.at, kind: 'clear-accidental', question: e.question ?? null,
          text: `${who} cleared ${e.name || e.playerId} without scoring`,
          note: e.restored ? 'undone' : null,
          undoId: undo && undo === e ? e.id : null
        });
        break;
      case 'restore_buzzes':
        items.push({ at: e.at, kind: 'restore', text: `${who} undid the clear (${names(e.restored)} back in)` });
        break;
      case 'next_buzz':
        items.push({
          at: e.at, kind: 'next',
          text: `${who} moved past ${e.done || 'the buzz'}${e.headName ? `, now ${e.headName}` : ''}`
        });
        break;
      case 'withdraw': {
        const name = e.name || e.playerId;
        items.push({
          at: e.at, kind: 'withdraw',
          text: e.byPlayer ? `${name} withdrew` : `${who} withdrew ${name}`,
          note: e.free === false ? 'not free' : null
        });
        break;
      }
      case 'stuck_alert':
        items.push({ at: e.at, kind: 'alert', text: `${e.name || e.playerId} says the buzzer is stuck` });
        break;
      case 'remove_player':
        items.push({ at: e.at, kind: 'room', text: `${who === 'A moderator' ? 'Removed' : `${who} removed`} ${e.name || e.playerId}` });
        break;
      case 'end_game':
        items.push({ at: e.at, kind: 'room', text: `${who} ended the game` });
        break;
      case 'reopen_game':
        items.push({ at: e.at, kind: 'room', text: `${who} reopened the game` });
        break;
      default:
        break;
    }
  }

  items.sort((a, b) => b.at - a.at);
  return items.slice(0, limit);
}

// An answer the room heard, written into the chat so everyone sees it — not
// only the players who happened to be in the buzz queue.
export function chatAnnounce(room, kind, payload) {
  if (!chatOn(room)) return { error: 'disabled' };
  const res = shootout.announce(room, kind, payload);
  if (res.ok) persistRooms(room);
  return res;
}

// What to call a buzzer in a moderator-facing list.
export const memberName = (room, playerId) => {
  const m = room.members.get(playerId);
  return m ? displayName(m) : null;
};

// The two teams playing here, for working out who a protest is against.
export function activeTeams(room) {
  if (room.rosterTeams?.length) return [...room.rosterTeams];
  const seen = [];
  for (const m of room.members.values()) {
    const t = effectiveTeam(m);
    if (m.role === 'player' && t && !seen.includes(t)) seen.push(t);
  }
  return seen;
}

// --- Player scoresheet -------------------------------------------------------
// The moderator's MODAQ game, as the players in the room may see it. This is a
// WHITELIST, not a copy: the raw QBJ match is never sent to players. It carries
// protest reasons and thrown-out notes in `notes`, the packet name, and buzz
// word positions — none of which belong on a player's screen — and, more to
// the point, whatever the reader has clicked on questions nobody has heard yet.
//
// So the sheet holds only: team + player names, and per question (a) which
// players buzzed and what it was worth, (b) the bonus parts' points, and (c)
// running totals — and ONLY up to the furthest question the room has reached
// (the events on the current one are what the room is hearing judged live,
// exactly as MODAQ's own Events panel shows them). Going back to an earlier
// question keeps the later results and the score: the room saw them happen.
// A reader who jumps ahead by mistake (the question chooser) hasn't taken the
// room there, so that retracts the moment they navigate back (see sheetReach).
function sheetReach(prev, match, current) {
  if (!prev) return current;
  const asked = (n) => (Array.isArray(match?.match_questions) ? match.match_questions : [])
    .some((q) => Number(q?.question_number) === n && (q.buzzes?.length ?? 0) > 0);
  const names = (list) => JSON.stringify(list);
  const same = names(prev.teams.map((t) => t.name))
    === names((match?.match_teams || []).slice(0, SCORESHEET_MAX_TEAMS).map((mt) => label(mt?.team?.name)));
  // Another game, or this one started over.
  if (!same || (current <= 1 && !(match?.match_questions || []).some((q) => q?.buzzes?.length))) return current;
  // (A sheet saved before this was kept has only where it was.)
  const reached = Number(prev.reach ?? prev.through) || 0;
  if (current <= reached) return reached;
  // Read on to, one question at a time; or, after a deliberate skip, read on
  // from a question that was played.
  if (current === reached + 1 || (current === prev.current + 1 && asked(prev.current))) return current;
  return reached;
}

// What a protest could move, as [{ team, lo, hi }] in points, if it is upheld.
// Follows resolution.js (ACF H.12.1): the team gets what its answer was worth
// and up to a full bonus, and what the other side scored on the question goes.
// MODAQ sends what the answer was worth where it was given (`value`) and what
// the bonus can pay (`bonusValue`); Klaxon's own scoresheet knows neither, so
// the value is anything this game has paid.
function protestSwing(p, row, teams, { values, bonusMax }) {
  const me = teams.findIndex((t) => t.name === label(p.team));
  if (me < 0) return [];
  const out = new Map();
  const add = (team, lo, hi) => {
    const was = out.get(team) || { lo: 0, hi: 0 };
    out.set(team, { lo: was.lo + lo, hi: was.hi + hi });
  };
  const controller = row.bonus?.team ?? -1;
  if (p.type === 'bonus') {
    const i = pts(p.part) - 1;
    const got = row.bonus?.parts?.[i] ?? 0;
    if (controller >= 0 && me !== controller) {
      if (got) add(controller, -got, -got);
    } else if (!got) {
      const value = pts(p.value) || 10;
      add(me, value, value);
    }
  } else {
    const undoBonus = () => {
      if (!row.bonus) return;
      if (row.bonus.total) add(controller, -row.bonus.total, -row.bonus.total);
      if (row.bonus.bounceback) add(1 - controller, -row.bonus.bounceback, -row.bonus.bounceback);
    };
    const own = row.buzzes.filter((b) => b.team === me).pop();
    const right = row.buzzes.find((b) => b.points > 0);
    if (own && own.points > 0) {
      // Their own answer, ruled right: what they got for it is at stake.
      add(me, -own.points, -own.points);
      undoBonus();
    } else {
      if (right) { add(right.team, -right.points, -right.points); undoBonus(); }
      // Without an answer of their own, they're protesting the other side's.
      if (own || !right) {
        const wrong = own ? own.points : 0;
        const lo = pts(p.value) || values[0], hi = pts(p.value) || values[values.length - 1];
        add(me, lo - wrong, hi - wrong + (p.bonusValue == null ? bonusMax : Math.max(0, pts(p.bonusValue))));
      }
    }
  }
  return [...out].filter(([, s]) => s.lo || s.hi).map(([team, s]) => ({ team, ...s }));
}

// How far behind the room a revealed question runs, unless the director says
// otherwise. See questionLag on the tournament.
const DEFAULT_QUESTION_LAG = 2;

const SCORESHEET_MAX_ROWS = 100;
const SCORESHEET_MAX_PLAYERS = 12;
// A match is nearly always two sides, but MODAQ now reads games with more —
// and a shootout is one per competitor, which is the whole point of it.
// A two-team match has two; a shootout has as many as turn up, and a Discord
// room of twenty-odd is the normal case rather than the extreme one. Sixteen
// silently dropped everyone after the sixteenth from the scoresheet AND from
// the leaderboard built out of it.
const SCORESHEET_MAX_TEAMS = 40;
const label = (v) => String(v ?? '').slice(0, 80);
const pts = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// --- Reveal gate -------------------------------------------------------------
// Two things on the players' scoresheet are safe AFTER a cycle and a disaster
// before it: the tossup's category, and — in a playtest — its answer line.
// Both are spoilers for a question nobody has heard, and readers do skip ahead
// in the packet (Next twice, the question chooser, a mis-click) to look at
// something later. So either is released only for a cycle the room has
// DEMONSTRABLY finished:
//
//   * never the furthest question the room has reached, nor any later one: the
//     ceiling is clamped to one before it every time the sheet is built;
//   * a cycle with a recorded buzz was played in front of the room, so
//     everything up to the last such cycle is released — this is what lets a
//     reconnecting or co-reading moderator pick up where the sheet left off;
//   * a dead tossup leaves no buzz behind, so it is released only when the
//     reader LEAVES it for the very next question after sitting on it for at
//     least CATEGORY_DWELL_MS. A jump forward isn't the next question, and a
//     fly-by isn't long enough, so neither releases anything.
//
// The gate lives on the room (`room.catGate`) and starts over with each game.
// It is runtime state, not persisted: after a restart it rebuilds itself from
// the buzzes on the record, which is the conservative half of the rule anyway.
const CATEGORY_DWELL_MS = 12000;
const CATEGORY_MAX = 240;          // packet tossups we'll keep categories for
const category = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
// An answer line is longer than a category and carries its own markup.
const answerLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
// A whole tossup, tags and all — MODAQ's own markup goes with it so the room
// reads the question as it was read to them.
const questionText = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 4000);

// `shown` is how far down the sheet goes (see setScoresheet): past `through`
// when the reader has gone back to an earlier question.
function revealCeiling(room, match, through, hasContent, shown = through, now = Date.now()) {
  if (!room) return 0;
  const key = JSON.stringify((Array.isArray(match?.match_teams) ? match.match_teams : [])
    .slice(0, SCORESHEET_MAX_TEAMS).map((mt) => label(mt?.team?.name)));
  let g = room.catGate;
  // A different game (or a game restarted at question 1) releases nothing yet.
  if (!g || typeof g !== 'object' || g.key !== key || shown <= 1) {
    g = room.catGate = { key, played: 0, question: 0, since: now };
  }
  if (g.question !== through) {
    // Credit the question just left only if the reader stepped forward by one
    // (so a jump into the rest of the packet credits nothing) and stayed long
    // enough to have actually read it.
    if (through === g.question + 1 && g.question >= 1 && now - g.since >= CATEGORY_DWELL_MS) {
      g.played = Math.max(g.played, g.question);
    }
    g.question = through;
    g.since = now;
  }
  // Cycles with a buzz on the record were heard by the room, full stop.
  for (const q of Array.isArray(match?.match_questions) ? match.match_questions : []) {
    const n = Number(q?.question_number);
    if (!Number.isFinite(n) || n < 1 || n >= shown) continue;
    if ((Array.isArray(q.buzzes) ? q.buzzes.length : 0) > 0) g.played = Math.max(g.played, n);
  }
  return hasContent ? Math.max(0, Math.min(g.played, shown - 1)) : 0;
}

export function buildPlayerScoresheet(match, currentQuestion, hasBonuses = true, protests = [], categories = [], ceiling = 0, answers = [], questionTexts = [], questionCeiling = 0, reach = 0, regulation = 0) {
  // Protests, whitelisted field by field. Everything here was said out loud in
  // the room (who protested, on what, the answer they gave) — the moderator's
  // free-text reasoning stays out.
  const protestsByCycle = new Map();
  for (const p of Array.isArray(protests) ? protests : []) {
    const cycle = Number(p?.cycle);
    if (!Number.isFinite(cycle) || cycle < 1) continue;
    if (!protestsByCycle.has(cycle)) protestsByCycle.set(cycle, []);
    if (protestsByCycle.get(cycle).length >= 8) continue;
    protestsByCycle.get(cycle).push({
      type: p.type === 'bonus' ? 'bonus' : 'tossup',
      team: label(p.team),
      question: pts(p.question) || null,
      part: p.part == null ? null : pts(p.part),
      position: p.position == null ? null : pts(p.position),
      givenAnswer: label(p.givenAnswer),
      raw: p
    });
  }
  if (!match || typeof match !== 'object' || !Array.isArray(match.match_teams)) return null;
  const teams = match.match_teams.slice(0, SCORESHEET_MAX_TEAMS).map((mt) => ({
    name: label(mt?.team?.name),
    players: (Array.isArray(mt?.match_players) ? mt.match_players : [])
      .slice(0, SCORESHEET_MAX_PLAYERS)
      .map((mp) => label(mp?.player?.name))
      .filter(Boolean)
  }));
  if (teams.length < 2 || teams.some((t) => !t.name)) return null;
  const teamIndex = (name) => teams.findIndex((t) => t.name === label(name));

  const cur = Number(currentQuestion);
  const current = Number.isFinite(cur) && cur >= 1 ? Math.floor(cur) : 0;
  // The rows go as far as the room has been, wherever the reader is now.
  const through = Math.max(current, reach);
  // How many tossup rows the game has (MODAQ lists them all, later ones with
  // the score carried forward). Never fewer than the rows we send.
  const total = Math.max(through, Math.min(SCORESHEET_MAX_ROWS, Math.floor(Number(match.tossups_read)) || 0));

  const questions = Array.isArray(match.match_questions) ? match.match_questions : [];
  // One running total per side, however many there are.
  const totals = teams.map(() => 0);
  const rows = [];
  // What a right answer has been worth in this game, least first.
  const paid = [...new Set(questions.flatMap((q) => (q?.buzzes || []).map((b) => pts(b?.result?.value))))]
    .filter((v) => v > 0).sort((a, b) => a - b);
  for (const q of questions) {
    const n = Number(q?.question_number);
    if (!Number.isFinite(n) || n < 1 || n > through) continue;
    if (rows.length >= SCORESHEET_MAX_ROWS) break;
    const buzzes = [];
    for (const b of Array.isArray(q.buzzes) ? q.buzzes : []) {
      const ti = teamIndex(b?.team?.name);
      if (ti < 0) continue;
      const points = pts(b?.result?.value);
      buzzes.push({ team: ti, player: label(b?.player?.name), points });
      totals[ti] += points;
    }
    let bonus = null;
    // A game without bonuses (tossup-only packet or format) shows no bonus
    // lines at all — MODAQ still emits empty ones, so the reader's page says
    // which kind of game this is.
    if (hasBonuses && q.bonus && Array.isArray(q.bonus.parts)) {
      // The bonus goes to whoever answered the tossup; the other team gets any bouncebacks.
      const winner = buzzes.find((b) => b.points > 0);
      if (winner) {
        const parts = q.bonus.parts.map((p) => pts(p?.controlled_points));
        const bounce = q.bonus.parts.map((p) => pts(p?.bounceback_points));
        const got = parts.reduce((a, b) => a + b, 0);
        const bounced = bounce.reduce((a, b) => a + b, 0);
        totals[winner.team] += got;
        // A bounceback only means anything with two sides — with more, there
        // is no single "other team" to give it to, and formats that read that
        // way don't bounce bonuses anyway.
        const other = teams.length === 2 ? 1 - winner.team : -1;
        if (other >= 0) totals[other] += bounced;
        bonus = { team: winner.team, parts, total: got, bounceback: (other >= 0 && bounced) || 0 };
      }
    }
    // A thrown-out tossup is something the room witnessed; nothing about the
    // replacement itself is carried. (In the QBJ the replacement's number is
    // the row's tossup number, so the thrown-out one is the number before.)
    const replaced = q.replacement_tossup_question != null;
    const thrownOut = replaced ? Math.max(1, pts(q.tossup_question?.question_number) - 1) : null;
    // The category of the tossup actually read here (its packet position, which
    // a throw-out shifts) — only for cycles the gate has released.
    const packetIndex = pts(q.tossup_question?.question_number) - 1;
    const cat = n <= ceiling ? category(categories[packetIndex]) : '';
    // In a playtest the answer line follows the same gate: the room may read
    // what the answer was once it has finished the cycle, and not before.
    const answer = n <= ceiling ? answerLine(answers[packetIndex]) : '';
    // The question itself runs further behind than everything else: its own
    // ceiling is the reveal gate minus the tournament's lag.
    const text = n <= questionCeiling ? questionText(questionTexts[packetIndex]) : '';
    rows.push({
      n,
      buzzes,
      bonus,
      replaced,
      thrownOut,
      category: cat || null,
      answer: answer || null,
      question: text || null,
      protests: (protestsByCycle.get(n) || []).map(({ raw, ...p }) => ({
        ...p,
        swing: protestSwing(raw, { buzzes, bonus }, teams, {
          values: paid.length ? paid : [10],
          bonusMax: hasBonuses && !(regulation && n > regulation) ? 30 : 0
        })
      })),
      scores: [...totals]
    });
  }
  rows.sort((a, b) => a.n - b.n);
  // hasBonuses: the packet has bonuses and the format reads them, so a protest
  // has to say whether it is about the tossup or the bonus.
  return { teams, rows, through, reach: reach || current, current, total, hasBonuses: !!hasBonuses, scores: [...totals], at: Date.now() };
}

/**
 * Which question a player may protest.
 *
 * The client says which ROW of the scoresheet it means — a protest should name
 * the question out loud rather than meaning "whatever we're on", which is a
 * different question by the time the moderator reads it — and the server
 * checks the room actually got there. A number nobody has played is refused.
 *
 * The question being read counts only once something has happened on it. There
 * is nothing to protest about a tossup that hasn't been answered yet, and
 * before the first buzz of the game that is every question there is.
 */
export function protestableCycle(room, wanted) {
  const sheet = room.scoresheet;
  const current = Number(sheet?.current);
  if (!sheet || !Number.isFinite(current) || current < 1) return { error: 'no_question' };
  const n = wanted == null ? current : Math.floor(Number(wanted));
  if (!Number.isFinite(n) || n < 1 || n > Math.max(current, Number(sheet.through) || 0)) return { error: 'no_question' };
  const row = (sheet.rows || []).find((r) => r.n === n);
  const played = (row?.buzzes?.length ?? 0) > 0 || !!row?.bonus || !!row?.thrownOut;
  if (!played) return { error: 'not_started' };
  return { cycle: n };
}

// The reader's page pushes its game on every change; keep the players' view.
// Clearing (a null match) hides the sheet, e.g. when the reader leaves a game.
export function setScoresheet(room, match, currentQuestion, hasBonuses = true, protests = [], categories = [], answers = [], questions = [], packetId = null, values = null) {
  // Which packet the sheet belongs to. A shootout reads several, and the score
  // on screen has to be filed under the one it was scored on — not under
  // whichever the room has moved to since.
  if (match == null) {
    // The reader closed the game: file its score first, or the sheet goes and
    // the packet's points with it. (Only a game something happened in: opening
    // a packet again and closing it mustn't replace its score with nothing.)
    if (room.settings.shootout && room.shootoutSession && room.scoresheetPacket
      && (room.scoresheet?.rows || []).some((r) => r.buzzes?.length || r.bonus)) {
      shootout.bankPacket(room, room.scoresheetPacket, shootout.currentScores(room.scoresheet));
    }
    room.scoresheetPacket = packetId;
    room.scoresheet = null;
    room.catGate = null;
    persistRooms(room);
    return { ok: true };
  }
  const prevSheet = room.scoresheetPacket === packetId ? room.scoresheet : null;
  room.scoresheetPacket = packetId;
  // The reader's page sends the WHOLE packet's categories; the gate decides how
  // far down them the room may see, and only when the director asked for them.
  const cats = scoresheetCategoriesOn(room) && Array.isArray(categories)
    ? categories.slice(0, CATEGORY_MAX).map(category)
    : [];
  // Answer lines only in a playtest, and only ever behind the same gate.
  const answerLines = playtestOn(room) && Array.isArray(answers)
    ? answers.slice(0, CATEGORY_MAX).map(answerLine)
    : [];
  const cur = Number(currentQuestion);
  const through = Number.isFinite(cur) && cur >= 1 ? Math.floor(cur) : 0;
  const reach = sheetReach(prevSheet, match, through);
  // A shootout runs over several packets in one sitting, so a new game is a
  // new PACKET rather than the end of the session: bank what the last one
  // finished with before the scoresheet is replaced by an empty game. A room
  // with a session banks per packet instead, when the reader moves between
  // them (see setShootoutCurrent) — which survives going back to an earlier
  // packet, as guessing from an empty game cannot.
  if (room.settings.shootout && !room.shootoutSession) bankIfNewGame(room, match);
  const reveal = questionRevealFor(room);
  const texts = reveal && Array.isArray(questions) ? questions.slice(0, CATEGORY_MAX).map(questionText) : [];
  const ceiling = revealCeiling(room, match, through,
    cats.length > 0 || answerLines.length > 0 || texts.length > 0, Math.max(through, reach));
  // The question text sits further back than the rest: the gate says the room
  // has finished the cycle, and the lag keeps it that many questions behind
  // besides.
  const questionCeiling = texts.length ? Math.max(0, ceiling - reveal.lag) : 0;
  room.scoresheet = buildPlayerScoresheet(match, currentQuestion, hasBonuses, protests, cats, ceiling,
    answerLines, texts, questionCeiling, reach, Number(room.regulation) || 0);
  // What the game's tossups are worth, so the page can tell a power from a
  // superpower.
  const worth = (Array.isArray(values) ? values : []).map(Number).filter(Number.isInteger).slice(0, 8);
  if (room.scoresheet && worth.some((v) => v > 0)) room.scoresheet.values = worth;
  // How many tossups the game has: the reader sends one category entry per
  // tossup, whether or not players see categories. A count only, nothing more.
  // Regulation when the packet is longer: the rest are overtime questions (a
  // MASSINGER game keeps its banned tossups at the end for a tie), so "of 26"
  // would be wrong for every game that doesn't tie.
  if (room.scoresheet && Array.isArray(categories) && categories.length) {
    const reg = Number(room.regulation) || Infinity;
    room.scoresheet.packetTotal = Math.min(categories.length, CATEGORY_MAX, reg);
  }
  // The moderator page clears the live sheet just before it moves the room on,
  // so the evening's totals take the game from the last sheet it had.
  if (room.scoresheet) room.eveningSheet = room.scoresheet;
  persistRooms(room);
  return { ok: true };
}

// Did the room just start a different game? A game with no events at all,
// where the one on screen had some, is the next packet going in — the same
// test the moderator page uses to decide it is no longer editing the old game.
function bankIfNewGame(room, match) {
  const events = (Array.isArray(match?.match_questions) ? match.match_questions : [])
    .reduce((n, q) => n + (Array.isArray(q.buzzes) ? q.buzzes.length : 0), 0);
  const had = (room.scoresheet?.rows || []).some((r) => r.buzzes?.length || r.bonus);
  if (events === 0 && had) {
    shootout.bank(room, shootout.currentScores(room.scoresheet));
    const s = shootout.state(room);
    s.packets = (s.packets || 0) + 1;
  }
}

function clampNum(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

// --- MASSINGER pick/ban ----------------------------------------------------
// Server-authoritative pick/ban of subcategories before a game (see the
// MASSINGER format): the two teams alternate protecting and banning one
// subcategory at a time until `target` tossups remain. The MODERATOR is the
// only writer — players watch the board via publicState. A subcategory with
// two questions loses ONE per ban (the later one in packet order) and the
// other stays bannable later; a protected subcategory can't be banned at all.
//
// State is plain JSON so it broadcasts as-is and persists per room+round
// (index.js writes it through artifacts.saveMassinger on every change).

const massingerRemaining = (m) =>
  m.subcats.reduce((sum, sc) => sum + (sc.indexes.length - sc.banned), 0);

// (Re)arm the per-turn clock. timerSec 0 disables the timer. A pause (see
// MASSINGER_SAME_TEAM_PAUSE_MS) holds the next pick back for a moment; the
// clock starts after it, so the team still gets its full time.
function massingerArm(m, now = Date.now(), pauseMs = 0) {
  m.pauseUntil = pauseMs > 0 ? now + pauseMs : null;
  m.turnStartedAt = now + pauseMs;
  m.deadline = m.timerSec > 0 ? now + pauseMs + m.timerSec * 1000 : null;
}

// When a team picks twice in a row (a ban, then its protect), players can't
// make the second pick for this long. A teammate's late or doubled click
// would otherwise land on the next pick: the Ban button they aimed at has
// just become a Protect button in the same place.
export const MASSINGER_SAME_TEAM_PAUSE_MS = 2500;

// Each team gets this many bans and this many protects.
export const MASSINGER_MAX_PER_TEAM = 3;

// The order of picks, by team index (0 = picks first) and kind: the first team
// bans; then each team in turn bans and protects; the last ban ends it (a
// protect after it would change nothing). With 3 bans each:
//   0 ban | 1 ban, 1 protect | 0 ban, 0 protect | 1 ban, 1 protect |
//   0 ban, 0 protect | 1 ban
// so each team makes 3 bans and 2 protects.
export function massingerSchedule(per = MASSINGER_MAX_PER_TEAM) {
  const steps = [{ team: 0, type: 'ban' }];
  for (let i = 0; i < 2 * per - 1; i++) {
    const team = i % 2 === 0 ? 1 : 0;
    steps.push({ team, type: 'ban' }, { team, type: 'protect' });
  }
  steps.pop();   // the protect after the last ban
  return steps;
}

// The pick that's due now (null when the schedule is used up). Boards saved
// before the schedule existed have none: any team, either kind.
const massingerStep = (m) => (Array.isArray(m.schedule) ? m.schedule[m.actions.length] ?? null : undefined);

const massingerUsed = (m, team, type) => m.actions.filter((a) => a.team === team && a.type === type).length;
// How many of `type` the team has left (Infinity on a board without limits).
function massingerLeft(m, team, type) {
  const limit = m.limits?.[type];
  return Number.isFinite(limit) ? Math.max(0, limit - massingerUsed(m, team, type)) : Infinity;
}
// A protect covers ONE question of its subcategory: a subcategory with two
// questions and a protect still has one the other team can ban.
const massingerBanRoom = (sc) => sc.indexes.length - sc.banned - (sc.protectedBy != null ? 1 : 0);
const massingerBannable = (m) => m.subcats.filter((sc) => massingerBanRoom(sc) > 0);
const massingerProtectable = (m) => m.subcats.filter((sc) => sc.protectedBy == null && sc.banned < sc.indexes.length);

// Whose turn it is follows the schedule.
function massingerSyncTurn(m) {
  const step = massingerStep(m);
  if (step) m.turn = step.team;
}

// Done when the bans are over: the target is reached, nothing is left to ban,
// or the schedule has no ban left in it (a protect after the last ban
// changes nothing, so it isn't asked for).
function massingerFinishIfDone(m) {
  const step = massingerStep(m);
  const bansAhead = Array.isArray(m.schedule)
    && m.schedule.slice(m.actions.length).some((s) => s.type === 'ban');
  if (step === null || massingerBannable(m).length === 0 || massingerRemaining(m) <= m.target
    || (step !== undefined && !bansAhead)) {
    m.status = 'done';
    m.deadline = null;
    m.pauseUntil = null;
  }
}

export function massingerStart(room, { round, subcats, teams, timerSec, target, control, randomFirst } = {}) {
  const random = control === 'random';
  // Coin flip for who picks first, done here so no client decides it.
  const flip = !random && randomFirst === true && Math.random() < 0.5;
  if (flip && Array.isArray(teams)) teams = [teams[1], teams[0]];
  const labels = new Set();
  const clean = [];
  for (const sc of Array.isArray(subcats) ? subcats : []) {
    const label = String(sc?.label || '').trim().slice(0, 80);
    const indexes = (Array.isArray(sc?.indexes) ? sc.indexes : [])
      .map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < 500);
    if (!label || labels.has(label) || indexes.length === 0) continue;
    labels.add(label);
    clean.push({ label, indexes, protectedBy: null, banned: 0 });
  }
  if (clean.length === 0) return { error: 'no_subcats' };
  const total = clean.reduce((sum, sc) => sum + sc.indexes.length, 0);
  const m = {
    round: String(round ?? '').slice(0, 60),
    status: 'active',
    teams: [0, 1].map((i) => String(teams?.[i] ?? '').trim().slice(0, 100) || `Team ${'AB'[i]}`),
    turn: 0,
    timerSec: clampNum(timerSec, 0, 300, 30),
    target: clampNum(target, 1, total, 20),
    control: MASSINGER_CONTROLS.includes(control) ? control : 'captain',
    limits: { ban: MASSINGER_MAX_PER_TEAM, protect: MASSINGER_MAX_PER_TEAM - 1 },
    schedule: massingerSchedule(MASSINGER_MAX_PER_TEAM),
    coinFlip: !random && randomFirst === true,
    subcats: clean,
    actions: []
  };
  if (random) massingerDrawRandom(m);
  else {
    massingerArm(m);
    massingerFinishIfDone(m);
  }
  room.massinger = m;
  return { ok: true };
}

// Random bans: as many bans as a played pick/ban makes (3 a team), drawn at
// random from what's bannable, stopping early at the target. No team made
// them (team null) and nothing is protected. The board is finished at once.
function massingerDrawRandom(m) {
  m.schedule = null;
  m.limits = null;
  m.turn = null;
  const bans = 2 * MASSINGER_MAX_PER_TEAM;
  const now = Date.now();
  for (let i = 0; i < bans && massingerRemaining(m) > m.target; i++) {
    const pool = massingerBannable(m);
    if (pool.length === 0) break;
    const sc = pool[Math.floor(Math.random() * pool.length)];
    sc.banned += 1;
    m.actions.push({ type: 'ban', label: sc.label, team: null, at: now, by: 'random' });
  }
  m.status = 'done';
  m.deadline = null;
  m.pauseUntil = null;
  m.turnStartedAt = null;
}

// A random-bans board is the draw: nobody picks, undoes or edits it (the
// moderator redraws by restarting it).
const massingerRandom = (m) => m?.control === 'random';

// Load a previously persisted board (moderator reload / server restart).
export function massingerRestore(room, saved) {
  if (!saved || !Array.isArray(saved.subcats)) return { error: 'bad_state' };
  if (!MASSINGER_CONTROLS.includes(saved.control)) saved.control = 'captain';
  room.massinger = saved;
  // Never resume into a live countdown from the distant past.
  if (saved.status === 'active') massingerArm(saved);
  return { ok: true };
}

// `step` is how many picks the picker's screen had seen; a pick made on a
// screen that's behind is refused rather than applied to a pick it wasn't
// meant for. `player` picks also wait out the same-team pause (the moderator
// and the timer don't).
export function massingerPick(room, { type, label, by, step: seen, player } = {}) {
  const m = room.massinger;
  if (massingerRandom(m)) return { error: 'random_bans' };
  if (!m || m.status !== 'active') return { error: 'not_active' };
  if (Number.isInteger(seen) && seen !== m.actions.length) return { error: 'stale' };
  if (player === true && m.pauseUntil && Date.now() < m.pauseUntil) return { error: 'wait' };
  const sc = m.subcats.find((x) => x.label === label);
  if (!sc) return { error: 'no_subcat' };
  if (type !== 'protect' && type !== 'ban') return { error: 'bad_type' };
  if (sc.banned >= sc.indexes.length) return { error: 'exhausted' };
  if (type === 'protect' && sc.protectedBy != null) return { error: 'protected' };
  if (type === 'ban' && massingerBanRoom(sc) <= 0) return { error: 'protected' };
  const step = massingerStep(m);
  if (step) {
    m.turn = step.team;
    if (type !== step.type) return { error: step.type === 'ban' ? 'ban_now' : 'protect_now' };
  } else if (massingerLeft(m, m.turn, type) <= 0) {
    return { error: type === 'ban' ? 'no_bans_left' : 'no_protects_left' };
  }
  if (type === 'protect') sc.protectedBy = m.turn;
  else sc.banned += 1;
  const team = m.turn;
  m.actions.push({ type, label, team, at: Date.now(), by: by || 'moderator' });
  if (step) massingerSyncTurn(m);
  else m.turn = 1 - m.turn;
  const again = step && massingerStep(m)?.team === team;
  massingerArm(m, Date.now(), again ? MASSINGER_SAME_TEAM_PAUSE_MS : 0);
  massingerFinishIfDone(m);
  return { ok: true };
}

// The moderator decides which team is picking; auto-alternation is only the default.
export function massingerSetTurn(room, team) {
  const m = room.massinger;
  if (massingerRandom(m)) return { error: 'random_bans' };
  if (!m || m.status !== 'active') return { error: 'not_active' };
  if (team !== 0 && team !== 1) return { error: 'bad_team' };
  if (massingerStep(m)) return { error: 'scheduled' };   // the order is fixed
  m.turn = team;
  massingerArm(m);
  return { ok: true };
}

export function massingerSetTeams(room, teams) {
  const m = room.massinger;
  if (!m) return { error: 'not_active' };
  m.teams = [0, 1].map((i) => String(teams?.[i] ?? '').trim().slice(0, 100) || m.teams[i]);
  return { ok: true };
}

// Moderator correction of a single row: drop its protect and/or its bans and
// forget the actions that produced them, without unwinding everything after.
export function massingerResetSubcat(room, label) {
  const m = room.massinger;
  if (!m) return { error: 'not_active' };
  if (massingerRandom(m)) return { error: 'random_bans' };
  const sc = m.subcats.find((x) => x.label === label);
  if (!sc) return { error: 'no_subcat' };
  if (sc.protectedBy == null && sc.banned === 0) return { error: 'nothing_to_reset' };
  sc.protectedBy = null;
  sc.banned = 0;
  // The pick due is schedule[actions.length], so the picks this frees go right
  // after the ones that stand: the team whose ban it was bans again, and nobody
  // gains or loses one.
  if (Array.isArray(m.schedule)) {
    const stands = (_, i) => m.actions[i]?.label !== label;
    const made = m.schedule.slice(0, m.actions.length);
    m.schedule = [...made.filter(stands), ...made.filter((s, i) => !stands(s, i)), ...m.schedule.slice(m.actions.length)];
  }
  m.actions = m.actions.filter((a) => a.label !== label);
  // Reopening a row can put the count back above target, so re-decide status.
  m.status = 'active';
  massingerSyncTurn(m);
  massingerArm(m);
  massingerFinishIfDone(m);
  return { ok: true };
}

export function massingerUndo(room) {
  const m = room.massinger;
  if (!m) return { error: 'not_active' };
  if (massingerRandom(m)) return { error: 'random_bans' };
  const last = m.actions.pop();
  if (!last) return { error: 'nothing_to_undo' };
  const sc = m.subcats.find((x) => x.label === last.label);
  if (sc) {
    if (last.type === 'protect') sc.protectedBy = null;
    else sc.banned = Math.max(0, sc.banned - 1);
  }
  m.status = 'active';
  m.turn = last.team;   // it's that team's turn again
  massingerArm(m);
  return { ok: true };
}

// Timer enforcement: a random pick of whatever is due (a ban or a protect)
// for the team on the clock.
export function massingerRandomBan(room, by) {
  const m = room.massinger;
  if (massingerRandom(m)) return { error: 'random_bans' };
  if (!m || m.status !== 'active') return { error: 'not_active' };
  const step = massingerStep(m);
  const type = step ? step.type
    : massingerLeft(m, m.turn, 'ban') > 0 ? 'ban' : massingerLeft(m, m.turn, 'protect') > 0 ? 'protect' : null;
  if (!type) return { error: 'no_picks_left' };
  const pool = type === 'ban' ? massingerBannable(m) : massingerProtectable(m);
  if (pool.length === 0) return { error: 'exhausted' };
  const sc = pool[Math.floor(Math.random() * pool.length)];
  return massingerPick(room, { type, label: sc.label, by: by || 'random' });
}

// Can this member make the pick that's on the clock? The server decides this
// rather than trusting the page that rendered the buttons. Once the room has a
// roster (which a MASSINGER game always does — the MODAQ teams are pushed to it
// before the pick/ban), the picker must be LINKED to one of its players: a
// pick rewrites the packet, so it shouldn't be enough to have typed the team's
// name on the join gate. Returns true or the reason it isn't allowed.
// Who may make the pick that's on the clock:
//   'moderator' — nobody but the moderator (they read every pick out loud)
//   'captain'   — only that team's captain
//   'anyone'    — any player the room knows to be on that team
// A pick rewrites the packet, so in the two player modes the buzzer must be
// vouched for: linked to a roster player, or put on the team by the moderator.
// Typing a team's name on the join gate is never enough.
export function massingerCanPick(room, member) {
  const m = room.massinger;
  if (!m || m.status !== 'active') return 'not_active';
  if (m.control === 'random') return 'random_bans';
  if (m.control === 'moderator') return 'moderator_only';
  if (!member || member.role !== 'player') return 'not_a_player';
  if (!member.rosterPlayer && !member.assignedTeam) return 'not_linked';
  const norm = normTeam;
  const team = norm(effectiveTeam(member));
  if (team === '' || team !== norm(m.teams[m.turn])) return 'not_your_turn';
  if (m.control === 'captain' && !member.isCaptain) return 'not_captain';
  return true;
}

export function massingerSetControl(room, control) {
  const m = room.massinger;
  if (!m) return { error: 'not_active' };
  if (!MASSINGER_CONTROLS.includes(control)) return { error: 'bad_control' };
  // Random bans are drawn when the board starts; switching a board to or from
  // them midway would leave it half one thing and half the other.
  if (control === 'random' || massingerRandom(m)) return { error: 'restart_for_random' };
  m.control = control;
  return { ok: true };
}

export function massingerCancel(room) {
  room.massinger = null;
  room.massingerLobby = null;
  return { ok: true };
}

// A lobby the moderator walked away from without saying so (closed the tab)
// shouldn't tell players to wait forever.
const MASSINGER_LOBBY_TTL = 2 * 60 * 60 * 1000;

/** The moderator opened (or left) the teams step before a game (and, in
 * MASSINGER, its pick/ban: `pickban`). Older moderator pages don't say, and
 * only ever opened it for a pick/ban. */
export function massingerLobby(room, { open, round, pickban, teams } = {}) {
  room.massingerLobby = open === true
    ? {
      round: String(round ?? '').slice(0, 80), at: Date.now(), pickban: pickban !== false,
      // The two teams picked so far for the game being set up (may be empty).
      teams: (Array.isArray(teams) ? teams : []).map((t) => String(t ?? '').trim().slice(0, 100)).filter(Boolean).slice(0, 2)
    }
    : null;
  return { ok: true };
}

export const _internal = { rooms, tournaments };

// For a route that set persisted room fields itself (the correction room's
// link back to its game): write them now rather than on the next change.
// Without a room, writes whatever is waiting (shutdown, the nightly backup).
export function persistNow(room = null) {
  if (room) persistRooms(room, true);
  else flushRooms();
}
// New moderator links for a room: the old reader and co-reader links stop
// working (a day with a different moderator each slot). Written at once — a
// token that's lost is a room nobody can moderate by link.
export function rotateStaffTokens(room) {
  room.readerToken = secretToken();
  room.coReaderToken = secretToken();
  persistRooms(room, true);
  return { readerToken: room.readerToken, coReaderToken: room.coReaderToken };
}
// The same, written with the next coalesced flush (a field that changes often).
export const persistRoomRecord = (room) => persistRooms(room);
