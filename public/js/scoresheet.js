// Klaxon's scoresheet (/r/CODE/score): a moderator or scorekeeper scores the
// game here instead of in MODAQ. The game is kept on the server as it is
// entered (sheet_state, so a reload or a second device picks it up) and sent
// as the same QBJ MODAQ sends (modaq_game live, save_game at the end), so the
// players' scoresheet, the room board, stats and standings work unchanged.
import { staffPlayerId, recall, remember, api, $, el } from './util.js';
import * as M from './scoresheet-model.js';
import { schemePicker } from './scheme-picker.js';
import { renderJoinRequests } from './join-requests.js';

const code = (location.pathname.split('/')[2] || '').toUpperCase();
// After a restart or a stall every page reconnects at once, and each one
// costs the server a join. Spread them: the first try lands anywhere in
// 0-3 s instead of 0.5-1.5 s, and later tries back off to 15 s.
const socket = io({
  transports: ['websocket', 'polling'], reconnection: true,
  reconnectionDelay: 1500, reconnectionDelayMax: 15000, randomizationFactor: 1,
});
const session = () => localStorage.getItem('bz_sessionToken') || '';
const staffToken = () => recall('staffToken:' + code) || '';

let setup = null;        // GET /sheet-setup
let sheet = null;        // the game being scored (null: setting one up)
let view = 'loading';    // setup | game | review
let joined = false;      // the socket is in the room as staff
let dirty = false;       // a change made while not joined, still to send
let roomState = null;    // the room as the server last sent it (who is here)
let saving = false;

$('#use-modaq').href = `/modaq?room=${code}`;
$('#crumb-room').href = `/r/${code}?plain=1`;
$('#crumb-room').textContent = code;
$('#denied-link').href = `/r/${code}`;

// ---- connection ----------------------------------------------------------
function pill(text, cls = '') {
  const p = $('#save-pill');
  p.textContent = text;
  p.className = `pill save-pill ${cls}`;
}

function join() {
  socket.emit('join', {
    roomCode: code, playerId: staffPlayerId(), role: recall('staffRole:' + code) || 'reader',
    name: recall('name') || undefined, staffToken: staffToken() || undefined, sessionToken: session() || undefined,
  }, async (resp) => {
    if (!resp?.ok) return deny(resp?.error === 'no_room' ? `There's no room ${code}.` : 'Could not open the room. Try again.');
    if (resp.staffDenied || !['reader', 'co-reader'].includes(resp.role)) {
      return deny({
        not_logged_in: 'Sign in as a moderator for this tournament, or open the reader link you were given.',
        not_approved: "Your account isn't approved to moderate this tournament yet.",
        not_assigned: "You aren't assigned to a round in this room.",
        not_your_round: "This room is reading a round you aren't assigned to.",
      }[resp.denyReason] || "The scoresheet is for this room's moderator. Open your reader link first.");
    }
    remember('staffRole:' + code, resp.role);
    roomState = resp.state || null;
    joined = true;
    if (!setup) await loadSetup();
    else if (dirty) { dirty = false; pushAll(); }
    else pill(sheet ? 'Saved' : 'Connected', 'ok');
  });
}
socket.on('connect', join);
socket.on('disconnect', () => { joined = false; pill('Offline · reconnecting', 'bad'); });
socket.on('state', (s) => {
  roomState = s;
  renderJoinRequests($('#join-requests'), s, approveOrDeny);
  if (view === 'setup') { syncHere(); markHere(); }
  if (view === 'game' && sheet) renderProtests();
});
socket.on('staff_revoked', () => deny('You are no longer staff in this room.'));
// A round was published (Swiss): on the setup screen, read the schedule again.
socket.on('tournament_changed', async () => {
  if (view !== 'setup') return;
  try {
    setup = await api('GET', `/api/rooms/${code}/sheet-setup?token=${encodeURIComponent(staffToken())}&sessionToken=${encodeURIComponent(session())}`);
    showSetup();
  } catch { /* keep what's on screen */ }
});
// The other scorekeeper's device changed the game.
socket.on('sheet_state', ({ sheet: next }) => {
  // A cell's editor is open: apply it once that's closed.
  if (cellPop && next) { pendingRemote = next; return; }
  sheet = next || null;
  if (!sheet) return showSetup();
  if (sheet.final) return showReview(true);
  if (view === 'review' && M.status(sheet).over) return renderReview();
  showGame();
});

function deny(msg) {
  view = 'denied';
  for (const id of ['#loading', '#setup', '#game', '#review']) $(id).classList.add('hidden');
  $('#denied-msg').textContent = msg;
  $('#denied').classList.remove('hidden');
  pill('Not staff', 'bad');
}

async function loadSetup() {
  try {
    setup = await api('GET', `/api/rooms/${code}/sheet-setup?token=${encodeURIComponent(staffToken())}&sessionToken=${encodeURIComponent(session())}`);
  } catch (e) {
    return deny(e.message === 'forbidden' ? "The scoresheet is for this room's moderator." : `Could not load the room: ${e.message}`);
  }
  $('#loading').classList.add('hidden');
  if (setup.tournament) {
    const c = $('#crumb-tournament');
    c.textContent = setup.tournament.name;
    c.href = `/tp/${setup.tournament.code}?room=${code}`;
    c.classList.remove('hidden');
    $('#crumb-tournament-sep').classList.remove('hidden');
  }
  $('#crumb-room').textContent = setup.room.name || code;
  document.title = `Scoresheet · ${setup.room.name || code}`;
  sheet = setup.sheet || null;
  pill(sheet ? 'Saved' : 'Connected', 'ok');
  if (!sheet) showSetup();
  else if (sheet.final) showReview(true);
  else showGame();
}

// Every change: kept on the server for the next device, and sent on as the
// live game (debounced: a burst of taps is one update).
function changed(next) {
  sheet = next;
  if (view === 'game') renderGame();
  pushAll();
}
let gameTimer = null;
function pushAll() {
  if (!joined) { dirty = true; pill('Offline · kept here, sends on reconnect', 'bad'); return; }
  pill('Saving…');
  socket.emit('reader_action', { action: 'sheet_state', sheet }, (ack) => {
    if (ack?.ok) pill('Saved', 'ok');
    else pill(`Not saved: ${ack?.error || 'error'}`, 'bad');
  });
  clearTimeout(gameTimer);
  gameTimer = setTimeout(sendGame, 300);
}
function sendGame() {
  if (!sheet || sheet.final || !joined) return;
  const st = M.status(sheet);
  socket.emit('reader_action', {
    action: 'modaq_game',
    qbj: M.toQBJ(sheet),
    currentQuestion: st.over ? st.n : st.n + 1,
    hasBonuses: sheet.hasBonuses,
    regulation: sheet.regulation,
    tossupValues: [...M.scheme(sheet).correct, M.scheme(sheet).neg],
    protests: M.gameProtests(sheet),
    lastUpdate: Date.now(),
    export: { round: sheet.round, inProgress: true, regulation: sheet.regulation, atEnd: st.over },
  });
}

// ---- setup ---------------------------------------------------------------
const OTHER = '\u0000other';
const norm = (v) => String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const teamPicks = [null, null];   // per side: { name, players, lineup:Set, typed }

