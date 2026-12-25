import { ClockSync } from './clocksync.js';
import { renderJoinRequests } from './join-requests.js';
import { playerId, staffPlayerId, remember, recall, forget, api, readFileText, $, el } from './util.js';
import { renderApiAccess } from './api-access.js';

const code = location.pathname.split('/').pop().toUpperCase();
const params = new URLSearchParams(location.search);
const urlRole = params.get('role');     // 'reader' | 'co-reader' | null
const urlToken = params.get('token');   // staff invite token (optional)

const STAFF = new Set(['reader', 'co-reader']);
const isStaffRole = (r) => STAFF.has(r);

// A staff invite link carries role + token (for joining from another device).
// The role on its own proves nothing: it is in the moderator's own address bar,
// and a moderator who copies that address to the room has sent a player link.
// So it only counts with a token -- in the link, or already saved in this
// browser for this room (whoever created it). Either way the address bar ends
// up as the plain room link, which is what anyone copying it should share.
// (A moderator signing in with an approved account still can, from the gate.)
// ?as=player: someone who has moderated this room, here to play in it (a
// festivus day, where moderators play the slots they don't read). The
// browser stops joining this room as staff; the moderator link starts it
// again.
if (params.get('as') === 'player' && !urlToken) {
  forget('staffRole:' + code);
  if (STAFF.has(recall('role:' + code))) { forget('role:' + code); forget('joined:' + code); }
  const keep = new URLSearchParams(location.search);
  keep.delete('as');
  const rest = keep.toString();
  history.replaceState(null, '', `/r/${code}${rest ? '?' + rest : ''}`);
}
const roomToken = urlToken || recall('staffToken:' + code);
if (isStaffRole(urlRole) && roomToken) {
  remember('staffRole:' + code, urlRole);
  if (urlToken) remember('staffToken:' + code, urlToken);
}
if (urlRole || urlToken) {
  const keep = new URLSearchParams(location.search);
  keep.delete('role');
  keep.delete('token');
  const rest = keep.toString();
  history.replaceState(null, '', `/r/${code}${rest ? '?' + rest : ''}`);
}

const state = { me: null, role: null, snapshot: null, tournament: null, offlineIds: null, soundedWave: null,
  // Whether the socket is up. A page on a phone spends half its life suspended.
  connected: false };
// Whether this room's game data API key state has loaded (staff, outside a tournament)
let roomApiReady = false;

// ---- connect ----
// After a restart or a stall every page reconnects at once, and each one
// costs the server a join. Spread them: the first try lands anywhere in
// 0-3 s instead of 0.5-1.5 s, and later tries back off to 15 s.
const socket = io({
  transports: ['websocket', 'polling'], reconnection: true,
  reconnectionDelay: 1500, reconnectionDelayMax: 15000, randomizationFactor: 1,
});
const clock = new ClockSync(socket);

const connPill = $('#conn');
const latPill = $('#latency');
$('#room-code').textContent = code;
// The room code in the tab, for a player who has Klaxon open beside a call, a
// question doc and a chat client and has to find it again.
document.title = `${code} · Klaxon`;

socket.on('connect', () => {
  state.connected = true;
  if (state.snapshot) renderBuzzer(state.snapshot);
  setConn('sync', 'syncing…');
  // Decide what to show IMMEDIATELY — don't block on clock sync. (Awaiting the
  // sync first is what caused the join screen to flash before the reader view.)
  maybeAutoJoin();
  // Measure clock offset / RTT in the background (needed for fair buzzing).
  clock.sync(9)
    .then(() => { latPill.textContent = `~${Math.round(clock.rtt)}ms`; setConn('online', 'connected'); })
    .catch(() => setConn('online', 'connected'));
});

socket.on('disconnect', () => {
  // The buzzer must stop looking live the moment it isn't. A press that goes
  // nowhere is worse than a button that says why: on a phone the page is
  // suspended whenever the screen is off, and what you come back to is the
  // room as it was when you locked it.
  state.connected = false;
  if (state.snapshot) renderBuzzer(state.snapshot);
  setConn('offline', 'reconnecting…');
});
socket.io.on('reconnect_attempt', () => setConn('offline', 'reconnecting…'));

// Coming back to the page. A phone freezes a backgrounded tab — its timers
// included — so socket.io's own retry can be a long way off when the screen
// comes on again, and until it fires the page is showing a room that has moved
// on. Ask at once instead of waiting for the backoff to come round.
function wakeUp() {
  if (document.visibilityState !== 'visible') return;
  if (!socket.connected) {
    setConn('offline', 'reconnecting…');
    try { socket.connect(); } catch { /* already trying */ }
  } else {
    // Connected, but the clock stopped while we were asleep and a buzz is
    // timed against it.
    clock.sync(5).then(() => { latPill.textContent = `~${Math.round(clock.rtt)}ms`; }).catch(() => undefined);
  }
}
document.addEventListener('visibilitychange', wakeUp);
window.addEventListener('pageshow', wakeUp);
window.addEventListener('focus', wakeUp);

// Keep the screen on while in the room. A phone that dims and locks between
// tossups freezes the page (see wakeUp), and the buzz that matters is the one
// you make before you could have unlocked it. The browser drops the lock
// whenever the page is hidden, so it's asked for again on the way back.
// Unsupported (or refused, e.g. low battery): the phone just sleeps as before.
let wakeLock = null;
let wakeLockPending = false;
async function keepScreenOn() {
  if (!state.role || wakeLock || wakeLockPending || !navigator.wakeLock || document.visibilityState !== 'visible') return;
  wakeLockPending = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
    // Left the room while the request was out.
    if (state.role) wakeLock = lock; else lock.release().catch(() => undefined);
  } catch { /* not allowed now; asked again on the next visit or tap */ }
  wakeLockPending = false;
}
function letScreenSleep() {
  const lock = wakeLock;
  wakeLock = null;
  lock?.release().catch(() => undefined);
}
document.addEventListener('visibilitychange', keepScreenOn);
// Some browsers only grant it during a tap; any tap in the room retries.
document.addEventListener('pointerdown', keepScreenOn, { passive: true });

// Server RTT probes — answer immediately so the server can measure us. Two
// channels (a routine probe and one the server fires right after a buzz) let it
// cross-check for clients that stall latency packets to cheat the buzz clamp.
const ackNow = (_p, ack) => { if (typeof ack === 'function') ack(); };
socket.on('srv_ping', ackNow);
socket.on('rtt_echo', ackNow);

// Removed by the reader: drop our identity and return home. Leaving on our own
// (the shootout's Leave game) is different: back to the join gate, name still
// filled in, so coming back later is one click.
// A reader assigned to rounds, whose room just started a round that isn't
// theirs (or whose access the director changed): no longer staff here. Back
// to their list of rounds, which says where they read and when.
socket.on('staff_revoked', (info) => {
  forget('staffRole:' + code); forget('joined:' + code); forget('role:' + code);
  // The director made new moderator links: this one is a player link now.
  if (info?.reason === 'new_link') forget('staffToken:' + code);
  const t = info?.tournamentCode;
  location.replace(t ? `/t/${t}/join` : `/r/${code}`);
});

socket.on('kicked', (info) => {
  forget('joined:' + code); forget('role:' + code);
  state.role = null; state.me = null;
  letScreenSleep();
  if (info?.reason === 'left') {
    $('#stage').classList.add('hidden');
    document.body.classList.remove('has-chat', 'has-sheet');
    showGate('player');
    $('#gate-join').textContent = 'Join again';
    const msg = $('#gate-msg');
    msg.textContent = "You've left. Your score is kept.";
    msg.className = 'msg good';
    return;
  }
  if (info?.reason === 'next_game') {
    // The reader moved the room on to a new game; it starts with nobody in it,
    // so the teams are whoever joins now. Name still filled in: one click back.
    $('#stage').classList.add('hidden');
    document.body.classList.remove('has-chat', 'has-sheet');
    showGate('player');
    $('#gate-join').textContent = 'Join the next game';
    const msg = $('#gate-msg');
    msg.textContent = 'That game is over. Join again for the next one.';
    msg.className = 'msg good';
    return;
  }
  if (info?.reason === 'join_denied') {
    // The moderator didn't add them: back to the roster, with a word why.
    $('#stage').classList.add('hidden');
    document.body.classList.remove('has-chat', 'has-sheet');
    showGate('player');
    $('#gate-msg').textContent = "The moderator didn't add you. Pick your name from the roster, or talk to them.";
    $('#gate-msg').className = 'msg bad';
    return;
  }
  if (info?.reason === 'not_same') {
    $('#stage').classList.add('hidden');
    document.body.classList.remove('has-chat', 'has-sheet');
    showGate('player');
    $('#gate-msg').textContent = 'That name is someone else\'s here. Join under your own.';
    $('#gate-msg').className = 'msg bad';
    return;
  }
  if (info?.reason === 'ended') {
    // Not a removal: the game is simply over. Say so where they are, and leave
    // the door shut — the room takes no more players.
    $('#stage').classList.add('hidden');
    document.body.classList.remove('has-chat', 'has-sheet');
    showGate('player');
    $('#gate-join').textContent = 'Join';
    $('#gate-msg').textContent = 'The host ended this game.';
    $('#gate-msg').className = 'msg good';
    return;
  }
  alert('The moderator removed you from this room.');
  // A tournament's player goes back to its list of rooms.
  const t = state.snapshot?.tournamentCode || state.tournament?.code;
  location.href = t ? `/tp/${t}?room=${code}` : '/';
});

function setConn(cls, text) {
  connPill.className = 'pill ' + cls;
  connPill.textContent = text;
}

// Auto-join returning users / staff with a token; otherwise show the name gate.
function maybeAutoJoin() {
  if (state.role) return doJoin(state.role, state.me?.name, state.me?.team);
  const staffRole = recall('staffRole:' + code);
  // A moderator is staff either by the room's reader link OR by a logged-in
  // account the director approved — the account path has no staff token, so
  // requiring one used to drop those moderators on the player join gate (e.g.
  // following "Buzzer options" out of the MODAQ view). The server still
  // decides: a rejected attempt comes back staffDenied and reopens the gate.
  if (staffRole && (recall('staffToken:' + code) || localStorage.getItem('bz_sessionToken'))) {
    const name = recall('name');
    if (name) return doJoin(staffRole, name);  // never default the name to "Reader"
    // They made this room a moment ago: nothing to ask, the name is optional.
    let justMade = null;
    try { justMade = sessionStorage.getItem('bz_justMade'); sessionStorage.removeItem('bz_justMade'); } catch { /* ask */ }
    if (justMade === code) return doJoin(staffRole);
    return showGate('staff', staffRole);       // ask the reader for their name first
  }
  if (recall('joined:' + code)) return autoRejoin();
  joinAsPicked();
}

// A room of a tournament this browser (or account) has already picked a
// roster player in: join as them, with no gate to click through. Anyone else
// gets the gate.
async function joinAsPicked() {
  try {
    const info = await loadRoomInfo();
    if (info.rosterJoin && info.roster?.teams?.length) {
      const pick = await savedRosterPick(info);
      if (pick && !pick.guest) {
        return doJoin('player', pick.player, pick.team, { rosterTeam: pick.team, rosterPlayer: pick.player });
      }
    }
  } catch { /* the gate, then */ }
  showGate('player');
}

// Coming back to a room this browser joined. In a room where players pick
// themselves off the roster, rejoin as the roster player picked before (in
// this tournament, on this device or on the account); with no pick saved,
// show the picker rather than join under a typed name nobody can link.
async function autoRejoin() {
  const role = recall('role:' + code) || 'player';
  if (role !== 'player') return doJoin(role, recall('name'), recall('team'), role === 'pending' ? { guest: true } : undefined);
  const info = await loadRoomInfo();
  if (!(info.rosterJoin && info.roster?.teams?.length)) return doJoin('player', recall('name'), recall('team'));
  const pick = await savedRosterPick(info);
  if (pick?.guest) return doJoin('player', recall('name'), recall('team'), { guest: true });
  if (pick) return doJoin('player', pick.player, pick.team, { rosterTeam: pick.team, rosterPlayer: pick.player });
  showGate('player');
}

// The roster player this person picked in this tournament: this device's
// pick first, then the signed-in account's. Only one still on the roster.
async function savedRosterPick(info) {
  const tcode = info?.tournamentCode;
  if (!tcode) return null;
  let pick = null;
  try { pick = JSON.parse(recall('rosterPick:' + tcode) || 'null'); } catch { pick = null; }
  if (!pick) pick = (await myAccount())?.rosterPicks?.[tcode] || null;
  if (pick?.guest) return pick;
  const listed = (info.roster?.teams || []).some((t) => t.name === pick?.team && t.players.some((p) => p.name === pick?.player));
  return listed ? { team: pick.team, player: pick.player } : null;
}
function rememberRosterPick(roster) {
  const tcode = roomInfo?.tournamentCode;
  if (!tcode || !roster) return;
  if (roster.guest) remember('rosterPick:' + tcode, JSON.stringify({ guest: true }));
  else if (roster.rosterPlayer) remember('rosterPick:' + tcode, JSON.stringify({ team: roster.rosterTeam, player: roster.rosterPlayer }));
}

// The signed-in account, fetched once (null when signed out).
let accountP = null;
function myAccount() {
  const s = localStorage.getItem('bz_sessionToken');
  if (!s) return Promise.resolve(null);
  if (!accountP) {
    accountP = api('GET', `/api/accounts/me?sessionToken=${encodeURIComponent(s)}`)
      .then((r) => r.account)
      .catch((e) => {
        if (e.message === 'not_logged_in') localStorage.removeItem('bz_sessionToken');
        return null;
      });
  }
  return accountP;
}

// Room settings the JOIN GATE needs before anyone has joined (currently just
// "require team name"). Fetched once, best-effort: if it fails the server still
// enforces the rule on join.
let roomInfo = null;
async function loadRoomInfo() {
  if (!roomInfo) {
    // Without it there's no roster to pick from, and a returning player would go
    // in under their account's name: worth a second try before giving up.
    for (let i = 0; i < 3 && !roomInfo; i++) {
      if (i) await new Promise((r) => setTimeout(r, 700 * i));
      try { roomInfo = await api('GET', `/api/rooms/${code}`); }
      catch (e) { if (e.message === 'not_found') break; }
    }
    roomInfo ||= {};
  }
  return roomInfo;
}
function applyTeamRequirement(required, shootout) {
  const team = $('#gate-team');
  // In a shootout every competitor is their own team, named for themselves —
  // there is nothing to type, so the box goes away rather than sitting there
  // optional and confusing.
  team.classList.toggle('hidden', !!shootout);
  // ...and the name is two boxes, first and last: see joinNameError.
  $('#gate-name').classList.toggle('hidden', !!shootout);
  $('#gate-fullname').classList.toggle('hidden', !shootout);
  if (shootout) {
    team.value = '';
    team.required = false;
    const saved = (recall('name') || '').trim().split(/\s+/);
    if (!$('#gate-first').value && !$('#gate-last').value && saved.length > 1) {
      $('#gate-first').value = saved.slice(0, -1).join(' ');
      $('#gate-last').value = saved[saved.length - 1];
    } else if (!$('#gate-first').value && saved[0]) {
      $('#gate-first').value = saved[0];
    }
    ($('#gate-first').value ? $('#gate-last') : $('#gate-first')).focus();
    return;
  }
  team.placeholder = required ? 'Team name (required)' : 'Team (optional)';
  team.required = !!required;
}

// ---- roster join ----
// When the room hands out a roster, players identify themselves from it rather
// than typing: their buzzes then carry the roster name from the first press,
// with nothing for the moderator to link up by hand. "Not on the roster" is
// always offered — subs exist — and tells the director someone new turned up.
const NOT_ON_ROSTER = '\u0000other';

let gatePick = null;   // the saved pick that prefills the gate (savedRosterPick)
function renderRosterGate(info) {
  const wrap = $('#gate-roster');
  const roster = info?.roster;
  const on = !!info?.rosterJoin && !!roster?.teams?.length;
  wrap.classList.toggle('hidden', !on);
  if (!on) return false;

  const teamSel = $('#gate-roster-team');
  // The teams in the game being read come first; the rest of the tournament
  // follows, for a player who is here before their own game starts.
  const now = roster.teams.filter((t) => !t.later);
  const later = roster.teams.filter((t) => t.later);
  const opt = (t) => el('option', { value: t.name, textContent: t.name });
  teamSel.replaceChildren(
    el('option', { value: '', textContent: 'Choose your team…' }),
    ...(later.length
      ? [el('optgroup', { label: 'Playing now' }, ...now.map(opt)),
        el('optgroup', { label: 'Playing later' }, ...later.map(opt))]
      : now.map(opt)),
    // A tournament room plays only its own teams.
    ...(info.rosterRequired ? [] : [el('option', { value: NOT_ON_ROSTER, textContent: "My team isn't listed" })])
  );
  // Prefill: the pick saved for this tournament, else the last team typed.
  const remembered = gatePick?.team || recall('team');
  if (remembered && roster.teams.some((t) => t.name === remembered)) teamSel.value = remembered;

  const fillPlayers = () => {
    const team = roster.teams.find((t) => t.name === teamSel.value);
    const playerSel = $('#gate-roster-player');
    playerSel.replaceChildren(
      el('option', { value: '', textContent: team ? 'Choose your name…' : 'Pick a team first' }),
      ...(team?.players || []).map((p) => el('option', {
        value: p.name,
        textContent: p.taken ? `${p.name} (already buzzing)` : p.name
      })),
      el('option', { value: NOT_ON_ROSTER, textContent: "I'm not on the roster" })
    );
    const mine = gatePick && gatePick.team === team?.name ? gatePick.player : recall('name');
    if (mine && team?.players.some((p) => p.name === mine)) playerSel.value = mine;
    updateRosterGate();
  };
  teamSel.onchange = fillPlayers;
  $('#gate-roster-player').onchange = updateRosterGate;
  fillPlayers();
  return true;
}

// Typing a name is only for people who said they aren't on the roster.
function updateRosterGate() {
  const usingRoster = !$('#gate-roster').classList.contains('hidden');
  if (!usingRoster) return;
  const teamSel = $('#gate-roster-team');
  const playerSel = $('#gate-roster-player');
  const custom = teamSel.value === NOT_ON_ROSTER || playerSel.value === NOT_ON_ROSTER;
  $('#gate-name').classList.toggle('hidden', !custom);
  $('#gate-team').classList.toggle('hidden', teamSel.value !== NOT_ON_ROSTER);
  $('#gate-name').placeholder = 'Your name';
  // Only this note is ours to clear: a message already up (turned away, the
  // game ended) stays until they choose something.
  const msg = $('#gate-msg');
  const note = roomInfo?.rosterRequired
    ? 'The moderator will be asked to add you. You can buzz once they do.'
    : "You'll join as a guest. The director will be told.";
  if (custom) {
    msg.textContent = note;
    msg.className = 'msg';
  } else if (msg.textContent === note) {
    msg.textContent = '';
  }
}

// What the gate should send: either a roster identity or a typed name.
function rosterGateChoice() {
  if ($('#gate-roster').classList.contains('hidden')) return null;
  const team = $('#gate-roster-team').value;
  const player = $('#gate-roster-player').value;
  if (team === '' || player === '') return { error: 'incomplete' };
  if (team === NOT_ON_ROSTER || player === NOT_ON_ROSTER) {
    return { offRoster: true, team: team === NOT_ON_ROSTER ? $('#gate-team').value.trim() : team };
  }
  return { rosterTeam: team, rosterPlayer: player };
}

function showGate(mode, staffRole) {
  $('#loading').classList.add('hidden');
  const gate = $('#gate');
  gate.classList.remove('hidden');
  gate.dataset.mode = mode;
  $('#gate-same').classList.add('hidden');
  if (staffRole) gate.dataset.staffRole = staffRole;
  $('#gate-name').value = recall('name') || '';
  $('#gate-team').value = recall('team') || '';
  const staff = mode === 'staff';
  $('#gate-title').textContent = staff ? `Read room ${code}` : `Join ${code}`;
  // Readers don't need a name — it's never shown in the player list. Players do.
  $('#gate-name').placeholder = staff ? 'Your name (optional)' : 'Your name';
  $('#gate-team').classList.toggle('hidden', staff);
  $('#gate-spectate').classList.toggle('hidden', staff);
  $('#gate-join').textContent = staff ? 'Start reading' : 'Join as player';
  // Approved tournament moderators can read via their account, no link needed.
  $('#gate-mod').classList.toggle('hidden', staff);
  $('#gate-mod').textContent = localStorage.getItem('bz_sessionToken')
    ? 'Moderator? Start reading'
    : 'Moderator? Sign in to read';
  $('#gate-request').classList.add('hidden'); // only offered after an unapproved join attempt
  $('#gate-name').focus();
  if (!staff) {
    loadRoomInfo().then((info) => {
      if (info.tournamentCode && info.name) $('#gate-title').textContent = `Join ${info.name}`;
      applyTeamRequirement(info.requireTeam, info.shootout);
      return savedRosterPick(info).then((pick) => {
        gatePick = pick?.guest ? null : pick;
        renderRosterGate(info);
      });
    });
  } else {
    $('#gate-roster').classList.add('hidden');
  }
}

// Rooms this browser has been in, newest first — the home page offers them
// back (the ones still running, joined within the last day). Codes only;
// nothing about who was in them. Entries older than a day are dropped here as
// well as on the home page, so the list doesn't carry stale rooms around.
const RECENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function rememberRecentRoom() {
  try {
    const cutoff = Date.now() - RECENT_MAX_AGE_MS;
    const list = JSON.parse(recall('recentRooms') || '[]')
      .filter((r) => r?.code && r.code !== code && Number(r.at) > cutoff);
    list.unshift({ code, at: Date.now() });
    remember('recentRooms', JSON.stringify(list.slice(0, 8)));
  } catch {
    remember('recentRooms', JSON.stringify([{ code, at: Date.now() }]));
  }
}

// ---- join flow ----
// Someone here already has that name. One name is one person's, so this
// browser gets in under it only if it's theirs too: they say so on the other
// device, or the moderator does.
function nameTaken(resp, name, team, roster) {
  forget('joined:' + code); forget('role:' + code);
  state.role = null;
  letScreenSleep();
  $('#stage').classList.add('hidden');
  document.body.classList.remove('has-chat', 'has-sheet');
  showGate('player');
  const picks = !!roster?.rosterPlayer;
  $('#gate-msg').textContent = (resp.connected
    ? `Someone is already in this room as ${resp.name}. ` : `${resp.name} is taken: someone in this room used it. `)
    + (picks ? 'If you picked the wrong name, pick yours. If they did, tell the moderator.' : 'If that isn\'t you, use a different name.');
  $('#gate-msg').className = 'msg bad';
  const same = $('#gate-same');
  same.classList.remove('hidden');
  same.onclick = () => doJoin('player', name, team, { ...(roster || {}), sameAs: true });
}

function doJoin(role, name, team, roster) {
  // Waiting on the moderator: ask again as the same player (the server
  // decides whether they're on the roster yet).
  const pending = role === 'pending';
  if (pending) { role = 'player'; roster = { ...(roster || {}), guest: true }; }
  socket.emit('join', {
    roomCode: code, playerId: isStaffRole(role) ? staffPlayerId() : playerId(), name, team, role,
    // A player who picked themselves out of the roster is linked on join.
    rosterTeam: roster?.rosterTeam,
    rosterPlayer: roster?.rosterPlayer,
    // "I'm not on the roster": don't put them back on their saved pick.
    guest: roster?.guest || undefined,
    // "That's me, on another device" (see name_taken below).
    sameAs: roster?.sameAs || undefined,
    staffToken: isStaffRole(role) ? recall('staffToken:' + code) : undefined,
    // A logged-in account a director approved for this tournament is a
    // moderator credential too — no reader link needed. A logged-in player
    // sends it as well, so the games they play in are listed on their /games.
    sessionToken: localStorage.getItem('bz_sessionToken') || undefined
  }, (resp) => {
    if (!resp?.ok) {
      // The reader may have switched "require team name" on since we last
      // looked (or since this browser last joined) — trust the refusal.
      if (resp?.error === 'team_required') roomInfo = { ...(roomInfo || {}), requireTeam: true };
      if (resp?.error === 'name_taken') return nameTaken(resp, name, team, roster);
      showGate('player');
      $('#gate-msg').textContent = resp?.error === 'no_room'
        ? `No room ${code}. Check the code or ask for a new link.`
        : resp?.error === 'game_ended'
          ? 'This game is over. Ask the host for a new room.'
          : resp?.error === 'team_required'
            ? 'Enter a team name to join.'
            : resp?.error === 'team_not_in_tournament'
              ? 'Pick your team from the list.'
            : resp?.error === 'name_required'
              ? 'Enter your name so the moderator knows who you are.'
            : resp?.error === 'full_name_required'
              ? 'Enter a first and last name, 2+ letters each.'
              : resp?.error === 'room_full'
                ? 'This room is full (50 players). Ask the host.'
                : 'Could not join. Try again.';
      if (resp?.error === 'team_required') $('#gate-team').focus();
      return;
    }
    state.me = { id: resp.playerId, name, team };
    state.role = resp.role;
    remember('joined:' + code, '1');
    remember('role:' + code, resp.role);
    // However they proved it (reader link or approved account), remember that
    // this browser is staff here, so later visits skip the join gate.
    if (isStaffRole(resp.role)) remember('staffRole:' + code, resp.role);
    rememberRecentRoom();
    if (name) remember('name', name);
    if (team) remember('team', team);
    if (resp.role === 'player') rememberRosterPick(roster);
    if (resp.coReaderToken) remember('coReaderToken:' + code, resp.coReaderToken);
    if (resp.staffDenied) {
      // Don't drop them into the room as a silent spectator: explain what's
      // missing and reopen the gate so they can sign in or join as a player.
      forget('staffRole:' + code);
      forget('joined:' + code);
      forget('role:' + code);
      state.role = null;
      showGate('player');
      $('#gate-msg').textContent = {
        not_logged_in: 'Moderators: sign in below, then try again.',
        not_approved: "Not approved for this tournament yet. Request access below or ask the director.",
        no_tournament: "Not a tournament room. Use its reader link.",
        not_assigned: "None of your assigned rounds is in this room. Join as a player below.",
        not_your_round: "This isn't your round. Join as a player for now.",
      }[resp.denyReason] || 'Staff link invalid. Open the room from your reader link.';
      // Not approved (but logged in): offer the access request right here.
      const tcode = resp.state?.tournamentCode;
      if (resp.denyReason === 'not_approved' && tcode) {
        const btn = $('#gate-request');
        btn.dataset.tcode = tcode;
        btn.classList.remove('hidden');
      }
      return;
    }
    enterStage(resp.state);
    keepScreenOn();
  });
}

