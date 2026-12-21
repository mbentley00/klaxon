import { api, remember, recall, readFileText, readPacketFile, failedFiles, byFileName, $, el } from './util.js';
import { parseSpreadsheet, toStoredRoster } from './roster-parse.js';
import { schemePicker } from './scheme-picker.js';
import { readScheme } from './scoring.js';

const msg = $('#msg');
const say = (t, ok = true) => { msg.textContent = t; msg.className = 'msg ' + (ok ? 'good' : 'bad'); };

// A roster pasted from a registration spreadsheet: read as it's pasted, so
// what will be saved is on screen before Create.
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
let pastedTeams = [];
function readRosterPaste() {
  const text = $('#t-roster-paste').value;
  const note = $('#t-roster-paste-note');
  if (!text.trim()) { pastedTeams = []; note.textContent = ''; return; }
  const { teams, skipped } = parseSpreadsheet(text);
  pastedTeams = teams;
  if (!teams.length) {
    note.textContent = "No teams found. Copy whole rows with the header (Team Name, Player 1, …).";
    return;
  }
  const players = teams.reduce((n, t) => n + t.players.length, 0);
  const unnamed = teams.filter((t) => t.placeholder).length;
  const names = teams.map((t) => t.name);
  note.textContent = `Found ${plural(teams.length, 'team')} (${plural(players, 'player')}): `
    + (names.length > 8 ? names.slice(0, 8).join(', ') + `, and ${names.length - 8} more` : names.join(', ')) + '.'
    + (skipped ? ` Skipped ${plural(skipped, 'row')} with no players.` : '')
    + (unnamed ? ` ${unnamed} had no team name. Fix it in the console.` : '');
}
$('#t-roster-paste').addEventListener('input', readRosterPaste);

$('#tournament-name').addEventListener('input', (e) => {
  e.target.classList.remove('invalid');
  if (msg.textContent === 'Give the tournament a name.') say('');
});

// Default the date to today (local time).
const today = new Date();
$('#t-date').value = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

// A tournament with centralized MODAQ packets should default its read links to
// the MODAQ view — so as soon as packets are chosen, pick full MODAQ mode.
$('#t-packet-files').addEventListener('change', (e) => {
  if (e.target.files && e.target.files.length && $('#t-def-modaq-mode').value === 'off') {
    $('#t-def-modaq-mode').value = 'full';
  }
  matchBonusesToPackets(e.target.files);
});

// The packets say whether the tournament has bonuses: tick (or untick) the
// Bonuses box to match, and say why, so the format isn't left saying the
// opposite of what will be read. The box can still be changed by hand.
async function matchBonusesToPackets(fileList) {
  const files = [...(fileList || [])];
  const note = $('#t-packet-note');
  const bnote = $('#fmt-bonuses-note');
  if (!files.length) { note.textContent = ''; bnote.classList.add('hidden'); return; }
  let read = 0, withBonuses = 0, bad = 0;
  for (const f of files) {
    try {
      const p = JSON.parse(await f.text());
      if (!Array.isArray(p?.tossups)) { bad++; continue; }
      read++;
      if (Array.isArray(p.bonuses) && p.bonuses.length) withBonuses++;
    } catch { bad++; }
  }
  if (!read) { note.textContent = bad ? 'None of these are packet JSON files.' : ''; return; }
  const has = withBonuses > 0;
  for (const id of ['#fmt-bonuses', '#so-bonuses']) { const box = $(id); if (box) box.checked = has; }
  showBonusRules();
  const what = withBonuses === read ? (read === 1 ? 'The packet has bonuses' : 'All the packets have bonuses')
    : withBonuses ? `${withBonuses} of ${read} packets have bonuses` : (read === 1 ? 'The packet has no bonuses' : 'None of the packets have bonuses');
  note.textContent = `${read} packet${read === 1 ? '' : 's'} read.${bad ? ` ${bad} file${bad === 1 ? " isn't" : "s aren't"} packet JSON.` : ''}`;
  bnote.textContent = `${what}, so Bonuses is ${has ? 'on' : 'off'}.`;
  bnote.classList.remove('hidden');
}