function showSetup() {
  view = 'setup';
  sheet = null;
  for (const id of ['#loading', '#game', '#review', '#denied']) $(id).classList.add('hidden');
  $('#setup').classList.remove('hidden');
  const sel = $('#setup-round');
  const rounds = setup.rounds || [];
  sel.replaceChildren(
    ...rounds.map((r) => el('option', { value: r, textContent: /^\d+$/.test(r) ? `Round ${r}` : r })),
    ...(setup.anyRound || !rounds.length ? [el('option', { value: OTHER, textContent: rounds.length ? 'Another round…' : 'Type the round…' })] : []),
  );
  // The first round the schedule has this room playing that it hasn't saved
  // yet; else the round after the one this room last scored; else the first.
  const played = new Set(setup.playedRounds || []);
  const scheduled = (setup.schedule || []).map((x) => x.round).find((r) => !played.has(r) && rounds.includes(r));
  const last = recall('sheetLastRound:' + code);
  const at = rounds.indexOf(last);
  sel.value = scheduled ?? (at >= 0 && rounds[at + 1] ? rounds[at + 1] : (rounds[0] ?? OTHER));
  // No director to set the scoring: whoever sets up the game does.
  if (!setup.tournament) {
    $('#setup-scoring').classList.remove('hidden');
    setupScheme ||= schemePicker($('#setup-scheme'));
    setupScheme.set(recall('sheetScheme') || setup.format?.tossupScheme);
    if (!rounds.length && !$('#setup-round-other').value) $('#setup-round-other').value = `Game ${played.size + 1}`;
    if (!teamPicks[0] && !teamPicks[1]) teamsHere();
  }
  onRound();
}
let setupScheme = null;
$('#setup-round').onchange = onRound;

function onRound() {
  const round = $('#setup-round').value;
  // No rounds to pick from: the menu's only entry would be "Type the
  // round…", so it steps aside for the text box.
  const onlyOther = $('#setup-round').options.length === 1 && round === OTHER;
  $('#setup-round').classList.toggle('hidden', onlyOther);
  $('#setup-round-label').htmlFor = onlyOther ? 'setup-round-other' : 'setup-round';
  $('#setup-round-other').classList.toggle('hidden', round !== OTHER);
  const s = (setup.schedule || []).find((x) => x.round === round && x.teams?.length >= 2);
  const note = $('#setup-schedule');
  note.classList.toggle('hidden', !s);
  const known = (name) => (setup.teams || []).find((t) => t.name === name);
  if (s) {
    note.replaceChildren('The schedule puts ', el('strong', { textContent: s.teams[0] }), ' against ',
      el('strong', { textContent: s.teams[1] }), ' in this room. Check the starting players, then start.');
  }
  for (const side of [0, 1]) {
    const name = s?.teams[side];
    teamPicks[side] = name && known(name) ? pickTeam(known(name)) : (teamPicks[side] || null);
  }
  renderSetupTeams();
}

const pickTeam = (t) => ({ name: t.name, players: [...t.players], lineup: new Set(t.players.slice(0, 4)), typed: false });

// A room of its own has no roster unless somebody gave it one: the teams are
// the ones people joined with. Each side follows its team as players arrive,
// until the moderator changes it (a player ticked or unticked stays that way).
const ownTeams = () => !setup.tournament && !(setup.teams || []).length;
const emptyTeam = () => ({ name: '', from: '', players: [], lineup: new Set(), called: new Set(), typed: true });
const teamOf = (m) => String(m.effectiveTeam ?? m.assignedTeam ?? m.rosterTeam ?? m.team ?? '').trim();
const herePlayers = () => (roomState?.members || []).filter((m) => m.role === 'player' && m.connected !== false);
function teamsHere() {
  if (!ownTeams()) return false;
  let moved = false;
  for (const side of [0, 1]) if (!teamPicks[side]) { teamPicks[side] = emptyTeam(); moved = true; }
  const byTeam = new Map();
  for (const m of herePlayers()) {
    const team = teamOf(m);
    if (!norm(team)) continue;
    if (!byTeam.has(norm(team))) byTeam.set(norm(team), { name: team, players: [] });
    byTeam.get(norm(team)).players.push(m.rosterPlayer || m.displayName || m.name);
  }
  const taken = new Set(teamPicks.map((p) => norm(p.from || p.name)).filter(Boolean));
  for (const [key, t] of byTeam) {
    if (taken.has(key)) continue;
    const free = teamPicks.find((p) => !p.name && !p.from && !p.players.length);
    if (!free) break;
    free.name = free.from = t.name;
    taken.add(key);
    moved = true;
  }
  for (const pick of teamPicks) {
    for (const p of byTeam.get(norm(pick.from || pick.name))?.players || []) {
      const known = pick.players.find((x) => norm(x) === norm(p));
      if (!known) { pick.players.push(p); moved = true; }
      const who = known || p;
      if (!pick.lineup.has(who) && !pick.called.has(who) && pick.lineup.size < 4) { pick.lineup.add(who); moved = true; }
    }
  }
  return moved;
}
// Not while the moderator is typing in a team: the boxes are redrawn.
function syncHere() {
  if (document.activeElement?.matches('#setup-teams input[type=text]')) return;
  if (teamsHere()) renderSetupTeams();
}
$('#setup-teams').addEventListener('focusout', () => setTimeout(() => { if (view === 'setup') syncHere(); }, 300));

// People here with no team: the moderator says which side they're on.
function renderNoTeam() {
  const box = $('#setup-noteam');
  const sides = teamPicks.map((p, i) => p?.name || `Team ${i + 1}`);
  const who = setup.tournament ? [] : herePlayers().filter((m) => !norm(teamOf(m)));
  box.classList.toggle('hidden', !who.length);
  box.replaceChildren(
    el('h2', { textContent: who.length === 1 ? '1 player has no team' : `${who.length} players have no team` }),
    ...who.map((m) => el('div', { className: 'noteam-row' }, el('strong', { textContent: m.displayName || m.name }),
      ...sides.map((team, i) => {
        const b = el('button', { type: 'button', textContent: team });
        b.onclick = () => {
          if (teamPicks[i] && !teamPicks[i].name) teamPicks[i].name = teamPicks[i].from = team;
          socket.emit('reader_action', { action: 'set_member_team', playerId: m.id, team: teamPicks[i]?.from || team });
        };
        return b;
      }))));
}

// The bar's own line: who's playing whom, or what's still missing.
function setupStatus() {
  if (view !== 'setup') return;
  const [a, b] = teamPicks;
  const ready = a && b && (a.name || ownTeams()) && (b.name || ownTeams());
  $('#setup-status').textContent = !ready ? 'Choose both teams.'
    : !a.lineup.size || !b.lineup.size ? `Add players to ${!a.lineup.size ? (a.name || 'Team 1') : (b.name || 'Team 2')}.`
      : `${a.lineup.size} v ${b.lineup.size} players`;
}

