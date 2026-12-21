import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { Server } from 'socket.io';

import { PORT, DEFAULTS } from './config.js';
import { uuid, secretToken } from './ids.js';
import * as store from './store.js';
import * as artifacts from './artifacts.js';
import { computeStats, liveGameRows, protestRows, viewStats } from './stats.js';
import * as protests from './protests.js';
import * as answers from './answers.js';
import * as playtest from './playtest.js';
import * as resolution from './resolution.js';
import * as shootout from './shootout.js';
import { renderReport, PAGES } from './yellowfruit.js';
import { computeBuzzpoints, renderBuzzpointsCsv, renderBuzzpointsHtml } from './buzzpoints.js';
import { tournamentBuzzpointsExport, withPacketlessRounds, roundNumbers, gameFileName, buzzpointsGame, gamePacketName } from './buzzpointsZip.js';
import { massingerRecord } from './massingerRecord.js';
import { sendEmail, emailEnabled, feedbackBody, FEEDBACK_TO } from './email.js';
import { startWatchdog } from './watchdog.js';
import { startBackups } from './backup.js';
import { roundSummary } from './scorecard.js';
import { buildZip } from './zip.js';
import { toPacketNumbers } from './packetNumbers.js';
import { buildGameState } from './gameState.js';
import * as swiss from './swiss.js';
import { checkMassingerPacket } from './massingerCheck.js';
import { checkPowers } from '../public/js/packet-lint.js';
import { readScheme } from '../public/js/scoring.js';
import * as accounts from './accounts.js';
import { parseYellowFruit, planImport } from './yfimport.js';
import { buildYft } from './yft.js';
import { parseQbjRoster, registrationsOf } from './qbjroster.js';
import { summarizeQbj, summarizeModaq } from './gamesummary.js';
import * as gameEnd from './gameEnd.js';
import * as gameday from './gameday.js';
import * as festivus from './festivus.js';
import * as buzzRank from './buzzRank.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
// Buzz payloads are tiny, but MODAQ-mode artifacts (round packets, exported
// match QBJ) can be a few hundred KB, so allow a larger JSON body.
app.use(express.json({ limit: '4mb' }));

// Canonical host. Every other hostname the app is reachable on (the fly.dev
// name, legacy domains) gets a permanent redirect so shared links, which are
// built from location.origin in the browser, always use the canonical domain.
// Health checks are exempt so Fly's probes (which hit the internal address)
// keep passing. Unset KLAXON_CANONICAL_HOST (e.g. local dev) disables this.
const CANONICAL_HOST = (process.env.KLAXON_CANONICAL_HOST || '').trim().toLowerCase();
if (CANONICAL_HOST) {
  app.use((req, res, next) => {
    if (req.path === '/healthz') return next();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
    if (!host || host === CANONICAL_HOST) return next();
    res.redirect(301, `https://${CANONICAL_HOST}${req.originalUrl}`);
  });
}

// Wrap an async route handler so a rejected promise becomes a 500 instead of an
// unhandled rejection.
const ah = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (!res.headersSent) res.status(e?.status || 500).json({ error: e?.message || 'error' });
});

// A room-scoped MODAQ artifact call is authorized by any staff token for that
// room (reader or co-reader), or — if the room is in a tournament — that
// tournament's director token. Token comes from the query (GET) or body.
function roomStaffOk(room, token) {
  if (!token) return false;
  if (token === room.readerToken || token === room.coReaderToken) return true;
  if (room.tournamentCode) {
    const t = store.getTournament(room.tournamentCode);
    if (t && token === t.directorToken) return true;
  }
  return false;
}

// A logged-in account that a director approved for the room's tournament is a
// moderator credential in its own right — no reader-token link required.
// Returns true, or why not: 'no_tournament' | 'not_logged_in' | 'not_approved'.
// An account may be approved for every room (scope 'all', the default) or
// only for the rooms and rounds the director assigned it (scope 'assigned':
// a player who reads on their byes). ALL_ROUNDS, or a Set of round labels.
const ALL_ROUNDS = 'all';
const roundAllowed = (rounds, round) => rounds === ALL_ROUNDS || (rounds instanceof Set && rounds.has(String(round ?? '')));

// What the account behind a session may do in this room:
// { rounds } or { reason: 'no_tournament' | 'not_logged_in' | 'not_approved' | 'not_assigned' }.
async function accountRoomAccess(room, sessionToken) {
  if (!room.tournamentCode) return { reason: 'no_tournament' };
  const account = accounts.accountForSession(sessionToken);
  if (!account) return { reason: 'not_logged_in' };
  const m = await artifacts.getMember({ kind: 't', code: room.tournamentCode }, account.id);
  if (m?.status !== 'approved') return { reason: 'not_approved' };
  if (m.scope !== 'assigned') return { rounds: ALL_ROUNDS };
  const rounds = new Set((m.assignments || []).filter((a) => a.room === room.code).map((a) => a.round));
  return rounds.size ? { rounds } : { reason: 'not_assigned' };
}

// A game no one has touched for this long is over, whatever its file says
// (a moderator who closed the tab without finishing it).
const LIVE_GAME_IDLE_MS = 20 * 60 * 1000;

// The round this room is reading right now, or '' between games. A scoped
// reader is staff here only then, or during one of their own rounds: a staff
// screen hears the game as it is read (the shared game carries the packet,
// typed answers carry its answers).
async function roomLiveRound(room) {
  const s = await modaqStateFor(room).catch(() => null);
  if (!s?.json || !s.round) return '';
  if (Date.now() - (s.at || 0) > LIVE_GAME_IDLE_MS) return '';
  if (room.tournamentCode) {
    const game = await artifacts.getRoomRoundExport({ kind: 't', code: room.tournamentCode }, room.code, s.round).catch(() => null);
    if (game && game._inProgress !== true && Array.isArray(game.match_questions) && game.match_questions.length) return '';
  }
  return String(s.round);
}

// Joining as staff on an account: true, or why not. Adds 'not_your_round' for
// a scoped reader while the room is reading someone else's round.
async function accountModeratorOk(room, sessionToken) {
  const a = await accountRoomAccess(room, sessionToken);
  if (a.reason) return a.reason;
  if (a.rounds !== ALL_ROUNDS) {
    const live = await roomLiveRound(room);
    if (live && !a.rounds.has(live)) return 'not_your_round';
  }
  return true;
}

// The rounds a REST caller may see in this room: ALL_ROUNDS (a staff token,
// or a full moderator), a Set (a scoped reader), or null (not staff here).
async function roomRounds(room, token, sessionToken) {
  if (roomStaffOk(room, token)) return ALL_ROUNDS;
  const a = await accountRoomAccess(room, sessionToken);
  return a.reason ? null : a.rounds;
}

// Room-scoped MODAQ artifact calls take either credential.
async function roomModOk(room, token, sessionToken) {
  return (await roomRounds(room, token, sessionToken)) != null;
}

const publicDir = path.join(__dirname, '..', 'public');

// The MODAQ moderator bundle (built from the MODAQ repo into public/modaq/).
// Serve its entry HTML at the clean /modaq URL. This must run BEFORE the static
// middleware, which would otherwise 301-redirect /modaq to /modaq/ (a directory
// with no index.html) and 404. Its assets under /modaq/out/ are plain static
// files handled below.
app.get(['/modaq', '/modaq/'], (_req, res) =>
  res.sendFile(path.join(publicDir, 'modaq', 'moderator.html')));

// The read-along speech model (~40 MB) is for moderators only. The moderator
// page asks for it only when read-along falls back to local recognition, and
// first POSTs its staff credential to /api/model-access, which answers with a
// short-lived signed cookie scoped to /models; without that cookie the file is
// refused, so players, crawlers and stray links never pull it. The URL stays
// the same for everyone, so the browser's copy (vosk-browser keeps it in
// IndexedDB by URL) survives from room to room. A deploy changes the key,
// which is fine: the page asks again every time it loads the model.
const MODEL_COOKIE = 'kx_models';
const MODEL_ACCESS_MS = 12 * 60 * 60 * 1000;
const modelKey = randomBytes(32);
const modelSig = (exp) => createHmac('sha256', modelKey).update(String(exp)).digest('base64url');
function modelAccessOk(req) {
  const m = new RegExp(`(?:^|;\\s*)${MODEL_COOKIE}=(\\d+)\\.([\\w-]+)`).exec(req.headers.cookie || '');
  if (!m || Number(m[1]) < Date.now()) return false;
  const want = Buffer.from(modelSig(m[1])), got = Buffer.from(m[2]);
  return want.length === got.length && timingSafeEqual(want, got);
}

app.post('/api/model-access', ah(async (req, res) => {
  const room = store.getRoom(req.body?.code);
  if (!room || !(await roomModOk(room, req.body?.token, req.body?.sessionToken))) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const exp = Date.now() + MODEL_ACCESS_MS;
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `${MODEL_COOKIE}=${exp}.${modelSig(exp)}; Path=/models; Max-Age=${MODEL_ACCESS_MS / 1000}; ` +
    `HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
  res.json({ ok: true });
}));

app.use('/models', (req, res, next) => (modelAccessOk(req) ? next() : res.status(403).end()),
  // Never changes under its name; private, as it's only served with the cookie.
  express.static(path.join(publicDir, 'models'), { maxAge: '30d', immutable: true,
    setHeaders: (r) => r.setHeader('Cache-Control', 'private, max-age=2592000, immutable') }));
app.use(express.static(publicDir));

// --- REST: create rooms/tournaments (the "really easy to create" path) -----
// Creation returns the secret reader/director token ONCE. The client stores it
// locally and presents it over the socket to perform privileged actions.

app.post('/api/rooms', (req, res) => {
  const { name, tournamentCode, settings } = req.body || {};
  // A tournament's rooms are made by its director, often a dozen at once, so
  // they need the director's key and aren't counted. Anyone else gets
  // CREATE_PER_WINDOW rooms every few minutes.
  if (tournamentCode) {
    const t = store.getTournament(tournamentCode);
    if (!t || !directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  } else if (limited(recentRoomCreates, req, CREATE_WINDOW_MS, CREATE_PER_WINDOW)) {
    return res.status(429).json({ error: 'too_many_rooms' });
  }
  const room = store.createRoom({ name, tournamentCode, settings });
  res.json({
    code: room.code,
    name: room.name,
    readerToken: room.readerToken,
    coReaderToken: room.coReaderToken
  });
});

// A few rooms at once, for the home page's "rooms you've joined" list. Only
// rooms that still exist come back; a code is already the thing you need to
// join, so the name and how many players are in there is no new exposure.
app.get('/api/rooms-summary', (req, res) => {
  const codes = String(req.query.codes || '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean).slice(0, 12);
  const rooms = [];
  for (const code of codes) {
    const room = store.getRoom(code);
    if (!room) continue;
    const members = [...room.members.values()];
    const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
    rooms.push({
      code: room.code,
      name: room.name,
      players: members.filter((m) => m.role === 'player' && m.connected).length,
      // Which reader view to open it in (the home page's rooms you've created).
      modaq: !!room.settings.modaqMode,
      // The list groups a tournament's rooms under its name.
      tournament: t ? { code: t.code, name: t.name } : null
    });
  }
  res.json({ rooms });
});

// Games their hosts put on the home page. Deliberately thin: a code, a name,
// how many are in there, and where the reading has got to — enough to decide
// whether to join, and nothing that isn't already on the join page.
app.get('/api/public-rooms', (_req, res) => {
  res.json({ rooms: store.listPublicRooms() });
});

app.get('/api/rooms/:code', ah(async (req, res) => {
  const room = store.getRoom(req.params.code);
  if (!room) return res.status(404).json({ error: 'not_found' });
  // The gate lists the tournament's other teams too (see store.joinRoster).
  await tournamentTeamsFor(room);
  res.json({
    code: room.code, name: room.name, tournamentCode: room.tournamentCode,
    // The join gate needs these before joining: whether a team is required,
    // and (when the room asks players to identify from the roster) the teams
    // and players to choose from.
    requireTeam: !!room.settings.requireTeam && !room.settings.shootout,
    rosterJoin: store.rosterJoinOn(room),
    // A tournament room takes only its roster's players: someone who isn't on
    // it asks the moderator, and picks their team from the list.
    rosterRequired: rosterRequired(room, room.tournamentTeams || []),
    // A shootout has no teams to type, so the gate drops the box entirely.
    shootout: !!room.settings.shootout,
    roster: store.joinRoster(room)
  });
}));

app.post('/api/tournaments', ah(async (req, res) => {
  // Only signed-in accounts make tournaments.
  const account = accounts.accountForSession(req.body?.sessionToken);
  if (!account) return res.status(401).json({ error: 'sign_in_required' });
  if (limited(recentTournamentCreates, req, CREATE_WINDOW_MS, CREATE_PER_WINDOW)) {
    return res.status(429).json({ error: 'too_many_tournaments' });
  }
  const { name, schedule, defaults, format, requireReaderAccounts, date, listed } = req.body || {};
  const t = store.createTournament({
    name, schedule, defaults, format, requireReaderAccounts, date, listed,
    playerScoresheet: req.body?.playerScoresheet !== false,
    scoresheetCategories: req.body?.scoresheetCategories === true,
    buzzPoints: req.body?.buzzPoints === true,
    playtest: req.body?.playtest === true,
    showQuestions: req.body?.showQuestions === true,
    questionLag: req.body?.questionLag,
    playerErrata: req.body?.playerErrata === true,
    playerNotes: req.body?.playerNotes === true,
    playerIdentifiers: req.body?.playerIdentifiers === true,
    powerMargin: req.body?.powerMargin === true,
    buzzRank: req.body?.buzzRank === true,
    gameday: req.body?.gameday === true
  });
  // Whoever makes a tournament can read in it.
  await approveDirector(t, account);
  res.json({ code: t.code, directorToken: t.directorToken, name: t.name, defaults: t.roomDefaults, format: t.format });
}));

// The director's own account, approved as a member of their tournament, so
// reading in it never asks them to request access from themselves.
async function approveDirector(t, account) {
  const bucket = { kind: 't', code: t.code };
  await artifacts.requestMembership(bucket, account.id, account.username);
  const m = await artifacts.setMemberStatus(bucket, account.id, 'approved');
  await artifacts.markDirector(bucket, account.id);
  return m;
}

// A moderator asked to join: tell the tournament's directors, by the email on
// their accounts (a director without an account, or without an email on it,
// only finds out from the console).
// The emails of a tournament's directors: the accounts flagged as director
// (see approveDirector) that have an email on them.
async function directorEmails(t) {
  const members = await artifacts.getMembers({ kind: 't', code: t.code });
  return [...new Set(members.filter((m) => m.director)
    .map((m) => accounts.getAccount(m.accountId)?.email).filter(Boolean))];
}
const escHtml = (s) => String(s ?? '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
const siteOrigin = (req) => (process.env.KLAXON_CANONICAL_HOST
  ? `https://${process.env.KLAXON_CANONICAL_HOST}`
  : req ? `${req.protocol}://${req.get('host')}` : `http://localhost:${PORT}`);

// A player lodged a protest: the director rules on protests, so they hear of
// it at once rather than when they next look at the Results tab.
async function notifyDirectorsOfProtest(room, protest) {
  if (!emailEnabled() || !room.tournamentCode) return;
  const t = store.getTournament(room.tournamentCode);
  if (!t) return;
  const to = await directorEmails(t);
  if (!to.length) return;
  const url = `${siteOrigin(null)}/t/${t.code}`;
  const where = `${room.name || `Room ${room.code}`}${protest.round ? `, round ${protest.round}` : ''}`;
  const who = `${protest.byName || 'A player'}${protest.byTeam ? ` (${protest.byTeam})` : ''}`;
  // The ground they chose, as the rules put it.
  const ground = protests.PROTEST_REASONS.find((r) => r.id === protest.reason);
  const q = `${protest.part === 'bonus' ? 'the bonus on ' : ''}question ${protest.cycle}`;
  const reasonText = ground ? `${ground.label}${ground.rule ? ` (ACF ${ground.rule})` : ''}` : '';
  await sendEmail({
    to,
    subject: `Protest in ${where}: ${q}`,
    text: `${who} protested ${q} in ${where} of ${t.name || t.code}.` +
      `${reasonText ? `\n\n${reasonText}` : ''}\n\nOnce the moderator records it in MODAQ, rule on it in the director console under Game Data, Protests, Stats: ${url}`,
    html: `<div style="font-family:system-ui,Arial,sans-serif;font-size:15px;color:#17130d;line-height:1.5;max-width:520px">` +
      `<p><strong>${escHtml(who)}</strong> protested <strong>${escHtml(q)}</strong> in ${escHtml(where)} of ${escHtml(t.name || t.code)}.</p>` +
      (reasonText ? `<blockquote style="margin:0;padding:10px 14px;border-left:3px solid #ddd5c5;color:#333">${escHtml(reasonText)}</blockquote>` : '') +
      `<p>Once the moderator records it in MODAQ, rule on it in the <a href="${escHtml(url)}">director console</a> under Game Data, Protests, Stats.</p>` +
      `<hr style="border:none;border-top:1px solid #eee;margin:20px 0"><p style="font-size:12px;color:#888">Klaxon</p></div>`
  });
}

async function notifyDirectorsOfRequest(t, requester, origin, { bye = false } = {}) {
  if (!emailEnabled()) return;
  const to = await directorEmails(t);
  if (!to.length) return;
  const esc = escHtml;
  const who = requester.displayName ? `${requester.displayName} (${requester.username})` : requester.username;
  const url = `${origin}/t/${t.code}`;
  const tname = t.name || t.code;
  await sendEmail({
    to,
    subject: bye ? `${who} asked to read on their byes at ${tname}` : `${who} asked to moderate ${tname}`,
    text: `${who}${requester.email ? ` <${requester.email}>` : ''} asked to ${bye ? 'read on their bye rounds at' : 'moderate'} ${tname}.\n\n` +
      `Approve them in the director console: ${url} (Moderators & links > Reader accounts).` +
      (bye ? ' Then assign them a round and room.' : ''),
    html: `<div style="font-family:system-ui,Arial,sans-serif;font-size:15px;color:#17130d;line-height:1.5;max-width:520px">` +
      `<p><strong>${esc(who)}</strong>${requester.email ? ` (${esc(requester.email)})` : ''} asked to ${bye ? 'read on their bye rounds at' : 'moderate'} <strong>${esc(tname)}</strong>.</p>` +
      `<p>Approve them in the <a href="${esc(url)}">director console</a>, under Moderators &amp; links &rsaquo; Reader accounts.` +
      `${bye ? ' Then assign them a round and room.' : ''}</p>` +
      `<hr style="border:none;border-top:1px solid #eee;margin:20px 0"><p style="font-size:12px;color:#888">Klaxon</p></div>`,
    replyTo: requester.email || undefined
  });
}

// The console calls this whenever a signed-in director opens it, which also
// covers tournaments made before the creator was approved at creation.
app.post('/api/tournaments/:code/members/director', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const account = accounts.accountForSession(req.body?.sessionToken);
  if (!account) return res.status(401).json({ error: 'not_logged_in' });
  if ((await artifacts.memberStatus({ kind: 't', code: t.code }, account.id)) === 'approved') {
    // Approved already — but maybe before directors were flagged as such (or
    // approved as a moderator first): the flag is what lists the tournament
    // under the account and hands the console to its other devices.
    await artifacts.markDirector({ kind: 't', code: t.code }, account.id);
    return res.json({ approved: true, changed: false });
  }
  await approveDirector(t, account);
  res.json({ approved: true, changed: true });
}));

// --- feedback / bug reports -------------------------------------------------
// Mailed straight through; nothing is stored. Rate-limited per IP so the form
// can't be used to send mail in bulk.
const FEEDBACK_MAX = 4000;
const FEEDBACK_DIAGNOSTICS_MAX = 100000;
const FEEDBACK_WINDOW_MS = 10 * 60 * 1000;
const FEEDBACK_PER_WINDOW = 5;
const recentFeedback = new Map();   // ip -> [timestamps]

// Sliding-window count of one caller's recent hits. Returns true once they're
// over the limit. The map is swept when it grows so a long-running process
// doesn't accumulate an entry per IP that ever called.
function throttled(seen, ip, windowMs, perWindow) {
  const now = Date.now();
  const hits = (seen.get(ip) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  seen.set(ip, hits);
  if (seen.size > 500) {
    for (const [k, v] of seen) if (!v.some((t) => now - t < windowMs)) seen.delete(k);
  }
  return hits.length > perWindow;
}

const feedbackThrottled = (ip) => throttled(recentFeedback, ip, FEEDBACK_WINDOW_MS, FEEDBACK_PER_WINDOW);

// The caller's own address. Fly's proxy sets Fly-Client-IP itself; the first
// X-Forwarded-For entry is whatever the caller sent, so it's only a fallback.
const callerIp = (req) =>
  String(req.headers['fly-client-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0].trim() || 'unknown';

// --- limits on making things and on signing in ---------------------------
// Per address. A request straight from this machine (no Fly proxy in front:
// local testing) isn't limited unless KLAXON_LOCAL_LIMITS=1.
const CREATE_WINDOW_MS = 5 * 60 * 1000;
const CREATE_PER_WINDOW = 3;                 // rooms, and separately tournaments
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_PER_WINDOW = 3;               // new accounts per address per hour
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_FAILS_PER_IP = 10;               // wrong passwords per address
const LOGIN_FAILS_PER_NAME = 5;              // wrong passwords per username, from anywhere
const LOGIN_FAIL_DELAY_MS = 800;             // every wrong password waits this long
const recentRoomCreates = new Map();
const recentTournamentCreates = new Map();
const recentRegisters = new Map();
const loginFailsByIp = new Map();
const loginFailsByName = new Map();
const isLocalCaller = (req) => !req.headers['fly-client-ip'] && process.env.KLAXON_LOCAL_LIMITS !== '1' &&
  /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');
// Counts this request; true once the address is over the limit.
const limited = (seen, req, windowMs, perWindow) =>
  !isLocalCaller(req) && throttled(seen, callerIp(req), windowMs, perWindow);
// How many hits a key has had in the window, without adding one.
function recentHits(seen, key, windowMs) {
  const now = Date.now();
  return (seen.get(key) || []).filter((t) => now - t < windowMs).length;
}
function noteHit(seen, key) {
  const now = Date.now();
  seen.set(key, [...(seen.get(key) || []), now].slice(-50));
  if (seen.size > 2000) {
    for (const [k, v] of seen) if (!v.some((t) => now - t < LOGIN_WINDOW_MS)) seen.delete(k);
  }
}

app.post('/api/feedback', ah(async (req, res) => {
  const message = String(req.body?.message ?? '').trim();
  if (!message) return res.status(400).json({ error: 'Write a message first.' });
  if (message.length > FEEDBACK_MAX) return res.status(400).json({ error: `Keep it under ${FEEDBACK_MAX} characters.` });

  // An address is required so the report can be answered.
  const replyTo = String(req.body?.email ?? '').trim().slice(0, 200);
  if (!replyTo) return res.status(400).json({ error: 'Add your email.' });
  if (!/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(replyTo)) return res.status(400).json({ error: "That email address doesn't look right." });

  const kind = req.body?.kind === 'bug' ? 'bug' : 'feedback';
  const page = String(req.body?.page ?? '').trim().slice(0, 300);
  // Read-along microphone diagnostics the reporter chose to attach (see
  // public/js/feedback.js): settings and status up top, then the log.
  const diagnostics = String(req.body?.diagnostics ?? '').slice(0, FEEDBACK_DIAGNOSTICS_MAX);
  const diagnosticsSummary = diagnostics.split(/\n(?:Log[ :(])/)[0].trim();
  if (feedbackThrottled(callerIp(req))) return res.status(429).json({ error: 'Too many messages. Try again in a few minutes.' });

  if (!emailEnabled()) return res.status(503).json({ error: "Email isn't set up yet." });
  const sent = await sendEmail({
    to: FEEDBACK_TO,
    subject: kind === 'bug' ? `Klaxon bug report from ${replyTo}` : `Klaxon feedback from ${replyTo}`,
    html: feedbackBody({ from: replyTo, kind, page, message, diagnosticsSummary }),
    text: `From: ${replyTo}\nPage: ${page || '-'}\n\n${message}${diagnostics ? '\n\n--- read-along diagnostics attached ---' : ''}`,
    replyTo,
    attachments: diagnostics ? [{ filename: 'read-along-diagnostics.txt', content: diagnostics }] : undefined
  });
  if (!sent) return res.status(502).json({ error: "Couldn't send that. Try again." });
  res.json({ ok: true });
}));

// --- YAPP packet parser -----------------------------------------------------
// YAPP (Yet Another Packet Parser) turns a Word packet into the JSON a reader
// loads. It's a .NET service deployed as its own Fly app, so Klaxon proxies to
// it rather than sending browsers to a second origin: the /yapp page and the
// MODAQ moderator view both call this route, which keeps the parser's address a
// deployment detail and means no CORS in either.
//
// KLAXON_YAPP_URL points at our own instance; the default is the public one the
// MODAQ project runs, so a Klaxon that hasn't deployed a parser still works.
const YAPP_URL = (process.env.KLAXON_YAPP_URL || 'https://www.quizbowlreader.com/yapp/api/parse').trim();
const YAPP_MAX_BYTES = 3 * 1024 * 1024;   // the parser's own ceiling
// Generous: a 30-packet zip takes a while, and the parser's Fly machine may be
// stopped (auto_stop_machines) and need to boot for the first request.
const YAPP_TIMEOUT_MS = 90 * 1000;
const YAPP_WINDOW_MS = 10 * 60 * 1000;
const YAPP_PER_WINDOW = 20;
const recentYapp = new Map();   // ip -> [timestamps]

// Only the parser's own options travel upstream — never an arbitrary query
// string a caller appended to our URL.
const YAPP_PARAMS = ['format', 'prettyPrint', 'mergeMultiple', 'version', 'modaq'];

// `type: () => true` rather than '*/*': MODAQ posts the .docx as a bare
// ArrayBuffer, which the browser sends with NO Content-Type at all, and the
// usual matcher treats a missing type as "doesn't match" and hands us no body.
app.post('/api/yapp/parse', express.raw({ type: () => true, limit: YAPP_MAX_BYTES }), ah(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ errorMessages: ['No packet file received.'] });
  }
  const ip = callerIp(req);
  if (throttled(recentYapp, ip, YAPP_WINDOW_MS, YAPP_PER_WINDOW)) {
    return res.status(429).json({ errorMessages: ['Too many packets. Try again in a few minutes.'] });
  }

  const upstream = new URL(YAPP_URL);
  for (const key of YAPP_PARAMS) {
    const v = req.query[key];
    if (typeof v === 'string') upstream.searchParams.set(key, v);
  }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), YAPP_TIMEOUT_MS);
  let r;
  try {
    r = await fetch(upstream, {
      method: 'POST',
      // The parser reads the raw body; it isn't a multipart upload.
      headers: {
        'content-type': 'application/octet-stream',
        // The parser rate-limits per IP and reads this header for it. Without
        // it every request looks like it came from this one machine, and the
        // whole site would share one caller's budget.
        'x-real-ip': ip
      },
      body: req.body,
      signal: abort.signal
    });
  } catch (e) {
    const timedOut = e?.name === 'AbortError';
    return res.status(504).json({
      errorMessages: [timedOut ? 'The parser timed out.' : 'Could not reach the parser.']
    });
  } finally {
    clearTimeout(timer);
  }

  // Pass the answer through as-is: JSON for results and errors alike, and raw
  // bytes when the parser streams back a zip of a whole set.
  const body = Buffer.from(await r.arrayBuffer());
  res.status(r.status);
  res.type(r.headers.get('content-type') || 'application/octet-stream');
  res.send(body);
}));

// Public directory of listed tournaments (browse + request to moderate).
// The tournaments a signed-in account belongs to: the ones it directs (with
// the director token, so the console opens on any device the director signs
// in on — the account was only ever marked director by someone holding that
// token, see approveDirector) and the ones it moderates or has asked to.
app.get('/api/accounts/me/tournaments', ah(async (req, res) => {
  const account = accounts.accountForSession(req.query.sessionToken);
  if (!account) return res.status(401).json({ error: 'not_logged_in' });
  const out = [];
  for (const t of store.allTournaments()) {
    let m = null;
    try { m = (await artifacts.getMembers({ kind: 't', code: t.code })).find((x) => x.accountId === account.id); } catch { /* none */ }
    if (!m) continue;
    out.push({
      code: t.code, name: t.name, date: t.date || '',
      role: m.director ? 'director' : m.status === 'approved' ? 'moderator' : m.status,
      ...(m.director ? { directorToken: t.directorToken } : {})
    });
  }
  res.json({ tournaments: out });
}));

// Every room of the tournament with its staff tokens, for the director's
// console on any device (the tokens used to live only in the browser that
// made the room).
app.get('/api/tournaments/:code/staff-rooms', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const rooms = [];
  for (const rc of t.roomCodes) {
    const r = store.getRoom(rc);
    if (r) rooms.push({ code: r.code, name: r.name || '', readerToken: r.readerToken, coReaderToken: r.coReaderToken });
  }
  res.json({ rooms });
});

app.get('/api/tournaments', (_req, res) => {
  res.json({ tournaments: store.listTournaments() });
});

app.get('/api/tournaments/:code', (req, res) => {
  const t = store.getTournament(req.params.code);
  if (!t) return res.status(404).json({ error: 'not_found' });
  res.json({
    code: t.code, name: t.name, date: t.date || '', schedule: t.schedule, rooms: [...t.roomCodes],
    // code -> friendly name ("Room 1"), for pages that list the rooms
    roomNames: Object.fromEntries([...t.roomCodes].map((c) => [c, store.describeRoom(c)?.name || ''])),
    defaults: t.roomDefaults, format: t.format, requireReaderAccounts: !!t.requireReaderAccounts,
    listed: !!t.listed,
    links: t.links || { schedule: '', discord: '' },
    autoRelease: t.autoRelease === true,
    playerScoresheet: t.playerScoresheet !== false,
    scoresheetCategories: t.scoresheetCategories === true,
    buzzPoints: t.buzzPoints === true,
    playtest: t.playtest === true,
    showQuestions: t.showQuestions === true,
    questionLag: t.questionLag ?? 2,
    playerErrata: t.playerErrata === true,
    playerNotes: t.playerNotes === true,
    playerIdentifiers: t.playerIdentifiers === true,
    powerMargin: t.powerMargin === true,
    buzzRank: t.buzzRank === true,
    gameday: t.gameday === true
  });
});

// --- reader accounts (optional) --------------------------------------------
// A few new accounts per address per hour: plenty for a household or a club
// signing up together, and slow for a script.
app.post('/api/accounts/register', ah(async (req, res) => {
  const ip = callerIp(req);
  if (!isLocalCaller(req) && recentHits(recentRegisters, ip, REGISTER_WINDOW_MS) >= REGISTER_PER_WINDOW) {
    return res.status(429).json({ error: 'too_many_accounts' });
  }
  const r = await accounts.register(req.body?.username, req.body?.password, req.body?.displayName, req.body?.email);
  if (r.error) return res.status(400).json({ error: r.error });
  noteHit(recentRegisters, ip);
  res.json({ sessionToken: r.sessionToken, account: accounts.publicAccount(r.account) });
}));

// Wrong passwords are counted per address and per username, and each one
// waits LOGIN_FAIL_DELAY_MS before it's answered. Past either limit, signing
// in is refused for a while, even with the right password, so guessing gets
// nowhere. A right password doesn't clear the count.
app.post('/api/accounts/login', ah(async (req, res) => {
  const ip = callerIp(req);
  const name = String(req.body?.username || '').trim().toLowerCase();
  const local = isLocalCaller(req);
  if (!local && (recentHits(loginFailsByIp, ip, LOGIN_WINDOW_MS) >= LOGIN_FAILS_PER_IP ||
      (name && recentHits(loginFailsByName, name, LOGIN_WINDOW_MS) >= LOGIN_FAILS_PER_NAME))) {
    return res.status(429).json({ error: 'too_many_attempts' });
  }
  const r = await accounts.login(req.body?.username, req.body?.password);
  if (r.error) {
    if (!local) {
      noteHit(loginFailsByIp, ip);
      if (name) noteHit(loginFailsByName, name);
    }
    await new Promise((done) => setTimeout(done, LOGIN_FAIL_DELAY_MS));
    return res.status(401).json({ error: r.error });
  }
  res.json({ sessionToken: r.sessionToken, account: accounts.publicAccount(r.account) });
}));

app.post('/api/accounts/logout', (req, res) => {
  accounts.endSession(req.body?.sessionToken);
  res.json({ ok: true });
});

app.get('/api/accounts/me', (req, res) => {
  const account = accounts.accountForSession(req.query.sessionToken);
  if (!account) return res.status(401).json({ error: 'not_logged_in' });
  res.json({ account: { ...accounts.publicAccount(account), isAdmin: isAdmin(account) } });
});

// --- admins ------------------------------------------------------------------
// Who the admins are, and adding or removing one. Admins only.
function adminList() {
  const out = new Map();
  for (const a of accounts.storedAdmins()) out.set(a.id, a);
  for (const name of ADMINS) {
    const a = accounts.findByIdentifier(name);
    if (a) out.set(a.id, a);
  }
  return [...out.values()]
    .map((a) => ({ id: a.id, username: a.username, displayName: a.displayName || '', permanent: envAdmin(a) }))
    .sort((x, y) => x.username.localeCompare(y.username));
}
function requireAdmin(req, res) {
  const account = accounts.accountForSession(req.body?.sessionToken ?? req.query.sessionToken);
  if (!isAdmin(account)) { res.status(403).json({ error: 'not_admin' }); return null; }
  return account;
}
app.get('/api/admins', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ admins: adminList() });
});
// By username or email, the way a director adds a moderator.
app.post('/api/admins', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const target = accounts.findByIdentifier(req.body?.identifier);
  if (!target) return res.status(404).json({ error: 'no_such_account' });
  accounts.setAdmin(target, true);
  console.log(`admin added: ${target.username}`);
  res.json({ admins: adminList() });
});
app.post('/api/admins/:id/remove', (req, res) => {
  const me = requireAdmin(req, res);
  if (!me) return;
  const target = accounts.getAccount(req.params.id);
  if (!target) return res.status(404).json({ error: 'no_such_account' });
  if (envAdmin(target)) return res.status(409).json({ error: 'permanent_admin' });
  // Not yourself: a slip here would lock you out with nobody to notice.
  if (target.id === me.id) return res.status(409).json({ error: 'cannot_remove_self' });
  accounts.setAdmin(target, false);
  console.log(`admin removed: ${target.username}`);
  res.json({ admins: adminList() });
});