$('#gate-join').onclick = () => {
  const gate = $('#gate');
  const name = $('#gate-name').value.trim();
  if (gate.dataset.mode === 'staff') {
    // Name is optional for readers; join straight away if they left it blank.
    if (name) remember('name', name);
    doJoin(gate.dataset.staffRole, name || undefined);
  } else {
    const choice = rosterGateChoice();
    if (choice?.error === 'incomplete') {
      $('#gate-msg').textContent = 'Pick your team and your name to join.';
      return;
    }
    if (choice?.rosterPlayer) {
      remember('name', choice.rosterPlayer);
      remember('team', choice.rosterTeam);
      pushPref(['team']);
      doJoin('player', choice.rosterPlayer, choice.rosterTeam, choice);
      return;
    }
    // A shootout: first and last name, two letters or more each (the server
    // checks the same thing, in shootout.fullName).
    if (roomInfo?.shootout) {
      const first = $('#gate-first').value.trim().replace(/\s+/g, ' ');
      const last = $('#gate-last').value.trim().replace(/\s+/g, ' ');
      const letters = (v) => (v.match(/\p{L}/gu) || []).length;
      const bad = letters(first) < 2 ? '#gate-first' : letters(last) < 2 ? '#gate-last' : null;
      if (bad) {
        $('#gate-msg').textContent = 'Enter a first and last name, 2+ letters each.';
        $(bad).focus();
        return;
      }
      const full = `${first} ${last}`;
      remember('name', full);
      doJoin('player', full);
      return;
    }
    // Typed their own name: either the room has no roster, or they said they
    // aren't on it (which the server reports to the director).
    const team = choice?.offRoster ? choice.team : $('#gate-team').value.trim();
    if (!name && choice?.offRoster) {
      $('#gate-msg').textContent = 'Enter the name you want on your buzzer.';
      $('#gate-name').focus();
      return;
    }
    if (!team && roomInfo?.requireTeam) {
      $('#gate-msg').textContent = 'This room requires a team name.';
      $('#gate-team').focus();
      return;
    }
    const finalName = name || 'Player';
    remember('name', finalName); if (team) remember('team', team);
    doJoin('player', finalName, team, choice?.offRoster ? { guest: true } : undefined);
  }
};
$('#gate-first').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#gate-last').focus(); });
$('#gate-last').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#gate-join').click(); });
$('#gate-spectate').onclick = () => doJoin('spectator', $('#gate-name').value.trim() || 'Spectator');

// Request tournament access from the gate itself (shown after an unapproved
// moderator join attempt). If the director already approved meanwhile, join.
$('#gate-request').onclick = async () => {
  const tcode = $('#gate-request').dataset.tcode;
  const sessionToken = localStorage.getItem('bz_sessionToken');
  if (!tcode || !sessionToken) return;
  try {
    const { status } = await api('POST', `/api/tournaments/${tcode}/access`, { sessionToken });
    if (status === 'approved') {
      $('#gate-msg').textContent = "Approved. Joining…";
      doJoin('reader', $('#gate-name').value.trim() || recall('name') || undefined);
    } else {
      $('#gate-msg').textContent =
        'Request sent. Once the director approves, click "Moderator? Start reading" again.';
    }
  } catch (e) {
    $('#gate-msg').textContent = 'Could not request access: ' + e.message;
  }
};

// Moderator path without a reader link: sign in (round-trips back here), then
// join as reader on the strength of the approved account.
$('#gate-mod').onclick = () => {
  if (!localStorage.getItem('bz_sessionToken')) {
    location.href = '/account?return=' + encodeURIComponent(location.pathname + location.search);
    return;
  }
  const name = $('#gate-name').value.trim();
  if (name) remember('name', name);
  doJoin('reader', name || recall('name') || undefined);
};

function enterStage(snapshot) {
  // MODAQ rooms send staff to the embedded MODAQ reader + buzz panel instead of
  // the plain reader view. Players/spectators stay on the normal buzzer here.
  // `?plain=1` bypasses the redirect so a MODAQ moderator can still reach the
  // normal reader controls (buzzer options, invite links) from the MODAQ view.
  const plain = params.get('plain') === '1';
  // A room scored on Klaxon's own scoresheet sends its staff there instead.
  // A festivus room whose packet on now is audio or visual is scored on the grid.
  const fvNow = snapshot?.festivus?.now;
  if (!plain && isStaffRole(state.role) && fvNow && fvNow.kind !== 'text') {
    location.replace(`/r/${code}/grid`);
    return;
  }
  if (!plain && isStaffRole(state.role) && snapshot?.settings?.scoreSheet) {
    location.replace(`/r/${code}/score`);
    return;
  }
  if (!plain && isStaffRole(state.role) && snapshot?.settings?.modaqMode) {
    location.replace(`/modaq?room=${code}`);
    return;
  }
  $('#loading').classList.add('hidden');
  $('#gate').classList.add('hidden');
  $('#stage').classList.remove('hidden');
  const staff = isStaffRole(state.role);
  $('#options-panel').classList.toggle('hidden', !staff);
  // A plain room's reader gets the MODAQ switch up top (a MODAQ room's reader
  // is already redirected to /modaq unless they asked for ?plain=1).
  $('#modaq-offer').classList.toggle('hidden', !staff || !!snapshot?.settings?.modaqMode);
  // The roster is a reader's tool: load it, then label the buzzers below.
  $('#roster-panel').classList.toggle('hidden', !staff);
  // Everyone sees who's in the room; only staff get the moderation controls.
  $('#players-panel').classList.remove('hidden');
  $('#share-panel').classList.toggle('hidden', !staff);
  if (staff) buildShareLinks();
  // Outside a tournament the reader can hand out a read-only game data key.
  // (renderOptions shows it, for MODAQ and scoresheet rooms, once the key state has loaded)
  if (staff && !snapshot?.tournamentCode) showRoomApi();
  // Compact view is staff-only: a reader squeezing the window beside Zoom + the
  // question doc wants just the buzzer and the buzz order. Restore their choice.
  $('#compact-toggle').classList.toggle('hidden', !staff);
  if (staff) applyCompact(recall('compactView') === '1');
  applySoundPrefs();
  ensureAudio();          // try to unlock sound on join; shows a warning if blocked
  applyState(snapshot);
}

// ---- compact view (staff) ----
function applyCompact(on) {
  document.body.classList.toggle('compact', on);
  syncRail();             // compact hides the rail's contents, so hide the rail
  const btn = $('#compact-toggle');
  btn.textContent = on ? 'Full view' : 'Compact';
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
}
$('#compact-toggle').onclick = () => {
  const on = !document.body.classList.contains('compact');
  if (on) remember('compactView', '1'); else forget('compactView');
  applyCompact(on);
};

// ---- pop-out buzzer (floats above Zoom) ----
// Document Picture-in-Picture gives us a small always-on-top window. A page
// still only receives keystrokes while it has focus — no browser lets a web
// page claim a system-wide hotkey — but this removes the need to alt-tab: the
// buzzer stays visible over a fullscreen call and one click buzzes.
const pipSupported = 'documentPictureInPicture' in window;
let pipWin = null;

// The floating window is a separate document: it doesn't get styles.css, so it
// carries its own copy of the few theme tokens it needs, and follows the
// page's theme (see pipTheme below).
const PIP_CSS = `
  :root { color-scheme: light; --bg: #f3efe6; --surface: #fffdf7; --ink: #17130d; --line: #17130d;
          --shadow-ink: #17130d; --muted: #6d6456; --accent: #4338b8; --accent-fill: #4f44c9; --on-accent: #fff;
          --buzzer-fade: .5; --soft: #ddd5c5; --line-muted: #847b6b; --ok: #2f7d4f; --mine-fill: #2f7d4f; --warn: #9a6400; --warn-bg: #fbedd6; }
  :root[data-theme="dark"] { color-scheme: dark; --bg: #1b1814; --surface: #25211b; --ink: #efe7d8;
          --line: #cfc5b3; --shadow-ink: #6f6554; --muted: #aba08d; --accent: #a99fff; --accent-fill: #5a4fd4; --on-accent: #fff;
          --buzzer-fade: .68; --soft: #474036; --line-muted: #6f6656; --ok: #6cc893; --mine-fill: #2e7d4f; --warn: #e8b04c; --warn-bg: #3a2c12; }
  html, body { margin: 0; height: 100%; }
  body { font-family: system-ui, "Segoe UI", sans-serif; background: var(--bg); color: var(--ink);
         display: flex; align-items: center; justify-content: center; }
  .pip { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 10px; width: 100%; }
  .pip-phase { font-weight: 700; font-size: .78rem; letter-spacing: .06em; text-transform: uppercase; text-align: center; }
  .pip-phase.ready { color: var(--muted); }
  .pip-phase.buzzed { color: var(--accent); }
  .pip-phase.mine { color: var(--ok); }
  .pip-buzz { flex: 1; width: min(74vw, 74vh); aspect-ratio: 1; border-radius: 50%;
              border: 3px solid var(--line); box-shadow: 6px 6px 0 var(--shadow-ink); background: var(--surface);
              color: var(--ink); font-family: inherit; font-weight: 700; font-size: clamp(1rem, 9vw, 2rem);
              letter-spacing: .04em; text-transform: uppercase; cursor: pointer; }
  .pip-buzz.buzzed { background: var(--accent-fill); color: var(--on-accent); }
  .pip-buzz.mine { background: var(--mine-fill); color: #fff; }
  .pip-buzz.queued { background: var(--warn-bg); color: var(--warn); border-color: var(--warn); }
  .pip-buzz.locked { background: var(--soft); color: var(--muted); border-color: var(--line-muted); box-shadow: none; }
  .pip-buzz.mine:disabled, .pip-buzz.queued:disabled, .pip-buzz.locked:disabled { opacity: 1; }
  .pip-buzz.pip-long { font-size: clamp(.7rem, 5vw, 1.1rem); }
  .pip-buzz:not(:disabled):active { transform: translate(4px, 4px); box-shadow: 0 0 0 var(--shadow-ink); }
  .pip-buzz:disabled { opacity: var(--buzzer-fade); cursor: default; box-shadow: 3px 3px 0 var(--shadow-ink); }
  .pip-code { font-size: .7rem; letter-spacing: .12em; color: var(--muted); }
  .pip-note { font-size: .8rem; font-weight: 700; text-align: center; max-width: 100%; overflow: hidden;
              text-overflow: ellipsis; white-space: nowrap; }
  .pip-buzz { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; }
  .pip-sub { font-size: .62rem; font-weight: 500; letter-spacing: 0; text-transform: none; opacity: .75; }
  .pip-sub:empty { display: none; }
  body.win-blur .pip-buzz:not(:disabled) { border-style: dashed; }
  body.win-blur .pip-sub { color: var(--warn); opacity: 1; font-weight: 600; }
`;

// Keep the floating window on the page's theme, including a switch made while
// it is open (here, or in another tab).
function pipTheme() {
  const r = pipWin?.document?.documentElement;
  if (!r) return;
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  r.dataset.theme = theme;
  r.style.colorScheme = theme;
}
document.addEventListener('klaxon-theme', pipTheme);

async function openPip() {
  if (!pipSupported) return;
  if (pipWin) { pipWin.focus(); return; }
  try {
    pipWin = await documentPictureInPicture.requestWindow({ width: 260, height: 300 });
  } catch { return; }             // dismissed, or blocked by the browser
  const d = pipWin.document;
  d.title = `Klaxon ${code}`;
  d.head.append(Object.assign(d.createElement('style'), { textContent: PIP_CSS }));
  pipTheme();

  const wrap = d.createElement('div');
  wrap.className = 'pip';
  const phase = Object.assign(d.createElement('div'), { id: 'pip-phase', className: 'pip-phase' });
  const btn = Object.assign(d.createElement('button'), { id: 'pip-buzz', className: 'pip-buzz' });
  const label = Object.assign(d.createElement('div'), { id: 'pip-code', className: 'pip-code', textContent: `Room ${code}` });
  wrap.append(phase, btn, label);
  d.body.append(wrap);

  // Same action as the page's own buzzer, so every rule (role, phase, the
  // optimistic lock) is enforced in exactly one place.
  btn.addEventListener('click', buzzerAction);
  d.addEventListener('keydown', (e) => {
    if ((e.code === 'Space' || e.key === ' ') && !e.repeat) { e.preventDefault(); buzzerAction(); }
  });
  pipWin.addEventListener('focus', renderPipLabel);
  pipWin.addEventListener('blur', renderPipLabel);
  pipWin.addEventListener('pagehide', () => { pipWin = null; renderPipButton(); });
  renderPip();
  renderPipNote();
  renderPipButton();
}

// Mirror the page's buzzer into the floating window.
function renderPip() {
  const d = pipWin?.document;
  const phase = d?.getElementById('pip-phase');
  const btn = d?.getElementById('pip-buzz');
  if (!phase || !btn) return;
  // Same four states as the page's buzzer, by the same names — a popped-out
  // buzzer that can't tell you whose buzz it is would be worse than none.
  const tone = BUZZ_TONES.find((t) => buzzer.classList.contains(t)) || 'ready';
  phase.textContent = $('#phase-label').textContent;
  phase.className = 'pip-phase ' + (tone === 'mine' ? 'mine' : tone === 'ready' ? 'ready' : 'buzzed');
  btn.className = 'pip-buzz ' + tone + ($('#buzzer-label').classList.contains('bz-long') ? ' pip-long' : '');
  btn.disabled = buzzer.disabled;
  renderPipLabel();
}

// The floating window only hears Space while it has focus, just like the page
// (see setWindowFocus), so it says the same thing when it hasn't.
function renderPipLabel() {
  const d = pipWin?.document;
  const btn = d?.getElementById('pip-buzz');
  if (!btn) return;
  const armed = $('#buzzer-sub').dataset.armed === '1';
  const focused = d.hasFocus();
  const label = Object.assign(d.createElement('span'), { className: 'pip-label', textContent: $('#buzzer-label').textContent });
  const sub = Object.assign(d.createElement('span'), { className: 'pip-sub', textContent: armed ? (focused ? 'or press Space' : 'click here to use Space') : '' });
  btn.replaceChildren(label, sub);
  d.body.classList.toggle('win-blur', armed && !focused);
}

function renderPipButton() {
  const b = $('#pip-open');
  if (!b) return;
  // Players are the ones stuck behind a fullscreen call; staff drive the room
  // from this page (or MODAQ) with it in front of them.
  //
  // Never in a shootout: there the page is the game — the chat, the typed
  // answer, the question feedback, the leaderboard — and a buzzer floating over
  // everything else invites you to sit on the one thing it can do while the
  // rest of the room happens somewhere you aren't looking.
  const shootout = !!state.snapshot?.settings?.shootout;
  const show = pipSupported && state.role === 'player' && !shootout;
  b.classList.toggle('hidden', !show);
  b.textContent = pipWin ? 'Buzzer popped out ✓' : 'Pop out buzzer ↗';
}

$('#pip-open')?.addEventListener('click', openPip);

// Report a problem from inside the room, with the room page as context.
const reportLink = $('#report-link');
if (reportLink) reportLink.href = `/feedback?from=${encodeURIComponent(location.href)}`;

// ---- copy player join link (everyone) ----
$('#copy-link').onclick = async (e) => {
  const url = `${location.origin}/${code}`;
  try { await navigator.clipboard.writeText(url); }
  catch { prompt('Copy this player link:', url); }
  const btn = e.currentTarget;
  const old = btn.textContent;
  btn.textContent = 'Copied!';
  btn.blur(); // don't let the button keep focus and intercept Space-to-buzz/reset
  setTimeout(() => { btn.textContent = old; }, 1200);
};

// ---- realtime state ----
socket.on('state', applyState);
// The director published (or withdrew) a round: read the schedule again.
socket.on('tournament_changed', ({ code: tcode } = {}) => {
  const tc = tcode || state.tournament?.code;
  if (!tc) return;
  state.tournament = null;
  loadTournament(tc);
});
// The moderator called this player's buzz accidental: nothing counted, and
// they can buzz again on this question.
socket.on('accidental_buzz', () => {
  $('#buzz-feedback').textContent = 'Buzz cleared: no penalty. You can buzz again.';
});
socket.on('buzzer_reset', () => {
  $('#buzz-feedback').textContent = '';
  state.stuckSentFor = null;
  $('#stuck-banner').classList.add('hidden');   // the complaint is resolved
});
// The instant a buzz lands, everyone hears it (the state update renders order;
// no name is shown until the server resolves the reconcile window).
socket.on('buzz_pending', (p) => soundWave(p));

// Someone joined a roster room who isn't on the roster: tell the staff in the
// room (the director sees the same thing in their console).
socket.on('roster_alert', (alert) => {
  if (!isStaffRole(state.role) || !alert) return;
  const banner = $('#stuck-banner');
  banner.classList.remove('hidden');
  banner.textContent = `${alert.name}${alert.team ? ` (${alert.team})` : ''} isn't on the roster.`;
});

// At a tournament a room is "Room 3" to everyone in it -- that is what the
// schedule and the director say -- so its name leads, in the header and the
// tab, and the code is a small tag after it. Elsewhere the code is the room's
// name (it is what you type to get in), so it stays first.
function showRoomName(s) {
  const named = !!(s.tournamentCode && s.name);
  const nav = $('#room-code').parentElement;
  nav.classList.toggle('named-room', named);
  if (named && $('#room-name').nextElementSibling !== $('#room-code')) nav.insertBefore($('#room-name'), $('#room-code'));
  document.title = named ? `${s.name} · ${state.tournament?.name || 'Klaxon'}` : `${code} · Klaxon`;
}

function applyState(s) {
  if (!s) return;
  state.snapshot = s;
  feedbackFor(s.round ?? null);
  $('#room-name').textContent = s.name || '';
  showRoomName(s);
  renderPhase(s);
  renderBuzzer(s);
  renderQueue(s);
  renderOptions(s);
  renderEnded(s);
  renderStuck(s);
  renderRoster(s);
  renderPlayers(s);
  renderMassinger(s);
  renderScoresheet(s);
  renderPlayerNote(s);
  renderErrata(s);
  renderProtests(s);
  renderAnswers(s);
  renderSession(s);
  renderShootout(s);
  renderChat(s);
  renderMyTeam(s);
  renderNextPacket(s);
  renderSpectator(s);
  renderSameAs(s);
  renderEvening(s);
  announceBuzz(s);
  announceRuling(s);
  if (roomInfo) {
    roomInfo.requireTeam = !!s.settings?.requireTeam;
    roomInfo.shootout = !!s.settings?.shootout;
  }
  if (s.tournamentCode) loadTournament(s.tournamentCode);
}

// ---- the moderator's ruling, for the room ----
// When the moderator marks a tossup buzz right or wrong, everyone sees it land:
// a short pop over the buzzer, green for correct, red for wrong, with the
// points. Worked out from the scoresheet the room already gets (a buzz that
// wasn't on it a moment ago), so nothing new is sent. Only the question being
// read and the one just finished: a moderator correcting question 3 at
// question 10 is housekeeping, not news. Nothing on the first sheet a page
// sees, or the room would replay the game to anyone who reconnects.
let rulingKeys = null;
let rulingTimer = null;
// What the pop is about, so it can go the moment that's over: the question it
// was on, and whether anyone was waiting to buzz when it went up.
let rulingFor = null;
function hideRuling() {
  clearTimeout(rulingTimer);
  $('#ruling-toast')?.classList.remove('rt-show');
  rulingFor = null;
}
function announceRuling(s) {
  const sheet = s.scoresheet;
  // A moderator who moves straight on (or a fresh buzz) makes the last ruling
  // old news: it shouldn't sit over the buzzer into the next question.
  if (rulingFor) {
    const now = Number(sheet?.current || sheet?.through) || 0;
    if (now !== rulingFor.question || (s.queue?.length || 0) > 0) hideRuling();
  }
  if (!sheet || !Array.isArray(sheet.rows)) { rulingKeys = null; return; }
  const keyed = [];
  for (const row of sheet.rows) {
    (row.buzzes || []).forEach((b, i) => keyed.push({ key: `${row.n}|${i}|${b.player}|${b.points}`, row, b }));
  }
  const before = rulingKeys;
  rulingKeys = new Set(keyed.map((k) => k.key));
  if (before == null) return;
  const recent = Number(sheet.current || sheet.through) || 0;
  const fresh = keyed.filter((k) => !before.has(k.key) && k.row.n >= recent - 1);
  if (!fresh.length) return;
  const last = fresh[fresh.length - 1];
  showRuling(last.b, sheet, last.row.n);
}

// "6 words out of power", "3 words still in power", or both when there are
// superpowers; when the room shows it (a correct answer only).
const missedText = (buzz) => {
  if (!(buzz.points > 0)) return '';
  const words = (n) => `${n} word${n === 1 ? '' : 's'}`;
  const { missed, left } = buzz;
  return [missed && `${words(missed.words)} out of ${missed.tier}`,
    left && (left.words ? `${words(left.words)} still in ${left.tier}` : `last word of ${left.tier}`)]
    .filter(Boolean).join(', ').replace(/^l/, 'L');
};

// "Buzz rank: 2nd of 7 rooms", when the tournament shows it (see buzzRank.js).
const nth = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
const rankText = (buzz, n) => {
  const r = buzz.points > 0 ? state.snapshot?.buzzRanks?.[n] : null;
  return r ? `Buzz rank: ${r.tied ? 'tied for ' : ''}${nth(r.rank)} of ${r.of} room${r.of === 1 ? '' : 's'}` : '';
};
// Another room got through a tossup this one has played.
socket.on('buzz_ranks', (ranks) => {
  if (!state.snapshot) return;
  state.snapshot.buzzRanks = ranks;
  renderScoresheet(state.snapshot);
});

function showRuling(buzz, sheet, ruledQuestion) {
  const box = $('#ruling-toast');
  if (!box) return;
  const correct = buzz.points > 0;
  const me = state.snapshot?.members?.find((m) => m.id === state.me?.id);
  const mine = me && (me.displayName || me.name) === buzz.player;
  const who = mine ? 'You' : (buzz.player || sheet.teams?.[buzz.team]?.name || 'Someone');
  const points = buzz.points > 0 ? `+${buzz.points}` : buzz.points < 0 ? `−${Math.abs(buzz.points)}` : '';
  const missed = missedText(buzz);
  // (The first room through a tossup is 1st of 1: nothing to announce yet.)
  const rank = state.snapshot?.buzzRanks?.[ruledQuestion]?.of > 1 ? rankText(buzz, ruledQuestion) : '';
  const mark = el('span', { className: 'rt-mark' }, correct ? '✓' : '✗');
  mark.setAttribute('aria-hidden', 'true');
  const line = el('span', { className: 'rt-line' });
  line.append(mark, el('span', { className: 'rt-who' }, who), points ? el('span', { className: 'rt-points' }, points) : '');
  box.replaceChildren(
    line,
    missed ? el('span', { className: 'rt-missed' }, missed) : '',
    rank ? el('span', { className: 'rt-missed' }, rank) : ''
  );
  box.setAttribute('aria-label', `${who} ${correct ? 'correct' : 'wrong'}${points ? ', ' + points : ''}${missed ? ', ' + missed : ''}${rank ? ', ' + rank : ''}`);
  const tier = buzzTier(buzz.points, getValueOf(sheet));
  box.className = `ruling-toast ${correct ? 'rt-correct' : 'rt-wrong'}${tier === 'power' || tier === 'superpower' ? ' rt-' + tier : ''}${missed || rank ? ' rt-two' : ''}`;
  // Restart the animation even when the same kind of ruling lands twice running.
  void box.offsetWidth;
  box.classList.add('rt-show');
  clearTimeout(rulingTimer);
  // Ruled and moved on in one go (both in the same update): a glimpse, not
  // the full pop, over a question that has already started.
  const current = Number(sheet.current || sheet.through) || 0;
  rulingTimer = setTimeout(hideRuling, ruledQuestion < current ? 1200 : 2600);
  rulingFor = { question: current };
}

// The scoresheet and the chat share one sticky rail. An empty rail would still
// take the column (and a grid gap) out of the page, so it follows its contents.
function syncRail() {
  const rail = $('#side-rail');
  if (!rail) return;
  const filled = !$('#scoresheet-view').classList.contains('hidden')
    || !$('#chat-view').classList.contains('hidden')
    || !$('#evening-view').classList.contains('hidden');
  rail.classList.toggle('hidden', !filled || document.body.classList.contains('compact'));
}

// ---- Practice evening: your team, the next packet, tonight's totals ----
// A room outside a tournament is often the same people reading packet after
// packet. The reader keeps them in the room from one packet to the next (see
// store.nextGame), so players need to see that they're still in, which team
// they're on, and to be able to swap sides themselves.
const teamSwitchAllowed = (s) =>
  state.role === 'player' && !s.tournamentCode && !s.settings?.shootout && !s.settings?.rosterJoin;

function renderMyTeam(s) {
  const line = $('#me-line');
  const me = (s.members || []).find((m) => m.id === state.me?.id);
  const show = !!me && teamSwitchAllowed(s);
  line.classList.toggle('hidden', !show);
  if (!show) return;
  // What a reconnect sends back (see the 'connect' handler): the server's
  // view, so a rejoin never undoes a switch or the name the game knew them by.
  state.me.name = me.name;
  state.me.team = me.team;
  // ...and what a page reload sends (see maybeAutoJoin).
  if (me.team && recall('team') !== me.team) remember('team', me.team);
  const team = me.effectiveTeam || '';
  $('#me-team').textContent = me.pendingTeam
    ? `On ${team} · moving to ${me.pendingTeam} next packet`
    : team ? `You're on ${team}` : 'No team yet';
  // Suggest the teams already in the room, so a switch doesn't make a new
  // team out of a typo.
  const teams = [...new Set((s.members || [])
    .filter((m) => m.role === 'player' && m.effectiveTeam)
    .map((m) => m.effectiveTeam))].sort();
  const list = $('#me-team-list');
  const key = teams.join('\n');
  if (list.dataset.key !== key) {
    list.replaceChildren(...teams.map((t) => el('option', { value: t })));
    list.dataset.key = key;
  }
}

$('#me-switch')?.addEventListener('click', () => {
  $('#me-switch').classList.add('hidden');
  $('#me-team-form').classList.remove('hidden');
  const me = state.snapshot?.members?.find((m) => m.id === state.me?.id);
  $('#me-team-input').value = me?.pendingTeam || me?.effectiveTeam || '';
  $('#me-team-input').focus();
  $('#me-team-input').select();
});
const closeTeamForm = () => {
  $('#me-team-form').classList.add('hidden');
  $('#me-switch').classList.remove('hidden');
};
$('#me-team-cancel')?.addEventListener('click', closeTeamForm);
$('#me-team-form')?.addEventListener('submit', (e) => {
  e.preventDefault();
  const team = $('#me-team-input').value.trim();
  socket.emit('set_my_team', { team }, (resp) => {
    const msg = $('#me-team-msg');
    if (!resp?.ok) {
      msg.textContent = resp?.error === 'team_required' ? 'This room needs a team name.'
        : resp?.error === 'too_fast' ? 'Wait a few seconds before switching again.'
        : resp?.error === 'too_many' ? "You've switched teams a lot. Try again in a few minutes."
        : "Couldn't change your team.";
      return;
    }
    remember('team', team);
    closeTeamForm();
    msg.textContent = resp.pending
      ? "You'll switch teams next packet."
      : '';
  });
});