function renderSetupTeams() {
  $('#setup-msg').textContent = '';
  const box = $('#setup-teams');
  box.replaceChildren(...[0, 1].map((side) => {
    const pick = teamPicks[side];
    const teams = setup.teams || [];
    const card = el('section', { className: 'setup-team' });
    card.setAttribute('aria-label', `Team ${side + 1}`);
    const sel = el('select', { id: `setup-team-${side}` },
      el('option', { value: '', textContent: 'Choose a team…' }),
      ...[...teams].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }))
        .map((t) => el('option', { value: t.name, textContent: t.name })),
      el('option', { value: OTHER, textContent: teams.length ? 'A team not on the roster…' : 'Type the team…' }));
    sel.value = pick ? (pick.typed ? OTHER : pick.name) : '';
    sel.onchange = () => {
      const t = teams.find((x) => x.name === sel.value);
      teamPicks[side] = t ? pickTeam(t) : sel.value === OTHER ? { name: '', players: [], lineup: new Set(), typed: true } : null;
      renderSetupTeams();
    };
    // Nothing to choose from: just the name.
    const own = ownTeams();
    if (!own) card.append(el('label', { className: 'field' }, 'Team', sel));
    if (!pick) return card;
    if (pick.typed) {
      const name = el('input', { type: 'text', className: 'team-name', value: pick.name, placeholder: own ? `Team ${side + 1}` : 'Team name', maxLength: 100 });
      name.oninput = () => { pick.name = name.value.trim(); setupStatus(); };
      card.append(el('label', { className: 'field' }, own ? `Team ${side + 1}` : 'Team name', name));
    }
    card.append(el('div', { className: 'lineup-head' },
      el('span', { textContent: 'Starting lineup' }), el('span', { textContent: `${pick.lineup.size} playing` })));
    const list = el('div', { className: 'lineup-list' });
    card.append(list);
    for (const p of pick.players) {
      const box2 = el('input', { type: 'checkbox', checked: pick.lineup.has(p) });
      const row = el('label', { className: 'lineup-row' + (pick.lineup.has(p) ? ' on' : '') },
        box2, el('span', { className: 'who', textContent: p }), el('span', { className: 'note' }));
      row.dataset.player = p;
      box2.onchange = () => { pick.called?.add(p); box2.checked ? pick.lineup.add(p) : pick.lineup.delete(p); renderSetupTeams(); };
      list.append(row);
    }
    const add = el('input', { type: 'text', placeholder: 'Add a player', maxLength: 200, enterKeyHint: 'done' });
    add.setAttribute('aria-label', `Add a player to ${pick.name || 'this team'}`);
    const addBtn = el('button', { type: 'button', textContent: 'Add' });
    const doAdd = () => {
      // Several at once, with commas between
      const names = add.value.split(/[,;\n]+/).map((x) => x.trim().replace(/\s+/g, ' ').slice(0, 60))
        .filter((x, i, all) => x && !pick.players.includes(x) && all.indexOf(x) === i);
      if (!names.length) return;
      for (const v of names) {
        pick.players.push(v);
        if (pick.lineup.size < 4) pick.lineup.add(v);
      }
      renderSetupTeams();
      box.children[side].querySelector('.lineup-add input')?.focus();
    };
    addBtn.onclick = doAdd;
    add.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } };
    card.append(el('div', { className: 'row lineup-add' }, add, addBtn));
    return card;
  }));
  setupStatus();
  markHere();
}

// The phone's own share sheet where there is one, else the clipboard.
$('#setup-invite').onclick = async () => {
  const url = `${location.origin}/${code}`;
  if (navigator.share) return void navigator.share({ url, title: `Klaxon room ${code}` }).catch(() => {});
  try {
    await navigator.clipboard.writeText(url);
    $('#setup-invite').textContent = 'Copied';
    setTimeout(() => { $('#setup-invite').textContent = 'Send player link'; }, 1400);
  } catch { window.prompt('Player link', url); }
};

// Which of these players have a buzzer in the room right now.
function markHere() {
  renderNoTeam();
  const here = new Set();
  for (const m of roomState?.members || []) {
    if (m.role !== 'player' || m.connected === false) continue;
    for (const n of [m.rosterPlayer, m.displayName, m.name]) if (n) here.add(norm(n));
  }
  for (const row of document.querySelectorAll('#setup-teams .lineup-row')) {
    const note = row.querySelector('.note');
    const on = here.has(norm(row.dataset.player));
    note.textContent = on ? 'in the room' : '';
    note.classList.toggle('here', on);
  }
}

$('#setup-start').onclick = () => {
  const msg = $('#setup-msg');
  let round = $('#setup-round').value;
  if (round === OTHER) round = $('#setup-round-other').value.trim();
  if (!round) return void (msg.textContent = 'Choose the round.');
  if (ownTeams()) teamPicks.forEach((p, i) => { if (p && !p.name) p.name = `Team ${i + 1}`; });
  const [a, b] = teamPicks;
  if (!a?.name || !b?.name) return void (msg.textContent = 'Choose both teams.');
  if (norm(a.name) === norm(b.name)) return void (msg.textContent = 'Choose two different teams.');
  if (!a.lineup.size || !b.lineup.size) return void (msg.textContent = 'Each team needs at least one player in its lineup.');
  msg.textContent = '';
  const teams = [a, b].map((t) => ({ name: t.name, players: t.players, lineup: t.players.filter((p) => t.lineup.has(p)) }));
  remember('sheetLastRound:' + code, round);
  // A tournament's scoring is its director's; a room of its own chooses here.
  const own = !setup.tournament;
  if (own && $('#setup-scheme').dataset.invalid) return void (msg.textContent = $('#setup-scheme').dataset.invalid);
  if (own) remember('sheetScheme', $('#setup-scheme').value);
  const next = M.newSheet({
    round, teams,
    scheme: own ? $('#setup-scheme').value : setup.format?.tossupScheme,
    hasBonuses: own ? $('#setup-bonuses').checked : setup.format?.hasBonuses,
    regulation: own ? Math.min(100, Math.max(1, Math.round(Number($('#setup-tossups').value)) || 20)) : setup.regulation,
    overtimeTossups: setup.format?.overtimeTossups, overtimeBonuses: setup.format?.overtimeBonuses,
  });
  // A new game for the room: the players' scoresheet starts over, and the
  // teams go up so each buzzer is linked to its player.
  socket.emit('reader_action', { action: 'modaq_game', qbj: null });
  // A team renamed here: its players go with it.
  for (const t of [a, b]) {
    if (!t.from || t.from === t.name) continue;
    for (const m of herePlayers()) {
      if (norm(teamOf(m)) === norm(t.from)) socket.emit('reader_action', { action: 'set_member_team', playerId: m.id, team: t.name });
    }
  }
  socket.emit('reader_action', { action: 'set_modaq_teams', teams: teams.map((t) => ({ name: t.name, players: t.players })) });
  sheet = next;
  showGame();
  pushAll();
};

// ---- the game ------------------------------------------------------------
function showGame() {
  view = 'game';
  for (const id of ['#loading', '#setup', '#review', '#denied']) $(id).classList.add('hidden');
  $('#game').classList.remove('hidden');
  renderGame();
}

// A power's colour, and a superpower's, whatever they are worth.
const vClass = (v) => {
  if (v < 0) return 'vneg';
  const c = M.scheme(sheet).correct;
  if (v <= c[c.length - 1]) return '';
  return c.length === 3 && v === c[0] ? 'v20' : 'v15';
};
const label = (s, i) => (i < s.regulation ? String(i + 1) : `OT${i - s.regulation + 1}`);