// Update the display name (the name players see, distinct from the username)
// and/or the email a director can add the reader to a tournament by.
app.patch('/api/accounts/me', (req, res) => {
  const account = accounts.accountForSession(req.body?.sessionToken);
  if (!account) return res.status(401).json({ error: 'not_logged_in' });
  if (req.body?.displayName !== undefined) accounts.setDisplayName(account, req.body.displayName);
  if (req.body?.prefs !== undefined) accounts.setPrefs(account, req.body.prefs);
  if (req.body?.modaqSettings !== undefined) accounts.setModaqSettings(account, req.body.modaqSettings);
  if (req.body?.email !== undefined) {
    const r = accounts.setEmail(account, req.body.email);
    if (r.error) return res.status(400).json({ error: r.error });
  }
  res.json({ account: accounts.publicAccount(account) });
});

// A logged-in reader requests access to a tournament; the director approves.
app.post('/api/tournaments/:code/access', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  const account = accounts.accountForSession(req.body?.sessionToken);
  if (!account) return res.status(401).json({ error: 'not_logged_in' });
  const bucket = { kind: 't', code: t.code };
  const before = await artifacts.memberStatus(bucket, account.id);
  // Through the bye-reader link (/t/CODE/join?as=bye): a player who reads on
  // their byes, approved for no room until the director assigns one.
  const bye = req.body?.as === 'bye';
  const m = await artifacts.requestMembership(bucket, account.id, account.username, bye ? { scope: 'assigned' } : {});
  res.json({ status: m.status });
  // Only a NEW request: asking again while pending shouldn't email again.
  if (before == null && m.status === 'pending') {
    const origin = process.env.KLAXON_CANONICAL_HOST ? `https://${process.env.KLAXON_CANONICAL_HOST}` : `${req.protocol}://${req.get('host')}`;
    notifyDirectorsOfRequest(t, account, origin, { bye: m.scope === 'assigned' })
      .catch((e) => console.warn('[email] access request notice failed:', e.message));
  }
}));

// A reader checks their own access status for a tournament. `status` answers
// "may I read the packets?" (auto-approved when the tournament doesn't gate
// readers); `memberStatus` is the actual membership, which is what account-
// based moderation (joining a room without a reader link) requires.
app.get('/api/tournaments/:code/access', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  const account = accounts.accountForSession(req.query.sessionToken);
  const member = account ? await artifacts.getMember({ kind: 't', code: t.code }, account.id) : null;
  const memberStatus = member?.status || null;
  // What they may moderate: everywhere, or the rounds and rooms assigned.
  const scope = member?.status === 'approved' ? (member.scope === 'assigned' ? 'assigned' : 'all') : null;
  const assignments = scope === 'assigned' ? (member.assignments || []) : undefined;
  // The director's own account is a full member of their tournament.
  const director = member?.director === true;
  if (!t.requireReaderAccounts) return res.json({ required: false, status: 'approved', memberStatus, scope, assignments, director });
  res.json({ required: true, status: account ? memberStatus : null, memberStatus, scope, assignments, director });
}));

// Director lists / approves / denies reader accounts.
app.get('/api/tournaments/:code/members', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ members: await artifacts.getMembers({ kind: 't', code: t.code }) });
}));

// Director adds a moderator directly by the email (or username) of a
// registered account — pre-approved, no request/approve round-trip.
app.post('/api/tournaments/:code/members', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const account = accounts.findByIdentifier(req.body?.identifier);
  if (!account) return res.status(404).json({ error: 'account_not_found' });
  const bucket = { kind: 't', code: t.code };
  await artifacts.requestMembership(bucket, account.id, account.username);
  let member = await artifacts.setMemberStatus(bucket, account.id, 'approved');
  // "Add bye reader": no rooms until assigned.
  if (req.body?.as === 'bye') {
    member = await artifacts.setMemberAccess(bucket, account.id, { scope: 'assigned', assignments: member.scope === 'assigned' ? member.assignments : [] });
    revokeAccountStaff(t, account.id);
  }
  res.json({ member });
}));

app.put('/api/tournaments/:code/members/:accountId', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const m = await artifacts.setMemberStatus({ kind: 't', code: t.code }, req.params.accountId, req.body?.status);
  if (!m) return res.status(404).json({ error: 'not_found' });
  if (m.status !== 'approved') revokeAccountStaff(t, m.accountId);
  res.json({ member: m });
}));

// Director sets what an approved moderator may read: every room (scope 'all',
// the default) or only some rounds in some rooms (scope 'assigned', with
// assignments [{ round, room }]) — a player who reads on their byes.
app.put('/api/tournaments/:code/members/:accountId/access', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const m = await artifacts.setMemberAccess({ kind: 't', code: t.code }, req.params.accountId, {
    scope: req.body?.scope, assignments: req.body?.assignments
  });
  if (!m) return res.status(404).json({ error: 'not_found' });
  // Screens open under the old rules rejoin under the new ones.
  revokeAccountStaff(t, m.accountId);
  res.json({ member: m });
}));

app.put('/api/tournaments/:code/schedule', (req, res) => {
  const t = store.getTournament(req.params.code);
  if (!t) return res.status(404).json({ error: 'not_found' });
  if ((req.body?.directorToken || '') !== t.directorToken) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const schedule = store.setSchedule(t, req.body?.schedule || []);
  scheduleChanged(t);
  res.json({ schedule });
});

// Player-facing links (schedule page, Discord server), shown in every room.
app.put('/api/tournaments/:code/links', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ links: store.setLinks(t, req.body?.links || {}) });
});

// The director fetches (and thereby mints) the player landing-page link — a
// secret URL players can be given without making the tournament public.
app.get('/api/tournaments/:code/player-link', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ url: `/tp/${t.code}?key=${store.ensurePlayerKey(t)}` });
});

// Everything the player landing page shows, gated by the secret key.
app.get('/api/tournaments/:code/player-view', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  // The director's player link, or a link to one of its rooms: players share
  // room links, and from any room you can get to the rest of the tournament.
  const viaRoom = t.roomCodes.has(String(req.query.room || '').toUpperCase());
  if (!viaRoom && (!t.playerKey || String(req.query.key || '') !== t.playerKey)) {
    return res.status(403).json({ error: 'bad_key' });
  }
  const now = Date.now();
  const rooms = [...t.roomCodes]
    .map((rc) => store.getRoom(rc))
    .filter(Boolean)
    .map((r) => ({ code: r.code, name: r.name, status: store.roomStatus(r, now) }));
  res.json({
    code: t.code,
    name: t.name,
    date: t.date || '',
    links: t.links || { schedule: '', discord: '' },
    schedule: t.schedule,
    rooms,
    statsPath: festivus.on(t) ? `/t/${t.code}/day` : `/t/${t.code}/stats/standings`,
    festivus: festivus.on(t),
    // The team phone page, for someone who came by the player link.
    gamedayPath: gameday.on(t) && t.playerKey && String(req.query.key || '') === t.playerKey
      ? `/tp/${t.code}/gameday?key=${t.playerKey}` : null,
  });
});

// --- gameday: team phones (see gameday.js) ----------------------------------
// Let in by the player key, like the player landing page. Everything here is
// refused while the director has gameday off.
function gamedayOr(res, code, key) {
  const t = tournamentOr(res, code); if (!t) return null;
  if (!t.playerKey || String(key || '') !== t.playerKey) { res.status(403).json({ error: 'bad_key' }); return null; }
  if (!gameday.on(t)) { res.status(403).json({ error: 'gameday_off' }); return null; }
  return t;
}
async function gamedayTeams(t) {
  let roster = [];
  try {
    const text = await artifacts.getRoster({ kind: 't', code: t.code });
    if (text) roster = parseQbjRoster(text).teams;
  } catch { /* no roster: the schedule's teams */ }
  return gameday.teamList(t, roster);
}
// The teams a phone can be for, and which already have one.
app.get('/api/tournaments/:code/gameday', ah(async (req, res) => {
  const t = gamedayOr(res, req.params.code, req.query.key); if (!t) return;
  const teams = await gamedayTeams(t);
  res.json({ name: t.name, teams: teams.map((name) => ({ name, taken: !!gameday.phoneOf(t, name) })) });
}));
async function gamedayBetween(t, team) {
  const [data, matches] = await Promise.all([
    statsFor(t.code), artifacts.readAllExports({ kind: 't', code: t.code }).catch(() => [])
  ]);
  return gameday.betweenView(t, team, data?.stats || null, protestRows(matches));
}
app.get('/api/tournaments/:code/gameday/team', ah(async (req, res) => {
  const t = gamedayOr(res, req.params.code, req.query.key); if (!t) return;
  const team = gameday.findTeam(await gamedayTeams(t), req.query.team);
  if (!team) return res.status(404).json({ error: 'no_team' });
  res.set('Cache-Control', 'no-store').json(await gamedayBetween(t, team));
}));

// The director's side: the Gameday tab of the console.
async function gamedayAdmin(t) {
  const connected = new Set([...sock.values()].filter((ctx) => ctx.table?.code === t.code).map((ctx) => gameday.teamKey(ctx.table.team)));
  return {
    ...gameday.adminView(t, await gamedayTeams(t), connected),
    url: `/tp/${t.code}/gameday?key=${store.ensurePlayerKey(t)}`
  };
}
app.get('/api/tournaments/:code/gameday/admin', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json(await gamedayAdmin(t));
}));
// One route for what the tab does: each field is an action, all optional.
app.post('/api/tournaments/:code/gameday/admin', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  const b = req.body || {};
  if (!directorOk(t, b.directorToken)) return res.status(403).json({ error: 'forbidden' });
  let out = { ok: true };
  if (b.times && typeof b.times === 'object') gameday.setTimes(t, b.times);
  if (b.places && typeof b.places === 'object') gameday.setPlaces(t, b.places);
  if (b.push) out = gameday.pushTimes(t, b.push.round, b.push.minutes);
  if (b.move) {
    out = gameday.moveGame(t, b.move.round, b.move.teams, b.move.room);
    if (out.ok) scheduleChanged(t, String(b.move.round));
    for (const rc of out.rooms || []) { const room = store.getRoom(rc); if (room) emitState(room); }
  }
  if (typeof b.message === 'string') out = gameday.addMessage(t, b.message);
  if (b.deleteMessage) gameday.deleteMessage(t, String(b.deleteMessage));
  if (out.error) return res.status(400).json({ error: out.error });
  gamedayNews(t);
  res.json(await gamedayAdmin(t));
}));
// Every room's page, and the team phones, read the schedule again.
function scheduleChanged(t, round) {
  for (const rc of t.roomCodes) io.to(rc).emit('tournament_changed', { code: t.code, round });
  gamedayNews(t);
}

// What each room is doing (round, tossup, pick/ban, finished), for the room
// switcher on every room page. Public, like the room list: no scores, and it
// is built from memory so polling it costs nothing.
app.get('/api/tournaments/:code/room-status', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  const now = Date.now();
  const rooms = {};
  for (const rc of t.roomCodes) {
    const r = store.getRoom(rc);
    if (r) rooms[rc] = store.roomStatus(r, now);
  }
  res.set('Cache-Control', 'no-store').json({ rooms, now });
});

// Director sends a message to the readers of one room (or every room). It
// reaches STAFF sockets only — players never see it — and the last few are
// kept on each room so a moderator who connects later still gets them.
app.post('/api/tournaments/:code/message', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const text = String(req.body?.text ?? '').trim().slice(0, 500);
  if (!text) return res.status(400).json({ error: 'empty_message' });
  const target = String(req.body?.room ?? 'ALL').toUpperCase();
  const targets = target === 'ALL' ? [...t.roomCodes] : [target];
  const message = { text, at: Date.now() };
  let rooms = 0;
  let delivered = 0;
  for (const rc of targets) {
    const room = store.getRoom(rc);
    if (!room || room.tournamentCode !== t.code) continue;
    rooms++;
    room.directorMessages = [...(room.directorMessages || []), message].slice(-5);
    delivered += emitToStaff(room.code, 'director_message', message);
  }
  if (rooms === 0) return res.status(404).json({ error: 'no_matching_rooms' });
  res.json({ ok: true, rooms, delivered });
});

// Toggle the live scoresheet players see in MODAQ-mode rooms.
app.put('/api/tournaments/:code/player-scoresheet', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ playerScoresheet: applyPlayerScoresheet(t, req.body?.enabled !== false) });
});

// Each tournament-wide display toggle, with what the running rooms need to
// hear when it changes. Shared by its own route and the settings page's save.
function eachRoom(t, fn) {
  for (const code of t.roomCodes) { const room = store.getRoom(code); if (room) fn(room); }
}
function applyPlayerScoresheet(t, enabled) {
  const on = store.setPlayerScoresheet(t, enabled);
  // Rooms show or hide the sheet straight away.
  eachRoom(t, emitState);
  return on;
}
function applyScoresheetCategories(t, enabled) {
  const on = store.setScoresheetCategories(t, enabled);
  // Categories only appear (or disappear) on the reader's next game update, so
  // clear them from the sheet the rooms are showing right now.
  eachRoom(t, (room) => {
    if (!on && room.scoresheet) for (const row of room.scoresheet.rows || []) row.category = null;
    emitState(room);
  });
  return on;
}
async function applyBuzzPoints(t, enabled) {
  const on = store.setBuzzPoints(t, enabled);
  // Turning it on mid-tournament shouldn't lose what the running rooms have
  // already collected — they keep the whole log in memory, so flush it now.
  if (on) {
    for (const code of t.roomCodes) {
      const room = store.getRoom(code);
      if (room) await flushBuzzPoints(room).catch(() => {});
    }
  }
  return on;
}
function applyShowQuestions(t, enabled, lag) {
  const out = store.setShowQuestions(t, enabled, lag);
  // Text already on a scoresheet doesn't belong there any more once this is
  // off (or the lag grew), so clear what the rooms are showing.
  eachRoom(t, (room) => {
    if (room.scoresheet) for (const row of room.scoresheet.rows || []) row.question = null;
    emitState(room);
  });
  return out;
}

// Name each tossup's category on that scoresheet. Off by default; the server
// still only releases a category once the room is past the cycle (store's
// category gate), so turning this on mid-round can't reveal anything ahead.
app.put('/api/tournaments/:code/scoresheet-categories', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ scoresheetCategories: applyScoresheetCategories(t, req.body?.enabled === true) });
});

// Collect every room's buzz log for the whole tournament (see store.buzzPoints).
app.put('/api/tournaments/:code/buzz-points', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ buzzPoints: await applyBuzzPoints(t, req.body?.enabled === true) });
}));

// The settings page (the create page, reopened with ?edit=CODE) saves here.
// Only what is safe to change once a tournament exists:
// - Teams vs shootout never changes: rooms, packets and stats are built for one.
// - Packets and the roster have their own tools in the console, and aren't here.
// - Scoring format applies to games started from now on; games already filed
//   keep the format they were read with.
// - Room defaults apply to rooms added from now on. Existing rooms keep their
//   own settings, which their moderator may have changed since.
// Every field is optional: what isn't sent is left as it is.
app.patch('/api/tournaments/:code/settings', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  const b = req.body || {};
  if (!directorOk(t, b.directorToken)) return res.status(403).json({ error: 'forbidden' });
  store.updateTournament(t, {
    name: b.name, date: b.date, listed: b.listed,
    requireReaderAccounts: b.requireReaderAccounts,
    format: b.format, defaults: b.defaults
  });
  if (typeof b.playerScoresheet === 'boolean' && b.playerScoresheet !== (t.playerScoresheet !== false)) {
    applyPlayerScoresheet(t, b.playerScoresheet);
  }
  if (typeof b.scoresheetCategories === 'boolean' && b.scoresheetCategories !== (t.scoresheetCategories === true)) {
    applyScoresheetCategories(t, b.scoresheetCategories);
  }
  if (typeof b.buzzPoints === 'boolean' && b.buzzPoints !== (t.buzzPoints === true)) {
    await applyBuzzPoints(t, b.buzzPoints);
  }
  if (typeof b.showQuestions === 'boolean'
    && (b.showQuestions !== (t.showQuestions === true) || (b.questionLag != null && Number(b.questionLag) !== t.questionLag))) {
    applyShowQuestions(t, b.showQuestions, b.questionLag);
  }
  if (typeof b.playerErrata === 'boolean' && b.playerErrata !== (t.playerErrata === true)) {
    store.setPlayerErrata(t, b.playerErrata);
    eachRoom(t, emitState);   // players' pages show or hide the flag at once
  }
  // The rooms are sent their state below, with the name.
  if (typeof b.playerNotes === 'boolean') store.setPlayerNotes(t, b.playerNotes);
  if (typeof b.playerIdentifiers === 'boolean') store.setPlayerIdentifiers(t, b.playerIdentifiers);
  if (typeof b.powerMargin === 'boolean') store.setPowerMargin(t, b.powerMargin);
  if (typeof b.buzzRank === 'boolean' && b.buzzRank !== (t.buzzRank === true)) {
    store.setBuzzRank(t, b.buzzRank);
    buzzRank.reload(t.code);   // games went by while it was off
  }
  if (typeof b.gameday === 'boolean' && b.gameday !== (t.gameday === true)) {
    gameday.setOn(t, b.gameday);
    gamedayNews(t);
  }
  // Room names (blank: the room shows its code). Only this tournament's rooms.
  if (b.roomNames && typeof b.roomNames === 'object') {
    for (const [rc, name] of Object.entries(b.roomNames)) {
      if (!t.roomCodes.has(String(rc).toUpperCase())) continue;
      const room = store.getRoom(rc);
      if (room) store.setRoomName(room, name);
    }
  }
  // The name shows in every room's tournament strip.
  eachRoom(t, emitState);
  res.json({ ok: true });
}));

// Every buzz attempt in every room of the tournament, including the ones that
// lost to the lock — which exist nowhere else, since MODAQ only ever sees the
// buzz that got the floor. Rooms still in memory are read live so the download
// is current; rooms that have since gone come off disk.
app.get('/api/tournaments/:code/buzz-points', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.setHeader('Content-Disposition', `attachment; filename="klaxon_${t.code}_buzz_points.json"`);
  res.json(await allBuzzAttempts(t));
}));

// The record behind that download (and the file of it in the
// quizbowlbuzzpoints.com zip).
async function allBuzzAttempts(t) {
  const live = new Map();
  for (const code of t.roomCodes) {
    const room = store.getRoom(code);
    if (room) live.set(code, store.fullBuzzExport(room));
  }
  for (const saved of await artifacts.readAllBuzzPoints({ kind: 't', code: t.code })) {
    if (!live.has(saved.room)) live.set(saved.room, saved);
  }
  const buzzes = [];
  for (const rec of live.values()) {
    for (const b of rec.buzzes) buzzes.push({ room: rec.room, roomName: rec.name, ...b });
  }
  buzzes.sort((a, b) => a.at - b.at);
  return {
    format: 'klaxon-tournament-buzzpoints-1',
    tournament: t.code,
    name: t.name,
    rooms: [...live.keys()],
    exportedAt: Date.now(),
    buzzes
  };
}

// Show players each question's full text once the room is done with it, and
// how many questions behind the room to run.
app.put('/api/tournaments/:code/show-questions', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json(applyShowQuestions(t, req.body?.enabled === true, req.body?.lag));
}));

// Turn a tournament into a playtest, or back.
app.put('/api/tournaments/:code/playtest', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const on = store.setPlaytest(t, req.body?.enabled === true);
  // Answer lines appear (or stop appearing) on the next game update, so clear
  // what the rooms are showing right now.
  for (const code of t.roomCodes) {
    const room = store.getRoom(code);
    if (!room) continue;
    if (!on && room.scoresheet) for (const row of room.scoresheet.rows || []) row.answer = null;
    emitState(room);
  }
  res.json({ playtest: on });
}));

// Everything the playtest rooms said about the questions, newest last.
app.get('/api/tournaments/:code/playtest-feedback', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const feedback = [];
  for (const code of t.roomCodes) {
    const room = store.getRoom(code);
    if (room) feedback.push(...playtest.all(room));
  }
  feedback.sort((a, b) => a.at - b.at);
  if (req.query.download === '1') {
    res.setHeader('Content-Disposition', `attachment; filename="klaxon_${t.code}_playtest_feedback.json"`);
  }
  res.json({ tournament: t.code, name: t.name, tags: playtest.FEEDBACK_TAGS, feedback });
}));

// Toggle automatic packet release (see maybeAutoRelease).
app.put('/api/tournaments/:code/auto-release', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ autoRelease: store.setAutoRelease(t, req.body?.enabled === true) });
});

// --- MODAQ artifacts: tournament-scoped (director console) ------------------
// The tournament director uploads the default roster, manages round packets
// centrally, and retrieves every room's exported QBJ + errata. All gated by the
// director token.

function tournamentOr(res, code) {
  const t = store.getTournament(code);
  if (!t) { res.status(404).json({ error: 'not_found' }); return null; }
  return t;
}
function directorOk(t, token) { return token && token === t.directorToken; }

app.put('/api/tournaments/:code/roster', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  if (typeof req.body?.roster !== 'string') return res.status(400).json({ error: 'missing_roster' });
  await artifacts.saveRoster({ kind: 't', code: t.code }, req.body.roster);
  res.json({ ok: true });
}));

app.get('/api/tournaments/:code/roster', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const roster = await artifacts.getRoster({ kind: 't', code: t.code });
  res.json({ roster });
}));

// Director uploads a round packet. Defaults to hidden from moderators (they get
// it once the director makes the round visible).
app.post('/api/tournaments/:code/packets', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const packet = typeof req.body?.packet === 'string' ? req.body.packet : JSON.stringify(req.body?.packet);
  // A team tournament's rounds start hidden until the director releases them.
  // So do a shootout's when it has several rooms (whoever runs it decides what
  // each reads when); with one room, the director is its reader, and an upload
  // is ready for it at once (see packetsAlwaysOpen).
  // A round that is already there keeps its release and tiebreaker settings
  // unless the upload says otherwise: a corrected file shouldn't take a
  // released round away from the moderators.
  const bucket = { kind: 't', code: t.code };
  const exists = (await artifacts.packetOwner(bucket, req.body?.round)).exists;
  const visible = typeof req.body?.visible === 'boolean' ? req.body.visible : exists ? undefined : packetsAlwaysOpen(t);
  const tiebreaker = typeof req.body?.tiebreaker === 'boolean' ? req.body.tiebreaker : exists ? undefined : false;
  const saved = await artifacts.savePacket(bucket, req.body?.round, packet, { visible, tiebreaker, uploadedBy: null, source: req.body?.source });
  // A festivus day may already name it: the rooms it's planned for get it now.
  if (exists || festivus.on(t)) notifyPacketsChanged(t);
  res.json({ ...saved, replaced: exists });
}));

// Games filed for each round (removed ones too: they were played on it), by
// the round's stored name. What Replace and Delete warn about.
async function gamesByRound(bucket) {
  const counts = new Map();
  for (const x of await artifacts.listExports(bucket)) {
    if (x.round == null) continue;
    const name = artifacts._internal.safeName(x.round, 'round');
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return counts;
}

// Director replaces one round's packet with a new file: same name, place,
// release state and tiebreaker setting. Rooms already reading it keep the
// version they loaded until they start the round again.
app.put('/api/tournaments/:code/packets/:round', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const bucket = { kind: 't', code: t.code };
  if (!(await artifacts.packetOwner(bucket, req.params.round)).exists) return res.status(404).json({ error: 'not_found' });
  const packet = typeof req.body?.packet === 'string' ? req.body.packet : JSON.stringify(req.body?.packet);
  let saved;
  try { saved = await artifacts.savePacket(bucket, req.params.round, packet, { uploadedBy: null, source: req.body?.source }); }
  catch (e) { return res.status(400).json({ error: e.message === 'bad_packet' ? 'That file has no tossups.' : 'That file isn\'t a packet (JSON).' }); }
  notifyPacketsChanged(t);
  res.json(saved);
}));

// Director deletes a round's packet. Games played on it stay in the results
// and stats; only the packet goes.
app.delete('/api/tournaments/:code/packets/:round', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const bucket = { kind: 't', code: t.code };
  if (!(await artifacts.packetOwner(bucket, req.params.round)).exists) return res.status(404).json({ error: 'not_found' });
  await artifacts.deletePacket(bucket, req.params.round);
  notifyPacketsChanged(t);
  res.json({ ok: true });
}));

// Director renames a round's packet (see artifacts.renamePacket).
app.put('/api/tournaments/:code/packets/:round/rename', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const r = await artifacts.renamePacket({ kind: 't', code: t.code }, req.params.round, req.body?.to);
  if (r.error) return res.status(r.error === 'not_found' ? 404 : r.error === 'exists' ? 409 : 400).json({ error: r.error });
  notifyPacketsChanged(t);
  res.json(r);
}));

app.get('/api/tournaments/:code/packets', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  // alwaysOpen: a one-room shootout, where every round is the room's whatever
  // its visibility (see packetsAlwaysOpen) — the console says so.
  const bucket = { kind: 't', code: t.code };
  const games = await gamesByRound(bucket).catch(() => new Map());
  const packets = (await artifacts.listPackets(bucket)).map((p) => ({ ...p, games: games.get(p.round) || 0 }));
  // MASSINGER: whether each playing round gets a pick/ban, and what's off about
  // its subcategories, so the director can fix a packet before the day.
  if (t.format?.massinger) {
    await Promise.all(packets.filter((p) => !p.tiebreaker).map(async (p) => {
      try { p.massinger = checkMassingerPacket(JSON.parse(await artifacts.getPacket(bucket, p.round))); }
      catch { /* unreadable: no check */ }
    }));
  }
  // Tossups with no powers in a set that has them, which is nearly always a
  // slip in the packet. Not for a set scored without powers.
  if (readScheme(t.format?.tossupScheme).correct.length > 1) {
    const read = await Promise.all(packets.map((p) => artifacts.getPacket(bucket, p.round).then(JSON.parse).catch(() => null)));
    checkPowers(read).forEach((issues, i) => { if (issues.length) packets[i].powerIssues = issues; });
  }
  res.json({ packets, alwaysOpen: packetsAlwaysOpen(t) });
}));

// Director drags the rounds into order. It's the order moderators see them in
// and the order "release next" walks.
app.put('/api/tournaments/:code/packets-order', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const rounds = req.body?.rounds;
  if (!Array.isArray(rounds)) return res.status(400).json({ error: 'rounds must be a list' });
  res.json({ packets: await artifacts.setPacketOrder({ kind: 't', code: t.code }, rounds.map(String)) });
  notifyPacketsChanged(t);
}));

// Director releases (or re-hides) a round to moderators.
app.put('/api/tournaments/:code/packets/:round/visibility', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const saved = await artifacts.setPacketVisibility({ kind: 't', code: t.code }, req.params.round, !!req.body?.visible);
  res.json(saved);
  notifyPacketsChanged(t);
}));

// Director marks (or unmarks) a round as a tiebreaker-question pool.
app.put('/api/tournaments/:code/packets/:round/tiebreaker', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const saved = await artifacts.setPacketTiebreaker({ kind: 't', code: t.code }, req.params.round, !!req.body?.tiebreaker);
  res.json(saved);
  notifyPacketsChanged(t);
}));

// Director breaks one round into a tiebreaker per tossup. The rounds it makes
// are hidden, so nothing reaches a moderator until the director releases the
// one question a room needs.
app.post('/api/tournaments/:code/packets/:round/split-tiebreakers', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  try {
    const out = await artifacts.splitPacketIntoTiebreakers({ kind: 't', code: t.code }, req.params.round);
    res.json(out);
    notifyPacketsChanged(t);
  } catch (e) {
    if (e.message === 'no_packet') return res.status(404).json({ error: 'No such round.' });
    if (e.message === 'no_tossups') return res.status(400).json({ error: 'That round has no tossups to split.' });
    if (e.message === 'already_single') return res.status(400).json({ error: 'That round is already a single question.' });
    throw e;
  }
}));

// TD view of tiebreaker packets + which questions have been used, by whom.
app.get('/api/tournaments/:code/tiebreakers', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const bucket = { kind: 't', code: t.code };
  const [tossups, usage] = await Promise.all([artifacts.getTiebreakerTossups(bucket), artifacts.getTiebreakerUsage(bucket)]);
  res.json({ tossups, usage });
}));

app.get('/api/tournaments/:code/exports', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const bucket = { kind: 't', code: t.code };
  const [exports, numbers] = await Promise.all([artifacts.listExports(bucket), tournamentRoundNumbers(bucket)]);
  res.json({ exports: exports.map((x) => {
    const number = numbers.get(String(x.round ?? '')) ?? null;
    const downloadName = number && x.teams.length
      ? `${gameFileName({ match_teams: x.teams.map((name) => ({ team: { name } })) }, number)}.qbj` : x.filename;
    return { ...x, number, downloadName };
  }) });
}));

// Round N is the round's place in the director's round order (see
// buzzpointsZip.roundNumbers): what a game's download is named by.
async function tournamentRoundNumbers(bucket) {
  return roundNumbers(await artifacts.listPackets(bucket));
}

// Games numbered by their place in the round's full packet, for anything that
// looks questions up in the stored packet. A MASSINGER room read a packet with
// its bans taken out, so MODAQ's numbers are places in THAT (see
// packetNumbers.js). Stored games keep MODAQ's numbering; this is export-only.
// `matches` are [{ qbj, ... }]; returns them renumbered, plus any game whose
// questions couldn't all be found in its packet.
async function inPacketNumbers(matches, packetsByRound) {
  const boards = new Map();
  const boardFor = async (room, round) => {
    const key = `${room}\u0000${round}`;
    if (!boards.has(key)) boards.set(key, await artifacts.getMassinger(room, round).catch(() => null));
    return boards.get(key);
  };
  const warnings = [];
  const out = [];
  for (const m of matches) {
    let qbj = m?.qbj;
    const round = String(qbj?._round ?? '');
    if (!qbj || typeof qbj !== 'object') { out.push(m); continue; }
    const board = qbj._room ? await boardFor(String(qbj._room), round) : null;
    // Which categories each team banned and protected goes out with the game.
    const record = massingerRecord(board, qbj);
    if (record) qbj = { ...qbj, massinger: record };
    const packet = packetsByRound.get(round);
    if (!packet) { out.push(qbj === m.qbj ? m : { ...m, qbj }); continue; }
    const r = toPacketNumbers(qbj, packet, board);
    if (r.unmatched) {
      warnings.push({ round, room: String(qbj._room ?? ''),
        teams: (qbj.match_teams || []).map((mt) => mt?.team?.name ?? ''),
        questionsNotInPacket: r.unmatched, massinger: !!board });
    }
    out.push(r.qbj === m.qbj ? m : { ...m, qbj: r.qbj });
  }
  return { matches: out, warnings };
}

// Every round's stored packet, by round label (a damaged one is left out).
async function packetsByRoundFor(bucket) {
  const map = new Map();
  for (const p of await artifacts.listPackets(bucket)) {
    try {
      const text = await artifacts.getPacket(bucket, p.round);
      if (text != null) map.set(String(p.round), JSON.parse(text));
    } catch { /* skip a bad packet */ }
  }
  return map;
}

// One game's QBJ as stock MODAQ would have saved it, for buzzpoints and
// anything else built on MODAQ's files: Round_<N>_<team>_<team>.qbj, with
// `packets` naming the packet file it was read from (see gamePacketName). A game from
// a round that isn't one of the tournament's packets (a YellowFruit import)
// keeps its stored name.
async function exportDownload(bucket, filename, text) {
  let qbj;
  try { qbj = JSON.parse(text); } catch { return { name: filename, text }; }
  const round = String(qbj?._round ?? '');
  const list = await artifacts.listPackets(bucket);
  const number = roundNumbers(list).get(round);
  if (!number || !Array.isArray(qbj.match_teams)) return { name: filename, text };
  const source = list.find((p) => String(p.round) === round)?.source;
  ({ matches: [{ qbj }] } = await inPacketNumbers([{ qbj }], await packetsByRoundFor(bucket)));
  return {
    name: `${gameFileName(qbj, number)}.qbj`,
    text: JSON.stringify(buzzpointsGame(qbj, gamePacketName(qbj, round, source)), null, 2)
  };
}

// The director corrects a finished game: it opens in MODAQ in a private
// correction room seeded with the game's own MODAQ copy (from the game
// archive), and every change made there is written back over that game's
// stats file (see the modaq_game handler). Nothing else about the room is
// public: it isn't one of the tournament's rooms, so no player is sent there.
app.post('/api/tournaments/:code/exports/:filename/correct', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const bucket = { kind: 't', code: t.code };
  const text = await artifacts.getExport(bucket, req.params.filename);
  if (text == null) return res.status(404).json({ error: 'No such game.' });
  let match;
  try { match = JSON.parse(text); } catch { return res.status(409).json({ error: 'That game file is unreadable.' }); }
  const gameRoom = String(match._room ?? '').toUpperCase();
  const gameRound = String(match._round ?? '');
  const teamsKey = (match.match_teams || []).map((mt) => String(mt?.team?.name ?? '')).sort().join('|');
  // The archive entry of this very game: same tournament, room, round and teams.
  const candidates = (await artifacts.listArchivedGames()).filter((m) =>
    m.tournament?.code === t.code && String(m.room ?? '').toUpperCase() === gameRoom &&
    String(m.round ?? '') === gameRound && [...(m.teams || [])].sort().join('|') === teamsKey);
  candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  let meta = null, body = null;
  for (const m of candidates) {
    const b = await artifacts.getArchivedBody(m.id);
    if (b?.json) { meta = m; body = b; break; }
  }
  if (!meta) {
    return res.status(409).json({ error: 'This game has no MODAQ copy. Fix it in YellowFruit and import it again.' });
  }
  const room = store.createRoom({
    name: `Correction: ${(meta.teams || []).join(' vs ') || gameRoom} (round ${gameRound})`.slice(0, 60),
    settings: { modaqMode: true, modaqLite: true }
  });
  room.modaqState = { seq: 1, round: 'lite', json: body.json, by: null, at: Date.now() };
  await artifacts.saveModaqState(room.code, room.modaqState);
  // Scoring here edits the archived game in place (as /reopen does)...
  room.archive = { id: meta.id, round: 'lite', teamsKey: [...(meta.teams || [])].sort().join('|'),
    startedAt: meta.startedAt, accounts: [], events: 1, continues: true };
  // ...and the tournament's stats file for it.
  room.correctionOf = { tournament: t.code, room: gameRoom, round: gameRound, filename: req.params.filename };
  store.persistNow(room);
  res.json({ code: room.code, readerToken: room.readerToken });
}));