// The packet number the page last saw, to notice the reader moving on.
let seenGameNumber = null;
let nextBannerTimer = null;
function renderNextPacket(s) {
  const n = Number(s.gameNumber) || 1;
  const before = seenGameNumber;
  seenGameNumber = n;
  if (before == null || n <= before || !state.me || state.role !== 'player' || s.settings?.shootout) return;
  const me = (s.members || []).find((m) => m.id === state.me.id);
  if (!me) return;
  const banner = $('#next-banner');
  banner.textContent = `Packet ${n}. You're still in` + (me.effectiveTeam ? `, on ${me.effectiveTeam}.` : '.');
  banner.classList.remove('hidden');
  clearTimeout(nextBannerTimer);
  nextBannerTimer = setTimeout(() => banner.classList.add('hidden'), 15000);
}

function renderEvening(s) {
  const view = $('#evening-view');
  const ev = s.evening;
  const on = !!ev && ev.players?.length > 0;
  view.classList.toggle('hidden', !on);
  syncRail();
  if (!on) return;
  $('#evening-games').textContent = ev.games
    .map((g) => `Packet ${g.n}${g.live ? ' (now)' : ''}: ` + g.teams.map((t) => `${t.name} ${t.score}`).join(' – '))
    .join(' · ');
  const me = (s.members || []).find((m) => m.id === state.me?.id);
  const myName = String(me?.displayName || me?.name || '').toLowerCase().trim();
  const head = el('tr', {}, ...['Player', 'Team', 'GP', 'P', '10', 'N', 'Pts'].map((h) => el('th', {}, h)));
  const rows = ev.players.map((p) => {
    const tr = el('tr', {},
      el('td', {}, p.name), el('td', {}, p.teams.join(', ')),
      el('td', {}, String(p.games)), el('td', {}, String(p.powers)), el('td', {}, String(p.tens)),
      el('td', {}, String(p.negs)), el('td', {}, String(p.points)));
    if (myName && p.name.toLowerCase().trim() === myName) tr.className = 'ev-me';
    return tr;
  });
  $('#evening-table').replaceChildren(el('thead', {}, head), el('tbody', {}, ...rows));
}

// A tossup buzz's tier from its points, as { get, top }: what a get is worth,
// and a superpower (Infinity when the format has none). The sheet says what the
// game's tossups are worth; one without (an older page) goes by what the game
// has scored.
function getValueOf(sheet) {
  const worth = (sheet?.values || []).filter((v) => v > 0);
  if (worth.length) return { get: Math.min(...worth), top: worth.length > 2 ? Math.max(...worth) : Infinity };
  let get = 10;
  for (const r of sheet?.rows || []) for (const z of r.buzzes || []) if (z.points > 0 && z.points < get) get = z.points;
  return { get, top: get * 2 };
}
function buzzTier(points, { get, top }) {
  if (points <= 0) return points < 0 ? 'neg' : 'zero';
  if (points >= top) return 'superpower';
  return points > get ? 'power' : 'get';
}

// ---- Live scoresheet (read-only) ----
// The server sends only what it deems safe for players (store.buildPlayerScoresheet):
// team/player names and the scoring events up to the question being read. This
// draws them exactly as MODAQ's own Events panel does for the reader.
let ssLastKey = '';
function renderScoresheet(s) {
  const sheet = s.scoresheet;
  const view = $('#scoresheet-view');
  // Two sides or twenty: the server builds the sheet for however many the game
  // has (SCORESHEET_MAX_TEAMS), and a shootout normally has more than two. This
  // asked for exactly two, so every shootout past a head-to-head showed its
  // players no scoresheet at all.
  const on = !!sheet && Array.isArray(sheet.teams) && sheet.teams.length >= 2;
  // Each player chooses whether they want the sheet on screen (on by default);
  // hiding it collapses the panel to the score line and a Show button.
  const wanted = recall('hideScoresheet') !== '1';
  view.classList.toggle('hidden', !on);
  view.classList.toggle('ss-collapsed', on && !wanted);
  document.body.classList.toggle('has-sheet', on && wanted);
  syncRail();
  // The dialog is another view of this same sheet; it follows the room too.
  renderFullSheet(s);
  $('#ss-full')?.classList.toggle('hidden', !on);
  const tog = $('#ss-toggle');
  if (tog) tog.textContent = wanted ? 'Hide' : 'Mini scoresheet';
  if (!on) { ssLastKey = ''; return; }

  // However many sides the game has — two reads as "A: 120, B: 95", and a
  // shootout lists every competitor.
  //
  // SAID OUTRIGHT that this is the packet being read, because in a shootout it
  // sits a few inches from the leaderboard, which is the same people with
  // different numbers beside them (banked packets plus this one). Two score
  // lists side by side, neither labelled, read as a contradiction rather than
  // as the two things they are.
  //
  // And ordered by score once there are more than two, so it can be compared
  // with the ranked board underneath it instead of being a game-order list
  // that opens with eight zeroes.
  const line = sheet.teams.map((t, i) => ({ name: t.name, points: sheet.scores[i] ?? 0 }));
  if (line.length > 2) line.sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
  const atStake = inProtest(sheet);
  $('#ss-status').replaceChildren(
    el('span', { className: 'ss-score-label' }, s.shootout ? 'This packet' : 'Score'),
    s.shootout
      ? el('span', { className: 'ss-score-line' }, line.map((x) => `${x.name}: ${x.points}`).join(', '))
      : scoreTable(line),
    ...atStake
  );
  if (!wanted) { ssLastKey = ''; return; }   // collapsed: the table isn't drawn
  // State broadcasts arrive on every buzz; only redraw when the sheet changed.
  const key = JSON.stringify([sheet.teams, sheet.rows, sheet.scores, sheet.current, sheet.total, s.buzzRanks,
    [...protestOpen], [...protestNotes]]);
  if (key === ssLastKey) return;
  ssLastKey = key;

  // Who may protest, worked out once for the whole sheet rather than per row.
  const canProtest = state.role === 'player' && !!myTeam(s);

  const table = $('#ss-table');
  table.replaceChildren();
  const thead = el('thead');
  const hr = el('tr');
  hr.append(el('th', { className: 'ss-num' }, '#'), el('th', { className: 'ss-ev' }, 'Events'));
  thead.append(hr);

  const byN = new Map(sheet.rows.map((r) => [r.n, r]));
  // Only the questions the room has reached, newest first: the latest thing
  // that happened is always the top row.
  // (`through` runs past `current` when the reader goes back to an earlier one.)
  const reached = Math.max(0, Number(sheet.current) || 0, Number(sheet.through) || 0);
  const tbody = el('tbody');
  const getValue = getValueOf(sheet);
  // Each row's running score is the latest scored row at or before it.
  const scoreAt = [];
  let carried = sheet.teams.map(() => 0);
  for (let n = 1; n <= reached; n++) { const r = byN.get(n); if (r) carried = r.scores; scoreAt[n] = carried; }
  for (let n = reached; n >= 1; n--) {
    const row = byN.get(n);
    const tr = el('tr', { className: n === sheet.current ? 'ss-current' : '' });
    const num = el('td', { className: 'ss-num' });
    num.append(n === sheet.current ? el('u', {}, String(n)) : String(n));
    const ev = el('td', { className: 'ss-ev' });
    if (row) {
      // The tossup's category, when the director asked for it. The server only
      // sends one for a cycle the room has finished (store's category gate), so
      // there's nothing to hold back here.
      if (row.category) ev.append(el('div', { className: 'ss-cat' }, row.category));
      // In a playtest the answer line comes down once the room has finished the
      // cycle — the server releases it on the same gate as the category, so
      // its presence IS permission to show it.
      if (row.answer) ev.append(el('div', { className: 'ss-answer' }, row.answer));
      // The question itself, when the director shows them — always some
      // questions behind the room (see the lag on the tournament). Folded away
      // by default: a whole tossup in every row would bury the scoresheet.
      if (row.question) {
        const box = el('details', { className: 'ss-question' });
        box.append(el('summary', {}, 'Question'), el('div', { className: 'ss-qtext' }, row.question));
        ev.append(box);
      }
      // Same order and wording as MODAQ's cycle items.
      if (row.thrownOut) ev.append(el('div', { className: 'ss-item' }, `Threw out tossup #${row.thrownOut}`));
      for (const z of row.buzzes) {
        const team = sheet.teams[z.team]?.name ?? '';
        const desc = z.points > 0 ? `for ${z.points} ✓` : `for ${z.points} ✗`;
        // Coloured by outcome, so a neg or a power stands out at a glance.
        const kind = 'ss-' + buzzTier(z.points, getValue);
        const item = el('div', { className: `ss-item ss-buzz ${kind}` }, `${z.player} (${team}) ${desc}`);
        const missed = missedText(z);
        if (missed) item.append(el('div', { className: 'ss-missed' }, missed));
        const rank = rankText(z, n);
        if (rank) item.append(el('div', { className: 'ss-missed ss-rank' }, rank));
        ev.append(item);
      }
      if (row.bonus) {
        const team = sheet.teams[row.bonus.team]?.name ?? '';
        const line = el('div', { className: 'ss-item ss-bonus' }, `${team} ${row.bonus.total} on bonus (`);
        for (const p of row.bonus.parts) line.append(el('span', { className: p > 0 ? 'ss-part-got' : 'ss-part-miss' }, p > 0 ? '✓' : '✗'));
        line.append(')');
        if (row.bonus.bounceback) line.append(` (stolen for ${row.bonus.bounceback} points)`);
        ev.append(line);
      }
      // What this browser thought of the question, once the room has
      // finished it. Sits after the events, so a row reads: the question, what
      // happened on it, then what you made of it.
      if (s.playtest && row.answer && state.role === 'player') ev.append(feedbackRow(row.n));
      // ...and the way to protest it, on the question itself.
      if (canProtest && rowPlayed(row)) ev.append(protestRow(row.n, !!sheet.hasBonuses && !!row.bonus));
      // Protests, worded as MODAQ's own Events panel words them.
      for (const pr of row.protests || []) {
        const text = pr.type === 'bonus'
          ? `${pr.team} protests bonus #${pr.question}${pr.part ? `, part ${pr.part}` : ''} (answer given: "${pr.givenAnswer}")`
          : `${pr.team} protests tossup #${pr.question}${pr.position ? ` at word ${pr.position}` : ''} (answer given: "${pr.givenAnswer}")`;
        const item = el('div', { className: 'ss-item ss-protest' }, text);
        const swing = swingText(pr, sheet);
        if (swing) item.append(el('div', { className: 'ss-swing' }, `If upheld: ${swing}`));
        ev.append(item);
      }
    }
    const at = scoreAt[n] || sheet.teams.map(() => 0);
    ev.append(el('div', { className: 'ss-score-line' },
      `(${sheet.teams.map((_t, i) => at[i] ?? 0).join(' - ')})`));
    tr.append(num, ev);
    tbody.append(tr);
  }
  table.append(thead, tbody);
  // How long the packet is, under the sheet.
  const box = table.closest('.ss-scroll');
  let foot = $('#ss-packet-total');
  if (!foot && box) { foot = el('p', { id: 'ss-packet-total', className: 'ss-packet-total' }); box.after(foot); }
  if (foot) {
    foot.textContent = sheet.packetTotal ? `${sheet.packetTotal} tossups in this game` : '';
    foot.classList.toggle('hidden', !sheet.packetTotal);
  }
  // A new question goes in at the top: bring the top back into view, in the
  // sheet's own box only (scrolling the page would drag a phone away from the
  // buzzer).
  if (box && reached !== ssLastReached) box.scrollTop = 0;
  ssLastReached = reached;
}
let ssLastReached = -1;

// ---- the full scoresheet, in a dialog ----
// The rail's sheet is the room's events as they happen — what MODAQ's Events
// panel shows. This is the other view of the same game: every competitor down
// the top, every question down the side, and what each of them scored on it.
// Built from the same player-safe sheet, so there is nothing here the room has
// not already heard, and no answer lines at all.
// A team game's score as a table: open-tournament team names run long (and
// carry numbers of their own -- "Alpha 2: 100, Beta 50" is a puzzle), so each
// team gets a row and the score its own column. The leader's number is
// bold; in a tie nobody's is.
// What a protest could move if it's upheld: "Alpha +15 to +45, Beta −30".
const signed = (v) => (v > 0 ? `+${v}` : String(v).replace('-', '−'));
const swingText = (pr, sheet) => (pr.swing || []).map((x) =>
  `${sheet.teams[x.team]?.name ?? ''} ${signed(x.lo)}${x.hi !== x.lo ? ` to ${signed(x.hi)}` : ''}`).join(', ');
// The points in protest, with the score: a line per protest.
function inProtest(sheet) {
  const lines = (sheet.rows || []).flatMap((r) => (r.protests || []).map((pr) => [r.n, pr, swingText(pr, sheet)]))
    .filter(([, , t]) => t)
    .map(([n, pr, t]) => el('div', {}, `${pr.type === 'bonus' ? 'Bonus' : 'Tossup'} ${n}: ${t}`));
  return lines.length ? [el('div', { className: 'ss-in-protest' },
    el('span', { className: 'ss-score-label' }, 'Points in protest'), ...lines)] : [];
}

function scoreTable(line) {
  const top = Math.max(...line.map((x) => x.points));
  const tied = line.every((x) => x.points === top);
  return el('table', { className: 'ss-score-table' + (tied ? ' tied' : '') },
    el('tbody', {}, ...line.map((x) => el('tr', { className: !tied && x.points === top ? 'lead' : '' },
      el('th', { scope: 'row', textContent: x.name }),
      el('td', { textContent: String(x.points).replace('-', '−') })))));
}

function renderFullSheet(s) {
  const dialog = $('#sheet-dialog');
  if (!dialog?.open) return;
  const sheet = s.scoresheet;
  const grid = $('#sheet-grid');
  grid.replaceChildren();
  if (!sheet || !Array.isArray(sheet.teams) || !sheet.teams.length) {
    $('#sheet-title').textContent = 'Scoresheet';
    $('#sheet-scores').textContent = 'Nothing has been read yet.';
    return;
  }

  $('#sheet-title').textContent = sheet.current ? `Scoresheet through question ${Math.max(sheet.current, sheet.through || 0)}` : 'Scoresheet';
  // The totals, in the same order as the columns under them.
  $('#sheet-scores').replaceChildren(...sheet.teams.map((team, i) => el('span', { className: 'sheet-total' },
    el('span', { className: 'sheet-total-name', textContent: team.name }),
    el('span', { className: 'sheet-total-points', textContent: String(sheet.scores?.[i] ?? 0) }))), ...inProtest(sheet));

  const head = el('tr');
  head.append(el('th', { className: 'sheet-num', textContent: '#' }));
  for (const team of sheet.teams) head.append(el('th', { textContent: team.name }));
  grid.append(el('thead', {}, head));

  const byN = new Map((sheet.rows || []).map((r) => [r.n, r]));
  const body = el('tbody');
  const total = Math.max(sheet.total || 0, sheet.current || 0, ...(sheet.rows || []).map((r) => r.n), 0);
  for (let n = 1; n <= total; n++) {
    const row = byN.get(n);
    const tr = el('tr', { className: n === sheet.current ? 'sheet-current' : '' });
    tr.append(el('td', { className: 'sheet-num', textContent: String(n) }));
    for (let i = 0; i < sheet.teams.length; i++) {
      // What this competitor scored on this question: their buzz, plus the
      // bonus if they took one.
      let points = 0;
      let had = false;
      for (const z of row?.buzzes || []) {
        if (z.team === i) { points += z.points; had = true; }
      }
      if (row?.bonus && row.bonus.team === i) { points += row.bonus.total; had = true; }
      if (row?.bonus && row.bonus.bounceback && row.bonus.team !== i && sheet.teams.length === 2) {
        points += row.bonus.bounceback;
        had = true;
      }
      tr.append(el('td', {
        className: 'sheet-cell' + (had ? (points > 0 ? ' sheet-got' : ' sheet-lost') : ''),
        textContent: had ? String(points) : ''
      }));
    }
    body.append(tr);
  }
  grid.append(body);
}

$('#ss-full')?.addEventListener('click', () => {
  const dialog = $('#sheet-dialog');
  if (!dialog) return;
  if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
  if (state.snapshot) renderFullSheet(state.snapshot);
});
$('#sheet-close')?.addEventListener('click', () => $('#sheet-dialog')?.close());
// Clicking the backdrop closes it, the way a dialog should.
$('#sheet-dialog')?.addEventListener('click', (e) => {
  if (e.target === $('#sheet-dialog')) $('#sheet-dialog').close();
});

$('#ss-toggle')?.addEventListener('click', () => {
  if (recall('hideScoresheet') === '1') forget('hideScoresheet'); else remember('hideScoresheet', '1');
  if (state.snapshot) renderScoresheet(state.snapshot);
});

// ---- MASSINGER pick/ban board (read-only mirror) ----
// The moderator drives the pick/ban from the MODAQ page; every client in the
// room watches the same server-authoritative board here. The countdown runs on
// synced server time so both teams see the same clock.
let msTimer = null;

// Picks a team has left of one kind (Infinity on a board saved before limits).
function msLeft(m, team, type) {
  const limit = m.limits?.[type];
  if (!Number.isFinite(limit)) return Infinity;
  return Math.max(0, limit - m.actions.filter((a) => a.team === team && a.type === type).length);
}

// The big countdown: number, a draining bar, amber under 10s, red and pulsing
// under 5s. The team on the clock also hears the last five seconds.
let msLastTick = null;
function renderMassingerClock(m, ourPick) {
  const box = $('#ms-clock');
  if (m.status !== 'active' || !m.deadline) { box.classList.add('hidden'); return; }
  // During the same-team pause the deadline is a little further off than the
  // turn's time; the clock holds at full until the pause ends.
  const full = m.timerSec > 0 ? m.timerSec * 1000 : Infinity;
  const ms = Math.min(full, Math.max(0, m.deadline - clock.now()));
  const left = Math.ceil(ms / 1000);
  box.classList.remove('hidden');
  box.querySelector('.ms-clock-num').textContent = left > 0 ? String(left) : 'TIME’S UP';
  const frac = m.timerSec > 0 ? Math.min(1, ms / (m.timerSec * 1000)) : 0;
  box.querySelector('.ms-clock-bar span').style.width = `${(frac * 100).toFixed(1)}%`;
  box.classList.toggle('warn', left <= 10 && left > 5);
  box.classList.toggle('urgent', left <= 5 && left > 0);
  box.classList.toggle('expired', left === 0);
  const tick = `${m.deadline}:${left}`;
  if (ourPick && left > 0 && left <= 5 && msLastTick !== tick) {
    msLastTick = tick;
    playMassingerTick(left);
  }
}

// A pick lands: the "last pick" bar (in the page, above the board) flashes,
// with a sound, for everyone watching. The row it hit animates too; render()
// rebuilds the rows, so the row's animation is resumed from how long ago the
// pick was (a negative delay).
let msSeen = null;                 // { round, n } actions already announced
let msFlash = null;                // { label, type, at }
let msFlashOff = null;
let msFlashReplay = false;         // the bar's entrance should play (once)
const MS_FLASH_MS = 2400;

function announceMassingerPick(m, a) {
  msFlash = { label: a.label, type: a.type, at: Date.now() };
  msFlashReplay = true;
  clearTimeout(msFlashOff);
  msFlashOff = setTimeout(() => $('#ms-lastpick')?.classList.remove('fresh'), MS_FLASH_MS);
  playMassingerPick(a.type);
}

// The last pick, as a bar: what, which subcategory, which team (and how).
const MS_DONE_LASTPICK_MS = 5000;
let msLastPickOff = null;

// Small stroke icons for the pick/ban (static markup, no user text in them).
const MS_ICONS = {
  ban: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  protect: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>',
  bellOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 9.3-5"/><path d="M18 8c0 7 3 9 3 9H9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><path d="m2 2 20 20"/></svg>'
};
function msIcon(kind) {
  const t = document.createElement('template');
  t.innerHTML = MS_ICONS[kind];
  return t.content.firstChild;
}

function renderMassingerLastPick(m) {
  const box = $('#ms-lastpick');
  const a = m.actions[m.actions.length - 1];
  // Random bans are drawn all at once: the status line lists every one.
  if (!a || m.control === 'random') { box.classList.add('hidden'); return; }
  // Once the pick/ban is over, the last pick shows for a few seconds and then
  // goes: during the game it's just in the way (the board below has it all).
  clearTimeout(msLastPickOff);
  if (m.status === 'done') {
    const left = (a.at || 0) + MS_DONE_LASTPICK_MS - clock.now();
    if (left <= 0) { box.classList.add('hidden'); return; }
    msLastPickOff = setTimeout(() => box.classList.add('hidden'), left);
  }
  const ban = a.type === 'ban';
  const how = a.by === 'timeout' ? ' · timed out, random pick' : a.by === 'random' ? ' · random pick'
    : a.by && a.by !== 'moderator' ? ` · ${a.by}` : ' · by the moderator';
  box.replaceChildren(
    el('span', { className: 'ms-lastpick-pre', textContent: 'Last:' }),
    msIcon(ban ? 'ban' : 'protect'),
    el('strong', {}, m.teams[a.team] ?? ''),
    el('span', {}, ban ? 'banned' : 'protected'),
    el('strong', { className: 'ms-lastpick-label', textContent: a.label }),
    el('span', { className: 'ms-lastpick-by', textContent: how }));
  box.classList.remove('hidden', 'ban', 'protect');
  box.classList.add(ban ? 'ban' : 'protect');
  if (msFlashReplay) {
    msFlashReplay = false;
    box.classList.remove('fresh');
    void box.offsetWidth;            // restart the entrance animation
    box.classList.add('fresh');
  }
}

// Each team, slim: name, who's here, picks left; the team picking stands out.
function renderMassingerTeams(s, m) {
  const box = $('#ms-counts');
  const active = m.status === 'active';
  box.classList.toggle('hidden', !active);
  if (!active) return;
  const limited = Number.isFinite(m.limits?.ban) || Number.isFinite(m.limits?.protect);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  box.replaceChildren(...[0, 1].map((t) => {
    const on = t === m.turn;
    const members = (s.members || []).filter((x) => x.role === 'player' && x.connected && sameTeam(x.effectiveTeam, m.teams[t]));
    const card = el('div', { className: 'ms-teamcard' + (on ? ' on' : '') + (sameTeam(myTeam(s), m.teams[t]) ? ' mine' : '') });
    const main = el('div', { className: 'ms-teamcard-main' });
    main.append(el('div', { className: 'ms-teamcard-name', textContent: m.teams[t], title: m.teams[t] }));
    const who = el('div', { className: 'ms-teamcard-who' });
    if (members.length) {
      members.forEach((x, i) => {
        if (i) who.append(', ');
        who.append(`${x.rosterPlayer || x.name}${x.id === state.me?.id ? ' (you)' : ''}`);
        if (x.isCaptain) who.append(el('span', { className: 'ms-cap', textContent: ' ★' }));
      });
    } else who.append('No players here');
    if (on) who.append(' · ', el('b', {}, 'picking now'));
    main.append(who);
    card.append(main);
    if (limited) {
      card.append(el('div', { className: 'ms-teamcard-left' },
        el('b', {}, plural(msLeft(m, t, 'ban'), 'ban')), el('span', { className: 'ms-sep' }), el('b', {}, plural(msLeft(m, t, 'protect'), 'protect')), ' left'));
    }
    return card;
  }));
}

// The order of picks (a fixed schedule): what each step was, which is now.
function renderMassingerOrder(m) {
  const box = $('#ms-order');
  const body = box.parentElement;
  const show = Array.isArray(m.schedule) && m.status === 'active';
  box.classList.toggle('hidden', !show);
  body.classList.toggle('with-order', show);
  if (!show) return;
  const n = m.actions.length;
  box.querySelector('summary').textContent = `Order (${n} of ${m.schedule.length})`;
  // Wide screens show it beside the board, always open.
  if (window.matchMedia('(min-width: 900px)').matches) box.open = true;
  box.querySelector('ol').replaceChildren(...m.schedule.map((step, i) => {
    const li = el('li', { className: i < n ? 'done' : i === n ? 'now' : '' });
    li.append(el('span', { className: 'n', textContent: String(i + 1) }));
    const what = el('span', {}, el('b', {}, m.teams[step.team] ?? ''), ` ${step.type}${i === m.schedule.length - 1 ? ' (last)' : ''}`);
    if (i < n && m.actions[i]?.label) what.append(el('br'), m.actions[i].label);
    if (i === n) what.append(el('br'), el('span', { className: 'now-tag', textContent: 'now' }));
    li.append(what);
    return li;
  }));
}

// Phones pick in two steps: a tap selects a tile, the strip at the bottom makes
// the pick. Wider screens pick on the click.
let msChosen = null;                // { type, label, step }
const msTwoStep = () => window.matchMedia('(max-width: 600px)').matches;

function pickTile(type, label, step) {
  if (!msTwoStep()) { sendMassingerPick(type, label, step); return; }
  msChosen = { type, label, step };
  if (state.snapshot) renderMassinger(state.snapshot);
}

function renderMassingerConfirm(m, mine) {
  const box = $('#ms-confirm');
  if (msChosen && (!mine || msChosen.step !== m.actions.length || m.status !== 'active')) msChosen = null;
  box.classList.toggle('hidden', !msChosen);
  if (!msChosen) return;
  const ban = msChosen.type === 'ban';
  box.querySelector('.ms-confirm-q').replaceChildren(`${ban ? 'Ban' : 'Protect'} `, el('b', {}, msChosen.label), '?');
  const go = $('#ms-confirm-go');
  go.textContent = ban ? 'Ban it' : 'Protect it';
  go.className = ban ? 'ban' : 'protect';
}
$('#ms-confirm-cancel')?.addEventListener('click', () => {
  msChosen = null;
  if (state.snapshot) renderMassinger(state.snapshot);
});
$('#ms-confirm-go')?.addEventListener('click', () => {
  const c = msChosen;
  if (!c) return;
  msChosen = null;
  $('#ms-confirm').classList.add('hidden');
  sendMassingerPick(c.type, c.label, c.step);
});

// The room's header bar is sticky; the pick/ban bar pins just under it.
function measureRoomBar() {
  const bar = document.querySelector('header.bar, .bar');
  if (bar) document.documentElement.style.setProperty('--room-bar-h', `${bar.offsetHeight}px`);
}
measureRoomBar();
window.addEventListener('resize', measureRoomBar);

function noteMassingerActions(m) {
  const n = m.actions.length;
  if (!msSeen || msSeen.round !== m.round) {
    msSeen = { round: m.round, n };    // first sight of this board: no fanfare for old picks
    return;
  }
  if (n > msSeen.n) announceMassingerPick(m, m.actions[n - 1]);
  msSeen.n = n;
}


// ---- Typed answers ----
// Everyone behind the buzzer commits an answer before the player with the floor
// gives theirs. The last couple of seconds are append-only: you can finish the
// word you're typing, but you can't take an answer back once you might have
// heard something. The server enforces that (see answers.js) — this only makes
// the box behave the way the rule already does, so it doesn't feel broken.
let answerTick = null;
let answerSent = '';
let answerCommitted = '';   // the last text the server accepted
let answerWindowKey = '';   // the window the box on screen is set up for
let answerSpokenAt = 0;     // when this player last sent their answer (the floor's Enter)
let answerSentText = '';    // and what it said, so Enter twice doesn't send it twice