function renderGame() {
  const s = sheet;
  const st = M.status(s);
  const t = M.tally(s);
  const ci = M.curIndex(s);

  // Scores.
  const lead = st.scores[0] === st.scores[1] ? -1 : st.scores[0] > st.scores[1] ? 0 : 1;
  $('#sheet-scores').replaceChildren(
    ...s.teams.map((team, i) => el('div', { className: 'score-card' + (lead === i ? ' lead' : '') },
      el('span', { className: 'name', textContent: team.name }), el('span', { className: 'pts', textContent: String(st.scores[i]) }))),
    el('div', { className: 'score-where' },
      el('span', { className: 'k', textContent: /^\d+$/.test(s.round) ? `Round ${s.round}` : s.round }),
      el('span', { className: 'v', textContent: st.over ? 'Final' : st.n < s.regulation ? `Tossup ${st.n + 1} of ${s.regulation}` : `Overtime · tossup ${st.n + 1}` })),
  );

  // The grid.
  const [A, B] = s.teams;
  const cols = `repeat(${A.players.length}, minmax(48px, 1fr)) 52px 58px 56px repeat(${B.players.length}, minmax(48px, 1fr)) 52px 58px`;
  const minW = (A.players.length + B.players.length) * 48 + 52 * 2 + 58 * 2 + 56;
  const grid = $('#sheet-grid');
  grid.style.minWidth = `${minW}px`;
  const row = (cls, ...kids) => { const r = el('div', { className: `g-row ${cls}` }, ...kids); r.style.gridTemplateColumns = cols; return r; };
  const lineupBtn = (ti) => el('button', { type: 'button', textContent: 'Change lineup', onclick: () => openLineup(ti) });
  const teamHead = (ti, right) => {
    const d = el('div', { className: 'g-team' + (right ? ' right' : '') }, el('span', { textContent: s.teams[ti].name }), lineupBtn(ti));
    d.style.gridColumn = `span ${s.teams[ti].players.length + 2}`;
    return d;
  };
  const rows = [row('g-teams', teamHead(0), el('div', { className: 'g-gap' }), teamHead(1, true))];
  const heads = (team) => team.players.map((p) => el('div', {
    className: 'g-c h' + (M.lineupAt(team, ci).includes(p) ? '' : ' out'), textContent: M.shortName(p), title: p,
  }));
  rows.push(row('g-head', ...heads(A), el('div', { className: 'g-c h', textContent: 'Bonus' }), el('div', { className: 'g-c h sep', textContent: 'Total' }),
    el('div', { className: 'g-c h', textContent: 'TU' }),
    ...heads(B), el('div', { className: 'g-c h', textContent: 'Bonus' }), el('div', { className: 'g-c h last', textContent: 'Total' })));
  const shown = Math.max(s.regulation, st.over ? st.n : st.n + 1);
  for (let i = 0; i < shown; i++) {
    const done = i < st.n;
    const isCur = i === ci && !(st.over && s.editing == null);
    const rec = isCur ? { buzzes: s.cur.buzzes, bonus: null } : done ? s.cycles[i] : null;
    const w = rec && !isCur ? M.winnerOf(rec) : null;
    // A finished tossup's cells change in place: click one.
    const editable = done && !isCur;
    const cells = (ti) => s.teams[ti].players.map((p) => {
      const hit = rec?.buzzes.find((b) => b.t === ti && b.p === p);
      const bench = (done || isCur) && !M.lineupAt(s.teams[ti], i).includes(p);
      const cell = el('div', { className: `g-c ${hit ? vClass(hit.v) : ''}${bench && !hit ? ' bench' : ''}${editable ? ' can-edit' : ''}`, textContent: hit ? M.fmt(hit.v) : '' });
      if (editable) {
        cell.tabIndex = 0;
        cell.setAttribute('role', 'button');
        cell.title = `${p}, tossup ${label(s, i)}: click to change`;
        cell.setAttribute('aria-label', `${p}, tossup ${label(s, i)}: ${hit ? M.fmt(hit.v) : 'nothing'}. Change`);
        cell.onclick = () => openCellEditor(cell, { i, t: ti, p, kind: 'player' });
        cell.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); cell.click(); } };
      }
      return cell;
    });
    const bon = (ti) => {
      const mine = editable && w === ti && rec.bonus != null;
      const cell = el('div', { className: `g-c bon${mine ? ' can-edit' : ''}`, textContent: mine ? String(rec.bonus) : '' });
      if (mine) {
        cell.tabIndex = 0;
        cell.setAttribute('role', 'button');
        cell.title = `Bonus on tossup ${label(s, i)}: ${(M.cycleParts(s, rec) || []).map((g, k) => `part ${k + 1} ${g ? '✓' : '✗'}`).join(', ')}. Click to change`;
        cell.setAttribute('aria-label', `Bonus on tossup ${label(s, i)}: ${rec.bonus}. Change`);
        cell.onclick = () => openCellEditor(cell, { i, t: ti, kind: 'bonus' });
        cell.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); cell.click(); } };
      }
      return cell;
    };
    const tot = (ti, last) => el('div', { className: `g-c tot${last ? ' last' : ' sep'}`, textContent: done ? String(t.running[i][ti]) : '' });
    // A row's number: enter a finished tossup again, go back to the next one
    // from a re-entry, or jump ahead to one not reached yet.
    const entering = s.cur.buzzes.length > 0 || s.cur.phase !== 'tossup';
    const back = s.editing != null && i === st.n;
    const ahead = !done && !isCur && !back && s.editing == null && !entering && i < s.regulation && !M.pendingCheck(s);
    const num = el('button', { type: 'button', className: 'g-num', disabled: !(editable || back || ahead) }, label(s, i));
    const numTitle = editable ? `Enter tossup ${label(s, i)} again${entering && s.editing == null ? ` (tossup ${label(s, st.n)}, half entered, waits)` : ''}`
      : back ? `Back to tossup ${label(s, i)}; tossup ${label(s, s.editing)} keeps its old entry`
      : ahead ? `Skip to tossup ${label(s, i)}${i - st.n > 1 ? `: tossups ${label(s, st.n)}–${label(s, i - 1)} are marked skipped, to fill in later` : `: tossup ${label(s, st.n)} is marked skipped, to fill in later`}`
      : isCur ? 'Being entered' : `Finish tossup ${label(s, ci)} first`;
    num.title = numTitle;
    num.setAttribute('aria-label', numTitle);
    if (done && !isCur && rec.skipped) num.append(el('span', { className: 'flag skipped', textContent: 'skipped' }));
    else if (done && !isCur && w == null) num.append(el('span', { className: 'dead', textContent: 'dead' }));
    const protested = (s.protests || []).filter((p) => p.cycle === i + 1);
    if (protested.length) {
      num.append(el('span', { className: 'flag', textContent: 'protest' }));
      num.title = protested.map((p) => `${p.team}: ${p.type === 'bonus' ? `bonus part ${p.part}, ` : ''}${p.reason}`).join('\n');
    }
    num.onclick = () => changed(editable ? M.edit(sheet, i) : back ? M.stopEditing(sheet) : M.skipTo(sheet, i));
    const numCell = el('div', { className: 'g-c' }, num);
    const cls = [i % 2 ? 'alt' : '', isCur ? (s.editing != null ? 'g-editing' : 'g-cur') : '', i === s.regulation - 1 ? 'g-reg-end' : ''].join(' ');
    rows.push(row(cls, ...cells(0), bon(0), tot(0), numCell, ...cells(1), bon(1), tot(1, true)));
    if (done && s.checks[i + 1]) {
      rows.push(el('div', { className: 'g-check' },
        `Score check after tossup ${i + 1}: ${A.name} ${t.running[i][0]}, ${B.name} ${t.running[i][1]}. Both teams agreed.`));
    }
  }
  const ppb = (ti) => (t.bonus[ti].heard ? `PPB ${(t.bonus[ti].pts / t.bonus[ti].heard).toFixed(1)}` : '');
  const foot = (ti) => s.teams[ti].players.map((p) => el('div', { className: 'g-c tot', textContent: String(t.players[ti][p]?.pts ?? 0) }));
  rows.push(row('g-foot', ...foot(0), el('div', { className: 'g-c h', textContent: ppb(0) }), el('div', { className: 'g-c tot sep', textContent: String(st.scores[0]) }),
    el('div', { className: 'g-c h', textContent: 'Pts' }),
    ...foot(1), el('div', { className: 'g-c h', textContent: ppb(1) }), el('div', { className: 'g-c tot last', textContent: String(st.scores[1]) })));
  grid.replaceChildren(...rows);

  renderPad(st);
  renderProtests();
  renderKeys();

  // The last few tossups, newest first.
  $('#recent').replaceChildren(...s.cycles.map((c, i) => {
    const parts = c.buzzes.map((b) => `${M.shortName(b.p)} ${M.fmt(b.v)}`);
    const w = M.winnerOf(c);
    const text = (parts.length ? parts.join(', ') : 'Dead') + (w != null && c.bonus != null ? ` · bonus ${c.bonus}` : '');
    return el('li', {}, el('span', { className: 'n', textContent: label(s, i) }), text);
  }).slice(-3).reverse());
}