// Director takes a game out of the stats (or puts it back). See setExportRemoved.
app.put('/api/tournaments/:code/exports/:filename/removed', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  try {
    const out = await artifacts.setExportRemoved({ kind: 't', code: t.code }, req.params.filename, req.body?.removed === true);
    buzzRank.reload(t.code);
    res.json(out);
  } catch (e) {
    if (e.message === 'no_export') return res.status(404).json({ error: 'No such game.' });
    throw e;
  }
}));

app.get('/api/tournaments/:code/exports/:filename', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const bucket = { kind: 't', code: t.code };
  const text = await artifacts.getExport(bucket, req.params.filename);
  if (text == null) return res.status(404).json({ error: 'not_found' });
  const out = await exportDownload(bucket, req.params.filename, text);
  res.setHeader('Content-Disposition', `attachment; filename="${out.name.replace(/["\\\r\n]/g, '')}"`);
  res.type('application/json').send(out.text);
}));

app.get('/api/tournaments/:code/errata', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ errata: await artifacts.getErrata({ kind: 't', code: t.code }) });
}));

// Import a YellowFruit file: games the director fixed locally in YF override
// the matching synced exports (same round + same teams); games we've never
// seen are added under a synthetic "YF" room.
app.post('/api/tournaments/:code/yf-import', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  let fileObj = req.body?.yft;
  if (typeof fileObj === 'string') {
    try { fileObj = JSON.parse(fileObj); } catch { return res.status(400).json({ error: 'not_json' }); }
  }
  let games;
  try { games = parseYellowFruit(fileObj); }
  catch { return res.status(400).json({ error: 'bad_yf_file' }); }
  if (games.length === 0) return res.status(400).json({ error: 'no_games_in_file' });

  const bucket = { kind: 't', code: t.code };
  const [existing, structure, packets] = await Promise.all([
    artifacts.readAllExports(bucket, { includeRemoved: true }),
    artifacts.getStructure(bucket).catch(() => null), artifacts.listPackets(bucket)]);
  const plan = planImport(games, existing, {
    labels: [...packets.map((p) => p.round), ...(t.schedule || []).map((r) => r.round)],
    // (Numbered as the .yft export numbers them: from the games in the stats.)
    roundNumbers: computeStats(await artifacts.readAllExports(bucket), structure).roundNumbers
  });
  let updated = 0, added = 0, unchanged = 0;
  for (const step of plan) {
    if (step.action === 'same') { unchanged++; continue; }
    await artifacts.saveExport(bucket, {
      room: step.room, round: step.round,
      qbj: { ...step.match, _yfImported: true },
      inProgress: false, at: Date.now()
    });
    if (step.action === 'update') updated++; else added++;
  }
  buzzRank.reload(t.code);
  res.json({ updated, added, unchanged });
}));

// Protests lodged in MODAQ, with whether each can still change its game's
// result (pending while live, then matters/moot once the game is final,
// or the director's upheld/denied ruling).
app.get('/api/tournaments/:code/protests', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const matches = await artifacts.readAllExports({ kind: 't', code: t.code });
  res.json({ protests: protestRows(matches) });
}));

// Protests players have just lodged in this tournament's rooms — before any
// moderator records them in MODAQ (which is when they reach the list above).
// The console polls this to notify the director.
app.get('/api/tournaments/:code/room-protests', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const since = Number(req.query.since) || 0;
  const out = [];
  for (const rc of t.roomCodes) {
    const room = store.getRoom(rc);
    for (const p of room?.protests || []) {
      if (p.at <= since || p.status === 'dismissed') continue;
      const ground = protests.PROTEST_REASONS.find((r) => r.id === p.reason);
      out.push({ id: p.id, room: room.code, roomName: room.name || '', round: p.round, cycle: p.cycle, part: p.part || 'tossup',
        byTeam: p.byTeam, byName: p.byName, reason: ground ? `${ground.label}${ground.rule ? ` (ACF ${ground.rule})` : ''}` : '', at: p.at });
    }
  }
  out.sort((a, b) => a.at - b.at);
  res.json({ protests: out, now: Date.now() });
});

// The director rules on a protest: upheld (with per-team point adjustments
// that correct the game score in stats), denied, or cleared (status null).
app.put('/api/tournaments/:code/protests/ruling', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const { room, round, type, question, part, team, status, note, adjustments } = req.body || {};

  // A director may name an ACF resolution instead of typing numbers, in which
  // case the score change is worked out from the match itself — undoing a
  // cycle means finding every buzz on it, the neg the protesting team took,
  // whatever the other team scored answering after them, and the bonus that
  // followed. That is the arithmetic this exists to get right.
  let applied = { status, adjustments, resolution: null, gameplay: [] };
  if (req.body?.resolution) {
    const match = await artifacts.getMatch({ kind: 't', code: t.code }, room, round);
    if (match == null) return res.status(404).json({ error: 'match_not_found' });
    const out = resolution.plan(match, { type, question, part, team }, req.body.resolution, { award: req.body?.award });
    if (out.error) return res.status(400).json({ error: out.error });
    applied = {
      status: out.status,
      adjustments: out.adjustments,
      resolution: out.resolution.id,
      gameplay: out.gameplay
    };
  }

  const ruling = await artifacts.setProtestRuling({ kind: 't', code: t.code },
    { room, round, type, question, part, team, note, ...applied });
  if (ruling == null) return res.status(404).json({ error: 'match_not_found' });
  res.json({ ruling });
}));

// What a resolution WOULD do, before the director commits to it: the point
// changes worked out from the match record, and what would still have to be
// played. Read-only — the arithmetic is the part a director gets wrong by hand,
// so it is shown rather than trusted (see resolution.js).
app.post('/api/tournaments/:code/protests/preview', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const match = await artifacts.getMatch({ kind: 't', code: t.code }, req.body?.room, req.body?.round);
  if (match == null) return res.status(404).json({ error: 'match_not_found' });
  const out = resolution.plan(match, {
    type: req.body?.type, question: req.body?.question, part: req.body?.part, team: req.body?.team
  }, req.body?.resolution, { award: req.body?.award });
  if (out.error) return res.status(400).json({ error: out.error });
  res.json(out);
}));

// Bring the teams back to play what an upheld protest left owing. Returns the
// room and the links to hand out — the reader's, and one per team.
app.post('/api/tournaments/:code/protests/replay', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const match = await artifacts.getMatch({ kind: 't', code: t.code }, req.body?.room, req.body?.round);
  if (match == null) return res.status(404).json({ error: 'match_not_found' });

  const protest = {
    type: req.body?.type, question: req.body?.question, part: req.body?.part, team: req.body?.team
  };
  const out = resolution.plan(match, protest, req.body?.resolution, { award: req.body?.award });
  if (out.error) return res.status(400).json({ error: out.error });
  if (!out.gameplay.length) return res.status(400).json({ error: 'nothing_to_play' });

  const teams = (Array.isArray(match.match_teams) ? match.match_teams : [])
    .map((mt) => String(mt?.team?.name ?? '').trim()).filter(Boolean);
  const room = store.createReplayRoom({
    tournamentCode: t.code, round: req.body?.round, teams, gameplay: out.gameplay, protest
  });
  res.json({
    room: room.code,
    readerToken: room.readerToken,
    reader: `/modaq?room=${room.code}`,
    players: `/r/${room.code}`,
    gameplay: out.gameplay
  });
}));

// The resolutions a director may choose from, with the rule each comes from.
app.get('/api/protest-resolutions', (_req, res) => res.json({ resolutions: resolution.RESOLUTIONS }));

// One-click "download all stats": every match's QBJ plus errata, bundled into a
// single JSON file the director can save.
app.get('/api/tournaments/:code/stats', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const bucket = { kind: 't', code: t.code };
  const [matches, errata] = await Promise.all([
    artifacts.readAllExports(bucket),
    artifacts.getErrata(bucket)
  ]);
  const body = JSON.stringify(
    { tournament: t.code, name: t.name, generatedAt: Date.now(), matches, errata },
    null, 2
  );
  res.setHeader('Content-Disposition', `attachment; filename="${t.code}-stats.json"`);
  res.type('application/json').send(body);
}));

// The whole tournament as a YellowFruit file (.yft) that File > Open takes:
// teams and players, phases and rounds, every final game (see yft.js).
// Built from the roster, the phases and the final games; the director's
// download and the report zip both use it.
async function yftFor(t) {
  const bucket = { kind: 't', code: t.code };
  const [matches, structure, roster] = await Promise.all([
    artifacts.readAllExports(bucket),
    artifacts.getStructure(bucket).catch(() => null),
    artifacts.getRoster(bucket).catch(() => null)
  ]);
  // The stored roster is a registration QBJ, in any of the shapes qbjroster.js takes.
  let reg = null;
  try { reg = { registrations: (roster && registrationsOf(JSON.parse(roster))) || [] }; } catch { reg = null; }
  return buildYft(t, computeStats(matches, structure), reg);
}

app.get('/api/tournaments/:code/yellowfruit.yft', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const file = await yftFor(t);
  const name = String(t.name || t.code).replace(/[\\/:*?"<>|]+/g, '').trim() || t.code;
  res.setHeader('Content-Disposition', `attachment; filename="${name}.yft"`);
  res.type('application/json').send(JSON.stringify(file, null, 2));
}));

// --- MODAQ artifacts: room-scoped (the moderator's reader page) -------------
// Everything the embedded MODAQ reader needs, keyed to the room's bucket (its
// tournament's, or its own). Gated by the room's staff token (or director
// token). Reads are token-gated too, so players can't fetch the packet answers.

function roomOr(res, code) {
  const room = store.getRoom(code);
  if (!room) { res.status(404).json({ error: 'not_found' }); return null; }
  return room;
}
const reqToken = (req) => req.body?.token || req.query.token;
const reqSession = (req) => req.body?.sessionToken || req.query.sessionToken;

// When a room's tournament requires reader accounts, accessing its centralized
// packets additionally needs a director-approved account session.
async function readerAccessOk(room, sessionToken) {
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  if (!t || !t.requireReaderAccounts) return true;
  const account = accounts.accountForSession(sessionToken);
  if (!account) return false;
  const status = await artifacts.memberStatus({ kind: 't', code: t.code }, account.id);
  return status === 'approved';
}
const ACCESS_DENIED = { error: 'account_not_approved' };

app.get('/api/rooms/:code/roster', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  if (!(await roomModOk(room, reqToken(req), reqSession(req)))) return res.status(403).json({ error: 'forbidden' });
  if (!(await readerAccessOk(room, reqSession(req)))) return res.status(403).json(ACCESS_DENIED);
  res.json({ roster: await artifacts.getRoster(store.bucketForRoom(room)) });
}));

// The room's BUZZER roster: staff upload a QBJ registration file (or, with no
// `qbj` body, pull the tournament's central roster) so each connected buzzer can
// be labelled with the real player behind it. Parsed here rather than in the
// browser so both paths share one parser and every client sees the same teams.
app.put('/api/rooms/:code/buzzer-roster', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  if (!(await roomModOk(room, reqToken(req), reqSession(req)))) return res.status(403).json({ error: 'forbidden' });
  let source = req.body?.qbj;
  if (source == null) {
    if (!(await readerAccessOk(room, reqSession(req)))) return res.status(403).json(ACCESS_DENIED);
    source = await artifacts.getRoster(store.bucketForRoom(room));
    if (source == null) return res.status(404).json({ error: 'no_tournament_roster' });
  }
  let roster;
  try { roster = parseQbjRoster(source); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  store.setRoster(room, roster);
  emitState(room);
  res.json({ roster: store.publicState(room).roster });
}));

// A game, everything about it, as one JSON document (see gameState.js): the
// score, team and player lines, every tossup and bonus with its text, buzz
// points and the room's buzz log. The room's current game, or ?round=. It
// carries the questions, so only the room's staff (reader link token, or an
// approved moderator's sessionToken) or the tournament's director
// (directorToken) may have it.
// Also readable with a read-only API key (?key=, or "Authorization: Bearer"):
// the tournament's, which the director makes on the console, or a room's
// outside a tournament, which its moderator makes in the room's options. A key
// reads game data and nothing else, from any site (an overlay page fetches it
// straight from the browser).
const apiKeyOf = (req) => {
  const h = String(req.headers.authorization || '');
  return String(req.query.key || (h.toLowerCase().startsWith('bearer ') ? h.slice(7) : '')).trim();
};
const gameApiCors = (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
};
app.options(['/api/rooms/:code/game', '/api/tournaments/:code/games'], gameApiCors);

// A key's question mode, if this key opens this room: 'live' | 'after' | null.
function apiKeyMode(room, key) {
  if (!key) return null;
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  if (t?.api?.key && key === t.api.key) return t.api.questions;
  if (t?.api?.roomKeys?.[room.code] && key === t.api.roomKeys[room.code]) return t.api.questions;
  if (!room.tournamentCode && room.api?.key && key === room.api.key) return room.api.questions;
  return null;
}

// One room's game as gameState.js builds it, or { error, status }. Answers for
// the same game and question mode are reused for a second, so a page polling
// it every second (or ten of them) costs one build.
const gameCache = new Map();
async function gameStateFor(room, round, mode) {
  round = String(round ?? room.liveGame?.round ?? room.sheet?.round ?? room.modaqState?.round ?? '');
  if (!round) return { error: 'no_game', status: 404 };
  const ck = `${room.code}\u0000${round}\u0000${mode}`;
  const hit = gameCache.get(ck);
  if (hit && Date.now() - hit.at < 1000) return hit.body;
  const bucket = store.bucketForRoom(room);
  const stored = await artifacts.getRoomRoundExport(bucket, room.code, round);
  if (!stored) return { error: 'no_game', status: 404, round };
  let packet = null;
  try { const text = await artifacts.getPacket(bucket, round); packet = text ? JSON.parse(text) : null; } catch { packet = null; }
  let qbj = stored;
  if (packet) {
    try { qbj = (await inPacketNumbers([{ qbj: stored }], new Map([[round, packet]]))).matches[0].qbj; } catch { qbj = stored; }
  }
  const since = Number(stored._startedAt) || 0;
  const log = store.fullBuzzExport(room).buzzes
    .filter((b) => (b.round != null ? String(b.round) === round : b.at >= since));
  const body = buildGameState({ qbj, packet, buzzLog: log, room, status: store.roomStatus(room, Date.now()), questions: mode });
  gameCache.set(ck, { at: Date.now(), body });
  if (gameCache.size > 500) gameCache.delete(gameCache.keys().next().value);
  return body;
}

app.get('/api/rooms/:code/game', gameApiCors, ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  res.setHeader('Cache-Control', 'no-store');
  const keyMode = apiKeyMode(room, apiKeyOf(req));
  let rounds = keyMode ? ALL_ROUNDS : null;
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  if (!rounds && t && directorOk(t, req.query.directorToken)) rounds = ALL_ROUNDS;
  if (!rounds) rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  const round = req.query.round ?? null;
  if (round != null && !roundAllowed(rounds, round)) return res.status(403).json({ error: 'not_your_round' });
  const body = await gameStateFor(room, round, keyMode || 'live');
  if (body.error) return res.status(body.status || 404).json({ error: body.error, round: body.round });
  if (!roundAllowed(rounds, body.round)) return res.status(403).json({ error: 'not_your_round' });
  res.json(body);
}));

// Every room's current game in a tournament, for a key (or the director).
app.get('/api/tournaments/:code/games', gameApiCors, ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  res.setHeader('Cache-Control', 'no-store');
  const key = apiKeyOf(req);
  const mode = t.api?.key && key === t.api.key ? t.api.questions : directorOk(t, req.query.directorToken) ? 'live' : null;
  if (!mode) return res.status(403).json({ error: 'forbidden' });
  const rooms = [];
  for (const rc of t.roomCodes) {
    const room = store.getRoom(rc);
    if (!room) continue;
    const game = await gameStateFor(room, null, mode).catch(() => ({ error: 'failed' }));
    rooms.push({ code: rc, name: room.name, status: store.roomStatus(room, Date.now()), game: game.error ? null : game });
  }
  res.json({ tournament: { code: t.code, name: t.name }, questions: mode, rooms, at: Date.now() });
}));

// --- Swiss pairing (director only; off unless the format turns it on) -------
// Rounds 1..swissRounds are paired from the standings; the rounds after them
// are the playoff bracket. A published round is written into the schedule,
// which every room and page already follows.
const PLAYOFF_NAMES = { 1: ['Final'], 2: ['Semifinals', 'Final'], 3: ['Quarterfinals', 'Semifinals', 'Final'],
  4: ['Round of 16', 'Quarterfinals', 'Semifinals', 'Final'] };
async function swissContext(t) {
  const bucket = { kind: 't', code: t.code };
  let teams = [];
  try { const text = await artifacts.getRoster(bucket); if (text) teams = parseQbjRoster(text).teams; } catch { teams = []; }
  const st = store.swissState(t);
  const f = t.format || {};
  const N = f.swissRounds || 5;
  const pf = f.playoffFormat || 'none';
  const size = pf === 'single' ? (f.playoffSize || 0) : 0;
  const swissLabels = Array.from({ length: N }, (_, i) => String(i + 1));
  const results = (await artifacts.readAllExports(bucket)).map((m) => swiss.matchResult(m.qbj));
  const swissSet = new Set(swissLabels);
  const finalSwiss = results.filter((g) => g.final && swissSet.has(g.round));
  const byes = {};
  for (const r of swissLabels) { const b = st.published[r]?.bye; if (b) byes[b] = (byes[b] || 0) + 1; }
  const rows = swiss.rank(swiss.standings(teams, finalSwiss, byes));
  const swissPlayed = new Set(finalSwiss.map((g) => swiss.pairKey(g.teams[0], g.teams[1])));
  const played = new Set(swissPlayed);
  for (const r of swissLabels) for (const p of st.published[r]?.pairings || []) played.add(swiss.pairKey(p.teams[0], p.teams[1]));
  const same = (a, b) => a.length === 2 && b.length === 2 && swiss.pairKey(a[0], a[1]) === swiss.pairKey(b[0], b[1]);
  // A published game's result: the saved game for those two teams that round.
  const gameFor = (round, pair) => results.filter((g) => g.round === String(round) && same(g.teams, pair))
    .sort((a, b) => Number(b.final) - Number(a.final))[0] || null;
  const rooms = [...t.roomCodes].map((code) => ({ code, name: store.describeRoom(code)?.name || code }));
  const active = rows.filter((x) => !st.dropped.includes(x.name));

  // The playoff rounds after the Swiss ones.
  let playoffLabels = [], rr = null, finals = [];
  const labels = {};
  if (pf === 'single') {
    const count = swiss.playoffRoundCount(size);
    playoffLabels = Array.from({ length: count }, (_, i) => String(N + i + 1));
    playoffLabels.forEach((r, i) => { labels[r] = `${PLAYOFF_NAMES[count]?.[i] || 'Playoffs'} (round ${r})`; });
  } else if (pf === 'roundrobin') {
    // The plan stored when the first playoff round was published; until then,
    // the plan today's standings would give.
    rr = st.playoff?.format === 'roundrobin' ? st.playoff
      : { format: 'roundrobin', ...swiss.planRoundRobin(active.map((x) => x.name), f.playoffTier || 6,
        { carryover: f.playoffCarryover !== false, played: swissPlayed }) };
    const R = rr.rounds.length;
    playoffLabels = Array.from({ length: R }, (_, i) => String(N + i + 1));
    playoffLabels.forEach((r, i) => { labels[r] = `Playoffs ${i + 1} of ${R} (round ${r})`; });
    if (f.championship && f.championship !== 'none') {
      finals = [String(N + R + 1)];
      if (f.championship === 'advantaged') finals.push(String(N + R + 2));
      labels[finals[0]] = f.championship === 'advantaged' ? `Final, game 1 (round ${finals[0]})` : `Final (round ${finals[0]})`;
      if (finals[1]) labels[finals[1]] = `Final, game 2 (round ${finals[1]})`;
    }
  }
  const label = (r) => (Number(r) <= N ? `Round ${r}` : labels[String(r)] || `Round ${r}`);
  const status = (round, pair, room) => {
    const g = gameFor(round, pair);
    // (In the pairing's order: the game may have the teams the other way round.)
    if (g?.final) return { state: 'saved', winner: g.winner, score: pair.map((n) => g.points[g.teams.indexOf(n)] ?? 0) };
    const live = g || (store.getRoom(room)?.liveGame && String(store.getRoom(room).liveGame.round) === String(round));
    return { state: live ? 'live' : 'waiting' };
  };
  // A round-robin tier's standings: its playoff games, plus (with carryover)
  // the Swiss games tiermates played each other.
  const tierRank = (tier) => {
    const inTier = new Set(tier.teams);
    const rrSet = new Set(playoffLabels);
    const carry = rr?.carryover ?? (f.playoffCarryover !== false);
    const games = results.filter((g) => g.final && g.teams.length === 2 && g.teams.every((n) => inTier.has(n))
      && (rrSet.has(g.round) || (carry && swissSet.has(g.round))));
    const seedOf = Object.fromEntries(rows.map((x, i) => [x.name, i + 1]));
    return swiss.rank(swiss.standings(tier.teams.map((n) => ({ name: n, seed: seedOf[n] || 999 })), games));
  };
  const ctx = { t, st, N, pf, size, teams, rows, active, played, swissPlayed, swissLabels, playoffLabels, finals, rr, rooms, gameFor, label, status, tierRank };
  // Whether the round robin is done (every game published and saved), and what
  // the final then needs.
  const roundDone = (r) => !!st.published[r] && st.published[r].pairings.every((p) => gameFor(r, p.teams)?.final);
  // (Carryover can cover every game there was to play: then it is done when
  // the Swiss rounds are.)
  ctx.rrDone = () => pf === 'roundrobin' && (playoffLabels.length ? !!st.playoff && playoffLabels.every(roundDone)
    : !!rr.tiers?.length && swissLabels.every(roundDone));
  ctx.decision = () => (ctx.rrDone() && rr.tiers?.length ? swiss.finalDecision(tierRank(rr.tiers[0]), f.championship) : null);
  const winnerOf = (r) => { const p = st.published[r]?.pairings?.[0]; const g = p && gameFor(r, p.teams); return g?.final ? g.winner : null; };
  // Who won it all, once that is settled on the buzzer or in the standings.
  ctx.champion = () => {
    if (pf === 'single') return playoffLabels.length ? winnerOf(playoffLabels.at(-1)) : null;
    const d = ctx.decision();
    if (!d) return null;
    if (!d.needed) return d.champion;
    const first = winnerOf(finals[0]);
    return !d.advantaged || first === d.leader ? first : winnerOf(finals[1]);
  };
  // What has to finish before a final can be set up, or null.
  ctx.finalWaits = (r) => {
    if (!finals.includes(String(r))) return null;
    if (!ctx.rrDone()) return 'playoffs_unfinished';
    return String(r) === finals[1] && !roundDone(finals[0]) ? 'bracket_waiting' : null;
  };
  // A final round that won't be played: no final needed, or the leader
  // already won game 1 of an advantaged final.
  ctx.skip = (r) => {
    if (!finals.includes(String(r))) return null;
    const d = ctx.decision();
    if (!d) return null;
    if (!d.needed) return `${d.champion} wins the top tier by ${d.lead || 2}+ games: no final needed.`;
    if (String(r) === finals[1]) {
      if (!d.advantaged) return 'One final game decides it.';
      const g1 = st.published[finals[0]]?.pairings?.[0];
      const res = g1 && gameFor(finals[0], g1.teams);
      if (res?.final && res.winner === d.leader) return `${d.leader} won game 1: champion.`;
    }
    return null;
  };
  ctx.allLabels = () => [...swissLabels, ...playoffLabels, ...finals];
  return ctx;
}

function swissRoundView(ctx, round) {
  const pub = ctx.st.published[round];
  const pairings = (pub?.pairings || []).map((p) => ({ ...p, roomName: ctx.rooms.find((r) => r.code === p.room)?.name || p.room,
    status: ctx.status(round, p.teams, p.room) }));
  const saved = pairings.filter((p) => p.status.state === 'saved').length;
  const r = Number(round);
  const kind = r <= ctx.N ? 'swiss' : ctx.finals.includes(String(round)) ? 'final' : 'playoff';
  return { round, label: ctx.label(round), kind, published: !!pub, skip: pub ? null : ctx.skip(round),
    at: pub?.at || null, bye: pub?.bye || null, notes: pub?.notes || [], pairings,
    progress: { saved, total: pairings.length, started: pairings.some((p) => p.status.state !== 'waiting') } };
}

// The pairings Klaxon proposes for a round (nothing is saved).
function swissProposal(ctx, round) {
  const r = Number(round);
  const all = ctx.allLabels();
  if (!all.includes(String(r))) return { error: 'no_such_round' };
  if (r > 1 && !ctx.st.published[String(r - 1)]) return { error: 'previous_not_published' };
  const prevView = r > 1 ? swissRoundView(ctx, String(r - 1)) : null;
  const unsaved = prevView ? prevView.pairings.filter((p) => p.status.state !== 'saved').map((p) => ({ room: p.roomName, teams: p.teams })) : [];
  const active = ctx.active;
  let games, bye = null, notes = [], seeds = null, playoff = null;
  if (r <= ctx.N) {
    if (active.length < 2) return { error: 'no_teams' };
    const res = swiss.pairRound(active, ctx.played, {
      firstRound: r === 1, round1: ctx.t.format?.swissRound1, avoidSchool: true, seedText: `${ctx.t.code}:${r}`,
    });
    games = res.pairs.map((teams) => ({ teams }));
    ({ bye, notes } = res);
  } else if (ctx.pf === 'single') {
    const k = r - ctx.N - 1;
    if (k === 0) {
      if (active.length < ctx.size) return { error: 'too_few_teams', need: ctx.size };
      seeds = active.slice(0, ctx.size).map((x) => x.name);
      games = swiss.playoffPairs(seeds, ctx.size, null).pairs.map((teams) => ({ teams }));
    } else {
      const prev = ctx.st.published[String(r - 1)].pairings;
      const res = swiss.playoffPairs(ctx.st.seeds || [], ctx.size, prev, (teams) => {
        const g = ctx.gameFor(r - 1, teams);
        return g?.final ? g.winner : null;
      });
      if (res.missing.length) return { error: 'bracket_waiting', missing: res.missing };
      games = res.pairs.map((teams) => ({ teams }));
    }
  } else if (ctx.pf === 'roundrobin' && ctx.playoffLabels.includes(String(r))) {
    const k = r - ctx.N - 1;
    if (k === 0) {
      // Tiers are drawn from the standings now, and kept from here on.
      const plan = swiss.planRoundRobin(active.map((x) => x.name), ctx.t.format?.playoffTier || 6,
        { carryover: ctx.t.format?.playoffCarryover !== false, played: ctx.swissPlayed });
      playoff = { format: 'roundrobin', tierSize: ctx.t.format?.playoffTier || 6, carryover: ctx.t.format?.playoffCarryover !== false, ...plan };
      games = (plan.rounds[0] || []).map((g) => ({ teams: g.teams, tier: g.tier }));
      notes = plan.tiers.map((tr) => `${tr.name}: ${tr.teams.join(', ')}`);
      if (plan.carried.length) notes.push(`Carried over from the Swiss rounds: ${plan.carried.map((c) => c.teams.join(' v ')).join('; ')}.`);
    } else {
      games = (ctx.rr.rounds[k] || []).map((g) => ({ teams: g.teams, tier: g.tier }));
    }
  } else if (ctx.finals.includes(String(r))) {
    if (ctx.finalWaits(r)) return { error: ctx.finalWaits(r) };
    const skip = ctx.skip(r);
    if (skip) return { error: 'no_final_needed', detail: skip };
    const d = ctx.decision();
    // Nothing to play before the final (all carried over): the tiers are fixed here.
    if (!ctx.st.playoff) playoff = { ...ctx.rr, tierSize: ctx.t.format?.playoffTier || 6, carryover: ctx.t.format?.playoffCarryover !== false };
    games = [{ teams: d.teams, tier: ctx.rr.tiers[0].name }];
    notes = [d.advantaged
      ? `Advantaged final: ${d.leader} finished a game ahead, so ${d.challenger} has to win twice.`
      : 'One game decides the championship.'];
  } else {
    return { error: 'no_such_round' };
  }
  if (games.length > ctx.rooms.length) return { error: 'not_enough_rooms', need: games.length, have: ctx.rooms.length };
  const byName = Object.fromEntries(ctx.rows.map((x) => [x.name, x]));
  const seedOf = (name) => (seeds || ctx.st.seeds || []).indexOf(name) + 1 || null;
  return {
    round: String(r), label: ctx.label(r), kind: r <= ctx.N ? 'swiss' : 'playoff',
    pairings: games.map((g, i) => ({ room: ctx.rooms[i].code, roomName: ctx.rooms[i].name, teams: g.teams, tier: g.tier,
      records: g.teams.map((n) => (byName[n] ? swiss.record(byName[n]) : '')),
      seeds: ctx.pf === 'single' && r > ctx.N ? g.teams.map(seedOf) : undefined })),
    bye, notes, seeds, playoff, unsaved,
  };
}

const swissStandingsView = (ctx) => ctx.rows.map((x, i) => ({ rank: i + 1, name: x.name, record: swiss.record(x),
  wins: x.wins, losses: x.losses, ties: x.ties, games: x.games, byes: x.byes, pp20: x.pp20, oppWins: x.oppWins,
  dropped: ctx.st.dropped.includes(x.name) }));

app.get('/api/tournaments/:code/swiss', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const ctx = await swissContext(t);
  const rounds = ctx.allLabels().map((r) => swissRoundView(ctx, r));
  const next = rounds.find((r) => !r.published && !r.skip) || null;
  const prev = next ? rounds.find((r) => r.round === String(Number(next.round) - 1)) : null;
  const f = t.format || {};
  // The round robin's tiers, each with its standings, once they are drawn.
  const tiers = ctx.pf === 'roundrobin' && (ctx.st.playoff || ctx.rrDone()) ? ctx.rr.tiers.map((tr) => ({
    name: tr.name, standings: ctx.tierRank(tr).map((x, i) => ({ rank: i + 1, name: x.name, record: swiss.record(x), pp20: x.pp20 })),
  })) : null;
  res.json({
    enabled: f.swiss === true, rounds: ctx.N, playoffFormat: ctx.pf, playoffSize: ctx.size,
    playoffTier: f.playoffTier || 6, playoffCarryover: f.playoffCarryover !== false, championship: f.championship || 'none',
    round1: f.swissRound1 || 'seeded',
    teams: ctx.teams.length, suggestedRounds: swiss.suggestRounds(ctx.teams.length - ctx.st.dropped.length),
    roomsNeeded: Math.floor((ctx.teams.length - ctx.st.dropped.length) / 2), rooms: ctx.rooms,
    standings: swissStandingsView(ctx), schedule: rounds.filter((r) => r.published || !r.skip), next: next?.round || null,
    nextReady: !next || next.round === '1' || !prev || prev.progress.saved === prev.progress.total,
    seeds: ctx.st.seeds || null, dropped: ctx.st.dropped, tiers,
    champion: ctx.champion(),
    // Whether the next round could be paired with games still unsaved: never a final.
    canForce: !next || !ctx.finals.includes(next.round),
    finished: !next && rounds.length > 0,
  });
}));

app.post('/api/tournaments/:code/swiss/preview', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  if (t.format?.swiss !== true) return res.status(400).json({ error: 'swiss_off' });
  const ctx = await swissContext(t);
  if (ctx.st.published[String(req.body?.round)]) return res.status(409).json({ error: 'already_published' });
  const p = swissProposal(ctx, req.body?.round);
  if (p.error) return res.status(400).json(p);
  res.json(p);
}));

// Publish a round: the TD's pairings (as previewed, maybe swapped) become the
// schedule's rows for that round, and every room is told.
app.post('/api/tournaments/:code/swiss/publish', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  const b = req.body || {};
  if (!directorOk(t, b.directorToken)) return res.status(403).json({ error: 'forbidden' });
  if (t.format?.swiss !== true) return res.status(400).json({ error: 'swiss_off' });
  const ctx = await swissContext(t);
  const round = String(b.round ?? '');
  const r = Number(round);
  if (!ctx.allLabels().includes(round)) return res.status(400).json({ error: 'no_such_round' });
  if (ctx.st.published[round]) return res.status(409).json({ error: 'already_published' });
  if (r > 1 && !ctx.st.published[String(r - 1)]) return res.status(400).json({ error: 'previous_not_published' });
  if (ctx.finalWaits(round)) return res.status(400).json({ error: ctx.finalWaits(round) });
  if (ctx.skip(round)) return res.status(400).json({ error: 'no_final_needed', detail: ctx.skip(round) });
  const known = new Set(ctx.teams.map((x) => x.name));
  const roomCodes = new Set(ctx.rooms.map((x) => x.code));
  const seen = new Set(), usedRooms = new Set();
  const pairings = [];
  for (const p of Array.isArray(b.pairings) ? b.pairings : []) {
    const teams = (Array.isArray(p?.teams) ? p.teams : []).map(String);
    const room = String(p?.room ?? '').toUpperCase();
    if (teams.length !== 2 || teams[0] === teams[1]) return res.status(400).json({ error: 'bad_pairing', pairing: p });
    for (const n of teams) {
      if (!known.has(n)) return res.status(400).json({ error: 'unknown_team', team: n });
      if (seen.has(n)) return res.status(400).json({ error: 'team_twice', team: n });
      seen.add(n);
    }
    if (!roomCodes.has(room) || usedRooms.has(room)) return res.status(400).json({ error: 'bad_room', room });
    usedRooms.add(room);
    pairings.push({ room, teams });
  }
  if (!pairings.length) return res.status(400).json({ error: 'no_pairings' });
  const bye = r <= ctx.N && b.bye && known.has(String(b.bye)) && !seen.has(String(b.bye)) ? String(b.bye) : null;
  // The first playoff round fixes the bracket's seeds or the round robin's
  // tiers, worked out here again from the standings (never from the page).
  let seeds = null, playoff = null;
  if (r === ctx.N + 1) {
    const p = swissProposal(ctx, round);
    if (ctx.pf === 'single') {
      seeds = (Array.isArray(b.seeds) ? b.seeds.map(String) : []).filter((n) => known.has(n));
      if (seeds.length !== ctx.size) seeds = p.seeds || null;
    }
    if (ctx.pf === 'roundrobin') playoff = p.playoff || null;
  }
  // Each playoff game's tier, from the tiers as drawn (a game the director made
  // across two of them has none).
  if (ctx.pf === 'roundrobin' && r > ctx.N) {
    for (const p of pairings) {
      const tier = (playoff || ctx.rr).tiers.find((x) => p.teams.every((n) => x.teams.includes(n)));
      if (tier) p.tier = tier.name;
    }
  }
  store.publishSwissRound(t, round, { pairings, bye, notes: Array.isArray(b.notes) ? b.notes.map((x) => String(x).slice(0, 300)).slice(0, 50) : [], seeds, playoff });
  // Swiss rounds and the playoffs as phases (round-robin tiers as divisions),
  // so standings and reports split them; only when the director hasn't set
  // phases up themselves.
  if (r === ctx.N + 1) {
    try {
      const bucket = { kind: 't', code: t.code };
      const cur = await artifacts.getStructure(bucket);
      if (!cur?.phases?.length) {
        const after = await swissContext(t);
        const poRounds = [...after.playoffLabels, ...after.finals];
        await artifacts.saveStructure(bucket, {
          phases: [{ name: 'Prelims', rounds: ctx.swissLabels }, { name: 'Playoffs', rounds: poRounds }],
          divisions: [...(cur?.divisions || []),
            ...(playoff?.tiers || []).map((tr) => ({ phase: 'Playoffs', name: tr.name, teams: tr.teams }))],
        });
      }
    } catch (e) { console.error('swiss structure failed:', e); }
  }
  scheduleChanged(t, round);
  res.json({ ok: true, round: swissRoundView(await swissContext(t), round) });
}));