// MASSINGER's two settings are noise for the tournaments that don't run it, so
// they only appear once the checkbox is on. They keep their values either way —
// the payload below reads them regardless, and the server ignores them when
// massinger is off.
// The lag only means anything once the questions are being shown at all.
const showQuestionsBox = $('#fmt-show-questions');
const showLag = () => $('#fmt-question-lag-row').classList.toggle('hidden', !showQuestionsBox.checked);
showQuestionsBox.addEventListener('change', showLag);
showLag();
const soScheme = schemePicker($('#so-scheme')), fmtScheme = schemePicker($('#fmt-scheme'));
// Bouncebacks and overtime bonuses mean nothing without bonuses.
const showBonusRules = () => {
  for (const id of ['#fmt-bounce-row', '#fmt-ot-bonuses-row']) $(id).classList.toggle('hidden', !$('#fmt-bonuses').checked);
};
$('#fmt-bonuses').addEventListener('change', showBonusRules);
// Words out of power: needs a power mark to count from, and the players'
// scoresheet, which the pop-up is drawn from.
const showMargin = () => {
  const powers = (scheme) => readScheme(scheme.value).correct.length > 1;
  $('#so-power-margin-row').classList.toggle('hidden', !powers($('#so-scheme')) && !$('#so-festivus').checked);
  $('#fmt-power-margin-row').classList.toggle('hidden', !powers($('#fmt-scheme')) || !$('#fmt-player-scoresheet').checked);
  $('#fmt-buzz-rank-row').classList.toggle('hidden', !$('#fmt-player-scoresheet').checked);
};
for (const id of ['#so-scheme', '#fmt-scheme', '#fmt-player-scoresheet']) { $(id).addEventListener('change', showMargin); $(id).addEventListener('scheme', showMargin); }

// A festivus day scores packet by packet (on the Day tab), and its boards show
// the packet being played, so the one scoring choice and the carry-over
// switch don't apply to it.
function showFestivus() {
  const on = $('#so-festivus').checked;
  for (const x of document.querySelectorAll('.not-festivus')) x.classList.toggle('hidden', on);
  for (const x of document.querySelectorAll('.festivus-only')) x.classList.toggle('hidden', !on);
  // A festivus day's rooms run a buzz queue where everyone in it types their
  // answer, until the director picks otherwise (or is editing a saved one).
  // (Runs before the rest of the page's setup: nothing declared later here.)
  if (!new URLSearchParams(location.search).has('edit') && !withdrawTouched) {
    const r = document.querySelector(`input[name=so-withdraw][value=${on ? 'typed' : 'free'}]`);
    if (r) r.checked = true;
    $('#so-cooldown-row').classList.add('hidden');
    $('#so-typed').checked = true;
  }
  $('#tournament-name').placeholder = on ? 'e.g. Festivus 2026' : 'e.g. Fall Invitational';
  // (Words out of power stays on offer: some packets will have powers.)
  showMargin();
}
$('#so-festivus').addEventListener('change', showFestivus);
let withdrawTouched = false;
for (const r of document.querySelectorAll('input[name=so-withdraw]')) r.addEventListener('change', () => { withdrawTouched = true; });
showMargin();

const massingerBox = $('#fmt-massinger');
const showMassingerOptions = () => {
  $('#massinger-options').classList.toggle('hidden', !massingerBox.checked);
  // Pick/ban cuts the packet to 20, whatever the setting says.
  $('#fmt-tossups').disabled = massingerBox.checked;
  $('#fmt-tossups-note').classList.toggle('hidden', !massingerBox.checked);
};
massingerBox.addEventListener('change', showMassingerOptions);
showMassingerOptions();

// Teams or a shootout: each shows only its own settings.
const kind = () => document.querySelector('input[name=t-kind]:checked').value;
function showKind() {
  const shootout = kind() === 'shootout';
  for (const el of document.querySelectorAll('.teams-only')) el.classList.toggle('hidden', shootout);
  for (const el of document.querySelectorAll('.shootout-only')) el.classList.toggle('hidden', !shootout);
  // A team tournament's packets are for approved readers by default; a
  // shootout is usually its director reading alone. Until someone sets it.
  const acct = $('#t-require-accounts');
  if (!acct.dataset.touched) acct.checked = !shootout;
}
$('#t-require-accounts').addEventListener('change', (e) => { e.target.dataset.touched = '1'; });
for (const r of document.querySelectorAll('input[name=t-kind]')) r.addEventListener('change', showKind);
if (new URLSearchParams(location.search).get('kind') === 'festivus') {
  document.querySelector('input[name=t-kind][value=shootout]').checked = true;
  $('#so-festivus').checked = true;
}
if (new URLSearchParams(location.search).get('kind') === 'shootout') {
  document.querySelector('input[name=t-kind][value=shootout]').checked = true;
}
showKind();
showFestivus();