// Focus the box the moment a window opens. It is open for a few seconds, so a
// player who has to find it and click it has already lost some of them. The one
// thing worth protecting is a caret that is somewhere on purpose — a half-typed
// chat line — so a focused text field is left alone; a button is not.
function focusAnswer(box) {
  const at = document.activeElement;
  const busy = at && at !== box && (at.isContentEditable
    || at.tagName === 'TEXTAREA'
    || (at.tagName === 'INPUT' && !at.readOnly && !at.disabled && at.value !== ''));
  if (busy) return;
  try { box.focus({ preventScroll: true }); } catch { box.focus(); }
}

function renderAnswers(s) {
  const view = $('#answer-view');
  const a = s.answers;
  const inQueue = (s.queue || []).some((q) => q.playerId === state.me?.id);
  // Whose box this is. "Players type their answer" is about the player with the
  // FLOOR; the queue behind them only commits an answer when the room also asks
  // for that (lockedAnswers). Showing them a box — and a clock — in a room that
  // never asked was how a free-withdraw room ended up telling people their free
  // window had run out, when withdrawing there is free and always was.
  const iAmActive = a?.activePlayerId === state.me?.id;
  const forMe = iAmActive
    ? !!(s.settings?.typedAnswers || s.settings?.lockedAnswers)
    : !!s.settings?.lockedAnswers;
  if (!a || !a.open || !inQueue || !forMe || state.role !== 'player') {
    view.classList.add('hidden');
    if (answerTick) { clearInterval(answerTick); answerTick = null; }
    renderSpoken(a);
    return;
  }
  view.classList.remove('hidden');
  const box = $('#answer-box');
  const active = a.activePlayerId === state.me?.id;
  view.classList.toggle('answer-mine', active);

  // A new window is a clean box: emptied, typable again, focused. Without this
  // the box from the last question was still sitting there, disabled, with the
  // last answer in it.
  const key = `${s.cycleNo}:${a.closesAt}`;
  if (key !== answerWindowKey) {
    answerWindowKey = key;
    answerSent = '';
    answerCommitted = '';
    box.value = '';
    box.disabled = false;
    box.classList.remove('append-only');
    $('#answer-note').textContent = '';
    answerSpokenAt = 0;
    answerSentText = '';
    focusAnswer(box);
  }

  $('#answer-hint').textContent = active
    ? 'Your buzz. Type your answer and press Enter.'
    : 'Commit an answer before the buzzed player gives theirs. Only the moderator sees it.';

  // The player with the FLOOR has no clock. They are the one being asked the
  // question, and the moderator gives them as long as they give them: a box
  // that shuts itself mid-answer, or sends one they hadn't finished, is the
  // app overruling the person running the room.
  if (active) {
    if (answerTick) { clearInterval(answerTick); answerTick = null; }
    $('#answer-clock').textContent = '';
    box.disabled = false;
    box.classList.remove('append-only');
    if (!answerSpokenAt) {
      $('#answer-note').textContent = 'Press Enter to give it.';
    }
    renderSpoken(a);
    return;
  }

  // Everyone else: the countdown is a PROMISE, not a shutter. While it runs,
  // withdrawing costs nothing; after it you can still type and still withdraw,
  // just not for free — the moderator will often give the floor longer, and
  // your answer is still worth having.
  // What the clock is promising depends on the room. Where a buzz can be taken
  // back, it is the window in which that costs nothing. Where it can't, there
  // is no withdrawal to talk about: it is simply how long there is to commit.
  const freeWithdrawals = !!s.settings?.allowWithdraw;
  if (!answerTick) {
    answerTick = setInterval(() => {
      const now = Date.now();
      const left = Math.max(0, a.closesAt - now);
      const appendOnly = now > a.deadline;
      $('#answer-clock').textContent = left > 0
        ? `${(left / 1000).toFixed(1)}s${freeWithdrawals ? ' free' : ''}`
        : (freeWithdrawals ? 'no longer free' : 'time is up');
      box.classList.toggle('append-only', appendOnly);
      $('#answer-note').textContent = left > 0
        ? (appendOnly
          ? 'Finish your word. You can add, not delete.'
          : freeWithdrawals
            ? 'Withdrawing is free until this runs out.'
            : 'Commit an answer before this runs out.')
        : (freeWithdrawals
          ? 'Withdrawing may cost you now. You can still add to your answer.'
          : 'You can still add to your answer.');
      if (left <= 0) {
        clearInterval(answerTick);
        answerTick = null;
      }
    }, 100);
  }
  renderSpoken(a);
}

function renderSpoken(a) {
  const box = $('#answer-spoken');
  const said = a?.spoken || [];
  box.classList.toggle('hidden', !said.length);
  if (said.length) {
    box.replaceChildren(
      el('span', { className: 'answer-said-label', textContent: said.length === 1 ? 'Given: ' : 'Given so far: ' }),
      el('span', { textContent: said.join(' · ') }));
  }
}

// How many people have committed, updated on its own small event rather than a
// whole state broadcast — this changes on every keystroke in the room.
socket.on('answers_committed', ({ cycleNo, committed }) => {
  const s = state.snapshot;
  if (!s?.answers || s.cycleNo !== cycleNo) return;
  s.answers.committed = committed;
  renderAnswers(s);
});

// Send on every keystroke: an answer is committed as it is typed, not when a
// button is pressed, so nothing depends on remembering to submit before the
// clock runs out.
// Enter gives the answer. Only the player with the floor has one to give —
// everyone else's is committed as they type it, and stays private.
$('#answer-box').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const a = state.snapshot?.answers;
  if (!a || a.activePlayerId !== state.me?.id) return;
  const text = $('#answer-box').value.trim();
  if (!text) return;
  // Enter twice on the same answer is one answer. The server says the same
  // thing (answers.speak), but a page that sends it anyway leaves the player
  // watching for a change that can't come, so it is answered here too.
  if (text === answerSentText && Date.now() - answerSpokenAt < 1500) {
    $('#answer-note').textContent = 'Already sent. Change it to give another.';
    return;
  }
  socket.emit('answer_spoken', { text }, (res) => {
    if (res?.error) {
      $('#answer-note').textContent = SPOKEN_ERRORS[res.error] || 'Could not send that: ' + res.error;
      return;
    }
    answerSpokenAt = Date.now();
    answerSentText = text;
    $('#answer-note').textContent = res.already
      ? 'Already sent. Change it to give another.'
      : 'Sent. You can change it until the moderator rules.';
  });
});

const SPOKEN_ERRORS = {
  too_fast: 'Wait a moment before sending another.',
  too_many: "That's the most answers you can give on this question."
};

// Typing goes to the server at most every 100ms, always ending on what is in
// the box. The server drops keystrokes that come faster than that.
const TYPE_EVERY_MS = 100;
let typeTimer = null;
let typeLastAt = 0;
$('#answer-box').addEventListener('input', () => {
  if (typeTimer) return;   // a send is already queued; it takes the latest text
  const wait = Math.max(0, typeLastAt + TYPE_EVERY_MS - Date.now());
  typeTimer = setTimeout(() => { typeTimer = null; typeLastAt = Date.now(); sendTyped(); }, wait);
});

function sendTyped() {
  const box = $('#answer-box');
  // Mirror the server's append-only rule locally so a rejected keystroke never
  // looks like the box eating your typing.
  if (box.classList.contains('append-only') && !box.value.startsWith(answerCommitted)) {
    box.value = answerCommitted;
    return;
  }
  const text = box.value;
  if (text === answerSent) return;
  answerSent = text;
  socket.emit('answer_type', { text }, (res) => {
    if (res?.ok) { answerCommitted = res.text; return; }
    if (res?.error === 'slow_down') {
      // Not taken: send what's in the box again shortly.
      answerSent = null;
      setTimeout(sendTyped, 500);
      return;
    }
    if (res?.error === 'no_deleting') {
      // The server kept what it had; put it back rather than leaving the box
      // showing something that was never committed.
      answerCommitted = res.text ?? answerCommitted;
      box.value = answerCommitted;
      $('#answer-note').textContent = "Too late to delete. You can only add.";
    }
  });
}



// ---- Discord shootout ----
// Everyone plays for themselves, so the score is a leaderboard rather than a
// match score, and it runs across every packet of the session: what is on the
// board is what has been banked from finished packets plus whatever the game in
// progress has so far (see server/shootout.js).
// In the rationed mode, a player who has used their free withdrawal says so on
// every list they're on, so nobody has to remember who withdrew when.
function wdLeft(s, playerId) {
  return playerId ? Number(s.withdrawWait?.[playerId]) || 0 : 0;
}
function wdBadge(s, playerId) {
  const left = wdLeft(s, playerId);
  if (!left) return '';
  return el('span', {
    className: 'sb-wd',
    textContent: `WD in ${left}`,
    title: `Free withdraw used. Free again in ${left} question${left === 1 ? '' : 's'}.`
  });
}

function renderShootout(s) {
  const view = $('#shootout-view');
  const board = s.shootout;
  if (!board) { view.classList.add('hidden'); return; }
  view.classList.remove('hidden');
  // Which packet the room is on, not an accounting note. "1 packet banked" was
  // telling players about the bookkeeping behind the total when what they want
  // to know is where the evening has got to — and the split on each row
  // already says which part of a score came from earlier packets.
  const session = board.session;
  const at = session?.currentIndex ?? -1;
  const packet = at >= 0 ? session?.packets?.[at] : undefined;
  $('#shootout-meta').textContent = packet
    ? (session.packets.length > 1
      ? `packet ${at + 1} of ${session.packets.length} · ${packet.name}`
      : packet.name)
    : '';

  // Nothing banked yet means every point on the board came from this packet,
  // and a column of "0 + n" would say so fifteen times over.
  const showSplit = (board.packets ?? 0) > 0;

  // The board IS the room's players (everyone in it is on the board from the
  // moment they join — see shootout.board), so for a player it is the players
  // list as well: who's here, who has dropped, and the score, in one list
  // rather than the same names twice. Staff keep their own list below, for
  // removing people and the rest.
  const players = (s.members || []).filter((m) => m.role === 'player');
  const boardKey = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 40).toLowerCase();
  const byName = new Map(players.map((m) => [boardKey(m.displayName || m.name), m]));
  const meMember = players.find((m) => m.id === state.me?.id);
  const myKey = boardKey(meMember?.displayName || meMember?.name || state.me?.name);
  const offline = players.filter((p) => !p.connected).length;
  $('#shootout-title').textContent = isStaffRole(state.role)
    ? 'Leaderboard'
    : `Players (${players.length})${offline ? ` · ${offline} offline` : ''}`;

  const ol = $('#shootout-board');
  ol.replaceChildren();
  // Ranked, with ties sharing a place: "1, 2, 2, 4".
  let place = 0;
  board.rows.forEach((row, i) => {
    if (i === 0 || row.total !== board.rows[i - 1].total) place = i + 1;
    row.place = place;
  });
  for (const row of board.rows) {
    const me = boardKey(row.name) === myKey;
    const member = byName.get(boardKey(row.name));
    // Greyed, never moved: a connection that flickers shouldn't reshuffle
    // the board.
    const gone = !member || !member.connected;
    ol.append(el('li', {
      className: 'sb-row' + (me ? ' sb-me' : '') + (gone ? ' sb-gone' : ''),
      title: !member ? 'Left the room' : !member.connected ? 'Offline' : ''
    },
      // A place only once you've scored: a room tied on nothing is a column
      // of "1." that says nothing.
      el('span', { className: 'sb-rank', textContent: row.total !== 0 ? `${row.place}.` : '' }),
      el('span', { className: 'sb-name', textContent: me ? `${row.name} (you)` : row.name }),
      wdBadge(s, member?.id),
      // The banked half is shown separately so nobody has to wonder whether the
      // number moved because of this packet or an earlier one. Shown on EVERY
      // scoring row once the evening has banked a packet, including the ones
      // whose points are all from this one: with it there only for players who
      // had scored earlier, two people on 10 looked like different kinds of 10.
      el('span', {
        className: 'sb-split',
        textContent: showSplit && (row.banked || row.current) ? `${row.banked} + ${row.current}` : ''
      }),
      el('span', { className: 'sb-total', textContent: String(row.total) })));
  }
  if (!board.rows.length) ol.append(el('li', { className: 'empty' }, 'Nobody has scored yet.'));
  $('#shootout-controls').classList.toggle('hidden', !isStaffRole(state.role));
}

// What the host set up (see server/shootout.js): the name of what's being
// played, their notes, which packet and question the reader is on, and how a
// withdrawn buzz is handled — the one rule players need before they buzz.
const WITHDRAW_RULE = {
  free: 'Withdrawing a buzz is free.',
  none: 'No withdrawing: a buzz stands once it’s in.',
  typed: 'Type your answer while you wait. Withdrawing is free unless you committed a different answer.',
  rationed: 'One free withdraw, then a few questions without.'
};
// The strip above the buzzer gets the rule in a few words; the full sentence is
// its tooltip. It is a standing rule, not news — it doesn't get three lines at
// the top of the screen every cycle.
const WITHDRAW_SHORT = {
  free: 'Withdrawing is free',
  none: 'No withdrawing',
  typed: 'Type your answer while you wait',
  rationed: 'One free withdraw, then a wait'
};

function renderSession(s) {
  const view = $('#session-view');
  const session = s.shootout?.session;
  // A festivus room playing an audio or visual packet: it's played somewhere
  // else, and the moderator marks the points.
  const fv = s.festivus?.now;
  if (fv && fv.kind !== 'text') {
    view.classList.remove('hidden');
    $('#session-name').textContent = fv.round;
    $('#session-progress').textContent = `${fv.kind === 'visual' ? 'Visual' : 'Audio'} packet`
      + (fv.question && fv.questions ? ` · question ${fv.question} of ${fv.questions}` : fv.questions ? ` · ${fv.questions} questions` : '');
    $('#session-rule').textContent = 'Played outside Klaxon. Buzz here; the moderator marks your points.';
    $('#session-notes').classList.add('hidden');
    return;
  }
  if (!session) { view.classList.add('hidden'); return; }
  view.classList.remove('hidden');
  $('#session-name').textContent = session.name;
  const notes = $('#session-notes');
  notes.textContent = session.notes || '';
  notes.classList.toggle('hidden', !session.notes);

  const bits = [];
  const n = session.packets.length;
  if (session.currentIndex >= 0) {
    bits.push(n > 1 ? `Packet ${session.currentIndex + 1} of ${n}` : 'Packet 1');
    // The scoresheet knows where the reader is; it's built for players, so it
    // never runs ahead of what the room has heard.
    const sheet = s.scoresheet;
    if (sheet?.current) bits.push(`question ${sheet.current} of ${sheet.total || session.packets[session.currentIndex]?.tossups || '?'}`);
  } else {
    bits.push(n === 1 ? '1 packet' : `${n} packets`);
    bits.push('starting soon');
  }
  $('#session-progress').textContent = bits.join(' · ');
  const rule = $('#session-rule');
  const wait = Number(session.withdrawCooldown) || 0;
  // A player's own status sits beside the rule, all the time -- not only on
  // the Withdraw button, which shows only while they're queued.
  const mine = state.role === 'player' ? wdLeft(s, state.me?.id) : 0;
  rule.textContent = session.withdraw === 'rationed' && wait
    ? `One free withdraw every ${wait} questions` +
      (state.role === 'player'
        ? (mine ? ` · yours is used: free again in ${mine}` : ' · yours is ready')
        : '')
    : WITHDRAW_SHORT[session.withdraw] || '';
  rule.classList.toggle('wd-used', mine > 0);
  rule.title = WITHDRAW_RULE[session.withdraw] || '';
  $('#leave-game').classList.toggle('hidden', state.role !== 'player');
}

// A short notice at the bottom of the screen, for errors from actions that
// have no message spot of their own (leaving, resetting, a refused chat line).
let sayTimer = null;
function say(text, ok = true) {
  let box = $('#say-toast');
  if (!box) {
    box = el('div', { id: 'say-toast', className: 'say-toast', role: 'status' });
    document.body.append(box);
  }
  box.textContent = text;
  box.classList.toggle('bad', !ok);
  box.classList.add('show');
  clearTimeout(sayTimer);
  sayTimer = setTimeout(() => box.classList.remove('show'), 4500);
}

// Spectators can switch to playing whenever they like: back to the join gate
// with their name filled in. Joining there makes the same member a player.
function renderSpectator(s) {
  $('#spectator-banner').classList.toggle('hidden', state.role !== 'spectator' || !!s.ended);
  const pending = state.role === 'pending' && !s.ended;
  $('#pending-banner').classList.toggle('hidden', !pending);
  if (pending) {
    const me = (s.members || []).find((m) => m.id === state.me?.id);
    $('#pending-pick').textContent = me?.sameAs ? 'Use another name' : "I'm on the roster";
    $('#pending-text').textContent = me?.sameAs
      ? `Waiting for you to confirm on your other device, or for the moderator. Then you can buzz here as ${me.sameAs.name}.` :
      `Asked the moderator to add ${me?.name || state.me?.name || 'you'}${me?.team ? ` to ${me.team}` : ''}. You can buzz once they do.`;
  }
}
// Another device says it's this player: only they (or the moderator) let it in.
function renderSameAs(s) {
  const box = $('#same-banner');
  const asking = state.role === 'player' && !s.ended
    ? (s.members || []).filter((m) => m.sameAs && m.sameAs.id === state.me?.id) : [];
  const key = asking.map((m) => m.id).join(',');
  box.classList.toggle('hidden', !asking.length);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.replaceChildren(...asking.slice(0, 1).flatMap((m) => {
    const answer = (yes) => () => socket.emit('same_person', { playerId: m.id, yes });
    const yes = el('button', { type: 'button', className: 'tiny ghost' }, "Yes, it's me");
    const no = el('button', { type: 'button', className: 'tiny' }, 'No');
    yes.onclick = answer(true);
    no.onclick = answer(false);
    return [el('span', {}, `Another device wants to join as you (${m.sameAs.name}). Is it yours?`), yes, no];
  }));
}
// Waiting on the moderator, but they are on the roster after all.
$('#pending-pick').addEventListener('click', () => {
  forget('joined:' + code); forget('role:' + code);
  state.role = null;
  $('#stage').classList.add('hidden');
  document.body.classList.remove('has-chat', 'has-sheet');
  showGate('player');
  $('#gate-msg').textContent = '';
});
// The moderator added them: they are that roster player from now on, here
// and in every room of the tournament.
socket.on('join_approved', (p) => {
  if (!p?.player) return;
  remember('name', p.player); if (p.team) remember('team', p.team);
  // (No roster to be on: a second device of someone in an ordinary room.)
  const pick = p.team && p.roster !== false ? { rosterTeam: p.team, rosterPlayer: p.player } : undefined;
  if (pick) rememberRosterPick(pick);
  doJoin('player', p.player, p.team || undefined, pick);
  say(`You're in, as ${p.player}${p.team ? ` (${p.team})` : ''}.`);
});
$('#spectator-join').addEventListener('click', () => {
  forget('joined:' + code); forget('role:' + code);
  state.role = null;   // a reconnect now waits for the gate instead of rejoining as a spectator
  $('#stage').classList.add('hidden');
  document.body.classList.remove('has-chat', 'has-sheet');
  showGate('player');
  $('#gate-msg').textContent = '';
});

// --- a tossup's note to players -------------------------------------------------
// "Description acceptable.", kept up while the tossup is read. The server sends
// it only once the moderator has shown it, and takes it away with the tossup.
function renderPlayerNote(s) {
  const show = (el, text, labelText) => {
    if (!el || el.dataset.note === text) return;
    el.dataset.note = text;
    const label = Object.assign(document.createElement('span'), { className: 'player-note-label', textContent: labelText + ' ' });
    el.replaceChildren(...(text ? [label, document.createTextNode(text)] : []));
  };
  // What the tossup asks for ("This poet"), on the same terms as the note.
  show($('#player-identifier'), s.playerIdentifier?.text || '', 'Asks for');
  show($('#player-note'), s.playerNote?.text || '', 'Note');
  renderPipNote();
}
// The popped-out buzzer has one line to spare: the note takes the room code's.
function renderPipNote() {
  const line = pipWin?.document?.getElementById('pip-code');
  if (!line) return;
  const text = [state.snapshot?.playerIdentifier?.text, state.snapshot?.playerNote?.text].filter(Boolean).join(' · ');
  line.className = text ? 'pip-note' : 'pip-code';
  line.textContent = text || `Room ${code}`;
  line.title = text;
}

// --- a player's errata ---------------------------------------------------------
// When the tournament lets players flag errata: one tap flags the question
// being read, and the write-up waits for the round to end, in the moderator's
// errata dialog (MODAQ's ErrataDialog, rebuilt here). Flags are kept in this
// browser until they are written up and sent; what is sent is kept with the
// tournament, under the player's name (see player_errata on the server).
const ERRATA_KEY = 'errata:' + code;
let errata = {};               // round -> [{ n, type, text, sent }]
try { errata = JSON.parse(recall(ERRATA_KEY) || '{}') || {}; } catch { errata = {}; }
let errataOpen = null;         // the entry in the dialog: { round, n, type }
const errataAsked = new Set(); // rounds whose write-up has been offered
let errataWasFinished = null;
const saveErrataLocal = () => {
  for (const r of Object.keys(errata)) if (!errata[r].length) delete errata[r];
  remember(ERRATA_KEY, JSON.stringify(errata));
};
const errataName = (e) => `${e.type === 'bonus' ? 'Bonus' : 'Tossup'} ${e.n}`;
const errataUnsent = () => Object.values(errata).flat().filter((e) => !e.sent).length;
const errataFind = (round, n, type) => (errata[round] || []).find((e) => e.n === n && e.type === type);

function renderErrata(s) {
  const info = s.errata;
  const me = (s.members || []).find((m) => m.id === state.me?.id);
  const on = !!info && state.role === 'player' && !!me && !me.waiting;
  const line = $('#errata-line');
  if (!line) return;
  const total = Object.values(errata).flat().length;
  line.classList.toggle('hidden', !on && total === 0);
  const flag = $('#errata-flag');
  const can = on && !!info.round && info.q > 0 && !info.finished;
  flag.classList.toggle('hidden', !can);
  if (can) {
    const type = info.bonus ? 'bonus' : 'tossup';
    const has = !!errataFind(info.round, info.q, type);
    flag.textContent = has ? `${errataName({ n: info.q, type })} flagged` : `Flag ${errataName({ n: info.q, type }).toLowerCase()}`;
    flag.setAttribute('aria-pressed', String(has));
    flag.title = has ? 'Unflag' : 'Write it up when the round ends';
  }
  const open = $('#errata-open');
  open.classList.toggle('hidden', total === 0);
  const unsent = errataUnsent();
  open.textContent = unsent ? `Errata (${unsent} to send)` : 'Errata';
  // The round just ended: the flags want writing up.
  if (on && info.finished && errataWasFinished !== true && !errataAsked.has(info.round)
      && (errata[info.round] || []).some((e) => !e.sent)) {
    errataAsked.add(info.round);
    openErrata(info.round);
  }
  if (on) errataWasFinished = info.finished;
}

$('#errata-flag')?.addEventListener('click', () => {
  const info = state.snapshot?.errata;
  if (!info?.round || !info.q) return;
  const type = info.bonus ? 'bonus' : 'tossup';
  const list = (errata[info.round] ||= []);
  const at = list.findIndex((e) => e.n === info.q && e.type === type);
  if (at < 0) list.push({ n: info.q, type, text: '', sent: false });
  else if (!list[at].text) list.splice(at, 1);
  else return openErrata(info.round, list[at]);
  saveErrataLocal();
  renderErrata(state.snapshot);
});
$('#errata-open')?.addEventListener('click', () => openErrata());