// Take a published round back (to pair it again), until a game in it starts.
app.post('/api/tournaments/:code/swiss/withdraw', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const ctx = await swissContext(t);
  const round = String(req.body?.round ?? '');
  if (!ctx.st.published[round]) return res.status(404).json({ error: 'not_published' });
  if (ctx.st.published[String(Number(round) + 1)]) return res.status(409).json({ error: 'later_round_published' });
  const view = swissRoundView(ctx, round);
  if (view.progress.started) return res.status(409).json({ error: 'started' });
  store.withdrawSwissRound(t, round);
  scheduleChanged(t, round);
  res.json({ ok: true });
}));

// Teams out of the event: left out of rounds paired from now on.
app.put('/api/tournaments/:code/swiss/dropped', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ dropped: store.setSwissDropped(t, req.body?.teams) });
});

// The director's read-only key for the tournament: see it, make one, make a
// new one (the old stops working), switch it off, or change the question mode.
app.get('/api/tournaments/:code/api-access', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ api: store.apiAccessView(t) });
});
app.post('/api/tournaments/:code/api-access', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const r = store.setApiAccess(t, { action: req.body?.action, questions: req.body?.questions, room: req.body?.room });
  if (r.error) return res.status(400).json(r);
  for (const k of [...gameCache.keys()]) gameCache.delete(k);
  res.json(r);
});

// What the scoresheet needs to set a game up: the format, the rounds it can
// score, the teams to pick from (the tournament's roster), who the schedule
// puts in this room each round, and the game already being scored here.
// Staff only, by the same credentials as the room's other staff calls.
app.get('/api/rooms/:code/sheet-setup', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  const bucket = store.bucketForRoom(room);
  const teams = t ? await tournamentTeamsFor(room) : (room.roster?.teams || []);
  const schedule = (t?.schedule || [])
    .filter((s) => s.room === room.code && roundAllowed(rounds, s.round))
    .map((s) => ({ round: s.round, teams: s.teams }));
  let packetRounds = [];
  try {
    const open = packetsAlwaysOpen(t);
    packetRounds = (await artifacts.listPackets(bucket))
      .filter((p) => (p.visible || open) && !p.tiebreaker && roundAllowed(rounds, p.round))
      .map((p) => p.round);
  } catch { /* no packets: rounds come from the schedule, or are typed */ }
  const roundList = [...new Set([...packetRounds, ...schedule.map((s) => s.round)])];
  // The rounds this room has already saved a final game for, so setup offers
  // the next scheduled one.
  let playedRounds = [];
  try {
    playedRounds = [...new Set((await artifacts.readAllExports(bucket))
      .filter((m) => String(m.qbj?._room ?? '').toUpperCase() === room.code && m.qbj?._inProgress !== true)
      .map((m) => String(m.qbj?._round ?? '')))];
  } catch { playedRounds = []; }
  res.json({
    playedRounds,
    room: { code: room.code, name: room.name, tournamentCode: room.tournamentCode || null },
    tournament: t ? { code: t.code, name: t.name } : null,
    format: { tossupScheme: t?.format?.tossupScheme || '15/10/-5', hasBonuses: t ? t.format?.hasBonuses !== false : true,
      overtimeTossups: t?.format?.overtimeTossups || 1, overtimeBonuses: t?.format?.overtimeBonuses === true },
    regulation: t?.format?.tossupsPerGame || 20,
    rounds: roundList,
    anyRound: rounds === ALL_ROUNDS,
    teams: teams.map((x) => ({ name: x.name, players: [...x.players] })),
    schedule,
    sheet: room.sheet && (rounds === ALL_ROUNDS || roundAllowed(rounds, room.sheet.round)) ? room.sheet : null
  });
}));

// Moderators only see rounds the director has made visible.
// A shootout tournament with a single room is one person's evening: they
// upload the packets and read them, so there is nothing to release - every
// packet is the room's, whatever its release flag says. With more rooms the
// director releases them, as in a team tournament.
function packetsAlwaysOpen(t) {
  return t?.format?.kind === 'shootout' && (t.roomCodes?.size ?? 0) <= 1;
}

app.get('/api/rooms/:code/packets', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  if (!(await readerAccessOk(room, reqSession(req)))) return res.status(403).json(ACCESS_DENIED);
  const list = await artifacts.listPackets(store.bucketForRoom(room));
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  const open = packetsAlwaysOpen(t);
  // A reader assigned to rounds sees only theirs.
  let shown = list.filter((p) => (p.visible || open) && roundAllowed(rounds, p.round));
  // A festivus room with a plan reads the packets on it, in slot order,
  // released or not (putting a packet on the day is releasing it to the room).
  const plan = festivus.on(t) ? festivus.roomPlan(t, room.code).filter((x) => x.kind === 'text') : [];
  if (plan.length) {
    // By the day's names (a file is stored under festivus.fileKey of its title).
    const byKey = new Map(list.map((p) => [festivus.fileKey(p.round), p]));
    shown = plan.map((x) => { const p = byKey.get(festivus.fileKey(x.round)); return p && { ...p, round: x.round }; })
      .filter((p) => p && roundAllowed(rounds, p.round));
  }
  // Each round's file name, for the moderator to name the packet by in MODAQ
  // (a game's QBJ `packets` field), where the round has one.
  const sources = Object.fromEntries(shown.filter((p) => p.source).map((p) => [p.round, p.source]));
  res.json({ packets: shown.map((p) => p.round), sources });
}));

app.post('/api/rooms/:code/packets', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  if (!roundAllowed(rounds, req.body?.round)) return res.status(403).json({ error: 'not_your_round' });
  const packet = typeof req.body?.packet === 'string' ? req.body.packet : JSON.stringify(req.body?.packet);
  const bucket = store.bucketForRoom(room);
  // In a tournament the packets are shared by every room, so a moderator's
  // file must never replace one that is already there: it would swap out the
  // director's packet, and release it, for every room at once. Their own
  // room's earlier upload (a fixed file) is theirs to replace.
  if (bucket.kind === 't') {
    const owner = await artifacts.packetOwner(bucket, req.body?.round);
    if (owner.exists && owner.uploadedBy !== room.code) {
      return res.status(409).json({
        error: `"${req.body?.round}" already has a packet. Yours wasn't saved. `
          + 'Clear your file to read theirs, or rename your round.'
      });
    }
  }
  // A moderator uploading their own round makes it usable (visible) right away.
  // Not on a festivus day, where moderators also play: there a room reads what
  // the day gives it or what is shared (festivus.roomHasRound), and a packet
  // nobody shared stays its room's.
  const tf = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  const saved = await artifacts.savePacket(bucket, req.body?.round, packet, { visible: !festivus.on(tf), uploadedBy: room.code, source: req.body?.source });
  // A festivus room: the packet goes on the room's list (and any room the day
  // already has it in gets it too).
  if (festivus.on(tf)) {
    // Under the name the moderator gave it (the file's name may be a safe copy of it).
    const name = String(req.body?.round ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || saved.round;
    if (festivus.addExtra(tf, room.code, name)) store.persistTournamentRecord(tf);
    await syncFestivusSessions(tf).catch((e) => console.error('festivus sync failed:', e));
    emitTournamentRooms(tf);
    // The day's name for it, which the room's packet list and session use.
    const planned = festivus.roomPlan(tf, room.code).find((p) => festivus.fileKey(p.round) === festivus.fileKey(name));
    return res.json({ ...saved, festivusRound: planned?.round ?? name });
  }
  res.json(saved);
}));

app.get('/api/rooms/:code/packets/:round', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  if (!roundAllowed(rounds, req.params.round)) return res.status(403).json({ error: 'not_your_round' });
  if (!(await readerAccessOk(room, reqSession(req)))) return res.status(403).json(ACCESS_DENIED);
  const bucket = store.bucketForRoom(room);
  // Enforce visibility: a moderator can only fetch a round the director released.
  const tp = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  const open = packetsAlwaysOpen(tp) || (festivus.on(tp) && festivus.roomHasRound(tp, room.code, req.params.round));
  if (!open && !(await artifacts.isPacketVisible(bucket, req.params.round))) return res.status(404).json({ error: 'not_found' });
  const text = await artifacts.getPacket(bucket, req.params.round);
  if (text == null) return res.status(404).json({ error: 'not_found' });
  res.type('application/json').send(text);
}));

// Players who joined without being on the roster, for the director console.
app.get('/api/tournaments/:code/roster-alerts', ah(async (req, res) => {
  const t = store.getTournament(req.params.code);
  if (!t) return res.status(404).json({ error: 'not_found' });
  if (req.query.directorToken !== t.directorToken) return res.status(403).json({ error: 'forbidden' });
  res.json({ alerts: await artifacts.getRosterAlerts({ kind: 't', code: t.code }) });
}));

app.delete('/api/tournaments/:code/roster-alerts', ah(async (req, res) => {
  const t = store.getTournament(req.params.code);
  if (!t) return res.status(404).json({ error: 'not_found' });
  if (req.body?.directorToken !== t.directorToken) return res.status(403).json({ error: 'forbidden' });
  await artifacts.clearRosterAlerts({ kind: 't', code: t.code });
  res.json({ ok: true });
}));

// Every buzz attempt in the room — including buzzes that lost to the lock —
// with per-cycle order and the MODAQ question read at the time. For buzz-point
// tracking tools; staff only.
// The room's chat, for the moderator to keep. Staff only: it is the room's
// conversation, and handing it out on a room code would hand it to anyone who
// has ever been given the code.
app.get('/api/rooms/:code/chat', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  if (!(await roomModOk(room, reqToken(req), reqSession(req)))) return res.status(403).json({ error: 'forbidden' });
  const stamp = new Date().toISOString().slice(0, 10);
  res.type('text/plain; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="klaxon-${room.code}-chat-${stamp}.txt"`);
  res.send(store.chatTranscript(room));
}));

// What the room did, all of it, in one readable list: buzz times, clears and
// who made them, withdrawals, who joined and dropped, and the chat alongside.
// Staff only, for the same reason the chat export is (see store.activityLog).
app.get('/api/rooms/:code/log', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  if (!(await roomModOk(room, reqToken(req), reqSession(req)))) return res.status(403).json({ error: 'forbidden' });
  const stamp = new Date().toISOString().slice(0, 10);
  res.type('text/plain; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="klaxon-${room.code}-log-${stamp}.txt"`);
  res.send(store.activityLog(room));
}));

app.get('/api/rooms/:code/fullbuzz', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  if (!(await roomModOk(room, reqToken(req), reqSession(req)))) return res.status(403).json({ error: 'forbidden' });
  res.setHeader('Content-Disposition', `attachment; filename="klaxon_${room.code}_full_buzz.json"`);
  res.json(store.fullBuzzExport(room));
}));

// Experimental moderator scorecard: the room's side of this round (see
// server/scorecard.js). Staff only; the moderator's screen adds its own timings.
app.get('/api/rooms/:code/scorecard', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  if (!(await roomModOk(room, reqToken(req), reqSession(req)))) return res.status(403).json({ error: 'forbidden' });
  const round = typeof req.query.round === 'string' && req.query.round ? req.query.round.slice(0, 40) : null;
  const errata = await artifacts.getErrata(store.bucketForRoom(room)).catch(() => []);
  res.setHeader('Cache-Control', 'no-store');
  res.json(roundSummary(room, { since: Number(req.query.since) || 0, round, errata }));
}));

// Previous games of this room (staff only): summaries, and one full record.
app.get('/api/rooms/:code/games', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  res.json({ games: (await artifacts.listGames(room.code)).filter((g) => ownGame(room, g) && roundAllowed(rounds, g.round)) });
}));

app.get('/api/rooms/:code/games/:id', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  // The archived game carries the packet: same account gate as packet reads.
  if (!(await readerAccessOk(room, reqSession(req)))) return res.status(403).json(ACCESS_DENIED);
  const game = await artifacts.getGame(room.code, req.params.id);
  if (!game || !ownGame(room, game) || !roundAllowed(rounds, game.round)) return res.status(404).json({ error: 'not_found' });
  res.json({ game });
}));

// The shared MODAQ game for this room (staff only — it contains the packet).
app.get('/api/rooms/:code/modaq-state', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  // The shared game carries the packet: same account gate as packet reads.
  if (!(await readerAccessOk(room, reqSession(req)))) return res.status(403).json(ACCESS_DENIED);
  // Someone else's round is no game of a scoped reader's: as if there were none.
  const state = await modaqStateFor(room);
  res.json({ state: state && roundAllowed(rounds, state.round) ? state : null });
}));

// The persisted MASSINGER pick/ban board for a round (null body if none).
// The moderator page uses it on reload to re-apply the ban filter to the
// packet before handing it to MODAQ.
app.get('/api/rooms/:code/massinger/:round', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  if (!roundAllowed(rounds, req.params.round)) return res.status(403).json({ error: 'not_your_round' });
  const board = await artifacts.getMassinger(room.code, req.params.round);
  // `record`: the finished pick/ban as exports carry it (massingerRecord.js),
  // for the backup the moderator downloads at the end of a game.
  res.json({ massinger: board, record: massingerRecord(board, null) });
}));

// Released tiebreaker questions the moderator can sub in.
app.get('/api/rooms/:code/tiebreakers', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  if (!(await readerAccessOk(room, reqSession(req)))) return res.status(403).json(ACCESS_DENIED);
  // A scoped reader sees the tiebreakers only while reading one of their own
  // rounds here: their team may need those questions later.
  if (rounds !== ALL_ROUNDS && !roundAllowed(rounds, await roomLiveRound(room))) return res.json({ tiebreakers: [] });
  res.json({ tiebreakers: await artifacts.getTiebreakerTossups(store.bucketForRoom(room)) });
}));

// Moderator reports that a tiebreaker question was read (and to which teams).
app.post('/api/rooms/:code/tiebreaker-used', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  if (!(await roomModOk(room, reqToken(req), reqSession(req)))) return res.status(403).json({ error: 'forbidden' });
  await artifacts.addTiebreakerUsage(store.bucketForRoom(room), {
    tbRound: req.body?.tbRound, questionNumber: req.body?.questionNumber,
    room: room.code, gameRound: req.body?.gameRound, teams: req.body?.teams,
  });
  res.json({ ok: true });
}));

// Copy a room's full buzz log up to its tournament, when the director asked for
// buzz points. A no-op otherwise: a room outside a tournament, or one whose
// director didn't opt in, keeps its log to itself.
async function flushBuzzPoints(room, { onlyIfChanged = false } = {}) {
  if (!room.tournamentCode || !store.buzzPointsOn(room)) return;
  // The whole log is rewritten each time; skip it when the log hasn't changed
  // since (store bumps buzzLogRev on every change; undefined after a restart
  // means "not written yet this run", which writes).
  const key = room.buzzLogRev ?? 0;
  if (onlyIfChanged && room._buzzPointsFlushed != null && key === room._buzzPointsFlushed) return;
  await artifacts.saveRoomBuzzPoints({ kind: 't', code: room.tournamentCode },
    room.code, store.fullBuzzExport(room));
  room._buzzPointsFlushed = key;
}

app.post('/api/rooms/:code/export', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  if (!roundAllowed(rounds, req.body?.round)) return res.status(403).json({ error: 'not_your_round' });
  if (req.body?.qbj == null) return res.status(400).json({ error: 'missing_qbj' });
  res.json(await syncRoomExport(room, {
    round: req.body?.round, qbj: req.body.qbj, inProgress: req.body?.inProgress === true,
    currentQuestion: req.body?.currentQuestion
  }));
}));

// A room's game, filed as its stats. Reached two ways: the explicit Export
// (POST /export) and every live change, which now rides on the reader's
// modaq_game update instead of a request of its own (the same QBJ was being
// sent twice per change).
// Games left on their last question: finished for the moderator who didn't
// press Save & next game (see gameEnd.js).
setInterval(() => {
  for (const room of store.allRooms()) {
    const w = room.gameEnd;
    if (!gameEnd.isDue(w)) continue;
    w.done = true;
    syncRoomExport(room, { round: w.round, qbj: w.qbj, inProgress: false, currentQuestion: w.question })
      .catch((e) => console.error('auto-finish failed:', e));
  }
}, Number(process.env.KLAXON_GAME_END_SWEEP_MS) || 15000).unref();

// A live game's stats file is rewritten at most every LIVE_EXPORT_MS per room:
// MODAQ sends a change every few seconds while reading, and each write
// re-reads, re-parses and pretty-prints the game, re-checks the roster and
// rewrites the buzz log. Where the game is (room.liveGame, the status board)
// still updates at once; a final save always goes straight to disk.
const LIVE_EXPORT_MS = Number(process.env.KLAXON_LIVE_EXPORT_MS) || 3000;
const liveExports = new Map(); // room code -> { timer, room, args }
function syncRoomExportLive(room, args) {
  if (args.inProgress !== true) return syncRoomExport(room, args);
  if (Number(args.regulation) > 0) room.regulation = Number(args.regulation);
  store.noteLiveGame(room, { round: args.round, inProgress: true, currentQuestion: args.currentQuestion });
  buzzRank.noteGame(room, args);   // now, so this ruling goes out with its rank
  const pending = liveExports.get(room.code);
  if (pending) { pending.args = args; return Promise.resolve(); }
  const entry = { room, args, timer: null };
  entry.timer = setTimeout(() => {
    liveExports.delete(room.code);
    syncRoomExport(entry.room, entry.args).catch((e) => console.error('live export failed:', e));
  }, LIVE_EXPORT_MS);
  entry.timer.unref?.();
  liveExports.set(room.code, entry);
  return Promise.resolve();
}
// Shutdown and the nightly backup: write whatever is waiting.
function flushLiveExports() {
  const all = [...liveExports.values()];
  liveExports.clear();
  return Promise.allSettled(all.map((e) => { clearTimeout(e.timer); return syncRoomExport(e.room, e.args); }));
}

async function syncRoomExport(room, { round, qbj, inProgress, currentQuestion, regulation }) {
  // A final save makes any live one still waiting out of date.
  if (inProgress !== true) {
    const pending = liveExports.get(room.code);
    if (pending) { clearTimeout(pending.timer); liveExports.delete(room.code); }
  }
  if (Number(regulation) > 0) room.regulation = Number(regulation);
  store.noteLiveGame(room, { round, inProgress, currentQuestion });
  buzzRank.noteGame(room, { round, qbj, inProgress, currentQuestion });
  const saved = await artifacts.saveExport(store.bucketForRoom(room), {
    room: room.code, round, qbj, inProgress: inProgress === true,
    currentQuestion: Number(currentQuestion) || undefined,
    regulation: room.regulation,
    at: Date.now()
  });
  // Anyone the moderator added mid-game joins the shared roster (best-effort).
  // Only when the game's players changed: it reads and parses the roster.
  try {
    const match = typeof qbj === 'string' ? JSON.parse(qbj) : qbj;
    const names = (match?.match_teams || [])
      .map((mt) => `${mt?.team?.name ?? ''}:${(mt?.match_players || []).map((mp) => mp?.player?.name ?? '').join(',')}`)
      .join('|');
    if (names !== room._rosterSyncedNames) {
      await artifacts.addMatchPlayersToRoster(store.bucketForRoom(room), match);
      room._rosterSyncedNames = names;
    }
  } catch { /* roster sync must never fail the export */ }
  // The room's buzz log goes up with the game, so a room that is closed or
  // restarted later doesn't take its buzz points with it.
  await flushBuzzPoints(room, { onlyIfChanged: true }).catch(() => { /* never fail the export */ });
  // A final sync may complete its round; auto-release the next packet if the
  // director opted in (best-effort).
  if (inProgress !== true) {
    // The teams' phones move on to what's next.
    const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
    if (gameday.on(t)) { gameday.clearHere(t, room.code, round); pushTables(room); gamedayNews(t); }
    try { await maybeAutoRelease(room, String(round ?? '')); } catch { /* ignore */ }
  }
  return saved;
}

// If every expected room's game in `round` is final, make the next hidden
// (non-tiebreaker) packet visible to moderators. "Expected" comes from the
// schedule when it lists rooms for the round, otherwise every room that has
// synced any match so far.
async function maybeAutoRelease(room, round) {
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  if (!t || t.autoRelease !== true) return;
  const bucket = { kind: 't', code: t.code };
  const matches = await artifacts.readAllExports(bucket);
  const roundMatches = matches.filter((m) => String(m.qbj?._round ?? '') === round);
  if (roundMatches.length === 0 || roundMatches.some((m) => m.qbj?._inProgress === true)) return;
  const played = new Set(roundMatches.map((m) => String(m.qbj?._room || '').toUpperCase()));
  let expected = t.schedule
    .filter((s) => String(s.round) === round && s.room)
    .map((s) => s.room.toUpperCase());
  if (expected.length === 0) {
    expected = [...new Set(matches.map((m) => String(m.qbj?._room || '').toUpperCase()))].filter(Boolean);
  }
  if (!expected.every((rc) => played.has(rc))) return;

  // listPackets is already in the director's order.
  const packets = await artifacts.listPackets(bucket);
  const next = packets.find((p) => !p.visible && !p.tiebreaker);
  if (!next) return;
  await artifacts.setPacketVisibility(bucket, next.round, true);
  notifyPacketsChanged(t);
  console.log(`auto-released packet "${next.round}" for tournament ${t.code} (round ${round} complete)`);
}

app.get('/api/rooms/:code/exports', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  res.json({ exports: (await artifacts.listExports(store.bucketForRoom(room))).filter((x) => roundAllowed(rounds, x.round)) });
}));

app.get('/api/rooms/:code/exports/:filename', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  const text = await artifacts.getExport(store.bucketForRoom(room), req.params.filename);
  if (text == null) return res.status(404).json({ error: 'not_found' });
  if (rounds !== ALL_ROUNDS) {
    let round = null;
    try { round = JSON.parse(text)?._round; } catch { /* unreadable: not theirs */ }
    if (!roundAllowed(rounds, round)) return res.status(404).json({ error: 'not_found' });
  }
  res.type('application/json').send(text);
}));

// A shootout's evening in one download for quizbowlbuzzpoints.com: a flat
// folder of every packet that was read (JSON) and the
// game played on it with every buzz. See shootout.buzzpointsExport.
app.get('/api/rooms/:code/shootout/export.zip', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  if ((await roomRounds(room, reqToken(req), reqSession(req))) !== ALL_ROUNDS) return res.status(403).json({ error: 'forbidden' });
  const session = room.shootoutSession;
  if (!room.settings.shootout || !session) return res.status(404).json({ error: 'no_session' });
  const bucket = store.bucketForRoom(room);
  const ids = new Set(session.packets.map((p) => p.id));
  const games = {};
  for (const { qbj } of await artifacts.readAllExports(bucket)) {
    const id = String(qbj?._round ?? '');
    if (!ids.has(id) || String(qbj?._room ?? '').toUpperCase() !== room.code) continue;
    // Not the packet being read this minute. (One the room has moved on from,
    // or stopped reading, is over even if nobody pressed Save: a shootout's
    // games stay marked live until then.)
    if (qbj._inProgress === true && id === session.current && Date.now() - (room.liveGame?.at || 0) < LIVE_GAME_IDLE_MS) continue;
    games[id] = qbj;
  }
  const packets = {};
  for (const p of session.packets) {
    if (!games[p.id]) continue;
    const text = await artifacts.getPacket(bucket, p.source || p.id);
    try { if (text) packets[p.id] = JSON.parse(text); } catch { /* a damaged file is left out */ }
  }
  const { files, rounds } = shootout.buzzpointsExport({ session, packets, games, code: room.code });
  if (rounds === 0) return res.status(404).json({ error: 'nothing_read' });
  const slug = session.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'shootout';
  res.setHeader('Content-Disposition', `attachment; filename="${slug}-${room.code}-buzzpoints.zip"`);
  res.type('application/zip').send(buildZip(files));
}));

// --- festivus: a day of shootout slots (see festivus.js) ---------------------

store.setBuzzRankSource(buzzRank.ranksFor);
buzzRank.setSender((code, ranks) => io.to(code).emit('buzz_ranks', ranks));
store.setFestivusSource((room) => {
  const t = store.getTournament(room.tournamentCode);
  if (!festivus.on(t)) return null;
  const info = festivus.roomNow(t, room.code);
  for (const x of info.shelf) x.roomName = store.describeRoom(x.room)?.name || x.room;
  // An audio or visual packet on now: where its grid has got to, and its
  // scores (for the room's board; publicState takes them out again).
  if (info.now && info.now.kind !== 'text') {
    const grid = room.grids?.[info.now.round];
    info.now.question = grid?.current || null;
    info.now.questions = grid?.questions || null;
    info.now.scores = grid ? festivus.gridScores(grid) : {};
  }
  return info;
});

function festivusOr(res, code) {
  const t = tournamentOr(res, code); if (!t) return null;
  if (!festivus.on(t)) { res.status(404).json({ error: 'not_festivus' }); return null; }
  return t;
}
const festivusDirector = (req, t) => (req.query.directorToken || req.body?.directorToken) === t.directorToken;

// How a room handles a withdrawn buzz, as a session names it.
function withdrawModeOf(settings = {}) {
  if (settings.lockedAnswers) return 'typed';
  if (settings.allowWithdraw === false) return 'none';
  if (Number(settings.withdrawCooldown) > 0) return 'rationed';
  return 'free';
}

/**
 * Every room's shootout session follows the day: its text packets, in slot
 * order, so the moderator opens MODAQ and reads (MODAQ skips its setup when a
 * session has packets). Notes, scoring and the withdraw rule a session
 * already has are kept; which packet is being read is kept by id.
 */
async function syncFestivusSessions(t) {
  const bucket = { kind: 't', code: t.code };
  const counts = new Map();
  const info = async (round) => {
    if (!counts.has(round)) {
      counts.set(round, (async () => {
        const text = await artifacts.getPacket(bucket, round);
        if (text == null) return null;
        const pk = JSON.parse(text);
        return { tossups: Array.isArray(pk.tossups) ? pk.tossups.length : 0, bonuses: Array.isArray(pk.bonuses) ? pk.bonuses.length : 0 };
      })().catch(() => null));
    }
    return counts.get(round);
  };
  for (const rc of t.roomCodes) {
    const room = store.getRoom(rc);
    if (!room || !room.settings.shootout) continue;
    const packets = await festivus.sessionPackets(t, rc, info);
    const prev = room.shootoutSession;
    // The packet the room is reading stays in its list even if the day no
    // longer has it there (a schedule changed mid-slot): taking it away would
    // pull the game out from under the moderator. It goes first, so "next
    // packet" is the first one of the new plan.
    // A packet's scoring: the day's, unless the room's moderator changed it
    // since the day last set it.
    for (const p of packets) {
      const was = prev?.packets.find((x) => x.id === p.id);
      const day = p.scheme;
      if (was?.scheme && was.dayScheme === day) p.scheme = was.scheme;
      p.dayScheme = day;
    }
    const reading = prev?.current && prev.packets.find((p) => p.id === prev.current);
    if (reading && !packets.some((p) => p.id === reading.id)) packets.unshift({ ...reading });
    if (!packets.length && !prev) continue;
    const same = prev && JSON.stringify(prev.packets) === JSON.stringify(packets);
    if (same) continue;
    store.setShootoutSession(room, {
      name: prev?.name || t.name,
      notes: prev ? prev.notes : t.format?.notes || '',
      withdraw: prev?.withdraw || withdrawModeOf(room.settings),
      withdrawCooldown: prev?.withdrawCooldown || room.settings.withdrawCooldown,
      scoring: prev?.scoring || { scheme: t.format?.tossupScheme, bonuses: t.format?.hasBonuses === true },
      packets,
      current: prev?.current ?? null
    });
    emitState(room);
  }
}
const emitTournamentRooms = (t) => {
  for (const rc of t.roomCodes) { const r = store.getRoom(rc); if (r) emitState(r); }
};

async function textRoundsOf(t) {
  return (await artifacts.listPackets({ kind: 't', code: t.code })).filter((p) => !p.tiebreaker).map((p) => p.round);
}

// The director's view: the day as stored, the packets it can use, the rooms.
app.get('/api/tournaments/:code/festivus/admin', ah(async (req, res) => {
  const t = festivusOr(res, req.params.code); if (!t) return;
  if (!festivusDirector(req, t)) return res.status(403).json({ error: 'forbidden' });
  res.json({
    name: t.name,
    date: t.date || '',
    day: festivus.data(t),
    rounds: await textRoundsOf(t),
    // With their moderator links: handing those out is the director's job here.
    rooms: [...t.roomCodes].map((c) => store.getRoom(c)).filter(Boolean)
      .map((r) => ({ code: r.code, name: r.name || '', readerToken: r.readerToken, coReaderToken: r.coReaderToken })),
    scheme: t.format?.tossupScheme || '15/10/-5'
  });
}));

// New moderator links for one room: whoever had the old ones (the morning's
// moderator, a link that got posted in the wrong channel) is a moderator no
// more. Screens open on an old link are sent back to the room as players;
// moderators who are staff through an approved account are untouched.
app.post('/api/tournaments/:code/rooms/:room/new-links', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const rc = String(req.params.room || '').toUpperCase();
  const room = t.roomCodes.has(rc) ? store.getRoom(rc) : null;
  if (!room) return res.status(404).json({ error: 'no_room' });
  const tokens = store.rotateStaffTokens(room);
  for (const [sid, ctx] of sock) {
    if (ctx.roomCode === room.code && ctx.staffRole && ctx.viaToken) {
      const sk = io.sockets.sockets.get(sid);
      // No tournament code: the page goes back to this room, not to the
      // tournament's request-to-moderate page.
      if (sk) { sk.emit('staff_revoked', { reason: 'new_link', tournamentCode: null }); sk.leave(room.code); }
      ctx.roomCode = null; ctx.playerId = null; ctx.staffRole = null; ctx.staffRounds = null; ctx.packetOk = false;
    }
  }
  emitState(room);
  res.json({ ok: true, code: room.code, ...tokens });
}));

app.put('/api/tournaments/:code/festivus', ah(async (req, res) => {
  const t = festivusOr(res, req.params.code); if (!t) return;
  if (!festivusDirector(req, t)) return res.status(403).json({ error: 'forbidden' });
  // What's on is Start/Stop's to change, never a save's: a console opened
  // before the slot started would otherwise switch it off.
  // The shelf and the rooms' own packets are the moderators': a save keeps them.
  const was = festivus.data(t);
  const { day, errors } = festivus.normalizeDay({ ...req.body?.day, current: was.current, shared: was.shared, extra: was.extra },
    { textRounds: await textRoundsOf(t), roomCodes: [...t.roomCodes] });
  if (errors.length) return res.status(400).json({ error: errors.join(' '), errors });
  t.festivusData = day;
  store.persistTournamentRecord(t);
  await syncFestivusSessions(t);
  emitTournamentRooms(t);
  res.json({ ok: true, day });
}));

// What is on now: the players' "now playing", and where each room's moderator lands.
app.post('/api/tournaments/:code/festivus/current', ah(async (req, res) => {
  const t = festivusOr(res, req.params.code); if (!t) return;
  if (!festivusDirector(req, t)) return res.status(403).json({ error: 'forbidden' });
  const d = festivus.data(t);
  const slot = req.body?.slot ?? null;
  if (slot !== null && !d.slots.some((s) => s.id === slot)) return res.status(404).json({ error: 'no_slot' });
  d.current = slot;
  store.persistTournamentRecord(t);
  // Packets uploaded or replaced since the day was saved reach the rooms too.
  await syncFestivusSessions(t).catch((e) => console.error('festivus sync failed:', e));
  emitTournamentRooms(t);
  res.json({ ok: true, current: d.current });
}));

// Public, like any tournament's stats: the day, what's on, and the scores.
async function festivusStats(t) {
  const matches = await artifacts.readAllExports({ kind: 't', code: t.code }).catch(() => []);
  const allRounds = (await artifacts.listPackets({ kind: 't', code: t.code }).catch(() => [])).map((p) => p.round);
  return festivus.dayStats(t, matches, { allRounds });
}
app.get('/api/tournaments/:code/festivus', ah(async (req, res) => {
  const t = festivusOr(res, req.params.code); if (!t) return;
  const now = Date.now();
  res.set('Cache-Control', 'no-store').json({
    code: t.code, name: t.name, date: t.date || '',
    links: t.links || { schedule: '', discord: '' },
    day: festivus.publicDay(t, (c) => store.describeRoom(c)),
    status: Object.fromEntries([...t.roomCodes].map((c) => store.getRoom(c)).filter(Boolean)
      .map((r) => [r.code, { players: [...r.members.values()].filter((m) => m.role === 'player' && m.connected).length,
        status: store.roomStatus(r, now) }])),
    stats: await festivusStats(t)
  });
}));
app.get('/api/tournaments/:code/festivus/stats.csv', ah(async (req, res) => {
  const t = festivusOr(res, req.params.code); if (!t) return;
  const slug = t.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'festivus';
  res.setHeader('Content-Disposition', `attachment; filename="${slug}-${t.code}-stats.csv"`);
  res.type('text/csv').send(festivus.statsCsv(await festivusStats(t), t.name));
}));

