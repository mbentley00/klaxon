import { recall, remember, staffPlayerId, $ } from './util.js';
import { renderApiAccess } from './api-access.js';

// A room's settings on a page of their own, for the reader of a MODAQ room:
// the reader page there is MODAQ, and the plain buzzer view (with its own game
// controls) only muddied which page runs the game. Nothing here starts, ends
// or moves a game, and the room stays a MODAQ room.
const code = location.pathname.split('/')[2].toUpperCase();
$('#ro-code').textContent = code;
document.title = `Room options · ${code} — Klaxon`;
// Opened beside the reader: going back is closing this tab, not opening a
// second reader screen on the same game.
$('#ro-back').href = `/modaq?room=${code}`;
if (window.opener) {
  $('#ro-back').textContent = '← Done (back to the reader)';
  $('#ro-back').onclick = (e) => { e.preventDefault(); window.close(); };
}

// Same rule as the MODAQ reader page (klaxonClient readCredentials): with no
// saved role, a browser holding the room's key (or signed in) asks as the
// reader, and the server decides. A room reopened from "Rooms you've created"
// or an old reader link has the key but no saved role.
const savedRole = recall('staffRole:' + code) || recall('role:' + code);
const role = savedRole === 'co-reader' ? 'co-reader' : 'reader';
const staffToken = recall('staffToken:' + code);
const sessionToken = localStorage.getItem('bz_sessionToken') || '';
const msg = $('#ro-msg');
const say = (t, ok = true) => { msg.textContent = t; msg.className = 'msg ' + (ok ? 'good' : 'bad'); };

// Whether the game data API key state has loaded (staff, outside a tournament); render shows it for MODAQ rooms
let apiReady = false;
if (!(staffToken || sessionToken)) {
  $('#ro-denied').classList.remove('hidden');
} else {
  // After a restart or a stall every page reconnects at once, and each one
  // costs the server a join. Spread them: the first try lands anywhere in
  // 0-3 s instead of 0.5-1.5 s, and later tries back off to 15 s.
  const socket = io({
    transports: ['websocket', 'polling'], reconnection: true,
    reconnectionDelay: 1500, reconnectionDelayMax: 15000, randomizationFactor: 1,
  });
  const pill = $('#ro-conn');
  const join = () => socket.emit('join', {
    roomCode: code, playerId: staffPlayerId(), role, name: recall('name') || 'Reader',
    staffToken: staffToken || undefined, sessionToken: sessionToken || undefined
  }, (resp) => {
    if (!resp?.ok || resp.staffDenied) {
      $('#ro-denied').classList.remove('hidden');
      return;
    }
    if (resp.role === 'reader' || resp.role === 'co-reader') remember('staffRole:' + code, resp.role);
    $('#ro-form').classList.remove('hidden');
    $('#ro-links').classList.remove('hidden');
    // Outside a tournament, the moderator can hand out a read-only key.
    if (!resp.state?.tournamentCode) showApi();
  });
  socket.on('connect', () => { pill.textContent = 'connected'; pill.className = 'pill good'; join(); });
  socket.on('disconnect', () => { pill.textContent = 'reconnecting…'; pill.className = 'pill bad'; });
  socket.on('state', render);

  const apiAct = (action, questions) => new Promise((resolve, reject) =>
    socket.emit('reader_action', { action: 'api_access', op: action, questions }, (r) =>
      (r?.ok ? resolve(r.api) : reject(new Error(r?.error || 'no answer')))));
  async function showApi() {
    try {
      const access = await apiAct('get');
      apiReady = true;
      $('#ro-api-panel').classList.toggle('hidden', !lastState?.settings?.modaqMode);
      renderApiAccess($('#ro-api'), {
        api: access,
        links: (key) => [{ label: 'This room’s current game', url: `${location.origin}/api/rooms/${code}/game?key=${key}` }],
        act: apiAct,
      });
    } catch { /* a tournament room, or not the reader: no panel */ }
  }

  const set = (options) => socket.emit('reader_action', { action: 'set_options', options }, (r) => {
    if (r?.error) say('Could not change that: ' + r.error, false);
    else say('Saved.');
  });
  $('#ro-queue').onchange = (e) => set({ queueMode: e.target.checked });
  $('#ro-withdraw').onchange = (e) => set({ allowWithdraw: e.target.checked });
  $('#ro-cooldown').onchange = (e) => set({ withdrawCooldown: Number(e.target.value) });
  $('#ro-autoclear').onchange = (e) => set({ autoClear: e.target.checked });
  $('#ro-alerts').onchange = (e) => set({ playerAlerts: e.target.checked });
  $('#ro-team').onchange = (e) => set({ requireTeam: e.target.checked });
  $('#ro-typed').onchange = (e) => set({ typedAnswers: e.target.checked });
  $('#ro-locked').onchange = (e) => set({ lockedAnswers: e.target.checked });
  $('#ro-secs').onchange = (e) => set({ answerSeconds: Number(e.target.value) });
  $('#ro-grace').onchange = (e) => set({ answerGraceSeconds: Number(e.target.value) });
  $('#ro-chat').onchange = (e) => set({ chat: e.target.checked });
  $('#ro-listed').onchange = (e) => set({ listed: e.target.checked });
  $('#ro-notes').onchange = (e) => set({ playerNotes: e.target.checked });
  $('#ro-identifiers').onchange = (e) => set({ playerIdentifiers: e.target.checked });
  $('#ro-power-margin').onchange = (e) => set({ powerMargin: e.target.checked });
  $('#ro-evening').onchange = (e) => set({ eveningTotals: e.target.checked });
}