// ---- keys ------------------------------------------------------------------
// The first team's players on 1-6, the second's on Q-Y (the rows-by-team
// layout MODAQ offers), in lineup order. A player's key picks them; then the
// value: P power, G get, N neg (S superpower in 20/15/10). D dead, Backspace
// undo. Bonus: 1-3 mark parts, Enter saves. Every button says its key on
// hover, and "Keys" lists them all.
const PLAYER_CODES = [['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6'], ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY']];
const codeLabel = (c) => c.replace(/^Digit|^Key/, '');
function valueKeys(s) {
  const sch = M.scheme(s);
  const pos = [...sch.correct].sort((a, b) => b - a);
  const letters = pos.length >= 3 ? ['S', 'P', 'G'] : pos.length === 2 ? ['P', 'G'] : ['G'];
  const keys = pos.map((v, k) => ({ v, key: letters[k] }));
  if (sch.neg < 0) keys.push({ v: sch.neg, key: 'N' });
  return keys;
}
const keyOfValue = (s, v) => valueKeys(s).find((x) => x.v === v)?.key;
let picked = null;   // { t, p }: a player key pressed, waiting for the value
const playerKey = (s, ti, p) => {
  const k = M.lineupAt(s.teams[ti], M.curIndex(s)).indexOf(p);
  return k >= 0 && PLAYER_CODES[ti][k] ? codeLabel(PLAYER_CODES[ti][k]) : '';
};

function renderPad(st) {
  const s = sheet;
  const pad = $('#pad');
  const btn = (text, onclick, cls = '', key = '') => {
    const b = el('button', { type: 'button', className: cls, textContent: text, onclick });
    if (key) { b.title = `Key: ${key}`; b.setAttribute('aria-keyshortcuts', key); }
    return b;
  };
  const undoBtn = (text = 'Undo') => btn(text, () => changed(M.undo(sheet)), 'ghost', 'Backspace');
  pad.className = 'pad';

  if (M.pendingCheck(s)) {
    pad.classList.add('check');
    pad.replaceChildren(
      el('span', { className: 'pad-kicker', textContent: `Score check · after tossup ${st.n}` }),
      el('span', { className: 'pad-big', textContent: `${s.teams[0].name} ${st.scores[0]}, ${s.teams[1].name} ${st.scores[1]}` }),
      el('span', { textContent: 'Read the score to the room. Both teams agree?' }),
      el('div', { className: 'row' }, btn('Both agree', () => changed(M.agree(sheet)), 'primary', 'Enter'), btn('Fix a tossup', () => changed(M.undo(sheet)), '', 'Backspace')),
    );
    return;
  }
  if (st.over && s.editing == null && s.cur.phase === 'tossup' && !s.cur.buzzes.length) {
    pad.classList.add('end');
    pad.replaceChildren(
      el('span', { className: 'pad-kicker', textContent: 'Game over' }),
      el('span', { className: 'pad-big', textContent: `${s.teams[0].name} ${st.scores[0]}, ${s.teams[1].name} ${st.scores[1]}` }),
      el('div', { className: 'row' }, btn('Review and save', () => showReview(false), 'primary', 'Enter'), undoBtn('Undo the last tossup')),
    );
    return;
  }
  const ci = M.curIndex(s);
  const editing = s.editing != null;
  if (editing) pad.classList.add('editing');
  const title = editing ? `Re-entering tossup ${label(s, ci)}` : ci < s.regulation ? `Tossup ${ci + 1}` : `Overtime tossup ${ci - s.regulation + 1}`;

  if (s.cur.phase === 'bonus') {
    const right = s.cur.buzzes.find((b) => b.v > 0);
    const parts = s.cur.parts || Array(s.bonusParts).fill(false);
    const total = M.partsTotal(s, parts);
    const ord = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth'];
    pad.replaceChildren(
      el('div', { className: 'pad-head' }, el('h2', { textContent: `Bonus · ${s.teams[right.t].name}` })),
      el('span', { className: 'hint', textContent: `${right.p} got tossup ${label(s, ci)} for ${M.fmt(right.v)}. Mark each part they got.` }),
      el('div', { className: 'bonus-parts' }, ...parts.map((got, k) => {
        const b = el('button', { type: 'button', className: 'bonus-part' + (got ? ' got' : ''), title: `Key: ${k + 1}`, onclick: () => changed(M.togglePart(sheet, k)) },
          el('kbd', { textContent: String(k + 1) }),
          el('span', { className: 'bp-name', textContent: `${ord[k] || `Part ${k + 1}`} part` }),
          el('span', { className: 'bp-mark', textContent: got ? `✓ ${s.partValue}` : '✗ 0' }));
        b.setAttribute('aria-pressed', String(got));
        return b;
      })),
      el('div', { className: 'pad-actions' },
        btn(`Save bonus · ${total}`, () => changed(M.setBonus(sheet)), 'primary bonus-save', 'Enter'),
        undoBtn('Undo the tossup')),
      el('span', { className: 'hint', textContent: `Keys: ${parts.map((_, k) => k + 1).join(', ')} mark a part · Enter saves · 0 clears · Backspace undoes the tossup` }),
    );
    return;
  }

  const sch = M.scheme(s);
  const locked = M.lockedTeams(s);
  const negOk = M.negAllowed(s);
  const negged = s.cur.buzzes.filter((b) => b.v < 0);
  if (picked && (locked.has(picked.t) || !M.lineupAt(s.teams[picked.t], ci).includes(picked.p))) picked = null;
  const vk = valueKeys(s);
  const kids = [el('div', { className: 'pad-head' }, el('h2', { textContent: title }),
    el('span', { className: 'hint', textContent: picked ? `${picked.p}: ${vk.map((x) => `${x.key} ${M.fmt(x.v)}`).join(' · ')} · Esc` : 'Who buzzed?' }))];
  if (editing) kids.push(el('span', { className: 'hint', textContent: 'Enter it again from the start. Undo keeps it as it was.' }));
  if (negged.length) {
    const others = s.teams.map((x, i) => i).filter((i) => !locked.has(i)).map((i) => s.teams[i].name);
    kids.push(el('p', { className: 'pad-note', textContent:
      `${negged.map((b) => `${b.p} (${s.teams[b.t].name}) ${M.fmt(b.v)}`).join(', ')}.${others.length ? ` ${others.join(', ')} can still answer.` : ''}` }));
  }
  s.teams.forEach((team, ti) => {
    const off = locked.has(ti);
    const values = [...sch.correct, ...(sch.neg < 0 ? [sch.neg] : [])];
    kids.push(el('div', { className: 'pad-team' },
      el('h3', { textContent: team.name + (off ? ' · locked out' : '') }),
      ...M.lineupAt(team, ci).map((p) => {
        const pk = playerKey(s, ti, p);
        const isPicked = picked && picked.t === ti && picked.p === p;
        return el('div', { className: 'pad-player' + (isPicked ? ' picked' : '') },
          pk ? el('kbd', { className: 'pk', textContent: pk, title: `Key ${pk} picks ${p}, then ${vk.map((x) => `${x.key} for ${M.fmt(x.v)}`).join(', ')}` }) : '',
          el('span', { className: 'who', textContent: p }),
          ...values.map((v) => {
            const key = keyOfValue(s, v);
            const b = btn(M.fmt(v), () => { picked = null; changed(M.buzz(sheet, ti, p, v)); }, vClass(v));
            b.disabled = off || (v < 0 && !negOk);
            b.setAttribute('aria-label', `${p} ${M.fmt(v)}`);
            if (pk && key) { b.title = `Keys: ${pk} then ${key}`; b.setAttribute('aria-keyshortcuts', `${pk} ${key}`); }
            return b;
          }));
      })));
  });
  kids.push(el('div', { className: 'pad-actions' },
    btn('No one got it', () => changed(M.dead(sheet)), '', 'D'),
    undoBtn(editing && !s.cur.buzzes.length ? 'Cancel' : 'Undo'),
    el('span', { className: 'grow' }),
    btn('Protest…', () => openProtest(), 'ghost protest-btn', 'X')));
  pad.replaceChildren(...kids);
}

// The keys (see PLAYER_CODES). Only while nothing else (a text box, a
// dialog, a cell's editor) has the keyboard.
document.addEventListener('keydown', (e) => {
  if (view !== 'game' || !sheet || cellPop) return;
  if (e.target.closest?.('input, textarea, select, dialog')) return;
  const s = sheet;
  const undoKey = e.key === 'Backspace' || ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.code === 'KeyZ');
  if (e.altKey || ((e.ctrlKey || e.metaKey) && !undoKey)) return;
  if (e.key === '?') { e.preventDefault(); toggleKeys(); return; }
  const go = (next) => { e.preventDefault(); picked = null; changed(next); };
  if (undoKey) return go(M.undo(s));
  if (M.pendingCheck(s)) { if (e.key === 'Enter') go(M.agree(s)); return; }
  const st = M.status(s);
  if (st.over && s.editing == null && s.cur.phase === 'tossup' && !s.cur.buzzes.length) {
    if (e.key === 'Enter') { e.preventDefault(); showReview(false); }
    return;
  }
  if (s.cur.phase === 'bonus') {
    const k = Number(e.key);
    if (e.key >= '1' && e.key <= '9' && k <= s.bonusParts) go(M.togglePart(s, k - 1));
    else if (e.key === '0') go({ ...s, cur: { ...s.cur, parts: Array(s.bonusParts).fill(false) } });
    else if (e.key === 'Enter') go(M.setBonus(s));
    return;
  }
  // A tossup: a player, then the value.
  if (e.key === 'Escape' && picked) { e.preventDefault(); picked = null; renderGame(); return; }
  if (e.code === 'KeyD' && !e.shiftKey) return go(M.dead(s));
  if (e.code === 'KeyX' && !e.shiftKey) { e.preventDefault(); picked = null; openProtest(); return; }
  if (picked) {
    const hit = valueKeys(s).find((x) => `Key${x.key}` === e.code);
    if (hit) {
      const { t, p } = picked;
      if (hit.v < 0 && !M.negAllowed(s)) { e.preventDefault(); pill('No neg: the other team has already negged', 'bad'); return; }
      return go(M.buzz(s, t, p, hit.v));
    }
  }
  for (const ti of [0, 1]) {
    const k = PLAYER_CODES[ti].indexOf(e.code);
    if (k < 0 || e.shiftKey) continue;
    const p = M.lineupAt(s.teams[ti], M.curIndex(s))[k];
    if (!p) return;
    e.preventDefault();
    if (M.lockedTeams(s).has(ti)) { pill(`${s.teams[ti].name} already buzzed on this tossup`, 'bad'); return; }
    picked = { t: ti, p };
    renderGame();
    return;
  }
});