// The dialog, on one entry: the first not yet sent (of `round`, when given).
function openErrata(round, entry) {
  const rounds = round ? [round] : Object.keys(errata);
  let pick = entry ? { round, e: entry } : null;
  for (const r of rounds) {
    if (pick) break;
    const e = (errata[r] || []).find((x) => !x.sent);
    if (e) pick = { round: r, e };
  }
  if (!pick) {
    const r = rounds.find((x) => errata[x]?.length);
    if (!r) return;
    pick = { round: r, e: errata[r][0] };
  }
  errataOpen = { round: pick.round, n: pick.e.n, type: pick.e.type };
  const dialog = $('#errata-dialog');
  $('#errata-title').textContent = `Errata for ${errataName(pick.e)}`;
  $('#errata-text').value = pick.e.text || '';
  $('#errata-msg').textContent = '';
  $('#errata-remove').classList.toggle('hidden', !pick.e.sent);
  // The answer line, once the room has finished the question (the server decides).
  const answer = $('#errata-answer');
  answer.classList.add('hidden');
  const want = errataOpen;
  socket.emit('errata_answer', { round: want.round, questionNumber: want.n, questionType: want.type }, (res) => {
    if (errataOpen !== want || !res?.answer) return;
    answer.textContent = `ANSWER: ${res.answer}`;
    answer.classList.remove('hidden');
  });
  const others = (errata[pick.round] || []).filter((e) => e !== pick.e);
  $('#errata-others').classList.toggle('hidden', others.length === 0);
  const ul = $('#errata-list');
  ul.innerHTML = '';
  for (const e of others) {
    const go = el('button', { type: 'button' });
    go.append(el('strong', {}, errataName(e)), e.text ? `: ${e.text}` : ': not written yet');
    go.onclick = () => openErrata(pick.round, e);
    const del = el('button', { type: 'button', className: 'tiny ghost', title: `Remove the erratum for ${errataName(e)}`, ariaLabel: `Remove the erratum for ${errataName(e)}` }, '×');
    del.onclick = () => { removeErratum(pick.round, e); openErrata(pick.round, errataFind(pick.round, want.n, want.type)); };
    const li = el('li', {});
    li.append(go, del);
    ul.append(li);
  }
  if (!dialog.open) { if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', ''); }
  $('#errata-text').focus();
}

// Everything written for a round, sent as one: the server keeps this player's
// errata for the round as the latest set.
function sendErrata(round, done) {
  const list = errata[round] || [];
  const entries = list.filter((e) => e.text).map((e) => ({ questionNumber: e.n, questionType: e.type, text: e.text }));
  socket.emit('player_errata', { round, entries }, (res) => {
    // Two saves in quick succession: the second goes a moment later.
    if (res?.error === 'slow_down') return setTimeout(() => sendErrata(round, done), 600);
    if (res?.ok) for (const e of list) if (e.text) e.sent = true;
    saveErrataLocal();
    if (state.snapshot) renderErrata(state.snapshot);
    done?.(!!res?.ok);
  });
}
function removeErratum(round, e) {
  const list = errata[round] || [];
  const at = list.indexOf(e);
  if (at < 0) return;
  list.splice(at, 1);
  saveErrataLocal();
  if (e.sent) sendErrata(round);
  else if (state.snapshot) renderErrata(state.snapshot);
}
$('#errata-save')?.addEventListener('click', () => {
  const open = errataOpen;
  const e = open && errataFind(open.round, open.n, open.type);
  if (!e) return $('#errata-dialog').close();
  const text = $('#errata-text').value.trim();
  // Blank text removes the erratum, as in MODAQ.
  if (!text) { removeErratum(open.round, e); return nextErratum(open.round); }
  e.text = text;
  e.sent = false;
  saveErrataLocal();
  $('#errata-msg').textContent = '';
  sendErrata(open.round, (ok) => {
    if (!ok) { $('#errata-msg').textContent = 'Not sent. Try again.'; return; }
    nextErratum(open.round);
  });
});
function nextErratum(round) {
  const e = (errata[round] || []).find((x) => !x.sent);
  if (e) openErrata(round, e);
  else { $('#errata-dialog').close(); say('Errata sent.'); }
}
$('#errata-remove')?.addEventListener('click', () => {
  const open = errataOpen;
  const e = open && errataFind(open.round, open.n, open.type);
  if (e) removeErratum(open.round, e);
  $('#errata-dialog').close();
});
$('#errata-cancel')?.addEventListener('click', () => $('#errata-dialog').close());
// Flags not written up and sent are only in this browser.
window.addEventListener('beforeunload', (ev) => {
  if (!errataUnsent()) return;
  ev.preventDefault();
  ev.returnValue = '';
});

$('#leave-game')?.addEventListener('click', () => {
  const unsent = errataUnsent();
  if (unsent && !confirm(`${unsent} errata not sent. Leave anyway?`)) return;
  if (!unsent && !confirm('Leave the game? Your score is kept.')) return;
  socket.emit('leave_game', {}, (res) => {
    if (res?.error) say('Could not leave: ' + res.error, false);
  });
});

$('#shootout-reset')?.addEventListener('click', () => {
  if (!confirm('Reset the leaderboard? Every banked score goes to zero.')) return;
  socket.emit('reader_action', { action: 'shootout_reset' }, (res) => {
    if (res?.error) say('Could not reset: ' + res.error, false);
  });
});

// ---- Chat ----
// Deliberately nothing to do with the game: not an answer, not a protest, not
// gated on anything. In a room where everyone is on their own, the talking is
// why people are there — and without somewhere to put it, it ends up in the
// answer box.
let chatSeen = '';

function renderChat(s) {
  const view = $('#chat-view');
  // The room's own setting (older servers: a shootout always had one).
  const on = s.chatOn ?? !!s.shootout;
  view.classList.toggle('hidden', !on);
  // Beside the buzzer, not under it: a player watching the chat should not
  // have to scroll away from the thing they are about to press.
  document.body.classList.toggle('has-chat', on && !document.body.classList.contains('compact'));
  syncRail();
  if (!on) return;
  const log = $('#chat-log');
  const messages = s.chat || [];
  const key = messages.length ? messages[messages.length - 1].id : '';
  if (key === chatSeen) return;
  chatSeen = key;
  // Only follow the bottom if you were already at it — otherwise reading back
  // through the log would be yanked away by every new message.
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.replaceChildren();
  let lastName = null;
  let lastDay = null;
  for (const m of messages) {
    // A reading can run past midnight, so the log says when the day changed.
    const day = new Date(m.at).toDateString();
    if (day !== lastDay) {
      log.append(el('li', { className: 'chat-day' }, el('span', { textContent: chatDayLabel(m.at) })));
    }
    // Discord's grouping: consecutive lines from the same person don't repeat
    // the name, which is most of what makes a chat log readable. A new day
    // starts a fresh run, so its first line is named.
    const grouped = !m.system && m.name === lastName && day === lastDay;
    log.append(chatLine(m, grouped));
    // A room event breaks the run: the next line from the same person is
    // named again rather than looking like part of the announcement.
    lastName = m.system ? null : m.name;
    lastDay = day;
  }
  if (atBottom) log.scrollTop = log.scrollHeight;
}

function chatLine(m, grouped) {
  // What the room heard, rather than what somebody typed. Drawn as an event —
  // labelled, set apart, never folded into a run of chat — because it is the
  // one line in the log that is part of the game.
  // The room read on. A rule with the question number on it, like the day
  // dividers around it — it marks where the log is, it isn't a message.
  if (m.system === 'cycle') {
    return el('li', { className: 'chat-day chat-cycle', title: chatFullTime(m.at) },
      el('span', { textContent: m.text }));
  }

  if (m.system === 'answer') {
    // Flash the one that has just arrived, once. Anything older is drawn plain,
    // so a redraw (someone typing, a buzz landing) doesn't set the whole log
    // flashing again.
    const fresh = Date.now() - m.at < 2000;
    const li = el('li', {
      className: 'chat-line chat-event chat-answer' + (fresh ? ' chat-event-new' : ''),
      title: chatFullTime(m.at)
    });
    li.append(
      el('span', { className: 'chat-event-label', textContent: 'Answer' }),
      el('span', { className: 'chat-event-who', textContent: m.name }),
      el('span', { className: 'chat-event-text', textContent: m.text })
    );
    return li;
  }

  // A line that names YOU is the one you must not miss in a moving log.
  const mentionsMe = (m.mentions || []).some((x) => x.id === state.me?.id);
  const li = el('li', {
    className: 'chat-line' + (m.staff ? ' chat-staff' : '') + (grouped ? ' chat-cont' : '')
      + (mentionsMe ? ' chat-at-me' : ''),
    // Every line carries its own time, for the ones inside a group.
    title: chatFullTime(m.at)
  });
  if (!grouped) {
    li.append(el('span', { className: 'chat-who' },
      m.name,
      el('span', { className: 'chat-when', textContent: chatTime(m.at) })));
  }
  li.append(chatText(m));
  return li;
}

// The message text with each mention marked. Built from the mentions the
// SERVER resolved against the room, so a page can't decorate a name that was
// never addressed — and split on text rather than set as HTML, because a chat
// message is somebody else's typing.
function chatText(m) {
  const span = el('span', { className: 'chat-text' });
  const names = (m.mentions || []).map((x) => x.name).sort((a, b) => b.length - a.length);
  if (!names.length) { span.textContent = m.text; return span; }
  const pattern = new RegExp('@(' + names.map(escapeForRegex).join('|') + ')(?![\\w-])', 'gi');
  let at = 0;
  for (const hit of m.text.matchAll(pattern)) {
    if (hit.index > at) span.append(m.text.slice(at, hit.index));
    const mine = (m.mentions || []).some((x) => x.id === state.me?.id
      && x.name.toLowerCase() === hit[1].toLowerCase());
    span.append(el('span', { className: 'chat-at' + (mine ? ' chat-at-you' : ''), textContent: hit[0] }));
    at = hit.index + hit[0].length;
  }
  span.append(m.text.slice(at));
  return span;
}

const escapeForRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const chatTime = (at) => {
  try {
    return ' ' + new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch { return ''; }
};

// The whole date and time, for the tooltip on a line inside a group.
const chatFullTime = (at) => {
  try {
    return new Date(at).toLocaleString([], {
      weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
    });
  } catch { return ''; }
};

const chatDayLabel = (at) => {
  const day = new Date(at).toDateString();
  const now = new Date();
  if (day === now.toDateString()) return 'Today';
  if (day === new Date(now.getTime() - 86400000).toDateString()) return 'Yesterday';
  try {
    return new Date(at).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
  } catch { return day; }
};

// Typing "buzz" IS buzzing. Someone following the chat has their hands in the
// wrong place when a question ends, and the fix people reach for on their own
// is to type the word — so it does what they meant. Pressed here rather than
// sent to the server as a message, so the buzz is timed from the keystroke
// like any other press, and the word never lands in the log.
const BUZZ_WORD = /^buzz[!.]*$/i;

function sendChat() {
  clearTimeout(typingStopTimer);
  sendTyping(false);
  const box = $('#chat-box');
  const text = box.value.trim();
  if (!text) return;

  // Only when it would actually buzz: a player, with a live buzzer. Any other
  // time "buzz" is just a word somebody typed, and it goes to the chat.
  if (BUZZ_WORD.test(text) && state.role === 'player' && !buzzer.disabled) {
    box.value = '';
    autosizeChat();
    $('#chat-mentions').classList.add('hidden');
    mentionMatches = [];
    buzzerAction();
    return;
  }
  box.value = '';
  autosizeChat();
  $('#chat-mentions').classList.add('hidden');
  mentionMatches = [];
  socket.emit('chat_say', { text }, (res) => {
    // A message the server refused goes back in the box rather than vanishing.
    if (res?.error) { box.value = text; autosizeChat(); say(CHAT_ERRORS[res.error] || res.error, false); }
  });
}

const CHAT_ERRORS = {
  too_fast: 'One at a time.',
  empty: 'Nothing to say?',
  disabled: 'This room has no chat.',
  buzzing: 'Not while you’re buzzed in.'
};

// Typing @ offers the people in the room. Names get typed wrong and people
// join with names you would not guess the spelling of, so a mention that has
// to be typed exactly is a mention that mostly misses.
let mentionMatches = [];
let mentionAt = -1;

function chatPeople() {
  const s = state.snapshot;
  const members = s?.members || [];
  const people = members
    .filter((m) => m.id !== state.me?.id)
    .map((m) => ({ id: m.id, name: m.displayName || m.name }))
    .filter((m) => m.name);
  // "@moderator" reaches the staff, whatever names they joined under (the
  // server resolves it — see store.chatSay). Offered first, when there is one.
  const staffHere = members.some((m) => (m.role === 'reader' || m.role === 'co-reader') && m.id !== state.me?.id);
  return staffHere ? [{ id: 'moderator', name: 'moderator' }, ...people] : people;
}

// What is being typed after the nearest unfinished "@", if the caret is in one.
function mentionQuery(box) {
  const upto = box.value.slice(0, box.selectionStart ?? box.value.length);
  const at = upto.lastIndexOf('@');
  if (at < 0) return null;
  // An @ only starts a mention at the start or after a space, so an email
  // address doesn't open the picker.
  if (at > 0 && !/\s/.test(upto[at - 1])) return null;
  const typed = upto.slice(at + 1);
  // A name can hold a space, but two words in is long enough to stop guessing.
  if (/\s\s/.test(typed) || typed.length > 30) return null;
  return { at, typed };
}

function renderMentionPicker() {
  const box = $('#chat-box');
  const list = $('#chat-mentions');
  const q = mentionQuery(box);
  if (!q) { list.classList.add('hidden'); mentionMatches = []; return; }
  const needle = q.typed.toLowerCase();
  mentionMatches = chatPeople()
    .filter((p) => p.name.toLowerCase().startsWith(needle))
    .slice(0, 6);
  mentionAt = q.at;
  if (!mentionMatches.length) { list.classList.add('hidden'); return; }
  list.classList.remove('hidden');
  list.replaceChildren(...mentionMatches.map((p, i) => {
    const li = el('li', { className: 'chat-mention' + (i === 0 ? ' on' : ''), textContent: p.name });
    li.onmousedown = (e) => { e.preventDefault(); insertMention(p); };
    return li;
  }));
}

function insertMention(person) {
  const box = $('#chat-box');
  const caret = box.selectionStart ?? box.value.length;
  const before = box.value.slice(0, mentionAt);
  const after = box.value.slice(caret);
  box.value = `${before}@${person.name} ${after}`;
  const pos = before.length + person.name.length + 2;
  box.setSelectionRange(pos, pos);
  $('#chat-mentions').classList.add('hidden');
  mentionMatches = [];
  box.focus();
}

// The box is as tall as what is in it, up to a point — past that it scrolls,
// because a chat box that eats the log it sits under is worse than one you
// scroll. Back to one line the moment it is empty again.
const CHAT_BOX_MAX_PX = 140;
function autosizeChat() {
  const box = $('#chat-box');
  if (!box) return;
  box.style.height = 'auto';
  box.style.height = `${Math.min(box.scrollHeight, CHAT_BOX_MAX_PX)}px`;
  box.style.overflowY = box.scrollHeight > CHAT_BOX_MAX_PX ? 'auto' : 'hidden';
}
// Phones: the chat can take the screen for a while, and give it back. Kept for
// next time, because someone who wants the chat big wants it big all evening.
function setChatBig(on) {
  document.body.classList.toggle('chat-big', on);
  const btn = $('#chat-expand');
  if (btn) btn.textContent = on ? 'Shrink' : 'Expand';
  if (on) remember('chatBig', '1'); else forget('chatBig');
}
setChatBig(recall('chatBig') === '1');
$('#chat-expand')?.addEventListener('click', () => {
  setChatBig(!document.body.classList.contains('chat-big'));
  // Keep the newest line in view across the resize.
  const log = $('#chat-log');
  if (log) log.scrollTop = log.scrollHeight;
});

$('#chat-box')?.addEventListener('input', autosizeChat);
$('#chat-box')?.addEventListener('input', renderMentionPicker);
$('#chat-box')?.addEventListener('blur', () => $('#chat-mentions').classList.add('hidden'));

// ---- who is typing ----
// Presence, not content: the room is told that you are typing, never what. A
// heartbeat while you keep going, one "stopped" when you stop or send, and a
// timeout so a page that closes mid-sentence doesn't leave its name up.
const TYPING_BEAT_MS = 2500;     // how often a typist re-announces
const TYPING_GONE_MS = 6000;     // how long a name stands without one
const typists = new Map();       // playerId -> { name, at }
let typingSentAt = 0;
let typingStopTimer = null;

function sendTyping(on) {
  if (!state.snapshot?.shootout) return;
  const now = Date.now();
  if (on && now - typingSentAt < TYPING_BEAT_MS) return;
  typingSentAt = on ? now : 0;
  socket.emit('chat_typing', { typing: on });
}

function renderTypists() {
  const line = $('#chat-typing');
  if (!line) return;
  const now = Date.now();
  for (const [id, who] of typists) {
    if (now - who.at > TYPING_GONE_MS) typists.delete(id);
  }
  const names = [...typists.values()].map((w) => w.name);
  // Discord's wording, and its restraint: past two names it stops listing.
  line.textContent = names.length === 0 ? ''
    : names.length === 1 ? `${names[0]} is typing…`
      : names.length === 2 ? `${names[0]} and ${names[1]} are typing…`
        : 'Several people are typing…';
}

socket.on('chat_typing', ({ playerId, name, typing }) => {
  if (!playerId || playerId === state.me?.id) return;
  if (typing) typists.set(playerId, { name, at: Date.now() });
  else typists.delete(playerId);
  renderTypists();
});
// Names time out on their own, so a dropped connection doesn't leave one up.
setInterval(renderTypists, 1500);

$('#chat-box')?.addEventListener('input', () => {
  const box = $('#chat-box');
  if (box.value.trim() === '') { sendTyping(false); clearTimeout(typingStopTimer); return; }
  sendTyping(true);
  clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(() => sendTyping(false), TYPING_GONE_MS - 1500);
});

$('#chat-send')?.addEventListener('click', sendChat);
$('#chat-box')?.addEventListener('keydown', (e) => {
  const list = $('#chat-mentions');
  const picking = mentionMatches.length && !list.classList.contains('hidden');
  if (picking && (e.key === 'Tab' || e.key === 'Enter')) {
    // Enter completes the name rather than sending a half-typed mention.
    e.preventDefault();
    const chosen = list.querySelector('.chat-mention.on');
    const i = [...list.children].indexOf(chosen);
    insertMention(mentionMatches[Math.max(0, i)]);
    return;
  }
  if (picking && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    const items = [...list.children];
    const i = items.findIndex((x) => x.classList.contains('on'));
    const next = (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
    items.forEach((x, j) => x.classList.toggle('on', j === next));
    return;
  }
  if (picking && e.key === 'Escape') { list.classList.add('hidden'); mentionMatches = []; return; }
  // Enter sends; shift-Enter is a new line, the way every chat client works.
  // Without the guard the newline would land AND the message would go.
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendChat();
  }
});

// Messages arrive on their own event so a chat line doesn't wait for the next
// state broadcast, and doesn't cause one.
socket.on('chat_message', (m) => {
  const s = state.snapshot;
  if (!s || !(s.chatOn ?? s.shootout)) return;
  s.chat = [...(s.chat || []).filter((x) => x.id !== m.id), m].slice(-120);
  chatSeen = '';
  renderChat(s);
});

// ---- Playtest feedback ----
// A playtest room is reading these questions to find out what is wrong with
// them, so the room is the instrument. The cost of that feedback is normally
// that somebody has to remember, after the round, which question it was and
// what bothered them — by which point "the second clue gives it away" has
// flattened into "that packet was rough". So it is taken in the moment, from
// the scoresheet row, in one tap.
//
// Only on a cycle the room has finished: the answer line arriving is what says
// so (the server releases both together), which is also why there is nothing
// to hold back here.
const PLAYTEST_TAGS = [
  { id: 'error', label: 'Question error' },
  { id: 'early', label: 'Clue too early' },
  { id: 'hard', label: 'Too hard' },
  { id: 'great', label: 'Great question' }
];

// This browser's own verdicts, by question. Kept here rather than read from the
// room state because nobody else's opinion is ever sent to a player: a
// playtester who can see that three people already said "too hard" is no longer
// an independent opinion, and independence is the whole value of the room.
// For one round: question 4 of the next one is another question.
let myFeedback = {};
let feedbackRound = null;
function feedbackFor(round) {
  if (round === feedbackRound) return;
  feedbackRound = round;
  myFeedback = {};
}

function sendFeedback(cycle, tags, text, onDone) {
  socket.emit('playtest_feedback', { cycle, tags, text }, (res) => {
    if (res?.ok) {
      feedbackFor(res.round ?? null);
      myFeedback = res.mine || myFeedback;
      onDone?.(null);
    } else {
      onDone?.(res?.error || 'failed');
    }
  });
}

// The feedback strip under a finished question: four taps and a note.
function feedbackRow(n) {
  const mine = myFeedback[n] || { tags: [], text: '' };
  const wrap = el('div', { className: 'ss-feedback' });
  const note = el('span', { className: 'ss-fb-note' });

  const chips = el('div', { className: 'ss-fb-tags' });
  for (const tag of PLAYTEST_TAGS) {
    const on = mine.tags.includes(tag.id);
    const chip = el('button', {
      className: 'ss-fb-chip' + (on ? ' on' : ''),
      textContent: tag.label,
      title: `Mark question ${n}: ${tag.label}`
    });
    chip.dataset.tag = tag.id;
    chip.onclick = () => {
      const current = (myFeedback[n]?.tags) || [];
      // A tap toggles; several can be true at once (a question can be both
      // too hard and a great question, and playtesters say so).
      const tags = current.includes(tag.id)
        ? current.filter((t) => t !== tag.id)
        : [...current, tag.id];
      note.textContent = 'Saving…';
      sendFeedback(n, tags, myFeedback[n]?.text || '', (err) => {
        note.textContent = err ? (PLAYTEST_ERRORS[err] || err) : 'Thanks.';
        paint();
      });
    };
    chips.append(chip);
  }
  wrap.append(chips);

  const more = el('button', { className: 'ss-fb-more', textContent: mine.text ? 'Edit note' : 'Add a note' });
  more.onclick = () => {
    const box = el('textarea', { className: 'ss-fb-text', rows: 2, maxLength: 1000,
      placeholder: 'What was wrong with it?' });
    box.value = myFeedback[n]?.text || '';
    const save = el('button', { className: 'ss-fb-chip', textContent: 'Save' });
    save.onclick = () => {
      note.textContent = 'Saving…';
      sendFeedback(n, myFeedback[n]?.tags || [], box.value, (err) => {
        note.textContent = err ? (PLAYTEST_ERRORS[err] || err) : 'Thanks.';
        paint();
      });
    };
    more.replaceWith(el('div', { className: 'ss-fb-write' }, box, save));
  };
  wrap.append(more, note);
  const written = el('div', { className: 'ss-fb-mine' });
  wrap.append(written);

  // Repaint this strip in place. Rebuilding the whole scoresheet would work
  // too, except that it replaces the very element the confirmation was just
  // written into — so the player would never see it.
  function paint() {
    const now = myFeedback[n] || { tags: [], text: '' };
    for (const chip of chips.children) {
      chip.classList.toggle('on', now.tags.includes(chip.dataset.tag));
    }
    written.textContent = now.text || '';
    more.textContent = now.text ? 'Edit note' : 'Add a note';
  }
  paint();
  return wrap;
}

const PLAYTEST_ERRORS = {
  not_finished: 'Wait until the room finishes that question.',
  disabled: 'This tournament is not a playtest.',
  no_question: 'No question to comment on.',
  too_many: 'This room has sent too much feedback.'
};

// ---- Protests ----
// A player raises a protest in one press (ACF H.2: at a pause, "quickly and
// unobtrusively" — the moderator notes it and play goes on). The arguments come
// later: once the moderator opens the protest (H.3), BOTH teams get a box,
// because a protest is argued in front of the room and a team that can't see
// what was said against it can't answer it.
//
// Nobody is asked which side they're on. The team that lodged it argues for;
// the team across the table argues against. That falls out of who you are, and
// the server settles it the same way (protests.sideFor) so a hand-rolled client
// can't file for the other side.
const PROTEST_REASONS = [
  { id: 'rejected', label: 'A correct answer was rejected' },
  { id: 'ambiguous', label: 'The question is ambiguous. Our answer is also correct' },
  { id: 'too-specific', label: 'The listed answer is too specific for the clues' },
  { id: 'no-answer', label: 'The question has no single correct answer' },
  { id: 'prompt', label: 'We should have been prompted' },
  { id: 'opponent', label: 'The other team scored with a wrong answer' },
  { id: 'other', label: 'Other' }
];

// "Protest", on the question. A protest that means "whatever we
// were on" is a different question by the time the moderator reads it, and a
// player looking at a row of the scoresheet is looking at the thing they
// actually want to argue about.
// Open pickers and their last message live OUTSIDE the row, because the
// scoresheet redraws whenever anything in the room changes — including the
// protest you just lodged — and a picker built into the row would vanish
// mid-sentence.
const protestOpen = new Set();     // row numbers whose picker is open
const protestNotes = new Map();    // row number -> what happened last time

// askPart: the game has bonuses and this question's bonus was read, so the
// player says which one they mean.
const protestParts = new Map();   // row number -> 'tossup' | 'bonus', kept across redraws
function protestRow(n, askPart) {
  const wrap = el('div', { className: 'ss-protest-start' });
  const note = el('span', { className: 'ss-fb-note', textContent: protestNotes.get(n) || '' });

  if (!protestOpen.has(n)) {
    const start = el('button', { className: 'ss-fb-chip', textContent: 'Protest' });
    start.onclick = () => {
      protestOpen.add(n);
      if (state.snapshot) renderScoresheet(state.snapshot);
    };
    wrap.append(start, note);
    return wrap;
  }

  const sel = el('select', { className: 'ss-protest-reason' });
  for (const r of PROTEST_REASONS) sel.append(el('option', { value: r.id, textContent: r.label }));
  // Tossup or bonus, as two buttons; nothing is picked until the player picks.
  let partBox = null;
  if (askPart) {
    partBox = el('div', { className: 'ss-protest-part', role: 'radiogroup', 'aria-label': 'Tossup or bonus' });
    for (const [id, label] of [['tossup', 'Tossup'], ['bonus', 'Bonus']]) {
      const b = el('button', { className: 'ss-fb-chip', textContent: label, type: 'button', role: 'radio' });
      const on = protestParts.get(n) === id;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.onclick = () => {
        protestParts.set(n, id);
        for (const x of partBox.children) {
          const pick = x === b;
          x.classList.toggle('on', pick);
          x.setAttribute('aria-checked', pick ? 'true' : 'false');
        }
        note.textContent = '';
      };
      partBox.append(b);
    }
  }
  const send = el('button', { className: 'ss-fb-chip', textContent: 'Tell the moderator' });
  send.onclick = () => {
    const part = askPart ? protestParts.get(n) : 'tossup';
    if (!part) { note.textContent = 'Pick tossup or bonus first.'; return; }
    note.textContent = 'Telling the moderator…';
    socket.emit('protest_lodge', { cycle: n, part, reason: sel.value }, (res) => {
      const said = res?.error
        ? (PROTEST_ERRORS[res.error] || res.error)
        : res.existed
          ? 'Your team already lodged that protest.'
          : 'Sent. The moderator will take it at the next break.';
      protestNotes.set(n, said);
      if (!res?.error) { protestOpen.delete(n); protestParts.delete(n); }
      note.textContent = said;
      if (state.snapshot) renderScoresheet(state.snapshot);
    });
  };
  const cancel = el('button', { className: 'ss-fb-chip', textContent: 'Never mind' });
  cancel.onclick = () => {
    protestOpen.delete(n);
    protestParts.delete(n);
    if (state.snapshot) renderScoresheet(state.snapshot);
  };
  if (partBox) wrap.append(partBox);
  wrap.append(el('div', { className: 'ss-protest-pick' }, sel, send, cancel), note);
  return wrap;
}

// Whether this row can be protested at all — the same test the server applies
// (store.protestableCycle): something has to have happened on the question.
function rowPlayed(row) {
  return (row?.buzzes?.length ?? 0) > 0 || !!row?.bonus || !!row?.thrownOut;
}

const PROTEST_ERRORS = {
  too_fast: 'Wait a few seconds before saving again.',
  too_many_edits: "You've changed your statement as many times as you can.",
  no_team: "You're not on a team. Ask the moderator to add you.",
  no_question: 'No question to protest yet.',
  not_started: 'Nothing has happened on that question yet.',
  cooldown: 'Wait a moment and try again.',
  too_many: 'This room has too many protests.',
  not_player: 'Only players can protest.',
  no_part: 'Pick tossup or bonus first.',
  not_open: 'The moderator hasn\'t opened that protest yet.',
  not_involved: 'Only the two teams playing can write here.',
  empty: 'Write something first.'
};

let protestDrafts = new Map();   // protest id -> what this browser has typed

function renderProtests(s) {
  const view = $('#protest-view');
  const list = s.protests || [];
  const mine = myTeam(s);
  // Only while a protest is in progress (lodged or taking statements), or the
  // moderator has shown the room a protested question. Lodging is done from
  // the scoresheet, so an empty panel has nothing to offer.
  const active = list.some((p) => p.status === 'lodged' || p.status === 'open' || p.questionShown);
  if (!active) { view.classList.add('hidden'); return; }
  view.classList.remove('hidden');
  $('#protest-where').textContent = '';
  $('#protest-count').textContent = list.length ? `(${list.length})` : '';

  const ul = $('#protest-list');
  ul.replaceChildren();
  for (const p of list) {
    // Which way this browser would argue, worked out the same way the server
    // does: for the protest your team lodged, against the other team's.
    const side = sameTeam(mine, p.byTeam) ? 'for'
      : (p.againstTeam && sameTeam(mine, p.againstTeam) ? 'against' : null);
    const li = el('li', { className: 'protest-item' });

    const head = el('div', { className: 'protest-head' },
      el('span', { className: 'protest-q', textContent: `${p.part === 'bonus' ? 'Bonus' : 'Question'} ${p.cycle}` }),
      el('span', { className: 'protest-by', textContent: `${p.byTeam}` }));
    if (p.reasonLabel) head.append(el('span', { className: 'protest-reason', textContent: p.reasonLabel }));
    head.append(el('span', { className: `protest-status st-${p.status}`, textContent: PROTEST_STATUS_WORD[p.status] || p.status }));
    li.append(head);

    // The question itself, once the moderator has filed the protest and chosen
    // to show it. Deliberate: a live question can't be unseen.
    if (p.questionShown && p.questionText) {
      li.append(el('div', { className: 'protest-question' }, p.questionText));
    }

    if (p.statements.length) {
      const sl = el('ul', { className: 'protest-says' });
      for (const st of p.statements) {
        sl.append(el('li', { className: `says-${st.side}` },
          el('span', { className: 'says-who', textContent: `${st.name} · ${st.side === 'for' ? 'for' : 'against'}` }),
          el('span', { className: 'says-text', textContent: st.text })));
      }
      li.append(sl);
    }

    // My box, when the moderator has opened this protest and I'm on one of the
    // two teams. The label says which way I'm arguing so nobody has to guess.
    if (side && p.status === 'open') {
      const box = el('textarea', {
        className: 'protest-box',
        rows: 3,
        placeholder: side === 'for'
          ? 'Why should this protest be upheld?'
          : 'Why should this protest be rejected?',
        maxLength: 1500
      });
      const existing = p.statements.find((st) => st.playerId === state.me?.id);
      box.value = protestDrafts.get(p.id) ?? existing?.text ?? '';
      box.oninput = () => protestDrafts.set(p.id, box.value);
      const send = el('button', { className: 'ghost tiny', textContent: existing ? 'Update' : 'Send' });
      const note = el('span', { className: 'hint' });
      send.onclick = () => {
        const text = box.value.trim();
        if (!text) { note.textContent = 'Write something first.'; return; }
        note.textContent = 'Sending…';
        socket.emit('protest_statement', { id: p.id, text }, (res) => {
          if (res?.error) { note.textContent = PROTEST_ERRORS[res.error] || res.error; return; }
          protestDrafts.delete(p.id);
          note.textContent = 'Sent to the moderator.';
        });
      };
      li.append(
        el('div', { className: 'protest-mine' },
          el('div', { className: 'protest-side' },
            side === 'for' ? 'Your team lodged this. Say why it should stand.'
              : 'This is against your team. Say why it should be rejected.'),
          box,
          el('div', { className: 'row' }, send, note)));
    }
    ul.append(li);
  }
}

const PROTEST_STATUS_WORD = {
  lodged: 'noted',
  open: 'open, write now',
  filed: 'filed'
};

// The team this browser counts as being on: the roster player the moderator
// (or auto-linking) tied us to wins over whatever we typed on the join gate.
function myTeam(s) {
  const me = (s.members || []).find((x) => x.id === state.me?.id);
  return me?.effectiveTeam || me?.rosterTeam || me?.assignedTeam || me?.team || '';
}

const sameTeam = (a, b) => {
  const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return norm(a) !== '' && norm(a) === norm(b);
};

// The board is open while picks are being made and folds away once it's done
// (it sits above the buzzer). Only on a change, so a player's own toggle sticks.
let msShownStatus = null;
// After the last pick, the board stays open this long before folding.
const MS_LINGER_MS = 5000;
let msFoldTimer = null;

// Before the board exists: the moderator is setting the teams. Say so plainly
// (a bare buzzer here reads as "the game has started"), and say which team
// this buzzer is on, since that decides who picks.
function renderMassingerLobby(s, lobby) {
  const view = $('#massinger-view');
  view.classList.remove('hidden');
  view.classList.add('lobby');
  // Every tournament game passes through this step; only MASSINGER has a
  // pick/ban after it.
  const pickban = lobby.pickban !== false;
  $('#ms-title').textContent = pickban ? 'MASSINGER pick/ban' : 'Next game';
  $('#ms-sound-btn').classList.toggle('hidden', !pickban);
  $('#ms-round').textContent = lobby.round ? `Round ${lobby.round}` : '';
  const status = $('#ms-status');
  status.className = 'ms-status soon';
  status.textContent = 'Starting soon. The moderator is setting the teams.';
  for (const id of ['#ms-clock', '#ms-counts', '#ms-turnbig', '#ms-next', '#ms-lastpick', '#ms-foot', '#ms-order', '#ms-confirm', '#ms-left']) $(id).classList.add('hidden');
  view.classList.remove('done');
  $('.ms-bar').classList.remove('mine');
  const about = pickban ? 'Teams take turns protecting or banning categories.' : '';
  const hint = $('#ms-hint');
  if (state.role !== 'player') {
    hint.textContent = about;
  } else {
    const team = myTeam(s);
    const me = (s.members || []).find((x) => x.id === state.me?.id);
    const vouched = !!me?.rosterPlayer || !!me?.assignedTeam;
    hint.textContent = !team
      ? `You're not on a team yet. Tell the moderator which team you're on.`
      : `You're on ${team}${vouched ? '' : ' (unconfirmed)'}` +
        `${pickban && me?.isCaptain ? ', and you make its picks' : ''}. ${about}`.trim();
  }
  $('#ms-board-wrap').classList.add('hidden');
  msShownStatus = 'lobby';
}

function renderMassinger(s) {
  const m = s.massinger;
  const view = $('#massinger-view');
  if (s.massingerLobby) {
    if (msTimer) { clearInterval(msTimer); msTimer = null; }
    renderMassingerLobby(s, s.massingerLobby);
    return;
  }
  view.classList.remove('lobby');
  if (!m) {
    view.classList.add('hidden');
    if (msTimer) { clearInterval(msTimer); msTimer = null; }
    msShownStatus = null;
    msSeen = null;
    return;
  }
  noteMassingerActions(m);
  view.classList.remove('hidden');
  $('#ms-title').textContent = 'MASSINGER pick/ban';
  $('#ms-sound-btn').classList.remove('hidden');
  $('#ms-board-wrap').classList.remove('hidden');
  if (msShownStatus !== m.status) {
    // Watched live to the last pick: leave the board open a few seconds so
    // everyone sees that pick land, then fold it away for the game.
    const justFinished = m.status === 'done' && msShownStatus === 'active';
    $('#ms-board-wrap').open = m.status !== 'done' || justFinished;
    if (justFinished) {
      clearTimeout(msFoldTimer);
      msFoldTimer = setTimeout(() => {
        if (state.snapshot?.massinger?.status === 'done') $('#ms-board-wrap').open = false;
      }, MS_LINGER_MS);
    }
    msShownStatus = m.status;
  }
  $('#ms-round').textContent = m.round ? `Round ${m.round}` : '';

  // My turn? Then the board becomes interactive for me: the team on the clock
  // makes its own protect/ban here, and the server re-checks that it's really
  // my turn before applying it.
  const me = (s.members || []).find((x) => x.id === state.me?.id);
  // Mirror the server's rules (massingerCanPick) so the buttons only appear
  // when a pick would actually be accepted: the room has to know which team
  // this buzzer is on, and the board's control mode decides who may pick.
  const vouched = !!me?.rosterPlayer || !!me?.assignedTeam;
  const myTurn = state.role === 'player' && m.status === 'active' && sameTeam(myTeam(s), m.teams[m.turn]);
  const captainMode = m.control === 'captain';
  const mine = myTurn && vouched && m.control !== 'moderator' && (!captainMode || me?.isCaptain === true);
  // Who picks for my team, when I'm not the one who does.
  const ourCaptain = (s.members || []).find((x) => x.isCaptain && sameTeam(x.effectiveTeam, myTeam(s)));

  const remaining = m.subcats.reduce((sum, sc) => sum + (sc.indexes.length - sc.banned), 0);
  view.classList.toggle('done', m.status === 'done');
  $('.ms-bar').classList.toggle('mine', mine);
  const leftBox = $('#ms-left');
  leftBox.classList.toggle('hidden', m.status !== 'active');
  leftBox.replaceChildren(el('b', {}, `${remaining} left`), ` · playing to ${m.target}`);
  const status = $('#ms-status');
  if (m.status === 'done' && m.control === 'random') {
    status.className = 'ms-status done';
    const banned = m.actions.filter((a) => a.type === 'ban').map((a) => a.label);
    status.textContent = `Random bans: ${banned.join(', ') || 'none'}. ${remaining} questions remain.`;
  } else if (m.status === 'done') {
    status.className = 'ms-status done';
    status.textContent = `Pick/ban done. ${remaining} questions remain.`;
  } else {
    // The turn row says whose pick it is; this line is only for the coin flip.
    status.className = 'ms-status';
    status.textContent = m.coinFlip && m.actions.length === 0 ? `${m.teams[0]} won the coin flip.` : '';
  }
  renderMassingerClock(m, myTurn);

  renderMassingerTeams(s, m);
  renderMassingerLastPick(m);
  // A fixed order (the board's schedule) says which kind is due; older boards
  // allow either while the team has some left.
  const due = Array.isArray(m.schedule) ? m.schedule[m.actions.length] : undefined;
  const canBan = due ? due.type === 'ban' : msLeft(m, m.turn, 'ban') > 0;
  const canProtect = due ? due.type === 'protect' : msLeft(m, m.turn, 'protect') > 0;
  const nextLine = $('#ms-next');
  const next = due && m.status === 'active'
    ? m.schedule.slice(m.actions.length + 1, m.actions.length + 3).map((x) => `${m.teams[x.team]} ${x.type}`).join(', then ')
    : null;
  nextLine.classList.toggle('hidden', next == null);
  if (next != null) nextLine.textContent = next ? `Next: ${next}` : 'Next: this is the last pick';
  $('#ms-foot').classList.toggle('hidden', $('#ms-lastpick').classList.contains('hidden') && next == null);
  renderMassingerOrder(m);

  // Whose turn and what they're doing, as big as the clock.
  const big = $('#ms-turnbig');
  big.classList.toggle('hidden', m.status !== 'active');
  if (m.status === 'active') {
    const kind = canBan && canProtect ? 'pick' : canBan ? 'ban' : 'protect';
    big.className = `ms-turnbig ${kind}${mine ? ' mine' : ''}`;
    const team = big.querySelector('.ms-turnbig-team');
    if (mine) team.replaceChildren('Your turn');
    else if (myTurn) team.replaceChildren(m.teams[m.turn], ' ', el('small', {}, '(your team)'));
    else team.replaceChildren(m.teams[m.turn]);
    big.querySelector('.ms-turnbig-kind').textContent = kind.toUpperCase();
  }

  // Just after this team's ban, its protect is held back for a moment (the
  // server refuses it too), so a teammate's late click can't land on it.
  const pauseLeft = m.status === 'active' && m.pauseUntil ? m.pauseUntil - clock.now() : 0;
  const paused = pauseLeft > 0;
  clearTimeout(msPauseOff);
  if (paused) msPauseOff = setTimeout(() => { if (state.snapshot) renderMassinger(state.snapshot); }, pauseLeft + 50);
  const hint = $('#ms-hint');
  if (m.status === 'done') {
    hint.textContent = '';
  } else if (mine && paused) {
    hint.textContent = `Your ${due?.type || 'pick'} opens in a moment.`;
  } else if (mine) {
    const what = due ? due.type
      : canBan && canProtect ? 'protect or ban' : canBan ? 'ban (no protects left)' : 'protect (no bans left)';
    const how = msTwoStep() ? `Tap a category to ${what} it` : `Click a category to ${what} it`;
    hint.textContent = m.timerSec > 0 ? `${how}. If time runs out, it's random.` : `${how}.`;
  } else if (m.control === 'moderator') {
    hint.textContent = 'The moderator makes the picks. Call yours out.';
  } else if (myTurn && !vouched) {
    hint.textContent = "Your team's pick. Ask the moderator to put you on your team.";
  } else if (myTurn && captainMode && !me?.isCaptain) {
    hint.textContent = ourCaptain
      ? `Your captain, ${ourCaptain.rosterPlayer || ourCaptain.name}, picks.`
      : "Your captain picks. Ask the moderator to name one.";
  } else if (state.role === 'player' && myTeam(s)) {
    hint.textContent = '';
  } else {
    hint.textContent = '';
  }

  renderMassingerConfirm(m, mine);
  const board = $('#ms-board');
  const seen = m.actions.length;
  // Who banned or protected each subcategory, for the tile.
  const byLabel = new Map();
  for (const a of m.actions) byLabel.set(`${a.type}:${a.label}`, m.teams[a.team] ?? '');
  const mark = (kind, text) => {
    const span = el('span', { className: 'ms-mark' });
    if (kind) span.append(msIcon(kind));
    span.append(el('span', { textContent: text }));
    return span;
  };
  board.replaceChildren(...m.subcats.map((sc) => {
    const left = sc.indexes.length - sc.banned;
    const gone = left === 0;
    const isProtected = sc.protectedBy != null;
    // A protect covers one question: with two, the other can still be banned.
    const banRoom = left - (isProtected ? 1 : 0);
    const banOk = banRoom > 0;
    const protectOk = !gone && !isProtected;
    const open = banOk || protectOk;
    const oneKind = canBan !== canProtect;
    const tap = mine && oneKind && (canBan ? banOk : protectOk);
    const li = el('li', { className: gone ? 'banned' : isProtected && !banOk ? 'protected' : isProtected || sc.banned > 0 ? 'part' : '' });
    if (tap) li.classList.add('tap');
    if (tap && msChosen?.label === sc.label) li.classList.add('chosen');
    const since = msFlash && msFlash.label === sc.label ? Date.now() - msFlash.at : Infinity;
    if (since < 1600) {
      li.classList.add(msFlash.type === 'ban' ? 'just-banned' : 'just-protected');
      li.style.animationDelay = `-${since}ms`;
    }
    const label = el('span', { className: 'ms-label', textContent: sc.label });
    const tag =
      gone ? mark('ban', byLabel.get(`ban:${sc.label}`) || 'banned') :
      isProtected ? mark('protect', (m.teams[sc.protectedBy] ?? '') +
        (sc.indexes.length > 1 ? (banOk ? ` · 1 of ${sc.indexes.length}` : sc.banned ? ' · 1 banned' : '') : '')) :
      sc.banned > 0 ? mark(null, `${sc.banned} of ${sc.indexes.length} banned`) :
      sc.indexes.length > 1 ? mark(null, `×${sc.indexes.length}`) : null;
    if (tap) {
      const kind = canBan ? 'ban' : 'protect';
      const btn = el('button', {
        type: 'button', className: `ms-tilebtn ${kind}`, disabled: paused,
        onclick: () => pickTile(kind, sc.label, seen)
      }, label);
      btn.setAttribute('aria-label', `${kind === 'ban' ? 'Ban' : 'Protect'} ${sc.label}`);
      if (tag) btn.append(tag);
      li.append(btn);
      return li;
    }
    li.append(label);
    if (tag) li.append(tag);
    // Older boards with no fixed order: either kind, so two buttons.
    if (mine && open && !oneKind) {
      const actions = el('span', { className: 'ms-pick' });
      if (canProtect && protectOk) actions.append(el('button', { className: 'tiny', textContent: 'Protect', disabled: paused,
        onclick: () => pickTile('protect', sc.label, seen) }));
      if (canBan && banOk) actions.append(el('button', { className: 'tiny', textContent: 'Ban', disabled: paused,
        onclick: () => pickTile('ban', sc.label, seen) }));
      li.append(actions);
    }
    return li;
  }));

  // Tick the countdown between state broadcasts (just the clock: rebuilding
  // the board every tick would restart its animations).
  if (m.status === 'active' && m.deadline && !msTimer) {
    msTimer = setInterval(() => {
      const s2 = state.snapshot;
      if (!s2?.massinger) return;
      renderMassingerClock(s2.massinger,
        state.role === 'player' && sameTeam(myTeam(s2), s2.massinger.teams[s2.massinger.turn]));
    }, 200);
  } else if ((m.status !== 'active' || !m.deadline) && msTimer) {
    clearInterval(msTimer); msTimer = null;
  }
}

const MASSINGER_PICK_ERRORS = {
  not_your_turn: "Not your team's pick.",
  not_linked: "Ask the moderator to put you on your team.",
  moderator_only: 'The moderator makes the picks.',
  random_bans: 'Bans are random. Nobody picks.',
  not_captain: "Your captain picks.",
  not_a_player: 'Only players can pick.',
  protected: 'That subcategory is protected.',
  exhausted: 'Nothing left to ban there.',
  no_bans_left: 'No bans left.',
  no_protects_left: 'No protects left.',
  ban_now: 'This pick is a ban.',
  protect_now: 'This pick is a protect.',
  stale: 'Already picked. Check the board.',
  wait: 'Your next pick opens in a moment.',
  not_active: 'The pick/ban is over.'
};

let msPauseOff = null;

function sendMassingerPick(type, label, step) {
  const hint = $('#ms-hint');
  hint.textContent = 'Sending\u2026';
  // One pick per click: the buttons stay off until the board comes back.
  document.querySelectorAll('#ms-board .ms-pick button, #ms-board .ms-tilebtn').forEach((b) => { b.disabled = true; });
  socket.emit('massinger_pick', { type, label, step }, (resp) => {
    if (!resp?.error) return;
    // Refused: redraw from the latest board (buttons back on), then say why.
    if (state.snapshot) renderMassinger(state.snapshot);
    hint.textContent = MASSINGER_PICK_ERRORS[resp.error] || `Couldn\u2019t pick: ${resp.error}`;
  });
}

// ---- roster (staff) ----
// A QBJ registration file tells us the real names behind the buzzers. Staff
// load one, pick the teams playing in this room, then attach a player to each
// buzzer in the list below — after which the server labels the buzz queue (and
// the MODAQ buzz panel, which reads the same state) with the roster name.
const ROSTER_ERRORS = {
  bad_json: "That file isn't valid JSON.",
  no_registrations: "Not a QBJ roster file.",
  no_teams: 'No teams with players in that file.',
  no_tournament_roster: "This tournament has no roster yet.",
  forbidden: 'Only the reader can load a roster.'
};

function rosterMsg(text, cls = '') {
  const msg = $('#roster-msg');
  msg.className = 'msg ' + cls;
  msg.textContent = text;
}

async function loadRoster(body) {
  rosterMsg('Loading…');
  try {
    const { roster } = await api('PUT', `/api/rooms/${code}/buzzer-roster`, {
      token: recall('staffToken:' + code) || undefined,
      sessionToken: localStorage.getItem('bz_sessionToken') || undefined,
      ...body
    });
    const teams = roster?.teamNames?.length || 0;
    rosterMsg(`Loaded ${teams} team${teams === 1 ? '' : 's'}.` +
      (roster?.teams?.length ? '' : ' Add the teams playing here.'), 'good');
  } catch (e) {
    rosterMsg(ROSTER_ERRORS[e.message] || `Could not load the roster: ${e.message}`, 'bad');
  }
}

const setRosterTeams = (teams) => socket.emit('reader_action', { action: 'set_roster_teams', teams });

function renderRoster(s) {
  if (!isStaffRole(state.role)) return;
  const roster = s.roster;
  const all = roster?.teamNames || [];
  const active = (roster?.teams || []).map((t) => t.name);

  $('#roster-count').textContent = roster
    ? `(${all.length} team${all.length === 1 ? '' : 's'}${roster.name ? ' · ' + roster.name : ''})`
    : '';
  $('#roster-clear').classList.toggle('hidden', !roster);
  // Pulling the central roster only means something inside a tournament.
  $('#roster-tournament').classList.toggle('hidden', !s.tournamentCode);
  $('#roster-teams').classList.toggle('hidden', !roster);
  if (!roster) return;

  const opts = $('#roster-team-options');
  opts.innerHTML = '';
  for (const name of all) if (!active.includes(name)) opts.append(el('option', { value: name }));

  const chips = $('#roster-team-chips');
  chips.innerHTML = '';
  if (!active.length) {
    chips.append(el('span', { className: 'hint' }, 'No teams yet.'));
  }
  for (const name of active) {
    const chip = el('span', { className: 'chip team-chip' }, name);
    const x = el('button', { className: 'chip-x', title: `Remove ${name}` }, '×');
    x.onclick = () => setRosterTeams(active.filter((n) => n !== name));
    chip.append(x);
    chips.append(chip);
  }
}

$('#roster-file').onchange = async (e) => {
  try {
    const qbj = await readFileText(e.target);
    if (qbj) await loadRoster({ qbj });
  } catch (err) {
    rosterMsg(err.message, 'bad');
  }
  e.target.value = ''; // let the same file be picked again after a fix
};
$('#roster-tournament').onclick = () => loadRoster({});
$('#roster-clear').onclick = () => {
  if (confirm('Clear the roster and every buzzer assignment?')) {
    socket.emit('reader_action', { action: 'clear_roster' });
    rosterMsg('');
  }
};

function addRosterTeam() {
  const input = $('#roster-team-add');
  const wanted = input.value.trim();
  if (!wanted) return;
  const s = state.snapshot;
  const all = s?.roster?.teamNames || [];
  const active = (s?.roster?.teams || []).map((t) => t.name);
  // Accept a case-insensitive typo of a real team name, not an invented one.
  const name = all.find((n) => n.toLowerCase() === wanted.toLowerCase());
  if (!name) return rosterMsg(`No team called “${wanted}” in this roster.`, 'bad');
  if (active.includes(name)) return rosterMsg(`${name} is already in this room.`, 'bad');
  input.value = '';
  rosterMsg('');
  setRosterTeams([...active, name]);
}
$('#roster-team-add-btn').onclick = addRosterTeam;
$('#roster-team-add').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); addRosterTeam(); }
});