// The withdraw rule, as the room settings it comes down to (the same four the
// shootout's own setup offers; see shootout.withdrawSettings on the server).
const withdrawMode = () => document.querySelector('input[name=so-withdraw]:checked').value;
const showCooldown = () => $('#so-cooldown-row').classList.toggle('hidden', withdrawMode() !== 'rationed');
for (const r of document.querySelectorAll('input[name=so-withdraw]')) r.addEventListener('change', showCooldown);
showCooldown();
function withdrawDefaults() {
  const mode = withdrawMode();
  if (mode === 'none') return { allowWithdraw: false, lockedAnswers: false, withdrawCooldown: 0 };
  if (mode === 'typed') return { allowWithdraw: true, lockedAnswers: true, withdrawCooldown: 0 };
  if (mode === 'rationed') {
    return { allowWithdraw: true, lockedAnswers: false, withdrawCooldown: Math.max(1, Math.min(40, Number($('#so-cooldown').value) || 5)) };
  }
  return { allowWithdraw: true, lockedAnswers: false, withdrawCooldown: 0 };
}

// Every room of a shootout tournament is a MODAQ shootout room.
function shootoutDefaults() {
  const wd = withdrawDefaults();
  return {
    modaqMode: true,
    modaqLite: true,
    shootout: true,
    queueMode: true,
    ...wd,
    // Committing an answer is typing it.
    typedAnswers: $('#so-typed').checked || wd.lockedAnswers,
    shootoutCarry: $('#so-carry').checked,
    shootoutAutoAdd: $('#so-autoadd').checked,
    // A Discord evening is half conversation.
    chat: true,
    playerAlerts: true
  };
}

// --- editing an existing tournament (/new-tournament?edit=CODE) --------------
// The same form, filled in from the tournament, saving what is safe to change
// (see PATCH /api/tournaments/:code/settings for what that is and why).
const editCode = (new URLSearchParams(location.search).get('edit') || '').toUpperCase() || null;
let editToken = null;
let gamesPlayed = 0;
let loadedScoring = '';
const scoringNow = () => kind() === 'shootout'
  ? `${$('#so-scheme').value}|${$('#so-bonuses').checked}`
  : `${$('#fmt-scheme').value}|${$('#fmt-bonuses').checked}|${$('#fmt-tossups').value}|${$('#fmt-bounce').checked}|${$('#fmt-ot').value}|${$('#fmt-ot-bonuses').checked}`;

async function directorTokenFor(code) {
  const kept = recall('directorToken:' + code);
  if (kept) return kept;
  // On another device, a signed-in director's account brings it (as in the console).
  const s = localStorage.getItem('bz_sessionToken');
  if (!s) return null;
  try {
    const { tournaments } = await api('GET', `/api/accounts/me/tournaments?sessionToken=${encodeURIComponent(s)}`);
    const mine = tournaments.find((x) => x.code === code && x.directorToken);
    if (mine) remember('directorToken:' + code, mine.directorToken);
    return mine?.directorToken || null;
  } catch { return null; }
}