// The grid page's setup: the room's audio and visual packets and their grids.
app.get('/api/rooms/:code/grid', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  if (!festivus.on(t)) return res.status(404).json({ error: 'not_festivus' });
  const d = festivus.data(t);
  const packets = festivus.roomPlan(t, room.code)
    .filter((p) => p.kind !== 'text' && roundAllowed(rounds, p.round))
    .map((p) => ({ round: p.round, kind: p.kind, slot: p.slotName, startsAt: p.startsAt, grid: room.grids?.[p.round] || null,
      // The moderator says how many questions; a grid not started yet offers this.
      questions: festivus.gridQuestions(room.grids?.[p.round], d.media[p.round]?.questions),
      // The packet's points as the day sets them; the grid may have its own.
      values: festivus.parseValues(festivus.schemeFor(t, p.round)) || festivus.gridValues(t.format?.tossupScheme) }));
  res.json({
    room: { code: room.code, name: room.name },
    tournament: { code: t.code, name: t.name },
    now: festivus.roomNow(t, room.code)?.now || null,
    packets
  });
}));

// The shelf. A moderator shares a packet their room has (its file is the
// tournament's, so any room can load it); another room's moderator takes it,
// and it goes on that room's list after its own packets.
async function festivusRoomOr(req, res) {
  const room = roomOr(res, req.params.code); if (!room) return null;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) { res.status(403).json({ error: 'forbidden' }); return null; }
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  if (!festivus.on(t)) { res.status(404).json({ error: 'not_festivus' }); return null; }
  return { room, t };
}
app.post('/api/rooms/:code/festivus/share', ah(async (req, res) => {
  const ctx = await festivusRoomOr(req, res); if (!ctx) return;
  const { room, t } = ctx;
  const asked = String(req.body?.round ?? '');
  const on = req.body?.on !== false;
  // Shared under the room's own name for it.
  const mine = festivus.roomPlan(t, room.code).find((p) => festivus.fileKey(p.round) === festivus.fileKey(asked));
  const round = mine?.round ?? asked;
  if (on) {
    if (festivus.isMedia(t, round)) return res.status(400).json({ error: 'Audio and visual packets have no file to share.' });
    if (!mine) return res.status(403).json({ error: 'not_your_packet' });
    if (!(await artifacts.packetOwner({ kind: 't', code: t.code }, round)).exists) return res.status(404).json({ error: 'That packet has no file yet.' });
  } else {
    // Whoever shared it, or a room that has it, can take it off the shelf.
    const sh = festivus.data(t).shared[round];
    if (sh && sh.room !== room.code && !mine) return res.status(403).json({ error: 'not_your_packet' });
  }
  festivus.setShared(t, room.code, round, on);
  store.persistTournamentRecord(t);
  emitTournamentRooms(t);
  res.json({ ok: true, shared: festivus.data(t).shared });
}));
app.post('/api/rooms/:code/festivus/take', ah(async (req, res) => {
  const ctx = await festivusRoomOr(req, res); if (!ctx) return;
  const { room, t } = ctx;
  const round = String(req.body?.round ?? '');
  if (!festivus.data(t).shared[round]) return res.status(404).json({ error: 'That packet is no longer shared.' });
  if (festivus.addExtra(t, room.code, round)) store.persistTournamentRecord(t);
  await syncFestivusSessions(t);
  emitTournamentRooms(t);
  const id = festivus.packetIdForRound(round);
  res.json({ ok: true, round, id });
}));

async function saveFestivusGrid(room, round, input) {
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  if (!festivus.on(t)) return { error: 'not_festivus' };
  if (!festivus.roomHasRound(t, room.code, round) || !festivus.isMedia(t, round)) return { error: 'not_your_packet' };
  const grid = festivus.normalizeGrid(input, room.grids?.[round]?.questions ?? festivus.data(t).media[round]?.questions);
  const questions = grid.questions;
  room.grids ||= {};
  room.grids[round] = grid;
  // The room's own leaderboard counts it like a packet read there.
  const id = festivus.packetIdForRound(round);
  shootout.bankPacket(room, id, festivus.gridScores(grid));
  store.persistRoomRecord(room);
  const qbj = festivus.gridToQbj(grid, { round, questions });
  const args = { round: id, qbj, inProgress: !grid.final, currentQuestion: questions, regulation: questions };
  if (grid.final) await syncRoomExport(room, args);
  else syncRoomExportLive(room, args).catch((e) => console.error('grid export failed:', e));
  return { ok: true, round, grid };
}

app.get('/api/rooms/:code/errata', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  // The moderator's own: what players sent is theirs (and the director's to
  // read), and a moderator page that loaded it would save it back as its own.
  res.json({ errata: (await artifacts.getErrata(store.bucketForRoom(room)))
    .filter((e) => e.source !== 'player' && roundAllowed(rounds, e.round)) });
}));

app.put('/api/rooms/:code/errata', ah(async (req, res) => {
  const room = roomOr(res, req.params.code); if (!room) return;
  const rounds = await roomRounds(room, reqToken(req), reqSession(req));
  if (!rounds) return res.status(403).json({ error: 'forbidden' });
  if (!roundAllowed(rounds, req.body?.round)) return res.status(403).json({ error: 'not_your_round' });
  const merged = await artifacts.replaceErrataForScope(
    store.bucketForRoom(room),
    { room: room.code, round: req.body?.round },
    req.body?.entries || []
  );
  res.json({ errata: merged });
}));

// --- Public live stats (YellowFruit-style report) --------------------------
// Stats are public at a tournament, so these need no token — only the packet
// answers stay gated. Built live from the synced match QBJs.

const REPORT_PAGES = new Set(PAGES.map((p) => p.key));

// The report pages are built from names people typed, on the same origin that
// keeps everyone's sign-in in localStorage. They have no scripts of their own,
// so the browser is told to run none, whatever slips past the escaping. And no
// referrer: the buzzpoints page's address carries the director's token.
function sendReport(res, html) {
  res.setHeader('Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type('html').send(html);
}

// Stats are computed at most once per STATS_TTL_MS per tournament, and again
// at once when a game is saved: the pages refresh themselves every 20-60 s in
// every tab that has one open, and a projected standings at a big event is
// many tabs. Room names and settings come along within the TTL.
const STATS_TTL_MS = 10_000;
const statsCache = new Map(); // tournament code -> { version, at, data, pages: Map(page -> html) }
async function statsFor(code) {
  const key = String(code || '').toUpperCase();
  const t0 = store.getTournament(code);
  const version = artifacts.exportsVersion({ kind: 't', code: t0 ? t0.code : key });
  const hit = statsCache.get(key);
  if (hit && hit.version === version && Date.now() - hit.at < STATS_TTL_MS) return hit.data;
  const data = await computeStatsFor(code);
  if (statsCache.size > 50) statsCache.clear();
  if (data) statsCache.set(key, { version, at: Date.now(), data, pages: new Map() });
  else statsCache.delete(key);
  return data;
}
// One served report page, rendered once per stats computation. `view`: a
// division or bracket's name (?view=), the report narrowed to its teams; an
// unknown one is the whole report.
function servedReport(code, page, data, view = '') {
  const stats = (view && viewStats(data.stats, view)) || data.stats;
  const key = stats.view ? `${page}\u0000${stats.view.name}` : page;
  const c = statsCache.get(String(code || '').toUpperCase());
  const cached = c?.data === data ? c.pages.get(key) : null;
  if (cached) return cached;
  const link = viewLink(stats.view?.name);
  const views = (data.stats.views || []).length ? [
    { label: 'All teams', href: viewLink('')(page), current: !stats.view },
    ...data.stats.views.map((v) => ({ label: v.name, href: viewLink(v.name)(page), current: stats.view?.name === v.name })),
  ] : [];
  // Served pages are the live view: auto-refresh so a projected standings stays
  // current as moderators sync (the Live Games page refreshes faster). The
  // downloaded zip keeps the pristine YF format.
  const html = renderReport(page, stats, link, undefined, { views })
    .replace('<HEAD>', `<HEAD>\n<meta http-equiv="refresh" content="${page === 'live' ? 20 : 60}">`);
  if (c?.data === data) c.pages.set(key, html);
  return html;
}

async function computeStatsFor(code) {
  const t = store.getTournament(code);
  const upper = String(code || '').toUpperCase();
  const bucket = { kind: 't', code: t ? t.code : upper };
  // Read straight from the disk bucket so stats survive a server restart even
  // though the in-memory tournament object doesn't.
  let matches = [];
  try { matches = await artifacts.readAllExports(bucket); } catch { matches = []; }
  if (!t && matches.length === 0) return null;
  const structure = await artifacts.getStructure(bucket).catch(() => null);
  const stats = computeStats(matches, structure, store.describeRoom);
  // The format says whether there are bonuses; the data only guesses.
  if (typeof t?.format?.hasBonuses === 'boolean') stats.useBonuses = t.format.hasBonuses;
  return { t: t || { code: upper, name: upper }, stats, matchCount: matches.length };
}

// Director sets/gets the tournament structure (phases + divisions). The GET also
// returns the known rounds + team names to populate the editor.
app.get('/api/tournaments/:code/structure', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const bucket = { kind: 't', code: t.code };
  const [structure, matches, rosterText] = await Promise.all([artifacts.getStructure(bucket), artifacts.readAllExports(bucket),
    artifacts.getRoster(bucket).catch(() => null)]);
  const bare = computeStats(matches);
  // The roster's teams in its order (their seeds, for splitting into
  // brackets before anyone has played), then any team only the games know.
  let roster = [];
  try { if (rosterText) roster = parseQbjRoster(rosterText).teams.sort((a, b) => a.seed - b.seed).map((x) => x.name); } catch { roster = []; }
  const played = bare.teamsGlobal.map((x) => x.name).filter((n) => !roster.includes(n)).sort();
  res.json({
    structure: structure || { phases: [], divisions: [] },
    teams: [...roster, ...played],
    rounds: bare.rounds.map((x) => x.round),
  });
}));

app.put('/api/tournaments/:code/structure', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const saved = await artifacts.saveStructure({ kind: 't', code: t.code }, req.body?.structure || {});
  statsCache.delete(t.code);   // the director looks at the result straight away
  res.json({ structure: saved });
}));

// Games currently being read: score so far, question progress, elapsed time.
// Public, like the rest of the live stats — no token needed.
app.get('/api/tournaments/:code/live', ah(async (req, res) => {
  const upper = String(req.params.code || '').toUpperCase();
  const t = store.getTournament(upper);
  const bucket = { kind: 't', code: t ? t.code : upper };
  let matches = [];
  try { matches = await artifacts.readAllExports(bucket); } catch { matches = []; }
  if (!t && matches.length === 0) return res.status(404).json({ error: 'not_found' });
  const live = matches.filter((m) => m?.qbj?._inProgress === true);
  // The board: every room in the tournament, and each room's latest finished
  // game, so the director sees at a glance who is playing, who is done and who
  // hasn't started.
  const finals = matches.filter((m) => m?.qbj && m.qbj._inProgress !== true);
  const latest = new Map();
  for (const row of liveGameRows(finals, store.describeRoom)) {
    const prev = latest.get(row.room);
    if (!prev || row.updatedAt > prev.updatedAt) latest.set(row.room, row);
  }
  const rooms = t ? [...t.roomCodes].map((c) => ({ code: c, name: store.describeRoom(c)?.name || '' })) : [];
  res.json({ games: liveGameRows(live, store.describeRoom), finished: [...latest.values()], rooms, now: Date.now() });
}));

// Links between the served report pages (relative to /t/CODE/stats/).
const servedLink = (page, hash) => `${page}${hash ? '#' + hash : ''}`;
// The same, keeping a view (a division or bracket) from page to page. The
// report's links are unquoted attributes: no quotes or spaces in them.
const viewLink = (view) => (view
  ? (page, hash) => `${page}?view=${encodeURIComponent(view).replace(/'/g, '%27')}${hash ? '#' + hash : ''}`
  : servedLink);

app.get('/t/:code/stats', (req, res) => {
  const t = store.getTournament(req.params.code);
  res.redirect(festivus.on(t) ? `/t/${t.code}/day` : `/t/${req.params.code}/stats/standings`);
});

app.get('/t/:code/stats/:page', ah(async (req, res) => {
  const page = req.params.page.replace(/\.html$/, '');
  if (!REPORT_PAGES.has(page)) return res.status(404).send('Unknown report page.');
  const data = await statsFor(req.params.code);
  if (!data) return res.status(404).send('Tournament not found.');
  sendReport(res, servedReport(req.params.code, page, data, String(req.query.view || '')));
}));

// --- Buzzpoints (director-only: answer lines are in it) ---------------------

async function buzzpointsFor(code) {
  const t = store.getTournament(code);
  if (!t) return null;
  const bucket = { kind: 't', code: t.code };
  let matches = [];
  try { matches = await artifacts.readAllExports(bucket); } catch { matches = []; }
  let packetsByRound = new Map();
  try { packetsByRound = await packetsByRoundFor(bucket); } catch { /* no packets: lengths/answers just come up empty */ }
  ({ matches } = await inPacketNumbers(matches, packetsByRound));
  return { t, data: computeBuzzpoints(matches, packetsByRound) };
}

async function serveBuzzpoints(res, code, kind, csvHref) {
  const r = await buzzpointsFor(code);
  if (!r) return res.status(404).send('Tournament not found.');
  if (kind === 'csv') {
    const base = (r.t.name || r.t.code).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || r.t.code;
    res.setHeader('Content-Disposition', `attachment; filename="${base}_buzzpoints.csv"`);
    return res.type('text/csv').send(renderBuzzpointsCsv(r.data));
  }
  sendReport(res, renderBuzzpointsHtml(r.t.name || r.t.code, r.data, csvHref));
}

app.get('/t/:code/buzzpoints', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).send('Director link required (or use a share link).');
  const q = `?directorToken=${encodeURIComponent(req.query.directorToken)}`;
  await serveBuzzpoints(res, t.code, 'html', `/t/${t.code}/buzzpoints.csv${q}`);
}));

app.get('/t/:code/buzzpoints.csv', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).send('Director link required (or use a share link).');
  await serveBuzzpoints(res, t.code, 'csv');
}));

// Every finished game and the packet it was read on, laid out as the data/
// folder quizbowlbuzzpoints.com is built from (see buzzpointsZip.js).
app.get('/t/:code/buzzpoints.zip', ah(async (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).send('Director link required.');
  const bucket = { kind: 't', code: t.code };
  const rounds = [];
  for (const p of await artifacts.listPackets(bucket)) {
    let packet = null;
    try { packet = JSON.parse(await artifacts.getPacket(bucket, p.round)); } catch { /* a damaged packet is left out */ }
    rounds.push({ round: p.round, tiebreaker: p.tiebreaker, packet, source: p.source });
  }
  // ?games=1: just the game files, for a set that is already on the site (a
  // mirror of someone else's set): each names its packet by the file the
  // round was uploaded from, which is that set's own packet name.
  const gamesOnly = req.query.games === '1';
  const byRound = new Map(rounds.filter((r) => r.packet).map((r) => [String(r.round), r.packet]));
  const { matches, warnings } = await inPacketNumbers(await artifacts.readAllExports(bucket), byRound);
  const { files, games } = tournamentBuzzpointsExport(t, gamesOnly ? withPacketlessRounds(rounds, matches) : rounds, matches, { gamesOnly });
  if (games === 0) return res.status(404).send(gamesOnly ? 'No finished games yet.' : 'No finished games with a packet yet.');
  // Every buzz attempt Klaxon kept, including the ones that lost the race,
  // which no QBJ holds. Beside data/, so the importer never reads it.
  if (!gamesOnly) {
    const all = await allBuzzAttempts(t);
    if (all.buzzes.length) files.push({ name: 'klaxon_all_buzz_attempts.json', data: JSON.stringify(all, null, 2) });
  }
  // Games with questions that aren't in their packet as stored (edited after
  // the game, or a pick/ban board that no longer matches): worth a look before
  // uploading. Beside data/, so the importer never reads it.
  if (warnings.length) {
    files.push({ name: 'klaxon_numbering_warnings.json', data: JSON.stringify({
      note: 'These games read questions not in the stored packet. Their buzzes there may be on the wrong question.',
      games: warnings }, null, 2) });
  }
  const base = (t.name || t.code).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || t.code;
  res.setHeader('Content-Disposition', `attachment; filename="${base}_${gamesOnly ? 'games' : 'quizbowlbuzzpoints'}.zip"`);
  res.type('application/zip').send(buildZip(files));
}));

// --- Temporary share links ---------------------------------------------------
// The director mints an expiring link to the YellowFruit report or the
// buzzpoint report, hands it out, and can revoke it. Tokens live on the
// tournament record (persisted), so they survive a restart and die on expiry.
const SHARE_KINDS = new Set(['stats', 'buzzpoints']);
const SHARE_DEFAULT_HOURS = 7 * 24;

function pruneShareLinks(t) {
  const now = Date.now();
  const before = (t.shareLinks || []).length;
  t.shareLinks = (t.shareLinks || []).filter((l) => l.expiresAt > now);
  if (t.shareLinks.length !== before) store.persistTournamentRecord(t);
  return t.shareLinks;
}

app.get('/api/tournaments/:code/share-links', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.query.directorToken)) return res.status(403).json({ error: 'forbidden' });
  res.json({ links: pruneShareLinks(t) });
});

app.post('/api/tournaments/:code/share-links', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  const kind = String(req.body?.kind || '');
  if (!SHARE_KINDS.has(kind)) return res.status(400).json({ error: 'bad_kind' });
  const hours = Math.min(24 * 30, Math.max(1, Number(req.body?.hours) || SHARE_DEFAULT_HOURS));
  const link = { token: secretToken(), kind, createdAt: Date.now(), expiresAt: Date.now() + hours * 3600_000 };
  pruneShareLinks(t);
  t.shareLinks.push(link);
  store.persistTournamentRecord(t);
  res.json({ link });
});

app.delete('/api/tournaments/:code/share-links/:token', (req, res) => {
  const t = tournamentOr(res, req.params.code); if (!t) return;
  if (!directorOk(t, req.body?.directorToken)) return res.status(403).json({ error: 'forbidden' });
  t.shareLinks = (t.shareLinks || []).filter((l) => l.token !== req.params.token);
  store.persistTournamentRecord(t);
  res.json({ links: pruneShareLinks(t) });
});

// Resolve a share token to its tournament + kind (null if unknown/expired).
function shareFor(token) {
  for (const t of store.allTournaments()) {
    const link = (t.shareLinks || []).find((l) => l.token === token);
    if (link) return link.expiresAt > Date.now() ? { t, link } : null;
  }
  return null;
}

const SHARE_GONE = '<p style="font-family:sans-serif">This share link has expired. Ask the director for a new one.</p>';

app.get('/s/:token', (req, res) => {
  const hit = shareFor(req.params.token);
  if (!hit) return res.status(404).send(SHARE_GONE);
  res.redirect(hit.link.kind === 'buzzpoints' ? `/s/${req.params.token}/buzzpoints` : `/s/${req.params.token}/standings`);
});

app.get('/s/:token/buzzpoints', ah(async (req, res) => {
  const hit = shareFor(req.params.token);
  if (!hit || hit.link.kind !== 'buzzpoints') return res.status(404).send(SHARE_GONE);
  await serveBuzzpoints(res, hit.t.code, 'html', `/s/${req.params.token}/buzzpoints.csv`);
}));

app.get('/s/:token/buzzpoints.csv', ah(async (req, res) => {
  const hit = shareFor(req.params.token);
  if (!hit || hit.link.kind !== 'buzzpoints') return res.status(404).send(SHARE_GONE);
  await serveBuzzpoints(res, hit.t.code, 'csv');
}));

app.get('/s/:token/stats.zip', ah(async (req, res) => {
  const hit = shareFor(req.params.token);
  if (!hit || hit.link.kind !== 'stats') return res.status(404).send(SHARE_GONE);
  res.redirect(`/t/${hit.t.code}/stats.zip`);
}));

app.get('/s/:token/:page', ah(async (req, res) => {
  const hit = shareFor(req.params.token);
  if (!hit || hit.link.kind !== 'stats') return res.status(404).send(SHARE_GONE);
  const page = req.params.page.replace(/\.html$/, '');
  if (!REPORT_PAGES.has(page)) return res.status(404).send('Unknown report page.');
  const data = await statsFor(hit.t.code);
  if (!data) return res.status(404).send(SHARE_GONE);
  sendReport(res, servedReport(hit.t.code, page, data, String(req.query.view || '')));
}));

// Download the whole report as a YellowFruit-style set of HTML files, zipped.
app.get('/t/:code/stats.zip', ah(async (req, res) => {
  const data = await statsFor(req.params.code);
  if (!data) return res.status(404).send('Tournament not found.');
  const base = (data.t.name || data.t.code).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || data.t.code;
  const zipLink = (page, hash) => `${base}_${page}.html${hash ? '#' + hash : ''}`;
  const zipPages = PAGES.filter((p) => !p.servedOnly);
  const files = zipPages.map((p) => ({ name: `${base}_${p.key}.html`, data: renderReport(p.key, data.stats, zipLink, zipPages) }));
  // The same tournament as a YellowFruit file, to open and keep editing in YF.
  const t = store.getTournament(data.t.code);
  if (t) {
    try { files.push({ name: `${base}.yft`, data: JSON.stringify(await yftFor(t), null, 2) }); }
    catch (e) { console.warn('[stats.zip] no .yft:', e.message); }
  }
  const zip = buildZip(files);
  res.setHeader('Content-Disposition', `attachment; filename="${base}_stats.zip"`);
  res.type('application/zip').send(zip);
}));

app.get('/healthz', (_req, res) => res.json({ ok: true, t: Date.now() }));

app.get('/about', (_req, res) => res.sendFile(path.join(publicDir, 'about.html')));

// feedback / bug report form
app.get('/feedback', (_req, res) => res.sendFile(path.join(publicDir, 'feedback.html')));
// Creating a room: MODAQ or not, teams or a shootout, and the game options.
app.get('/create', (_req, res) => res.sendFile(path.join(publicDir, 'create.html')));
// Advanced mode became the create page.
app.get('/advanced', (_req, res) => res.redirect(301, '/create'));

// tournament hub: create / open / browse, plus reader accounts
app.get('/tournament-mode', (_req, res) => res.sendFile(path.join(publicDir, 'tournament-mode.html')));
app.get('/tournament-help', (_req, res) => res.sendFile(path.join(publicDir, 'tournament-help.html')));
app.get('/game-api', (_req, res) => res.sendFile(path.join(publicDir, 'game-api.html')));
app.get('/massinger-help', (_req, res) => res.sendFile(path.join(publicDir, 'massinger-help.html')));

// create-tournament page
app.get('/new-tournament', (_req, res) => res.sendFile(path.join(publicDir, 'new-tournament.html')));

// reader account page
app.get('/account', (_req, res) => res.sendFile(path.join(publicDir, 'account.html')));

// the MODAQ games this browser / account / admin can have back
app.get('/games', (_req, res) => res.sendFile(path.join(publicDir, 'games.html')));

// The archive's listing: the caller's own games, or with `all` (admins only)
// every game on the server. POST, so the staff tokens stay out of URLs/logs.
app.post('/api/games/list', ah(async (req, res) => {
  const caller = archiveCaller(req.body);
  const all = req.body?.all === true && caller.admin;
  const mine = { ...caller, admin: false };
  const games = (await artifacts.listArchivedGames())
    .filter((m) => all || archiveOwns(mine, m) || archivePlayed(caller, m));
  // `access` says what the page may offer: 'owner' opens it in full; 'admin'
  // (someone else's, seen only as admin) and 'granted' (a player whose
  // request was approved) get results only; 'player' may ask for them.
  const access = (m) => (archiveOwns(mine, m) ? 'owner'
    : caller.admin && all ? 'admin'
    : archiveGranted(caller, m) ? 'granted' : 'player');
  res.json({
    admin: caller.admin,
    loggedIn: !!caller.account,
    games: games.map((m) => {
      const a = access(m);
      const out = { ...publicArchiveMeta(m, caller, a === 'owner' || a === 'admin'), access: a, owned: a === 'owner' };
      // Who played and how it went is part of the scoresheet: a player gets
      // it once the moderator approves.
      if (a === 'player') { delete out.roster; delete out.tally; }
      return out;
    })
  });
}));

// One game's results: the match QBJ and MODAQ's own copy. An admin reaching
// a game only BY being admin gets the results and nothing that could show a
// question: no MODAQ copy (it carries the whole packet), and a QBJ cut down to
// names and numbers (its notes can quote an answer line in a protest reason).
app.post('/api/games/:id', ah(async (req, res) => {
  const meta = await artifacts.getArchivedMeta(req.params.id);
  const caller = archiveCaller(req.body);
  const owner = meta && archiveOwns({ ...caller, admin: false }, meta);
  if (!meta || !(owner || caller.admin || archiveGranted(caller, meta))) return res.status(404).json({ error: 'not_found' });
  const body = await artifacts.getArchivedBody(meta.id);
  if (!owner) {
    return res.json({ meta: publicArchiveMeta(meta, caller), qbj: resultsOnlyQbj(body?.qbj), json: null, resultsOnly: true });
  }
  res.json({ meta: publicArchiveMeta(meta, caller, true), qbj: body?.qbj ?? null, json: body?.json ?? null });
}));

// A player who played in a game asks for its scoresheet. The game's
// moderators (and admins) see the request on their /games and answer it.
app.post('/api/games/:id/request', ah(async (req, res) => {
  const caller = archiveCaller(req.body);
  if (!caller.account) return res.status(401).json({ error: 'not_logged_in' });
  const out = await withArchiveLock(String(req.params.id), async () => {
    const meta = await artifacts.getArchivedMeta(req.params.id);
    if (!meta || !archivePlayed(caller, meta)) return { status: 404, error: 'not_found' };
    meta.requests ||= [];
    let r = meta.requests.find((x) => x.accountId === caller.account.id);
    if (r?.status === 'approved') return { ok: true, status: 'approved' };
    if (!r) {
      if (meta.requests.length >= 200) return { status: 429, error: 'too_many_requests' };
      r = { accountId: caller.account.id, at: Date.now() };
      meta.requests.push(r);
    }
    r.name = String(caller.account.displayName || caller.account.username).slice(0, 40);
    r.status = 'pending';
    r.at = Date.now();
    await artifacts.saveArchivedMeta(meta);
    return { ok: true, status: 'pending' };
  });
  if (out.error) return res.status(out.status).json({ error: out.error });
  res.json(out);
}));

// A moderator of the game (or an admin) answers a request: approve | deny.
app.post('/api/games/:id/requests/:accountId', ah(async (req, res) => {
  const caller = archiveCaller(req.body);
  const decision = req.body?.decision === 'approve' ? 'approved' : req.body?.decision === 'deny' ? 'denied' : null;
  if (!decision) return res.status(400).json({ error: 'bad_decision' });
  const out = await withArchiveLock(String(req.params.id), async () => {
    const meta = await artifacts.getArchivedMeta(req.params.id);
    if (!meta || !archiveOwns(caller, meta)) return { status: 404, error: 'not_found' };
    const r = (meta.requests || []).find((x) => x.accountId === req.params.accountId);
    if (!r) return { status: 404, error: 'no_request' };
    r.status = decision;
    r.decidedAt = Date.now();
    await artifacts.saveArchivedMeta(meta);
    return { ok: true, status: decision };
  });
  if (out.error) return res.status(out.status).json({ error: out.error });
  res.json(out);
}));

// Put a game back in front of a moderator: a new MODAQ room whose shared game
// IS the archived one, so the page opens on it — to fix a score or export.
// Scoring it there files a fresh archive entry; the original stays as it was.
app.post('/api/games/:id/reopen', ah(async (req, res) => {
  const meta = await artifacts.getArchivedMeta(req.params.id);
  // Owners only, admins included: the reopened page shows the packet.
  if (!meta || !archiveOwns({ ...archiveCaller(req.body), admin: false }, meta)) return res.status(404).json({ error: 'not_found' });
  const body = await artifacts.getArchivedBody(meta.id);
  if (!body?.json) return res.status(409).json({ error: 'no_modaq_copy' });
  const teams = (meta.teams || []).join(' vs ');
  const room = store.createRoom({
    name: `Reopened: ${teams || meta.round || meta.id}`.slice(0, 60),
    settings: { modaqMode: true, modaqLite: true }
  });
  room.modaqState = { seq: 1, round: 'lite', json: body.json, by: null, at: Date.now() };
  await artifacts.saveModaqState(room.code, room.modaqState);
  // Scoring it here edits the same game, not a copy dated today: the room
  // files into the original entry for as long as it's this game (a new game
  // started in the room gets its own).
  room.archive = {
    id: meta.id,
    round: 'lite',
    teamsKey: [...(meta.teams || [])].sort().join('|'),
    startedAt: meta.startedAt,
    accounts: [],
    events: 1,
    continues: true
  };
  store.persistNow(room);
  res.json({ code: room.code, readerToken: room.readerToken, coReaderToken: room.coReaderToken });
}));

// public tournament directory (browse + request to moderate)
app.get('/tournaments', (_req, res) => res.sendFile(path.join(publicDir, 'directory.html')));

// packet parser (.docx -> the JSON a reader loads); calls /api/yapp/parse
app.get('/yapp', (_req, res) => res.sendFile(path.join(publicDir, 'yapp.html')));

// tournament director console
app.get('/t/:code', (_req, res) => res.sendFile(path.join(publicDir, 'tournament.html')));
// A moderator's invite: sign in, ask to join, and once approved, pick a room.
app.get('/t/:code/join', (_req, res) => res.sendFile(path.join(publicDir, 'join.html')));

// Player landing page for a whole tournament (content is key-gated by the API).
app.get('/tp/:code/gameday', (_req, res) => res.sendFile(path.join(publicDir, 'gameday.html')));
app.get('/tp/:code', (_req, res) => res.sendFile(path.join(publicDir, 'player-tournament.html')));

// room.html serves any /r/CODE deep link
app.get('/r/:code', (_req, res) => res.sendFile(path.join(publicDir, 'room.html')));
// A room's settings on their own page (the MODAQ reader's "Room options").
// Klaxon's own scoresheet: score a game without MODAQ (see scoresheet.js).
app.get('/r/:code/score', (_req, res) => res.sendFile(path.join(publicDir, 'scoresheet.html')));
app.get('/r/:code/grid', (_req, res) => res.sendFile(path.join(publicDir, 'grid.html')));
app.get('/t/:code/day', (_req, res) => res.sendFile(path.join(publicDir, 'festivus.html')));
app.get('/r/:code/options', (_req, res) => res.sendFile(path.join(publicDir, 'room-options.html')));

// klaxonbuzz.com/CODE — the shortest possible link to hand a player. A room
// code (4 letters) lands on the room's join page; a tournament code (5) on the
// tournament's public stats. Anything unknown falls through to the usual 404.
app.get('/:code([A-Za-z0-9]{4,5})', (req, res, next) => {
  const code = req.params.code.toUpperCase();
  const qi = req.originalUrl.indexOf('?');
  const qs = qi >= 0 ? req.originalUrl.slice(qi) : '';
  if (store.getRoom(code)) return res.redirect(`/r/${code}${qs}`);
  if (store.getTournament(code)) return res.redirect(`/t/${code}/stats`);
  next();
});

const httpServer = createServer(app);
const io = new Server(httpServer, {
  // websocket-first with polling fallback => reliable behind hostile proxies
  transports: ['websocket', 'polling'],
  pingInterval: 10000,
  pingTimeout: 8000,
  // The shared MODAQ game state (packet included) rides the socket; the
  // default 1 MB cap is too tight for a long packet.
  maxHttpBufferSize: 8 * 1024 * 1024
});

// ---------------------------------------------------------------------------
// Per-socket runtime state: which room/player, and the AUTHORITATIVE round
// trip time the server measured itself (used to clamp buzz timestamps so a
// client cannot claim a physically impossible early press).
// ---------------------------------------------------------------------------
const sock = new Map(); // socket.id -> { roomCode, playerId, minRtt }

// The public member id for the secret a browser joins with (see 'join'). Same
// browser, same id, in every room. Without a usable secret: undefined, and
// joinRoom mints a one-off id.
const memberIdFor = (secret) => (typeof secret === 'string' && secret
  ? createHash('sha256').update(`klaxon-member:${secret}`).digest('base64url').slice(0, 24)
  : undefined);

// Whether a tournament room admits only its roster's players. Only when there
// is a roster to pick from: a tournament that never entered one has nobody to
// call official, and its rooms take typed names as before.
function rosterRequired(room, tteams) {
  if (!room.tournamentCode || room.settings.shootout || room.correctionOf) return false;
  return [...(tteams || []), ...(room.roster?.teams || [])].some((t) => t.players?.length);
}
const normKey = store.normTeam;
// The roster's spelling of a team a player named (case and punctuation aside).
function findRosterTeam(room, tteams, name) {
  const key = normKey(name);
  if (!key) return null;
  return [...(room.roster?.teams || []), ...(tteams || [])].find((t) => normKey(t.name) === key)?.name || null;
}
// A roster player by the name typed, on the team typed.
function findRosterPlayer(room, tteams, team, name) {
  const tkey = normKey(team), pkey = normKey(name);
  if (!tkey || !pkey) return null;
  for (const t of [...(room.roster?.teams || []), ...(tteams || [])]) {
    if (normKey(t.name) !== tkey) continue;
    const player = t.players.find((p) => p === name) || t.players.find((p) => normKey(p) === pkey);
    if (player) return { team: t.name, player };
  }
  return null;
}
// A browser's sockets, handed to the seat it now shares (see "seats" in store.js).
function moveSockets(room, fromId, toId) {
  if (!fromId || fromId === toId) return;
  for (const [sid, ctx] of sock) {
    if (ctx.roomCode !== room.code || ctx.playerId !== fromId) continue;
    ctx.playerId = toId;
    ctx.deviceId = ctx.deviceId || fromId;
    store.attachSocket(room, toId, sid, ctx.deviceId);
  }
}
// This browser plays as `holder` from here on. A member of its own (someone
// who joined under another name, or was waiting to be let in) is dropped.
function takeSeat(room, deviceId, holder) {
  if (!deviceId || deviceId === holder.id) return holder.id;
  const own = room.members.get(deviceId);
  if (own && (own.role === 'player' || own.role === 'pending')) {
    store.dropMember(room, deviceId, holder.id);
    moveSockets(room, deviceId, holder.id);
  }
  store.shareSeat(room, deviceId, holder.id);
  return holder.id;
}
// "That's me on another device", confirmed: the page asking joins again, now
// as the player it shares with the first one.
function letInAsSame(room, m) {
  const who = store.confirmSamePerson(room, m);
  const acct = who.claim && m.accountId && room.tournamentCode ? accounts.getAccount(m.accountId) : null;
  if (acct) accounts.setRosterPick(acct, room.tournamentCode, who.claim);
  emitToMember(room, m.id, 'join_approved', { team: who.team, player: who.player, roster: !!who.claim });
  return who;
}
// Something for one member's own page (every tab of theirs).
function emitToMember(room, playerId, event, payload) {
  for (const [sid, ctx] of sock) {
    if (ctx.roomCode === room.code && ctx.playerId === playerId) io.sockets.sockets.get(sid)?.emit(event, payload);
  }
}