// The per-buzzer picker: every player on a team playing in this room, grouped
// by team. Choosing a name that's already on another buzzer moves it here.
function seatPicker(p, s) {
  const teams = s.roster?.teams || [];
  const sel = el('select', { className: 'seat-pick', title: 'Who is on this buzzer' });
  sel.append(el('option', { value: '' }, '— who is this? —'));
  teams.forEach((t, ti) => {
    const group = el('optgroup', { label: t.name });
    t.players.forEach((name, pi) => group.append(el('option', { value: `${ti}:${pi}` }, name)));
    sel.append(group);
  });
  const ti = teams.findIndex((t) => t.name === p.rosterTeam);
  const pi = ti < 0 ? -1 : teams[ti].players.indexOf(p.rosterPlayer);
  sel.value = ti >= 0 && pi >= 0 ? `${ti}:${pi}` : '';
  sel.onchange = () => {
    // No value means "— who is this? —", i.e. take the name off this buzzer.
    const picked = sel.value ? sel.value.split(':').map(Number) : null;
    const team = picked ? teams[picked[0]] : null;
    socket.emit('reader_action', {
      action: 'assign_roster_player',
      playerId: p.id,
      team: team?.name ?? null,
      player: team?.players[picked[1]] ?? null
    });
    sel.blur(); // don't let the select swallow Space-to-reset
  };
  return sel;
}

// ---- players panel ----
// Everyone sees who's here and the head count; staff additionally get the
// disconnect alert, the join times and the remove buttons.
function renderPlayers(s) {
  const staff = isStaffRole(state.role);
  // A shootout's leaderboard already lists every player (see renderShootout).
  $('#players-panel').classList.toggle('hidden', !!s.shootout && !staff);
  const players = (s.members || []).filter((m) => m.role === 'player');
  const offline = players.filter((p) => !p.connected).length;
  // Alert sound on any player that flipped connected -> disconnected since the
  // last render. First render only seeds the baseline (no sound for players who
  // were already offline when the reader opened the room).
  const nowOffline = new Set(players.filter((p) => !p.connected).map((p) => p.id));
  if (state.offlineIds === null) {
    state.offlineIds = nowOffline;
  } else {
    if (staff && disconnectSoundOn()) {
      for (const id of nowOffline) if (!state.offlineIds.has(id)) { playDisconnect(); break; }
    }
    state.offlineIds = nowOffline;
  }
  $('#player-count').textContent = `(${players.length})`;
  // On a phone, an empty room leads with its invite link (styles.css).
  document.body.classList.toggle('no-players', isStaffRole(state.role) && players.length === 0);
  // A loud, separate badge so the reader can't miss that someone dropped.
  const alert = $('#offline-alert');
  if (staff && offline) {
    alert.textContent = `⚠ ${offline} disconnected`;
    alert.classList.remove('hidden');
  } else {
    alert.classList.add('hidden');
  }
  $('#remove-all').classList.toggle('hidden', !staff || players.length === 0);
  if (staff) {
    renderJoinRequests($('#join-requests'), s, (action, payload) =>
      new Promise((resolve) => socket.emit('reader_action', { action, ...payload }, resolve)));
  } else {
    $('#join-requests').classList.add('hidden');
  }
  const ul = $('#players-list');
  // Don't rebuild the list under an open seat picker — a buzz (or the "x min
  // ago" tick) would otherwise close the dropdown mid-choice. The next state
  // update redraws it once the reader has moved on.
  const active = document.activeElement;
  if (active?.classList.contains('seat-pick') && ul.contains(active)) return;
  ul.innerHTML = '';
  if (!players.length) { ul.append(el('li', { className: 'empty' }, 'No players yet')); return; }
  // Teammates together: the roster's teams in roster order, any other team
  // alphabetically, the unteamed last. A shootout's "teams" are just the
  // players' own names, so there it stays one list. Within a team (or the one
  // list) disconnected players come first, so they're what the reader sees.
  const teamOf = (p) => (s.shootout ? null : (p.rosterPlayer ? p.rosterTeam : p.team) || null);
  const rosterOrder = (s.roster?.teams || []).map((t) => t.name);
  const teamRank = (t) => {
    if (!t) return [2, ''];
    const i = rosterOrder.indexOf(t);
    return i >= 0 ? [0, i] : [1, t.toLowerCase()];
  };
  const sorted = [...players].sort((a, b) => {
    const [ga, ka] = teamRank(teamOf(a)), [gb, kb] = teamRank(teamOf(b));
    if (ga !== gb) return ga - gb;
    if (ka !== kb) return ka < kb ? -1 : 1;
    // Staff see who dropped first; players see who is here first.
    return staff ? Number(a.connected) - Number(b.connected) : Number(b.connected) - Number(a.connected);
  });
  for (const p of sorted) {
    // Loud for staff (they act on it), quiet for players (nothing to do).
    const li = el('li', { className: p.connected ? '' : staff ? 'gone' : 'away' });
    const col = el('span', { className: 'pcol' });
    const nameRow = el('span', { className: 'pname-wrap' });
    const mine = p.id === state.me?.id;
    // Once the reader has labelled this buzzer, the roster player IS the player.
    const shown = p.displayName || p.name;
    let under = p.rosterPlayer ? p.rosterTeam : p.team;
    // In a shootout a competitor's team IS their name, so showing both reads
    // as "ann · ann".
    if (under && under === shown) under = null;
    nameRow.append(el('span', { className: 'pname' },
      `${shown}${under ? ` · ${under}` : ''}${mine ? ' (you)' : ''}`));
    if (!p.connected) nameRow.append(el('span', { className: staff ? 'offline-badge' : 'tag-badge' }, staff ? 'OFFLINE' : 'offline'));
    col.append(nameRow);
    if (staff && p.joinedAt) {
      const j = el('span', { className: 'pjoined', title: new Date(p.joinedAt).toLocaleString() });
      // Keep the name they typed visible, so the reader can tell whose device
      // they just relabelled.
      const typed = p.rosterPlayer && p.name !== p.rosterPlayer ? ` · joined as ${p.name}` : '';
      j.textContent = `Joined ${clockTime(p.joinedAt)} · ${agoText(p.joinedAt)}${typed}`;
      col.append(j);
    }
    li.append(col);
    if (staff && (s.roster?.teams || []).length) li.append(seatPicker(p, s));
    if (staff) {
      const x = el('button', { className: 'tiny ghost' }, 'Remove');
      x.onclick = () => socket.emit('reader_action', { action: 'remove_player', playerId: p.id });
      li.append(x);
    }
    ul.append(li);
  }
}