// The list of keys, beside the pad.
function toggleKeys(open) {
  const d = $('#sheet-keys');
  if (d) d.open = open ?? !d.open;
}
function renderKeys() {
  const s = sheet;
  const list = $('#sheet-keys-list');
  if (!s || !list) return;
  const ci = M.curIndex(s);
  const row = (k, what) => el('li', {}, el('span', { className: 'k' }, ...k.split(' ').map((x) => el('kbd', { textContent: x }))), el('span', { textContent: what }));
  const teamRow = (ti) => {
    const ps = M.lineupAt(s.teams[ti], ci).slice(0, 6);
    return row(ps.map((_, k) => codeLabel(PLAYER_CODES[ti][k])).join(' ') || '–', `${s.teams[ti].name}: picks a player, in lineup order`);
  };
  list.replaceChildren(
    teamRow(0), teamRow(1),
    ...valueKeys(s).map((x) => row(x.key, `then ${M.fmt(x.v)}`)),
    row('D', 'No one got it'),
    row('Backspace', 'Undo (also Ctrl+Z)'),
    row('Esc', 'Drop the picked player'),
    row('1 2 3', 'Bonus: mark a part'),
    row('Enter', 'Save the bonus · agree to a score check'),
    row('X', 'Protest'),
    row('?', 'Show or hide this list'),
  );
}