// A player joined a roster room without picking themselves out of the roster.
// Kept with the tournament (so the director sees it whenever they look) and
// pushed live to anyone watching the console.
async function recordOffRosterJoin(room, member) {
  const alert = {
    room: room.code,
    playerId: member.id,
    name: member.name,
    team: member.team || member.assignedTeam || '',
    at: Date.now()
  };
  if (room.tournamentCode) {
    await artifacts.addRosterAlert({ kind: 't', code: room.tournamentCode }, alert);
  }
  io.to(room.code).emit('roster_alert', alert);
  emitToStaff(room.code, 'roster_alert', alert);
  console.log(`off-roster join: ${member.name} in room ${room.code}`);
}

// --- MASSINGER: server-side pick clock --------------------------------------
// The per-pick timer has to be enforced here, not in the moderator's browser:
// the teams are picking from their own pages, and a closed laptop must not
// stall the phase. When the deadline passes the server bans at random for the
// team on the clock, exactly as the rules require.
const massingerTimers = new Map();   // room code -> timeout handle

function clearMassingerTimer(code) {
  const handle = massingerTimers.get(code);
  if (handle) {
    clearTimeout(handle);
    massingerTimers.delete(code);
  }
}

function armMassingerTimer(room) {
  clearMassingerTimer(room.code);
  const m = room.massinger;
  if (!m || m.status !== 'active' || !m.deadline) return;
  const wait = Math.max(0, m.deadline - Date.now());
  massingerTimers.set(room.code, setTimeout(() => {
    massingerTimers.delete(room.code);
    const live = store.getRoom(room.code);
    if (!live || live.massinger !== m || m.status !== 'active') return;
    const result = store.massingerRandomBan(live, 'timeout');
    if (result.error) return;
    persistMassinger(live);
    emitState(live);
    armMassingerTimer(live);          // next team is now on the clock
  }, wait));
}

function persistMassinger(room) {
  const m = room.massinger;
  if (!m) return;
  artifacts.saveMassinger(room.code, m.round, m).catch((e) => console.error('persist massinger failed:', e));
}

// Everything that changes the board funnels through here: persist it, push it
// to every client, and re-arm the clock for whoever is now picking.
function afterMassingerChange(room) {
  persistMassinger(room);
  armMassingerTimer(room);
  emitState(room);
}

function emitState(room) {
  // Whatever changed the board is saved with the room (see store.flushRooms).
  store.touchRoom(room);
  // A new head of the queue has the floor (see answers.followQueue); the
  // moderator's live answer card follows it.
  if (answers.followQueue(room)) {
    emitToStaff(room.code, 'answers', answers.forStaff(room, (id) => store.memberName(room, id)));
  }
  // At most one broadcast per room per STATE_EMIT_MS. The first goes at once
  // (a lone buzz or ruling is never held back); anything more inside the
  // window is folded into one more broadcast at its end, built from the room
  // as it is then. A burst used to send the whole state to the whole room once
  // per change: N people reconnecting after a restart was N^2 sends, at the
  // moment the server could least afford them. Buzzes, rulings and resets have
  // their own immediate events; this is the full picture that follows them.
  const pending = stateEmits.get(room.code);
  if (pending) { pending.again = true; return; }
  sendState(room);
  const entry = { again: false, timer: null };
  const tick = () => {
    if (!entry.again) { stateEmits.delete(room.code); return; }
    entry.again = false;
    sendState(store.getRoom(room.code) || room);
    entry.timer = setTimeout(tick, STATE_EMIT_MS);
  };
  entry.timer = setTimeout(tick, STATE_EMIT_MS);
  stateEmits.set(room.code, entry);
}
const STATE_EMIT_MS = Number(process.env.KLAXON_STATE_EMIT_MS) || 50;
const stateEmits = new Map(); // room code -> { again, timer } while a window is open

function sendState(room) {
  io.to(room.code).emit('state', store.publicState(room));
  pushTables(room);
  // The moderator's recent-buzzes list rides along, to staff only: it names
  // who cleared what. Every buzzer change ends in an emitState, so this is
  // the one place that keeps it current.
  emitToStaff(room.code, 'recent', store.recentActivity(room));
}

// --- team phones -------------------------------------------------------------
// Each phone is sent its own team's match (null between matches), and only
// when that changed. `gameday_news` says something it shows between matches
// did: the page reads that again itself.
function tableMatch(t, team) {
  const room = gameday.matchRoom(t, team);
  return room ? gameday.matchView(room, team) : null;
}
function pushTables(room) {
  const t = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  if (!gameday.on(t)) return;
  for (const [sid, ctx] of sock) {
    if (ctx.table?.code !== t.code) continue;
    const match = tableMatch(t, ctx.table.team);
    const text = JSON.stringify(match);
    if (text === ctx.table.sent) continue;
    ctx.table.sent = text;
    io.sockets.sockets.get(sid)?.emit('table_match', match);
  }
}
function gamedayNews(t) {
  io.to(`gameday:${t.code}`).emit('gameday_news', { on: gameday.on(t) });
}

// For presses that change nothing but the list (a locked buzzer being
// hammered): one update per room per quarter second, not one per press.
const recentTimers = new Map();
function emitRecentSoon(room) {
  if (recentTimers.has(room.code)) return;
  recentTimers.set(room.code, setTimeout(() => {
    recentTimers.delete(room.code);
    emitToStaff(room.code, 'recent', store.recentActivity(room));
  }, 250));
}

// Deliver an event to a room's staff sockets only (reader/co-reader) — used
// for director messages, which players must never receive. `except` skips one
// socket (the sender of a change that the others need to hear about).
// The director changed what is released (a round, a tiebreaker, the order):
// every moderator page in the tournament re-reads what it can use, so a
// tiebreaker released mid-game is there when the tie comes.
function notifyPacketsChanged(t) {
  for (const rc of t.roomCodes) emitToStaff(rc, 'packets_changed', { at: Date.now() });
  // A festivus room's packet list is built from the day and the files there are.
  if (festivus.on(t)) syncFestivusSessions(t).catch((e) => console.error('festivus sync failed:', e));
}

// The tournament's registered teams, for the waiting-for-next-game state and
// the join gate. Read from the tournament roster at most every 30 s per room.
async function tournamentTeamsFor(room) {
  if (!room.tournamentCode || room.settings.shootout) return [];
  const now = Date.now();
  if (room._ttAt && now - room._ttAt < 30_000) return room.tournamentTeams || [];
  let teams = [];
  try {
    const text = await artifacts.getRoster(store.bucketForRoom(room));
    if (text) teams = parseQbjRoster(text).teams || [];
  } catch { /* no roster, or not one we can read: nobody is "waiting" */ }
  room._ttAt = now;
  store.setTournamentTeams(room, teams);
  return teams;
}

// Where the packet goes in a compact shared game (see modaq_state): the JSON
// string MODAQ's client puts in place of game.packet.
const packetMarker = (ref) => `"__KLAXON_PACKET_${ref}__"`;

function emitToStaff(roomCode, event, payload, except = null) {
  let delivered = 0;
  for (const [sid, ctx] of sock) {
    if (sid === except) continue;
    if (ctx.roomCode === roomCode && ctx.staffRole) {
      const sk = io.sockets.sockets.get(sid);
      if (sk) { sk.emit(event, payload); delivered++; }
    }
  }
  return delivered;
}

// --- Shared MODAQ game state ----------------------------------------------
// The moderator page pushes MODAQ's serialized game on every change; it's kept
// here (and on disk) so a reload on another device, or a second moderator,
// gets the same game at the same question. Loaded from disk on first use
// after a restart. STAFF ONLY — it contains the packet.
// The shared game on disk is for a restart or a reload after one: everything
// live reads room.modaqState. It is the whole game with its packet, and
// MODAQ sends one every few seconds while reading, so it's written at most
// every MODAQ_STATE_WRITE_MS per room (shutdown writes what's waiting).
const MODAQ_STATE_WRITE_MS = 2000;
const modaqStateWrites = new Map(); // room code -> { timer, room }
function saveModaqStateSoon(room) {
  if (modaqStateWrites.has(room.code)) return;
  const entry = { room, timer: null };
  entry.timer = setTimeout(() => {
    modaqStateWrites.delete(room.code);
    writeModaqState(room);
  }, MODAQ_STATE_WRITE_MS);
  entry.timer.unref?.();
  modaqStateWrites.set(room.code, entry);
}
function writeModaqState(room) {
  if (!room.modaqState) return Promise.resolve();
  return artifacts.saveModaqState(room.code, room.modaqState).catch((e) => console.error('modaq state save failed:', e));
}
function flushModaqStates() {
  const all = [...modaqStateWrites.values()];
  modaqStateWrites.clear();
  return Promise.allSettled(all.map((e) => { clearTimeout(e.timer); return writeModaqState(e.room); }));
}

async function modaqStateFor(room) {
  if (room.modaqState === undefined) {
    const st = (await artifacts.getModaqState(room.code)) || null;
    room.modaqState = st && ownGame(room, st) ? st : null;
  }
  return room.modaqState;
}

// Is this saved game (shared state or a filed one) this room's, and not left
// on disk by an earlier room that was dealt the same code? Codes are 4
// characters and a room ages out after 30 days, so it has happened: anything
// saved before this room existed belongs to someone else. (createRoom no
// longer deals a code with files; this covers rooms already given one.)
function ownGame(room, rec) {
  return !room.createdAt || (Number(rec?.at) || 0) >= room.createdAt;
}
const MODAQ_STATE_MAX = 6 * 1024 * 1024;

// --- the game archive ----------------------------------------------------------
// Every MODAQ game with something scored in it is filed in the archive (see
// artifacts.saveArchivedGame) as it's played, so the results survive the
// moderator closing the tab, the room ageing out, and a restart. The room
// keeps which archive entry the game on screen is (`room.archive`); a new
// entry starts when the game does — a different round or different teams, or
// a game with nothing scored after one that had something.
const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');
const roomTokenHashes = (room) => [room.readerToken, room.coReaderToken].filter(Boolean).map(hashToken);

// Admins recover any game. Named by account username in KLAXON_ADMINS
// (comma-separated), so there's no admin until the operator says who it is.
// Admins other admins added are marked on the account itself. The env ones
// can't be removed from the page — that's what keeps the operator from being
// locked out.
const ADMINS = new Set(String(process.env.KLAXON_ADMINS || '').split(',').map((u) => u.trim().toLowerCase()).filter(Boolean));
const envAdmin = (account) => !!account && ADMINS.has(String(account.username).toLowerCase());
const isAdmin = (account) => envAdmin(account) || account?.admin === true;

const archiveTimers = new Map(); // room code -> pending write
const ARCHIVE_WRITE_MS = 2000;
// Shutdown: write the games still waiting (a deploy would lose the last 2 s).
function flushArchives() {
  const codes = [...archiveTimers.keys()];
  for (const c of codes) clearTimeout(archiveTimers.get(c));
  archiveTimers.clear();
  return Promise.allSettled(codes.map((c) => { const r = store.getRoom(c); return r ? writeArchive(r) : null; }));
}

function countBuzzes(match) {
  return (Array.isArray(match?.match_questions) ? match.match_questions : [])
    .reduce((n, q) => n + (Array.isArray(q?.buzzes) ? q.buzzes.length : 0), 0);
}

// A new QBJ from the reader's page: decide which archive entry it belongs to
// and queue the write. `accountId` is whoever sent it, if logged in.
// A correction room's game goes back over the tournament game it came from,
// as a finished game, a second after the director stops changing it.
const correctionTimers = new Map();
function saveCorrection(room, qbj, regulation) {
  clearTimeout(correctionTimers.get(room.code));
  correctionTimers.set(room.code, setTimeout(async () => {
    correctionTimers.delete(room.code);
    const c = room.correctionOf;
    try {
      await artifacts.saveExport({ kind: 't', code: c.tournament }, {
        room: c.room, round: c.round, qbj: { ...qbj, _correctedAt: Date.now() }, inProgress: false, regulation, at: Date.now()
      });
      buzzRank.reload(c.tournament);
    } catch (e) { console.error('correction write-back failed:', e); }
  }, 1000));
}

function trackArchive(room, match, accountId) {
  if (!match || typeof match !== 'object') { room.archive = null; return; }
  const events = countBuzzes(match);
  if (events === 0) {
    // A fresh game after a scored one: the scored one is finished with.
    if (room.archive?.events > 0) room.archive = null;
    return;
  }
  const round = String(room.modaqState?.round ?? '');
  const teams = (Array.isArray(match.match_teams) ? match.match_teams : []).map((mt) => String(mt?.team?.name ?? ''));
  const teamsKey = [...teams].sort().join('|');
  const a = room.archive;
  if (!a || a.round !== round || a.teamsKey !== teamsKey) {
    room.archive = { id: `${room.code}-${Date.now().toString(36)}-${uuid().slice(0, 8)}`, round, teamsKey, startedAt: Date.now(), accounts: [], events };
  }
  room.archive.events = events;
  if (accountId && !room.archive.accounts.includes(accountId)) room.archive.accounts.push(accountId);
  // Logged-in players who are here for it. They don't own the game — they may
  // see that it happened and ask a moderator for its scoresheet.
  room.archive.players ||= [];
  for (const [, c] of sock) {
    if (c.roomCode === room.code && !c.staffRole && c.accountId && !room.archive.players.includes(c.accountId)) {
      room.archive.players.push(c.accountId);
    }
  }
  room.archiveQbj = match;
  store.touchRoom(room);
  if (!archiveTimers.has(room.code)) {
    archiveTimers.set(room.code, setTimeout(() => {
      archiveTimers.delete(room.code);
      writeArchive(room).catch((e) => console.error('game archive write failed:', e));
    }, ARCHIVE_WRITE_MS));
  }
}

// Meta edits (a filing, a request, an answer to one) read-modify-write the
// same file; one at a time per game, or a request could vanish under a filing.
const archiveLocks = new Map();
function withArchiveLock(id, fn) {
  const prev = archiveLocks.get(id) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  archiveLocks.set(id, next);
  next.finally(() => { if (archiveLocks.get(id) === next) archiveLocks.delete(id); }).catch(() => {});
  return next;
}

function writeArchive(room) {
  const a = room.archive;
  if (!a || !room.archiveQbj) return Promise.resolve();
  return withArchiveLock(a.id, () => writeArchiveNow(room, a));
}

async function writeArchiveNow(room, a) {
  const sheet = room.scoresheet;
  const state = await modaqStateFor(room);
  const prev = await artifacts.getArchivedMeta(a.id);
  const tournament = room.tournamentCode ? store.getTournament(room.tournamentCode) : null;
  // MODAQ's own copy of the game, so it can be reopened and re-scored — only
  // while the shared game is still this one (the round is the check we have).
  const json = state?.json && String(state.round ?? '') === a.round
    ? state.json
    : (await artifacts.getArchivedBody(a.id))?.json ?? null;
  // A reopened game carries on its original entry (see /reopen): it keeps
  // where and when it was played; only the score and the edit time move.
  const keep = a.continues && prev;
  await artifacts.saveArchivedGame({
    id: a.id,
    room: keep ? prev.room : room.code,
    roomName: keep ? prev.roomName : room.name,
    roomCreatedAt: keep ? prev.roomCreatedAt ?? null : room.createdAt ?? null,
    tournament: keep ? prev.tournament ?? null : tournament ? { code: tournament.code, name: tournament.name } : null,
    round: keep ? prev.round : a.round,
    ...(keep && prev.legacy ? { legacy: true } : {}),
    ...(keep ? { reopenedIn: room.code } : {}),
    teams: sheet ? sheet.teams.map((t) => t.name) : [],
    scores: sheet ? sheet.scores : [],
    current: sheet ? sheet.current : 0,
    total: sheet ? sheet.total : 0,
    startedAt: prev?.startedAt ?? a.startedAt,
    updatedAt: Date.now(),
    ended: !!room.ended,
    hasQbj: true,
    ...summarizeQbj(room.archiveQbj),
    owners: {
      tokens: [...new Set([...(prev?.owners?.tokens || []), ...roomTokenHashes(room)])],
      accounts: [...new Set([...(prev?.owners?.accounts || []), ...a.accounts])]
    },
    players: [...new Set([...(prev?.players || []), ...(a.players || [])])],
    requests: prev?.requests || []
  }, { qbj: room.archiveQbj, json });
}

// Which archived games may this caller have? `tokens` are the staff tokens
// the browser holds; an account adds the games it scored in; an admin, all.
function archiveCaller(body) {
  const account = accounts.accountForSession(body?.sessionToken);
  const tokens = (Array.isArray(body?.tokens) ? body.tokens : []).slice(0, 500)
    .filter((t) => typeof t === 'string' && t.length >= 16 && t.length <= 200);
  return { account, admin: isAdmin(account), hashes: new Set(tokens.map(hashToken)) };
}
function archiveOwns(caller, meta) {
  if (caller.admin) return true;
  if (caller.account && (meta.owners?.accounts || []).includes(caller.account.id)) return true;
  return (meta.owners?.tokens || []).some((h) => caller.hashes.has(h));
}
// A player's scoresheet request, answered: they get the results.
const archiveGranted = (caller, meta) => !!caller.account &&
  (meta.requests || []).some((r) => r.accountId === caller.account.id && r.status === 'approved');
const archivePlayed = (caller, meta) => !!caller.account && (meta.players || []).includes(caller.account.id);

// What the page may show. Owners see who asked for the scoresheet; a player
// sees only where their own request stands.
function publicArchiveMeta({ owners, players, requests, ...meta }, caller = null, owned = false) {
  if (owned) {
    meta.requests = (requests || []).map(({ accountId, ...r }) => ({ ...r, id: accountId }));
  } else if (caller?.account) {
    const mine = (requests || []).find((r) => r.accountId === caller.account.id);
    if (mine) meta.myRequest = { status: mine.status, at: mine.at };
  }
  return meta;
}

// A match QBJ with only what a score needs: team and player names, who buzzed
// where and for how much, bonus points. Built up from nothing rather than
// stripped down, so a field MODAQ adds later can't carry question text through.
function resultsOnlyQbj(qbj) {
  if (!qbj || typeof qbj !== 'object') return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined);
  const name = (x) => ({ name: String(x?.name ?? '') });
  const qref = (q) => (q && typeof q === 'object'
    ? { question_number: num(q.question_number), type: q.type === 'bonus' ? 'bonus' : 'tossup', parts: num(q.parts) }
    : undefined);
  const arr = (v) => (Array.isArray(v) ? v : []);
  return {
    tossups_read: num(qbj.tossups_read),
    overtime_tossups_read: num(qbj.overtime_tossups_read),
    match_teams: arr(qbj.match_teams).map((mt) => ({
      team: name(mt?.team),
      forfeit_loss: mt?.forfeit_loss === true,
      bonus_points: num(mt?.bonus_points),
      bonus_bounceback_points: num(mt?.bonus_bounceback_points),
      match_players: arr(mt?.match_players).map((mp) => ({
        player: name(mp?.player),
        tossups_heard: num(mp?.tossups_heard),
        answer_counts: arr(mp?.answer_counts).map((ac) => ({ answer: { value: num(ac?.answer?.value) }, number: num(ac?.number) }))
      })),
      lineups: arr(mt?.lineups).map((l) => ({ first_question: num(l?.first_question), players: arr(l?.players).map(name) }))
    })),
    match_questions: arr(qbj.match_questions).map((q) => ({
      question_number: num(q?.question_number),
      tossup_question: qref(q?.tossup_question),
      replacement_tossup_question: qref(q?.replacement_tossup_question),
      buzzes: arr(q?.buzzes).map((b) => ({
        player: name(b?.player),
        team: name(b?.team),
        buzz_position: { word_index: num(b?.buzz_position?.word_index) },
        result: { value: num(b?.result?.value) }
      })),
      bonus: q?.bonus ? {
        question: qref(q.bonus.question),
        parts: arr(q.bonus.parts).map((p) => ({ controlled_points: num(p?.controlled_points), bounceback_points: num(p?.bounceback_points) }))
      } : undefined
    }))
  };
}

// A scoped reader's staff screen in this room, now that it is reading a
// round they weren't assigned: no longer staff here. Their page goes to their
// assignments (see join.js); a later round of theirs lets them back in.
function revokeStaffSocket(room, sid, ctx, reason) {
  const sk = io.sockets.sockets.get(sid);
  if (sk) { sk.emit('staff_revoked', { reason, tournamentCode: room.tournamentCode || null }); sk.leave(room.code); }
  ctx.roomCode = null;
  ctx.playerId = null;
  ctx.staffRole = null;
  ctx.staffRounds = null;
  ctx.packetOk = false;
}

function revokeOtherRounds(room, round) {
  for (const [sid, ctx] of sock) {
    if (ctx.roomCode === room.code && ctx.staffRole && ctx.staffRounds instanceof Set && !ctx.staffRounds.has(String(round ?? ''))) {
      revokeStaffSocket(room, sid, ctx, 'not_your_round');
    }
  }
}

// The director changed what an account may moderate: its staff screens in
// this tournament rejoin under the new rules.
function revokeAccountStaff(t, accountId) {
  for (const [sid, ctx] of sock) {
    if (!ctx.staffRole || ctx.accountId !== accountId || !ctx.roomCode || !t.roomCodes?.has(ctx.roomCode)) continue;
    // Only screens that are staff on the account's strength: a reader link stays a reader link.
    if (ctx.staffRounds === ALL_ROUNDS && ctx.viaToken) continue;
    const room = store.getRoom(ctx.roomCode);
    if (room) revokeStaffSocket(room, sid, ctx, 'access_changed');
  }
}

// Eject a player's live socket(s) from a room (after the reader removes them).
function kickPlayer(room, playerId, reason) {
  for (const [sid, ctx] of sock) {
    if (ctx.roomCode === room.code && ctx.playerId === playerId) {
      const sk = io.sockets.sockets.get(sid);
      if (sk) { sk.emit('kicked', { reason }); sk.leave(room.code); }
      ctx.roomCode = null;
      ctx.playerId = null;
    }
  }
}

// "Staff" = reader or co-reader. Both may control the buzzer and scores.
function isStaff(socket, room) {
  const ctx = sock.get(socket.id);
  return !!ctx?.staffRole && ctx?.roomCode === room.code;
}