// "Joined" helpers for the staff player list.
function clockTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
function agoText(ts) {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m ? `${h}h ${m}m ago` : `${h}h ago`;
}

// Keep the "x min ago" labels fresh even when no state update arrives.
setInterval(() => {
  if (state.snapshot && isStaffRole(state.role)) renderPlayers(state.snapshot);
}, 30000);
$('#remove-all').onclick = () => {
  if (confirm('Remove all players from this room?')) socket.emit('reader_action', { action: 'remove_all_players' });
};

// ---- buzzer (one big button, shared by all roles) ----
// Gray = "Ready to Buzz" (no one buzzed). Red = someone has buzzed.
// Players press it to buzz; staff press it (or Space) to reset.
const buzzer = $('#buzzer');

// A team game, where the first buzz is the only one that gets to answer: not a
// shootout, and not a room keeping a queue.
function teamGame(s) {
  return !s.settings?.shootout && !s.settings?.queueMode;
}
function memberTeam(s, playerId) {
  const m = (s.members || []).find((x) => x.id === playerId);
  return m?.rosterTeam || m?.team || '';
}
// This player's team has answered this tossup wrong (see store.teamLockedOut).
function myTeamLocked(s) {
  const team = String(memberTeam(s, state.me?.id) || '').replace(/\s+/g, ' ').trim().toLowerCase();
  return !!team && (s.lockedTeams || []).includes(team);
}

// MODAQ rooms: which tossup the room is on, above the buzzer. A team that has
// answered stays locked until the moderator moves on, and this says where the
// moderator is.
function renderCycle(s) {
  const box = $('#cycle-label');
  if (!box) return;
  const cur = Number(s.scoresheet?.current) || 0;
  const total = Number(s.scoresheet?.packetTotal) || 0;
  // Past regulation the game is in overtime: no "of", which would be wrong.
  box.textContent = !cur ? '' : total && cur > total ? `Tossup ${cur} · overtime`
    : `Tossup ${cur}${total ? ` of ${total}` : ''}`;
  box.classList.toggle('hidden', !cur);
}

function renderPhase(s) {
  renderCycle(s);
  const q = s.queue || [];
  const label = $('#phase-label');
  // Someone else's game: what the room's buzzer is doing isn't this player's business yet.
  if (state.role === 'player' && waitingMember(s)) {
    label.textContent = "Your game hasn't started"; label.className = 'phase ready';
    return;
  }
  // Said up here, not only under the buzzer: phones hide the line in the button.
  // A bonus is being read (MODAQ team games with bonuses): whose it is, and
  // that this isn't a moment to buzz.
  if (!q.length && s.bonusTeam) {
    const ours = state.role === 'player' && sameTeam(memberTeam(s, state.me?.id), s.bonusTeam);
    label.textContent = ours ? `Bonus for your team (${s.bonusTeam})` : `Bonus for ${s.bonusTeam}`;
    label.className = 'phase big bonus';
  } else if (!q.length && state.role === 'player' && myTeamLocked(s)) {
    label.textContent = 'Your team has answered this tossup'; label.className = 'phase locked';
  } else if (state.role === 'pending') { label.textContent = 'Waiting'; label.className = 'phase ready';
  } else if (!q.length) { label.textContent = 'Ready to Buzz'; label.className = 'phase ready'; }
  else if (teamGame(s)) {
    // A team game: one sentence, big, saying who is answering and for which
    // team. Players who buzzed a moment later saw their own name in the queue
    // and took it for being recognized; this line is the one to read.
    const mine = q[0].playerId === state.me?.id;
    const team = memberTeam(s, q[0].playerId);
    label.textContent = mine ? 'You buzzed in' : `${q[0].name}${team ? ` (${team})` : ''} buzzed in`;
    label.className = 'phase big ' + (mine ? 'mine' : 'buzzed');
  } else {
    // Your own buzz says so in words. Reading your own name off the screen and
    // working out whether that means you is the thing to avoid here.
    const mine = q[0].playerId === state.me?.id;
    label.textContent = (mine ? 'You buzzed in' : q[0].name)
      + (q.length > 1 ? ` · ${q.length - 1} more queued` : '');
    label.className = 'phase ' + (mine ? 'mine' : 'buzzed');
  }
}

// The keyboard hint lives *inside* the button (second line) rather than as a
// line of prose under it — same information, no extra vertical space. CSS hides
// it on touch devices, where there's no Space bar to press.
function setBuzzer(label, sub = '') {
  const el = $('#buzzer-label');
  el.textContent = label;
  el.classList.toggle('bz-long', label.length > 7);   // "#2 IN LINE" in a circle
  const subEl = $('#buzzer-sub');
  // The Space hint is the one line that depends on where the keyboard is
  // pointing; anything else is just a caption.
  const armed = sub === 'or press Space';
  subEl.dataset.armed = armed ? '1' : '0';
  subEl.textContent = armed && !document.hasFocus() ? 'click here to use Space' : sub;
}

const BUZZ_TONES = ['ready', 'buzzed', 'mine', 'queued', 'locked'];

function renderBuzzer(s) {
  const q = s.queue || [];
  const has = q.length > 0;
  // The state a player is in, in one word and one colour. "Someone has buzzed"
  // and "YOU have buzzed" were the same red circle saying BUZZED, which is the
  // one mistake this button must never let you make.
  let tone = 'ready';

  if (isStaffRole(state.role)) {
    buzzer.disabled = !has;
    tone = has ? 'buzzed' : 'ready';        // red = there's a buzz to judge and reset
    setBuzzer(has ? 'RESET' : 'READY', has ? 'or press Space' : '');
  } else if (state.role === 'player' && benchedSeat(s)) {
    // Not in MODAQ's lineup for this game (see "seats" in server/store.js):
    // the buzzer is off, and says which of the three reasons it is.
    const text = SEAT_TEXT[benchedSeat(s)];
    buzzer.disabled = true;
    tone = 'ready';
    setBuzzer(text[0], text[1]);
    $('#buzz-feedback').textContent = '';
  } else if (state.role === 'player' && waitingMember(s)) {
    // Here for the next game: the buzzer is off until a New Game brings this
    // player's team in (the server ignores a press anyway).
    const me = waitingMember(s);
    buzzer.disabled = true;
    tone = 'ready';   // greyed out: not theirs yet, and nothing for them to fix
    setBuzzer('NEXT GAME', `${me.nextTeam} isn't in this game yet`);
    $('#buzz-feedback').textContent = '';
  } else if (state.role === 'player') {
    const pos = q.findIndex((x) => x.playerId === state.me?.id);
    // Nothing reaches the server while the socket is down, so the buzzer says
    // so rather than taking a press that will never arrive.
    const teamDone = pos < 0 && myTeamLocked(s);
    const bonus = !has && !!s.bonusTeam;
    const canBuzz = state.connected !== false && s.phase === 'open' && pos < 0 && !teamDone && !bonus;
    // "Buzzed!" is written the moment the button is pressed and cleared when
    // the moderator resets the buzzer — but withdrawing takes you out of the
    // queue without any reset, so it sat there under a buzzer that was ready
    // again. Out of the queue means it no longer describes anything.
    //
    // The grace is for the moment between a press and the state that confirms
    // it. Nothing else is guaranteed to arrive once it passes, so the check
    // comes back on its own rather than waiting for a render that may never
    // happen.
    if (pos < 0) {
      const since = Date.now() - lastPressAt;
      if (since > PRESS_GRACE_MS) {
        $('#buzz-feedback').textContent = '';
      } else {
        clearTimeout(feedbackTimer);
        feedbackTimer = setTimeout(() => {
          if (state.snapshot) renderBuzzer(state.snapshot);
        }, PRESS_GRACE_MS - since + 50);
      }
    }
    buzzer.disabled = !canBuzz;
    const offline = state.connected === false;
    tone = offline ? 'locked' : pos === 0 ? 'mine' : pos > 0 ? 'queued' : has ? 'locked' : canBuzz ? 'ready' : 'locked';
    setBuzzer(
      offline ? 'OFFLINE' : pos === 0 ? "YOU'RE IN" : pos > 0 ? `#${pos + 1} IN LINE` : canBuzz ? 'BUZZ' : bonus ? 'BONUS' : 'LOCKED',
      offline ? 'reconnecting…'
        : pos === 0 ? ''
          : pos > 0 ? 'wait your turn'
            : canBuzz ? 'or press Space'
              : has ? `${q[0].name} buzzed`
                : bonus ? 'wait for the next tossup'
                : teamDone ? 'your team already answered' : 'not open');
  } else {
    buzzer.disabled = true;
    tone = has ? 'locked' : 'ready';
    setBuzzer(has ? 'BUZZED' : '—', has ? `${q[0].name} buzzed` : '');
  }
  BUZZ_TONES.forEach((t) => buzzer.classList.toggle(t, t === tone));
  // Someone else is in first: greyed out (see styles.css).
  // A bonus being read is the same: nothing to press.
  $('#buzz-area').classList.toggle('others-buzz',
    state.role === 'player' && ((has && q[0].playerId !== state.me?.id) || (!has && !!s.bonusTeam)));
  renderPip();
  renderPipButton();
}

// This player, if they are waiting for their own game (see store.waitingForNextGame).
function waitingMember(s) {
  const me = (s.members || []).find((m) => m.id === state.me?.id);
  return me?.waiting ? me : null;
}

// This player's seat, when it isn't in the game being read: 'joining' (the
// moderator's page is putting them in), 'out' (sat out) or 'unplaced' (no team).
function benchedSeat(s) {
  const me = (s.members || []).find((m) => m.id === state.me?.id);
  return me?.seat && me.seat !== 'playing' ? me.seat : null;
}
const SEAT_TEXT = {
  joining: ['JOINING', ''],
  out: ['SITTING OUT', 'Ask the moderator to put you in'],
  unplaced: ['NO TEAM', 'Ask the moderator for a team']
};

function buzzerAction() {
  if (buzzer.disabled) return;
  if (isStaffRole(state.role)) socket.emit('reader_action', { action: 'reset_buzzer' });
  else if (state.role === 'player') fireBuzz();
}
function fireBuzz() {
  $('#buzz-feedback').textContent = 'Buzzed!';
  lastPressAt = Date.now();
  navigator.vibrate?.(40);
  // Play the sound NOW, before the round trip: the press itself is certain.
  // Who WON the buzz stays unknown until the server resolves the window —
  // nothing here shows a name. The broadcast this press causes comes back in a
  // moment; `justPressed` is what stops it playing a second time.
  justPressed = true;
  clearTimeout(justPressedTimer);
  // A press that is refused (the buzzer was locked) causes no broadcast at
  // all, so the flag can't be left standing to eat somebody else's.
  justPressedTimer = setTimeout(() => { justPressed = false; }, 1500);
  playBuzz();
  socket.emit('buzz', { pressServerTime: clock.now() }); // best estimate of server-time press
  buzzer.disabled = true; // optimistic; the next state update confirms
  renderPip();
}

// One buzz sound per WAVE, not per question. In queue mode a question has
// several: the first press opens one, and each player buzzing in behind them
// opens the next. Every one of those is a buzz the room should hear — the
// reader above all, who has to stop reading again.
let lastPressAt = 0;            // when this page last pressed the buzzer
const PRESS_GRACE_MS = 1200;    // how long "Buzzed!" stands before the queue confirms it
let feedbackTimer = null;
let justPressed = false;        // our own press already made the noise
let justPressedTimer = null;
function soundWave(pending) {
  const key = `${pending?.cycleNo ?? state.snapshot?.cycleNo ?? -1}:${pending?.wave ?? 0}`;
  if (state.soundedWave === key) return;
  state.soundedWave = key;
  if (justPressed) {
    // This is the broadcast our own press caused; it has been heard already.
    justPressed = false;
    clearTimeout(justPressedTimer);
    return;
  }
  playBuzz();
}

buzzer.addEventListener('click', buzzerAction);
buzzer.addEventListener('touchstart', (e) => { e.preventDefault(); buzzerAction(); }, { passive: false });

// Whether Space will actually do anything: it only reaches this page while the
// window has focus, and with a call, a question doc and a chat client on screen
// it often doesn't. The buzzer says so rather than leaving you to find out by
// pressing it — see .buzzer.blurred and the sub-line below.
function setWindowFocus(focused) {
  document.body.classList.toggle('win-blur', !focused);
  // The keyboard hint is the thing that stops being true, so it's the thing
  // that changes.
  const sub = $('#buzzer-sub');
  if (sub && sub.dataset.armed === '1') {
    sub.textContent = focused ? 'or press Space' : 'click here to use Space';
  }
}
window.addEventListener('focus', () => setWindowFocus(true));
window.addEventListener('blur', () => setWindowFocus(false));
// A page that loads in a background tab starts unfocused.
setWindowFocus(document.hasFocus());

// Space: players buzz, staff reset. Never while genuinely typing in a field.
// Note: a readonly/disabled input (e.g. the invite-link boxes) can't be typed
// into, so it must NOT swallow Space — otherwise clicking an invite link would
// leave the reader unable to reset with the spacebar.
const isTyping = (n) => {
  if (!n) return false;
  if (n.isContentEditable) return true;
  const tag = n.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !(n.readOnly || n.disabled);
  return false;
};
document.addEventListener('keydown', (e) => {
  if ((e.code === 'Space' || e.key === ' ') && !e.repeat && !isTyping(document.activeElement)) {
    e.preventDefault();
    // Space is the universal buzz/reset key. Drop focus from any button first so
    // it can't be re-activated by the same keypress in browsers where
    // preventDefault doesn't suppress the focused-button click.
    if (document.activeElement instanceof HTMLButtonElement) document.activeElement.blur();
    buzzer.classList.add('pressed');
    buzzerAction();
  }
});
document.addEventListener('keyup', (e) => {
  if (e.code === 'Space' || e.key === ' ') buzzer.classList.remove('pressed');
});
// W takes your buzz back: the same as the Withdraw button, and only while that
// button is on offer (queued behind the floor, in a room that allows it). Never
// while typing -- a W in the chat or an answer is a letter.
document.addEventListener('keydown', (e) => {
  if (e.code !== 'KeyW' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  if (isTyping(document.activeElement)) return;
  const btn = $('#ctl-withdraw');
  if (btn.classList.contains('hidden') || btn.disabled) return;
  e.preventDefault();
  btn.click();
});

// ---- "the buzzer isn't clear" ----
// Players: a buzz that sits unjudged usually means the reader forgot to reset.
// After the buzzer has been stuck for STUCK_DELAY_MS they can ping the
// moderator, who gets a sound + a browser notification + a banner. The server
// re-checks the same gates, so this UI is convenience, not enforcement.
const STUCK_DELAY_MS = 10000;
let stuckTick = null;

function renderStuck(s) {
  const btn = $('#stuck-alert');
  if (stuckTick) { clearInterval(stuckTick); stuckTick = null; }
  const live = state.role === 'player'
    && s.settings?.playerAlerts !== false
    && (s.queue || []).length > 0
    && s.lastBuzzAt != null;
  btn.classList.toggle('hidden', !live);
  if (!live) return;

  const paint = () => {
    if (state.stuckSentFor === s.lastBuzzAt) {   // already pinged for this buzz
      btn.disabled = true;
      btn.textContent = 'Moderator alerted';
    } else {
      const left = Math.ceil((s.lastBuzzAt + STUCK_DELAY_MS - clock.now()) / 1000);
      btn.disabled = left > 0;
      btn.textContent = left > 0
        ? `Buzzer isn't clear (${left}s)`
        : "Buzzer isn't clear";
    }
    if (!btn.disabled && stuckTick) { clearInterval(stuckTick); stuckTick = null; }
  };
  paint();
  if (btn.disabled) stuckTick = setInterval(paint, 500);
}

$('#stuck-alert').onclick = () => {
  const buzzAt = state.snapshot?.lastBuzzAt ?? null;
  const btn = $('#stuck-alert');
  btn.disabled = true;
  socket.emit('stuck_alert', {}, (resp) => {
    if (resp?.ok) {
      state.stuckSentFor = buzzAt;
      btn.textContent = resp.delivered ? 'Moderator alerted' : 'Sent. No moderator connected';
      return;
    }
    // Rejected (too soon / cooling down / disabled) — say so and re-render.
    $('#buzz-feedback').textContent = {
      too_soon: 'Give the moderator a moment.',
      cooldown: 'Already alerted.',
      disabled: 'Alerts are off in this room.'
    }[resp?.error] || 'Could not alert the moderator.';
    if (state.snapshot) renderStuck(state.snapshot);
  });
};

// Staff: a player is telling us the buzzer never got cleared.
socket.on('stuck_alert', (a) => {
  if (!isStaffRole(state.role) || !a) return;
  const who = `${a.name || 'A player'}${a.team ? ` (${a.team})` : ''}`;
  const banner = $('#stuck-banner');
  banner.textContent = `⚠ ${who} says the buzzer isn't clear (${clockTime(a.at || Date.now())})`;
  banner.classList.remove('hidden');
  clearTimeout(state.stuckBannerTimer);
  state.stuckBannerTimer = setTimeout(() => banner.classList.add('hidden'), 30000);
  playStuckAlert();
  notifyStuck(who);
});

// Browser notification, so a reader who has tabbed away to the packet still
// sees it. Permission is asked for once, from the staff view only.
let notifyAsked = false;
function askNotifyPermission() {
  if (notifyAsked || !('Notification' in window)) return;
  if (Notification.permission !== 'default') { notifyAsked = true; return; }
  notifyAsked = true;
  try { Notification.requestPermission().catch(() => {}); } catch { /* older API */ }
}
function notifyStuck(who) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(`Room ${code}: buzzer isn't clear`, {
      body: `${who} is waiting to be recognized.`,
      tag: 'klaxon-stuck-' + code,   // collapse repeats instead of stacking
      renotify: true
    });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* notifications unavailable */ }
}

// ---- queue / buzz order ----
// How far behind the buzz that won it. Milliseconds while they are the unit
// that means something — a photo finish between two people on the same
// question — and seconds once the gap is one a person could have counted.
function marginText(ms) {
  const n = Math.max(0, Math.round(Number(ms) || 0));
  return n < 1000 ? `${n}ms` : `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}s`;
}

function renderQueue(s) {
  const q = s.queue || [];
  const staff = isStaffRole(state.role);
  const queueMode = !!s.settings?.queueMode;
  // The panel never hides: one appearing and disappearing with every buzz shoves
  // everything below it up and down. Empty state instead, and outside queue mode
  // there's only ever one name to show.
  $('#queue-title').textContent = queueMode ? 'Buzz queue' : 'Buzzed in player';
  // A team game without a queue: the line over the buzzer already says who
  // buzzed, and there's only ever one. Staff keep the panel for its controls.
  $('#queue-view').classList.toggle('hidden', teamGame(s) && !staff);
  // Only the lock-to-first case needs saying. "Buzz queue" over a list of names
  // already tells a player everything the sentence under it did; that the
  // buzzer LOCKS on the first buzz is not something the heading gives away.
  const how = $('#queue-how');
  if (how) {
    how.textContent = queueMode
      ? ''
      : 'The first buzz locks the buzzer until it is cleared.';
  }
  const list = $('#queue-list');
  list.innerHTML = '';
  if (!q.length) list.append(el('li', { className: 'empty' }, 'No one has buzzed'));
  // A team game, for players: only the buzz that won is a row. The rest buzzed
  // too late to answer, and a name of your own in that list read as being
  // recognized -- so they fold into one faint line, opened with a tap for
  // anyone who wants the timing.
  const fold = teamGame(s) && !staff && q.length > 1;
  (fold ? q.slice(0, 1) : q).forEach((o, i) => {
    const mine = o.playerId === state.me?.id;
    const row = el('li', {
      className: `${i === 0 ? 'head' : ''}${mine ? ' me' : ''}`.trim(),
      // Said in full on hover, because "+216ms" is only obvious once.
      title: i ? `Buzzed ${marginText(o.marginMs)} after ${q[0].name}` : 'Buzzed first'
    }, `${o.name}${i ? ` (+${marginText(o.marginMs)})` : ''}`);
    if (mine) row.append(el('span', { className: 'you' }, ' (you)'));
    list.append(row);
  });
  if (fold) {
    const others = q.slice(1);
    const late = el('details', { className: 'also-buzzed' },
      el('summary', {},
        `also buzzed, too late: ${others.map((o) => o.playerId === state.me?.id ? 'you' : o.name).join(', ')}`),
      el('ul', {}, ...others.map((o) => el('li', {},
        `${o.playerId === state.me?.id ? 'You' : o.name}: ${marginText(o.marginMs)} after ${q[0].name}`))));
    list.append(el('li', { className: 'also-row' }, late));
  }

  $('#queue-controls').classList.toggle('hidden', !staff);
  $('#ctl-next').classList.toggle('hidden', !queueMode); // "next" only meaningful in queue mode
  $('#ctl-next').disabled = !q.length;
  $('#ctl-clear').disabled = !q.length;
  $('#ctl-clear').textContent = queueMode ? 'Clear queue' : 'Clear buzz';
  renderRecent();

  const pos = q.findIndex((x) => x.playerId === state.me?.id);
  // Buzzed in, the chat is shut (the server refuses it too): a line from
  // someone in the queue reads as their answer. Shut so it can't be missed —
  // the whole chat greys and says why — and open again the moment their
  // answer is on the record, so they can tell a moderator who hasn't ruled
  // yet that they're waiting.
  const chatBox = $('#chat-box');
  if (chatBox) {
    const answered = (s.answers?.said || []).some((x) => x.playerId === state.me?.id);
    const shut = state.role === 'player' && pos >= 0 && !answered;
    if (chatBox.dataset.placeholder == null) chatBox.dataset.placeholder = chatBox.placeholder;
    chatBox.disabled = shut;
    $('#chat-send').disabled = shut;
    chatBox.placeholder = shut ? 'Chat closed while buzzed in' : chatBox.dataset.placeholder;
    $('#chat-view').classList.toggle('chat-locked', shut);
    const lockNote = $('#chat-locked');
    lockNote.classList.toggle('hidden', !shut);
    if (shut) {
      const typed = !!(s.settings?.typedAnswers || s.settings?.lockedAnswers);
      lockNote.textContent = typed
        ? 'Chat reopens once you send your answer.'
        : 'Chat reopens when the moderator rules.';
    }
  }
  // Not from the front of the queue: once you have the floor, letting the buzz
  // go is the moderator's call (see store.withdraw).
  const canWithdraw = state.role === 'player' && s.settings?.allowWithdraw && pos > 0;
  const btn = $('#ctl-withdraw');
  btn.classList.toggle('hidden', !canWithdraw);
  if (canWithdraw) {
    // In the rationed mode a withdrawal is free, but not twice in a row. Say
    // which kind this press would be BEFORE it is pressed — finding out
    // afterwards is no use to anyone.
    const wait = Number(s.settings?.withdrawCooldown) || 0;
    const usedAt = wait > 0 ? s.withdrawFreeAt?.[state.me?.id] : undefined;
    const question = Number(s.scoresheet?.current) || 0;
    const left = usedAt == null || question <= 0 ? 0 : Math.max(0, usedAt + wait - question);
    btn.textContent = left > 0
      ? `Withdraw my buzz (W), not free`
      : 'Withdraw my buzz (W)';
    btn.classList.toggle('costly', left > 0);
    btn.title = left > 0
      ? `Free again on question ${usedAt + wait}.`
      : wait > 0 ? 'Free, then not again for a few questions.' : '';
  }
  const note = $('#queue-note');
  if (note) {
    note.textContent = state.role === 'player' && s.settings?.allowWithdraw && pos === 0
      ? 'Only the moderator can take this buzz back now.'
      : '';
  }
}
// ---- recent buzzes (staff) ----
// Who buzzed, who pressed too late, every clear and who made it, withdrawals —
// newest first, worded by the server. The one clear that can still be undone
// carries an Undo, and gets one beside the queue buttons as well when it was a
// clear without scoring (the slip this is for).
let recentEvents = [];
const recentClock = (at) =>
  new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
function undoClear(id) {
  socket.emit('reader_action', { action: 'restore_buzzes', id }, (res) => {
    if (!res?.error) return;
    const note = $('#recent-note');
    note.textContent = res.error === 'nobody_to_restore'
      ? 'Nobody to put back.'
      : 'Too late to undo that clear.';
    setTimeout(() => { note.textContent = ''; }, 3000);
  });
}
function renderRecent() {
  const staff = isStaffRole(state.role);
  $('#recent-view').classList.toggle('hidden', !staff);
  const undoable = recentEvents.find((e) => e.undoId);
  const undoBtn = $('#ctl-undo');
  const showUndo = staff && undoable?.kind === 'clear-accidental';
  undoBtn.classList.toggle('hidden', !showUndo);
  if (showUndo) {
    undoBtn.title = `Undo: ${undoable.text}`;
    undoBtn.onclick = () => undoClear(undoable.undoId);
  }
  if (!staff) return;
  const list = $('#recent-list');
  list.innerHTML = '';
  if (!recentEvents.length) list.append(el('li', { className: 'empty' }, 'Nothing yet.'));
  for (const e of recentEvents) {
    const text = el('span', { className: 'kr-text' });
    if (e.question != null) text.append(el('span', { className: 'kr-q' }, `Q${e.question}`));
    text.append(e.text);
    if (e.note) text.append(el('span', { className: 'kr-note' }, ` · ${e.note}`));
    const row = el('li', { className: `kr-${e.kind}` }, el('time', {}, recentClock(e.at)), text);
    if (e.undoId) {
      const b = el('button', { className: 'ghost', title: 'Put the cleared buzzes back in the queue' }, 'Undo');
      b.onclick = () => undoClear(e.undoId);
      row.append(b);
    }
    list.append(row);
  }
}
socket.on('recent', (events) => {
  if (!Array.isArray(events)) return;
  recentEvents = events;
  renderRecent();
});

$('#ctl-next').onclick = () => socket.emit('reader_action', { action: 'next_buzz' });
$('#ctl-clear').onclick = () => socket.emit('reader_action', { action: 'clear_queue' });
$('#ctl-withdraw').onclick = () => socket.emit('withdraw', {}, (res) => {
  // Taking the buzz back is this player's own action, so the label goes now
  // rather than waiting out the grace that protects a fresh press.
  if (res?.ok) {
    lastPressAt = 0;
    $('#buzz-feedback').textContent = '';
  }
});