let lastState = null;
function render(s) {
  lastState = s;
  // The game data API reads MODAQ's (or the scoresheet's) game: nothing to offer a plain buzzer room
  $('#ro-api-panel').classList.toggle('hidden', !apiReady || !s.settings?.modaqMode);
  const st = s.settings || {};
  const queue = !!st.queueMode;
  const withdraw = !!st.allowWithdraw;
  const typed = !!st.typedAnswers;
  $('#ro-queue').checked = queue;
  $('#ro-withdraw').checked = withdraw;
  $('#ro-withdraw-row').classList.toggle('hidden', !queue);
  const cd = String(st.withdrawCooldown || 0);
  const sel = $('#ro-cooldown');
  if (![...sel.options].some((o) => o.value === cd)) sel.append(new Option(`Free again after ${cd} questions`, cd));
  sel.value = cd;
  $('#ro-cooldown-row').classList.toggle('hidden', !(queue && withdraw));
  // MODAQ clears the buzzer when you rule on the answer; auto-clear is for
  // the plain buzzer in lock-to-first mode only.
  $('#ro-autoclear').checked = !!st.autoClear;
  $('#ro-autoclear-row').classList.toggle('hidden', queue || !!st.modaqMode);
  $('#ro-alerts').checked = st.playerAlerts !== false;
  // A competitor in a shootout is their own team.
  $('#ro-team').checked = !!st.requireTeam;
  $('#ro-players').classList.toggle('hidden', !!st.shootout);
  $('#ro-typed').checked = typed;
  $('#ro-locked').checked = !!st.lockedAnswers;
  $('#ro-locked-row').classList.toggle('hidden', !(typed && queue));
  $('#ro-timing').classList.toggle('hidden', !typed);
  if (document.activeElement !== $('#ro-secs')) $('#ro-secs').value = st.answerSeconds ?? 7;
  if (document.activeElement !== $('#ro-grace')) $('#ro-grace').value = st.answerGraceSeconds ?? 2;
  $('#ro-chat').checked = s.chatOn ?? !!st.shootout;
  // From MODAQ's packet, and the director's choice in a tournament.
  $('#ro-notes').checked = !!st.playerNotes;
  $('#ro-identifiers').checked = !!st.playerIdentifiers;
  $('#ro-power-margin').checked = !!st.powerMargin;
  for (const id of ['#ro-notes-row', '#ro-identifiers-row', '#ro-power-margin-row']) {
    $(id).classList.toggle('hidden', !st.modaqMode || !!st.scoreSheet || !!s.tournamentCode);
  }
  $('#ro-listed').checked = !!(s.listed ?? st.listed);
  // A practice room's evening totals: MODAQ team rooms outside a tournament
  // (a shootout's leaderboard carries on its own).
  $('#ro-evening').checked = !!st.eveningTotals;
  $('#ro-evening-row').classList.toggle('hidden', !st.modaqMode || !!st.shootout || !!s.tournamentCode);

  $('#ro-player-link').value = `${location.origin}/${code}`;
  const co = recall('coReaderToken:' + code);
  $('#ro-coreader-row').classList.toggle('hidden', !co);
  if (co) $('#ro-coreader-link').value = `${location.origin}/r/${code}?role=co-reader&token=${co}`;
  const token = staffToken || co || '';
  $('#ro-log').href = `/api/rooms/${code}/log?token=${encodeURIComponent(token)}`
    + (sessionToken ? `&sessionToken=${encodeURIComponent(sessionToken)}` : '');
}

document.querySelectorAll('.copy-btn').forEach((b) => {
  b.onclick = async () => {
    const input = document.getElementById(b.dataset.target);
    try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand('copy'); }
    const old = b.textContent;
    b.textContent = 'Copied!';
    setTimeout(() => { b.textContent = old; }, 1200);
  };
});