async function startEditing() {
  const btn = $('#create-tournament');
  btn.disabled = true;
  document.title = 'Tournament settings — Klaxon';
  $('#page-title').textContent = 'Tournament settings';
  document.querySelector('.crumb[aria-current]').textContent = 'Settings';
  for (const x of document.querySelectorAll('.create-only')) x.classList.add('hidden');
  btn.textContent = 'Save changes';
  const cancel = $('#edit-cancel');
  cancel.href = '/t/' + editCode;
  cancel.classList.remove('hidden');

  editToken = await directorTokenFor(editCode);
  if (!editToken) return say(`Only ${editCode}'s director can change its settings. Sign in to the account that created it.`, false);
  let t;
  try { t = await api('GET', `/api/tournaments/${editCode}`); } catch (e) { return say('Could not load the tournament: ' + e.message, false); }
  try {
    const { exports } = await api('GET', `/api/tournaments/${editCode}/exports?directorToken=${encodeURIComponent(editToken)}`);
    gamesPlayed = exports.length;
  } catch { /* the warning is a courtesy */ }

  // Teams vs shootout is fixed once the tournament exists.
  const shootout = t.format?.kind === 'shootout';
  document.querySelector(`input[name=t-kind][value=${shootout ? 'shootout' : 'teams'}]`).checked = true;
  for (const r of document.querySelectorAll('input[name=t-kind]')) r.disabled = true;
  showKind();
  // After showKind, which would otherwise show the roster again.
  for (const x of document.querySelectorAll('.create-only')) x.classList.add('hidden');

  const d = t.defaults || {}, f = t.format || {};
  $('#tournament-name').value = t.name || '';
  $('#t-date').value = t.date || '';
  $('#t-listed').checked = t.listed === true;
  $('#t-require-accounts').checked = t.requireReaderAccounts === true;
  $('#t-require-accounts').dataset.touched = '1';
  if (shootout) {
    $('#so-festivus').checked = f.festivus === true;
    $('#so-carry').checked = d.shootoutCarry === true;
    $('#so-autoadd').checked = d.shootoutAutoAdd !== false;
    $('#so-typed').checked = d.typedAnswers === true;
    const mode = d.lockedAnswers ? 'typed' : d.allowWithdraw === false ? 'none' : d.withdrawCooldown > 0 ? 'rationed' : 'free';
    document.querySelector(`input[name=so-withdraw][value=${mode}]`).checked = true;
    if (d.withdrawCooldown > 0) $('#so-cooldown').value = d.withdrawCooldown;
    showCooldown();
    soScheme.set(f.tossupScheme);
    $('#so-bonuses').checked = f.hasBonuses === true;
    showFestivus();
    $('#so-notes').value = f.notes || '';
    $('#so-player-notes').checked = t.playerNotes === true;
    $('#so-player-identifiers').checked = t.playerIdentifiers === true;
    $('#so-power-margin').checked = t.powerMargin === true;
    showMargin();
  } else {
    fmtScheme.set(f.tossupScheme);
    $('#fmt-tossups').value = f.tossupsPerGame ?? 20;
    $('#fmt-bonuses').checked = f.hasBonuses !== false;
    $('#fmt-bounce').checked = f.bouncebacks === true;
    $('#fmt-ot').value = f.overtimeTossups ?? 1;
    $('#fmt-ot-bonuses').checked = f.overtimeBonuses === true;
    showBonusRules();
    $('#fmt-player-scoresheet').checked = t.playerScoresheet !== false;
    $('#fmt-scoresheet-categories').checked = t.scoresheetCategories === true;
    $('#fmt-show-questions').checked = t.showQuestions === true;
    $('#fmt-question-lag').value = t.questionLag ?? 2;
    showLag();
    $('#fmt-player-errata').checked = t.playerErrata === true;
    $('#fmt-player-notes').checked = t.playerNotes === true;
    $('#fmt-player-identifiers').checked = t.playerIdentifiers === true;
    $('#fmt-power-margin').checked = t.powerMargin === true;
    $('#fmt-buzz-rank').checked = t.buzzRank === true;
    $('#fmt-gameday').checked = t.gameday === true;
    showMargin();
    $('#fmt-buzz-points').checked = t.buzzPoints === true;
    $('#fmt-swiss').checked = f.swiss === true;
    $('#fmt-swiss-rounds').value = f.swissRounds ?? 5;
    $('#fmt-playoff-format').value = f.playoffFormat || 'none';
    $('#fmt-playoff-size').value = String(f.playoffSize || 4);
    $('#fmt-playoff-tier').value = String(f.playoffTier || 6);
    $('#fmt-playoff-carryover').checked = f.playoffCarryover !== false;
    $('#fmt-championship').value = f.championship || 'none';
    showPlayoffOptions();
    $('#fmt-swiss-round1').value = f.swissRound1 || 'seeded';
    showSwissOptions();
    $('#fmt-massinger').checked = f.massinger === true;
    $('#fmt-massinger-timer').value = f.massingerTimerSec ?? 30;
    $('#fmt-massinger-control').value = f.massingerControl || 'anyone';
    showMassingerOptions();
    $('#t-def-modaq-mode').value = d.scoreSheet ? 'sheet' : !d.modaqMode ? 'off' : d.modaqLite ? 'lite' : 'full';
    $('#t-def-queue').checked = d.queueMode === true;
    $('#t-def-withdraw').checked = d.allowWithdraw === true;
    $('#t-def-autoclear').checked = d.autoClear === true;
    $('#t-def-require-team').checked = d.requireTeam === true;
    // Always on in a tournament with a roster (see store.rosterJoinOn).
    $('#t-def-roster-join').checked = true;
    $('#t-def-player-alerts').checked = d.playerAlerts !== false;
  }
  loadedScoring = scoringNow();

  // Room names: one box per room, its code as the placeholder.
  const roomList = $('#room-names');
  roomList.replaceChildren(...(t.rooms || []).map((rc) => {
    const row = el('label', { className: 'room-name-row' });
    row.append(el('code', { textContent: rc }),
      el('input', { type: 'text', maxLength: 60, value: t.roomNames?.[rc] || '', placeholder: rc }));
    row.querySelector('input').setAttribute('aria-label', `Name for room ${rc}`);
    row.querySelector('input').dataset.room = rc;
    return row;
  }));
  $('#room-names-panel').classList.toggle('hidden', !(t.rooms || []).length);

  const rooms = t.rooms?.length || 0;
  $('#edit-note').textContent = `${t.code} · ${shootout ? 'Shootout' : 'Teams'} (can't be changed).`
    + ' Scoring applies to games started after you save.'
    + (rooms ? ' Room settings apply to new rooms only.' : '');
  $('#edit-note').classList.remove('hidden');
  $('#defaults-legend').textContent = 'Rooms added from now on start with';
  btn.disabled = false;
}