io.on('connection', (socket) => {
  sock.set(socket.id, { minRtt: 120 }); // optimistic default until measured

  // Every handler is registered through this. What a client sends is never
  // trusted to be the right shape: `ack` is a function or undefined (a client
  // can put anything in that place, and calling a 1 threw), and a handler that
  // throws, now or after an await, costs that one message. socket.io catches
  // neither, so either one used to end the process and every game on it.
  const on = (event, handler) => socket.on(event, (...args) => {
    const last = args[args.length - 1];
    const ack = typeof last === 'function' ? last : undefined;
    const payload = typeof args[0] === 'function' ? undefined : args[0];
    const failed = (e) => {
      console.error(`socket ${event} failed:`, e);
      ack?.({ error: 'server_error' });
    };
    try {
      const r = handler(payload, ack);
      if (typeof r?.catch === 'function') r.catch(failed);
    } catch (e) { failed(e); }
  });

  // --- clock sync (client-initiated, NTP-like) ---------------------------
  // Client sends t0; we reply with our serverTime. Client does the math over
  // several samples and keeps the lowest-RTT estimate.
  on('clock_sync', (_payload, ack) => {
    if (typeof ack === 'function') ack({ serverTime: Date.now() });
  });

  // --- server-initiated RTT probe (anti-cheat) ---------------------------
  // We measure RTT ourselves so the clamp bound can't be inflated by a client.
  // A round-trip the SERVER times: it emits `event` and waits for the client's
  // ack. We keep the minimum (best) sample in ctx[targetKey]. Samples larger
  // than maxRttSampleMs are dropped so a stalled/timed-out ack can't poison the
  // estimate (a client can only ever make a probe look *slower*, never faster).
  function measureRtt(event, targetKey) {
    const sent = Date.now();
    socket.timeout(DEFAULTS.rttProbeTimeoutMs).emit(event, { sent }, (err) => {
      if (err) return;
      const rtt = Date.now() - sent;
      if (rtt > DEFAULTS.maxRttSampleMs) return;
      const ctx = sock.get(socket.id);
      if (ctx) ctx[targetKey] = Math.min(ctx[targetKey] ?? rtt, rtt);
    });
  }
  const probeRtt = () => measureRtt('srv_ping', 'minRtt');
  for (let i = 0; i < 5; i++) setTimeout(probeRtt, i * 400);
  const rttTimer = setInterval(probeRtt, 15000);

  // --- join --------------------------------------------------------------
  on('join', async (sent, ack) => {
    const room = store.getRoom(sent?.roomCode);
    if (!room) return ack?.({ error: 'no_room' });
    // The `playerId` a browser sends is its secret: it proves who it is on a
    // reconnect. The id the room knows it by (and broadcasts) is derived from
    // it, so seeing someone's id in the room doesn't let you join as them.
    const payload = { ...sent, playerId: memberIdFor(sent.playerId) };

    // The presented credential determines the ACTUAL authority, not the
    // requested role — so a co-reader link can never grant full-reader powers,
    // and a bad token silently downgrades to spectator. Besides the room's
    // staff tokens, a logged-in account the director approved for the room's
    // tournament also authorizes as reader (denyReason says why when not).
    const requested = payload?.role;
    const token = payload?.staffToken;
    let role = 'player';
    let staffRole = null;
    let staffDenied = false;
    let denyReason = null;
    // ALL_ROUNDS for a staff token or a full moderator; a Set for a reader
    // assigned to rounds of this room (see accountRoomAccess).
    let staffRounds = null;
    if (requested === 'spectator') {
      role = 'spectator';
    } else if (requested === 'reader' || requested === 'co-reader') {
      if (token && token === room.readerToken) { role = staffRole = 'reader'; staffRounds = ALL_ROUNDS; }
      else if (token && token === room.coReaderToken) { role = staffRole = 'co-reader'; staffRounds = ALL_ROUNDS; }
      else {
        let viaAccount = 'error';
        try { viaAccount = await accountModeratorOk(room, payload?.sessionToken); } catch { /* fall through */ }
        if (viaAccount === true) {
          role = staffRole = 'reader';
          try { staffRounds = (await accountRoomAccess(room, payload?.sessionToken)).rounds || null; } catch { staffRounds = null; }
          if (!staffRounds) { role = 'spectator'; staffRole = null; staffDenied = true; denyReason = 'error'; }
        }
        else { role = 'spectator'; staffDenied = true; denyReason = viaAccount; }
      }
    }

    // A refused staff join changes nothing in the room. Both staff pages answer
    // a refusal by leaving (the gate, or the room's player page), and joining
    // this socket would overwrite whoever this browser already is here: a
    // player tab's member turned spectator, out of the list, its buzzes refused.
    if (staffDenied) {
      return ack?.({
        ok: true, playerId: payload?.playerId, role: 'spectator', staffDenied, denyReason,
        state: store.publicState(room), serverTime: Date.now()
      });
    }

    // This browser may share a player with another of the same person's (see
    // "one name, one person" in store.js): from here on
    // `payload.playerId` is the member it plays as, `deviceId` the browser.
    const deviceId = payload?.playerId;
    if (role === 'player' && payload) {
      payload.playerId = store.deviceSeatId(room, deviceId);
      // Still waiting for someone to confirm they are a player who is here (see
      // "one name, one person" in store.js): a reload asks the same thing again.
      const asked = room.members.get(deviceId);
      if (asked?.role === 'pending' && asked.wants && normKey(payload.name) === normKey(asked.wants.name)) {
        payload.sameAs = true;
        if (asked.wants.claim) {
          payload.guest = undefined;
          payload.rosterTeam = payload.team = asked.wants.claim.team;
          payload.rosterPlayer = asked.wants.claim.player;
        }
      }
    }

    // "Require team name": players must identify their team before the room
    // admits them. Staff and spectators are exempt, and a member who already
    // has a team on record keeps it across reconnects without resending it.
    if (role === 'player' && room.settings.requireTeam && !room.settings.shootout) {
      const known = room.members.get(payload?.playerId)?.team;
      if (!String(payload?.team ?? known ?? '').trim()) return ack?.({ error: 'team_required' });
    }

    // Already playing here (connected or not). A spectator switching to play
    // counts as a new player for the checks below.
    const wasPlayer = room.members.get(payload?.playerId)?.role === 'player';

    // A shootout's leaderboard runs all evening and is read by name, so a new
    // player gives a first and a last name, two letters or more each: "Ann"
    // and "A" are three different people by the second packet. Only for
    // someone new to the room — a player already in it reconnects under the
    // name they have.
    if (role === 'player' && room.settings.shootout && !wasPlayer
        && !shootout.fullName(payload?.name)) {
      return ack?.({ error: 'full_name_required' });
    }

    // The host called the game over. Staff still get in — the scoresheet, the
    // exports and the log are wanted most right after the end, and reopening
    // the room has to be possible from inside it.
    if (!staffRole && room.ended) return ack?.({ error: 'game_ended' });

    // At most MAX_PLAYERS players connected at once. Someone already in the
    // room always gets back in; only a new player is turned away.
    if (role === 'player' && !wasPlayer && store.roomIsFull(room)) {
      return ack?.({ error: 'room_full' });
    }

    // Someone picking a tournament team that isn't playing here yet joins as
    // that team's player and waits (store.refreshWaiting) rather than failing
    // the roster link and being reported as off the roster.
    let joinName = payload?.name, joinTeam = payload?.team;
    let rosterTeam = payload?.rosterTeam, rosterPlayer = payload?.rosterPlayer;
    // Who they are on the tournament roster. A pick from the gate is saved on
    // their account; an account with a saved pick and no pick sent (a typed
    // name, an automatic rejoin) gets it back, so every room of the
    // tournament links them whatever name the account carries. A player who
    // said "I'm not on the roster" (guest) is taken at their word.
    const joinAccount = role === 'player' ? accounts.accountForSession(payload?.sessionToken) : null;
    let claim = null;
    if (role === 'player' && room.tournamentCode && !room.settings.shootout) {
      const tteams = await tournamentTeamsFor(room);
      const onRoster = (team, player) => [...tteams, ...(room.roster?.teams || [])]
        .some((t) => t.name === team && t.players.includes(player));
      if (rosterTeam && rosterPlayer && onRoster(rosterTeam, rosterPlayer)) {
        claim = { team: rosterTeam, player: rosterPlayer };
        if (joinAccount) accounts.setRosterPick(joinAccount, room.tournamentCode, claim);
      } else if (!rosterPlayer && !payload?.guest && joinAccount) {
        const saved = joinAccount.rosterPicks?.[room.tournamentCode];
        if (saved && onRoster(saved.team, saved.player)) {
          claim = { team: saved.team, player: saved.player };
          rosterTeam = joinTeam = saved.team;
          rosterPlayer = saved.player;
        }
      }
      // Someone already on the roster here (picked, linked by the moderator,
      // or added by them) who reconnects without saying so again.
      const known = room.members.get(payload?.playerId);
      if (!claim && !rosterPlayer && known?.role === 'player') {
        const was = known.rosterTeam && known.rosterPlayer
          ? { team: known.rosterTeam, player: known.rosterPlayer } : known.claim;
        if (was && onRoster(was.team, was.player)) {
          claim = { team: was.team, player: was.player };
          rosterTeam = joinTeam = was.team;
          rosterPlayer = was.player;
        }
      }
      // A name typed exactly as the roster has it, on that team, is that player.
      if (!claim && !rosterPlayer && !payload?.guest) {
        const hit = findRosterPlayer(room, tteams, joinTeam, joinName);
        if (hit) {
          claim = hit;
          rosterTeam = joinTeam = hit.team;
          rosterPlayer = joinName = hit.player;
        }
      }
      // They're that roster player from here on, whatever name this browser or
      // their account had: nobody should have to wait for the moderator to see it.
      if (claim) joinName = claim.player;
      // Nobody plays in a tournament room without being on its roster: anyone
      // else asks the moderator, and watches until they're added (or not).
      if (!claim && rosterRequired(room, tteams)) {
        const team = findRosterTeam(room, tteams, joinTeam);
        const name = String(joinName ?? '').trim().replace(/\s+/g, ' ');
        if (!team) return ack?.({ error: 'team_not_in_tournament' });
        if (!name || name === 'Player') return ack?.({ error: 'name_required' });
        role = 'pending';
        joinTeam = team;
        joinName = name;
        rosterTeam = rosterPlayer = undefined;
      }
      const playing = new Set(store.playingTeamNames(room));
      if (rosterTeam && !playing.has(rosterTeam) &&
          (room.tournamentTeams || []).some((t) => t.name === rosterTeam)) {
        joinName = rosterPlayer || joinName;
        joinTeam = rosterTeam;
        rosterTeam = undefined;
        rosterPlayer = undefined;
      }
    }
    // One name, one person (see store.js). Nothing between here and joinRoom
    // waits, so two people asking at once can't both get the name.
    let wants = null;
    if (role === 'player') {
      const had = room.members.get(payload?.playerId);
      const hadName = had?.role === 'player' ? store.displayName(had) : null;
      const newName = hadName && joinName && normKey(joinName) !== normKey(hadName) && normKey(joinName) !== normKey(had.name);
      if (payload?.playerId !== deviceId && (newName || (claim && had?.claim
          && (claim.team !== had.claim.team || claim.player !== had.claim.player)))) {
        // This browser shared a player with another, and now says it's someone else.
        store.leaveSeat(room, deviceId);
        payload.playerId = deviceId;
      } else if (newName && store.namesFixed(room)) {
        joinName = hadName;   // their points are under the name they have
      }
      const taken = store.nameTaken(room, { deviceId, memberId: payload?.playerId, name: joinName, team: joinTeam, claim });
      if (taken) {
        const theirs = !!deviceId && (store.samePerson(room, deviceId, taken.id)
          || (!!joinAccount && joinAccount.id === taken.accountId));
        if (theirs) {
          store.markSamePerson(room, taken.id, deviceId);
          if (taken.holder) payload.playerId = takeSeat(room, deviceId, taken.holder);
        } else if (payload?.sameAs === true && deviceId) {
          wants = { id: taken.id, name: String(claim?.player || joinName).trim().slice(0, 60), claim };
          role = 'pending';
          rosterTeam = rosterPlayer = undefined;
          // Never through a player this browser shares: it asks as itself.
          store.leaveSeat(room, deviceId);
          payload.playerId = deviceId;
        } else {
          return ack?.({
            error: 'name_taken', name: String(claim?.player || joinName).trim().slice(0, 60),
            connected: taken.holder?.connected === true
          });
        }
      } else {
        store.releaseGuess(room, joinName);
      }
    }
    // The player it shares, if any: this device's account doesn't replace theirs.
    const sharedAccount = room.members.get(payload?.playerId)?.accountId;
    const member = store.joinRoom(room, {
      playerId: payload?.playerId,
      name: joinName,
      role,
      team: joinTeam,
      rosterTeam,
      rosterPlayer
    });
    if (role === 'player') {
      delete member.wants;
      member.accountId = joinAccount?.id || (member.id !== deviceId && sharedAccount) || null;
      if (claim) member.claim = claim;
      else if (payload?.guest || payload?.rosterPlayer) member.claim = null;
      store.refreshWaiting(room);
    }
    if (role === 'pending') {
      member.accountId = accounts.accountForSession(payload?.sessionToken)?.id || null;
      member.claim = null;
      if (wants) member.wants = wants; else delete member.wants;
      member.rosterTeam = member.rosterPlayer = null;
      room.queue = room.queue.filter((q) => q.playerId !== member.id);
      store.syncPhase(room);
      // A new request (not the same one reconnecting): the moderator hears it.
      if (!member.requestedAt) {
        member.requestedAt = Date.now();
        // The tossup they turned up on: if they're let in, they come in there.
        if (store.seatGateOn(room)) member.arrivedQ = store.arrivalQuestion(room);
        emitToStaff(room.code, 'join_request', { playerId: member.id, name: member.name, team: member.team, sameAs: !!wants });
      }
    }

    // Joining another room of the tournament is leaving the earlier ones this
    // browser has dropped out of, once their game is over (or isn't theirs).
    if (role === 'player' && room.tournamentCode) {
      const t = store.getTournament(room.tournamentCode);
      for (const rc of t?.roomCodes || []) {
        if (rc === room.code) continue;
        const other = store.getRoom(rc);
        const was = other?.members.get(member.id);
        if (!was || !store.leftForAnotherRoom(other, was)) continue;
        store.removePlayer(other, member.id);
        emitState(other);
      }
    }

    // Someone joined a roster room under a name the roster doesn't have: the
    // director wants to know (a sub, a late addition, or a typo to fix).
    if (role === 'player' && member.offRoster && store.rosterJoinOn(room)) {
      recordOffRosterJoin(room, member).catch((e) => console.error('off-roster alert failed:', e));
    }

    // In a shootout the roster IS the room: whoever is connected is a
    // competitor of their own, so someone arriving mid-session is in the next
    // game the moderator starts without anybody typing anything.
    if (role === 'player' && room.settings.shootout) {
      try { store.refreshShootoutRoster(room); } catch { /* best-effort */ }
    }

    // A player who joins after the teams were set still gets linked to their
    // MODAQ player, so their buzzes report the right name.
    if (role === 'player' && room.roster) {
      try { store.autoLinkRosterPlayers(room); } catch { /* linking is best-effort */ }
      // ...and anyone on a playing team the game's roster didn't have is put on it.
      try { store.seatPlayers(room); } catch { /* best-effort */ }
    }
    if (role === 'player') store.ownName(room, member);

    // Whether this staff socket may receive packet-bearing payloads (the
    // shared MODAQ game): same account gate as the packet REST endpoints.
    let packetOk = false;
    if (staffRole) {
      try { packetOk = await readerAccessOk(room, payload?.sessionToken); } catch { packetOk = false; }
    }
    socket.join(room.code);
    store.attachSocket(room, member.id, socket.id, deviceId || member.id);
    sock.set(socket.id, {
      ...sock.get(socket.id),
      roomCode: room.code,
      playerId: member.id,
      deviceId: deviceId || member.id,
      staffRole,
      staffRounds,
      viaToken: !!token && (token === room.readerToken || token === room.coReaderToken),
      packetOk,
      // Whose account this is (if logged in): the games a moderator scores,
      // and the games a player plays in, are found again from it (see the
      // game archive).
      accountId: accounts.accountForSession(payload?.sessionToken)?.id || null,
      // What this page's client understands. `packetRef`: it can fill a
      // compact shared game's packet in itself (see modaq_state). A page joins
      // knowing no packet; it learns one from the first whole game it gets.
      caps: { packetRef: Array.isArray(payload?.caps) && payload.caps.includes('packetRef') },
      knownPacket: null
    });

    // Staff learn whether a shared MODAQ game exists (and how current it is)
    // so a moderator page can catch up after a reconnect.
    let sharedGame = null;
    if (staffRole) {
      try { sharedGame = await modaqStateFor(room); } catch { sharedGame = null; }
    }
    ack?.({
      ok: true,
      playerId: member.id,
      role: member.role,
      staffDenied,
      denyReason,
      modaqState: staffRole ? (sharedGame ? { seq: sharedGame.seq, round: sharedGame.round, hasGame: !!sharedGame.json } : null) : undefined,
      // Only a full reader is trusted to mint co-reader invite links. Never a
      // reader assigned to some rounds: the token opens every round, and
      // outlives the director taking their access away.
      coReaderToken: staffRole === 'reader' && staffRounds === ALL_ROUNDS ? room.coReaderToken : undefined,
      state: store.publicState(room),
      serverTime: Date.now()
    });
    emitState(room);

    // Replay recent director messages to a (re)joining staff member, so a
    // moderator who connects after the director sent one still sees it.
    if (staffRole && Array.isArray(room.directorMessages)) {
      const cutoff = Date.now() - 2 * 60 * 60 * 1000;
      for (const m of room.directorMessages) {
        if (m.at >= cutoff) socket.emit('director_message', m);
      }
    }
  });

  // --- buzz (the latency-fair core) -------------------------------------
  on('buzz', (payload) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return;
    if (room.ended) return;   // the host called it: the buzzer is off
    // Here for the next game: this one isn't theirs to buzz in.
    if (store.waitingForNextGame(room, room.members.get(ctx.playerId))) return;
    // Only a player MODAQ's game has in its lineup buzzes (see "seats" in
    // store.js): anyone else is on the way in, sat out, or not on a team.
    const seat = store.seatState(room, room.members.get(ctx.playerId));
    if (seat && seat !== 'playing') return;
    // Their team has had its answer to this tossup (see store.teamLockedOut).
    if (store.teamLockedOut(room, room.members.get(ctx.playerId))) return;
    // A bonus is being read: nobody buzzes until the next tossup.
    if (store.bonusTeam(room)) return;

    const arrival = Date.now();
    // Client tells us, in *server time*, when it thinks the press happened
    // (Date.now()+offset). We trust it only within physical bounds. A buzz is a
    // ONE-WAY trip (client->server ~ RTT/2), so the earliest the press could
    // plausibly have happened is arrival - RTT/2 - jitter slack. Crediting the
    // full RTT would over-compensate and hand a spoofer a real edge; half RTT
    // exactly matches an honest player's latency disadvantage and no more.
    //   lower = arrival - halfRtt - slack    (can't be physically earlier)
    //   upper = arrival                       (can't be in the future)
    //
    // Two hardening steps against RTT inflation (stalling latency probes to
    // widen the backdating window and snipe every buzz):
    //   * effRtt takes the MIN of the standard probe RTT and an RTT measured on
    //     a separate, buzz-triggered round-trip (see below). An attacker who
    //     stalls only the obvious "latency packets" leaves the buzz-path RTT
    //     honest, so the min stays honest.
    //   * halfRtt is then hard-capped at maxHalfRttMs, so even if every channel
    //     is inflated the backdating edge is bounded to a small, fixed amount.
    const effRtt = Math.min(ctx.minRtt ?? 120, ctx.minBuzzRtt ?? Infinity);
    const halfRtt = Math.min(effRtt / 2, DEFAULTS.maxHalfRttMs);
    const lower = arrival - halfRtt - DEFAULTS.clampSlackMs;
    const claimed = Number(payload?.pressServerTime);
    const clampedTime = Number.isFinite(claimed)
      ? Math.min(arrival, Math.max(lower, claimed))
      : arrival;

    const result = store.recordBuzz(room, { playerId: ctx.playerId, clampedTime, arrival });
    if (!result.accepted) {
      // Nothing changes for the room, but the moderator's recent list should
      // show the press that didn't get in.
      emitRecentSoon(room);
      return;
    }

    // Measure an RTT on a buzz-triggered round-trip (distinct from the routine
    // probe). Folds into future clamps via the min above. If the routine probe
    // RTT is wildly larger than this buzz-path RTT, the client is almost
    // certainly stalling the obvious probes — flag it for the log once.
    measureRtt('rtt_echo', 'minBuzzRtt');
    if (Number.isFinite(ctx.minBuzzRtt) && ctx.minRtt > ctx.minBuzzRtt * 1.8 + 50 && !ctx.rttSuspect) {
      ctx.rttSuspect = true;
      console.warn(`[anti-cheat] socket=${socket.id} player=${ctx.playerId} room=${room.code}: ` +
        `probe minRtt=${ctx.minRtt}ms >> buzz-path minRtt=${ctx.minBuzzRtt}ms — possible latency-probe stalling`);
    }

    if (result.firstOfWindow) {
      // First buzz pauses reading immediately for everyone (the human reader
      // stops), but we wait the reconcile window before declaring the order.
      //
      // `wave` is when this window opened. In queue mode a question has
      // several: the first press opens one, and a player buzzing in behind
      // them later opens the next. The room should HEAR each of those, so the
      // pages have to be able to tell them apart — keyed on the cycle alone,
      // every buzz after the first on a question was silent.
      io.to(room.code).emit('buzz_pending', { cycleNo: room.cycleNo, wave: room.cycle.windowOpenedAt });
      // Only for the window this buzz opened: a clear in the meantime starts a
      // new one, which must not be settled early (or settled empty).
      const opened = room.cycle;
      setTimeout(() => {
        if (room.cycle !== opened || room.phase !== 'open') return; // already reset/changed
        const queue = store.resolveWindow(room);
        // With typed answers the clock starts only now: until the order is
        // settled nobody knows who has the floor and who is behind them.
        if (room.settings.typedAnswers || room.settings.lockedAnswers) {
          const { window, started } = answers.open(room, queue[0]?.playerId);
          // Staff watch the boxes fill in live; they start from this window's
          // empty boxes, not the last question's.
          emitToStaff(room.code, 'answers', answers.forStaff(room, (id) => store.memberName(room, id)));
          // Close it on the clock, not on a click: everyone committed before
          // the floor's answer was knowable, and the rule that makes a late
          // withdrawal cost something must not depend on the moderator's
          // reaction time. The cycle guard makes this a no-op if the room has
          // moved on.
          const cycleAtOpen = room.cycleNo;
          // Only the buzz that opened the window arms the clock. A later buzz
          // joins a window that is already ticking.
          if (started) setTimeout(() => {
            if (room.cycleNo !== cycleAtOpen) return;
            answers.close(room);
            emitToStaff(room.code, 'answers', answers.forStaff(room, (id) => store.memberName(room, id)));
            emitState(room);
          }, Math.max(0, window.closesAt - Date.now()) + 50);
        }
        io.to(room.code).emit('buzz_result', { cycleNo: room.cycleNo, queue });
        emitState(room);

        // Optional auto-clear: a few seconds after the buzz resolves, reset the
        // buzzer for the next tossup so the reader doesn't have to. Only in
        // lock-to-first mode (queue mode is meant to accumulate). The cycle guard
        // makes this a no-op if staff already reset or advanced in the meantime.
        if (room.settings.autoClear && !room.settings.queueMode) {
          const cycleAtBuzz = room.cycleNo;
          setTimeout(() => {
            if (room.cycleNo !== cycleAtBuzz || room.phase !== 'locked') return;
            store.resetBuzzer(room, { by: 'Auto-clear' });
            io.to(room.code).emit('buzzer_reset', { cycleNo: room.cycleNo });
            emitState(room);
          }, DEFAULTS.autoClearMs);
        }
      }, room.settings.reconcileWindowMs);
    }
  });

  // --- staff controls (reader + co-reader, gated on a secret token) -----
  on('reader_action', async (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room) return ack?.({ error: 'no_room' });
    if (!isStaff(socket, room)) return ack?.({ error: 'forbidden' });

    switch (payload?.action) {
      case 'reset_buzzer':
      case 'clear_queue':
        // A moderator who clears the buzzer WITHOUT scoring the buzz has
        // declared it an accidental buzz — a knocked buzzer, a misfire — not a
        // wrong answer. MODAQ says so by passing `judged` when the clear is the
        // tail of a ruling; a bare clear from the buzz panel doesn't. The
        // difference matters to buzz points (an accidental buzz is not a real
        // buzz point) and it is the one thing the ACF rules single out as never
        // protestable (H.6).
        store.markAccidentalBuzz(room, payload?.judged === true);
        // A wrong answer: the team is done with this tossup.
        if (payload?.judged === true && payload?.wrong === true && room.queue[0]) {
          store.lockTeamNow(room, room.queue[0].playerId);
        }
        // A get: the team's bonus comes next, and the buzzer stays shut for it.
        if (payload?.judged === true && payload?.wrong !== true && room.queue[0]) {
          store.bonusNow(room, room.queue[0].playerId);
        }
        // Named in the log, because "who cleared that?" is the whole question
        // when two people have buzzer control (see store.activityLog).
        store.resetBuzzer(room, { by: store.memberName(room, ctx.playerId), judged: payload?.judged === true });
        io.to(room.code).emit('buzzer_reset', { cycleNo: room.cycleNo });
        break;
      case 'next_buzz':
        store.nextBuzz(room, { by: store.memberName(room, ctx.playerId) });
        break;
      // An accidental buzz: out of the queue at no cost, and the player may
      // buzz again (see store.accidentalBuzz). Their own screen says so.
      case 'accidental_buzz': {
        const r = store.accidentalBuzz(room, payload?.playerId ?? null, { by: store.memberName(room, ctx.playerId) });
        if (r.error) return ack?.(r);
        for (const [sid, c] of sock) {
          if (c.roomCode === room.code && c.playerId === r.playerId) io.sockets.sockets.get(sid)?.emit('accidental_buzz', {});
        }
        break;
      }
      // Undo the last clear: the buzzes it dropped go back in the queue.
      case 'restore_buzzes': {
        const res = store.restoreCleared(room, payload?.id ?? null, { by: store.memberName(room, ctx.playerId) });
        if (res.error) return ack?.(res);
        emitToStaff(room.code, 'answers', answers.forStaff(room, (id) => store.memberName(room, id)));
        emitState(room);
        return ack?.(res);
      }
      case 'set_options':
        store.setOptions(room, payload.options || {});
        break;
      // The moderator shows the players this tossup's note, or takes it down.
      case 'player_note': {
        const res = payload.show === true
          ? store.showPlayerNote(room, payload.question, payload.text)
          : (store.hidePlayerNote(room), { ok: true });
        if (res.ok) emitState(room);
        return ack?.(res);
      }
      // ...and what the tossup asks for ("This poet").
      case 'player_identifier': {
        const res = payload.show === true
          ? store.showPlayerIdentifier(room, payload.question, payload.text)
          : (store.hidePlayerIdentifier(room), { ok: true });
        if (res.ok) emitState(room);
        return ack?.(res);
      }
      case 'set_roster_teams':
        store.setRosterTeams(room, payload.teams || []);
        break;
      case 'assign_roster_player':
        // Answer (and broadcast) immediately; persistence is coalesced.
        if (store.assignRosterPlayer(room, payload.playerId, payload.team, payload.player)) {
          // The moderator says who this buzzer is: remember it for the
          // player's account (and the next game here), as a gate pick would.
          const m = room.members.get(payload.playerId);
          if (m && payload.team && payload.player) {
            m.claim = { team: payload.team, player: payload.player };
            const acct = m.accountId && room.tournamentCode ? accounts.getAccount(m.accountId) : null;
            if (acct) accounts.setRosterPick(acct, room.tournamentCode, m.claim);
          }
        }
        emitState(room);
        return ack?.({ ok: true });
      // Someone asked to join off the roster: the moderator adds them (to the
      // tournament roster, so they're on it in every room and in the stats),
      // or says they're one of the roster's players under another spelling
      // (`name` is then that player), or turns them away.
      case 'approve_join': {
        const m = room.members.get(payload?.playerId);
        if (!m || m.role !== 'pending') return ack?.({ error: 'no_request' });
        // They say they're a player who is already here, on another device.
        if (m.wants) {
          if (payload.same !== true) return ack?.({ error: 'name_taken' });
          const who = letInAsSame(room, m);
          return ack?.({ ok: true, team: who.team, player: who.player, added: false, playing: false, same: true });
        }
        const tteams = await tournamentTeamsFor(room);
        const team = findRosterTeam(room, tteams, payload?.team || m.team);
        if (!team) return ack?.({ error: 'no_team' });
        const typed = String(payload?.name || m.name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
        if (!typed) return ack?.({ error: 'no_name' });
        const listed = findRosterPlayer(room, tteams, team, typed);
        const name = listed?.player || typed;
        const by = store.memberName(room, ctx.playerId);
        // "They are…" someone already here on another device: this browser
        // joins that player instead of becoming a second one.
        const holder = listed ? store.seatHolder(room, { team, player: name }) : null;
        if (holder && holder.id !== m.id) {
          // Only when the moderator says so: two people can ask under one name.
          if (payload.same !== true) return ack?.({ error: 'name_taken' });
          store.markSamePerson(room, holder.id, m.id);
          const acct = m.accountId ? accounts.getAccount(m.accountId) : null;
          if (acct && room.tournamentCode) accounts.setRosterPick(acct, room.tournamentCode, { team, player: name });
          const device = m.id;
          takeSeat(room, device, holder);
          for (const [sid, c] of sock) {
            if (c.roomCode === room.code && c.deviceId === device) {
              io.sockets.sockets.get(sid)?.emit('join_approved', { team, player: name });
            }
          }
          emitState(room);
          return ack?.({ ok: true, team, player: name, added: false, playing: !!holder.rosterPlayer });
        }
        if (!listed) {
          try {
            await artifacts.addMatchPlayersToRoster(store.bucketForRoom(room),
              { match_teams: [{ team: { name: team }, match_players: [{ player: { name } }] }] });
          } catch (e) { console.error('roster add failed:', e); }
          room._ttAt = 0;   // read the roster again next time it's wanted
        }
        const res = store.approveJoin(room, m.id, team, name, by);
        if (res.error) return ack?.(res);
        const acct = m.accountId ? accounts.getAccount(m.accountId) : null;
        if (acct && room.tournamentCode) accounts.setRosterPick(acct, room.tournamentCode, { team, player: name });
        // The director hears about a name the roster didn't have.
        if (!listed && room.tournamentCode) {
          artifacts.addRosterAlert({ kind: 't', code: room.tournamentCode },
            { room: room.code, playerId: m.id, name, team, addedBy: by || 'the moderator', at: Date.now() })
            .catch((e) => console.error('roster alert failed:', e));
        }
        emitToMember(room, m.id, 'join_approved', { team, player: name });
        emitState(room);
        return ack?.({ ok: true, team, player: name, added: !listed, playing: res.playing });
      }
      case 'deny_join': {
        const id = payload?.playerId;
        const reason = room.members.get(id)?.wants ? 'not_same' : 'join_denied';
        if (!store.denyJoin(room, id, store.memberName(room, ctx.playerId))) return ack?.({ error: 'no_request' });
        kickPlayer(room, id, reason);
        emitState(room);
        return ack?.({ ok: true });
      }
      // The moderator takes the protest: from here both teams may write (H.3).
      case 'protest_open': {
        const res = protests.open(room, payload?.id);
        if (res.error) return ack?.({ error: res.error });
        emitState(room);
        return ack?.({ ok: true });
      }
      // Entered in MODAQ and confirmed. Statements close: what the director
      // rules on is what was said at the table.
      case 'protest_file': {
        const res = protests.file(room, payload?.id);
        if (res.error) return ack?.({ error: res.error });
        emitState(room);
        return ack?.({ ok: true });
      }
      case 'protest_dismiss': {
        const res = protests.dismiss(room, payload?.id);
        if (res.error) return ack?.({ error: res.error });
        emitState(room);
        return ack?.({ ok: true });
      }
      // Show the room the question that was protested. The text comes from the
      // moderator's MODAQ, which is the only side holding the packet — and only
      // once the protest is filed, because a room that has seen a live question
      // cannot unsee it.
      case 'protest_show_question': {
        const res = protests.showQuestion(room, payload?.id, payload?.text);
        if (res.error) return ack?.({ error: res.error });
        emitState(room);
        return ack?.({ ok: true });
      }
      // The evening starts again: the leaderboard goes back to nothing.
      case 'shootout_reset': {
        if (!room.settings.shootout) return ack?.({ error: 'disabled' });
        store.resetShootout(room);
        emitState(room);
        return ack?.({ ok: true });
      }
      // The host's setup: what's being played, notes for the room, how a
      // withdrawn buzz is handled, and the packets in reading order.
      case 'shootout_session': {
        const r = store.setShootoutSession(room, payload.session);
        if (r.error) return ack?.(r);
        emitState(room);
        return ack?.(r);
      }
      case 'shootout_current': {
        const r = store.setShootoutCurrent(room, String(payload.packet ?? ''));
        if (r.error) return ack?.(r);
        emitState(room);
        return ack?.(r);
      }
      // Force-show the floor's typed answer. The moderator can already read
      // every committed answer; this is how they put the room's one on the
      // record — for the room to see, and for a late withdrawal to be judged
      // against. Nothing reveals it automatically any more (see answers.close).
      case 'reveal_answer': {
        const res = answers.reveal(room, payload?.playerId);
        if (res.error) return ack?.(res);
        if (!res.already) {
          announceAnswer(room, payload?.playerId ?? answers.state(room)?.activePlayerId, res.text);
        }
        emitToStaff(room.code, 'answers', answers.forStaff(room, (id) => store.memberName(room, id)));
        emitState(room);
        return ack?.({ ok: true, text: res.text });
      }
      // The host calls the game over: everyone is sent home, nobody new gets
      // in, and it comes off the home page. Reversible on purpose (`end:
      // false`) — it sits next to several other buttons, and a misclick
      // should not cost the host the room.
      case 'end_game': {
        const end = payload?.end !== false;
        // A tournament room is read in round after round: ending it would turn
        // the next round's players away at the door. (Reopening is still
        // allowed, for a room ended before this rule.)
        if (end && room.tournamentCode) return ack?.({ error: 'tournament_room' });
        const ended = store.endGame(room, end, store.memberName(room, ctx.playerId));
        if (end) {
          for (const m of [...room.members.values()]) {
            if (m.role !== 'player') continue;
            kickPlayer(room, m.id, 'ended');
            // They are out of the room, not merely quiet: the player list has
            // to say so, or the host is left looking at a roomful of ghosts.
            store.setConnected(room, m.id, false);
          }
          store.resetBuzzer(room, { by: store.memberName(room, ctx.playerId), judged: true });
        }
        io.to(room.code).emit('game_ended', { ended });
        emitState(room);
        return ack?.({ ok: true, ended });
      }
      // A room holds one game at a time: the next one starts with nobody in
      // it. Players see why and rejoin from the same link. A tournament room
      // instead keeps its players across games (see waitingForNextGame).
      case 'next_game': {
        if (room.tournamentCode) return ack?.({ error: 'tournament_room' });
        const by = store.memberName(room, ctx.playerId);
        // keepPlayers: the practice evening's next packet, same people (see
        // store.nextGame). The moderator page asks, keeping them by default.
        const { removed, gameNumber } = store.nextGame(room, by, { keepPlayers: payload.keepPlayers === true });
        for (const id of removed) kickPlayer(room, id, 'next_game');
        store.resetBuzzer(room, { by, judged: true });
        emitState(room);
        return ack?.({ ok: true, gameNumber });
      }
      case 'reset_evening': {
        if (room.tournamentCode) return ack?.({ error: 'tournament_room' });
        store.resetEvening(room, store.memberName(room, ctx.playerId));
        emitState(room);
        return ack?.({ ok: true });
      }
      case 'clear_roster':
        store.clearRoster(room);
        break;
      case 'remove_player':
        if (store.removePlayer(room, payload.playerId)) kickPlayer(room, payload.playerId, 'removed');
        break;
      case 'remove_all_players':
        for (const id of store.removeAllPlayers(room)) kickPlayer(room, id, 'removed');
        break;
      // Clear out players who joined more than N minutes ago (leftovers from
      // an earlier game). Default 15.
      case 'remove_stale_players': {
        const removed = store.removeStalePlayers(room, payload.minutes);
        for (const id of removed) kickPlayer(room, id, 'removed');
        return ack?.({ ok: true, removed: removed.length });
      }
      // --- MASSINGER pick/ban (moderator-driven, see store.js) ----------
      case 'massinger_start': {
        // Unless explicitly starting fresh, a persisted board for this round
        // is resumed — a moderator reload (or server restart) mid-pick/ban
        // must not wipe the picks already made.
        let r = { error: 'no_saved' };
        if (payload.fresh !== true) {
          const saved = await artifacts.getMassinger(room.code, payload.round).catch(() => null);
          if (saved) r = store.massingerRestore(room, saved);
        }
        // resumeOnly probes for a saved board without starting a fresh one
        // (the pick/ban screen auto-resumes on load with it).
        if (r.error && payload.resumeOnly === true) return ack?.({ error: 'no_saved' });
        if (r.error) r = store.massingerStart(room, payload);
        if (r.error) return ack?.(r);
        armMassingerTimer(room);
        break;
      }
      case 'massinger_pick': {
        const r = store.massingerPick(room, payload);
        if (r.error) return ack?.(r);
        break;
      }
      case 'massinger_set_turn': {
        const r = store.massingerSetTurn(room, payload.team);
        if (r.error) return ack?.(r);
        break;
      }
      case 'massinger_set_teams': {
        const r = store.massingerSetTeams(room, payload.teams);
        if (r.error) return ack?.(r);
        break;
      }
      case 'massinger_undo': {
        const r = store.massingerUndo(room);
        if (r.error) return ack?.(r);
        break;
      }
      case 'massinger_random_ban': {
        const r = store.massingerRandomBan(room);
        if (r.error) return ack?.(r);
        break;
      }
      // Put a connected buzzer on a team by hand, and name a team's captain.
      // Both are moderator calls: they decide who is allowed to pick.
      case 'set_member_team': {
        const r = store.setMemberTeam(room, payload.playerId, payload.team);
        if (r.error) return ack?.(r);
        // On a playing team now: they get a seat in its game.
        try { store.seatPlayers(room); } catch { /* best-effort */ }
        break;
      }
      case 'set_captain': {
        const r = store.setCaptain(room, payload.playerId, payload.captain !== false);
        if (r.error) return ack?.(r);
        break;
      }
      case 'massinger_set_control': {
        const r = store.massingerSetControl(room, payload.control);
        if (r.error) return ack?.(r);
        break;
      }
      case 'massinger_reset_subcat': {
        const r = store.massingerResetSubcat(room, payload.label);
        if (r.error) return ack?.(r);
        break;
      }
      case 'massinger_cancel':
        store.massingerCancel(room);
        break;
      case 'massinger_lobby':
        store.massingerLobby(room, payload);
        // Who is "playing now" vs "next game" follows the lobby's teams.
        await tournamentTeamsFor(room);
        store.refreshWaiting(room);
        break;
      // The teams a moderator entered in MODAQ's New Game dialog become this
      // room's roster, so every buzz can be reported as a real MODAQ player.
      case 'set_modaq_teams': {
        await tournamentTeamsFor(room);
        // From the roll call (a new game), with who was sat out; the same
        // action without `rollCall` is MODAQ's teams as they change mid-game.
        if (payload.rollCall === true) store.startSeats(room, payload.teams);
        const r = store.setRosterFromGameTeams(room, payload.teams);
        if (r.error) return ack?.(r);
        break;
      }
      // The reader's MODAQ game, on every change: the server cuts it down to
      // the player-safe scoresheet (see store.buildPlayerScoresheet) before
      // it goes anywhere near a player. `qbj: null` clears it.
      case 'modaq_game': {
        // With two moderator screens, each sends its own copy of every change,
        // and a screen in a background tab (whose timers the browser slows to
        // as little as once a minute) sends it late — putting the players'
        // scoresheet and the stats back to an older moment. Each copy says
        // when its game last changed (MODAQ's lastUpdate, which travels with
        // the shared game, so both screens carry the same time for the same
        // change): a repeat of a moment the room has already moved past is
        // dropped. Judged by identity, not by comparing times — two devices'
        // clocks can disagree, so a change never seen before is always new,
        // and a repeat of the latest one (a resend) is harmless. A copy
        // without the time (an older page) is taken as before.
        const changedAt = Number(payload.lastUpdate);
        if (Number.isFinite(changedAt) && changedAt > 0) {
          const seen = (room.gameChangesSeen ||= []);
          if (seen.includes(changedAt) && changedAt !== room.gameLatestChange) {
            return ack?.({ ok: true, ignored: 'older_than_seen' });
          }
          if (!seen.includes(changedAt)) {
            seen.push(changedAt);
            if (seen.length > 200) seen.shift();
          }
          room.gameLatestChange = changedAt;
        }
        try { trackArchive(room, payload.qbj ?? null, ctx.accountId || null); } catch (e) { console.error('game archive failed:', e); }
        if (room.correctionOf && payload.qbj) saveCorrection(room, payload.qbj, Number(payload.regulation));
        // The packet's categories, answers and questions don't change during a
        // game, so a reader sends them once and then `lists: 'same'`. A server
        // that doesn't have them (a restart) says so, and they come again.
        let needLists = false;
        if (payload.lists === 'same') {
          if (!room.packetLists) needLists = true;
        } else if (payload.qbj || Array.isArray(payload.answers)) {
          // (Not when the reader's page clears its game at the end of a round:
          // players writing up errata still want that packet's answer lines.)
          // Another packet: a note still up belongs to the last one.
          if (room.packetLists && JSON.stringify(room.packetLists.questions) !== JSON.stringify(payload.questions)) {
            store.hidePlayerNote(room);
            store.hidePlayerIdentifier(room);
          }
          room.packetLists = { categories: payload.categories, answers: payload.answers, questions: payload.questions };
        }
        const lists = room.packetLists || {};
        // The game's regulation length, for the players' "Tossup N of M" (see store.setScoresheet).
        const regulation = Number(payload.regulation ?? payload.export?.regulation);
        if (regulation > 0) room.regulation = regulation;
        store.teamLockoutFromGame(room, payload.qbj ?? null, payload.currentQuestion, payload.hasBonuses !== false);
        store.playerNoteFromGame(room, payload.qbj ?? null);
        // Who MODAQ has playing: the only buzzers that are on (see "seats").
        store.lineupFromGame(room, payload.qbj ?? null);
        const questionWas = room.scoresheet?.current ?? null;
        store.setScoresheet(room, payload.qbj ?? null, payload.currentQuestion, payload.hasBonuses !== false,
          payload.protests, lists.categories, lists.answers, lists.questions,
          // Which of a shootout's packets this game is, so the score can be
          // filed under the right one when the room moves on (see
          // setShootoutCurrent). Absent in every other mode.
          typeof payload.packet === 'string' ? payload.packet : null, payload.tossupValues);
        if ((room.scoresheet?.current ?? null) !== questionWas) answers.questionChanged(room);
        store.addPowerMargins(room, payload.missedPowers);
        // A team's protest is filed once MODAQ's game has it (the moderator
        // saved MODAQ's protest dialog; see protests.fileFromModaq).
        protests.fileFromModaq(room, payload.protests);
        // Reading on puts a line in the chat, so the talking can be read back
        // against the game. Only for real progress — see store.cycleDivider.
        const divider = store.cycleDivider(room, payload.qbj ?? null);
        if (divider) {
          const said = store.chatAnnounce(room, 'cycle', { name: '', text: divider });
          if (said.ok) {
            io.to(room.code).emit('chat_message', said.message);
            emitToStaff(room.code, 'chat_message', said.message);
          }
        }
        // The live stats file, when the reader asks for it here rather than
        // with a separate POST /export (see syncRoomExport).
        if (payload.qbj && payload.export && typeof payload.export === 'object' && !room.correctionOf) {
          if (roundAllowed(ctx.staffRounds ?? ALL_ROUNDS, payload.export.round)) {
            syncRoomExportLive(room, {
              round: payload.export.round, qbj: payload.qbj, inProgress: payload.export.inProgress === true,
              currentQuestion: payload.currentQuestion, regulation: payload.export.regulation
            }).catch((e) => console.error('live export failed:', e));
            // A game on its last question may be finished without the moderator (see gameEnd.js).
            gameEnd.noteUpdate(room, {
              round: payload.export.round, qbj: payload.qbj, currentQuestion: payload.currentQuestion,
              atEnd: payload.export.atEnd === true, hasBonuses: payload.hasBonuses !== false
            });
          }
        }
        emitState(room);
        return ack?.(needLists ? { ok: true, needLists: true } : { ok: true });
      }
      // Filing the game (Save & next game, or the last change before leaving).
      // Over the socket because the moderator's session was checked when they
      // joined: whichever way they proved it (reader link or approved account),
      // nothing has to be presented again, so the save can't be refused for a
      // credential the page didn't happen to send.
      // The scoresheet's working state, for a reload or a second device (see
      // store.setSheet); the other staff screens get it straight away.
      // A read-only game data key for this room (see setApiAccess). Only
      // outside a tournament: a tournament's key is its director's to give.
      case 'api_access': {
        if (room.tournamentCode) return ack?.({ error: 'tournament_room' });
        const r = store.setApiAccess(room, { action: payload?.op || 'get', questions: payload?.questions });
        for (const k of [...gameCache.keys()]) if (k.startsWith(room.code + '\u0000')) gameCache.delete(k);
        return ack?.(r);
      }
      case 'sheet_state': {
        const sheet = payload?.sheet ?? null;
        if (sheet && !roundAllowed(ctx.staffRounds ?? ALL_ROUNDS, sheet.round)) return ack?.({ error: 'not_your_round' });
        const r = store.setSheet(room, sheet);
        if (r.error) return ack?.(r);
        emitToStaff(room.code, 'sheet_state', { sheet: room.sheet }, socket.id);
        return ack?.({ ok: true });
      }
      // An audio or visual packet's points, as the moderator marks them on
      // the grid (see festivus.js). Every change goes up: the room's
      // leaderboard moves with it, and the game is filed like any other.
      case 'festivus_grid': {
        const r = await saveFestivusGrid(room, String(payload?.round ?? ''), payload?.grid);
        if (r.error) return ack?.(r);
        emitToStaff(room.code, 'festivus_grid', { round: r.round, grid: r.grid }, socket.id);
        emitState(room);
        return ack?.({ ok: true, grid: r.grid });
      }
      case 'save_game': {
        if (payload.qbj == null) return ack?.({ error: 'missing_qbj' });
        if (room.correctionOf) return ack?.({ error: 'correction_room' });
        if (!roundAllowed(ctx.staffRounds ?? ALL_ROUNDS, payload.round)) return ack?.({ error: 'not_your_round' });
        if (payload.inProgress !== true) room.gameEnd = null;   // the moderator finished it
        try {
          const saved = await syncRoomExport(room, {
            round: payload.round, qbj: payload.qbj, inProgress: payload.inProgress === true,
            currentQuestion: payload.currentQuestion
          });
          return ack?.({ ok: true, filename: saved?.filename });
        } catch (e) {
          console.error('save_game failed:', e);
          return ack?.({ error: 'save_failed' });
        }
      }
      // MODAQ's serialized game from one moderator, fanned out to the others
      // and kept for whoever (re)opens the page next. `json: null` means the
      // moderator left the game (Change round). Sequence numbers are minted
      // here so every client can tell newer from older.
      // Archive the room's current shared game as a "previous game" (the
      // moderator ended it, changed round, or is loading another). An `id`
      // overwrites an earlier archive of the same game instead of duplicating.
      case 'modaq_archive': {
        const st = await modaqStateFor(room);
        if (!st?.json) return ack?.({ error: 'no_game' });
        const summary = room.scoresheet || null;
        const id = typeof payload.id === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(payload.id) ? payload.id : uuid();
        const record = {
          id,
          round: st.round,
          at: Date.now(),
          teams: summary ? summary.teams.map((t) => t.name) : [],
          scores: summary ? summary.scores : [0, 0],
          current: summary ? summary.current : 0,
          total: summary ? summary.total : 0,
          json: st.json
        };
        await artifacts.saveGame(room.code, record);
        return ack?.({ ok: true, id });
      }
      case 'modaq_state': {
        let json = typeof payload.json === 'string' ? payload.json : null;
        // The packet is ~95% of a game and never changes during it, so a
        // current reader sends it once (`packet`, with its hash `packetRef`)
        // and from then on only a placeholder where it goes. It is put back
        // here with a plain string replacement — nothing is parsed — so what
        // is stored, archived and handed to a reconnecting page is the whole
        // game, exactly as before.
        const ref = typeof payload.packetRef === 'string' && /^[0-9a-f]{1,16}$/.test(payload.packetRef) ? payload.packetRef : null;
        if (json && ref) {
          if (typeof payload.packet === 'string') {
            if (payload.packet.length > MODAQ_STATE_MAX) return ack?.({ error: 'too_large' });
            room.modaqPacket = { hash: ref, text: payload.packet };
          }
          if (room.modaqPacket?.hash !== ref) return ack?.({ error: 'need_packet' });
          const marker = packetMarker(ref);
          if (!json.includes(marker)) return ack?.({ error: 'bad_state' });
          const text = room.modaqPacket.text;
          json = json.replace(marker, () => text);
        }
        if (json && json.length > MODAQ_STATE_MAX) return ack?.({ error: 'too_large' });
        if (json && !roundAllowed(ctx.staffRounds ?? ALL_ROUNDS, payload.round)) return ack?.({ error: 'not_your_round' });
        const prev = await modaqStateFor(room);
        const next = {
          seq: (prev?.seq || 0) + 1,
          round: String(payload.round ?? '').slice(0, 80),
          json,
          by: ctx.playerId,
          at: Date.now(),
          ...(json && ref ? { packetRef: ref } : {})
        };
        room.modaqState = next;
        saveModaqStateSoon(room);
        // The pusher already holds this packet.
        if (ref) ctx.knownPacket = ref;
        // Only staff sockets cleared for packets hear the game itself. A
        // current page that already holds this packet gets the placeholder
        // form and fills it in itself; anyone else gets the whole game.
        const compact = json && ref ? payload.json : null;
        // Before anything goes out: a reader assigned to other rounds stops
        // being staff here, so this round's game never reaches them.
        if (json) revokeOtherRounds(room, next.round);
        for (const [sid, c] of sock) {
          if (sid === socket.id || c.roomCode !== room.code || !c.staffRole || !c.packetOk) continue;
          const sk = io.sockets.sockets.get(sid);
          if (!sk) continue;
          if (compact && c.caps?.packetRef && c.knownPacket === ref) {
            sk.emit('modaq_state', { ...next, json: compact, compact: true });
          } else {
            sk.emit('modaq_state', next);
            if (ref && c.caps?.packetRef) c.knownPacket = ref;
          }
        }
        return ack?.({ ok: true, seq: next.seq });
      }
      default:
        return ack?.({ error: 'unknown_action' });
    }
    // Persist the board so reloads/restarts resume it (cancel deletes it).
    if (String(payload?.action).startsWith('massinger')) {
      if (payload.action === 'massinger_cancel') {
        clearMassingerTimer(room.code);
        artifacts.deleteMassinger(room.code, payload.round).catch(() => {});
      }
      afterMassingerChange(room);
      return ack?.({ ok: true });
    }
    emitState(room);
    ack?.({ ok: true });
  });

  // --- MASSINGER: a team makes its own pick ------------------------------
  // Players protect/ban for themselves. Authority is checked server-side: only
  // a player whose team is the one on the clock can move the board, so a
  // hand-rolled client can't pick for the opponent or out of turn.
  on('massinger_pick', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    const member = room.members.get(ctx.playerId);
    const allowed = store.massingerCanPick(room, member);
    if (allowed !== true) return ack?.({ error: allowed });
    const result = store.massingerPick(room, {
      type: payload?.type,
      label: payload?.label,
      step: payload?.step,
      player: true,
      by: store.displayName(member)
    });
    if (result.error) return ack?.(result);
    afterMassingerChange(room);
    ack?.({ ok: true });
  });

  // --- "the buzzer isn't clear" (players -> staff) ------------------------
  // A player pings the moderator when their buzz has gone unjudged. The server
  // re-checks every gate (room option, 10s since the buzz, per-player cooldown)
  // so a hand-rolled client can't bypass the client-side ones.
  on('stuck_alert', (_payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    const res = store.raiseStuckAlert(room, ctx.playerId);
    if (!res.ok) return ack?.({ error: res.reason });
    const delivered = emitToStaff(room.code, 'stuck_alert', {
      playerId: res.member.id,
      name: res.member.name,
      team: res.member.team || null,
      at: Date.now()
    });
    ack?.({ ok: true, delivered });
  });

  // --- protests (see protests.js for the ACF rules this follows) --------
  // A team says it wants to protest (H.2). Deliberately one press: the rules
  // have a player say the word at a pause, not stop the match to argue.
  on('protest_lodge', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    const actor = store.protestActor(room, ctx.playerId);
    if (!actor) return ack?.({ error: 'not_player' });
    ack?.(lodgeProtest(room, actor, payload, store.activeTeams(room)));
  });

  // --- team phones (see gameday.js) --------------------------------------
  // A phone on the table for one team. Not a member of any room: it holds the
  // team, and is sent that team's match as it is played.
  on('table_join', async (payload, ack) => {
    if (typeof ack !== 'function') return;
    const t = store.getTournament(payload?.tournament);
    if (!t || !t.playerKey || String(payload?.key || '') !== t.playerKey) return ack({ error: 'bad_key' });
    if (!gameday.on(t)) return ack({ error: 'gameday_off' });
    const team = gameday.findTeam(await gamedayTeams(t), payload?.team);
    if (!team) return ack({ error: 'no_team' });
    const phoneId = String(payload?.phoneId || '');
    const res = gameday.claimPhone(t, team, phoneId, payload?.takeover === true);
    if (res.error) return ack({ error: res.error });
    const ctx = sock.get(socket.id);
    if (!ctx) return;   // gone while the roster was read
    // The phone this one replaced goes back to choosing a team.
    if (res.replaced) {
      for (const [sid, other] of sock) {
        if (other.table?.code !== t.code || other.table.phoneId !== res.replaced) continue;
        const sk = io.sockets.sockets.get(sid);
        sk?.emit('table_replaced', { team });
        sk?.leave(`gameday:${t.code}`);
        other.table = null;
      }
    }
    const match = tableMatch(t, team);
    ctx.table = { code: t.code, team, phoneId, sent: JSON.stringify(match) };
    socket.join(`gameday:${t.code}`);
    ack({ ok: true, team, name: t.name, match });
  });
  on('table_leave', (_payload, ack) => {
    const table = sock.get(socket.id)?.table;
    const t = table && store.getTournament(table.code);
    if (t) {
      gameday.releasePhone(t, table.team, table.phoneId);
      for (const rc of gameday.setHere(t, table.team, null, false)) { const r = store.getRoom(rc); if (r) emitState(r); }
      socket.leave(`gameday:${t.code}`);
      sock.get(socket.id).table = null;
    }
    if (typeof ack === 'function') ack({ ok: true });
  });
  // The match this phone's team is playing, or the error it gets.
  const atTable = (ack) => {
    const table = sock.get(socket.id)?.table;
    const t = table && store.getTournament(table.code);
    if (!gameday.on(t)) { ack({ error: 'no_table' }); return null; }
    const room = gameday.matchRoom(t, table.team);
    const actor = room && gameday.actorFor(room, table.team);
    if (!actor) { ack({ error: 'no_match' }); return null; }
    return { team: table.team, room, actor };
  };
  on('table_here', async (payload, ack) => {
    if (typeof ack !== 'function') return;
    const table = sock.get(socket.id)?.table;
    const t = table && store.getTournament(table.code);
    if (!gameday.on(t)) return ack({ error: 'no_table' });
    const isHere = payload?.here === true;
    const view = isHere ? await gamedayBetween(t, table.team) : null;
    const row = view && view.next >= 0 ? view.rounds[view.next] : null;
    if (isHere && !row?.room) return ack({ error: 'no_room' });
    for (const rc of gameday.setHere(t, table.team, row, isHere)) { const r = store.getRoom(rc); if (r) emitState(r); }
    ack({ ok: true });
  });
  on('table_protest', (payload, ack) => {
    if (typeof ack !== 'function') return;
    const at = atTable(ack);
    if (at) ack(lodgeProtest(at.room, at.actor, payload, at.room.scoresheet.teams.map((x) => x.name)));
  });
  on('table_withdraw', (payload, ack) => {
    if (typeof ack !== 'function') return;
    const at = atTable(ack); if (!at) return;
    const res = gameday.withdrawProtest(at.room, at.team, payload?.id);
    if (res.error) return ack({ error: res.error });
    emitState(at.room);
    ack({ ok: true });
  });
  on('table_statement', (payload, ack) => {
    if (typeof ack !== 'function') return;
    const at = atTable(ack);
    if (at) ack(saveStatement(at.room, at.actor, payload));
  });

  // A protest, from a player or from a team's phone.
  function lodgeProtest(room, actor, payload, teams) {
    // The player protests a ROW of the scoresheet, so what they are protesting
    // is never in doubt — but the row has to be one the room played, which the
    // server decides from the scoresheet it built itself.
    const which = store.protestableCycle(room, payload?.cycle);
    if (which.error) return { error: which.error };
    // Tossup or bonus: asked only when the game has bonuses and this question's
    // bonus was read. Otherwise it can only be the tossup.
    const row = (room.scoresheet?.rows || []).find((r) => r.n === which.cycle);
    const bonusRead = !!room.scoresheet?.hasBonuses && !!row?.bonus;
    let part = 'tossup';
    if (bonusRead) {
      if (payload?.part !== 'tossup' && payload?.part !== 'bonus') return { error: 'no_part' };
      part = payload.part;
    }
    const res = protests.lodge(room, actor, {
      cycle: which.cycle,
      part,
      round: room.modaqState?.round ?? room.sheet?.round ?? null,
      reason: payload?.reason,
      teams
    });
    if (res.error) return { error: res.error };
    emitToStaff(room.code, 'protest_lodged', { id: res.protest.id, byTeam: res.protest.byTeam,
      cycle: res.protest.cycle, part: res.protest.part, byName: res.protest.byName, reason: res.protest.reason });
    // A new protest, not the same one asked again.
    if (res.existed !== true) {
      notifyDirectorsOfProtest(room, res.protest).catch((e) => console.warn('[email] protest notice failed:', e.message));
    }
    emitState(room);
    return { ok: true, id: res.protest.id, existed: res.existed === true };
  }

  // A player's reasoning. Which way it argues is settled by who they are
  // (protests.sideFor) — they are only ever asked for the argument.
  on('protest_statement', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    const actor = store.protestActor(room, ctx.playerId);
    if (!actor) return ack?.({ error: 'not_player' });
    ack?.(saveStatement(room, actor, payload));
  });
  function saveStatement(room, actor, payload) {
    const res = protests.addStatement(room, payload?.id, actor, payload?.text);
    if (res.error) return { error: res.error };
    emitToStaff(room.code, 'protest_statement', { id: res.protest.id, side: res.statement.side,
      name: res.statement.name, team: res.statement.team });
    emitState(room);
    return { ok: true, side: res.statement.side };
  }

  // --- shootout chat (see shootout.js) -----------------------------------
  // Nothing to do with answering, and gated on nothing in the game. In a room
  // where everyone is on their own, the talking is why people are there — and
  // without somewhere to put it, it ends up in the answer box.
  // Someone is typing in the chat. Sent every few seconds while they type and
  // once when they stop; the room is told WHO, and the pages work out the
  // wording. Deliberately thin: no text ever leaves the box this way, nothing
  // is stored, and a client that goes quiet simply times out of the list.
  on('chat_typing', (payload) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId || !store.chatOn(room)) return;
    const name = store.memberName(room, ctx.playerId) || 'someone';
    const typing = payload?.typing !== false;
    // Everyone but the person typing — your own page knows what you are doing.
    // Staff are in the room channel too, so this reaches the moderator's panel
    // without a second send.
    socket.to(room.code).emit('chat_typing', { playerId: ctx.playerId, name, typing });
  });

  on('chat_say', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    if (!store.chatOn(room)) return ack?.({ error: 'disabled' });
    const member = room.members.get(ctx.playerId);
    const actor = {
      id: ctx.playerId,
      name: store.memberName(room, ctx.playerId) || 'someone',
      staff: member ? member.role !== 'player' : false
    };
    // Not while they're buzzed in: a line in the chat from someone in the
    // queue reads as their answer, to the room and to the moderator. Their
    // answer goes in the answer box. Once that answer is on the record the
    // chat is theirs again — it can't be mistaken for one any more, and it is
    // how they tell a moderator who hasn't ruled that they're waiting.
    const answered = answers.state(room)?.spoken.some((s) => s.playerId === ctx.playerId);
    if (!actor.staff && !answered && room.queue.some((q) => q.playerId === ctx.playerId)) {
      return ack?.({ error: 'buzzing' });
    }
    const res = store.chatSay(room, actor, payload?.text);
    if (res.error) return ack?.({ error: res.error });
    io.to(room.code).emit('chat_message', res.message);
    emitToStaff(room.code, 'chat_message', res.message);
    ack?.({ ok: true });
  });

  // A player leaves the game on purpose — as opposed to a dropped connection,
  // which the moderator's page gives a grace period before counting it. They
  // come off the room's list at once, so from the next question MODAQ stops
  // counting them as hearing tossups; their score stays where it is. Coming
  // back is simply joining again.
  on('leave_game', (_payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    const playerId = ctx.playerId;
    // On a second device too: only this one leaves, the player stays (see
    // "seats" in store.js).
    const seatMember = room.members.get(playerId);
    if (seatMember?.role === 'player' && store.deviceCount(seatMember) > 1) {
      const device = ctx.deviceId || playerId;
      for (const [sid, c] of sock) {
        if (c.roomCode !== room.code || c.playerId !== playerId || (c.deviceId || playerId) !== device) continue;
        const sk = io.sockets.sockets.get(sid);
        if (sk) { sk.emit('kicked', { reason: 'left' }); sk.leave(room.code); }
        store.detachSocket(room, playerId, sid);
        c.roomCode = null;
        c.playerId = null;
      }
      store.leaveSeat(room, device);
      emitState(room);
      return ack?.({ ok: true });
    }
    if (!store.removePlayer(room, playerId)) return ack?.({ error: 'not_a_player' });
    kickPlayer(room, playerId, 'left');
    try { store.refreshShootoutRoster(room); } catch { /* best-effort */ }
    emitState(room);
    ack?.({ ok: true });
  });

  // The player whose name another device asked for says whether it's theirs.
  on('same_person', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    const m = room?.members.get(payload?.playerId);
    if (!m?.wants || m.role !== 'pending' || m.wants.id !== ctx.playerId
        || room.members.get(ctx.playerId)?.role !== 'player') return ack?.({ error: 'no_request' });
    if (payload.yes === true) {
      letInAsSame(room, m);
    } else {
      store.denyJoin(room, m.id, store.memberName(room, ctx.playerId));
      kickPlayer(room, m.id, 'not_same');
      emitState(room);
    }
    ack?.({ ok: true });
  });

  // A player moves to another team from their own page (see store.setOwnTeam).
  on('set_my_team', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    const result = store.setOwnTeam(room, ctx.playerId, payload?.team);
    if (result.error) return ack?.(result);
    emitState(room);
    ack?.(result);
  });

  // --- players' errata (a tournament option, see store.playerErrataOn) ----
  // A player sends what they flagged in a round, written up: kept with the
  // tournament, under their name. Sending again replaces what they sent.
  on('player_errata', async (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    if (!store.playerErrataOn(room)) return ack?.({ error: 'disabled' });
    const actor = store.protestActor(room, ctx.playerId);
    if (!actor) return ack?.({ error: 'not_player' });
    const round = String(payload?.round ?? '').trim().slice(0, 40);
    if (!round) return ack?.({ error: 'no_round' });
    const now = Date.now();
    if (now - (ctx.errataAt || 0) < 400) return ack?.({ error: 'slow_down' });
    ctx.errataAt = now;
    try {
      const saved = await artifacts.setPlayerErrata(store.bucketForRoom(room),
        { room: room.code, round, playerId: actor.id, name: actor.name, team: actor.team }, payload?.entries);
      ack?.({ ok: true, saved });
    } catch (e) {
      console.error('player errata failed:', e);
      ack?.({ error: 'not_saved' });
    }
  });
  // The answer line for the question they're writing up, once the room has
  // finished it (see store.errataAnswer). Null until then.
  on('errata_answer', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId || !store.playerErrataOn(room)) return ack?.({ answer: null });
    if (!store.protestActor(room, ctx.playerId) || payload?.questionType === 'bonus') return ack?.({ answer: null });
    ack?.({ answer: store.errataAnswer(room, payload?.round, payload?.questionNumber) });
  });

  // --- playtest feedback (see playtest.js) -------------------------------
  // What one player thought of one question. Only for a cycle the room has
  // finished — the same gate that releases the answer line — so this can't be
  // used to fish for an answer to a question still in play.
  on('playtest_feedback', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    if (!store.playtestOn(room)) return ack?.({ error: 'disabled' });
    const actor = store.protestActor(room, ctx.playerId);
    if (!actor) return ack?.({ error: 'not_player' });
    const sheet = room.scoresheet;
    const round = store.roundNow(room) ?? room.liveGame?.round ?? null;
    const row = (sheet?.rows || []).find((r) => r.n === Number(payload?.cycle));
    const res = playtest.record(room, actor, {
      cycle: payload?.cycle,
      tags: payload?.tags,
      text: payload?.text,
      // A row only carries an answer once the gate released it, so "has an
      // answer line" IS "the room has finished this cycle".
      released: (sheet?.rows || []).filter((r) => r.answer).reduce((max, r) => Math.max(max, r.n), 0),
      round,
      answer: row?.answer
    });
    if (res.error) return ack?.({ error: res.error });
    store.touchRoom(room);
    emitToStaff(room.code, 'playtest_feedback', { cycle: Number(payload?.cycle), name: actor.name });
    ack?.({ ok: true, mine: playtest.mine(room, ctx.playerId, round), round });
  });

  // --- typed answers (see answers.js) ------------------------------------
  // A player commits (or extends) their answer. Past the deadline the server
  // only accepts text that still starts with what was already there — the
  // append-only tail. Checked here, not in the browser, because a page that
  // lies about its own input box must not be able to walk an answer back.
  on('answer_type', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    if (!room.settings.typedAnswers && !room.settings.lockedAnswers) return ack?.({ error: 'disabled' });
    const res = answers.type(room, ctx.playerId, payload?.text);
    if (res.error) return ack?.({ error: res.error, text: res.text });
    // Only the moderator ever sees what was typed — an answer in flight is the
    // answer to the question, so it never goes near another player.
    emitToStaff(room.code, 'answers', answers.forStaff(room, (id) => store.memberName(room, id)));
    // The room only learns HOW MANY have committed, which is what tells it
    // whether it is still waiting on someone. Sent as its own small event
    // rather than a state broadcast: this fires on every keystroke.
    const window = answers.state(room);
    if (window) io.to(room.code).emit('answers_committed', { cycleNo: room.cycleNo, committed: window.locked.size });
    ack?.({ ok: true, text: res.text, appendOnly: res.appendOnly });
  });

  // An answer the room heard goes into the chat as well as onto the record:
  // the answer panel is only ever shown to the players in the buzz queue, so
  // without this most of the room never learns what was said.
  function announceAnswer(room, playerId, text) {
    if (!store.chatOn(room)) return;
    const who = playerId ? store.memberName(room, playerId) : '';
    const res = store.chatAnnounce(room, 'answer', { name: who || 'Someone', text });
    if (res.ok) {
      io.to(room.code).emit('chat_message', res.message);
      emitToStaff(room.code, 'chat_message', res.message);
    }
  }

  // The player with the floor says their answer out loud (or the moderator
  // records what they said). It goes on the record so a later withdrawal can
  // be judged against what the room has already heard.
  on('answer_spoken', (payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room) return ack?.({ error: 'no_room' });
    const staff = isStaff(socket, room);
    const playerId = staff ? (payload?.playerId ?? null) : ctx.playerId;
    // A player may only speak for themselves, and only when they have the floor.
    if (!staff && room.queue[0]?.playerId !== ctx.playerId) return ack?.({ error: 'not_your_turn' });
    const res = answers.speak(room, playerId, payload?.text, { byPlayer: !staff });
    if (res.error) return ack?.({ error: res.error });
    if (!res.already) announceAnswer(room, playerId, payload?.text);
    emitToStaff(room.code, 'answers', answers.forStaff(room, (id) => store.memberName(room, id)));
    emitState(room);
    // `already` so the page can say "that one is in" rather than leaving the
    // player waiting for a change that isn't coming.
    ack?.({ ok: true, already: res.already === true });
  });

  // --- player withdraw (queue mode, only if the room allows it) ----------
  on('withdraw', (_payload, ack) => {
    const ctx = sock.get(socket.id);
    const room = ctx && store.getRoom(ctx.roomCode);
    if (!room || !ctx.playerId) return ack?.({ error: 'no_room' });
    const res = store.withdraw(room, ctx.playerId, { byPlayer: true });
    if (res.ok) {
      // The moderator needs to know which kind of withdrawal that was: a
      // reaction buzz taken back before anything was said costs nothing, and
      // neither does one that would only have repeated an answer already
      // given. Anything else is theirs to penalise.
      if (room.settings.lockedAnswers) {
        emitToStaff(room.code, 'withdraw_verdict', {
          playerId: ctx.playerId, free: res.free, reason: res.reason
        });
      }
      emitState(room);
    }
    // `freeAgainAt` / `questionsLeft` so the page can say what the NEXT one
    // will cost rather than leaving them to find out by pressing it.
    ack?.({
      ok: res.ok,
      free: res.free,
      reason: res.reason,
      freeAgainAt: res.freeAgainAt ?? null,
      questionsLeft: res.questionsLeft ?? null
    });
  });

  on('disconnect', () => {
    clearInterval(rttTimer);
    const ctx = sock.get(socket.id);
    if (ctx?.roomCode) {
      const room = store.getRoom(ctx.roomCode);
      if (room && ctx.playerId) {
        // Only their LAST socket closing means they've gone. A reload's new
        // connection usually lands before this one's close, and a second tab
        // closing is nothing at all — either used to leave someone who was
        // still in the room (still buzzing) marked offline (see
        // store.detachSocket).
        // (One of several devices going is news too: the moderator's count.)
        const member = room.members.get(ctx.playerId);
        const devices = store.deviceCount(member);
        if (store.detachSocket(room, ctx.playerId, socket.id) || store.deviceCount(member) !== devices) emitState(room);
      }
    }
    sock.delete(socket.id);
  });
});