// ---- game options (staff) ----
function renderOptions(s) {
  if (!isStaffRole(state.role)) return;
  $('#opt-queue').checked = !!s.settings?.queueMode;
  $('#opt-withdraw').checked = !!s.settings?.allowWithdraw;
  $('#opt-autoclear').checked = !!s.settings?.autoClear;
  $('#opt-require-team').checked = !!s.settings?.requireTeam;
  $('#opt-player-alerts').checked = s.settings?.playerAlerts !== false;
  $('#opt-listed').checked = !!s.listed;
  $('#opt-withdraw-row').classList.toggle('hidden', !s.settings?.queueMode);
  // Auto-clear only applies in lock-to-first mode (server ignores it otherwise).
  $('#opt-autoclear').closest('.toggle').classList.toggle('hidden', !!s.settings?.queueMode);
  // The game data API reads MODAQ's (or the scoresheet's) game, so a plain buzzer room has nothing to offer.
  $('#opt-api').classList.toggle('hidden', !s.settings?.modaqMode || !!s.tournamentCode || !roomApiReady);
  const modaq = $('#opt-modaq-mode');
  if (modaq) modaq.value = s.settings?.scoreSheet ? 'sheet' : s.settings?.modaqLite ? 'lite' : s.settings?.modaqMode ? 'full' : 'off';
  // Typed answers, and the locked-answer rule that only means anything when
  // there is a queue for people to be waiting in.
  const typed = !!s.settings?.typedAnswers;
  $('#opt-typed').checked = typed;
  $('#opt-locked').checked = !!s.settings?.lockedAnswers;
  $('#opt-locked-row').classList.toggle('hidden', !typed || !s.settings?.queueMode);
  $('#opt-answer-timing').classList.toggle('hidden', !typed);
  if (document.activeElement !== $('#opt-answer-secs')) {
    $('#opt-answer-secs').value = s.settings?.answerSeconds ?? 7;
  }
  if (document.activeElement !== $('#opt-answer-grace')) {
    $('#opt-answer-grace').value = s.settings?.answerGraceSeconds ?? 2;
  }
}
$('#opt-typed').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { typedAnswers: e.target.checked } });
$('#opt-locked').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { lockedAnswers: e.target.checked } });
$('#opt-answer-secs').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { answerSeconds: Number(e.target.value) } });
$('#opt-answer-grace').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { answerGraceSeconds: Number(e.target.value) } });
$('#opt-queue').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { queueMode: e.target.checked } });
$('#opt-withdraw').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { allowWithdraw: e.target.checked } });
$('#opt-autoclear').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { autoClear: e.target.checked } });
$('#opt-require-team').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { requireTeam: e.target.checked } });
$('#opt-player-alerts').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { playerAlerts: e.target.checked } });
$('#opt-listed').onchange = (e) =>
  socket.emit('reader_action', { action: 'set_options', options: { listed: e.target.checked } });

// ---- ending the game (staff) ----
// It sends everybody home, so it asks first. Reopening doesn't: nothing is
// lost by it, and a host who ended the game by mistake wants it back now.
$('#end-game').onclick = () => {
  if (!confirm('End the game for everyone? Players are sent home. You can reopen it.')) return;
  socket.emit('reader_action', { action: 'end_game', end: true });
};
$('#reopen-game').onclick = () => socket.emit('reader_action', { action: 'end_game', end: false });

function renderEnded(s) {
  const ended = s.ended;
  const banner = $('#ended-banner');
  banner.classList.toggle('hidden', !ended);
  if (ended) {
    const when = new Date(ended.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    banner.textContent = `${ended.by ? `${ended.by} ended this game` : 'This game ended'} at ${when}.`;
  }
  // Never in a tournament room: the next round's players would be turned away.
  $('#end-game').classList.toggle('hidden', !!ended || !!s.tournamentCode);
  $('#reopen-game').classList.toggle('hidden', !ended);
  // The buzzer is the biggest thing on the page and it would still say READY.
  // renderPhase/renderBuzzer ran first and will put it back when the game
  // reopens, so this only has to overrule them while the game is over.
  if (ended) {
    $('#phase-label').textContent = 'Game over';
    $('#buzzer').disabled = true;
    $('#buzzer-label').textContent = 'OVER';
  }
}
// Switching to a MODAQ mode moves this staff view over to the MODAQ reader.
// The switch is acknowledged before navigating so the MODAQ page never lands
// on a room that still says "standard buzzer" (it would bounce straight back).
function setModaqMode(v) { // off | lite | full | sheet
  const options = v === 'lite' ? { modaqMode: true, modaqLite: true, scoreSheet: false }
    : v === 'full' ? { modaqMode: true, modaqLite: false, scoreSheet: false }
      : v === 'sheet' ? { modaqMode: true, modaqLite: false, scoreSheet: true }
        : { modaqMode: false, modaqLite: false, scoreSheet: false };
  socket.emit('reader_action', { action: 'set_options', options }, () => {
    if (v === 'sheet') location.replace(`/r/${code}/score`);
    else if (v !== 'off') location.replace(`/modaq?room=${code}`);
  });
}
$('#opt-modaq-mode')?.addEventListener('change', (e) => setModaqMode(e.target.value));
// One-off packet reading from a plain room: lite is the right fit (MODAQ's own
// packet file + New Game; a tournament room already comes in as MODAQ).
$('#modaq-switch').onclick = () => {
  $('#modaq-switch').disabled = true;
  $('#modaq-switch').textContent = 'Opening MODAQ…';
  setModaqMode(state.snapshot?.tournamentCode ? 'full' : 'lite');
};

// ---- share / invite links ----
function buildShareLinks() {
  $('#share-code').textContent = code;
  $('#share-player').value = `${location.origin}/${code}`;
  const coToken = recall('coReaderToken:' + code);
  const coRow = $('#share-coreader-row');
  if (coToken) {
    $('#share-coreader').value = `${location.origin}/r/${code}?role=co-reader&token=${coToken}`;
    coRow.classList.remove('hidden');
  } else {
    coRow.classList.add('hidden');
  }
  // The activity log is staff-only on the server too; the link just carries
  // whichever staff token this page already holds.
  const logLink = $('#log-link');
  const token = recall('staffToken:' + code) || coToken || '';
  const session = localStorage.getItem('bz_sessionToken') || '';
  if (logLink) {
    logLink.href = `/api/rooms/${code}/log?token=${encodeURIComponent(token)}`
      + (session ? `&sessionToken=${encodeURIComponent(session)}` : '');
  }
}
document.querySelectorAll('.copy-btn').forEach((b) => {
  b.onclick = async () => {
    const input = document.getElementById(b.dataset.target);
    try { await navigator.clipboard.writeText(input.value); }
    catch { input.select(); document.execCommand('copy'); }
    const old = b.textContent; b.textContent = 'Copied!';
    setTimeout(() => { b.textContent = old; }, 1200);
  };
});

// ---- sound ----
// Synthesized via Web Audio (no asset to load/fail). Several selectable
// presets; the default ("ding") is deliberately loud and attention-grabbing.
const SOUNDS = { ding: 'Ding (default)', buzzer: 'Game buzzer', bell: 'Bell', chime: 'Chime', beep: 'Beep' };
// A logged-in player's settings follow their account: any change made here is
// saved to it (best-effort), and logging in on another device brings them back.
function pushPref(keys) {
  const sessionToken = localStorage.getItem('bz_sessionToken');
  if (!sessionToken) return;
  const prefs = {};
  for (const k of keys) prefs[k] = recall(k) ?? '';
  api('PATCH', '/api/accounts/me', { sessionToken, prefs }).catch(() => {});
}

const soundName = () => recall('sound') || 'ding';
const volume = () => { const v = parseFloat(recall('volume')); return Number.isFinite(v) ? v : 0.9; };
const isMuted = () => recall('muted') === '1';
// Pick/ban sounds have their own switch (on unless turned off), so a room can
// silence them without losing the buzz sound. Shared with the moderator page.
const massingerSoundOn = () => recall('massingerSound') !== '0';
// Moderator-only preference (local to this device, like the other sound prefs).
const disconnectSoundOn = () => recall('disconnectSound') === '1';

let actx = null;
// Starts audio, or starts it again: a page in the background has it suspended
// (on an iPhone, "interrupted"). Starting takes a moment, so this says when it
// has; the warning follows the context's own state.
function ensureAudio() {
  let started = null;
  try {
    if (!actx || actx.state === 'closed') {
      actx = new (window.AudioContext || window.webkitAudioContext)();
      actx.onstatechange = updateSoundWarning;
    }
    if (actx.state !== 'running') started = actx.resume();
  } catch { actx = null; }
  updateSoundWarning();
  return Promise.resolve(started).catch(() => {}).then(updateSoundWarning);
}
// The audio context to play a sound on, once it is running; null when the
// browser won't (the warning is showing). It may only allow it at the next tap,
// and a buzz from back then mustn't sound now.
async function audioToPlay() {
  const asked = Date.now();
  if (actx?.state !== 'running') await ensureAudio();
  return actx?.state === 'running' && Date.now() - asked < 1000 ? actx : null;
}

function note(ctx, dest, t, type, freq, dur, peak) {
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(dest);
  o.start(t);
  o.stop(t + dur + 0.02);
}

function playBuzz() { playSound(soundName(), volume()); }

// Distinct descending two-tone "uh-oh" so the reader hears a *drop* as different
// from a buzz. Honors mute and master volume just like the buzz sound.
async function playDisconnect() {
  if (isMuted()) return;
  const ctx = await audioToPlay();
  if (!ctx) return;
  const t = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = volume();
  master.connect(ctx.destination);
  note(ctx, master, t, 'sine', 660, 0.22, 0.9);          // higher first...
  note(ctx, master, t + 0.18, 'sine', 415, 0.45, 0.9);   // ...then drop lower
}

// Insistent rising triple-beep, repeated: a reader who tuned out the buzz sound
// should still register THIS one. Honors mute and master volume.
async function playStuckAlert() {
  if (isMuted()) return;
  const ctx = await audioToPlay();
  if (!ctx) return;
  const t = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = volume();
  master.connect(ctx.destination);
  for (const start of [0, 0.55]) {
    [[784, 0], [988, 0.13], [1319, 0.26]].forEach(([f, dt]) =>
      note(ctx, master, t + start + dt, 'square', f, 0.16, 0.8));
  }
}

// MASSINGER: soft mallet notes, so the room can tell picks apart without
// looking and without wincing: a ban falls (two notes down), a protect rises
// (three up). Honors mute/volume.
function massingerMallet(ctx, dest, t, freq, dur, peak) {
  const o = ctx.createOscillator(), o2 = ctx.createOscillator(), g = ctx.createGain(), g2 = ctx.createGain();
  o.type = 'sine'; o.frequency.setValueAtTime(freq, t);
  o2.type = 'sine'; o2.frequency.setValueAtTime(freq * 2, t);
  for (const [gain, p, d] of [[g, peak, dur], [g2, peak * 0.15, dur * 0.6]]) {
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(p, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + d);
  }
  o.connect(g).connect(dest); o2.connect(g2).connect(dest);
  o.start(t); o2.start(t); o.stop(t + dur + 0.05); o2.stop(t + dur + 0.05);
}

async function playMassingerPick(type) {
  if (isMuted() || !massingerSoundOn()) return;
  const ctx = await audioToPlay();
  if (!ctx) return;
  const t = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = volume();
  master.connect(ctx.destination);
  if (type === 'ban') {
    massingerMallet(ctx, master, t, 659.3, 0.45, 0.4);          // E5
    massingerMallet(ctx, master, t + 0.14, 440, 0.7, 0.4);      // down to A4
  } else {
    [523.3, 659.3, 784].forEach((f, i) => massingerMallet(ctx, master, t + i * 0.09, f, 0.6, 0.32)); // C E G
  }
}

// Last five seconds of the pick clock, for the team that's on it: a gentle tick.
async function playMassingerTick(secondsLeft) {
  if (isMuted() || !massingerSoundOn()) return;
  const ctx = await audioToPlay();
  if (!ctx) return;
  const master = ctx.createGain();
  master.gain.value = volume();
  master.connect(ctx.destination);
  massingerMallet(ctx, master, ctx.currentTime, secondsLeft <= 2 ? 1046.5 : 880, 0.12, 0.18);
}

// ---- read the buzzing player's name aloud ----
// A moderator watching the question doc doesn't want to look away to see who
// buzzed. The browser's own speech synthesis says the name — the FIRST name,
// the way you'd actually call on someone, unless someone else in the room shares
// it, in which case the full name disambiguates. Off by default, per device.
const speakOn = () => recall('speakBuzz') === '1';
const canSpeak = () => typeof window.speechSynthesis !== 'undefined';
const firstNameOf = (full) => String(full || '').trim().split(/\s+/)[0] || '';

function spokenNameFor(s, id) {
  const players = (s.members || []).filter((m) => m.role === 'player');
  const me = players.find((m) => m.id === id);
  const full = String(me?.displayName || me?.name || '').trim();
  const first = firstNameOf(full);
  if (!first || first === full) return full;
  const shared = players.some((m) => m.id !== id &&
    firstNameOf(m.displayName || m.name).toLowerCase() === first.toLowerCase());
  return shared ? full : first;
}

function speak(text) {
  if (!text || !canSpeak()) return;
  try {
    // A second buzz shouldn't have to wait behind the first — the name that
    // matters is the one on the buzzer now.
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.volume = volume();
    u.rate = 1.05;
    speechSynthesis.speak(u);
  } catch { /* speech unavailable */ }
}

// Say whoever is on the buzz now, once per (cycle, player). Joining a room that
// already has a buzz outstanding stays silent — only new buzzes are announced.
function announceBuzz(s) {
  const head = (s.queue || [])[0];
  const key = head ? `${s.cycleNo}:${head.playerId}` : null;
  const firstRender = state.announcedKey === undefined;
  if (key === state.announcedKey) return;
  state.announcedKey = key;
  if (!key || firstRender || !speakOn() || isMuted()) return;
  speak(spokenNameFor(s, head.playerId));
}

// `force` lets the Test/preview buttons play even while muted.
async function playSound(name, vol, force = false) {
  if (isMuted() && !force) return;
  const ctx = await audioToPlay();
  if (!ctx) return;     // blocked -> warning already shown
  const t = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = vol;
  master.connect(ctx.destination);

  switch (name) {
    case 'buzzer': { // harsh sustained game-show buzzer
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sawtooth'; o.frequency.setValueAtTime(150, t);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(1, t + 0.01);
      g.gain.setValueAtTime(1, t + 0.45);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
      o.connect(g).connect(master); o.start(t); o.stop(t + 0.62);
      break;
    }
    case 'bell':
      note(ctx, master, t, 'triangle', 1568, 1.0, 1);
      note(ctx, master, t, 'sine', 3136, 0.7, 0.4);
      break;
    case 'chime':
      [[988, 0], [1319, 0.11], [1976, 0.22]].forEach(([f, dt]) => note(ctx, master, t + dt, 'sine', f, 0.35, 0.9));
      break;
    case 'beep':
      note(ctx, master, t, 'square', 1000, 0.16, 0.7);
      break;
    case 'ding':
    default: // prominent bright double-ding with an octave harmonic
      note(ctx, master, t, 'sine', 880, 0.18, 1);
      note(ctx, master, t, 'triangle', 1760, 0.18, 0.4);
      note(ctx, master, t + 0.09, 'sine', 1318.5, 0.5, 1);
      note(ctx, master, t + 0.09, 'triangle', 2637, 0.45, 0.35);
      break;
  }
}

function applySoundPrefs() {
  const pick = $('#sound-pick');
  if (pick && !pick.options.length) {
    for (const [k, v] of Object.entries(SOUNDS)) pick.append(el('option', { value: k }, v));
  }
  if (pick) pick.value = soundName();
  const vol = $('#sound-vol');
  if (vol) vol.value = volume();
  const dc = $('#opt-disconnect-sound');
  if (dc) dc.checked = disconnectSoundOn();
  const say = $('#opt-speak-buzz');
  if (say) {
    say.checked = speakOn() && canSpeak();
    say.disabled = !canSpeak();
  }
  $('#speak-warn')?.classList.toggle('hidden', canSpeak());
  applyMuteUI();
}
function applyMuteUI() {
  const b = $('#mute-btn');
  if (!b) return;
  const m = isMuted();
  b.textContent = m ? 'Unmute' : 'Mute';
  b.setAttribute('aria-pressed', m ? 'true' : 'false');
  b.classList.toggle('active', m);
  const vol = $('#sound-vol'); if (vol) vol.disabled = m;
}
$('#sound-pick')?.addEventListener('change', (e) => { remember('sound', e.target.value); pushPref(['sound']); playSound(soundName(), volume(), true); e.target.blur(); /* don't let the select keep focus and swallow Space-to-reset */ });
$('#sound-vol')?.addEventListener('input', (e) => remember('volume', e.target.value));
$('#sound-vol')?.addEventListener('change', () => { pushPref(['volume']); playSound(soundName(), volume(), true); });
$('#test-sound')?.addEventListener('click', () => playSound(soundName(), volume(), true));
$('#enable-sound')?.addEventListener('click', () => playSound(soundName(), volume(), true));
$('#opt-disconnect-sound')?.addEventListener('change', (e) => {
  if (e.target.checked) { remember('disconnectSound', '1'); playDisconnect(); } // preview
  else forget('disconnectSound');
  pushPref(['disconnectSound']);
});
$('#opt-speak-buzz')?.addEventListener('change', (e) => {
  if (!e.target.checked) { forget('speakBuzz'); pushPref(['speakBuzz']); return; }
  remember('speakBuzz', '1');
  pushPref(['speakBuzz']);
  // Preview with a real name from the room so the reader hears exactly what a
  // buzz will sound like (including the first-name-only rule).
  const someone = (state.snapshot?.members || []).find((m) => m.role === 'player');
  speak(someone ? spokenNameFor(state.snapshot, someone.id) : 'Names will be read aloud');
});
function applyMassingerSoundUI() {
  const b = $('#ms-sound-btn');
  if (!b) return;
  const on = massingerSoundOn();
  b.setAttribute('aria-pressed', String(on));
  b.replaceChildren(msIcon(on ? 'bell' : 'bellOff'), on ? 'Pick sounds on' : 'Pick sounds off');
}
applyMassingerSoundUI();
$('#ms-sound-btn')?.addEventListener('click', () => {
  if (massingerSoundOn()) remember('massingerSound', '0'); else forget('massingerSound');
  pushPref(['massingerSound']);
  applyMassingerSoundUI();
  if (massingerSoundOn()) playMassingerPick('protect'); // preview on turning back on
});
$('#mute-btn')?.addEventListener('click', () => {
  if (isMuted()) forget('muted'); else remember('muted', '1');
  pushPref(['muted']);
  applyMuteUI();
  if (!isMuted()) playSound(soundName(), volume(), true); // confirm on unmute
});

// We can reliably detect a blocked/suspended AudioContext (the #1 reason a
// browser plays nothing). OS/hardware mute isn't exposed to web pages.
function updateSoundWarning() {
  const warn = $('#sound-warn');
  if (!warn) return;
  warn.classList.toggle('hidden', !!(actx && actx.state === 'running'));
}
// Every tap and key, not just the first: a phone that went to sleep or took a
// call stops the sound, and needs another gesture to start it. (touchend and
// click too: iOS doesn't count a pointerdown as one.)
for (const ev of ['pointerdown', 'touchend', 'click', 'keydown']) {
  window.addEventListener(ev, () => { if (actx?.state !== 'running') ensureAudio(); }, { passive: true });
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && actx) ensureAudio(); });
// Notification permission must be asked for from a user gesture (Safari
// requires it); askNotifyPermission() only ever prompts once.
const maybeAskNotify = () => { if (isStaffRole(state.role)) askNotifyPermission(); };
window.addEventListener('pointerdown', maybeAskNotify);
window.addEventListener('keydown', maybeAskNotify);

// ---- tournament strip ----
// Called on every state update. Only the first one fetches anything: the
// room-status poll starts here and keeps its own 30-second clock. (It used to
// be started from renderTournament, so every buzz in the room sent one or two
// GETs from every open room page.)
let tournamentLoading = null;
async function loadTournament(tcode) {
  if (state.tournament?.code === tcode) return renderTournament();
  if (tournamentLoading === tcode) return;   // the first fetch is still on its way
  tournamentLoading = tcode;
  try {
    state.tournament = await api('GET', `/api/tournaments/${tcode}`);
    renderTournament();
    pollRoomStatus();
  } catch { /* tournament may not exist yet */ }
  finally { if (tournamentLoading === tcode) tournamentLoading = null; }
}
function renderTournament() {
  const t = state.tournament;
  if (!t) return;
  $('#tournament-strip').classList.remove('hidden');
  if (state.snapshot) showRoomName(state.snapshot);   // the tab names the tournament
  // The breadcrumb names the tournament and leads to all of its rooms and
  // its standings: a shared room link is how most players arrive.
  const allHref = `/tp/${t.code}?room=${code}`;
  const crumb = $('#crumb-tournament');
  crumb.textContent = t.name || `Tournament ${t.code}`;
  crumb.href = allHref;
  crumb.title = 'All rooms and standings';
  crumb.classList.remove('hidden');
  $('#crumb-new').classList.add('hidden');
  $('#t-all').href = allHref;
  // The code reads as a link, so make it one: a director on this device lands
  // in their console, everyone else in the tournament's public stats.
  const tcodeEl = $('#t-code');
  tcodeEl.replaceChildren(el('a', {
    className: 'tlink',
    href: recall('directorToken:' + t.code) ? `/t/${t.code}` : `/t/${t.code}/stats`,
    title: recall('directorToken:' + t.code) ? 'Open the director console' : 'Open the tournament standings'
  }, t.code));
  // Director-set player links: the schedule and the tournament's Discord.
  const linksEl = $('#t-links');
  linksEl.innerHTML = '';
  if (t.links?.schedule) {
    linksEl.append(el('a', { className: 'chip', href: t.links.schedule, target: '_blank', rel: 'noopener noreferrer' }, 'Schedule ↗'));
  }
  if (t.links?.discord) {
    linksEl.append(el('a', { className: 'chip', href: t.links.discord, target: '_blank', rel: 'noopener noreferrer' }, 'Discord ↗'));
  }
  // A festivus day: what's on in the other rooms, and the day's standings.
  if (t.format?.festivus) {
    linksEl.append(el('a', { className: 'chip', href: `/t/${t.code}/day`, target: '_blank', rel: 'noopener' }, 'Day: rooms & standings'));
  }
  const myTeam = state.me?.team;
  const mine = myTeam ? t.schedule.filter((row) => row.teams.some((tm) => tm.toLowerCase() === myTeam.toLowerCase())) : [];
  // Swiss: rounds appear as they're paired, so the newest is where to go next.
  const pick = t.format?.swiss ? mine.at(-1) : mine.find((row) => row.room !== code);
  const next = pick && pick.room !== code ? pick : null;
  const nextEl = $('#t-next');
  nextEl.innerHTML = '';
  if (next) {
    nextEl.append(el('a', { className: 'jump', href: `/r/${next.room}` },
      `Round ${next.round}: go to ${t.roomNames?.[next.room] || `room ${next.room}`} →`));
  }
  const rooms = $('#t-rooms');
  rooms.innerHTML = '';
  for (const rc of t.rooms) {
    // Its name ("Room 1"), with the code in the tooltip; the code when unnamed.
    const name = t.roomNames?.[rc];
    const chip = el('a', { className: 'chip room-chip' + (rc === code ? ' here' : ''), href: `/r/${rc}` });
    chip.append(el('span', {}, name || rc));
    const st = roomStateLabel(state.roomStatus?.[rc]);
    if (st.text) chip.append(el('span', { className: 'room-state ' + st.key }, st.text));
    chip.title = [name ? rc : '', st.long].filter(Boolean).join(' · ');
    rooms.append(chip);
  }
}

// What a room is doing, in a few characters ("R4 · Q12", "R4 ✓") and in words
// for the tooltip. Shared with the players' tournament page's idea of a room.
// A round as short as the room chips need it: "R3" for round 3 (or "Round 3"),
// "Pkt 3" for a round named after its packet, else the name cut short.
function shortRound(label) {
  const s = String(label ?? '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return `R${s}`;
  const r = s.match(/\b(?:round|rd)\.?\s*#?0*(\d+)/i);
  if (r) return `R${r[1]}`;
  const p = s.match(/\b(?:packet|pkt)\.?\s*#?0*(\d+)/i);
  if (p) return `Pkt ${p[1]}`;
  return s.length > 10 ? `${s.slice(0, 9)}…` : s;
}
function roomStateLabel(s) {
  if (!s || s.state === 'none') return { key: 'none', text: '', long: '' };
  const r = shortRound(s.round);
  const longR = s.round ? (/^\d+$/.test(s.round) ? `Round ${s.round}` : s.round) : '';
  const join = (...xs) => xs.filter(Boolean).join(' · ');
  switch (s.state) {
    case 'playing': return { key: 'playing', text: join(r, s.q ? `Q${s.q}` : ''), long: join(longR, s.q ? `tossup ${s.q}${s.of ? ` of ${s.of}` : ''}` : 'playing') };
    case 'overtime': return { key: 'overtime', text: join(r, 'OT'), long: join(longR, 'overtime') };
    case 'pickban': return { key: 'pickban', text: join(r, 'pick/ban'), long: join(longR, 'pick/ban') };
    case 'setup': return { key: 'setup', text: join(r, 'setting up'), long: join(longR, 'setting up') };
    case 'idle': return { key: 'idle', text: join(r, 'idle'), long: join(longR, 'no updates for 10+ minutes') };
    case 'finished': return { key: 'finished', text: r ? `${r} ✓` : '✓', long: join(longR, 'finished') };
    default: return { key: 'none', text: '', long: '' };
  }
}

// Every room's state, every 30 seconds while the page is open (and at once on
// coming back to it). Cheap: the server answers from memory.
let roomStatusTimer = null;
async function pollRoomStatus() {
  const t = state.tournament;
  if (!t) return;
  clearTimeout(roomStatusTimer);
  roomStatusTimer = setTimeout(pollRoomStatus, 30000);
  if (document.visibilityState !== 'visible') return;
  try {
    const { rooms } = await api('GET', `/api/tournaments/${t.code}/room-status`);
    const before = JSON.stringify(state.roomStatus || {});
    state.roomStatus = rooms;
    if (JSON.stringify(rooms) !== before) renderTournament();
  } catch { /* try again next time */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.tournament) pollRoomStatus(); });

// Signed in or not, top right: the name with a dot, or "Log in".
async function showAccount() {
  const pill = $('#account-pill');
  const back = encodeURIComponent(location.pathname + location.search);
  const s = localStorage.getItem('bz_sessionToken');
  const out = () => {
    pill.textContent = 'Log in';
    pill.className = 'pill pill-btn account-pill out';
    pill.href = `/account?return=${back}`;
    pill.title = 'Not signed in';
  };
  if (!s) return out();
  const account = await myAccount();
  if (!account) return out();
  pill.textContent = account.displayName || account.username;
  pill.className = 'pill pill-btn account-pill in';
  pill.href = `/account?return=${back}`;
  pill.title = `Signed in as ${account.username}`;
}
showAccount();

// --- Game data API: this room's read-only key (rooms outside a tournament) ---
const roomApiAct = (action, questions) => new Promise((resolve, reject) =>
  socket.emit('reader_action', { action: 'api_access', op: action, questions }, (r) =>
    (r?.ok ? resolve(r.api) : reject(new Error(r?.error || 'no answer')))));
async function showRoomApi() {
  try {
    const access = await roomApiAct('get');
    renderApiAccess($('#opt-api-box'), {
      api: access,
      links: (key) => [{ label: 'This room’s current game', url: `${location.origin}/api/rooms/${code}/game?key=${key}` }],
      act: roomApiAct,
    });
    roomApiReady = true;
    $('#opt-api').classList.toggle('hidden', !state.snapshot?.settings?.modaqMode);
  } catch { roomApiReady = false; $('#opt-api').classList.add('hidden'); }
}