async function saveEdits() {
  if (gamesPlayed && scoringNow() !== loadedScoring
    && !confirm(`${gamesPlayed} game${gamesPlayed === 1 ? ' has' : 's have'} been scored and keep${gamesPlayed === 1 ? 's' : ''} the old scoring. Save the new scoring for later games?`)) {
    return;
  }
  const body = {
    directorToken: editToken,
    name: $('#tournament-name').value.trim(),
    date: $('#t-date').value,
    listed: $('#t-listed').checked,
    requireReaderAccounts: $('#t-require-accounts').checked
  };
  body.roomNames = Object.fromEntries([...document.querySelectorAll('#room-names input')]
    .map((i) => [i.dataset.room, i.value.trim()]));
  if (kind() === 'shootout') {
    body.defaults = shootoutDefaults();
    body.format = { tossupScheme: $('#so-scheme').value, hasBonuses: $('#so-bonuses').checked, notes: $('#so-notes').value, festivus: $('#so-festivus').checked };
    body.playerNotes = $('#so-player-notes').checked;
    body.playerIdentifiers = $('#so-player-identifiers').checked;
    body.powerMargin = $('#so-power-margin').checked;
  } else {
    Object.assign(body, teamSettings());
  }
  await api('PATCH', `/api/tournaments/${editCode}/settings`, body);
  say('Saved. Opening the director console…');
  location.href = '/t/' + editCode;
}