// Rehydrate tournaments and room identities from the data volume BEFORE
// accepting traffic, so director consoles and reader links survive restarts.
// Rooms older than the TTL are not loaded (at boot or later), except a
// tournament's; tournaments are kept indefinitely — their stats live on the
// same volume. Rooms idle for a few days stay on disk until someone asks for
// one (store.DORMANT_MS).
const ROOM_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// A tournament's rooms live as long as the tournament does: its reader links
// and director corrections still point at them long after the event.
const roomExpired = (r) =>
  Date.now() - (r.createdAt || 0) >= ROOM_TTL_MS && !(r.tournamentCode && store.getTournament(r.tournamentCode));
try {
  const [tournamentRecords, roomRecords] = await Promise.all([
    artifacts.loadTournamentRecords(),
    // Only records written in the last few days: older rooms would stay on
    // disk anyway (store.DORMANT_MS), so boot doesn't read every room ever made.
    artifacts.loadRoomRecords({ activeSince: Date.now() - store.DORMANT_MS })
  ]);
  store.hydrate({ tournaments: tournamentRecords });
  const freshRooms = roomRecords.filter((r) => !roomExpired(r));
  store.hydrate({ rooms: freshRooms });
  console.log(`rehydrated ${tournamentRecords.length} tournament(s), ${freshRooms.length} recent room record(s), ` +
    `${store.activity().rooms} in memory`);
} catch (e) {
  console.error('rehydration failed (continuing with empty store):', e);
}
store.setPersistence({
  tournament: (record) => artifacts.saveTournamentRecord(record).catch((e) => console.error('persist tournament failed:', e)),
  room: (record) => artifacts.saveRoomRecord(record).catch((e) => console.error('persist room failed:', e)),
  loadRoom: (code) => {
    const r = artifacts.loadRoomRecordSync(code);
    return r && !roomExpired(r) ? r : null;
  }
});
// Idle rooms leave memory (they come back on first use).
setInterval(() => {
  const n = store.evictDormantRooms();
  if (n) console.log(`unloaded ${n} idle room(s)`);
}, 60 * 60_000).unref();
// Games scored before the archive existed are copied into it once, owned by
// their room's tokens where the room is still on record.
artifacts.importLegacyGames((code, at) => {
  const room = store.peekRoom(code);
  return room && ownGame(room, { at }) ? roomTokenHashes(room) : [];
}).then((n) => { if (n) console.log(`archived ${n} earlier game(s)`); })
  .then(() => disownReusedCodes())
  .then(() => backfillArchiveSummaries())
  .then(() => hideArchiveDuplicates())
  .catch((e) => console.error('legacy game import failed:', e))
  .then(() => purgeOldRooms());
// Then once a day.
setInterval(() => purgeOldRooms(), 24 * 60 * 60_000).unref();

// Room folders (r/CODE) of rooms unused for ROOM_PURGE_DAYS are deleted (see
// artifacts.purgeOldRooms): the room expired long before (ROOM_TTL_MS) and its
// games are in the archive. A tournament's rooms stay while the tournament
// does. KLAXON_ROOM_PURGE_DAYS=0 turns it off.
const ROOM_PURGE_DAYS = Number(process.env.KLAXON_ROOM_PURGE_DAYS ?? 60);
let purging = false;
async function purgeOldRooms() {
  if (!(ROOM_PURGE_DAYS > 0) || purging) return;
  purging = true;
  try {
    const cutoff = Date.now() - ROOM_PURGE_DAYS * 864e5;
    const { removed, bytes, skipped } = await artifacts.purgeOldRooms({
      cutoff,
      keep: (r) => (r.tournamentCode && store.getTournament(r.tournamentCode)) || store.roomLastActive(r) >= cutoff,
      inUse: (code) => store.roomInUse(code)
    });
    if (removed.length) {
      console.log(`deleted ${removed.length} room folder(s) unused for ${ROOM_PURGE_DAYS}+ days ` +
        `(${(bytes / 1e6).toFixed(1)} MB; list in purged-rooms.log)`);
    } else if (skipped !== 'none') console.log(`room cleanup skipped: ${skipped}`);
  } catch (e) {
    console.error('room cleanup failed:', e);
  } finally {
    purging = false;
  }
}

// Once: hide the copies the old boot-time import made of games the archive
// already had (see artifacts.findArchiveDuplicates). Hidden, not deleted —
// `hidden` on the meta says which game it copies, and clearing it brings the
// entry back.
async function hideArchiveDuplicates() {
  if (artifacts.duplicatesHiddenDone()) return;
  const dupes = artifacts.findArchiveDuplicates(await artifacts.listArchivedGames({ includeHidden: true }));
  const at = new Date().toISOString();
  let n = 0;
  for (const d of dupes) {
    await withArchiveLock(d.id, async () => {
      const meta = await artifacts.getArchivedMeta(d.id);
      if (!meta || meta.hidden) return;
      meta.hidden = { reason: 'duplicate', of: d.of, at };
      await artifacts.saveArchivedMeta(meta);
      n++;
    });
  }
  await artifacts.markDuplicatesHidden({ at, hidden: n, ids: dupes });
  if (n) console.log(`hid ${n} duplicate archived game(s)`);
}

// Games imported before that check: if the room now holding the code was
// created after the game was saved, its links were credited with a game that
// isn't its own. Take them back off (the admin still sees the game).
async function disownReusedCodes() {
  let n = 0;
  for (const m of await artifacts.listArchivedGames()) {
    if (!m.legacy || !m.owners?.tokens?.length) continue;
    const room = store.peekRoom(m.room);
    if (!room || ownGame(room, { at: m.startedAt })) continue;
    const wrong = new Set(roomTokenHashes(room));
    if (!m.owners.tokens.some((h) => wrong.has(h))) continue;
    await withArchiveLock(m.id, async () => {
      const meta = await artifacts.getArchivedMeta(m.id);
      if (!meta?.owners) return;
      meta.owners.tokens = meta.owners.tokens.filter((h) => !wrong.has(h));
      await artifacts.saveArchivedMeta(meta);
      n++;
    });
  }
  if (n) console.log(`took ${n} archived game(s) back from a room that reused their code`);
}

// Games filed before listings carried who played (and the earliest ones,
// before they carried teams or a score at all): read it off the saved game
// once, so every listing can say it.
async function backfillArchiveSummaries() {
  let n = 0;
  for (const m of await artifacts.listArchivedGames()) {
    if (m.roster) continue;
    await withArchiveLock(m.id, async () => {
      const meta = await artifacts.getArchivedMeta(m.id);
      if (!meta || meta.roster) return;
      const body = await artifacts.getArchivedBody(m.id);
      const sum = (body?.qbj && summarizeQbj(body.qbj)) || (body?.json && summarizeModaq(body.json));
      if (!sum) { meta.roster = []; await artifacts.saveArchivedMeta(meta); return; }
      meta.roster = sum.roster;
      meta.tally = sum.tally;
      if (!meta.teams?.length && sum.teams) { meta.teams = sum.teams; meta.scores = sum.scores; }
      if (!meta.current && sum.heard) meta.current = sum.heard;
      await artifacts.saveArchivedMeta(meta);
      n++;
    });
  }
  if (n) console.log(`summarized ${n} archived game(s)`);
}
httpServer.listen(PORT, () => {
  console.log(`buzz-online listening on http://localhost:${PORT}`);
});

// Stalls and crashes email the operator (see watchdog.js). Off without email
// configured, and off in a test run unless asked for.
const watchdog = (emailEnabled() || process.env.KLAXON_WATCHDOG === '1')
  ? startWatchdog({
    io, dataDir: artifacts.DATA_DIR, to: process.env.KLAXON_ALERT_EMAIL || FEEDBACK_TO,
    send: (msg) => (emailEnabled() ? sendEmail(msg) : Promise.resolve(console.warn('[watchdog] (no email configured)', msg.subject))),
    describe: () => store.activity(),
    save: () => saveEverything()
  })
  : null;

// A nightly copy of the data volume off Fly's disks (see backup.js).
startBackups({
  dataDir: artifacts.DATA_DIR,
  beforeBackup: async () => {
    await Promise.allSettled([flushLiveExports(), flushModaqStates()]);
    store.persistNow();
    return artifacts.flushRecordWrites();
  },
  onFailure: (e) => {
    if (!emailEnabled()) return;
    sendEmail({
      to: process.env.KLAXON_ALERT_EMAIL || FEEDBACK_TO,
      subject: '[Klaxon] Nightly backup failed',
      text: `The offsite backup failed. It retries hourly.\n\n${e?.message || e}`,
    }).catch(() => {});
  },
});

// A deploy (or fly machine stop) sends SIGINT/SIGTERM and kills the process a
// few seconds later. Room records are written on a short delay to keep scoring
// off the disk, so save them now and wait for every record write in flight;
// leaving at once would drop the last moments of every room and tournament.
async function saveEverything() {
  // Room records first (what a restart needs most), alongside the writes
  // held back to spare the CPU: live stats files, shared games, the game
  // archive. Those can mark rooms changed, so the records go once more.
  store.persistNow();
  await Promise.allSettled([flushLiveExports(), flushModaqStates(), flushArchives(), artifacts.flushRecordWrites()]);
  store.persistNow();
  await artifacts.flushRecordWrites();
}
let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${sig}: saving records before exit`);
  const leave = () => { watchdog?.cleanExit(); process.exit(0); };
  setTimeout(leave, 3500).unref();   // Fly's kill_timeout is 5 s: never be the reason it waits
  try {
    await saveEverything();
  } catch (e) {
    console.error('saving on shutdown failed:', e);
  }
  leave();
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => shutdown(sig));