// ---- changing a finished cell (click it) ----------------------------------
// A popover by the cell: a player's values as buttons (keys as on the pad),
// or the bonus's parts as toggles. The sheet changes when one is chosen.
let cellPop = null;
let pendingRemote = null;
function closeCellEditor({ refocus = true } = {}) {
  if (!cellPop) return;
  const { box, cell, onKey, onDown } = cellPop;
  cellPop = null;
  box.remove();
  document.removeEventListener('keydown', onKey, true);
  document.removeEventListener('pointerdown', onDown, true);
  if (pendingRemote) { sheet = pendingRemote; pendingRemote = null; renderGame(); }
  else if (refocus && cell.isConnected) cell.focus();
}
function openCellEditor(cell, { i, t, p, kind }) {
  closeCellEditor({ refocus: false });
  const s = sheet;
  const c = s.cycles[i];
  const box = el('div', { className: 'cell-pop', role: 'dialog' });
  const btn = (text, onclick, cls = '', key = '') => {
    const b = el('button', { type: 'button', className: cls, onclick }, text, key ? el('kbd', { textContent: key }) : '');
    if (key) b.title = `Key: ${key}`;
    return b;
  };
  const apply = (next) => { pendingRemote = null; closeCellEditor({ refocus: false }); if (next && next !== sheet) changed(next); };
  let keys = {};
  if (kind === 'player') {
    const mine = c.buzzes.find((x) => x.t === t && x.p === p);
    const other = c.buzzes.find((x) => x.v > 0 && !(x.t === t && x.p === p));
    box.setAttribute('aria-label', `${p} on tossup ${label(s, i)}`);
    box.append(el('div', { className: 'cp-head' }, el('strong', { textContent: p }), el('span', { textContent: ` · tossup ${label(s, i)}` })));
    const row = el('div', { className: 'cp-row' });
    for (const { v, key } of valueKeys(s)) {
      const b = btn(M.fmt(v), () => apply(M.setCell(sheet, i, t, p, v)), `cp-val ${vClass(v)}${mine?.v === v ? ' on' : ''}`, key);
      if (mine?.v === v) b.setAttribute('aria-pressed', 'true');
      row.append(b);
      keys[`Key${key}`] = () => b.click();
    }
    const clear = btn('Nothing', () => apply(M.setCell(sheet, i, t, p, null)), `cp-val${!mine ? ' on' : ''}`, 'Del');
    row.append(clear);
    keys.Delete = keys.Backspace = keys.Digit0 = () => clear.click();
    box.append(row);
    if (other) box.append(el('p', { className: 'cp-note', textContent: `${other.p} has the right answer now; a right answer here takes it over (and its bonus starts over).` }));
  } else {
    let parts = [...(M.cycleParts(s, c) || Array(s.bonusParts).fill(false))];
    const team = s.teams[t].name;
    box.setAttribute('aria-label', `Bonus on tossup ${label(s, i)}`);
    const total = el('span', { className: 'cp-total' });
    box.append(el('div', { className: 'cp-head' }, el('strong', { textContent: `Bonus · ${team}` }), el('span', { textContent: ` · tossup ${label(s, i)}` })));
    const row = el('div', { className: 'cp-row' });
    const paint = () => {
      row.replaceChildren(...parts.map((got, k) => {
        const b = btn(`${k + 1} ${got ? '✓' : '✗'}`, () => { parts[k] = !parts[k]; paint(); }, `cp-part${got ? ' got' : ''}`);
        b.title = `Part ${k + 1}: key ${k + 1}`;
        b.setAttribute('aria-pressed', String(got));
        return b;
      }));
      total.textContent = `${M.partsTotal(s, parts)} points`;
    };
    paint();
    for (let k = 0; k < s.bonusParts; k++) keys[`Digit${k + 1}`] = () => { parts[k] = !parts[k]; paint(); };
    const save = btn('Save', () => apply(M.setBonusCell(sheet, i, parts)), 'primary', 'Enter');
    keys.Enter = () => save.click();
    box.append(row, el('div', { className: 'cp-foot' }, total, save, btn('Cancel', () => closeCellEditor(), 'ghost', 'Esc')));
  }
  document.body.append(box);
  // Under the cell, kept on screen.
  const r = cell.getBoundingClientRect();
  const w = box.offsetWidth, h = box.offsetHeight;
  let left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
  box.style.left = `${left + window.scrollX}px`;
  box.style.top = `${top + window.scrollY}px`;
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeCellEditor(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const f = keys[e.code] || keys[e.key];
    if (f) { e.preventDefault(); e.stopPropagation(); f(); }
  };
  const onDown = (e) => { if (!box.contains(e.target)) closeCellEditor({ refocus: false }); };
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onDown, true);
  cellPop = { box, cell, onKey, onDown };
  (box.querySelector('.on, .cp-part, button') || box).focus();
}

// ---- protests ------------------------------------------------------------
const REASONS = { wrong_answer: 'Answer ruled wrong', wrong_ruling: 'Ruling', misread: 'Misread', prompt: 'Should have been prompted', other: 'Other' };
function openProtest(prefill = {}) {
  const s = sheet;
  const n = s.cycles.length;
  const tossups = Array.from({ length: Math.max(1, n + (s.cur.buzzes.length || s.cur.phase === 'bonus' ? 1 : 0)) }, (_, i) => i);
  const sel = $('#protest-cycle');
  sel.replaceChildren(...tossups.map((i) => el('option', { value: String(i + 1), textContent: `Tossup ${label(s, i)}` })));
  sel.value = String(prefill.cycle ?? Math.max(1, s.cur.buzzes.length || s.cur.phase === 'bonus' ? n + 1 : n));
  $('#protest-team').replaceChildren(...s.teams.map((t) => el('option', { value: t.name, textContent: t.name })));
  if (prefill.team) $('#protest-team').value = prefill.team;
  $('#protest-part').replaceChildren(...Array.from({ length: s.bonusParts }, (_, k) => el('option', { value: String(k + 1), textContent: `Part ${k + 1}` })));
  if (prefill.part) $('#protest-part').value = String(prefill.part);
  const type = prefill.type === 'bonus' ? 'bonus' : 'tossup';
  for (const r of document.querySelectorAll('input[name=protest-type]')) r.checked = r.value === type;
  $('#protest-reason').value = prefill.reason || '';
  $('#protest-msg').textContent = '';
  syncProtestType();
  $('#protest-dlg').showModal();
}
function syncProtestType() {
  const bonus = document.querySelector('input[name=protest-type]:checked')?.value === 'bonus';
  $('#protest-part-row').classList.toggle('hidden', !bonus);
}
for (const r of document.querySelectorAll('input[name=protest-type]')) r.onchange = syncProtestType;
$('#protest-ok').onclick = (e) => {
  if (!$('#protest-reason').value.trim()) { e.preventDefault(); $('#protest-msg').textContent = 'Say what the protest is about.'; }
};
$('#protest-dlg').addEventListener('close', () => {
  if ($('#protest-dlg').returnValue !== 'ok' || !sheet) return;
  const type = document.querySelector('input[name=protest-type]:checked')?.value === 'bonus' ? 'bonus' : 'tossup';
  changed(M.addProtest(sheet, {
    cycle: Number($('#protest-cycle').value), type, team: $('#protest-team').value,
    part: Number($('#protest-part').value), reason: $('#protest-reason').value,
  }));
});

function renderProtests() {
  const s = sheet;
  const box = $('#protests');
  const mine = s.protests || [];
  // Protests players lodged from their own screens that the sheet doesn't have yet.
  const onSheet = (p) => mine.some((m) => m.cycle === p.cycle && m.type === (p.part || 'tossup') && m.team === p.byTeam);
  const lodged = (roomState?.protests || []).filter((p) => ['lodged', 'open'].includes(p.status) && !onSheet(p));
  box.classList.toggle('hidden', !mine.length && !lodged.length);
  $('#protest-list').replaceChildren(
    ...lodged.map((p) => el('li', { className: 'lodged' },
      el('span', { textContent: `${p.byTeam} protests ${p.part === 'bonus' ? 'the bonus on' : ''} tossup ${label(s, p.cycle - 1)}${p.reason ? ` (${REASONS[p.reason] || p.reason})` : ''} · from a player` }),
      el('button', { type: 'button', className: 'tiny', textContent: 'Add to sheet',
        onclick: () => openProtest({ cycle: p.cycle, team: p.byTeam, type: p.part === 'bonus' ? 'bonus' : 'tossup', reason: REASONS[p.reason] || '' }) }))),
    ...mine.map((p, k) => el('li', {},
      el('span', { textContent: `${p.team} · ${p.type === 'bonus' ? `bonus part ${p.part} on ` : ''}tossup ${label(s, p.cycle - 1)} · ${p.reason}` }),
      el('button', { type: 'button', className: 'ghost tiny', textContent: 'Remove', onclick: () => changed(M.removeProtest(sheet, k)) }))),
  );
}

// ---- people asking to join off the roster -------------------------------
// Added by the moderator: on the roster, and in this game's lineup from the
// first tossup (they were nearly always playing all along; Change lineup moves
// their start).
function approveOrDeny(action, payload) {
  return new Promise((resolve) => socket.emit('reader_action', { action, ...payload }, (r) => {
    if (r?.ok && action === 'approve_join' && sheet) {
      const t = sheet.teams.findIndex((x) => x.name === r.team);
      if (t >= 0) {
        changed(M.enterFromStart(sheet, t, r.player));
        socket.emit('reader_action', { action: 'set_modaq_teams', teams: sheet.teams.map((x) => ({ name: x.name, players: x.players })) });
      }
    }
    resolve(r);
  }));
}