// What a team tournament's form says, shared by Create and Save.
function teamSettings() {
  const modaqMode = $('#t-def-modaq-mode').value; // off | lite | full | sheet
  return {
    defaults: {
      queueMode: $('#t-def-queue').checked,
      allowWithdraw: $('#t-def-withdraw').checked,
      autoClear: $('#t-def-autoclear').checked,
      requireTeam: $('#t-def-require-team').checked,
      rosterJoin: $('#t-def-roster-join').checked,
      playerAlerts: $('#t-def-player-alerts').checked,
      modaqMode: modaqMode !== 'off',
      modaqLite: modaqMode === 'lite',
      // Klaxon's own scoresheet: a MODAQ room whose staff score on /r/CODE/score.
      scoreSheet: modaqMode === 'sheet'
    },
    format: {
      hasBonuses: $('#fmt-bonuses').checked,
      tossupScheme: $('#fmt-scheme').value,
      bouncebacks: $('#fmt-bonuses').checked && $('#fmt-bounce').checked,
      overtimeTossups: Number($('#fmt-ot').value) || 1,
      overtimeBonuses: $('#fmt-bonuses').checked && $('#fmt-ot-bonuses').checked,
      tossupsPerGame: Number($('#fmt-tossups').value) || 20,
      massinger: $('#fmt-massinger').checked,
      massingerTimerSec: Number($('#fmt-massinger-timer').value),
      massingerControl: $('#fmt-massinger-control').value,
      swiss: $('#fmt-swiss').checked,
      swissRounds: Number($('#fmt-swiss-rounds').value),
      playoffFormat: $('#fmt-playoff-format').value,
      playoffSize: $('#fmt-playoff-format').value === 'single' ? Number($('#fmt-playoff-size').value) : 0,
      playoffTier: Number($('#fmt-playoff-tier').value),
      playoffCarryover: $('#fmt-playoff-carryover').checked,
      championship: $('#fmt-championship').value,
      swissRound1: $('#fmt-swiss-round1').value
    },
    playerScoresheet: $('#fmt-player-scoresheet').checked,
    scoresheetCategories: $('#fmt-scoresheet-categories').checked,
    buzzPoints: $('#fmt-buzz-points').checked,
    showQuestions: $('#fmt-show-questions').checked,
    questionLag: Number($('#fmt-question-lag').value),
    playerErrata: $('#fmt-player-errata').checked,
    playerNotes: $('#fmt-player-notes').checked,
    playerIdentifiers: $('#fmt-player-identifiers').checked,
    powerMargin: $('#fmt-power-margin').checked,
    buzzRank: $('#fmt-buzz-rank').checked,
    gameday: $('#fmt-gameday').checked
  };
}

if (editCode) startEditing();
else checkSignedIn();

// Creating needs an account: without one, the form stays shut and only the
// log-in step shows. Logging in leaves this page, so anything typed into the
// form first would be lost on the way.
async function checkSignedIn() {
  document.body.classList.add('signin-wait');
  const s = localStorage.getItem('bz_sessionToken');
  let ok = false;
  if (s) {
    $('#signin-checking').classList.remove('hidden');
    try { await api('GET', `/api/accounts/me?sessionToken=${encodeURIComponent(s)}`); ok = true; } catch { /* signed out */ }
    $('#signin-checking').classList.add('hidden');
  }
  if (ok) { document.body.classList.remove('signin-wait'); return; }
  $('#signin-gate-link').href = '/account?return=' + encodeURIComponent(location.pathname + location.search);
  $('#signin-gate').classList.remove('hidden');
  $('#create-tournament').disabled = true;
}

$('#create-tournament').addEventListener('click', async () => {
  const btn = $('#create-tournament');
  const nameBox = $('#tournament-name');
  if (!nameBox.value.trim()) {
    nameBox.classList.add('invalid');
    nameBox.focus();
    nameBox.scrollIntoView({ block: 'center' });
    return say('Give the tournament a name.', false);
  }
  const scheme = $(kind() === 'shootout' ? '#so-scheme' : '#fmt-scheme');
  if (scheme.dataset.invalid) {
    scheme.scrollIntoView({ block: 'center' });
    return say(`Scoring: ${scheme.dataset.invalid}`, false);
  }
  btn.disabled = true;
  if (editCode) {
    try { await saveEdits(); } catch (err) { say('Could not save: ' + err.message, false); }
    btn.disabled = false;
    return;
  }
  try {
    if (kind() === 'shootout') return await createShootout();
    const r = await api('POST', '/api/tournaments', {
      name: $('#tournament-name').value.trim() || undefined,
      ...teamSettings(),
      requireReaderAccounts: $('#t-require-accounts').checked,
      date: $('#t-date').value || undefined,
      listed: $('#t-listed').checked,
      playtest: $('#fmt-playtest').checked,
      // Signed in, the creator is approved to read in their own tournament.
      sessionToken: localStorage.getItem('bz_sessionToken') || undefined
    });
    remember('directorToken:' + r.code, r.directorToken);

    // Optional roster upload (needs the code + director token we just got).
    // A file wins over a paste: it's the more deliberate of the two.
    const rosterText = (await readFileText($('#t-roster-file')))
      || (pastedTeams.length ? toStoredRoster($('#tournament-name').value, pastedTeams) : '');
    if (rosterText) {
      try {
        JSON.parse(rosterText);
        await api('PUT', `/api/tournaments/${r.code}/roster`, { directorToken: r.directorToken, roster: rosterText });
      } catch (err) {
        say(`Tournament ${r.code} created, but the roster was invalid (${err.message}). Re-upload it in the console.`, false);
        return void location.assign('/t/' + r.code);
      }
    }

    const uploaded = await uploadPackets(r);
    const note = uploaded ? ` Uploaded ${uploaded} round${uploaded > 1 ? 's' : ''} (hidden until released).` : '';
    say(`Tournament ${r.code} created.${note} Opening director console…`);
    location.href = '/t/' + r.code;
  } catch (err) {
    say(err.message === 'too_many_tournaments'
      ? "You've made 3 tournaments in the last few minutes. Wait a few minutes and try again."
      : err.message === 'sign_in_required'
        ? 'Log in to create a tournament.'
        : 'Could not create tournament: ' + err.message, false);
    if (err.message === 'sign_in_required') $('#signin-gate').classList.remove('hidden');
    btn.disabled = false;
  }
});

// Optional multi-packet upload: one round per file, filename → round label.
// (Round 2 before Round 10.) Files that didn't make it are named in the console,
// which is the next page.
async function uploadPackets(r) {
  let uploaded = 0;
  const failed = [];
  for (const file of [...($('#t-packet-files').files || [])].sort(byFileName)) {
    try {
      const packet = await readPacketFile(file);
      const round = file.name.replace(/\.[^.]+$/, '');
      await api('POST', `/api/tournaments/${r.code}/packets`, { directorToken: r.directorToken, round, packet, source: file.name });
      uploaded++;
    } catch (e) { failed.push({ name: file.name, why: e.message }); }
  }
  if (failed.length) {
    try { sessionStorage.setItem(`kx_created:${r.code}`, `The tournament was created.${failedFiles(failed)}`); } catch { /* storage off */ }
  }
  return uploaded;
}

// A shootout tournament starts with its one room; the director adds more
// rooms from the console if the evening needs them. Everything a room would
// otherwise set up for itself (packets, scoring, the withdraw rule, notes) is
// the director's, here and in the console.
async function createShootout() {
  const r = await api('POST', '/api/tournaments', {
    name: $('#tournament-name').value.trim() || undefined,
    defaults: shootoutDefaults(),
    playerNotes: $('#so-player-notes').checked,
    playerIdentifiers: $('#so-player-identifiers').checked,
    powerMargin: $('#so-power-margin').checked,
    format: {
      kind: 'shootout',
      festivus: $('#so-festivus').checked,
      tossupScheme: $('#so-scheme').value,
      hasBonuses: $('#so-bonuses').checked,
      notes: $('#so-notes').value
    },
    requireReaderAccounts: $('#t-require-accounts').checked,
    date: $('#t-date').value || undefined,
    listed: $('#t-listed').checked,
    sessionToken: localStorage.getItem('bz_sessionToken') || undefined
  });
  remember('directorToken:' + r.code, r.directorToken);
  const uploaded = await uploadPackets(r);
  // A festivus day runs two packets at once, so it starts with two rooms.
  const day = $('#so-festivus').checked;
  const names = day ? ['Room 1', 'Room 2'] : ['Shootout'];
  const made = [];
  for (const name of names) {
    const room = await api('POST', '/api/rooms', { tournamentCode: r.code, name, directorToken: r.directorToken });
    remember('staffToken:' + room.code, room.readerToken);
    remember('coReaderToken:' + room.code, room.coReaderToken);
    made.push(room.code);
  }
  const note = uploaded ? ` Uploaded ${uploaded} packet${uploaded > 1 ? 's' : ''}, ready for the rooms.` : '';
  say(`Shootout ${r.code} created with room${made.length > 1 ? 's' : ''} ${made.join(' and ')}.${note} Opening director console…`);
  if (day) return void (location.href = '/t/' + r.code + '#day');
  location.href = '/t/' + r.code;
}

// Swiss pairing's settings only matter once it's on.
function showSwissOptions() { $('#swiss-options').classList.toggle('hidden', !$('#fmt-swiss').checked); }
$('#fmt-swiss').addEventListener('change', showSwissOptions);

// Each kind of playoff shows only its own settings.
function showPlayoffOptions() {
  const v = $('#fmt-playoff-format').value;
  $('#po-rr').classList.toggle('hidden', v !== 'roundrobin');
  $('#po-single').classList.toggle('hidden', v !== 'single');
}
$('#fmt-playoff-format').addEventListener('change', showPlayoffOptions);
showPlayoffOptions();