// ---- lineups -------------------------------------------------------------
let lineupTeam = 0;
let lineupPick = null;
function openLineup(ti) {
  lineupTeam = ti;
  const team = sheet.teams[ti];
  lineupPick = { players: [...team.players], on: new Set(M.lineupAt(team, sheet.cycles.length)) };
  $('#lineup-title').textContent = `Change lineup · ${team.name}`;
  $('#lineup-from').textContent = `From tossup ${label(sheet, sheet.cycles.length)} on. Earlier tossups keep their lineup.`;
  $('#lineup-msg').textContent = '';
  renderLineup();
  $('#lineup-dlg').showModal();
}
function renderLineup() {
  $('#lineup-players').replaceChildren(...lineupPick.players.map((p) => {
    const box = el('input', { type: 'checkbox', checked: lineupPick.on.has(p) });
    box.onchange = () => { box.checked ? lineupPick.on.add(p) : lineupPick.on.delete(p); renderLineup(); };
    return el('label', { className: 'lineup-row' + (lineupPick.on.has(p) ? ' on' : '') }, box, el('span', { className: 'who', textContent: p }));
  }));
}
$('#lineup-add-btn').onclick = () => {
  const v = $('#lineup-add').value.trim().replace(/\s+/g, ' ');
  if (!v || lineupPick.players.includes(v)) return;
  lineupPick.players.push(v);
  lineupPick.on.add(v);
  $('#lineup-add').value = '';
  renderLineup();
};
$('#lineup-add').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#lineup-add-btn').click(); } };
$('#lineup-dlg').addEventListener('close', () => {
  if ($('#lineup-dlg').returnValue !== 'ok' || !sheet) return;
  const players = lineupPick.players.filter((p) => lineupPick.on.has(p));
  changed(M.setLineup(sheet, lineupTeam, players));
  // A player added here gets a buzzer link too.
  socket.emit('reader_action', { action: 'set_modaq_teams', teams: sheet.teams.map((t) => ({ name: t.name, players: t.players })) });
});
$('#lineup-ok').onclick = (e) => {
  if (!lineupPick.on.size) { e.preventDefault(); $('#lineup-msg').textContent = 'At least one player has to be in.'; }
};

// ---- review + save -------------------------------------------------------
function showReview(saved) {
  view = 'review';
  for (const id of ['#loading', '#setup', '#game', '#denied']) $(id).classList.add('hidden');
  $('#review').classList.remove('hidden');
  $('#review-saved').classList.toggle('hidden', !saved);
  $('#review-save').classList.toggle('hidden', !!saved);
  $('#review-back').classList.toggle('hidden', !!saved);
  $('#review-msg').textContent = '';
  renderReview();
}
function renderReview() {
  const s = sheet;
  const st = M.status(s);
  const t = M.tally(s);
  $('#review-kicker').textContent = `${/^\d+$/.test(s.round) ? `Round ${s.round}` : s.round} · ${s.final ? 'final' : 'not saved yet'}`;
  $('#review-title').textContent = `${s.teams[0].name} ${st.scores[0]}, ${s.teams[1].name} ${st.scores[1]}`;
  const lead = st.scores[0] === st.scores[1] ? -1 : st.scores[0] > st.scores[1] ? 0 : 1;
  const sch = M.scheme(s);
  const values = [...sch.correct, ...(sch.neg < 0 ? [sch.neg] : [])];
  $('#review-teams').replaceChildren(...s.teams.map((team, ti) => {
    const tuPts = Object.values(t.players[ti]).reduce((a, p) => a + p.pts, 0);
    const table = el('table', { className: 'rt-table' },
      el('thead', {}, el('tr', {}, el('th', { textContent: 'Player' }), el('th', { textContent: 'TUH' }),
        ...values.map((v) => el('th', { textContent: M.fmt(v) })), el('th', { textContent: 'Pts' }))),
      el('tbody', {}, ...team.players.filter((p) => t.players[ti][p]?.tuh || t.players[ti][p]?.pts).map((p) => {
        const line = t.players[ti][p];
        return el('tr', {}, el('td', { textContent: p }), el('td', { textContent: String(line.tuh) }),
          ...values.map((v) => el('td', { className: v < 0 ? 'n' : v > sch.correct[sch.correct.length - 1] ? 'p' : '', textContent: String(line.counts[v] || 0) })),
          el('td', { className: 't', textContent: String(line.pts) }));
      })));
    const foot = el('div', { className: 'rt-foot' },
      el('span', {}, 'Tossup points ', el('strong', { textContent: String(tuPts) })));
    if (s.hasBonuses) {
      foot.append(el('span', {}, 'Bonuses ', el('strong', { textContent: `${t.bonus[ti].pts} on ${t.bonus[ti].heard}` })),
        el('span', {}, 'PPB ', el('strong', { textContent: t.bonus[ti].heard ? (t.bonus[ti].pts / t.bonus[ti].heard).toFixed(1) : '–' })));
    }
    return el('section', { className: 'review-team' + (lead === ti ? ' lead' : '') },
      el('div', { className: 'rt-head' }, el('span', { className: 'name', textContent: team.name }), el('span', { className: 'pts', textContent: String(st.scores[ti]) })),
      el('div', { className: 'rt-scroll' }, table), foot);
  }));
  const deadCount = s.cycles.filter((c) => M.winnerOf(c) == null).length;
  const ot = Math.max(0, st.n - s.regulation);
  const checks = M.checkpoints(s).filter((c) => c <= st.n);
  const agreed = checks.filter((c) => s.checks[c]);
  $('#review-notes').replaceChildren(
    el('li', { textContent: `${st.n} tossups read, ${deadCount ? `${deadCount} dead` : 'none dead'}, ${ot ? `${ot} in overtime` : 'no overtime'}.` }),
    el('li', { textContent: checks.length
      ? `Score checks after tossup ${checks.join(' and ')}: ${agreed.length === checks.length ? 'both teams agreed' : `${agreed.length ? `agreed after ${agreed.join(' and ')} only` : 'not confirmed'}`}.`
      : 'No score checks.' }),
    ...(s.protests?.length
      ? s.protests.map((p) => el('li', { textContent: `Protest: ${p.team} on ${p.type === 'bonus' ? `bonus part ${p.part} of ` : ''}tossup ${label(s, p.cycle - 1)} · ${p.reason}. The director rules on it.` }))
      : [el('li', { textContent: 'No protests.' })]),
  );
}
$('#review-back').onclick = () => showGame();
$('#review-save').onclick = () => {
  if (saving) return;
  if (!joined) { $('#review-msg').textContent = 'Offline. It saves when the connection is back.'; $('#review-msg').className = 'msg bad'; return; }
  saving = true;
  $('#review-save').disabled = true;
  $('#review-msg').textContent = 'Saving…';
  $('#review-msg').className = 'msg';
  const st = M.status(sheet);
  socket.emit('reader_action', {
    action: 'save_game', round: sheet.round, qbj: M.toQBJ(sheet), inProgress: false, currentQuestion: st.n,
  }, (ack) => {
    saving = false;
    $('#review-save').disabled = false;
    if (!ack?.ok) {
      $('#review-msg').textContent = `Not saved: ${ack?.error || 'no answer from the server'}. Try again.`;
      $('#review-msg').className = 'msg bad';
      return;
    }
    sheet = { ...sheet, final: true };
    pushAll();
    showReview(true);
  });
};
$('#review-next').onclick = () => {
  sheet = null;
  socket.emit('reader_action', { action: 'sheet_state', sheet: null });
  socket.emit('reader_action', { action: 'modaq_game', qbj: null });
  // "Game 1" is followed by "Game 2"
  if (!setup.tournament) $('#setup-round-other').value = $('#setup-round-other').value.replace(/\d+$/, (n) => String(Number(n) + 1));
  showSetup();
};
